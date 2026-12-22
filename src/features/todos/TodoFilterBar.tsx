import { BottomSheet } from "../../components/BottomSheet";
import { formatTodoDayLabel, TODO_COLORS, todoColorDisplayName } from "../../core/todos";
import type { ColorName } from "../../core/types";
import type { TodoCounts, TodoDaySummary, TodoNavTarget } from "./todo-api";

export interface TodoColorCounts {
  byColor: Record<ColorName, number>;
  none: number;
  colored: number;
}

export interface TodoFilterPillsProps {
  colorFilter: "all" | "none" | ColorName;
  activeCount: number;
  activeColorCounts: TodoColorCounts;
  colorLabels: Readonly<Partial<Record<ColorName, string>>>;
  onToggleFilter(target: "all" | "none" | ColorName): void;
}

export function TodoFilterPills({
  colorFilter,
  activeCount,
  activeColorCounts,
  colorLabels,
  onToggleFilter,
}: TodoFilterPillsProps) {
  if (activeColorCounts.colored <= 0) return null;
  return (
    <div className="todo-filter-pills" role="group" aria-label="按颜色类型筛选待办">
      <button
        type="button"
        className={`todo-filter-pill ${colorFilter === "all" ? "is-active" : ""}`}
        aria-pressed={colorFilter === "all"}
        onClick={() => onToggleFilter("all")}
      >
        <span>全部</span>
        <span className="todo-filter-pill__count">{activeCount}</span>
      </button>
      {TODO_COLORS.map((color) => {
        const count = activeColorCounts.byColor[color];
        if (!count) return null;
        const active = colorFilter === color;
        return (
          <button
            key={color}
            type="button"
            data-todo-color={color}
            className={`todo-filter-pill is-tinted ${active ? "is-active" : ""}`}
            aria-pressed={active}
            onClick={() => onToggleFilter(color)}
          >
            <span className="todo-filter-pill__dot" aria-hidden="true" />
            <span>{todoColorDisplayName(color, colorLabels)}</span>
            <span className="todo-filter-pill__count">{count}</span>
          </button>
        );
      })}
      {activeColorCounts.none > 0 ? (
        <button
          type="button"
          className={`todo-filter-pill ${colorFilter === "none" ? "is-active" : ""}`}
          aria-pressed={colorFilter === "none"}
          onClick={() => onToggleFilter("none")}
        >
          <span className="todo-filter-pill__dot todo-filter-pill__dot--ring" aria-hidden="true" />
          <span>无色</span>
          <span className="todo-filter-pill__count">{activeColorCounts.none}</span>
        </button>
      ) : null}
    </div>
  );
}

export interface TodoMobileNavSheetProps {
  open: boolean;
  todoNav: TodoNavTarget;
  counts: TodoCounts;
  days: readonly TodoDaySummary[];
  onSelectNav(nav: TodoNavTarget): void;
  onClose(): void;
}

export function TodoMobileNavSheet({
  open,
  todoNav,
  counts,
  days,
  onSelectNav,
  onClose,
}: TodoMobileNavSheetProps) {
  return (
    <BottomSheet
      open={open}
      label="待办视图与完成日志"
      title="完成日志"
      onClose={onClose}
    >
      <div className="todo-mobile-sheet" role="navigation" aria-label="移动端完成日志">
        <button
          type="button"
          className={`todo-mobile-sheet__item ${todoNav.kind === "active" ? "is-selected" : ""}`}
          onClick={() => {
            onSelectNav({ kind: "active" });
            onClose();
          }}
        >
          <span>待办</span>
          <span>{counts.active}</span>
        </button>
        <button
          type="button"
          className={`todo-mobile-sheet__item ${todoNav.kind === "all-done" ? "is-selected" : ""}`}
          onClick={() => {
            onSelectNav({ kind: "all-done" });
            onClose();
          }}
        >
          <span>全部已完成</span>
          <span>{counts.completed}</span>
        </button>
        {days.length ? <div className="todo-mobile-sheet__section">按完成日期查看</div> : null}
        {days.map((day) => (
          <button
            key={day.date}
            type="button"
            className={`todo-mobile-sheet__item ${todoNav.kind === "day" && todoNav.date === day.date ? "is-selected" : ""}`}
            onClick={() => {
              onSelectNav({ kind: "day", date: day.date });
              onClose();
            }}
          >
            <span>{formatTodoDayLabel(day.date)}</span>
            <span>{day.count}</span>
          </button>
        ))}
      </div>
    </BottomSheet>
  );
}
