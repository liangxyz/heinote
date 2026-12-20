import type { Express, Request, Response } from "express";
import {
  extractMentionedPageIds,
  formatChatPlainText,
  normalizeChatMode,
  redactPrivatePagesInBody,
  stripAgentMentions,
  supportsPageChat,
  type ChatMessageSource,
  type ChatMode,
  type ChatPageQuotesResponse,
  type ChatRealtimeEvent,
  type PublicChatListResponse,
} from "../src/core/page-chat.ts";
import { pageName } from "../src/core/block-tree.ts";
import type { NotePage } from "../src/core/types.ts";
import { fail, id, type Store, type User } from "./store.ts";
import {
  blockQuoteCounts,
  DEFAULT_LIMIT,
  externalScope,
  fold,
  MAX_LIMIT,
  nowIso,
  parse,
  PUBLIC_POST_LIMIT,
  PUBLIC_POST_WINDOW_MS,
  PUBLIC_REACTION_LIMIT,
  publicCreateMessageSchema,
  reactionSchema,
  resolveAuthorName,
  type AttachPageChatOptions,
  type ChatAgentRuntimeDeps,
  type MessageRow,
} from "./page-chat-types.ts";
import { hydrateMessages, hydrateQuoteItems } from "./page-chat-hydrate.ts";
import {
  getChatUnreadSummary,
  listDiscoverableAgents,
  searchPublicChatMessages,
} from "./page-chat-queries.ts";
import {
  deleteWorkspaceMessage,
  listPageMessages,
  listPageQuotes,
  markPageChatRead,
  postWorkspaceMessage,
  queryAroundMessageWindow,
  queryBeforeMessageWindow,
  queryLatestMessageWindow,
  toggleWorkspaceReaction,
  updateWorkspaceMessage,
  type MessageWindowResult,
} from "./page-chat-store.ts";

interface PublicRouteContext {
  chatMode: ChatMode;
  scope: string;
  ownerId: string;
  allowedPages: Map<string, NotePage>;
  allowedIds: Set<string>;
  pageId: string;
  page: NotePage;
}

type EmitChatFn = (canonicalScope: string, event: ChatRealtimeEvent, ownerUserId?: string) => void;

function enforceRate(log: Map<string, number[]>, key: string, limit: number, message: string): void {
  const now = Date.now();
  const recent = (log.get(key) ?? []).filter((at) => now - at < PUBLIC_POST_WINDOW_MS);
  if (recent.length >= limit) {
    log.set(key, recent);
    fail(429, message, "rate_limited");
  }
  recent.push(now);
  log.set(key, recent);
}

function resolvePublicContext(store: Store, token: string, requestedPageId?: string): PublicRouteContext {
  const share = store.shareByKey(token);
  if (!share) fail(404, "分享链接已失效。", "not_found");
  const chatMode: ChatMode = normalizeChatMode(share.chat_mode);
  const published = store.published(token);
  const allowedPages = new Map<string, NotePage>(published.pages.map((p) => [p.id, p]));
  const targetPageId = requestedPageId || String(share.page_id);
  const targetPage = allowedPages.get(targetPageId);
  if (!targetPage) fail(404, "页面不属于此公开分享。", "not_found");
  if (!supportsPageChat(targetPage.kind)) fail(400, "该类型页面不支持聊天室。", "chat_unsupported");
  return {
    chatMode,
    scope: published.scope,
    ownerId: String(share.user_id),
    allowedPages,
    allowedIds: new Set(allowedPages.keys()),
    pageId: targetPageId,
    page: targetPage,
  };
}

function publicViewerRole(store: Store, scope: string, ownerId: string, viewer: User | undefined): string | null {
  if (!viewer) return null;
  if (viewer.id === ownerId) return "owner";
  if (!scope.startsWith("user:")) {
    const row = store.one("SELECT role FROM members WHERE space_id=? AND user_id=?", scope, viewer.id);
    if (row) return String(row.role);
  }
  return null;
}

