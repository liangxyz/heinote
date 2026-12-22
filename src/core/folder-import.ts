import { BLOCK_ORDER_STEP, createBlock } from "./block-tree";
import { decodeHtmlEntities } from "./html-entities";
import { normalizeInlineContent } from "./inline-content";
import { prepareMarkdownPage } from "./markdown-import";
import { tableFromCells } from "./simple-table";
import type { Block, BlockKind, BlockTree, InlineContent, InlineRun, SourceFileMeta } from "./types";

type RunMarks = NonNullable<InlineRun["marks"]>;

/* Local folder & multi-type text import: shared pure logic for both browser
   preview/fast-import and server worker execution. Keeps Scheme A crisp:
   notes, plain text (UTF-8 / UTF-16 / GB18030), HTML, and source/config files
   turn into clean pages preserving directory hierarchy; system noise and
   binary assets are filtered and reported clearly. */

export const MAX_IMPORT_TEXT_BYTES = 10 * 1024 * 1024;
export const MAX_EXTENSIONLESS_TEXT_BYTES = 2 * 1024 * 1024;
export const MAX_FOLDER_IMPORT_FILES = 10_000;
const TXT_MAX_LINE_BLOCKS = 2000;
const CODE_MAX_BLOCK_CHARS = 200_000;
const BINARY_SAMPLE_BYTES = 65_536;

export type ImportFileKind = "markdown" | "text" | "code" | "html" | "extensionless" | "binary";
export type ResolvedImportKind = "markdown" | "text" | "code" | "html";

export interface ImportFileClassification {
  kind: ImportFileKind;
  language?: string;
  ext: string;
}

export interface FolderEntryInput {
  path: string;
  size: number;
}

export interface PlannedFolderFile {
  originalPath: string;
  relativePath: string;
  kind: Exclude<ImportFileKind, "binary">;
  language?: string;
  size: number;
}

export interface FolderImportPlan {
  rootName: string;
  hasSingleRoot: boolean;
  entries: PlannedFolderFile[];
  ignoredCount: number;
  skippedBinaryCount: number;
  skippedBinaryExts: string[];
  skippedTooLarge: string[];
  counts: {
    markdown: number;
    text: number;
    code: number;
    html: number;
    total: number;
  };
}

export interface DecodedTextResult {
  ok: true;
  text: string;
  encoding: "utf-8" | "utf-16le" | "utf-16be" | "gb18030";
}

export interface BinaryRejectResult {
  ok: false;
  reason: "binary";
}

export interface PreparedImportPage {
  title: string;
  blockTree: BlockTree;
  kind: ResolvedImportKind;
  encoding: DecodedTextResult["encoding"];
  sourceFile?: SourceFileMeta;
}

const IGNORED_SEGMENTS = new Set([
  "__macosx",
  "node_modules",
  "__pycache__",
  "thumbs.db",
  "desktop.ini",
  "$recycle.bin",
  "system volume information",
  "onenote_recyclebin",
]);

const MARKDOWN_EXTS = new Set(["md", "markdown", "mdown", "mkd"]);
const PLAIN_TEXT_EXTS = new Set(["txt", "text", "rst", "org", "adoc", "asciidoc"]);
const HTML_EXTS = new Set(["html", "htm", "xhtml"]);

const CODE_EXT_LANGUAGE: Record<string, string> = {
  sql: "sql",
  php: "php",
  phtml: "php",
  json: "json",
  jsonc: "json",
  json5: "json",
  jsonl: "json",
  xml: "xml",
  plist: "xml",
  xaml: "xml",
  xsl: "xml",
  xsd: "xml",
  rss: "xml",
  atom: "xml",
  vue: "xml",
  svelte: "xml",
  astro: "xml",
  yaml: "yaml",
  yml: "yaml",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "typescript",
  py: "python",
  pyw: "python",
  pyi: "python",
  go: "go",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  hxx: "cpp",
  cs: "csharp",
  rb: "ruby",
  rake: "ruby",
  gemspec: "ruby",
  swift: "swift",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  fish: "bash",
  ksh: "bash",
  bat: "bash",
  cmd: "bash",
  ps1: "bash",
  css: "css",
  scss: "css",
  sass: "css",
  less: "css",
  diff: "diff",
  patch: "diff",
  mmd: "mermaid",
  mermaid: "mermaid",
  puml: "plantuml",
  plantuml: "plantuml",
  csv: "plain text",
  tsv: "plain text",
  ini: "plain text",
  conf: "plain text",
  cfg: "plain text",
  cnf: "plain text",
  toml: "plain text",
  properties: "plain text",
  props: "plain text",
  env: "plain text",
  log: "plain text",
  lua: "plain text",
  pl: "plain text",
  pm: "plain text",
  r: "plain text",
  scala: "plain text",
  dart: "plain text",
  ex: "plain text",
  exs: "plain text",
  erl: "plain text",
  hs: "plain text",
  clj: "plain text",
  groovy: "plain text",
  gradle: "plain text",
  cmake: "plain text",
  mk: "plain text",
  tf: "plain text",
  hcl: "plain text",
  proto: "plain text",
  graphql: "plain text",
  gql: "plain text",
  nginx: "plain text",
  vim: "plain text",
  asm: "plain text",
  s: "plain text",
};

