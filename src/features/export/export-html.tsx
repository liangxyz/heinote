import { Globe, Maximize2, Menu, Moon, Search } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { appDocument } from "../../core/artifact";
import { blocksInOrder, pageName } from "../../core/block-tree";
import { canvasNodeLabel, denormalizeStrokePoints, linearizeCanvasBlocks, strokeToSvgPath } from "../../core/canvas";
import { inlinePlainText, inlineReadableText } from "../../core/inline-content";
import { inTrash, isBareRow, pageAncestry } from "../../core/page-tree";
import { tableCells, tableGrid } from "../../core/simple-table";
import type { DatabaseProperty, NotePage, StoredFile } from "../../core/types";
import contentRichCss from "../../styles/content-rich.css?raw";
import contentTokensCss from "../../styles/content-tokens.css?raw";
import { Avatar } from "../../components/Avatar";
import { multiValues, propertyValue, relationIds, rowImages } from "../database/database-model";
import { formatDay, OptionTag, PropertyLink } from "../database/properties";
import { codeLanguage, ensureHighlighterReady } from "../editor/code-highlight";
import { ensureMathReady } from "../editor/math-render";
import { readableDescriber } from "../editor/mentions";
import { renderMermaidSvg } from "../editor/MermaidDiagram";
import { renderPlantUmlSvg } from "../editor/PlantUmlDiagram";
import { pageCover, pageIcon } from "../editor/page-decoration";
import { PublicDatabase } from "../share/PublicDatabase";
import { ReaderBlocks, ReaderInline, ReaderPageIcon, titleOf, type ReaderContext } from "../share/reader";
import { comparePages, type PageTree } from "../sidebar/tree";
import type { ExportPage } from "./export-model";
import exportReaderCss from "./export-reader.css?raw";

/* A page tree as one self-contained offline HTML share file — the same
   read-only reader and directory navigation the live public share shows,
   pre-rendered with inline CSS, inline base64 attachments, pre-rendered
   Mermaid SVG / MathML / syntax highlights, and a tiny progressive-enhancement
   script for instant page switching, search, database view tabs, theme toggle,
   fullscreen, and image lightbox. Works directly via file:// or any static
   HTTP server, and degrades cleanly even with JavaScript disabled. */

export const EXPORT_CSS = [contentTokensCss, contentRichCss, exportReaderCss].join("\n");
const SEARCH_TEXT_BUDGET = 20_000;

