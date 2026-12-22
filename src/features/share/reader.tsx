import { FileText, Frame, Presentation, Type } from "lucide-react";
import { Fragment, useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { AudioPlayer } from "../../components/AudioPlayer";
import { lineLink, orderedBlocks, pageFirstLine } from "../../core/block-tree";
import { denormalizeStrokePoints, strokeToSvgPath } from "../../core/canvas";
import { downloadFileName, fileCategory, filePreviewKind, formatFileSize } from "../../core/files";
import { alignOf, CELL_FILLS, colorOf, isPhantom, resolvedTableWidths, spanAnchorAt, tableGrid } from "../../core/simple-table";
import type { Block, BlockTree, InlineContent, NotePage, StoredFile } from "../../core/types";
import { FileCategoryIcon } from "../editor/FileIcon";
import { pageIcon } from "../editor/page-decoration";
import { codeHtml, codeLanguage, highlighterReady, whenHighlighterReady } from "../editor/code-highlight";
import { MermaidDiagram } from "../editor/MermaidDiagram";
import { PlantUmlDiagram } from "../editor/PlantUmlDiagram";
import { MathView } from "../editor/math-render";

/* The read-only page renderer PublicShare draws a shared page with — pulled
   out so an export can render the same page into a static file. The only
   thing an export changes is WHERE links and file bytes point: that comes
   in through `ReaderContext`, not through a second renderer. */

/** What a reader needs to resolve what a block points at. The public share
 *  answers with its token and `/api/public/…` addresses; an export answers
 *  with paths inside the zip it is writing. */
export interface ReaderContext {
  /** Pages this reader may reach (title text and link targets). */
  pages: Map<string, NotePage>;
  /** Where a stored file's bytes live for this reader. */
  fileHref(file: StoredFile): string;
  /** Where a page link opens; a page not in `pages` gets no link. */
  pageHref(pageId: string): string | undefined;
  /** What a page mention that cannot be resolved reads as. */
  unresolvedPageLabel: string;
  /** Optional click handler for opening an image in the full-size viewer. */
  onImageClick?(file: StoredFile): void;
  /** Optional click handler for previewing a non-image file in a modal. */
  onFileClick?(file: StoredFile): void;
  /** Load media eagerly (e.g. offscreen image capture without IntersectionObserver). */
  eagerMedia?: boolean;
  /** Called when an async diagram or image finishes rendering or fails. */
  onMediaReady?: () => void;
  /** Pre-rendered standalone diagram SVG (Mermaid / PlantUML) for static HTML exports (SSR never runs effects). */
  diagramSvg?(blockId: string, source: string): string | undefined;
  /** True when rendering a zero-JS static HTML export (uses native <audio controls>, MathML, etc.). */
  staticExport?: boolean;
}

const COLORS = new Set(["gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"]);

function contentStyle(color?: string): CSSProperties | undefined {
  if (!color) return undefined;
  const background = color.endsWith("_background");
  const name = background ? color.slice(0, -11) : color;
  if (!COLORS.has(name)) return undefined;
  return background
    ? { backgroundColor: `var(--bg-${name})` }
    : ({ color: `var(--text-${name})`, "--strong-ink": `var(--text-${name})` } as CSSProperties);
}

export function titleOf(page: NotePage): string { return page.title || pageFirstLine(page) || "无标题"; }

/** Only links that survive outside the reader: page ids resolve through
 *  `pageHref`, external links keep to safe schemes. */
function safeHref(value: string | undefined, context: ReaderContext): string | undefined {
  if (!value) return undefined;
  if (value.startsWith("#")) {
    let id: string;
    try { id = decodeURIComponent(value.slice(1)); } catch { return undefined; }
    return context.pages.has(id) ? context.pageHref(id) : undefined;
  }
  try {
    const url = new URL(value);
    return ["https:", "http:", "mailto:", "tel:"].includes(url.protocol) ? url.href : undefined;
  } catch { return undefined; }
}

export function ReaderInline({ content, context }: { content: InlineContent; context: ReaderContext }) {
  return <>{content.map((run, index) => {
    const mention = run.mention;
    if (mention) {
      switch (mention.kind) {
        case "image": {
          const clickable = Boolean(context.onImageClick);
          return <img
            key={index}
            className={`public-reader__image${clickable ? " is-clickable" : ""}`}
            src={context.fileHref(mention.file)}
            alt={mention.file.name}
            loading={context.eagerMedia ? "eager" : "lazy"}
            width={mention.width ?? mention.file.width}
            height={mention.width ? undefined : mention.file.height}
            style={{ maxWidth: "100%", height: "auto" }}
            tabIndex={clickable ? 0 : undefined}
            role={clickable ? "button" : undefined}
            onLoad={context.onMediaReady}
            onError={context.onMediaReady}
            onClick={clickable ? () => context.onImageClick!(mention.file) : undefined}
            onKeyDown={clickable ? (event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                context.onImageClick!(mention.file);
              }
            } : undefined}
          />;
        }
        case "file": {
          const file = mention.file;
          const href = context.fileHref(file);
          const canPreview = Boolean(context.onFileClick && filePreviewKind(file));
          const alone = content.filter((r) => r.mention).length === 1 && !content.filter((r) => !r.mention).map((r) => r.text).join("").trim();
          const asCard = mention.display === "card" || (mention.display !== "inline" && alone);
          const cls = `public-reader__file-chip${asCard ? " public-reader__file-chip--card" : ""}`;
          if (canPreview) {
            return (
              <button
                key={index}
                type="button"
                className={cls}
                onClick={() => context.onFileClick?.(file)}
                title={`预览 ${file.name}`}
              >
                <FileCategoryIcon file={file} size={15} />
                <span className="public-reader__file-name">{file.name}</span>
                <span className="public-reader__file-size">{formatFileSize(file.size)}</span>
              </button>
            );
          }
          return (
            <a
              key={index}
              className={cls}
              href={href}
              download={downloadFileName(file)}
              target="_blank"
              rel="noopener noreferrer"
              title={`下载 ${file.name}`}
            >
              <FileCategoryIcon file={file} size={15} />
              <span className="public-reader__file-name">{file.name}</span>
              <span className="public-reader__file-size">{formatFileSize(file.size)}</span>
            </a>
          );
        }
        case "page": {
          const target = context.pages.get(mention.page_id);
          const href = target ? context.pageHref(target.id) : undefined;
          return target ? <a key={index} href={href}>{titleOf(target)}</a> : <span key={index} className="account-muted">{context.unresolvedPageLabel}</span>;
        }
        case "date":
          return <time key={index} dateTime={mention.date}>{mention.date}</time>;
        case "equation":
          return <span key={index} className="public-reader__math-inline"><MathView expression={mention.expression} display={false} output={context.staticExport ? "mathml" : "htmlAndMathml"} /></span>;
        default: {
          const _exhaustive: never = mention;
          return _exhaustive;
        }
      }
    }
    const marks = run.marks;
    let child: ReactNode = run.text;
    if (marks?.code) child = <code>{child}</code>;
    if (marks?.bold) child = <strong>{child}</strong>;
    if (marks?.italic) child = <em>{child}</em>;
    if (marks?.underline) child = <u>{child}</u>;
    if (marks?.strike) child = <s>{child}</s>;
    if (marks?.color) child = <span style={contentStyle(marks.color)}>{child}</span>;
    const href = safeHref(marks?.link, context);
    if (href) child = <a href={href} {...(href.startsWith("#") ? {} : { target: "_blank", rel: "noopener noreferrer" })}>{child}</a>;
    return <Fragment key={index}>{child}</Fragment>;
  })}</>;
}

