import {
  AtSign,
  Check,
  Clock,
  GripVertical,
  Image as ImageIcon,
  Palette,
  Paperclip,
  Pencil,
  Pin,
  StickyNote,
  Trash2,
  X,
} from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent,
} from "react";
import { clipboardFiles, isFilePaste } from "../../core/clipboard";
import { isImageType } from "../../core/files";
import { inlinePlainText } from "../../core/inline-content";
import { imeComposing } from "../../core/keyboard";
import { titleRuns } from "../../core/title";
import {
  extractInlineMentionTrigger,
  formatTodoCompletedSpan,
  formatTodoCreated,
  formatTodoDuration,
  stripInlineMentionFromContent,
  todoColorDisplayName,
  type InlineMentionTrigger,
} from "../../core/todos";
import type { BlockTree, ColorName, InlineContent, NotePage } from "../../core/types";
import { rectOf, type AnchorRect } from "../../hooks/useAnchoredPosition";
import { pageFromLink } from "../editor/mentions";
import { followHref } from "../editor/RichField";
import { caretOffset, focusRange, selectionOffsets } from "../editor/selection";
import { linkedWordsAt, NameWords, TitleField } from "../editor/TitleField";
import type { TodoDto, TodoLinkedPageDto } from "./todo-api";
import {
  buildInlineMentionItems,
  hasDataTransferFiles,
  titleContentSignature,
  todoTitleRuns,
  type InlineMentionEntry,
  type PageOption,
} from "./todo-helpers";
import { InlineMentionPopover } from "./TodoPopovers";
import { TodoRowDrawer, type TodoRowDrawerHandle } from "./TodoRowDrawer";

export interface TodoRowProps {
  todo: TodoDto;
  pages: Readonly<Record<string, NotePage>>;
  mobile: boolean;
  expanded: boolean;
  editingTitle: boolean;
  isTarget: boolean;
  canDrag: boolean;
  linkPickerActive: boolean;
  colorPickerActive: boolean;
  colorLabels: Readonly<Partial<Record<ColorName, string>>>;
  onToggleExpand(todoId: string): void;
  onExpandRow(todoId: string): void;
  onStartEditTitle(todoId: string | null): void;
  onSaveTitle(todo: TodoDto, nextTitleContent: InlineContent): Promise<void>;
  onSaveDetail(todo: TodoDto, nextTree: BlockTree): Promise<void>;
  onAttachFilesToTodo(todo: TodoDto, files: File[], baseTree?: BlockTree): Promise<void>;
  onToggleComplete(todo: TodoDto): Promise<void>;
  onTogglePin(todo: TodoDto): Promise<void>;
  onTrash(todo: TodoDto): Promise<void>;
  onUnlinkPage(todo: TodoDto, pageId: string): Promise<void>;
  onOpenPage(ref: TodoLinkedPageDto): void;
  onOpenPageId(pageId: string): void;
  onOpenLinkPicker(todoId: string, anchor: AnchorRect): void;
  onOpenColorPicker(todoId: string, anchor: AnchorRect): void;
  onOpenTimePopover(todo: TodoDto, anchor: AnchorRect): void;
  onCreateLinkedPage(todo: TodoDto): Promise<void>;
  onDragStartRow(todoId: string): void;
  onDropOnRow(targetTodoId: string, position: "before" | "after"): void;
  pageOptions: readonly PageOption[];
  activeSpaceId: string;
  onLinkPageFromInline(todo: TodoDto, pageId: string): Promise<void>;
  onCreateAndLinkFromInline(todo: TodoDto, title: string): Promise<void>;
}

