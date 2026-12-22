import type { Block, InlineContent, NotePage, StoredFile } from "../src/core/types.ts";
import { MENTION_CHAR } from "../src/core/inline-content.ts";
import { fail, type Store } from "./store.ts";

export type SharePresentation = "share" | "site";

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
const RESERVED_SLUGS = new Set([
  "api",
  "assets",
  "brand",
  "login",
  "logout",
  "register",
  "admin",
  "oauth",
  "mcp",
  "s",
  "sw",
  "manifest",
  "health",
  "files",
  "public",
  "share-target",
  "llms",
]);

export function normalizeSharePresentation(raw: unknown): SharePresentation {
  return raw === "site" ? "site" : "share";
}

/** Validates and normalizes an optional custom short slug for `/s/<slug>`.
 *  Returns `null` when cleared (`null` or empty string). Throws 400 on invalid input. */
export function normalizeShareSlug(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") fail(400, "短链必须是字符串。", "bad_request");
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized.length < 2 || normalized.length > 48 || !SLUG_RE.test(normalized) || normalized.includes("--")) {
    fail(400, "短链需为 2–48 位小写字母、数字或单个连字符，且不能以连字符开头或结尾。", "bad_request");
  }
  if (RESERVED_SLUGS.has(normalized)) {
    fail(400, `短链 "${normalized}" 为系统保留名称，请换一个。`, "bad_request");
  }
  return normalized;
}

export function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function inlinePlainText(content: InlineContent | undefined, pagesById: Map<string, { title?: string }>): string {
  if (!Array.isArray(content) || !content.length) return "";
  let out = "";
  for (const run of content) {
    if (!run) continue;
    if (run.mention) {
      if (run.mention.kind === "page") {
        const linked = pagesById.get(run.mention.page_id)?.title?.trim();
        if (linked) out += linked;
      } else if (run.mention.kind === "date") {
        out += run.mention.date;
      } else if (run.mention.kind === "equation") {
        out += run.mention.expression;
      }
      continue;
    }
    const piece = typeof run.text === "string" ? run.text.replaceAll(MENTION_CHAR, "") : "";
    out += piece;
  }
  return out;
}

function orderedBlocks(page: Pick<NotePage, "block_tree">): Block[] {
  const byId = page.block_tree?.by_id;
  if (!byId || typeof byId !== "object") return [];
  const children = new Map<string | null, Block[]>();
  for (const block of Object.values(byId)) {
    if (!block) continue;
    const parent = block.parent_id && byId[block.parent_id] ? block.parent_id : null;
    const list = children.get(parent);
    if (list) list.push(block);
    else children.set(parent, [block]);
  }
  for (const list of children.values()) {
    list.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id));
  }
  const result: Block[] = [];
  const visited = new Set<string>();
  const walk = (parentId: string | null) => {
    for (const block of children.get(parentId) ?? []) {
      if (visited.has(block.id)) continue;
      visited.add(block.id);
      result.push(block);
      walk(block.id);
    }
  };
  walk(null);
  return result;
}

function clipText(raw: string, maxChars: number): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

export function extractPageDescription(
  page: Pick<NotePage, "kind" | "title" | "block_tree">,
  pagesById: Map<string, { title?: string }>,
  totalPages: number,
  maxChars = 160,
): string {
  const parts: string[] = [];
  let charCount = 0;
  for (const block of orderedBlocks(page)) {
    if (block.kind === "divider" || block.kind === "file" || block.kind === "table") continue;
    const text = inlinePlainText(block.content, pagesById).replace(/\s+/g, " ").trim();
    if (!text) continue;
    parts.push(text);
    charCount += text.length + 1;
    if (charCount >= maxChars + 24) break;
  }
  if (parts.length) return clipText(parts.join(" "), maxChars);

  const label = page.title?.trim() || "未命名页面";
  if (page.kind === "database") return clipText(`${label} · 多视图公开数据库`, maxChars);
  if (page.kind === "app") return clipText(`${label} · 交互式应用页面`, maxChars);
  if (page.kind === "canvas") return clipText(`${label} · 可视化画布`, maxChars);
  if (page.kind === "typst") return clipText(`${label} · Typst 排版文档`, maxChars);
  if (page.kind === "slides") return clipText(`${label} · 交互式演示文稿`, maxChars);
  if (totalPages > 1) return clipText(`${label} · 包含 ${totalPages} 个公开页面`, maxChars);
  return clipText(`${label} · 公开页面`, maxChars);
}

