import { useRef, useState } from "react";
import type { DatabaseProperty, NotePage } from "../../core/types";
import { FORMULA_SNIPPETS, previewFormula, validateFormula } from "./formula";
import { propertyName } from "./database-model";

export interface FormulaEditing {
  properties: readonly DatabaseProperty[];
  sampleRow?: NotePage;
  onSave(expression: string): void;
}

/** Side panel for editing a formula property's expression: provides clickable
 *  property & function chips, live syntax checking, and instant preview against
 *  the database's first row. */
export function FormulaEditor({
  property,
  editing,
  onDone,
}: {
  property: DatabaseProperty;
  editing: FormulaEditing;
  onDone(): void;
}) {
  const [draft, setDraft] = useState(property.formula ?? "");
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const check = validateFormula(draft);
  const preview = previewFormula(draft, editing.sampleRow, editing.properties, property.id);
  const availableProps = editing.properties.filter((item) => item.id !== property.id && item.type !== "image");

  const insertSnippet = (snippet: string, caretOffset?: number) => {
    const el = inputRef.current;
    if (!el) {
      setDraft((prev) => `${prev}${snippet}`);
      return;
    }
    const start = el.selectionStart ?? draft.length;
    const end = el.selectionEnd ?? draft.length;
    const next = `${draft.slice(0, start)}${snippet}${draft.slice(end)}`;
    setDraft(next);
    const pos = start + (caretOffset ?? snippet.length);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(pos, pos);
    });
  };

  const commit = () => {
    if (!check.ok) return;
    editing.onSave(draft.trim());
    onDone();
  };

  return (
    <div className="formula-panel">
      <div className="formula-panel__title">公式表达式</div>
      <textarea
        ref={inputRef}
        className="formula-panel__input"
        rows={3}
        autoFocus
        spellCheck={false}
        value={draft}
        placeholder='例如：prop("单价") * prop("数量")'
        aria-label="公式表达式"
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            commit();
          }
        }}
      />

      <div className="formula-panel__status">
        {!check.ok ? (
          <span className="formula-panel__error">{check.error}</span>
        ) : preview.error ? (
          <span className="formula-panel__error">{preview.error}</span>
        ) : draft.trim() ? (
          <span className="formula-panel__preview">
            预览：{preview.text !== "" ? <code>{preview.text}</code> : <em>空值</em>}
          </span>
        ) : (
          <span className="formula-panel__hint">支持四则运算、条件 if()、文本拼接与日期差</span>
        )}
      </div>

      <div className="formula-panel__group">
        <div className="formula-panel__label">属性</div>
        <div className="formula-panel__chips">
          <button
            type="button"
            className="formula-panel__chip"
            onClick={() => insertSnippet('prop("Name")')}
          >
            名称
          </button>
          {availableProps.map((item) => {
            const label = propertyName(item);
            return (
              <button
                key={item.id}
                type="button"
                className="formula-panel__chip"
                onClick={() => insertSnippet(`prop("${label.replaceAll("\"", "\\\"")}")`)}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="formula-panel__group">
        <div className="formula-panel__label">常用函数</div>
        <div className="formula-panel__chips">
          {FORMULA_SNIPPETS.map((fn) => (
            <button
              key={fn.label}
              type="button"
              className="formula-panel__chip formula-panel__chip--fn"
              title={fn.hint}
              onClick={() => {
                const paren = fn.insert.indexOf("(");
                insertSnippet(fn.insert, paren >= 0 ? paren + 1 : fn.insert.length);
              }}
            >
              {fn.label}
            </button>
          ))}
        </div>
      </div>

      <div className="formula-panel__actions">
        <button type="button" className="formula-panel__btn" onClick={onDone}>取消</button>
        <button
          type="button"
          className="formula-panel__btn formula-panel__btn--primary"
          disabled={!check.ok}
          onClick={commit}
        >
          保存公式
        </button>
      </div>
    </div>
  );
}
