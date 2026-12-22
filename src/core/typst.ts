import { orderedBlocks } from "./block-tree";
import { inlinePlainText } from "./inline-content";
import type { Block, BlockTree, LoadedNotePage } from "./types";

export const DEFAULT_TYPST_MAIN_FILE = "main.typ";
export const MAX_TYPST_SOURCE_BYTES = 512 * 1024;

export const DEFAULT_TYPST_STARTER = `#set page(paper: "a4", margin: 2cm, numbering: "1 / 1")
#set heading(numbering: "1.1")

#align(left)[
  #text(size: 20pt, weight: "bold")[未命名 Typst 文档]
  #v(2pt)
  #text(size: 9.5pt, fill: luma(110))[实时增量编译 · 支持数学公式、表格、附件与官方包]
]

#line(length: 100%, stroke: 0.6pt + luma(220))
#v(6pt)

= 概述

直接在这里编写 Typst 正文，右侧会在毫秒内实时更新矢量排版；点击底部 *导出 PDF* 即可下载清晰可缩放的真矢量 PDF。

- 支持 *加粗*、_斜体_ 与行内公式 $E = m c^2$；
- 粘贴或拖入图片、CSV 文件会自动上传并插入引用；
- 支持 \`#import "@preview/..."\` 引用 Typst 官方包。

= 公式与数据表

$ cal(L)(theta) = -1/N sum_(i=1)^N [ y_i log hat(y)_i + (1 - y_i) log(1 - hat(y)_i) ] $

#table(
  columns: (auto, 1fr, 1fr),
  inset: 7pt,
  stroke: 0.5pt + luma(210),
  [*项目*], [*说明*], [*状态*],
  [增量预览], [Web Worker 视口渲染，零主线程阻塞], [就绪],
  [矢量导出], [一键导出 A4 印刷级 PDF], [就绪],
)
`;

/** Sanitize a virtual file path used inside a Typst page (e.g. `main.typ`,
 *  `assets/arch.png`). Strips leading slashes, collapses backslashes, and
 *  forbids `..` traversal segments. */
export function normalizeTypstPath(raw: string, fallback = "file"): string {
  const cleaned = raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .split("/")
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0 && seg !== "." && seg !== "..")
    .join("/");
  return cleaned || fallback;
}

/** Ensure a Typst source filename ends with `.typ`. */
export function normalizeTypstSourceName(raw: string, fallback = DEFAULT_TYPST_MAIN_FILE): string {
  const base = normalizeTypstPath(raw, fallback);
  return /\.typ$/i.test(base) ? base : `${base}.typ`;
}

/** Build the initial `main.typ` source block stored inside a Typst page. */
export function createTypstSourceBlock(
  id: string,
  source = DEFAULT_TYPST_STARTER,
  name = DEFAULT_TYPST_MAIN_FILE,
  order = 1024,
): Block {
  return {
    id,
    kind: "code",
    parent_id: null,
    order,
    language: "typst",
    name: normalizeTypstSourceName(name),
    content: source ? [{ text: source }] : [],
  };
}

/** All `.typ` source blocks on a Typst page, ordered with `main.typ` first. */
export function typstSourceBlocks(tree: BlockTree): Block[] {
  const raw = orderedBlocks(tree, null).filter((block) => block.kind === "code");
  const mainIndex = raw.findIndex((block) => block.name?.toLowerCase() === DEFAULT_TYPST_MAIN_FILE);
  if (mainIndex > 0) {
    const [main] = raw.splice(mainIndex, 1);
    raw.unshift(main);
  }
  return raw;
}

/** Resolve the virtual filename of a Typst source block. */
export function typstSourceName(block: Block, index: number): string {
  if (block.name?.trim()) return normalizeTypstSourceName(block.name);
  return index === 0 ? DEFAULT_TYPST_MAIN_FILE : `module-${index}.typ`;
}

/** All file attachment blocks belonging to a Typst page. */
export function typstAttachmentBlocks(tree: BlockTree): Block[] {
  return orderedBlocks(tree, null).filter((block) => block.kind === "file" && Boolean(block.file));
}

/** Virtual path exposed to Typst (`#image(...)`, `#csv(...)`, `#json(...)`) for
 *  a page attachment block. */
