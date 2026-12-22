import { CANVAS_BLOCK_KINDS } from "../../schema";
import { normalizeEmbed } from "./embeds";
import { inlinePlainText } from "./inline-content";
import type {
  Block,
  BlockKind,
  BlockTree,
  CanvasBackground,
  CanvasBlockKind,
  CanvasConfig,
  CanvasEdge,
  CanvasEdgeArrow,
  CanvasEdgeSide,
  CanvasEdgeStyle,
  CanvasFrame,
  CanvasInk,
  CanvasInkStroke,
  CanvasShape,
  CanvasShapeKind,
} from "./types";

export const CANVAS_INK_RDP_EPSILON = 1.5;
export const CANVAS_INK_MAX_POINTS_PER_STROKE = 500;
export const CANVAS_INK_MAX_STROKES_PER_BLOCK = 64;
export const CANVAS_INK_MAX_BYTES = 64 * 1024;
export const CANVAS_INK_MIN_FRAME_SIZE = 8;

const CANVAS_KIND_SET = new Set<string>(CANVAS_BLOCK_KINDS);
const CANVAS_BACKGROUNDS = new Set<string>(["dot", "grid", "blank"]);
const CANVAS_SHAPES = new Set<string>(["rect", "ellipse", "diamond", "sticky"]);
const CANVAS_EDGE_SIDES = new Set<string>(["auto", "top", "right", "bottom", "left"]);
const CANVAS_EDGE_ARROWS = new Set<string>(["end", "both", "none"]);
const CANVAS_EDGE_STYLES = new Set<string>(["solid", "dashed"]);

export const CANVAS_DEFAULT_FRAME: Record<
  CanvasBlockKind | "media",
  { w: number; h: number }
> = {
  canvas_card: { w: 320, h: 220 },
  canvas_group: { w: 520, h: 360 },
  canvas_shape: { w: 180, h: 110 },
  canvas_edge: { w: 120, h: 40 },
  canvas_ink: { w: 120, h: 120 },
  media: { w: 320, h: 240 },
};

export function isCanvasBlockKind(kind: string | undefined): kind is CanvasBlockKind {
  return typeof kind === "string" && CANVAS_KIND_SET.has(kind);
}

export function isMediaCanvasNode(block: Block): boolean {
  if (block.parent_id !== null || !block.frame) return false;
  if (block.kind === "file" || block.kind === "embed") return true;
  if (block.kind === "text") {
    return block.content.some((run) => run.mention?.kind === "image" || run.mention?.kind === "file");
  }
  return false;
}

export function isCanvasRootNode(block: Block): boolean {
  if (block.parent_id !== null) return false;
  if (block.kind === "canvas_edge") return Boolean(block.edge);
  if (block.kind === "canvas_card" || block.kind === "canvas_group" || block.kind === "canvas_shape" || block.kind === "canvas_ink") {
    return Boolean(block.frame);
  }
  return isMediaCanvasNode(block);
}

export function normalizeCanvasConfig(raw: unknown): CanvasConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const candidate = raw as Record<string, unknown>;
  const background = typeof candidate.background === "string" && CANVAS_BACKGROUNDS.has(candidate.background)
    ? (candidate.background as CanvasBackground)
    : undefined;
  const locked = typeof candidate.locked === "boolean" ? candidate.locked : undefined;
  return {
    ...(background !== undefined ? { background } : {}),
    ...(locked !== undefined ? { locked } : {}),
  };
}

function clampRound(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function normalizeCanvasFrame(raw: unknown): CanvasFrame | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const candidate = raw as Record<string, unknown>;
  if (
    typeof candidate.x !== "number" || !Number.isFinite(candidate.x) ||
    typeof candidate.y !== "number" || !Number.isFinite(candidate.y) ||
    typeof candidate.w !== "number" || !Number.isFinite(candidate.w) ||
    typeof candidate.h !== "number" || !Number.isFinite(candidate.h)
  ) {
    return undefined;
  }
  const w = Math.min(100_000, Math.max(1, clampRound(candidate.w)));
  const h = Math.min(100_000, Math.max(1, clampRound(candidate.h)));
  const z = typeof candidate.z === "number" && Number.isFinite(candidate.z) ? clampRound(candidate.z, 3) : undefined;
  return {
    x: clampRound(candidate.x),
    y: clampRound(candidate.y),
    w,
    h,
    ...(z !== undefined ? { z } : {}),
  };
}

