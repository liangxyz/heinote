import { FileCode2, Plus } from "lucide-react";
import {
  useMemo,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { typstSourceName } from "../../../core/typst";
import type { Block } from "../../../core/types";
import { highlightTypstLine, type TypstDiagnostic } from "./typst-highlight";

interface Props {
  width: string;
  sourceBlocks: readonly Block[];
  activeBlock: Block | null;
  activeFileName: string;
  activeText: string;
  readOnly: boolean;
  flashLine: number;
  primaryError: TypstDiagnostic | null;
  editorScrollRef: RefObject<HTMLDivElement | null>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onSelectSource(blockId: string): void;
  onOpenAttachments(): void;
  onChangeText(next: string): void;
  onCursorChange(line: number, col: number): void;
  onInsertAtCursor(snippet: string): void;
  onUploadFiles(files: File[]): void;
  onSaveNow(): void;
  onJumpDiagnostic(diag: TypstDiagnostic): void;
}

export function TypstEditorPane({
  width,
  sourceBlocks,
  activeBlock,
  activeFileName,
  activeText,
  readOnly,
  flashLine,
  primaryError,
  editorScrollRef,
  textareaRef,
  onSelectSource,
  onOpenAttachments,
  onChangeText,
  onCursorChange,
  onInsertAtCursor,
  onUploadFiles,
  onSaveNow,
  onJumpDiagnostic,
}: Props) {
  const [dragActive, setDragActive] = useState(false);
  const lines = useMemo(() => activeText.split("\n"), [activeText]);
  const highlightedLines = useMemo(() => lines.map((line) => highlightTypstLine(line)), [lines]);
  const showFileTabs = sourceBlocks.length > 1;

  const syncCursor = () => {
    const el = textareaRef.current;
    if (!el) return;
    const before = el.value.slice(0, el.selectionStart || 0).split("\n");
    onCursorChange(before.length, before[before.length - 1].length + 1);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      onSaveNow();
      return;
    }
    if (event.key === "Tab" && !readOnly) {
      event.preventDefault();
      onInsertAtCursor("  ");
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (readOnly) return;
    const files = [...(event.clipboardData?.files ?? [])];
    if (files.length) {
      event.preventDefault();
      onUploadFiles(files);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    if (readOnly) return;
    const files = [...(event.dataTransfer?.files ?? [])];
    if (files.length) onUploadFiles(files);
  };

  return (
    <section
      className={`typst-editor-pane${dragActive ? " is-dragover" : ""}`}
      style={{ width }}
      onDragOver={(event) => {
        if (!readOnly && event.dataTransfer.types.includes("Files")) {
          event.preventDefault();
          setDragActive(true);
        }
      }}
      onDragLeave={() => setDragActive(false)}
      onDrop={handleDrop}
    >
      {showFileTabs ? (
        <div className="typst-file-tabs" role="tablist" aria-label="Typst 源码文件">
          {sourceBlocks.map((block, index) => {
            const name = typstSourceName(block, index);
            const active = block.id === activeBlock?.id;
            return (
              <button
                key={block.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`typst-file-tab${active ? " is-on" : ""}`}
                onClick={() => onSelectSource(block.id)}
              >
                <FileCode2 size={13} aria-hidden="true" />
                <span>{name}</span>
              </button>
            );
          })}
          {!readOnly ? (
            <button
              type="button"
              className="typst-file-tab typst-file-tab--add"
              title="管理模块与附件"
              onClick={onOpenAttachments}
            >
              <Plus size={13} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="typst-editor-scroll" ref={editorScrollRef}>
        <div className="typst-gutter" aria-hidden="true">
          {lines.map((_, idx) => {
            const ln = idx + 1;
            const isErr = primaryError?.file === activeFileName && primaryError.line === ln;
            const isFlash = flashLine === ln;
            return (
              <div key={ln} className={`typst-gutter-line${isErr ? " is-err" : ""}${isFlash ? " is-flash" : ""}`}>
                {ln}
              </div>
            );
          })}
        </div>
        <div className="typst-code-body">
          <div className="typst-code-highlight" aria-hidden="true">
            {highlightedLines.map((html, idx) => {
              const ln = idx + 1;
              const isErr = primaryError?.file === activeFileName && primaryError.line === ln;
              const isFlash = flashLine === ln;
              return (
                <div
                  key={ln}
                  className={`typst-code-line${isErr ? " is-err" : ""}${isFlash ? " is-flash" : ""}`}
                  dangerouslySetInnerHTML={{ __html: html }}
                />
              );
            })}
          </div>
          <textarea
            ref={textareaRef}
            className="typst-textarea"
            data-testid="typst-source-input"
            value={activeText}
            readOnly={readOnly}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-label={`Typst 源码编辑区 (${activeFileName})`}
            onChange={(event) => {
              onChangeText(event.target.value);
              syncCursor();
            }}
            onKeyDown={handleKeyDown}
            onKeyUp={syncCursor}
            onClick={syncCursor}
            onPaste={handlePaste}
          />
        </div>
      </div>

      {primaryError ? (
        <div className="typst-err-bar" role="alert">
          <span className="typst-err-badge">
            {primaryError.file}:{primaryError.line}:{primaryError.column}
          </span>
          <span className="typst-err-msg" title={primaryError.message}>
            {primaryError.message}
          </span>
          <button type="button" className="typst-err-jump" onClick={() => onJumpDiagnostic(primaryError)}>
            定位
          </button>
        </div>
      ) : null}
    </section>
  );
}
