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
import { useUi } from "../../app/ui-context";
import { useWorkspace } from "../../app/workspace-context";
import { useWorkspaceState } from "../../app/workspace-store";
import { BLOCK_ORDER_STEP, orderedBlocks } from "../../core/block-tree";
import { createId } from "../../core/ids";
import { extractTagsFromBlockTree, memoSummaryTitle } from "../../core/memos";
import { inTrash, isPurging, isShelved } from "../../core/page-tree";
import { pagesInSpace } from "../../core/space-navigation";
import type { BlockTree, StoredFile } from "../../core/types";
import { useFold } from "../../hooks/useFold";
import { isNetworkError } from "../../platform/pwa";
import { useSession } from "../account/AuthGate";
import {
  createMemo,
  listMemos,
  listMemoTags,
  promoteMemo,
  trashMemo,
  updateMemo,
  uploadMemoFile,
  type MemoCommentDto,
  type MemoCounts,
  type MemoDto,
} from "./memo-api";
import {
  appendAudioBlockToTree,
  attachmentsOfMemoTree,
  buildOptimisticMemo,
  EMPTY_COUNTS,
  flattenTagPaths,
  hasTreeContent,
  insertMemoInOrder,
  isPendingMemoId,
  makeStandalonePage,
  memoMatchesActiveView,
  mentionsOfMemoTree,
  mergeTagPaths,
  plainTextOfMemoTree,
  treeSignature,
  type ActiveRecorderTarget,
  type EditingMemoState,
} from "./memo-helpers";
import { MemoCard } from "./MemoCard";
import { MemoComposer, type MemoComposerHandle } from "./MemoComposer";
import { MemoFilterToolbar, MemoImageLightbox, MemoPromoteModal, MemoTopBar } from "./MemoModals";
import { useMemoComments } from "./useMemoComments";
import type { VoiceRecordingResult } from "./useVoiceRecorder";
import "./memos.css";

interface FeedPagingState {
  nextCursor: string | null;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
}

