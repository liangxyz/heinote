import { createBlock, orderedBlocks } from "../../core/block-tree";
import {
  inlineFromText,
  inlinePlainText,
  normalizeInlineContent,
  sliceInlineContent,
  splitInlineContent,
} from "../../core/inline-content";
import { tryFormatJson } from "../../core/json-format";
import type { Block, BlockMutation, BlockTree, InlineContent } from "../../core/types";
import { ordersBetween, type EditorSemanticOp, type EditorTransaction } from "./editor-commands";

function hasMeaningfulContent(runs: InlineContent): boolean {
  return runs.some((run) => Boolean(run.mention) || Boolean(run.text.trim()));
}

/** Strips trailing soft line breaks adjacent to a split boundary without losing
 *  any non-newline characters or inline marks. */
function trimTrailingNewlines(runs: InlineContent): InlineContent {
  if (!runs.length) return runs;
  const next = runs.map((run) => ({ ...run }));
  while (next.length) {
    const last = next[next.length - 1];
    if (last.mention) break;
    const stripped = last.text.replace(/\n+$/, "");
    if (stripped) {
      last.text = stripped;
      break;
    }
    next.pop();
  }
  return normalizeInlineContent(next);
}

/** Strips leading soft line breaks adjacent to a split boundary without losing
 *  any non-newline characters or inline marks. */
function trimLeadingNewlines(runs: InlineContent): InlineContent {
  if (!runs.length) return runs;
  const next = runs.map((run) => ({ ...run }));
  while (next.length) {
    const first = next[0];
    if (first.mention) break;
    const stripped = first.text.replace(/^\n+/, "");
    if (stripped) {
      first.text = stripped;
      break;
    }
    next.shift();
  }
  return normalizeInlineContent(next);
}

/** Formats a valid JSON object/array selected inside a non-code block into a
 *  syntax-highlighted JSON code block, with full collaborative semantic ops so
 *  the change is single-step undoable/redoable.
 *
 *  - Whole-paragraph selection (ignoring surrounding whitespace): converts the
 *    block in place to `kind: "code", language: "json"`.
 *  - Partial selection: keeps preceding text in the original block (when
 *    present), inserts the formatted JSON code block, and appends a trailing
 *    paragraph for any remaining text after the selection. */
export function formatSelectionAsJsonCode(
  tree: BlockTree,
  blockId: string,
  start: number,
  end: number,
  idFactory: () => string,
): EditorTransaction | null {
  const block = tree.by_id[blockId];
  if (!block || block.kind === "code") return null;

  const fullText = inlinePlainText(block.content);
  const from = Math.max(0, Math.min(start, end));
  const to = Math.min(fullText.length, Math.max(start, end));
  if (to <= from) return null;

  const selectedRuns = sliceInlineContent(block.content, from, to);
  if (selectedRuns.some((run) => Boolean(run.mention))) return null;

  const formatted = tryFormatJson(inlinePlainText(selectedRuns));
  if (formatted === null) return null;

  const codeContent = inlineFromText(formatted);
  const [rawBefore, rest] = splitInlineContent(block.content, from);
  const [, rawAfter] = splitInlineContent(rest, to - from);
  const beforeHasContent = hasMeaningfulContent(rawBefore);
  const afterHasContent = hasMeaningfulContent(rawAfter);

  const siblings = orderedBlocks(tree, block.parent_id);
  const nextSibling = siblings[siblings.findIndex((item) => item.id === block.id) + 1];

  // Whole paragraph (or JSON starts the paragraph with optional trailing text):
  // turn the existing block itself into the JSON code block to avoid leaving
  // an empty placeholder paragraph above it.
  if (!beforeHasContent) {
    const converted: Block = {
      ...block,
      kind: "code",
      language: "json",
      checked: undefined,
      content: codeContent,
    };
    const mutations: BlockMutation[] = [{ action: "put", block: converted }];
    const semantic: EditorSemanticOp[] = [
      { type: "text", blockId: block.id, content: codeContent },
      { type: "set_block_fields", blockId: block.id, patch: { kind: "code", language: "json", checked: null } },
    ];
    if (afterHasContent) {
      const afterRuns = trimLeadingNewlines(rawAfter);
      const afterId = idFactory();
      const [afterOrder] = ordersBetween(block.order, nextSibling?.order, 1);
      const afterBlock = createBlock(afterId, "text", {
        parent_id: block.parent_id,
        order: afterOrder,
        content: afterRuns,
      });
      mutations.push({ action: "put", block: afterBlock });
      semantic.push({
        type: "create_block",
        block: afterBlock,
        parentId: block.parent_id,
        afterId: block.id,
        beforeId: nextSibling?.id ?? null,
      });
    }
    return {
      mutations,
      focus: { id: block.id, offset: 0 },
      semantic,
    };
  }

  // Preceding content exists: keep it in the original block and insert the
  // formatted JSON code block (plus an optional trailing paragraph) after it.
  const beforeRuns = trimTrailingNewlines(rawBefore);
  const newCount = afterHasContent ? 2 : 1;
  const orders = ordersBetween(block.order, nextSibling?.order, newCount);
  const codeId = idFactory();
  const codeBlock = createBlock(codeId, "code", {
    parent_id: block.parent_id,
    order: orders[0],
    language: "json",
    content: codeContent,
  });

  const mutations: BlockMutation[] = [
    { action: "put", block: { ...block, content: beforeRuns } },
    { action: "put", block: codeBlock },
  ];
  const semantic: EditorSemanticOp[] = [
    { type: "text", blockId: block.id, content: beforeRuns },
    {
      type: "create_block",
      block: codeBlock,
      parentId: block.parent_id,
      afterId: block.id,
      beforeId: nextSibling?.id ?? null,
    },
  ];

  if (afterHasContent) {
    const afterRuns = trimLeadingNewlines(rawAfter);
    const afterId = idFactory();
    const afterBlock = createBlock(afterId, "text", {
      parent_id: block.parent_id,
      order: orders[1],
      content: afterRuns,
    });
    mutations.push({ action: "put", block: afterBlock });
    semantic.push({
      type: "create_block",
      block: afterBlock,
      parentId: block.parent_id,
      afterId: codeBlock.id,
      beforeId: nextSibling?.id ?? null,
    });
  }

  return {
    mutations,
    focus: { id: codeBlock.id, offset: 0 },
    semantic,
  };
}
