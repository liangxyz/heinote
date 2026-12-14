import { orderedBlocks } from "../../core/block-tree";
import { safeName } from "../../core/export-names";
import { inlinePlainText } from "../../core/inline-content";
import { measureTableColumns, resolvedTableWidths, tableCells, tableGrid } from "../../core/simple-table";
import type { Block, BlockTree, InlineContent, InlineRun, SimpleTable } from "../../core/types";
import { codeLanguage } from "../editor/code-highlight";

export type ShareImageMode = "mobile-long" | "desktop-long" | "xhs-cards";
export type ShareImageTheme = "white" | "warm" | "dark";
export type ShareTableLayout = "auto" | "table";

export interface ShareImageModeSpec {
  id: ShareImageMode;
  label: string;
  hint: string;
  /** CSS pixel width of the outer `.share-canvas` (final PNG width = width * scale). */
  width: number;
  scale: number;
  /** Fixed CSS pixel height for paginated card ratios (null for content-driven long images). */
  fixedHeight: number | null;
  /** Maximum CSS pixel height per output image before auto-splitting on block boundaries. */
  maxHeight: number;
}

export interface ShareImageThemeSpec {
  id: ShareImageTheme;
  label: string;
  canvasBg: string;
  cardBg: string;
  ink: string;
  swatchBg: string;
  swatchDot: string;
}

export const SHARE_IMAGE_MODES: readonly ShareImageModeSpec[] = [
  { id: "mobile-long", label: "手机长图", hint: "微信 · X · 手机免缩放", width: 440, scale: 2, fixedHeight: null, maxHeight: 5600 },
  { id: "desktop-long", label: "电脑长图", hint: "论坛 · 宽表格 · 代码", width: 720, scale: 2, fixedHeight: null, maxHeight: 4200 },
  { id: "xhs-cards", label: "小红书 3:4", hint: "1080×1440 智能分页", width: 540, scale: 2, fixedHeight: 720, maxHeight: 720 },
] as const;

export const SHARE_IMAGE_THEMES: readonly ShareImageThemeSpec[] = [
  { id: "white", label: "纯白", canvasBg: "#f3f3f0", cardBg: "#ffffff", ink: "#2c2b28", swatchBg: "#ffffff", swatchDot: "#37352f" },
  { id: "warm", label: "暖纸", canvasBg: "#ede8df", cardBg: "#faf7f2", ink: "#2f2a24", swatchBg: "#faf7f2", swatchDot: "#7d6852" },
  { id: "dark", label: "墨黑", canvasBg: "#111113", cardBg: "#1c1c1e", ink: "#ecebe8", swatchBg: "#1c1c1e", swatchDot: "#e0dfd9" },
] as const;

export function getShareModeSpec(mode: ShareImageMode): ShareImageModeSpec {
  return SHARE_IMAGE_MODES.find((item) => item.id === mode) ?? SHARE_IMAGE_MODES[0];
}

/** Limit canvas memory and edge length without changing the text layout. */
export function shareImageScale(spec: ShareImageModeSpec, height: number): number {
  return Math.min(spec.scale, 32760 / height, Math.sqrt(16_000_000 / (spec.width * height)));
}

export function getShareThemeSpec(theme: ShareImageTheme): ShareImageThemeSpec {
  return SHARE_IMAGE_THEMES.find((item) => item.id === theme) ?? SHARE_IMAGE_THEMES[0];
}

export interface ShareTableRowCardField {
  label: string;
  value: InlineContent;
  wide: boolean;
}

export interface ShareTableRowCard {
  title: InlineContent;
  col0Label: string;
  fields: ShareTableRowCardField[];
  rowIndex: number;
  totalRows: number;
  isFirst: boolean;
  isLast: boolean;
}

export interface ShareTableSlice {
  columnWidthsPct: number[];
  rowIndices: number[];
  repeatHeader: boolean;
  compact: boolean;
}

export interface ShareFlowItem {
  key: string;
  block: Block;
  depth: number;
  listIndex?: number;
  isHeading: boolean;
  codeSlice?: { text: string; startLine: number; continued: boolean };
  textSlice?: InlineContent;
  tableRowCard?: ShareTableRowCard;
  tableSlice?: ShareTableSlice;
}

