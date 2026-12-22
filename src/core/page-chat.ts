import { blocksInOrder } from "./block-tree";
import { inlinePlainText } from "./inline-content";
import { orderedSlides, slideTitleText } from "./slides";
import type { Block, BlockKind, NotePage, PageVersion, StoredFile } from "./types";
import { versionList } from "./versions";

export type ChatMode = "open" | "readonly" | "hidden";

export type ChatMessageSource = "workspace" | "public";

export interface ChatAuthorDto {
  userId: string;
  tokenId?: string | null;
  name: string;
  avatarUrl: string | null;
  isAgent: boolean;
}

export interface ChatResolvedPage {
  id: string;
  title: string;
  icon: string;
  accessible: boolean;
  privateRedacted?: boolean;
}

export interface ChatResolvedUser {
  id: string;
  handle: string;
  displayName: string;
  avatarUrl: string | null;
}

export interface ChatResolvedAgent {
  tokenId: string;
  name: string;
  avatar: string;
  ownerUserId: string;
  active: boolean;
}

export type ChatAgentChannel = "runner" | "sse" | "webhook" | "offline";

export interface ChatAgentCandidate {
  tokenId: string;
  name: string;
  avatar: string;
  ownerUserId: string;
  ownerName: string;
  isOwn: boolean;
  sharedTrigger: boolean;
  kind?: "token" | "runner";
  online?: boolean;
  channel?: ChatAgentChannel;
  deviceId?: string;
  deviceName?: string;
  adapter?: string;
  protocol?: string;
}

export type ChatAgentRunPhase =
  | "starting"
  | "thinking"
  | "tool"
  | "streaming"
  | "done"
  | "error"
  | "cancelled";

export interface ChatAgentRunStatus {
  runId: string;
  pageId: string;
  scope: string;
  agentId: string;
  agentName: string;
  agentAvatar: string;
  deviceName?: string;
  phase: ChatAgentRunPhase;
  detail?: string;
  toolName?: string;
  text?: string;
  error?: string;
  replyToId?: string | null;
  startedAt: string;
  updatedAt: string;
}

export interface ChatReplyPreview {
  id: string;
  authorName: string;
  excerpt: string;
  deleted: boolean;
}

export interface ChatReactionSummary {
  emoji: string;
  count: number;
  reacted: boolean;
  users: Array<{ id: string; name: string }>;
}

export interface ChatQuoteSnapshot {
  /** Selected text (or block excerpt) at quote time. */
  selected: string;
  /** Full plain text of the quoted block at quote time. */
  blockText: string;
  /** Nearest preceding heading above the quoted block, if any. */
  sectionTitle?: string;
  /** Preceding non-empty block snippet for reading context, if any. */
  before?: string;
  /** Following non-empty block snippet for reading context, if any. */
  after?: string;
}

export interface ChatMessageDto {
  id: string;
  pageId: string;
  author: ChatAuthorDto;
  source: ChatMessageSource;
  body: string;
  plainText: string;
  attachments: StoredFile[];
  replyToId: string | null;
  replyTo: ChatReplyPreview | null;
  quoteBlockId: string | null;
  quotePreview: string | null;
  quoteSnapshot?: ChatQuoteSnapshot | null;
  pinned: boolean;
  pinnedAt: string | null;
  editedAt: string | null;
  createdAt: string;
  reactions: ChatReactionSummary[];
  resolvedPages: Record<string, ChatResolvedPage>;
  resolvedUsers: Record<string, ChatResolvedUser>;
  resolvedAgents?: Record<string, ChatResolvedAgent>;
  canEdit: boolean;
  canDelete: boolean;
  canPin: boolean;
}

export interface ChatBlockQuoteItem {
  messageId: string;
  blockId: string;
  selected: string;
  quotePreview: string;
  quoteSnapshot?: ChatQuoteSnapshot | null;
  author: ChatAuthorDto;
  source: ChatMessageSource;
  excerpt: string;
  createdAt: string;
  unread: boolean;
}

export interface ChatPageQuotesResponse {
  pageId: string;
  scope: string;
  totalCount: number;
  quotes: ChatBlockQuoteItem[];
}

export interface ChatPageListResponse {
  pageId: string;
  scope: string;
  messages: ChatMessageDto[];
  pinnedMessages: ChatMessageDto[];
  hasMore: boolean;
  nextBefore: string | null;
  totalCount: number;
  unreadCount: number;
  lastReadMessageId: string | null;
  blockCounts: Record<string, number>;
  canPost: boolean;
  canUpload: boolean;
  canManage: boolean;
  canMentionMembers: boolean;
  publicChatOpen: boolean;
  agents: ChatAgentCandidate[];
  activeRuns?: ChatAgentRunStatus[];
}

