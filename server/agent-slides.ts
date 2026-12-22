import { z } from "zod";
import { CONTENT_COLORS } from "../schema.ts";
import { createId } from "../src/core/ids.ts";
import { inlineFromText } from "../src/core/inline-content.ts";
import { markdownToBlockTree } from "../src/core/markdown-blocks.ts";
import { newSimpleTable } from "../src/core/simple-table.ts";
import {
  buildSlideBlocksFromSpec,
  computeRelayoutPatches,
  normalizeSlideMeta,
  normalizeSlidesConfig,
  orderedSlides,
  SLIDE_ORDER_STEP,
  type SlideElementSpec,
  type SlideSpec,
} from "../src/core/slides.ts";
import { renderSlideSvg, serializeSlidesForAgent } from "../src/core/slides-agent.ts";
import type { Block, CanvasFrame, LoadedNotePage, StoredFile } from "../src/core/types.ts";
import { asAuthor, fail, type Actor, type Store } from "./store.ts";
import { recordTokenEvent } from "./token-identity.ts";

const idStr = z.string().min(1).max(160);
const normPoint = z.tuple([z.number().finite().min(0).max(1), z.number().finite().min(0).max(1)]);

const frameSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  w: z.number().finite().min(1).max(100000),
  h: z.number().finite().min(1).max(100000),
  z: z.number().finite().optional(),
}).strict();

const edgeSchema = z.object({
  from: idStr,
  to: idStr,
  from_side: z.enum(["auto", "top", "right", "bottom", "left"]).optional(),
  to_side: z.enum(["auto", "top", "right", "bottom", "left"]).optional(),
  from_point: normPoint.optional(),
  to_point: normPoint.optional(),
  arrow: z.enum(["end", "both", "none"]).optional(),
  style: z.enum(["solid", "dashed"]).optional(),
}).strict();

const storedFileSchema = z.object({
  path: z.string().min(1).max(512),
  owner: z.string().min(1).max(256),
  space: z.string().min(1).max(256).optional(),
  name: z.string().min(1).max(255),
  size: z.number().int().min(0),
  type: z.string().max(255),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  duration: z.number().nonnegative().optional(),
  preview: z.string().max(512).optional(),
}).strict();

const slideLayoutSchema = z.enum(["cover", "title-body", "split-left", "split-right", "big-media", "two-col", "table", "blank"]);

export const slidesConfigSchema = z.object({
  theme: z.enum(["paper", "sand", "ink"]).optional(),
  ratio: z.literal("16:9").optional(),
  transition: z.enum(["none", "fade", "slide", "zoom"]).optional(),
  show_public_notes: z.boolean().optional(),
}).strict();

const elementSpecSchema = z.object({
  id: idStr.optional(),
  kind: z.enum(["card", "image", "table", "shape", "edge"]),
  frame: frameSchema.partial().optional(),
  title: z.string().max(500).optional(),
  markdown: z.string().max(50000).optional(),
  text: z.string().max(50000).optional(),
  color: z.enum(CONTENT_COLORS).optional(),
  shape: z.enum(["rect", "ellipse", "diamond", "sticky"]).optional(),
  file: storedFileSchema.optional(),
  caption: z.string().max(1000).optional(),
  columns: z.array(z.string().max(300)).max(24).optional(),
  rows: z.array(z.array(z.string().max(1000)).max(24)).max(60).optional(),
  edge: edgeSchema.optional(),
}).strict();

export const slideSpecSchema = z.object({
  id: idStr.optional(),
  title: z.string().max(500).optional(),
  layout: slideLayoutSchema.optional(),
  background: z.enum(["inherit", "paper", "sand", "ink"]).optional(),
  transition: z.enum(["inherit", "none", "fade", "slide", "zoom"]).optional(),
  notes: z.string().max(16000).optional(),
  subtitle: z.string().max(2000).optional(),
  body: z.string().max(50000).optional(),
  columns: z.array(z.string().max(300)).max(24).optional(),
  rows: z.array(z.array(z.string().max(1000)).max(24)).max(60).optional(),
  file: storedFileSchema.optional(),
  caption: z.string().max(1000).optional(),
  elements: z.array(elementSpecSchema).max(60).optional(),
}).strict();

