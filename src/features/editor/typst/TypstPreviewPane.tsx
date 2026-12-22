import { AlertCircle, Download, Loader2, Minus, Paperclip, Plus, RefreshCw } from "lucide-react";
import type { RefObject } from "react";
import type { TypstDiagnostic } from "./typst-highlight";
import type { TypstProgress } from "./typst-runtime";

export type TypstViewMode = "code" | "split" | "preview";

export function TypstPreviewPane({
  previewScrollRef,
  primaryError,
  svgHtml,
  isLoadingEngine,
  progress,
  zoom,
  onRetry,
}: {
  previewScrollRef: RefObject<HTMLDivElement | null>;
  primaryError: TypstDiagnostic | null;
  svgHtml: string;
  isLoadingEngine: boolean;
  progress: TypstProgress;
  zoom: number;
  onRetry(): void;
}) {
  return (
    <section className="typst-preview-pane" aria-label="Typst 渲染预览">
      <div className={`typst-preview-scroll${primaryError ? " is-stale" : ""}`} ref={previewScrollRef}>
        {primaryError && svgHtml ? (
          <div className="typst-stale-pill">源码有误 · 显示上一版</div>
        ) : null}

        {isLoadingEngine ? (
          <div className="typst-loading-state">
            <Loader2 size={18} className="typst-spin" aria-hidden="true" />
            <span>{progress.detail || "正在准备 Typst 引擎…"}</span>
          </div>
        ) : svgHtml ? (
          <div
            className="typst-svg-stage"
            data-testid="typst-preview-svg"
            style={{ zoom: `${zoom}%` }}
            dangerouslySetInnerHTML={{ __html: svgHtml }}
          />
        ) : primaryError ? (
          <div className="typst-loading-state typst-loading-state--err">
            <AlertCircle size={18} aria-hidden="true" />
            <span>{primaryError.message}</span>
            <button type="button" className="typst-retry-btn" onClick={onRetry}>
              <RefreshCw size={13} aria-hidden="true" />
              <span>重试编译</span>
            </button>
          </div>
        ) : (
          <div className="typst-loading-state">
            <span>在左侧输入 Typst 内容以开始预览</span>
          </div>
        )}
      </div>
    </section>
  );
}

export function TypstStatusStrip({
  attBtnRef,
  attOpen,
  primaryError,
  diagnosticsCount,
  progress,
  svgHtml,
  compileMs,
  totalAttachments,
  viewMode,
  cursorPos,
  pageCount,
  zoom,
  exportingPdf,
  onStatusClick,
  onToggleAttachments,
  onChangeViewMode,
  onZoomOut,
  onZoomIn,
  onExportSource,
  onExportPdf,
}: {
  attBtnRef: RefObject<HTMLButtonElement | null>;
  attOpen: boolean;
  primaryError: TypstDiagnostic | null;
  diagnosticsCount: number;
  progress: TypstProgress;
  svgHtml: string;
  compileMs: number | null;
  totalAttachments: number;
  viewMode: TypstViewMode;
  cursorPos: { line: number; col: number };
  pageCount: number;
  zoom: number;
  exportingPdf: boolean;
  onStatusClick(): void;
  onToggleAttachments(): void;
  onChangeViewMode(mode: TypstViewMode): void;
  onZoomOut(): void;
  onZoomIn(): void;
  onExportSource(): void;
  onExportPdf(): void;
}) {
  const statusLabel = progress.stage === "package"
    ? `正在加载 ${progress.detail ?? "包"}…`
    : progress.stage !== "ready" && !svgHtml
      ? (progress.detail || "引擎初始化中…")
      : primaryError
        ? `${diagnosticsCount} 处错误`
        : compileMs !== null
          ? `已编译 · ${compileMs}ms`
          : "就绪";

  const dotClass = primaryError
    ? "typst-dot typst-dot--err"
    : progress.stage === "package"
      ? "typst-dot typst-dot--busy"
      : "typst-dot typst-dot--ok";

  return (
    <footer className="typst-status-strip">
      <button
        type="button"
        className="typst-status-btn"
        onClick={onStatusClick}
        title={primaryError ? primaryError.message : "点击重新编译"}
      >
        <span className={dotClass} />
        <span>{statusLabel}</span>
      </button>

      <button
        ref={attBtnRef}
        type="button"
        className={`typst-status-btn${attOpen ? " is-on" : ""}`}
        data-testid="typst-attachments-btn"
        onClick={onToggleAttachments}
      >
        <Paperclip size={13} aria-hidden="true" />
        <span>附件 {totalAttachments}</span>
      </button>

      <span className="typst-status-meta">
        {viewMode !== "preview" ? `Ln ${cursorPos.line}, Col ${cursorPos.col} · ` : ""}
        共 {pageCount} 页
      </span>

      <span className="typst-status-spacer" />

      <div className="typst-view-seg" role="group" aria-label="视图模式">
        {(["code", "split", "preview"] as const).map((mode) => (
          <button
            key={mode}
            type="button"
            className={viewMode === mode ? "is-on" : ""}
            onClick={() => onChangeViewMode(mode)}
          >
            {mode === "code" ? "源码" : mode === "split" ? "双栏" : "预览"}
          </button>
        ))}
      </div>

      <div className="typst-zoom-group" aria-label="预览缩放">
        <button type="button" className="typst-status-btn" aria-label="缩小预览" onClick={onZoomOut}>
          <Minus size={13} aria-hidden="true" />
        </button>
        <span className="typst-zoom-val">{zoom}%</span>
        <button type="button" className="typst-status-btn" aria-label="放大预览" onClick={onZoomIn}>
          <Plus size={13} aria-hidden="true" />
        </button>
      </div>

      <button type="button" className="typst-status-btn" onClick={onExportSource} title="下载 .typ 源码">
        <span>.typ</span>
      </button>

      <button
        type="button"
        className="typst-pdf-btn"
        data-testid="typst-export-pdf-btn"
        disabled={exportingPdf}
        onClick={onExportPdf}
      >
        {exportingPdf ? <Loader2 size={13} className="typst-spin" aria-hidden="true" /> : <Download size={13} aria-hidden="true" />}
        <span>导出 PDF</span>
      </button>
    </footer>
  );
}