export interface PublicChatListResponse {
  pageId: string;
  chatMode: ChatMode;
  messages: ChatMessageDto[];
  pinnedMessages: ChatMessageDto[];
  hasMore: boolean;
  nextBefore: string | null;
  totalCount: number;
  blockCounts: Record<string, number>;
  canPost: boolean;
  canUpload: boolean;
  canManage: boolean;
}

export interface ChatUnreadItem {
  pageId: string;
  scope: string;
  spaceId: string;
  spaceName: string;
  pageTitle: string;
  pageIcon: string;
  unreadCount: number;
  mentionCount: number;
  replyCount: number;
  publicCount: number;
  latestMessageId: string;
  latestAuthorName: string;
  latestExcerpt: string;
  latestSource: ChatMessageSource;
  latestAt: string;
}

export interface ChatUnreadSummary {
  totalUnread: number;
  totalMentions: number;
  pages: ChatUnreadItem[];
}

export interface ChatRealtimeEvent {
  type: "chat_event";
  action: "created" | "updated" | "deleted" | "reaction" | "read" | "agent_run" | "agents_changed";
  scope: string;
  pageId: string;
  messageId?: string;
  message?: ChatMessageDto;
  source?: ChatMessageSource;
  authorUserId?: string;
  authorName?: string;
  excerpt?: string;
  mentionedUserIds?: string[];
  mentionedAgentTokenIds?: string[];
  replyToAuthorId?: string | null;
  run?: ChatAgentRunStatus;
}

export const CHAT_SUPPORTED_KINDS = new Set<NotePage["kind"]>(["document", "database", "app", "canvas", "typst", "slides"]);

export function supportsPageChat(kind: string | undefined): boolean {
  return typeof kind === "string" && CHAT_SUPPORTED_KINDS.has(kind as NotePage["kind"]);
}

export const CHAT_QUICK_EMOJIS = ["👍", "❤️", "😄", "🎉", "👀", "✅", "🔥", "🤔"] as const;

export const CHAT_COMPOSER_EMOJIS = [
  "👍", "👏", "❤️", "🔥", "🎉", "✨", "😄", "😂",
  "🤔", "👀", "🙏", "💡", "✅", "❌", "⚠️", "📌",
  "🚀", "📝", "🔍", "💬", "🙌", "😎", "😅", "🤝",
] as const;

export const PAGE_MENTION_RE = /\[\[page:([A-Za-z0-9_-]+)\]\]/g;
export const PRIVATE_PAGE_TOKEN = "[[private-page]]";
export const USER_MENTION_RE = /@\[user:([A-Za-z0-9_-]+)(?::([^\]]+))?\]/g;
export const AGENT_MENTION_RE = /@\[agent:([A-Za-z0-9_-]+)(?::([^\]]+))?\]/g;
const COMBINED_TOKEN_RE = /\[\[page:([A-Za-z0-9_-]+)\]\]|\[\[private-page\]\]|@\[user:([A-Za-z0-9_-]+)(?::([^\]]+))?\]|@\[agent:([A-Za-z0-9_-]+)(?::([^\]]+))?\]/g;

export type ChatBodySegment =
  | { kind: "text"; text: string }
  | { kind: "page"; pageId: string }
  | { kind: "private-page" }
  | { kind: "user"; userId: string; fallbackName?: string }
  | { kind: "agent"; tokenId: string; fallbackName?: string };

export function parseChatBodySegments(body: string): ChatBodySegment[] {
  const out: ChatBodySegment[] = [];
  let cursor = 0;
  for (const match of body.matchAll(COMBINED_TOKEN_RE)) {
    const index = match.index ?? 0;
    if (index > cursor) out.push({ kind: "text", text: body.slice(cursor, index) });
    if (match[0] === PRIVATE_PAGE_TOKEN) {
      out.push({ kind: "private-page" });
    } else if (match[1]) {
      out.push({ kind: "page", pageId: match[1] });
    } else if (match[2]) {
      out.push({ kind: "user", userId: match[2], fallbackName: match[3] || undefined });
    } else if (match[4]) {
      out.push({ kind: "agent", tokenId: match[4], fallbackName: match[5] || undefined });
    }
    cursor = index + match[0].length;
  }
  if (cursor < body.length) out.push({ kind: "text", text: body.slice(cursor) });
  return out;
}