export function normalizeCanvasShape(raw: unknown): CanvasShape | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.kind !== "string" || !CANVAS_SHAPES.has(candidate.kind)) return undefined;
  return { kind: candidate.kind as CanvasShapeKind };
}

function normalizeEdgePoint(raw: unknown): [number, number] | undefined {
  if (!Array.isArray(raw) || raw.length < 2) return undefined;
  const [x, y] = raw;
  if (typeof x !== "number" || !Number.isFinite(x) || typeof y !== "number" || !Number.isFinite(y)) return undefined;
  return [clampRound(Math.min(1, Math.max(0, x)), 4), clampRound(Math.min(1, Math.max(0, y)), 4)];
}

export function normalizeCanvasEdge(raw: unknown): CanvasEdge | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.from !== "string" || !candidate.from || typeof candidate.to !== "string" || !candidate.to) {
    return undefined;
  }
  const from_side = typeof candidate.from_side === "string" && CANVAS_EDGE_SIDES.has(candidate.from_side)
    ? (candidate.from_side as CanvasEdgeSide)
    : undefined;
  const to_side = typeof candidate.to_side === "string" && CANVAS_EDGE_SIDES.has(candidate.to_side)
    ? (candidate.to_side as CanvasEdgeSide)
    : undefined;
  const from_point = normalizeEdgePoint(candidate.from_point);
  const to_point = normalizeEdgePoint(candidate.to_point);
  const arrow = typeof candidate.arrow === "string" && CANVAS_EDGE_ARROWS.has(candidate.arrow)
    ? (candidate.arrow as CanvasEdgeArrow)
    : undefined;
  const style = typeof candidate.style === "string" && CANVAS_EDGE_STYLES.has(candidate.style)
    ? (candidate.style as CanvasEdgeStyle)
    : undefined;
  return {
    from: candidate.from,
    to: candidate.to,
    ...(from_side !== undefined ? { from_side } : {}),
    ...(to_side !== undefined ? { to_side } : {}),
    ...(from_point !== undefined ? { from_point } : {}),
    ...(to_point !== undefined ? { to_point } : {}),
    ...(arrow !== undefined ? { arrow } : {}),
    ...(style !== undefined ? { style } : {}),
  };
}

function normalizeStrokePoint(pair: unknown): [number, number] | null {
  if (!Array.isArray(pair) || pair.length < 2) return null;
  const [x, y] = pair;
  if (typeof x !== "number" || !Number.isFinite(x) || typeof y !== "number" || !Number.isFinite(y)) return null;
  return [clampRound(Math.min(1, Math.max(0, x)), 4), clampRound(Math.min(1, Math.max(0, y)), 4)];
}

export function normalizeCanvasInk(raw: unknown): CanvasInk | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const candidate = raw as Record<string, unknown>;
  if (!Array.isArray(candidate.strokes)) return undefined;
  const strokes: CanvasInkStroke[] = [];
  for (let index = 0; index < Math.min(candidate.strokes.length, CANVAS_INK_MAX_STROKES_PER_BLOCK); index++) {
    const item = candidate.strokes[index];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const stroke = item as Record<string, unknown>;
    if (!Array.isArray(stroke.points)) continue;
    const points: number[][] = [];
    for (const rawPair of stroke.points) {
      if (points.length >= CANVAS_INK_MAX_POINTS_PER_STROKE) break;
      const pair = normalizeStrokePoint(rawPair);
      if (pair) points.push(pair);
    }
    if (!points.length) continue;
    const width = typeof stroke.width === "number" && Number.isFinite(stroke.width)
      ? Math.min(64, Math.max(0.5, clampRound(stroke.width, 2)))
      : 2.5;
    const color = typeof stroke.color === "string" && stroke.color.trim() && stroke.color.length <= 64
      ? stroke.color.trim()
      : "#111110";
    const opacity = typeof stroke.opacity === "number" && Number.isFinite(stroke.opacity)
      ? Math.min(1, Math.max(0.05, clampRound(stroke.opacity, 3)))
      : undefined;
    const id = typeof stroke.id === "string" && stroke.id.trim()
      ? stroke.id.trim().slice(0, 128)
      : `stroke_${index}`;
    strokes.push({
      id,
      points,
      width,
      color,
      ...(opacity !== undefined ? { opacity } : {}),
    });
  }
  return { strokes };
}

