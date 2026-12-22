import { describe, expect, it } from "vitest";
import { applyPageOp, invertPageOp, pageStateFromRecords } from "../../collaboration/ot/page";
import { diffRichText } from "../../collaboration/ot/text";
import type { PageOp } from "../../collaboration/ot/types";
import { createBlock, orderedBlocks } from "../../core/block-tree";
import { linkifyContent } from "../../core/autolink";
import { inlineFromText, inlinePlainText, MENTION_CHAR } from "../../core/inline-content";
import { storedRuns } from "../../core/stored-runs";
import type { BlockTree, InlineContent, NotePage } from "../../core/types";
import { blockRecordId } from "../../platform/record-ids";
import { storedBlock } from "../../platform/records";
import { composeTree, extractSinglePageOps } from "./composite";
import { applyEditorTransaction } from "./editor-commands";
import {
  canFormatBlocksAsJson,
  canFormatSelectionAsJson,
  formatBlocksAsJsonCode,
  formatSelectionAsJsonCode,
  formatSelectionRangesAsJsonCode,
} from "./json-commands";

const SAMPLE_HTML_AND_URL =
  '{"query":[],"body":{"title":"测试版本1","content":"<div>测试测试</div><div>测试测试</div><div><font color=\\"#ff3849\\">测试测试测试测试</font></div><div><b>测试测试</b></div><div><i>测试测试</i></div><div><u>测试测试</u></div>","version":"1.0.1","channel":1,"enabled":1,"force_update":0,"download_url":"https://evcharge.hainancce.com:8100/hncce_supervise_front/#/orgInfo/orgAccess?userId=a7dff3bc4b6b4753b51f221247cd94d6","id":1}}';

const SAMPLE_UNICODE_ZH =
  '{"msg":"\\u6d4b\\u8bd5\\u4e2d\\u6587","nested":{"arr":["\\u5c0f\\u9ed1\\u7b14\\u8bb0",1,true]}}';

function treeWith(blocks: ReturnType<typeof createBlock>[]): BlockTree {
  return { by_id: Object.fromEntries(blocks.map((block) => [block.id, block])) };
}

function makeIds(prefix = "new"): () => string {
  let n = 0;
  return () => `${prefix}_${++n}`;
}

function runSemanticAndUndo(tree: BlockTree, tx: NonNullable<ReturnType<typeof formatSelectionAsJsonCode>>) {
  const pageId = "page_1";
  const page: NotePage = {
    id: pageId,
    title: "JSON Test",
    icon: "",
    kind: "document",
    parent_id: null,
    block_tree: tree,
    created_at: "2026-01-01T00:00:00.000Z",
    created_by: "tester",
    updated_at: "2026-01-01T00:00:00.000Z",
    updated_by: "tester",
  };
  const composite = composeTree({ [pageId]: page }, page, () => false);
  const extracted = extractSinglePageOps(composite, tx);
  expect(extracted).not.toBeNull();

  const initialState = pageStateFromRecords(
    pageId,
    { id: pageId, title: page.title },
    Object.values(tree.by_id).map((block) => ({
      id: blockRecordId(pageId, block.id),
      value: { ...storedBlock(block), page: pageId },
    })),
  );
  const working = pageStateFromRecords(
    pageId,
    { id: pageId, title: page.title },
    Object.values(tree.by_id).map((block) => ({
      id: blockRecordId(pageId, block.id),
      value: { ...storedBlock(block), page: pageId },
    })),
  );

  const undoOps: PageOp[] = [];
  for (const input of extracted!.ops) {
    let op: PageOp;
    if (input.op) {
      op = input.op;
    } else if (input.textTarget) {
      const target = input.textTarget;
      const currentBlockId = Object.keys(tree.by_id).find((id) => target.field.includes(id))!;
      const existing = (working.blocks.get(currentBlockId)?.content ?? []) as ReturnType<typeof storedRuns>;
      op = {
        type: "text",
        field: target.field,
        ops: diffRichText(existing, target.content),
      };
    } else {
      throw new Error("unexpected semantic op");
    }
    const before = pageStateFromRecords(
      pageId,
      working.page,
      [...working.blocks.entries()].map(([id, value]) => ({ id: blockRecordId(pageId, id), value })),
    );
    const { applied } = applyPageOp(working, op);
    expect(applied).not.toBeNull();
    undoOps.unshift(...invertPageOp(before, applied!));
  }

  const afterSnapshot = new Map([...working.blocks.entries()].map(([id, value]) => [id, structuredClone(value)]));

  for (const rev of undoOps) {
    applyPageOp(working, rev);
  }
  expect(working.blocks.size).toBe(initialState.blocks.size);
  for (const [id, block] of initialState.blocks) {
    const restored = working.blocks.get(id);
    expect(restored?.kind).toBe(block.kind);
    expect(restored?.language).toBe(block.language);
    expect(restored?.content).toEqual(block.content);
  }

  return afterSnapshot;
}

