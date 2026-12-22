import { AtSign, Ban, Check, FilePlus2, Pencil } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { imeComposing } from "../../core/keyboard";
import {
  buildLocalIso,
  localDateKey,
  localTimeHHMM,
  TODO_COLOR_DEFAULT_NAMES,
  TODO_COLOR_LABEL_MAX_LENGTH,
  TODO_COLORS,
  todoColorDisplayName,
} from "../../core/todos";
import type { ColorName } from "../../core/types";
import { useAnchoredPosition, type AnchorRect } from "../../hooks/useAnchoredPosition";
import { useDismiss } from "../../hooks/useDismiss";
import { foldSearchText } from "../editor/landing";
import type { TodoDto, TodoLinkedPageDto } from "./todo-api";
import { shiftDateKey, type InlineMentionEntry, type PageOption } from "./todo-helpers";

export interface PagePickerPopoverProps {
  open: boolean;
  anchor: AnchorRect | null;
  popGroup: string;
  pageOptions: readonly PageOption[];
  activeSpaceId: string;
  selectedIds: readonly string[];
  existingRefs?: readonly TodoLinkedPageDto[];
  defaultNewTitle?: string;
  onChange(nextIds: string[]): void;
  onCreateAndLink(title: string): Promise<void>;
  onClose(): void;
}

export function PagePickerPopover({
  open,
  anchor,
  popGroup,
  pageOptions,
  activeSpaceId,
  selectedIds,
  existingRefs,
  defaultNewTitle = "",
  onChange,
  onCreateAndLink,
  onClose,
}: PagePickerPopoverProps) {
  const popRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);

  const { style } = useAnchoredPosition(popRef, open ? anchor : null, "bottom-start", 6);
  useDismiss(open, popRef, onClose, { group: popGroup });

  useEffect(() => {
    if (!open) {
      setQuery("");
      setCreating(false);
      return;
    }
    const timer = requestAnimationFrame(() => searchRef.current?.focus());
    return () => cancelAnimationFrame(timer);
  }, [open]);

  const sortedOptions = useMemo(() => {
    const selectedSet = new Set(selectedIds);
    return [...pageOptions].sort((left, right) => {
      const leftSelected = selectedSet.has(left.id) ? 0 : 1;
      const rightSelected = selectedSet.has(right.id) ? 0 : 1;
      if (leftSelected !== rightSelected) return leftSelected - rightSelected;
      return 0;
    });
  }, [pageOptions, selectedIds]);

  const missingRefs = useMemo(() => {
    if (!existingRefs?.length) return [];
    const known = new Set(pageOptions.map((o) => o.id));
    return existingRefs.filter((ref) => !known.has(ref.pageId));
  }, [existingRefs, pageOptions]);

  const filtered = useMemo(() => {
    const needle = foldSearchText(query);
    if (!needle) return sortedOptions;
    return sortedOptions.filter((opt) => foldSearchText(opt.title).includes(needle) || foldSearchText(opt.spaceLabel).includes(needle));
  }, [sortedOptions, query]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const toggleId = (pageId: string) => {
    if (selectedSet.has(pageId)) {
      onChange(selectedIds.filter((id) => id !== pageId));
    } else {
      onChange([...selectedIds, pageId]);
    }
  };

  const newTitle = query.trim() || defaultNewTitle.trim();

  const handleCreate = async () => {
    if (!newTitle || creating) return;
    setCreating(true);
    try {
      await onCreateAndLink(newTitle);
      setQuery("");
    } finally {
      setCreating(false);
    }
  };

  if (!open) return null;

  return createPortal(
    <div
      ref={popRef}
      style={style}
      data-pop-group={popGroup}
      className="todo-popover"
      role="dialog"
      aria-label="关联小黑笔记页面"
    >
      <div className="todo-popover__search">
        <AtSign size={14} aria-hidden="true" />
        <input
          ref={searchRef}
          type="text"
          className="todo-popover__input"
          value={query}
          placeholder="搜索页面，可多选关联…"
          aria-label="筛选要关联的页面"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (imeComposing(event)) return;
            if (event.key === "Enter" && !filtered.length && newTitle) {
              event.preventDefault();
              void handleCreate();
            }
          }}
        />
        {selectedIds.length > 0 ? (
          <span className="todo-popover__badge">已选 {selectedIds.length}</span>
        ) : null}
      </div>

      <div className="todo-popover__list" role="listbox" aria-multiselectable="true" aria-label="可关联页面列表">
        {missingRefs.map((ref) => {
          const checked = selectedSet.has(ref.pageId);
          return (
            <button
              key={ref.pageId}
              type="button"
              role="option"
              aria-selected={checked}
              className={`todo-popover__item ${checked ? "is-checked" : ""} is-degraded`}
              onClick={() => toggleId(ref.pageId)}
            >
              <span className={`todo-popover__check ${checked ? "is-checked" : ""}`} aria-hidden="true">
                {checked ? <Check size={11} /> : null}
              </span>
              <span className="todo-popover__title">{ref.title || "已删除页面"}</span>
              <span className="todo-popover__meta">{ref.status === "deleted" ? "已删除" : "回收站"}</span>
            </button>
          );
        })}

        {filtered.map((opt) => {
          const checked = selectedSet.has(opt.id);
          return (
            <button
              key={opt.id}
              type="button"
              role="option"
              aria-selected={checked}
              className={`todo-popover__item ${checked ? "is-checked" : ""}`}
              onClick={() => toggleId(opt.id)}
            >
              <span className={`todo-popover__check ${checked ? "is-checked" : ""}`} aria-hidden="true">
                {checked ? <Check size={11} /> : null}
              </span>
              <span className="todo-popover__title">{opt.title}</span>
              {opt.spaceId !== activeSpaceId ? (
                <span className="todo-popover__meta">{opt.spaceLabel}</span>
              ) : null}
            </button>
          );
        })}

        {!filtered.length && !missingRefs.length ? (
          <div className="todo-popover__empty">没有匹配的页面</div>
        ) : null}
      </div>

      {newTitle ? (
        <div className="todo-popover__footer">
          <button
            type="button"
            className="todo-popover__create"
            disabled={creating}
            onClick={() => void handleCreate()}
          >
            <FilePlus2 size={14} aria-hidden="true" />
            <span>{creating ? "创建中…" : `新建「${newTitle}」并关联`}</span>
          </button>
        </div>
      ) : null}
    </div>,
    document.body,
  );
}