export function defaultZForKind(kind: BlockKind): number {
  if (kind === "canvas_group") return -10;
  if (kind === "canvas_ink") return 20;
  return 10;
}

export function sortCanvasNodes(blocks: readonly Block[]): Block[] {
  return blocks
    .slice()
    .sort((a, b) => {
      const za = a.frame?.z ?? defaultZForKind(a.kind);
      const zb = b.frame?.z ?? defaultZForKind(b.kind);
      return za - zb || a.order - b.order || a.id.localeCompare(b.id);
    });
}

export interface CanvasBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

export function canvasNodeBounds(blocks: readonly Block[]): CanvasBounds | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const block of blocks) {
    const f = block.frame;
    if (!f) continue;
    minX = Math.min(minX, f.x);
    minY = Math.min(minY, f.y);
    maxX = Math.max(maxX, f.x + f.w);
    maxY = Math.max(maxY, f.y + f.h);
  }
  if (!Number.isFinite(minX)) return null;
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY),
  };
}

export interface CanvasPoint {
  x: number;
  y: number;
}

export interface ResolvedEdgeGeometry {
  fromSide: Exclude<CanvasEdgeSide, "auto">;
  toSide: Exclude<CanvasEdgeSide, "auto">;
  start: CanvasPoint;
  end: CanvasPoint;
  c1: CanvasPoint;
  c2: CanvasPoint;
  mid: CanvasPoint;
  path: string;
}

function sideAnchorPoint(frame: CanvasFrame, side: Exclude<CanvasEdgeSide, "auto">): CanvasPoint {
  switch (side) {
    case "top": return { x: frame.x + frame.w / 2, y: frame.y };
    case "right": return { x: frame.x + frame.w, y: frame.y + frame.h / 2 };
    case "bottom": return { x: frame.x + frame.w / 2, y: frame.y + frame.h };
    case "left": return { x: frame.x, y: frame.y + frame.h / 2 };
  }
}

function sideNormal(side: Exclude<CanvasEdgeSide, "auto">): CanvasPoint {
  switch (side) {
    case "top": return { x: 0, y: -1 };
    case "right": return { x: 1, y: 0 };
    case "bottom": return { x: 0, y: 1 };
    case "left": return { x: -1, y: 0 };
  }
}