const slideRefSchema = z.union([z.number().int().min(1).max(500), idStr]);

const slideOpSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("add_slide"), after: slideRefSchema.optional(), slide: slideSpecSchema }).strict(),
  z.object({
    type: z.literal("update_slide"),
    slide: slideRefSchema,
    title: z.string().max(500).optional(),
    layout: slideLayoutSchema.optional(),
    background: z.enum(["inherit", "paper", "sand", "ink"]).optional(),
    transition: z.enum(["inherit", "none", "fade", "slide", "zoom"]).optional(),
    notes: z.string().max(16000).optional(),
  }).strict(),
  z.object({ type: z.literal("relayout_slide"), slide: slideRefSchema, layout: slideLayoutSchema }).strict(),
  z.object({ type: z.literal("move_slide"), slide: slideRefSchema, toIndex: z.number().int().min(1).max(500) }).strict(),
  z.object({ type: z.literal("duplicate_slide"), slide: slideRefSchema }).strict(),
  z.object({ type: z.literal("delete_slide"), slide: slideRefSchema }).strict(),
  z.object({ type: z.literal("upsert_element"), slide: slideRefSchema, element: elementSpecSchema }).strict(),
  z.object({ type: z.literal("delete_element"), slide: slideRefSchema, elementId: idStr }).strict(),
  z.object({ type: z.literal("set_deck_config"), config: slidesConfigSchema }).strict(),
]);

export const slidesMutationSchema = z.object({
  requestId: z.string().min(1).max(256).optional(),
  baseRevision: z.string().min(1).max(100).optional(),
  operations: z.array(slideOpSchema).min(1).max(50),
}).strict();

export type SlideMutationOp = z.infer<typeof slideOpSchema>;

function resolveSlide(byId: Record<string, Block>, ref: number | string): Block {
  const list = orderedSlides({ by_id: byId });
  if (typeof ref === "number") {
    const found = list[ref - 1];
    if (!found) fail(404, `第 ${ref} 页幻灯片不存在。`, "not_found");
    return found;
  }
  const byNum = /^\d+$/.test(ref) ? list[Number(ref) - 1] : undefined;
  const found = byId[ref]?.kind === "slide" ? byId[ref] : byNum;
  if (!found) fail(404, `幻灯片 ${ref} 不存在。`, "not_found");
  return found;
}

function removeSubtree(byId: Record<string, Block>, rootId: string): void {
  const doomed = new Set<string>([rootId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const blk of Object.values(byId)) {
      if (!doomed.has(blk.id) && blk.parent_id && doomed.has(blk.parent_id)) {
        doomed.add(blk.id);
        changed = true;
      }
    }
  }
  for (const blk of Object.values(byId)) {
    if (!doomed.has(blk.id) && blk.kind === "canvas_edge" && blk.edge) {
      if (doomed.has(blk.edge.from) || doomed.has(blk.edge.to)) doomed.add(blk.id);
    }
  }
  for (const id of doomed) delete byId[id];
}

function buildTable(columns: string[], rows: string[][]) {
  const cols = columns.length ? columns : ["列 1", "列 2"];
  const base = newSimpleTable(cols.length, Math.max(1, rows.length + 1), (kind) => createId(kind === "column" ? "col" : "row"));
  base.header_row = true;
  const rowIds = Object.keys(base.rows).sort((a, b) => base.rows[a].order - base.rows[b].order);
  base.columns.forEach((col, ci) => { base.rows[rowIds[0]].cells[col.id] = inlineFromText(cols[ci] ?? ""); });
  rows.forEach((row, ri) => {
    const rid = rowIds[ri + 1];
    if (!rid) return;
    base.columns.forEach((col, ci) => { base.rows[rid].cells[col.id] = inlineFromText(row[ci] ?? ""); });
  });
  return base;
}

