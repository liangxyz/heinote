import { describe, expect, it } from "vitest";
import { createBlock } from "./block-tree";
import { inlineFromText } from "./inline-content";
import {
  buildSlideBlocksFromSpec,
  computeRelayoutPatches,
  createDefaultDeckBlocks,
  orderedSlides,
  resolveSlideEdgeGeometry,
  SLIDE_ORDER_STEP,
} from "./slides";
import { lintSlideGeometry, renderSlideSvg, serializeSlidesForAgent, slidesPageToMarkdown } from "./slides-agent";
import type { Block, LoadedNotePage } from "./types";

function makePage(byId: Record<string, Block>): LoadedNotePage {
  return {
    id: "pg_slides_1",
    title: "架构复盘",
    icon: "",
    kind: "slides",
    parent_id: null,
    slides: { theme: "paper", ratio: "16:9", transition: "fade" },
    block_tree: { by_id: byId },
    created_at: "2026-12-22T00:00:00.000Z",
    updated_at: "2026-12-22T00:00:00.000Z",
    created_by: "u1",
    updated_by: "u1",
  };
}

describe("core/slides", () => {
  it("creates a default cover slide and serializes cleanly for Agents", () => {
    const byId = createDefaultDeckBlocks("sld_1", "零依赖共编复盘");
    const page = makePage(byId);
    const slides = orderedSlides(page.block_tree);
    expect(slides).toHaveLength(1);

    const deck = serializeSlidesForAgent(page);
    expect(deck.slideCount).toBe(1);
    expect(deck.slides[0].layout).toBe("cover");
    expect(deck.slides[0].warnings).toEqual([]);
    expect(deck.slides[0].notes.length).toBeGreaterThan(0);
  });

  it("anchors arrows to normalized target interior coordinates and stays attached when target moves", () => {
    const img = createBlock("img_1", "file", {
      parent_id: "sld_1",
      order: SLIDE_ORDER_STEP,
      frame: { x: 100, y: 200, w: 800, h: 500, z: 2 },
    });
    const note = createBlock("note_1", "canvas_card", {
      parent_id: "sld_1",
      order: SLIDE_ORDER_STEP * 2,
      frame: { x: 1000, y: 250, w: 480, h: 200, z: 3 },
    });
    const edge = { from: "note_1", from_side: "left" as const, to: "img_1", to_point: [0.75, 0.4] };

    const g1 = resolveSlideEdgeGeometry({ img_1: img, note_1: note }, edge);
    expect(g1).not.toBeNull();
    expect(g1!.toX).toBe(100 + 800 * 0.75);
    expect(g1!.toY).toBe(200 + 500 * 0.4);

    const movedImg = { ...img, frame: { ...img.frame!, x: 220, y: 260 } };
    const g2 = resolveSlideEdgeGeometry({ img_1: movedImg, note_1: note }, edge);
    expect(g2).not.toBeNull();
    expect(g2!.toX).toBe(g1!.toX + 120);
    expect(g2!.toY).toBe(g1!.toY + 60);
  });

  it("detects overlap and out_of_bounds warnings and fixes them via semantic relayout", () => {
    const { slideId, blocks } = buildSlideBlocksFromSpec({
      id: "sld_2",
      title: "双栏对比",
      layout: "two-col",
      body: "左侧要点\n---\n右侧要点",
    });
    const byId: Record<string, Block> = {};
    for (const b of blocks) byId[b.id] = b;

    const cards = Object.values(byId).filter((b) => b.parent_id === slideId && b.kind === "canvas_card");
    expect(cards.length).toBeGreaterThanOrEqual(3);
    byId[cards[2].id] = { ...cards[2], frame: { x: -20, y: 196, w: 696, h: 580, z: 4 } };
    const warns = lintSlideGeometry({ by_id: byId }, slideId);
    expect(warns.some((w) => w.code === "out_of_bounds")).toBe(true);
    expect(warns.some((w) => w.code === "overlap")).toBe(true);

    const { framePatches } = computeRelayoutPatches({ by_id: byId }, slideId, "two-col");
    for (const p of framePatches) byId[p.blockId] = { ...byId[p.blockId], frame: p.frame };
    expect(lintSlideGeometry({ by_id: byId }, slideId)).toEqual([]);
  });

  it("renders standalone vector SVG and structured Markdown with speaker notes", () => {
    const { blocks } = buildSlideBlocksFromSpec({
      id: "sld_tbl",
      title: "压测数据对比",
      layout: "table",
      columns: ["维度", "Yjs", "语义 OT"],
      rows: [["体积", "68 KB", "7.9 KB"], ["延迟", "41 ms", "3.8 ms"]],
      notes: "重点强调体积与延迟收益。",
    });
    const byId: Record<string, Block> = {};
    for (const b of blocks) byId[b.id] = b;
    byId.sld_tbl = { ...byId.sld_tbl, content: inlineFromText("压测数据对比") };
    const page = makePage(byId);

    const svg = renderSlideSvg(page, 1);
    expect(svg).not.toBeNull();
    expect(svg!.startsWith("<svg ")).toBe(true);
    expect(svg!).toContain("压测数据对比");
    expect(svg!).toContain("7.9 KB");

    const md = slidesPageToMarkdown(page);
    expect(md).toContain("## 第 1 页 · 压测数据对比 (table)");
    expect(md).toContain("| 维度 | Yjs | 语义 OT |");
    expect(md).toContain("演讲者备注：重点强调体积与延迟收益。");
  });
});