const EXTENSIONLESS_CODE_NAMES: Record<string, string> = {
  makefile: "bash",
  dockerfile: "bash",
  justfile: "bash",
  procfile: "plain text",
  vagrantfile: "ruby",
  gemfile: "ruby",
  rakefile: "ruby",
  cmakelists: "plain text",
};

export function normalizeImportPath(rawPath: string): string {
  return rawPath.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
}

/** Filters OS junk, hidden dotfiles/dotdirs, dependency directories, and editor lock files. */
export function isIgnoredImportPath(rawPath: string): boolean {
  const path = normalizeImportPath(rawPath);
  if (!path) return true;
  const segments = path.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") return true;
    if (segment.startsWith(".")) return true;
    if (IGNORED_SEGMENTS.has(segment.toLowerCase())) return true;
  }
  const base = segments[segments.length - 1];
  const lowerBase = base.toLowerCase();
  if (base.startsWith("~$")) return true;
  if (lowerBase.endsWith(".tmp") || lowerBase.endsWith(".swp") || lowerBase.endsWith(".swo") || lowerBase.endsWith("~")) {
    return true;
  }
  return false;
}

export function classifyImportFile(rawPath: string, size?: number): ImportFileClassification {
  const path = normalizeImportPath(rawPath);
  const base = path.split("/").at(-1) ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) {
    const knownCode = EXTENSIONLESS_CODE_NAMES[base.toLowerCase()];
    if (knownCode) return { kind: "code", language: knownCode, ext: "" };
    if (size !== undefined && size > MAX_EXTENSIONLESS_TEXT_BYTES) {
      return { kind: "binary", ext: "" };
    }
    return { kind: "extensionless", ext: "" };
  }
  const ext = base.slice(dot + 1).toLowerCase();
  if (MARKDOWN_EXTS.has(ext)) return { kind: "markdown", ext };
  if (PLAIN_TEXT_EXTS.has(ext)) return { kind: "text", ext };
  if (HTML_EXTS.has(ext)) return { kind: "html", ext };
  const lang = CODE_EXT_LANGUAGE[ext];
  if (lang) return { kind: "code", language: lang, ext };
  return { kind: "binary", ext };
}

/* ── Encoding detection & binary guard ─────────────────────────────────── */

const utf8Fatal = new TextDecoder("utf-8", { fatal: true });
const utf8Loose = new TextDecoder("utf-8");
let utf16leDecoder: TextDecoder | null | undefined;
let utf16beDecoder: TextDecoder | null | undefined;
let gb18030Fatal: TextDecoder | null | undefined;
let gb18030Loose: TextDecoder | null | undefined;

function getDecoder(
  cache: "utf16le" | "utf16be" | "gb18030Fatal" | "gb18030Loose",
): TextDecoder | null {
  const make = (label: string, fatal = false): TextDecoder | null => {
    try { return new TextDecoder(label, { fatal }); } catch { return null; }
  };
  if (cache === "utf16le") return (utf16leDecoder ??= make("utf-16le"));
  if (cache === "utf16be") return (utf16beDecoder ??= make("utf-16be"));
  if (cache === "gb18030Fatal") return (gb18030Fatal ??= make("gb18030", true));
  return (gb18030Loose ??= make("gb18030", false));
}

