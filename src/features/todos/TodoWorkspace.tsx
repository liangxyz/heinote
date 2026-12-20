import { Calendar, ChevronDown, ChevronRight, Copy, ListTodo } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useUi } from "../../app/ui-context";
import { useWorkspace } from "../../app/workspace-context";
import { useWorkspaceState } from "../../app/workspace-store";
import { copyText } from "../../core/clipboard";
import { inTrash } from "../../core/page-tree";
import {
  formatTodoDayFull,
  formatTodoDayLabel,
  formatTodosDayMarkdown,
  localDateKey,
  normalizeLinkedPageIds,
} from "../../core/todos";
import type { BlockTree, ColorName, InlineContent, StoredFile } from "../../core/types";
import type { AnchorRect } from "../../hooks/useAnchoredPosition";
import { useFold } from "../../hooks/useFold";
import { refuseFiles } from "../editor/file-store";
import {
  listTodos,
  restoreTodo,
  trashTodo,
  updateTodo,
  updateTodoColorLabels,
  uploadTodoFile,
  type TodoCounts,
  type TodoDaySummary,
  type TodoDto,
} from "./todo-api";
import { appendFilesToTodoTree, useTodoPageOptions } from "./todo-helpers";
import { TodoComposer } from "./TodoComposer";
import { TodoFilterPills, TodoMobileNavSheet } from "./TodoFilterBar";
import { PagePickerPopover, TimeBackfillPopover, TodoColorPopover } from "./TodoPopovers";
import { TodoRow } from "./TodoRow";
import "./todos.css";