function storedFileImagePath(file: StoredFile | undefined | null): string | null {
  if (!file || typeof file !== "object") return null;
  const candidate = typeof file.preview === "string" && file.preview ? file.preview
    : typeof file.path === "string" && file.path ? file.path
    : null;
  if (!candidate) return null;
  if (typeof file.type === "string" && file.type && !file.type.startsWith("image/") && !file.preview) return null;
  return candidate;
}

function firstImagePathInPage(page: Pick<NotePage, "cover_image" | "block_tree">): string | null {
  const cover = storedFileImagePath(page.cover_image);
  if (cover) return cover;
  for (const block of orderedBlocks(page)) {
    if (block.kind === "file") {
      const path = storedFileImagePath(block.file);
      if (path) return path;
    }
    if (Array.isArray(block.content)) {
      for (const run of block.content) {
        if (run?.mention?.kind === "image") {
          const path = storedFileImagePath(run.mention.file);
          if (path) return path;
        }
      }
    }
  }
  return null;
}

export interface PublicShareMetaPayload {
  title: string;
  description: string;
  siteName: string;
  canonicalUrl: string;
  imageUrl: string;
  twitterCard: "summary" | "summary_large_image";
}

export interface PublicShareRenderData {
  meta: PublicShareMetaPayload;
  published: ReturnType<Store["published"]>;
  activePageId: string;
  rootPageId: string;
  preloadImageUrl?: string;
  alternateMarkdownUrl: string;
  jsonLd: string;
  ssrHtml: string;
  markdown: string;
}

