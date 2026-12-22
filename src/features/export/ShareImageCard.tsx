import { Paperclip } from "lucide-react";
import { useMemo, type CSSProperties } from "react";
import { lineLink } from "../../core/block-tree";
import { alignOf, colorOf, isPhantom, resolvedTableWidths, spanAnchorAt, tableGrid } from "../../core/simple-table";
import type { NotePage, StoredFile } from "../../core/types";
import { codeLanguage, PLAIN_TEXT } from "../editor/code-highlight";
import { MathView } from "../editor/math-render";
import { MermaidDiagram } from "../editor/MermaidDiagram";
import { PlantUmlDiagram } from "../editor/PlantUmlDiagram";
import { pageCover, pageFont, pageIcon } from "../editor/page-decoration";
import { ReaderCode, ReaderInline, ReaderPageIcon, titleOf, type ReaderContext } from "../share/reader";
import type { ShareFlowItem, ShareImageMode, ShareImageTheme } from "./share-image-layout";

export interface ShareImageCardProps {
  page: NotePage;
  pages: Map<string, NotePage>;
  assets: Map<string, string>;
  items: readonly ShareFlowItem[];
  mode: ShareImageMode;
  theme: ShareImageTheme;
  framed: boolean;
  showFooter: boolean;
  pageIndex: number;
  totalPages: number;
  measureMode?: boolean;
  onMediaReady?: () => void;
  cardRef?: (el: HTMLDivElement | null) => void;
}

const CONTENT_COLORS = new Set(["gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"]);

function blockColorStyle(color?: string): CSSProperties | undefined {
  if (!color) return undefined;
  const background = color.endsWith("_background");
  const name = background ? color.slice(0, -11) : color;
  if (!CONTENT_COLORS.has(name)) return undefined;
  return background ? { backgroundColor: `var(--bg-${name})` } : { color: `var(--text-${name})` };
}

