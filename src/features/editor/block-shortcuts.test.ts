import { describe, expect, it } from "vitest";
import { createBlock, pageLine } from "../../core/block-tree";
import { MENTION_CHAR } from "../../core/inline-content";
import type { BlockKind, BlockTree } from "../../core/types";
import { isEnterBlockShortcut, markdownShortcut } from "./adapters";
import { blockKeyHint, blockKindForKey } from "./block-registry";
import { isConvertibleParagraph, toggleBlockKind } from "./editor-commands";
import { mentionItems } from "./mentions";
import { slashCommands } from "./SlashMenu";

const EXPECTED_MAPPING: Array<[string, BlockKind, string, string]> = [
  ["0", "text", "º", ")"],
  ["1", "heading1", "¡", "!"],
  ["2", "heading2", "™", "@"],
  ["3", "heading3", "£", "#"],
  ["4", "todo", "¢", "$"],
  ["5", "bullet", "∞", "%"],
  ["6", "numbered", "§", "^"],
  ["7", "quote", "¶", "&"],
  ["8", "code", "•", "*"],
];

describe("blockKindForKey", () => {
  it("matches all Notion ⌘⌥0–8 shortcuts on macOS even when Option rewrites event.key", () => {
    for (const [digit, expected, optKey] of EXPECTED_MAPPING) {
      expect(
        blockKindForKey({
          key: optKey,
          code: `Digit${digit}`,
          metaKey: true,
          altKey: true,
          ctrlKey: false,
          shiftKey: false,
        }),
      ).toBe(expected);
    }
  });

  it("matches all Ctrl+Shift+0–8 shortcuts on Windows/Linux even when Shift rewrites event.key", () => {
    for (const [digit, expected, , shiftKey] of EXPECTED_MAPPING) {
      expect(
        blockKindForKey({
          key: shiftKey,
          code: `Digit${digit}`,
          metaKey: false,
          altKey: false,
          ctrlKey: true,
          shiftKey: true,
        }),
      ).toBe(expected);
    }
  });

  it("falls back to event.key digit when code is omitted", () => {
    expect(
      blockKindForKey({
        key: "4",
        metaKey: true,
        altKey: true,
        ctrlKey: false,
        shiftKey: false,
      }),
    ).toBe("todo");
    expect(
      blockKindForKey({
        key: "6",
        metaKey: false,
        altKey: false,
        ctrlKey: true,
        shiftKey: true,
      }),
    ).toBe("numbered");
  });

  it("rejects non-matching modifier combinations or unmapped digits", () => {
    // ⌘1 (no Option)
    expect(blockKindForKey({ key: "1", code: "Digit1", metaKey: true, altKey: false, ctrlKey: false, shiftKey: false })).toBeNull();
    // ⌘⇧4
    expect(blockKindForKey({ key: "4", code: "Digit4", metaKey: true, altKey: false, ctrlKey: false, shiftKey: true })).toBeNull();
    // ⌘⌥9 (unmapped)
    expect(blockKindForKey({ key: "9", code: "Digit9", metaKey: true, altKey: true, ctrlKey: false, shiftKey: false })).toBeNull();
    // Ctrl+Alt+1
    expect(blockKindForKey({ key: "1", code: "Digit1", metaKey: false, altKey: true, ctrlKey: true, shiftKey: false })).toBeNull();
    // Plain digit
    expect(blockKindForKey({ key: "1", code: "Digit1", metaKey: false, altKey: false, ctrlKey: false, shiftKey: false })).toBeNull();
    // ⌘⌥ with extra Shift
    expect(blockKindForKey({ key: "1", code: "Digit1", metaKey: true, altKey: true, ctrlKey: false, shiftKey: true })).toBeNull();
    // Numpad code should not match when code is present
    expect(blockKindForKey({ key: "1", code: "Numpad1", metaKey: true, altKey: true, ctrlKey: false, shiftKey: false })).toBeNull();
  });
});