export function extractMentionedPageIds(body: string): string[] {
  const ids = new Set<string>();
  for (const match of body.matchAll(PAGE_MENTION_RE)) {
    if (match[1]) ids.add(match[1]);
  }
  return [...ids];
}

export function extractMentionedUserIds(body: string): string[] {
  const ids = new Set<string>();
  for (const match of body.matchAll(USER_MENTION_RE)) {
    if (match[1]) ids.add(match[1]);
  }
  return [...ids];
}

export function extractMentionedAgentTokenIds(body: string): string[] {
  const ids = new Set<string>();
  for (const match of body.matchAll(AGENT_MENTION_RE)) {
    if (match[1]) ids.add(match[1]);
  }
  return [...ids];
}

export function stripAgentMentions(body: string): string {
  return body.replace(AGENT_MENTION_RE, (_m, _id: string, fallback: string | undefined) => (fallback ? `@${fallback}` : ""));
}

export function formatChatPlainText(
  body: string,
  resolvePageTitle: (pageId: string) => string | null,
  resolveUserName: (userId: string, fallbackName?: string) => string,
  resolveAgentName?: (tokenId: string, fallbackName?: string) => string,
): string {
  return parseChatBodySegments(body)
    .map((seg) => {
      if (seg.kind === "text") return seg.text;
      if (seg.kind === "private-page") return "「未公开页面」";
      if (seg.kind === "page") {
        const title = resolvePageTitle(seg.pageId);
        return title ? `「${title}」` : "「未公开页面」";
      }
      if (seg.kind === "agent") {
        const name = resolveAgentName ? resolveAgentName(seg.tokenId, seg.fallbackName) : (seg.fallbackName || "Agent");
        return `@${name}`;
      }
      return `@${resolveUserName(seg.userId, seg.fallbackName)}`;
    })
    .join("")
    .trim();
}

export function redactPrivatePagesInBody(body: string, allowedPageIds: ReadonlySet<string>): string {
  return body.replace(PAGE_MENTION_RE, (_full, pageId: string) =>
    allowedPageIds.has(pageId) ? `[[page:${pageId}]]` : PRIVATE_PAGE_TOKEN,
  );
}

export function normalizeChatMode(raw: unknown): ChatMode {
  return raw === "readonly" || raw === "hidden" ? raw : "open";
}

export interface ChatBlockCandidate {
  id: string;
  kind: BlockKind;
  preview: string;
  snapshot: ChatQuoteSnapshot;
}

const SKIP_QUOTE_KINDS = new Set<BlockKind>(["divider", "page", "embed", "canvas_edge", "canvas_ink"]);
const HEADING_KINDS = new Set<BlockKind>(["heading1", "heading2", "heading3", "heading4", "heading5"]);

function blockPlainText(block: Block): string {
  let text = inlinePlainText(block.content).replace(/\s+/g, " ").trim();
  if (!text && block.kind === "table" && block.table?.rows) {
    text = Object.values(block.table.rows)
      .sort((a, b) => a.order - b.order)
      .flatMap((row) => Object.values(row.cells).map((cell) => inlinePlainText(cell).trim()))
      .filter(Boolean)
      .slice(0, 6)
      .join(" · ");
  }
  return text;
}