function applyUpsertElement(byId: Record<string, Block>, slideId: string, spec: SlideElementSpec): void {
  const elId = spec.id?.trim() || createId("blk");
  const existing = byId[elId];
  const siblings = Object.values(byId).filter((b) => b.parent_id === slideId);
  const nextOrder = existing?.order ?? (siblings.reduce((m, b) => Math.max(m, b.order), 0) + SLIDE_ORDER_STEP);
  const baseFrame: CanvasFrame = existing?.frame ?? { x: 120, y: 210, w: 640, h: 320, z: siblings.length + 2 };
  const frame: CanvasFrame = {
    x: spec.frame?.x ?? baseFrame.x,
    y: spec.frame?.y ?? baseFrame.y,
    w: spec.frame?.w ?? baseFrame.w,
    h: spec.frame?.h ?? baseFrame.h,
    z: spec.frame?.z ?? baseFrame.z,
  };

  if (spec.kind === "edge") {
    if (!spec.edge) fail(400, "edge 元素必须提供 edge 锚点信息。", "bad_request");
    byId[elId] = {
      id: elId,
      kind: "canvas_edge",
      parent_id: slideId,
      order: nextOrder,
      content: inlineFromText(spec.text ?? ""),
      edge: spec.edge,
      ...(spec.color ? { color: spec.color } : {}),
    };
    return;
  }
  if (spec.kind === "shape") {
    byId[elId] = {
      id: elId,
      kind: "canvas_shape",
      parent_id: slideId,
      order: nextOrder,
      content: inlineFromText(spec.text ?? spec.title ?? ""),
      frame,
      shape: { kind: spec.shape ?? existing?.shape?.kind ?? "rect" },
      ...(spec.color ? { color: spec.color } : existing?.color ? { color: existing.color } : {}),
    };
    return;
  }
  if (spec.kind === "image") {
    const file = (spec.file ?? existing?.file) as StoredFile | undefined;
    if (!file) fail(400, "image 元素必须提供已上传的 file 附件信息。", "bad_request");
    byId[elId] = {
      id: elId,
      kind: "file",
      parent_id: slideId,
      order: nextOrder,
      content: inlineFromText(spec.caption ?? spec.text ?? ""),
      frame,
      file,
    };
    return;
  }
  if (spec.kind === "table") {
    byId[elId] = {
      id: elId,
      kind: "table",
      parent_id: slideId,
      order: nextOrder,
      content: [],
      frame,
      table: spec.columns || spec.rows
        ? buildTable(spec.columns ?? [], spec.rows ?? [])
        : (existing?.table ?? buildTable(["列 1", "列 2"], [["", ""]])),
    };
    return;
  }

  // Card element
  byId[elId] = {
    id: elId,
    kind: "canvas_card",
    parent_id: slideId,
    order: nextOrder,
    content: spec.title !== undefined ? inlineFromText(spec.title) : (existing?.content ?? []),
    frame,
    ...(spec.color ? { color: spec.color } : existing?.color ? { color: existing.color } : {}),
  };
  if (spec.markdown !== undefined || spec.text !== undefined) {
    for (const blk of Object.values(byId)) {
      if (blk.parent_id === elId) removeSubtree(byId, blk.id);
    }
    const md = (spec.markdown ?? spec.text ?? "").trim();
    if (md) {
      const parsed = Object.values(markdownToBlockTree(md, () => createId("blk")).by_id);
      parsed.forEach((child, idx) => {
        const cid = child.id || createId("blk");
        byId[cid] = { ...child, id: cid, parent_id: child.parent_id ?? elId, order: child.parent_id ? child.order : (idx + 1) * SLIDE_ORDER_STEP };
      });
    }
  }
}

