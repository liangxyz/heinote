import type { Request } from "express";
import { z } from "zod";
import type { ChatQuoteSnapshot, ChatRealtimeEvent } from "../src/core/page-chat.ts";
import type { NotePage, StoredFile } from "../src/core/types.ts";
import { fail, type Actor, type Row, type Store, type User } from "./store.ts";
import { parseAllowedScopes } from "./token-identity.ts";
import type { ChatWebhookEventInput } from "./webhooks.ts";
import type { AgentRunnerHub } from "./agent-runners.ts";

export const MAX_WORKSPACE_BODY = 8000;
export const MAX_PUBLIC_BODY = 2000;
export const MAX_ATTACHMENTS = 8;
export const PUBLIC_POST_WINDOW_MS = 60_000;
export const PUBLIC_POST_LIMIT = 6;
export const PUBLIC_REACTION_LIMIT = 30;
export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 100;

export const storedFileSchema = z.object({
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

export const quoteSnapshotSchema = z.object({
  selected: z.string().trim().min(1).max(400),
  blockText: z.string().trim().min(1).max(1200),
  sectionTitle: z.string().trim().max(160).optional(),
  before: z.string().trim().max(200).optional(),
  after: z.string().trim().max(200).optional(),
}).strict();

export const createMessageSchema = z.object({
  body: z.string().max(MAX_WORKSPACE_BODY).optional().default(""),
  attachments: z.array(storedFileSchema).max(MAX_ATTACHMENTS).optional().default([]),
  replyToId: z.string().min(1).max(128).nullable().optional(),
  quoteBlockId: z.string().min(1).max(128).nullable().optional(),
  quotePreview: z.string().max(400).nullable().optional(),
  quoteSnapshot: quoteSnapshotSchema.nullable().optional(),
}).strict();

export const patchMessageSchema = z.object({
  pinned: z.boolean(),
}).strict();

export const reactionSchema = z.object({
  emoji: z.string().trim().min(1).max(32),
}).strict();

export const readSchema = z.object({
  messageId: z.string().min(1).max(128).optional(),
}).strict();

export const publicCreateMessageSchema = z.object({
  pageId: z.string().min(1).max(128).optional(),
  body: z.string().max(MAX_PUBLIC_BODY),
  replyToId: z.string().min(1).max(128).nullable().optional(),
  quoteBlockId: z.string().min(1).max(128).nullable().optional(),
  quotePreview: z.string().max(400).nullable().optional(),
  quoteSnapshot: quoteSnapshotSchema.nullable().optional(),
}).strict();

export interface MessageRow extends Row {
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

/** Search chat messages across all scopes readable by `who` (used by `/api/v1/search` and `⌘K`). */
export interface ChatSearchMatch {
  pageId: string;
  scope: string;
  messageId: string;
  authorName: string;
  excerpt: string;
  createdAt: string;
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

export interface HydrateMessagesContext {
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
}

export interface WorkspaceChatPermissions {
  role: string;
  canPost: boolean;
  canUpload: boolean;
  canManage: boolean;
  canPin: boolean;
  canMentionMembers: boolean;
  publicChatOpen: boolean;
}

export interface AttachPageChatOptions {
  store: Store;
  actor: (req: Request) => Actor;
  sessionUser: (req: Request) => User | undefined;
  notifyChat?: (canonicalScope: string, event: ChatRealtimeEvent, ownerUserId?: string) => void;
  onWebhookEvent?: (event: ChatWebhookEventInput, req?: Request) => void;
  isTokenSseOnline?: (tokenId: string) => boolean;
  runners?: AgentRunnerHub;
}

export const nowIso = () => new Date().toISOString();

export const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const result = schema.safeParse(value);
  if (!result.success) fail(400, result.error.issues[0]?.message ?? "请求参数无效。", "bad_request");
  return result.data;
};

export const fold = (text: string): string => text.normalize("NFKC").toLowerCase();

export const externalScope = (scope: string): string => (scope.startsWith("user:") ? "personal" : scope);

export const safeJsonParse = <T>(raw: unknown, fallback: T): T => {
  if (typeof raw !== "string" || !raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
};

export function sanitizePublicAvatar(avatar: string | null | undefined): string | null {
  if (!avatar) return null;
  return avatar.startsWith("http://") || avatar.startsWith("https://") ? avatar : null;
}

export function pageAncestryIds(store: Store, scope: string, pageId: string): string[] {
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

export function parseQuoteSnapshot(rawJson: unknown): ChatQuoteSnapshot | null {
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
export function blockQuoteCounts(store: Store, scope: string, pageId: string): Record<string, number> {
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

export function workspacePermissions(
  store: Store,
  who: Actor,
  scope: string,
  pageId: string,
  archived: boolean,
): WorkspaceChatPermissions {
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

export function chatActorTokenId(actor: Actor | undefined): string | undefined {
  return actor?.agentProfileId ?? actor?.tokenId;
}

export function resolveAuthorAvatar(store: Store, row: MessageRow, publicMode: boolean): string | null {
  if (row.author_token_id) {
    const raw = row.author_avatar ?? null;
    return publicMode ? sanitizePublicAvatar(raw) : raw;
  }
  const user = store.userById(String(row.author_user_id));
  const raw = user?.avatarUrl ?? row.author_avatar ?? null;
  return publicMode ? sanitizePublicAvatar(raw) : raw;
}

export function resolveAuthorName(store: Store, row: MessageRow): string {
  if (row.author_token_id) return String(row.author_name || "Agent");
  const user = store.userById(String(row.author_user_id));
  return user?.displayName || String(row.author_name || "用户");
}

export function extractTitleFromRecord(rec: Row | undefined): string {
  if (!rec) return "";
  const runs = Array.isArray(rec.title_content) ? (rec.title_content as Array<{ text?: string }>) : [];
  return runs.map((r) => r.text ?? "").join("").trim() || "Untitled";
}

export function tokenMatchesScope(ownerUserId: string, canonicalScope: string, rawAllowedScopes: unknown): boolean {
  const allowed = parseAllowedScopes(rawAllowedScopes);
  if (allowed == null) return true;
  const external = canonicalScope === `user:${ownerUserId}` ? "personal" : canonicalScope;
  return allowed.includes(external);
}
