import type { z } from "zod";
import {
  extractMentionedAgentTokenIds,
  extractMentionedPageIds,
  extractMentionedUserIds,
  formatChatPlainText,
  redactPrivatePagesInBody,
  type ChatBlockQuoteItem,
  type ChatMessageDto,
  type ChatReactionSummary,
  type ChatReplyPreview,
  type ChatResolvedAgent,
  type ChatResolvedPage,
  type ChatResolvedUser,
} from "../src/core/page-chat.ts";
import { pageName } from "../src/core/block-tree.ts";
import type { NotePage, StoredFile } from "../src/core/types.ts";
import { fail, type Actor, type Row, type Store, type User } from "./store.ts";
import {
  chatActorTokenId,
  extractTitleFromRecord,
  parseQuoteSnapshot,
  resolveAuthorAvatar,
  resolveAuthorName,
  safeJsonParse,
  sanitizePublicAvatar,
  type HydrateMessagesContext,
  type MessageRow,
  type storedFileSchema,
} from "./page-chat-types.ts";

export function hydrateQuoteItems(
  store: Store,
  rows: MessageRow[],
  options: {
    scope: string;
    viewerUserId: string | null;
    lastReadAt: string;
    publicMode: boolean;
    publicAllowedPages?: Map<string, NotePage>;
  },
): ChatBlockQuoteItem[] {
  const allowedIds = options.publicAllowedPages ? new Set(options.publicAllowedPages.keys()) : null;
  const pageTitleCache = new Map<string, string | null>();
  const resolvePageTitle = (pid: string): string | null => {
    if (options.publicMode) {
      const p = options.publicAllowedPages?.get(pid);
      return p ? (pageName(p) || "Untitled") : null;
    }
    if (pageTitleCache.has(pid)) return pageTitleCache.get(pid) ?? null;
    const rec = store.record(options.scope, "pages", pid);
    const title = rec ? extractTitleFromRecord(rec) : null;
    pageTitleCache.set(pid, title);
    return title;
  };

  const out: ChatBlockQuoteItem[] = [];
  for (const row of rows) {
    const blockId = row.quote_block_id ? String(row.quote_block_id) : "";
    if (!blockId) continue;
    const snapshot = parseQuoteSnapshot(row.quote_snapshot_json);
    const quotePreview = row.quote_preview ? String(row.quote_preview) : "";
    const selected = (snapshot?.selected || quotePreview).trim();
    const rawBody = String(row.body ?? "");
    const safeBody = options.publicMode && allowedIds ? redactPrivatePagesInBody(rawBody, allowedIds) : rawBody;
    const plain = formatChatPlainText(
      safeBody,
      resolvePageTitle,
      (uid, fb) => store.userById(uid)?.displayName || fb || "用户",
      (tid, fb) => {
        const tok = store.one("SELECT name FROM tokens WHERE id=?", tid);
        return tok ? String(tok.name) : (fb || "Agent");
      },
    );
    const files = safeJsonParse<StoredFile[]>(row.attachments_json, []);
    const excerpt = (plain || (files[0] ? `[附件] ${files[0].name}` : "")).slice(0, 180);
    const createdAt = String(row.created_at);
    const isOwnHuman = Boolean(
      options.viewerUserId && String(row.author_user_id) === options.viewerUserId && !row.author_token_id,
    );
    const unread = !options.publicMode
      && Boolean(options.viewerUserId)
      && !isOwnHuman
      && (!options.lastReadAt || createdAt > options.lastReadAt);

    out.push({
      messageId: String(row.id),
      blockId,
      selected,
      quotePreview: quotePreview || selected,
      quoteSnapshot: snapshot,
      author: {
        userId: String(row.author_user_id),
        tokenId: row.author_token_id ? String(row.author_token_id) : null,
        name: resolveAuthorName(store, row),
        avatarUrl: resolveAuthorAvatar(store, row, options.publicMode),
        isAgent: Boolean(row.author_token_id),
      },
      source: row.source === "public" ? "public" : "workspace",
      excerpt,
      createdAt,
      unread,
    });
  }
  return out;
}

