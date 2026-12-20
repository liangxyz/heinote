import {
  extractMentionedAgentTokenIds,
  extractMentionedPageIds,
  extractMentionedUserIds,
  formatChatPlainText,
  supportsPageChat,
  type ChatMessageDto,
  type ChatMessageSource,
  type ChatPageListResponse,
  type ChatPageQuotesResponse,
  type ChatRealtimeEvent,
} from "../src/core/page-chat.ts";
import { pageName } from "../src/core/block-tree.ts";
import { asAuthor, fail, id, type Actor, type Store } from "./store.ts";
import type { ChatWebhookEventInput } from "./webhooks.ts";
import {
  blockQuoteCounts,
  chatActorTokenId,
  createMessageSchema,
  DEFAULT_LIMIT,
  externalScope,
  extractTitleFromRecord,
  fold,
  MAX_LIMIT,
  nowIso,
  parse,
  patchMessageSchema,
  reactionSchema,
  readSchema,
  resolveAuthorName,
  workspacePermissions,
  type ChatAgentRuntimeDeps,
  type MessageRow,
} from "./page-chat-types.ts";
import { hydrateMessages, hydrateQuoteItems, validateAndNormalizeAttachments } from "./page-chat-hydrate.ts";
import { listMentionableAgentsForScope } from "./page-chat-queries.ts";

export interface MessageWindowResult {
  rows: MessageRow[];
  hasMore: boolean;
  nextBefore: string | null;
}

export function queryAroundMessageWindow(
  store: Store,
  scope: string,
  pageId: string,
  aroundId: string,
  limit: number,
): MessageWindowResult {
  const anchor = store.one(
    "SELECT * FROM page_messages WHERE scope=? AND page_id=? AND id=?",
    scope,
    pageId,
    aroundId,
  ) as MessageRow | undefined;
  if (!anchor) fail(404, "目标聊天消息不存在。", "not_found");
  const half = Math.max(1, Math.floor((limit - 1) / 2));
  const beforeFetched = store.all(
    `SELECT * FROM page_messages
     WHERE scope=? AND page_id=?
       AND (created_at < ? OR (created_at = ? AND id < ?))
     ORDER BY created_at DESC, id DESC
     LIMIT ?`,
    scope,
    pageId,
    String(anchor.created_at),
    String(anchor.created_at),
    String(anchor.id),
    half + 1,
  ) as MessageRow[];
  const hasMore = beforeFetched.length > half;
  const beforeRows = (hasMore ? beforeFetched.slice(0, half) : beforeFetched).reverse();
  const afterRows = store.all(
    `SELECT * FROM page_messages
     WHERE scope=? AND page_id=?
       AND (created_at > ? OR (created_at = ? AND id > ?))
     ORDER BY created_at ASC, id ASC
     LIMIT ?`,
    scope,
    pageId,
    String(anchor.created_at),
    String(anchor.created_at),
    String(anchor.id),
    limit - 1 - beforeRows.length,
  ) as MessageRow[];
  const rows = [...beforeRows, anchor, ...afterRows];
  return { rows, hasMore, nextBefore: hasMore && rows[0] ? String(rows[0].id) : null };
}

export function queryBeforeMessageWindow(
  store: Store,
  scope: string,
  pageId: string,
  beforeId: string,
  limit: number,
): MessageWindowResult {
  const cursor = store.one(
    "SELECT created_at, id FROM page_messages WHERE scope=? AND page_id=? AND id=?",
    scope,
    pageId,
    beforeId,
  );
  if (!cursor) return { rows: [], hasMore: false, nextBefore: null };
  const fetched = store.all(
    `SELECT * FROM page_messages
     WHERE scope=? AND page_id=?
       AND (created_at < ? OR (created_at = ? AND id < ?))
     ORDER BY created_at DESC, id DESC
     LIMIT ?`,
    scope,
    pageId,
    String(cursor.created_at),
    String(cursor.created_at),
    String(cursor.id),
    limit + 1,
  ) as MessageRow[];
  const hasMore = fetched.length > limit;
  const rows = (hasMore ? fetched.slice(0, limit) : fetched).reverse();
  return { rows, hasMore, nextBefore: hasMore && rows[0] ? String(rows[0].id) : null };
}