/** Rejects NUL bytes and heavy C0 control-byte noise before decoding as text. */
export function isLikelyBinary(bytes: Uint8Array): boolean {
  const len = Math.min(bytes.length, BINARY_SAMPLE_BYTES);
  if (len === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < len; i += 1) {
    const b = bytes[i];
    if (b === 0x00) return true;
    if ((b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0c && b !== 0x0b && b !== 0x1b) || b === 0x7f) {
      suspicious += 1;
    }
  }
  return suspicious / len > 0.1;
}

function normalizeDecodedText(text: string): string {
  return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

/** Auto-detects UTF-8 / UTF-8 BOM / UTF-16 BOM / GB18030(GBK), rejecting binary payloads. */
export function decodeTextBytes(bytes: Uint8Array): DecodedTextResult | BinaryRejectResult {
  if (bytes.length === 0) return { ok: true, text: "", encoding: "utf-8" };

  // BOM checks first (UTF-16 legitimately contains NUL bytes).
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    const slice = bytes.subarray(3);
    if (isLikelyBinary(slice)) return { ok: false, reason: "binary" };
    return { ok: true, text: normalizeDecodedText(utf8Loose.decode(slice)), encoding: "utf-8" };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    const dec = getDecoder("utf16le");
    if (dec) return { ok: true, text: normalizeDecodedText(dec.decode(bytes.subarray(2))), encoding: "utf-16le" };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const dec = getDecoder("utf16be");
    if (dec) return { ok: true, text: normalizeDecodedText(dec.decode(bytes.subarray(2))), encoding: "utf-16be" };
  }

  if (isLikelyBinary(bytes)) return { ok: false, reason: "binary" };

  try {
    return { ok: true, text: normalizeDecodedText(utf8Fatal.decode(bytes)), encoding: "utf-8" };
  } catch {
    const strictGb = getDecoder("gb18030Fatal");
    if (strictGb) {
      try {
        return { ok: true, text: normalizeDecodedText(strictGb.decode(bytes)), encoding: "gb18030" };
      } catch { /* fall through to loose GB18030 */ }
    }
    const looseGb = getDecoder("gb18030Loose");
    if (looseGb) {
      return { ok: true, text: normalizeDecodedText(looseGb.decode(bytes)), encoding: "gb18030" };
    }
    return { ok: true, text: normalizeDecodedText(utf8Loose.decode(bytes)), encoding: "utf-8" };
  }
}

/* ── Block converters (.txt / code / .html) ────────────────────────────── */

function blocksToTree(blocks: Block[]): BlockTree {
  const by_id: Record<string, Block> = {};
  for (const block of blocks) by_id[block.id] = block;
  return { by_id };
}

/** Converts plain text verbatim into `text` blocks without interpreting Markdown syntax. */
export function plainTextToBlockTree(rawText: string, idFactory: () => string): BlockTree {
  const normalized = rawText.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const trimmedTrailing = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  if (!trimmedTrailing) {
    return blocksToTree([createBlock(idFactory(), "text", { parent_id: null, order: BLOCK_ORDER_STEP })]);
  }
  const lines = trimmedTrailing.split("\n");
  const blocks: Block[] = [];
  if (lines.length <= TXT_MAX_LINE_BLOCKS) {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      blocks.push(createBlock(idFactory(), "text", {
        parent_id: null,
        order: (i + 1) * BLOCK_ORDER_STEP,
        content: line ? [{ text: line }] : [],
      }));
    }
  } else {
    const chunkLines = Math.ceil(lines.length / TXT_MAX_LINE_BLOCKS);
    for (let i = 0; i < lines.length; i += chunkLines) {
      const chunk = lines.slice(i, i + chunkLines).join("\n");
      blocks.push(createBlock(idFactory(), "text", {
        parent_id: null,
        order: (blocks.length + 1) * BLOCK_ORDER_STEP,
        content: chunk ? [{ text: chunk }] : [],
      }));
    }
  }
  return blocksToTree(blocks);
}