export function resolveEdgeAnchor(
  fromFrame: CanvasFrame,
  toFrame: CanvasFrame,
  fromSide?: CanvasEdgeSide,
  toSide?: CanvasEdgeSide,
): ResolvedEdgeGeometry {
  const fCx = fromFrame.x + fromFrame.w / 2;
  const fCy = fromFrame.y + fromFrame.h / 2;
  const tCx = toFrame.x + toFrame.w / 2;
  const tCy = toFrame.y + toFrame.h / 2;
  const dx = tCx - fCx;
  const dy = tCy - fCy;
  const horizontalPreferred =
    Math.abs(dx) * Math.max(1, (fromFrame.h + toFrame.h) / 2) >=
    Math.abs(dy) * Math.max(1, (fromFrame.w + toFrame.w) / 2);

  const resolvedFrom: Exclude<CanvasEdgeSide, "auto"> =
    fromSide && fromSide !== "auto"
      ? fromSide
      : horizontalPreferred
        ? (dx >= 0 ? "right" : "left")
        : (dy >= 0 ? "bottom" : "top");

  const resolvedTo: Exclude<CanvasEdgeSide, "auto"> =
    toSide && toSide !== "auto"
      ? toSide
      : horizontalPreferred
        ? (dx >= 0 ? "left" : "right")
        : (dy >= 0 ? "top" : "bottom");

  const start = sideAnchorPoint(fromFrame, resolvedFrom);
  const end = sideAnchorPoint(toFrame, resolvedTo);
  const dist = Math.hypot(end.x - start.x, end.y - start.y);
  const offset = Math.max(36, Math.min(180, dist * 0.42));
  const n1 = sideNormal(resolvedFrom);
  const n2 = sideNormal(resolvedTo);
  const c1 = { x: start.x + n1.x * offset, y: start.y + n1.y * offset };
  const c2 = { x: end.x + n2.x * offset, y: end.y + n2.y * offset };
  const mid = {
    x: 0.125 * start.x + 0.375 * c1.x + 0.375 * c2.x + 0.125 * end.x,
    y: 0.125 * start.y + 0.375 * c1.y + 0.375 * c2.y + 0.125 * end.y,
  };
  const path = `M ${clampRound(start.x)} ${clampRound(start.y)} C ${clampRound(c1.x)} ${clampRound(c1.y)}, ${clampRound(c2.x)} ${clampRound(c2.y)}, ${clampRound(end.x)} ${clampRound(end.y)}`;
  return { fromSide: resolvedFrom, toSide: resolvedTo, start, end, c1, c2, mid, path };
}

export function nodesInsideGroup(
  groupFrame: CanvasFrame,
  rootBlocks: readonly Block[],
  excludeId?: string,
): Block[] {
  return rootBlocks.filter((block) => {
    if (block.id === excludeId || block.kind === "canvas_edge" || !block.frame) return false;
    const cx = block.frame.x + block.frame.w / 2;
    const cy = block.frame.y + block.frame.h / 2;
    return (
      cx >= groupFrame.x &&
      cx <= groupFrame.x + groupFrame.w &&
      cy >= groupFrame.y &&
      cy <= groupFrame.y + groupFrame.h
    );
  });
}

/* ── Vector Ink Simplification, Normalization & Hit-Testing ───────────────── */

function perpDist(p: readonly [number, number], a: readonly [number, number], b: readonly [number, number]): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-9) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

function rdpIndices(
  points: readonly [number, number][],
  start: number,
  end: number,
  epsilon: number,
  keep: boolean[],
): void {
  if (end <= start + 1) return;
  let maxDist = 0;
  let maxIdx = -1;
  for (let i = start + 1; i < end; i++) {
    const d = perpDist(points[i], points[start], points[end]);
    if (d > maxDist) {
      maxDist = d;
      maxIdx = i;
    }
  }
  if (maxDist > epsilon && maxIdx !== -1) {
    keep[maxIdx] = true;
    rdpIndices(points, start, maxIdx, epsilon, keep);
    rdpIndices(points, maxIdx, end, epsilon, keep);
  }
}

export function simplifyStrokeRdp(
  worldPoints: readonly [number, number][],
  epsilon = CANVAS_INK_RDP_EPSILON,
  maxPoints = CANVAS_INK_MAX_POINTS_PER_STROKE,
): Array<[number, number]> {
  if (worldPoints.length === 0) return [];
  if (worldPoints.length === 1) return [[worldPoints[0][0], worldPoints[0][1]]];
  if (worldPoints.length === 2) {
    return [
      [worldPoints[0][0], worldPoints[0][1]],
      [worldPoints[1][0], worldPoints[1][1]],
    ];
  }
  const keep = Array.from<boolean>({ length: worldPoints.length }).fill(false);
  keep[0] = true;
  keep[worldPoints.length - 1] = true;
  rdpIndices(worldPoints, 0, worldPoints.length - 1, Math.max(0, epsilon), keep);
  let out: Array<[number, number]> = [];
  for (let i = 0; i < worldPoints.length; i++) {
    if (keep[i]) out.push([worldPoints[i][0], worldPoints[i][1]]);
  }
  if (out.length > maxPoints && maxPoints >= 2) {
    const sampled: Array<[number, number]> = [];
    for (let i = 0; i < maxPoints; i++) {
      const idx = i === maxPoints - 1 ? out.length - 1 : Math.floor((i * (out.length - 1)) / (maxPoints - 1));
      sampled.push(out[idx]);
    }
    out = sampled;
  }
  return out;
}

