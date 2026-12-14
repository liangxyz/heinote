import type { Express, Request, Response } from "express";
import { z } from "zod";
import { normalizeBindings, type AppBinding } from "../src/core/artifact.ts";
import type { DatabaseView, NotePage } from "../src/core/types.ts";
import { viewRows } from "../src/features/database/database-model.ts";
import { fail, type Actor, type Store } from "./store.ts";
import { BoundedRateLimiter, clientIpFromRequest } from "./rate-limit.ts";
import { activePage, mutation } from "./mutation.ts";
import {
  appFetchInputSchema,
  type AppConnectionsService,
} from "./app-connections.ts";
import {
  checkFilter, checkFilters, checkRevision, checkSorts, commit, createPage, createRowSchema, database, pagePatch,
  relationPeers, rowDto, rowPatch, updateRowSchema,
  type Database,
} from "./agent-databases.ts";

/** The public face of an app share. A guest runs the app's enabled source
 *  and reaches its bound databases through this bridge — read and write —
 *  under the share owner, stamped as 公开分享. Bindings are re-read from
 *  the live app record on every call, so an owner who removes one while
 *  the app runs stops the next call. Everything else is refused before
 *  any page is touched. */

const safeKey = z.string().min(1).max(256);
const str = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

const dataCall = z.object({
  op: z.enum(["schema", "rows.list", "rows.query", "rows.create", "rows.update"]),
  args: z.record(z.string(), z.unknown()).optional(),
  requestId: z.string().min(1).max(256).optional(),
}).strict();

/* The share's app, plus the bindings it declares — re-checked per call. */
function sharedApp(store: Store, token: string, appPageId: string): { owner: Actor; app: NotePage; bindings: AppBinding[] } {
  const { owner, pages } = store.shareTree(token);
  const app = pages.find((page) => page.id === appPageId);
  if (!app || app.kind !== "app") fail(404, "小应用不在此分享中。", "not_found");
  return { owner: { user: owner, displayName: "公开分享" }, app, bindings: normalizeBindings(app.app?.databases) };
}

function boundDb(store: Store, who: Actor, bindings: AppBinding[], args: Record<string, unknown>): { db: Database; binding: AppBinding } {
  const dbId = str(args.db) ?? (bindings.length === 1 ? bindings[0].id : undefined);
  const binding = dbId ? bindings.find((entry) => entry.id === dbId) : undefined;
  if (!dbId) fail(400, "调用未指明数据源，且应用绑定了多个数据源。", "bad_request");
  if (!binding) fail(403, "数据源未绑定到该应用。", "forbidden");
  return { db: database(store, who, dbId), binding };
}

export interface PublicAppHandle {
  stop(): void;
}

const MAX_PUBLIC_APP_STREAMS_PER_IP = 10;
const MAX_PUBLIC_APP_STREAMS_GLOBAL = 200;
const PUBLIC_APP_CHANGE_COALESCE_MS = 120;
const PUBLIC_APP_HEARTBEAT_MS = 25_000;