export function escapeJsonForHtmlScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function safeHref(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/") || trimmed.startsWith("#")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:") {
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

/** Returns true only when the client explicitly asks for `text/markdown`
 *  (with higher or equal priority than `text/html`). Generic wildcard Accept clients
 *  such as WeChat, X, Telegram, or search crawlers continue receiving HTML. */
export function prefersMarkdownExplicitly(accept: string | undefined): boolean {
  let htmlQ = -1;
  let mdQ = -1;
  for (const part of (accept ?? "").split(",")) {
    const [rawType, ...params] = part.split(";");
    const type = rawType?.trim().toLowerCase();
    if (type !== "text/html" && type !== "application/xhtml+xml" && type !== "text/markdown") continue;
    let q = 1;
    let valid = true;
    for (const param of params) {
      const match = /^\s*q\s*=\s*(.+?)\s*$/i.exec(param);
      if (!match) continue;
      if (!/^(?:1(?:\.0{0,3})?|0(?:\.\d{0,3})?)$/.test(match[1])) { valid = false; break; }
      q = Number(match[1]);
    }
    if (!valid) continue;
    if (type === "text/markdown") mdQ = Math.max(mdQ, q);
    else htmlQ = Math.max(htmlQ, q);
  }
  return mdQ > 0 && mdQ >= htmlQ;
}

function pageLinkPath(basePath: string, pageId: string, rootId: string): string {
  if (!pageId || pageId === rootId) return basePath;
  return `${basePath}?page=${encodeURIComponent(pageId)}`;
}

function filePublicUrl(effectiveKey: string, path: string): string {
  return `/api/public/${encodeURIComponent(effectiveKey)}/files?path=${encodeURIComponent(path)}`;
}

function renderInlineHtml(
  content: InlineContent | undefined,
  pagesById: Map<string, Pick<NotePage, "id" | "title">>,
  basePath: string,
  rootId: string,
  effectiveKey: string,
): string {
  if (!Array.isArray(content) || !content.length) return "";
  let out = "";
  for (const run of content) {
    if (!run) continue;
    if (run.mention) {
      if (run.mention.kind === "page") {
        const linked = pagesById.get(run.mention.page_id);
        if (linked) {
          const label = escapeHtmlText(linked.title?.trim() || "未命名页面");
          const href = escapeHtmlAttr(pageLinkPath(basePath, linked.id, rootId));
          out += `<a href="${href}">${label}</a>`;
        } else {
          out += `<span>未公开页面</span>`;
        }
      } else if (run.mention.kind === "date") {
        out += `<time>${escapeHtmlText(run.mention.date)}</time>`;
      } else if (run.mention.kind === "equation") {
        out += `<code>${escapeHtmlText(run.mention.expression)}</code>`;
      } else if (run.mention.kind === "image") {
        const path = storedFileImagePath(run.mention.file);
        if (path) {
          const src = escapeHtmlAttr(filePublicUrl(effectiveKey, path));
          const alt = escapeHtmlAttr(run.mention.file?.name || "");
          out += `<img src="${src}" alt="${alt}" loading="lazy" decoding="async" />`;
        }
      }
      continue;
    }
    const raw = typeof run.text === "string" ? run.text.replaceAll(MENTION_CHAR, "") : "";
    if (!raw) continue;
    let piece = escapeHtmlText(raw);
    const marks = run.marks;
    if (marks?.code) piece = `<code>${piece}</code>`;
    if (marks?.bold) piece = `<strong>${piece}</strong>`;
    if (marks?.italic) piece = `<em>${piece}</em>`;
    if (marks?.strike) piece = `<del>${piece}</del>`;
    if (marks?.link) {
      const href = safeHref(marks.link);
      if (href) piece = `<a href="${escapeHtmlAttr(href)}" rel="noopener noreferrer">${piece}</a>`;
    }
    out += piece;
  }
  return out;
}

function renderInlineMarkdown(
  content: InlineContent | undefined,
  pagesById: Map<string, Pick<NotePage, "id" | "title">>,
  origin: string,
  basePath: string,
  rootId: string,
  effectiveKey: string,
): string {
  if (!Array.isArray(content) || !content.length) return "";
  let out = "";
  for (const run of content) {
    if (!run) continue;
    if (run.mention) {
      if (run.mention.kind === "page") {
        const linked = pagesById.get(run.mention.page_id);
        if (linked) {
          const label = linked.title?.trim() || "未命名页面";
          out += `[${label}](${origin}${pageLinkPath(basePath, linked.id, rootId)})`;
        }
      } else if (run.mention.kind === "date") {
        out += run.mention.date;
      } else if (run.mention.kind === "equation") {
        out += `$${run.mention.expression}$`;
      } else if (run.mention.kind === "image") {
        const path = storedFileImagePath(run.mention.file);
        if (path) out += `![${run.mention.file?.name || ""}](${origin}${filePublicUrl(effectiveKey, path)})`;
      }
      continue;
    }
    let piece = typeof run.text === "string" ? run.text.replaceAll(MENTION_CHAR, "") : "";
    if (!piece) continue;
    const marks = run.marks;
    if (marks?.code) piece = `\`${piece}\``;
    if (marks?.bold) piece = `**${piece}**`;
    if (marks?.italic) piece = `*${piece}*`;
    if (marks?.strike) piece = `~~${piece}~~`;
    if (marks?.link) {
      const href = safeHref(marks.link);
      if (href) piece = `[${piece}](${href})`;
    }
    out += piece;
  }
  return out;
}

function buildNavChildrenMap(pages: ReadonlyArray<Pick<NotePage, "id" | "parent_id" | "title" | "sidebar_order">>): Map<string, Array<Pick<NotePage, "id" | "parent_id" | "title" | "sidebar_order">>> {
  const byParent = new Map<string, Array<Pick<NotePage, "id" | "parent_id" | "title" | "sidebar_order">>>();
  const ids = new Set(pages.map((p) => p.id));
  for (const p of pages) {
    if (!p.parent_id || !ids.has(p.parent_id)) continue;
    const list = byParent.get(p.parent_id);
    if (list) list.push(p);
    else byParent.set(p.parent_id, [p]);
  }
  for (const list of byParent.values()) {
    list.sort((a, b) => (a.sidebar_order ?? 0) - (b.sidebar_order ?? 0) || (a.title || "").localeCompare(b.title || "", "zh-CN"));
  }
  return byParent;
}

function renderSsrNav(
  root: Pick<NotePage, "id" | "parent_id" | "title" | "sidebar_order">,
  childrenByParent: Map<string, Array<Pick<NotePage, "id" | "parent_id" | "title" | "sidebar_order">>>,
  activeId: string,
  basePath: string,
): string {
  const renderNode = (node: Pick<NotePage, "id" | "title">, depth: number): string => {
    const href = escapeHtmlAttr(pageLinkPath(basePath, node.id, root.id));
    const label = escapeHtmlText(node.title?.trim() || "未命名页面");
    const current = node.id === activeId ? ` aria-current="page"` : "";
    const kids = depth < 6 ? (childrenByParent.get(node.id) ?? []) : [];
    const sub = kids.length ? `<ul>${kids.map((c) => renderNode(c, depth + 1)).join("")}</ul>` : "";
    return `<li><a href="${href}"${current}>${label}</a>${sub}</li>`;
  };
  return `<nav class="public-reader-ssr__nav" aria-label="页面目录"><ul>${renderNode(root, 0)}</ul></nav>`;
}

function renderPublicShareSsrHtml(options: {
  root: NotePage;
  active: NotePage;
  pages: ReadonlyArray<NotePage>;
  pagesById: Map<string, NotePage>;
  basePath: string;
  effectiveKey: string;
}): string {
  const { root, active, pages, pagesById, basePath, effectiveKey } = options;
  const childrenByParent = buildNavChildrenMap(pages);
  const parts: string[] = [];

  const coverPath = storedFileImagePath(active.cover_image);
  if (coverPath) {
    parts.push(
      `<figure class="public-reader-ssr__cover"><img src="${escapeHtmlAttr(filePublicUrl(effectiveKey, coverPath))}" alt="${escapeHtmlAttr(active.title?.trim() || "")}" fetchpriority="high" decoding="async" /></figure>`,
    );
  }

  parts.push(`<h1>${escapeHtmlText(active.title?.trim() || "未命名页面")}</h1>`);

  const blocks = orderedBlocks(active);
  let openList: "ul" | "ol" | null = null;
  const closeList = () => {
    if (openList) {
      parts.push(`</${openList}>`);
      openList = null;
    }
  };

  for (const block of blocks) {
    if (block.kind === "bullet" || block.kind === "todo") {
      if (openList !== "ul") { closeList(); parts.push("<ul>"); openList = "ul"; }
      const prefix = block.kind === "todo" ? (block.checked ? "[x] " : "[ ] ") : "";
      const body = renderInlineHtml(block.content, pagesById, basePath, root.id, effectiveKey);
      if (body || prefix) parts.push(`<li>${prefix}${body}</li>`);
      continue;
    }
    if (block.kind === "numbered") {
      if (openList !== "ol") { closeList(); parts.push("<ol>"); openList = "ol"; }
      const body = renderInlineHtml(block.content, pagesById, basePath, root.id, effectiveKey);
      if (body) parts.push(`<li>${body}</li>`);
      continue;
    }
    closeList();
    if (block.kind === "divider") {
      parts.push("<hr />");
      continue;
    }
    if (block.kind === "code") {
      const rawText = inlinePlainText(block.content, pagesById);
      parts.push(`<pre><code>${escapeHtmlText(rawText)}</code></pre>`);
      continue;
    }
    if (block.kind === "table" && block.table && Array.isArray(block.table.columns) && block.table.rows) {
      const colIds = block.table.columns.map((c) => c.id);
      const sortedRows = Object.entries(block.table.rows).sort(
        ([idA, a], [idB, b]) => (a.order ?? 0) - (b.order ?? 0) || idA.localeCompare(idB),
      );
      const rowsHtml = sortedRows.map(([, row], rowIndex) => {
        const tag = rowIndex === 0 && block.table?.header_row ? "th" : "td";
        const cells = colIds.map((colId) => {
          const cellBody = renderInlineHtml(row.cells?.[colId], pagesById, basePath, root.id, effectiveKey);
          return `<${tag}>${cellBody}</${tag}>`;
        }).join("");
        return `<tr>${cells}</tr>`;
      }).join("");
      if (rowsHtml) parts.push(`<table><tbody>${rowsHtml}</tbody></table>`);
      continue;
    }
    if (block.kind === "file" && block.file) {
      const imgPath = storedFileImagePath(block.file);
      if (imgPath) {
        parts.push(
          `<figure><img src="${escapeHtmlAttr(filePublicUrl(effectiveKey, imgPath))}" alt="${escapeHtmlAttr(block.file.name || "")}" loading="lazy" decoding="async" /></figure>`,
        );
      } else if (block.file.path) {
        parts.push(
          `<p><a href="${escapeHtmlAttr(filePublicUrl(effectiveKey, block.file.path))}">${escapeHtmlText(block.file.name || block.file.path)}</a></p>`,
        );
      }
      continue;
    }
    const body = renderInlineHtml(block.content, pagesById, basePath, root.id, effectiveKey);
    if (!body) continue;
    if (block.kind === "heading1") parts.push(`<h2>${body}</h2>`);
    else if (block.kind === "heading2") parts.push(`<h3>${body}</h3>`);
    else if (block.kind === "heading3") parts.push(`<h4>${body}</h4>`);
    else if (block.kind === "quote" || block.kind === "callout") parts.push(`<blockquote>${body}</blockquote>`);
    else parts.push(`<p>${body}</p>`);
  }
  closeList();

  // For database pages, expose child row links for search crawlers.
  if (active.kind === "database") {
    const rows = childrenByParent.get(active.id) ?? [];
    if (rows.length) {
      const items = rows.map((row) => {
        const href = escapeHtmlAttr(pageLinkPath(basePath, row.id, root.id));
        return `<li><a href="${href}">${escapeHtmlText(row.title?.trim() || "未命名条目")}</a></li>`;
      }).join("");
      parts.push(`<section aria-label="数据库条目"><ul>${items}</ul></section>`);
    }
  }

  const navHtml = pages.length > 1 ? renderSsrNav(root, childrenByParent, active.id, basePath) : "";
  return `<style data-heinote-ssr>.public-reader-ssr{max-width:1120px;margin:0 auto;padding:32px 24px 64px;display:flex;gap:40px;font-family:-apple-system,BlinkMacSystemFont,"Noto Sans SC","PingFang SC",sans-serif;color:#1f2328;line-height:1.7}.public-reader-ssr__nav{width:240px;flex-shrink:0;font-size:14px}.public-reader-ssr__nav ul{list-style:none;margin:0;padding-left:14px}.public-reader-ssr__nav>ul{padding-left:0}.public-reader-ssr__nav a{color:#4b5563;text-decoration:none;display:block;padding:4px 0}.public-reader-ssr__nav a[aria-current="page"]{color:#111827;font-weight:600}.public-reader-ssr__article{min-width:0;flex:1;max-width:760px}.public-reader-ssr__article h1{font-size:2rem;line-height:1.25;margin:0 0 18px}.public-reader-ssr__article img{max-width:100%;height:auto;border-radius:8px}.public-reader-ssr__cover{margin:0 0 24px}.public-reader-ssr__article pre{overflow:auto;padding:12px 14px;border-radius:8px;background:#f6f8fa}@media(max-width:860px){.public-reader-ssr{display:block}.public-reader-ssr__nav{display:none}}</style><main class="public-reader-ssr">${navHtml}<article class="public-reader-ssr__article">${parts.join("")}</article></main>`;
}

function renderPublicShareMarkdown(options: {
  root: NotePage;
  active: NotePage;
  pages: ReadonlyArray<NotePage>;
  pagesById: Map<string, NotePage>;
  origin: string;
  basePath: string;
  effectiveKey: string;
}): string {
  const { root, active, pages, pagesById, origin, basePath, effectiveKey } = options;
  const lines: string[] = [`# ${active.title?.trim() || "未命名页面"}`, ""];
  for (const block of orderedBlocks(active)) {
    if (block.kind === "divider") { lines.push("---", ""); continue; }
    if (block.kind === "code") {
      const lang = typeof block.language === "string" ? block.language : "";
      lines.push(`\`\`\`${lang}`, inlinePlainText(block.content, pagesById), "```", "");
      continue;
    }
    if (block.kind === "table" && block.table && Array.isArray(block.table.columns) && block.table.rows) {
      const colIds = block.table.columns.map((c) => c.id);
      const sortedRows = Object.entries(block.table.rows).sort(
        ([idA, a], [idB, b]) => (a.order ?? 0) - (b.order ?? 0) || idA.localeCompare(idB),
      );
      if (colIds.length && sortedRows.length) {
        sortedRows.forEach(([, row], index) => {
          const cells = colIds.map((colId) =>
            renderInlineMarkdown(row.cells?.[colId], pagesById, origin, basePath, root.id, effectiveKey).replace(/\|/g, "\\|"),
          );
          lines.push(`| ${cells.join(" | ")} |`);
          if (index === 0) lines.push(`| ${cells.map(() => "---").join(" | ")} |`);
        });
        lines.push("");
      }
      continue;
    }
    if (block.kind === "file" && block.file?.path) {
      const url = `${origin}${filePublicUrl(effectiveKey, block.file.path)}`;
      const isImg = Boolean(storedFileImagePath(block.file));
      lines.push(isImg ? `![${block.file.name || ""}](${url})` : `[${block.file.name || block.file.path}](${url})`, "");
      continue;
    }
    const text = renderInlineMarkdown(block.content, pagesById, origin, basePath, root.id, effectiveKey).trim();
    if (!text) continue;
    if (block.kind === "heading1") lines.push(`## ${text}`, "");
    else if (block.kind === "heading2") lines.push(`### ${text}`, "");
    else if (block.kind === "heading3") lines.push(`#### ${text}`, "");
    else if (block.kind === "quote" || block.kind === "callout") lines.push(`> ${text}`, "");
    else if (block.kind === "bullet") lines.push(`- ${text}`);
    else if (block.kind === "todo") lines.push(`- [${block.checked ? "x" : " "}] ${text}`);
    else if (block.kind === "numbered") lines.push(`1. ${text}`);
    else lines.push(text, "");
  }
  const childrenByParent = buildNavChildrenMap(pages);
  const directChildren = childrenByParent.get(active.id) ?? [];
  if (directChildren.length) {
    lines.push("", "## 子页面", "");
    for (const child of directChildren) {
      lines.push(`- [${child.title?.trim() || "未命名页面"}](${origin}${pageLinkPath(basePath, child.id, root.id)})`);
    }
  }
  return `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trim()}\n`;
}

function buildPublicShareJsonLd(options: {
  meta: PublicShareMetaPayload;
  presentation: SharePresentation;
  root: NotePage;
  active: NotePage;
  pagesById: Map<string, NotePage>;
  origin: string;
  basePath: string;
}): string {
  const { meta, presentation, root, active, pagesById, origin, basePath } = options;
  const isRoot = active.id === root.id;
  const graph: Array<Record<string, unknown>> = [];

  if (presentation === "site" && isRoot) {
    graph.push({
      "@type": "WebSite",
      name: meta.siteName,
      url: meta.canonicalUrl,
      description: meta.description,
      inLanguage: "zh-CN",
    });
  }

  graph.push({
    "@type": "Article",
    headline: active.title?.trim() || meta.title,
    description: meta.description,
    url: meta.canonicalUrl,
    image: meta.imageUrl,
    inLanguage: "zh-CN",
    ...(active.created_at ? { datePublished: active.created_at } : {}),
    ...(active.updated_at ? { dateModified: active.updated_at } : {}),
  });

  // Build BreadcrumbList along ancestor chain within the shared tree.
  const trail: NotePage[] = [];
  const seen = new Set<string>();
  let cur: NotePage | undefined = active;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    trail.unshift(cur);
    if (cur.id === root.id) break;
    cur = cur.parent_id ? pagesById.get(cur.parent_id) : undefined;
  }
  if (trail.length > 1) {
    graph.push({
      "@type": "BreadcrumbList",
      itemListElement: trail.map((page, index) => ({
        "@type": "ListItem",
        position: index + 1,
        name: page.title?.trim() || "未命名页面",
        item: `${origin}${pageLinkPath(basePath, page.id, root.id)}`,
      })),
    });
  }

  return escapeJsonForHtmlScript({
    "@context": "https://schema.org",
    "@graph": graph,
  });
}