export function shareCardContentWidth(mode: ShareImageMode, framed: boolean): number {
  switch (mode) {
    case "mobile-long": return framed ? 348 : 396;
    case "xhs-cards": return framed ? 424 : 480;
    case "desktop-long": return framed ? 568 : 632;
  }
}

function inlineDisplayUnits(content: InlineContent): { maxLine: number; total: number } {
  const plain = inlinePlainText(content);
  let maxLine = 0;
  let total = 0;
  for (const line of plain.split("\n")) {
    let units = 0;
    for (const ch of line) units += ch.codePointAt(0)! >= 0x300 ? 2 : 1;
    maxLine = Math.max(maxLine, units);
    total += units;
  }
  return { maxLine, total };
}

function isWideShareTable(table: SimpleTable | undefined, availableWidth: number): boolean {
  if (!table) return false;
  const grid = tableGrid(table);
  if (!grid.header_row || grid.columns.length < 4 || grid.rows.length < 2 || grid.spans.length > 0) {
    return false;
  }
  const metrics = measureTableColumns(tableCells(grid), grid.columns.length, { headerRow: true });
  const minSum = metrics.reduce((sum, item) => sum + item.minWidth, 0);
  return minSum > availableWidth * 1.12;
}

export function hasWideShareTable(
  tree: BlockTree | undefined,
  mode: ShareImageMode,
  framed: boolean,
): boolean {
  if (!tree) return false;
  const availableWidth = shareCardContentWidth(mode, framed);
  const visited = new Set<string>();
  const walk = (parentId: string | null): boolean => {
    for (const block of orderedBlocks(tree, parentId)) {
      if (visited.has(block.id)) continue;
      visited.add(block.id);
      if (block.kind === "table" && isWideShareTable(block.table, availableWidth)) return true;
      if (walk(block.id)) return true;
    }
    return false;
  };
  return walk(null);
}

const CODE_CHUNK_LINES = 18;
const TEXT_TARGET_CHARS = 220;
const TEXT_MAX_CHARS = 260;
const TABLE_CHUNK_ROWS = 6;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function sliceInlineRuns(content: InlineContent, start: number, end: number): InlineContent {
  const out: InlineRun[] = [];
  let offset = 0;
  for (const run of content) {
    const len = run.text.length;
    const runStart = offset;
    const runEnd = offset + len;
    offset = runEnd;
    if (runEnd <= start || runStart >= end || len === 0) continue;
    const s = Math.max(0, start - runStart);
    const e = Math.min(len, end - runStart);
    const text = run.text.slice(s, e);
    if (!text) continue;
    out.push(run.marks ? { text, marks: { ...run.marks } } : { text });
  }
  return out;
}

function findLastMatchIndex(text: string, from: number, to: number, pattern: RegExp): number {
  let best = -1;
  for (let i = to - 1; i >= from; i--) {
    if (pattern.test(text[i])) {
      best = i + 1;
      break;
    }
  }
  return best;
}

function splitLongTextRuns(content: InlineContent): InlineContent[] {
  if (content.some((run) => Boolean(run.mention))) return [content];
  const fullText = content.map((run) => run.text).join("");
  if (fullText.length <= TEXT_MAX_CHARS) return [content];

  const slices: InlineContent[] = [];
  let cursor = 0;
  while (cursor < fullText.length) {
    if (fullText.length - cursor <= TEXT_MAX_CHARS) {
      const tail = sliceInlineRuns(content, cursor, fullText.length);
      if (tail.length) slices.push(tail);
      break;
    }

    const hardEnd = Math.min(fullText.length, cursor + TEXT_MAX_CHARS);
    const sentenceStart = cursor + Math.floor(TEXT_TARGET_CHARS * 0.55);
    const clauseStart = cursor + Math.floor(TEXT_TARGET_CHARS * 0.5);

    let cut = findLastMatchIndex(fullText, sentenceStart, hardEnd, /[。！？!?；;\n]/);
    if (cut === -1) {
      cut = findLastMatchIndex(fullText, clauseStart, hardEnd, /[，,、\s]/);
    }
    if (cut <= cursor) {
      cut = hardEnd;
      if (cut > cursor + 1 && isHighSurrogate(fullText.charCodeAt(cut - 1))) {
        cut -= 1;
      }
    }

    const slice = sliceInlineRuns(content, cursor, cut);
    if (slice.length) slices.push(slice);
    cursor = cut;
    while (cursor < fullText.length && (fullText[cursor] === "\n" || fullText[cursor] === " ")) {
      cursor += 1;
    }
  }

  return slices.length ? slices : [content];
}