function worldBoundsOfPoints(pointsList: readonly (readonly [number, number][])[], padding: number): CanvasFrame {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pts of pointsList) {
    for (const [x, y] of pts) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, w: 32, h: 32 };
  const x = clampRound(minX - padding);
  const y = clampRound(minY - padding);
  const w = clampRound(Math.max(CANVAS_INK_MIN_FRAME_SIZE, maxX - minX + padding * 2));
  const h = clampRound(Math.max(CANVAS_INK_MIN_FRAME_SIZE, maxY - minY + padding * 2));
  return { x, y, w, h };
}

function normalizePointsToFrame(worldPoints: readonly [number, number][], frame: CanvasFrame): number[][] {
  const w = Math.max(1, frame.w);
  const h = Math.max(1, frame.h);
  return worldPoints.map(([px, py]) => [
    clampRound(Math.min(1, Math.max(0, (px - frame.x) / w)), 4),
    clampRound(Math.min(1, Math.max(0, (py - frame.y) / h)), 4),
  ]);
}

export function denormalizeStrokePoints(frame: CanvasFrame, stroke: CanvasInkStroke): Array<[number, number]> {
  return stroke.points.map(([nx, ny]) => [
    frame.x + nx * frame.w,
    frame.y + ny * frame.h,
  ]);
}

export function inkPayloadBytes(ink: CanvasInk): number {
  const encoded = JSON.stringify(ink);
  if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(encoded).length;
  return encoded.length;
}

export function strokeToNormalizedInk(
  worldPoints: readonly [number, number][],
  width: number,
  color: string,
  strokeId: string,
  opacity?: number,
): { frame: CanvasFrame; ink: CanvasInk } {
  const simplified = simplifyStrokeRdp(worldPoints);
  const pad = Math.max(width, 4);
  const frame = worldBoundsOfPoints([simplified], pad);
  const ink: CanvasInk = {
    strokes: [{
      id: strokeId,
      points: normalizePointsToFrame(simplified, frame),
      width: clampRound(Math.min(64, Math.max(0.5, width)), 2),
      color,
      ...(opacity !== undefined && opacity < 1 ? { opacity: clampRound(Math.max(0.05, opacity), 3) } : {}),
    }],
  };
  return { frame, ink };
}

export function appendStrokeToInkBlock(
  existingFrame: CanvasFrame,
  existingInk: CanvasInk,
  newWorldPoints: readonly [number, number][],
  width: number,
  color: string,
  strokeId: string,
  opacity?: number,
): { ok: true; frame: CanvasFrame; ink: CanvasInk } | { ok: false; reason: "stroke_limit" | "byte_limit" } {
  if (existingInk.strokes.length >= CANVAS_INK_MAX_STROKES_PER_BLOCK) {
    return { ok: false, reason: "stroke_limit" };
  }
  const simplifiedNew = simplifyStrokeRdp(newWorldPoints);
  const existingWorld = existingInk.strokes.map((stroke) => ({
    meta: stroke,
    pts: denormalizeStrokePoints(existingFrame, stroke),
  }));
  const maxWidth = Math.max(width, ...existingInk.strokes.map((s) => s.width), 4);
  const mergedFrame = worldBoundsOfPoints(
    [...existingWorld.map((item) => item.pts), simplifiedNew],
    maxWidth,
  );
  if (existingFrame.z !== undefined) mergedFrame.z = existingFrame.z;
  const mergedInk: CanvasInk = {
    strokes: [
      ...existingWorld.map(({ meta, pts }) => ({
        ...meta,
        points: normalizePointsToFrame(pts, mergedFrame),
      })),
      {
        id: strokeId,
        points: normalizePointsToFrame(simplifiedNew, mergedFrame),
        width: clampRound(Math.min(64, Math.max(0.5, width)), 2),
        color,
        ...(opacity !== undefined && opacity < 1 ? { opacity: clampRound(Math.max(0.05, opacity), 3) } : {}),
      },
    ],
  };
  if (inkPayloadBytes(mergedInk) > CANVAS_INK_MAX_BYTES) {
    return { ok: false, reason: "byte_limit" };
  }
  return { ok: true, frame: mergedFrame, ink: mergedInk };
}

