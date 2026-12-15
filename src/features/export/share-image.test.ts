import { describe, expect, it } from "vitest";
import { tableFromCells } from "../../core/simple-table";
import type { Block, BlockTree, InlineContent } from "../../core/types";
import {
  buildShareFlowItems,
  hasWideShareTable,
  packItemsIntoPages,
  shareCardContentWidth,
  shareImageFilename,
  getShareModeSpec,
  shareImageScale,
} from "./share-image-layout";

let seq = 0;
const bid = () => `blk_${++seq}`;

function makeBlock(partial: Partial<Block> & { kind: Block["kind"] }): Block {
  return {
    id: bid(),
    parent_id: null,
    order: seq * 1024,
    content: [],
    ...partial,
  } as Block;
}

function makeTree(...blocks: Block[]): BlockTree {
  return { by_id: Object.fromEntries(blocks.map((block) => [block.id, block])) };
}

describe("share-image-layout", () => {
  it("keeps normal images at 2x and scales very tall images to fit the canvas", () => {
    const mobile = getShareModeSpec("mobile-long");
    expect(shareImageScale(mobile, 5601)).toBe(2);
    const desktop = getShareModeSpec("desktop-long");
    const scale = shareImageScale(desktop, 7913);
    expect(scale).toBeGreaterThan(1);
    expect(scale).toBeLessThan(2);
    expect(desktop.width * 7913 * scale ** 2).toBeCloseTo(16_000_000);
    expect(shareImageScale(mobile, 40001) * 40001).toBeCloseTo(32760);
  });

  it("flattens blocks in order, tracks continuous numbered lists, and guards cycles", () => {
    const h1 = makeBlock({ kind: "heading1", content: [{ text: "第一章" }] });
    const n1 = makeBlock({ kind: "numbered", content: [{ text: "第一点" }] });
    const n2 = makeBlock({ kind: "numbered", content: [{ text: "第二点" }] });
    const child = makeBlock({ kind: "bullet", parent_id: n2.id, content: [{ text: "子项" }] });
    const p = makeBlock({ kind: "text", content: [{ text: "分隔段落" }] });
    const n3 = makeBlock({ kind: "numbered", content: [{ text: "新编号" }] });

    const items = buildShareFlowItems(makeTree(h1, n1, n2, child, p, n3), { splitLongBlocks: false });
    expect(items.map((item) => [item.block.kind, item.depth, item.listIndex, item.isHeading])).toEqual([
      ["heading1", 0, undefined, true],
      ["numbered", 0, 1, false],
      ["numbered", 0, 2, false],
      ["bullet", 1, undefined, false],
      ["text", 0, undefined, false],
      ["numbered", 0, 1, false],
    ]);
  });

  it("splits long code blocks in 3:4 mode while leaving long mode and mermaid intact", () => {
    const lines = Array.from({ length: 40 }, (_, i) => `const line${i + 1} = ${i + 1};`).join("\n");
    const code = makeBlock({ kind: "code", language: "typescript", content: [{ text: lines }] });
    const mermaid = makeBlock({
      kind: "code",
      language: "mermaid",
      content: [{ text: Array.from({ length: 25 }, (_, i) => `A${i} --> A${i + 1}`).join("\n") }],
    });
    const plantuml = makeBlock({
      kind: "code",
      language: "plantuml",
      content: [{ text: ["@startuml", ...Array.from({ length: 25 }, (_, i) => `A${i} -> A${i + 1}`), "@enduml"].join("\n") }],
    });

    const tree = makeTree(code, mermaid, plantuml);
    const longItems = buildShareFlowItems(tree, { splitLongBlocks: false });
    expect(longItems).toHaveLength(3);
    expect(longItems[0].codeSlice).toBeUndefined();

    const cardItems = buildShareFlowItems(tree, { splitLongBlocks: true });
    expect(cardItems).toHaveLength(5); // 18 + 18 + 4 + 1 mermaid + 1 plantuml
    expect(cardItems[0].codeSlice).toMatchObject({ startLine: 1, continued: false });
    expect(cardItems[1].codeSlice).toMatchObject({ startLine: 19, continued: true });
    expect(cardItems[2].codeSlice).toMatchObject({ startLine: 37, continued: true });
    expect(cardItems[3].block.id).toBe(mermaid.id);
    expect(cardItems[3].codeSlice).toBeUndefined();
    expect(cardItems[4].block.id).toBe(plantuml.id);
    expect(cardItems[4].codeSlice).toBeUndefined();
  });

  it("splits long plain-text paragraphs at sentence boundaries preserving marks, skipping mentions", () => {
    const sentenceA = "第一句讲述背景信息，".repeat(18) + "到此结束。";
    const sentenceB = "第二句补充关键结论，".repeat(18) + "完结！";
    const marked: InlineContent = [
      { text: sentenceA, marks: { bold: true } },
      { text: sentenceB, marks: { italic: true } },
    ];
    const longPara = makeBlock({ kind: "text", content: marked });
    const withMention = makeBlock({
      kind: "text",
      content: [
        { text: "A".repeat(280) },
        { text: "\u2063", mention: { kind: "date", date: "2026-12-03" } },
      ],
    });

    const items = buildShareFlowItems(makeTree(longPara, withMention), { splitLongBlocks: true });
    expect(items.length).toBeGreaterThanOrEqual(3);
    const paraSlices = items.filter((item) => item.block.id === longPara.id);
    expect(paraSlices.length).toBeGreaterThanOrEqual(2);
    expect(paraSlices[0].textSlice?.[0].marks?.bold).toBe(true);
    expect(paraSlices.at(-1)?.textSlice?.at(-1)?.marks?.italic).toBe(true);

    const mentionSlices = items.filter((item) => item.block.id === withMention.id);
    expect(mentionSlices).toHaveLength(1);
  });

  it("packs pages with budgets and pulls trailing orphan headings onto the next page", () => {
    expect(packItemsIntoPages([], 400, 500)).toEqual([[]]);

    const items = [
      { height: 220, isHeading: false },
      { height: 60, isHeading: true },
      { height: 180, isHeading: false },
      { height: 200, isHeading: false },
    ];
    // Budget 300: 220 + 10 + 60 = 290 fits, + 10 + 180 = 480 overflows -> heading (index 1) moves to page 2!
    const pages = packItemsIntoPages(items, 300, 450, 10);
    expect(pages).toEqual([[0], [1, 2], [3]]);

    // Oversized single item stays intact without infinite loop.
    expect(packItemsIntoPages([{ height: 900, isHeading: false }, { height: 50, isHeading: false }], 400, 400, 10))
      .toEqual([[0], [1]]);
  });

  it("generates sanitized filenames for single PNG, multi-page PNGs, and ZIP archives", () => {
    expect(shareImageFilename("周报:复盘/2026", "mobile-long")).toBe("周报-复盘-2026.png");
    expect(shareImageFilename("笔记", "xhs-cards", { pageIndex: 0, totalPages: 3 })).toBe("01-笔记.png");
    expect(shareImageFilename("笔记", "xhs-cards", { pageIndex: 2, totalPages: 3 })).toBe("03-笔记.png");
    expect(shareImageFilename("笔记", "xhs-cards", { archive: true })).toBe("笔记-小红书组图.zip");
    expect(shareImageFilename("笔记", "desktop-long", { archive: true })).toBe("笔记-长图.zip");
  });

  it("auto-converts wide headered tables to row cards and keeps compact or merged tables intact", () => {
    let tid = 0;
    const tIds = (kind: "column" | "row") => `${kind}_${++tid}`;
    const compact = tableFromCells(
      [
        [[{ text: "项" }], [{ text: "值" }], [{ text: "备注" }]],
        [[{ text: "A" }], [{ text: "1.00" }], [{ text: "正常" }]],
      ],
      tIds,
      { headerRow: true },
    );
    const wide = tableFromCells(
      [
        [
          [{ text: "模型 / 策略" }],
          [{ text: "实际思考强度" }],
          [{ text: "PAI" }],
          [{ text: "R（成对可靠性）" }],
          [{ text: "E（探索效率）" }],
          [{ text: "T（思考选择性）" }],
          [{ text: "通过率" }],
          [{ text: "无关文件误读率" }],
          [{ text: "常规 / 偏差均值思考" }],
          [{ text: "T_wake 唤醒对数" }],
        ],
        [
          [{ text: "oracle_prior_guided", marks: { code: true } }, { text: "（参考上界）" }],
          [{ text: "—" }],
          [{ text: "99.65" }],
          [{ text: "1.0000" }],
          [{ text: "0.9896" }],
          [{ text: "1.0000" }],
          [{ text: "24/24" }],
          [{ text: "7.3%" }],
          [{ text: "0.0 / 51.6 tok" }],
          [{ text: "10/10" }],
        ],
        [
          [{ text: "deepseek-flash" }],
          [{ text: "high（显式指定）" }],
          [{ text: "45.80" }],
          [{ text: "1.0000" }],
          [{ text: "0.2759" }],
          [{ text: "0.3482" }],
          [{ text: "24/24" }],
          [{ text: "55.6%" }],
          [{ text: "263.9 / 369.8 tok" }],
          [{ text: "5/10" }],
        ],
      ],
      tIds,
      { headerRow: true },
    );
    const wideWithProseAndSpan = tableFromCells(
      [
        [[{ text: "类型" }], [{ text: "R" }], [{ text: "E" }], [{ text: "诊断" }]],
        [[{ text: "老手" }], [{ text: "1.00" }], [{ text: "0.98" }], [{ text: "长期运行稳定且极少误读无关文件的表现说明文本" }]],
      ],
      tIds,
      { headerRow: true },
    );
    const wideMerged = {
      ...wide,
      spans: [{ row: Object.keys(wide.rows)[0], column: wide.columns[0].id, rows: 1, columns: 2 }],
    };

    const compactTree = makeTree(makeBlock({ kind: "table", table: compact }));
    expect(hasWideShareTable(compactTree, "mobile-long", true)).toBe(false);

    const mergedTree = makeTree(makeBlock({ kind: "table", table: wideMerged }));
    expect(hasWideShareTable(mergedTree, "mobile-long", true)).toBe(false);

    const paiTree = makeTree(makeBlock({ kind: "table", table: wide }));
    expect(hasWideShareTable(paiTree, "mobile-long", true)).toBe(true);
    expect(hasWideShareTable(paiTree, "desktop-long", true)).toBe(true);

    const cardItems = buildShareFlowItems(paiTree, {
      splitLongBlocks: false,
      availableWidth: shareCardContentWidth("mobile-long", true),
      tableLayout: "auto",
    });
    expect(cardItems).toHaveLength(2);
    expect(cardItems[0].tableRowCard?.col0Label).toBe("模型 / 策略");
    expect(cardItems[0].tableRowCard?.fields).toHaveLength(9);
    expect(cardItems[0].tableRowCard?.fields[0]).toMatchObject({ label: "实际思考强度", wide: false });
    expect(cardItems[0].tableRowCard?.isFirst).toBe(true);
    expect(cardItems[1].tableRowCard?.isLast).toBe(true);

    const tableModeItems = buildShareFlowItems(paiTree, {
      splitLongBlocks: false,
      availableWidth: shareCardContentWidth("mobile-long", true),
      tableLayout: "table",
    });
    expect(tableModeItems).toHaveLength(1);
    expect(tableModeItems[0].tableSlice?.compact).toBe(true);
    const pctSum = tableModeItems[0].tableSlice!.columnWidthsPct.reduce((a, b) => a + b, 0);
    expect(pctSum).toBeGreaterThan(99);
    expect(pctSum).toBeLessThan(101);
    expect(tableModeItems[0].tableSlice!.columnWidthsPct[0]).toBeGreaterThan(tableModeItems[0].tableSlice!.columnWidthsPct[2]!);

    // Prose-heavy wide table marks long diagnostic text `wide: true`.
    const proseTree = makeTree(makeBlock({ kind: "table", table: wideWithProseAndSpan }));
    const proseCards = buildShareFlowItems(proseTree, {
      splitLongBlocks: false,
      availableWidth: 220,
      tableLayout: "auto",
    });
    expect(proseCards[0].tableRowCard?.fields[2].wide).toBe(true);

    // Tall table slices across chunks in `xhs-cards` horizontal mode while repeating header.
    const tallRows: InlineContent[][] = [
      [[{ text: "名次" }], [{ text: "指标" }]],
      ...Array.from({ length: 10 }, (_, r) => [[{ text: `#${r + 1}` }], [{ text: `${90 - r}` }]]),
    ];
    const tall = tableFromCells(tallRows, tIds, { headerRow: true });
    const sliced = buildShareFlowItems(makeTree(makeBlock({ kind: "table", table: tall })), {
      splitLongBlocks: true,
      availableWidth: shareCardContentWidth("xhs-cards", true),
      tableLayout: "table",
    });
    expect(sliced).toHaveLength(2);
    expect(sliced[0].tableSlice?.rowIndices).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(sliced[1].tableSlice?.rowIndices).toEqual([0, 7, 8, 9, 10]);
    expect(sliced[1].tableSlice?.repeatHeader).toBe(true);
  });
});
