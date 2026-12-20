import type { Express, Request, Response } from "express";
import { z } from "zod";
import { normalizeChatMode } from "../src/core/page-chat.ts";
import type { StoredFile } from "../src/core/types.ts";
import { serveStoredFile } from "./file-uploads.ts";
import { chatCountsForPages, publicChatFileRefs } from "./page-chat.ts";
import { normalizeSharePresentation, normalizeShareSlug } from "./public-meta.ts";
import { BoundedRateLimiter, clientIpFromRequest } from "./rate-limit.ts";
import { viewerStateForPublicShare } from "./share-join-requests.ts";
import { fail, id, secret, type Actor, type Row, type Store, type User } from "./store.ts";

const text = (value: unknown) => (typeof value === "string" ? value : "");
const currentTime = () => new Date().toISOString();
const parse = <T extends z.ZodType>(schema: T, input: unknown): z.infer<T> => schema.parse(input);

export interface ShareRoutesDeps {
  store: Store;
  actor: (req: Request) => Actor;
  sessionUser: (req: Request) => User | undefined;
  registrationAllowed: () => boolean;
  githubEnabled: boolean;
  notifyJoinRequestsUpdated: (userId: string) => void;
}

function ensureShareSlugAvailable(store: Store, slug: string | null, excludeShareId?: string) {
  if (!slug) return;
  const conflict = store.one("SELECT id FROM shares WHERE slug=? OR token=? LIMIT 1", slug, slug);
  if (conflict && String(conflict.id) !== excludeShareId) {
    fail(409, "该短链已被占用，请换一个名称。", "conflict");
  }
}

function shareDto(store: Store, row: Row) {
  const slug = row.slug ? String(row.slug) : null;
  const token = String(row.token);
  const presentation = normalizeSharePresentation(row.presentation);
  const homeShareId = store.siteHomeShareId();
  return {
    id: row.id,
    token,
    slug,
    url: `/s/${slug ?? token}`,
    pageId: row.page_id,
    createdAt: row.created_at,
    allowJoin: Number(row.allow_join ?? 1) !== 0,
    chatMode: normalizeChatMode(row.chat_mode),
    presentation,
    isSiteHome: Boolean(homeShareId && homeShareId === String(row.id)),
  };
}

export function buildPublicDocumentResponse(
  deps: Pick<ShareRoutesDeps, "store" | "registrationAllowed" | "githubEnabled">,
  token: string,
  viewerUser: User | undefined,
  preloaded?: ReturnType<Store["published"]>,
) {
  const { store, registrationAllowed, githubEnabled } = deps;
  const published = preloaded ?? store.published(token);
  const share = store.shareByKey(token);
  if (!share) fail(404, "分享链接已失效。", "not_found");
  const owner = store.userById(String(share.user_id));
  if (!owner) fail(404, "分享链接已失效。", "not_found");
  const chatMode = normalizeChatMode(share.chat_mode);
  const presentation = normalizeSharePresentation(share.presentation);
  const homeShareId = store.siteHomeShareId();
  const chatCounts = chatMode === "hidden"
    ? {}
    : chatCountsForPages(store, published.scope, published.pages.map((p) => p.id));
  return {
    title: published.title,
    pages: published.pages,
    share: {
      token: String(share.token),
      slug: share.slug ? String(share.slug) : null,
      pageId: String(share.page_id),
      allowJoin: presentation === "site" ? false : Number(share.allow_join ?? 1) !== 0,
      chatMode,
      presentation,
      isSiteHome: Boolean(homeShareId && homeShareId === String(share.id)),
      chatCounts,
      owner: {
        displayName: owner.displayName,
        handle: owner.handle,
        avatarUrl: owner.avatarUrl?.startsWith("http") ? owner.avatarUrl : null,
      },
      registrationOpen: registrationAllowed(),
      githubEnabled,
    },
    viewer: viewerStateForPublicShare(store, share, published.scope, viewerUser),
  };
}

