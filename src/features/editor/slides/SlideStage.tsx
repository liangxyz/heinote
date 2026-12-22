import { ArrowUpToLine, Copy, Palette, Trash2 } from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { orderedBlocks } from "../../../core/block-tree";
import { inlinePlainText } from "../../../core/inline-content";
import { tableGrid } from "../../../core/simple-table";
import {
  effectiveSlideTheme,
  resolveSlideEdgeGeometry,
  SLIDE_HEIGHT,
  SLIDE_WIDTH,
  slideEdges,
  slideVisualElements,
} from "../../../core/slides";
import type { Block, CanvasFrame, LoadedNotePage, SlideTransition, StoredFile } from "../../../core/types";
import { DocumentEditor } from "../DocumentEditor";
import { useFileUrl, type MediaActions } from "../MediaBlocks";

export interface SlideStageProps {
  page: LoadedNotePage;
  slide: Block;
  slideIndex: number;
  slideCount: number;
  readOnly: boolean;
  presentMode?: boolean;
  transition?: SlideTransition;
  shareToken?: string;
  mediaActions: MediaActions;
  selectedElId: string | null;
  editingElId: string | null;
  flashingElId: string | null;
  railCollapsed: boolean;
  onSelectEl(id: string | null): void;
  onStartEditEl(id: string): void;
  onStopEditEl(): void;
  onMoveFrame(blockId: string, frame: CanvasFrame): void;
  onUpdateTableCell(blockId: string, rowId: string, colId: string, text: string): void;
  onUpdateShapeText(blockId: string, text: string): void;
  onCycleCardColor(blockId: string): void;
  onBringFront(blockId: string): void;
  onDuplicateEl(blockId: string): void;
  onDeleteEl(blockId: string): void;
  onPreviewImage?(file: StoredFile): void;
}

interface DragState {
  mode: "move" | "resize";
  blockId: string;
  startX: number;
  startY: number;
  orig: CanvasFrame;
}

interface GuideLine {
  axis: "v" | "h";
  pos: number;
}

function SlideImageBody({
  block,
  shareToken,
  mediaActions,
  onPreview,
}: {
  block: Block;
  shareToken?: string;
  mediaActions: MediaActions;
  onPreview?(file: StoredFile): void;
}) {
  const file = block.file;
  const directUrl = shareToken && file
    ? `/api/public/shares/${encodeURIComponent(shareToken)}/files?path=${encodeURIComponent(file.path)}`
    : undefined;
  const { url } = useFileUrl(shareToken ? undefined : file, "page", mediaActions);
  const src = directUrl ?? url ?? "";
  const caption = inlinePlainText(block.content).trim();
  return (
    <div className="slides-image-card">
      {src ? (
        <img
          className="slides-image-card__img"
          src={src}
          alt={caption || file?.name || "图片"}
          draggable={false}
          onDoubleClick={(e) => {
            e.stopPropagation();
            if (file) onPreview?.(file);
          }}
        />
      ) : (
        <div style={{ flex: 1, display: "grid", placeItems: "center", color: "var(--sl-muted)", fontSize: 20 }}>
          正在读取图片 {file?.name ?? ""}…
        </div>
      )}
      {caption ? <div className="slides-image-card__caption">{caption}</div> : null}
    </div>
  );
}