function applyOneSlideOp(page: LoadedNotePage, byId: Record<string, Block>, op: SlideMutationOp): void {
  if (op.type === "set_deck_config") {
    page.slides = normalizeSlidesConfig({ ...page.slides, ...op.config });
    return;
  }
  if (op.type === "add_slide") {
    const slides = orderedSlides({ by_id: byId });
    let insertOrder = (slides[slides.length - 1]?.order ?? 0) + SLIDE_ORDER_STEP;
    if (op.after !== undefined) {
      const anchor = resolveSlide(byId, op.after);
      const idx = slides.findIndex((s) => s.id === anchor.id);
      const next = slides[idx + 1];
      insertOrder = next ? (anchor.order + next.order) / 2 : anchor.order + SLIDE_ORDER_STEP;
    }
    const { blocks } = buildSlideBlocksFromSpec(op.slide as SlideSpec, insertOrder);
    for (const blk of blocks) byId[blk.id] = blk;
    return;
  }
  if (op.type === "update_slide") {
    const slide = resolveSlide(byId, op.slide);
    const nextSlide: Block = {
      ...slide,
      ...(op.title !== undefined ? { content: inlineFromText(op.title) } : {}),
      slide: normalizeSlideMeta({
        ...slide.slide,
        ...(op.layout !== undefined ? { layout: op.layout } : {}),
        ...(op.background !== undefined ? { background: op.background } : {}),
        ...(op.transition !== undefined ? { transition: op.transition } : {}),
        ...(op.notes !== undefined ? { notes: op.notes } : {}),
      }),
    };
    byId[slide.id] = nextSlide;
    return;
  }
  if (op.type === "relayout_slide") {
    const slide = resolveSlide(byId, op.slide);
    const { framePatches, edgePatches } = computeRelayoutPatches({ by_id: byId }, slide.id, op.layout as NonNullable<Block["slide"]>["layout"] & string);
    byId[slide.id] = { ...slide, slide: normalizeSlideMeta({ ...slide.slide, layout: op.layout }) };
    for (const fp of framePatches) {
      if (byId[fp.blockId]) byId[fp.blockId] = { ...byId[fp.blockId], frame: fp.frame };
    }
    for (const ep of edgePatches) {
      if (byId[ep.blockId]) byId[ep.blockId] = { ...byId[ep.blockId], edge: ep.edge };
    }
    return;
  }
  if (op.type === "move_slide") {
    const slide = resolveSlide(byId, op.slide);
    const others = orderedSlides({ by_id: byId }).filter((s) => s.id !== slide.id);
    const clamped = Math.max(0, Math.min(others.length, op.toIndex - 1));
    others.splice(clamped, 0, slide);
    others.forEach((s, idx) => {
      byId[s.id] = { ...byId[s.id], order: (idx + 1) * SLIDE_ORDER_STEP };
    });
    return;
  }
  if (op.type === "duplicate_slide") {
    const slide = resolveSlide(byId, op.slide);
    const slides = orderedSlides({ by_id: byId });
    const idx = slides.findIndex((s) => s.id === slide.id);
    const next = slides[idx + 1];
    const order = next ? (slide.order + next.order) / 2 : slide.order + SLIDE_ORDER_STEP;
    const idMap = new Map<string, string>();
    const subtree: Block[] = [slide];
    const queue = [slide.id];
    while (queue.length) {
      const pid = queue.shift()!;
      for (const blk of Object.values(byId)) {
        if (blk.parent_id === pid) { subtree.push(blk); queue.push(blk.id); }
      }
    }
    for (const blk of subtree) idMap.set(blk.id, createId(blk.kind === "slide" ? "sld" : "blk"));
    for (const blk of subtree) {
      const newId = idMap.get(blk.id)!;
      const cloned: Block = structuredClone(blk);
      cloned.id = newId;
      cloned.parent_id = blk.parent_id ? (idMap.get(blk.parent_id) ?? null) : null;
      if (blk.id === slide.id) cloned.order = order;
      if (cloned.edge) {
        cloned.edge = {
          ...cloned.edge,
          from: idMap.get(cloned.edge.from) ?? cloned.edge.from,
          to: idMap.get(cloned.edge.to) ?? cloned.edge.to,
        };
      }
      byId[newId] = cloned;
    }
    return;
  }
  if (op.type === "delete_slide") {
    const slide = resolveSlide(byId, op.slide);
    removeSubtree(byId, slide.id);
    return;
  }
  if (op.type === "upsert_element") {
    const slide = resolveSlide(byId, op.slide);
    applyUpsertElement(byId, slide.id, op.element as SlideElementSpec);
    return;
  }
  if (op.type === "delete_element") {
    const slide = resolveSlide(byId, op.slide);
    const target = byId[op.elementId];
    if (!target || target.parent_id !== slide.id) fail(404, `元素 ${op.elementId} 不在指定幻灯片中。`, "not_found");
    removeSubtree(byId, target.id);
  }
}