function handleCreateShare(deps: ShareRoutesDeps, req: Request, res: Response): void {
  const { store, actor } = deps;
  const who = actor(req);
  const { pageId, allowJoin, chatMode, slug: rawSlug, presentation: rawPresentation, isSiteHome } = parse(z.object({
    pageId: z.string(),
    allowJoin: z.boolean().optional(),
    chatMode: z.enum(["open", "readonly", "hidden"]).optional(),
    slug: z.string().nullable().optional(),
    presentation: z.enum(["share", "site"]).optional(),
    isSiteHome: z.boolean().optional(),
  }), req.body);
  const { scope, page } = store.page(who, pageId);
  if (page.kind === "memo") fail(400, "闪念需先转为正式页面后再公开分享。", "bad_request");
  if (page.kind === "todo") fail(400, "待办不支持公开分享。", "bad_request");
  if (store.knowledgeBases.get(scope)) fail(403, "团队知识库页面不能公开分享。", "forbidden");
  if (!scope.startsWith("user:") && store.role(who, scope) !== "owner") fail(403, "只有所有者可以公开分享。");
  if (isSiteHome !== undefined) {
    if (who.tokenAccess !== undefined || who.user.siteRole !== "admin") {
      fail(403, "只有站点管理员可以设置站点公开首页。", "forbidden");
    }
  }
  const slug = normalizeShareSlug(rawSlug);
  const presentation = normalizeSharePresentation(rawPresentation);
  const row = {
    id: id(),
    token: secret(),
    slug,
    created_at: currentTime(),
    allow_join: allowJoin === false ? 0 : 1,
    chat_mode: chatMode ?? "open",
    presentation,
    page_id: pageId,
  };
  store.transaction(() => {
    ensureShareSlugAvailable(store, slug);
    store.db.prepare("INSERT INTO shares(id,token,slug,user_id,scope,page_id,created_at,allow_join,chat_mode,presentation) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(row.id, row.token, row.slug, who.user.id, scope, pageId, row.created_at, row.allow_join, row.chat_mode, row.presentation);
    if (isSiteHome === true) store.setSiteHomeShare(row.id);
  });
  res.status(201).json(shareDto(store, row));
}

function handlePatchShare(deps: ShareRoutesDeps, req: Request, res: Response): void {
  const { store, actor } = deps;
  const who = actor(req);
  if (who.tokenAccess !== undefined) fail(403, "公开分享设置使用浏览器登录会话。", "forbidden");
  const shareId = text(req.params.id);
  const patch = parse(z.object({
    allowJoin: z.boolean().optional(),
    chatMode: z.enum(["open", "readonly", "hidden"]).optional(),
    slug: z.string().nullable().optional(),
    presentation: z.enum(["share", "site"]).optional(),
    isSiteHome: z.boolean().optional(),
  }).strict().refine(
    (v) => v.allowJoin !== undefined || v.chatMode !== undefined || v.slug !== undefined || v.presentation !== undefined || v.isSiteHome !== undefined,
    { message: "请提供要更新的设置。" },
  ), req.body);
  const existing = store.one("SELECT * FROM shares WHERE id=? AND user_id=?", shareId, who.user.id);
  if (!existing) fail(404, "公开链接不存在。", "not_found");
  if (patch.isSiteHome !== undefined && who.user.siteRole !== "admin") {
    fail(403, "只有站点管理员可以设置站点公开首页。", "forbidden");
  }
  const nextAllowJoin = patch.allowJoin !== undefined ? (patch.allowJoin ? 1 : 0) : Number(existing.allow_join ?? 1);
  const nextChatMode = patch.chatMode ?? normalizeChatMode(existing.chat_mode);
  const nextSlug = patch.slug !== undefined ? normalizeShareSlug(patch.slug) : (existing.slug ? String(existing.slug) : null);
  const nextPresentation = patch.presentation !== undefined ? normalizeSharePresentation(patch.presentation) : normalizeSharePresentation(existing.presentation);
  store.transaction(() => {
    if (patch.slug !== undefined) ensureShareSlugAvailable(store, nextSlug, shareId);
    store.db.prepare("UPDATE shares SET allow_join=?, chat_mode=?, slug=?, presentation=? WHERE id=? AND user_id=?")
      .run(nextAllowJoin, nextChatMode, nextSlug, nextPresentation, shareId, who.user.id);
    if (patch.isSiteHome === true) store.setSiteHomeShare(shareId);
    else if (patch.isSiteHome === false && store.siteHomeShareId() === shareId) store.setSiteHomeShare(null);
  });
  res.json(shareDto(store, store.one("SELECT * FROM shares WHERE id=?", shareId)!));
}

export function attachShareRoutes(app: Express, deps: ShareRoutesDeps): void {
  const { store, actor, sessionUser, notifyJoinRequestsUpdated } = deps;
  const publicReadLimiter = new BoundedRateLimiter({ windowMs: 60_000, max: 240 });

  app.get("/api/shares", (req, res) => {
    const who = actor(req);
    const pageId = req.query.pageId ? text(req.query.pageId) : "";
    res.json((pageId
      ? store.all("SELECT * FROM shares WHERE user_id=? AND page_id=?", who.user.id, pageId)
      : store.all("SELECT * FROM shares WHERE user_id=?", who.user.id)).map((row) => shareDto(store, row)));
  });

  app.post("/api/shares", (req, res) => handleCreateShare(deps, req, res));
  app.patch("/api/shares/:id", (req, res) => handlePatchShare(deps, req, res));

  app.delete("/api/shares/:id", (req, res) => {
    const who = actor(req);
    const shareId = text(req.params.id);
    const revoked = store.transaction(() => {
      const info = store.db.prepare(
        "UPDATE share_join_requests SET status='revoked', resolved_at=? WHERE share_id=? AND owner_id=? AND status='pending'",
      ).run(currentTime(), shareId, who.user.id);
      const deleted = store.db.prepare("DELETE FROM shares WHERE id=? AND user_id=?").run(shareId, who.user.id);
      if (Number(deleted.changes) > 0 && store.siteHomeShareId() === shareId) {
        store.setSiteHomeShare(null);
      }
      return Number(info.changes) > 0;
    });
    if (revoked) notifyJoinRequestsUpdated(who.user.id);
    res.json({ ok: true });
  });

  app.get("/api/public/:token", (req, res) => {
    publicReadLimiter.consume(clientIpFromRequest(req));
    res.json(buildPublicDocumentResponse(deps, text(req.params.token), sessionUser(req)));
  });

  app.get("/api/public/:token/files", (req, res) => {
    publicReadLimiter.consume(clientIpFromRequest(req));
    const token = text(req.params.token);
    const { pages, scope: publishedScope, fileRefsByPath } = store.publishedWithFiles(token);
    const path = text(req.query.path);
    const share = store.shareByKey(token);
    let file: StoredFile | undefined = fileRefsByPath.get(path);
    if (!file && share && normalizeChatMode(share.chat_mode) !== "hidden") {
      file = publicChatFileRefs(store, publishedScope, pages.map((p) => p.id))
        .find((ref) => ref.path === path || ref.preview === path);
    }
    if (!file) fail(404, "附件不属于此分享。");
    const publisher = share && store.userById(String(share.user_id));
    if (!publisher) fail(404, "分享链接已失效。");
    if (!file.space && file.owner !== publisher.id) fail(403, "此附件未移入分享空间。");
    const fileScope = store.scope({ user: publisher }, file.space ?? "personal");
    if (fileScope !== publishedScope) fail(403, "附件必须先移入发布页面所在的空间。");
    serveStoredFile(req, res, store, fileScope, path, { defaultName: file.name, publicCache: true });
  });
}
