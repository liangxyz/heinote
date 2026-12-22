import { pageName } from "../../core/block-tree";
import { inTrash } from "../../core/page-tree";
import { blockTreeToMarkdown, canvasTreeToMarkdown, wikilinkDescriber } from "../../core/export-markdown";
import { slidesPageToMarkdown } from "../../core/slides-agent";
import { typstPageToMarkdown } from "../../core/typst";
import { safeName } from "../../core/export-names";
import { extractSourceFileContent, resolveSourceFileExport } from "../../core/source-file";
import { ZipStream } from "../../core/zip";
import type { DatabaseProperty, NotePage, StoredFile } from "../../core/types";
import type { PlatformClient } from "../../platform/client";
import type { WorkspaceDocument } from "../../platform/workspace-document";
import { databaseRows, multiValues, propertyValue, relationIds, titleName, visibleProperties, viewRows } from "../database/database-model";
import { buildOfflineHtml } from "./export-html";
import { attachmentZipPath, exportPages, relative, type ExportFormat, type ExportPage, type ExportSource } from "./export-model";

export type { ExportFormat, ExportPage, ExportSource } from "./export-model";
export { exportPages } from "./export-model";

/* One page — or one database — as a downloadable file: Markdown, PDF or HTML as
   the window's own read view shows it, CSV as the database's visible view.
   The window's in-memory document is the source of truth (UC-48 loads make
   bodies present), so what downloads is what the member is looking at —
   not a possibly-stale server projection. */

/* ── CSV ───────────────────────────────────────────────────────────────── */