function requirePublicBrowserUser(sessionUser: (req: Request) => User | undefined, req: Request): User {
  if (req.headers.authorization) fail(403, "公开分享讨论使用浏览器登录会话。", "forbidden");
  const user = sessionUser(req);
  if (!user) fail(401, "请先登录后再参与讨论。", "unauthorized");
  return user;
}

function queryPublicMessageWindow(
  store: Store,
  ctx: PublicRouteContext,
  options: { around?: string; before?: string; q: string; limit: number },
): MessageWindowResult {
  if (options.around) return queryAroundMessageWindow(store, ctx.scope, ctx.pageId, options.around, options.limit);
  if (options.q) {
    const allRows = store.all(
      "SELECT * FROM page_messages WHERE scope=? AND page_id=? ORDER BY created_at DESC, id DESC",
      ctx.scope,
      ctx.pageId,
    ) as MessageRow[];
    const matched = allRows.filter((row) => {
      const safe = redactPrivatePagesInBody(String(row.body ?? ""), ctx.allowedIds);
      const plain = formatChatPlainText(
        safe,
        (pid) => {
          const p = ctx.allowedPages.get(pid);
          return p ? (pageName(p) || "Untitled") : null;
        },
        (uid, fb) => store.userById(uid)?.displayName || fb || "用户",
      );
      return fold(plain).includes(options.q)
        || fold(String(row.quote_preview ?? "")).includes(options.q)
        || fold(resolveAuthorName(store, row)).includes(options.q);
    });
    const hasMore = matched.length > options.limit;
    const rows = matched.slice(0, options.limit).reverse();
    return { rows, hasMore, nextBefore: hasMore && rows[0] ? String(rows[0].id) : null };
  }
  if (options.before) return queryBeforeMessageWindow(store, ctx.scope, ctx.pageId, options.before, options.limit);
  return queryLatestMessageWindow(store, ctx.scope, ctx.pageId, options.limit);
}

