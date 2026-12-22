import { inlinePlainText, type DescribeMention } from "./inline-content";
import { tableGrid } from "./simple-table";
import {
  effectiveSlideTheme,
  effectiveSlideTransition,
  orderedSlides,
  resolveSlideEdgeGeometry,
  SLIDE_HEIGHT,
  SLIDE_SAFE_MARGIN,
  SLIDE_WIDTH,
  slideEdges,
  slideTitleText,
  slideVisualElements,
} from "./slides";
import type { Block, BlockTree, CanvasFrame, LoadedNotePage, StoredFile } from "./types";

export interface SlideLintWarning {
  code: "out_of_bounds" | "overlap" | "text_overflow";
  elementId: string;
  otherElementId?: string;
  overlapRatio?: number;
  message: string;
}

export interface SerializedSlideElement {
  id: string;
  kind: Block["kind"];
  frame: CanvasFrame;
  color?: string;
  shape?: string;
  summary: string;
  file?: Pick<StoredFile, "name" | "path" | "type" | "width" | "height">;
  table?: { columns: string[]; rows: string[][] };
  childrenCount?: number;
}

export interface SerializedSlideEdge {
  id: string;
  from: string;
  to: string;
  from_side?: string;
  to_side?: string;
  from_point?: number[];
  to_point?: number[];
  arrow?: string;
  style?: string;
  label?: string;
}

export interface SerializedSlide {
  index: number;
  slideId: string;
  title: string;
  layout: string;
  theme: string;
  background: string;
  transition: string;
  notes: string;
  warnings: SlideLintWarning[];
  elements: SerializedSlideElement[];
  edges: SerializedSlideEdge[];
}

export interface SerializedDeck {
  pageId: string;
  title: string;
  theme: string;
  ratio: "16:9";
  transition: string;
  showPublicNotes: boolean;
  slideCount: number;
  slides: SerializedSlide[];
}

