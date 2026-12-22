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
import { formatSelectionAsJsonCode } from "./json-commands";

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