export function attachPublicApp(app: Express, store: Store, appConnections?: AppConnectionsService): PublicAppHandle {
  const readLimiter = new BoundedRateLimiter({ windowMs: 60_000, max: 120 });
  const writeLimiter = new BoundedRateLimiter({ windowMs: 60_000, max: 20 });
  const activeCleanups = new Set<() => void>();
  const streamsByIp = new Map<string, number>();

  /* The bridge's open handshake: the app's bound databases and public-enabled
   *  connections (metadata only — never secret headers or baseUrl credentials). */
  app.get("/api/public/:token/apps/:appId", (req: Request, res: Response) => {
    readLimiter.consume(clientIpFromRequest(req));
    const { owner, app: appPage, bindings } = sharedApp(store, String(req.params.token), String(req.params.appId));
    if (!appPage.app?.enabled) fail(404, "小应用尚未启用。", "not_found");
    const appScope = store.page(owner, appPage.id)?.scope;
    const connections = appConnections && appScope ? appConnections.listPublicConnections(appPage.id, appScope) : [];
    res.json({
      databases: bindings.map((binding) => ({
        ...binding,
        title: store.page(owner, binding.id)?.page?.title ?? binding.id,
      })),
      connections,
    });
  });

  app.post("/api/public/:token/apps/:appId/fetch", async (req: Request, res: Response, next) => {
    try {
      if (!appConnections) fail(404, "外部连接代理未启用。", "not_found");
      const raw = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
      const connectionName = safeKey.parse(raw.connection);
      const { connection: _c, ...rest } = raw;
      const input = appFetchInputSchema.parse(rest);
      const ip = clientIpFromRequest(req);
      if (input.method !== "GET" && input.method !== "HEAD") {
        writeLimiter.consume(ip, "外部写入请求过于频繁，请稍后再试。");
      } else {
        readLimiter.consume(ip);
      }
      const { owner, app: appPage } = sharedApp(store, String(req.params.token), String(req.params.appId));
      if (!appPage.app?.enabled) fail(404, "小应用尚未启用。", "not_found");
      const appScope = store.page(owner, appPage.id)?.scope;
      if (!appScope) fail(404, "小应用不存在。", "not_found");
      const result = await appConnections.fetchForApp(appPage.id, appScope, connectionName, input, { isPublic: true });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  /* Live change stream for a public app's bound databases. Only emits
   *  { databaseId, at } signals — never row contents — and re-validates
   *  the share and bindings on every commit. */
  app.get("/api/public/:token/apps/:appId/events", (req: Request, res: Response) => {
    const ip = clientIpFromRequest(req);
    readLimiter.consume(ip);
    const token = String(req.params.token);
    const appPageId = String(req.params.appId);
    const initial = sharedApp(store, token, appPageId);
    if (!initial.app.app?.enabled) fail(404, "小应用尚未启用。", "not_found");
    const perIp = streamsByIp.get(ip) ?? 0;
    if (perIp >= MAX_PUBLIC_APP_STREAMS_PER_IP || activeCleanups.size >= MAX_PUBLIC_APP_STREAMS_GLOBAL) {
      fail(429, "实时连接数已达上限，请稍后再试。", "too_many_streams");
    }

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();
    res.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`);

    const knownRowToDb = new Map<string, string>();
    const seedKnown = (owner: Actor, bindings: AppBinding[]) => {
      const boundSet = new Set(bindings.filter((b) => b.read || b.write).map((b) => b.id));
      if (!boundSet.size) return;
      const pages = store.pagesState(owner);
      for (const page of Object.values(pages)) {
        if (page.parent_id && boundSet.has(page.parent_id)) {
          knownRowToDb.set(page.id, page.parent_id);
        }
      }
    };
    seedKnown(initial.owner, initial.bindings);

    let closed = false;
    const dirty = new Set<string>();
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let unsubCommit = () => {};

    const cleanup = () => {
      if (closed) return;
      closed = true;
      activeCleanups.delete(cleanup);
      const count = (streamsByIp.get(ip) ?? 1) - 1;
      if (count <= 0) streamsByIp.delete(ip);
      else streamsByIp.set(ip, count);
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = undefined; }
      if (heartbeat) { clearInterval(heartbeat); heartbeat = undefined; }
      dirty.clear();
      unsubCommit();
      if (!res.writableEnded) {
        try { res.end(); } catch { /* ignore */ }
      }
    };

    activeCleanups.add(cleanup);
    streamsByIp.set(ip, perIp + 1);

    const scheduleEmit = (dbIds: Set<string>) => {
      if (closed || !dbIds.size) return;
      for (const dbId of dbIds) dirty.add(dbId);
      if (flushTimer) return;
      flushTimer = setTimeout(() => {
        flushTimer = undefined;
        if (closed || res.writableEnded) return;
        const at = Date.now();
        const batch = [...dirty];
        dirty.clear();
        for (const databaseId of batch) {
          try {
            res.write(`event: change\ndata: ${JSON.stringify({ databaseId, at })}\n\n`);
          } catch {
            cleanup();
            return;
          }
        }
      }, PUBLIC_APP_CHANGE_COALESCE_MS);
    };

    unsubCommit = store.collaboration.onCommit((notification) => {
      if (closed) return;
      let current: { owner: Actor; app: NotePage; bindings: AppBinding[] };
      try {
        current = sharedApp(store, token, appPageId);
      } catch {
        cleanup();
        return;
      }
      if (!current.app.app?.enabled) {
        cleanup();
        return;
      }
      const activeIds = new Set(current.bindings.filter((b) => b.read || b.write).map((b) => b.id));
      if (!activeIds.size) return;

      const touched = new Set<string>();
      if (notification.events.length === 0) {
        const scopeSet = new Set(notification.scopes);
        for (const dbId of activeIds) {
          try {
            const dbFound = store.page(current.owner, dbId);
            if (dbFound && scopeSet.has(dbFound.scope)) touched.add(dbId);
          } catch { /* database missing or archived */ }
        }
      } else {
        for (const ev of notification.events) {
          if (activeIds.has(ev.pageId)) {
            touched.add(ev.pageId);
            continue;
          }
          const prevDb = knownRowToDb.get(ev.pageId);
          if (prevDb && activeIds.has(prevDb)) {
            touched.add(prevDb);
          }
          if (ev.type === "removed") {
            knownRowToDb.delete(ev.pageId);
            continue;
          }
          try {
            const rowFound = store.page(current.owner, ev.pageId);
            const parentId = rowFound?.page?.parent_id;
            if (parentId && activeIds.has(parentId)) {
              touched.add(parentId);
              knownRowToDb.set(ev.pageId, parentId);
            } else if (prevDb) {
              knownRowToDb.delete(ev.pageId);
            }
          } catch {
            if (prevDb) knownRowToDb.delete(ev.pageId);
          }
        }
      }
      scheduleEmit(touched);
    });

    heartbeat = setInterval(() => {
      if (closed || res.writableEnded) { cleanup(); return; }
      try { res.write(": ping\n\n"); } catch { cleanup(); }
    }, PUBLIC_APP_HEARTBEAT_MS);

    req.on("close", cleanup);
    res.on("close", cleanup);
  });

  app.post("/api/public/:token/apps/:appId/data", (req: Request, res: Response) => {
    const call = dataCall.parse(req.body ?? {});
    const wantsWrite = call.op === "rows.create" || call.op === "rows.update";
    const ip = clientIpFromRequest(req);
    if (wantsWrite) writeLimiter.consume(ip, "写入请求过于频繁，请稍后再试。");
    else readLimiter.consume(ip);
    const token = String(req.params.token);
    const appPageId = String(req.params.appId);
    const { owner, app: appPage, bindings } = sharedApp(store, token, appPageId);
    if (!appPage.app?.enabled) fail(404, "小应用尚未启用。", "not_found");
    const args = call.args ?? {};
    const wantsRead = call.op === "schema" || call.op === "rows.list" || call.op === "rows.query" || wantsWrite;
    const { db, binding } = boundDb(store, owner, bindings, args);
    if (wantsRead && !binding.read && !binding.write) fail(403, "该数据源未授予读取权限。", "forbidden");
    if (wantsWrite && !binding.write) fail(403, "该数据源未授予写入权限。", "forbidden");

    switch (call.op) {
      case "schema": {
        const dto = store.pageDto(owner, db.page.id);
        res.json({ id: dto.id, title: dto.title, revision: dto.revision, properties: db.config.properties ?? [], views: db.config.views ?? [] });
        return;
      }
      case "rows.list":
      case "rows.query": {
        const { db: _db, requestId: _rid, ...rest } = args;
        const input = z.object({
          viewId: safeKey.optional(), filter: z.unknown().optional(), filters: z.unknown().optional(),
          sorts: z.unknown().optional(), query: z.string().max(10000).default(""),
          offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(1000).default(100),
        }).strict().parse(rest);
        const view = input.viewId ? db.config.views.find((item) => item.id === input.viewId) : db.config.views[0];
        if (!view) fail(404, "视图不存在。", "not_found");
        if (input.filter) checkFilter(input.filter as NonNullable<DatabaseView["filter"]>, db.config);
        if (input.filters) checkFilters(input.filters as NonNullable<DatabaseView["filters"]>, db.config);
        if (input.sorts) checkSorts(input.sorts as NonNullable<DatabaseView["sorts"]>, db.config);
        /* check* above already validated these shapes against the config. */
        const actual: DatabaseView = { ...view,
          ...(input.filters !== undefined ? { filter: undefined, filters: input.filters as DatabaseView["filters"] }
            : input.filter !== undefined ? { filter: (input.filter as DatabaseView["filter"]) ?? undefined } : {}),
          ...(input.sorts !== undefined ? { sorts: input.sorts as DatabaseView["sorts"] } : {}) };
        const rows = viewRows(db.rows, actual, db.config.properties, input.query, (pageId) => db.pages[pageId]?.title);
        const selected = rows.slice(input.offset, input.offset + input.limit);
        const hasMore = input.offset + selected.length < rows.length;
        res.json({ databaseId: db.page.id, revision: store.revision(db.scope, db.page.id), rows: selected.map((row) => rowDto(store, owner, row.id, db.config)), total: rows.length, hasMore, nextOffset: hasMore ? input.offset + selected.length : null });
        return;
      }
      case "rows.create": {
        const { db: _db, ...rest } = args;
        const input = createRowSchema.parse({ ...rest, requestId: call.requestId ?? args.requestId });
        mutation(store, () => owner, req, res, input, () => db, (who, target) => {
          checkRevision(store, target.scope, target.page.id, input.baseRevision);
          const patch = rowPatch(store, who, target, input);
          const kept: Record<string, string> | undefined = patch.properties
            ? Object.fromEntries(Object.entries(patch.properties as Record<string, string | null>).filter(([, value]) => value !== null)) as Record<string, string>
            : undefined;
          if (kept) patch.properties = kept;
          const pageId = createPage(store, who, target.scope, "document", target.page.id, input.title ?? "", input.text, { ...patch, row_order: Date.now() });
          const peers = kept ? relationPeers(store, who, target, pageId, undefined, kept) : [];
          if (peers.length) commit(store, who, peers);
          return { status: 201, body: rowDto(store, who, pageId, target.config), scope: target.scope, pageIds: [target.page.id, pageId, ...peers.map((write) => write.id)] };
        });
        return;
      }
      case "rows.update": {
        const { db: _db, rowId: rawRowId, ...rest } = args;
        const input = updateRowSchema.parse({ ...rest, requestId: call.requestId ?? args.requestId });
        const rowId = safeKey.parse(rawRowId);
        mutation(store, () => owner, req, res, input, (who) => {
          const found = activePage(store, who, rowId, true);
          if (found.scope !== db.scope || found.page.parent_id !== db.page.id || found.page.kind !== "document") fail(400, "条目不属于此数据库。", "bad_request");
          return { db, row: found };
        }, (who, { db: target, row }) => {
          checkRevision(store, target.scope, target.page.id, input.databaseRevision);
          checkRevision(store, target.scope, rowId, input.baseRevision);
          const patch = rowPatch(store, who, target, input);
          const normalized = patch.properties as Record<string, string | null> | undefined;
          const peers = normalized ? relationPeers(store, who, target, rowId, row.page.properties, normalized) : [];
          commit(store, who, [pagePatch(store, who, target.scope, rowId, patch), ...peers], [rowId]);
          return { status: 200, body: rowDto(store, who, rowId, target.config), scope: target.scope, pageIds: [target.page.id, rowId, ...peers.map((write) => write.id)] };
        });
        return;
      }
    }
  });

  return {
    stop() {
      for (const cleanup of [...activeCleanups]) cleanup();
    },
  };
}