function batchReactionsByMessage(
  store: Store,
  msgIds: readonly string[],
  getUser: (uid: string) => User | undefined,
): Map<string, Map<string, Array<{ id: string; name: string }>>> {
  const reactionsByMsg = new Map<string, Map<string, Array<{ id: string; name: string }>>>();
  for (let i = 0; i < msgIds.length; i += 400) {
    const chunk = msgIds.slice(i, i + 400);
    const marks = chunk.map(() => "?").join(",");
    const reactionRows = store.all(
      `SELECT message_id, user_id, emoji FROM page_message_reactions WHERE message_id IN (${marks}) ORDER BY created_at ASC`,
      ...chunk,
    );
    for (const rr of reactionRows) {
      const mid = String(rr.message_id);
      const uid = String(rr.user_id);
      const emoji = String(rr.emoji);
      let emojiMap = reactionsByMsg.get(mid);
      if (!emojiMap) { emojiMap = new Map(); reactionsByMsg.set(mid, emojiMap); }
      let users = emojiMap.get(emoji);
      if (!users) { users = []; emojiMap.set(emoji, users); }
      const u = getUser(uid);
      users.push({ id: uid, name: u?.displayName || "用户" });
    }
  }
  return reactionsByMsg;
}

function batchReplyTargets(store: Store, scope: string, replyIds: readonly string[]): Map<string, MessageRow> {
  const replyMap = new Map<string, MessageRow>();
  for (let i = 0; i < replyIds.length; i += 400) {
    const chunk = replyIds.slice(i, i + 400);
    const marks = chunk.map(() => "?").join(",");
    const found = store.all(
      `SELECT * FROM page_messages WHERE scope=? AND id IN (${marks})`,
      scope,
      ...chunk,
    ) as MessageRow[];
    for (const r of found) replyMap.set(String(r.id), r);
  }
  return replyMap;
}

interface MentionResolvers {
  resolvePage: (pid: string) => ChatResolvedPage;
  resolveUser: (uid: string, fallbackName?: string) => ChatResolvedUser;
  resolveAgent: (tokenId: string, fallbackName?: string) => ChatResolvedAgent;
}

function createMentionResolvers(
  store: Store,
  context: HydrateMessagesContext,
  getUser: (uid: string) => User | undefined,
): MentionResolvers {
  const resolvePage = (pid: string): ChatResolvedPage => {
    if (context.publicMode) {
      const pubPage = context.publicAllowedPages?.get(pid);
      if (!pubPage) {
        return { id: "", title: "未公开页面", icon: "", accessible: false, privateRedacted: true };
      }
      return {
        id: pubPage.id,
        title: pageName(pubPage) || "Untitled",
        icon: typeof pubPage.icon === "string" ? pubPage.icon : "",
        accessible: true,
      };
    }
    if (context.viewerActor) {
      const located = store.locatePage(context.viewerActor, pid);
      if (located) {
        const canonical = store.scope(context.viewerActor, located.scope);
        const rec = store.record(canonical, "pages", pid);
        if (rec && !rec.purging) {
          return {
            id: pid,
            title: extractTitleFromRecord(rec),
            icon: typeof rec.icon === "string" ? rec.icon : "",
            accessible: true,
          };
        }
      }
    }
    return { id: pid, title: "不可访问页面", icon: "", accessible: false };
  };

  const resolveUser = (uid: string, fallbackName?: string): ChatResolvedUser => {
    const u = getUser(uid);
    if (!u) {
      return { id: uid, handle: "", displayName: fallbackName || "用户", avatarUrl: null };
    }
    return {
      id: u.id,
      handle: context.publicMode ? "" : u.handle,
      displayName: u.displayName,
      avatarUrl: context.publicMode ? sanitizePublicAvatar(u.avatarUrl) : u.avatarUrl,
    };
  };

  const agentCache = new Map<string, Row | null>();
  const resolveAgent = (tokenId: string, fallbackName?: string): ChatResolvedAgent => {
    if (context.publicMode) {
      return {
        tokenId: "",
        name: fallbackName || "Agent",
        avatar: "initial",
        ownerUserId: "",
        active: false,
      };
    }
    if (!agentCache.has(tokenId)) {
      const row = store.one(
        "SELECT id, user_id, name, display_name, avatar, webhook_enabled, webhook_url FROM tokens WHERE id=?",
        tokenId,
      );
      agentCache.set(tokenId, row ?? null);
    }
    const row = agentCache.get(tokenId);
    if (!row) {
      if (tokenId.startsWith("ra_")) {
        const live = context.runners?.resolveAgentMeta(tokenId);
        if (live) return live;
        const rrow = store.one("SELECT id, user_id, display_name, avatar FROM runner_agents WHERE id=?", tokenId);
        if (rrow) {
          return {
            tokenId: String(rrow.id),
            name: String(rrow.display_name || fallbackName || "Agent"),
            avatar: rrow.avatar == null ? "initial" : String(rrow.avatar),
            ownerUserId: String(rrow.user_id),
            active: false,
          };
        }
      }
      return {
        tokenId,
        name: fallbackName || "Agent",
        avatar: "initial",
        ownerUserId: "",
        active: false,
      };
    }
    return {
      tokenId: String(row.id),
      name: String(row.display_name || row.name),
      avatar: row.avatar == null ? "initial" : String(row.avatar),
      ownerUserId: String(row.user_id),
      active: (Number(row.webhook_enabled ?? 0) === 1 && Boolean(row.webhook_url))
        || Boolean(context.isTokenSseOnline?.(tokenId)),
    };
  };

  return { resolvePage, resolveUser, resolveAgent };
}