export function typstAttachmentVirtualPath(block: Block): string {
  const preferred = block.name?.trim() || block.file?.name?.trim() || "attachment";
  return normalizeTypstPath(preferred, "attachment");
}

/** Extract a human-readable title from Typst source when `page.title` is empty,
 *  avoiding raw `#set page(...)` preamble lines in sidebars, tabs, and PDF filenames. */
export function extractTypstTitle(source: string, maxChars = 60): string {
  const lines = source.split(/\r?\n/);
  // 1. Prefer `#let title = "..."` or `#text(...)[Title]` before first heading
  for (const raw of lines) {
    const line = raw.trim();
    const letMatch = /^#let\s+title\s*=\s*"([^"]+)"/.exec(line);
    if (letMatch?.[1]?.trim()) return clipTypstTitle(letMatch[1].trim(), maxChars);
    const textMatch = /^#text\([^)]*weight:\s*"bold"[^)]*\)\[([^\]]+)\]/.exec(line);
    if (textMatch?.[1]?.trim()) return clipTypstTitle(textMatch[1].trim(), maxChars);
  }
  // 2. Fall back to the first `= Heading`
  for (const raw of lines) {
    const headingMatch = /^=+\s+(.+)$/.exec(raw.trim());
    if (headingMatch?.[1]?.trim()) return clipTypstTitle(headingMatch[1].trim(), maxChars);
  }
  // 3. Fall back to first plain content line (skipping comments and `#...` directives)
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("//") || line.startsWith("#") || line === "]" || line === ")" || line === "}") continue;
    return clipTypstTitle(line, maxChars);
  }
  return "";
}

function clipTypstTitle(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars - 1).trimEnd()}…` : text;
}

/** Extract the main `.typ` source text of a Typst page. */
export function typstMainSourceText(page: Pick<LoadedNotePage, "block_tree">): string {
  const sources = typstSourceBlocks(page.block_tree);
  if (sources.length) return inlinePlainText(sources[0].content);
  const first = orderedBlocks(page.block_tree, null)[0];
  return first ? inlinePlainText(first.content) : "";
}

/** Serialize a Typst page to readable Markdown (for Agent `read_page`, search
 *  excerpts, and Markdown exports). */
export function typstPageToMarkdown(page: Pick<LoadedNotePage, "block_tree">): string {
  const sources = typstSourceBlocks(page.block_tree);
  if (!sources.length) return "";
  if (sources.length === 1) {
    const text = inlinePlainText(sources[0].content);
    return `\`\`\`typst\n${text}\n\`\`\``;
  }
  return sources
    .map((block, index) => {
      const name = typstSourceName(block, index);
      const text = inlinePlainText(block.content);
      return `<!-- ${name} -->\n\`\`\`typst\n${text}\n\`\`\``;
    })
    .join("\n\n");
}

/** Generate a clean Typst insertion snippet for an uploaded/selected attachment. */
export function typstAttachmentSnippet(virtualPath: string, mimeType = ""): string {
  const escaped = virtualPath.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const lower = virtualPath.toLowerCase();
  if (mimeType.startsWith("image/") || /\.(png|jpe?g|gif|svg|webp)$/i.test(lower)) {
    return `\n#image("${escaped}", width: 85%)\n`;
  }
  if (lower.endsWith(".csv")) {
    return `\n#let rows = csv("${escaped}")\n`;
  }
  if (lower.endsWith(".json")) {
    return `\n#let data = json("${escaped}")\n`;
  }
  if (lower.endsWith(".bib") || lower.endsWith(".yml") || lower.endsWith(".yaml")) {
    return `\n#bibliography("${escaped}")\n`;
  }
  if (lower.endsWith(".typ")) {
    return `\n#import "${escaped}": *\n`;
  }
  return `\n#read("${escaped}")\n`;
}

/** Ensure a new virtual filename does not collide with existing names. */
export function uniqueTypstPath(desired: string, existing: Iterable<string>): string {
  const taken = new Set([...existing].map((name) => name.toLowerCase()));
  const clean = normalizeTypstPath(desired, "file");
  if (!taken.has(clean.toLowerCase())) return clean;
  const dot = clean.lastIndexOf(".");
  const stem = dot > 0 ? clean.slice(0, dot) : clean;
  const ext = dot > 0 ? clean.slice(dot) : "";
  for (let i = 2; i < 1000; i++) {
    const candidate = `${stem}-${i}${ext}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}
