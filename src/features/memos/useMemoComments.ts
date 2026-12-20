import { useCallback, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createId } from "../../core/ids";
import { extractTagsFromBlockTree } from "../../core/memos";
import type { BlockTree, NotePage, StoredFile } from "../../core/types";
import { createMemo, trashMemo, updateMemo, uploadMemoFile, type MemoCommentDto, type MemoCounts, type MemoDto } from "./memo-api";
import {
  appendAudioBlockToTree,
  attachmentsOfMemoTree,
  buildOptimisticComment,
  hasTreeContent,
  makeStandalonePage,
  plainTextOfMemoTree,
  treeSignature,
  type ActiveRecorderTarget,
  type EditingCommentState,
} from "./memo-helpers";
import type { VoiceRecordingResult } from "./useVoiceRecorder";

export interface UseMemoCommentsOptions {
  memosRef: React.MutableRefObject<MemoDto[]>;
  allPagesRef: React.MutableRefObject<Readonly<Record<string, NotePage>>>;
  clientKeysRef: React.MutableRefObject<Map<string, string>>;
  pendingCreatesRef: React.MutableRefObject<Map<string, Promise<MemoDto | MemoCommentDto>>>;
  resolvedIdsRef: React.MutableRefObject<Map<string, string>>;
  keyOf(id: string): string;
  resolveServerId(id: string): Promise<string | null>;
  setMemos: React.Dispatch<React.SetStateAction<MemoDto[]>>;
  setCounts: React.Dispatch<React.SetStateAction<MemoCounts>>;
  setExpandedComments: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  setActiveRecorder: React.Dispatch<React.SetStateAction<ActiveRecorderTarget | null>>;
  setUploadingAudio: React.Dispatch<React.SetStateAction<boolean>>;
  notifyExternalMemoRefresh(opts?: { refreshTags?: boolean }): void;
  toast(message: string, tone?: "info" | "success" | "error"): void;
}

async function runSubmitComment(
  opts: UseMemoCommentsOptions,
  memoId: string,
  draft: string,
  files: StoredFile[],
  setEditingComment: React.Dispatch<React.SetStateAction<EditingCommentState | null>>,
): Promise<boolean> {
  const { memosRef, clientKeysRef, pendingCreatesRef, resolvedIdsRef, resolveServerId, setMemos, setCounts, setExpandedComments, notifyExternalMemoRefresh, toast } = opts;
  const targetMemo = memosRef.current.find((item) => item.id === memoId);
  const wasUncommented = (targetMemo?.commentCount ?? 0) === 0;
  const tempCommentId = `__pending_comment_${createId("memo")}`;
  clientKeysRef.current.set(tempCommentId, tempCommentId);
  const optimisticComment = buildOptimisticComment(tempCommentId, memoId, draft, files, new Date().toISOString());

  setExpandedComments((prev) => ({ ...prev, [memoId]: true }));
  setMemos((prev) => prev.map((item) => (item.id === memoId ? {
    ...item, comments: [...item.comments, optimisticComment], commentCount: item.commentCount + 1,
  } : item)));
  if (wasUncommented) setCounts((prev) => ({ ...prev, commented: prev.commented + 1 }));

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
      ...item, comments: item.comments.map((c) => (c.id === tempCommentId ? created : c)),
    } : item)));
    setEditingComment((curr) => (curr && curr.comment.id === tempCommentId ? { ...curr, memoId: created.parentId, comment: created } : curr));
    notifyExternalMemoRefresh();
    toast("批注已添加，原卡片位置不变", "success");
    return true;
  } catch (reason) {
    pendingCreatesRef.current.delete(tempCommentId);
    setMemos((prev) => prev.map((item) => (item.id === memoId ? {
      ...item, comments: item.comments.filter((c) => c.id !== tempCommentId), commentCount: Math.max(0, item.commentCount - 1),
    } : item)));
    if (wasUncommented) setCounts((prev) => ({ ...prev, commented: Math.max(0, prev.commented - 1) }));
    toast(reason instanceof Error ? reason.message : "发送批注失败。", "error");
    return false;
  }
}

