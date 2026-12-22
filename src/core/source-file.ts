import { orderedBlocks, pageName } from "./block-tree";
import { safeName, splitFileName } from "./export-names";
import { classifyImportFile } from "./folder-import";
import { inlinePlainText } from "./inline-content";
import { tableGrid } from "./simple-table";
import { DEFAULT_TYPST_MAIN_FILE, typstMainSourceText, typstSourceBlocks, typstSourceName } from "./typst";
import type { Block, BlockTree, InlineContent, NotePage } from "./types";

/* Raw source-file detection and lossless plain-text export (Issue #29).
   Shared across browser single-page export, browser ZIP subtree export,
   server full-workspace ZIP export, and Agent `/api/v1/pages/:id/raw`. */

export type SourceFileMode = "code" | "text" | "typst";

export interface SourceFileSpec {
  /** Safe download/archive filename with extension, e.g. `stevedb.sql`, `readme.txt`, `Makefile`. */
  fileName: string;
  /** Lowercase extension with leading dot (e.g. `.sql`, `.txt`, `.typ`), or `""` for extensionless code files. */
  ext: string;
  /** Compact label suffix shown in UI, e.g. `.sql`, `.txt`, `.typ`, or `Makefile`. */
  labelSuffix: string;
  /** UTF-8 MIME type suitable for download blobs and HTTP responses. */
  mimeType: string;
  /** Serialization strategy matching how the file was imported or authored. */
  mode: SourceFileMode;
}

const SOURCE_MIMES: Record<string, string> = {
  ".json": "application/json;charset=utf-8",
  ".jsonc": "application/json;charset=utf-8",
  ".json5": "application/json;charset=utf-8",
  ".jsonl": "application/json;charset=utf-8",
  ".xml": "application/xml;charset=utf-8",
  ".svg": "image/svg+xml;charset=utf-8",
  ".csv": "text/csv;charset=utf-8",
  ".tsv": "text/tab-separated-values;charset=utf-8",
  ".yaml": "application/yaml;charset=utf-8",
  ".yml": "application/yaml;charset=utf-8",
  ".css": "text/css;charset=utf-8",
  ".js": "text/javascript;charset=utf-8",
  ".mjs": "text/javascript;charset=utf-8",
  ".cjs": "text/javascript;charset=utf-8",
  ".sql": "application/sql;charset=utf-8",
};

const INVISIBLE_WS_RE = /[\s\u200B-\u200D\u2060\uFEFF]+/g;
const EDGE_INVISIBLE_WS_RE = /^[\s\u200B-\u200D\u2060\uFEFF]+|[\s\u200B-\u200D\u2060\uFEFF]+$/g;
/** Plain-text extensions recognized on legacy pages without `source_file` metadata
 *  when explicitly present in the title (excludes `.org` to avoid domain titles). */
const LEGACY_TEXT_EXTS = new Set(["txt", "text", "rst", "adoc", "asciidoc"]);

function mimeForSourceExt(ext: string): string {
  return SOURCE_MIMES[ext.toLowerCase()] ?? "text/plain;charset=utf-8";
}

function cleanTitle(page: NotePage): string {
  return pageName(page).replace(EDGE_INVISIBLE_WS_RE, "");
}

function hasVisibleText(text: string): boolean {
  return text.replace(INVISIBLE_WS_RE, "").length > 0;
}

function isEmptyPlaceholderBlock(block: Block): boolean {
  if (block.kind !== "text") return false;
  if (block.file || block.table || block.embed) return false;
  for (const run of block.content ?? []) {
    if (run.mention) return false;
    if (hasVisibleText(run.text)) return false;
  }
  return true;
}

/** Legacy compatibility: recognizes pages imported before `source_file` existed
 *  (document whose title has a known source/config filename and whose body
 *  contains at least one `code` block, even if user remarks or other blocks
 *  were mixed in later). */
function hasCodeBlock(tree: BlockTree): boolean {
  for (const block of Object.values(tree.by_id)) {
    if (block.kind === "code") return true;
  }
  return false;
}

/** Resolves the download filename when `page.source_file` metadata is present,
 *  respecting user renames while never dropping or duplicating the extension. */
function fileNameFromMetadata(page: NotePage, metaName: string, metaKind: "code" | "text"): string {
  const safeMeta = safeName(metaName);
  const { ext: origExt } = splitFileName(safeMeta);
  const currentTitle = cleanTitle(page);
  if (!currentTitle || currentTitle === "未命名笔记") return safeMeta;
  const safeTitle = safeName(currentTitle);
  if (!origExt) return safeTitle;
  if (safeTitle.toLowerCase().endsWith(origExt.toLowerCase())) return safeTitle;
  // If a code page was renamed to another recognized code extension (e.g. `.js` -> `.ts`), honor it.
  if (metaKind === "code" && classifyImportFile(safeTitle).kind === "code" && splitFileName(safeTitle).ext) {
    return safeTitle;
  }
  const maxStem = Math.max(1, 120 - origExt.length);
  return `${safeTitle.slice(0, maxStem)}${origExt}`;
}

/** Determines whether `page` is eligible for raw source-file export.
 *  Returns `null` for ordinary notes, databases, canvases, slides, apps, etc. */