function csvCell(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** What a property value reads as outside HeiNote: stored values as they
 *  are (dates stay ISO so they round-trip), multi-values joined, relations
 *  by name, pictures and files by name. */
function cellText(row: NotePage, property: DatabaseProperty, allProperties: readonly DatabaseProperty[], pages: Map<string, NotePage>): string {
  if (property.type === "formula") return propertyValue(row, property, allProperties);
  const raw = row.properties?.[property.id] ?? "";
  switch (property.type as string) {
    case "checkbox": return raw === "true" ? "TRUE" : "FALSE";
    case "multi_select": return multiValues(raw).join("; ");
    case "relation": return relationIds(raw).map((id) => { const page = pages.get(id); return page && !inTrash(pages, id) ? pageName(page) : ""; }).filter(Boolean).join("; ");
    case "image":
    case "file": return (row.property_files?.[property.id] ?? []).map((file) => file.name).join("; ");
    default: return raw;
  }
}

/** The database's visible view as CSV: the title column, then the columns
 *  the view shows (hidden stay out), rows in the view's own order. BOM leads
 *  so Excel reads the UTF-8 right. */
export function databaseCsv(database: NotePage, pages: Map<string, NotePage>, viewId?: string): string | null {
  const config = database.database;
  if (!config) return null;
  const view = config.views.find((item) => item.id === viewId) ?? config.views[0];
  if (!view) return null;
  const all = Object.fromEntries(pages.entries());
  const rows = viewRows(databaseRows(all, database.id), view, config.properties, "", (pageId) => all[pageId]?.title);
  const properties = visibleProperties(view, config.properties);
  const header = [titleName(config), ...properties.map((property) => property.name)].map(csvCell);
  const lines = [header.join(",")];
  for (const row of rows) {
    const cells = [csvCell(pageName(row)), ...properties.map((property) => csvCell(cellText(row, property, config.properties, pages)))];
    lines.push(cells.join(","));
  }
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

/* ── Markdown ──────────────────────────────────────────────────────────── */

/** A page's own body as Markdown: database pages get their property and
 *  view lists first, so a database survives as data not only as a table.
 *  Page mentions keep `[[wikilinks]]`; file links point into attachments/. */
export function pageMarkdown(page: NotePage, dir: string, pages: Map<string, NotePage>): string {
  const titleOf = (id: string) => { const target = pages.get(id); return target && !inTrash(pages, id) ? pageName(target) : ""; };
  const fileHref = (file: StoredFile) => {
    const zipPath = attachmentZipPath(file);
    return zipPath ? relative(dir, zipPath) : file.name || "file";
  };
  const markdown = page.block_tree
    ? (page.kind === "canvas"
        ? canvasTreeToMarkdown(page.block_tree, titleOf, fileHref, wikilinkDescriber(titleOf))
        : page.kind === "typst"
          ? typstPageToMarkdown({ block_tree: page.block_tree })
          : page.kind === "slides"
            ? slidesPageToMarkdown({ ...page, block_tree: page.block_tree }, titleOf, fileHref, wikilinkDescriber(titleOf))
            : blockTreeToMarkdown(page.block_tree, titleOf, fileHref, wikilinkDescriber(titleOf)))
    : "";
  const name = pageName(page);
  if (page.kind === "database" && page.database) {
    const properties = page.database.properties.map((property) =>
      `- ${property.name}（${property.type}${property.options?.length ? `：${property.options.join("、")}` : ""}）`).join("\n");
    const views = page.database.views.map((view) => `- ${view.name}（${view.kind}）`).join("\n");
    return `# ${name}\n\n## 属性\n\n${properties || "- （无）"}\n\n## 视图\n\n${views || "- （无）"}\n\n${markdown}\n`;
  }
  return markdown ? `# ${name}\n\n${markdown}\n` : `# ${name}\n`;
}

/* ── The archive ───────────────────────────────────────────────────────── */

export interface ExportFile {
  /** The download's file name, extension included. */
  name: string;
  type: string;
  body: Blob;
  /** Attachment paths that could not be read — the export kept going. */
  missing: string[];
}

/** A Blob from everything written into the zip. */
function zipSink(): { sink: { write(chunk: Uint8Array): void }; blob(): Blob } {
  const chunks: Uint8Array[] = [];
  return {
    sink: { write: (chunk) => chunks.push(chunk) },
    blob: () => new Blob(chunks.map((chunk) => new Uint8Array(chunk)), { type: "application/zip" }),
  };
}

const EXTENSION_MIMES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
  ico: "image/x-icon",
  bmp: "image/bmp",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  flac: "audio/flac",
  aac: "audio/aac",
  mp4: "video/mp4",
  webm: "video/webm",
  pdf: "application/pdf",
  txt: "text/plain;charset=utf-8",
  md: "text/markdown;charset=utf-8",
  json: "application/json;charset=utf-8",
  csv: "text/csv;charset=utf-8",
};

function mimeFromPath(path: string): string | undefined {
  const clean = path.split("?")[0]?.split("#")[0] ?? "";
  const dot = clean.lastIndexOf(".");
  if (dot < 0) return undefined;
  return EXTENSION_MIMES[clean.slice(dot + 1).toLowerCase()];
}

function mimeTypeOf(file: StoredFile, path: string): string {
  // Preview thumbnails may have a different image format (e.g. .webp) than the source file.
  if (path !== file.path) {
    return mimeFromPath(path) || file.type || "application/octet-stream";
  }
  return file.type || mimeFromPath(file.name) || mimeFromPath(path) || "application/octet-stream";
}

function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    const slice = bytes.subarray(offset, offset + CHUNK);
    let binary = "";
    for (let index = 0; index < slice.length; index += 1) {
      binary += String.fromCharCode(slice[index]);
    }
    parts.push(binary);
  }
  return btoa(parts.join(""));
}

/** Downloaded bytes for one stored file, or null when it cannot be read. */
async function fileBytes(files: ExportSource["files"], file: StoredFile, path: string): Promise<Uint8Array | null> {
  try {
    const blob = await files.read(path, { spaceId: file.space });
    return new Uint8Array(await blob.arrayBuffer());
  } catch {
    return null;
  }
}

/** Live export source backed by the window's WorkspaceDocument. Reads
 *  `document.state.pages` dynamically so subpage bodies hydrated by
 *  `loadPages` are always visible immediately after awaiting. */
export function createWorkspaceExportSource(
  document: WorkspaceDocument,
  platform: PlatformClient,
): ExportSource {
  return {
    get pages() { return document.state.pages; },
    files: platform.files,
    loadPages: (ids) => document.loadPages(ids),
  };
}