/** Converts source/config files into verbatim code blocks with language metadata. */
export function codeToBlockTree(rawText: string, language: string, idFactory: () => string): BlockTree {
  const normalized = rawText.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const body = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  if (body.length <= CODE_MAX_BLOCK_CHARS) {
    return blocksToTree([createBlock(idFactory(), "code", {
      parent_id: null,
      order: BLOCK_ORDER_STEP,
      language,
      content: body ? [{ text: body }] : [],
    })]);
  }
  const lines = body.split("\n");
  const blocks: Block[] = [];
  let buf: string[] = [];
  let size = 0;
  const flush = () => {
    if (!buf.length) return;
    blocks.push(createBlock(idFactory(), "code", {
      parent_id: null,
      order: (blocks.length + 1) * BLOCK_ORDER_STEP,
      language,
      content: [{ text: buf.join("\n") }],
    }));
    buf = [];
    size = 0;
  };
  for (const line of lines) {
    if (size + line.length + 1 > CODE_MAX_BLOCK_CHARS && buf.length) flush();
    buf.push(line);
    size += line.length + 1;
  }
  flush();
  return blocksToTree(blocks);
}

function safeHtmlHref(raw: string): string | undefined {
  const trimmed = decodeHtmlEntities(raw).trim();
  if (/^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed)) return trimmed;
  return undefined;
}

function parseInlineHtml(fragment: string): InlineContent {
  const runs: InlineRun[] = [];
  const stack: Array<{ tag: string; marks: RunMarks }> = [];
  const tokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)([^>]*)>|([^<]+)/g;

  const activeMarks = (): RunMarks | undefined => {
    let merged: RunMarks | undefined;
    for (const entry of stack) {
      merged = merged ? { ...merged, ...entry.marks } : { ...entry.marks };
    }
    return merged && Object.keys(merged).length ? merged : undefined;
  };

  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(fragment)) !== null) {
    if (match[4] !== undefined) {
      const decoded = decodeHtmlEntities(match[4]).replace(/[ \t\r\n]+/g, " ");
      if (decoded) {
        const marks = activeMarks();
        runs.push(marks ? { text: decoded, marks } : { text: decoded });
      }
      continue;
    }
    const closing = match[1] === "/";
    const tag = match[2].toLowerCase();
    const attrs = match[3] ?? "";
    if (tag === "br" && !closing) {
      runs.push({ text: "\n" });
      continue;
    }
    if (closing) {
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].tag === tag) {
          stack.splice(i, 1);
          break;
        }
      }
      continue;
    }
    if (tag === "strong" || tag === "b") stack.push({ tag, marks: { bold: true } });
    else if (tag === "em" || tag === "i") stack.push({ tag, marks: { italic: true } });
    else if (tag === "code" || tag === "kbd" || tag === "samp") stack.push({ tag, marks: { code: true } });
    else if (tag === "s" || tag === "del" || tag === "strike") stack.push({ tag, marks: { strike: true } });
    else if (tag === "a") {
      const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
      const href = safeHtmlHref(hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? "");
      stack.push({ tag, marks: href ? { link: href } : {} });
    }
  }

  const normalized = normalizeInlineContent(runs);
  // Trim leading/trailing plain spaces on block boundaries.
  if (normalized.length) {
    const first = normalized[0];
    if (!first.mention) first.text = first.text.replace(/^[ \t]+/, "");
    const last = normalized[normalized.length - 1];
    if (!last.mention) last.text = last.text.replace(/[ \t]+$/, "");
  }
  return normalized.filter((r) => r.mention || r.text.length > 0);
}

function stripTagsToCode(fragment: string): string {
  return decodeHtmlEntities(
    fragment
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:p|div|li|tr)>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  ).replace(/\r\n?/g, "\n");
}

/** Converts HTML into readable blocks (headings, paragraphs, lists, tables, code blocks),
 *  falling back losslessly to an `html` code block when no readable prose exists. */