function buildReplyPreview(
  store: Store,
  replyToId: string,
  target: MessageRow | undefined,
  context: HydrateMessagesContext,
  publicAllowedIds: Set<string> | null,
  resolvers: MentionResolvers,
): ChatReplyPreview {
  if (!target) {
    return { id: replyToId, authorName: "", excerpt: "原消息已删除", deleted: true };
  }
  const targetBody = context.publicMode && publicAllowedIds
    ? redactPrivatePagesInBody(String(target.body ?? ""), publicAllowedIds)
    : String(target.body ?? "");
  const targetPlain = formatChatPlainText(
    targetBody,
    (pid) => {
      if (context.publicMode) {
        const p = context.publicAllowedPages?.get(pid);
        return p ? (pageName(p) || "Untitled") : null;
      }
      const resolved = resolvers.resolvePage(pid);
      return resolved.accessible ? resolved.title : null;
    },
    (uid, fb) => resolvers.resolveUser(uid, fb).displayName,
    (tid, fb) => resolvers.resolveAgent(tid, fb).name,
  );
  const targetFiles = safeJsonParse<StoredFile[]>(target.attachments_json, []);
  const fallbackExcerpt = targetFiles.length ? `[附件] ${targetFiles[0].name}` : "";
  return {
    id: String(target.id),
    authorName: resolveAuthorName(store, target),
    excerpt: (targetPlain || fallbackExcerpt).slice(0, 120),
    deleted: false,
  };
}

