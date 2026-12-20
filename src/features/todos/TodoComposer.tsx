import { AtSign, FileText, Palette, Paperclip, Plus, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { Modal } from "../../components/Modal";
import { pageName } from "../../core/block-tree";
import { clipboardFiles, isFilePaste } from "../../core/clipboard";
import { isImageType } from "../../core/files";
import { inlinePlainText } from "../../core/inline-content";
import { imeComposing } from "../../core/keyboard";
import { inTrash } from "../../core/page-tree";
import { titleRuns } from "../../core/title";
import {
  extractInlineMentionTrigger,
  stripInlineMentionFromContent,
  todoColorDisplayName,
  type InlineMentionTrigger,
} from "../../core/todos";
import type { ColorName, InlineContent, NotePage, StoredFile } from "../../core/types";
import { rectOf, type AnchorRect } from "../../hooks/useAnchoredPosition";
import { refuseFiles } from "../editor/file-store";
import { pageFromLink } from "../editor/mentions";
import { caretOffset, focusRange, selectionOffsets } from "../editor/selection";
import { TitleField } from "../editor/TitleField";
import { createTodo, todoFileUrl, uploadTodoFile, type TodoDto } from "./todo-api";
import {
  buildInlineMentionItems,
  hasDataTransferFiles,
  type InlineMentionEntry,
  type PageOption,
} from "./todo-helpers";
import { InlineMentionPopover, PagePickerPopover, TodoColorPopover } from "./TodoPopovers";

export interface TodoComposerProps {
  active: boolean;
  focusNonce: number;
  closePopoversNonce: number;
  draftColor: ColorName | null;
  colorFilter: "all" | "none" | ColorName;
  colorLabels: Readonly<Partial<Record<ColorName, string>>>;
  pages: Readonly<Record<string, NotePage>>;
  pageOptions: readonly PageOption[];
  activeSpaceId: string;
  onChangeDraftColor(color: ColorName | null): void;
  onSaveColorLabel(color: ColorName, rawLabel: string): Promise<void>;
  onCreated(todo: TodoDto): void;
  onCreateDocument(title: string): Promise<string | null>;
  onOpenPeek(pageId: string): void;
  onBeforeOpenPopover(): void;
  onBumpRefresh(): void;
  toast(message: string, tone?: "info" | "success" | "error"): void;
}

export function TodoComposer({
  active,
  focusNonce,
  closePopoversNonce,
  draftColor,
  colorFilter,
  colorLabels,
  pages,
  pageOptions,
  activeSpaceId,
  onChangeDraftColor,
  onSaveColorLabel,
  onCreated,
  onCreateDocument,
  onOpenPeek,
  onBeforeOpenPopover,
  onBumpRefresh,
  toast,
}: TodoComposerProps) {
  const [draftTitleContent, setDraftTitleContent] = useState<InlineContent>([]);
  const draftTitleContentRef = useRef(draftTitleContent);
  draftTitleContentRef.current = draftTitleContent;
  const draftTitle = useMemo(() => inlinePlainText(draftTitleContent), [draftTitleContent]);
  const [draftLinkedIds, setDraftLinkedIds] = useState<string[]>([]);
  const [draftAttachments, setDraftAttachments] = useState<StoredFile[]>([]);
  const [uploadingDraftCount, setUploadingDraftCount] = useState(0);
  const [draftFileDropActive, setDraftFileDropActive] = useState(false);
  const [previewImage, setPreviewImage] = useState<StoredFile | null>(null);
  const [submittingDraft, setSubmittingDraft] = useState(false);
  const [composerMention, setComposerMention] = useState<InlineMentionTrigger | null>(null);
  const [composerMentionDismissedAt, setComposerMentionDismissedAt] = useState<number | null>(null);
  const [composerMentionIndex, setComposerMentionIndex] = useState(0);
  const [composerMentionAnchor, setComposerMentionAnchor] = useState<AnchorRect | null>(null);
  const [pickerAnchor, setPickerAnchor] = useState<AnchorRect | null>(null);
  const [colorPickerAnchor, setColorPickerAnchor] = useState<AnchorRect | null>(null);

  const prevComposerQueryRef = useRef<string | null>(null);
  const composerFieldRef = useRef<HTMLElement | null>(null);
  const composerFileInputRef = useRef<HTMLInputElement | null>(null);
  const pendingComposerCaretRef = useRef<number | null>(null);
  const lastFocusNonceRef = useRef(0);

  useLayoutEffect(() => {
    const pos = pendingComposerCaretRef.current;
    if (pos === null) return;
    pendingComposerCaretRef.current = null;
    const el = composerFieldRef.current;
    if (el) {
      focusRange(el, pos, pos);
    }
  }, [draftTitleContent]);

  useEffect(() => {
    if (!focusNonce || focusNonce === lastFocusNonceRef.current) return;
    lastFocusNonceRef.current = focusNonce;
    requestAnimationFrame(() => composerFieldRef.current?.focus());
  }, [focusNonce]);

  useEffect(() => {
    if (!closePopoversNonce) return;
    setPickerAnchor(null);
    setColorPickerAnchor(null);
  }, [closePopoversNonce]);

  const composerMentionItems = useMemo(
    () => (composerMention ? buildInlineMentionItems(pageOptions, composerMention.query) : []),
    [composerMention, pageOptions],
  );

  const draftLinkedPreviews = useMemo(() => {
    return draftLinkedIds.map((pid) => {
      const page = pages[pid];
      if (!page) return { pageId: pid, title: "已删除页面", status: "deleted" as const };
      return {
        pageId: pid,
        title: pageName(page) || "Untitled",
        status: inTrash(pages, pid) ? ("trashed" as const) : ("active" as const),
      };
    });
  }, [draftLinkedIds, pages]);

  const uploadFilesForDraft = useCallback(async (files: File[]) => {
    if (!files.length) return;
    const refusal = refuseFiles(files);
    if (refusal) {
      toast(refusal, "error");
      return;
    }
    if (draftAttachments.length + files.length > 30) {
      toast("单条待办最多附带 30 个附件。", "error");
      return;
    }
    setUploadingDraftCount((count) => count + files.length);
    try {
      const uploaded: StoredFile[] = [];
      for (const file of files) {
        uploaded.push(await uploadTodoFile(file));
      }
      setDraftAttachments((cur) => [...cur, ...uploaded]);
    } catch (error) {
      toast(error instanceof Error ? error.message : "上传附件失败", "error");
    } finally {
      setUploadingDraftCount((count) => Math.max(0, count - files.length));
    }
  }, [draftAttachments.length, toast]);

  const handleSubmitDraft = async () => {
    const latestRuns = titleRuns(draftTitleContentRef.current);
    const trimmed = inlinePlainText(latestRuns).trim();
    if ((!trimmed && !draftAttachments.length) || submittingDraft || uploadingDraftCount > 0) return;
    setSubmittingDraft(true);
    try {
      const created = await createTodo({
        ...(trimmed ? { titleContent: latestRuns } : {}),
        ...(draftAttachments.length ? { attachments: draftAttachments } : {}),
        ...(draftLinkedIds.length ? { linkedPageIds: draftLinkedIds } : {}),
        ...(draftColor ? { color: draftColor } : {}),
      });
      onCreated(created);
      draftTitleContentRef.current = [];
      setDraftTitleContent([]);
      setDraftAttachments([]);
      setDraftLinkedIds([]);
      onChangeDraftColor(colorFilter !== "all" && colorFilter !== "none" ? colorFilter : null);
      setPickerAnchor(null);
      setColorPickerAnchor(null);
      setComposerMention(null);
      setComposerMentionDismissedAt(null);
      prevComposerQueryRef.current = null;
      onBumpRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "创建待办失败", "error");
    } finally {
      setSubmittingDraft(false);
    }
  };

  const syncComposerMention = (nextContent: InlineContent, caretPos: number | null) => {
    const plain = inlinePlainText(nextContent);
    const trigger = extractInlineMentionTrigger(plain, caretPos ?? plain.length);
    if (!trigger) {
      setComposerMention(null);
      setComposerMentionDismissedAt(null);
      prevComposerQueryRef.current = null;
      return;
    }
    if (composerMentionDismissedAt === trigger.start) return;
    if (composerFieldRef.current) setComposerMentionAnchor(rectOf(composerFieldRef.current));
    setPickerAnchor(null);
    setColorPickerAnchor(null);
    onBeforeOpenPopover();
    if (prevComposerQueryRef.current !== trigger.query) {
      setComposerMentionIndex(0);
      prevComposerQueryRef.current = trigger.query;
    }
    setComposerMention(trigger);
  };

  const selectComposerMentionEntry = async (entry: InlineMentionEntry) => {
    if (!composerMention) return;
    const stripped = stripInlineMentionFromContent(draftTitleContentRef.current, composerMention.start, composerMention.end);
    pendingComposerCaretRef.current = stripped.caret;
    draftTitleContentRef.current = stripped.content;
    setDraftTitleContent(stripped.content);
    setComposerMention(null);
    setComposerMentionDismissedAt(null);
    prevComposerQueryRef.current = null;
    if (entry.kind === "page") {
      setDraftLinkedIds((cur) => (cur.includes(entry.option.id) ? cur : [...cur, entry.option.id]));
      return;
    }
    try {
      const newId = await onCreateDocument(entry.title);
      if (!newId) {
        toast("无法新建关联页面", "error");
        return;
      }
      setDraftLinkedIds((cur) => (cur.includes(newId) ? cur : [...cur, newId]));
      onBumpRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "新建关联页面失败", "error");
    }
  };

  const handleComposerPasteFirst = (event: ReactClipboardEvent<HTMLElement>): boolean => {
    const pastedFiles = clipboardFiles(event.clipboardData);
    const plain = event.clipboardData.getData("text/plain");
    const html = event.clipboardData.getData("text/html");
    if (pastedFiles.length && isFilePaste(pastedFiles, plain, html)) {
      event.preventDefault();
      void uploadFilesForDraft(pastedFiles);
      return true;
    }
    const sel = composerFieldRef.current ? selectionOffsets(composerFieldRef.current) : null;
    const linked = pageFromLink(plain, pages, window.location);
    if (linked && (!sel || sel.start === sel.end)) {
      event.preventDefault();
      setDraftLinkedIds((cur) => (cur.includes(linked) ? cur : [...cur, linked]));
      const target = pages[linked];
      if (target) toast(`已关联页面「${pageName(target) || "Untitled"}」`, "info");
      return true;
    }
    return false;
  };

  const handleComposerKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (imeComposing(event)) return;
    if (composerMention && composerMentionItems.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setComposerMentionIndex((cur) => (cur + 1) % composerMentionItems.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setComposerMentionIndex((cur) => (cur - 1 + composerMentionItems.length) % composerMentionItems.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const chosen = composerMentionItems[((composerMentionIndex % composerMentionItems.length) + composerMentionItems.length) % composerMentionItems.length];
        if (chosen) void selectComposerMentionEntry(chosen);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setComposerMentionDismissedAt(composerMention.start);
        setComposerMention(null);
        return;
      }
    }
    if (event.key === "Enter") {
      event.preventDefault();
      void handleSubmitDraft();
    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      requestAnimationFrame(() => {
        const el = composerFieldRef.current;
        if (el) syncComposerMention(draftTitleContentRef.current, caretOffset(el));
      });
    }
  };

  if (!active) return null;

  return (
    <>
      <div
        data-todo-color={draftColor ?? undefined}
        className={`todo-composer ${draftColor ? "is-tinted" : ""} ${draftFileDropActive ? "is-file-drop" : ""}`}
        onDragOver={(event) => {
          if (!hasDataTransferFiles(event.dataTransfer)) return;
          event.preventDefault();
          setDraftFileDropActive(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setDraftFileDropActive(false);
          }
        }}
        onDrop={(event) => {
          if (!hasDataTransferFiles(event.dataTransfer)) return;
          event.preventDefault();
          setDraftFileDropActive(false);
          const files = Array.from(event.dataTransfer.files ?? []);
          if (files.length) void uploadFilesForDraft(files);
        }}
      >
        <div className="todo-composer__row">
          <span className="todo-composer__plus" aria-hidden="true">
            <Plus size={16} />
          </span>
          <div
            className="todo-composer__field"
            data-pop-group="todo-composer-mention"
            onClick={() => {
              const el = composerFieldRef.current;
              if (el) syncComposerMention(draftTitleContentRef.current, caretOffset(el));
            }}
          >
            <TitleField
              elementRef={(el) => { composerFieldRef.current = el; }}
              className="todo-composer__input"
              label="新建待办"
              placeholder="记一条待办，支持链接、粘贴图片/附件，输入 @ 关联页面，回车即存…"
              content={draftTitleContent}
              onChange={(next) => {
                draftTitleContentRef.current = next;
                setDraftTitleContent(next);
                const el = composerFieldRef.current;
                syncComposerMention(next, el ? caretOffset(el) : inlinePlainText(next).length);
              }}
              onPasteFirst={handleComposerPasteFirst}
              onKeyDown={handleComposerKeyDown}
              onOpenPage={(href) => onOpenPeek(href.slice(1))}
            />
          </div>
          <input
            ref={composerFileInputRef}
            type="file"
            multiple
            hidden
            onChange={(event) => {
              const picked = event.target.files ? Array.from(event.target.files) : [];
              event.target.value = "";
              if (picked.length) void uploadFilesForDraft(picked);
            }}
          />
          {draftColor ? (
            <span className="todo-composer__color-pill" data-todo-color={draftColor}>
              <button
                type="button"
                className="todo-composer__color-pill-main"
                data-pop-group="todo-color-draft"
                aria-label="切换新待办颜色类型"
                title="切换新待办颜色类型"
                onClick={(event) => {
                  const anchor = rectOf(event.currentTarget);
                  setComposerMention(null);
                  setPickerAnchor(null);
                  onBeforeOpenPopover();
                  setColorPickerAnchor((cur) => (cur ? null : anchor));
                }}
              >
                <span className="todo-composer__color-dot" aria-hidden="true" />
                <span>{todoColorDisplayName(draftColor, colorLabels)}</span>
              </button>
              <button
                type="button"
                className="todo-composer__color-pill-clear"
                aria-label="清除待办着色"
                title="清除着色"
                onClick={() => onChangeDraftColor(null)}
              >
                <X size={10} />
              </button>
            </span>
          ) : (
            <button
              type="button"
              className={`todo-composer__color-btn ${colorPickerAnchor ? "is-active" : ""}`}
              data-pop-group="todo-color-draft"
              aria-label="给新待办着色"
              title="设置背景色类型"
              onClick={(event) => {
                const anchor = rectOf(event.currentTarget);
                setComposerMention(null);
                setPickerAnchor(null);
                onBeforeOpenPopover();
                setColorPickerAnchor((cur) => (cur ? null : anchor));
              }}
            >
              <Palette size={14} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className={`todo-composer__attach-btn ${draftAttachments.length ? "has-files" : ""}`}
            aria-label="添加图片或附件到新待办"
            title="上传图片或附件（也可直接粘贴或拖入）"
            disabled={uploadingDraftCount > 0}
            onClick={() => composerFileInputRef.current?.click()}
          >
            <Paperclip size={14} aria-hidden="true" />
            {draftAttachments.length ? <span>{draftAttachments.length}</span> : null}
          </button>
          <button
            type="button"
            className={`todo-composer__link-btn ${draftLinkedIds.length ? "has-links" : ""}`}
            data-pop-group="todo-link-draft"
            aria-label="关联页面到新待办"
            onClick={(event) => {
              const anchor = rectOf(event.currentTarget);
              setComposerMention(null);
              setColorPickerAnchor(null);
              onBeforeOpenPopover();
              setPickerAnchor((cur) => (cur ? null : anchor));
            }}
          >
            <AtSign size={14} aria-hidden="true" />
            <span>{draftLinkedIds.length ? `已关联 ${draftLinkedIds.length}` : "关联页面"}</span>
          </button>
          <button
            type="button"
            className="btn btn--primary btn--sm todo-composer__submit"
            disabled={(!draftTitle.trim() && !draftAttachments.length) || submittingDraft || uploadingDraftCount > 0}
            onClick={() => void handleSubmitDraft()}
          >
            添加
          </button>
        </div>

        {draftAttachments.length > 0 || uploadingDraftCount > 0 ? (
          <div className="todo-composer__attachments" aria-label="草稿附件">
            {draftAttachments.map((file) => {
              const isImg = isImageType(file.type);
              return isImg ? (
                <span key={file.path} className="todo-draft-thumb">
                  <button
                    type="button"
                    className="todo-draft-thumb__open"
                    title={`预览 ${file.name}`}
                    onClick={() => setPreviewImage(file)}
                  >
                    <img src={todoFileUrl(file)} alt={file.name} />
                  </button>
                  <button
                    type="button"
                    className="todo-draft-thumb__remove"
                    aria-label={`移除草稿图片 ${file.name}`}
                    onClick={() => setDraftAttachments((cur) => cur.filter((item) => item.path !== file.path))}
                  >
                    <X size={10} />
                  </button>
                </span>
              ) : (
                <span key={file.path} className="todo-draft-file">
                  <FileText size={12} aria-hidden="true" />
                  <span className="todo-draft-file__name" title={file.name}>{file.name}</span>
                  <button
                    type="button"
                    className="todo-draft-file__remove"
                    aria-label={`移除草稿附件 ${file.name}`}
                    onClick={() => setDraftAttachments((cur) => cur.filter((item) => item.path !== file.path))}
                  >
                    <X size={10} />
                  </button>
                </span>
              );
            })}
            {uploadingDraftCount > 0 ? (
              <span className="todo-draft-uploading" role="status">上传中…</span>
            ) : null}
          </div>
        ) : null}

        {draftLinkedPreviews.length > 0 ? (
          <div className="todo-composer__chips">
            {draftLinkedPreviews.map((ref) => (
              <span key={ref.pageId} className="todo-chip">
                <button
                  type="button"
                  className="todo-chip__open"
                  onClick={() => onOpenPeek(ref.pageId)}
                >
                  <span className="todo-chip__at">@</span>
                  <span className="todo-chip__label">{ref.title}</span>
                </button>
                <button
                  type="button"
                  className="todo-chip__remove"
                  aria-label={`移除草稿关联 ${ref.title}`}
                  onClick={() => setDraftLinkedIds((cur) => cur.filter((id) => id !== ref.pageId))}
                >
                  <X size={10} />
                </button>
              </span>
            ))}
          </div>
        ) : null}
      </div>

      <PagePickerPopover
        open={Boolean(pickerAnchor)}
        anchor={pickerAnchor}
        popGroup="todo-link-draft"
        pageOptions={pageOptions}
        activeSpaceId={activeSpaceId}
        selectedIds={draftLinkedIds}
        defaultNewTitle={draftTitle}
        onChange={setDraftLinkedIds}
        onCreateAndLink={async (title) => {
          const newId = await onCreateDocument(title);
          if (!newId) {
            toast("无法新建关联页面", "error");
            return;
          }
          setDraftLinkedIds((cur) => (cur.includes(newId) ? cur : [...cur, newId]));
        }}
        onClose={() => setPickerAnchor(null)}
      />

      <TodoColorPopover
        open={Boolean(colorPickerAnchor)}
        anchor={colorPickerAnchor}
        popGroup="todo-color-draft"
        selectedColor={draftColor}
        colorLabels={colorLabels}
        onSelectColor={onChangeDraftColor}
        onSaveLabel={onSaveColorLabel}
        onClose={() => setColorPickerAnchor(null)}
      />

      <InlineMentionPopover
        open={Boolean(composerMention && composerMentionAnchor)}
        anchor={composerMentionAnchor}
        popGroup="todo-composer-mention"
        items={composerMentionItems}
        selectedIds={draftLinkedIds}
        activeSpaceId={activeSpaceId}
        activeIndex={composerMentionIndex}
        onHoverIndex={setComposerMentionIndex}
        onSelectEntry={(entry) => void selectComposerMentionEntry(entry)}
        onClose={() => {
          if (composerMention) setComposerMentionDismissedAt(composerMention.start);
          setComposerMention(null);
        }}
      />

      <Modal
        open={Boolean(previewImage)}
        label="图片预览"
        onClose={() => setPreviewImage(null)}
        className="todo-lightbox"
      >
        {previewImage ? <img src={todoFileUrl(previewImage)} alt={previewImage.name} /> : null}
      </Modal>
    </>
  );
}