function cardChildBlocks(tree: BlockTree, cardId: string): Block[] {
  return Object.values(tree.by_id)
    .filter((b) => b.parent_id === cardId)
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

function elementTextLines(tree: BlockTree, block: Block): string[] {
  const lines: string[] = [];
  const head = inlinePlainText(block.content).trim();
  if (head) lines.push(head);
  if (block.kind === "canvas_card") {
    for (const child of cardChildBlocks(tree, block.id)) {
      const txt = inlinePlainText(child.content).trim();
      if (txt) lines.push(txt);
    }
  }
  return lines;
}

function extractTableMatrix(block: Block): { columns: string[]; rows: string[][] } | null {
  if (block.kind !== "table" || !block.table) return null;
  const grid = tableGrid(block.table);
  const matrix = grid.rows.map((row) => grid.columns.map((col) => inlinePlainText(row.cells[col.id] ?? []).trim()));
  if (grid.header_row && matrix.length > 0) {
    return { columns: matrix[0], rows: matrix.slice(1) };
  }
  return { columns: grid.columns.map((_, idx) => `列 ${idx + 1}`), rows: matrix };
}

/** Deterministic millisecond geometry linter for Agent self-verification. */
export function lintSlideGeometry(tree: BlockTree, slideId: string): SlideLintWarning[] {
  const elements = slideVisualElements(tree, slideId);
  const warnings: SlideLintWarning[] = [];

  for (const el of elements) {
    const f = el.frame;
    if (!f) continue;
    if (
      f.x < SLIDE_SAFE_MARGIN ||
      f.y < SLIDE_SAFE_MARGIN ||
      f.x + f.w > SLIDE_WIDTH - SLIDE_SAFE_MARGIN ||
      f.y + f.h > SLIDE_HEIGHT - SLIDE_SAFE_MARGIN
    ) {
      warnings.push({
        code: "out_of_bounds",
        elementId: el.id,
        message: `元素 ${el.id} 超出 1600×900 安全边距 (${Math.round(f.x)}, ${Math.round(f.y)}, ${Math.round(f.w)}×${Math.round(f.h)})`,
      });
    }
    if (el.kind === "canvas_card") {
      const charCount = elementTextLines(tree, el).join(" ").length;
      const area = f.w * f.h;
      if (charCount > 45 && area < charCount * 760) {
        warnings.push({
          code: "text_overflow",
          elementId: el.id,
          message: `卡片 ${el.id} 文字约 ${charCount} 字，相对框面积偏紧，可能溢出`,
        });
      }
    }
  }

  for (let i = 0; i < elements.length; i++) {
    const a = elements[i].frame;
    if (!a) continue;
    for (let j = i + 1; j < elements.length; j++) {
      const b = elements[j].frame;
      if (!b) continue;
      if (elements[i].kind === "canvas_ink" || elements[j].kind === "canvas_ink") continue;
      const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
      const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
      const inter = ix * iy;
      if (inter > 400) {
        const minArea = Math.max(1, Math.min(a.w * a.h, b.w * b.h));
        const ratio = Math.round((inter / minArea) * 100);
        if (ratio >= 5) {
          warnings.push({
            code: "overlap",
            elementId: elements[j].id,
            otherElementId: elements[i].id,
            overlapRatio: ratio,
            message: `${elements[i].id} 与 ${elements[j].id} 存在 ${ratio}% 重叠`,
          });
        }
      }
    }
  }
  return warnings;
}

export function serializeOneSlide(page: LoadedNotePage, slide: Block, index: number): SerializedSlide {
  const tree = page.block_tree;
  const visuals = slideVisualElements(tree, slide.id);
  const edges = slideEdges(tree, slide.id);
  const elements: SerializedSlideElement[] = visuals.map((el) => {
    const lines = elementTextLines(tree, el);
    const table = extractTableMatrix(el);
    const summary = table
      ? `Table(${table.rows.length}×${table.columns.length}): ${table.columns.join(" | ")}`
      : el.kind === "file"
        ? (lines[0] || el.file?.name || "图片附件")
        : lines.join(" / ").slice(0, 220);
    return {
      id: el.id,
      kind: el.kind,
      frame: el.frame!,
      ...(el.color ? { color: el.color } : {}),
      ...(el.shape?.kind ? { shape: el.shape.kind } : {}),
      summary,
      ...(el.file ? { file: { name: el.file.name, path: el.file.path, type: el.file.type, width: el.file.width, height: el.file.height } } : {}),
      ...(table ? { table } : {}),
      ...(el.kind === "canvas_card" ? { childrenCount: cardChildBlocks(tree, el.id).length } : {}),
    };
  });

  const serializedEdges: SerializedSlideEdge[] = edges.map((edgeBlk) => ({
    id: edgeBlk.id,
    from: edgeBlk.edge!.from,
    to: edgeBlk.edge!.to,
    ...(edgeBlk.edge!.from_side ? { from_side: edgeBlk.edge!.from_side } : {}),
    ...(edgeBlk.edge!.to_side ? { to_side: edgeBlk.edge!.to_side } : {}),
    ...(edgeBlk.edge!.from_point ? { from_point: edgeBlk.edge!.from_point } : {}),
    ...(edgeBlk.edge!.to_point ? { to_point: edgeBlk.edge!.to_point } : {}),
    ...(edgeBlk.edge!.arrow ? { arrow: edgeBlk.edge!.arrow } : {}),
    ...(edgeBlk.edge!.style ? { style: edgeBlk.edge!.style } : {}),
    ...(inlinePlainText(edgeBlk.content).trim() ? { label: inlinePlainText(edgeBlk.content).trim() } : {}),
  }));

  return {
    index: index + 1,
    slideId: slide.id,
    title: slideTitleText(slide, index),
    layout: slide.slide?.layout ?? "blank",
    theme: effectiveSlideTheme(page.slides, slide.slide),
    background: slide.slide?.background ?? "inherit",
    transition: effectiveSlideTransition(page.slides, slide.slide),
    notes: slide.slide?.notes ?? "",
    warnings: lintSlideGeometry(tree, slide.id),
    elements,
    edges: serializedEdges,
  };
}

export function serializeSlidesForAgent(page: LoadedNotePage, slideRef?: string): SerializedDeck {
  const slides = orderedSlides(page.block_tree);
  let filtered = slides.map((s, idx) => serializeOneSlide(page, s, idx));
  if (slideRef) {
    const asNum = Number(slideRef);
    filtered = filtered.filter((item) => item.slideId === slideRef || (Number.isInteger(asNum) && item.index === asNum));
  }
  return {
    pageId: page.id,
    title: page.title || "",
    theme: page.slides?.theme ?? "paper",
    ratio: "16:9",
    transition: page.slides?.transition ?? "fade",
    showPublicNotes: Boolean(page.slides?.show_public_notes),
    slideCount: slides.length,
    slides: filtered,
  };
}

export function slidesPageToMarkdown(
  page: LoadedNotePage,
  _titleOf?: (pageId: string) => string,
  href?: (file: StoredFile) => string,
  _describe?: DescribeMention,
): string {
  const slides = orderedSlides(page.block_tree);
  if (!slides.length) return "";
  const sections: string[] = [];
  slides.forEach((slide, idx) => {
    const lines: string[] = [];
    const title = slideTitleText(slide, idx);
    const layout = slide.slide?.layout ?? "blank";
    lines.push(`## 第 ${idx + 1} 页 · ${title} (${layout})`);
    for (const el of slideVisualElements(page.block_tree, slide.id)) {
      if (el.kind === "file" && el.file) {
        const cap = inlinePlainText(el.content).trim() || el.file.name;
        const url = href ? href(el.file) : el.file.path;
        lines.push(`![${cap}](${url})`);
      } else if (el.kind === "table") {
        const tbl = extractTableMatrix(el);
        if (tbl && tbl.columns.length) {
          lines.push(`| ${tbl.columns.join(" | ")} |`);
          lines.push(`| ${tbl.columns.map(() => "---").join(" | ")} |`);
          for (const row of tbl.rows) lines.push(`| ${row.join(" | ")} |`);
        }
      } else {
        const textLines = elementTextLines(page.block_tree, el);
        for (const t of textLines) lines.push(t);
      }
    }
    const edges = slideEdges(page.block_tree, slide.id);
    if (edges.length) {
      lines.push("连线标注：");
      for (const ed of edges) {
        const pt = ed.edge?.to_point ? ` @ [${ed.edge.to_point[0]}, ${ed.edge.to_point[1]}]` : "";
        const label = inlinePlainText(ed.content).trim();
        lines.push(`- ${ed.edge!.from} -> ${ed.edge!.to}${pt}${label ? ` (${label})` : ""}`);
      }
    }
    const notes = slide.slide?.notes?.trim();
    if (notes) {
      lines.push("", `> 演讲者备注：${notes.replace(/\n+/g, " / ")}`);
    }
    sections.push(lines.join("\n"));
  });
  return sections.join("\n\n---\n\n");
}

function escXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function svgPalette(theme: string) {
  if (theme === "ink") {
    return { bg: "#171716", card: "#222220", line: "#353431", ink: "#f3f2ee", muted: "#a6a39b", acc: "#5aa9fa", accSoft: "rgba(90,169,250,0.16)" };
  }
  if (theme === "sand") {
    return { bg: "#fbf8f1", card: "#f4eee2", line: "#dfd4bf", ink: "#26221c", muted: "#766e62", acc: "#b86c22", accSoft: "rgba(184,108,34,0.14)" };
  }
  return { bg: "#ffffff", card: "#fafaf8", line: "#e6e5e1", ink: "#1f1e1b", muted: "#6f6d66", acc: "#2383e2", accSoft: "rgba(35,131,226,0.11)" };
}

function cardSvgFill(color: string | undefined, pal: ReturnType<typeof svgPalette>): { fill: string; stroke: string } {
  if (!color) return { fill: "none", stroke: "none" };
  if (color === "blue_background") return { fill: pal.accSoft, stroke: "none" };
  if (color === "yellow_background" || color === "orange_background") return { fill: "rgba(203,145,47,0.13)", stroke: "rgba(203,145,47,0.35)" };
  return { fill: pal.card, stroke: pal.line };
}

/** Pure-vector single-slide SVG renderer: zero headless-browser dependency for Agent visual verification & thumbnails. */
export function renderSlideSvg(page: LoadedNotePage, slideRef: string | number): string | null {
  const slides = orderedSlides(page.block_tree);
  const index = typeof slideRef === "number"
    ? slideRef - 1
    : (/^\d+$/.test(slideRef) ? Number(slideRef) - 1 : slides.findIndex((s) => s.id === slideRef));
  const slide = slides[index];
  if (!slide) return null;

  const theme = effectiveSlideTheme(page.slides, slide.slide);
  const pal = svgPalette(theme);
  const parts: string[] = [
    `<rect width="${SLIDE_WIDTH}" height="${SLIDE_HEIGHT}" fill="${pal.bg}"/>`,
  ];

  const visuals = slideVisualElements(page.block_tree, slide.id);
  for (const el of visuals) {
    const f = el.frame;
    if (!f) continue;
    if (el.kind === "canvas_card") {
      const style = cardSvgFill(el.color, pal);
      if (style.fill !== "none") {
        parts.push(`<rect x="${f.x}" y="${f.y}" width="${f.w}" height="${f.h}" rx="14" fill="${style.fill}" stroke="${style.stroke}" stroke-width="2.5"/>`);
      }
      const lines = elementTextLines(page.block_tree, el);
      const firstChild = cardChildBlocks(page.block_tree, el.id)[0];
      const firstSize = firstChild?.kind === "heading1" ? 56 : firstChild?.kind === "heading2" ? 38 : 28;
      let cursorY = f.y + 34;
      lines.slice(0, 7).forEach((ln, li) => {
        const fs = li === 0 ? firstSize : 23;
        cursorY += li === 0 ? fs * 0.85 : 38;
        if (cursorY > f.y + f.h - 14) return;
        const maxChars = Math.max(8, Math.floor((f.w - 48) / (fs * 0.92)));
        const clipped = ln.length > maxChars ? `${ln.slice(0, maxChars - 1)}…` : ln;
        parts.push(`<text x="${f.x + 26}" y="${Math.round(cursorY)}" font-size="${fs}" font-weight="${li === 0 ? 700 : 400}" fill="${li === 0 ? pal.ink : pal.muted}" font-family="Noto Sans SC, PingFang SC, sans-serif">${escXml(clipped)}</text>`);
      });
    } else if (el.kind === "file") {
      parts.push(`<rect x="${f.x}" y="${f.y}" width="${f.w}" height="${f.h}" rx="14" fill="${pal.card}" stroke="${pal.line}" stroke-width="2.5"/>`);
      parts.push(`<rect x="${f.x + 28}" y="${f.y + 28}" width="${Math.max(20, f.w - 56)}" height="${Math.max(20, f.h - 92)}" rx="10" fill="${pal.accSoft}"/>`);
      const cap = inlinePlainText(el.content).trim() || el.file?.name || "图片";
      parts.push(`<text x="${f.x + 28}" y="${f.y + f.h - 24}" font-size="20" fill="${pal.muted}" font-family="Noto Sans SC, sans-serif">${escXml(cap.slice(0, 38))}</text>`);
    } else if (el.kind === "table") {
      const tbl = extractTableMatrix(el);
      parts.push(`<rect x="${f.x}" y="${f.y}" width="${f.w}" height="${f.h}" rx="14" fill="${pal.card}" stroke="${pal.line}" stroke-width="2.5"/>`);
      if (tbl && tbl.columns.length) {
        const totalRows = Math.max(1, tbl.rows.length + 1);
        const rh = f.h / totalRows;
        const cw = f.w / tbl.columns.length;
        tbl.columns.forEach((col, ci) => {
          parts.push(`<text x="${Math.round(f.x + ci * cw + 20)}" y="${Math.round(f.y + rh * 0.62)}" font-size="21" font-weight="600" fill="${pal.muted}" font-family="Noto Sans SC, sans-serif">${escXml(col.slice(0, 14))}</text>`);
        });
        tbl.rows.forEach((row, ri) => {
          const y = f.y + (ri + 1) * rh;
          parts.push(`<line x1="${f.x}" y1="${Math.round(y)}" x2="${f.x + f.w}" y2="${Math.round(y)}" stroke="${pal.line}" stroke-width="2"/>`);
          row.forEach((cell, ci) => {
            parts.push(`<text x="${Math.round(f.x + ci * cw + 20)}" y="${Math.round(y + rh * 0.62)}" font-size="20" fill="${pal.ink}" font-family="Noto Sans SC, sans-serif">${escXml(cell.slice(0, 14))}</text>`);
          });
        });
      }
    } else if (el.kind === "canvas_shape") {
      const text = inlinePlainText(el.content).trim();
      const fill = el.color === "yellow_background" ? "rgba(203,145,47,0.16)" : pal.accSoft;
      const stroke = el.color === "yellow_background" ? "#cb912f" : pal.acc;
      if (el.shape?.kind === "ellipse") {
        parts.push(`<ellipse cx="${f.x + f.w / 2}" cy="${f.y + f.h / 2}" rx="${f.w / 2}" ry="${f.h / 2}" fill="${fill}" stroke="${stroke}" stroke-width="2.5"/>`);
      } else {
        parts.push(`<rect x="${f.x}" y="${f.y}" width="${f.w}" height="${f.h}" rx="14" fill="${fill}" stroke="${stroke}" stroke-width="2.5" stroke-dasharray="10 6"/>`);
      }
      if (text) {
        parts.push(`<text x="${Math.round(f.x + f.w / 2)}" y="${Math.round(f.y + f.h / 2 + 8)}" text-anchor="middle" font-size="22" font-weight="600" fill="${pal.ink}" font-family="Noto Sans SC, sans-serif">${escXml(text.slice(0, 36))}</text>`);
      }
    }
  }

  for (const edgeBlk of slideEdges(page.block_tree, slide.id)) {
    const geom = resolveSlideEdgeGeometry(page.block_tree.by_id, edgeBlk.edge!);
    if (!geom) continue;
    const stroke = edgeBlk.color === "yellow" ? "#cb912f" : pal.acc;
    const dash = edgeBlk.edge?.style === "dashed" ? ` stroke-dasharray="10 7"` : "";
    parts.push(`<path d="${geom.path}" fill="none" stroke="${stroke}" stroke-width="4" stroke-linecap="round"${dash}/>`);
    parts.push(`<circle cx="${Math.round(geom.toX)}" cy="${Math.round(geom.toY)}" r="9" fill="${stroke}"/>`);
  }

  parts.push(`<text x="${SLIDE_WIDTH - 40}" y="${SLIDE_HEIGHT - 26}" text-anchor="end" font-size="18" fill="${pal.muted}" opacity="0.7" font-family="SF Mono, monospace">${index + 1} / ${slides.length}</text>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SLIDE_WIDTH} ${SLIDE_HEIGHT}" width="${SLIDE_WIDTH}" height="${SLIDE_HEIGHT}">${parts.join("")}</svg>`;
}