export function TodoRow({
  todo,
  pages,
  mobile,
  expanded,
  editingTitle,
  isTarget,
  canDrag,
  linkPickerActive,
  colorPickerActive,
  colorLabels,
  onToggleExpand,
  onExpandRow,
  onStartEditTitle,
  onSaveTitle,
  onSaveDetail,
  onAttachFilesToTodo,
  onToggleComplete,
  onTogglePin,
  onTrash,
  onUnlinkPage,
  onOpenPage,
  onOpenPageId,
  onOpenLinkPicker,
  onOpenColorPicker,
  onOpenTimePopover,
  onCreateLinkedPage,
  onDragStartRow,
  onDropOnRow,
  pageOptions,
  activeSpaceId,
  onLinkPageFromInline,
  onCreateAndLinkFromInline,
}: TodoRowProps) {
  const [titleDraft, setTitleDraft] = useState<InlineContent>(() => todoTitleRuns(todo));
  const titleDraftRef = useRef(titleDraft);
  titleDraftRef.current = titleDraft;

  const [dragOverPos, setDragOverPos] = useState<"before" | "after" | null>(null);
  const [fileDropActive, setFileDropActive] = useState(false);
  const [rowMention, setRowMention] = useState<InlineMentionTrigger | null>(null);
  const [rowMentionDismissedAt, setRowMentionDismissedAt] = useState<number | null>(null);
  const [rowMentionIndex, setRowMentionIndex] = useState(0);
  const [rowMentionAnchor, setRowMentionAnchor] = useState<AnchorRect | null>(null);
  const prevRowQueryRef = useRef<string | null>(null);
  const pendingRowCaretRef = useRef<number | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const titleFieldRef = useRef<HTMLElement | null>(null);
  const drawerHandleRef = useRef<TodoRowDrawerHandle | null>(null);

  const serverTitleRuns = useMemo(() => todoTitleRuns({ title: todo.title, titleContent: todo.titleContent }), [todo.title, todo.titleContent]);
  const serverTitleSig = useMemo(() => titleContentSignature(serverTitleRuns), [serverTitleRuns]);

  useLayoutEffect(() => {
    const pos = pendingRowCaretRef.current;
    if (pos === null || !editingTitle) return;
    pendingRowCaretRef.current = null;
    const el = titleFieldRef.current;
    if (el) {
      focusRange(el, pos, pos);
    }
  }, [editingTitle, titleDraft]);

  useEffect(() => {
    if (!editingTitle) setTitleDraft(serverTitleRuns);
  }, [editingTitle, serverTitleRuns, serverTitleSig]);

  useEffect(() => {
    if (!editingTitle) {
      setRowMention(null);
      setRowMentionDismissedAt(null);
      prevRowQueryRef.current = null;
    }
  }, [editingTitle]);

  const rowMentionItems = useMemo(
    () => (editingTitle && rowMention ? buildInlineMentionItems(pageOptions, rowMention.query) : []),
    [editingTitle, pageOptions, rowMention],
  );

  const syncRowMention = (nextContent: InlineContent, caretPos: number | null) => {
    const plain = inlinePlainText(nextContent);
    const trigger = extractInlineMentionTrigger(plain, caretPos ?? plain.length);
    if (!trigger) {
      setRowMention(null);
      setRowMentionDismissedAt(null);
      prevRowQueryRef.current = null;
      return;
    }
    if (rowMentionDismissedAt === trigger.start) return;
    if (titleFieldRef.current) setRowMentionAnchor(rectOf(titleFieldRef.current));
    if (prevRowQueryRef.current !== trigger.query) {
      setRowMentionIndex(0);
      prevRowQueryRef.current = trigger.query;
    }
    setRowMention(trigger);
  };

  const selectRowMentionEntry = async (entry: InlineMentionEntry) => {
    if (!rowMention) return;
    const stripped = stripInlineMentionFromContent(titleDraftRef.current, rowMention.start, rowMention.end);
    pendingRowCaretRef.current = stripped.caret;
    titleDraftRef.current = stripped.content;
    setTitleDraft(stripped.content);
    setRowMention(null);
    setRowMentionDismissedAt(null);
    prevRowQueryRef.current = null;
    if (entry.kind === "page") {
      await onLinkPageFromInline(todo, entry.option.id);
    } else {
      await onCreateAndLinkFromInline(todo, entry.title);
    }
  };

  const timeLabel = useMemo(() => {
    if (todo.completed && todo.completedAt) {
      return formatTodoCompletedSpan(todo.createdAt, todo.completedAt);
    }
    return formatTodoCreated(todo.createdAt);
  }, [todo.completed, todo.completedAt, todo.createdAt]);

  const timeTooltip = useMemo(() => {
    if (todo.completed && todo.completedAt) {
      return `${formatTodoCreated(todo.createdAt)} 创建 · ${formatTodoDuration(todo.createdAt, todo.completedAt)}`;
    }
    return `创建于 ${formatTodoCreated(todo.createdAt)}`;
  }, [todo.completed, todo.completedAt, todo.createdAt]);

  const commitTitle = () => {
    setRowMention(null);
    setRowMentionDismissedAt(null);
    const latest = titleRuns(titleDraftRef.current);
    const plain = inlinePlainText(latest).trim();
    onStartEditTitle(null);
    if (!plain || titleContentSignature(latest) === serverTitleSig) {
      setTitleDraft(serverTitleRuns);
      return;
    }
    void onSaveTitle(todo, latest);
  };

  const handleRowTitlePasteFirst = (event: ReactClipboardEvent<HTMLElement>): boolean => {
    const pastedFiles = clipboardFiles(event.clipboardData);
    const plain = event.clipboardData.getData("text/plain");
    const html = event.clipboardData.getData("text/html");
    if (pastedFiles.length && isFilePaste(pastedFiles, plain, html)) {
      event.preventDefault();
      commitTitle();
      onExpandRow(todo.id);
      void onAttachFilesToTodo(todo, pastedFiles);
      return true;
    }
    const sel = titleFieldRef.current ? selectionOffsets(titleFieldRef.current) : null;
    const linked = pageFromLink(plain, pages, window.location);
    if (linked && (!sel || sel.start === sel.end)) {
      event.preventDefault();
      void onLinkPageFromInline(todo, linked);
      return true;
    }
    return false;
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (hasDataTransferFiles(event.dataTransfer)) {
      if (expanded && (event.target as Element | null)?.closest?.(".todo-row__editor")) {
        setFileDropActive(false);
        return;
      }
      event.preventDefault();
      setFileDropActive(true);
      setDragOverPos(null);
      return;
    }
    if (!canDrag) return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    const pos = event.clientY < rect.top + rect.height / 2 ? "before" : "after";
    setDragOverPos(pos);
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDragOverPos(null);
      setFileDropActive(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (hasDataTransferFiles(event.dataTransfer)) {
      setFileDropActive(false);
      if (expanded && (event.target as Element | null)?.closest?.(".todo-row__editor")) {
        return;
      }
      event.preventDefault();
      const files = Array.from(event.dataTransfer.files ?? []);
      if (files.length) {
        onExpandRow(todo.id);
        if (drawerHandleRef.current) {
          void drawerHandleRef.current.attachFiles(files);
        } else {
          void onAttachFilesToTodo(todo, files);
        }
      }
      return;
    }
    if (!canDrag) return;
    event.preventDefault();
    const pos = dragOverPos ?? "after";
    setDragOverPos(null);
    onDropOnRow(todo.id, pos);
  };

  const imageCount = useMemo(
    () => todo.attachments.filter((file) => isImageType(file.type)).length,
    [todo.attachments],
  );
  const fileCount = todo.attachments.length - imageCount;
  const hasDetailText = Boolean(todo.note.trim());
  const hasNonAttachmentNote = useMemo(() => {
    if (!hasDetailText) return false;
    if (!todo.attachments.length) return true;
    return Object.values(todo.blockTree.by_id).some((block) => {
      if (block.kind === "file") return block.content.some((r) => Boolean(r.text.trim()));
      if (block.kind === "divider" || block.kind === "table" || block.kind === "embed") return true;
      return block.content.some((r) => (r.mention && r.mention.kind !== "image" && r.mention.kind !== "file") || (!r.mention && Boolean(r.text.trim())));
    });
  }, [hasDetailText, todo.attachments.length, todo.blockTree.by_id]);

  return (
    <div
      ref={rowRef}
      data-todo-id={todo.id}
      data-todo-color={todo.color ?? undefined}
      draggable={canDrag && !editingTitle && !expanded}
      onDragStart={() => onDragStartRow(todo.id)}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={[
        "todo-row",
        todo.color ? "is-tinted" : "",
        todo.completed ? "is-done" : "",
        todo.pinned && !todo.completed ? "is-pinned" : "",
        expanded ? "is-expanded" : "",
        isTarget ? "is-target" : "",
        fileDropActive ? "is-file-drop" : "",
        dragOverPos === "before" ? "is-drop-before" : "",
        dragOverPos === "after" ? "is-drop-after" : "",
      ].filter(Boolean).join(" ")}
    >
      <div className="todo-row__main">
        {canDrag && !mobile ? (
          <span className="todo-row__grip" aria-hidden="true" title="拖动调整顺序">
            <GripVertical size={13} />
          </span>
        ) : null}

        <button
          type="button"
          className={`todo-check ${todo.completed ? "is-checked" : ""}`}
          aria-label={todo.completed ? `取消完成 ${todo.title}` : `完成 ${todo.title}`}
          aria-pressed={todo.completed}
          onClick={() => void onToggleComplete(todo)}
        >
          {todo.completed ? <Check size={12} strokeWidth={2.5} /> : null}
        </button>

        <div className="todo-row__body">
          <div className="todo-row__headline">
            {todo.pinned && !todo.completed ? (
              <span className="todo-row__pin-mark" title="已置顶" aria-label="已置顶">
                <Pin size={11} />
              </span>
            ) : null}

            {editingTitle ? (
              <>
                <div
                  className="todo-row__title-edit"
                  data-pop-group={`todo-row-mention-${todo.id}`}
                  onClick={() => {
                    const el = titleFieldRef.current;
                    if (el) syncRowMention(titleDraftRef.current, caretOffset(el));
                  }}
                >
                  <TitleField
                    elementRef={(el) => { titleFieldRef.current = el; }}
                    className="todo-row__title-input"
                    label="编辑待办标题"
                    placeholder="待办内容…"
                    content={titleDraft}
                    focusOnMount="end"
                    onChange={(next) => {
                      titleDraftRef.current = next;
                      setTitleDraft(next);
                      const el = titleFieldRef.current;
                      syncRowMention(next, el ? caretOffset(el) : inlinePlainText(next).length);
                    }}
                    onPasteFirst={handleRowTitlePasteFirst}
                    onOpenPage={(href) => onOpenPageId(href.slice(1))}
                    onBlur={commitTitle}
                    onKeyDown={(event) => {
                      if (imeComposing(event)) return;
                      if (rowMention && rowMentionItems.length > 0) {
                        if (event.key === "ArrowDown") {
                          event.preventDefault();
                          setRowMentionIndex((cur) => (cur + 1) % rowMentionItems.length);
                          return;
                        }
                        if (event.key === "ArrowUp") {
                          event.preventDefault();
                          setRowMentionIndex((cur) => (cur - 1 + rowMentionItems.length) % rowMentionItems.length);
                          return;
                        }
                        if (event.key === "Enter" || event.key === "Tab") {
                          event.preventDefault();
                          const chosen = rowMentionItems[((rowMentionIndex % rowMentionItems.length) + rowMentionItems.length) % rowMentionItems.length];
                          if (chosen) void selectRowMentionEntry(chosen);
                          return;
                        }
                        if (event.key === "Escape") {
                          event.preventDefault();
                          setRowMentionDismissedAt(rowMention.start);
                          setRowMention(null);
                          return;
                        }
                      }
                      if (event.key === "Enter") {
                        event.preventDefault();
                        commitTitle();
                      } else if (event.key === "Escape") {
                        event.preventDefault();
                        setTitleDraft(serverTitleRuns);
                        onStartEditTitle(null);
                      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                        requestAnimationFrame(() => {
                          const el = titleFieldRef.current;
                          if (el) syncRowMention(titleDraftRef.current, caretOffset(el));
                        });
                      }
                    }}
                  />
                </div>
                <InlineMentionPopover
                  open={Boolean(rowMention && rowMentionAnchor)}
                  anchor={rowMentionAnchor}
                  popGroup={`todo-row-mention-${todo.id}`}
                  items={rowMentionItems}
                  selectedIds={todo.linkedPageIds}
                  activeSpaceId={activeSpaceId}
                  activeIndex={rowMentionIndex}
                  onHoverIndex={setRowMentionIndex}
                  onSelectEntry={(entry) => void selectRowMentionEntry(entry)}
                  onClose={() => {
                    if (rowMention) setRowMentionDismissedAt(rowMention.start);
                    setRowMention(null);
                  }}
                />
              </>
            ) : (
              <span
                className="todo-row__title"
                title="点击编辑标题（支持链接，可输入 @ 关联页面）"
                onClick={(event) => {
                  const href = linkedWordsAt(event.target);
                  if (href) {
                    event.stopPropagation();
                    followHref(href, event.metaKey || event.ctrlKey, (internal) => onOpenPageId(internal.slice(1)));
                    return;
                  }
                  onStartEditTitle(todo.id);
                }}
              >
                <NameWords content={serverTitleRuns} />
              </span>
            )}

            {!expanded && (hasNonAttachmentNote || todo.attachments.length > 0) ? (
              <span className="todo-row__indicators">
                {hasNonAttachmentNote ? (
                  <button
                    type="button"
                    className="todo-row__indicator"
                    title={todo.note}
                    aria-label="展开查看备注"
                    onClick={() => onToggleExpand(todo.id)}
                  >
                    <StickyNote size={12} />
                  </button>
                ) : null}
                {imageCount > 0 ? (
                  <button
                    type="button"
                    className="todo-row__indicator"
                    title={`包含 ${imageCount} 张图片，点击展开查看`}
                    aria-label={`包含 ${imageCount} 张图片`}
                    onClick={() => onToggleExpand(todo.id)}
                  >
                    <ImageIcon size={12} />
                    <span>{imageCount}</span>
                  </button>
                ) : null}
                {fileCount > 0 ? (
                  <button
                    type="button"
                    className="todo-row__indicator"
                    title={`包含 ${fileCount} 个附件，点击展开查看`}
                    aria-label={`包含 ${fileCount} 个附件`}
                    onClick={() => onToggleExpand(todo.id)}
                  >
                    <Paperclip size={11.5} />
                    <span>{fileCount}</span>
                  </button>
                ) : null}
              </span>
            ) : null}

            {todo.linkedPages.length > 0 ? (
              <span className="todo-row__chips">
                {todo.linkedPages.map((ref) => {
                  const degraded = ref.status === "deleted";
                  const trashed = ref.status === "trashed";
                  return (
                    <span
                      key={ref.pageId}
                      className={`todo-chip ${degraded ? "todo-chip--deleted" : ""} ${trashed ? "todo-chip--trashed" : ""}`}
                    >
                      <button
                        type="button"
                        className="todo-chip__open"
                        disabled={degraded}
                        title={
                          degraded
                            ? "原页面已永久删除"
                            : trashed
                              ? `${ref.title}（位于回收站，点击侧栏预览）`
                              : `侧栏打开 ${ref.title}`
                        }
                        onClick={() => onOpenPage(ref)}
                      >
                        <span className="todo-chip__at">@</span>
                        <span className="todo-chip__label">{ref.title}</span>
                        {trashed ? <span className="todo-chip__tag">回收站</span> : null}
                      </button>
                      <button
                        type="button"
                        className="todo-chip__remove"
                        aria-label={`取消关联 ${ref.title}`}
                        title="取消关联此页面"
                        onClick={() => void onUnlinkPage(todo, ref.pageId)}
                      >
                        <X size={10} />
                      </button>
                    </span>
                  );
                })}
              </span>
            ) : null}
          </div>
        </div>

        <div className="todo-row__trail">
          {todo.completed ? (
            <button
              type="button"
              className="todo-row__time is-editable"
              data-pop-group={`todo-time-${todo.id}`}
              title={`${timeTooltip} · 点击补录时间`}
              onClick={(event) => onOpenTimePopover(todo, rectOf(event.currentTarget))}
            >
              {timeLabel}
            </button>
          ) : (
            <span className="todo-row__time" title={timeTooltip}>
              {timeLabel}
            </span>
          )}

          <div className={`todo-row__actions ${expanded || linkPickerActive || colorPickerActive || mobile ? "is-visible" : ""}`}>
            <button
              type="button"
              className={`icon-btn icon-btn--sm ${colorPickerActive ? "is-active" : ""}`}
              data-pop-group={`todo-color-${todo.id}`}
              aria-label={`设置颜色 ${todo.title}`}
              title={todo.color ? `颜色：${todoColorDisplayName(todo.color, colorLabels)}` : "设置背景色"}
              onClick={(event) => onOpenColorPicker(todo.id, rectOf(event.currentTarget))}
            >
              <Palette size={13} />
            </button>
            <button
              type="button"
              className={`icon-btn icon-btn--sm ${linkPickerActive ? "is-active" : ""}`}
              data-pop-group={`todo-link-${todo.id}`}
              aria-label={`关联页面 ${todo.title}`}
              title="关联或取消关联页面"
              onClick={(event) => onOpenLinkPicker(todo.id, rectOf(event.currentTarget))}
            >
              <AtSign size={13} />
            </button>
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              aria-label={expanded ? `收起备注 ${todo.title}` : `展开备注 ${todo.title}`}
              title={expanded ? "收起详情" : "编辑备注与附件"}
              onClick={() => onToggleExpand(todo.id)}
            >
              <StickyNote size={13} />
            </button>
            {!todo.completed ? (
              <button
                type="button"
                className={`icon-btn icon-btn--sm ${todo.pinned ? "is-active" : ""}`}
                aria-label={todo.pinned ? `取消置顶 ${todo.title}` : `置顶 ${todo.title}`}
                aria-pressed={todo.pinned}
                title={todo.pinned ? "取消置顶" : "置顶待办"}
                onClick={() => void onTogglePin(todo)}
              >
                <Pin size={13} />
              </button>
            ) : (
              <button
                type="button"
                className="icon-btn icon-btn--sm"
                data-pop-group={`todo-time-${todo.id}`}
                aria-label={`补录完成时间 ${todo.title}`}
                title="补录或调整完成时间"
                onClick={(event) => onOpenTimePopover(todo, rectOf(event.currentTarget))}
              >
                <Clock size={13} />
              </button>
            )}
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              aria-label={`编辑标题 ${todo.title}`}
              title="编辑标题"
              onClick={() => onStartEditTitle(todo.id)}
            >
              <Pencil size={13} />
            </button>
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              aria-label={`删除待办 ${todo.title}`}
              title="移入回收站"
              onClick={() => void onTrash(todo)}
            >
              <Trash2 size={13} />
            </button>
          </div>
        </div>
      </div>

      {expanded ? (
        <TodoRowDrawer
          todo={todo}
          handleRef={drawerHandleRef}
          onSaveDetail={onSaveDetail}
          onAttachFilesToTodo={onAttachFilesToTodo}
          onOpenPageId={onOpenPageId}
          onOpenLinkPicker={onOpenLinkPicker}
          onCreateLinkedPage={onCreateLinkedPage}
        />
      ) : null}
    </div>
  );
}