export function buildPublicShareRenderData(
  store: Store,
  shareKey: string,
  options: {
    pageId?: string;
    origin: string;
    canonicalPath: string;
    siteRoot?: boolean;
  },
): PublicShareRenderData | null {
  const share = store.shareByKey(shareKey);
  if (!share) return null;
  let published;
  try {
    published = store.published(shareKey);
  } catch {
    return null;
  }
  const pages = published.pages as NotePage[];
  const pagesById = new Map(pages.map((p) => [p.id, p]));
  const root = pagesById.get(String(share.page_id)) ?? pages[0];
  if (!root) return null;
  const active = options.pageId && pagesById.has(options.pageId) ? pagesById.get(options.pageId)! : root;

  const presentation = normalizeSharePresentation(share.presentation);
  const rootTitle = root.title?.trim() || "未命名页面";
  const activeTitle = active.title?.trim() || rootTitle;
  const isRoot = active.id === root.id;

  const title = presentation === "site"
    ? (isRoot ? rootTitle : `${activeTitle} · ${rootTitle}`)
    : `${activeTitle} · 小黑笔记`;
  const siteName = presentation === "site" ? rootTitle : "小黑笔记";

  const description = extractPageDescription(active, pagesById, pages.length);

  const normalizedOrigin = options.origin.replace(/\/+$/, "");
  const effectiveKey = share.slug ? String(share.slug) : String(share.token);
  const basePath = options.siteRoot ? "/" : `/s/${encodeURIComponent(effectiveKey)}`;
  const activeCoverPath = storedFileImagePath(active.cover_image);
  const imagePath = firstImagePathInPage(active) ?? (isRoot ? null : firstImagePathInPage(root));
  const imageUrl = imagePath
    ? `${normalizedOrigin}${filePublicUrl(effectiveKey, imagePath)}`
    : `${normalizedOrigin}/brand/apple-touch-icon.png`;

  const canonicalUrl = `${normalizedOrigin}${options.canonicalPath}`;
  const alternateMarkdownUrl = `${canonicalUrl}${canonicalUrl.includes("?") ? "&" : "?"}format=md`;

  const meta: PublicShareMetaPayload = {
    title,
    description,
    siteName,
    canonicalUrl,
    imageUrl,
    twitterCard: imagePath ? "summary_large_image" : "summary",
  };

  const ssrHtml = renderPublicShareSsrHtml({
    root,
    active,
    pages,
    pagesById,
    basePath,
    effectiveKey,
  });

  const markdown = renderPublicShareMarkdown({
    root,
    active,
    pages,
    pagesById,
    origin: normalizedOrigin,
    basePath,
    effectiveKey,
  });

  const jsonLd = buildPublicShareJsonLd({
    meta,
    presentation,
    root,
    active,
    pagesById,
    origin: normalizedOrigin,
    basePath,
  });

  return {
    meta,
    published,
    activePageId: active.id,
    rootPageId: root.id,
    preloadImageUrl: activeCoverPath ? filePublicUrl(effectiveKey, activeCoverPath) : undefined,
    alternateMarkdownUrl,
    jsonLd,
    ssrHtml,
    markdown,
  };
}