/** Flattens a page's block tree into ordered flow items, tracking continuous
 *  numbered list counters and splitting overly tall code/text/table blocks. */
export function buildShareFlowItems(
  tree: BlockTree | undefined,
  options: {
    splitLongBlocks: boolean;
    availableWidth?: number;
    tableLayout?: ShareTableLayout;
  },
): ShareFlowItem[] {
  if (!tree) return [];
  const result: ShareFlowItem[] = [];
  const availableWidth = options.availableWidth ?? 440;
  const tableLayout = options.tableLayout ?? "auto";

  const walk = (parentId: string | null, depth: number, ancestors: Set<string>) => {
    const blocks = orderedBlocks(tree, parentId).filter((block) => !ancestors.has(block.id));
    let numberedCount = 0;

    for (const block of blocks) {
      const visualDepth = Math.min(depth, 4);
      const isNumbered = block.kind === "numbered";
      numberedCount = isNumbered ? numberedCount + 1 : 0;
      const isHeading = block.kind.startsWith("heading");
      const nextAncestors = new Set(ancestors);
      nextAncestors.add(block.id);

      if (options.splitLongBlocks && block.kind === "code" && codeLanguage(block.language).id !== "mermaid") {
        const source = block.content.map((run) => run.text).join("");
        const lines = source.split("\n");
        if (lines.length > CODE_CHUNK_LINES) {
          for (let offset = 0, chunkIndex = 0; offset < lines.length; offset += CODE_CHUNK_LINES, chunkIndex += 1) {
            result.push({
              key: `${block.id}:code:${chunkIndex}`,
              block,
              depth: visualDepth,
              isHeading: false,
              codeSlice: {
                text: lines.slice(offset, offset + CODE_CHUNK_LINES).join("\n"),
                startLine: offset + 1,
                continued: offset > 0,
              },
            });
          }
          walk(block.id, depth + 1, nextAncestors);
          continue;
        }
      }

      if (options.splitLongBlocks && block.kind === "text") {
        const slices = splitLongTextRuns(block.content);
        if (slices.length > 1) {
          slices.forEach((slice, index) => {
            result.push({
              key: `${block.id}:text:${index}`,
              block,
              depth: visualDepth,
              isHeading: false,
              textSlice: slice,
            });
          });
          walk(block.id, depth + 1, nextAncestors);
          continue;
        }
      }

      if (block.kind === "table" && block.table) {
        const grid = tableGrid(block.table);
        const wide = isWideShareTable(block.table, availableWidth);
        if (tableLayout === "auto" && wide) {
          const headerRow = grid.rows[0];
          const col0 = grid.columns[0];
          const col0Label = (col0 ? inlinePlainText(headerRow?.cells[col0.id] ?? []).trim() : "") || "项目";
          const dataRows = grid.rows.slice(1);
          const totalRows = dataRows.length;
          dataRows.forEach((row, dataIndex) => {
            const title = col0 ? (row.cells[col0.id] ?? []) : [];
            const fields: ShareTableRowCardField[] = grid.columns.slice(1).map((col, offset) => {
              const label = inlinePlainText(headerRow?.cells[col.id] ?? []).trim() || `列 ${offset + 2}`;
              const value = row.cells[col.id] ?? [];
              const units = inlineDisplayUnits(value);
              return {
                label,
                value,
                wide: units.maxLine > 26 || units.total > 36,
              };
            });
            result.push({
              key: `${block.id}:rowcard:${dataIndex}`,
              block,
              depth: visualDepth,
              isHeading: false,
              tableRowCard: {
                title,
                col0Label,
                fields,
                rowIndex: dataIndex,
                totalRows,
                isFirst: dataIndex === 0,
                isLast: dataIndex === totalRows - 1,
              },
            });
          });
          walk(block.id, depth + 1, nextAncestors);
          continue;
        }

        const widths = resolvedTableWidths(grid);
        const totalW = widths.reduce((sum, w) => sum + w, 0) || 1;
        const compact = grid.columns.length >= 6 || totalW > availableWidth * 1.1;
        const shareWeights = compact ? widths.map((w) => Math.sqrt(Math.max(w, 48))) : widths;
        const weightTotal = shareWeights.reduce((sum, w) => sum + w, 0) || 1;
        const columnWidthsPct = shareWeights.map((w) => Number(((w / weightTotal) * 100).toFixed(2)));
        const canSliceRows = options.splitLongBlocks
          && grid.rows.length > TABLE_CHUNK_ROWS + 1
          && grid.spans.every((span) => span.rows <= 1);
        if (canSliceRows) {
          const bodyStart = grid.header_row ? 1 : 0;
          let chunkIndex = 0;
          for (let offset = bodyStart; offset < grid.rows.length; offset += TABLE_CHUNK_ROWS) {
            const bodyIndices: number[] = [];
            for (let r = offset; r < Math.min(grid.rows.length, offset + TABLE_CHUNK_ROWS); r += 1) {
              bodyIndices.push(r);
            }
            const rowIndices = grid.header_row ? [0, ...bodyIndices] : bodyIndices;
            result.push({
              key: `${block.id}:table:${chunkIndex}`,
              block,
              depth: visualDepth,
              isHeading: false,
              tableSlice: {
                columnWidthsPct,
                rowIndices,
                repeatHeader: grid.header_row && chunkIndex > 0,
                compact,
              },
            });
            chunkIndex += 1;
          }
        } else {
          result.push({
            key: block.id,
            block,
            depth: visualDepth,
            isHeading: false,
            tableSlice: {
              columnWidthsPct,
              rowIndices: grid.rows.map((_, i) => i),
              repeatHeader: false,
              compact,
            },
          });
        }
        walk(block.id, depth + 1, nextAncestors);
        continue;
      }

      result.push({
        key: block.id,
        block,
        depth: visualDepth,
        ...(isNumbered ? { listIndex: numberedCount } : {}),
        isHeading,
      });
      walk(block.id, depth + 1, nextAncestors);
    }
  };

  walk(null, 0, new Set());
  return result;
}