function normalizeForMatch(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

/** Captures a lightweight, self-contained quote snapshot (selected snippet,
 *  full block text, nearest section heading, and immediate neighbors) directly
 *  from the page tree at quote time. */
export function buildQuoteSnapshot(
  page: NotePage | null | undefined,
  blockId: string,
  selectedText?: string | null,
): ChatQuoteSnapshot | null {
  if (!page?.block_tree || !blockId) return null;
  if (page.kind === "slides") {
    const slides = orderedSlides(page.block_tree);
    const idx = slides.findIndex((s) => s.id === blockId);
    if (idx >= 0) {
      const label = `第 ${idx + 1} 页 · ${slideTitleText(slides[idx], idx)}`;
      const selected = (selectedText?.trim() || label).slice(0, 400);
      return { selected, blockText: label.slice(0, 1200), sectionTitle: `第 ${idx + 1} 页` };
    }
  }
  const entries: Array<{ block: Block; text: string }> = [];
  for (const block of blocksInOrder(page.block_tree)) {
    if (SKIP_QUOTE_KINDS.has(block.kind)) continue;
    entries.push({ block, text: blockPlainText(block) });
  }
  const idx = entries.findIndex((item) => item.block.id === blockId);
  if (idx < 0) return null;

  const target = entries[idx];
  const blockText = target.text.slice(0, 1200);
  const cleanedSelected = (selectedText ?? "").replace(/\s+/g, " ").trim();
  const selected = (cleanedSelected || blockText).slice(0, 400);
  if (!selected && !blockText) return null;

  let sectionTitle: string | undefined;
  for (let i = idx - 1; i >= 0; i -= 1) {
    if (HEADING_KINDS.has(entries[i].block.kind) && entries[i].text) {
      sectionTitle = entries[i].text.slice(0, 120);
      break;
    }
  }
  let before: string | undefined;
  for (let i = idx - 1; i >= 0; i -= 1) {
    if (entries[i].text && entries[i].text !== sectionTitle) {
      before = entries[i].text.slice(0, 140);
      break;
    }
  }
  let after: string | undefined;
  for (let i = idx + 1; i < entries.length; i += 1) {
    if (entries[i].text) {
      after = entries[i].text.slice(0, 140);
      break;
    }
  }

  return {
    selected,
    blockText: blockText || selected,
    ...(sectionTitle ? { sectionTitle } : {}),
    ...(before ? { before } : {}),
    ...(after ? { after } : {}),
  };
}

/** Extracts non-empty quotable paragraphs of a document page in reading order. */
export function extractQuotableBlocks(page: NotePage | null | undefined): ChatBlockCandidate[] {
  if (!page || !page.block_tree) return [];
  if (page.kind === "slides") {
    return orderedSlides(page.block_tree).map((slide, idx) => {
      const label = `第 ${idx + 1} 页 · ${slideTitleText(slide, idx)}`;
      const preview = label.slice(0, 140);
      return {
        id: slide.id,
        kind: slide.kind,
        preview,
        snapshot: {
          selected: preview,
          blockText: preview,
          sectionTitle: `第 ${idx + 1} 页`,
        },
      };
    });
  }
  const entries: Array<{ block: Block; text: string }> = [];
  for (const block of blocksInOrder(page.block_tree)) {
    if (SKIP_QUOTE_KINDS.has(block.kind)) continue;
    const text = blockPlainText(block);
    if (!text) continue;
    entries.push({ block, text });
  }
  const out: ChatBlockCandidate[] = [];
  let currentHeading: string | undefined;
  for (let i = 0; i < entries.length; i += 1) {
    const { block, text } = entries[i];
    const sectionTitle = HEADING_KINDS.has(block.kind) ? undefined : currentHeading;
    if (HEADING_KINDS.has(block.kind)) currentHeading = text.slice(0, 120);
    const prev = i > 0 && entries[i - 1].text !== sectionTitle ? entries[i - 1].text.slice(0, 140) : undefined;
    const next = i + 1 < entries.length ? entries[i + 1].text.slice(0, 140) : undefined;
    const preview = text.slice(0, 140);
    out.push({
      id: block.id,
      kind: block.kind,
      preview,
      snapshot: {
        selected: preview,
        blockText: text.slice(0, 1200),
        ...(sectionTitle ? { sectionTitle } : {}),
        ...(prev ? { before: prev } : {}),
        ...(next ? { after: next } : {}),
      },
    });
  }
  return out;
}

export type QuoteResolution =
  | { status: "unknown" }
  | { status: "matched"; currentText: string; originalText: string }
  | { status: "edited"; currentText: string; originalText: string }
  | { status: "deleted"; originalText: string };

/** Compares a chat message's quote against the live page tree to classify it as
 *  matched (intact), edited (block still exists but quoted text changed), or
 *  deleted (block removed from the page). */
export function evaluateQuoteStatus(
  page: NotePage | null | undefined,
  message: Pick<ChatMessageDto, "quoteBlockId" | "quotePreview" | "quoteSnapshot">,
): QuoteResolution {
  if (!page?.block_tree || !message.quoteBlockId) return { status: "unknown" };
  const originalText = (message.quoteSnapshot?.selected || message.quotePreview || "").trim();
  const block = page.block_tree.by_id[message.quoteBlockId];
  if (!block) {
    return { status: "deleted", originalText };
  }
  const currentText = blockPlainText(block);
  if (!originalText) {
    return { status: "matched", currentText, originalText };
  }
  const needle = normalizeForMatch(originalText);
  const haystack = normalizeForMatch(currentText);
  if (needle && haystack.includes(needle)) {
    return { status: "matched", currentText, originalText };
  }
  return { status: "edited", currentText, originalText };
}

/** Returns true when `selected` is a strict sub-phrase of `blockText` (not a
 *  whole-paragraph quote), so the editor draws a quiet inline phrase underline
 *  instead of shading the entire paragraph. */
export function isPhraseQuote(blockText: string, selected: string | null | undefined): boolean {
  const needle = normalizeForMatch(selected ?? "");
  const haystack = normalizeForMatch(blockText);
  if (!needle || !haystack) return false;
  if (!haystack.includes(needle)) return false;
  return needle.length < haystack.length * 0.88 && haystack.length - needle.length >= 2;
}

/** Groups quote anchors by `blockId` while preserving chronological order. */
export function groupQuotesByBlock(
  quotes: readonly ChatBlockQuoteItem[],
): Map<string, ChatBlockQuoteItem[]> {
  const map = new Map<string, ChatBlockQuoteItem[]>();
  for (const item of quotes) {
    if (!item.blockId) continue;
    const list = map.get(item.blockId);
    if (list) list.push(item);
    else map.set(item.blockId, [item]);
  }
  return map;
}

/** Opportunistically finds the best existing page history version that still
 *  contains a quoted block — preferring a version whose block text still matches
 *  the quoted snippet (closest to message timestamp), else the newest version
 *  containing that blockId. Never creates or pins new versions. */
export function findQuoteHistoryVersion(
  versions: Readonly<Record<string, PageVersion>> | undefined,
  message: Pick<ChatMessageDto, "quoteBlockId" | "quotePreview" | "quoteSnapshot" | "createdAt">,
): PageVersion | null {
  if (!versions || !message.quoteBlockId) return null;
  const ordered = versionList(versions);
  if (!ordered.length) return null;
  const blockId = message.quoteBlockId;
  const needle = normalizeForMatch(message.quoteSnapshot?.selected || message.quotePreview || "");
  const msgTs = Date.parse(message.createdAt);

  const exactMatches: PageVersion[] = [];
  const blockMatches: PageVersion[] = [];
  for (const version of ordered) {
    const block = version.snapshot?.block_tree?.by_id?.[blockId];
    if (!block) continue;
    blockMatches.push(version);
    if (needle && normalizeForMatch(blockPlainText(block)).includes(needle)) {
      exactMatches.push(version);
    }
  }
  if (exactMatches.length) {
    if (Number.isNaN(msgTs)) return exactMatches.at(-1) ?? null;
    // Prefer the exact match closest in time to when the quote was created (biasing <= msgTs on ties).
    return exactMatches.reduce((best, curr) => {
      const bestDist = Math.abs(Date.parse(best.created_at) - msgTs);
      const currDist = Math.abs(Date.parse(curr.created_at) - msgTs);
      return currDist < bestDist ? curr : best;
    });
  }
  return blockMatches.at(-1) ?? null;
}

/** Build a structured clipboard snippet carrying page/message IDs, deep link,
 *  and summary so pasting into any Agent lets it fetch exact page + chat context. */
export function formatChatAgentReference(input: {
  pageId: string;
  pageTitle: string;
  message: ChatMessageDto;
  origin?: string;
  publicShareUrl?: string;
}): string {
  const { pageId, pageTitle, message, origin, publicShareUrl } = input;
  const title = (pageTitle || "Untitled").trim();
  const base = origin ? origin.replace(/\/+$/, "") : "";
  const url = publicShareUrl
    ? `${base}${publicShareUrl}`
    : `${base}/?page=${encodeURIComponent(pageId)}&chat=${encodeURIComponent(message.id)}`;
  const d = new Date(message.createdAt);
  const ts = Number.isNaN(d.getTime())
    ? message.createdAt
    : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

  const lines = [
    "[HeiNote 讨论消息]",
    `页面：《${title}》 (page_id: ${pageId})`,
    `消息：msg_id=${message.id} | 作者：${message.author.name}${message.author.isAgent ? " (Agent)" : ""} | 时间：${ts}`,
    `链接：${url}`,
  ];
  if (message.quoteBlockId && message.quotePreview) {
    lines.push(`引用段落：${message.quotePreview} (block_id: ${message.quoteBlockId})`);
  }
  if (message.replyTo && !message.replyTo.deleted) {
    lines.push(`回复对象：${message.replyTo.authorName} (reply_to: ${message.replyTo.id})：${message.replyTo.excerpt}`);
  }
  if (message.plainText) {
    lines.push(`内容：${message.plainText}`);
  }
  if (message.attachments.length) {
    lines.push(`附件：${message.attachments.map((f) => `${f.name} (${f.path})`).join("、")}`);
  }
  return lines.join("\n");
}