describe("blockKeyHint", () => {
  it("returns ⌘⌥0–8 for mapped kinds and undefined for unmapped kinds", () => {
    for (const [digit, kind] of EXPECTED_MAPPING) {
      expect(blockKeyHint(kind)).toBe(`⌘⌥${digit}`);
    }
    expect(blockKeyHint("heading4")).toBeUndefined();
    expect(blockKeyHint("heading5")).toBeUndefined();
    expect(blockKeyHint("callout")).toBeUndefined();
    expect(blockKeyHint("divider")).toBeUndefined();
  });
});

describe("isConvertibleParagraph & toggleBlockKind", () => {
  it("identifies convertible text-bearing paragraphs and excludes special blocks", () => {
    expect(isConvertibleParagraph(undefined)).toBe(false);
    expect(isConvertibleParagraph(createBlock("t1", "text", { content: [{ text: "hello" }] }))).toBe(true);
    expect(isConvertibleParagraph(createBlock("h1", "heading1", { content: [{ text: "title" }] }))).toBe(true);
    expect(isConvertibleParagraph(createBlock("c1", "code", { content: [{ text: "x = 1" }] }))).toBe(true);
    expect(isConvertibleParagraph(createBlock("p1", "page"))).toBe(false);
    expect(isConvertibleParagraph(createBlock("tb1", "table"))).toBe(false);
    expect(isConvertibleParagraph(createBlock("e1", "embed"))).toBe(false);
    expect(isConvertibleParagraph(createBlock("f1", "file"))).toBe(false);
    expect(isConvertibleParagraph(createBlock("eq1", "equation"))).toBe(false);
    expect(isConvertibleParagraph(createBlock("d1", "divider"))).toBe(false);
    expect(isConvertibleParagraph(pageLine("pl1", "child-page"))).toBe(false);
    expect(
      isConvertibleParagraph(
        createBlock("img1", "text", {
          content: [{
            text: MENTION_CHAR,
            mention: { kind: "image", file: { path: "files/u1/a.png", owner: "u1", name: "a.png", type: "image/png", size: 10 } },
          }],
        }),
      ),
    ).toBe(false);
  });

  it("converts a single block and manages todo checked state", () => {
    const tree: BlockTree = {
      by_id: {
        b1: createBlock("b1", "text", { content: [{ text: "item" }] }),
      },
    };
    const toH1 = toggleBlockKind(tree, ["b1"], "heading1");
    expect(toH1).not.toBeNull();
    expect(toH1!.mutations).toHaveLength(1);
    expect((toH1!.mutations[0] as { action: "put"; block: ReturnType<typeof createBlock> }).block.kind).toBe("heading1");

    const toTodo = toggleBlockKind(tree, ["b1"], "todo");
    expect(toTodo).not.toBeNull();
    const todoBlock = (toTodo!.mutations[0] as { action: "put"; block: ReturnType<typeof createBlock> }).block;
    expect(todoBlock.kind).toBe("todo");
    expect(todoBlock.checked).toBe(false);

    const todoTree: BlockTree = { by_id: { b1: { ...todoBlock, checked: true } } };
    const backToText = toggleBlockKind(todoTree, ["b1"], "text");
    expect(backToText).not.toBeNull();
    const textBlock = (backToText!.mutations[0] as { action: "put"; block: ReturnType<typeof createBlock> }).block;
    expect(textBlock.kind).toBe("text");
    expect(textBlock.checked).toBeUndefined();
  });

  it("toggles back to text when pressing the same shortcut on a matching block", () => {
    const tree: BlockTree = {
      by_id: {
        b1: createBlock("b1", "todo", { content: [{ text: "done" }], checked: true }),
      },
    };
    const toggled = toggleBlockKind(tree, ["b1"], "todo");
    expect(toggled).not.toBeNull();
    const resultBlock = (toggled!.mutations[0] as { action: "put"; block: ReturnType<typeof createBlock> }).block;
    expect(resultBlock.kind).toBe("text");
    expect(resultBlock.checked).toBeUndefined();
  });

  it("returns null when converting a text block to text (no-op)", () => {
    const tree: BlockTree = {
      by_id: {
        b1: createBlock("b1", "text", { content: [{ text: "plain" }] }),
      },
    };
    expect(toggleBlockKind(tree, ["b1"], "text")).toBeNull();
  });

  it("converts mixed multi-block selections without altering already-matching todo checked state", () => {
    const tree: BlockTree = {
      by_id: {
        b1: createBlock("b1", "text", { content: [{ text: "first" }] }),
        b2: createBlock("b2", "todo", { content: [{ text: "second" }], checked: true }),
        b3: createBlock("b3", "divider"),
      },
    };
    const tx = toggleBlockKind(tree, ["b1", "b2", "b3", "b1"], "todo");
    expect(tx).not.toBeNull();
    // Only b1 needs mutation; b2 is already todo and b3 is non-convertible divider; duplicate b1 is deduplicated.
    expect(tx!.mutations).toHaveLength(1);
    const put = tx!.mutations[0] as { action: "put"; block: ReturnType<typeof createBlock> };
    expect(put.block.id).toBe("b1");
    expect(put.block.kind).toBe("todo");
    expect(put.block.checked).toBe(false);
    expect(tx!.semantic).toEqual([{ type: "set_block_fields", blockId: "b1", patch: { kind: "todo", checked: false } }]);
  });

  it("toggles multi-block selection back to text when all convertible blocks match target kind", () => {
    const tree: BlockTree = {
      by_id: {
        b1: createBlock("b1", "numbered", { content: [{ text: "one" }] }),
        b2: createBlock("b2", "numbered", { content: [{ text: "two" }] }),
        b3: createBlock("b3", "divider"),
      },
    };
    const tx = toggleBlockKind(tree, ["b1", "b2", "b3"], "numbered");
    expect(tx).not.toBeNull();
    expect(tx!.mutations).toHaveLength(2);
    for (const mutation of tx!.mutations) {
      expect((mutation as { action: "put"; block: ReturnType<typeof createBlock> }).block.kind).toBe("text");
    }
  });

  it("returns null when no target blocks are convertible", () => {
    const tree: BlockTree = {
      by_id: {
        d1: createBlock("d1", "divider"),
        t1: createBlock("t1", "table"),
      },
    };
    expect(toggleBlockKind(tree, ["d1", "t1"], "heading1")).toBeNull();
  });
});