/** Greedily packs measured items into page slices by height budget while pulling
 *  any trailing orphan heading onto the following page alongside its body. */
export function packItemsIntoPages(
  items: readonly { height: number; isHeading: boolean }[],
  firstPageBudget: number,
  nextPageBudget: number,
  gap = 0,
): number[][] {
  if (items.length === 0) return [[]];

  const budgetFor = (pageIndex: number) => Math.max(120, pageIndex === 0 ? firstPageBudget : nextPageBudget);
  const pages: number[][] = [];
  let current: number[] = [];
  let used = 0;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const nextUsed = current.length === 0 ? item.height : used + gap + item.height;
    if (current.length > 0 && nextUsed > budgetFor(pages.length)) {
      const lastIndex = current[current.length - 1];
      if (current.length >= 2 && items[lastIndex].isHeading) {
        current.pop();
        pages.push(current);
        current = [lastIndex, i];
        used = items[lastIndex].height + gap + item.height;
      } else {
        pages.push(current);
        current = [i];
        used = item.height;
      }
      continue;
    }
    current.push(i);
    used = nextUsed;
  }

  if (current.length > 0) pages.push(current);
  return pages.length > 0 ? pages : [[]];
}

export function shareImageFilename(
  title: string,
  mode: ShareImageMode,
  options?: { pageIndex?: number; totalPages?: number; archive?: boolean },
): string {
  const base = safeName(title || "无标题");
  if (options?.archive) {
    return `${base}-${mode === "xhs-cards" ? "小红书组图" : "长图"}.zip`;
  }
  if (options?.pageIndex !== undefined && (options.totalPages ?? 1) > 1) {
    return `${String(options.pageIndex + 1).padStart(2, "0")}-${base}.png`;
  }
  return `${base}.png`;
}