export function buildPublicShareMeta(
  store: Store,
  shareKey: string,
  options: {
    pageId?: string;
    origin: string;
    canonicalPath: string;
  },
): PublicShareMetaPayload | null {
  return buildPublicShareRenderData(store, shareKey, options)?.meta ?? null;
}

export function injectPublicShareHead(
  html: string,
  meta: PublicShareMetaPayload,
  options: {
    bootShareKey?: string;
    preloadImageUrl?: string;
    alternateMarkdownUrl?: string;
    jsonLd?: string;
    ssrHtml?: string;
    bootstrapJson?: string;
  } = {},
): string {
  const escapedTitle = escapeHtmlText(meta.title);
  const escapedDesc = escapeHtmlAttr(meta.description);
  const escapedTitleAttr = escapeHtmlAttr(meta.title);
  const escapedSiteName = escapeHtmlAttr(meta.siteName);
  const escapedUrl = escapeHtmlAttr(meta.canonicalUrl);
  const escapedImage = escapeHtmlAttr(meta.imageUrl);

  const extraTags = [
    `<link rel="canonical" href="${escapedUrl}" />`,
    ...(options.alternateMarkdownUrl
      ? [`<link rel="alternate" type="text/markdown" href="${escapeHtmlAttr(options.alternateMarkdownUrl)}" />`]
      : []),
    ...(options.preloadImageUrl
      ? [`<link rel="preload" as="image" href="${escapeHtmlAttr(options.preloadImageUrl)}" fetchpriority="high" />`]
      : []),
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="${escapedSiteName}" />`,
    `<meta property="og:title" content="${escapedTitleAttr}" />`,
    `<meta property="og:description" content="${escapedDesc}" />`,
    `<meta property="og:url" content="${escapedUrl}" />`,
    `<meta property="og:image" content="${escapedImage}" />`,
    `<meta name="twitter:card" content="${meta.twitterCard}" />`,
    `<meta name="twitter:title" content="${escapedTitleAttr}" />`,
    `<meta name="twitter:description" content="${escapedDesc}" />`,
    `<meta name="twitter:image" content="${escapedImage}" />`,
    ...(options.bootShareKey
      ? [`<meta name="heinote-public-share" content="${escapeHtmlAttr(options.bootShareKey)}" />`]
      : []),
    ...(options.jsonLd
      ? [`<script type="application/ld+json">${options.jsonLd}</script>`]
      : []),
  ].join("\n    ");

  let result = html;
  if (/<title>[\s\S]*?<\/title>/i.test(result)) {
    result = result.replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${escapedTitle}</title>`);
  }
  if (/<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i.test(result)) {
    result = result.replace(
      /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i,
      () => `<meta name="description" content="${escapedDesc}" />`,
    );
  }
  if (/<\/head>/i.test(result)) {
    result = result.replace(/<\/head>/i, () => `    ${extraTags}\n  </head>`);
  }
  if (options.ssrHtml && /<div\s+id="root"\s*><\/div>/i.test(result)) {
    result = result.replace(/<div\s+id="root"\s*><\/div>/i, () => `<div id="root">${options.ssrHtml}</div>`);
    // Remove generic JS-required boilerplate so crawlers index only real page content.
    result = result.replace(/\s*<noscript>[\s\S]*?<\/noscript>/i, "");
  }
  if (options.bootstrapJson && /<\/body>/i.test(result)) {
    result = result.replace(
      /<\/body>/i,
      () => `    <script id="heinote-public-bootstrap" type="application/json">${options.bootstrapJson}</script>\n  </body>`,
    );
  }
  return result;
}