function handlePublicListMessages(
  store: Store,
  sessionUser: (req: Request) => User | undefined,
  req: Request,
  res: Response,
): void {
  const token = String(req.params.token ?? "");
  const requestedPageId = typeof req.query.pageId === "string" ? req.query.pageId : undefined;
  const ctx = resolvePublicContext(store, token, requestedPageId);
  if (ctx.chatMode === "hidden") fail(403, "此公开链接已隐藏聊天室。", "chat_hidden");

  const viewer = sessionUser(req);
  const role = publicViewerRole(store, ctx.scope, ctx.ownerId, viewer);
  const isManager = role === "owner" || role === "admin";
  const isEditor = role === "owner" || role === "admin" || role === "editor";
  const canPost = Boolean(viewer && (ctx.chatMode === "open" || isEditor));

  const limit = Math.min(Math.max(Number(req.query.limit) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  const before = typeof req.query.before === "string" ? req.query.before : undefined;
  const around = typeof req.query.around === "string" ? req.query.around : undefined;
  const q = typeof req.query.q === "string" && req.query.q.trim() ? fold(req.query.q.trim()) : "";
  const { rows, hasMore, nextBefore } = queryPublicMessageWindow(store, ctx, { around, before, q, limit });

  const pinnedRows = store.all(
    "SELECT * FROM page_messages WHERE scope=? AND page_id=? AND pinned=1 ORDER BY pinned_at DESC, created_at DESC",
    ctx.scope,
    ctx.pageId,
  ) as MessageRow[];
  const totalCount = Number(
    store.one("SELECT COUNT(*) AS n FROM page_messages WHERE scope=? AND page_id=?", ctx.scope, ctx.pageId)?.n ?? 0,
  );
  const hydrateCtx = {
    scope: ctx.scope,
    viewerUserId: viewer?.id ?? null,
    canManage: isManager,
    canPin: false,
    canEditOwn: canPost,
    publicMode: true,
    publicAllowedPages: ctx.allowedPages,
  };

  const payload: PublicChatListResponse = {
    pageId: ctx.pageId,
    chatMode: ctx.chatMode,
    messages: hydrateMessages(store, rows, hydrateCtx),
    pinnedMessages: hydrateMessages(store, pinnedRows, hydrateCtx),
    hasMore,
    nextBefore,
    totalCount,
    blockCounts: blockQuoteCounts(store, ctx.scope, ctx.pageId),
    canPost,
    canUpload: false,
    canManage: isManager,
  };
  res.json(payload);
}

function handlePublicPostMessage(
  store: Store,
  sessionUser: (req: Request) => User | undefined,
  postRateLog: Map<string, number[]>,
  emitWorkspace: EmitChatFn,
  req: Request,
  res: Response,
): void {
  const viewer = requirePublicBrowserUser(sessionUser, req);
  const token = String(req.params.token ?? "");
  const input = parse(publicCreateMessageSchema, req.body ?? {});
  const ctx = resolvePublicContext(store, token, input.pageId);
  if (ctx.chatMode === "hidden") fail(403, "此公开链接已隐藏聊天室。", "chat_hidden");

  const role = publicViewerRole(store, ctx.scope, ctx.ownerId, viewer);
  const isEditor = role === "owner" || role === "admin" || role === "editor";
  const isManager = role === "owner" || role === "admin";
  if (ctx.chatMode === "readonly" && !isEditor) {
    fail(403, "此公开链接的聊天室仅开放查看。", "chat_readonly");
  }

  const rawTrimmed = input.body.trim();
  if (!rawTrimmed) fail(400, "请输入消息内容。", "empty_message");
  for (const pid of extractMentionedPageIds(rawTrimmed)) {
    if (!ctx.allowedIds.has(pid)) fail(403, "只能提及当前公开分享范围内的页面。", "forbidden");
  }
  if (!isEditor) {
    enforceRate(postRateLog, viewer.id, PUBLIC_POST_LIMIT, "发言过于频繁，请稍后再试。");
  }
  const cleanBody = isEditor
    ? rawTrimmed
    : stripAgentMentions(
      rawTrimmed.replace(/@\[user:[A-Za-z0-9_-]+(?::([^\]]+))?\]/g, (_m, fallback: string | undefined) => (fallback ? `@${fallback}` : "")),
    );

  let replyToAuthorId: string | null = null;
  if (input.replyToId) {
    const target = store.one("SELECT id, author_user_id FROM page_messages WHERE scope=? AND page_id=? AND id=?", ctx.scope, ctx.pageId, input.replyToId);
    if (!target) fail(404, "被回复的消息不存在。", "reply_not_found");
    replyToAuthorId = String(target.author_user_id);
  }

  const messageId = id();
  const createdAt = nowIso();
  const source: ChatMessageSource = isEditor ? "workspace" : "public";
  const mentions = extractMentionedPageIds(cleanBody).map((pid) => ({ kind: "page", pageId: pid }));
  const serializedQuoteSnapshot = input.quoteBlockId && input.quoteSnapshot
    ? JSON.stringify(input.quoteSnapshot)
    : null;

  store.transaction(() => {
    store.db.prepare(
      `INSERT INTO page_messages(
        id, scope, page_id, author_user_id, author_token_id, author_name, author_avatar,
        source, body, mentions_json, attachments_json, reply_to_id, quote_block_id, quote_preview,
        quote_snapshot_json, pinned, created_at
      ) VALUES(?,?,?,?,NULL,?,?,?,?,?,'[]',?,?,?,?,0,?)`,
    ).run(
      messageId,
      ctx.scope,
      ctx.pageId,
      viewer.id,
      viewer.displayName,
      viewer.avatarUrl ?? null,
      source,
      cleanBody,
      JSON.stringify(mentions),
      input.replyToId ?? null,
      input.quoteBlockId ?? null,
      input.quotePreview?.trim() || null,
      serializedQuoteSnapshot,
      createdAt,
    );
    if (role) {
      store.db.prepare(
        `INSERT INTO page_chat_reads(user_id, scope, page_id, last_read_at, last_read_message_id)
         VALUES(?,?,?,?,?)
         ON CONFLICT(user_id, scope, page_id) DO UPDATE SET last_read_at=excluded.last_read_at, last_read_message_id=excluded.last_read_message_id`,
      ).run(viewer.id, ctx.scope, ctx.pageId, createdAt, messageId);
    }
  });

  const row = store.one("SELECT * FROM page_messages WHERE id=?", messageId) as MessageRow;
  const [publicDto] = hydrateMessages(store, [row], {
    scope: ctx.scope,
    viewerUserId: viewer.id,
    canManage: isManager,
    canPin: false,
    canEditOwn: true,
    publicMode: true,
    publicAllowedPages: ctx.allowedPages,
  });

  emitWorkspace(ctx.scope, {
    type: "chat_event",
    action: "created",
    scope: externalScope(ctx.scope),
    pageId: ctx.pageId,
    messageId,
    message: publicDto,
    source,
    authorUserId: viewer.id,
    authorName: viewer.displayName,
    excerpt: publicDto.plainText.slice(0, 100),
    mentionedUserIds: [],
    replyToAuthorId,
  }, ctx.ownerId);

  res.status(201).json(publicDto);
}

function handlePublicDeleteMessage(
  store: Store,
  sessionUser: (req: Request) => User | undefined,
  emitWorkspace: EmitChatFn,
  req: Request,
  res: Response,
): void {
  const viewer = requirePublicBrowserUser(sessionUser, req);
  const token = String(req.params.token ?? "");
  const messageId = String(req.params.messageId ?? "");

  const existing = store.one("SELECT * FROM page_messages WHERE id=?", messageId) as MessageRow | undefined;
  if (!existing) fail(404, "消息不存在。", "not_found");
  const ctx = resolvePublicContext(store, token, String(existing.page_id));
  if (ctx.chatMode === "hidden") fail(403, "此公开链接已隐藏聊天室。", "chat_hidden");
  if (String(existing.scope) !== ctx.scope) fail(404, "消息不存在。", "not_found");

  const role = publicViewerRole(store, ctx.scope, ctx.ownerId, viewer);
  const isManager = role === "owner" || role === "admin";
  const isOwn = String(existing.author_user_id) === viewer.id && !existing.author_token_id;
  if (!isManager && !isOwn) fail(403, "没有删除该消息的权限。", "forbidden");

  store.db.prepare("DELETE FROM page_messages WHERE id=?").run(messageId);
  emitWorkspace(ctx.scope, {
    type: "chat_event",
    action: "deleted",
    scope: externalScope(ctx.scope),
    pageId: ctx.pageId,
    messageId,
  }, ctx.ownerId);
  res.json({ ok: true, messageId });
}

function handlePublicToggleReaction(
  store: Store,
  sessionUser: (req: Request) => User | undefined,
  reactionRateLog: Map<string, number[]>,
  emitWorkspace: EmitChatFn,
  req: Request,
  res: Response,
): void {
  const viewer = requirePublicBrowserUser(sessionUser, req);
  const token = String(req.params.token ?? "");
  const messageId = String(req.params.messageId ?? "");
  const { emoji } = parse(reactionSchema, req.body ?? {});

  const existing = store.one("SELECT * FROM page_messages WHERE id=?", messageId) as MessageRow | undefined;
  if (!existing) fail(404, "消息不存在。", "not_found");
  const ctx = resolvePublicContext(store, token, String(existing.page_id));
  if (ctx.chatMode === "hidden") fail(403, "此公开链接已隐藏聊天室。", "chat_hidden");
  if (String(existing.scope) !== ctx.scope) fail(404, "消息不存在。", "not_found");

  const role = publicViewerRole(store, ctx.scope, ctx.ownerId, viewer);
  const isEditor = role === "owner" || role === "admin" || role === "editor";
  const isManager = role === "owner" || role === "admin";
  if (ctx.chatMode === "readonly" && !isEditor) {
    fail(403, "此公开链接的聊天室仅开放查看。", "chat_readonly");
  }
  if (!isEditor) {
    enforceRate(reactionRateLog, viewer.id, PUBLIC_REACTION_LIMIT, "操作过于频繁，请稍后再试。");
  }

  const reacted = store.one(
    "SELECT 1 FROM page_message_reactions WHERE message_id=? AND user_id=? AND emoji=?",
    messageId,
    viewer.id,
    emoji,
  );
  if (reacted) {
    store.db.prepare("DELETE FROM page_message_reactions WHERE message_id=? AND user_id=? AND emoji=?")
      .run(messageId, viewer.id, emoji);
  } else {
    store.db.prepare("INSERT INTO page_message_reactions(message_id, user_id, emoji, created_at) VALUES(?,?,?,?)")
      .run(messageId, viewer.id, emoji, nowIso());
  }

  const updated = store.one("SELECT * FROM page_messages WHERE id=?", messageId) as MessageRow;
  const [dto] = hydrateMessages(store, [updated], {
    scope: ctx.scope,
    viewerUserId: viewer.id,
    canManage: isManager,
    canPin: false,
    canEditOwn: true,
    publicMode: true,
    publicAllowedPages: ctx.allowedPages,
  });
  emitWorkspace(ctx.scope, {
    type: "chat_event",
    action: "reaction",
    scope: externalScope(ctx.scope),
    pageId: ctx.pageId,
    messageId,
    message: dto,
  }, ctx.ownerId);
  res.json(dto);
}

function attachWorkspaceChatRoutes(
  app: Express,
  options: AttachPageChatOptions,
  runtime: ChatAgentRuntimeDeps,
  emitWorkspace: EmitChatFn,
): void {
  const { store, actor, onWebhookEvent } = options;

  app.get("/api/v1/agents", (req, res) => {
    const who = actor(req);
    const space = typeof req.query.space === "string" ? req.query.space : undefined;
    res.json(listDiscoverableAgents(store, who, space, runtime));
  });

  app.get("/api/v1/chat/unread", (req, res) => {
    res.json(getChatUnreadSummary(store, actor(req)));
  });

  app.get("/api/v1/pages/:id/chat/quotes", (req, res) => {
    const who = actor(req);
    const pageId = String(req.params.id ?? "");
    res.json(listPageQuotes(store, who, pageId));
  });

  app.get("/api/v1/pages/:id/messages", (req, res) => {
    const who = actor(req);
    const pageId = String(req.params.id ?? "");
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    const before = typeof req.query.before === "string" ? req.query.before : undefined;
    const after = typeof req.query.after === "string" ? req.query.after : undefined;
    const around = typeof req.query.around === "string" ? req.query.around : undefined;
    const q = typeof req.query.q === "string" ? req.query.q : undefined;
    const pinnedOnly = req.query.pinned === "1" || req.query.pinned === "true";
    res.json(listPageMessages(store, who, pageId, { limit, before, after, around, q, pinnedOnly }, runtime));
  });

  app.post("/api/v1/pages/:id/messages", (req, res) => {
    const who = actor(req);
    const pageId = String(req.params.id ?? "");
    res.status(201).json(
      postWorkspaceMessage(store, who, pageId, req.body, emitWorkspace, (evt) => onWebhookEvent?.(evt, req), runtime),
    );
  });

  app.patch("/api/v1/pages/:id/messages/:messageId", (req, res) => {
    const who = actor(req);
    const pageId = String(req.params.id ?? "");
    const messageId = String(req.params.messageId ?? "");
    res.json(updateWorkspaceMessage(store, who, pageId, messageId, req.body, emitWorkspace));
  });

  app.delete("/api/v1/pages/:id/messages/:messageId", (req, res) => {
    const who = actor(req);
    const pageId = String(req.params.id ?? "");
    const messageId = String(req.params.messageId ?? "");
    res.json(deleteWorkspaceMessage(store, who, pageId, messageId, emitWorkspace));
  });

  app.post("/api/v1/pages/:id/messages/:messageId/reactions", (req, res) => {
    const who = actor(req);
    const pageId = String(req.params.id ?? "");
    const messageId = String(req.params.messageId ?? "");
    res.json(toggleWorkspaceReaction(store, who, pageId, messageId, req.body, emitWorkspace));
  });

  app.post("/api/v1/pages/:id/chat/read", (req, res) => {
    const who = actor(req);
    const pageId = String(req.params.id ?? "");
    res.json(markPageChatRead(store, who, pageId, req.body));
  });
}

function attachPublicChatRoutes(
  app: Express,
  options: AttachPageChatOptions,
  emitWorkspace: EmitChatFn,
): void {
  const { store, sessionUser } = options;
  const postRateLog = new Map<string, number[]>();
  const reactionRateLog = new Map<string, number[]>();

  app.get("/api/public/:token/messages/search", (req, res) => {
    const token = String(req.params.token ?? "");
    const q = typeof req.query.q === "string" ? req.query.q : "";
    res.json({ hits: searchPublicChatMessages(store, token, q) });
  });

  app.get("/api/public/:token/chat/quotes", (req, res) => {
    const token = String(req.params.token ?? "");
    const requestedPageId = typeof req.query.pageId === "string" ? req.query.pageId : undefined;
    const ctx = resolvePublicContext(store, token, requestedPageId);
    if (ctx.chatMode === "hidden") fail(403, "此公开链接已隐藏聊天室。", "chat_hidden");

    const rows = store.all(
      `SELECT * FROM page_messages
       WHERE scope=? AND page_id=? AND quote_block_id IS NOT NULL
       ORDER BY created_at ASC, id ASC`,
      ctx.scope,
      ctx.pageId,
    ) as MessageRow[];
    const totalCount = Number(
      store.one("SELECT COUNT(*) AS n FROM page_messages WHERE scope=? AND page_id=?", ctx.scope, ctx.pageId)?.n ?? 0,
    );
    const payload: ChatPageQuotesResponse = {
      pageId: ctx.pageId,
      scope: externalScope(ctx.scope),
      totalCount,
      quotes: hydrateQuoteItems(store, rows, {
        scope: ctx.scope,
        viewerUserId: null,
        lastReadAt: "",
        publicMode: true,
        publicAllowedPages: ctx.allowedPages,
      }),
    };
    res.json(payload);
  });

  app.get("/api/public/:token/messages", (req, res) => {
    handlePublicListMessages(store, sessionUser, req, res);
  });

  app.post("/api/public/:token/messages", (req, res) => {
    handlePublicPostMessage(store, sessionUser, postRateLog, emitWorkspace, req, res);
  });

  app.delete("/api/public/:token/messages/:messageId", (req, res) => {
    handlePublicDeleteMessage(store, sessionUser, emitWorkspace, req, res);
  });

  app.post("/api/public/:token/messages/:messageId/reactions", (req, res) => {
    handlePublicToggleReaction(store, sessionUser, reactionRateLog, emitWorkspace, req, res);
  });
}

/** Attach both unified workspace/Agent routes (`/api/v1/...`) and public share
 *  chat routes (`/api/public/:token/messages...`) to the Express app. */
export function attachPageChat(app: Express, options: AttachPageChatOptions): void {
  const runtime: ChatAgentRuntimeDeps = {
    isTokenSseOnline: options.isTokenSseOnline,
    runners: options.runners,
  };
  const emitWorkspace: EmitChatFn = (canonicalScope, event, ownerUserId) => {
    options.notifyChat?.(canonicalScope, event, ownerUserId);
  };
  attachWorkspaceChatRoutes(app, options, runtime, emitWorkspace);
  attachPublicChatRoutes(app, options, emitWorkspace);
}
