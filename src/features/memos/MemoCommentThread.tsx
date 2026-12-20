import { Mic, Pencil, Trash2, X } from "lucide-react";
import { useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { AudioPlayer } from "../../components/AudioPlayer";
import { imeComposing } from "../../core/keyboard";
import type { BlockTree, LoadedNotePage, NotePage, StoredFile } from "../../core/types";
import { DocumentEditor } from "../editor/DocumentEditor";
import { memoFileUrl, uploadMemoFile, type MemoCommentDto, type MemoDto } from "./memo-api";
import { formatTimestamp, fullTimestamp, type ActiveRecorderTarget, type EditingCommentState } from "./memo-helpers";
import { MemoBlocksView } from "./MemoBlocksView";
import type { VoiceRecordingResult } from "./useVoiceRecorder";
import { VoiceRecorderBar } from "./VoiceRecorderBar";

export interface MemoCommentSharedHandlers {
  onStartEditComment(memoId: string, comment: MemoCommentDto): void;
  onChangeEditingCommentTree(commentClientKey: string, nextTree: BlockTree): void;
  onCommitEditComment(): Promise<void>;
  onCancelEditComment(): void;
  onEditCommentShortcut(event: ReactKeyboardEvent): boolean;
  onEditCommentVoiceComplete(commentId: string, result: VoiceRecordingResult): Promise<void>;
  onRemoveComment(memoId: string, commentId: string): Promise<void>;
  onSubmitComment(memoId: string, draft: string, files: StoredFile[]): Promise<boolean>;
  onSetActiveRecorder(updater: ActiveRecorderTarget | null | ((cur: ActiveRecorderTarget | null) => ActiveRecorderTarget | null)): void;
  onSetUploadingAudio(uploading: boolean): void;
  onBodyPointerDown(event: ReactPointerEvent<HTMLDivElement>): void;
  shouldIgnoreBodyClick(event: ReactMouseEvent<HTMLDivElement>): boolean;
  onToggleTag(tag: string): void;
  onFollowLink(pageId: string): void;
  onPreviewImage(file: StoredFile): void;
  toast(message: string, tone?: "info" | "success" | "error"): void;
}

export interface MemoCommentThreadProps extends MemoCommentSharedHandlers {
  memo: MemoDto;
  allPages: Readonly<Record<string, NotePage>>;
  editingComment: EditingCommentState | null;
  editingCommentPage: LoadedNotePage | null;
  activeRecorder: ActiveRecorderTarget | null;
  uploadingAudio: boolean;
  flashCommentId: string | null;
  keyOf(id: string): string;
  onCollapse(): void;
}

export function MemoCommentThread({
  memo,
  allPages,
  editingComment,
  editingCommentPage,
  activeRecorder,
  uploadingAudio,
  flashCommentId,
  keyOf,
  onCollapse,
  onStartEditComment,
  onChangeEditingCommentTree,
  onCommitEditComment,
  onCancelEditComment,
  onEditCommentShortcut,
  onEditCommentVoiceComplete,
  onRemoveComment,
  onSubmitComment,
  onSetActiveRecorder,
  onSetUploadingAudio,
  onBodyPointerDown,
  shouldIgnoreBodyClick,
  onToggleTag,
  onFollowLink,
  onPreviewImage,
  toast,
}: MemoCommentThreadProps) {
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<StoredFile[]>([]);

  const submit = async (extraAttachments?: StoredFile[]) => {
    const trimmed = draft.trim();
    const files = [...attachments, ...(extraAttachments ?? [])];
    if (!trimmed && !files.length) return;
    setDraft("");
    setAttachments([]);
    const inputEl = document.getElementById(`memo-comment-input-${memo.id}`) as HTMLTextAreaElement | null;
    if (inputEl) inputEl.style.height = "";
    onSetActiveRecorder((curr) => (curr?.kind === "comment" && curr.memoId === memo.id ? null : curr));

    const ok = await onSubmitComment(memo.id, trimmed, files);
    if (!ok) {
      if (trimmed) setDraft((cur) => cur || trimmed);
      if (files.length) setAttachments((cur) => (cur.length ? cur : files));
    }
  };

  const handleVoiceComplete = async (result: VoiceRecordingResult, mode: "insert" | "send") => {
    onSetUploadingAudio(true);
    try {
      const stored = await uploadMemoFile(result.file, { duration: result.duration });
      if (mode === "send") {
        onSetActiveRecorder(null);
        await submit([stored]);
      } else {
        setAttachments((prev) => [...prev, stored]);
        onSetActiveRecorder(null);
      }
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "上传语音批注失败。", "error");
    } finally {
      onSetUploadingAudio(false);
    }
  };

  return (
    <div className="memo-comment-thread">
      <div className="memo-comment-thread__head">
        <span>批注（{memo.comments.length} · 原卡片排序不变）</span>
        <button
          type="button"
          className="btn"
          style={{ minHeight: 22, padding: "0 6px", fontSize: 12 }}
          onClick={onCollapse}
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
                  onClick={() => onStartEditComment(memo.id, comment)}
                >
                  <Pencil size={12} />
                </button>
                <button
                  type="button"
                  className="icon-btn icon-btn--sm"
                  aria-label="删除批注"
                  onClick={() => void onRemoveComment(memo.id, comment.id)}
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
                    onTreeChange: (nextTree) => onChangeEditingCommentTree(commentClientKey, nextTree),
                    onBlurOutside: () => {
                      if (activeRecorder?.kind === "edit-comment" && activeRecorder.commentId === comment.id) return;
                      void onCommitEditComment();
                    },
                    onShortcut: onEditCommentShortcut,
                    onFollowLink,
                  }}
                />
                {activeRecorder?.kind === "edit-comment" && activeRecorder.commentId === comment.id ? (
                  <VoiceRecorderBar
                    compact
                    uploading={uploadingAudio}
                    onComplete={(res) => onEditCommentVoiceComplete(comment.id, res)}
                    onCancel={() => onSetActiveRecorder(null)}
                    onPickAudioFile={(file) => {
                      void onEditCommentVoiceComplete(comment.id, { file, duration: 0 });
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
                        onSetActiveRecorder((curr) => (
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
                        onSetActiveRecorder((curr) => (curr?.kind === "edit-comment" && curr.commentId === comment.id ? null : curr));
                        onCancelEditComment();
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
                        onSetActiveRecorder((curr) => (curr?.kind === "edit-comment" && curr.commentId === comment.id ? null : curr));
                        void onCommitEditComment();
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
                onPointerDown={onBodyPointerDown}
                onClick={(event) => {
                  if (shouldIgnoreBodyClick(event)) return;
                  onStartEditComment(memo.id, comment);
                }}
              >
                <MemoBlocksView
                  tree={comment.blockTree}
                  pages={allPages}
                  compact
                  interactiveTodo={false}
                  onToggleTag={onToggleTag}
                  onFollowLink={onFollowLink}
                  onPreviewImage={onPreviewImage}
                />
              </div>
            )}
          </div>
        );
      })}

      {attachments.length ? (
        <div className="memo-comment-draft-files">
          {attachments.map((file) => (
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
                  onClick={() => setAttachments((prev) => prev.filter((item) => item.path !== file.path))}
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
          onComplete={handleVoiceComplete}
          onCancel={() => onSetActiveRecorder(null)}
          onPickAudioFile={(file) => {
            void handleVoiceComplete({ file, duration: 0 }, "insert");
          }}
        />
      ) : null}

      <div className="memo-comment-composer">
        <textarea
          id={`memo-comment-input-${memo.id}`}
          rows={1}
          placeholder="添加批注… (⌘+Enter 发送)"
          aria-label="添加批注"
          value={draft}
          onChange={(event) => {
            const el = event.currentTarget;
            el.style.height = "auto";
            el.style.height = `${Math.min(el.scrollHeight, 100)}px`;
            setDraft(event.target.value);
          }}
          onKeyDown={(event) => {
            if (!imeComposing(event) && (event.metaKey || event.ctrlKey) && event.key === "Enter") {
              event.preventDefault();
              void submit();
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
            onSetActiveRecorder((curr) => (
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
          onClick={() => void submit()}
        >
          发送
        </button>
      </div>
    </div>
  );
}