export function buildDeckBlocksFromSpecs(specs: SlideSpec[]): Record<string, Block> {
  const byId: Record<string, Block> = {};
  specs.forEach((spec, idx) => {
    const { blocks } = buildSlideBlocksFromSpec(spec, (idx + 1) * SLIDE_ORDER_STEP);
    for (const blk of blocks) byId[blk.id] = blk;
  });
  return byId;
}

export function getAgentSlides(store: Store, who: Actor, pageId: string, slideRef?: string) {
  const { page, scope } = store.page(who, pageId);
  if (page.kind !== "slides") fail(400, "目标页面不是演示文稿（slides）。", "bad_request");
  const deck = serializeSlidesForAgent(page, slideRef);
  return {
    ...deck,
    scope,
    revision: store.revision(scope, pageId),
  };
}

export function getAgentSlideSvg(store: Store, who: Actor, pageId: string, slideRef: string): string {
  const { page } = store.page(who, pageId);
  if (page.kind !== "slides") fail(400, "目标页面不是演示文稿（slides）。", "bad_request");
  const svg = renderSlideSvg(page, slideRef);
  if (!svg) fail(404, `幻灯片 ${slideRef} 不存在。`, "not_found");
  return svg;
}

export function mutateAgentSlides(store: Store, who: Actor, pageId: string, rawInput: unknown) {
  const input = slidesMutationSchema.parse(rawInput);
  return store.transaction(() => {
    const { page, scope } = store.page(who, pageId);
    store.scope(who, scope.startsWith("user:") ? "personal" : scope, true);
    if (page.kind !== "slides") fail(400, "目标页面不是演示文稿（slides）。", "bad_request");
    if (input.baseRevision && store.revision(scope, pageId) !== input.baseRevision) {
      fail(409, "页面已被修改。请重新读取。", "conflict");
    }
    store.checkpoint(who, pageId, "Agent 修改幻灯片前");
    const nextById: Record<string, Block> = structuredClone(page.block_tree.by_id);
    const nextPage: LoadedNotePage = {
      ...page,
      slides: page.slides ? { ...page.slides } : { theme: "paper", ratio: "16:9", transition: "fade" },
      block_tree: { by_id: nextById },
      updated_at: new Date().toISOString(),
      updated_by: asAuthor(who),
    };
    for (const op of input.operations) {
      applyOneSlideOp(nextPage, nextById, op);
    }
    store.savePage(scope, nextPage, who, "更新了演示文稿");
    store.collaboration.reset(scope, pageId);
    recordTokenEvent(store.db, who.tokenId, { action: "edit", pageId, pageTitle: nextPage.title });
    const latest = store.page(who, pageId);
    return {
      ...serializeSlidesForAgent(latest.page),
      scope: latest.scope,
      revision: store.revision(latest.scope, pageId),
    };
  });
}