export function queryLatestMessageWindow(
  store: Store,
  scope: string,
  pageId: string,
  limit: number,
): MessageWindowResult {
  const fetched = store.all(
    "SELECT * FROM page_messages WHERE scope=? AND page_id=? ORDER BY created_at DESC, id DESC LIMIT ?",
    scope,
    pageId,
    limit + 1,
  ) as MessageRow[];
  const hasMore = fetched.length > limit;
  const rows = (hasMore ? fetched.slice(0, limit) : fetched).reverse();
  return { rows, hasMore, nextBefore: hasMore && rows[0] ? String(rows[0].id) : null };
}

function queryWorkspaceMessageWindow(
  store: Store,
  scope: string,
  pageId: string,
  options: { before?: string; after?: string; around?: string; pinnedOnly?: boolean },
  query: string,
  limit: number,
): MessageWindowResult {
  if (options.pinnedOnly) {
    const rows = store.all(
      "SELECT * FROM page_messages WHERE scope=? AND page_id=? AND pinned=1 ORDER BY pinned_at DESC, created_at DESC LIMIT ?",
      scope,
      pageId,
      limit,
    ) as MessageRow[];
    return { rows, hasMore: false, nextBefore: null };
  }
  if (options.around) return queryAroundMessageWindow(store, scope, pageId, options.around, limit);
  if (query) {
    const allRows = store.all(
      "SELECT * FROM page_messages WHERE scope=? AND page_id=? ORDER BY created_at DESC, id DESC",
      scope,
      pageId,
    ) as MessageRow[];
    const matched = allRows.filter((row) => {
      const plain = formatChatPlainText(
        String(row.body ?? ""),
        (pid) => {
          const rec = store.record(scope, "pages", pid);
          return rec ? extractTitleFromRecord(rec) : null;
        },
        (uid, fb) => store.userById(uid)?.displayName || fb || "用户",
      );
      return fold(plain).includes(query)
        || fold(String(row.quote_preview ?? "")).includes(query)
        || fold(resolveAuthorName(store, row)).includes(query);
    });
    const hasMore = matched.length > limit;
    const rows = matched.slice(0, limit).reverse();
    return { rows, hasMore, nextBefore: hasMore && rows[0] ? String(rows[0].id) : null };
  }
  if (options.before) return queryBeforeMessageWindow(store, scope, pageId, options.before, limit);
  if (options.after) {
    const cursor = store.one(
      "SELECT created_at, id FROM page_messages WHERE scope=? AND page_id=? AND id=?",
      scope,
      pageId,
      options.after,
    );
    if (!cursor) return { rows: [], hasMore: false, nextBefore: null };
    const rows = store.all(
      `SELECT * FROM page_messages
       WHERE scope=? AND page_id=?
         AND (created_at > ? OR (created_at = ? AND id > ?))
       ORDER BY created_at ASC, id ASC
       LIMIT ?`,
      scope,
      pageId,
      String(cursor.created_at),
      String(cursor.created_at),
      String(cursor.id),
      limit,
    ) as MessageRow[];
    return { rows, hasMore: false, nextBefore: null };
  }
  return queryLatestMessageWindow(store, scope, pageId, limit);
}

/** Lightweight read-only list of all quoted block anchors in a workspace page's
 *  chat room. Never mutates read cursors (`page_chat_reads`). */
export function listPageQuotes(
  store: Store,
  who: Actor,
  pageId: string,
): ChatPageQuotesResponse {
  const { scope, page } = store.page(who, pageId);
  if (!supportsPageChat(page.kind)) fail(400, "该类型页面不支持聊天室。", "chat_unsupported");
  const trash = store.pageTrashState(scope, pageId);
  if (trash.purging) fail(404, "页面不存在。", "not_found");

  const rows = store.all(
    `SELECT * FROM page_messages
     WHERE scope=? AND page_id=? AND quote_block_id IS NOT NULL
     ORDER BY created_at ASC, id ASC`,
    scope,
    pageId,
  ) as MessageRow[];
  const totalCount = Number(
    store.one("SELECT COUNT(*) AS n FROM page_messages WHERE scope=? AND page_id=?", scope, pageId)?.n ?? 0,
  );
  const readRow = store.one(
    "SELECT last_read_at FROM page_chat_reads WHERE user_id=? AND scope=? AND page_id=?",
    who.user.id,
    scope,
    pageId,
  );
  const lastReadAt = readRow ? String(readRow.last_read_at) : "";

  return {
    pageId,
    scope: externalScope(scope),
    totalCount,
    quotes: hydrateQuoteItems(store, rows, {
      scope,
      viewerUserId: who.user.id,
      lastReadAt,
      publicMode: false,
    }),
  };
}