export function removeStrokesFromInkBlock(
  frame: CanvasFrame,
  ink: CanvasInk,
  removeIds: ReadonlySet<string>,
): { frame: CanvasFrame; ink: CanvasInk } | null {
  const kept = ink.strokes.filter((stroke) => !removeIds.has(stroke.id));
  if (!kept.length) return null;
  if (kept.length === ink.strokes.length) return { frame, ink };
  const keptWorld = kept.map((stroke) => ({
    meta: stroke,
    pts: denormalizeStrokePoints(frame, stroke),
  }));
  const maxWidth = Math.max(...kept.map((s) => s.width), 4);
  const nextFrame = worldBoundsOfPoints(keptWorld.map((item) => item.pts), maxWidth);
  if (frame.z !== undefined) nextFrame.z = frame.z;
  const nextInk: CanvasInk = {
    strokes: keptWorld.map(({ meta, pts }) => ({
      ...meta,
      points: normalizePointsToFrame(pts, nextFrame),
    })),
  };
  return { frame: nextFrame, ink: nextInk };
}

export function hitTestInkStrokes(
  frame: CanvasFrame,
  ink: CanvasInk,
  worldPoint: readonly [number, number],
  radius: number,
): string[] {
  if (
    worldPoint[0] < frame.x - radius ||
    worldPoint[0] > frame.x + frame.w + radius ||
    worldPoint[1] < frame.y - radius ||
    worldPoint[1] > frame.y + frame.h + radius
  ) {
    return [];
  }
  const hits: string[] = [];
  for (const stroke of ink.strokes) {
    const pts = denormalizeStrokePoints(frame, stroke);
    const threshold = radius + stroke.width * 0.5;
    let matched = false;
    if (pts.length === 1) {
      matched = Math.hypot(worldPoint[0] - pts[0][0], worldPoint[1] - pts[0][1]) <= threshold;
    } else {
      for (let i = 0; i < pts.length - 1; i++) {
        if (perpDist(worldPoint, pts[i], pts[i + 1]) <= threshold) {
          matched = true;
          break;
        }
      }
    }
    if (matched) hits.push(stroke.id);
  }
  return hits;
}

export function strokeToSvgPath(points: readonly [number, number][]): string {
  if (!points.length) return "";
  if (points.length === 1) {
    const [x, y] = points[0];
    return `M ${clampRound(x)} ${clampRound(y)} L ${clampRound(x + 0.01)} ${clampRound(y)}`;
  }
  if (points.length === 2) {
    return `M ${clampRound(points[0][0])} ${clampRound(points[0][1])} L ${clampRound(points[1][0])} ${clampRound(points[1][1])}`;
  }
  let d = `M ${clampRound(points[0][0])} ${clampRound(points[0][1])}`;
  for (let i = 1; i < points.length - 1; i++) {
    const mx = (points[i][0] + points[i + 1][0]) / 2;
    const my = (points[i][1] + points[i + 1][1]) / 2;
    d += ` Q ${clampRound(points[i][0])} ${clampRound(points[i][1])}, ${clampRound(mx)} ${clampRound(my)}`;
  }
  const last = points[points.length - 1];
  d += ` L ${clampRound(last[0])} ${clampRound(last[1])}`;
  return d;
}

/* ── Reading-Order Linearization & Node Labeling ──────────────────────────── */

