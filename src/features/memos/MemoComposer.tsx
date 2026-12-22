import { AtSign, CheckSquare, Hash, Image as ImageIcon, Mic } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
} from "react";
import { BLOCK_ORDER_STEP, createBlock, orderedBlocks, pageName } from "../../core/block-tree";
import { fileCategory } from "../../core/files";
import { createId } from "../../core/ids";
import { MENTION_CHAR } from "../../core/inline-content";
import type { BlockTree, NotePage } from "../../core/types";
import { formatSharedText, type SharedPayload } from "../../platform/pwa";
import { DocumentEditor } from "../editor/DocumentEditor";
import { uploadMemoFile, uploadMemoImage } from "./memo-api";
import {
  appendAudioBlockToTree,
  appendBlockKindToTree,
  appendInlineToLastBlock,
  freshBlankTree,
  hasTreeContent,
  makeStandalonePage,
  type ActiveRecorderTarget,
} from "./memo-helpers";
import type { VoiceRecordingResult } from "./useVoiceRecorder";
import { VoiceRecorderBar } from "./VoiceRecorderBar";

export interface MemoComposerHandle {
  tryRestoreDraft(tree: BlockTree): boolean;
}

export interface MemoComposerProps {
  mobile: boolean;
  offlineSession: boolean;
  focusNonce: number;
  pendingMemoShare: SharedPayload | null;
  allTagPaths: readonly string[];
  personalPages: readonly NotePage[];
  activeRecorder: ActiveRecorderTarget | null;
  uploadingAudio: boolean;
  handleRef: MutableRefObject<MemoComposerHandle | null>;
  onConsumePendingShare(): void;
  onSetActiveRecorder(updater: ActiveRecorderTarget | null | ((cur: ActiveRecorderTarget | null) => ActiveRecorderTarget | null)): void;
  onSetUploadingAudio(uploading: boolean): void;
  onSubmitTree(tree: BlockTree): void;
  onSaveOfflineNote(title: string, tree: BlockTree): void;
  onFollowLink(pageId: string): void;
  onScrollTop(): void;
  toast(message: string, tone?: "info" | "success" | "error"): void;
}

