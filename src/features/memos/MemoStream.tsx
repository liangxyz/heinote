import {
  ArrowUpRight,
  AtSign,
  CheckSquare,
  Hash,
  Image as ImageIcon,
  MessageSquare,
  Mic,
  Pencil,
  Pin,
  Redo2,
  Search,
  Trash2,
  Undo2,
  X,
  Zap,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useActiveEditSurface } from "../../app/edit-surface";
import { useUi, type MemoQuickFilter } from "../../app/ui-context";
import { useWorkspace } from "../../app/workspace-context";
import { useWorkspaceState } from "../../app/workspace-store";
import { useFold } from "../../hooks/useFold";
import { useSession } from "../account/AuthGate";
import { formatSharedText, isNetworkError } from "../../platform/pwa";
import { AudioPlayer } from "../../components/AudioPlayer";
import { Modal } from "../../components/Modal";
import { BLOCK_ORDER_STEP, blocksInOrder, createBlock, orderedBlocks, pageName } from "../../core/block-tree";
import { fileCategory, isImageType } from "../../core/files";
import { createId } from "../../core/ids";
import { MENTION_CHAR } from "../../core/inline-content";
import { imeComposing } from "../../core/keyboard";
import { extractTagsFromBlockTree, memoMatchesTag, memoSummaryTitle, type MemoTagNode } from "../../core/memos";
import { inTrash, isPurging, isShelved } from "../../core/page-tree";
import { pagesInSpace } from "../../core/space-navigation";
import type { Block, BlockTree, InlineContent, LoadedNotePage, NotePage, StoredFile } from "../../core/types";
import { DocumentEditor } from "../editor/DocumentEditor";
import { MemoBlocksView } from "./MemoBlocksView";
import {
  createMemo,
  listMemos,
  listMemoTags,
  memoFileUrl,
  promoteMemo,
  trashMemo,
  updateMemo,
  uploadMemoFile,
  uploadMemoImage,
  type MemoCommentDto,
  type MemoCounts,
  type MemoDto,
} from "./memo-api";
import { VoiceRecorderBar } from "./VoiceRecorderBar";
import type { VoiceRecordingResult } from "./useVoiceRecorder";
import "./memos.css";

const EMPTY_COUNTS: MemoCounts = { all: 0, pinned: 0, commented: 0, untagged: 0, trashed: 0 };

function fullTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16).replace("T", " ");
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16).replace("T", " ");
  const pad = (value: number) => String(value).padStart(2, "0");
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfDate = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const dayDiff = Math.round((startOfToday - startOfDate) / 86_400_000);
  if (dayDiff === 0) return `今天 ${hm}`;
  if (dayDiff === 1) return `昨天 ${hm}`;
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日 ${hm}`;
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${hm}`;
}

function flattenTagPaths(nodes: MemoTagNode[], out: string[] = []): string[] {
  for (const node of nodes) {
    out.push(node.path);
    if (node.children.length) flattenTagPaths(node.children, out);
  }
  return out;
}

function freshBlankTree(): BlockTree {
  const id = createId("block");
  return { by_id: { [id]: createBlock(id) } };
}

function makeStandalonePage(id: string, tree: BlockTree): LoadedNotePage {
  const now = new Date().toISOString();
  return {
    id,
    kind: "document",
    icon: "",
    title: "",
    title_content: [],
    parent_id: null,
    created_at: now,
    updated_at: now,
    created_by: "",
    updated_by: "",
    block_tree: tree,
  };
}

function hasTreeContent(tree: BlockTree): boolean {
  return Object.values(tree.by_id).some((block) => (
    block.kind === "divider"
    || (block.kind === "file" && Boolean(block.file))
    || (block.kind === "embed" && Boolean(block.embed))
    || block.kind === "table"
    || block.content.some((run) => Boolean(run.mention) || Boolean(run.text.trim()))
  ));
}

function treeSignature(tree: BlockTree): string {
  return JSON.stringify(orderedBlocks(tree));
}

function plainTextOfMemoTree(tree: BlockTree, pages: Readonly<Record<string, NotePage>>): string {
  return [...blocksInOrder(tree)].map((block) => {
    const words = block.content.map((run) => {
      if (!run.mention) return run.text;
      if (run.mention.kind === "page") {
        const target = pages[run.mention.page_id];
        return target ? (pageName(target) || "Untitled") : "Untitled";
      }
      if (run.mention.kind === "date") return `@${run.mention.date}`;
      if (run.mention.kind === "equation") return run.mention.expression;
      if (run.mention.kind === "image" || run.mention.kind === "file") return run.mention.file.name;
      return run.text;
    }).join("");
    if (block.kind === "todo") return `- [${block.checked ? "x" : " "}] ${words}`;
    return words;
  }).join("\n");
}

function attachmentsOfMemoTree(tree: BlockTree): StoredFile[] {
  const files: StoredFile[] = [];
  const seen = new Set<string>();
  for (const block of blocksInOrder(tree)) {
    if (block.kind === "file" && block.file && !seen.has(block.file.path)) {
      seen.add(block.file.path);
      files.push(block.file);
    }
    for (const run of block.content) {
      if ((run.mention?.kind === "image" || run.mention?.kind === "file") && !seen.has(run.mention.file.path)) {
        seen.add(run.mention.file.path);
        files.push(run.mention.file);
      }
    }
  }
  return files;
}

function mentionsOfMemoTree(tree: BlockTree, pages: Readonly<Record<string, NotePage>>): Array<{ pageId: string; title: string }> {
  const out: Array<{ pageId: string; title: string }> = [];
  const seen = new Set<string>();
  for (const block of blocksInOrder(tree)) {
    for (const run of block.content) {
      if (run.mention?.kind !== "page" || seen.has(run.mention.page_id)) continue;
      seen.add(run.mention.page_id);
      const target = pages[run.mention.page_id];
      out.push({ pageId: run.mention.page_id, title: target ? (pageName(target) || "Untitled") : "Untitled" });
    }
  }
  return out;
}