export interface InlineMentionPopoverProps {
  open: boolean;
  anchor: AnchorRect | null;
  popGroup: string;
  items: readonly InlineMentionEntry[];
  selectedIds: readonly string[];
  activeSpaceId: string;
  activeIndex: number;
  onHoverIndex(index: number): void;
  onSelectEntry(entry: InlineMentionEntry): void;
  onClose(): void;
}

export function InlineMentionPopover({
  open,
  anchor,
  popGroup,
  items,
  selectedIds,
  activeSpaceId,
  activeIndex,
  onHoverIndex,
  onSelectEntry,
  onClose,
}: InlineMentionPopoverProps) {
  const popRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const { style } = useAnchoredPosition(popRef, open ? anchor : null, "bottom-start", 6);
  useDismiss(open, popRef, onClose, { group: popGroup });

  const clampedIndex = items.length ? ((activeIndex % items.length) + items.length) % items.length : 0;

  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector(`[data-inline-index="${clampedIndex}"]`)?.scrollIntoView({ block: "nearest" });
  }, [clampedIndex, open]);

  if (!open) return null;

  const selectedSet = new Set(selectedIds);

  return createPortal(
    <div
      ref={popRef}
      style={style}
      data-pop-group={popGroup}
      className="todo-popover todo-mention-pop"
      onMouseDown={(event) => event.preventDefault()}
    >
      <div
        ref={listRef}
        className="todo-popover__list"
        role="listbox"
        aria-label="提及并关联页面"
      >
        {items.length ? (
          items.map((entry, idx) => {
            const isActive = idx === clampedIndex;
            if (entry.kind === "create") {
              return (
                <button
                  key={`create:${entry.title}`}
                  type="button"
                  role="option"
                  data-inline-index={idx}
                  aria-selected={isActive}
                  className={`todo-popover__create ${isActive ? "is-active" : ""}`}
                  onMouseEnter={() => onHoverIndex(idx)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onSelectEntry(entry)}
                >
                  <FilePlus2 size={14} aria-hidden="true" />
                  <span>新建「{entry.title}」并关联</span>
                </button>
              );
            }
            const opt = entry.option;
            const linked = selectedSet.has(opt.id);
            return (
              <button
                key={opt.id}
                type="button"
                role="option"
                data-inline-index={idx}
                aria-selected={isActive}
                className={`todo-popover__item ${linked ? "is-checked" : ""} ${isActive ? "is-active" : ""}`}
                onMouseEnter={() => onHoverIndex(idx)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onSelectEntry(entry)}
              >
                <span className={`todo-popover__check ${linked ? "is-checked" : ""}`} aria-hidden="true">
                  {linked ? <Check size={11} /> : null}
                </span>
                <span className="todo-popover__title">{opt.title}</span>
                {opt.spaceId !== activeSpaceId ? (
                  <span className="todo-popover__meta">{opt.spaceLabel}</span>
                ) : linked ? (
                  <span className="todo-popover__meta">已关联</span>
                ) : null}
              </button>
            );
          })
        ) : (
          <div className="todo-popover__empty">暂无可关联页面</div>
        )}
      </div>
      <div className="todo-mention-pop__hint">
        <span>↑↓ 选择 · Enter 关联</span>
        <span>Esc 关闭</span>
      </div>
    </div>,
    document.body,
  );
}