export function MemoComposer({
  mobile,
  offlineSession,
  focusNonce,
  pendingMemoShare,
  allTagPaths,
  personalPages,
  activeRecorder,
  uploadingAudio,
  handleRef,
  onConsumePendingShare,
  onSetActiveRecorder,
  onSetUploadingAudio,
  onSubmitTree,
  onSaveOfflineNote,
  onFollowLink,
  onScrollTop,
  toast,
}: MemoComposerProps) {
  const [composerEpoch, setComposerEpoch] = useState(1);
  const [composerTree, setComposerTree] = useState<BlockTree>(() => freshBlankTree());
  const composerTreeRef = useRef(composerTree);
  composerTreeRef.current = composerTree;
  const [composerFocusRequest, setComposerFocusRequest] = useState<{ nonce: number; blockId?: string } | undefined>(undefined);
  const [composerShake, setComposerShake] = useState(false);
  const [offlineShareHint, setOfflineShareHint] = useState<{ title: string } | null>(null);
  const [tagPickerOpen, setTagPickerOpen] = useState(false);
  const [mentionPickerOpen, setMentionPickerOpen] = useState(false);

  const composerWrapRef = useRef<HTMLElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleComposerTreeChange = useCallback((nextTree: BlockTree) => {
    composerTreeRef.current = nextTree;
    setComposerTree(nextTree);
  }, []);

  const focusComposerBlock = useCallback((blockId?: string) => {
    setComposerFocusRequest((prev) => ({ nonce: (prev?.nonce ?? 0) + 1, blockId }));
  }, []);

  useEffect(() => {
    handleRef.current = {
      tryRestoreDraft: (tree: BlockTree) => {
        if (hasTreeContent(composerTreeRef.current)) return false;
        composerTreeRef.current = tree;
        setComposerTree(tree);
        setComposerEpoch((epoch) => epoch + 1);
        return true;
      },
    };
    return () => {
      handleRef.current = null;
    };
  }, [handleRef]);

  useEffect(() => {
    if (!focusNonce) return;
    onScrollTop();
    focusComposerBlock();
  }, [focusComposerBlock, focusNonce, onScrollTop]);

  const handleUploadFiles = useCallback(async (files: FileList | File[]) => {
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
  }, [toast]);

  useEffect(() => {
    if (!pendingMemoShare) return;
    const payload = pendingMemoShare;
    onConsumePendingShare();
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
    if (!online) setOfflineShareHint({ title: payload.title.trim() || "离线分享" });
    onScrollTop();
  }, [focusComposerBlock, handleUploadFiles, offlineSession, onConsumePendingShare, onScrollTop, pendingMemoShare, toast]);

  const submitComposer = useCallback((overrideTree?: BlockTree) => {
    const raw = overrideTree ?? composerTreeRef.current;
    if (!hasTreeContent(raw)) {
      setComposerShake(false);
      requestAnimationFrame(() => setComposerShake(true));
      toast("请输入闪念内容、图片或录音", "info");
      return;
    }
    const latest = structuredClone(raw);
    const keepFocus = !mobile && Boolean(composerWrapRef.current?.contains(document.activeElement));
    const blank = freshBlankTree();
    composerTreeRef.current = blank;
    setComposerTree(blank);
    setComposerEpoch((epoch) => epoch + 1);
    if (keepFocus) focusComposerBlock();
    setOfflineShareHint(null);
    setTagPickerOpen(false);
    setMentionPickerOpen(false);
    onSetActiveRecorder((curr) => (curr?.kind === "composer" ? null : curr));
    onSubmitTree(latest);
  }, [focusComposerBlock, mobile, onSetActiveRecorder, onSubmitTree, toast]);

  const handleComposerVoiceComplete = useCallback(async (result: VoiceRecordingResult, mode: "insert" | "send") => {
    onSetUploadingAudio(true);
    try {
      const stored = await uploadMemoFile(result.file, { duration: result.duration });
      if (mode === "send") {
        const next = appendAudioBlockToTree(composerTreeRef.current, stored, { ensureTrailingText: false }).tree;
        onSetActiveRecorder(null);
        submitComposer(next);
      } else {
        const res = appendAudioBlockToTree(composerTreeRef.current, stored, { ensureTrailingText: true });
        composerTreeRef.current = res.tree;
        setComposerTree(res.tree);
        onSetActiveRecorder(null);
        focusComposerBlock(res.focusId);
      }
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "上传录音失败。", "error");
    } finally {
      onSetUploadingAudio(false);
    }
  }, [focusComposerBlock, onSetActiveRecorder, onSetUploadingAudio, submitComposer, toast]);

  const saveShareAsOfflineNote = useCallback(() => {
    const latest = composerTreeRef.current;
    if (!hasTreeContent(latest)) return;
    const pageTitle = offlineShareHint?.title || "离线分享";
    onSaveOfflineNote(pageTitle, latest);
    const blank = freshBlankTree();
    composerTreeRef.current = blank;
    setComposerTree(blank);
    setComposerEpoch((epoch) => epoch + 1);
    setOfflineShareHint(null);
  }, [offlineShareHint?.title, onSaveOfflineNote]);

  const handleComposerShortcut = useCallback((event: ReactKeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      submitComposer();
      return true;
    }
    return false;
  }, [submitComposer]);

  const composerPage = useMemo(
    () => makeStandalonePage(`memo-composer-${composerEpoch}`, composerTree),
    [composerEpoch, composerTree],
  );
  const composerHasContent = hasTreeContent(composerTree);

  return (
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
          onFollowLink,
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
              onSetActiveRecorder((curr) => (curr?.kind === "composer" ? null : { kind: "composer" }));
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
          onCancel={() => onSetActiveRecorder(null)}
          onPickAudioFile={(file) => {
            onSetActiveRecorder(null);
            void handleUploadFiles([file]);
          }}
        />
      ) : null}
    </section>
  );
}