function buildOptimisticMemo(
  tempId: string,
  tree: BlockTree,
  pages: Readonly<Record<string, NotePage>>,
  nowIso: string,
): MemoDto {
  const cloned = structuredClone(tree);
  const text = plainTextOfMemoTree(cloned, pages);
  const tags = extractTagsFromBlockTree(cloned);
  return {
    id: tempId,
    parentId: null,
    text,
    markdown: text,
    blockTree: cloned,
    summary: memoSummaryTitle(text),
    tags,
    pinned: false,
    archived: false,
    archivedAt: null,
    attachments: attachmentsOfMemoTree(cloned),
    mentions: mentionsOfMemoTree(cloned, pages),
    comments: [],
    commentCount: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

function buildOptimisticComment(
  tempId: string,
  parentId: string,
  draft: string,
  attachments: readonly StoredFile[],
  nowIso: string,
): MemoCommentDto {
  const byId: Record<string, Block> = {};
  let order = BLOCK_ORDER_STEP;
  if (draft) {
    for (const line of draft.split("\n")) {
      const bid = createId("block");
      byId[bid] = createBlock(bid, "text", { order, content: line ? [{ text: line }] : [] });
      order += BLOCK_ORDER_STEP;
    }
  }
  for (const file of attachments) {
    const bid = createId("block");
    if (isImageType(file.type)) {
      byId[bid] = createBlock(bid, "text", {
        order,
        content: [{ text: MENTION_CHAR, mention: { kind: "image", file } }],
      });
    } else {
      byId[bid] = createBlock(bid, "file", { order, file, content: [] });
    }
    order += BLOCK_ORDER_STEP;
  }
  if (!Object.keys(byId).length) {
    const bid = createId("block");
    byId[bid] = createBlock(bid);
  }
  const tree: BlockTree = { by_id: byId };
  return {
    id: tempId,
    parentId,
    text: draft,
    markdown: draft,
    blockTree: tree,
    tags: extractTagsFromBlockTree(tree),
    attachments: [...attachments],
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

function compareMemoDtoDesc(left: MemoDto, right: MemoDto): number {
  const leftPin = left.pinned ? 1 : 0;
  const rightPin = right.pinned ? 1 : 0;
  if (leftPin !== rightPin) return rightPin - leftPin;
  return right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id);
}

function insertMemoInOrder(list: readonly MemoDto[], item: MemoDto): MemoDto[] {
  const without = list.filter((existing) => existing.id !== item.id);
  const next = [...without, item];
  next.sort(compareMemoDtoDesc);
  return next;
}

function memoMatchesActiveView(
  memo: MemoDto,
  filter: MemoQuickFilter,
  tagFilter: string | null,
  query: string,
): boolean {
  if (filter === "pinned" && !memo.pinned) return false;
  if (filter === "commented" && memo.commentCount <= 0) return false;
  if (filter === "untagged" && memo.tags.length > 0) return false;
  if (tagFilter && !memoMatchesTag(memo.tags, tagFilter)) return false;
  const q = query.trim().normalize("NFKC").toLowerCase();
  if (q) {
    const tagNeedle = q.startsWith("#") ? q.slice(1) : q;
    const hitTag = memo.tags.some((t) => t.normalize("NFKC").toLowerCase().includes(tagNeedle));
    const hitText = memo.text.normalize("NFKC").toLowerCase().includes(q);
    const hitComment = memo.comments.some((c) => c.text.normalize("NFKC").toLowerCase().includes(q));
    if (!hitTag && !hitText && !hitComment) return false;
  }
  return true;
}

function mergeTagPaths(existing: readonly string[], tags: readonly string[]): string[] {
  if (!tags.length) return existing as string[];
  const set = new Set(existing);
  let added = false;
  for (const tag of tags) {
    const parts = tag.split("/");
    let acc = "";
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      if (!set.has(acc)) {
        set.add(acc);
        added = true;
      }
    }
  }
  return added ? [...set].sort((a, b) => a.localeCompare(b, "zh-CN")) : (existing as string[]);
}

function isPendingMemoId(id: string): boolean {
  return id.startsWith("__pending_memo_") || id.startsWith("__pending_comment_");
}

function appendInlineToLastBlock(tree: BlockTree, runs: InlineContent): { tree: BlockTree; focusId: string } {
  const roots = orderedBlocks(tree, null);
  const last = roots.at(-1);
  if (last && last.kind !== "code" && last.kind !== "divider" && last.kind !== "file" && last.kind !== "table" && last.kind !== "embed") {
    const nextBlock: Block = {
      ...last,
      content: [...last.content, ...runs],
    };
    return {
      tree: { by_id: { ...tree.by_id, [last.id]: nextBlock } },
      focusId: last.id,
    };
  }
  const blockId = createId("block");
  const order = (last?.order ?? 0) + BLOCK_ORDER_STEP;
  return {
    tree: { by_id: { ...tree.by_id, [blockId]: createBlock(blockId, "text", { order, content: runs }) } },
    focusId: blockId,
  };
}

function appendBlockKindToTree(tree: BlockTree, kind: "todo", extra?: Partial<Block>): { tree: BlockTree; focusId: string } {
  const roots = orderedBlocks(tree, null);
  const last = roots.at(-1);
  if (last && last.kind === "text" && last.content.length === 0) {
    const converted: Block = { ...last, kind, checked: false, ...extra };
    return {
      tree: { by_id: { ...tree.by_id, [last.id]: converted } },
      focusId: last.id,
    };
  }
  const blockId = createId("block");
  const order = (last?.order ?? 0) + BLOCK_ORDER_STEP;
  return {
    tree: { by_id: { ...tree.by_id, [blockId]: createBlock(blockId, kind, { order, checked: false, ...extra }) } },
    focusId: blockId,
  };
}

function appendAudioBlockToTree(
  tree: BlockTree,
  file: StoredFile,
  options: { ensureTrailingText?: boolean } = {},
): { tree: BlockTree; focusId: string } {
  const roots = orderedBlocks(tree, null);
  const onlyBlankText = roots.length === 1
    && roots[0].kind === "text"
    && roots[0].content.length === 0;
  if (onlyBlankText) {
    const audioId = createId("block");
    const audioBlock = createBlock(audioId, "file", {
      order: BLOCK_ORDER_STEP,
      file,
      content: [],
    });
    if (options.ensureTrailingText) {
      const blank = roots[0];
      return {
        tree: {
          by_id: {
            [audioId]: audioBlock,
            [blank.id]: { ...blank, order: BLOCK_ORDER_STEP * 2 },
          },
        },
        focusId: blank.id,
      };
    }
    return {
      tree: { by_id: { [audioId]: audioBlock } },
      focusId: audioId,
    };
  }
  const last = roots.at(-1);
  const audioId = createId("block");
  const order = (last?.order ?? 0) + BLOCK_ORDER_STEP;
  const audioBlock = createBlock(audioId, "file", {
    order,
    file,
    content: [],
  });
  return {
    tree: { by_id: { ...tree.by_id, [audioId]: audioBlock } },
    focusId: audioId,
  };
}

type ActiveRecorderTarget =
  | { kind: "composer" }
  | { kind: "edit-memo"; memoId: string }
  | { kind: "comment"; memoId: string }
  | { kind: "edit-comment"; commentId: string };

export function MemoStream({ onSurfaceRef }: { onSurfaceRef?: (el: HTMLElement | null) => void }) {
  const { selectPage, setPreference, openLocatedPage, spaces, createPage, applyBlockMutations } = useWorkspace();
  const { offlineSession } = useSession();
  const mobile = useFold();
  const activeSurface = useActiveEditSurface();
  const {
    memoQuickFilter,
    setMemoQuickFilter,
    memoTagFilter,
    setMemoTagFilter,
    memoTarget,
    memoRefreshNonce,
    bumpMemoRefresh,
    memoFocusNonce,
    pendingMemoShare,
    setPendingMemoShare,
    toast,
  } = useUi();

  const allPages = useWorkspaceState((state) => state.pages);
  const allPagesRef = useRef(allPages);
  allPagesRef.current = allPages;
  const personalPages = useMemo(() => {
    const scoped = pagesInSpace(allPages, spaces, "personal");
    return Object.values(scoped)
      .filter((page) => page.kind !== "memo" && page.kind !== "todo" && !inTrash(allPages, page.id) && !isPurging(allPages, page.id) && !isShelved(allPages, page.id))
      .toSorted((left, right) => (right.updated_at ?? "").localeCompare(left.updated_at ?? ""));
  }, [allPages, spaces]);

  const [memos, setMemos] = useState<MemoDto[]>([]);
  const memosRef = useRef(memos);
  memosRef.current = memos;
  const [counts, setCounts] = useState<MemoCounts>(EMPTY_COUNTS);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [streamQuery, setStreamQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [allTagPaths, setAllTagPaths] = useState<string[]>([]);

  // Composer state powered by DocumentEditor standalone
  const [composerEpoch, setComposerEpoch] = useState(1);
  const [composerTree, setComposerTree] = useState<BlockTree>(() => freshBlankTree());
  const composerTreeRef = useRef(composerTree);
  composerTreeRef.current = composerTree;
  const handleComposerTreeChange = useCallback((nextTree: BlockTree) => {
    composerTreeRef.current = nextTree;
    setComposerTree(nextTree);
  }, []);
  const [composerFocusRequest, setComposerFocusRequest] = useState<{ nonce: number; blockId?: string } | undefined>(undefined);
  const [composerShake, setComposerShake] = useState(false);
  const [offlineShareHint, setOfflineShareHint] = useState<{ title: string } | null>(null);
  const [tagPickerOpen, setTagPickerOpen] = useState(false);
  const [mentionPickerOpen, setMentionPickerOpen] = useState(false);
  const [failedMemos, setFailedMemos] = useState<Record<string, { tree: BlockTree; error: string }>>({});
  const composerWrapRef = useRef<HTMLElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Stable React keys & pending optimistic create tracking
  const clientKeysRef = useRef(new Map<string, string>());
  const pendingCreatesRef = useRef(new Map<string, Promise<MemoDto | MemoCommentDto>>());
  const resolvedIdsRef = useRef(new Map<string, string>());
  const selfRefreshCountRef = useRef(0);
  const hadSelectionOnPointerDownRef = useRef(false);
  const pointerDownPosRef = useRef<{ x: number; y: number } | null>(null);

  const keyOf = useCallback((id: string) => clientKeysRef.current.get(id) ?? id, []);

  const resolveServerId = useCallback(async (id: string): Promise<string | null> => {
    const mapped = resolvedIdsRef.current.get(id);
    if (mapped) return mapped;
    const pending = pendingCreatesRef.current.get(id);
    if (pending) {
      try {
        const created = await pending;
        return created.id;
      } catch {
        return null;
      }
    }
    if (isPendingMemoId(id)) return null;
    return id;
  }, []);

  const composerPage = useMemo(
    () => makeStandalonePage(`memo-composer-${composerEpoch}`, composerTree),
    [composerEpoch, composerTree],
  );

  // Card & comment inline DocumentEditor states
  const [expandedComments, setExpandedComments] = useState<Record<string, boolean>>({});
  const [expandedLong, setExpandedLong] = useState<Record<string, boolean>>({});
  const [editingMemo, setEditingMemo] = useState<{ sessionKey: string; memo: MemoDto; tree: BlockTree; baseSig: string } | null>(null);
  const editingMemoRef = useRef(editingMemo);
  editingMemoRef.current = editingMemo;
  const savingMemoIdRef = useRef<string | null>(null);

  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>({});
  const [commentAttachments, setCommentAttachments] = useState<Record<string, StoredFile[]>>({});
  const [activeRecorder, setActiveRecorder] = useState<ActiveRecorderTarget | null>(null);
  const [uploadingAudio, setUploadingAudio] = useState(false);
  const [editingComment, setEditingComment] = useState<{ sessionKey: string; memoId: string; comment: MemoCommentDto; tree: BlockTree; baseSig: string } | null>(null);
  const editingCommentRef = useRef(editingComment);
  editingCommentRef.current = editingComment;
  const savingCommentIdRef = useRef<string | null>(null);

  const [promoteTarget, setPromoteTarget] = useState<MemoDto | null>(null);
  const [promoteTitle, setPromoteTitle] = useState("");
  const [promoting, setPromoting] = useState(false);
  const [previewFile, setPreviewFile] = useState<StoredFile | null>(null);
  const [flashMemoId, setFlashMemoId] = useState<string | null>(null);
  const [flashCommentId, setFlashCommentId] = useState<string | null>(null);
  const flashTimerRef = useRef<number | null>(null);

  const loadedOnceRef = useRef(false);
  const surfaceRef = useRef<HTMLElement | null>(null);
  const attachSurface = useCallback((el: HTMLElement | null) => {
    surfaceRef.current = el;
    onSurfaceRef?.(el);
  }, [onSurfaceRef]);

  useEffect(() => {
    if (!streamQuery.trim()) {
      setDebouncedQuery("");
      return;
    }
    const timer = window.setTimeout(() => setDebouncedQuery(streamQuery), 180);
    return () => window.clearTimeout(timer);
  }, [streamQuery]);

  const refreshTagPaths = useCallback(() => {
    void listMemoTags()
      .then((tagRes) => setAllTagPaths(flattenTagPaths(tagRes.tags)))
      .catch(() => undefined);
  }, []);

  const notifyExternalMemoRefresh = useCallback((options: { refreshTags?: boolean } = {}) => {
    selfRefreshCountRef.current += 1;
    bumpMemoRefresh();
    if (options.refreshTags) refreshTagPaths();
  }, [bumpMemoRefresh, refreshTagPaths]);

  const loadStream = useCallback((aroundId?: string, includeTags = true) => {
    const controller = new AbortController();
    if (!loadedOnceRef.current) setLoading(true);
    const listPromise = listMemos({
      limit: 30,
      filter: memoQuickFilter,
      tag: memoTagFilter,
      q: debouncedQuery,
      around: aroundId,
      signal: controller.signal,
    });
    const tagPromise = includeTags ? listMemoTags(controller.signal) : Promise.resolve(null);
    void Promise.all([listPromise, tagPromise])
      .then(([listRes, tagRes]) => {
        if (controller.signal.aborted) return;
        loadedOnceRef.current = true;
        setMemos((prev) => {
          // Preserve any still-in-flight optimistic or failed memos at the top if they match.
          const transient = prev.filter((item) => isPendingMemoId(item.id)
            && memoMatchesActiveView(item, memoQuickFilter, memoTagFilter, debouncedQuery));
          if (!transient.length) return listRes.memos;
          let merged = listRes.memos;
          for (const item of transient) merged = insertMemoInOrder(merged, item);
          return merged;
        });
        setCounts(listRes.counts);
        setNextCursor(listRes.nextCursor);
        setHasMore(listRes.hasMore);
        if (tagRes) setAllTagPaths(flattenTagPaths(tagRes.tags));
        setLoading(false);
      })
      .catch((reason) => {
        if (controller.signal.aborted) return;
        loadedOnceRef.current = true;
        setLoading(false);
        if (offlineSession || isNetworkError(reason)) return;
        toast(reason instanceof Error ? reason.message : "加载闪念失败。", "error");
      });
    return () => controller.abort();
  }, [debouncedQuery, memoQuickFilter, memoTagFilter, offlineSession, toast]);

  const lastExternalRefreshRef = useRef(memoRefreshNonce);
  useEffect(() => {
    if (memoRefreshNonce !== lastExternalRefreshRef.current) {
      lastExternalRefreshRef.current = memoRefreshNonce;
      if (selfRefreshCountRef.current > 0) {
        selfRefreshCountRef.current -= 1;
        return;
      }
      return loadStream(memoTarget?.memoId, true);
    }
    return loadStream(memoTarget?.memoId, !loadedOnceRef.current);
  }, [loadStream, memoRefreshNonce, memoTarget?.memoId]);

  const focusComposerBlock = useCallback((blockId?: string) => {
    setComposerFocusRequest((prev) => ({ nonce: (prev?.nonce ?? 0) + 1, blockId }));
  }, []);

  useEffect(() => {
    if (!memoFocusNonce) return;
    surfaceRef.current?.scrollTo({ top: 0, behavior: "smooth" });
    focusComposerBlock();
  }, [focusComposerBlock, memoFocusNonce]);

  useEffect(() => {
    if (!pendingMemoShare) return;
    const payload = pendingMemoShare;
    setPendingMemoShare(null);
    const sharedText = formatSharedText(payload);
    if (sharedText) {
      const res = appendInlineToLastBlock(composerTreeRef.current, [{ text: sharedText }]);
      composerTreeRef.current = res.tree;
      setComposerTree(res.tree);
      focusComposerBlock(res.focusId);
    }
    const online = !offlineSession && (typeof navigator === "undefined" || navigator.onLine !== false);
    if (payload.files.length > 0 && online) {
      const files = payload.files.map((item) => new File([item.blob], item.name, { type: item.type }));
      void handleUploadFiles(files);
    } else if (payload.files.length > 0 && !online) {
      toast("当前处于离线状态，图片暂未上传；可先保存文字草稿", "info");
    }
    if (!online) {
      setOfflineShareHint({ title: payload.title.trim() || "离线分享" });
    }
    surfaceRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  }, [focusComposerBlock, offlineSession, pendingMemoShare, setPendingMemoShare, toast]);

  useEffect(() => {
    if (!memoTarget) return;
    const { memoId, commentId } = memoTarget;
    if (commentId) setExpandedComments((prev) => ({ ...prev, [memoId]: true }));
    setFlashMemoId(memoId);
    setFlashCommentId(commentId ?? null);
    const scrollTimer = window.setTimeout(() => {
      const targetEl = document.getElementById(commentId ? `memo-comment-${commentId}` : `memo-card-${memoId}`);
      targetEl?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 80);
    const clearTimer = window.setTimeout(() => {
      setFlashMemoId(null);
      setFlashCommentId(null);
    }, 1700);
    return () => {
      window.clearTimeout(scrollTimer);
      window.clearTimeout(clearTimer);
    };
  }, [memoTarget, memos.length]);

  const handleFollowLink = useCallback((pageId: string) => {
    if (!pageId || !allPages[pageId]) return;
    selectPage(pageId);
    setPreference("sidebar_view", "files");
  }, [allPages, selectPage, setPreference]);

  const handleToggleTag = useCallback((tag: string) => {
    setMemoTagFilter(memoTagFilter === tag ? null : tag);
    setMemoQuickFilter("all");
  }, [memoTagFilter, setMemoQuickFilter, setMemoTagFilter]);

  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await listMemos({
        limit: 30,
        cursor: nextCursor,
        filter: memoQuickFilter,
        tag: memoTagFilter,
        q: streamQuery,
      });
      setMemos((prev) => {
        const seen = new Set(prev.map((m) => m.id));
        return [...prev, ...res.memos.filter((m) => !seen.has(m.id))];
      });
      setNextCursor(res.nextCursor);
      setHasMore(res.hasMore);
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "加载更多失败。", "error");
    } finally {
      setLoadingMore(false);
    }
  };

  const handleUploadFiles = async (files: FileList | File[]) => {
    for (const file of files) {
      const category = fileCategory({ name: file.name, type: file.type });
      if (category === "image") {
        try {
          const stored = await uploadMemoImage(file);
          const roots = orderedBlocks(composerTreeRef.current, null);
          const last = roots.at(-1);
          const blockId = createId("block");
          const order = (last?.order ?? 0) + BLOCK_ORDER_STEP;
          const imgBlock = createBlock(blockId, "text", {
            order,
            content: [{ text: MENTION_CHAR, mention: { kind: "image", file: stored } }],
          });
          setComposerTree((prev) => ({ by_id: { ...prev.by_id, [blockId]: imgBlock } }));
        } catch (reason) {
          toast(reason instanceof Error ? reason.message : "图片上传失败。", "error");
        }
      } else if (category === "audio") {
        try {
          const stored = await uploadMemoFile(file);
          setComposerTree((prev) => appendAudioBlockToTree(prev, stored, { ensureTrailingText: true }).tree);
        } catch (reason) {
          toast(reason instanceof Error ? reason.message : "音频上传失败。", "error");
        }
      }
    }
  };

  const flashCard = useCallback((id: string) => {
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    setFlashMemoId(id);
    flashTimerRef.current = window.setTimeout(() => {
      setFlashMemoId(null);
      flashTimerRef.current = null;
    }, 1400);
  }, []);

  useEffect(() => () => {
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
  }, []);

  const persistOptimisticMemo = useCallback((tempId: string, latest: BlockTree, optimistic: MemoDto) => {
    const req = createMemo({ blockTree: latest }) as Promise<MemoDto>;
    pendingCreatesRef.current.set(tempId, req);
    void req
      .then((created) => {
        pendingCreatesRef.current.delete(tempId);
        resolvedIdsRef.current.set(tempId, created.id);
        clientKeysRef.current.set(created.id, clientKeysRef.current.get(tempId) ?? tempId);
        setFailedMemos((prev) => {
          if (!prev[tempId]) return prev;
          const next = { ...prev };
          delete next[tempId];
          return next;
        });
        setMemos((prev) => prev.map((item) => {
          if (item.id !== tempId) return item;
          const keptLocalEdit = item.blockTree !== optimistic.blockTree;
          return {
            ...created,
            ...(keptLocalEdit ? {
              blockTree: item.blockTree,
              text: item.text,
              markdown: item.markdown,
              summary: item.summary,
              tags: item.tags,
              attachments: item.attachments,
              mentions: item.mentions,
            } : {}),
            pinned: item.pinned || created.pinned,
            // Keep any local comments or edits that started before POST returned.
            comments: item.comments.length ? item.comments.map((c) => ({ ...c, parentId: created.id })) : created.comments,
            commentCount: Math.max(created.commentCount, item.commentCount),
          };
        }));
        setEditingMemo((curr) => (curr && curr.memo.id === tempId ? { ...curr, memo: { ...created, blockTree: curr.memo.blockTree } } : curr));
        setExpandedComments((prev) => (prev[tempId] ? { ...prev, [created.id]: true } : prev));
        setExpandedLong((prev) => (prev[tempId] ? { ...prev, [created.id]: true } : prev));
        setFlashMemoId((curr) => (curr === tempId ? created.id : curr));
        if (created.tags.length) setAllTagPaths((prev) => mergeTagPaths(prev, created.tags));
        notifyExternalMemoRefresh({ refreshTags: created.tags.length > 0 });
      })
      .catch((reason) => {
        pendingCreatesRef.current.delete(tempId);
        const msg = reason instanceof Error ? reason.message : "发送闪念失败。";
        toast(msg, "error");
        if (!hasTreeContent(composerTreeRef.current)) {
          // Composer is still empty: restore draft directly so nothing is lost.
          setMemos((prev) => prev.filter((item) => item.id !== tempId));
          setCounts((prev) => ({
            ...prev,
            all: Math.max(0, prev.all - 1),
            untagged: optimistic.tags.length === 0 ? Math.max(0, prev.untagged - 1) : prev.untagged,
          }));
          composerTreeRef.current = latest;
          setComposerTree(latest);
          setComposerEpoch((epoch) => epoch + 1);
        } else {
          // User already started typing a new memo: keep the card with inline retry/discard.
          setFailedMemos((prev) => ({ ...prev, [tempId]: { tree: latest, error: msg } }));
        }
      });
  }, [notifyExternalMemoRefresh, toast]);

  const submitComposer = useCallback((overrideTree?: BlockTree) => {
    const raw = overrideTree ?? composerTreeRef.current;
    if (!hasTreeContent(raw)) {
      setComposerShake(false);
      requestAnimationFrame(() => setComposerShake(true));
      toast("请输入闪念内容、图片或录音", "info");
      return;
    }
    const latest = structuredClone(raw);
    const nowIso = new Date().toISOString();
    const tempId = `__pending_memo_${createId("memo")}`;
    clientKeysRef.current.set(tempId, tempId);
    const optimistic = buildOptimisticMemo(tempId, latest, allPagesRef.current, nowIso);

    // 0ms optimistic UI: clear composer & insert card into the feed immediately.
    const keepFocus = !mobile && Boolean(composerWrapRef.current?.contains(document.activeElement));
    const blank = freshBlankTree();
    composerTreeRef.current = blank;
    setComposerTree(blank);
    setComposerEpoch((epoch) => epoch + 1);
    if (keepFocus) focusComposerBlock();
    setOfflineShareHint(null);
    setTagPickerOpen(false);
    setMentionPickerOpen(false);
    setActiveRecorder((curr) => (curr?.kind === "composer" ? null : curr));

    setCounts((prev) => ({
      ...prev,
      all: prev.all + 1,
      untagged: optimistic.tags.length === 0 ? prev.untagged + 1 : prev.untagged,
    }));
    if (optimistic.tags.length) setAllTagPaths((prev) => mergeTagPaths(prev, optimistic.tags));

    if (memoMatchesActiveView(optimistic, memoQuickFilter, memoTagFilter, debouncedQuery)) {
      setMemos((prev) => insertMemoInOrder(prev, optimistic));
      flashCard(tempId);
    } else if (memoTagFilter) {
      toast(`已发送（未含 #${memoTagFilter}，已归入全部闪念）`, "info");
    } else {
      toast("已发送，已归入全部闪念", "info");
    }

    persistOptimisticMemo(tempId, latest, optimistic);
  }, [debouncedQuery, flashCard, focusComposerBlock, memoQuickFilter, memoTagFilter, mobile, persistOptimisticMemo, toast]);

  const retryFailedMemo = useCallback((tempId: string) => {
    const failed = failedMemos[tempId];
    const existing = memosRef.current.find((item) => item.id === tempId);
    if (!failed || !existing) return;
    setFailedMemos((prev) => {
      const next = { ...prev };
      delete next[tempId];
      return next;
    });
    persistOptimisticMemo(tempId, failed.tree, existing);
  }, [failedMemos, persistOptimisticMemo]);

  const discardFailedMemo = useCallback((tempId: string) => {
    const existing = memosRef.current.find((item) => item.id === tempId);
    setFailedMemos((prev) => {
      const next = { ...prev };
      delete next[tempId];
      return next;
    });
    setMemos((prev) => prev.filter((item) => item.id !== tempId));
    if (existing) {
      setCounts((prev) => ({
        ...prev,
        all: Math.max(0, prev.all - 1),
        untagged: existing.tags.length === 0 ? Math.max(0, prev.untagged - 1) : prev.untagged,
      }));
    }
  }, []);

  const handleComposerVoiceComplete = useCallback(async (result: VoiceRecordingResult, mode: "insert" | "send") => {
    setUploadingAudio(true);
    try {
      const stored = await uploadMemoFile(result.file, { duration: result.duration });
      if (mode === "send") {
        const next = appendAudioBlockToTree(composerTreeRef.current, stored, { ensureTrailingText: false }).tree;
        setActiveRecorder(null);
        submitComposer(next);
      } else {
        const res = appendAudioBlockToTree(composerTreeRef.current, stored, { ensureTrailingText: true });
        composerTreeRef.current = res.tree;
        setComposerTree(res.tree);
        setActiveRecorder(null);
        focusComposerBlock(res.focusId);
      }
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "上传录音失败。", "error");
    } finally {
      setUploadingAudio(false);
    }
  }, [focusComposerBlock, submitComposer, toast]);

  const handleEditMemoVoiceComplete = useCallback(async (memoId: string, result: VoiceRecordingResult) => {
    setUploadingAudio(true);
    try {
      const stored = await uploadMemoFile(result.file, { duration: result.duration });
      setEditingMemo((prev) => {
        if (!prev || prev.memo.id !== memoId) return prev;
        return { ...prev, tree: appendAudioBlockToTree(prev.tree, stored).tree };
      });
      setActiveRecorder(null);
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "上传录音失败。", "error");
    } finally {
      setUploadingAudio(false);
    }
  }, [toast]);

  const handleEditCommentVoiceComplete = useCallback(async (commentId: string, result: VoiceRecordingResult) => {
    setUploadingAudio(true);
    try {
      const stored = await uploadMemoFile(result.file, { duration: result.duration });
      setEditingComment((prev) => {
        if (!prev || prev.comment.id !== commentId) return prev;
        return { ...prev, tree: appendAudioBlockToTree(prev.tree, stored).tree };
      });
      setActiveRecorder(null);
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "上传录音失败。", "error");
    } finally {
      setUploadingAudio(false);
    }
  }, [toast]);

  const saveShareAsOfflineNote = useCallback(() => {
    const latest = composerTreeRef.current;
    if (!hasTreeContent(latest)) return;
    const pageTitle = offlineShareHint?.title || "离线分享";
    const pageId = createPage(null, "document", { title: pageTitle });
    if (!pageId) return;
    const blocks = orderedBlocks(latest, null).filter((block) => (
      block.kind === "divider"
      || (block.kind === "file" && Boolean(block.file))
      || block.content.some((run) => Boolean(run.mention) || Boolean(run.text.trim()))
    ));
    if (blocks.length > 0) {
      applyBlockMutations(pageId, blocks.map((block, index) => ({
        action: "put" as const,
        block: { ...block, order: (index + 1) * BLOCK_ORDER_STEP },
      })));
    }
    const blank = freshBlankTree();
    composerTreeRef.current = blank;
    setComposerTree(blank);
    setComposerEpoch((epoch) => epoch + 1);
    setOfflineShareHint(null);
    setPreference("sidebar_view", "files");
    toast("已保存为离线笔记，联网后将自动同步", "info");
  }, [applyBlockMutations, createPage, offlineShareHint?.title, setPreference, toast]);

  const handleComposerShortcut = useCallback((event: ReactKeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      submitComposer();
      return true;
    }
    return false;
  }, [submitComposer]);

  const togglePinMemo = async (memo: MemoDto) => {
    const nextPinned = !memo.pinned;
    const optimistic: MemoDto = { ...memo, pinned: nextPinned };
    setCounts((prev) => ({ ...prev, pinned: Math.max(0, prev.pinned + (nextPinned ? 1 : -1)) }));
    setMemos((prev) => {
      if (memoQuickFilter === "pinned" && !nextPinned) return prev.filter((item) => item.id !== memo.id);
      return insertMemoInOrder(prev, optimistic);
    });
    try {
      const serverId = await resolveServerId(memo.id);
      if (!serverId) throw new Error("闪念尚未完成保存，请稍后重试。");
      const updated = await updateMemo(serverId, { pinned: nextPinned }) as MemoDto;
      setMemos((prev) => {
        if (memoQuickFilter === "pinned" && !updated.pinned) return prev.filter((item) => item.id !== serverId && item.id !== memo.id);
        return insertMemoInOrder(prev.filter((item) => item.id !== memo.id), updated);
      });
      notifyExternalMemoRefresh();
    } catch (reason) {
      setCounts((prev) => ({ ...prev, pinned: Math.max(0, prev.pinned + (nextPinned ? -1 : 1)) }));
      setMemos((prev) => insertMemoInOrder(prev, memo));
      toast(reason instanceof Error ? reason.message : "更新置顶状态失败。", "error");
    }
  };

  const startEditMemo = useCallback((memo: MemoDto) => {
    setExpandedLong((prev) => (prev[memo.id] ? prev : { ...prev, [memo.id]: true }));
    const cloned = structuredClone(memo.blockTree);
    setEditingMemo({ sessionKey: keyOf(memo.id), memo, tree: cloned, baseSig: treeSignature(cloned) });
  }, [keyOf]);

  const commitEditMemo = useCallback(async () => {
    const current = editingMemoRef.current;
    if (!current || savingMemoIdRef.current === current.sessionKey) return;
    const nextSig = treeSignature(current.tree);
    if (nextSig === current.baseSig) {
      setEditingMemo((curr) => (curr?.sessionKey === current.sessionKey ? null : curr));
      return;
    }
    if (!hasTreeContent(current.tree)) {
      setEditingMemo((curr) => (curr?.sessionKey === current.sessionKey ? null : curr));
      toast("闪念内容不能为空。", "error");
      return;
    }
    savingMemoIdRef.current = current.sessionKey;
    setEditingMemo((curr) => (curr?.sessionKey === current.sessionKey ? null : curr));

    // Optimistically apply edited tree immediately so closing editor never flickers old text.
    const prevMemo = memosRef.current.find((item) => item.id === current.memo.id) ?? current.memo;
    const nextTree = structuredClone(current.tree);
    const nextText = plainTextOfMemoTree(nextTree, allPagesRef.current);
    const nextTags = extractTagsFromBlockTree(nextTree);
    const untaggedDelta = (nextTags.length === 0 ? 1 : 0) - (prevMemo.tags.length === 0 ? 1 : 0);
    const optimisticUpdated: MemoDto = {
      ...prevMemo,
      blockTree: nextTree,
      text: nextText,
      markdown: nextText,
      summary: memoSummaryTitle(nextText),
      tags: nextTags,
      attachments: attachmentsOfMemoTree(nextTree),
      mentions: mentionsOfMemoTree(nextTree, allPagesRef.current),
      updatedAt: new Date().toISOString(),
    };
    setMemos((prev) => prev.map((item) => (item.id === current.memo.id ? optimisticUpdated : item)));
    if (untaggedDelta !== 0) {
      setCounts((prev) => ({ ...prev, untagged: Math.max(0, prev.untagged + untaggedDelta) }));
    }
    if (nextTags.length) setAllTagPaths((prev) => mergeTagPaths(prev, nextTags));

    try {
      const serverId = await resolveServerId(current.memo.id);
      if (!serverId) throw new Error("闪念尚未完成保存，请稍后重试。");
      const updated = await updateMemo(serverId, { blockTree: nextTree }) as MemoDto;
      setMemos((prev) => prev.map((item) => (item.id === serverId || item.id === current.memo.id ? updated : item)));
      const tagsChanged = prevMemo.tags.join(",") !== updated.tags.join(",");
      notifyExternalMemoRefresh({ refreshTags: tagsChanged });
    } catch (reason) {
      setMemos((prev) => prev.map((item) => (item.id === current.memo.id ? prevMemo : item)));
      if (untaggedDelta !== 0) {
        setCounts((prev) => ({ ...prev, untagged: Math.max(0, prev.untagged - untaggedDelta) }));
      }
      toast(reason instanceof Error ? reason.message : "保存修改失败。", "error");
    } finally {
      if (savingMemoIdRef.current === current.sessionKey) savingMemoIdRef.current = null;
    }
  }, [notifyExternalMemoRefresh, resolveServerId, toast]);

  const handleEditMemoShortcut = useCallback((event: ReactKeyboardEvent) => {
    if (event.key === "Escape") {
      setEditingMemo(null);
      return true;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      void commitEditMemo();
      return true;
    }
    return false;
  }, [commitEditMemo]);

  const editingMemoPage = useMemo(
    () => (editingMemo ? makeStandalonePage(`memo-edit-${editingMemo.sessionKey}`, editingMemo.tree) : null),
    [editingMemo],
  );

  const toggleTodoBlock = async (memo: MemoDto, blockId: string, nextChecked: boolean) => {
    const existingBlock = memo.blockTree.by_id[blockId];
    if (!existingBlock || existingBlock.kind !== "todo") return;
    const nextTree: BlockTree = {
      by_id: {
        ...memo.blockTree.by_id,
        [blockId]: { ...existingBlock, checked: nextChecked },
      },
    };
    const prevTree = memo.blockTree;
    setMemos((prev) => prev.map((item) => (item.id === memo.id ? { ...item, blockTree: nextTree } : item)));
    try {
      const serverId = await resolveServerId(memo.id);
      if (!serverId) throw new Error("闪念尚未完成保存，请稍后重试。");
      const updated = await updateMemo(serverId, { blockTree: nextTree }) as MemoDto;
      setMemos((prev) => prev.map((item) => (item.id === serverId || item.id === memo.id ? updated : item)));
    } catch (reason) {
      setMemos((prev) => prev.map((item) => (item.id === memo.id ? { ...item, blockTree: prevTree } : item)));
      toast(reason instanceof Error ? reason.message : "更新待办状态失败。", "error");
    }
  };

  const handleTrashMemo = async (memo: MemoDto) => {
    if (failedMemos[memo.id]) {
      discardFailedMemo(memo.id);
      return;
    }
    setMemos((prev) => prev.filter((item) => item.id !== memo.id));
    setCounts((prev) => ({
      all: Math.max(0, prev.all - 1),
      pinned: memo.pinned ? Math.max(0, prev.pinned - 1) : prev.pinned,
      commented: memo.commentCount > 0 ? Math.max(0, prev.commented - 1) : prev.commented,
      untagged: memo.tags.length === 0 ? Math.max(0, prev.untagged - 1) : prev.untagged,
      trashed: prev.trashed + 1,
    }));
    toast("已移入回收站", "info");
    try {
      const serverId = await resolveServerId(memo.id);
      if (!serverId) throw new Error("闪念尚未完成保存，请稍后重试。");
      await trashMemo(serverId);
      notifyExternalMemoRefresh({ refreshTags: memo.tags.length > 0 });
    } catch (reason) {
      setMemos((prev) => insertMemoInOrder(prev, memo));
      setCounts((prev) => ({
        all: prev.all + 1,
        pinned: memo.pinned ? prev.pinned + 1 : prev.pinned,
        commented: memo.commentCount > 0 ? prev.commented + 1 : prev.commented,
        untagged: memo.tags.length === 0 ? prev.untagged + 1 : prev.untagged,
        trashed: Math.max(0, prev.trashed - 1),
      }));
      toast(reason instanceof Error ? reason.message : "移入回收站失败。", "error");
    }
  };

  const submitComment = async (memoId: string, extraAttachments?: StoredFile[]) => {
    const draft = (commentDrafts[memoId] ?? "").trim();
    const files = [...(commentAttachments[memoId] ?? []), ...(extraAttachments ?? [])];
    if (!draft && !files.length) return;

    const targetMemo = memosRef.current.find((item) => item.id === memoId);
    const wasUncommented = (targetMemo?.commentCount ?? 0) === 0;
    const tempCommentId = `__pending_comment_${createId("memo")}`;
    clientKeysRef.current.set(tempCommentId, tempCommentId);
    const optimisticComment = buildOptimisticComment(tempCommentId, memoId, draft, files, new Date().toISOString());

    // 0ms optimistic comment append & input reset
    setCommentDrafts((prev) => ({ ...prev, [memoId]: "" }));
    const inputEl = document.getElementById(`memo-comment-input-${memoId}`) as HTMLTextAreaElement | null;
    if (inputEl) inputEl.style.height = "";
    setCommentAttachments((prev) => {
      if (!prev[memoId]?.length) return prev;
      const next = { ...prev };
      delete next[memoId];
      return next;
    });
    setActiveRecorder((curr) => (curr?.kind === "comment" && curr.memoId === memoId ? null : curr));
    setExpandedComments((prev) => ({ ...prev, [memoId]: true }));
    setMemos((prev) => prev.map((item) => (item.id === memoId ? {
      ...item,
      comments: [...item.comments, optimisticComment],
      commentCount: item.commentCount + 1,
    } : item)));
    if (wasUncommented) {
      setCounts((prev) => ({ ...prev, commented: prev.commented + 1 }));
    }

    const req = (async () => {
      const parentServerId = await resolveServerId(memoId);
      if (!parentServerId) throw new Error("原闪念尚未完成保存，请稍后重试。");
      return await createMemo({
        ...(draft ? { markdown: draft } : {}),
        ...(files.length ? { attachments: files } : {}),
        parentId: parentServerId,
      }) as MemoCommentDto;
    })();
    pendingCreatesRef.current.set(tempCommentId, req);
    try {
      const created = await req;
      pendingCreatesRef.current.delete(tempCommentId);
      resolvedIdsRef.current.set(tempCommentId, created.id);
      clientKeysRef.current.set(created.id, clientKeysRef.current.get(tempCommentId) ?? tempCommentId);
      setMemos((prev) => prev.map((item) => (item.id === memoId || item.id === created.parentId ? {
        ...item,
        comments: item.comments.map((c) => (c.id === tempCommentId ? created : c)),
      } : item)));
      setEditingComment((curr) => (curr && curr.comment.id === tempCommentId ? { ...curr, memoId: created.parentId, comment: created } : curr));
      notifyExternalMemoRefresh();
      toast("批注已添加，原卡片位置不变", "success");
    } catch (reason) {
      pendingCreatesRef.current.delete(tempCommentId);
      setMemos((prev) => prev.map((item) => (item.id === memoId ? {
        ...item,
        comments: item.comments.filter((c) => c.id !== tempCommentId),
        commentCount: Math.max(0, item.commentCount - 1),
      } : item)));
      if (wasUncommented) {
        setCounts((prev) => ({ ...prev, commented: Math.max(0, prev.commented - 1) }));
      }
      if (draft) setCommentDrafts((prev) => ({ ...prev, [memoId]: prev[memoId] || draft }));
      if (files.length) setCommentAttachments((prev) => ({ ...prev, [memoId]: prev[memoId]?.length ? prev[memoId] : files }));
      toast(reason instanceof Error ? reason.message : "发送批注失败。", "error");
    }
  };

  const handleCommentVoiceComplete = async (memoId: string, result: VoiceRecordingResult, mode: "insert" | "send") => {
    setUploadingAudio(true);
    try {
      const stored = await uploadMemoFile(result.file, { duration: result.duration });
      if (mode === "send") {
        setActiveRecorder(null);
        await submitComment(memoId, [stored]);
      } else {
        setCommentAttachments((prev) => ({
          ...prev,
          [memoId]: [...(prev[memoId] ?? []), stored],
        }));
        setActiveRecorder(null);
      }
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "上传语音批注失败。", "error");
    } finally {
      setUploadingAudio(false);
    }
  };

  const startEditComment = useCallback((memoId: string, comment: MemoCommentDto) => {
    const cloned = structuredClone(comment.blockTree);
    setEditingComment({ sessionKey: keyOf(comment.id), memoId, comment, tree: cloned, baseSig: treeSignature(cloned) });
  }, [keyOf]);

  const commitEditComment = useCallback(async () => {
    const current = editingCommentRef.current;
    if (!current || savingCommentIdRef.current === current.sessionKey) return;
    const nextSig = treeSignature(current.tree);
    if (nextSig === current.baseSig) {
      setEditingComment((curr) => (curr?.sessionKey === current.sessionKey ? null : curr));
      return;
    }
    if (!hasTreeContent(current.tree)) {
      setEditingComment((curr) => (curr?.sessionKey === current.sessionKey ? null : curr));
      toast("批注内容不能为空。", "error");
      return;
    }
    savingCommentIdRef.current = current.sessionKey;
    setEditingComment((curr) => (curr?.sessionKey === current.sessionKey ? null : curr));

    const nextTree = structuredClone(current.tree);
    const nextText = plainTextOfMemoTree(nextTree, allPagesRef.current);
    const prevComment = current.comment;
    const optimisticComment: MemoCommentDto = {
      ...prevComment,
      blockTree: nextTree,
      text: nextText,
      markdown: nextText,
      tags: extractTagsFromBlockTree(nextTree),
      attachments: attachmentsOfMemoTree(nextTree),
      updatedAt: new Date().toISOString(),
    };
    setMemos((prev) => prev.map((item) => (item.id === current.memoId ? {
      ...item,
      comments: item.comments.map((c) => (c.id === current.comment.id ? optimisticComment : c)),
    } : item)));

    try {
      const serverId = await resolveServerId(current.comment.id);
      if (!serverId) throw new Error("批注尚未完成保存，请稍后重试。");
      const updated = await updateMemo(serverId, { blockTree: nextTree }) as MemoCommentDto;
      setMemos((prev) => prev.map((item) => (item.id === current.memoId || item.id === updated.parentId ? {
        ...item,
        comments: item.comments.map((c) => (c.id === serverId || c.id === current.comment.id ? updated : c)),
      } : item)));
      notifyExternalMemoRefresh();
    } catch (reason) {
      setMemos((prev) => prev.map((item) => (item.id === current.memoId ? {
        ...item,
        comments: item.comments.map((c) => (c.id === current.comment.id ? prevComment : c)),
      } : item)));
      toast(reason instanceof Error ? reason.message : "更新批注失败。", "error");
    } finally {
      if (savingCommentIdRef.current === current.sessionKey) savingCommentIdRef.current = null;
    }
  }, [notifyExternalMemoRefresh, resolveServerId, toast]);

  const handleEditCommentShortcut = useCallback((event: ReactKeyboardEvent) => {
    if (event.key === "Escape") {
      setEditingComment(null);
      return true;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      void commitEditComment();
      return true;
    }
    return false;
  }, [commitEditComment]);

  const editingCommentPage = useMemo(
    () => (editingComment ? makeStandalonePage(`memo-comment-edit-${editingComment.sessionKey}`, editingComment.tree) : null),
    [editingComment],
  );

  const removeComment = async (memoId: string, commentId: string) => {
    const targetMemo = memosRef.current.find((item) => item.id === memoId);
    const prevComments = targetMemo?.comments ?? [];
    const becameUncommented = (targetMemo?.commentCount ?? 0) === 1;
    setMemos((prev) => prev.map((item) => (item.id === memoId ? {
      ...item,
      comments: item.comments.filter((c) => c.id !== commentId),
      commentCount: Math.max(0, item.commentCount - 1),
    } : item)));
    if (becameUncommented) {
      setCounts((prev) => ({ ...prev, commented: Math.max(0, prev.commented - 1) }));
    }
    try {
      const serverId = await resolveServerId(commentId);
      if (!serverId) throw new Error("批注尚未完成保存，请稍后重试。");
      await trashMemo(serverId);
      notifyExternalMemoRefresh();
    } catch (reason) {
      setMemos((prev) => prev.map((item) => (item.id === memoId ? {
        ...item,
        comments: prevComments,
        commentCount: prevComments.length,
      } : item)));
      if (becameUncommented) {
        setCounts((prev) => ({ ...prev, commented: prev.commented + 1 }));
      }
      toast(reason instanceof Error ? reason.message : "删除批注失败。", "error");
    }
  };

  const confirmPromote = async () => {
    if (!promoteTarget || promoting) return;
    setPromoting(true);
    try {
      const serverId = await resolveServerId(promoteTarget.id);
      if (!serverId) throw new Error("闪念尚未完成保存，请稍后重试。");
      const res = await promoteMemo(serverId, promoteTitle.trim() || undefined);
      setPromoteTarget(null);
      notifyExternalMemoRefresh({ refreshTags: promoteTarget.tags.length > 0 });
      await openLocatedPage(res.page.id);
      setPreference("sidebar_view", "files");
      toast(`已转为正式页面「${res.page.title}」`, "success");
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "转为正式页面失败。", "error");
    } finally {
      setPromoting(false);
    }
  };

  const handleBodyPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const sel = window.getSelection();
    const container = event.currentTarget;
    hadSelectionOnPointerDownRef.current = Boolean(
      sel && !sel.isCollapsed && (
        (sel.anchorNode && container.contains(sel.anchorNode))
        || (sel.focusNode && container.contains(sel.focusNode))
      ),
    );
    pointerDownPosRef.current = { x: event.clientX, y: event.clientY };
  }, []);

  const shouldIgnoreBodyClick = useCallback((event: React.MouseEvent<HTMLDivElement>): boolean => {
    const hadSel = hadSelectionOnPointerDownRef.current;
    hadSelectionOnPointerDownRef.current = false;
    const down = pointerDownPosRef.current;
    pointerDownPosRef.current = null;
    if (hadSel) return true;
    const sel = window.getSelection();
    const container = event.currentTarget;
    const selInContainer = Boolean(
      sel && (!sel.isCollapsed || sel.toString()) && (
        (sel.anchorNode && container.contains(sel.anchorNode))
        || (sel.focusNode && container.contains(sel.focusNode))
      ),
    );
    if (selInContainer) return true;
    if (down && Math.hypot(event.clientX - down.x, event.clientY - down.y) > 8) return true;
    if ((event.target as HTMLElement).closest("button, [role='button'], a, input, audio, .audio-player")) return true;
    return false;
  }, []);

  const filterTabs: Array<{ id: MemoQuickFilter; label: string; count: number }> = [
    { id: "all", label: "全部", count: counts.all },
    { id: "pinned", label: "已置顶", count: counts.pinned },
    { id: "commented", label: "有批注", count: counts.commented },
    { id: "untagged", label: "无标签", count: counts.untagged },
  ];

  const composerHasContent = hasTreeContent(composerTree);
  const mobileEditingMain = mobile && activeSurface?.container === "main" && activeSurface.mode !== "selection";

  return (
    <div className="memo-stream-shell">
      <header className={`topbar ${mobile ? "topbar--mobile" : ""}`}>
        {mobileEditingMain ? (
          <>
            <button
              type="button"
              className="btn topbar__done"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => activeSurface.done()}
            >
              完成
            </button>
            <div className="topbar__actions">
              <button
                type="button"
                className="icon-btn"
                aria-label="Undo"
                disabled={!activeSurface.canUndo}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => activeSurface.undo?.()}
              >
                <Undo2 size={16} />
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label="Redo"
                disabled={!activeSurface.canRedo}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => activeSurface.redo?.()}
              >
                <Redo2 size={16} />
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="topbar__crumbs">
              <button
                type="button"
                className={`crumb ${!memoTagFilter ? "is-current" : ""}`}
                onClick={() => { setMemoTagFilter(null); setMemoQuickFilter("all"); }}
              >
                <span className="crumb__icon" aria-hidden="true"><Zap size={14} /></span>
                <span className="crumb__label">闪念</span>
              </button>
              {memoTagFilter ? (
                <>
                  <span className="crumb__sep">/</span>
                  <button
                    type="button"
                    className="crumb is-current"
                    title="清除标签筛选"
                    onClick={() => setMemoTagFilter(null)}
                  >
                    <span className="crumb__label">#{memoTagFilter}</span>
                    <X size={13} />
                  </button>
                </>
              ) : null}
            </div>
            <div className="topbar__actions" />
          </>
        )}
      </header>

      <main ref={attachSurface} className="page-surface scroller memo-page-surface" aria-label="闪念卡片流">
        <div className="memo-col">
          <div className="memo-head">
            <h1 className="memo-head__title">{memoTagFilter ? `#${memoTagFilter}` : "闪念"}</h1>
            {memoTagFilter || memoQuickFilter !== "all" || streamQuery.trim() ? (
              <span className="memo-head__count">共 {memos.length} 条</span>
            ) : counts.all > 0 ? (
              <span className="memo-head__count">{counts.all} 条</span>
            ) : null}
          </div>

          <section
            ref={composerWrapRef}
            className={`memo-composer ${composerShake ? "is-shake" : ""}`}
            aria-label="闪念速记框"
          >
            <DocumentEditor
              key={`composer-${composerEpoch}`}
              page={composerPage}
              standalone={{
                compact: true,
                focusRequest: composerFocusRequest,
                onTreeChange: handleComposerTreeChange,
                onShortcut: handleComposerShortcut,
                onFollowLink: handleFollowLink,
              }}
            />

            {tagPickerOpen ? (
              <div className="memo-suggest-pop" role="listbox" aria-label="已有标签补全">
                <div className="menu__section-title">插入标签</div>
                {allTagPaths.length ? allTagPaths.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    role="option"
                    aria-selected={false}
                    className="menu__item"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      const res = appendInlineToLastBlock(composerTreeRef.current, [{ text: ` #${tag} ` }]);
                      composerTreeRef.current = res.tree;
                      setComposerTree(res.tree);
                      setTagPickerOpen(false);
                      focusComposerBlock(res.focusId);
                    }}
                  >
                    #{tag}
                  </button>
                )) : (
                  <button
                    type="button"
                    className="menu__item"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      const res = appendInlineToLastBlock(composerTreeRef.current, [{ text: " #" }]);
                      composerTreeRef.current = res.tree;
                      setComposerTree(res.tree);
                      setTagPickerOpen(false);
                      focusComposerBlock(res.focusId);
                    }}
                  >
                    输入 #新标签
                  </button>
                )}
              </div>
            ) : null}

            {mentionPickerOpen ? (
              <div className="memo-suggest-pop" role="listbox" aria-label="引用页面">
                <div className="menu__section-title">选择要引用的页面</div>
                {personalPages.length ? personalPages.slice(0, 12).map((page: NotePage) => {
                  const title = pageName(page) || "Untitled";
                  return (
                    <button
                      key={page.id}
                      type="button"
                      className="menu__item"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        const res = appendInlineToLastBlock(composerTreeRef.current, [
                          { text: MENTION_CHAR, mention: { kind: "page", page_id: page.id } },
                          { text: " " },
                        ]);
                        composerTreeRef.current = res.tree;
                        setComposerTree(res.tree);
                        setMentionPickerOpen(false);
                        focusComposerBlock(res.focusId);
                      }}
                    >
                      <span className="menu__label">{title}</span>
                    </button>
                  );
                }) : <p className="menu__note">个人空间还没有其他页面</p>}
              </div>
            ) : null}

            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={(event) => {
                if (event.target.files?.length) void handleUploadFiles(event.target.files);
                event.target.value = "";
              }}
            />

            <div className="memo-composer__foot">
              <div className="memo-composer__tools">
                <button
                  type="button"
                  className="btn"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setMentionPickerOpen(false);
                    setTagPickerOpen((open) => !open);
                  }}
                >
                  <Hash size={13} /><span>标签</span>
                </button>
                <button
                  type="button"
                  className="btn"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    const res = appendBlockKindToTree(composerTreeRef.current, "todo");
                    composerTreeRef.current = res.tree;
                    setComposerTree(res.tree);
                    focusComposerBlock(res.focusId);
                  }}
                >
                  <CheckSquare size={13} /><span>待办</span>
                </button>
                <button
                  type="button"
                  className="btn"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setTagPickerOpen(false);
                    setMentionPickerOpen((open) => !open);
                  }}
                >
                  <AtSign size={13} /><span>引用</span>
                </button>
                <button
                  type="button"
                  className="btn"
                  aria-label="图片"
                  title="添加图片"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <ImageIcon size={13} /><span>图片</span>
                </button>
                <button
                  type="button"
                  className={`btn ${activeRecorder?.kind === "composer" ? "is-recording" : ""}`}
                  aria-label="录音"
                  aria-pressed={activeRecorder?.kind === "composer"}
                  title="录制语音闪念"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setTagPickerOpen(false);
                    setMentionPickerOpen(false);
                    setActiveRecorder((curr) => (curr?.kind === "composer" ? null : { kind: "composer" }));
                  }}
                >
                  <Mic size={13} /><span>录音</span>
                </button>
              </div>
              <div className="memo-composer__submit">
                {offlineShareHint ? (
                  <button
                    type="button"
                    className="btn"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={saveShareAsOfflineNote}
                  >
                    存为离线笔记
                  </button>
                ) : null}
                <kbd className="memo-kbd" aria-hidden="true">⌘↵</kbd>
                <button
                  type="button"
                  className={`btn btn--primary ${composerHasContent ? "" : "is-idle"}`}
                  disabled={uploadingAudio}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => submitComposer()}
                >
                  发送
                </button>
              </div>
            </div>

            {activeRecorder?.kind === "composer" ? (
              <VoiceRecorderBar
                allowQuickSend
                uploading={uploadingAudio}
                onComplete={handleComposerVoiceComplete}
                onCancel={() => setActiveRecorder(null)}
                onPickAudioFile={(file) => {
                  setActiveRecorder(null);
                  void handleUploadFiles([file]);
                }}
              />
            ) : null}
          </section>

          <div className="memo-toolbar" role="toolbar" aria-label="闪念筛选">
            <div className="memo-toolbar__tabs" role="tablist">
              {filterTabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={memoQuickFilter === tab.id}
                  className={`memo-tab ${memoQuickFilter === tab.id ? "is-active" : ""}`}
                  onClick={() => setMemoQuickFilter(tab.id)}
                >
                  <span>{tab.label}</span>
                  {(tab.id === "all" || tab.count > 0) ? (
                    <span className="memo-tab__num">{tab.count}</span>
                  ) : null}
                </button>
              ))}
            </div>
            <div className="memo-search">
              <Search size={13} aria-hidden="true" />
              <input
                type="text"
                value={streamQuery}
                placeholder="搜索闪念…"
                aria-label="过滤闪念"
                onChange={(event) => setStreamQuery(event.target.value)}
              />
              {streamQuery ? (
                <button type="button" className="icon-btn icon-btn--sm" aria-label="清除搜索" onClick={() => setStreamQuery("")}>
                  <X size={12} />
                </button>
              ) : null}
            </div>
          </div>

          {allTagPaths.length ? (
            <div className="memo-mobile-tags" aria-label="移动端标签筛选">
              <button
                type="button"
                className={`memo-mobile-tag-pill ${!memoTagFilter ? "is-active" : ""}`}
                onClick={() => setMemoTagFilter(null)}
              >
                全部标签
              </button>
              {allTagPaths.map((path) => (
                <button
                  key={path}
                  type="button"
                  className={`memo-mobile-tag-pill ${memoTagFilter === path ? "is-active" : ""}`}
                  onClick={() => setMemoTagFilter(memoTagFilter === path ? null : path)}
                >
                  #{path}
                </button>
              ))}
            </div>
          ) : null}

          {loading ? (
            <div className="page-loading" aria-busy="true">
              <span className="page-loading__line" />
              <span className="page-loading__line" />
              <span className="page-loading__line" />
            </div>
          ) : memos.length ? (
            <div className="memo-feed">
              {memos.map((memo) => {
                const memoClientKey = keyOf(memo.id);
                const isEditing = editingMemo?.sessionKey === memoClientKey;
                const failedEntry = failedMemos[memo.id];
                const blockCount = orderedBlocks(memo.blockTree).length;
                const isLong = blockCount > 6 || memo.text.length > 260;
                const isLongExpanded = Boolean(expandedLong[memo.id]);
                const isCommentsOpen = Boolean(expandedComments[memo.id]);

                return (
                  <article
                    key={memoClientKey}
                    id={`memo-card-${memo.id}`}
                    className={`memo-entry ${memo.pinned ? "is-pinned" : ""} ${isEditing ? "is-editing" : ""} ${flashMemoId === memo.id ? "history-flash" : ""}`}
                  >
                    <div className="memo-entry__head">
                      <div className="memo-entry__meta">
                        <time dateTime={memo.createdAt} title={fullTimestamp(memo.createdAt)}>{formatTimestamp(memo.createdAt)}</time>
                        {memo.pinned ? (
                          <span className="memo-pin-mark">
                            <Pin size={11} /> 置顶
                          </span>
                        ) : null}
                      </div>
                      <div className="memo-entry__actions">
                        <button
                          type="button"
                          className="icon-btn icon-btn--sm"
                          aria-label="批注"
                          title="批注"
                          onClick={() => {
                            setExpandedComments((prev) => ({ ...prev, [memo.id]: true }));
                            requestAnimationFrame(() => document.getElementById(`memo-comment-input-${memo.id}`)?.focus());
                          }}
                        >
                          <MessageSquare size={14} />
                        </button>
                        <button
                          type="button"
                          className={`icon-btn icon-btn--sm ${memo.pinned ? "is-on" : ""}`}
                          aria-label={memo.pinned ? "已置顶" : "置顶"}
                          title={memo.pinned ? "取消置顶" : "置顶"}
                          onClick={() => void togglePinMemo(memo)}
                        >
                          <Pin size={14} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn icon-btn--sm"
                          aria-label="编辑"
                          title="编辑"
                          onClick={() => startEditMemo(memo)}
                        >
                          <Pencil size={14} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn icon-btn--sm"
                          aria-label="转为正式页面"
                          title="转为正式页面"
                          onClick={() => {
                            setPromoteTarget(memo);
                            setPromoteTitle(memo.summary || memoSummaryTitle(memo.text));
                          }}
                        >
                          <ArrowUpRight size={14} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn icon-btn--sm is-danger"
                          aria-label="删除"
                          title="移入回收站"
                          onClick={() => void handleTrashMemo(memo)}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>

                    {isEditing && editingMemoPage ? (
                      <div className="memo-inline-edit" aria-label="编辑闪念">
                        <DocumentEditor
                          page={editingMemoPage}
                          standalone={{
                            compact: true,
                            autoFocus: true,
                            onTreeChange: (nextTree) => {
                              setEditingMemo((prev) => {
                                if (!prev || prev.sessionKey !== memoClientKey) return prev;
                                const updated = { ...prev, tree: nextTree };
                                editingMemoRef.current = updated;
                                return updated;
                              });
                            },
                            onBlurOutside: () => {
                              if (activeRecorder?.kind === "edit-memo" && activeRecorder.memoId === memo.id) return;
                              void commitEditMemo();
                            },
                            onShortcut: handleEditMemoShortcut,
                            onFollowLink: handleFollowLink,
                          }}
                        />
                        {activeRecorder?.kind === "edit-memo" && activeRecorder.memoId === memo.id ? (
                          <VoiceRecorderBar
                            compact
                            uploading={uploadingAudio}
                            onComplete={(res) => handleEditMemoVoiceComplete(memo.id, res)}
                            onCancel={() => setActiveRecorder(null)}
                            onPickAudioFile={(file) => {
                              void handleEditMemoVoiceComplete(memo.id, { file, duration: 0 });
                            }}
                          />
                        ) : null}
                        <div className="memo-inline-edit__foot">
                          <div className="memo-inline-edit__left">
                            <button
                              type="button"
                              className={`btn ${activeRecorder?.kind === "edit-memo" && activeRecorder.memoId === memo.id ? "is-recording" : ""}`}
                              aria-label="在闪念中追加录音"
                              title="追加录音"
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={() => {
                                setActiveRecorder((curr) => (
                                  curr?.kind === "edit-memo" && curr.memoId === memo.id
                                    ? null
                                    : { kind: "edit-memo", memoId: memo.id }
                                ));
                              }}
                            >
                              <Mic size={13} />
                              <span>录音</span>
                            </button>
                            <span className="memo-inline-edit__hint">Esc 取消 · 支持 / 命令与 Markdown · 失焦自动保存</span>
                          </div>
                          <div className="memo-inline-edit__actions">
                            <button
                              type="button"
                              className="btn"
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={() => {
                                setActiveRecorder((curr) => (curr?.kind === "edit-memo" && curr.memoId === memo.id ? null : curr));
                                setEditingMemo(null);
                              }}
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              className="btn btn--primary"
                              disabled={uploadingAudio}
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={() => {
                                setActiveRecorder((curr) => (curr?.kind === "edit-memo" && curr.memoId === memo.id ? null : curr));
                                void commitEditMemo();
                              }}
                            >
                              完成
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div
                          className={`memo-body ${isLong && !isLongExpanded ? "is-collapsed" : ""}`}
                          onPointerDown={handleBodyPointerDown}
                          onClick={(event) => {
                            if (shouldIgnoreBodyClick(event)) return;
                            if (mobile && isLong && !isLongExpanded) {
                              setExpandedLong((prev) => ({ ...prev, [memo.id]: true }));
                              return;
                            }
                            startEditMemo(memo);
                          }}
                        >
                          <MemoBlocksView
                            tree={memo.blockTree}
                            pages={allPages}
                            onToggleTag={handleToggleTag}
                            onFollowLink={handleFollowLink}
                            onPreviewImage={setPreviewFile}
                            onToggleTodo={(blockId, checked) => void toggleTodoBlock(memo, blockId, checked)}
                          />
                        </div>
                        {failedEntry ? (
                          <div className="memo-entry__sync-bar" role="alert">
                            <span>发送失败：{failedEntry.error}</span>
                            <div className="memo-entry__sync-actions">
                              <button type="button" className="btn" onClick={() => retryFailedMemo(memo.id)}>重试</button>
                              <button type="button" className="btn" onClick={() => discardFailedMemo(memo.id)}>移除</button>
                            </div>
                          </div>
                        ) : null}
                        {isLong ? (
                          <button
                            type="button"
                            className="memo-expand-toggle"
                            onClick={() => setExpandedLong((prev) => ({ ...prev, [memo.id]: !prev[memo.id] }))}
                          >
                            {isLongExpanded ? "收起内容" : "展开全文"}
                          </button>
                        ) : null}
                      </>
                    )}

                    {memo.comments.length > 0 && !isCommentsOpen ? (
                      <button
                        type="button"
                        className="memo-comment-summary"
                        onClick={() => setExpandedComments((prev) => ({ ...prev, [memo.id]: true }))}
                      >
                        <MessageSquare size={12} />
                        <span>
                          {memo.comments.length} 条批注 · {formatTimestamp(memo.comments[memo.comments.length - 1].createdAt)}
                        </span>
                      </button>
                    ) : isCommentsOpen ? (
                      <div className="memo-comment-thread">
                        <div className="memo-comment-thread__head">
                          <span>批注（{memo.comments.length} · 原卡片排序不变）</span>
                          <button
                            type="button"
                            className="btn"
                            style={{ minHeight: 22, padding: "0 6px", fontSize: 12 }}
                            onClick={() => setExpandedComments((prev) => ({ ...prev, [memo.id]: false }))}
                          >
                            收起
                          </button>
                        </div>
                        {memo.comments.map((comment) => {
                          const commentClientKey = keyOf(comment.id);
                          const isEditingC = editingComment?.sessionKey === commentClientKey;
                          return (
                            <div
                              key={commentClientKey}
                              id={`memo-comment-${comment.id}`}
                              className={`memo-comment-item ${isEditingC ? "is-editing" : ""} ${flashCommentId === comment.id ? "history-flash" : ""}`}
                            >
                              <div className="memo-comment-item__top">
                                <time dateTime={comment.createdAt} title={fullTimestamp(comment.createdAt)}>{formatTimestamp(comment.createdAt)}</time>
                                <span className="memo-comment-item__actions">
                                  <button
                                    type="button"
                                    className="icon-btn icon-btn--sm"
                                    aria-label="编辑批注"
                                    onClick={() => startEditComment(memo.id, comment)}
                                  >
                                    <Pencil size={12} />
                                  </button>
                                  <button
                                    type="button"
                                    className="icon-btn icon-btn--sm"
                                    aria-label="删除批注"
                                    onClick={() => void removeComment(memo.id, comment.id)}
                                  >
                                    <Trash2 size={12} />
                                  </button>
                                </span>
                              </div>
                              {isEditingC && editingCommentPage ? (
                                <div className="memo-inline-edit memo-inline-edit--comment" aria-label="编辑批注内容">
                                  <DocumentEditor
                                    page={editingCommentPage}
                                    standalone={{
                                      compact: true,
                                      autoFocus: true,
                                      onTreeChange: (nextTree) => {
                                        setEditingComment((prev) => {
                                          if (!prev || prev.sessionKey !== commentClientKey) return prev;
                                          const updated = { ...prev, tree: nextTree };
                                          editingCommentRef.current = updated;
                                          return updated;
                                        });
                                      },
                                      onBlurOutside: () => {
                                        if (activeRecorder?.kind === "edit-comment" && activeRecorder.commentId === comment.id) return;
                                        void commitEditComment();
                                      },
                                      onShortcut: handleEditCommentShortcut,
                                      onFollowLink: handleFollowLink,
                                    }}
                                  />
                                  {activeRecorder?.kind === "edit-comment" && activeRecorder.commentId === comment.id ? (
                                    <VoiceRecorderBar
                                      compact
                                      uploading={uploadingAudio}
                                      onComplete={(res) => handleEditCommentVoiceComplete(comment.id, res)}
                                      onCancel={() => setActiveRecorder(null)}
                                      onPickAudioFile={(file) => {
                                        void handleEditCommentVoiceComplete(comment.id, { file, duration: 0 });
                                      }}
                                    />
                                  ) : null}
                                  <div className="memo-inline-edit__foot">
                                    <div className="memo-inline-edit__left">
                                      <button
                                        type="button"
                                        className={`btn ${activeRecorder?.kind === "edit-comment" && activeRecorder.commentId === comment.id ? "is-recording" : ""}`}
                                        aria-label="在批注中追加录音"
                                        title="追加录音"
                                        onMouseDown={(event) => event.preventDefault()}
                                        onClick={() => {
                                          setActiveRecorder((curr) => (
                                            curr?.kind === "edit-comment" && curr.commentId === comment.id
                                              ? null
                                              : { kind: "edit-comment", commentId: comment.id }
                                          ));
                                        }}
                                      >
                                        <Mic size={13} />
                                        <span>录音</span>
                                      </button>
                                      <span className="memo-inline-edit__hint">Esc 取消 · 失焦保存</span>
                                    </div>
                                    <div className="memo-inline-edit__actions">
                                      <button
                                        type="button"
                                        className="btn"
                                        onMouseDown={(event) => event.preventDefault()}
                                        onClick={() => {
                                          setActiveRecorder((curr) => (curr?.kind === "edit-comment" && curr.commentId === comment.id ? null : curr));
                                          setEditingComment(null);
                                        }}
                                      >
                                        取消
                                      </button>
                                      <button
                                        type="button"
                                        className="btn btn--primary"
                                        disabled={uploadingAudio}
                                        onMouseDown={(event) => event.preventDefault()}
                                        onClick={() => {
                                          setActiveRecorder((curr) => (curr?.kind === "edit-comment" && curr.commentId === comment.id ? null : curr));
                                          void commitEditComment();
                                        }}
                                      >
                                        完成
                                      </button>
                                    </div>
                                  </div>
                                </div>
                              ) : (
                                <div
                                  className="memo-comment-item__body"
                                  onPointerDown={handleBodyPointerDown}
                                  onClick={(event) => {
                                    if (shouldIgnoreBodyClick(event)) return;
                                    startEditComment(memo.id, comment);
                                  }}
                                >
                                  <MemoBlocksView
                                    tree={comment.blockTree}
                                    pages={allPages}
                                    compact
                                    interactiveTodo={false}
                                    onToggleTag={handleToggleTag}
                                    onFollowLink={handleFollowLink}
                                    onPreviewImage={setPreviewFile}
                                  />
                                </div>
                              )}
                            </div>
                          );
                        })}

                        {commentAttachments[memo.id]?.length ? (
                          <div className="memo-comment-draft-files">
                            {commentAttachments[memo.id].map((file) => (
                              <AudioPlayer
                                key={file.path}
                                file={file}
                                src={memoFileUrl(file)}
                                compact
                                actions={(
                                  <button
                                    type="button"
                                    className="icon-btn icon-btn--sm is-danger"
                                    aria-label={`移除 ${file.name}`}
                                    title="移除录音"
                                    onClick={() => {
                                      setCommentAttachments((prev) => ({
                                        ...prev,
                                        [memo.id]: (prev[memo.id] ?? []).filter((item) => item.path !== file.path),
                                      }));
                                    }}
                                  >
                                    <X size={13} />
                                  </button>
                                )}
                              />
                            ))}
                          </div>
                        ) : null}

                        {activeRecorder?.kind === "comment" && activeRecorder.memoId === memo.id ? (
                          <VoiceRecorderBar
                            compact
                            allowQuickSend
                            uploading={uploadingAudio}
                            onComplete={(res, mode) => handleCommentVoiceComplete(memo.id, res, mode)}
                            onCancel={() => setActiveRecorder(null)}
                            onPickAudioFile={(file) => {
                              void handleCommentVoiceComplete(memo.id, { file, duration: 0 }, "insert");
                            }}
                          />
                        ) : null}

                        <div className="memo-comment-composer">
                          <textarea
                            id={`memo-comment-input-${memo.id}`}
                            rows={1}
                            placeholder="添加批注… (⌘+Enter 发送)"
                            aria-label="添加批注"
                            value={commentDrafts[memo.id] ?? ""}
                            onChange={(event) => {
                              const el = event.currentTarget;
                              el.style.height = "auto";
                              el.style.height = `${Math.min(el.scrollHeight, 100)}px`;
                              setCommentDrafts((prev) => ({ ...prev, [memo.id]: event.target.value }));
                            }}
                            onKeyDown={(event) => {
                              if (!imeComposing(event) && (event.metaKey || event.ctrlKey) && event.key === "Enter") {
                                event.preventDefault();
                                void submitComment(memo.id);
                              }
                            }}
                          />
                          <button
                            type="button"
                            className={`icon-btn memo-comment-mic ${activeRecorder?.kind === "comment" && activeRecorder.memoId === memo.id ? "is-recording" : ""}`}
                            aria-label="录制语音批注"
                            aria-pressed={activeRecorder?.kind === "comment" && activeRecorder.memoId === memo.id}
                            title="录制语音批注"
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => {
                              setActiveRecorder((curr) => (
                                curr?.kind === "comment" && curr.memoId === memo.id
                                  ? null
                                  : { kind: "comment", memoId: memo.id }
                              ));
                            }}
                          >
                            <Mic size={15} />
                          </button>
                          <button
                            type="button"
                            className="btn btn--primary"
                            disabled={uploadingAudio}
                            onClick={() => void submitComment(memo.id)}
                          >
                            发送
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </article>
                );
              })}

              {hasMore ? (
                <div className="memo-load-more">
                  <button type="button" className="btn btn--outline" disabled={loadingMore} onClick={() => void loadMore()}>
                    {loadingMore ? "正在加载…" : "加载更早的闪念"}
                  </button>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="memo-empty">
              <p>当前筛选下还没有闪念</p>
              <p style={{ fontSize: 12.5 }}>在上方直接写下想法发出，或清除标签筛选</p>
            </div>
          )}
        </div>
      </main>

      <Modal open={Boolean(promoteTarget)} label="转为正式页面" onClose={() => setPromoteTarget(null)} className="memo-modal">
        <h2>转为正式页面</h2>
        <input
          className="memo-modal__input"
          autoFocus
          aria-label="正式页面标题"
          value={promoteTitle}
          onChange={(event) => setPromoteTitle(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void confirmPromote();
            }
          }}
        />
        <div className="memo-modal__note">
          <div>• 原记录 ID 保持不变，既有页面引用不断链。</div>
          <div>• 转正后将移入「全部页面」并参与关系图谱连线。</div>
          {promoteTarget?.commentCount ? (
            <div>• 卡片下 {promoteTarget.commentCount} 条批注将按时间线附入新页面正文末尾。</div>
          ) : null}
        </div>
        <div className="memo-modal__actions">
          <button type="button" className="btn" onClick={() => setPromoteTarget(null)}>取消</button>
          <button type="button" className="btn btn--primary" disabled={promoting} onClick={() => void confirmPromote()}>
            确认转正
          </button>
        </div>
      </Modal>

      <Modal open={Boolean(previewFile)} label="图片预览" onClose={() => setPreviewFile(null)} className="memo-lightbox">
        {previewFile ? <img src={memoFileUrl(previewFile)} alt={previewFile.name} /> : null}
      </Modal>
    </div>
  );
}