export function htmlToBlockTree(rawHtml: string, idFactory: () => string): BlockTree {
  const normalized = rawHtml.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const cleaned = normalized
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, "");

  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(cleaned);
  const body = bodyMatch ? bodyMatch[1] : cleaned.replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "");

  const blocks: Block[] = [];
  const push = (kind: BlockKind, content: InlineContent, extra: Partial<Block> = {}) => {
    blocks.push(createBlock(idFactory(), kind, {
      parent_id: null,
      order: (blocks.length + 1) * BLOCK_ORDER_STEP,
      content,
      ...extra,
    }));
  };

  const pushParagraphHtml = (chunk: string, kind: BlockKind = "text") => {
    const segments = chunk.split(/<br\s*\/?>/gi);
    for (const segment of segments) {
      const content = parseInlineHtml(segment);
      if (content.length) push(kind, content);
    }
  };

  // Tokenize top-level structural HTML elements while preserving order.
  const blockRe = /<(pre|table|blockquote|ul|ol|h[1-6]|p|div|section|article|header|footer|aside|dt|dd)\b[^>]*>[\s\S]*?<\/\1>|<hr\b[^>]*\/?>/gi;
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = blockRe.exec(body)) !== null) {
    if (match.index > cursor) {
      pushParagraphHtml(body.slice(cursor, match.index));
    }
    cursor = match.index + match[0].length;
    const raw = match[0];
    const tag = (match[1] ?? "hr").toLowerCase();

    if (tag === "hr") {
      push("divider", []);
      continue;
    }
    const inner = raw.replace(/^<[^>]+>/, "").replace(/<\/[^>]+>$/, "");

    if (tag === "pre") {
      const langMatch = /<code\b[^>]*class=["'][^"']*language-([a-z0-9_+-]+)/i.exec(inner);
      const code = stripTagsToCode(inner).replace(/^\n+|\n+$/g, "");
      if (code) push("code", [{ text: code }], { language: langMatch?.[1]?.toLowerCase() ?? "plain text" });
      continue;
    }
    if (tag === "table") {
      const rows: InlineContent[][] = [];
      let hasHeader = false;
      const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
      let trMatch: RegExpExecArray | null;
      while ((trMatch = trRe.exec(inner)) !== null) {
        const cells: InlineContent[] = [];
        const cellRe = /<(th|td)\b[^>]*>([\s\S]*?)<\/\1>/gi;
        let cellMatch: RegExpExecArray | null;
        while ((cellMatch = cellRe.exec(trMatch[1])) !== null) {
          if (cellMatch[1].toLowerCase() === "th" && rows.length === 0) hasHeader = true;
          cells.push(parseInlineHtml(cellMatch[2]));
        }
        if (cells.length) rows.push(cells);
      }
      if (rows.length) {
        push("table", [], { table: tableFromCells(rows, idFactory, { headerRow: hasHeader }) });
      }
      continue;
    }
    if (tag === "ul" || tag === "ol") {
      const itemKind: BlockKind = tag === "ol" ? "numbered" : "bullet";
      const liRe = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;
      let liMatch: RegExpExecArray | null;
      while ((liMatch = liRe.exec(inner)) !== null) {
        const content = parseInlineHtml(liMatch[1]);
        if (content.length) push(itemKind, content);
      }
      continue;
    }
    if (tag === "blockquote") {
      pushParagraphHtml(inner, "quote");
      continue;
    }
    if (/^h[1-6]$/.test(tag)) {
      const level = Math.min(5, Number(tag[1]));
      const content = parseInlineHtml(inner);
      if (content.length) push(`heading${level}` as BlockKind, content);
      continue;
    }
    // Container or paragraph: recurse if it contains nested structural blocks.
    if (/<(?:h[1-6]|p|pre|table|ul|ol|blockquote|hr|div)\b/i.test(inner)) {
      const nested = htmlToBlockTree(inner, idFactory);
      for (const b of Object.values(nested.by_id).sort((a, b2) => a.order - b2.order)) {
        blocks.push({ ...b, order: (blocks.length + 1) * BLOCK_ORDER_STEP });
      }
    } else {
      pushParagraphHtml(inner);
    }
  }

  if (cursor < body.length) {
    pushParagraphHtml(body.slice(cursor));
  }

  if (!blocks.length) {
    return codeToBlockTree(normalized, "html", idFactory);
  }
  return blocksToTree(blocks);
}

/* ── Unified single-file page preparation ──────────────────────────────── */

export function titleFromImportFileName(fileName: string, kind: ResolvedImportKind): string {
  const base = normalizeImportPath(fileName).split("/").at(-1)?.trim() ?? "";
  if (!base) return "未命名笔记";
  if (kind === "code") return base;
  const dot = base.lastIndexOf(".");
  const stripped = dot > 0 ? base.slice(0, dot).trim() : base;
  return stripped || base;
}

