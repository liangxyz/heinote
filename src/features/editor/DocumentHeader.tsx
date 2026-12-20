import { ArrowUpRight, ImageIcon, ListTodo, RefreshCw, Smile, X } from "lucide-react";
import { useEffect, useMemo, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { flushSync } from "react-dom";
import type { Rendered } from "../../core/block-layout";
import { pageFirstLine, pageName } from "../../core/block-tree";
import { titleFields } from "../../core/title";
import { formatTodoCompletedSpan, formatTodoCreated } from "../../core/todos";
import type { InlineContent, NotePage } from "../../core/types";
import { titleField } from "../../collaboration/protocol";
import { rectOf } from "../../hooks/useAnchoredPosition";
import { listTodos, type TodoDto } from "../todos/todo-api";
import { CoverImage } from "./CoverImage";
import { IconImage } from "./PageIcon";
import { TitleField } from "./TitleField";
import { PageIcon, pageGlyph } from "./block-registry";
import type { PickerOpen } from "./document-types";
import type { DescribeMention } from "../../core/inline-content";
import { backlinksTo, linkedPageId } from "./mentions";
import { randomCoverId, randomEmoji, type PageCover, type PageIcon as PageIconDecoration } from "./page-decoration";
import { caretOnLastLine, editableWithin, focusRange } from "./selection";

interface DocumentHeaderProps {
  page: NotePage;
  pages: Record<string, NotePage>;
  pagesRef: RefObject<Record<string, NotePage>>;
  rows: readonly Rendered[];
  readOnly: boolean;
  historical: boolean;
  mobile: boolean;
  mobileBrowseEnabled: boolean;
  editingMode: "block" | "title" | null;
  shareToken: string | undefined;
  todoRefreshNonce: number;
  activeSpace: { knowledgeBase?: unknown } | null | undefined;
  cover: PageCover | null;
  icon: PageIconDecoration | null;
  titleContent: InlineContent;
  titleRef: RefObject<HTMLElement | null>;
  blocksRef: RefObject<HTMLDivElement | null>;
  describeMention: DescribeMention;
  nextEditable(blockId: string, direction: -1 | 1): HTMLElement | null;
  updatePage(pageId: string, patch: Partial<NotePage>): void;
  checkpointPage(pageId: string, summary: string): void;
  followLink(pageId: string, full?: boolean | "split-right"): void;
  switchSpace(spaceId: string): void;
  setPreference(key: "sidebar_view", value: "todos"): void;
  closePeek(): void;
  openTodo(todoId: string, completed?: boolean): void;
  setPicker: Dispatch<SetStateAction<PickerOpen | null>>;
  setFocusedBlockId: Dispatch<SetStateAction<string | null>>;
  setEditingMode: Dispatch<SetStateAction<"block" | "title" | null>>;
}

export function DocumentCover({
  page,
  cover,
  readOnly,
  updatePage,
  setPicker,
}: Pick<DocumentHeaderProps, "page" | "cover" | "readOnly" | "updatePage" | "setPicker">) {
  if (!cover) return null;
  return (
    <div
      className={`doc__cover ${cover.kind === "image" ? "doc__cover--image" : ""}`}
      style={cover.kind === "gradient" ? { background: cover.background } : undefined}
    >
      {cover.kind === "image" ? <CoverImage file={cover.file} className="doc__cover-image" /> : null}
      {readOnly ? null : (
        <div className="doc__cover-actions">
          <button type="button" className="btn" onClick={(event) => setPicker({ kind: "cover", anchor: rectOf(event.currentTarget) })}>
            Change cover
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => updatePage(page.id, { cover: randomCoverId(cover.kind === "gradient" ? cover.id : undefined), cover_image: undefined })}
          >
            <RefreshCw size={13} />Shuffle
          </button>
          <button type="button" className="btn" aria-label="Remove cover" onClick={() => updatePage(page.id, { cover: undefined, cover_image: undefined })}>
            <X size={14} />
          </button>
        </div>
      )}
    </div>
  );
}