export function TodoWorkspace() {
  const mobile = useFold();
  const { createPage, updatePage, saveNow, spaces, activeSpaceId, setPreference } = useWorkspace();
  const pages = useWorkspaceState((s) => s.pages);
  const {
    todoNav,
    setTodoNav,
    todoTarget,
    todoRefreshNonce,
    bumpTodoRefresh,
    todoFocusNonce,
    openPeek,
    toast,
  } = useUi();

  const [loading, setLoading] = useState(true);
  const [todos, setTodos] = useState<TodoDto[]>([]);
  const [counts, setCounts] = useState<TodoCounts>({ active: 0, completed: 0, trashed: 0 });
  const [days, setDays] = useState<TodoDaySummary[]>([]);
  const [colorLabels, setColorLabels] = useState<Partial<Record<ColorName, string>>>({});
  const [colorFilter, setColorFilter] = useState<"all" | "none" | ColorName>("all");
  const [draftColor, setDraftColor] = useState<ColorName | null>(null);

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editingTitleId, setEditingTitleId] = useState<string | null>(null);
  const [todayDoneOpen, setTodayDoneOpen] = useState(false);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [closeComposerPopoversNonce, setCloseComposerPopoversNonce] = useState(0);

  const [rowPicker, setRowPicker] = useState<{ todoId: string; anchor: AnchorRect } | null>(null);
  const [rowColorPicker, setRowColorPicker] = useState<{ todoId: string; anchor: AnchorRect } | null>(null);
  const [timeTarget, setTimeTarget] = useState<{ todo: TodoDto; anchor: AnchorRect } | null>(null);
  const draggingIdRef = useRef<string | null>(null);

  const pageOptions = useTodoPageOptions(pages, spaces, activeSpaceId);
  const tzOffset = new Date().getTimezoneOffset();
  const todayKey = localDateKey(new Date().toISOString(), tzOffset);

  const loadData = useCallback(async (signal?: AbortSignal) => {
    try {
      const res =
        todoNav.kind === "active"
          ? await listTodos({ status: "all", limit: 200, ...(signal ? { signal } : {}) })
          : todoNav.kind === "all-done"
            ? await listTodos({ status: "completed", limit: 200, ...(signal ? { signal } : {}) })
            : await listTodos({ status: "completed", date: todoNav.date, limit: 200, ...(signal ? { signal } : {}) });
      if (signal?.aborted) return;
      setTodos(res.todos);
      setCounts(res.counts);
      setDays(res.days);
      setColorLabels(res.colorLabels ?? {});
    } catch {
      /* Preserve visible list if fetch fails transiently. */
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [todoNav]);

  useEffect(() => {
    const controller = new AbortController();
    void loadData(controller.signal);
    return () => controller.abort();
  }, [loadData, todoRefreshNonce]);

  const lastTodoFocusNonceRef = useRef(0);
  useEffect(() => {
    if (!todoFocusNonce || todoFocusNonce === lastTodoFocusNonceRef.current) return;
    lastTodoFocusNonceRef.current = todoFocusNonce;
    setTodoNav({ kind: "active" });
  }, [setTodoNav, todoFocusNonce]);

  useEffect(() => {
    if (!todoTarget) return;
    if (todoTarget.completed && todoNav.kind === "active") {
      const target = todos.find((item) => item.id === todoTarget.id);
      if (target?.completed && target.completedAt && localDateKey(target.completedAt, tzOffset) === todayKey) {
        setTodayDoneOpen(true);
      } else if (!target) {
        setTodoNav({ kind: "all-done" });
        return;
      }
    } else if (!todoTarget.completed && todoNav.kind !== "active") {
      setTodoNav({ kind: "active" });
      return;
    } else if (!todoTarget.completed && todoNav.kind === "active" && colorFilter !== "all") {
      const target = todos.find((item) => item.id === todoTarget.id);
      if (target && (colorFilter === "none" ? target.color !== null : target.color !== colorFilter)) {
        setColorFilter("all");
        return;
      }
    }

    setHighlightId(todoTarget.id);
    const frame = requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>(`[data-todo-id="${todoTarget.id}"]`);
      el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
    const timer = window.setTimeout(() => setHighlightId((cur) => (cur === todoTarget.id ? null : cur)), 2200);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [colorFilter, setTodoNav, todayKey, todoNav.kind, todoTarget, todos, tzOffset]);

  const activeTodos = useMemo(() => todos.filter((t) => !t.completed), [todos]);
  const activeColorCounts = useMemo(() => {
    const byColor: Record<ColorName, number> = {
      gray: 0,
      brown: 0,
      orange: 0,
      yellow: 0,
      green: 0,
      blue: 0,
      purple: 0,
      pink: 0,
      red: 0,
    };
    let none = 0;
    let colored = 0;
    for (const item of activeTodos) {
      if (item.color) {
        byColor[item.color] += 1;
        colored += 1;
      } else {
        none += 1;
      }
    }
    return { byColor, none, colored };
  }, [activeTodos]);

  useEffect(() => {
    if (colorFilter === "all") return;
    const count = colorFilter === "none" ? activeColorCounts.none : activeColorCounts.byColor[colorFilter];
    if (!count) {
      setColorFilter("all");
      setDraftColor((cur) => (cur === colorFilter ? null : cur));
    }
  }, [activeColorCounts, colorFilter]);

  const visibleActiveTodos = useMemo(() => {
    if (colorFilter === "all") return activeTodos;
    if (colorFilter === "none") return activeTodos.filter((item) => !item.color);
    return activeTodos.filter((item) => item.color === colorFilter);
  }, [activeTodos, colorFilter]);

  const todayDoneTodos = useMemo(
    () => todos.filter((t) => t.completed && t.completedAt && localDateKey(t.completedAt, tzOffset) === todayKey),
    [todayKey, todos, tzOffset],
  );

  const groupedDoneTodos = useMemo(() => {
    const groups: Array<{ date: string; label: string; items: TodoDto[] }> = [];
    const byDate = new Map<string, TodoDto[]>();
    for (const item of todos) {
      if (!item.completed || !item.completedAt) continue;
      const key = localDateKey(item.completedAt, tzOffset) || "未知日期";
      const list = byDate.get(key) ?? [];
      list.push(item);
      byDate.set(key, list);
    }
    const keys = [...byDate.keys()].sort((a, b) => b.localeCompare(a));
    for (const key of keys) {
      groups.push({ date: key, label: formatTodoDayFull(key), items: byDate.get(key)! });
    }
    return groups;
  }, [todos, tzOffset]);

  const createDocumentAndSave = useCallback(async (title: string): Promise<string | null> => {
    const newId = createPage(null, "document", { select: false, title });
    if (!newId) return null;
    updatePage(newId, { title });
    await saveNow();
    return newId;
  }, [createPage, saveNow, updatePage]);

  const handleLinkPageToTodo = useCallback(async (todo: TodoDto, pageId: string) => {
    const nextIds = normalizeLinkedPageIds([...todo.linkedPageIds, pageId]);
    if (nextIds.length === todo.linkedPageIds.length) return;
    try {
      const updated = await updateTodo(todo.id, { linkedPageIds: nextIds });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "关联页面失败", "error");
    }
  }, [bumpTodoRefresh, toast]);

  const handleCreateLinkedPageForTodo = useCallback(async (todo: TodoDto, customTitle?: string, shouldOpenPeek = true) => {
    const title = (customTitle ?? todo.title).trim() || "Untitled";
    try {
      const newId = await createDocumentAndSave(title);
      if (!newId) {
        toast("无法新建关联页面", "error");
        return;
      }
      const nextIds = normalizeLinkedPageIds([...todo.linkedPageIds, newId]);
      const updated = await updateTodo(todo.id, { linkedPageIds: nextIds });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
      if (shouldOpenPeek) openPeek(newId);
    } catch (error) {
      toast(error instanceof Error ? error.message : "新建关联页面失败", "error");
    }
  }, [bumpTodoRefresh, createDocumentAndSave, openPeek, toast]);

  const handleToggleComplete = async (todo: TodoDto) => {
    const wasCompleted = todo.completed;
    const prevCompletedAt = todo.completedAt;
    try {
      const updated = await updateTodo(todo.id, wasCompleted ? { completed: false, completedAt: null } : { completed: true });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
      toast(wasCompleted ? "已撤回为未完成" : "已完成，已归档至完成日志", "success", {
        action: {
          label: "撤销",
          onClick: () => {
            void updateTodo(todo.id, wasCompleted ? { completed: true, completedAt: prevCompletedAt } : { completed: false, completedAt: null })
              .then((reverted) => {
                setTodos((cur) => cur.map((item) => (item.id === todo.id ? reverted : item)));
                bumpTodoRefresh();
              })
              .catch(() => undefined);
          },
        },
      });
    } catch (error) {
      toast(error instanceof Error ? error.message : "更新状态失败", "error");
    }
  };

  const handleSaveTitle = async (todo: TodoDto, nextTitleContent: InlineContent) => {
    try {
      const updated = await updateTodo(todo.id, { titleContent: nextTitleContent });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "保存标题失败", "error");
    }
  };

  const handleSaveDetail = useCallback(async (todo: TodoDto, nextTree: BlockTree) => {
    try {
      const updated = await updateTodo(todo.id, { blockTree: nextTree });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "保存备注失败", "error");
    }
  }, [bumpTodoRefresh, toast]);

  const handleAttachFilesToTodo = useCallback(async (todo: TodoDto, files: File[], baseTree?: BlockTree) => {
    if (!files.length) return;
    const refusal = refuseFiles(files);
    if (refusal) {
      toast(refusal, "error");
      return;
    }
    try {
      const uploaded: StoredFile[] = [];
      for (const file of files) {
        uploaded.push(await uploadTodoFile(file));
      }
      const nextTree = appendFilesToTodoTree(baseTree ?? todo.blockTree, uploaded);
      const updated = await updateTodo(todo.id, { blockTree: nextTree });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "上传附件失败", "error");
    }
  }, [bumpTodoRefresh, toast]);

  const handleTogglePin = async (todo: TodoDto) => {
    try {
      const updated = await updateTodo(todo.id, { pinned: !todo.pinned });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "置顶操作失败", "error");
    }
  };

  const handleSetTodoColor = async (todo: TodoDto, nextColor: ColorName | null) => {
    try {
      const updated = await updateTodo(todo.id, { color: nextColor });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "设置颜色失败", "error");
    }
  };

  const handleSaveColorLabel = async (color: ColorName, rawLabel: string) => {
    const trimmed = rawLabel.trim();
    const prev = colorLabels;
    const optimistic = { ...prev };
    if (trimmed) optimistic[color] = trimmed;
    else delete optimistic[color];
    setColorLabels(optimistic);
    try {
      const res = await updateTodoColorLabels({ [color]: trimmed || null });
      setColorLabels(res.colorLabels ?? {});
    } catch (error) {
      setColorLabels(prev);
      toast(error instanceof Error ? error.message : "更新颜色名称失败", "error");
    }
  };

  const handleToggleColorFilter = (target: "all" | "none" | ColorName) => {
    const nextFilter = colorFilter === target ? "all" : target;
    setColorFilter(nextFilter);
    setDraftColor(nextFilter !== "all" && nextFilter !== "none" ? nextFilter : null);
    setRowColorPicker(null);
    setCloseComposerPopoversNonce((n) => n + 1);
  };

  const handleUnlinkPage = async (todo: TodoDto, pageId: string) => {
    try {
      const updated = await updateTodo(todo.id, {
        linkedPageIds: todo.linkedPageIds.filter((id) => id !== pageId),
      });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "取消关联失败", "error");
    }
  };

  const handleTrash = async (todo: TodoDto) => {
    try {
      await trashTodo(todo.id);
      setTodos((cur) => cur.filter((item) => item.id !== todo.id));
      bumpTodoRefresh();
      toast("已移入回收站", "success", {
        action: {
          label: "撤销",
          onClick: () => {
            void restoreTodo(todo.id)
              .then(() => {
                bumpTodoRefresh();
              })
              .catch(() => undefined);
          },
        },
      });
    } catch (error) {
      toast(error instanceof Error ? error.message : "删除待办失败", "error");
    }
  };

  const handleSaveBackfill = async (todoId: string, completedAtIso: string) => {
    try {
      const updated = await updateTodo(todoId, { completed: true, completedAt: completedAtIso });
      setTodos((cur) => cur.map((item) => (item.id === todoId ? updated : item)));
      bumpTodoRefresh();
      toast("已更新完成时间", "success");
    } catch (error) {
      toast(error instanceof Error ? error.message : "更新时间失败", "error");
    }
  };

  const handleUncompleteFromPopover = async (todoId: string) => {
    try {
      const updated = await updateTodo(todoId, { completed: false, completedAt: null });
      setTodos((cur) => cur.map((item) => (item.id === todoId ? updated : item)));
      bumpTodoRefresh();
      toast("已移回待办清单", "success");
    } catch (error) {
      toast(error instanceof Error ? error.message : "操作失败", "error");
    }
  };

  const handleDropOnRow = async (targetTodoId: string, position: "before" | "after") => {
    const draggedId = draggingIdRef.current;
    draggingIdRef.current = null;
    if (!draggedId || draggedId === targetTodoId) return;
    const dragged = activeTodos.find((t) => t.id === draggedId);
    const target = activeTodos.find((t) => t.id === targetTodoId);
    if (!dragged || !target || dragged.pinned !== target.pinned) return;

    const sameGroup = activeTodos.filter((t) => t.pinned === dragged.pinned && t.id !== dragged.id);
    const targetIdx = sameGroup.findIndex((t) => t.id === target.id);
    if (targetIdx < 0) return;
    const insertIdx = position === "before" ? targetIdx : targetIdx + 1;
    const prev = insertIdx > 0 ? sameGroup[insertIdx - 1] : null;
    const next = insertIdx < sameGroup.length ? sameGroup[insertIdx] : null;
    let nextOrder: number;
    if (prev && next) nextOrder = (prev.order + next.order) / 2;
    else if (prev) nextOrder = prev.order + 1024;
    else if (next) nextOrder = next.order - 1024;
    else nextOrder = 0;

    try {
      const updated = await updateTodo(dragged.id, { order: nextOrder });
      setTodos((cur) => cur.map((item) => (item.id === dragged.id ? updated : item)));
      bumpTodoRefresh();
    } catch {
      /* Preserve server state on order error. */
    }
  };

  const handleCopyDayMarkdown = async () => {
    if (todoNav.kind !== "day") return;
    const md = formatTodosDayMarkdown(
      todoNav.date,
      todos.map((item) => ({
        title: item.title,
        titleContent: item.titleContent,
        createdAt: item.createdAt,
        completedAt: item.completedAt ?? item.createdAt,
        linkedPages: item.linkedPages,
        note: item.note,
        noteMarkdown: item.noteMarkdown,
      })),
      new Date(),
      tzOffset,
    );
    try {
      await copyText(md);
      toast("已复制日报 Markdown", "success");
    } catch {
      toast("复制失败，请手动选中复制", "error");
    }
  };

  const pickerRowTodo = rowPicker ? todos.find((item) => item.id === rowPicker.todoId) ?? null : null;
  const colorPickerRowTodo = rowColorPicker ? todos.find((item) => item.id === rowColorPicker.todoId) ?? null : null;

  const mobileHeading =
    todoNav.kind === "active"
      ? `待办 (${counts.active})`
      : todoNav.kind === "all-done"
        ? `全部已完成 (${counts.completed})`
        : formatTodoDayLabel(todoNav.date);

  const renderRow = (todo: TodoDto, canDrag: boolean) => (
    <TodoRow
      key={todo.id}
      todo={todo}
      pages={pages}
      mobile={mobile}
      expanded={expandedId === todo.id}
      editingTitle={editingTitleId === todo.id}
      isTarget={highlightId === todo.id}
      canDrag={canDrag}
      linkPickerActive={rowPicker?.todoId === todo.id}
      colorPickerActive={rowColorPicker?.todoId === todo.id}
      colorLabels={colorLabels}
      onToggleExpand={(id) => setExpandedId((cur) => (cur === id ? null : id))}
      onExpandRow={(id) => setExpandedId(id)}
      onStartEditTitle={setEditingTitleId}
      onSaveTitle={handleSaveTitle}
      onSaveDetail={handleSaveDetail}
      onAttachFilesToTodo={handleAttachFilesToTodo}
      onToggleComplete={handleToggleComplete}
      onTogglePin={handleTogglePin}
      onTrash={handleTrash}
      onUnlinkPage={handleUnlinkPage}
      onOpenPage={(ref) => {
        if (ref.status === "deleted") return;
        if (ref.status === "trashed") {
          setPreference("sidebar_view", "trash");
          toast("该页面位于回收站，已打开回收站", "info");
          return;
        }
        openPeek(ref.pageId);
      }}
      onOpenPageId={(pageId) => {
        if (!pageId || !pages[pageId]) return;
        if (inTrash(pages, pageId)) {
          setPreference("sidebar_view", "trash");
          toast("该页面位于回收站，已打开回收站", "info");
          return;
        }
        openPeek(pageId);
      }}
      onOpenLinkPicker={(todoId, anchor) => {
        setRowColorPicker(null);
        setCloseComposerPopoversNonce((n) => n + 1);
        setRowPicker({ todoId, anchor });
      }}
      onOpenColorPicker={(todoId, anchor) => {
        setRowPicker(null);
        setCloseComposerPopoversNonce((n) => n + 1);
        setRowColorPicker((cur) => (cur?.todoId === todoId ? null : { todoId, anchor }));
      }}
      onOpenTimePopover={(targetTodo, anchor) => setTimeTarget({ todo: targetTodo, anchor })}
      onCreateLinkedPage={(targetTodo) => handleCreateLinkedPageForTodo(targetTodo)}
      onDragStartRow={(id) => { draggingIdRef.current = id; }}
      onDropOnRow={(targetId, pos) => void handleDropOnRow(targetId, pos)}
      pageOptions={pageOptions}
      activeSpaceId={activeSpaceId}
      onLinkPageFromInline={handleLinkPageToTodo}
      onCreateAndLinkFromInline={(targetTodo, title) => handleCreateLinkedPageForTodo(targetTodo, title, false)}
    />
  );

  const filterPills = (
    <TodoFilterPills
      colorFilter={colorFilter}
      activeCount={activeTodos.length}
      activeColorCounts={activeColorCounts}
      colorLabels={colorLabels}
      onToggleFilter={handleToggleColorFilter}
    />
  );

  return (
    <main className="todo-ws" aria-label="极简待办">
      <div className="todo-ws__scroll">
        <div className="todo-ws__col">
          {mobile ? (
            <div className="todo-mobile-head">
              <span className="todo-mobile-head__title">
                <ListTodo size={16} aria-hidden="true" />
                <span>{mobileHeading}</span>
              </span>
              <button
                type="button"
                className="todo-mobile-head__btn"
                aria-label="切换完成日志"
                onClick={() => setMobileNavOpen(true)}
              >
                <Calendar size={14} aria-hidden="true" />
                <span>完成日志</span>
              </button>
            </div>
          ) : null}

          {todoNav.kind === "active" ? (
            <>
              <header className="todo-header">
                <div className="todo-header__copy">
                  <h1 className="todo-header__title">待办</h1>
                  <span className="todo-header__sub">
                    {colorFilter !== "all"
                      ? `筛选 ${visibleActiveTodos.length} / ${activeTodos.length} 项`
                      : activeTodos.length
                        ? `${activeTodos.length} 项待完成`
                        : "当前无未完成事项"}
                  </span>
                </div>
                {!mobile ? filterPills : null}
              </header>
              {mobile && activeColorCounts.colored > 0 ? (
                <div className="todo-mobile-filters">{filterPills}</div>
              ) : null}

              <TodoComposer
                active
                focusNonce={todoFocusNonce}
                closePopoversNonce={closeComposerPopoversNonce}
                draftColor={draftColor}
                colorFilter={colorFilter}
                colorLabels={colorLabels}
                pages={pages}
                pageOptions={pageOptions}
                activeSpaceId={activeSpaceId}
                onChangeDraftColor={setDraftColor}
                onSaveColorLabel={handleSaveColorLabel}
                onCreated={(created) => setTodos((current) => [created, ...current])}
                onCreateDocument={createDocumentAndSave}
                onOpenPeek={openPeek}
                onBeforeOpenPopover={() => {
                  setRowPicker(null);
                  setRowColorPicker(null);
                }}
                onBumpRefresh={bumpTodoRefresh}
                toast={toast}
              />

              {loading && !todos.length ? (
                <div className="todo-empty">加载中…</div>
              ) : visibleActiveTodos.length ? (
                <div className="todo-list" role="list" aria-label="进行中待办">
                  {visibleActiveTodos.map((todo) => renderRow(todo, true))}
                </div>
              ) : (
                <div className="todo-empty">
                  <p>{colorFilter === "all" ? "手头事项已全部清零。" : "当前颜色分类下没有待办。"}</p>
                </div>
              )}

              {todayDoneTodos.length > 0 ? (
                <section className="todo-today-done" aria-label="今日已完成">
                  <button
                    type="button"
                    className="todo-today-done__toggle"
                    aria-expanded={todayDoneOpen}
                    onClick={() => setTodayDoneOpen((cur) => !cur)}
                  >
                    {todayDoneOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    <span>今日已完成 ({todayDoneTodos.length})</span>
                  </button>
                  {todayDoneOpen ? (
                    <div className="todo-list todo-list--done" role="list">
                      {todayDoneTodos.map((todo) => renderRow(todo, false))}
                    </div>
                  ) : null}
                </section>
              ) : null}
            </>
          ) : todoNav.kind === "day" ? (
            <>
              <header className="todo-header">
                <div className="todo-header__copy">
                  <h1 className="todo-header__title">{formatTodoDayFull(todoNav.date)}</h1>
                  <span className="todo-header__sub">完成 {todos.length} 项</span>
                </div>
                <button
                  type="button"
                  className="btn btn--sm todo-header__action"
                  disabled={!todos.length}
                  onClick={() => void handleCopyDayMarkdown()}
                >
                  <Copy size={13} aria-hidden="true" />
                  <span>复制日报 Markdown</span>
                </button>
              </header>
              {todos.length ? (
                <div className="todo-list todo-list--done" role="list" aria-label="当日已完成待办">
                  {todos.map((todo) => renderRow(todo, false))}
                </div>
              ) : (
                <div className="todo-empty">这一天还没有完成记录。</div>
              )}
            </>
          ) : (
            <>
              <header className="todo-header">
                <div className="todo-header__copy">
                  <h1 className="todo-header__title">全部已完成</h1>
                  <span className="todo-header__sub">共 {counts.completed} 项</span>
                </div>
              </header>
              {groupedDoneTodos.length ? (
                <div className="todo-all-done">
                  {groupedDoneTodos.map((group) => (
                    <section key={group.date} className="todo-day-group">
                      <div className="todo-day-group__head">
                        <button
                          type="button"
                          className="todo-day-group__title"
                          onClick={() => setTodoNav({ kind: "day", date: group.date })}
                        >
                          {group.label}
                        </button>
                        <span className="todo-day-group__count">{group.items.length}</span>
                      </div>
                      <div className="todo-list todo-list--done" role="list">
                        {group.items.map((todo) => renderRow(todo, false))}
                      </div>
                    </section>
                  ))}
                </div>
              ) : (
                <div className="todo-empty">还没有已完成的待办记录。</div>
              )}
            </>
          )}
        </div>
      </div>

      <PagePickerPopover
        open={Boolean(rowPicker && pickerRowTodo)}
        anchor={rowPicker?.anchor ?? null}
        popGroup={rowPicker ? `todo-link-${rowPicker.todoId}` : "todo-link-row"}
        pageOptions={pageOptions}
        activeSpaceId={activeSpaceId}
        selectedIds={pickerRowTodo ? pickerRowTodo.linkedPageIds : []}
        existingRefs={pickerRowTodo ? pickerRowTodo.linkedPages : undefined}
        defaultNewTitle={pickerRowTodo ? pickerRowTodo.title : ""}
        onChange={(nextIds) => {
          if (!pickerRowTodo) return;
          void updateTodo(pickerRowTodo.id, { linkedPageIds: nextIds })
            .then((updated) => {
              setTodos((cur) => cur.map((item) => (item.id === updated.id ? updated : item)));
              bumpTodoRefresh();
            })
            .catch((err) => {
              toast(err instanceof Error ? err.message : "更新关联页面失败", "error");
            });
        }}
        onCreateAndLink={async (title) => {
          if (pickerRowTodo) await handleCreateLinkedPageForTodo(pickerRowTodo, title);
        }}
        onClose={() => setRowPicker(null)}
      />

      <TodoColorPopover
        open={Boolean(rowColorPicker && colorPickerRowTodo)}
        anchor={rowColorPicker?.anchor ?? null}
        popGroup={rowColorPicker ? `todo-color-${rowColorPicker.todoId}` : "todo-color-row"}
        selectedColor={colorPickerRowTodo ? colorPickerRowTodo.color : null}
        colorLabels={colorLabels}
        onSelectColor={(nextColor) => {
          if (colorPickerRowTodo) void handleSetTodoColor(colorPickerRowTodo, nextColor);
        }}
        onSaveLabel={handleSaveColorLabel}
        onClose={() => setRowColorPicker(null)}
      />

      <TimeBackfillPopover
        todo={timeTarget?.todo ?? null}
        anchor={timeTarget?.anchor ?? null}
        popGroup={timeTarget ? `todo-time-${timeTarget.todo.id}` : "todo-time"}
        onSave={handleSaveBackfill}
        onUncomplete={handleUncompleteFromPopover}
        onClose={() => setTimeTarget(null)}
      />

      <TodoMobileNavSheet
        open={mobile && mobileNavOpen}
        todoNav={todoNav}
        counts={counts}
        days={days}
        onSelectNav={setTodoNav}
        onClose={() => setMobileNavOpen(false)}
      />
    </main>
  );
}
