import { AtSign, FilePlus2, Paperclip } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import type { BlockTree } from "../../core/types";
import { rectOf, type AnchorRect } from "../../hooks/useAnchoredPosition";
import { DocumentEditor } from "../editor/DocumentEditor";
import type { TodoDto } from "./todo-api";
import { ensureEditableTree, hasTodoTreeContent, makeTodoStandalonePage, treeSignature } from "./todo-helpers";

export interface TodoRowDrawerHandle {
  attachFiles(files: File[]): Promise<void>;
}

export interface TodoRowDrawerProps {
  todo: TodoDto;
  handleRef: MutableRefObject<TodoRowDrawerHandle | null>;
  onSaveDetail(todo: TodoDto, nextTree: BlockTree): Promise<void>;
  onAttachFilesToTodo(todo: TodoDto, files: File[], baseTree?: BlockTree): Promise<void>;
  onOpenPageId(pageId: string): void;
  onOpenLinkPicker(todoId: string, anchor: AnchorRect): void;
  onCreateLinkedPage(todo: TodoDto): Promise<void>;
}

export function TodoRowDrawer({
  todo,
  handleRef,
  onSaveDetail,
  onAttachFilesToTodo,
  onOpenPageId,
  onOpenLinkPicker,
  onCreateLinkedPage,
}: TodoRowDrawerProps) {
  const [detailEpoch, setDetailEpoch] = useState(1);
  const [detailTree, setDetailTree] = useState<BlockTree>(() => ensureEditableTree(todo.blockTree));
  const detailTreeRef = useRef(detailTree);
  detailTreeRef.current = detailTree;
  const detailBaseSigRef = useRef<string>(treeSignature(ensureEditableTree(todo.blockTree)));
  const [detailUploading, setDetailUploading] = useState(false);
  const detailUploadingRef = useRef(false);
  const [uploadingExternal, setUploadingExternal] = useState(false);
  const pendingSaveAfterUploadRef = useRef(false);
  const detailSaveTimerRef = useRef<number | null>(null);
  const drawerFileInputRef = useRef<HTMLInputElement | null>(null);

  const serverTreeSig = useMemo(() => treeSignature(ensureEditableTree(todo.blockTree)), [todo.blockTree]);
  useEffect(() => {
    const isDirty = treeSignature(detailTreeRef.current) !== detailBaseSigRef.current;
    if (!isDirty && !detailUploadingRef.current && serverTreeSig !== detailBaseSigRef.current) {
      const fresh = ensureEditableTree(todo.blockTree);
      detailTreeRef.current = fresh;
      detailBaseSigRef.current = treeSignature(fresh);
      setDetailTree(fresh);
      setDetailEpoch((e) => e + 1);
    }
  }, [serverTreeSig, todo.blockTree]);

  const clearDetailTimer = useCallback(() => {
    if (detailSaveTimerRef.current !== null) {
      window.clearTimeout(detailSaveTimerRef.current);
      detailSaveTimerRef.current = null;
    }
  }, []);

  const commitDetail = useCallback(async () => {
    clearDetailTimer();
    const latest = detailTreeRef.current;
    const nextSig = treeSignature(latest);
    if (nextSig === detailBaseSigRef.current) {
      pendingSaveAfterUploadRef.current = false;
      return;
    }
    if (detailUploadingRef.current) {
      pendingSaveAfterUploadRef.current = true;
      return;
    }
    pendingSaveAfterUploadRef.current = false;
    detailBaseSigRef.current = nextSig;
    const payload: BlockTree = hasTodoTreeContent(latest) ? latest : { by_id: {} };
    await onSaveDetail(todo, payload);
  }, [clearDetailTimer, onSaveDetail, todo]);

  const commitDetailRef = useRef(commitDetail);
  commitDetailRef.current = commitDetail;

  useEffect(() => () => {
    clearDetailTimer();
    void commitDetailRef.current();
  }, [clearDetailTimer]);

  const handleDetailTreeChange = useCallback((nextTree: BlockTree) => {
    detailTreeRef.current = nextTree;
    setDetailTree(nextTree);
    clearDetailTimer();
    if (detailUploadingRef.current) {
      pendingSaveAfterUploadRef.current = true;
      return;
    }
    detailSaveTimerRef.current = window.setTimeout(() => {
      detailSaveTimerRef.current = null;
      void commitDetailRef.current();
    }, 900);
  }, [clearDetailTimer]);

  const handleDetailUploadingChange = useCallback((uploading: boolean) => {
    const wasUploading = detailUploadingRef.current;
    detailUploadingRef.current = uploading;
    setDetailUploading(uploading);
    if (wasUploading && !uploading) {
      if (pendingSaveAfterUploadRef.current || treeSignature(detailTreeRef.current) !== detailBaseSigRef.current) {
        pendingSaveAfterUploadRef.current = false;
        void commitDetailRef.current();
      }
    }
  }, []);

  const handleAttachInDrawer = useCallback(async (files: File[]) => {
    if (!files.length || uploadingExternal) return;
    setUploadingExternal(true);
    try {
      await commitDetail();
      const baseTree = hasTodoTreeContent(detailTreeRef.current) ? detailTreeRef.current : todo.blockTree;
      await onAttachFilesToTodo(todo, files, baseTree);
    } finally {
      setUploadingExternal(false);
    }
  }, [commitDetail, onAttachFilesToTodo, todo, uploadingExternal]);

  useEffect(() => {
    handleRef.current = { attachFiles: handleAttachInDrawer };
    return () => {
      handleRef.current = null;
    };
  }, [handleAttachInDrawer, handleRef]);

  const detailPage = useMemo(
    () => makeTodoStandalonePage(`todo-detail-${todo.id}-${detailEpoch}`, detailTree),
    [detailEpoch, detailTree, todo.id],
  );

  return (
    <div className="todo-row__drawer">
      <div className="todo-row__editor">
        <DocumentEditor
          key={`todo-detail-${todo.id}-${detailEpoch}`}
          page={detailPage}
          standalone={{
            compact: true,
            ariaLabel: `待办备注 ${todo.title}`,
            onTreeChange: handleDetailTreeChange,
            onBlurOutside: () => { void commitDetailRef.current(); },
            onShortcut: (event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                void commitDetailRef.current();
                return true;
              }
              return false;
            },
            onFollowLink: (pageId) => onOpenPageId(pageId),
            onUploadingChange: handleDetailUploadingChange,
          }}
        />
      </div>
      <input
        ref={drawerFileInputRef}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          const picked = event.target.files ? Array.from(event.target.files) : [];
          event.target.value = "";
          if (picked.length) void handleAttachInDrawer(picked);
        }}
      />
      <div className="todo-row__drawer-bar">
        <button
          type="button"
          className="todo-drawer-btn"
          disabled={uploadingExternal}
          onClick={() => drawerFileInputRef.current?.click()}
        >
          <Paperclip size={13} aria-hidden="true" />
          <span>{uploadingExternal ? "上传中…" : "添加图片/附件"}</span>
        </button>
        <button
          type="button"
          className="todo-drawer-btn"
          data-pop-group={`todo-link-${todo.id}`}
          onClick={(event) => onOpenLinkPicker(todo.id, rectOf(event.currentTarget))}
        >
          <AtSign size={13} aria-hidden="true" />
          <span>管理关联页面 ({todo.linkedPageIds.length})</span>
        </button>
        <button
          type="button"
          className="todo-drawer-btn"
          onClick={() => {
            void commitDetail().then(() => onCreateLinkedPage(todo));
          }}
        >
          <FilePlus2 size={13} aria-hidden="true" />
          <span>新建关联页</span>
        </button>
        {detailUploading ? (
          <span className="todo-row__drawer-status" role="status">上传中…</span>
        ) : null}
      </div>
    </div>
  );
}
