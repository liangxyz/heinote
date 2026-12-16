import {
  ArrowUp,
  AtSign,
  Bot,
  Copy,
  Download,
  File,
  FileArchive,
  FileCode2,
  FilePlus2,
  FileSpreadsheet,
  FileText,
  History,
  LocateFixed,
  Lock,
  MessageSquareQuote,
  MessagesSquare,
  Paperclip,
  Pin,
  PinOff,
  Quote,
  Reply,
  Search,
  Smile,
  Trash2,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import "../../styles/panel.css";
import "./page-chat.css";
import { MenuDivider, MenuItem, MenuList } from "../../components/Menu";
import { Popover } from "../../components/Popover";
import { TokenAvatar } from "../../components/AgentMark";
import { ProfileAvatar } from "../../components/ProfileAvatar";
import { useLayer } from "../../components/layer-stack";
import { pointRect, type AnchorRect } from "../../hooks/useAnchoredPosition";
import { useMountTransition } from "../../hooks/useMountTransition";
import { copyText } from "../../core/clipboard";
import { resolveShareOrigin } from "../../core/share-origin";
import { downloadFileName } from "../../core/files";
import { imeComposing } from "../../core/keyboard";
import {
  CHAT_COMPOSER_EMOJIS,
  CHAT_QUICK_EMOJIS,
  evaluateQuoteStatus,
  findQuoteHistoryVersion,
  formatChatAgentReference,
  parseChatBodySegments,
  type ChatAgentCandidate,
  type ChatBlockCandidate,
  type ChatMessageDto,
  type ChatMode,
  type ChatQuoteSnapshot,
} from "../../core/page-chat";
import type { NotePage, PageVersion, StoredFile } from "../../core/types";
import { errorMessage } from "../account/api";
import type { PageChatController } from "./usePageChat";
import { setHoveredQuoteAnchor, useShowQuoteAnchors } from "./usePageQuotes";

export interface ChatPageCandidate {
  id: string;
  title: string;
  icon: string;
  crumb?: string;
}

export interface ChatMemberCandidate {
  id: string;
  displayName: string;
  handle: string;
  avatarUrl: string | null;
}

export interface ChatQuoteDraft {
  blockId: string;
  preview: string;
  snapshot?: ChatQuoteSnapshot | null;
}

function formatVersionTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const d = new Date(ts);
  const now = new Date();
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === now.toDateString()) return `今天 ${hhmm}`;
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}/${d.getDate()} ${hhmm}`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${hhmm}`;
}

function renderHighlightedBlockText(blockText: string, selected?: string): ReactNode {
  const needle = (selected ?? "").trim();
  if (!needle || needle === blockText.trim()) return blockText;
  const idx = blockText.toLowerCase().indexOf(needle.toLowerCase());
  if (idx < 0) return blockText;
  return (
    <>
      {blockText.slice(0, idx)}
      <mark className="chat-quote-card__hl">{blockText.slice(idx, idx + needle.length)}</mark>
      {blockText.slice(idx + needle.length)}
    </>
  );
}

function formatChatTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diff = Date.now() - ts;
  if (diff < 45_000) return "刚刚";
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  const d = new Date(ts);
  const now = new Date();
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === now.toDateString()) return hhmm;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return `昨天 ${hhmm}`;
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}/${d.getDate()} ${hhmm}`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileExtensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toUpperCase().slice(0, 6);
}

function renderFileKindIcon(file: StoredFile): ReactNode {
  const ext = fileExtensionOf(file.name).toLowerCase();
  const type = (file.type || "").toLowerCase();
  if (["zip", "tar", "gz", "7z", "rar"].includes(ext) || type.includes("zip") || type.includes("archive")) {
    return <FileArchive size={16} aria-hidden="true" />;
  }
  if (["csv", "xls", "xlsx", "numbers"].includes(ext) || type.includes("spreadsheet") || type.includes("csv")) {
    return <FileSpreadsheet size={16} aria-hidden="true" />;
  }
  if (["ts", "tsx", "js", "jsx", "py", "go", "rs", "json", "yaml", "yml", "html", "css", "sql", "sh"].includes(ext)) {
    return <FileCode2 size={16} aria-hidden="true" />;
  }
  if (["pdf", "md", "txt", "doc", "docx", "rtf"].includes(ext) || type.includes("pdf") || type.startsWith("text/")) {
    return <FileText size={16} aria-hidden="true" />;
  }
  return <File size={16} aria-hidden="true" />;
}

function renderTextWithLinks(text: string, keyPrefix: string): ReactNode[] {
  const urlRe = /(https?:\/\/[^\s<>()]+[^\s<>().,!?;:'")\]])/g;
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(urlRe)) {
    const idx = match.index ?? 0;
    if (idx > cursor) parts.push(text.slice(cursor, idx));
    const url = match[0];
    parts.push(
      <a key={`${keyPrefix}-${idx}`} href={url} target="_blank" rel="noopener noreferrer" className="chat-msg__link">
        {url}
      </a>,
    );
    cursor = idx + url.length;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

type DraftMentionToken =
  | { kind: "page"; id: string; label: string }
  | { kind: "user"; id: string; label: string }
  | { kind: "agent"; id: string; label: string };

type MentionOption =
  | { kind: "agent"; agent: ChatAgentCandidate }
  | { kind: "user"; member: ChatMemberCandidate }
  | { kind: "page"; page: ChatPageCandidate };

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

let measureCanvas: HTMLCanvasElement | null = null;
function measureTextWidth(text: string, font: string): number {
  if (typeof document === "undefined") return text.length * 14;
  if (!measureCanvas) measureCanvas = document.createElement("canvas");
  const ctx = measureCanvas.getContext("2d");
  if (!ctx) return text.length * 14;
  ctx.font = font;
  return ctx.measureText(text).width;
}

export function PageChatDrawer({
  open,
  mode,
  docked = false,
  pageId,
  pageTitle,
  page,
  pageVersions,
  publicShareUrl,
  controller,
  pages,
  members = [],
  pageBlocks = [],
  targetMessageId,
  targetNonce,
  initialQuote,
  onClearTarget,
  onClose,
  onNavigatePage,
  onLocateBlock,
  onEnsureHistory,
  onOpenHistoryVersion,
  onInsertToPage,
  onUploadFile,
  resolveFileUrl,
  onRequestLogin,
  chatMode,
  isTrashed = false,
  onToast,
}: {
  open: boolean;
  mode: "workspace" | "public";
  /** Docked inside the page pane below the tab bar / header instead of fixed slide-over. */
  docked?: boolean;
  pageId: string;
  pageTitle: string;
  page?: NotePage | null;
  pageVersions?: Readonly<Record<string, PageVersion>>;
  publicShareUrl?: string;
  controller: PageChatController;
  pages: ChatPageCandidate[];
  members?: ChatMemberCandidate[];
  pageBlocks?: ChatBlockCandidate[];
  targetMessageId?: string | null;
  targetNonce?: number;
  initialQuote?: ChatQuoteDraft | null;
  onClearTarget?: () => void;
  onClose(): void;
  onNavigatePage(pageId: string, newTab?: boolean): void;
  onLocateBlock?(blockId: string, quotePreview?: string): void;
  onEnsureHistory?(): Promise<void>;
  onOpenHistoryVersion?(versionId: string, blockId: string, query?: string): void;
  onInsertToPage?(message: ChatMessageDto): void;
  onUploadFile?(file: File): Promise<StoredFile>;
  resolveFileUrl(file: StoredFile): string;
  onRequestLogin?(): void;
  chatMode?: ChatMode;
  isTrashed?: boolean;
  onToast?(message: string, tone?: "info" | "success" | "error"): void;
}) {
  const [draft, setDraft] = useState("");
  const [mentionTokens, setMentionTokens] = useState<Record<string, DraftMentionToken>>({});
  const [attachments, setAttachments] = useState<StoredFile[]>([]);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [replyTo, setReplyTo] = useState<ChatMessageDto | null>(null);
  const [quote, setQuote] = useState<ChatQuoteDraft | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [pinnedExpanded, setPinnedExpanded] = useState(false);
  const [emojiPickerOpen, setEmojiPickerOpen] = useState(false);
  const [quotePickerOpen, setQuotePickerOpen] = useState(false);
  const [quoteFilter, setQuoteFilter] = useState("");
  const [reactPickerMsgId, setReactPickerMsgId] = useState<string | null>(null);
  const [mentionPicker, setMentionPicker] = useState<{ query: string; startIndex: number } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{ msg: ChatMessageDto; anchor: AnchorRect } | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; name: string } | null>(null);
  const [localError, setLocalError] = useState("");
  const [composerExpanded, setComposerExpanded] = useState(false);
  const [expandedQuoteId, setExpandedQuoteId] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyCheckedPageId, setHistoryCheckedPageId] = useState<string | null>(null);
  const [showQuoteAnchors, setShowQuoteAnchors] = useShowQuoteAnchors();

  const ensureHistoryLoaded = useCallback(async () => {
    if (mode !== "workspace" || !onEnsureHistory || historyLoading || historyCheckedPageId === pageId) return;
    setHistoryLoading(true);
    try {
      await onEnsureHistory();
    } catch {
      // History lookup is opportunistic; the inline quote snapshot still works without it.
    } finally {
      setHistoryLoading(false);
      setHistoryCheckedPageId(pageId);
    }
  }, [historyCheckedPageId, historyLoading, mode, onEnsureHistory, pageId]);

  const listRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const prevMsgCountRef = useRef(0);
  const attemptedAroundRef = useRef<string | null>(null);

  const hasComposerContext = Boolean(quote || replyTo || attachments.length > 0 || uploading);

  // Adaptive single-line capsule -> full-width multi-line composer with hysteresis to prevent wrap flicker.
  useLayoutEffect(() => {
    if (!open) return;
    if (hasComposerContext || draft.includes("\n")) {
      if (!composerExpanded) setComposerExpanded(true);
      return;
    }
    if (!draft) {
      if (composerExpanded) setComposerExpanded(false);
      return;
    }
    const ta = textareaRef.current;
    const box = composerRef.current;
    if (!ta || !box) return;
    const cs = window.getComputedStyle(ta);
    const font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const width = measureTextWidth(draft, font);
    // Reserve space for inline icons + circular send button + horizontal padding in single-line mode
    const toolCount = 2 + (pageBlocks.length > 0 ? 1 : 0) + (controller.canUpload && onUploadFile ? 1 : 0);
    const reserved = 64 + toolCount * 28;
    const singleLineBudget = Math.max(92, box.clientWidth - reserved);
    if (!composerExpanded && width > singleLineBudget) {
      setComposerExpanded(true);
    } else if (composerExpanded && width < singleLineBudget - 24) {
      setComposerExpanded(false);
    }
  }, [composerExpanded, controller.canUpload, draft, hasComposerContext, onUploadFile, open, pageBlocks.length]);

  // Auto-grow textarea height smoothly up to max-height.
  useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    const minHeight = composerExpanded ? 40 : 26;
    ta.style.height = `${Math.max(minHeight, Math.min(ta.scrollHeight, 148))}px`;
  }, [composerExpanded, draft, open]);

  const hasTransientPopup = Boolean(lightbox || contextMenu || mentionPicker || quotePickerOpen || emojiPickerOpen || reactPickerMsgId);
  useLayer(docked ? (open && hasTransientPopup) : open, () => {
    if (lightbox) { setLightbox(null); return; }
    if (contextMenu) { setContextMenu(null); return; }
    if (mentionPicker) { setMentionPicker(null); return; }
    if (quotePickerOpen) { setQuotePickerOpen(false); return; }
    if (emojiPickerOpen) { setEmojiPickerOpen(false); return; }
    if (reactPickerMsgId) { setReactPickerMsgId(null); return; }
    if (!docked) onClose();
  });

  // Apply external quote draft (e.g., from BlockMenu "在聊天室讨论")
  useEffect(() => {
    if (open && initialQuote) {
      setQuote(initialQuote);
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }, [initialQuote, open]);

  // Scroll & highlight target message (from search / unread / toast / deep link / reply click)
  const scrollToMessage = useCallback((messageId: string) => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-chat-msg="${CSS.escape(messageId)}"]`);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    setHighlightedId(messageId);
    window.setTimeout(() => {
      setHighlightedId((curr) => (curr === messageId ? null : curr));
    }, 2200);
  }, []);

  useEffect(() => {
    if (!open || !targetMessageId || controller.loading) return;
    if (controller.searchQuery) {
      controller.setSearchQuery("");
      return;
    }
    const exists = controller.messages.some((m) => m.id === targetMessageId);
    if (exists) {
      attemptedAroundRef.current = null;
      window.requestAnimationFrame(() => scrollToMessage(targetMessageId));
      onClearTarget?.();
      return;
    }
    if (controller.loadAround && attemptedAroundRef.current !== targetMessageId) {
      attemptedAroundRef.current = targetMessageId;
      void controller.loadAround(targetMessageId).then((found) => {
        if (!found) onClearTarget?.();
      });
    }
  }, [controller, onClearTarget, open, scrollToMessage, targetMessageId, targetNonce]);

  // Auto-scroll to bottom when opening or receiving new message
  useEffect(() => {
    if (!open) {
      prevMsgCountRef.current = 0;
      attemptedAroundRef.current = null;
      return;
    }
    const count = controller.messages.length;
    if (count > prevMsgCountRef.current && !targetMessageId) {
      window.requestAnimationFrame(() => {
        const el = listRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      });
    }
    prevMsgCountRef.current = count;
  }, [controller.messages.length, open, targetMessageId]);

  // Reset transient pickers when closing
  useEffect(() => {
    if (!open) {
      setEmojiPickerOpen(false);
      setQuotePickerOpen(false);
      setQuoteFilter("");
      setMentionPicker(null);
      setReactPickerMsgId(null);
      setContextMenu(null);
      setExpandedQuoteId(null);
      setLocalError("");
      setHoveredQuoteAnchor(null);
    }
    return () => { setHoveredQuoteAnchor(null); };
  }, [open]);

  useEffect(() => {
    setExpandedQuoteId(null);
    setHistoryCheckedPageId(null);
  }, [pageId]);

  const filteredBlocks = useMemo(() => {
    if (!quotePickerOpen || pageBlocks.length === 0) return [];
    const q = quoteFilter.trim().toLowerCase();
    return pageBlocks.filter((b) => !q || b.preview.toLowerCase().includes(q)).slice(0, 30);
  }, [pageBlocks, quoteFilter, quotePickerOpen]);

  const filteredAgents = useMemo(() => {
    if (!mentionPicker || mode === "public" || !controller.canMentionMembers || controller.agents.length === 0) return [];
    const q = mentionPicker.query.trim().toLowerCase();
    return controller.agents
      .filter((a) => !q || a.name.toLowerCase().includes(q) || a.ownerName.toLowerCase().includes(q))
      .slice(0, 6);
  }, [controller.agents, controller.canMentionMembers, mentionPicker, mode]);

  const filteredMembers = useMemo(() => {
    if (!mentionPicker || !controller.canMentionMembers || members.length === 0) return [];
    const q = mentionPicker.query.trim().toLowerCase();
    return members
      .filter((m) => !q || m.displayName.toLowerCase().includes(q) || m.handle.toLowerCase().includes(q))
      .slice(0, 6);
  }, [controller.canMentionMembers, members, mentionPicker]);

  const filteredPages = useMemo(() => {
    if (!mentionPicker) return [];
    const q = mentionPicker.query.trim().toLowerCase();
    return pages
      .filter((p) => !q || p.title.toLowerCase().includes(q) || (p.crumb?.toLowerCase().includes(q) ?? false))
      .slice(0, 8);
  }, [mentionPicker, pages]);

  const mentionOptions = useMemo<MentionOption[]>(() => [
    ...filteredAgents.map((agent): MentionOption => ({ kind: "agent", agent })),
    ...filteredMembers.map((member): MentionOption => ({ kind: "user", member })),
    ...filteredPages.map((page): MentionOption => ({ kind: "page", page })),
  ], [filteredAgents, filteredMembers, filteredPages]);

  const mentionItemsCount = mentionOptions.length;

  useEffect(() => {
    if (mentionIndex >= mentionItemsCount && mentionItemsCount > 0) {
      setMentionIndex(0);
    }
  }, [mentionIndex, mentionItemsCount]);

  const updateMentionTrigger = useCallback((value: string, caret: number) => {
    const before = value.slice(0, caret);
    // Trigger on `@` unless immediately preceded by an ASCII email local-part character.
    const match = before.match(/(?:^|[^A-Za-z0-9._%+-])@([^\s@\n]{0,40})$/);
    if (match) {
      const atIndex = before.lastIndexOf("@");
      setMentionPicker({ query: match[1], startIndex: atIndex });
      setMentionIndex(0);
      return;
    }
    setMentionPicker(null);
  }, []);

  const insertPageMention = useCallback((candidate: ChatPageCandidate) => {
    const ta = textareaRef.current;
    const label = candidate.title || "Untitled";
    const visible = `@${label} `;
    setMentionTokens((prev) => ({ ...prev, [label]: { kind: "page", id: candidate.id, label } }));
    let nextCaret = 0;
    setDraft((prev) => {
      const caret = ta?.selectionStart ?? prev.length;
      const start = mentionPicker ? mentionPicker.startIndex : caret;
      nextCaret = start + visible.length;
      return prev.slice(0, start) + visible + prev.slice(caret);
    });
    setMentionPicker(null);
    window.requestAnimationFrame(() => {
      ta?.focus();
      ta?.setSelectionRange(nextCaret, nextCaret);
    });
  }, [mentionPicker]);

  const insertUserMention = useCallback((member: ChatMemberCandidate) => {
    const ta = textareaRef.current;
    const label = member.displayName || member.handle;
    const visible = `@${label} `;
    setMentionTokens((prev) => ({ ...prev, [label]: { kind: "user", id: member.id, label } }));
    let nextCaret = 0;
    setDraft((prev) => {
      const caret = ta?.selectionStart ?? prev.length;
      const start = mentionPicker ? mentionPicker.startIndex : caret;
      nextCaret = start + visible.length;
      return prev.slice(0, start) + visible + prev.slice(caret);
    });
    setMentionPicker(null);
    window.requestAnimationFrame(() => {
      ta?.focus();
      ta?.setSelectionRange(nextCaret, nextCaret);
    });
  }, [mentionPicker]);

  const insertAgentMention = useCallback((agent: ChatAgentCandidate) => {
    const ta = textareaRef.current;
    const label = agent.name || "Agent";
    const visible = `@${label} `;
    setMentionTokens((prev) => ({ ...prev, [label]: { kind: "agent", id: agent.tokenId, label } }));
    let nextCaret = 0;
    setDraft((prev) => {
      const caret = ta?.selectionStart ?? prev.length;
      const start = mentionPicker ? mentionPicker.startIndex : caret;
      nextCaret = start + visible.length;
      return prev.slice(0, start) + visible + prev.slice(caret);
    });
    setMentionPicker(null);
    window.requestAnimationFrame(() => {
      ta?.focus();
      ta?.setSelectionRange(nextCaret, nextCaret);
    });
  }, [mentionPicker]);

  const insertEmoji = useCallback((emoji: string) => {
    const ta = textareaRef.current;
    setDraft((prev) => {
      const caret = ta?.selectionStart ?? prev.length;
      return prev.slice(0, caret) + emoji + prev.slice(caret);
    });
    setEmojiPickerOpen(false);
    window.requestAnimationFrame(() => ta?.focus());
  }, []);

  const encodeDraftForServer = useCallback((raw: string): string => {
    const entries = Object.values(mentionTokens).sort((a, b) => b.label.length - a.label.length);
    if (!entries.length) return raw;
    const lookup = new Map(entries.map((entry) => [`@${entry.label}`, entry]));
    const pattern = new RegExp(entries.map((entry) => `@${escapeRegExp(entry.label)}`).join("|"), "g");
    return raw.replace(pattern, (matched) => {
      const entry = lookup.get(matched);
      if (!entry) return matched;
      if (entry.kind === "page") return `[[page:${entry.id}]]`;
      if (entry.kind === "agent") return `@[agent:${entry.id}:${entry.label}]`;
      return `@[user:${entry.id}:${entry.label}]`;
    });
  }, [mentionTokens]);

  const copyMessageForAgent = useCallback(async (msg: ChatMessageDto) => {
    const origin = resolveShareOrigin();
    const shareUrl = publicShareUrl
      ? `${publicShareUrl}${publicShareUrl.includes("#") ? "&" : "#"}chat=${encodeURIComponent(msg.id)}`
      : undefined;
    const text = formatChatAgentReference({
      pageId,
      pageTitle,
      message: msg,
      origin,
      publicShareUrl: shareUrl,
    });
    try {
      await copyText(text);
      onToast?.("已复制消息引用，可直接发给 Agent 定位上下文", "success");
    } catch (reason) {
      setLocalError(errorMessage(reason));
    }
  }, [onToast, pageId, pageTitle, publicShareUrl]);

  const copyMessagePlainText = useCallback(async (msg: ChatMessageDto) => {
    const text = msg.plainText || msg.body || "";
    if (!text) return;
    try {
      await copyText(text);
      onToast?.("已复制消息文本", "info");
    } catch (reason) {
      setLocalError(errorMessage(reason));
    }
  }, [onToast]);

  const handleFiles = useCallback(async (files: FileList | File[]) => {
    if (!controller.canUpload || !onUploadFile) return;
    const list = Array.from(files);
    if (!list.length) return;
    if (attachments.length + list.length > 8) {
      setLocalError("单条消息最多附带 8 个附件。");
      return;
    }
    setUploading(true);
    setLocalError("");
    try {
      const uploaded: StoredFile[] = [];
      for (const file of list) {
        uploaded.push(await onUploadFile(file));
      }
      setAttachments((prev) => [...prev, ...uploaded]);
    } catch (reason) {
      setLocalError(errorMessage(reason));
    } finally {
      setUploading(false);
    }
  }, [attachments.length, controller.canUpload, onUploadFile]);

  const handlePaste = useCallback((event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!controller.canUpload || !onUploadFile) return;
    const items = event.clipboardData?.files;
    if (items && items.length > 0) {
      event.preventDefault();
      void handleFiles(items);
    }
  }, [controller.canUpload, handleFiles, onUploadFile]);

  const handleFileInputChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files?.length) {
      void handleFiles(event.target.files);
      event.target.value = "";
    }
  }, [handleFiles]);

  const submitMessage = useCallback(async () => {
    if (sending || uploading || !controller.canPost) return;
    const encodedBody = encodeDraftForServer(draft).trim();
    if (!encodedBody && !attachments.length) return;
    setSending(true);
    setLocalError("");
    try {
      await controller.send({
        body: encodedBody,
        ...(attachments.length ? { attachments } : {}),
        replyToId: replyTo?.id ?? null,
        quoteBlockId: quote?.blockId ?? null,
        quotePreview: quote?.preview ?? null,
        quoteSnapshot: quote?.snapshot ?? null,
      });
      setDraft("");
      setAttachments([]);
      setReplyTo(null);
      setQuote(null);
      setMentionTokens({});
      setMentionPicker(null);
      setEmojiPickerOpen(false);
    } catch (reason) {
      setLocalError(errorMessage(reason));
    } finally {
      setSending(false);
    }
  }, [attachments, controller, draft, encodeDraftForServer, quote, replyTo, sending, uploading]);

  const handleComposerKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (imeComposing(event)) return;
    if (mentionPicker && mentionItemsCount > 0) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        setMentionIndex((i) => (i + delta + mentionItemsCount) % mentionItemsCount);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const chosen = mentionOptions[mentionIndex];
        if (chosen?.kind === "agent") {
          insertAgentMention(chosen.agent);
        } else if (chosen?.kind === "page") {
          insertPageMention(chosen.page);
        } else if (chosen?.kind === "user") {
          insertUserMention(chosen.member);
        }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setMentionPicker(null);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void submitMessage();
    }
  }, [insertAgentMention, insertPageMention, insertUserMention, mentionIndex, mentionItemsCount, mentionOptions, mentionPicker, submitMessage]);

  const renderMessageBody = useCallback((msg: ChatMessageDto) => {
    const segments = parseChatBodySegments(msg.body);
    return segments.map((seg, idx) => {
      if (seg.kind === "text") {
        return <span key={idx}>{renderTextWithLinks(seg.text, `${msg.id}-${idx}`)}</span>;
      }
      if (seg.kind === "private-page") {
        return (
          <span key={idx} className="chat-mention chat-mention--private" title="该页面未在当前公开分享范围内">
            <Lock size={11} aria-hidden="true" />
            未公开页面
          </span>
        );
      }
      if (seg.kind === "page") {
        const resolved = msg.resolvedPages[seg.pageId];
        if (!resolved || !resolved.accessible) {
          return (
            <span key={idx} className="chat-mention chat-mention--private">
              <Lock size={11} aria-hidden="true" />
              {resolved?.title || "未公开页面"}
            </span>
          );
        }
        return (
          <button
            key={idx}
            type="button"
            className="chat-mention chat-mention--page"
            onClick={(event) => onNavigatePage(seg.pageId, event.metaKey || event.ctrlKey)}
          >
            {resolved.icon ? <span className="chat-mention__icon" aria-hidden="true">{resolved.icon}</span> : <FileText size={11} aria-hidden="true" />}
            <span>{resolved.title}</span>
          </button>
        );
      }
      if (seg.kind === "agent") {
        const resolved = msg.resolvedAgents?.[seg.tokenId];
        const agentName = resolved?.name || seg.fallbackName || "Agent";
        return (
          <span
            key={idx}
            className="chat-mention chat-mention--agent"
            title={resolved?.active === false ? `${agentName}（未启用 Webhook 或已撤销）` : `Agent · ${agentName}`}
          >
            {resolved?.tokenId && mode === "workspace" ? (
              <TokenAvatar tokenId={resolved.tokenId} avatar={resolved.avatar} name={agentName} size={14} />
            ) : (
              <Bot size={11} aria-hidden="true" />
            )}
            <span>@{agentName}</span>
          </span>
        );
      }
      const user = msg.resolvedUsers[seg.userId];
      return (
        <span key={idx} className="chat-mention chat-mention--user">
          @{user?.displayName || seg.fallbackName || "成员"}
        </span>
      );
    });
  }, [mode, onNavigatePage]);

  const effectiveChatMode = chatMode ?? controller.chatMode;
  const { mounted, shown } = useMountTransition(open && !docked, 320);
  if (docked ? !open : !mounted) return null;

  return (
    <>
      {!docked && open ? <button type="button" className="panel__scrim" aria-label="关闭聊天室" onClick={onClose} /> : null}
      <aside
        className={docked ? "island-dock page-chat page-chat--docked" : `panel page-chat ${shown ? "is-shown" : ""}`}
        aria-label={`页面讨论：${pageTitle}`}
      >
        <div className={docked ? "island-dock__head page-chat__head" : "panel__head page-chat__head"}>
          {!docked ? <MessagesSquare size={15} className="page-chat__head-icon" aria-hidden="true" /> : null}
          <h2>
            讨论
            {controller.totalCount > 0 ? <span className="page-chat__count">{controller.totalCount}</span> : null}
          </h2>
          {page?.kind === "document" ? (
            <button
              type="button"
              className={`icon-btn ${showQuoteAnchors ? "is-active" : ""}`}
              aria-label={showQuoteAnchors ? "隐藏正文引用标记" : "显示正文引用标记"}
              aria-pressed={showQuoteAnchors}
              title={showQuoteAnchors ? "隐藏正文引用标记" : "显示正文引用标记"}
              onClick={() => setShowQuoteAnchors(!showQuoteAnchors)}
            >
              <MessageSquareQuote size={16} />
            </button>
          ) : null}
          <button
            type="button"
            className={`icon-btn ${searchOpen ? "is-active" : ""}`}
            aria-label="搜索本页讨论"
            title="搜索本页讨论"
            onClick={() => {
              setSearchOpen((v) => {
                if (v) controller.setSearchQuery("");
                return !v;
              });
            }}
          >
            <Search size={16} />
          </button>
          <button type="button" className="icon-btn" aria-label="关闭讨论" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        {searchOpen ? (
          <div className="page-chat__search">
            <Search size={13} aria-hidden="true" />
            <input
              type="search"
              value={controller.searchQuery}
              placeholder="搜索本页聊天记录…"
              aria-label="搜索本页聊天记录"
              autoFocus
              onChange={(event) => controller.setSearchQuery(event.target.value)}
            />
            {controller.searchQuery ? (
              <button type="button" className="icon-btn" aria-label="清空搜索" onClick={() => controller.setSearchQuery("")}>
                <X size={13} />
              </button>
            ) : null}
          </div>
        ) : null}

        {controller.pinnedMessages.length > 0 && !controller.searchQuery ? (
          <div className="page-chat__pinned">
            <div className="page-chat__pinned-head">
              <Pin size={12} aria-hidden="true" />
              <span>置顶讨论 ({controller.pinnedMessages.length})</span>
              {controller.pinnedMessages.length > 1 ? (
                <button type="button" className="page-chat__link-btn" onClick={() => setPinnedExpanded((v) => !v)}>
                  {pinnedExpanded ? "收起" : "展开全部"}
                </button>
              ) : null}
            </div>
            {(pinnedExpanded ? controller.pinnedMessages : controller.pinnedMessages.slice(0, 1)).map((pm) => (
              <button
                key={pm.id}
                type="button"
                className="page-chat__pinned-item"
                onClick={() => scrollToMessage(pm.id)}
              >
                <strong>{pm.author.name}：</strong>
                <span>{pm.plainText || (pm.attachments[0] ? `[附件] ${pm.attachments[0].name}` : "")}</span>
              </button>
            ))}
          </div>
        ) : null}

        <div ref={listRef} className="panel__body page-chat__list scroller">
          {controller.hasMore && !controller.searchQuery ? (
            <div className="page-chat__more">
              <button type="button" className="btn page-chat__more-btn" disabled={controller.loadingMore} onClick={() => void controller.loadMore()}>
                {controller.loadingMore ? "加载中…" : "加载更早的讨论"}
              </button>
            </div>
          ) : null}

          {controller.error ? (
            <div className="page-chat__state page-chat__state--error">
              <p>{controller.error}</p>
              <button type="button" className="btn" onClick={() => void controller.reload()}>重试</button>
            </div>
          ) : controller.loading && controller.messages.length === 0 ? (
            <div className="page-chat__state">加载讨论记录…</div>
          ) : controller.messages.length === 0 ? (
            <div className="page-chat__empty">
              <MessagesSquare size={26} strokeWidth={1.5} aria-hidden="true" />
              <p>{controller.searchQuery ? `没有找到包含「${controller.searchQuery}」的讨论` : "还没有讨论记录"}</p>
              <small>
                {controller.searchQuery
                  ? "换个关键词试试"
                  : mode === "public" && effectiveChatMode === "open"
                    ? "成为第一个围绕这页发表想法的人"
                    : controller.canMentionMembers
                      ? "可以在这里记备注、讨论方案，或用 @ 提及页面和成员"
                      : "可以在这里记备注、讨论方案，或用 @ 提及关联页面"}
              </small>
            </div>
          ) : (
            controller.messages.map((msg) => {
              const isHighlighted = highlightedId === msg.id;
              const isContextOpen = contextMenu?.msg.id === msg.id;
              const quoteLabel = msg.quotePreview || msg.quoteSnapshot?.selected || "";
              const quoteRes = msg.quoteBlockId && quoteLabel ? evaluateQuoteStatus(page, msg) : { status: "unknown" as const };
              const quoteEdited = quoteRes.status === "edited";
              const quoteDeleted = quoteRes.status === "deleted";
              const quoteExpanded = (quoteEdited || quoteDeleted) && expandedQuoteId === msg.id;
              const quoteSnap = msg.quoteSnapshot;
              const matchedVersion = quoteExpanded && mode === "workspace" && onOpenHistoryVersion
                ? findQuoteHistoryVersion(pageVersions, msg)
                : null;
              return (
                <article
                  key={msg.id}
                  data-chat-msg={msg.id}
                  className={`chat-msg ${isHighlighted ? "is-highlighted" : ""} ${isContextOpen ? "is-context-open" : ""} ${msg.pinned ? "is-pinned" : ""}`}
                  onMouseEnter={docked && msg.quoteBlockId ? () => {
                    setHoveredQuoteAnchor({
                      pageId,
                      blockId: msg.quoteBlockId!,
                      messageId: msg.id,
                      selected: msg.quoteSnapshot?.selected || msg.quotePreview || undefined,
                    });
                  } : undefined}
                  onMouseLeave={docked && msg.quoteBlockId ? () => setHoveredQuoteAnchor(null) : undefined}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setReactPickerMsgId(null);
                    setContextMenu({ msg, anchor: pointRect(event.clientX, event.clientY) });
                  }}
                >
                  <div className="chat-msg__avatar">
                    <ProfileAvatar src={msg.author.avatarUrl ?? undefined} name={msg.author.name} size={26} />
                  </div>
                  <div className="chat-msg__main">
                    <header className="chat-msg__meta">
                      <span className="chat-msg__author">{msg.author.name}</span>
                      {msg.author.isAgent ? <span className="chat-msg__badge chat-msg__badge--agent">Agent</span> : null}
                      {msg.source === "public" ? <span className="chat-msg__badge chat-msg__badge--public">外部</span> : null}
                      <time className="chat-msg__time" dateTime={msg.createdAt} title={new Date(msg.createdAt).toLocaleString()}>
                        {formatChatTime(msg.createdAt)}
                      </time>
                      {msg.pinned ? <Pin size={11} className="chat-msg__pin-mark" aria-label="已置顶" /> : null}
                    </header>

                    {msg.quoteBlockId && quoteLabel ? (
                      <div className="chat-msg__quote-wrap">
                        <button
                          type="button"
                          className={`chat-msg__quote ${quoteEdited ? "is-edited" : ""} ${quoteDeleted ? "is-deleted" : ""} ${quoteExpanded ? "is-expanded" : ""}`}
                          aria-expanded={quoteEdited || quoteDeleted ? quoteExpanded : undefined}
                          onClick={() => {
                            if (quoteDeleted) {
                              const nextOpen = expandedQuoteId !== msg.id;
                              setExpandedQuoteId(nextOpen ? msg.id : null);
                              if (nextOpen) void ensureHistoryLoaded();
                              return;
                            }
                            if (quoteEdited) {
                              onLocateBlock?.(msg.quoteBlockId!);
                              const nextOpen = expandedQuoteId !== msg.id;
                              setExpandedQuoteId(nextOpen ? msg.id : null);
                              if (nextOpen) void ensureHistoryLoaded();
                              return;
                            }
                            onLocateBlock?.(msg.quoteBlockId!, quoteSnap?.selected || quoteLabel);
                          }}
                          title={
                            quoteDeleted
                              ? "原段落已从正文删除，点击查看引用时的原文快照"
                              : quoteEdited
                                ? "原段落已被修改，点击定位当前段落并对照引用原文"
                                : "点击定位并高亮原文段落"
                          }
                        >
                          <Quote size={11} className="chat-msg__quote-icon" aria-hidden="true" />
                          <span className="chat-msg__quote-text">{quoteLabel}</span>
                          {quoteEdited ? <span className="chat-msg__quote-tag chat-msg__quote-tag--edited">已修改</span> : null}
                          {quoteDeleted ? <span className="chat-msg__quote-tag chat-msg__quote-tag--deleted">已删除</span> : null}
                        </button>

                        {quoteExpanded ? (
                          <div className="chat-quote-card" role="region" aria-label={quoteDeleted ? "已删除段落的引用快照" : "已修改段落的原文对照"}>
                            <div className="chat-quote-card__head">
                              <div className="chat-quote-card__title">
                                <span>{quoteDeleted ? "原段落已从正文删除" : "原段落已被修改"}</span>
                                {quoteSnap?.sectionTitle ? (
                                  <span className="chat-quote-card__section">· 原位于「{quoteSnap.sectionTitle}」</span>
                                ) : null}
                              </div>
                              <button
                                type="button"
                                className="icon-btn chat-quote-card__close"
                                aria-label="收起引用快照"
                                onClick={() => setExpandedQuoteId(null)}
                              >
                                <X size={12} />
                              </button>
                            </div>

                            <div className="chat-quote-card__section-block">
                              <div className="chat-quote-card__label">引用时原文</div>
                              {quoteSnap?.before ? (
                                <p className="chat-quote-card__ctx">{quoteSnap.before}</p>
                              ) : null}
                              <p className="chat-quote-card__original">
                                {renderHighlightedBlockText(quoteSnap?.blockText || quoteLabel, quoteSnap?.selected)}
                              </p>
                              {quoteSnap?.after ? (
                                <p className="chat-quote-card__ctx">{quoteSnap.after}</p>
                              ) : null}
                            </div>

                            {quoteEdited && quoteRes.status === "edited" ? (
                              <div className="chat-quote-card__section-block chat-quote-card__section-block--current">
                                <div className="chat-quote-card__label">当前段落</div>
                                <p className="chat-quote-card__current">
                                  {quoteRes.currentText || "（当前段落内容为空）"}
                                </p>
                              </div>
                            ) : null}

                            <div className="chat-quote-card__foot">
                              {quoteEdited && onLocateBlock ? (
                                <button
                                  type="button"
                                  className="chat-quote-card__action"
                                  onClick={() => onLocateBlock(msg.quoteBlockId!)}
                                >
                                  <LocateFixed size={12} aria-hidden="true" />
                                  <span>定位到当前段落</span>
                                </button>
                              ) : null}

                              {mode === "workspace" && onOpenHistoryVersion ? (
                                matchedVersion ? (
                                  <button
                                    type="button"
                                    className="chat-quote-card__action chat-quote-card__action--history"
                                    onClick={() => onOpenHistoryVersion(
                                      matchedVersion.id,
                                      msg.quoteBlockId!,
                                      quoteSnap?.selected || quoteLabel,
                                    )}
                                  >
                                    <History size={12} aria-hidden="true" />
                                    <span>在历史版本中查看当时整页（{formatVersionTime(matchedVersion.created_at)}）</span>
                                  </button>
                                ) : historyLoading ? (
                                  <span className="chat-quote-card__hint">正在查找匹配的历史版本…</span>
                                ) : historyCheckedPageId === pageId ? (
                                  <span className="chat-quote-card__hint">已保留消息内原文快照（暂无匹配的历史版本）</span>
                                ) : null
                              ) : quoteDeleted ? (
                                <span className="chat-quote-card__hint">已保留引用时的原文快照</span>
                              ) : null}
                            </div>
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {msg.replyTo ? (
                      <button
                        type="button"
                        className={`chat-msg__reply ${msg.replyTo.deleted ? "is-deleted" : ""}`}
                        disabled={msg.replyTo.deleted}
                        onClick={() => { if (!msg.replyTo?.deleted) scrollToMessage(msg.replyTo!.id); }}
                      >
                        <Reply size={11} aria-hidden="true" />
                        {msg.replyTo.deleted
                          ? <span>原消息已删除</span>
                          : <span><strong>{msg.replyTo.authorName}</strong>：{msg.replyTo.excerpt}</span>}
                      </button>
                    ) : null}

                    {msg.body ? (
                      <div className="chat-msg__body">{renderMessageBody(msg)}</div>
                    ) : null}

                    {msg.attachments.length > 0 ? (
                      <div className="chat-msg__attachments">
                        {msg.attachments.map((file) => {
                          const url = resolveFileUrl(file);
                          const isImage = file.type.startsWith("image/");
                          return isImage ? (
                            <button
                              key={file.path}
                              type="button"
                              className="chat-msg__img-btn"
                              onClick={() => setLightbox({ src: url, name: file.name })}
                              title={`查看大图：${file.name}`}
                            >
                              <img src={url} alt={file.name} loading="lazy" />
                            </button>
                          ) : (
                            <a
                              key={file.path}
                              href={url}
                              download={downloadFileName(file)}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="chat-msg__file"
                            >
                              <span className="chat-msg__file-badge">{renderFileKindIcon(file)}</span>
                              <span className="chat-msg__file-meta">
                                <span className="chat-msg__file-name">{file.name}</span>
                                <span className="chat-msg__file-size">
                                  {fileExtensionOf(file.name) ? `${fileExtensionOf(file.name)} · ` : ""}
                                  {formatBytes(file.size)}
                                </span>
                              </span>
                              <Download size={13} className="chat-msg__file-dl" aria-hidden="true" />
                            </a>
                          );
                        })}
                      </div>
                    ) : null}

                    {msg.reactions.length > 0 ? (
                      <div className="chat-msg__reactions">
                        {msg.reactions.map((r) => (
                          <button
                            key={r.emoji}
                            type="button"
                            className={`chat-reaction ${r.reacted ? "is-reacted" : ""}`}
                            disabled={!controller.canPost}
                            title={r.users.map((u) => u.name).join("、")}
                            onClick={() => void controller.react(msg.id, r.emoji).catch((e) => setLocalError(errorMessage(e)))}
                          >
                            <span>{r.emoji}</span>
                            <span className="chat-reaction__count">{r.count}</span>
                          </button>
                        ))}
                      </div>
                    ) : null}

                    <div className="chat-msg__actions" role="toolbar" aria-label="消息操作">
                      {controller.canPost ? (
                        <>
                          <button
                            type="button"
                            className="icon-btn"
                            title="添加表情回应"
                            aria-label="添加表情回应"
                            onClick={() => setReactPickerMsgId((curr) => (curr === msg.id ? null : msg.id))}
                          >
                            <Smile size={13} />
                          </button>
                          <button
                            type="button"
                            className="icon-btn"
                            title="回复"
                            aria-label="回复"
                            onClick={() => { setReplyTo(msg); textareaRef.current?.focus(); }}
                          >
                            <Reply size={13} />
                          </button>
                        </>
                      ) : null}
                      <button
                        type="button"
                        className="icon-btn"
                        title="复制消息引用给 Agent"
                        aria-label="复制消息引用给 Agent"
                        onClick={() => void copyMessageForAgent(msg)}
                      >
                        <Bot size={13} />
                      </button>
                      {msg.canPin ? (
                        <button
                          type="button"
                          className="icon-btn"
                          title={msg.pinned ? "取消置顶" : "置顶"}
                          aria-label={msg.pinned ? "取消置顶" : "置顶"}
                          onClick={() => void controller.togglePin(msg.id, !msg.pinned).catch((e) => setLocalError(errorMessage(e)))}
                        >
                          {msg.pinned ? <PinOff size={13} /> : <Pin size={13} />}
                        </button>
                      ) : null}
                      {onInsertToPage && msg.plainText ? (
                        <button
                          type="button"
                          className="icon-btn"
                          title="插入页面正文末尾"
                          aria-label="插入页面正文末尾"
                          onClick={() => onInsertToPage(msg)}
                        >
                          <FilePlus2 size={13} />
                        </button>
                      ) : null}
                      {msg.canDelete ? (
                        <button
                          type="button"
                          className="icon-btn chat-msg__delete"
                          title="删除"
                          aria-label="删除"
                          onClick={() => void controller.remove(msg.id).then(() => onToast?.("已删除消息", "info")).catch((e) => setLocalError(errorMessage(e)))}
                        >
                          <Trash2 size={13} />
                        </button>
                      ) : null}
                    </div>

                    {reactPickerMsgId === msg.id ? (
                      <div className="chat-emoji-pop" role="group" aria-label="快捷表情回应">
                        {CHAT_QUICK_EMOJIS.map((emoji) => (
                          <button
                            key={emoji}
                            type="button"
                            onClick={() => {
                              setReactPickerMsgId(null);
                              void controller.react(msg.id, emoji).catch((e) => setLocalError(errorMessage(e)));
                            }}
                          >
                            {emoji}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </article>
              );
            })
          )}
          {controller.activeRuns && controller.activeRuns.length > 0 ? (
            <div className="chat-agent-runs" aria-live="polite">
              {controller.activeRuns.map((run) => {
                const isError = run.phase === "error";
                const phaseText = isError
                  ? (run.error || "执行失败")
                  : run.phase === "tool" && run.toolName
                    ? `正在调用 ${run.toolName}…`
                    : run.phase === "streaming"
                      ? "正在生成回复…"
                      : run.detail || "正在思考…";
                return (
                  <div key={run.runId} className={`chat-agent-run ${isError ? "is-error" : ""}`}>
                    <div className="chat-agent-run__head">
                      <TokenAvatar tokenId={run.agentId} avatar={run.agentAvatar} name={run.agentName} size={20} />
                      <span className="chat-agent-run__name">{run.agentName}</span>
                      {run.deviceName ? <span className="chat-agent-run__device">{run.deviceName}</span> : null}
                      <span className={`chat-agent-run__status ${isError ? "is-error" : ""}`}>
                        {!isError ? <span className="chat-agent-run__pulse" aria-hidden="true" /> : null}
                        {phaseText}
                      </span>
                      {isError ? (
                        <button
                          type="button"
                          className="chat-agent-run__action"
                          onClick={() => controller.dismissAgentRun?.(run.runId)}
                        >
                          关闭
                        </button>
                      ) : controller.cancelAgentRun ? (
                        <button
                          type="button"
                          className="chat-agent-run__action"
                          onClick={() => void controller.cancelAgentRun?.(run.runId)}
                        >
                          停止
                        </button>
                      ) : null}
                    </div>
                    {run.text ? (
                      <div className="chat-agent-run__stream">{run.text}</div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>

        <footer className="page-chat__foot">
          {localError ? <div className="page-chat__error" role="alert">{localError}</div> : null}

          {controller.canPost ? (
            <div ref={composerRef} className={`chat-composer ${composerExpanded ? "is-expanded" : ""}`}>
              {quote ? (
                <div className="chat-composer__context">
                  <Quote size={12} aria-hidden="true" />
                  <span>引用段落：{quote.preview}</span>
                  <button type="button" className="icon-btn" aria-label="取消引用" onClick={() => setQuote(null)}>
                    <X size={12} />
                  </button>
                </div>
              ) : null}

              {replyTo ? (
                <div className="chat-composer__context">
                  <Reply size={12} aria-hidden="true" />
                  <span>回复 {replyTo.author.name}：{replyTo.plainText.slice(0, 60) || "[附件]"}</span>
                  <button type="button" className="icon-btn" aria-label="取消回复" onClick={() => setReplyTo(null)}>
                    <X size={12} />
                  </button>
                </div>
              ) : null}

              {attachments.length > 0 ? (
                <div className="chat-composer__files" aria-label="待发送附件">
                  {attachments.map((file) => {
                    const url = resolveFileUrl(file);
                    const isImage = file.type.startsWith("image/");
                    const ext = fileExtensionOf(file.name);
                    return isImage ? (
                      <div key={file.path} className="chat-composer__thumb-card">
                        <button
                          type="button"
                          className="chat-composer__thumb-btn"
                          title={`预览图片：${file.name}`}
                          onClick={() => setLightbox({ src: url, name: file.name })}
                        >
                          <img src={url} alt={file.name} />
                        </button>
                        <button
                          type="button"
                          className="chat-composer__att-remove"
                          aria-label={`移除 ${file.name}`}
                          title="移除"
                          onClick={() => setAttachments((prev) => prev.filter((item) => item.path !== file.path))}
                        >
                          <X size={11} strokeWidth={2.4} />
                        </button>
                      </div>
                    ) : (
                      <div key={file.path} className="chat-composer__file-card" title={file.name}>
                        <span className="chat-composer__file-badge">{renderFileKindIcon(file)}</span>
                        <div className="chat-composer__file-meta">
                          <span className="chat-composer__file-title">{file.name}</span>
                          <span className="chat-composer__file-sub">
                            {ext ? `${ext} · ` : ""}{formatBytes(file.size)}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="chat-composer__att-remove"
                          aria-label={`移除 ${file.name}`}
                          title="移除"
                          onClick={() => setAttachments((prev) => prev.filter((item) => item.path !== file.path))}
                        >
                          <X size={11} strokeWidth={2.4} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              ) : null}

              {mentionPicker && mentionItemsCount > 0 ? (
                <div className="chat-mention-picker scroller" role="listbox" aria-label="提及 Agent、成员或页面">
                  {filteredAgents.length > 0 ? (
                    <>
                      <div className="chat-mention-picker__group">Agent</div>
                      {filteredAgents.map((a, idx) => {
                        const isOnline = a.online !== false && a.channel !== "offline";
                        const subText = a.channel === "runner"
                          ? (a.deviceName ? `本机在线 · ${a.deviceName}` : "本机在线")
                          : a.channel === "sse"
                            ? "实时在线"
                            : a.channel === "webhook"
                              ? (a.isOwn ? "Webhook" : `${a.ownerName} · Webhook`)
                              : (a.isOwn ? "离线 · 上线后可收" : `${a.ownerName} · 离线`);
                        return (
                          <button
                            key={`agent-${a.tokenId}`}
                            type="button"
                            role="option"
                            aria-selected={idx === mentionIndex}
                            className={`chat-mention-picker__item ${idx === mentionIndex ? "is-active" : ""} ${!isOnline ? "is-offline" : ""}`}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => insertAgentMention(a)}
                          >
                            <TokenAvatar tokenId={a.tokenId} avatar={a.avatar} name={a.name} size={18} />
                            <span className={`chat-agent-dot ${isOnline ? "is-online" : "is-offline"}`} aria-hidden="true" />
                            <span className="chat-mention-picker__label">{a.name}</span>
                            <span className="chat-mention-picker__sub">{subText}</span>
                          </button>
                        );
                      })}
                    </>
                  ) : null}
                  {filteredMembers.length > 0 ? (
                    <>
                      <div className="chat-mention-picker__group">成员</div>
                      {filteredMembers.map((m, idx) => {
                        const index = filteredAgents.length + idx;
                        return (
                          <button
                            key={`user-${m.id}`}
                            type="button"
                            role="option"
                            aria-selected={index === mentionIndex}
                            className={`chat-mention-picker__item ${index === mentionIndex ? "is-active" : ""}`}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => insertUserMention(m)}
                          >
                            <ProfileAvatar src={m.avatarUrl ?? undefined} name={m.displayName} size={18} />
                            <span className="chat-mention-picker__label">{m.displayName}</span>
                            <span className="chat-mention-picker__sub">@{m.handle}</span>
                          </button>
                        );
                      })}
                    </>
                  ) : null}
                  {filteredPages.length > 0 ? (
                    <>
                      <div className="chat-mention-picker__group">页面</div>
                      {filteredPages.map((p, idx) => {
                        const index = filteredAgents.length + filteredMembers.length + idx;
                        return (
                          <button
                            key={`page-${p.id}`}
                            type="button"
                            role="option"
                            aria-selected={index === mentionIndex}
                            className={`chat-mention-picker__item ${index === mentionIndex ? "is-active" : ""}`}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => insertPageMention(p)}
                          >
                            <span className="chat-mention-picker__icon">{p.icon || "📄"}</span>
                            <span className="chat-mention-picker__label">{p.title}</span>
                            {p.crumb ? <span className="chat-mention-picker__sub">{p.crumb}</span> : null}
                          </button>
                        );
                      })}
                    </>
                  ) : null}
                </div>
              ) : null}

              {emojiPickerOpen ? (
                <div className="chat-emoji-grid" role="group" aria-label="选择表情">
                  {CHAT_COMPOSER_EMOJIS.map((emoji) => (
                    <button key={emoji} type="button" onClick={() => insertEmoji(emoji)}>{emoji}</button>
                  ))}
                </div>
              ) : null}

              {quotePickerOpen && pageBlocks.length > 0 ? (
                <div className="chat-quote-picker" role="dialog" aria-label="选择要引用的段落">
                  <div className="chat-quote-picker__head">
                    <Search size={12} aria-hidden="true" />
                    <input
                      type="search"
                      value={quoteFilter}
                      placeholder="筛选本页段落…"
                      aria-label="筛选本页段落"
                      autoFocus
                      onChange={(e) => setQuoteFilter(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          e.preventDefault();
                          setQuotePickerOpen(false);
                          textareaRef.current?.focus();
                        }
                      }}
                    />
                  </div>
                  <div className="chat-quote-picker__list scroller">
                    {filteredBlocks.length === 0 ? (
                      <div className="chat-quote-picker__empty">没有匹配的段落</div>
                    ) : (
                      filteredBlocks.map((blk) => (
                        <button
                          key={blk.id}
                          type="button"
                          className="chat-quote-picker__item"
                          onClick={() => {
                            setQuote({ blockId: blk.id, preview: blk.preview, snapshot: blk.snapshot });
                            setQuotePickerOpen(false);
                            setQuoteFilter("");
                            window.requestAnimationFrame(() => textareaRef.current?.focus());
                          }}
                        >
                          <Quote size={11} className="chat-quote-picker__icon" aria-hidden="true" />
                          <span className="chat-quote-picker__text">{blk.preview}</span>
                        </button>
                      ))
                    )}
                  </div>
                </div>
              ) : null}

              <div className="chat-composer__row">
                <textarea
                  ref={textareaRef}
                  className="chat-composer__input scroller"
                  rows={1}
                  value={draft}
                  placeholder={
                    mode === "public"
                      ? "写条讨论，@ 提及页面…"
                      : controller.canMentionMembers
                        ? "写条讨论，@ 提及…"
                        : "写条讨论，@ 提及页面…"
                  }
                  aria-label="输入讨论消息"
                  onChange={(event) => {
                    setDraft(event.target.value);
                    updateMentionTrigger(event.target.value, event.target.selectionStart ?? event.target.value.length);
                  }}
                  onKeyDown={handleComposerKeyDown}
                  onPaste={handlePaste}
                />

                <div className="chat-composer__bar">
                  <div className="chat-composer__tools">
                    <button
                      type="button"
                      className={`icon-btn ${emojiPickerOpen ? "is-active" : ""}`}
                      title="插入表情"
                      aria-label="插入表情"
                      onClick={() => {
                        setQuotePickerOpen(false);
                        setEmojiPickerOpen((v) => !v);
                      }}
                    >
                      <Smile size={15} />
                    </button>
                    {pageBlocks.length > 0 ? (
                      <button
                        type="button"
                        className={`icon-btn ${quotePickerOpen ? "is-active" : ""}`}
                        title="引用本页段落"
                        aria-label="引用本页段落"
                        onClick={() => {
                          setEmojiPickerOpen(false);
                          setMentionPicker(null);
                          setQuoteFilter("");
                          setQuotePickerOpen((v) => !v);
                        }}
                      >
                        <Quote size={14} />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={`icon-btn ${mentionPicker ? "is-active" : ""}`}
                      title={controller.canMentionMembers && members.length > 0 ? "提及页面或成员 (@)" : "提及页面 (@)"}
                      aria-label={controller.canMentionMembers && members.length > 0 ? "提及页面或成员" : "提及页面"}
                      onClick={() => {
                        const ta = textareaRef.current;
                        const pos = ta?.selectionStart ?? draft.length;
                        const prevChar = pos > 0 ? draft[pos - 1] : "";
                        const prefix = prevChar && /[A-Za-z0-9._%+-]/.test(prevChar) ? " @" : "@";
                        const atPos = pos + prefix.length - 1;
                        const next = draft.slice(0, pos) + prefix + draft.slice(pos);
                        setDraft(next);
                        setMentionPicker({ query: "", startIndex: atPos });
                        setMentionIndex(0);
                        window.requestAnimationFrame(() => {
                          ta?.focus();
                          ta?.setSelectionRange(atPos + 1, atPos + 1);
                        });
                      }}
                    >
                      <AtSign size={15} />
                    </button>
                    {controller.canUpload && onUploadFile ? (
                      <>
                        <input
                          ref={fileInputRef}
                          type="file"
                          multiple
                          hidden
                          onChange={handleFileInputChange}
                        />
                        <button
                          type="button"
                          className="icon-btn"
                          title="上传图片或文件（支持粘贴图片）"
                          aria-label="上传图片或文件"
                          disabled={uploading}
                          onClick={() => fileInputRef.current?.click()}
                        >
                          <Paperclip size={15} />
                        </button>
                      </>
                    ) : null}
                    {uploading ? <span className="chat-composer__status">上传中…</span> : null}
                  </div>
                  <button
                    type="button"
                    className="chat-composer__send"
                    aria-label="发送"
                    title={sending ? "发送中…" : "发送 (Enter)"}
                    disabled={sending || uploading || (!draft.trim() && attachments.length === 0)}
                    onClick={() => void submitMessage()}
                  >
                    <ArrowUp size={15} strokeWidth={2.3} aria-hidden="true" />
                  </button>
                </div>
              </div>
            </div>
          ) : mode === "public" && effectiveChatMode === "open" && onRequestLogin ? (
            <div className="page-chat__cta">
              <p>登录或注册小黑笔记账号，即可直接参与本页讨论</p>
              <button type="button" className="btn btn--primary" onClick={onRequestLogin}>
                登录 / 注册参与讨论
              </button>
            </div>
          ) : (
            <div className="page-chat__readonly">
              <Lock size={13} aria-hidden="true" />
              <span>
                {isTrashed
                  ? "页面在回收站中，恢复后可继续讨论"
                  : mode === "public"
                    ? "此公开链接的聊天室仅开放查看"
                    : "当前权限为仅查看，无法发送讨论"}
              </span>
            </div>
          )}
        </footer>
      </aside>

      <Popover
        open={Boolean(contextMenu)}
        anchor={contextMenu?.anchor ?? null}
        placement="bottom-start"
        label="消息菜单"
        mobileSheet={{ title: "消息操作" }}
        onDismiss={() => setContextMenu(null)}
      >
        {contextMenu ? (
          <MenuList label="消息菜单" autoFocus>
            <MenuItem
              icon={<Bot size={14} />}
              label="复制消息引用给 Agent"
              description="含页面与消息定位 ID，便于 Agent 读取上下文"
              onSelect={() => {
                const target = contextMenu.msg;
                setContextMenu(null);
                void copyMessageForAgent(target);
              }}
            />
            {contextMenu.msg.plainText ? (
              <MenuItem
                icon={<Copy size={14} />}
                label="复制纯文本"
                onSelect={() => {
                  const target = contextMenu.msg;
                  setContextMenu(null);
                  void copyMessagePlainText(target);
                }}
              />
            ) : null}
            {(controller.canPost || contextMenu.msg.canPin || (onInsertToPage && contextMenu.msg.plainText)) ? (
              <MenuDivider />
            ) : null}
            {controller.canPost ? (
              <MenuItem
                icon={<Reply size={14} />}
                label="回复"
                onSelect={() => {
                  const target = contextMenu.msg;
                  setContextMenu(null);
                  setReplyTo(target);
                  textareaRef.current?.focus();
                }}
              />
            ) : null}
            {contextMenu.msg.canPin ? (
              <MenuItem
                icon={contextMenu.msg.pinned ? <PinOff size={14} /> : <Pin size={14} />}
                label={contextMenu.msg.pinned ? "取消置顶" : "置顶"}
                onSelect={() => {
                  const target = contextMenu.msg;
                  setContextMenu(null);
                  void controller.togglePin(target.id, !target.pinned).catch((e) => setLocalError(errorMessage(e)));
                }}
              />
            ) : null}
            {onInsertToPage && contextMenu.msg.plainText ? (
              <MenuItem
                icon={<FilePlus2 size={14} />}
                label="插入页面正文末尾"
                onSelect={() => {
                  const target = contextMenu.msg;
                  setContextMenu(null);
                  onInsertToPage(target);
                }}
              />
            ) : null}
            {contextMenu.msg.canDelete ? (
              <>
                <MenuDivider />
                <MenuItem
                  icon={<Trash2 size={14} />}
                  label="删除"
                  tone="danger"
                  onSelect={() => {
                    const target = contextMenu.msg;
                    setContextMenu(null);
                    void controller.remove(target.id)
                      .then(() => onToast?.("已删除消息", "info"))
                      .catch((e) => setLocalError(errorMessage(e)));
                  }}
                />
              </>
            ) : null}
          </MenuList>
        ) : null}
      </Popover>

      {lightbox ? (
        <div className="chat-lightbox" role="dialog" aria-label={lightbox.name} onClick={() => setLightbox(null)}>
          <button type="button" className="icon-btn chat-lightbox__close" aria-label="关闭大图" onClick={() => setLightbox(null)}>
            <X size={18} />
          </button>
          <img src={lightbox.src} alt={lightbox.name} onClick={(e) => e.stopPropagation()} />
        </div>
      ) : null}
    </>
  );
}
