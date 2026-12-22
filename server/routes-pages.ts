import type { Express, Request, Response } from "express";
import { z } from "zod";
import type { LoadedNotePage } from "../src/core/types.ts";
import { restoredPage } from "../src/core/versions.ts";
import {
  createDocumentPage,
  createDocumentPageWithScope,
  createPageInputSchema,
  exportPageMarkdown,
  exportPageRaw,
  listAgentPages,
  listAgentSpaces,
  patchDocumentPage,
  resolveTargetScopeForCreate,
} from "./agent-pages.ts";
import { getAgentSlides, getAgentSlideSvg, mutateAgentSlides } from "./agent-slides.ts";
import { activePage, mutation } from "./mutation.ts";
import { asAuthor, fail, type Actor, type Store } from "./store.ts";
import { recordTokenEvent } from "./token-identity.ts";

const text = (value: unknown) => (typeof value === "string" ? value : "");
const currentTime = () => new Date().toISOString();
const parse = <T extends z.ZodType>(schema: T, input: unknown): z.infer<T> => schema.parse(input);

function handleEnableAppPage(store: Store, actor: (req: Request) => Actor, req: Request, res: Response): void {
  const input = parse(z.object({ requestId: z.string().min(1).max(256), baseRevision: z.string().min(1).max(100) }).strict(), req.body);
  mutation(
    store,
    actor,
    req,
    res,
    input,
    (who) => activePage(store, who, text(req.params.id), true),
    (who, found) => {
      const { page, scope } = found;
      if (page.kind !== "app") fail(400, "只有应用页面可以启用源码。", "bad_request");
      if (store.revision(scope, page.id) !== input.baseRevision) fail(409, "页面已被修改。请重新读取。", "conflict");
      const draft = page.app?.draft;
      if (!draft || !draft.trim()) fail(400, "没有可启用的草稿。", "bad_request");
      store.checkpoint(who, page.id, "启用应用源码前");
      const next: LoadedNotePage = { ...page, block_tree: page.block_tree, updated_at: currentTime(), updated_by: asAuthor(who), app: { ...page.app, enabled: draft } };
      delete next.app!.draft;
      store.savePage(scope, next, who, "启用了应用源码");
      recordTokenEvent(store.db, who.tokenId, { action: "edit", pageId: page.id, pageTitle: next.title });
      return { status: 200, body: store.pageDto(who, page.id), scope, pageIds: [page.id] };
    },
  );
}

function handleRestorePageVersion(store: Store, actor: (req: Request) => Actor, req: Request, res: Response): void {
  const who = actor(req);
  const pageId = text(req.params.id);
  const { versionId, baseRevision } = parse(z.object({ versionId: z.string(), baseRevision: z.string().optional() }), req.body);
  store.transaction(() => {
    const { page, scope } = store.page(who, pageId);
    store.scope(who, scope.startsWith("user:") ? "personal" : scope, true);
    if (baseRevision && store.revision(scope, pageId) !== baseRevision) fail(409, "页面已有新修改。请重新检查后恢复。", "conflict");
    const version = store.pageVersions(who, pageId)[versionId];
    if (!version) fail(404, "版本不存在。");
    store.checkpoint(who, pageId, "恢复前", { restored: true });
    const restored: LoadedNotePage = restoredPage(version.snapshot, page) as LoadedNotePage;
    restored.updated_at = currentTime();
    restored.updated_by = asAuthor(who);
    store.savePage(scope, restored, who, "恢复了历史版本");
    store.collaboration.reset(scope, pageId);
    recordTokenEvent(store.db, who.tokenId, { action: "restore", pageId, pageTitle: restored.title, versionId: version.id });
  });
  res.json(store.pageDto(who, pageId));
}