describe("formatSelectionAsJsonCode", () => {
  it("converts whole paragraph (including autolinked URL runs) in place into a JSON code block", () => {
    const linkedContent = linkifyContent(inlineFromText(`  ${SAMPLE_HTML_AND_URL}  `));
    expect(linkedContent.some((run) => Boolean(run.marks?.link))).toBe(true);

    const block = createBlock("b1", "todo", { order: 1024, checked: true, content: linkedContent });
    const tree = treeWith([block]);
    const fullText = inlinePlainText(block.content);
    const tx = formatSelectionAsJsonCode(tree, "b1", 0, fullText.length, makeIds());
    expect(tx).not.toBeNull();

    const nextTree = applyEditorTransaction(tree, tx!);
    const ordered = orderedBlocks(nextTree, null);
    expect(ordered).toHaveLength(1);
    expect(ordered[0].id).toBe("b1");
    expect(ordered[0].kind).toBe("code");
    expect(ordered[0].language).toBe("json");
    expect(ordered[0].checked).toBeUndefined();
    expect(inlinePlainText(ordered[0].content)).toBe(JSON.stringify(JSON.parse(SAMPLE_HTML_AND_URL), null, 2));

    const otAfter = runSemanticAndUndo(tree, tx!);
    expect(otAfter.get("b1")?.kind).toBe("code");
    expect(otAfter.get("b1")?.language).toBe("json");
  });

  it("splits partial middle selection into prefix paragraph, JSON code block, and suffix paragraph", () => {
    const content: InlineContent = [
      { text: "响应体：\n", marks: { bold: true } },
      { text: SAMPLE_UNICODE_ZH },
      { text: "\n请核对", marks: { italic: true } },
    ];
    const block = createBlock("b1", "text", { order: 1024, content });
    const nextBlock = createBlock("b2", "text", { order: 2048, content: inlineFromText("next") });
    const tree = treeWith([block, nextBlock]);

    const fullText = inlinePlainText(content);
    const start = fullText.indexOf(SAMPLE_UNICODE_ZH);
    const end = start + SAMPLE_UNICODE_ZH.length;
    const tx = formatSelectionAsJsonCode(tree, "b1", start, end, makeIds("split"));
    expect(tx).not.toBeNull();

    const nextTree = applyEditorTransaction(tree, tx!);
    const ordered = orderedBlocks(nextTree, null);
    expect(ordered.map((b) => b.kind)).toEqual(["text", "code", "text", "text"]);
    expect(ordered[0].content).toEqual([{ text: "响应体：", marks: { bold: true } }]);
    expect(ordered[1].language).toBe("json");
    expect(inlinePlainText(ordered[1].content)).toContain('"msg": "测试中文"');
    expect(inlinePlainText(ordered[1].content)).toContain('"小黑笔记"');
    expect(ordered[2].content).toEqual([{ text: "请核对", marks: { italic: true } }]);
    expect(ordered[3].id).toBe("b2");
    expect(tx!.focus).toEqual({ id: ordered[1].id, offset: 0 });

    const otAfter = runSemanticAndUndo(tree, tx!);
    expect(otAfter.size).toBe(4);
  });

  it("handles prefix-only and suffix-only partial selections cleanly without blank blocks", () => {
    // JSON at start + trailing text
    const startBlock = createBlock("b1", "text", { order: 1024, content: inlineFromText(`${SAMPLE_UNICODE_ZH} 尾部说明`) });
    const startTree = treeWith([startBlock]);
    const txStart = formatSelectionAsJsonCode(startTree, "b1", 0, SAMPLE_UNICODE_ZH.length, makeIds("s"));
    expect(txStart).not.toBeNull();
    const afterStart = orderedBlocks(applyEditorTransaction(startTree, txStart!), null);
    expect(afterStart.map((b) => b.kind)).toEqual(["code", "text"]);
    expect(afterStart[0].id).toBe("b1");
    expect(inlinePlainText(afterStart[1].content)).toBe(" 尾部说明");
    runSemanticAndUndo(startTree, txStart!);

    // Prefix text + JSON at end
    const endBlock = createBlock("b1", "text", { order: 1024, content: inlineFromText(`前缀：${SAMPLE_UNICODE_ZH}`) });
    const endTree = treeWith([endBlock]);
    const txEnd = formatSelectionAsJsonCode(endTree, "b1", 3, 3 + SAMPLE_UNICODE_ZH.length, makeIds("e"));
    expect(txEnd).not.toBeNull();
    const afterEnd = orderedBlocks(applyEditorTransaction(endTree, txEnd!), null);
    expect(afterEnd.map((b) => b.kind)).toEqual(["text", "code"]);
    expect(inlinePlainText(afterEnd[0].content)).toBe("前缀：");
    expect(afterEnd[1].language).toBe("json");
    runSemanticAndUndo(endTree, txEnd!);
  });

  it("ignores code blocks, mentions inside selection, and invalid JSON", () => {
    const codeBlock = createBlock("c1", "code", { order: 1024, language: "json", content: inlineFromText('{"a":1}') });
    expect(formatSelectionAsJsonCode(treeWith([codeBlock]), "c1", 0, 7, makeIds())).toBeNull();

    const mentionBlock = createBlock("m1", "text", {
      order: 1024,
      content: [
        { text: '{"a":"' },
        { text: MENTION_CHAR, mention: { kind: "date", date: "2026-12-22" } },
        { text: '"}' },
      ],
    });
    const mLen = inlinePlainText(mentionBlock.content).length;
    expect(formatSelectionAsJsonCode(treeWith([mentionBlock]), "m1", 0, mLen, makeIds())).toBeNull();

    const plainBlock = createBlock("p1", "text", { order: 1024, content: inlineFromText("just text 123") });
    expect(formatSelectionAsJsonCode(treeWith([plainBlock]), "p1", 0, 13, makeIds())).toBeNull();
  });
});