export function listPageMessages(
  store: Store,
  who: Actor,
  pageId: string,
  options: { limit?: number; before?: string; after?: string; around?: string; q?: string; pinnedOnly?: boolean } = {},
  runtime?: ChatAgentRuntimeDeps,
): ChatPageListResponse {
  const { scope, page } = store.page(who, pageId);
  if (!supportsPageChat(page.kind)) fail(400, "该类型页面不支持聊天室。", "chat_unsupported");
  const trash = store.pageTrashState(scope, pageId);
  if (trash.purging) fail(404, "页面不存在。", "not_found");

  const perms = workspacePermissions(store, who, scope, pageId, trash.archived);
  const limit = Math.min(Math.max(Number(options.limit) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  const query = options.q?.trim() ? fold(options.q.trim()) : "";
  const { rows, hasMore, nextBefore } = queryWorkspaceMessageWindow(store, scope, pageId, options, query, limit);

  const pinnedRows = store.all(
    "SELECT * FROM page_messages WHERE scope=? AND page_id=? AND pinned=1 ORDER BY pinned_at DESC, created_at DESC",
    scope,
    pageId,
  ) as MessageRow[];
  const totalCount = Number(
    store.one("SELECT COUNT(*) AS n FROM page_messages WHERE scope=? AND page_id=?", scope, pageId)?.n ?? 0,
  );
  const readRow = store.one(
    "SELECT last_read_at, last_read_message_id FROM page_chat_reads WHERE user_id=? AND scope=? AND page_id=?",
    who.user.id,
    scope,
    pageId,
  );
  const lastReadAt = readRow ? String(readRow.last_read_at) : "";
  const unreadCount = Number(
    store.one(
      `SELECT COUNT(*) AS n FROM page_messages
       WHERE scope=? AND page_id=?
         AND (? = '' OR created_at > ?)
         AND NOT (author_user_id=? AND author_token_id IS NULL)`,
      scope,
      pageId,
      lastReadAt,
      lastReadAt,
      who.user.id,
    )?.n ?? 0,
  );

  const hydrateCtx = {
    scope,
    viewerUserId: who.user.id,
    viewerActor: who,
    canManage: perms.canManage,
    canPin: perms.canPin,
    canEditOwn: perms.canPost,
    publicMode: false,
    isTokenSseOnline: runtime?.isTokenSseOnline,
    runners: runtime?.runners,
  };

  return {
    pageId,
    scope: externalScope(scope),
    messages: hydrateMessages(store, rows, hydrateCtx),
    pinnedMessages: hydrateMessages(store, pinnedRows, hydrateCtx),
    hasMore,
    nextBefore,
    totalCount,
    unreadCount,
    lastReadMessageId: readRow?.last_read_message_id ? String(readRow.last_read_message_id) : null,
    blockCounts: blockQuoteCounts(store, scope, pageId),
    canPost: perms.canPost,
    canUpload: perms.canUpload,
    canManage: perms.canManage,
    canMentionMembers: perms.canMentionMembers,
    publicChatOpen: perms.publicChatOpen,
    agents: listMentionableAgentsForScope(store, who, scope, perms.canMentionMembers, runtime),
    activeRuns: runtime?.runners?.listActiveRuns(scope, pageId) ?? [],
  };
}

function resolveReplyAndAgentHop(
  store: Store,
  scope: string,
  pageId: string,
  who: Actor,
  replyToId: string | null | undefined,
): { replyToAuthorId: string | null; replyToTokenId: string | null; agentHop: number } {
  let replyToAuthorId: string | null = null;
  let replyToTokenId: string | null = null;
  let replyToAgentHop: number | null = null;
  if (replyToId) {
    const target = store.one(
      "SELECT id, author_user_id, author_token_id, agent_hop FROM page_messages WHERE scope=? AND page_id=? AND id=?",
      scope,
      pageId,
      replyToId,
    );
    if (!target) fail(404, "被回复的消息不存在。", "reply_not_found");
    replyToAuthorId = String(target.author_user_id);
    replyToTokenId = target.author_token_id ? String(target.author_token_id) : null;
    replyToAgentHop = target.author_token_id ? Number(target.agent_hop ?? 1) : 0;
  }

  let agentHop = 0;
  if (who.tokenId) {
    if (replyToAgentHop !== null) {
      agentHop = replyToAgentHop + 1;
    } else {
      const latest = store.one(
        "SELECT author_token_id, agent_hop FROM page_messages WHERE scope=? AND page_id=? ORDER BY created_at DESC, id DESC LIMIT 1",
        scope,
        pageId,
      );
      agentHop = latest?.author_token_id ? Math.max(1, Number(latest.agent_hop ?? 1)) + 1 : 1;
    }
  }
  return { replyToAuthorId, replyToTokenId, agentHop };
}

export function postWorkspaceMessage(
  store: Store,
  who: Actor,
  pageId: string,
  rawInput: unknown,
  emit?: (canonicalScope: string, event: ChatRealtimeEvent) => void,
  onWebhookEvent?: (event: ChatWebhookEventInput) => void,
  runtime?: ChatAgentRuntimeDeps,
): ChatMessageDto {
  const input = parse(createMessageSchema, rawInput ?? {});
  const { scope, page } = store.page(who, pageId);
  if (!supportsPageChat(page.kind)) fail(400, "该类型页面不支持聊天室。", "chat_unsupported");
  const trash = store.pageTrashState(scope, pageId);
  if (trash.purging) fail(404, "页面不存在。", "not_found");
  if (trash.archived) fail(409, "回收站中的页面无法发送消息，请先恢复。", "archived");

  const perms = workspacePermissions(store, who, scope, pageId, false);
  if (!perms.canPost) fail(403, "当前权限为仅查看，无法在此页面聊天室发言。", "forbidden");
  if (input.attachments.length && !perms.canUpload) {
    fail(403, "当前角色仅支持发送文字消息，不能上传聊天附件。", "forbidden");
  }

  const trimmedBody = input.body.trim();
  if (!trimmedBody && !input.attachments.length) {
    fail(400, "消息内容与附件不能同时为空。", "empty_message");
  }

  const { replyToAuthorId, replyToTokenId, agentHop } = resolveReplyAndAgentHop(store, scope, pageId, who, input.replyToId);
  const attachments = validateAndNormalizeAttachments(store, who, scope, input.attachments);
  const mentionedPages = extractMentionedPageIds(trimmedBody);
  const mentionedUsers = perms.canMentionMembers ? extractMentionedUserIds(trimmedBody) : [];
  const mentionedAgents = perms.canMentionMembers ? extractMentionedAgentTokenIds(trimmedBody) : [];
  const mentions = [
    ...mentionedPages.map((pid) => ({ kind: "page", pageId: pid })),
    ...mentionedUsers.map((uid) => ({ kind: "user", userId: uid })),
    ...mentionedAgents.map((tid) => ({ kind: "agent", tokenId: tid })),
  ];

  const messageId = id();
  const createdAt = nowIso();
  const authorTokenId = chatActorTokenId(who) ?? null;
  const authorName = asAuthor(who);
  const authorAvatar = authorTokenId ? (who.avatar ?? null) : (who.user.avatarUrl ?? null);
  const source: ChatMessageSource = perms.role === "viewer" ? "public" : "workspace";
  const serializedQuoteSnapshot = input.quoteBlockId && input.quoteSnapshot
    ? JSON.stringify(input.quoteSnapshot)
    : null;

  store.transaction(() => {
    store.db.prepare(
      `INSERT INTO page_messages(
        id, scope, page_id, author_user_id, author_token_id, author_name, author_avatar,
        source, body, mentions_json, attachments_json, reply_to_id, quote_block_id, quote_preview,
        quote_snapshot_json, pinned, agent_hop, created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)`,
    ).run(
      messageId,
      scope,
      pageId,
      who.user.id,
      authorTokenId,
      authorName,
      authorAvatar,
      source,
      trimmedBody,
      JSON.stringify(mentions),
      JSON.stringify(attachments),
      input.replyToId ?? null,
      input.quoteBlockId ?? null,
      input.quotePreview?.trim() || null,
      serializedQuoteSnapshot,
      agentHop,
      createdAt,
    );
    if (!who.tokenId) {
      store.db.prepare(
        `INSERT INTO page_chat_reads(user_id, scope, page_id, last_read_at, last_read_message_id)
         VALUES(?,?,?,?,?)
         ON CONFLICT(user_id, scope, page_id) DO UPDATE SET last_read_at=excluded.last_read_at, last_read_message_id=excluded.last_read_message_id`,
      ).run(who.user.id, scope, pageId, createdAt, messageId);
    }
  });

  const row = store.one("SELECT * FROM page_messages WHERE id=?", messageId) as MessageRow;
  const [dto] = hydrateMessages(store, [row], {
    scope,
    viewerUserId: who.user.id,
    viewerActor: who,
    canManage: perms.canManage,
    canPin: perms.canPin,
    canEditOwn: perms.canPost,
    publicMode: false,
    isTokenSseOnline: runtime?.isTokenSseOnline,
    runners: runtime?.runners,
  });
  runtime?.runners?.markTokenReplied(authorTokenId ?? undefined, pageId);

  emit?.(scope, {
    type: "chat_event",
    action: "created",
    scope: externalScope(scope),
    pageId,
    messageId,
    message: dto,
    source,
    authorUserId: who.user.id,
    authorName: dto.author.name,
    excerpt: (dto.plainText || (dto.attachments[0] ? `[附件] ${dto.attachments[0].name}` : "")).slice(0, 100),
    mentionedUserIds: mentionedUsers,
    mentionedAgentTokenIds: mentionedAgents,
    replyToAuthorId,
  });

  onWebhookEvent?.({
    canonicalScope: scope,
    pageId,
    pageTitle: pageName(page) || "Untitled",
    pageKind: page.kind,
    message: dto,
    source,
    senderUserId: who.user.id,
    senderTokenId: authorTokenId,
    mentionedAgentTokenIds: mentionedAgents,
    replyToTokenId,
    agentHop,
  });

  return dto;
}

export function updateWorkspaceMessage(
  store: Store,
  who: Actor,
  pageId: string,
  messageId: string,
  rawInput: unknown,
  emit?: (canonicalScope: string, event: ChatRealtimeEvent) => void,
): ChatMessageDto {
  const input = parse(patchMessageSchema, rawInput ?? {});
  const { scope, page } = store.page(who, pageId);
  if (!supportsPageChat(page.kind)) fail(400, "该类型页面不支持聊天室。", "chat_unsupported");
  const trash = store.pageTrashState(scope, pageId);
  if (trash.archived || trash.purging) fail(409, "回收站中的页面无法修改聊天消息。", "archived");

  const perms = workspacePermissions(store, who, scope, pageId, false);
  const existing = store.one(
    "SELECT * FROM page_messages WHERE scope=? AND page_id=? AND id=?",
    scope,
    pageId,
    messageId,
  ) as MessageRow | undefined;
  if (!existing) fail(404, "消息不存在。", "not_found");

  if (!perms.canPin) fail(403, "只有可编辑成员可以置顶或取消置顶消息。", "forbidden");
  store.db.prepare(
    "UPDATE page_messages SET pinned=?, pinned_at=?, pinned_by=? WHERE id=?",
  ).run(input.pinned ? 1 : 0, input.pinned ? nowIso() : null, input.pinned ? who.user.id : null, messageId);

  const updated = store.one("SELECT * FROM page_messages WHERE id=?", messageId) as MessageRow;
  const [dto] = hydrateMessages(store, [updated], {
    scope,
    viewerUserId: who.user.id,
    viewerActor: who,
    canManage: perms.canManage,
    canPin: perms.canPin,
    canEditOwn: perms.canPost,
    publicMode: false,
  });

  emit?.(scope, {
    type: "chat_event",
    action: "updated",
    scope: externalScope(scope),
    pageId,
    messageId,
    message: dto,
  });

  return dto;
}

export function deleteWorkspaceMessage(
  store: Store,
  who: Actor,
  pageId: string,
  messageId: string,
  emit?: (canonicalScope: string, event: ChatRealtimeEvent) => void,
): { ok: true; messageId: string } {
  const { scope, page } = store.page(who, pageId);
  if (!supportsPageChat(page.kind)) fail(400, "该类型页面不支持聊天室。", "chat_unsupported");
  const trash = store.pageTrashState(scope, pageId);
  if (trash.archived || trash.purging) fail(409, "回收站中的页面无法删除聊天消息。", "archived");

  const perms = workspacePermissions(store, who, scope, pageId, false);
  const existing = store.one(
    "SELECT * FROM page_messages WHERE scope=? AND page_id=? AND id=?",
    scope,
    pageId,
    messageId,
  ) as MessageRow | undefined;
  if (!existing) fail(404, "消息不存在。", "not_found");

  const selfChatTokenId = chatActorTokenId(who);
  const isOwn = String(existing.author_user_id) === who.user.id
    && (selfChatTokenId ? existing.author_token_id === selfChatTokenId : !existing.author_token_id || perms.canManage);
  if (!perms.canManage && !(perms.canPost && isOwn)) {
    fail(403, "没有删除该消息的权限。", "forbidden");
  }

  store.db.prepare("DELETE FROM page_messages WHERE id=?").run(messageId);
  emit?.(scope, {
    type: "chat_event",
    action: "deleted",
    scope: externalScope(scope),
    pageId,
    messageId,
  });
  return { ok: true, messageId };
}

export function toggleWorkspaceReaction(
  store: Store,
  who: Actor,
  pageId: string,
  messageId: string,
  rawInput: unknown,
  emit?: (canonicalScope: string, event: ChatRealtimeEvent) => void,
): ChatMessageDto {
  const { emoji } = parse(reactionSchema, rawInput ?? {});
  const { scope, page } = store.page(who, pageId);
  if (!supportsPageChat(page.kind)) fail(400, "该类型页面不支持聊天室。", "chat_unsupported");
  const trash = store.pageTrashState(scope, pageId);
  if (trash.archived || trash.purging) fail(409, "回收站中的页面无法回应消息。", "archived");

  const perms = workspacePermissions(store, who, scope, pageId, false);
  if (!perms.canPost) fail(403, "当前权限为仅查看，无法回应消息。", "forbidden");

  const existing = store.one(
    "SELECT * FROM page_messages WHERE scope=? AND page_id=? AND id=?",
    scope,
    pageId,
    messageId,
  ) as MessageRow | undefined;
  if (!existing) fail(404, "消息不存在。", "not_found");

  const reacted = store.one(
    "SELECT 1 FROM page_message_reactions WHERE message_id=? AND user_id=? AND emoji=?",
    messageId,
    who.user.id,
    emoji,
  );
  if (reacted) {
    store.db.prepare("DELETE FROM page_message_reactions WHERE message_id=? AND user_id=? AND emoji=?")
      .run(messageId, who.user.id, emoji);
  } else {
    store.db.prepare("INSERT INTO page_message_reactions(message_id, user_id, emoji, created_at) VALUES(?,?,?,?)")
      .run(messageId, who.user.id, emoji, nowIso());
  }

  const updated = store.one("SELECT * FROM page_messages WHERE id=?", messageId) as MessageRow;
  const [dto] = hydrateMessages(store, [updated], {
    scope,
    viewerUserId: who.user.id,
    viewerActor: who,
    canManage: perms.canManage,
    canPin: perms.canPin,
    canEditOwn: perms.canPost,
    publicMode: false,
  });

  emit?.(scope, {
    type: "chat_event",
    action: "reaction",
    scope: externalScope(scope),
    pageId,
    messageId,
    message: dto,
  });
  return dto;
}

export function markPageChatRead(
  store: Store,
  who: Actor,
  pageId: string,
  rawInput?: unknown,
): { ok: true; pageId: string; lastReadAt: string; lastReadMessageId: string | null } {
  const input = rawInput ? parse(readSchema, rawInput) : {};
  const { scope, page } = store.page(who, pageId);
  if (!supportsPageChat(page.kind)) fail(400, "该类型页面不支持聊天室。", "chat_unsupported");

  let targetAt = nowIso();
  let targetId: string | null = null;
  if (input.messageId) {
    const msg = store.one("SELECT id, created_at FROM page_messages WHERE scope=? AND page_id=? AND id=?", scope, pageId, input.messageId);
    if (msg) {
      targetAt = String(msg.created_at);
      targetId = String(msg.id);
    }
  } else {
    const latest = store.one(
      "SELECT id, created_at FROM page_messages WHERE scope=? AND page_id=? ORDER BY created_at DESC, id DESC LIMIT 1",
      scope,
      pageId,
    );
    if (latest) {
      targetAt = String(latest.created_at);
      targetId = String(latest.id);
    }
  }

  store.db.prepare(
    `INSERT INTO page_chat_reads(user_id, scope, page_id, last_read_at, last_read_message_id)
     VALUES(?,?,?,?,?)
     ON CONFLICT(user_id, scope, page_id) DO UPDATE SET
       last_read_at = CASE WHEN excluded.last_read_at > page_chat_reads.last_read_at THEN excluded.last_read_at ELSE page_chat_reads.last_read_at END,
       last_read_message_id = COALESCE(excluded.last_read_message_id, page_chat_reads.last_read_message_id)`,
  ).run(who.user.id, scope, pageId, targetAt, targetId);

  return { ok: true, pageId, lastReadAt: targetAt, lastReadMessageId: targetId };
}