describe("Chinese IME block shortcuts, slash aliases, and date mentions", () => {
  it("recognizes Chinese/fullwidth Markdown block shortcuts", () => {
    expect(markdownShortcut("＃")).toEqual({ kind: "heading1" });
    expect(markdownShortcut("＃＃＃")).toEqual({ kind: "heading3" });
    expect(markdownShortcut("···")).toEqual({ kind: "code" });
    expect(markdownShortcut("｀｀｀")).toEqual({ kind: "code" });
    expect(markdownShortcut("···python")).toEqual({ kind: "code", language: "python" });
    expect(markdownShortcut("｀｀｀ts")).toEqual({ kind: "code", language: "typescript" });
    expect(isEnterBlockShortcut("···")).toBe(true);
    expect(isEnterBlockShortcut("···python")).toBe(true);
    expect(isEnterBlockShortcut("¥¥")).toBe(true);
    expect(isEnterBlockShortcut("￥￥")).toBe(true);
    expect(markdownShortcut("¥¥")).toEqual({ kind: "equation" });
    expect(markdownShortcut("￥￥")).toEqual({ kind: "equation" });
    expect(markdownShortcut("》")).toEqual({ kind: "quote" });
    expect(markdownShortcut("＞")).toEqual({ kind: "quote" });
    expect(markdownShortcut("“")).toEqual({ kind: "quote" });
    expect(markdownShortcut("“”")).toEqual({ kind: "quote" });
    expect(markdownShortcut("｜")).toEqual({ kind: "quote" });
    expect(markdownShortcut("－")).toEqual({ kind: "bullet" });
    expect(markdownShortcut("＊")).toEqual({ kind: "bullet" });
    expect(markdownShortcut("＋")).toEqual({ kind: "bullet" });
    expect(markdownShortcut("1、")).toEqual({ kind: "numbered" });
    expect(markdownShortcut("1。")).toEqual({ kind: "numbered" });
    expect(markdownShortcut("1）")).toEqual({ kind: "numbered" });
    expect(markdownShortcut("１、")).toEqual({ kind: "numbered" });
    expect(markdownShortcut("【】")).toEqual({ kind: "todo", checked: false });
    expect(markdownShortcut("【 】")).toEqual({ kind: "todo", checked: false });
    expect(markdownShortcut("- 【 】")).toEqual({ kind: "todo", checked: false });
    expect(markdownShortcut("【x】")).toEqual({ kind: "todo", checked: true });
    expect(markdownShortcut("［］")).toEqual({ kind: "todo", checked: false });
    expect(markdownShortcut("－－－")).toEqual({ kind: "divider" });
    expect(markdownShortcut("＊＊＊")).toEqual({ kind: "divider" });
    expect(markdownShortcut("＿＿＿")).toEqual({ kind: "divider" });
    expect(markdownShortcut("————")).toEqual({ kind: "divider" });
    // Standard two-character Chinese dash must not trigger a divider.
    expect(markdownShortcut("——")).toBeNull();
  });

  it("matches Chinese aliases in slashCommands and Chinese date names in mentionItems", () => {
    expect(slashCommands("表格")[0]?.id).toBe("table");
    expect(slashCommands("、待办")[0]?.id).toBe("todo");
    expect(slashCommands("／高亮")[0]?.id).toBe("callout");
    expect(slashCommands("看板")[0]?.id).toBe("board-view");

    const now = new Date(2026, 11, 8);
    expect(mentionItems("今天", "@", {}, "p1", now).some((item) => item.kind === "date" && item.label === "Today")).toBe(true);
    expect(mentionItems("明天", "@", {}, "p1", now).some((item) => item.kind === "date" && item.label === "Tomorrow")).toBe(true);
    expect(mentionItems("昨天", "@", {}, "p1", now).some((item) => item.kind === "date" && item.label === "Yesterday")).toBe(true);
  });

  it("includes code, diagrams, headings, lists, quote, divider, text, and date in slashCommands", () => {
    expect(slashCommands("/code")[0]?.id).toBe("code");
    expect(slashCommands("/snippet")[0]?.id).toBe("code");
    expect(slashCommands("/代码片段")[0]?.id).toBe("code");
    expect(slashCommands("/mermaid")[0]).toMatchObject({ id: "mermaid", kind: "code", language: "mermaid" });
    expect(slashCommands("/plantuml")[0]).toMatchObject({ id: "plantuml", kind: "code", language: "plantuml" });
    expect(slashCommands("/流程图").map((c) => c.id)).toEqual(["mermaid", "plantuml"]);

    expect(slashCommands("/h1")[0]?.id).toBe("heading1");
    expect(slashCommands("/h2")[0]?.id).toBe("heading2");
    expect(slashCommands("/h3")[0]?.id).toBe("heading3");
    expect(slashCommands("/h4")[0]?.id).toBe("heading4");
    expect(slashCommands("/h5")[0]?.id).toBe("heading5");
    expect(slashCommands("/heading").slice(0, 5).map((c) => c.id)).toEqual([
      "heading1", "heading2", "heading3", "heading4", "heading5",
    ]);
    expect(slashCommands("/标题").slice(0, 5).map((c) => c.id)).toEqual([
      "heading1", "heading2", "heading3", "heading4", "heading5",
    ]);

    expect(slashCommands("/ul")[0]?.id).toBe("bullet");
    expect(slashCommands("/无序列表")[0]?.id).toBe("bullet");
    expect(slashCommands("/ol")[0]?.id).toBe("numbered");
    expect(slashCommands("/有序列表")[0]?.id).toBe("numbered");
    expect(slashCommands("/list")[0]?.id).toBe("bullet");

    expect(slashCommands("/quote")[0]?.id).toBe("quote");
    expect(slashCommands("/引用")[0]?.id).toBe("quote");
    expect(slashCommands("/hr")[0]?.id).toBe("divider");
    expect(slashCommands("/分割线")[0]?.id).toBe("divider");
    expect(slashCommands("/text")[0]?.id).toBe("text");
    expect(slashCommands("/正文")[0]?.id).toBe("text");

    expect(slashCommands("/date")[0]).toMatchObject({ id: "date", action: "date" });
    expect(slashCommands("/今天")[0]).toMatchObject({ id: "date", action: "date" });
    expect(slashCommands("/to")[0]?.id).toBe("todo");
    expect(slashCommands("/table")[0]?.id).toBe("table");
  });
});