async function runCommitEditComment(
  opts: UseMemoCommentsOptions,
  current: EditingCommentState,
  savingCommentIdRef: React.MutableRefObject<string | null>,
  setEditingComment: React.Dispatch<React.SetStateAction<EditingCommentState | null>>,
): Promise<void> {
  const { allPagesRef, resolveServerId, setMemos, notifyExternalMemoRefresh, toast } = opts;
  if (savingCommentIdRef.current === current.sessionKey) return;
  if (treeSignature(current.tree) === current.baseSig) {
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
    ...prevComment, blockTree: nextTree, text: nextText, markdown: nextText,
    tags: extractTagsFromBlockTree(nextTree), attachments: attachmentsOfMemoTree(nextTree), updatedAt: new Date().toISOString(),
  };
  setMemos((prev) => prev.map((item) => (item.id === current.memoId ? {
    ...item, comments: item.comments.map((c) => (c.id === current.comment.id ? optimisticComment : c)),
  } : item)));

  try {
    const serverId = await resolveServerId(current.comment.id);
    if (!serverId) throw new Error("批注尚未完成保存，请稍后重试。");
    const updated = await updateMemo(serverId, { blockTree: nextTree }) as MemoCommentDto;
    setMemos((prev) => prev.map((item) => (item.id === current.memoId || item.id === updated.parentId ? {
      ...item, comments: item.comments.map((c) => (c.id === serverId || c.id === current.comment.id ? updated : c)),
    } : item)));
    notifyExternalMemoRefresh();
  } catch (reason) {
    setMemos((prev) => prev.map((item) => (item.id === current.memoId ? {
      ...item, comments: item.comments.map((c) => (c.id === current.comment.id ? prevComment : c)),
    } : item)));
    toast(reason instanceof Error ? reason.message : "更新批注失败。", "error");
  } finally {
    if (savingCommentIdRef.current === current.sessionKey) savingCommentIdRef.current = null;
  }
}

export function useMemoComments(opts: UseMemoCommentsOptions) {
  const [editingComment, setEditingComment] = useState<EditingCommentState | null>(null);
  const editingCommentRef = useRef(editingComment);
  editingCommentRef.current = editingComment;
  const savingCommentIdRef = useRef<string | null>(null);

  const startEditComment = useCallback((memoId: string, comment: MemoCommentDto) => {
    const cloned = structuredClone(comment.blockTree);
    setEditingComment({ sessionKey: opts.keyOf(comment.id), memoId, comment, tree: cloned, baseSig: treeSignature(cloned) });
  }, [opts]);

  const changeEditingCommentTree = useCallback((commentClientKey: string, nextTree: BlockTree) => {
    setEditingComment((prev) => {
      if (!prev || prev.sessionKey !== commentClientKey) return prev;
      const updated = { ...prev, tree: nextTree };
      editingCommentRef.current = updated;
      return updated;
    });
  }, []);

  const commitEditComment = useCallback(async () => {
    const current = editingCommentRef.current;
    if (!current) return;
    await runCommitEditComment(opts, current, savingCommentIdRef, setEditingComment);
  }, [opts]);

  const handleEditCommentShortcut = useCallback((event: ReactKeyboardEvent) => {
    if (event.key === "Escape") { setEditingComment(null); return true; }
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") { void commitEditComment(); return true; }
    return false;
  }, [commitEditComment]);

  const handleEditCommentVoiceComplete = useCallback(async (commentId: string, result: VoiceRecordingResult) => {
    opts.setUploadingAudio(true);
    try {
      const stored = await uploadMemoFile(result.file, { duration: result.duration });
      setEditingComment((prev) => (prev && prev.comment.id === commentId ? { ...prev, tree: appendAudioBlockToTree(prev.tree, stored).tree } : prev));
      opts.setActiveRecorder(null);
    } catch (reason) {
      opts.toast(reason instanceof Error ? reason.message : "上传录音失败。", "error");
    } finally {
      opts.setUploadingAudio(false);
    }
  }, [opts]);

  const submitComment = useCallback(
    (memoId: string, draft: string, files: StoredFile[]) => runSubmitComment(opts, memoId, draft, files, setEditingComment),
    [opts],
  );

  const removeComment = useCallback(async (memoId: string, commentId: string) => {
    const targetMemo = opts.memosRef.current.find((item) => item.id === memoId);
    const prevComments = targetMemo?.comments ?? [];
    const becameUncommented = (targetMemo?.commentCount ?? 0) === 1;
    opts.setMemos((prev) => prev.map((item) => (item.id === memoId ? {
      ...item, comments: item.comments.filter((c) => c.id !== commentId), commentCount: Math.max(0, item.commentCount - 1),
    } : item)));
    if (becameUncommented) opts.setCounts((prev) => ({ ...prev, commented: Math.max(0, prev.commented - 1) }));
    try {
      const serverId = await opts.resolveServerId(commentId);
      if (!serverId) throw new Error("批注尚未完成保存，请稍后重试。");
      await trashMemo(serverId);
      opts.notifyExternalMemoRefresh();
    } catch (reason) {
      opts.setMemos((prev) => prev.map((item) => (item.id === memoId ? { ...item, comments: prevComments, commentCount: prevComments.length } : item)));
      if (becameUncommented) opts.setCounts((prev) => ({ ...prev, commented: prev.commented + 1 }));
      opts.toast(reason instanceof Error ? reason.message : "删除批注失败。", "error");
    }
  }, [opts]);

  const editingCommentPage = useMemo(
    () => (editingComment ? makeStandalonePage(`memo-comment-edit-${editingComment.sessionKey}`, editingComment.tree) : null),
    [editingComment],
  );

  return {
    editingComment,
    editingCommentPage,
    startEditComment,
    changeEditingCommentTree,
    commitEditComment,
    cancelEditComment: () => setEditingComment(null),
    handleEditCommentShortcut,
    handleEditCommentVoiceComplete,
    submitComment,
    removeComment,
  };
}