export function hydrateMessages(
  store: Store,
  rows: MessageRow[],
  context: HydrateMessagesContext,
): ChatMessageDto[] {
  if (!rows.length) return [];

  const msgIds = rows.map((r) => String(r.id));
  const replyIds = [...new Set(rows.map((r) => r.reply_to_id).filter((v): v is string => Boolean(v)))];
  const userCache = new Map<string, User | undefined>();
  const getUser = (uid: string): User | undefined => {
    if (!userCache.has(uid)) userCache.set(uid, store.userById(uid));
    return userCache.get(uid);
  };

  const reactionsByMsg = batchReactionsByMessage(store, msgIds, getUser);
  const replyMap = batchReplyTargets(store, context.scope, replyIds);
  const publicAllowedIds = context.publicAllowedPages ? new Set(context.publicAllowedPages.keys()) : null;
  const resolvers = createMentionResolvers(store, context, getUser);

  return rows.map((row) => {
    const mid = String(row.id);
    const rawBody = String(row.body ?? "");
    const safeBody = context.publicMode && publicAllowedIds
      ? redactPrivatePagesInBody(rawBody, publicAllowedIds)
      : rawBody;

    const resolvedPages: Record<string, ChatResolvedPage> = {};
    for (const pid of extractMentionedPageIds(safeBody)) resolvedPages[pid] = resolvers.resolvePage(pid);
    const resolvedUsers: Record<string, ChatResolvedUser> = {};
    for (const uid of extractMentionedUserIds(safeBody)) resolvedUsers[uid] = resolvers.resolveUser(uid);
    const resolvedAgents: Record<string, ChatResolvedAgent> = {};
    for (const tid of extractMentionedAgentTokenIds(safeBody)) resolvedAgents[tid] = resolvers.resolveAgent(tid);

    const plainText = formatChatPlainText(
      safeBody,
      (pid) => resolvedPages[pid]?.accessible ? resolvedPages[pid].title : null,
      (uid, fb) => resolvedUsers[uid]?.displayName || fb || "用户",
      (tid, fb) => resolvedAgents[tid]?.name || fb || "Agent",
    );
    const attachments = safeJsonParse<StoredFile[]>(row.attachments_json, []);
    const replyTo = row.reply_to_id
      ? buildReplyPreview(store, String(row.reply_to_id), replyMap.get(String(row.reply_to_id)), context, publicAllowedIds, resolvers)
      : null;

    const emojiMap = reactionsByMsg.get(mid);
    const reactions: ChatReactionSummary[] = [];
    if (emojiMap) {
      for (const [emoji, users] of emojiMap) {
        reactions.push({
          emoji,
          count: users.length,
          reacted: Boolean(context.viewerUserId && users.some((u) => u.id === context.viewerUserId)),
          users,
        });
      }
    }

    const viewerChatTokenId = chatActorTokenId(context.viewerActor);
    const isOwn = Boolean(
      context.viewerUserId
      && String(row.author_user_id) === context.viewerUserId
      && (viewerChatTokenId
        ? row.author_token_id === viewerChatTokenId
        : !row.author_token_id || context.canManage),
    );

    return {
      id: mid,
      pageId: String(row.page_id),
      author: {
        userId: String(row.author_user_id),
        tokenId: row.author_token_id ? String(row.author_token_id) : null,
        name: resolveAuthorName(store, row),
        avatarUrl: resolveAuthorAvatar(store, row, context.publicMode),
        isAgent: Boolean(row.author_token_id),
      },
      source: row.source === "public" ? "public" : "workspace",
      body: safeBody,
      plainText,
      attachments,
      replyToId: row.reply_to_id ? String(row.reply_to_id) : null,
      replyTo,
      quoteBlockId: row.quote_block_id ? String(row.quote_block_id) : null,
      quotePreview: row.quote_preview ? String(row.quote_preview) : null,
      quoteSnapshot: parseQuoteSnapshot(row.quote_snapshot_json),
      pinned: Number(row.pinned ?? 0) !== 0,
      pinnedAt: row.pinned_at ? String(row.pinned_at) : null,
      editedAt: row.edited_at ? String(row.edited_at) : null,
      createdAt: String(row.created_at),
      reactions,
      resolvedPages,
      resolvedUsers,
      resolvedAgents,
      canEdit: false,
      canDelete: Boolean(context.canManage || (context.canEditOwn && isOwn)),
      canPin: context.canPin,
    };
  });
}

export function validateAndNormalizeAttachments(
  store: Store,
  who: Actor,
  scope: string,
  attachments: readonly z.infer<typeof storedFileSchema>[],
): StoredFile[] {
  if (!attachments.length) return [];
  const normalized: StoredFile[] = [];
  for (const item of attachments) {
    const fileRow = store.one("SELECT type, size FROM files WHERE scope=? AND path=?", scope, item.path);
    if (!fileRow) {
      fail(400, `附件 ${item.name} 尚未上传到当前页面空间。`, "attachment_missing");
    }
    if (item.preview) {
      const previewRow = store.one("SELECT 1 FROM files WHERE scope=? AND path=?", scope, item.preview);
      if (!previewRow) fail(400, `附件预览 ${item.name} 缺失。`, "attachment_missing");
    }
    normalized.push({
      path: item.path,
      owner: item.owner || who.user.id,
      ...(scope.startsWith("user:") ? {} : { space: scope }),
      name: item.name,
      size: Number(fileRow.size ?? item.size),
      type: String(fileRow.type || item.type),
      ...(item.width !== undefined ? { width: item.width } : {}),
      ...(item.height !== undefined ? { height: item.height } : {}),
      ...(item.preview ? { preview: item.preview } : {}),
    });
  }
  return normalized;
}