export function buildRobotsTxt(origin: string): string {
  const normalizedOrigin = origin.replace(/\/+$/, "");
  return [
    "User-agent: *",
    "Allow: /",
    "Disallow: /api/",
    "Disallow: /login",
    "Disallow: /admin",
    "Disallow: /m/",
    "Disallow: /oauth/",
    `Sitemap: ${normalizedOrigin}/sitemap.xml`,
    "",
  ].join("\n");
}

export function buildSitemapXml(store: Store, origin: string): string {
  const normalizedOrigin = origin.replace(/\/+$/, "");
  const homeShareId = store.siteHomeShareId();
  const seenUrls = new Set<string>();
  const entries: string[] = [];

  for (const share of store.publicSiteShares()) {
    const shareId = String(share.id);
    const effectiveKey = share.slug ? String(share.slug) : String(share.token);
    let published;
    try {
      published = store.published(effectiveKey);
    } catch {
      continue;
    }
    const isHome = Boolean(homeShareId && homeShareId === shareId);
    const basePath = isHome ? "/" : `/s/${encodeURIComponent(effectiveKey)}`;
    const rootId = String(share.page_id);
    for (const page of published.pages) {
      const loc = `${normalizedOrigin}${pageLinkPath(basePath, page.id, rootId)}`;
      if (seenUrls.has(loc)) continue;
      seenUrls.add(loc);
      const lastmod = typeof page.updated_at === "string" && page.updated_at ? page.updated_at : "";
      entries.push(
        `  <url><loc>${escapeXml(loc)}</loc>${lastmod ? `<lastmod>${escapeXml(lastmod)}</lastmod>` : ""}</url>`,
      );
    }
  }

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join("\n")}${entries.length ? "\n" : ""}</urlset>\n`;
}