export function MemoStream() {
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
  const [paging, setPaging] = useState<FeedPagingState>({ nextCursor: null, hasMore: false, loading: true, loadingMore: false });
  const [streamQuery, setStreamQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [allTagPaths, setAllTagPaths] = useState<string[]>([]);
  const [failedMemos, setFailedMemos] = useState<Record<string, { tree: BlockTree; error: string }>>({});

  const [expandedComments, setExpandedComments] = useState<Record<string, boolean>>({});
  const [expandedLong, setExpandedLong] = useState<Record<string, boolean>>({});
  const [editingMemo, setEditingMemo] = useState<EditingMemoState | null>(null);
  const editingMemoRef = useRef(editingMemo);
  editingMemoRef.current = editingMemo;

  const [activeRecorder, setActiveRecorder] = useState<ActiveRecorderTarget | null>(null);
  const [uploadingAudio, setUploadingAudio] = useState(false);
  const [promoteTarget, setPromoteTarget] = useState<MemoDto | null>(null);
  const [previewFile, setPreviewFile] = useState<StoredFile | null>(null);
  const [flashTarget, setFlashTarget] = useState<{ memoId: string; commentId: string | null } | null>(null);

  const composerHandleRef = useRef<MemoComposerHandle | null>(null);
  const clientKeysRef = useRef(new Map<string, string>());
  const pendingCreatesRef = useRef(new Map<string, Promise<MemoDto | MemoCommentDto>>());
  const resolvedIdsRef = useRef(new Map<string, string>());
  const selfRefreshCountRef = useRef(0);
  const savingMemoIdRef = useRef<string | null>(null);
  const hadSelectionOnPointerDownRef = useRef(false);
  const pointerDownPosRef = useRef<{ x: number; y: number } | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const loadedOnceRef = useRef(false);
  const surfaceRef = useRef<HTMLElement | null>(null);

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

  const commentOpts = useMemo(() => ({
    memosRef,
    allPagesRef,
    clientKeysRef,
    pendingCreatesRef,
    resolvedIdsRef,
    keyOf,
    resolveServerId,
    setMemos,
    setCounts,
    setExpandedComments,
    setActiveRecorder,
    setUploadingAudio,
    notifyExternalMemoRefresh,
    toast,
  }), [keyOf, notifyExternalMemoRefresh, resolveServerId, toast]);

  const comments = useMemoComments(commentOpts);

  const loadStream = useCallback((aroundId?: string, includeTags = true) => {
    const controller = new AbortController();
    if (!loadedOnceRef.current) setPaging((prev) => ({ ...prev, loading: true }));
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
          const transient = prev.filter((item) => isPendingMemoId(item.id)
            && memoMatchesActiveView(item, memoQuickFilter, memoTagFilter, debouncedQuery));
          if (!transient.length) return listRes.memos;
          let merged = listRes.memos;
          for (const item of transient) merged = insertMemoInOrder(merged, item);
          return merged;
        });
        setCounts(listRes.counts);
        setPaging((prev) => ({ ...prev, nextCursor: listRes.nextCursor, hasMore: listRes.hasMore, loading: false }));
        if (tagRes) setAllTagPaths(flattenTagPaths(tagRes.tags));
      })
      .catch((reason) => {
        if (controller.signal.aborted) return;
        loadedOnceRef.current = true;
        setPaging((prev) => ({ ...prev, loading: false }));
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

  useEffect(() => {
    if (!memoTarget) return;
    const { memoId, commentId } = memoTarget;
    if (commentId) setExpandedComments((prev) => ({ ...prev, [memoId]: true }));
    setFlashTarget({ memoId, commentId: commentId ?? null });
    const scrollTimer = window.setTimeout(() => {
      const targetEl = document.getElementById(commentId ? `memo-comment-${commentId}` : `memo-card-${memoId}`);
      targetEl?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 80);
    const clearTimer = window.setTimeout(() => setFlashTarget(null), 1700);
    return () => {
      window.clearTimeout(scrollTimer);
      window.clearTimeout(clearTimer);
    };
  }, [memoTarget, memos.length]);

  useEffect(() => () => {
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
  }, []);

  const handleFollowLink = useCallback((pageId: string) => {
    if (!pageId || !allPages[pageId]) return;
    selectPage(pageId);
    setPreference("sidebar_view", "files");
  }, [allPages, selectPage, setPreference]);

  const handleToggleTag = useCallback((tag: string) => {
    setMemoTagFilter(memoTagFilter === tag ? null : tag);
    setMemoQuickFilter("all");
  }, [memoTagFilter, setMemoQuickFilter, setMemoTagFilter]);

  const scrollSurfaceTop = useCallback(() => {
    surfaceRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  }, []);

  const loadMore = async () => {
    if (!paging.nextCursor || paging.loadingMore) return;
    setPaging((prev) => ({ ...prev, loadingMore: true }));
    try {
      const res = await listMemos({
        limit: 30,
        cursor: paging.nextCursor,
        filter: memoQuickFilter,
        tag: memoTagFilter,
        q: streamQuery,
      });
      setMemos((prev) => {
        const seen = new Set(prev.map((m) => m.id));
        return [...prev, ...res.memos.filter((m) => !seen.has(m.id))];
      });
      setPaging((prev) => ({ ...prev, nextCursor: res.nextCursor, hasMore: res.hasMore, loadingMore: false }));
    } catch (reason) {
      setPaging((prev) => ({ ...prev, loadingMore: false }));
      toast(reason instanceof Error ? reason.message : "加载更多失败。", "error");
    }
  };

  const flashCard = useCallback((id: string) => {
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    setFlashTarget({ memoId: id, commentId: null });
    flashTimerRef.current = window.setTimeout(() => {
      setFlashTarget(null);
      flashTimerRef.current = null;
    }, 1400);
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
              blockTree: item.blockTree, text: item.text, markdown: item.markdown,
              summary: item.summary, tags: item.tags, attachments: item.attachments, mentions: item.mentions,
            } : {}),
            pinned: item.pinned || created.pinned,
            comments: item.comments.length ? item.comments.map((c) => ({ ...c, parentId: created.id })) : created.comments,
            commentCount: Math.max(created.commentCount, item.commentCount),
          };
        }));
        setEditingMemo((curr) => (curr && curr.memo.id === tempId ? { ...curr, memo: { ...created, blockTree: curr.memo.blockTree } } : curr));
        setExpandedComments((prev) => (prev[tempId] ? { ...prev, [created.id]: true } : prev));
        setExpandedLong((prev) => (prev[tempId] ? { ...prev, [created.id]: true } : prev));
        setFlashTarget((curr) => (curr && curr.memoId === tempId ? { ...curr, memoId: created.id } : curr));
        if (created.tags.length) setAllTagPaths((prev) => mergeTagPaths(prev, created.tags));
        notifyExternalMemoRefresh({ refreshTags: created.tags.length > 0 });
      })
      .catch((reason) => {
        pendingCreatesRef.current.delete(tempId);
        const msg = reason instanceof Error ? reason.message : "发送闪念失败。";
        toast(msg, "error");
        if (composerHandleRef.current?.tryRestoreDraft(latest)) {
          setMemos((prev) => prev.filter((item) => item.id !== tempId));
          setCounts((prev) => ({
            ...prev,
            all: Math.max(0, prev.all - 1),
            untagged: optimistic.tags.length === 0 ? Math.max(0, prev.untagged - 1) : prev.untagged,
          }));
        } else {
          setFailedMemos((prev) => ({ ...prev, [tempId]: { tree: latest, error: msg } }));
        }
      });
  }, [notifyExternalMemoRefresh, toast]);

  const handleSubmitComposerTree = useCallback((latest: BlockTree) => {
    const tempId = `__pending_memo_${createId("memo")}`;
    clientKeysRef.current.set(tempId, tempId);
    const optimistic = buildOptimisticMemo(tempId, latest, allPagesRef.current, new Date().toISOString());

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
  }, [debouncedQuery, flashCard, memoQuickFilter, memoTagFilter, persistOptimisticMemo, toast]);

  const handleSaveOfflineNote = useCallback((pageTitle: string, latest: BlockTree) => {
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
    setPreference("sidebar_view", "files");
    toast("已保存为离线笔记，联网后将自动同步", "info");
  }, [applyBlockMutations, createPage, setPreference, toast]);

  const retryFailedMemo = useCallback((tempId: string) => {
    const failed = failedMemos[tempId];
    const existing = memosRef.current.find((item) => item.id === tempId);
    if (!failed || !existing) return;
    setFailedMemos((prev) => { const next = { ...prev }; delete next[tempId]; return next; });
    persistOptimisticMemo(tempId, failed.tree, existing);
  }, [failedMemos, persistOptimisticMemo]);

  const discardFailedMemo = useCallback((tempId: string) => {
    const existing = memosRef.current.find((item) => item.id === tempId);
    setFailedMemos((prev) => { const next = { ...prev }; delete next[tempId]; return next; });
    setMemos((prev) => prev.filter((item) => item.id !== tempId));
    if (existing) {
      setCounts((prev) => ({
        ...prev,
        all: Math.max(0, prev.all - 1),
        untagged: existing.tags.length === 0 ? Math.max(0, prev.untagged - 1) : prev.untagged,
      }));
    }
  }, []);

  const handleEditMemoVoiceComplete = useCallback(async (memoId: string, result: VoiceRecordingResult) => {
    setUploadingAudio(true);
    try {
      const stored = await uploadMemoFile(result.file, { duration: result.duration });
      setEditingMemo((prev) => (prev && prev.memo.id === memoId ? { ...prev, tree: appendAudioBlockToTree(prev.tree, stored).tree } : prev));
      setActiveRecorder(null);
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "上传录音失败。", "error");
    } finally {
      setUploadingAudio(false);
    }
  }, [toast]);

  const togglePinMemo = async (memo: MemoDto) => {
    const nextPinned = !memo.pinned;
    const optimistic: MemoDto = { ...memo, pinned: nextPinned };
    setCounts((prev) => ({ ...prev, pinned: Math.max(0, prev.pinned + (nextPinned ? 1 : -1)) }));
    setMemos((prev) => (memoQuickFilter === "pinned" && !nextPinned ? prev.filter((item) => item.id !== memo.id) : insertMemoInOrder(prev, optimistic)));
    try {
      const serverId = await resolveServerId(memo.id);
      if (!serverId) throw new Error("闪念尚未完成保存，请稍后重试。");
      const updated = await updateMemo(serverId, { pinned: nextPinned }) as MemoDto;
      setMemos((prev) => (memoQuickFilter === "pinned" && !updated.pinned
        ? prev.filter((item) => item.id !== serverId && item.id !== memo.id)
        : insertMemoInOrder(prev.filter((item) => item.id !== memo.id), updated)));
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
    if (treeSignature(current.tree) === current.baseSig) {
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

    const prevMemo = memosRef.current.find((item) => item.id === current.memo.id) ?? current.memo;
    const nextTree = structuredClone(current.tree);
    const nextText = plainTextOfMemoTree(nextTree, allPagesRef.current);
    const nextTags = extractTagsFromBlockTree(nextTree);
    const untaggedDelta = (nextTags.length === 0 ? 1 : 0) - (prevMemo.tags.length === 0 ? 1 : 0);
    const optimisticUpdated: MemoDto = {
      ...prevMemo, blockTree: nextTree, text: nextText, markdown: nextText,
      summary: memoSummaryTitle(nextText), tags: nextTags,
      attachments: attachmentsOfMemoTree(nextTree), mentions: mentionsOfMemoTree(nextTree, allPagesRef.current),
      updatedAt: new Date().toISOString(),
    };
    setMemos((prev) => prev.map((item) => (item.id === current.memo.id ? optimisticUpdated : item)));
    if (untaggedDelta !== 0) setCounts((prev) => ({ ...prev, untagged: Math.max(0, prev.untagged + untaggedDelta) }));
    if (nextTags.length) setAllTagPaths((prev) => mergeTagPaths(prev, nextTags));

    try {
      const serverId = await resolveServerId(current.memo.id);
      if (!serverId) throw new Error("闪念尚未完成保存，请稍后重试。");
      const updated = await updateMemo(serverId, { blockTree: nextTree }) as MemoDto;
      setMemos((prev) => prev.map((item) => (item.id === serverId || item.id === current.memo.id ? updated : item)));
      notifyExternalMemoRefresh({ refreshTags: prevMemo.tags.join(",") !== updated.tags.join(",") });
    } catch (reason) {
      setMemos((prev) => prev.map((item) => (item.id === current.memo.id ? prevMemo : item)));
      if (untaggedDelta !== 0) setCounts((prev) => ({ ...prev, untagged: Math.max(0, prev.untagged - untaggedDelta) }));
      toast(reason instanceof Error ? reason.message : "保存修改失败。", "error");
    } finally {
      if (savingMemoIdRef.current === current.sessionKey) savingMemoIdRef.current = null;
    }
  }, [notifyExternalMemoRefresh, resolveServerId, toast]);

  const handleEditMemoShortcut = useCallback((event: ReactKeyboardEvent) => {
    if (event.key === "Escape") { setEditingMemo(null); return true; }
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") { void commitEditMemo(); return true; }
    return false;
  }, [commitEditMemo]);

  const editingMemoPage = useMemo(
    () => (editingMemo ? makeStandalonePage(`memo-edit-${editingMemo.sessionKey}`, editingMemo.tree) : null),
    [editingMemo],
  );

  const toggleTodoBlock = async (memo: MemoDto, blockId: string, nextChecked: boolean) => {
    const existingBlock = memo.blockTree.by_id[blockId];
    if (!existingBlock || existingBlock.kind !== "todo") return;
    const nextTree: BlockTree = { by_id: { ...memo.blockTree.by_id, [blockId]: { ...existingBlock, checked: nextChecked } } };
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
    if (failedMemos[memo.id]) { discardFailedMemo(memo.id); return; }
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

  const confirmPromote = async (target: MemoDto, title: string) => {
    try {
      const serverId = await resolveServerId(target.id);
      if (!serverId) throw new Error("闪念尚未完成保存，请稍后重试。");
      const res = await promoteMemo(serverId, title || undefined);
      setPromoteTarget(null);
      notifyExternalMemoRefresh({ refreshTags: target.tags.length > 0 });
      await openLocatedPage(res.page.id);
      setPreference("sidebar_view", "files");
      toast(`已转为正式页面「${res.page.title}」`, "success");
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "转为正式页面失败。", "error");
    }
  };

  const handleBodyPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const sel = window.getSelection();
    const container = event.currentTarget;
    hadSelectionOnPointerDownRef.current = Boolean(
      sel && !sel.isCollapsed && ((sel.anchorNode && container.contains(sel.anchorNode)) || (sel.focusNode && container.contains(sel.focusNode))),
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
    if (sel && (!sel.isCollapsed || sel.toString()) && ((sel.anchorNode && container.contains(sel.anchorNode)) || (sel.focusNode && container.contains(sel.focusNode)))) return true;
    if (down && Math.hypot(event.clientX - down.x, event.clientY - down.y) > 8) return true;
    if ((event.target as HTMLElement).closest("button, [role='button'], a, input, audio, .audio-player")) return true;
    return false;
  }, []);

  return (
    <div className="memo-stream-shell">
      <MemoTopBar
        mobile={mobile}
        activeSurface={activeSurface}
        memoTagFilter={memoTagFilter}
        onResetFilters={() => { setMemoTagFilter(null); setMemoQuickFilter("all"); }}
        onClearTag={() => setMemoTagFilter(null)}
      />

      <main ref={surfaceRef} className="page-surface scroller memo-page-surface" aria-label="闪念卡片流">
        <div className="memo-col">
          <div className="memo-head">
            <h1 className="memo-head__title">{memoTagFilter ? `#${memoTagFilter}` : "闪念"}</h1>
            {memoTagFilter || memoQuickFilter !== "all" || streamQuery.trim() ? (
              <span className="memo-head__count">共 {memos.length} 条</span>
            ) : counts.all > 0 ? (
              <span className="memo-head__count">{counts.all} 条</span>
            ) : null}
          </div>

          <MemoComposer
            mobile={mobile}
            offlineSession={offlineSession}
            focusNonce={memoFocusNonce}
            pendingMemoShare={pendingMemoShare}
            allTagPaths={allTagPaths}
            personalPages={personalPages}
            activeRecorder={activeRecorder}
            uploadingAudio={uploadingAudio}
            handleRef={composerHandleRef}
            onConsumePendingShare={() => setPendingMemoShare(null)}
            onSetActiveRecorder={setActiveRecorder}
            onSetUploadingAudio={setUploadingAudio}
            onSubmitTree={handleSubmitComposerTree}
            onSaveOfflineNote={handleSaveOfflineNote}
            onFollowLink={handleFollowLink}
            onScrollTop={scrollSurfaceTop}
            toast={toast}
          />

          <MemoFilterToolbar
            counts={counts}
            memoQuickFilter={memoQuickFilter}
            memoTagFilter={memoTagFilter}
            streamQuery={streamQuery}
            allTagPaths={allTagPaths}
            onSelectQuickFilter={setMemoQuickFilter}
            onChangeQuery={setStreamQuery}
            onSelectTagFilter={setMemoTagFilter}
          />

          {paging.loading ? (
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
                return (
                  <MemoCard
                    key={memoClientKey}
                    memo={memo}
                    memoClientKey={memoClientKey}
                    mobile={mobile}
                    allPages={allPages}
                    isEditing={isEditing}
                    editingMemoPage={editingMemoPage}
                    editingComment={comments.editingComment}
                    editingCommentPage={comments.editingCommentPage}
                    failedEntry={failedMemos[memo.id]}
                    isLongExpanded={Boolean(expandedLong[memo.id])}
                    isCommentsOpen={Boolean(expandedComments[memo.id])}
                    isFlashing={flashTarget?.memoId === memo.id}
                    flashCommentId={flashTarget?.commentId ?? null}
                    activeRecorder={activeRecorder}
                    uploadingAudio={uploadingAudio}
                    keyOf={keyOf}
                    onOpenComments={() => setExpandedComments((prev) => ({ ...prev, [memo.id]: true }))}
                    onCloseComments={() => setExpandedComments((prev) => ({ ...prev, [memo.id]: false }))}
                    onFocusCommentInput={() => {
                      setExpandedComments((prev) => ({ ...prev, [memo.id]: true }));
                      requestAnimationFrame(() => document.getElementById(`memo-comment-input-${memo.id}`)?.focus());
                    }}
                    onTogglePin={() => void togglePinMemo(memo)}
                    onStartEditMemo={() => startEditMemo(memo)}
                    onChangeEditingMemoTree={(nextTree) => {
                      setEditingMemo((prev) => {
                        if (!prev || prev.sessionKey !== memoClientKey) return prev;
                        const updated = { ...prev, tree: nextTree };
                        editingMemoRef.current = updated;
                        return updated;
                      });
                    }}
                    onCommitEditMemo={commitEditMemo}
                    onCancelEditMemo={() => setEditingMemo(null)}
                    onEditMemoShortcut={handleEditMemoShortcut}
                    onEditMemoVoiceComplete={(res) => handleEditMemoVoiceComplete(memo.id, res)}
                    onPromote={() => setPromoteTarget(memo)}
                    onTrash={() => void handleTrashMemo(memo)}
                    onRetryFailed={() => retryFailedMemo(memo.id)}
                    onDiscardFailed={() => discardFailedMemo(memo.id)}
                    onToggleLongExpanded={() => setExpandedLong((prev) => ({ ...prev, [memo.id]: !prev[memo.id] }))}
                    onExpandLong={() => setExpandedLong((prev) => ({ ...prev, [memo.id]: true }))}
                    onToggleTodoBlock={(blockId, checked) => void toggleTodoBlock(memo, blockId, checked)}
                    onStartEditComment={comments.startEditComment}
                    onChangeEditingCommentTree={comments.changeEditingCommentTree}
                    onCommitEditComment={comments.commitEditComment}
                    onCancelEditComment={comments.cancelEditComment}
                    onEditCommentShortcut={comments.handleEditCommentShortcut}
                    onEditCommentVoiceComplete={comments.handleEditCommentVoiceComplete}
                    onRemoveComment={comments.removeComment}
                    onSubmitComment={comments.submitComment}
                    onSetActiveRecorder={setActiveRecorder}
                    onSetUploadingAudio={setUploadingAudio}
                    onBodyPointerDown={handleBodyPointerDown}
                    shouldIgnoreBodyClick={shouldIgnoreBodyClick}
                    onToggleTag={handleToggleTag}
                    onFollowLink={handleFollowLink}
                    onPreviewImage={setPreviewFile}
                    toast={toast}
                  />
                );
              })}

              {paging.hasMore ? (
                <div className="memo-load-more">
                  <button type="button" className="btn btn--outline" disabled={paging.loadingMore} onClick={() => void loadMore()}>
                    {paging.loadingMore ? "正在加载…" : "加载更早的闪念"}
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

      <MemoPromoteModal
        target={promoteTarget}
        onClose={() => setPromoteTarget(null)}
        onConfirm={confirmPromote}
      />
      <MemoImageLightbox file={previewFile} onClose={() => setPreviewFile(null)} />
    </div>
  );
}