/** A code block on the reader, coloured like the editor's. The grammar
 *  chunk loads with the first code block on the page; until it arrives —
 *  or if it fails — the code shows as plain text. */
export function ReaderCode({ source, language }: { source: string; language?: string }) {
  const [coloured, setColoured] = useState(highlighterReady);
  useEffect(() => {
    if (coloured) return;
    return whenHighlighterReady(() => setColoured(true));
  }, [coloured]);
  return <pre><code dangerouslySetInnerHTML={{ __html: codeHtml(source, language) }} /></pre>;
}

function BlockBody({ block, context }: { block: Block; context: ReaderContext }) {
  const text = <ReaderInline content={block.content} context={context} />;
  switch (block.kind) {
    case "heading1": return <h2>{text}</h2>;
    case "heading2": return <h3>{text}</h3>;
    case "heading3": return <h4>{text}</h4>;
    case "heading4": return <h5>{text}</h5>;
    case "heading5": return <h6>{text}</h6>;
    case "divider": return <hr />;
    case "quote": return <blockquote>{text}</blockquote>;
    case "callout": return <aside className="public-reader__callout"><span aria-hidden="true">{block.icon || "💡"}</span><div>{text}</div></aside>;
    case "todo": return <div className={`public-reader__todo${block.checked ? " is-checked" : ""}`}><span role="img" aria-label={block.checked ? "已完成" : "未完成"}>{block.checked ? "☑" : "☐"}</span><span>{text}</span></div>;
    case "code": {
      const source = block.content.map((run) => run.text).join("");
      const langId = codeLanguage(block.language).id;
      const isDiagram = langId === "mermaid" || langId === "plantuml";
      const diagramClass = langId === "plantuml" ? "plantuml" : "mermaid";
      const diagramHostClass = `${diagramClass}__host`;
      const diagramSourceClass = `${diagramClass}__source`;
      const diagramLabel = langId === "plantuml" ? "PlantUML diagram" : "Mermaid diagram";
      const diagramSourceLabel = langId === "plantuml" ? "PlantUML 源码" : "Mermaid 源码";
      const staticSvg = isDiagram ? context.diagramSvg?.(block.id, source) : undefined;
      /* A diagram block reads as its diagram here; keep the raw source tucked
         inside a collapsed <details> disclosure so the reader sees the diagram
         without duplicate text while keeping the source copyable on demand. */
      if (isDiagram) {
        if (context.staticExport) {
          if (staticSvg) {
            return <>
              <div className={diagramClass} role="region" tabIndex={0} aria-label={diagramLabel}>
                <div className={diagramHostClass} dangerouslySetInnerHTML={{ __html: staticSvg }} />
              </div>
              <details className={diagramSourceClass}>
                <summary>{diagramSourceLabel}</summary>
                <ReaderCode source={source} language={block.language} />
              </details>
            </>;
          }
          return <ReaderCode source={source} language={block.language} />;
        }
        return <>
          {staticSvg
            ? <div className={diagramClass} role="region" tabIndex={0} aria-label={diagramLabel}><div className={diagramHostClass} dangerouslySetInnerHTML={{ __html: staticSvg }} /></div>
            : langId === "plantuml"
              ? <PlantUmlDiagram text={source} eager={context.eagerMedia} onRendered={context.onMediaReady} />
              : <MermaidDiagram text={source} eager={context.eagerMedia} onRendered={context.onMediaReady} />}
          {source.trim() ? (
            <details className={diagramSourceClass}>
              <summary>{diagramSourceLabel}</summary>
              <ReaderCode source={source} language={block.language} />
            </details>
          ) : null}
        </>;
      }
      return <ReaderCode source={source} language={block.language} />;
    }
    case "equation":
      return <div className="public-reader__equation"><MathView expression={block.content.map((run) => run.text).join("")} display output={context.staticExport ? "mathml" : "htmlAndMathml"} /></div>;
    case "file": {
      const file = block.file;
      if (!file) return <div>文件不可用</div>;
      const href = context.fileHref(file);
      if (fileCategory(file) === "audio") {
        const downloadHref = href.includes("?")
          ? `${href}&download=1&name=${encodeURIComponent(downloadFileName(file))}`
          : href;
        if (context.staticExport) {
          return (
            <div className="public-reader__audio-block">
              <div className="public-reader__audio-static">
                <div className="public-reader__audio-static-head">
                  <FileCategoryIcon file={file} size={15} />
                  <span>{file.name}</span>
                  <span className="public-reader__file-size">{formatFileSize(file.size)}</span>
                  <a href={downloadHref} download={downloadFileName(file)}>下载</a>
                </div>
                <audio controls preload="metadata" src={href} />
              </div>
              {block.content.length ? <p>{text}</p> : null}
            </div>
          );
        }
        return (
          <div className="public-reader__audio-block">
            <AudioPlayer file={file} src={href} downloadHref={downloadHref} />
            {block.content.length ? <p>{text}</p> : null}
          </div>
        );
      }
      const canPreview = Boolean(context.onFileClick && filePreviewKind(file));
      return (
        <div>
          {canPreview ? (
            <button type="button" className="public-reader__file" onClick={() => context.onFileClick?.(file)}>
              <FileCategoryIcon file={file} size={16} />
              <span>{file.name}</span>
              <span className="public-reader__file-size">{formatFileSize(file.size)}</span>
            </button>
          ) : (
            <a className="public-reader__file" href={href} download={downloadFileName(file)} target="_blank" rel="noopener noreferrer">
              <FileCategoryIcon file={file} size={16} />
              <span>{file.name}</span>
              <span className="public-reader__file-size">{formatFileSize(file.size)}</span>
            </a>
          )}
          {block.content.length ? <p>{text}</p> : null}
        </div>
      );
    }
    case "table": {
      if (!block.table) return null;
      const grid = tableGrid(block.table);
      const widths = resolvedTableWidths(grid);
      const totalWidth = widths.reduce((sum, w) => sum + w, 0);
      const col0Id = grid.columns[0]?.id;
      const hasCol0HorizontalSpan = Boolean(col0Id && grid.spans.some((span) => span.column === col0Id && span.columns > 1));
      const stickyFirst = grid.columns.length >= 4 && !hasCol0HorizontalSpan;
      return (
        <div
          className="public-reader__table"
          data-sticky-first={stickyFirst ? "true" : undefined}
          tabIndex={0}
          role="region"
          aria-label="表格"
        >
          <table style={{ width: totalWidth || undefined }}>
            <colgroup>
              {grid.columns.map((column, columnIndex) => (
                <col key={column.id} style={{ width: `${widths[columnIndex]}px` }} />
              ))}
            </colgroup>
            <tbody>
              {grid.rows.map((row, rowIndex) => (
                <tr key={row.id}>
                  {grid.columns.map((column, columnIndex) => {
                    if (isPhantom(grid, rowIndex, columnIndex)) return null;
                    const anchored = spanAnchorAt(grid, rowIndex, columnIndex);
                    const align = alignOf(grid, rowIndex, columnIndex);
                    const fill = colorOf(grid, rowIndex, columnIndex);
                    const Cell = (rowIndex === 0 && grid.header_row) || (columnIndex === 0 && grid.header_column) ? "th" : "td";
                    const style: CSSProperties | undefined = (align.h || align.v || fill)
                      ? {
                          ...(align.h ? { textAlign: align.h } : {}),
                          ...(align.v ? { verticalAlign: align.v === "middle" ? "middle" : align.v } : {}),
                          ...(fill ? { backgroundColor: CELL_FILLS[fill] } : {}),
                        }
                      : undefined;
                    return (
                      <Cell
                        key={column.id}
                        scope={Cell === "th" ? (rowIndex === 0 && grid.header_row ? "col" : "row") : undefined}
                        colSpan={anchored && anchored.span.columns > 1 ? anchored.span.columns : undefined}
                        rowSpan={anchored && anchored.span.rows > 1 ? anchored.span.rows : undefined}
                        style={style}
                      >
                        <ReaderInline content={row.cells[column.id] ?? []} context={context} />
                      </Cell>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    case "embed": {
      const embed = block.embed;
      const href = safeHref(embed?.url, context);
      return <div className="public-reader__embed">{href ? <a href={href} target="_blank" rel="noopener noreferrer">{embed?.provider === "youtube" ? embed.title || "打开视频" : embed?.provider === "x" ? embed.name || `@${embed.handle}` : "打开链接"}</a> : null}
        {embed?.provider === "x" && embed.text ? <p>{embed.text}</p> : null}{block.content.length ? <p>{text}</p> : null}</div>;
    }
    case "page": {
      const link = lineLink(block);
      const target = link ? context.pages.get(link.page_id) : undefined;
      const href = target ? context.pageHref(target.id) : undefined;
      const title = <>{block.name ? <strong>{block.name}</strong> : null}{text}</>;
      return target ? <a href={href} className="public-reader__page-link">{title}</a> : <div>{title}</div>;
    }
    case "canvas_card":
    case "canvas_group":
    case "canvas_shape":
    case "canvas_edge":
      return block.content.length ? <div className="public-reader__paragraph">{text}</div> : null;
    case "canvas_ink": {
      if (!block.frame || !block.ink?.strokes.length) return null;
      const w = Math.max(1, block.frame.w);
      const h = Math.max(1, block.frame.h);
      return (
        <svg className="public-reader__ink" viewBox={`0 0 ${w} ${h}`} width={Math.min(480, w)} style={{ maxWidth: "100%", height: "auto", display: "block" }}>
          {block.ink.strokes.map((stroke) => {
            const pts = denormalizeStrokePoints({ x: 0, y: 0, w, h }, stroke);
            const d = strokeToSvgPath(pts);
            return d ? (
              <path
                key={stroke.id}
                d={d}
                fill="none"
                stroke={stroke.color}
                strokeWidth={stroke.width}
                strokeOpacity={stroke.opacity ?? 1}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ) : null;
          })}
        </svg>
      );
    }
    case "text":
    case "bullet":
    case "numbered":
    case "slide":
      return <div className="public-reader__paragraph">{text}<br className="public-reader__empty-line" /></div>;
    default: {
      const _exhaustive: never = block.kind;
      return _exhaustive;
    }
  }
}

export function ReaderBlocks({ tree, parentId = null, context, ancestors = new Set<string>() }: {
  tree: BlockTree; parentId?: string | null; context: ReaderContext; ancestors?: Set<string>;
}) {
  const blocks = orderedBlocks(tree, parentId).filter((block) => !ancestors.has(block.id));
  const children: ReactNode[] = [];
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index];
    if (block.kind === "bullet" || block.kind === "numbered") {
      const kind = block.kind;
      const list: ReactNode[] = [];
      do {
        const item = blocks[index];
        list.push(<li key={item.id} data-block-id={item.id} style={contentStyle(item.color)}><ReaderInline content={item.content} context={context} />
          <ReaderBlocks tree={tree} parentId={item.id} context={context} ancestors={new Set([...ancestors, item.id])} /></li>);
        index++;
      } while (index < blocks.length && blocks[index].kind === kind);
      index--;
      children.push(kind === "bullet" ? <ul key={block.id}>{list}</ul> : <ol key={block.id}>{list}</ol>);
    } else {
      children.push(<div key={block.id} data-block-id={block.id} className={`public-reader__block public-reader__block--${block.kind}`}
        style={{ ...contentStyle(block.color), textAlign: block.align }}>
        <BlockBody block={block} context={context} />
        <div className="public-reader__nested"><ReaderBlocks tree={tree} parentId={block.id} context={context} ancestors={new Set([...ancestors, block.id])} /></div>
      </div>);
    }
  }
  return <>{children}</>;
}

/** A page's icon in the reader: the picture or emoji it was given, else the
 *  page glyph. The picture's bytes come from the reader's own fileHref. */
export function ReaderPageIcon({ page, context, size = 16 }: { page: NotePage; context: ReaderContext; size?: number }) {
  const icon = pageIcon(page);
  if (icon?.kind === "image") {
    return <img
      className="public-reader__page-icon"
      src={context.fileHref({ ...icon.file, path: icon.file.preview ?? icon.file.path })}
      alt=""
      width={size}
      height={size}
      onLoad={context.onMediaReady}
      onError={context.onMediaReady}
    />;
  }
  if (icon?.kind === "emoji") return <span aria-hidden="true">{icon.emoji}</span>;
  if (page.kind === "canvas") return <Frame size={size} aria-hidden="true" />;
  if (page.kind === "typst") return <Type size={size} aria-hidden="true" />;
  if (page.kind === "slides") return <Presentation size={size} aria-hidden="true" />;
  return <FileText size={size} aria-hidden="true" />;
}
