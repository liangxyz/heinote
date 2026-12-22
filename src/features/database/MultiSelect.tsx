import { useRef, useState } from "react";
import { Check, Plus, X } from "lucide-react";
import { Popover } from "../../components/Popover";
import { rectOf, type AnchorRect } from "../../hooks/useAnchoredPosition";
import { imeComposing } from "../../core/keyboard";
import type { DatabaseProperty, NotePage } from "../../core/types";
import { useWorkspace } from "../../app/workspace-context";
import { multiValues, propertyName, toMultiValue } from "./database-model";
import { canCreateOption, createOptionWithValue, matchingOption, pickOptionColor } from "./option-create";
import { OptionTag } from "./properties";

/* Shared picker for Select and Multi-select cells: displays chosen pill(s)
 * with inline remove buttons, opens an anchored search-and-create popover,
 * and lets users type a new tag name and hit Enter to create + apply it in
 * one atomic commit (Notion style). */

type MenuRow =
  | { kind: "option"; name: string }
  | { kind: "create"; name: string }
  | { kind: "empty"; name: "" };

export function OptionPicker({
  property,
  value,
  row,
  readOnly,
  onChange,
}: {
  property: DatabaseProperty;
  value: string;
  row?: NotePage;
  readOnly: boolean;
  onChange(next: string): void;
}) {
  const { canEdit, commitWrites, document, platform } = useWorkspace();
  const triggerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [anchor, setAnchor] = useState<AnchorRect | null>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);

  const multi = property.type === "multi_select";
  const selected = multi ? multiValues(value) : (value ? [value] : []);
  const options = property.options ?? [];
  const cleanQuery = query.trim();
  const typed = cleanQuery.toLocaleLowerCase();
  const shown = typed ? options.filter((option) => option.toLocaleLowerCase().includes(typed)) : options;
  const open = Boolean(anchor);

  const databaseId = row?.parent_id;
  const allowCreate = !readOnly && Boolean(row && databaseId && canEdit(databaseId)) && canCreateOption(property, cleanQuery);
  const previewColor = allowCreate ? pickOptionColor(property) : "default";

  const close = (restoreFocus = false) => {
    setAnchor(null);
    setQuery("");
    setActive(0);
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  };

  const applySelection = (name: string) => {
    if (multi) {
      const next = selected.includes(name)
        ? selected.filter((option) => option !== name)
        : [...selected, name];
      onChange(toMultiValue(next));
      setQuery("");
      setActive(0);
      inputRef.current?.focus({ preventScroll: true });
      return;
    }
    onChange(name);
    close(true);
  };

  const createOption = (raw: string) => {
    const existing = matchingOption(property, raw);
    if (existing) {
      applySelection(existing);
      return;
    }
    if (!row || !databaseId || !allowCreate) return;
    const pages = document?.state.pages ?? {};
    const author = platform?.bootstrap.user.displayName ?? "";
    const created = createOptionWithValue(pages, author, databaseId, row, property.id, raw, value);
    if (!created) return;
    commitWrites(created.mutations);
    if (multi) {
      setQuery("");
      setActive(0);
      inputRef.current?.focus({ preventScroll: true });
    } else {
      close(true);
    }
  };

  const removePill = (name: string) => {
    if (multi) onChange(toMultiValue(selected.filter((option) => option !== name)));
    else onChange("");
  };

  const pills = selected.length ? (
    <span className="db__multi-pills">
      {selected.map((name) => (
        <span key={name} className="db__multi-pill">
          <OptionTag property={property} value={name} />
          {readOnly ? null : (
            <button
              type="button"
              className="db__multi-remove"
              aria-label={`Remove ${name}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                removePill(name);
              }}
            >
              <X size={10} />
            </button>
          )}
        </span>
      ))}
    </span>
  ) : (
    <span className="db__multi-empty">Empty</span>
  );

  if (readOnly) {
    return (
      <span className="db__multi">
        <span className="db__multi-cell">{pills}</span>
      </span>
    );
  }

  const rows: MenuRow[] = [
    ...shown.map((name) => ({ kind: "option" as const, name })),
    ...(allowCreate ? [{ kind: "create" as const, name: cleanQuery }] : []),
    ...(selected.length && !typed ? [{ kind: "empty" as const, name: "" as const }] : []),
  ];
  const safeActive = rows.length ? Math.min(active, rows.length - 1) : 0;

  const activate = (index: number) => {
    const item = rows[index];
    if (!item) return;
    if (item.kind === "empty") {
      onChange("");
      close(true);
      return;
    }
    if (item.kind === "create") {
      createOption(item.name);
      return;
    }
    applySelection(item.name);
  };

  const openWith = (initialQuery = "") => {
    if (!triggerRef.current) return;
    setQuery(initialQuery);
    setActive(0);
    setAnchor(rectOf(triggerRef.current));
  };

  const label = propertyName(property);

  return (
    <span className="db__multi">
      <div
        ref={triggerRef}
        role="combobox"
        tabIndex={0}
        className="db__multi-cell"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={(event) => {
          event.stopPropagation();
          if (open) close();
          else openWith();
        }}
        onKeyDown={(event) => {
          if (imeComposing(event) || open) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openWith();
          } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
            event.preventDefault();
            openWith(event.key);
          } else if ((event.key === "Backspace" || event.key === "Delete") && selected.length) {
            event.preventDefault();
            removePill(selected[selected.length - 1]);
          }
        }}
      >
        {pills}
      </div>
      <input
        type="hidden"
        aria-hidden="true"
        value={value}
        data-history-field={`property:${property.id}`}
        readOnly
      />
      <Popover
        open={open}
        anchor={anchor}
        placement="bottom-start"
        label="Options"
        role="listbox"
        mobileSheet={{ title: label }}
        onDismiss={(reason) => close(reason === "escape")}
      >
        <div className="db-multi-menu">
          <input
            ref={inputRef}
            className="db-multi-menu__search"
            autoFocus
            value={query}
            placeholder={row && databaseId && canEdit(databaseId) ? "搜索或输入新标签…" : "Search…"}
            aria-label="Search or create option"
            spellCheck={false}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={(event) => {
              if (imeComposing(event)) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                if (rows.length) {
                  setActive((index) => (index + (event.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length);
                }
              } else if (event.key === "Enter") {
                event.preventDefault();
                activate(safeActive);
              } else if (event.key === "Backspace" && !query && multi && selected.length) {
                event.preventDefault();
                removePill(selected[selected.length - 1]);
              } else if (event.key === "Escape") {
                event.preventDefault();
                close(true);
              }
            }}
          />
          <div className="db-multi-menu__list" role="group" aria-label="Options">
            {rows.length ? rows.map((item, index) => {
              if (item.kind === "empty") {
                return (
                  <button
                    key="empty"
                    type="button"
                    role="option"
                    aria-selected={false}
                    className={`db-multi-menu__option ${index === safeActive ? "is-active" : ""}`}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setActive(index)}
                    onClick={() => activate(index)}
                  >
                    <span className="db-multi-menu__empty">Empty</span>
                  </button>
                );
              }
              if (item.kind === "create") {
                return (
                  <button
                    key={`create:${item.name}`}
                    type="button"
                    role="option"
                    aria-selected={false}
                    className={`db-multi-menu__new ${index === safeActive ? "is-active" : ""}`}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setActive(index)}
                    onClick={() => activate(index)}
                  >
                    <Plus size={12} aria-hidden="true" />
                    <span className="db-multi-menu__create-label">创建</span>
                    <span className="tag" data-tone={previewColor}>
                      <span className="tag__label">{item.name}</span>
                    </span>
                  </button>
                );
              }
              const picked = selected.includes(item.name);
              return (
                <button
                  key={item.name}
                  type="button"
                  role="option"
                  aria-selected={picked}
                  className={`db-multi-menu__option ${index === safeActive ? "is-active" : ""}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setActive(index)}
                  onClick={() => activate(index)}
                >
                  <OptionTag property={property} value={item.name} />
                  {picked ? <Check size={14} /> : null}
                </button>
              );
            }) : (
              <div className="db-multi-menu__none">输入标签名称并回车创建</div>
            )}
          </div>
        </div>
      </Popover>
    </span>
  );
}

/** Backwards-compatible alias kept for callers importing MultiSelect. */
export const MultiSelect = OptionPicker;