export function DocumentHeader({
  page,
  pages,
  pagesRef,
  rows,
  readOnly,
  historical,
  mobile,
  mobileBrowseEnabled,
  editingMode,
  shareToken,
  todoRefreshNonce,
  activeSpace,
  cover,
  icon,
  titleContent,
  titleRef,
  blocksRef,
  describeMention,
  nextEditable,
  updatePage,
  checkpointPage,
  followLink,
  switchSpace,
  setPreference,
  closePeek,
  openTodo,
  setPicker,
  setFocusedBlockId,
  setEditingMode,
}: DocumentHeaderProps) {
  const [backlinksOpen, setBacklinksOpen] = useState(false);
  const backlinks = useMemo(() => backlinksTo(pages, page), [page, pages]);
  const [todoBacklinks, setTodoBacklinks] = useState<TodoDto[]>([]);

  useEffect(() => {
    setBacklinksOpen(false);
  }, [page.id]);

  useEffect(() => {
    if (shareToken || page.kind === "memo" || page.kind === "todo") {
      setTodoBacklinks([]);
      return;
    }
    const controller = new AbortController();
    void listTodos({ pageId: page.id, status: "all", limit: 50, signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) setTodoBacklinks(res.todos);
      })
      .catch(() => {
        if (!controller.signal.aborted) setTodoBacklinks([]);
      });
    return () => controller.abort();
  }, [page.id, page.kind, shareToken, todoRefreshNonce]);

  return (
    <div className="doc__head">
      {readOnly ? null : (
        <div className="doc__decorate">
          {icon ? null : (
            <button type="button" className="btn" onClick={() => updatePage(page.id, { icon: randomEmoji() })}>
              <Smile size={15} />Add icon
            </button>
          )}
          {cover ? null : (
            <button type="button" className="btn" onClick={() => updatePage(page.id, { cover: randomCoverId(), cover_image: undefined })}>
              <ImageIcon size={15} />Add cover
            </button>
          )}
        </div>
      )}

      {icon ? (
        <button
          type="button"
          className="doc__icon"
          aria-label="Change page icon"
          disabled={readOnly}
          onClick={(event) => setPicker({ kind: "icon", pageId: page.id, anchor: rectOf(event.currentTarget) })}
        >
          {icon.kind === "image" ? <IconImage file={icon.file} size={72} className="doc__icon-img" fallback={<PageIcon size={72} />} /> : icon.emoji}
        </button>
      ) : null}

      <TitleField
        elementRef={(element) => { titleRef.current = element; }}
        className="doc__title"
        label="Page title"
        historyField="title"
        blockId={page.id}
        collaboration={historical || shareToken ? undefined : { pageId: page.id, key: titleField(page.id) }}
        content={titleContent}
        readOnly={readOnly}
        placeholder={pageFirstLine(page, describeMention) || "Untitled"}
        onChange={(next) => updatePage(page.id, titleFields(next))}
        onFocus={() => {
          if (!mobile || readOnly) return;
          setFocusedBlockId(null);
          setEditingMode("title");
        }}
        onBlur={() => checkpointPage(page.id, "Renamed page")}
        onOpenPage={(href, full) => {
          const target = linkedPageId(href, pagesRef.current);
          if (target) followLink(target, full);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== "ArrowDown") return;
          if (event.key === "ArrowDown" && !caretOnLastLine(event.currentTarget)) return;
          event.preventDefault();
          const first = rows[0] ? editableWithin(blocksRef.current, rows[0].block.id) ?? nextEditable(rows[0].block.id, 1) : null;
          if (first) {
            const firstId = first.closest<HTMLElement>("[data-block-id]")?.dataset.blockId ?? null;
            if (mobileBrowseEnabled && editingMode !== "block" && firstId) {
              flushSync(() => {
                setFocusedBlockId(firstId);
                setEditingMode("block");
              });
            }
            focusRange(first, 0);
          }
        }}
      />

      {(backlinks.length || todoBacklinks.length) ? (
        <div className="doc__backlinks">
          <button
            type="button"
            className="doc__backlinks-toggle"
            aria-expanded={backlinksOpen}
            onClick={() => setBacklinksOpen((open) => !open)}
          >
            <ArrowUpRight size={15} />
            {backlinks.length + todoBacklinks.length} backlink{backlinks.length + todoBacklinks.length === 1 ? "" : "s"}
          </button>
          {backlinksOpen ? (
            <ul className="doc__backlinks-list">
              {backlinks.map((source) => (
                <li key={source.id}>
                  <button type="button" className="doc__backlink" onClick={(event) => followLink(source.id, event.altKey ? "split-right" : (event.metaKey || event.ctrlKey))}>
                    <span className="doc__backlink-icon">{pageGlyph(source, 15)}</span>
                    <span className="doc__backlink-title">{pageName(source, describeMention)}</span>
                  </button>
                </li>
              ))}
              {todoBacklinks.map((todo) => {
                const timeMeta = todo.completed && todo.completedAt
                  ? formatTodoCompletedSpan(todo.createdAt, todo.completedAt)
                  : formatTodoCreated(todo.createdAt);
                return (
                  <li key={`todo:${todo.id}`}>
                    <button
                      type="button"
                      className="doc__backlink"
                      onClick={() => {
                        if (activeSpace?.knowledgeBase) switchSpace("personal");
                        setPreference("sidebar_view", "todos");
                        closePeek();
                        openTodo(todo.id, todo.completed);
                      }}
                    >
                      <span className="doc__backlink-icon"><ListTodo size={15} /></span>
                      <span className="doc__backlink-title">
                        {todo.completed ? "已完成" : "待办"} · {todo.title}
                      </span>
                      <span className="doc__backlink-meta">{timeMeta}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