export interface OfflineHtmlOptions {
  /** Embedded `data:` URLs keyed by stored file path (including previews). */
  fileDataUrls?: ReadonlyMap<string, string>;
  /** Initial active view id when exporting a database root. */
  viewId?: string;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function pageHash(id: string): string {
  return `#page=${encodeURIComponent(id)}`;
}

function buildOfflineNavTree(exportPage: ExportPage): { tree: PageTree; listedCount: number } {
  const pagesObj: Record<string, NotePage> = Object.fromEntries(exportPage.pages.entries());
  const compare = comparePages("manual");
  const children = new Map<string, NotePage[]>();
  const listed = new Set<string>([exportPage.root.id]);

  for (const page of exportPage.pages.values()) {
    if (page.id === exportPage.root.id) continue;
    if (inTrash(exportPage.pages, page.id) || isBareRow(pagesObj, page)) continue;
    if (!page.parent_id || !exportPage.pages.has(page.parent_id)) continue;
    listed.add(page.id);
    const list = children.get(page.parent_id);
    if (list) list.push(page);
    else children.set(page.parent_id, [page]);
  }
  for (const list of children.values()) list.sort(compare);

  // Count only pages reachable from root in the nav tree.
  let listedCount = 0;
  const seen = new Set<string>();
  const countWalk = (id: string) => {
    if (seen.has(id) || !listed.has(id)) return;
    seen.add(id);
    listedCount += 1;
    for (const child of children.get(id) ?? []) countWalk(child.id);
  };
  countWalk(exportPage.root.id);

  return { tree: { roots: [exportPage.root], children }, listedCount };
}

function OfflineNavBranch({
  pages,
  tree,
  rootId,
  context,
}: {
  pages: readonly NotePage[];
  tree: PageTree;
  rootId: string;
  context: ReaderContext;
}) {
  return (
    <>
      {pages.map((page) => {
        const title = titleOf(page);
        const kids = tree.children.get(page.id);
        return (
          <div key={page.id} className="offline-nav-item">
            <a
              href={pageHash(page.id)}
              title={title}
              data-offline-nav={page.id}
              aria-current={page.id === rootId ? "page" : undefined}
            >
              <ReaderPageIcon page={page} context={context} size={15} />
              <span className="offline-nav__label">{title}</span>
            </a>
            {kids && kids.length > 0 ? (
              <div className="offline-nav-branch">
                <OfflineNavBranch pages={kids} tree={tree} rootId={rootId} context={context} />
              </div>
            ) : null}
          </div>
        );
      })}
    </>
  );
}

function CanvasStaticView({ page, context }: { page: NotePage; context: ReaderContext }) {
  const tree = page.block_tree;
  if (!tree) return null;
  const { sections, edges } = linearizeCanvasBlocks(tree);
  return (
    <div className="public-reader__canvas">
      {sections.map((section, idx) => (
        <section key={section.group?.id ?? `loose-${idx}`} className={section.group ? "public-reader__canvas-group" : undefined}>
          {section.group ? <h2>{canvasNodeLabel(section.group, tree)}</h2> : null}
          {section.nodes.length ? (
            <div className="public-reader__canvas-grid">
              {section.nodes.map((node) => (
                <div key={node.id} className="public-reader__canvas-card">
                  {node.kind === "canvas_card" ? (
                    <>
                      {node.content.length ? <h3><ReaderInline content={node.content} context={context} /></h3> : null}
                      <ReaderBlocks tree={tree} parentId={node.id} context={context} />
                    </>
                  ) : (
                    <ReaderBlocks tree={{ by_id: { [node.id]: { ...node, parent_id: null } } }} context={context} />
                  )}
                </div>
              ))}
            </div>
          ) : null}
          {section.inks.map((inkBlock) => {
            if (!inkBlock.frame || !inkBlock.ink?.strokes.length) return null;
            const w = Math.max(1, inkBlock.frame.w);
            const h = Math.max(1, inkBlock.frame.h);
            return (
              <svg key={inkBlock.id} viewBox={`0 0 ${w} ${h}`} width={Math.min(480, w)} style={{ maxWidth: "100%", height: "auto", marginTop: 12 }}>
                {inkBlock.ink.strokes.map((stroke) => {
                  const pts = denormalizeStrokePoints({ x: 0, y: 0, w, h }, stroke);
                  const d = strokeToSvgPath(pts);
                  return d ? (
                    <path key={stroke.id} d={d} fill="none" stroke={stroke.color} strokeWidth={stroke.width} strokeOpacity={stroke.opacity ?? 1} strokeLinecap="round" strokeLinejoin="round" />
                  ) : null;
                })}
              </svg>
            );
          })}
        </section>
      ))}
      {edges.length ? (
        <section>
          <h2>连线关系</h2>
          <ul>
            {edges.map((edgeBlock) => {
              const edge = edgeBlock.edge;
              if (!edge) return null;
              const fromBlock = tree.by_id[edge.from];
              const toBlock = tree.by_id[edge.to];
              if (!fromBlock || !toBlock) return null;
              return (
                <li key={edgeBlock.id}>
                  {canvasNodeLabel(fromBlock, tree)} {edge.arrow === "both" ? "↔" : edge.arrow === "none" ? "—" : "→"} {canvasNodeLabel(toBlock, tree)}
                  {edgeBlock.content.length ? <>（<ReaderInline content={edgeBlock.content} context={context} />）</> : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function renderPropertyValue(row: NotePage, property: DatabaseProperty, allProperties: readonly DatabaseProperty[], context: ReaderContext): ReactNode | null {
  const value = propertyValue(row, property, allProperties);
  switch (property.type) {
    case "image": {
      const files = rowImages(row, property.id);
      if (!files.length) return null;
      return (
        <span className="img-thumbs">
          {files.map((file) => (
            <span key={file.path} className="img-thumb">
              <img src={context.fileHref({ ...file, path: file.preview ?? file.path })} alt={file.name} />
            </span>
          ))}
        </span>
      );
    }
    case "status":
    case "select":
      return value ? <OptionTag property={property} value={value} /> : null;
    case "multi_select": {
      const names = multiValues(value);
      if (!names.length) return null;
      return (
        <span className="db-chips">
          {names.map((name) => <OptionTag key={name} property={property} value={name} />)}
        </span>
      );
    }
    case "checkbox":
      return value === "true" ? "☑ 已勾选" : "☐ 未勾选";
    case "person":
      return value ? <span className="db-chips"><Avatar name={value} size={18} /><span>{value}</span></span> : null;
    case "relation": {
      const ids = relationIds(value);
      if (!ids.length) return null;
      return (
        <span className="db-rel__list">
          {ids.map((id) => {
            const linked = context.pages.get(id);
            if (!linked || inTrash(context.pages, id)) return null;
            return <a key={id} className="db-rel" href={context.pageHref(id)}><span className="db-rel__name">{titleOf(linked)}</span></a>;
          })}
        </span>
      );
    }
    case "url":
    case "email":
    case "phone":
      return value ? <PropertyLink property={property} value={value} /> : null;
    case "date":
      return value ? formatDay(value) : null;
    default:
      return value || null;
  }
}

function OfflineRowProperties({ page, database, context }: { page: NotePage; database: NotePage; context: ReaderContext }) {
  const properties = database.database?.properties ?? [];
  if (!properties.length) return null;
  const rows = properties
    .map((property) => ({ property, rendered: renderPropertyValue(page, property, properties, context) }))
    .filter((item) => item.rendered !== null);
  if (!rows.length) return null;
  return (
    <dl className="offline-props" aria-label="页面属性">
      {rows.map(({ property, rendered }) => (
        <div key={property.id} className="offline-prop">
          <dt className="offline-prop__name">{property.name}</dt>
          <dd className="offline-prop__val" style={{ margin: 0 }}>{rendered}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The document's own read-only face: cover, breadcrumb, icon, title, properties and blocks. */
function ReaderArticle({
  page,
  rootId,
  pdf,
  pagesObj,
  viewId,
  context,
}: {
  page: NotePage;
  rootId: string;
  pdf?: boolean;
  pagesObj: Record<string, NotePage>;
  viewId?: string;
  context: ReaderContext;
}) {
  const compare = comparePages("manual");
  const childPages = pdf || page.kind === "database" || page.kind === "canvas" || page.kind === "app" || page.kind === "typst" || page.kind === "slides"
    ? []
    : [...context.pages.values()]
        .filter((item) => item.parent_id === page.id && !inTrash(context.pages, item.id))
        .sort(compare);
  const cover = pageCover(page);
  const parent = page.parent_id ? context.pages.get(page.parent_id) : undefined;
  const parentDatabase = parent?.kind === "database" ? parent : undefined;
  const ancestors = page.id === rootId ? [] : pageAncestry(pagesObj, page.id).slice(0, -1);

  return (
    <article
      className={`public-reader__document${page.full_width || page.kind === "database" || page.kind === "canvas" || page.kind === "app" || page.kind === "typst" || page.kind === "slides" ? " public-reader__document--wide" : ""}`}
      aria-label={titleOf(page)}
    >
      {cover?.kind === "image" ? (
        <img className="public-reader__cover" src={context.fileHref(cover.file)} alt="" />
      ) : cover?.kind === "gradient" ? (
        <div className="public-reader__cover" style={{ background: cover.background }} aria-hidden="true" />
      ) : null}
      <div className={`public-reader__content public-reader__content--${page.font ?? "default"}`}>
        {ancestors.length ? (
          <nav className="offline-crumb" aria-label="页面路径">
            {ancestors.map((item, idx) => (
              <Fragment key={item.id}>
                {idx > 0 ? <span className="offline-crumb__sep" aria-hidden="true">/</span> : null}
                <a href={context.pageHref(item.id)}>{titleOf(item)}</a>
              </Fragment>
            ))}
          </nav>
        ) : null}
        {pageIcon(page) ? <div className="public-reader__icon" aria-hidden="true"><ReaderPageIcon page={page} context={context} size={72} /></div> : null}
        <h1>{page.title_content?.length ? <ReaderInline content={page.title_content} context={context} /> : titleOf(page)}</h1>
        {parentDatabase ? <OfflineRowProperties page={page} database={parentDatabase} context={context} /> : null}
        {page.kind === "app" ? (
          pdf ? <p className="account-muted">请在小黑笔记中打开此应用。</p> : page.app?.enabled ? (
            <iframe
              className="offline-app-frame"
              sandbox="allow-scripts allow-forms"
              srcDoc={appDocument(page.app.enabled, "light")}
              title={titleOf(page)}
            />
          ) : (
            <p className="account-muted">小应用尚未启用。</p>
          )
        ) : page.kind === "database" && page.database ? (
          <PublicDatabase
            interactive={false}
            renderAllViews={!pdf}
            initialViewId={page.id === rootId ? viewId : undefined}
            database={page}
            pages={[...context.pages.values()]}
            context={{
              pages: context.pages,
              pageHref: (id) => context.pageHref(id),
              pageTitle: titleOf,
              fileHref: (path) => context.fileHref({ path, owner: "", name: "", size: 0, type: "" } as StoredFile),
              pageIcon: (item) => <ReaderPageIcon page={item} context={context} size={16} />,
            }}
          />
        ) : page.kind === "canvas" ? (
          <CanvasStaticView page={page} context={context} />
        ) : (
          page.block_tree ? <ReaderBlocks tree={page.block_tree} context={context} /> : null
        )}
        {childPages.length ? (
          <nav className="public-reader__children" aria-label="子页面">
            {childPages.map((item) => (
              <a key={item.id} href={context.pageHref(item.id)}>
                <ReaderPageIcon page={item} context={context} size={16} />
                {titleOf(item)}
              </a>
            ))}
          </nav>
        ) : null}
      </div>
    </article>
  );
}

/** Pre-warm lazy renderers (syntax highlighting, KaTeX) and pre-render every
 *  Mermaid block across all exported pages into standalone SVG with globally
 *  unique prefixes so all pages coexist cleanly inside one HTML document. */
async function prepareStaticAssets(pages: readonly NotePage[]): Promise<Map<string, string>> {
  const svgs = new Map<string, string>();
  let needsHighlight = false;
  let needsMath = false;
  const diagramBlocks: Array<{ key: string; kind: "mermaid" | "plantuml"; source: string; prefix: string }> = [];

  for (let pageIdx = 0; pageIdx < pages.length; pageIdx += 1) {
    const page = pages[pageIdx];
    const blocks = Object.values(page.block_tree?.by_id ?? {});
    if (!needsMath && page.title_content?.some((run) => run.mention?.kind === "equation")) {
      needsMath = true;
    }
    let diagramIdx = 0;
    for (const block of blocks) {
      if (block.kind === "code") {
        const lang = codeLanguage(block.language);
        if (lang.id === "mermaid" || lang.id === "plantuml") {
          diagramIdx += 1;
          diagramBlocks.push({
            key: `${page.id}:${block.id}`,
            kind: lang.id,
            source: block.content.map((run) => run.text).join(""),
            prefix: `pele-exp-p${pageIdx + 1}-${diagramIdx}-`,
          });
        } else if (lang.grammar) {
          needsHighlight = true;
        }
      } else if (block.kind === "equation") {
        needsMath = true;
      }
      if (!needsMath && block.content?.some((run) => run.mention?.kind === "equation")) {
        needsMath = true;
      }
      if (!needsMath && block.table?.rows) {
        for (const row of Object.values(block.table.rows)) {
          for (const cell of Object.values(row.cells ?? {})) {
            if (cell?.some((run) => run.mention?.kind === "equation")) {
              needsMath = true;
              break;
            }
          }
          if (needsMath) break;
        }
      }
    }
  }

  const warmups: Promise<unknown>[] = [];
  if (needsHighlight) warmups.push(ensureHighlighterReady());
  if (needsMath) warmups.push(ensureMathReady());
  if (warmups.length) await Promise.all(warmups);

  for (const item of diagramBlocks) {
    const svg = item.kind === "plantuml"
      ? await renderPlantUmlSvg(item.source)
      : await renderMermaidSvg(item.source, item.prefix);
    if (svg) svgs.set(item.key, svg);
  }
  return svgs;
}

interface SearchIndexEntry {
  id: string;
  title: string;
  crumb: string;
  text: string;
}

function buildSearchIndex(exportPage: ExportPage, pagesObj: Record<string, NotePage>): SearchIndexEntry[] {
  const readable = readableDescriber((pageId) => {
    const target = pagesObj[pageId];
    return target ? pageName(target) : "";
  });

  return exportPage.entries.map(({ page }) => {
    const crumb = pageAncestry(pagesObj, page.id)
      .slice(0, -1)
      .map((item) => pageName(item))
      .join(" / ");
    const chunks: string[] = [];
    if (page.block_tree) {
      for (const block of blocksInOrder(page.block_tree)) {
        const line = block.kind === "table" && block.table
          ? tableCells(tableGrid(block.table)).flat().map(inlinePlainText).filter(Boolean).join(" · ")
          : inlineReadableText(block.content, readable);
        if (line.trim()) chunks.push(line.trim());
      }
    }
    if (page.properties) {
      for (const val of Object.values(page.properties)) {
        if (typeof val === "string" && val.trim()) chunks.push(val.trim());
      }
    }
    const text = chunks.join(" ").replace(/\s+/g, " ").trim().slice(0, SEARCH_TEXT_BUDGET);
    return {
      id: page.id,
      title: titleOf(page),
      crumb,
      text,
    };
  });
}

function offlineReaderContext(
  exportPage: ExportPage,
  pageId: string,
  diagramSvgs: ReadonlyMap<string, string>,
  fileDataUrls?: ReadonlyMap<string, string>,
): ReaderContext {
  return {
    pages: exportPage.pages,
    fileHref: (file) => fileDataUrls?.get(file.path) ?? (file.preview ? fileDataUrls?.get(file.preview) : undefined) ?? "#",
    pageHref: (targetId) => (exportPage.pages.has(targetId) ? pageHash(targetId) : undefined),
    unresolvedPageLabel: "未导出页面",
    diagramSvg: (blockId) => diagramSvgs.get(`${pageId}:${blockId}`),
    staticExport: true,
  };
}

/** Render one article at a time so a large subtree needs only one live layout. */
export async function createPdfArticleRenderer(exportPage: ExportPage, options: OfflineHtmlOptions) {
  const pagesObj = Object.fromEntries(exportPage.pages);
  const mermaidSvgs = await prepareStaticAssets(exportPage.entries.map(({ page }) => page));
  return (page: NotePage) => renderToStaticMarkup(
    <ReaderArticle
      pdf
      page={page}
      rootId={exportPage.root.id}
      pagesObj={pagesObj}
      viewId={options.viewId}
      context={{ ...offlineReaderContext(exportPage, page.id, mermaidSvgs, options.fileDataUrls), eagerMedia: true }}
    />,
  );
}

const OFFLINE_RUNTIME_JS = `(() => {
  const doc = document;
  const rootEl = doc.documentElement;
  rootEl.classList.add("has-js");
  const shell = doc.querySelector(".offline-shell");
  if (!shell) return;
  const rootId = shell.getAttribute("data-root-id") || "";
  const surface = shell.querySelector(".offline-surface");
  const pageEls = Array.from(shell.querySelectorAll(".offline-page"));
  const pageMap = new Map(pageEls.map((el) => [el.getAttribute("data-page-id"), el]));
  const navLinks = Array.from(shell.querySelectorAll("[data-offline-nav]"));
  const drawer = doc.getElementById("offline-drawer");
  const searchBackdrop = doc.getElementById("offline-search");
  const searchInput = doc.getElementById("offline-search-input");
  const searchList = doc.getElementById("offline-search-list");
  const lightbox = doc.getElementById("offline-lightbox");
  const lightboxImg = lightbox ? lightbox.querySelector("img") : null;
  const themeBtn = shell.querySelector("[data-offline-theme]");
  const navPane = shell.querySelector(".offline-nav-pane");
  const navResize = shell.querySelector(".offline-nav-resize");
  const mobilePillTitle = shell.querySelector("[data-offline-mobile-title]");
  let activeId = rootId;

  function pageIdFromHash() {
    const raw = window.location.hash.replace(/^#/, "");
    if (!raw) return rootId;
    const params = new URLSearchParams(raw);
    const id = params.get("page");
    if (id && pageMap.has(id)) return id;
    if (raw.startsWith("offline-page-")) {
      const legacy = raw.slice("offline-page-".length);
      if (pageMap.has(legacy)) return legacy;
    }
    return rootId;
  }

  function activatePage(nextId, scrollTop) {
    const targetId = pageMap.has(nextId) ? nextId : rootId;
    activeId = targetId;
    for (const [id, el] of pageMap) {
      el.classList.toggle("is-active", id === targetId);
    }
    for (const link of navLinks) {
      const isCurrent = link.getAttribute("data-offline-nav") === targetId;
      if (isCurrent) {
        link.setAttribute("aria-current", "page");
        if (link.closest(".offline-nav-pane")) {
          link.scrollIntoView({ block: "nearest" });
        }
      } else {
        link.removeAttribute("aria-current");
      }
    }
    const activeEl = pageMap.get(targetId);
    const title = (activeEl && activeEl.getAttribute("data-page-title")) || "";
    if (title) {
      doc.title = title + " · HeiNote";
      if (mobilePillTitle) mobilePillTitle.textContent = title;
    }
    if (scrollTop && surface) surface.scrollTop = 0;
  }

  function closeDrawer() {
    if (drawer) drawer.hidden = true;
    const pill = shell.querySelector("[data-offline-open-nav]");
    if (pill) pill.setAttribute("aria-expanded", "false");
  }

  function openDrawer() {
    if (!drawer) return;
    drawer.hidden = false;
    const pill = shell.querySelector("[data-offline-open-nav]");
    if (pill) pill.setAttribute("aria-expanded", "true");
  }

  // Initial route sync
  activatePage(pageIdFromHash(), false);
  window.addEventListener("hashchange", () => {
    activatePage(pageIdFromHash(), true);
    closeDrawer();
  });

  // Intercept internal #page= clicks for instant switching & drawer close
  doc.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    const dbTab = target.closest("[data-offline-db-tab]");
    if (dbTab) {
      const dbv = dbTab.closest(".dbv");
      const tabId = dbTab.getAttribute("data-offline-db-tab");
      if (dbv && tabId) {
        for (const btn of dbv.querySelectorAll("[data-offline-db-tab]")) {
          const on = btn.getAttribute("data-offline-db-tab") === tabId;
          btn.classList.toggle("is-active", on);
          btn.setAttribute("aria-selected", on ? "true" : "false");
          btn.tabIndex = on ? 0 : -1;
        }
        for (const panel of dbv.querySelectorAll("[data-offline-db-panel]")) {
          panel.hidden = panel.getAttribute("data-offline-db-panel") !== tabId;
        }
      }
      return;
    }

    const link = target.closest('a[href^="#page="]');
    if (link) {
      const href = link.getAttribute("href") || "";
      const params = new URLSearchParams(href.slice(1));
      const id = params.get("page");
      if (id && pageMap.has(id)) {
        event.preventDefault();
        if (window.location.hash !== href) window.location.hash = href;
        else activatePage(id, true);
        closeDrawer();
        closeSearch();
      }
      return;
    }

    if (target.closest("[data-offline-open-nav]")) {
      openDrawer();
      return;
    }
    if (target.closest("[data-offline-close-nav]") || target === drawer) {
      closeDrawer();
      return;
    }
    if (target.closest("[data-offline-open-search]")) {
      openSearch();
      return;
    }
    if (target === searchBackdrop) {
      closeSearch();
      return;
    }
    if (target.closest("[data-offline-fullscreen]")) {
      shell.classList.add("offline-shell--fullscreen");
      return;
    }
    if (target.closest("[data-offline-exit-fullscreen]")) {
      shell.classList.remove("offline-shell--fullscreen");
      return;
    }
    if (target.closest("[data-offline-theme]")) {
      toggleTheme();
      return;
    }
    if (target === lightbox || target === lightboxImg) {
      closeLightbox();
      return;
    }
    const img = target.closest(".offline-page img.public-reader__image");
    if (img && lightbox && lightboxImg) {
      const src = img.getAttribute("src");
      if (src && src !== "#") {
        lightboxImg.src = src;
        lightboxImg.alt = img.getAttribute("alt") || "";
        lightbox.hidden = false;
      }
    }
  });

  // Theme toggle
  function currentTheme() {
    const explicit = rootEl.getAttribute("data-theme");
    if (explicit === "dark" || explicit === "light") return explicit;
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  function syncThemeLabel() {
    if (!themeBtn) return;
    const dark = currentTheme() === "dark";
    themeBtn.setAttribute("aria-label", dark ? "切换到浅色模式" : "切换到深色模式");
    const span = themeBtn.querySelector("span");
    if (span) span.textContent = dark ? "浅色" : "深色";
  }
  function toggleTheme() {
    const next = currentTheme() === "dark" ? "light" : "dark";
    rootEl.setAttribute("data-theme", next);
    syncThemeLabel();
  }
  syncThemeLabel();

  // Lightbox
  function closeLightbox() {
    if (!lightbox) return;
    lightbox.hidden = true;
    if (lightboxImg) lightboxImg.removeAttribute("src");
  }

  // Sidebar width resize
  if (navResize && navPane) {
    navResize.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const startX = event.clientX;
      const startW = navPane.getBoundingClientRect().width;
      navResize.classList.add("is-dragging");
      const onMove = (move) => {
        const w = Math.max(180, Math.min(480, Math.round(startW + move.clientX - startX)));
        shell.style.setProperty("--offline-nav-w", w + "px");
      };
      const onUp = () => {
        navResize.classList.remove("is-dragging");
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    });
    navResize.addEventListener("dblclick", () => {
      shell.style.setProperty("--offline-nav-w", "256px");
    });
  }

  // Full-text search
  const indexEl = doc.getElementById("heinote-offline-index");
  let indexData = [];
  if (indexEl && indexEl.textContent) {
    try { indexData = JSON.parse(indexEl.textContent); } catch { indexData = []; }
  }
  let searchHits = [];
  let searchCursor = 0;

  function appendHighlighted(parent, text, query) {
    if (!query) {
      parent.textContent = text;
      return;
    }
    const lower = text.toLowerCase();
    const q = query.toLowerCase();
    let pos = 0;
    let found = lower.indexOf(q, pos);
    while (found !== -1) {
      if (found > pos) parent.appendChild(doc.createTextNode(text.slice(pos, found)));
      const mark = doc.createElement("mark");
      mark.textContent = text.slice(found, found + query.length);
      parent.appendChild(mark);
      pos = found + query.length;
      found = lower.indexOf(q, pos);
    }
    if (pos < text.length) parent.appendChild(doc.createTextNode(text.slice(pos)));
  }

  function makeExcerpt(text, query) {
    if (!text) return "";
    const lower = text.toLowerCase();
    const q = query.toLowerCase();
    const at = q ? lower.indexOf(q) : -1;
    if (at === -1) return text.length > 90 ? text.slice(0, 90) + "…" : text;
    const start = Math.max(0, at - 32);
    const end = Math.min(text.length, at + query.length + 56);
    return (start > 0 ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
  }

  function renderSearchHits(query) {
    if (!searchList) return;
    const trimmed = query.trim();
    const q = trimmed.toLowerCase();
    const scored = [];
    for (let i = 0; i < indexData.length; i += 1) {
      const item = indexData[i];
      if (!q) {
        scored.push({ rank: 0, order: i, item, excerpt: "" });
        if (scored.length >= 16) break;
        continue;
      }
      const titleLower = (item.title || "").toLowerCase();
      const textLower = (item.text || "").toLowerCase();
      const crumbLower = (item.crumb || "").toLowerCase();
      let rank = -1;
      if (titleLower.startsWith(q)) rank = 0;
      else if (titleLower.includes(q)) rank = 1;
      else if (textLower.includes(q)) rank = 2;
      else if (crumbLower.includes(q)) rank = 3;
      if (rank === -1) continue;
      scored.push({
        rank,
        order: i,
        item,
        excerpt: rank === 2 ? makeExcerpt(item.text, trimmed) : (item.text ? makeExcerpt(item.text, trimmed) : ""),
      });
    }
    scored.sort((a, b) => a.rank - b.rank || a.order - b.order);
    searchHits = scored.slice(0, 20);
    searchCursor = 0;
    searchList.textContent = "";
    if (!searchHits.length) {
      const empty = doc.createElement("div");
      empty.className = "offline-search__empty";
      empty.textContent = trimmed ? "没有找到包含「" + trimmed + "」的页面" : "暂无可搜索页面";
      searchList.appendChild(empty);
      return;
    }
    searchHits.forEach((entry, idx) => {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "offline-search__hit" + (idx === 0 ? " is-active" : "");
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", idx === 0 ? "true" : "false");
      const head = doc.createElement("div");
      head.className = "offline-search__hit-head";
      const titleEl = doc.createElement("span");
      titleEl.className = "offline-search__hit-title";
      appendHighlighted(titleEl, entry.item.title || "无标题", trimmed);
      head.appendChild(titleEl);
      if (entry.item.crumb) {
        const crumbEl = doc.createElement("span");
        crumbEl.className = "offline-search__hit-crumb";
        crumbEl.textContent = entry.item.crumb;
        head.appendChild(crumbEl);
      }
      btn.appendChild(head);
      if (entry.excerpt) {
        const exc = doc.createElement("div");
        exc.className = "offline-search__hit-excerpt";
        appendHighlighted(exc, entry.excerpt, trimmed);
        btn.appendChild(exc);
      }
      btn.addEventListener("pointermove", () => setSearchCursor(idx));
      btn.addEventListener("click", () => selectSearchHit(entry.item.id));
      searchList.appendChild(btn);
    });
  }

  function setSearchCursor(next) {
    if (!searchList || !searchHits.length) return;
    searchCursor = (next + searchHits.length) % searchHits.length;
    const buttons = searchList.querySelectorAll(".offline-search__hit");
    buttons.forEach((btn, idx) => {
      const on = idx === searchCursor;
      btn.classList.toggle("is-active", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
      if (on) btn.scrollIntoView({ block: "nearest" });
    });
  }

  function selectSearchHit(id) {
    closeSearch();
    const href = "#page=" + encodeURIComponent(id);
    if (window.location.hash !== href) window.location.hash = href;
    else activatePage(id, true);
  }

  function openSearch() {
    if (!searchBackdrop || !searchInput) return;
    searchBackdrop.hidden = false;
    searchInput.value = "";
    renderSearchHits("");
    searchInput.focus();
  }

  function closeSearch() {
    if (!searchBackdrop) return;
    searchBackdrop.hidden = true;
  }

  if (searchInput) {
    searchInput.addEventListener("input", () => renderSearchHits(searchInput.value));
    searchInput.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSearchCursor(searchCursor + 1);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setSearchCursor(searchCursor - 1);
      } else if (event.key === "Enter" && searchHits[searchCursor]) {
        event.preventDefault();
        selectSearchHit(searchHits[searchCursor].item.id);
      }
    });
  }

  // Global keyboard shortcuts
  window.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k" && searchBackdrop) {
      event.preventDefault();
      if (searchBackdrop.hidden) openSearch();
      else closeSearch();
      return;
    }
    if (event.key === "Escape") {
      if (lightbox && !lightbox.hidden) { closeLightbox(); return; }
      if (searchBackdrop && !searchBackdrop.hidden) { closeSearch(); return; }
      if (drawer && !drawer.hidden) { closeDrawer(); return; }
      if (shell.classList.contains("offline-shell--fullscreen")) {
        shell.classList.remove("offline-shell--fullscreen");
      }
    }
  });

  // Update shortcut hint for non-Apple platforms
  const kbd = shell.querySelector("[data-offline-search-kbd]");
  if (kbd && typeof navigator !== "undefined" && !/Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)) {
    kbd.textContent = "Ctrl K";
  }
})();`;

/** Build a single self-contained offline HTML share document containing the
 *  root page, all reachable subpages, sidebar directory tree, inline base64
 *  attachments, full-text search index, and lightweight client runtime. */
export async function buildOfflineHtml(exportPage: ExportPage, options: OfflineHtmlOptions = {}): Promise<string> {
  const { root, entries, pages } = exportPage;
  const pagesObj: Record<string, NotePage> = Object.fromEntries(pages.entries());
  const allPages = entries.map((entry) => entry.page);
  const mermaidSvgs = await prepareStaticAssets(allPages);
  const { tree, listedCount } = buildOfflineNavTree(exportPage);
  const hasNav = listedCount > 1;
  const hasSearch = entries.length > 1;
  const rootContext = offlineReaderContext(exportPage, root.id, mermaidSvgs, options.fileDataUrls);
  const rootTitle = titleOf(root);

  const shellMarkup = renderToStaticMarkup(
    <div
      className={`offline-shell${hasNav ? " offline-shell--with-nav" : ""}`}
      data-root-id={root.id}
    >
      <header className="offline-head">
        <a href={pageHash(root.id)} className="offline-brand">HeiNote</a>
        <span className="offline-badge">
          <Globe size={13} aria-hidden="true" />
          离线分享
        </span>
        {hasSearch ? (
          <button type="button" className="offline-head__btn" data-offline-open-search aria-label="搜索页面">
            <Search size={13} aria-hidden="true" />
            <span className="offline-head__label--hide-sm">搜索</span>
            <kbd data-offline-search-kbd aria-hidden="true">⌘K</kbd>
          </button>
        ) : null}
        <button type="button" className="offline-head__btn" data-offline-theme aria-label="切换深色模式">
          <Moon size={13} aria-hidden="true" />
          <span className="offline-head__label--hide-sm">深色</span>
        </button>
        <button type="button" className="offline-head__btn" data-offline-fullscreen aria-label="全屏视图">
          <Maximize2 size={13} aria-hidden="true" />
          <span className="offline-head__label--hide-sm">全屏</span>
        </button>
      </header>
      <button type="button" className="offline-fullscreen-exit" data-offline-exit-fullscreen aria-label="退出全屏">
        退出全屏 · Esc
      </button>
      <div className="offline-stage">
        {hasNav ? (
          <aside className="offline-nav-pane" aria-label="页面目录">
            <nav className="offline-nav" aria-label="离线页面目录">
              <OfflineNavBranch pages={tree.roots} tree={tree} rootId={root.id} context={rootContext} />
            </nav>
            <div className="offline-nav-resize" role="separator" aria-label="调整目录宽度" aria-orientation="vertical" />
          </aside>
        ) : null}
        <main className="offline-surface">
          {entries.map(({ page }) => {
            const context = offlineReaderContext(exportPage, page.id, mermaidSvgs, options.fileDataUrls);
            return (
              <section
                key={page.id}
                id={`offline-page-${page.id}`}
                className={`offline-page${page.id === root.id ? " is-active" : ""}`}
                data-page-id={page.id}
                data-page-title={titleOf(page)}
              >
                <ReaderArticle
                  page={page}
                  rootId={root.id}
                  pagesObj={pagesObj}
                  viewId={options.viewId}
                  context={context}
                />
              </section>
            );
          })}
        </main>
        {hasNav ? (
          <div className="offline-mobile-pill-wrap">
            <button type="button" className="offline-mobile-pill" data-offline-open-nav aria-label="打开目录" aria-expanded="false">
              <Menu size={15} aria-hidden="true" />
              <span data-offline-mobile-title>{rootTitle}</span>
            </button>
          </div>
        ) : null}
      </div>
      {hasNav ? (
        <div id="offline-drawer" className="offline-drawer" hidden role="dialog" aria-modal="true" aria-label="页面目录">
          <div className="offline-drawer__sheet">
            <div className="offline-drawer__head">
              <strong>{rootTitle}</strong>
              <button type="button" className="offline-drawer__close" data-offline-close-nav>关闭</button>
            </div>
            <nav className="offline-nav" aria-label="离线页面目录">
              <OfflineNavBranch pages={tree.roots} tree={tree} rootId={root.id} context={rootContext} />
            </nav>
          </div>
        </div>
      ) : null}
      {hasSearch ? (
        <div id="offline-search" className="offline-search-backdrop" hidden role="dialog" aria-modal="true" aria-label="搜索页面">
          <div className="offline-search">
            <div className="offline-search__bar">
              <Search size={16} aria-hidden="true" />
              <input id="offline-search-input" className="offline-search__input" type="search" placeholder="搜索此离线分享中的所有页面…" aria-label="搜索页面" />
            </div>
            <div id="offline-search-list" className="offline-search__list" role="listbox" aria-label="搜索结果" />
          </div>
        </div>
      ) : null}
      <div id="offline-lightbox" className="offline-lightbox" hidden role="dialog" aria-modal="true" aria-label="图片预览">
        <img alt="" />
      </div>
    </div>,
  );

  const title = escapeAttr(`${rootTitle} · HeiNote`);
  const searchScript = hasSearch
    ? `<script type="application/json" id="heinote-offline-index">${safeJsonForScript(buildSearchIndex(exportPage, pagesObj))}</script>`
    : "";

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>${EXPORT_CSS}</style></head><body class="public-reader">${shellMarkup}${searchScript}<script>${OFFLINE_RUNTIME_JS}</script></body></html>`;
}