function formatShareDate(iso?: string): string {
  const date = iso ? new Date(iso) : new Date();
  if (Number.isNaN(date.getTime())) return "";
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}.${month}.${day}`;
}

function ShareItemBody({ item, context }: { item: ShareFlowItem; context: ReaderContext }) {
  const { block } = item;
  const inline = <ReaderInline content={item.textSlice ?? block.content} context={context} />;

  switch (block.kind) {
    case "heading1": return <h2>{inline}</h2>;
    case "heading2": return <h3>{inline}</h3>;
    case "heading3": return <h4>{inline}</h4>;
    case "heading4": return <h5>{inline}</h5>;
    case "heading5": return <h6>{inline}</h6>;
    case "divider": return <hr />;
    case "quote": return <blockquote>{inline}</blockquote>;
    case "callout":
      return (
        <aside className="public-reader__callout">
          <span aria-hidden="true">{block.icon || "💡"}</span>
          <div>{inline}</div>
        </aside>
      );
    case "todo":
      return (
        <div className={`public-reader__todo${block.checked ? " is-checked" : ""}`}>
          <span role="img" aria-label={block.checked ? "已完成" : "未完成"}>{block.checked ? "☑" : "☐"}</span>
          <span>{inline}</span>
        </div>
      );
    case "bullet":
      return (
        <div className="share-card__list-row share-card__list-row--bullet">
          <span className="share-card__list-marker" aria-hidden="true">•</span>
          <div className="share-card__list-body">{inline}</div>
        </div>
      );
    case "numbered":
      return (
        <div className="share-card__list-row share-card__list-row--numbered">
          <span className="share-card__list-marker">{item.listIndex ?? 1}.</span>
          <div className="share-card__list-body">{inline}</div>
        </div>
      );
    case "code": {
      const source = item.codeSlice ? item.codeSlice.text : block.content.map((run) => run.text).join("");
      const lang = codeLanguage(block.language);
      if (lang.id === "mermaid" && !item.codeSlice) {
        return <MermaidDiagram text={source} eager onRendered={context.onMediaReady} />;
      }
      if (lang.id === "plantuml" && !item.codeSlice) {
        return <PlantUmlDiagram text={source} eager onRendered={context.onMediaReady} />;
      }
      return (
        <div className="share-card__code-wrap">
          {lang.id !== PLAIN_TEXT && !item.codeSlice?.continued ? (
            <div className="share-card__code-lang">{lang.label}</div>
          ) : null}
          <ReaderCode source={source} language={block.language} />
        </div>
      );
    }
    case "equation":
      return (
        <div className="public-reader__equation">
          <MathView expression={block.content.map((run) => run.text).join("")} display />
        </div>
      );
    case "file":
      return (
        <div className="public-reader__file">
          <Paperclip size={15} aria-hidden="true" />
          <span>{block.file?.name || "文件"}</span>
        </div>
      );
    case "table": {
      if (!block.table) return null;
      if (item.tableRowCard) {
        const card = item.tableRowCard;
        return (
          <div
            className="share-row-card"
            data-first={card.isFirst ? "true" : undefined}
            data-last={card.isLast ? "true" : undefined}
          >
            <div className="share-row-card__head">
              <div className="share-row-card__title">
                {card.title.length ? <ReaderInline content={card.title} context={context} /> : <span className="account-muted">—</span>}
              </div>
              <span className="share-row-card__index">{card.rowIndex + 1} / {card.totalRows}</span>
            </div>
            <dl className="share-row-card__grid">
              {card.fields.map((field, fieldIndex) => (
                <div
                  key={fieldIndex}
                  className={field.wide ? "share-row-card__field share-row-card__field--wide" : "share-row-card__field"}
                >
                  <dt className="share-row-card__label">{field.label}</dt>
                  <dd className="share-row-card__value">
                    {field.value.length ? <ReaderInline content={field.value} context={context} /> : <span className="account-muted">—</span>}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        );
      }

      const grid = tableGrid(block.table);
      const slice = item.tableSlice;
      const pcts = slice?.columnWidthsPct ?? (() => {
        const widths = resolvedTableWidths(grid);
        const totalW = widths.reduce((sum, w) => sum + w, 0) || 1;
        return widths.map((w) => Number(((w / totalW) * 100).toFixed(2)));
      })();
      const rowIndices = slice?.rowIndices ?? grid.rows.map((_, i) => i);

      return (
        <div
          className="public-reader__table"
          data-compact={slice?.compact ? "true" : undefined}
        >
          <table>
            <colgroup>
              {grid.columns.map((column, colIndex) => (
                <col key={column.id} style={{ width: `${pcts[colIndex]}%` }} />
              ))}
            </colgroup>
            <tbody>
              {rowIndices.map((rowIndex) => {
                const row = grid.rows[rowIndex];
                if (!row) return null;
                return (
                  <tr key={`${row.id}:${rowIndex}`}>
                    {grid.columns.map((column, columnIndex) => {
                      if (isPhantom(grid, rowIndex, columnIndex)) return null;
                      const anchored = spanAnchorAt(grid, rowIndex, columnIndex);
                      const align = alignOf(grid, rowIndex, columnIndex);
                      const fill = colorOf(grid, rowIndex, columnIndex);
                      const isHead = (rowIndex === 0 && grid.header_row) || (columnIndex === 0 && grid.header_column);
                      const Cell = isHead ? "th" : "td";
                      const style: CSSProperties | undefined = (align.h || align.v || fill)
                        ? {
                            ...(align.h ? { textAlign: align.h } : {}),
                            ...(align.v ? { verticalAlign: align.v === "middle" ? "middle" : align.v } : {}),
                            ...(fill ? { backgroundColor: `var(--bg-${fill})` } : {}),
                          }
                        : undefined;
                      return (
                        <Cell
                          key={column.id}
                          colSpan={anchored && anchored.span.columns > 1 ? anchored.span.columns : undefined}
                          rowSpan={anchored && anchored.span.rows > 1 ? anchored.span.rows : undefined}
                          style={style}
                        >
                          <ReaderInline content={row.cells[column.id] ?? []} context={context} />
                        </Cell>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      );
    }
    case "embed": {
      const embed = block.embed;
      const label = !embed
        ? "外部链接"
        : embed.provider === "youtube"
          ? embed.title || embed.url || "YouTube 视频"
          : embed.name || `@${embed.handle}`;
      return (
        <div className="public-reader__embed">
          <strong>{label}</strong>
          {embed?.provider === "x" && embed.text ? <p>{embed.text}</p> : null}
          {block.content.length ? <p>{inline}</p> : null}
        </div>
      );
    }
    case "page": {
      const link = lineLink(block);
      const target = link ? context.pages.get(link.page_id) : undefined;
      return (
        <div className="public-reader__page-link">
          {block.name ? <strong>{block.name}</strong> : null}
          {target ? titleOf(target) : inline}
        </div>
      );
    }
    case "text":
      return (
        <div className="public-reader__paragraph">
          {inline}
          <br className="public-reader__empty-line" />
        </div>
      );
    case "canvas_card":
    case "canvas_group":
    case "canvas_shape":
    case "canvas_edge":
    case "canvas_ink":
    case "slide":
      return null;
    default: {
      const _exhaustive: never = block.kind;
      return _exhaustive;
    }
  }
}

export function ShareImageCard({
  page,
  pages,
  assets,
  items,
  mode,
  theme,
  framed,
  showFooter,
  pageIndex,
  totalPages,
  measureMode = false,
  onMediaReady,
  cardRef,
}: ShareImageCardProps) {
  const context = useMemo<ReaderContext>(
    () => ({
      pages,
      fileHref: (file: StoredFile) => assets.get(file.path) ?? (file.preview ? assets.get(file.preview) : undefined) ?? "",
      pageHref: () => undefined,
      unresolvedPageLabel: "引用页面",
      eagerMedia: true,
      onMediaReady,
    }),
    [assets, onMediaReady, pages],
  );

  const showHeader = pageIndex === 0 || measureMode;
  const cover = showHeader ? pageCover(page) : null;
  const coverSrc = cover?.kind === "image" ? assets.get(cover.file.path) : undefined;
  const hasIcon = showHeader && Boolean(pageIcon(page));
  const font = pageFont(page);
  const dateLabel = formatShareDate(page.updated_at || page.created_at);
  const renderFooter = showFooter || totalPages > 1;

  return (
    <div
      ref={cardRef}
      className="share-canvas"
      data-theme={theme}
      data-framed={framed ? "true" : "false"}
      data-mode={mode}
    >
      <article className={`share-card share-card--${font}`}>
        {cover?.kind === "image" && coverSrc ? (
          <img className="share-card__cover" src={coverSrc} alt="" onLoad={onMediaReady} onError={onMediaReady} />
        ) : cover?.kind === "gradient" ? (
          <div className="share-card__cover" style={{ background: cover.background }} aria-hidden="true" />
        ) : null}

        <div className="share-card__inner">
          {showHeader ? (
            <header className="share-card__header">
              {hasIcon ? (
                <div className="share-card__icon" aria-hidden="true">
                  <ReaderPageIcon page={page} context={context} size={44} />
                </div>
              ) : null}
              <h1 className="share-card__title">
                {page.title_content?.length ? <ReaderInline content={page.title_content} context={context} /> : titleOf(page)}
              </h1>
            </header>
          ) : null}

          <div className="share-card__body">
            {items.map((item, idx) => (
              <div
                key={item.key}
                data-flow-index={measureMode ? idx : undefined}
                data-depth={item.depth > 0 ? item.depth : undefined}
                className={`share-card__item${item.isHeading ? " share-card__item--heading" : ""}`}
                style={{ ...blockColorStyle(item.block.color), textAlign: item.block.align }}
              >
                <ShareItemBody item={item} context={context} />
              </div>
            ))}
          </div>

          {renderFooter ? (
            <footer className="share-card__footer">
              {showFooter ? (
                <span className="share-card__brand">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M13.4 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7.4" />
                    <path d="M2 6h4" />
                    <path d="M2 10h4" />
                    <path d="M2 14h4" />
                    <path d="M2 18h4" />
                    <path d="M21.378 5.626a1 1 0 1 0-3.004-3.004l-5.01 5.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z" />
                  </svg>
                  <span className="share-card__brand-name">小黑笔记</span>
                  {dateLabel ? <span className="share-card__date">· {dateLabel}</span> : null}
                </span>
              ) : null}
              {totalPages > 1 ? (
                <span className="share-card__page-num">{pageIndex + 1} / {totalPages}</span>
              ) : null}
            </footer>
          ) : null}
        </div>
      </article>
    </div>
  );
}