function byReadingOrder(a: Block, b: Block): number {
  const fa = a.frame ?? { x: 0, y: 0, w: 0, h: 0 };
  const fb = b.frame ?? { x: 0, y: 0, w: 0, h: 0 };
  const bandA = Math.floor(fa.y / 80);
  const bandB = Math.floor(fb.y / 80);
  return bandA - bandB || fa.x - fb.x || fa.y - fb.y || a.order - b.order || a.id.localeCompare(b.id);
}

export interface LinearizedCanvasSection {
  group: Block | null;
  nodes: Block[];
  inks: Block[];
}

export interface LinearizedCanvas {
  sections: LinearizedCanvasSection[];
  edges: Block[];
  allVisualNodes: Block[];
}

export function linearizeCanvasBlocks(tree: BlockTree): LinearizedCanvas {
  const roots = Object.values(tree.by_id).filter((block) => block.parent_id === null);
  const groups = roots.filter((block) => block.kind === "canvas_group" && block.frame).sort(byReadingOrder);
  const edges = roots.filter((block) => block.kind === "canvas_edge" && block.edge).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  const inks = roots.filter((block) => block.kind === "canvas_ink" && block.frame).sort(byReadingOrder);
  const visualNodes = roots
    .filter((block) => block.kind !== "canvas_group" && block.kind !== "canvas_edge" && block.kind !== "canvas_ink" && (isCanvasBlockKind(block.kind) || isMediaCanvasNode(block)))
    .sort(byReadingOrder);

  const claimedNodes = new Set<string>();
  const claimedInks = new Set<string>();
  const sections: LinearizedCanvasSection[] = [];

  for (const group of groups) {
    const gf = group.frame!;
    const inside = visualNodes.filter((node) => {
      if (claimedNodes.has(node.id) || !node.frame) return false;
      const cx = node.frame.x + node.frame.w / 2;
      const cy = node.frame.y + node.frame.h / 2;
      return cx >= gf.x && cx <= gf.x + gf.w && cy >= gf.y && cy <= gf.y + gf.h;
    });
    for (const node of inside) claimedNodes.add(node.id);
    const insideInks = inks.filter((inkBlock) => {
      if (claimedInks.has(inkBlock.id) || !inkBlock.frame) return false;
      const cx = inkBlock.frame.x + inkBlock.frame.w / 2;
      const cy = inkBlock.frame.y + inkBlock.frame.h / 2;
      return cx >= gf.x && cx <= gf.x + gf.w && cy >= gf.y && cy <= gf.y + gf.h;
    });
    for (const inkBlock of insideInks) claimedInks.add(inkBlock.id);
    sections.push({ group, nodes: inside, inks: insideInks });
  }

  const looseNodes = visualNodes.filter((node) => !claimedNodes.has(node.id));
  const looseInks = inks.filter((inkBlock) => !claimedInks.has(inkBlock.id));
  if (looseNodes.length || looseInks.length) {
    sections.push({ group: null, nodes: looseNodes, inks: looseInks });
  }

  return { sections, edges, allVisualNodes: [...groups, ...visualNodes, ...inks] };
}

export function canvasNodeLabel(block: Block, tree?: BlockTree): string {
  const own = inlinePlainText(block.content).trim();
  if (own) return own;
  if (block.kind === "file") return block.file?.name || "附件";
  if (block.kind === "embed") {
    const embed = normalizeEmbed(block.embed);
    if (embed?.provider === "youtube") return embed.title || embed.url;
    if (embed?.provider === "x") return embed.name || embed.url;
  }
  if (block.kind === "canvas_card" && tree) {
    const children = Object.values(tree.by_id)
      .filter((child) => child.parent_id === block.id)
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    for (const child of children) {
      const text = inlinePlainText(child.content).trim();
      if (text) return text.slice(0, 60);
    }
  }
  if (block.kind === "canvas_ink") return `手写墨迹（${block.ink?.strokes.length ?? 0} 笔）`;
  if (block.kind === "canvas_group") return "分组";
  if (block.kind === "canvas_shape") return "图形";
  return "卡片";
}