/** Build the export's download:
 *  - CSV: single `.csv` of the selected database view.
 *  - PDF: one paginated A4 file including child pages.
 *  - HTML: single self-contained offline `.html` with all subpages, directory
 *    tree, search index, and inline base64 attachments.
 *  - Markdown: single `.md` when standalone, or `.zip` once child pages or
 *    attachments ride along. */
export async function buildExport(source: ExportSource, exportPage: ExportPage, format: ExportFormat, options: { viewId?: string } = {}): Promise<ExportFile> {
  const { root, entries, pages, files } = exportPage;
  const missing: string[] = [];

  if (format === "source") {
    const spec = resolveSourceFileExport(root);
    if (!spec) throw new Error("该页不支持原文件导出。");
    const content = extractSourceFileContent(root, pages);
    return {
      name: spec.fileName,
      type: spec.mimeType,
      body: new Blob([content], { type: spec.mimeType }),
      missing,
    };
  }

  if (format === "csv") {
    const csv = databaseCsv(root, pages, options.viewId);
    if (csv === null) throw new Error("该页没有可导出的数据库视图。");
    return { name: `${safeName(pageName(root))}.csv`, type: "text/csv", body: new Blob([csv], { type: "text/csv" }), missing };
  }

  if (format === "html" || format === "pdf") {
    const fileDataUrls = new Map<string, string>();
    for (const [path, file] of files) {
      const mime = mimeTypeOf(file, path);
      if (format === "pdf" && !mime.startsWith("image/")) continue;
      const bytes = await fileBytes(source.files, file, path);
      if (bytes) {
        fileDataUrls.set(path, `data:${mime};base64,${bytesToBase64(bytes)}`);
      } else {
        missing.push(attachmentZipPath(path) ?? path);
      }
    }
    if (format === "pdf") {
      const { buildPdf } = await import("./export-pdf");
      const body = await buildPdf(exportPage, { fileDataUrls, viewId: options.viewId });
      return { name: `${safeName(pageName(root))}.pdf`, type: body.type, body, missing };
    }
    const html = await buildOfflineHtml(exportPage, { fileDataUrls, viewId: options.viewId });
    return {
      name: `${safeName(pageName(root))}.html`,
      type: "text/html;charset=utf-8",
      body: new Blob([html], { type: "text/html;charset=utf-8" }),
      missing,
    };
  }

  const needsArchive = files.size > 0 || entries.length > 1;

  if (!needsArchive) {
    const body = new Blob([pageMarkdown(root, "", pages)], { type: "text/markdown" });
    return { name: `${safeName(pageName(root))}.md`, type: "text/markdown", body, missing };
  }

  const { sink, blob } = zipSink();
  const zip = new ZipStream(sink);
  for (const entry of entries) {
    const path = `${entry.dir}${entry.fileName}`;
    const content = entry.sourceFile
      ? extractSourceFileContent(entry.page, pages)
      : pageMarkdown(entry.page, entry.dir, pages);
    await zip.add(path, content);
  }
  for (const [path, file] of files) {
    const zipPath = attachmentZipPath(path);
    if (!zipPath) continue;
    const bytes = await fileBytes(source.files, file, path);
    if (bytes) await zip.add(zipPath, bytes);
    else missing.push(zipPath);
  }
  if (missing.length) {
    await zip.add("missing.txt", `以下附件未能导出：\n${missing.join("\n")}\n`);
  }
  zip.finish();
  return { name: `${safeName(pageName(root))}.zip`, type: "application/zip", body: blob(), missing };
}

/** One-shot helper for exporting a page tree as a single offline share HTML. */
export async function exportOfflineShareHtml(
  source: ExportSource,
  rootId: string,
  options: { viewId?: string } = {},
): Promise<{ file: ExportFile; pageCount: number }> {
  const exportPage = await exportPages(source, rootId);
  const file = await buildExport(source, exportPage, "html", options);
  return { file, pageCount: exportPage.entries.length };
}
