import { ArrowUpRight, MessageSquare, Mic, Pencil, Pin, Trash2 } from "lucide-react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { orderedBlocks } from "../../core/block-tree";
import type { BlockTree, LoadedNotePage, NotePage } from "../../core/types";
import { DocumentEditor } from "../editor/DocumentEditor";
import type { MemoDto } from "./memo-api";
import { formatTimestamp, fullTimestamp, type ActiveRecorderTarget, type EditingCommentState } from "./memo-helpers";
import { MemoBlocksView } from "./MemoBlocksView";
import { MemoCommentThread, type MemoCommentSharedHandlers } from "./MemoCommentThread";
import type { VoiceRecordingResult } from "./useVoiceRecorder";
import { VoiceRecorderBar } from "./VoiceRecorderBar";

export interface MemoCardProps extends MemoCommentSharedHandlers {
  memo: MemoDto;
  memoClientKey: string;
  mobile: boolean;
  allPages: Readonly<Record<string, NotePage>>;
  isEditing: boolean;
  editingMemoPage: LoadedNotePage | null;
  editingComment: EditingCommentState | null;
  editingCommentPage: LoadedNotePage | null;
  failedEntry: { tree: BlockTree; error: string } | undefined;
  isLongExpanded: boolean;
  isCommentsOpen: boolean;
  isFlashing: boolean;
  flashCommentId: string | null;
  activeRecorder: ActiveRecorderTarget | null;
  uploadingAudio: boolean;
  keyOf(id: string): string;
  onOpenComments(): void;
  onCloseComments(): void;
  onFocusCommentInput(): void;
  onTogglePin(): void;
  onStartEditMemo(): void;
  onChangeEditingMemoTree(nextTree: BlockTree): void;
  onCommitEditMemo(): Promise<void>;
  onCancelEditMemo(): void;
  onEditMemoShortcut(event: ReactKeyboardEvent): boolean;
  onEditMemoVoiceComplete(result: VoiceRecordingResult): Promise<void>;
  onPromote(): void;
  onTrash(): void;
  onRetryFailed(): void;
  onDiscardFailed(): void;
  onToggleLongExpanded(): void;
  onExpandLong(): void;
  onToggleTodoBlock(blockId: string, checked: boolean): void;
}

