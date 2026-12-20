import type { Express, Request } from "express";
import { z } from "zod";
import {
  extractMentionedAgentTokenIds,
  extractMentionedPageIds,
  extractMentionedUserIds,
  formatChatPlainText,
  normalizeChatMode,
  redactPrivatePagesInBody,
  stripAgentMentions,
  supportsPageChat,
  type ChatAgentCandidate,
  type ChatBlockQuoteItem,
  type ChatMessageDto,
  type ChatMessageSource,
  type ChatMode,
  type ChatPageListResponse,
  type ChatPageQuotesResponse,
  type ChatQuoteSnapshot,
  type ChatReactionSummary,
  type ChatRealtimeEvent,
  type ChatReplyPreview,
  type ChatResolvedAgent,
  type ChatResolvedPage,
  type ChatResolvedUser,
  type ChatUnreadItem,
  type ChatUnreadSummary,
  type PublicChatListResponse,
} from "../src/core/page-chat.ts";
import { pageName } from "../src/core/block-tree.ts";
import type { NotePage, StoredFile } from "../src/core/types.ts";
import { asAuthor, fail, id, type Actor, type Row, type Store, type User } from "./store.ts";
import { parseAllowedScopes } from "./token-identity.ts";
import type { ChatWebhookEventInput } from "./webhooks.ts";
import type { AgentRunnerHub } from "./agent-runners.ts";

const MAX_WORKSPACE_BODY = 8000;
const MAX_PUBLIC_BODY = 2000;
const MAX_ATTACHMENTS = 8;
const PUBLIC_POST_WINDOW_MS = 60_000;
const PUBLIC_POST_LIMIT = 6;
const PUBLIC_REACTION_LIMIT = 30;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

const storedFileSchema = z.object({
  path: z.string().min(1).max(512),
  owner: z.string().min(1).max(128).optional(),
  space: z.string().min(1).max(256).optional(),
  name: z.string().min(1).max(255),
  size: z.number().nonnegative().max(100 * 1024 * 1024),
  type: z.string().min(1).max(255),
  width: z.number().positive().max(20000).optional(),
  height: z.number().positive().max(20000).optional(),
  preview: z.string().min(1).max(512).optional(),
});

const quoteSnapshotSchema = z.object({
  selected: z.string().trim().min(1).max(400),
  blockText: z.string().trim().min(1).max(1200),
  sectionTitle: z.string().trim().max(160).optional(),
  before: z.string().trim().max(200).optional(),
  after: z.string().trim().max(200).optional(),
}).strict();

const createMessageSchema = z.object({
  body: z.string().max(MAX_WORKSPACE_BODY).optional().default(""),
  attachments: z.array(storedFileSchema).max(MAX_ATTACHMENTS).optional().default([]),
  replyToId: z.string().min(1).max(128).nullable().optional(),
  quoteBlockId: z.string().min(1).max(128).nullable().optional(),
  quotePreview: z.string().max(400).nullable().optional(),
  quoteSnapshot: quoteSnapshotSchema.nullable().optional(),
}).strict();

const patchMessageSchema = z.object({
  pinned: z.boolean(),
}).strict();

const reactionSchema = z.object({
  emoji: z.string().trim().min(1).max(32),
}).strict();

const readSchema = z.object({
  messageId: z.string().min(1).max(128).optional(),
}).strict();

const publicCreateMessageSchema = z.object({
  pageId: z.string().min(1).max(128).optional(),
  body: z.string().max(MAX_PUBLIC_BODY),
  replyToId: z.string().min(1).max(128).nullable().optional(),
  quoteBlockId: z.string().min(1).max(128).nullable().optional(),
  quotePreview: z.string().max(400).nullable().optional(),
  quoteSnapshot: quoteSnapshotSchema.nullable().optional(),
}).strict();

interface MessageRow extends Row {
  id: string;
  scope: string;
  page_id: string;
  author_user_id: string;
  author_token_id: string | null;
  author_name: string;
  author_avatar: string | null;
  source: string;
  body: string;
  mentions_json: string;
  attachments_json: string;
  reply_to_id: string | null;
  quote_block_id: string | null;
  quote_preview: string | null;
  quote_snapshot_json: string | null;
  pinned: number;
  pinned_at: string | null;
  pinned_by: string | null;
  edited_at: string | null;
  agent_hop?: number;
  created_at: string;
}

const nowIso = () => new Date().toISOString();

const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const result = schema.safeParse(value);
  if (!result.success) fail(400, result.error.issues[0]?.message ?? "请求参数无效。", "bad_request");
  return result.data;
};

const fold = (text: string): string => text.normalize("NFKC").toLowerCase();

const externalScope = (scope: string): string => (scope.startsWith("user:") ? "personal" : scope);