describe("multi-paragraph JSON formatting", () => {
  const MULTILINE_LINES = [
    "{",
    '  "query": [],',
    '  "body": {',
    '    "title": "测试版本1",',
    '    "content": "<div>测试</div><font color=\\"#ff3849\\">高亮</font>",',
    '    "download_url": "https://example.invalid/app/#/org?userId=demo",',
    '    "id": 1',
    "  }",
    "}",
  ];

  it("merges contiguous multi-paragraph JSON (including blank middle line and autolink) with single-step OT undo", () => {
    const blocks = [
      ...MULTILINE_LINES.slice(0, 4).map((line, i) =>
        createBlock(`b${i}`, "text", { order: (i + 1) * 1024, content: linkifyContent(inlineFromText(line)) }),
      ),
      createBlock("b_blank", "text", { order: 4500, content: [] }),
      ...MULTILINE_LINES.slice(4).map((line, i) =>
        createBlock(`b${i + 4}`, "text", { order: (i + 5) * 1024, content: linkifyContent(inlineFromText(line)) }),
      ),
    ];
    const tree = treeWith(blocks);
    const ranges = blocks
      .filter((b) => inlinePlainText(b.content).length > 0)
      .map((b) => ({ blockId: b.id, start: 0, end: inlinePlainText(b.content).length }));

    expect(canFormatSelectionAsJson(tree, ranges)).toBe(true);
    const tx = formatSelectionRangesAsJsonCode(tree, ranges, makeIds("multi"));
    expect(tx).not.toBeNull();

    const nextTree = applyEditorTransaction(tree, tx!);
    const ordered = orderedBlocks(nextTree, null);
    expect(ordered).toHaveLength(1);
    expect(ordered[0].id).toBe("b0");
    expect(ordered[0].kind).toBe("code");
    expect(ordered[0].language).toBe("json");
    expect(inlinePlainText(ordered[0].content)).toBe(JSON.stringify(JSON.parse(MULTILINE_LINES.join("\n")), null, 2));

    const otAfter = runSemanticAndUndo(tree, tx!);
    expect(otAfter.size).toBe(1);
    expect(otAfter.get("b0")?.kind).toBe("code");
  });

  it("preserves prefix and suffix text across 2-block and 3+-block partial selections", () => {
    // 2-block selection with both prefix and suffix -> inserts new JSON code block in between.
    const twoBlocks = [
      createBlock("a1", "text", { order: 1024, content: [{ text: "前置：", marks: { bold: true } }, { text: '{"msg":' }] }),
      createBlock("a2", "text", { order: 2048, content: [{ text: '"\\u6d4b\\u8bd5"}' }, { text: " 后置", marks: { italic: true } }] }),
    ];
    const twoTree = treeWith(twoBlocks);
    const twoRanges = [
      { blockId: "a1", start: 3, end: inlinePlainText(twoBlocks[0].content).length },
      { blockId: "a2", start: 0, end: '"\\u6d4b\\u8bd5"}'.length },
    ];
    const txTwo = formatSelectionRangesAsJsonCode(twoTree, twoRanges, makeIds("two"));
    expect(txTwo).not.toBeNull();
    const afterTwo = orderedBlocks(applyEditorTransaction(twoTree, txTwo!), null);
    expect(afterTwo.map((b) => b.kind)).toEqual(["text", "code", "text"]);
    expect(afterTwo[0].content).toEqual([{ text: "前置：", marks: { bold: true } }]);
    expect(inlinePlainText(afterTwo[1].content)).toContain('"msg": "测试"');
    expect(afterTwo[2].content).toEqual([{ text: " 后置", marks: { italic: true } }]);
    runSemanticAndUndo(twoTree, txTwo!);

    // 3-block selection with both prefix and suffix -> reuses middle block in place.
    const threeBlocks = [
      createBlock("c1", "text", { order: 1024, content: inlineFromText("入参：{") }),
      createBlock("c2", "text", { order: 2048, content: inlineFromText('  "ok": true') }),
      createBlock("c3", "text", { order: 3072, content: inlineFromText("} 完成") }),
    ];
    const threeTree = treeWith(threeBlocks);
    const threeRanges = [
      { blockId: "c1", start: 3, end: 4 },
      { blockId: "c2", start: 0, end: inlinePlainText(threeBlocks[1].content).length },
      { blockId: "c3", start: 0, end: 1 },
    ];
    const txThree = formatSelectionRangesAsJsonCode(threeTree, threeRanges, makeIds("three"));
    expect(txThree).not.toBeNull();
    const afterThree = orderedBlocks(applyEditorTransaction(threeTree, txThree!), null);
    expect(afterThree.map((b) => [b.id, b.kind])).toEqual([["c1", "text"], ["c2", "code"], ["c3", "text"]]);
    expect(inlinePlainText(afterThree[0].content)).toBe("入参：");
    expect(inlinePlainText(afterThree[1].content)).toBe('{\n  "ok": true\n}');
    expect(inlinePlainText(afterThree[2].content)).toBe(" 完成");
    runSemanticAndUndo(threeTree, txThree!);

    // Prefix-only and suffix-only multi-block cases.
    const prefixOnly = [
      createBlock("p1", "text", { order: 1024, content: inlineFromText("前缀 {") }),
      createBlock("p2", "text", { order: 2048, content: inlineFromText('"k": 1') }),
      createBlock("p3", "text", { order: 3072, content: inlineFromText("}") }),
    ];
    const txPrefix = formatSelectionRangesAsJsonCode(treeWith(prefixOnly), [
      { blockId: "p1", start: 3, end: 4 },
      { blockId: "p3", start: 0, end: 1 },
    ], makeIds("pre"));
    expect(txPrefix).not.toBeNull();
    const afterPrefix = orderedBlocks(applyEditorTransaction(treeWith(prefixOnly), txPrefix!), null);
    expect(afterPrefix.map((b) => [b.id, b.kind])).toEqual([["p1", "text"], ["p2", "code"]]);
    runSemanticAndUndo(treeWith(prefixOnly), txPrefix!);

    const suffixOnly = [
      createBlock("s1", "text", { order: 1024, content: inlineFromText("{") }),
      createBlock("s2", "text", { order: 2048, content: inlineFromText('"k": 2') }),
      createBlock("s3", "text", { order: 3072, content: inlineFromText("} 尾注") }),
    ];
    const txSuffix = formatSelectionRangesAsJsonCode(treeWith(suffixOnly), [
      { blockId: "s1", start: 0, end: 1 },
      { blockId: "s3", start: 0, end: 1 },
    ], makeIds("suf"));
    expect(txSuffix).not.toBeNull();
    const afterSuffix = orderedBlocks(applyEditorTransaction(treeWith(suffixOnly), txSuffix!), null);
    expect(afterSuffix.map((b) => [b.id, b.kind])).toEqual([["s1", "code"], ["s3", "text"]]);
    expect(inlinePlainText(afterSuffix[1].content)).toBe(" 尾注");
    runSemanticAndUndo(treeWith(suffixOnly), txSuffix!);
  });

  it("formats contiguous selected blocks via BlockMenu helpers and rejects invalid boundaries", () => {
    const blocks = [
      createBlock("m1", "text", { order: 1024, content: inlineFromText("{") }),
      createBlock("m2", "text", { order: 2048, content: inlineFromText('"a": [1, 2]') }),
      createBlock("m3", "text", { order: 3072, content: inlineFromText("}") }),
      createBlock("m4", "text", { order: 4096, content: inlineFromText("after") }),
    ];
    const tree = treeWith(blocks);
    expect(canFormatBlocksAsJson(tree, ["m1", "m2", "m3"])).toBe(true);
    expect(canFormatBlocksAsJson(tree, ["m1", "m3"])).toBe(false);
    expect(canFormatBlocksAsJson(tree, ["m1", "m2", "m3", "m4"])).toBe(false);

    const tx = formatBlocksAsJsonCode(tree, ["m1", "m2", "m3"], makeIds("blk"));
    expect(tx).not.toBeNull();
    const ordered = orderedBlocks(applyEditorTransaction(tree, tx!), null);
    expect(ordered.map((b) => [b.id, b.kind])).toEqual([["m1", "code"], ["m4", "text"]]);
    runSemanticAndUndo(tree, tx!);

    // Rejects blocks with children or mismatched parents or code blocks inside span.
    const nestedTree = treeWith([
      createBlock("n1", "bullet", { order: 1024, content: inlineFromText("{") }),
      createBlock("n_child", "text", { parent_id: "n1", order: 1024, content: inlineFromText("child") }),
      createBlock("n2", "bullet", { order: 2048, content: inlineFromText("}") }),
    ]);
    expect(canFormatBlocksAsJson(nestedTree, ["n1", "n2"])).toBe(false);
    expect(formatSelectionRangesAsJsonCode(nestedTree, [
      { blockId: "n1", start: 0, end: 1 },
      { blockId: "n2", start: 0, end: 1 },
    ], makeIds())).toBeNull();

    // Rejects single whole-block conversion when that block owns child blocks.
    const parentSingleTree = treeWith([
      createBlock("ps1", "bullet", { order: 1024, content: inlineFromText('{"a":1}') }),
      createBlock("ps_child", "text", { parent_id: "ps1", order: 1024, content: inlineFromText("keep me") }),
    ]);
    expect(formatSelectionAsJsonCode(parentSingleTree, "ps1", 0, 7, makeIds())).toBeNull();

    // Rejects span containing a mention or code block in the middle.
    const withCodeMid = treeWith([
      createBlock("k1", "text", { order: 1024, content: inlineFromText("{") }),
      createBlock("k2", "code", { order: 2048, language: "json", content: inlineFromText('"a": 1') }),
      createBlock("k3", "text", { order: 3072, content: inlineFromText("}") }),
    ]);
    expect(canFormatBlocksAsJson(withCodeMid, ["k1", "k2", "k3"])).toBe(false);

    const withMentionMid = treeWith([
      createBlock("u1", "text", { order: 1024, content: inlineFromText('{"a":"') }),
      createBlock("u2", "text", { order: 2048, content: [{ text: MENTION_CHAR, mention: { kind: "date", date: "2026-12-22" } }] }),
      createBlock("u3", "text", { order: 3072, content: inlineFromText('"}') }),
    ]);
    expect(canFormatBlocksAsJson(withMentionMid, ["u1", "u2", "u3"])).toBe(false);
  });
});