export interface TimeBackfillPopoverProps {
  todo: TodoDto | null;
  anchor: AnchorRect | null;
  popGroup: string;
  onSave(todoId: string, completedAtIso: string): Promise<void>;
  onUncomplete(todoId: string): Promise<void>;
  onClose(): void;
}

export function TimeBackfillPopover({
  todo,
  anchor,
  popGroup,
  onSave,
  onUncomplete,
  onClose,
}: TimeBackfillPopoverProps) {
  const popRef = useRef<HTMLDivElement | null>(null);
  const tzOffset = new Date().getTimezoneOffset();
  const todayKey = localDateKey(new Date().toISOString(), tzOffset);
  const yesterdayKey = shiftDateKey(todayKey, -1);
  const twoDaysAgoKey = shiftDateKey(todayKey, -2);

  const [dateVal, setDateVal] = useState(todayKey);
  const [timeVal, setTimeVal] = useState("09:00");
  const [saving, setSaving] = useState(false);

  const open = Boolean(todo && anchor);
  const { style } = useAnchoredPosition(popRef, open ? anchor : null, "bottom-end", 6);
  useDismiss(open, popRef, onClose, { group: popGroup });

  useEffect(() => {
    if (!todo) return;
    const baseIso = todo.completedAt ?? new Date().toISOString();
    const d = localDateKey(baseIso, tzOffset) || todayKey;
    const t = localTimeHHMM(baseIso, tzOffset) || "09:00";
    setDateVal(d);
    setTimeVal(t);
    setSaving(false);
  }, [todo, todayKey, tzOffset]);

  if (!todo || !open) return null;

  const handleSave = async () => {
    if (!dateVal || !timeVal || saving) return;
    setSaving(true);
    try {
      const iso = buildLocalIso(dateVal, timeVal, tzOffset);
      await onSave(todo.id, iso);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div
      ref={popRef}
      style={style}
      data-pop-group={popGroup}
      className="todo-popover todo-time-pop"
      role="dialog"
      aria-label="补录完成时间"
    >
      <div className="todo-time-pop__head">调整完成日期与时刻</div>
      <div className="todo-time-pop__presets" role="group" aria-label="快速选择日期">
        {[
          { label: "今天", value: todayKey },
          { label: "昨天", value: yesterdayKey },
          { label: "前天", value: twoDaysAgoKey },
        ].map((preset) => (
          <button
            key={preset.label}
            type="button"
            className={`todo-time-pop__preset ${dateVal === preset.value ? "is-active" : ""}`}
            onClick={() => setDateVal(preset.value)}
          >
            {preset.label}
          </button>
        ))}
      </div>
      <div className="todo-time-pop__fields">
        <label className="todo-time-pop__field">
          <span>日期</span>
          <input
            type="date"
            aria-label="完成日期"
            value={dateVal}
            onChange={(event) => setDateVal(event.target.value)}
          />
        </label>
        <label className="todo-time-pop__field">
          <span>时刻</span>
          <input
            type="time"
            aria-label="完成时刻"
            value={timeVal}
            onChange={(event) => setTimeVal(event.target.value)}
          />
        </label>
      </div>
      <div className="todo-time-pop__actions">
        <button
          type="button"
          className="todo-time-pop__undo"
          disabled={saving}
          onClick={() => {
            setSaving(true);
            void onUncomplete(todo.id).finally(() => {
              setSaving(false);
              onClose();
            });
          }}
        >
          设为未完成
        </button>
        <button
          type="button"
          className="btn btn--primary btn--sm"
          disabled={saving || !dateVal || !timeVal}
          onClick={() => void handleSave()}
        >
          保存
        </button>
      </div>
    </div>,
    document.body,
  );
}

export interface TodoColorPopoverProps {
  open: boolean;
  anchor: AnchorRect | null;
  popGroup: string;
  selectedColor: ColorName | null;
  colorLabels: Readonly<Partial<Record<ColorName, string>>>;
  onSelectColor(color: ColorName | null): void;
  onSaveLabel(color: ColorName, label: string): Promise<void> | void;
  onClose(): void;
}

export function TodoColorPopover({
  open,
  anchor,
  popGroup,
  selectedColor,
  colorLabels,
  onSelectColor,
  onSaveLabel,
  onClose,
}: TodoColorPopoverProps) {
  const popRef = useRef<HTMLDivElement | null>(null);
  const labelInputRef = useRef<HTMLInputElement | null>(null);
  const cancelEditRef = useRef(false);
  const [editingColor, setEditingColor] = useState<ColorName | null>(null);
  const [labelDraft, setLabelDraft] = useState("");

  const { style } = useAnchoredPosition(popRef, open ? anchor : null, "bottom-end", 6);
  useDismiss(
    open,
    popRef,
    (reason) => {
      if (reason === "escape" && editingColor !== null) {
        cancelEditRef.current = true;
        setEditingColor(null);
        return;
      }
      onClose();
    },
    { group: popGroup },
  );

  useEffect(() => {
    if (!open) {
      cancelEditRef.current = false;
      setEditingColor(null);
      setLabelDraft("");
    }
  }, [open]);

  useEffect(() => {
    if (!editingColor) return;
    const frame = requestAnimationFrame(() => {
      labelInputRef.current?.focus();
      labelInputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [editingColor]);

  if (!open) return null;

  const commitEdit = () => {
    if (!editingColor) return;
    if (cancelEditRef.current) {
      cancelEditRef.current = false;
      setEditingColor(null);
      return;
    }
    const targetColor = editingColor;
    const nextValue = labelDraft.trim();
    setEditingColor(null);
    void onSaveLabel(targetColor, nextValue);
  };

  return createPortal(
    <div
      ref={popRef}
      style={style}
      data-pop-group={popGroup}
      className="todo-popover todo-color-pop"
      role="dialog"
      aria-label="选择待办背景颜色类型"
    >
      <button
        type="button"
        className={`todo-color-pop__row ${selectedColor === null ? "is-selected" : ""}`}
        onClick={() => {
          onSelectColor(null);
          onClose();
        }}
      >
        <span className="todo-color-pop__chip todo-color-pop__chip--clear" aria-hidden="true">
          <Ban size={11} />
        </span>
        <span className="todo-color-pop__label">无颜色</span>
        <span className="todo-color-pop__check" aria-hidden="true">
          {selectedColor === null ? <Check size={12} /> : null}
        </span>
      </button>
      <div className="todo-color-pop__divider" />
      <div className="todo-color-pop__list" role="listbox" aria-label="背景颜色类型">
        {TODO_COLORS.map((color) => {
          const isSelected = selectedColor === color;
          const isEditing = editingColor === color;
          const label = todoColorDisplayName(color, colorLabels);
          return (
            <div
              key={color}
              role="option"
              aria-selected={isSelected}
              data-todo-color={color}
              className={`todo-color-pop__row ${isSelected ? "is-selected" : ""}`}
              onClick={() => {
                if (isEditing) return;
                onSelectColor(color);
                onClose();
              }}
            >
              <span className="todo-color-pop__chip" aria-hidden="true">
                <span className="todo-color-pop__dot" />
              </span>
              {isEditing ? (
                <input
                  ref={labelInputRef}
                  type="text"
                  className="todo-color-pop__input"
                  value={labelDraft}
                  placeholder={TODO_COLOR_DEFAULT_NAMES[color]}
                  maxLength={TODO_COLOR_LABEL_MAX_LENGTH}
                  aria-label={`编辑${TODO_COLOR_DEFAULT_NAMES[color]}类型名称`}
                  onClick={(event) => event.stopPropagation()}
                  onChange={(event) => setLabelDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (imeComposing(event)) return;
                    if (event.key === "Enter") {
                      event.preventDefault();
                      event.stopPropagation();
                      commitEdit();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      cancelEditRef.current = true;
                      setEditingColor(null);
                    }
                  }}
                  onBlur={commitEdit}
                />
              ) : (
                <span className="todo-color-pop__label">{label}</span>
              )}
              <button
                type="button"
                className="todo-color-pop__edit"
                aria-label={`重命名${label}`}
                title="编辑颜色类型名"
                onClick={(event) => {
                  event.stopPropagation();
                  cancelEditRef.current = false;
                  setLabelDraft(colorLabels[color] ?? "");
                  setEditingColor(color);
                }}
              >
                <Pencil size={11} />
              </button>
              <span className="todo-color-pop__check" aria-hidden="true">
                {isSelected ? <Check size={12} /> : null}
              </span>
            </div>
          );
        })}
      </div>
    </div>,
    document.body,
  );
}