const safeJsonParse = <T>(raw: unknown, fallback: T): T => {
  if (typeof raw !== "string" || !raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
};

function sanitizePublicAvatar(avatar: string | null | undefined): string | null {
  if (!avatar) return null;
  return avatar.startsWith("http://") || avatar.startsWith("https://") ? avatar : null;
}

function pageAncestryIds(store: Store, scope: string, pageId: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  let current: string | undefined = pageId;
  while (current && !seen.has(current)) {
    seen.add(current);
    ids.push(current);
    const rec = store.record(scope, "pages", current);
    if (!rec) break;
    current = typeof rec.parent_id === "string" && rec.parent_id ? rec.parent_id : undefined;
  }
  return ids;
}

/** Whether `pageId` (or any of its ancestors in `scope`) currently has a public
 *  share link with `chat_mode = 'open'`. */
export function isPagePublicChatOpen(store: Store, scope: string, pageId: string): boolean {
  const ancestors = pageAncestryIds(store, scope, pageId);
  if (!ancestors.length) return false;
  const marks = ancestors.map(() => "?").join(",");
  return Boolean(
    store.one(
      `SELECT 1 FROM shares WHERE scope=? AND page_id IN (${marks}) AND COALESCE(chat_mode,'open')='open' LIMIT 1`,
      scope,
      ...ancestors,
    ),
  );
}

/** Collect all `StoredFile` attachments referenced by public-visible chat messages
 *  inside `pageIds` so `/api/public/:token/files` can safely serve them. */
export function publicChatFileRefs(store: Store, scope: string, pageIds: readonly string[]): StoredFile[] {
  if (!pageIds.length) return [];
  const refs: StoredFile[] = [];
  for (let i = 0; i < pageIds.length; i += 400) {
    const chunk = pageIds.slice(i, i + 400);
    const marks = chunk.map(() => "?").join(",");
    const rows = store.all(
      `SELECT attachments_json FROM page_messages WHERE scope=? AND page_id IN (${marks}) AND attachments_json != '[]'`,
      scope,
      ...chunk,
    );
    for (const row of rows) {
      const files = safeJsonParse<StoredFile[]>(row.attachments_json, []);
      for (const file of files) {
        if (file && typeof file.path === "string" && typeof file.owner === "string" && typeof file.name === "string") {
          refs.push(file);
        }
      }
    }
  }
  return refs;
}

/** Count chat messages per page in `scope` for a set of page IDs. */
export function chatCountsForPages(store: Store, scope: string, pageIds: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (let i = 0; i < pageIds.length; i += 400) {
    const chunk = pageIds.slice(i, i + 400);
    const marks = chunk.map(() => "?").join(",");
    const rows = store.all(
      `SELECT page_id, COUNT(*) AS n FROM page_messages WHERE scope=? AND page_id IN (${marks}) GROUP BY page_id`,
      scope,
      ...chunk,
    );
    for (const row of rows) {
      counts[String(row.page_id)] = Number(row.n ?? 0);
    }
  }
  return counts;
}

function parseQuoteSnapshot(rawJson: unknown): ChatQuoteSnapshot | null {
  if (!rawJson) return null;
  try {
    const raw = JSON.parse(String(rawJson)) as ChatQuoteSnapshot | null;
    if (!raw || typeof raw.selected !== "string" || typeof raw.blockText !== "string") return null;
    return raw;
  } catch {
    return null;
  }
}

/** Build `blockId -> count` map for paragraphs quoted in chat messages on a page. */
function blockQuoteCounts(store: Store, scope: string, pageId: string): Record<string, number> {
  const rows = store.all(
    "SELECT quote_block_id, COUNT(*) AS n FROM page_messages WHERE scope=? AND page_id=? AND quote_block_id IS NOT NULL GROUP BY quote_block_id",
    scope,
    pageId,
  );
  const counts: Record<string, number> = {};
  for (const row of rows) {
    if (row.quote_block_id) counts[String(row.quote_block_id)] = Number(row.n ?? 0);
  }
  return counts;
}

function hydrateQuoteItems(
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

function workspacePermissions(
  store: Store,
  who: Actor,
  scope: string,
  pageId: string,
  archived: boolean,
): {
  role: string;
  canPost: boolean;
  canUpload: boolean;
  canManage: boolean;
  canPin: boolean;
  canMentionMembers: boolean;
  publicChatOpen: boolean;
} {
  const role = scope.startsWith("user:") ? "owner" : store.role(who, scope);
  const publicChatOpen = isPagePublicChatOpen(store, scope, pageId);
  if (archived || who.tokenAccess === "read") {
    return {
      role,
      canPost: false,
      canUpload: false,
      canManage: false,
      canPin: false,
      canMentionMembers: false,
      publicChatOpen,
    };
  }
  const isEditor = role === "owner" || role === "admin" || role === "editor";
  const isManager = role === "owner" || role === "admin";
  return {
    role,
    canPost: isEditor || (role === "viewer" && publicChatOpen),
    canUpload: isEditor,
    canManage: isManager,
    canPin: isEditor,
    canMentionMembers: isEditor,
    publicChatOpen,
  };
}

function chatActorTokenId(actor: Actor | undefined): string | undefined {
  return actor?.agentProfileId ?? actor?.tokenId;
}

function resolveAuthorAvatar(store: Store, row: MessageRow, publicMode: boolean): string | null {
  if (row.author_token_id) {
    const raw = row.author_avatar ?? null;
    return publicMode ? sanitizePublicAvatar(raw) : raw;
  }
  const user = store.userById(String(row.author_user_id));
  const raw = user?.avatarUrl ?? row.author_avatar ?? null;
  return publicMode ? sanitizePublicAvatar(raw) : raw;
}

function resolveAuthorName(store: Store, row: MessageRow): string {
  if (row.author_token_id) return String(row.author_name || "Agent");
  const user = store.userById(String(row.author_user_id));
  return user?.displayName || String(row.author_name || "用户");
}

function extractTitleFromRecord(rec: Row | undefined): string {
  if (!rec) return "";
  const runs = Array.isArray(rec.title_content) ? (rec.title_content as Array<{ text?: string }>) : [];
  return runs.map((r) => r.text ?? "").join("").trim() || "Untitled";
}

function hydrateMessages(
  store: Store,
  rows: MessageRow[],
  context: {
    scope: string;
    viewerUserId: string | null;
    viewerActor?: Actor;
    canManage: boolean;
    canPin: boolean;
    canEditOwn: boolean;
    publicMode: boolean;
    publicAllowedPages?: Map<string, NotePage>;
    isTokenSseOnline?: (tokenId: string) => boolean;
    runners?: AgentRunnerHub;
  },
): ChatMessageDto[] {
  if (!rows.length) return [];

  const msgIds = rows.map((r) => String(r.id));
  const replyIds = [...new Set(rows.map((r) => r.reply_to_id).filter((v): v is string => Boolean(v)))];

  // 1. Batch reactions
  const reactionsByMsg = new Map<string, Map<string, Array<{ id: string; name: string }>>>();
  const userCache = new Map<string, User | undefined>();
  const getUser = (uid: string): User | undefined => {
    if (!userCache.has(uid)) userCache.set(uid, store.userById(uid));
    return userCache.get(uid);
  };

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

  // 2. Batch reply targets
  const replyMap = new Map<string, MessageRow>();
  for (let i = 0; i < replyIds.length; i += 400) {
    const chunk = replyIds.slice(i, i + 400);
    const marks = chunk.map(() => "?").join(",");
    const found = store.all(
      `SELECT * FROM page_messages WHERE scope=? AND id IN (${marks})`,
      context.scope,
      ...chunk,
    ) as MessageRow[];
    for (const r of found) replyMap.set(String(r.id), r);
  }

  // 3. Helper to resolve pages / users per message
  const publicAllowedIds = context.publicAllowedPages ? new Set(context.publicAllowedPages.keys()) : null;

  const resolvePageForBody = (pid: string): ChatResolvedPage => {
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

  const resolveUserForBody = (uid: string, fallbackName?: string): ChatResolvedUser => {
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
  const resolveAgentForBody = (tokenId: string, fallbackName?: string): ChatResolvedAgent => {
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

  return rows.map((row) => {
    const mid = String(row.id);
    const rawBody = String(row.body ?? "");
    const safeBody = context.publicMode && publicAllowedIds
      ? redactPrivatePagesInBody(rawBody, publicAllowedIds)
      : rawBody;

    const mentionedPageIds = extractMentionedPageIds(safeBody);
    const mentionedUserIds = extractMentionedUserIds(safeBody);
    const mentionedAgentIds = extractMentionedAgentTokenIds(safeBody);
    const resolvedPages: Record<string, ChatResolvedPage> = {};
    for (const pid of mentionedPageIds) {
      resolvedPages[pid] = resolvePageForBody(pid);
    }
    const resolvedUsers: Record<string, ChatResolvedUser> = {};
    for (const uid of mentionedUserIds) {
      resolvedUsers[uid] = resolveUserForBody(uid);
    }
    const resolvedAgents: Record<string, ChatResolvedAgent> = {};
    for (const tid of mentionedAgentIds) {
      resolvedAgents[tid] = resolveAgentForBody(tid);
    }

    const plainText = formatChatPlainText(
      safeBody,
      (pid) => resolvedPages[pid]?.accessible ? resolvedPages[pid].title : null,
      (uid, fb) => resolvedUsers[uid]?.displayName || fb || "用户",
      (tid, fb) => resolvedAgents[tid]?.name || fb || "Agent",
    );

    const attachments = safeJsonParse<StoredFile[]>(row.attachments_json, []);

    let replyTo: ChatReplyPreview | null = null;
    if (row.reply_to_id) {
      const target = replyMap.get(String(row.reply_to_id));
      if (!target) {
        replyTo = { id: String(row.reply_to_id), authorName: "", excerpt: "原消息已删除", deleted: true };
      } else {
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
            return resolvePageForBody(pid).accessible ? resolvePageForBody(pid).title : null;
          },
          (uid, fb) => resolveUserForBody(uid, fb).displayName,
          (tid, fb) => resolveAgentForBody(tid, fb).name,
        );
        const targetFiles = safeJsonParse<StoredFile[]>(target.attachments_json, []);
        const fallbackExcerpt = targetFiles.length ? `[附件] ${targetFiles[0].name}` : "";
        replyTo = {
          id: String(target.id),
          authorName: resolveAuthorName(store, target),
          excerpt: (targetPlain || fallbackExcerpt).slice(0, 120),
          deleted: false,
        };
      }
    }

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

function validateAndNormalizeAttachments(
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

/** Search chat messages across all scopes readable by `who` (used by `/api/v1/search` and `⌘K`). */
export interface ChatSearchMatch {
  pageId: string;
  scope: string;
  messageId: string;
  authorName: string;
  excerpt: string;
  createdAt: string;
}

export function searchWorkspaceChatMessages(
  store: Store,
  who: Actor,
  query: string,
  wantedScope?: string,
): ChatSearchMatch[] {
  const q = fold(query.trim());
  if (!q) return [];
  const scopes: string[] = [];
  if (wantedScope) {
    if (store.scopeAllowed(who, wantedScope)) scopes.push(wantedScope);
  } else {
    if (store.scopeAllowed(who, "personal")) scopes.push(`user:${who.user.id}`);
    for (const row of store.all("SELECT space_id FROM members WHERE user_id=?", who.user.id)) {
      const sid = String(row.space_id);
      if (store.scopeAllowed(who, sid)) scopes.push(sid);
    }
  }
  if (!scopes.length) return [];

  // Use the derived chat search index to narrow candidates to only matching
  // messages (newest first), avoiding a full scan of `page_messages`.
  const candidates = store.searchIndex.findChatCandidates(scopes, q);
  if (!candidates.length) return [];

  // Deduplicate to newest candidate per (scope, page_id) first; if a message
  // fails exact post-check (e.g. a renamed user display name), keep candidates
  // in order so the next newest match for that page can still win.
  const rowsById = new Map<string, MessageRow>();
  const candidateIds = candidates.map((c) => c.message_id);
  for (let i = 0; i < candidateIds.length; i += 400) {
    const chunk = candidateIds.slice(i, i + 400);
    const marks = chunk.map(() => "?").join(",");
    const fetched = store.all(
      `SELECT id, scope, page_id, author_user_id, author_token_id, author_name, body, quote_preview, created_at
       FROM page_messages
       WHERE id IN (${marks})`,
      ...chunk,
    ) as MessageRow[];
    for (const row of fetched) rowsById.set(String(row.id), row);
  }

  const pageTitleCache = new Map<string, string | null>();
  const resolveTitle = (scope: string, pid: string): string | null => {
    const key = `${scope}\0${pid}`;
    if (pageTitleCache.has(key)) return pageTitleCache.get(key) ?? null;
    const rec = store.record(scope, "pages", pid);
    const title = rec ? extractTitleFromRecord(rec) : null;
    pageTitleCache.set(key, title);
    return title;
  };
  const userNameCache = new Map<string, string>();
  const resolveUser = (uid: string, fb?: string): string => {
    let cached = userNameCache.get(uid);
    if (cached === undefined) {
      cached = store.userById(uid)?.displayName ?? "";
      userNameCache.set(uid, cached);
    }
    return cached || fb || "用户";
  };

  const matches: ChatSearchMatch[] = [];
  const bestByPage = new Set<string>();
  for (const cand of candidates) {
    const key = `${cand.scope}\0${cand.page_id}`;
    if (bestByPage.has(key)) continue;
    const row = rowsById.get(cand.message_id);
    if (!row) continue;
    const bodyText = String(row.body ?? "");
    const quoteText = String(row.quote_preview ?? "");
    const searchable = formatChatPlainText(
      bodyText,
      (pid) => resolveTitle(String(row.scope), pid),
      resolveUser,
    );
    const hitSource = fold(searchable).includes(q)
      ? searchable
      : (quoteText && fold(quoteText).includes(q) ? quoteText : "");
    if (!hitSource) continue;
    bestByPage.add(key);
    matches.push({
      pageId: String(row.page_id),
      scope: String(row.scope),
      messageId: String(row.id),
      authorName: resolveAuthorName(store, row),
      excerpt: hitSource.slice(0, 100),
      createdAt: String(row.created_at),
    });
  }
  return matches;
}

/** Search public-visible chat messages across all pages in a public share tree. */
export function searchPublicChatMessages(
  store: Store,
  token: string,
  query: string,
): Array<{ pageId: string; messageId: string; authorName: string; excerpt: string; createdAt: string }> {
  const q = fold(query.trim());
  if (!q) return [];
  const share = store.shareByKey(token);
  if (!share) fail(404, "分享链接已失效。", "not_found");
  const chatMode = normalizeChatMode(share.chat_mode);
  if (chatMode === "hidden") return [];

  const published = store.published(token);
  const allowedPages = new Map<string, NotePage>(published.pages.map((p) => [p.id, p]));
  const allowedIds = new Set(allowedPages.keys());
  const pageIdList = [...allowedIds];
  if (!pageIdList.length) return [];

  const rows: MessageRow[] = [];
  // Redacted private page mentions turn into literal "[私密页面]" on public read;
  // only fall back to scanning share messages when the query could match that placeholder.
  const mayMatchRedactedLabel = "私密页面".includes(q);
  if (!mayMatchRedactedLabel) {
    const candidateIds = store.searchIndex
      .findChatCandidates([published.scope], q)
      .filter((c) => allowedIds.has(c.page_id))
      .map((c) => c.message_id);
    for (let i = 0; i < candidateIds.length; i += 400) {
      const chunk = candidateIds.slice(i, i + 400);
      const marks = chunk.map(() => "?").join(",");
      rows.push(
        ...(store.all(
          `SELECT id, scope, page_id, author_user_id, author_token_id, author_name, body, quote_preview, created_at
           FROM page_messages
           WHERE id IN (${marks})`,
          ...chunk,
        ) as MessageRow[]),
      );
    }
  } else {
    for (let i = 0; i < pageIdList.length; i += 400) {
      const chunk = pageIdList.slice(i, i + 400);
      const marks = chunk.map(() => "?").join(",");
      rows.push(
        ...(store.all(
          `SELECT id, scope, page_id, author_user_id, author_token_id, author_name, body, quote_preview, created_at
           FROM page_messages
           WHERE scope=? AND page_id IN (${marks})
           ORDER BY created_at DESC`,
          published.scope,
          ...chunk,
        ) as MessageRow[]),
      );
    }
  }
  rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));

  const userNameCache = new Map<string, string>();
  const resolveUser = (uid: string, fb?: string): string => {
    let cached = userNameCache.get(uid);
    if (cached === undefined) {
      cached = store.userById(uid)?.displayName ?? "";
      userNameCache.set(uid, cached);
    }
    return cached || fb || "用户";
  };

  const results: Array<{ pageId: string; messageId: string; authorName: string; excerpt: string; createdAt: string }> = [];
  const seenPages = new Set<string>();
  for (const row of rows) {
    const pid = String(row.page_id);
    if (seenPages.has(pid)) continue;
    const redacted = redactPrivatePagesInBody(String(row.body ?? ""), allowedIds);
    const plain = formatChatPlainText(
      redacted,
      (refId) => {
        const p = allowedPages.get(refId);
        return p ? (pageName(p) || "Untitled") : null;
      },
      resolveUser,
    );
    const quoteText = String(row.quote_preview ?? "");
    const hitText = fold(plain).includes(q) ? plain : (quoteText && fold(quoteText).includes(q) ? quoteText : "");
    if (!hitText) continue;
    seenPages.add(pid);
    results.push({
      pageId: pid,
      messageId: String(row.id),
      authorName: resolveAuthorName(store, row),
      excerpt: hitText.slice(0, 100),
      createdAt: String(row.created_at),
    });
  }
  return results;
}

/** Compute unread chat summary for `who` across personal and all joined spaces. */
export function getChatUnreadSummary(store: Store, who: Actor): ChatUnreadSummary {
  const userId = who.user.id;
  const scopes: string[] = [];
  const spaceNames = new Map<string, string>();
  if (store.scopeAllowed(who, "personal")) {
    scopes.push(`user:${userId}`);
    spaceNames.set(`user:${userId}`, "个人空间");
  }
  for (const row of store.all(
    "SELECT s.id, s.name FROM spaces s JOIN members m ON s.id=m.space_id WHERE m.user_id=?",
    userId,
  )) {
    const sid = String(row.id);
    if (!store.scopeAllowed(who, sid)) continue;
    scopes.push(sid);
    spaceNames.set(sid, String(row.name));
  }
  if (!scopes.length) return { totalUnread: 0, totalMentions: 0, pages: [] };

  const marks = scopes.map(() => "?").join(",");
  const rows = store.all(
    `SELECT m.id, m.scope, m.page_id, m.author_user_id, m.author_token_id, m.author_name,
            m.source, m.body, m.mentions_json, m.attachments_json, m.reply_to_id, m.created_at
     FROM page_messages m
     LEFT JOIN page_chat_reads r
       ON r.user_id=? AND r.scope=m.scope AND r.page_id=m.page_id
     WHERE m.scope IN (${marks})
       AND (r.last_read_at IS NULL OR m.created_at > r.last_read_at)
       AND NOT (m.author_user_id=? AND m.author_token_id IS NULL)
     ORDER BY m.created_at DESC`,
    userId,
    ...scopes,
    userId,
  ) as MessageRow[];

  if (!rows.length) return { totalUnread: 0, totalMentions: 0, pages: [] };

  // Collect reply targets to detect replies to current user
  const replyIds = [...new Set(rows.map((r) => r.reply_to_id).filter((v): v is string => Boolean(v)))];
  const replyAuthors = new Map<string, string>();
  for (let i = 0; i < replyIds.length; i += 400) {
    const chunk = replyIds.slice(i, i + 400);
    const rMarks = chunk.map(() => "?").join(",");
    for (const r of store.all(`SELECT id, author_user_id FROM page_messages WHERE id IN (${rMarks})`, ...chunk)) {
      replyAuthors.set(String(r.id), String(r.author_user_id));
    }
  }

  // Filter out trashed/purging/missing/unsupported pages
  const scopePageTrees = new Map<string, Record<string, NotePage>>();
  const getPageMeta = (scope: string, pageId: string): { title: string; icon: string; spaceId: string } | null => {
    const rec = store.record(scope, "pages", pageId);
    if (!rec || rec.purging || !supportsPageChat(String(rec.kind ?? ""))) return null;
    const trash = store.pageTrashState(scope, pageId);
    if (trash.archived || trash.purging) return null;
    const library = store.knowledgeBases.get(scope);
    const spaceId = scope.startsWith("user:") ? "personal" : (library ? scope : "personal");
    return {
      title: extractTitleFromRecord(rec),
      icon: typeof rec.icon === "string" ? rec.icon : "",
      spaceId,
    };
  };
  void scopePageTrees;

  const grouped = new Map<string, ChatUnreadItem>();
  for (const row of rows) {
    const scope = String(row.scope);
    const pageId = String(row.page_id);
    const key = `${scope}\0${pageId}`;
    const meta = getPageMeta(scope, pageId);
    if (!meta) continue;

    const mentions = safeJsonParse<Array<{ kind?: string; userId?: string }>>(row.mentions_json, []);
    const isMention = mentions.some((m) => m.kind === "user" && m.userId === userId)
      || extractMentionedUserIds(String(row.body ?? "")).includes(userId);
    const isReply = Boolean(row.reply_to_id && replyAuthors.get(String(row.reply_to_id)) === userId);
    const isPublic = row.source === "public";

    const existing = grouped.get(key);
    if (!existing) {
      const files = safeJsonParse<StoredFile[]>(row.attachments_json, []);
      const plain = formatChatPlainText(
        String(row.body ?? ""),
        (pid) => {
          const rec = store.record(scope, "pages", pid);
          return rec ? extractTitleFromRecord(rec) : null;
        },
        (uid, fb) => store.userById(uid)?.displayName || fb || "用户",
      );
      const excerpt = (plain || (files.length ? `[附件] ${files[0].name}` : "")).slice(0, 90);
      grouped.set(key, {
        pageId,
        scope: externalScope(scope),
        spaceId: meta.spaceId,
        spaceName: spaceNames.get(scope) ?? scope,
        pageTitle: meta.title,
        pageIcon: meta.icon,
        unreadCount: 1,
        mentionCount: isMention ? 1 : 0,
        replyCount: isReply ? 1 : 0,
        publicCount: isPublic ? 1 : 0,
        latestMessageId: String(row.id),
        latestAuthorName: resolveAuthorName(store, row),
        latestExcerpt: excerpt,
        latestSource: isPublic ? "public" : "workspace",
        latestAt: String(row.created_at),
      });
    } else {
      existing.unreadCount += 1;
      if (isMention) existing.mentionCount += 1;
      if (isReply) existing.replyCount += 1;
      if (isPublic) existing.publicCount += 1;
    }
  }

  const pages = [...grouped.values()].sort((a, b) => b.latestAt.localeCompare(a.latestAt));
  let totalUnread = 0;
  let totalMentions = 0;
  for (const item of pages) {
    totalUnread += item.unreadCount;
    totalMentions += item.mentionCount;
  }
  return { totalUnread, totalMentions, pages };
}

/** Active webhook-enabled Agents that `who` is permitted to `@mention` in `scope`. */
function tokenMatchesScope(ownerUserId: string, canonicalScope: string, rawAllowedScopes: unknown): boolean {
  const allowed = parseAllowedScopes(rawAllowedScopes);
  if (allowed == null) return true;
  const external = canonicalScope === `user:${ownerUserId}` ? "personal" : canonicalScope;
  return allowed.includes(external);
}

export interface ChatAgentRuntimeDeps {
  isTokenSseOnline?: (tokenId: string) => boolean;
  runners?: AgentRunnerHub;
}

export interface DiscoverableAgentDto {
  tokenId: string;
  name: string;
  displayName: string;
  avatar: string;
  ownerUserId: string;
  ownerName: string;
  isOwn: boolean;
  isSelf: boolean;
  sharedTrigger: boolean;
  webhookEnabled: boolean;
  canMention: boolean;
  scopes: string[];
  kind?: "token" | "runner";
  online?: boolean;
  channel?: "runner" | "sse" | "webhook" | "offline";
  deviceName?: string;
  adapter?: string;
}

export function listDiscoverableAgents(
  store: Store,
  who: Actor,
  requestedSpace?: string,
  runtime?: ChatAgentRuntimeDeps,
): { scope: string; agents: DiscoverableAgentDto[] } {
  const targetScopes: string[] = [];
  if (requestedSpace !== undefined && requestedSpace.trim() !== "") {
    const reqScope = requestedSpace.trim();
    const canonical = store.scope(who, reqScope === "personal" ? "personal" : reqScope);
    targetScopes.push(canonical);
  } else {
    if (store.scopeAllowed(who, "personal")) targetScopes.push(`user:${who.user.id}`);
    for (const row of store.all("SELECT space_id FROM members WHERE user_id=?", who.user.id)) {
      const sid = String(row.space_id);
      if (store.scopeAllowed(who, sid)) targetScopes.push(sid);
    }
  }

  const byToken = new Map<string, DiscoverableAgentDto>();
  for (const canonicalScope of targetScopes) {
    const extScope = externalScope(canonicalScope);
    let rows: Row[];
    if (canonicalScope.startsWith("user:")) {
      const ownerId = canonicalScope.slice("user:".length);
      if (ownerId !== who.user.id) continue;
      rows = store.all(
        `SELECT t.id, t.user_id, t.name, t.display_name, t.avatar, t.allowed_scopes,
                t.webhook_enabled, t.webhook_url, t.webhook_secret, t.webhook_shared_trigger,
                u.display_name AS owner_name
         FROM tokens t
         JOIN users u ON u.id = t.user_id
         WHERE t.user_id = ?
           AND t.device_id IS NULL
         ORDER BY t.created_at ASC`,
        ownerId,
      );
    } else {
      rows = store.all(
        `SELECT t.id, t.user_id, t.name, t.display_name, t.avatar, t.allowed_scopes,
                t.webhook_enabled, t.webhook_url, t.webhook_secret, t.webhook_shared_trigger,
                u.display_name AS owner_name
         FROM tokens t
         JOIN members m ON m.user_id = t.user_id AND m.space_id = ?
         JOIN users u ON u.id = t.user_id
         WHERE t.device_id IS NULL
           AND (t.user_id = ? OR t.webhook_shared_trigger = 1)
         ORDER BY CASE WHEN t.user_id = ? THEN 0 ELSE 1 END, t.created_at ASC`,
        canonicalScope,
        who.user.id,
        who.user.id,
      );
    }

    for (const row of rows) {
      const ownerUserId = String(row.user_id);
      if (!tokenMatchesScope(ownerUserId, canonicalScope, row.allowed_scopes)) continue;
      const tokenId = String(row.id);
      const isOwn = ownerUserId === who.user.id;
      const selfTokenId = chatActorTokenId(who);
      const isSelf = Boolean(selfTokenId && selfTokenId === tokenId);
      const sharedTrigger = Number(row.webhook_shared_trigger ?? 1) === 1;
      const webhookEnabled = Number(row.webhook_enabled ?? 0) === 1
        && Boolean(row.webhook_url)
        && Boolean(row.webhook_secret);
      const sseOnline = Boolean(runtime?.isTokenSseOnline?.(tokenId));
      const channel = sseOnline ? "sse" : webhookEnabled ? "webhook" : "offline";
      const canMention = !isSelf && (isOwn || sharedTrigger);

      const existing = byToken.get(tokenId);
      if (existing) {
        if (!existing.scopes.includes(extScope)) existing.scopes.push(extScope);
      } else {
        byToken.set(tokenId, {
          tokenId,
          name: String(row.name),
          displayName: String(row.display_name || row.name),
          avatar: row.avatar == null ? "initial" : String(row.avatar),
          ownerUserId,
          ownerName: String(row.owner_name || ""),
          isOwn,
          isSelf,
          sharedTrigger,
          webhookEnabled,
          canMention,
          scopes: [extScope],
          kind: "token",
          online: sseOnline || webhookEnabled,
          channel,
        });
      }
    }

    if (runtime?.runners) {
      for (const candidate of runtime.runners.listMentionableForScope(who, canonicalScope)) {
        const existing = byToken.get(candidate.tokenId);
        if (existing) {
          if (!existing.scopes.includes(extScope)) existing.scopes.push(extScope);
        } else {
          byToken.set(candidate.tokenId, {
            tokenId: candidate.tokenId,
            name: candidate.name,
            displayName: candidate.name,
            avatar: candidate.avatar,
            ownerUserId: candidate.ownerUserId,
            ownerName: candidate.ownerName,
            isOwn: candidate.isOwn,
            isSelf: Boolean(chatActorTokenId(who) && chatActorTokenId(who) === candidate.tokenId),
            sharedTrigger: candidate.sharedTrigger,
            webhookEnabled: false,
            canMention: !chatActorTokenId(who) || chatActorTokenId(who) !== candidate.tokenId,
            scopes: [extScope],
            kind: "runner",
            online: true,
            channel: "runner",
            deviceName: candidate.deviceName,
            adapter: candidate.adapter,
          });
        }
      }
    }
  }

  return {
    scope: requestedSpace?.trim() ? (requestedSpace.trim() === "personal" ? "personal" : requestedSpace.trim()) : "all",
    agents: [...byToken.values()],
  };
}

export function listMentionableAgentsForScope(
  store: Store,
  who: Actor,
  scope: string,
  canMentionMembers: boolean,
  runtime?: ChatAgentRuntimeDeps,
): ChatAgentCandidate[] {
  if (!canMentionMembers) return [];
  let rows: Row[];
  if (scope.startsWith("user:")) {
    const ownerId = scope.slice("user:".length);
    if (ownerId !== who.user.id) return [];
    rows = store.all(
      `SELECT t.id, t.user_id, t.name, t.display_name, t.avatar, t.allowed_scopes,
              t.webhook_enabled, t.webhook_url, t.webhook_secret, t.webhook_shared_trigger,
              u.display_name AS owner_name
       FROM tokens t
       JOIN users u ON u.id = t.user_id
       WHERE t.user_id = ?
         AND t.device_id IS NULL
         AND COALESCE(t.embed, 0) = 0
         AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.token_id = t.id)
       ORDER BY t.created_at ASC`,
      ownerId,
    );
  } else {
    rows = store.all(
      `SELECT t.id, t.user_id, t.name, t.display_name, t.avatar, t.allowed_scopes,
              t.webhook_enabled, t.webhook_url, t.webhook_secret, t.webhook_shared_trigger,
              u.display_name AS owner_name
       FROM tokens t
       JOIN members m ON m.user_id = t.user_id AND m.space_id = ?
       JOIN users u ON u.id = t.user_id
       WHERE t.device_id IS NULL
         AND COALESCE(t.embed, 0) = 0
         AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.token_id = t.id)
         AND (t.user_id = ? OR t.webhook_shared_trigger = 1)
       ORDER BY CASE WHEN t.user_id = ? THEN 0 ELSE 1 END, t.created_at ASC`,
      scope,
      who.user.id,
      who.user.id,
    );
  }

  const selfChatTokenId = chatActorTokenId(who);
  const tokenCandidates: ChatAgentCandidate[] = rows
    .filter((row) => tokenMatchesScope(String(row.user_id), scope, row.allowed_scopes))
    .filter((row) => !(selfChatTokenId && selfChatTokenId === String(row.id)))
    .map((row) => {
      const tokenId = String(row.id);
      const webhookReady = Number(row.webhook_enabled ?? 0) === 1
        && Boolean(row.webhook_url)
        && Boolean(row.webhook_secret);
      const sseOnline = Boolean(runtime?.isTokenSseOnline?.(tokenId));
      const channel: ChatAgentCandidate["channel"] = sseOnline ? "sse" : webhookReady ? "webhook" : "offline";
      return {
        tokenId,
        name: String(row.display_name || row.name),
        avatar: row.avatar == null ? "initial" : String(row.avatar),
        ownerUserId: String(row.user_id),
        ownerName: String(row.owner_name || ""),
        isOwn: String(row.user_id) === who.user.id,
        sharedTrigger: Number(row.webhook_shared_trigger ?? 1) === 1,
        kind: "token" as const,
        online: sseOnline || webhookReady,
        channel,
      };
    });

  const runnerCandidates = runtime?.runners
    ? runtime.runners.listMentionableForScope(who, scope)
    : [];

  const rank = (c: ChatAgentCandidate): number => {
    if (c.channel === "runner") return 0;
    if (c.channel === "sse") return 1;
    if (c.channel === "webhook") return 2;
    return 3;
  };

  return [...runnerCandidates, ...tokenCandidates].sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r !== 0) return r;
    if (a.isOwn !== b.isOwn) return a.isOwn ? -1 : 1;
    return a.name.localeCompare(b.name, "zh-CN");
  });
}

/** Core service functions usable both by HTTP routes and MCP tools. */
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

  let rows: MessageRow[];
  let hasMore = false;
  let nextBefore: string | null = null;

  if (options.pinnedOnly) {
    rows = store.all(
      "SELECT * FROM page_messages WHERE scope=? AND page_id=? AND pinned=1 ORDER BY pinned_at DESC, created_at DESC LIMIT ?",
      scope,
      pageId,
      limit,
    ) as MessageRow[];
  } else if (options.around) {
    const anchor = store.one(
      "SELECT * FROM page_messages WHERE scope=? AND page_id=? AND id=?",
      scope,
      pageId,
      options.around,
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
    hasMore = beforeFetched.length > half;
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
    rows = [...beforeRows, anchor, ...afterRows];
    nextBefore = hasMore && rows[0] ? String(rows[0].id) : null;
  } else if (query) {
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
    hasMore = matched.length > limit;
    rows = matched.slice(0, limit).reverse();
    nextBefore = hasMore && rows[0] ? String(rows[0].id) : null;
  } else if (options.before) {
    const cursor = store.one("SELECT created_at, id FROM page_messages WHERE scope=? AND page_id=? AND id=?", scope, pageId, options.before);
    if (!cursor) {
      rows = [];
    } else {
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
      hasMore = fetched.length > limit;
      rows = (hasMore ? fetched.slice(0, limit) : fetched).reverse();
      nextBefore = hasMore && rows[0] ? String(rows[0].id) : null;
    }
  } else if (options.after) {
    const cursor = store.one("SELECT created_at, id FROM page_messages WHERE scope=? AND page_id=? AND id=?", scope, pageId, options.after);
    if (!cursor) {
      rows = [];
    } else {
      rows = store.all(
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
    }
  } else {
    const fetched = store.all(
      "SELECT * FROM page_messages WHERE scope=? AND page_id=? ORDER BY created_at DESC, id DESC LIMIT ?",
      scope,
      pageId,
      limit + 1,
    ) as MessageRow[];
    hasMore = fetched.length > limit;
    rows = (hasMore ? fetched.slice(0, limit) : fetched).reverse();
    nextBefore = hasMore && rows[0] ? String(rows[0].id) : null;
  }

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

  let replyToAuthorId: string | null = null;
  let replyToTokenId: string | null = null;
  let replyToAgentHop: number | null = null;
  if (input.replyToId) {
    const target = store.one("SELECT id, author_user_id, author_token_id, agent_hop FROM page_messages WHERE scope=? AND page_id=? AND id=?", scope, pageId, input.replyToId);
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
    // Mark read for the human sender immediately.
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

/** Attach both unified workspace/Agent routes (`/api/v1/...`) and public share
 *  chat routes (`/api/public/:token/messages...`) to the Express app. */
export function attachPageChat(
  app: Express,
  {
    store,
    actor,
    sessionUser,
    notifyChat,
    onWebhookEvent,
    isTokenSseOnline,
    runners,
  }: {
    store: Store;
    actor: (req: Request) => Actor;
    sessionUser: (req: Request) => User | undefined;
    notifyChat?: (canonicalScope: string, event: ChatRealtimeEvent, ownerUserId?: string) => void;
    onWebhookEvent?: (event: ChatWebhookEventInput, req?: Request) => void;
    isTokenSseOnline?: (tokenId: string) => boolean;
    runners?: AgentRunnerHub;
  },
): void {
  const runtime: ChatAgentRuntimeDeps = { isTokenSseOnline, runners };
  const postRateLog = new Map<string, number[]>();
  const reactionRateLog = new Map<string, number[]>();

  const enforceRate = (log: Map<string, number[]>, key: string, limit: number, message: string) => {
    const now = Date.now();
    const recent = (log.get(key) ?? []).filter((at) => now - at < PUBLIC_POST_WINDOW_MS);
    if (recent.length >= limit) {
      log.set(key, recent);
      fail(429, message, "rate_limited");
    }
    recent.push(now);
    log.set(key, recent);
  };

  const emitWorkspace = (canonicalScope: string, event: ChatRealtimeEvent, ownerUserId?: string) => {
    notifyChat?.(canonicalScope, event, ownerUserId);
  };

  // ── Unified Workspace & Agent Routes (/api/v1/...) ────────────────────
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

  // ── Public Share Chat Routes (/api/public/:token/messages...) ─────────
  const resolvePublicContext = (token: string, requestedPageId?: string) => {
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
      share,
      chatMode,
      scope: published.scope,
      ownerId: String(share.user_id),
      allowedPages,
      allowedIds: new Set(allowedPages.keys()),
      pageId: targetPageId,
      page: targetPage,
    };
  };

  const publicViewerRole = (scope: string, ownerId: string, viewer: User | undefined): string | null => {
    if (!viewer) return null;
    if (viewer.id === ownerId) return "owner";
    if (!scope.startsWith("user:")) {
      const row = store.one("SELECT role FROM members WHERE space_id=? AND user_id=?", scope, viewer.id);
      if (row) return String(row.role);
    }
    return null;
  };

  const requirePublicBrowserUser = (req: Request): User => {
    if (req.headers.authorization) fail(403, "公开分享讨论使用浏览器登录会话。", "forbidden");
    const user = sessionUser(req);
    if (!user) fail(401, "请先登录后再参与讨论。", "unauthorized");
    return user;
  };

  app.get("/api/public/:token/messages/search", (req, res) => {
    const token = String(req.params.token ?? "");
    const q = typeof req.query.q === "string" ? req.query.q : "";
    res.json({ hits: searchPublicChatMessages(store, token, q) });
  });

  app.get("/api/public/:token/chat/quotes", (req, res) => {
    const token = String(req.params.token ?? "");
    const requestedPageId = typeof req.query.pageId === "string" ? req.query.pageId : undefined;
    const ctx = resolvePublicContext(token, requestedPageId);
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
    const token = String(req.params.token ?? "");
    const requestedPageId = typeof req.query.pageId === "string" ? req.query.pageId : undefined;
    const ctx = resolvePublicContext(token, requestedPageId);
    if (ctx.chatMode === "hidden") fail(403, "此公开链接已隐藏聊天室。", "chat_hidden");

    const viewer = sessionUser(req);
    const role = publicViewerRole(ctx.scope, ctx.ownerId, viewer);
    const isManager = role === "owner" || role === "admin";
    const isEditor = role === "owner" || role === "admin" || role === "editor";
    const canPost = Boolean(viewer && (ctx.chatMode === "open" || isEditor));

    const limit = Math.min(Math.max(Number(req.query.limit) || DEFAULT_LIMIT, 1), MAX_LIMIT);
    const before = typeof req.query.before === "string" ? req.query.before : undefined;
    const around = typeof req.query.around === "string" ? req.query.around : undefined;
    const q = typeof req.query.q === "string" && req.query.q.trim() ? fold(req.query.q.trim()) : "";

    let rows: MessageRow[];
    let hasMore = false;
    let nextBefore: string | null = null;

    if (around) {
      const anchor = store.one(
        "SELECT * FROM page_messages WHERE scope=? AND page_id=? AND id=?",
        ctx.scope,
        ctx.pageId,
        around,
      ) as MessageRow | undefined;
      if (!anchor) fail(404, "目标聊天消息不存在。", "not_found");
      const half = Math.max(1, Math.floor((limit - 1) / 2));
      const beforeFetched = store.all(
        `SELECT * FROM page_messages
         WHERE scope=? AND page_id=?
           AND (created_at < ? OR (created_at = ? AND id < ?))
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
        ctx.scope,
        ctx.pageId,
        String(anchor.created_at),
        String(anchor.created_at),
        String(anchor.id),
        half + 1,
      ) as MessageRow[];
      hasMore = beforeFetched.length > half;
      const beforeRows = (hasMore ? beforeFetched.slice(0, half) : beforeFetched).reverse();
      const afterRows = store.all(
        `SELECT * FROM page_messages
         WHERE scope=? AND page_id=?
           AND (created_at > ? OR (created_at = ? AND id > ?))
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
        ctx.scope,
        ctx.pageId,
        String(anchor.created_at),
        String(anchor.created_at),
        String(anchor.id),
        limit - 1 - beforeRows.length,
      ) as MessageRow[];
      rows = [...beforeRows, anchor, ...afterRows];
      nextBefore = hasMore && rows[0] ? String(rows[0].id) : null;
    } else if (q) {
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
        return fold(plain).includes(q)
          || fold(String(row.quote_preview ?? "")).includes(q)
          || fold(resolveAuthorName(store, row)).includes(q);
      });
      hasMore = matched.length > limit;
      rows = matched.slice(0, limit).reverse();
      nextBefore = hasMore && rows[0] ? String(rows[0].id) : null;
    } else if (before) {
      const cursor = store.one("SELECT created_at, id FROM page_messages WHERE scope=? AND page_id=? AND id=?", ctx.scope, ctx.pageId, before);
      if (!cursor) {
        rows = [];
      } else {
        const fetched = store.all(
          `SELECT * FROM page_messages
           WHERE scope=? AND page_id=?
             AND (created_at < ? OR (created_at = ? AND id < ?))
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
          ctx.scope,
          ctx.pageId,
          String(cursor.created_at),
          String(cursor.created_at),
          String(cursor.id),
          limit + 1,
        ) as MessageRow[];
        hasMore = fetched.length > limit;
        rows = (hasMore ? fetched.slice(0, limit) : fetched).reverse();
        nextBefore = hasMore && rows[0] ? String(rows[0].id) : null;
      }
    } else {
      const fetched = store.all(
        "SELECT * FROM page_messages WHERE scope=? AND page_id=? ORDER BY created_at DESC, id DESC LIMIT ?",
        ctx.scope,
        ctx.pageId,
        limit + 1,
      ) as MessageRow[];
      hasMore = fetched.length > limit;
      rows = (hasMore ? fetched.slice(0, limit) : fetched).reverse();
      nextBefore = hasMore && rows[0] ? String(rows[0].id) : null;
    }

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
  });

  app.post("/api/public/:token/messages", (req, res) => {
    const viewer = requirePublicBrowserUser(req);
    const token = String(req.params.token ?? "");
    const input = parse(publicCreateMessageSchema, req.body ?? {});
    const ctx = resolvePublicContext(token, input.pageId);
    if (ctx.chatMode === "hidden") fail(403, "此公开链接已隐藏聊天室。", "chat_hidden");

    const role = publicViewerRole(ctx.scope, ctx.ownerId, viewer);
    const isEditor = role === "owner" || role === "admin" || role === "editor";
    const isManager = role === "owner" || role === "admin";
    if (ctx.chatMode === "readonly" && !isEditor) {
      fail(403, "此公开链接的聊天室仅开放查看。", "chat_readonly");
    }

    // Strip user mentions from external posts and reject mentions of non-public pages
    const rawTrimmed = input.body.trim();
    if (!rawTrimmed) fail(400, "请输入消息内容。", "empty_message");

    for (const pid of extractMentionedPageIds(rawTrimmed)) {
      if (!ctx.allowedIds.has(pid)) {
        fail(403, "只能提及当前公开分享范围内的页面。", "forbidden");
      }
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
  });

  app.delete("/api/public/:token/messages/:messageId", (req, res) => {
    const viewer = requirePublicBrowserUser(req);
    const token = String(req.params.token ?? "");
    const messageId = String(req.params.messageId ?? "");

    const existing = store.one("SELECT * FROM page_messages WHERE id=?", messageId) as MessageRow | undefined;
    if (!existing) fail(404, "消息不存在。", "not_found");
    const ctx = resolvePublicContext(token, String(existing.page_id));
    if (ctx.chatMode === "hidden") fail(403, "此公开链接已隐藏聊天室。", "chat_hidden");
    if (String(existing.scope) !== ctx.scope) fail(404, "消息不存在。", "not_found");

    const role = publicViewerRole(ctx.scope, ctx.ownerId, viewer);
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
  });

  app.post("/api/public/:token/messages/:messageId/reactions", (req, res) => {
    const viewer = requirePublicBrowserUser(req);
    const token = String(req.params.token ?? "");
    const messageId = String(req.params.messageId ?? "");
    const { emoji } = parse(reactionSchema, req.body ?? {});

    const existing = store.one("SELECT * FROM page_messages WHERE id=?", messageId) as MessageRow | undefined;
    if (!existing) fail(404, "消息不存在。", "not_found");
    const ctx = resolvePublicContext(token, String(existing.page_id));
    if (ctx.chatMode === "hidden") fail(403, "此公开链接已隐藏聊天室。", "chat_hidden");
    if (String(existing.scope) !== ctx.scope) fail(404, "消息不存在。", "not_found");

    const role = publicViewerRole(ctx.scope, ctx.ownerId, viewer);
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
  });
}