function SlideTableBody({
  block,
  readOnly,
  onUpdateCell,
}: {
  block: Block;
  readOnly: boolean;
  onUpdateCell(rowId: string, colId: string, text: string): void;
}) {
  if (!block.table) return null;
  const grid = tableGrid(block.table);
  const cols = grid.columns;
  const rows = grid.rows;
  const hasHeader = Boolean(grid.header_row && rows.length > 0);
  const headerRow = hasHeader ? rows[0] : null;
  const bodyRows = hasHeader ? rows.slice(1) : rows;

  return (
    <div className="slides-table-card">
      <table className="slides-table-grid">
        {headerRow ? (
          <thead>
            <tr>
              {cols.map((col) => (
                <th
                  key={col.id}
                  contentEditable={!readOnly}
                  suppressContentEditableWarning
                  onPointerDown={(e) => { if (!readOnly) e.stopPropagation(); }}
                  onBlur={(e) => {
                    if (!readOnly) onUpdateCell(headerRow.id, col.id, e.currentTarget.textContent ?? "");
                  }}
                >
                  {inlinePlainText(headerRow.cells[col.id] ?? [])}
                </th>
              ))}
            </tr>
          </thead>
        ) : null}
        <tbody>
          {bodyRows.map((row) => (
            <tr key={row.id}>
              {cols.map((col) => (
                <td
                  key={col.id}
                  contentEditable={!readOnly}
                  suppressContentEditableWarning
                  onPointerDown={(e) => { if (!readOnly) e.stopPropagation(); }}
                  onBlur={(e) => {
                    if (!readOnly) onUpdateCell(row.id, col.id, e.currentTarget.textContent ?? "");
                  }}
                >
                  {inlinePlainText(row.cells[col.id] ?? [])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function cardVariantClass(color: string | undefined): string {
  if (!color) return "";
  if (color === "blue_background") return "slides-card--blue";
  if (color === "yellow_background" || color === "orange_background") return "slides-card--yellow";
  return "slides-card--gray";
}

function SlideCardReadView({ page, cardId }: { page: LoadedNotePage; cardId: string }) {
  const children = orderedBlocks(page.block_tree, cardId);
  if (!children.length) return null;
  return (
    <div className="slides-card__blocks">
      {children.map((blk) => {
        const text = inlinePlainText(blk.content);
        if (blk.kind === "heading1") return <h1 key={blk.id} className="block--heading1">{text}</h1>;
        if (blk.kind === "heading2") return <h2 key={blk.id} className="block--heading2">{text}</h2>;
        if (blk.kind === "heading3") return <h3 key={blk.id} className="block--heading3">{text}</h3>;
        if (blk.kind === "bullet") return <div key={blk.id} style={{ paddingLeft: 18 }}>• {text}</div>;
        if (blk.kind === "numbered") return <div key={blk.id} style={{ paddingLeft: 18 }}>· {text}</div>;
        if (blk.kind === "quote" || blk.kind === "callout") {
          return <div key={blk.id} style={{ padding: "8px 14px", borderRadius: 8, background: "var(--sl-accent-soft)", margin: "6px 0" }}>{text}</div>;
        }
        return <p key={blk.id} style={{ margin: "0 0 8px", color: "var(--sl-muted)" }}>{text}</p>;
      })}
    </div>
  );
}

export function SlideStage({
  page,
  slide,
  slideIndex,
  slideCount,
  readOnly,
  presentMode = false,
  transition = "none",
  shareToken,
  mediaActions,
  selectedElId,
  editingElId,
  flashingElId,
  railCollapsed,
  onSelectEl,
  onStartEditEl,
  onStopEditEl,
  onMoveFrame,
  onUpdateTableCell,
  onUpdateShapeText,
  onCycleCardColor,
  onBringFront,
  onDuplicateEl,
  onDeleteEl,
  onPreviewImage,
}: SlideStageProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(0.5);
  const [draftFrame, setDraftFrame] = useState<{ id: string; frame: CanvasFrame } | null>(null);
  const [guides, setGuides] = useState<GuideLine[]>([]);
  const dragRef = useRef<DragState | null>(null);
  const draftFrameRef = useRef<{ id: string; frame: CanvasFrame } | null>(null);

  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const measure = () => {
      const style = getComputedStyle(vp);
      const availW = Math.max(220, vp.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
      const availH = Math.max(130, vp.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom));
      setScale(Math.min(availW / SLIDE_WIDTH, availH / SLIDE_HEIGHT));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(vp);
    return () => ro.disconnect();
  }, [railCollapsed, readOnly, presentMode]);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      const dx = (e.clientX - drag.startX) / Math.max(0.1, scale);
      const dy = (e.clientY - drag.startY) / Math.max(0.1, scale);
      const nextGuides: GuideLine[] = [];
      let next: CanvasFrame;
      if (drag.mode === "move") {
        let nx = drag.orig.x + dx;
        let ny = drag.orig.y + dy;
        if (Math.abs(nx + drag.orig.w / 2 - SLIDE_WIDTH / 2) < 16) {
          nx = SLIDE_WIDTH / 2 - drag.orig.w / 2;
          nextGuides.push({ axis: "v", pos: SLIDE_WIDTH / 2 });
        }
        if (Math.abs(ny + drag.orig.h / 2 - SLIDE_HEIGHT / 2) < 16) {
          ny = SLIDE_HEIGHT / 2 - drag.orig.h / 2;
          nextGuides.push({ axis: "h", pos: SLIDE_HEIGHT / 2 });
        }
        if (Math.abs(nx - 80) < 14) { nx = 80; nextGuides.push({ axis: "v", pos: 80 }); }
        if (Math.abs(ny - 54) < 14) { ny = 54; nextGuides.push({ axis: "h", pos: 54 }); }
        next = { ...drag.orig, x: Math.round(nx), y: Math.round(ny) };
      } else {
        next = {
          ...drag.orig,
          w: Math.max(160, Math.round(drag.orig.w + dx)),
          h: Math.max(72, Math.round(drag.orig.h + dy)),
        };
      }
      draftFrameRef.current = { id: drag.blockId, frame: next };
      setDraftFrame({ id: drag.blockId, frame: next });
      setGuides(nextGuides);
    };

    const onUp = () => {
      const drag = dragRef.current;
      const committed = draftFrameRef.current;
      dragRef.current = null;
      draftFrameRef.current = null;
      setGuides([]);
      setDraftFrame(null);
      if (drag && committed && committed.id === drag.blockId) {
        onMoveFrame(drag.blockId, committed.frame);
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [onMoveFrame, scale]);

  const visuals = useMemo(() => slideVisualElements(page.block_tree, slide.id), [page.block_tree, slide.id]);
  const edges = useMemo(() => slideEdges(page.block_tree, slide.id), [page.block_tree, slide.id]);

  const liveById = useMemo(() => {
    if (!draftFrame) return page.block_tree.by_id;
    const orig = page.block_tree.by_id[draftFrame.id];
    if (!orig) return page.block_tree.by_id;
    return { ...page.block_tree.by_id, [draftFrame.id]: { ...orig, frame: draftFrame.frame } };
  }, [draftFrame, page.block_tree.by_id]);

  const selectedEl = selectedElId ? liveById[selectedElId] : null;
  const theme = effectiveSlideTheme(page.slides, slide.slide);
  const animCls = transition === "none" ? "" : `anim-${transition}`;
  const outerW = Math.floor(SLIDE_WIDTH * scale);
  const outerH = Math.floor(SLIDE_HEIGHT * scale);

  const startDrag = (e: ReactPointerEvent<HTMLElement>, block: Block, mode: "move" | "resize") => {
    if (readOnly || !block.frame) return;
    if (editingElId === block.id && mode === "move") return;
    e.stopPropagation();
    onSelectEl(block.id);
    if (editingElId && editingElId !== block.id) onStopEditEl();
    dragRef.current = {
      mode,
      blockId: block.id,
      startX: e.clientX,
      startY: e.clientY,
      orig: { ...block.frame },
    };
  };

  return (
    <div
      ref={viewportRef}
      className={`slides-stage-vp${railCollapsed ? " is-rail-collapsed" : ""}${readOnly ? " is-readonly" : ""}${presentMode ? " is-present" : ""}`}
      onPointerDown={(e) => {
        if (e.target === viewportRef.current) {
          onSelectEl(null);
          onStopEditEl();
        }
      }}
    >
      <div className="slides-frame-outer" style={{ width: outerW, height: outerH }}>
        <div
          key={presentMode ? slide.id : "stage"}
          className={`slides-canvas ${animCls}`}
          data-slide-theme={theme}
          style={{ transform: `scale(${scale})` }}
          onPointerDown={(e) => {
            if (e.target === e.currentTarget) {
              onSelectEl(null);
              onStopEditEl();
            }
          }}
        >
          {visuals.map((rawEl) => {
            const el = liveById[rawEl.id] ?? rawEl;
            const frame = el.frame!;
            const isSelected = !readOnly && selectedElId === el.id;
            const isEditing = !readOnly && editingElId === el.id;
            const isFlashing = flashingElId === el.id;

            return (
              <div
                key={el.id}
                className={`slides-el${readOnly ? " is-readonly" : ""}${isSelected ? " is-selected" : ""}${isEditing ? " is-editing" : ""}${isFlashing ? " is-flashing" : ""}`}
                style={{ left: frame.x, top: frame.y, width: frame.w, height: frame.h, zIndex: frame.z ?? 2 }}
                onPointerDown={(e) => startDrag(e, el, "move")}
                onDoubleClick={(e) => {
                  if (readOnly) return;
                  e.stopPropagation();
                  if (el.kind === "canvas_card" || el.kind === "canvas_shape") {
                    onSelectEl(el.id);
                    onStartEditEl(el.id);
                  }
                }}
              >
                {el.kind === "canvas_card" ? (
                  <div className={`slides-card ${cardVariantClass(el.color)}`}>
                    {inlinePlainText(el.content).trim() ? (
                      <div className="slides-card__title">{inlinePlainText(el.content)}</div>
                    ) : null}
                    {isEditing ? (
                      <DocumentEditor
                        key={el.id}
                        page={page}
                        readOnly={readOnly}
                        subtree={{ rootId: el.id, autoFocus: true, onExit: onStopEditEl }}
                      />
                    ) : orderedBlocks(page.block_tree, el.id).length > 0 ? (
                      <SlideCardReadView page={page} cardId={el.id} />
                    ) : !inlinePlainText(el.content).trim() ? (
                      <span style={{ color: "var(--sl-muted)" }}>双击输入内容…</span>
                    ) : null}
                  </div>
                ) : el.kind === "file" ? (
                  <SlideImageBody block={el} shareToken={shareToken} mediaActions={mediaActions} onPreview={onPreviewImage} />
                ) : el.kind === "table" ? (
                  <SlideTableBody
                    block={el}
                    readOnly={readOnly}
                    onUpdateCell={(rowId, colId, text) => onUpdateTableCell(el.id, rowId, colId, text)}
                  />
                ) : el.kind === "canvas_shape" ? (
                  <div
                    className={`slides-shape${el.shape?.kind === "ellipse" ? " slides-shape--ellipse" : ""}`}
                    contentEditable={!readOnly && isEditing}
                    suppressContentEditableWarning
                    onBlur={(e) => {
                      if (isEditing) {
                        onUpdateShapeText(el.id, e.currentTarget.textContent ?? "");
                        onStopEditEl();
                      }
                    }}
                  >
                    {inlinePlainText(el.content).trim() || (readOnly ? "" : "双击输入标注文字")}
                  </div>
                ) : null}

                {isSelected && !isEditing ? (
                  <div
                    className="slides-el__resize"
                    onPointerDown={(e) => startDrag(e, el, "resize")}
                    aria-label="缩放元素"
                  />
                ) : null}
              </div>
            );
          })}

          <svg className="slides-edges-svg" viewBox={`0 0 ${SLIDE_WIDTH} ${SLIDE_HEIGHT}`}>
            {edges.map((edgeBlk) => {
              const geom = resolveSlideEdgeGeometry(liveById, edgeBlk.edge!);
              if (!geom) return null;
              const stroke = edgeBlk.color === "yellow" ? "#cb912f" : "var(--sl-accent)";
              return (
                <g key={edgeBlk.id}>
                  <path
                    d={geom.path}
                    fill="none"
                    stroke={stroke}
                    strokeWidth={3.5}
                    strokeLinecap="round"
                    strokeDasharray={edgeBlk.edge?.style === "dashed" ? "10 7" : undefined}
                  />
                  <circle cx={geom.toX} cy={geom.toY} r={10} fill={stroke} opacity={0.22} />
                  <circle cx={geom.toX} cy={geom.toY} r={5} fill={stroke} />
                </g>
              );
            })}
          </svg>

          {guides.length > 0 ? (
            <div className="slides-guides">
              {guides.map((g, idx) => (
                <div
                  key={`${g.axis}-${g.pos}-${idx}`}
                  className={g.axis === "v" ? "slides-guide-v" : "slides-guide-h"}
                  style={g.axis === "v" ? { left: g.pos } : { top: g.pos }}
                />
              ))}
            </div>
          ) : null}

          <div className="slides-page-num">{slideIndex + 1} / {slideCount}</div>
        </div>
      </div>

      {!readOnly && selectedEl?.frame && !editingElId ? (
        <div
          className="slides-float-bar"
          style={{
            left: `calc(50% + ${(selectedEl.frame.x + selectedEl.frame.w / 2 - SLIDE_WIDTH / 2) * scale}px)`,
            top: `max(46px, calc(50% + ${(selectedEl.frame.y - SLIDE_HEIGHT / 2) * scale}px))`,
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <span style={{ fontSize: 11, fontFamily: "var(--heinote-font-code)", color: "var(--ink-3)", padding: "0 5px" }}>
            {Math.round(selectedEl.frame.x)}, {Math.round(selectedEl.frame.y)}
          </span>
          <span className="slides-sep" />
          {selectedEl.kind === "canvas_card" ? (
            <button type="button" className="slides-btn" onClick={() => onCycleCardColor(selectedEl.id)}>
              <Palette size={13} />
              <span>底色</span>
            </button>
          ) : null}
          <button type="button" className="slides-btn" onClick={() => onBringFront(selectedEl.id)}>
            <ArrowUpToLine size={13} />
            <span>置顶</span>
          </button>
          <button type="button" className="slides-btn" onClick={() => onDuplicateEl(selectedEl.id)}>
            <Copy size={13} />
            <span>复制</span>
          </button>
          <button
            type="button"
            className="slides-btn"
            style={{ color: "var(--danger)" }}
            onClick={() => onDeleteEl(selectedEl.id)}
            aria-label="删除元素"
          >
            <Trash2 size={13} />
          </button>
        </div>
      ) : null}
    </div>
  );
}