export function resolveSourceFileExport(page: NotePage): SourceFileSpec | null {
  if (page.kind === "typst") {
    const rawTitle = cleanTitle(page);
    const base = rawTitle && rawTitle !== "未命名笔记" ? rawTitle : DEFAULT_TYPST_MAIN_FILE;
    const withExt = /\.typ$/i.test(base) ? base : `${base}.typ`;
    const fileName = safeName(withExt);
    return {
      fileName,
      ext: ".typ",
      labelSuffix: ".typ",
      mimeType: "text/plain;charset=utf-8",
      mode: "typst",
    };
  }

  if (page.kind !== "document") return null;

  if (page.source_file?.name) {
    const fileName = fileNameFromMetadata(page, page.source_file.name, page.source_file.kind);
    const ext = splitFileName(fileName).ext.toLowerCase();
    return {
      fileName,
      ext,
      labelSuffix: ext || fileName,
      mimeType: mimeForSourceExt(ext),
      mode: page.source_file.kind,
    };
  }

  if (!page.block_tree) return null;
  const rawTitle = cleanTitle(page);
  if (!rawTitle || rawTitle === "未命名笔记") return null;
  const classified = classifyImportFile(rawTitle);
  let mode: "code" | "text" | null = null;
  if (classified.kind === "code" && hasCodeBlock(page.block_tree)) {
    mode = "code";
  } else if (classified.kind === "text" && LEGACY_TEXT_EXTS.has(classified.ext)) {
    mode = "text";
  }
  if (!mode) return null;

  const fileName = safeName(rawTitle);
  const ext = splitFileName(fileName).ext.toLowerCase();
  return {
    fileName,
    ext,
    labelSuffix: ext || fileName,
    mimeType: mimeForSourceExt(ext),
    mode,
  };
}

function runsToPlainText(
  runs: InlineContent | undefined,
  titleOf?: (pageId: string) => string,
): string {
  if (!runs?.length) return "";
  let out = "";
  for (const run of runs) {
    if (run.mention) {
      if (run.mention.kind === "page") {
        out += titleOf?.(run.mention.page_id) || "";
      } else if (run.mention.kind === "date") {
        out += run.mention.date;
      } else if (run.mention.kind === "equation") {
        out += run.mention.expression;
      } else {
        out += run.mention.file.name || "";
      }
      continue;
    }
    out += run.text;
  }
  return out;
}

function blockToPlainText(
  block: Block,
  titleOf?: (pageId: string) => string,
): string {
  if (block.kind === "code") return inlinePlainText(block.content);
  if (block.kind === "table" && block.table) {
    const { columns, rows } = tableGrid(block.table);
    return rows
      .map((row) => columns.map((col) => runsToPlainText(row.cells[col.id], titleOf)).join("\t"))
      .join("\n");
  }
  if (block.kind === "file") {
    const caption = runsToPlainText(block.content, titleOf).trim();
    return caption || block.file?.name || "";
  }
  if (block.kind === "divider") return "---";
  return runsToPlainText(block.content, titleOf);
}

function flattenBlocksInOrder(tree: BlockTree): Block[] {
  const out: Block[] = [];
  const seen = new Set<string>();
  const walk = (parentId: string | null) => {
    for (const block of orderedBlocks(tree, parentId)) {
      if (seen.has(block.id)) continue;
      seen.add(block.id);
      out.push(block);
      walk(block.id);
    }
  };
  walk(null);
  return out;
}

/** Extracts raw plain-text content for a source-file page without Markdown title
 *  or code fences. Preserves chunked code blocks seamlessly (`\n` join) and never
 *  silently drops non-code blocks mixed in by the user. */
export function extractSourceFileContent(
  page: NotePage,
  pages?: ReadonlyMap<string, NotePage>,
): string {
  const tree = page.block_tree;
  if (!tree) return "";

  if (page.kind === "typst") {
    const sources = typstSourceBlocks(tree);
    if (!sources.length) return typstMainSourceText({ block_tree: tree });
    if (sources.length === 1) return inlinePlainText(sources[0].content);
    return sources
      .map((block, index) => `// ${typstSourceName(block, index)}\n${inlinePlainText(block.content)}`)
      .join("\n\n");
  }

  const titleOf = pages
    ? (id: string) => {
        const target = pages.get(id);
        return target ? pageName(target) : "";
      }
    : undefined;

  const spec = resolveSourceFileExport(page);
  const mode: SourceFileMode = spec?.mode ?? (page.source_file?.kind ?? "text");
  const blocks = flattenBlocksInOrder(tree);
  if (!blocks.length) return "";

  if (mode === "code") {
    const parts: string[] = [];
    for (const block of blocks) {
      if (block.kind === "code") {
        parts.push(inlinePlainText(block.content));
      } else if (!isEmptyPlaceholderBlock(block)) {
        parts.push(blockToPlainText(block, titleOf));
      }
    }
    return parts.join("\n");
  }

  // Plain-text mode (`.txt`, `.rst`, ...): join every block line-by-line preserving blank lines.
  return blocks.map((block) => blockToPlainText(block, titleOf)).join("\n");
}
