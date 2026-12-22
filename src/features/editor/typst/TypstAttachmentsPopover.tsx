import { FileCode2, FileText, Image as ImageIcon, Paperclip, Plus, Table, Trash2, Upload } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { formatFileSize } from "../../../core/files";
import { typstAttachmentSnippet, typstAttachmentVirtualPath, typstSourceName } from "../../../core/typst";
import type { Block } from "../../../core/types";

interface Props {
  open: boolean;
  anchorRect: DOMRect | null;
  sourceBlocks: readonly Block[];
  attachmentBlocks: readonly Block[];
  readOnly: boolean;
  onClose(): void;
  onSelectSource(blockId: string): void;
  onCreateSource(name: string): void;
  onDeleteSource(blockId: string): void;
  onUploadFiles(files: File[]): void;
  onInsertSnippet(snippet: string): void;
  onDeleteAttachment(blockId: string): void;
}

function AttachmentGlyph({ name, mime }: { name: string; mime?: string }) {
  const lower = name.toLowerCase();
  if (mime?.startsWith("image/") || /\.(png|jpe?g|gif|svg|webp)$/i.test(lower)) {
    return <ImageIcon size={14} aria-hidden="true" />;
  }
  if (/\.(csv|json)$/i.test(lower)) {
    return <Table size={14} aria-hidden="true" />;
  }
  if (/\.typ$/i.test(lower)) {
    return <FileCode2 size={14} aria-hidden="true" />;
  }
  return <FileText size={14} aria-hidden="true" />;
}

export function TypstAttachmentsPopover({
  open,
  anchorRect,
  sourceBlocks,
  attachmentBlocks,
  readOnly,
  onClose,
  onSelectSource,
  onCreateSource,
  onDeleteSource,
  onUploadFiles,
  onInsertSnippet,
  onDeleteAttachment,
}: Props) {
  const popRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [creatingFile, setCreatingFile] = useState(false);
  const [newName, setNewName] = useState("");

  useEffect(() => {
    if (!open) {
      setCreatingFile(false);
      setNewName("");
      return;
    }
    const onPointerDown = (event: MouseEvent) => {
      if (popRef.current && !popRef.current.contains(event.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose]);

  if (!open || !anchorRect) return null;

  const left = Math.max(12, Math.min(window.innerWidth - 304, anchorRect.left));
  const bottom = Math.max(12, window.innerHeight - anchorRect.top + 8);

  const submitNewSource = () => {
    const trimmed = newName.trim();
    if (!trimmed) return;
    onCreateSource(trimmed);
    setCreatingFile(false);
    setNewName("");
  };

  return (
    <div
      ref={popRef}
      className="typst-att-pop"
      role="dialog"
      aria-label="文档附件与模块文件"
      style={{ left, bottom }}
    >
      <div className="typst-att-pop__head">
        <span className="typst-att-pop__title">
          <Paperclip size={13} aria-hidden="true" />
          页内文件与附件
        </span>
        {!readOnly ? (
          <div className="typst-att-pop__head-actions">
            <button
              type="button"
              className="typst-att-pop__mini-btn"
              onClick={() => setCreatingFile((prev) => !prev)}
              title="新建 .typ 模块或模板文件"
            >
              <Plus size={12} aria-hidden="true" />
              <span>.typ</span>
            </button>
            <button
              type="button"
              className="typst-att-pop__mini-btn"
              onClick={() => fileInputRef.current?.click()}
              title="上传图片、CSV、JSON 或 BibTeX 附件"
            >
              <Upload size={12} aria-hidden="true" />
              <span>上传</span>
            </button>
          </div>
        ) : null}
      </div>

      {creatingFile && !readOnly ? (
        <form
          className="typst-att-pop__create"
          onSubmit={(event) => {
            event.preventDefault();
            submitNewSource();
          }}
        >
          <input
            type="text"
            className="typst-att-pop__input"
            placeholder="例如 template.typ"
            value={newName}
            autoFocus
            onChange={(event) => setNewName(event.target.value)}
          />
          <button type="submit" className="typst-att-pop__confirm">创建</button>
        </form>
      ) : null}

      <div className="typst-att-pop__list">
        {sourceBlocks.map((block, index) => {
          const name = typstSourceName(block, index);
          const isMain = index === 0;
          return (
            <div key={block.id} className="typst-att-row">
              <button
                type="button"
                className="typst-att-row__main"
                onClick={() => {
                  onSelectSource(block.id);
                  onClose();
                }}
              >
                <FileCode2 size={14} aria-hidden="true" />
                <span className="typst-att-row__text">
                  <span className="typst-att-row__name">{name}</span>
                  <span className="typst-att-row__meta">{isMain ? "主入口源码" : "模块源码"}</span>
                </span>
              </button>
              {!isMain && !readOnly ? (
                <>
                  <button
                    type="button"
                    className="typst-att-row__act"
                    onClick={() => {
                      onInsertSnippet(typstAttachmentSnippet(name));
                      onClose();
                    }}
                  >
                    引用
                  </button>
                  <button
                    type="button"
                    className="typst-att-row__del"
                    aria-label={`删除 ${name}`}
                    onClick={() => onDeleteSource(block.id)}
                  >
                    <Trash2 size={13} aria-hidden="true" />
                  </button>
                </>
              ) : null}
            </div>
          );
        })}

        {attachmentBlocks.length > 0 ? <div className="typst-att-pop__sep" /> : null}

        {attachmentBlocks.length === 0 ? (
          <div className="typst-att-pop__empty">
            暂无图片或数据附件；拖入或粘贴图片会自动上传并插入引用。
          </div>
        ) : (
          attachmentBlocks.map((block) => {
            const vpath = typstAttachmentVirtualPath(block);
            const size = block.file?.size ?? 0;
            return (
              <div key={block.id} className="typst-att-row">
                <button
                  type="button"
                  className="typst-att-row__main"
                  onClick={() => {
                    if (!readOnly) onInsertSnippet(typstAttachmentSnippet(vpath, block.file?.type));
                    onClose();
                  }}
                >
                  <AttachmentGlyph name={vpath} mime={block.file?.type} />
                  <span className="typst-att-row__text">
                    <span className="typst-att-row__name">{vpath}</span>
                    <span className="typst-att-row__meta">{formatFileSize(size)}</span>
                  </span>
                </button>
                {!readOnly ? (
                  <>
                    <button
                      type="button"
                      className="typst-att-row__act"
                      onClick={() => {
                        onInsertSnippet(typstAttachmentSnippet(vpath, block.file?.type));
                        onClose();
                      }}
                    >
                      插入
                    </button>
                    <button
                      type="button"
                      className="typst-att-row__del"
                      aria-label={`删除 ${vpath}`}
                      onClick={() => onDeleteAttachment(block.id)}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </button>
                  </>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          const files = event.target.files ? [...event.target.files] : [];
          event.target.value = "";
          if (files.length) onUploadFiles(files);
        }}
      />
    </div>
  );
}