export function MemoCard({
  memo,
  mobile,
  allPages,
  isEditing,
  editingMemoPage,
  editingComment,
  editingCommentPage,
  failedEntry,
  isLongExpanded,
  isCommentsOpen,
  isFlashing,
  flashCommentId,
  activeRecorder,
  uploadingAudio,
  keyOf,
  onOpenComments,
  onCloseComments,
  onFocusCommentInput,
  onTogglePin,
  onStartEditMemo,
  onChangeEditingMemoTree,
  onCommitEditMemo,
  onCancelEditMemo,
  onEditMemoShortcut,
  onEditMemoVoiceComplete,
  onPromote,
  onTrash,
  onRetryFailed,
  onDiscardFailed,
  onToggleLongExpanded,
  onExpandLong,
  onToggleTodoBlock,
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
}: MemoCardProps) {
  const blockCount = orderedBlocks(memo.blockTree).length;
  const isLong = blockCount > 6 || memo.text.length > 260;

  return (
    <article
      id={`memo-card-${memo.id}`}
      className={`memo-entry ${memo.pinned ? "is-pinned" : ""} ${isEditing ? "is-editing" : ""} ${isFlashing ? "history-flash" : ""}`}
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
            onClick={onFocusCommentInput}
          >
            <MessageSquare size={14} />
          </button>
          <button
            type="button"
            className={`icon-btn icon-btn--sm ${memo.pinned ? "is-on" : ""}`}
            aria-label={memo.pinned ? "已置顶" : "置顶"}
            title={memo.pinned ? "取消置顶" : "置顶"}
            onClick={onTogglePin}
          >
            <Pin size={14} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            aria-label="编辑"
            title="编辑"
            onClick={onStartEditMemo}
          >
            <Pencil size={14} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            aria-label="转为正式页面"
            title="转为正式页面"
            onClick={onPromote}
          >
            <ArrowUpRight size={14} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn--sm is-danger"
            aria-label="删除"
            title="移入回收站"
            onClick={onTrash}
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
              onTreeChange: onChangeEditingMemoTree,
              onBlurOutside: () => {
                if (activeRecorder?.kind === "edit-memo" && activeRecorder.memoId === memo.id) return;
                void onCommitEditMemo();
              },
              onShortcut: onEditMemoShortcut,
              onFollowLink,
            }}
          />
          {activeRecorder?.kind === "edit-memo" && activeRecorder.memoId === memo.id ? (
            <VoiceRecorderBar
              compact
              uploading={uploadingAudio}
              onComplete={onEditMemoVoiceComplete}
              onCancel={() => onSetActiveRecorder(null)}
              onPickAudioFile={(file) => {
                void onEditMemoVoiceComplete({ file, duration: 0 });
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
                  onSetActiveRecorder((curr) => (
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
                  onSetActiveRecorder((curr) => (curr?.kind === "edit-memo" && curr.memoId === memo.id ? null : curr));
                  onCancelEditMemo();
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
                  onSetActiveRecorder((curr) => (curr?.kind === "edit-memo" && curr.memoId === memo.id ? null : curr));
                  void onCommitEditMemo();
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
            onPointerDown={onBodyPointerDown}
            onClick={(event) => {
              if (shouldIgnoreBodyClick(event)) return;
              if (mobile && isLong && !isLongExpanded) {
                onExpandLong();
                return;
              }
              onStartEditMemo();
            }}
          >
            <MemoBlocksView
              tree={memo.blockTree}
              pages={allPages}
              onToggleTag={onToggleTag}
              onFollowLink={onFollowLink}
              onPreviewImage={onPreviewImage}
              onToggleTodo={onToggleTodoBlock}
            />
          </div>
          {failedEntry ? (
            <div className="memo-entry__sync-bar" role="alert">
              <span>发送失败：{failedEntry.error}</span>
              <div className="memo-entry__sync-actions">
                <button type="button" className="btn" onClick={onRetryFailed}>重试</button>
                <button type="button" className="btn" onClick={onDiscardFailed}>移除</button>
              </div>
            </div>
          ) : null}
          {isLong ? (
            <button
              type="button"
              className="memo-expand-toggle"
              onClick={onToggleLongExpanded}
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
          onClick={onOpenComments}
        >
          <MessageSquare size={12} />
          <span>
            {memo.comments.length} 条批注 · {formatTimestamp(memo.comments[memo.comments.length - 1].createdAt)}
          </span>
        </button>
      ) : isCommentsOpen ? (
        <MemoCommentThread
          memo={memo}
          allPages={allPages}
          editingComment={editingComment}
          editingCommentPage={editingCommentPage}
          activeRecorder={activeRecorder}
          uploadingAudio={uploadingAudio}
          flashCommentId={flashCommentId}
          keyOf={keyOf}
          onCollapse={onCloseComments}
          onStartEditComment={onStartEditComment}
          onChangeEditingCommentTree={onChangeEditingCommentTree}
          onCommitEditComment={onCommitEditComment}
          onCancelEditComment={onCancelEditComment}
          onEditCommentShortcut={onEditCommentShortcut}
          onEditCommentVoiceComplete={onEditCommentVoiceComplete}
          onRemoveComment={onRemoveComment}
          onSubmitComment={onSubmitComment}
          onSetActiveRecorder={onSetActiveRecorder}
          onSetUploadingAudio={onSetUploadingAudio}
          onBodyPointerDown={onBodyPointerDown}
          shouldIgnoreBodyClick={shouldIgnoreBodyClick}
          onToggleTag={onToggleTag}
          onFollowLink={onFollowLink}
          onPreviewImage={onPreviewImage}
          toast={toast}
        />
      ) : null}
    </article>
  );
}
