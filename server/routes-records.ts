import type { Express, Request } from "express";
import { z } from "zod";
import { pageOpSubmissionSchema } from "./collaboration.ts";
import { pendingJoinRequestsForOwner } from "./share-join-requests.ts";
import { fail, writeSchema, type Actor, type Row, type Store } from "./store.ts";
import { transferPageTree, transferSchema } from "./tree-transfer.ts";

const text = (value: unknown) => (typeof value === "string" ? value : "");
const parse = <T extends z.ZodType>(schema: T, input: unknown): z.infer<T> => schema.parse(input);

export interface RecordRoutesDeps {
  store: Store;
  actor: (req: Request) => Actor;
  notifyJoinRequestsUpdated: (userId: string) => void;
}

function queryRecordsCollection(store: Store, who: Actor, req: Request) {
  const scope = store.scope(who, text(req.params.scope));
  const collection = text(req.params.collection);
  if (!["pages", "blocks", "versions", "page_events", "workspace_settings"].includes(collection)) fail(404, "记录集合不存在。");
  if (collection === "workspace_settings" && !scope.startsWith("user:")) fail(403, "设置仅属于个人。");
  const after = req.query.after === undefined ? undefined : parse(z.number().int().min(0), Number(req.query.after));
  const ids = typeof req.query.ids === "string" && req.query.ids ? req.query.ids.split(",") : undefined;
  const pageSpecs = typeof req.query.pages === "string" && req.query.pages ? req.query.pages.split(",") : undefined;
  const ancestors = typeof req.query.ancestors === "string" && req.query.ancestors ? text(req.query.ancestors) : undefined;
  if (ancestors) {
    if (collection !== "pages") fail(400, "只有页面支持祖先路径查询。");
    return store.pageAncestors(scope, ancestors);
  }
  if (ids) return store.recordsByIds(scope, collection, ids);
  if (pageSpecs && after !== undefined) {
    const groups = pageSpecs.map((spec) => {
      const [pageId, since = "0"] = spec.split(":", 2);
      return { pageId: text(pageId), since: parse(z.number().int().min(0), Number(since)) };
    });
    const rows = new Map<string, Row>();
    const deleted = new Set<string>();
    let latest = 0;
    let reset = false;
    const merge = (delta: { latest: number; reset?: boolean; rows: Array<{ id: string; value: Row }>; deleted: string[] }) => {
      latest = Math.max(latest, delta.latest);
      if (delta.reset) reset = true;
      for (const row of delta.rows) rows.set(row.id, row.value);
      for (const rowId of delta.deleted) deleted.add(rowId);
    };
    const cold = groups.filter((group) => group.since <= 0).map((group) => group.pageId);
    if (cold.length) merge(store.recordsSincePages(scope, collection, cold, 0));
    for (const group of groups) if (group.since > 0) merge(store.recordsSincePages(scope, collection, [group.pageId], group.since));
    return { latest, epoch: store.dbEpoch, ...(reset ? { reset: true } : {}), rows: [...rows].map(([rowId, value]) => ({ id: rowId, value })), deleted: [...deleted] };
  }
  if (after === undefined) return { rawJson: store.recordsRawJson(scope, collection, collection === "pages" ? { excludeKinds: ["memo", "todo"] } : {}) };
  if (after <= 0) return { rawJson: store.recordsColdDeltaRawJson(scope, collection, collection === "pages" ? { excludeKinds: ["memo", "todo"] } : {}) };
  return store.recordsSince(scope, collection, after, collection === "pages" ? { excludeKinds: ["memo", "todo"] } : {});
}

export function attachRecordRoutes(app: Express, deps: RecordRoutesDeps): void {
  const { store, actor, notifyJoinRequestsUpdated } = deps;

  app.get("/api/records/locate", (req, res) => {
    const who = actor(req);
    const pageId = parse(z.string().min(1).max(256), req.query.page);
    const located = store.locatePage(who, pageId);
    if (!located) fail(404, "页面不存在。", "not_found");
    res.json(located);
  });

  app.get("/api/records/:scope/:collection", (req, res) => {
    const payload = queryRecordsCollection(store, actor(req), req);
    if (payload && typeof payload === "object" && "rawJson" in payload && typeof payload.rawJson === "string") {
      res.type("application/json").send(payload.rawJson);
      return;
    }
    res.json(payload);
  });

  app.get("/api/collaboration/:scope/:pageId/ops", (req, res) => {
    const after = parse(z.number().int().min(0), Number(req.query.after ?? 0));
    const epoch = typeof req.query.epoch === "string" && req.query.epoch ? req.query.epoch : undefined;
    res.json(store.collaboration.opsSince(actor(req), text(req.params.scope), text(req.params.pageId), after, epoch));
  });

  app.get("/api/collaboration/:scope/:pageId", (req, res) => {
    res.json(store.collaboration.snapshot(actor(req), text(req.params.scope), text(req.params.pageId)));
  });

  app.post("/api/records/batch", (req, res) => {
    const who = actor(req);
    const { writes, requestId, pageOps, protocol } = parse(z.object({
      writes: z.array(writeSchema).max(10000).default([]),
      requestId: z.string().max(100).optional(),
      pageOps: z.array(pageOpSubmissionSchema).max(1000).default([]),
      protocol: z.number().int().optional(),
    }), req.body);
    const batchResult = store.applyBatch(who, writes, requestId, pageOps as Parameters<Store["applyBatch"]>[3]);
    if (pageOps.length || protocol === 2) {
      res.json(batchResult);
    } else {
      res.json(batchResult.writes);
    }
  });

  app.post("/api/records/:scope/:collection/:id", (req, res) => {
    const who = actor(req);
    const write = parse(writeSchema, { ...req.body, scope: req.params.scope, collection: req.params.collection, id: req.params.id });
    res.json(store.apply(who, [write])[0]);
  });

  app.post("/api/pages/:id/purge", (req, res) => {
    const who = actor(req);
    const input = parse(z.object({ scope: z.string().min(1).max(256).optional() }).strict(), req.body ?? {});
    const queued = store.purge.enqueue(who, input.scope, text(req.params.id));
    notifyJoinRequestsUpdated(who.user.id);
    res.status(202).json(queued);
  });

  app.post("/api/pages/:id/transfer", (req, res) => {
    const who = actor(req);
    const input = parse(transferSchema, req.body ?? {});
    const transferred = transferPageTree(store, who, text(req.params.id), input);
    if (input.action !== "share") notifyJoinRequestsUpdated(who.user.id);
    res.json(transferred);
  });
}

export { pendingJoinRequestsForOwner };