/** Converts raw file bytes into a ready-to-save HeiNote page, or `null` if binary/unsupported. */
export function prepareImportedFilePage(
  fileName: string,
  bytes: Uint8Array,
  idFactory: () => string,
): PreparedImportPage | null {
  const classification = classifyImportFile(fileName, bytes.byteLength);
  if (classification.kind === "binary") return null;

  const decoded = decodeTextBytes(bytes);
  if (!decoded.ok) return null;

  const baseName = normalizeImportPath(fileName).split("/").at(-1)?.trim() ?? "";

  if (classification.kind === "markdown") {
    const { title, blockTree } = prepareMarkdownPage(fileName, decoded.text, idFactory);
    return { title, blockTree, kind: "markdown", encoding: decoded.encoding };
  }
  if (classification.kind === "html") {
    const title = titleFromImportFileName(fileName, "html");
    const blockTree = htmlToBlockTree(decoded.text, idFactory);
    return { title, blockTree, kind: "html", encoding: decoded.encoding };
  }
  if (classification.kind === "code") {
    const title = titleFromImportFileName(fileName, "code");
    const blockTree = codeToBlockTree(decoded.text, classification.language ?? "plain text", idFactory);
    const sourceFile: SourceFileMeta | undefined = baseName ? { name: baseName.slice(0, 500), kind: "code" } : undefined;
    return { title, blockTree, kind: "code", encoding: decoded.encoding, ...(sourceFile ? { sourceFile } : {}) };
  }
  // Plain text (.txt, .rst, ...) or readable extensionless file.
  const title = titleFromImportFileName(fileName, "text");
  const blockTree = plainTextToBlockTree(decoded.text, idFactory);
  const sourceFile: SourceFileMeta | undefined = classification.kind === "text" && baseName
    ? { name: baseName.slice(0, 500), kind: "text" }
    : undefined;
  return { title, blockTree, kind: "text", encoding: decoded.encoding, ...(sourceFile ? { sourceFile } : {}) };
}

/* ── Folder planning ───────────────────────────────────────────────────── */

export function planFolderImport(entries: ReadonlyArray<FolderEntryInput>): FolderImportPlan {
  let ignoredCount = 0;
  let skippedBinaryCount = 0;
  const binaryExtCounts = new Map<string, number>();
  const skippedTooLarge: string[] = [];
  const candidates: Array<{ path: string; kind: Exclude<ImportFileKind, "binary">; language?: string; size: number }> = [];
  let commonRoot: string | undefined;

  for (const raw of entries) {
    const path = normalizeImportPath(raw.path);
    if (isIgnoredImportPath(path)) {
      ignoredCount += 1;
      continue;
    }
    const segments = path.split("/");
    if (segments.length === 1) {
      commonRoot = "";
    } else if (commonRoot === undefined) {
      commonRoot = segments[0];
    } else if (commonRoot !== segments[0]) {
      commonRoot = "";
    }

    const classification = classifyImportFile(path, raw.size);
    if (classification.kind === "binary") {
      skippedBinaryCount += 1;
      const extLabel = classification.ext ? `.${classification.ext}` : "无扩展名";
      binaryExtCounts.set(extLabel, (binaryExtCounts.get(extLabel) ?? 0) + 1);
      continue;
    }
    if (raw.size > MAX_IMPORT_TEXT_BYTES) {
      skippedTooLarge.push(path);
      continue;
    }
    candidates.push({
      path,
      kind: classification.kind,
      language: classification.language,
      size: raw.size,
    });
  }

  const hasSingleRoot = Boolean(commonRoot);
  const strip = hasSingleRoot ? `${commonRoot}/` : "";
  const counts = { markdown: 0, text: 0, code: 0, html: 0, total: 0 };
  const planned: PlannedFolderFile[] = candidates
    .map((item) => {
      const relativePath = strip && item.path.startsWith(strip) ? item.path.slice(strip.length) : item.path;
      if (item.kind === "markdown") counts.markdown += 1;
      else if (item.kind === "code") counts.code += 1;
      else if (item.kind === "html") counts.html += 1;
      else counts.text += 1;
      counts.total += 1;
      return {
        originalPath: item.path,
        relativePath,
        kind: item.kind,
        ...(item.language ? { language: item.language } : {}),
        size: item.size,
      };
    })
    .filter((item) => item.relativePath.length > 0)
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  const skippedBinaryExts = [...binaryExtCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([ext]) => ext);

  return {
    rootName: commonRoot || "",
    hasSingleRoot,
    entries: planned,
    ignoredCount,
    skippedBinaryCount,
    skippedBinaryExts,
    skippedTooLarge,
    counts,
  };
}