export function attachV1PageRoutes(
  app: Express,
  deps: { store: Store; actor: (req: Request) => Actor },
): void {
  const { store, actor } = deps;

  app.get("/api/v1/spaces", (req, res) => res.json(listAgentSpaces(store, actor(req))));
  app.get("/api/v1/pages", (req, res) => res.json(listAgentPages(store, actor(req), req.query)));

  app.post("/api/v1/pages", (req, res) => {
    const input = createPageInputSchema.parse(req.body);
    if (!input.requestId) {
      res.status(201).json(createDocumentPage(store, actor(req), input));
      return;
    }
    mutation(
      store,
      actor,
      req,
      res,
      input as typeof input & { requestId: string },
      (who) => resolveTargetScopeForCreate(store, who, input),
      (who) => {
        const created = createDocumentPageWithScope(store, who, input);
        return { status: 201, body: created.dto, scope: created.scope, pageIds: [created.pageId] };
      },
    );
  });

  app.get("/api/v1/pages/:id", (req, res) => res.json(store.pageDto(actor(req), text(req.params.id))));
  app.get("/api/v1/pages/:id/markdown", (req, res) => res.json(exportPageMarkdown(store, actor(req), text(req.params.id))));
  app.get("/api/v1/pages/:id/raw", (req, res) => res.json(exportPageRaw(store, actor(req), text(req.params.id))));
  app.get("/api/v1/pages/:id/slides", (req, res) => {
    const slideRef = typeof req.query.slide === "string" && req.query.slide.trim() ? req.query.slide.trim() : undefined;
    res.json(getAgentSlides(store, actor(req), text(req.params.id), slideRef));
  });
  app.get("/api/v1/pages/:id/slides/:slideRef/svg", (req, res) => {
    const svg = getAgentSlideSvg(store, actor(req), text(req.params.id), text(req.params.slideRef));
    res.type("image/svg+xml; charset=utf-8").send(svg);
  });
  app.post("/api/v1/pages/:id/slides", (req, res) => {
    const pageId = text(req.params.id);
    if (typeof req.body?.requestId === "string" && req.body.requestId.trim()) {
      mutation(
        store,
        actor,
        req,
        res,
        req.body,
        (who) => activePage(store, who, pageId, true),
        (who, found) => ({
          status: 200,
          body: mutateAgentSlides(store, who, pageId, req.body),
          scope: found.scope,
          pageIds: [pageId],
        }),
      );
      return;
    }
    res.json(mutateAgentSlides(store, actor(req), pageId, req.body));
  });
  app.patch("/api/v1/pages/:id", (req, res) => res.json(patchDocumentPage(store, actor(req), text(req.params.id), req.body)));
  app.post("/api/v1/pages/:id/enable", (req, res) => handleEnableAppPage(store, actor, req, res));

  app.get("/api/v1/pages/:id/versions", (req, res) => {
    const who = actor(req);
    const pageId = text(req.params.id);
    res.json(Object.values(store.pageVersions(who, pageId)).sort((a, b) => a.created_at.localeCompare(b.created_at)));
  });

  app.get("/api/v1/pages/:id/events", (req, res) => res.json(store.pageEvents(actor(req), text(req.params.id))));

  app.post("/api/v1/pages/:id/checkpoint", (req, res) => {
    const who = actor(req);
    const pageId = text(req.params.id);
    const summary = text(req.body?.summary).trim().slice(0, 200) || "手动保存";
    const pinned = req.body?.pinned === true;
    const version = store.transaction(() => {
      const made = store.checkpoint(who, pageId, summary, { pinned });
      const title = made.snapshot.title ?? "";
      recordTokenEvent(store.db, who.tokenId, { action: "checkpoint", pageId, pageTitle: title, versionId: made?.id });
      return made;
    });
    res.json(version);
  });

  app.delete("/api/v1/pages/:id/versions/:versionId", (req, res) => {
    const who = actor(req);
    const pageId = text(req.params.id);
    const versionId = text(req.params.versionId);
    const result = store.transaction(() => {
      const deleted = store.deleteVersion(who, pageId, versionId);
      recordTokenEvent(store.db, who.tokenId, { action: "delete", pageId, pageTitle: deleted.pageTitle, versionId });
      return { deleted: true, id: versionId };
    });
    res.json(result);
  });

  app.post("/api/v1/pages/:id/restore", (req, res) => handleRestorePageVersion(store, actor, req, res));
}
