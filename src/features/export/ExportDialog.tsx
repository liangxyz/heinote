import { FileDown, FileType, FileText, FileCode, Image as ImageIcon, Table } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { Modal } from "../../components/Modal";
import { Select } from "../../components/Select";
import { pageName } from "../../core/block-tree";
import { resolveSourceFileExport } from "../../core/source-file";
import type { NotePage } from "../../core/types";
import { useWorkspace } from "../../app/workspace-context";
import { useUi } from "../../app/ui-context";
import { activeView } from "../database/database-model";
import { buildExport, createWorkspaceExportSource, exportPages, type ExportFormat } from "./export";
import { downloadBlob } from "./download";
import "./export.css";

/* The "Export…" dialog behind the page's ··· menu: pick a format (and a
   view for a database), confirm, and the file downloads. */

type DialogFormat = ExportFormat | "png";
interface DialogFormatOption {
  id: DialogFormat;
  label: string;
  hint: string;
  icon: typeof FileText;
}

const PDF_OPTION: DialogFormatOption = {
  id: "pdf", label: "PDF", hint: "A4 分页，含子页面", icon: FileType,
};

const FORMATS: DialogFormatOption[] = [
  { id: "markdown", label: "Markdown", hint: "子页面和附件打包为 ZIP", icon: FileText },
  { id: "html", label: "HTML", hint: "离线网页，含子页面和附件", icon: FileCode },
  PDF_OPTION,
];

const SHARE_IMAGE_OPTION: DialogFormatOption = {
  id: "png",
  label: "分享图片（PNG）",
  hint: "长图或 3:4 分页组图",
  icon: ImageIcon,
};

const DATABASE_FORMATS: DialogFormatOption[] = [
  { id: "csv", label: "CSV", hint: "当前视图，可用 Excel 打开", icon: Table },
  { id: "markdown", label: "Markdown", hint: "表格说明和行页面打包为 ZIP", icon: FileText },
  { id: "html", label: "HTML", hint: "离线网页，含多视图和附件", icon: FileCode },
  { ...PDF_OPTION, hint: "A4 分页，含全部行页面" },
];

export function ExportDialog({
  page,
  onOpenShareImage,
  onClose,
}: {
  page: NotePage;
  onOpenShareImage?: () => void;
  onClose(): void;
}) {
  const { document, platform, preferences } = useWorkspace();
  const { toast } = useUi();
  const isDatabase = page.kind === "database" && Boolean(page.database);
  const sourceSpec = isDatabase ? null : resolveSourceFileExport(page);
  const sourceOption: DialogFormatOption | null = sourceSpec
    ? {
        id: "source",
        label: `原文件（${sourceSpec.labelSuffix}）`,
        hint: "保留原始格式与纯文本内容",
        icon: sourceSpec.mode === "text" ? FileText : FileCode,
      }
    : null;
  const documentFormats = onOpenShareImage ? [...FORMATS, SHARE_IMAGE_OPTION] : FORMATS;
  const formats = isDatabase
    ? DATABASE_FORMATS
    : (sourceOption ? [sourceOption, ...documentFormats] : documentFormats);
  // Keep user's explicit choice, while defaulting to `formats[0]` so late-loaded
  // `block_tree` / `sourceSpec` automatically promotes `"source"` without stale `"markdown"`.
  const [selectedFormat, setSelectedFormat] = useState<DialogFormat | null>(null);
  const format: DialogFormat = selectedFormat && formats.some((item) => item.id === selectedFormat)
    ? selectedFormat
    : formats[0].id;
  const views = isDatabase ? page.database!.views : [];
  const [viewId, setViewId] = useState<string>(() => isDatabase ? activeView(page.database!, preferences.database_views[page.id]).id : "");
  const [busy, setBusy] = useState(false);
  const viewSelectId = useId();

  useEffect(() => {
    if (document && page.block_tree === undefined) {
      void document.loadPages([page.id]).catch(() => undefined);
    }
  }, [document, page.block_tree, page.id]);

  const run = async () => {
    if (format === "png") {
      onOpenShareImage?.();
      return;
    }
    if (busy || !platform) return;
    if (!document?.state.pages) { toast("工作区还没准备好，稍后再试。", "error"); return; }
    setBusy(true);
    try {
      const source = createWorkspaceExportSource(document, platform);
      const exportPage = await exportPages(source, page.id);
      const file = await buildExport(source, exportPage, format, { viewId });
      downloadBlob(file.body, file.name);
      toast(file.missing.length ? `已导出，${file.missing.length} 个附件缺失` : `已导出 ${file.name}`, file.missing.length ? "info" : "success");
      onClose();
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "导出失败，请重试。", "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open label={`导出「${pageName(page)}」`} className="export-dialog" onClose={onClose}>
      <h2 className="export-dialog__title">导出「{pageName(page)}」</h2>
      <div className="export-dialog__formats" role="radiogroup" aria-label="导出格式">
        {formats.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              role="radio"
              aria-checked={format === item.id}
              disabled={busy}
              className={`export-dialog__format${format === item.id ? " is-on" : ""}`}
              onClick={() => setSelectedFormat(item.id)}
            >
              <Icon size={19} aria-hidden="true" />
              <span className="export-dialog__format-text">
                <span className="export-dialog__format-label">{item.label}</span>
                <span className="export-dialog__format-hint">{item.hint}</span>
              </span>
              <span className="export-dialog__check" aria-hidden="true" />
            </button>
          );
        })}
      </div>
      {views.length > 1 && format === "csv" ? (
        <div className="export-dialog__view">
          <label htmlFor={viewSelectId}>视图</label>
          <Select
            id={viewSelectId}
            size="compact"
            value={viewId}
            onValueChange={setViewId}
            options={views.map((view) => ({ value: view.id, label: view.name }))}
          />
        </div>
      ) : null}
      <div className="export-dialog__actions">
        <button type="button" className="btn btn--outline" onClick={onClose} disabled={busy}>取消</button>
        <button type="button" className="btn" onClick={() => void run()} disabled={busy}>
          {format === "png" ? <ImageIcon size={16} aria-hidden="true" /> : <FileDown size={16} aria-hidden="true" />}
          {format === "png" ? "预览并导出" : busy ? "导出中…" : "导出"}
        </button>
      </div>
    </Modal>
  );
}
