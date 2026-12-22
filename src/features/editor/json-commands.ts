import { createBlock, lineLink, orderedBlocks } from "../../core/block-tree";
import {
  inlineFromText,
  inlinePlainText,
  normalizeInlineContent,
  sliceInlineContent,
  soleImage,
  splitInlineContent,
} from "../../core/inline-content";
import { tryFormatJson } from "../../core/json-format";
import type { Block, BlockKind, BlockMutation, BlockTree, InlineContent } from "../../core/types";
import { ordersBetween, topLevelBlocks, type EditorSemanticOp, type EditorTransaction } from "./editor-commands";
import type { BlockTextRange } from "./selection";

const NON_JSON_KINDS: ReadonlySet<BlockKind> = new Set([
  "code", "page", "table", "embed", "file", "equation", "divider",
]);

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

/** Whether a block can participate as source text for one-click JSON
 *  formatting (any text-bearing non-code block without standalone media/link). */
export function isJsonSourceBlock(block: Block | undefined): block is Block {
  if (!block || NON_JSON_KINDS.has(block.kind)) return false;
  if (lineLink(block)) return false;
  if (soleImage(block.content)) return false;
  return true;
}

interface ResolvedJsonSpan {
  spanBlocks: Block[];
  siblings: Block[];
  lastIdx: number;
  firstFrom: number;
  lastTo: number;
  formatted: string;
}

function resolveJsonSpan(tree: BlockTree, ranges: readonly BlockTextRange[]): ResolvedJsonSpan | null {
  let left = 0;
  let right = ranges.length - 1;
  while (left <= right && ranges[left].start === ranges[left].end) left += 1;
  while (right >= left && ranges[right].start === ranges[right].end) right -= 1;
  if (left > right) return null;

  const firstRange = ranges[left];
  const lastRange = ranges[right];
  const firstBlock = tree.by_id[firstRange.blockId];
  const lastBlock = tree.by_id[lastRange.blockId];
  if (!isJsonSourceBlock(firstBlock) || !isJsonSourceBlock(lastBlock)) return null;
  if (firstBlock.parent_id !== lastBlock.parent_id) return null;

  const siblings = orderedBlocks(tree, firstBlock.parent_id);
  const firstIdx = siblings.findIndex((item) => item.id === firstBlock.id);
  const lastIdx = siblings.findIndex((item) => item.id === lastBlock.id);
  if (firstIdx < 0 || lastIdx < firstIdx) return null;

  const spanBlocks = siblings.slice(firstIdx, lastIdx + 1);
  const firstFullLen = inlinePlainText(firstBlock.content).length;
  const firstFrom = Math.max(0, Math.min(firstRange.start, firstRange.end));
  const firstTo = Math.min(firstFullLen, Math.max(firstRange.start, firstRange.end));

  if (spanBlocks.length === 1) {
    if (firstTo <= firstFrom) return null;
    const selectedRuns = sliceInlineContent(firstBlock.content, firstFrom, firstTo);
    if (selectedRuns.some((run) => Boolean(run.mention))) return null;
    const [rawBefore] = splitInlineContent(firstBlock.content, firstFrom);
    if (!hasMeaningfulContent(rawBefore) && orderedBlocks(tree, firstBlock.id).length > 0) return null;
    const formatted = tryFormatJson(inlinePlainText(selectedRuns));
    if (formatted === null) return null;
    return { spanBlocks, siblings, lastIdx, firstFrom, lastTo: firstTo, formatted };
  }

  const lastFullLen = inlinePlainText(lastBlock.content).length;
  const lastFrom = Math.max(0, Math.min(lastRange.start, lastRange.end));
  const lastTo = Math.min(lastFullLen, Math.max(lastRange.start, lastRange.end));
  if (firstTo !== firstFullLen || lastFrom !== 0 || firstTo <= firstFrom || lastTo <= 0) return null;

  const lines: string[] = [];
  for (let i = 0; i < spanBlocks.length; i += 1) {
    const block = spanBlocks[i];
    if (!isJsonSourceBlock(block) || orderedBlocks(tree, block.id).length > 0) return null;
    const runs = i === 0
      ? sliceInlineContent(block.content, firstFrom, firstFullLen)
      : i === spanBlocks.length - 1
        ? sliceInlineContent(block.content, 0, lastTo)
        : block.content;
    if (runs.some((run) => Boolean(run.mention))) return null;
    lines.push(inlinePlainText(runs));
  }

  const formatted = tryFormatJson(lines.join("\n"));
  if (formatted === null) return null;
  return { spanBlocks, siblings, lastIdx, firstFrom, lastTo, formatted };
}

function contiguousRangesFromBlockIds(tree: BlockTree, blockIds: readonly string[]): BlockTextRange[] | null {
  const tops = topLevelBlocks(tree, blockIds);
  if (!tops.length) return null;
  const parentId = tops[0].parent_id;
  if (tops.some((block) => block.parent_id !== parentId)) return null;
  const siblings = orderedBlocks(tree, parentId);
  const firstIdx = siblings.findIndex((item) => item.id === tops[0].id);
  if (firstIdx < 0) return null;
  for (let i = 0; i < tops.length; i += 1) {
    if (siblings[firstIdx + i]?.id !== tops[i].id) return null;
    if (!isJsonSourceBlock(tops[i])) return null;
    if (tops.length > 1 && orderedBlocks(tree, tops[i].id).length > 0) return null;
  }
  return tops.map((block) => ({
    blockId: block.id,
    start: 0,
    end: inlinePlainText(block.content).length,
  }));
}

/** True when a single- or multi-paragraph text selection forms a valid JSON
 *  object or array that can be formatted into a JSON code block. */
export function canFormatSelectionAsJson(tree: BlockTree, ranges: readonly BlockTextRange[]): boolean {
  return resolveJsonSpan(tree, ranges) !== null;
}

/** True when the selected contiguous blocks form a valid JSON object or array. */
export function canFormatBlocksAsJson(tree: BlockTree, blockIds: readonly string[]): boolean {
  const ranges = contiguousRangesFromBlockIds(tree, blockIds);
  return ranges !== null && resolveJsonSpan(tree, ranges) !== null;
}

function convertToJsonCode(block: Block, codeContent: InlineContent): {
  block: Block;
  semantic: EditorSemanticOp[];
} {
  const converted: Block = {
    ...block,
    kind: "code",
    language: "json",
    checked: undefined,
    content: codeContent,
  };
  return {
    block: converted,
    semantic: [
      { type: "text", blockId: block.id, content: codeContent },
      { type: "set_block_fields", blockId: block.id, patch: { kind: "code", language: "json", checked: null } },
    ],
  };
}

function buildSingleBlockJsonTx(
  block: Block,
  nextSibling: Block | undefined,
  from: number,
  to: number,
  codeContent: InlineContent,
  idFactory: () => string,
): EditorTransaction {
  const [rawBefore, rest] = splitInlineContent(block.content, from);
  const [, rawAfter] = splitInlineContent(rest, to - from);
  const beforeHasContent = hasMeaningfulContent(rawBefore);
  const afterHasContent = hasMeaningfulContent(rawAfter);

  if (!beforeHasContent) {
    const converted = convertToJsonCode(block, codeContent);
    const mutations: BlockMutation[] = [{ action: "put", block: converted.block }];
    const semantic: EditorSemanticOp[] = [...converted.semantic];
    if (afterHasContent) {
      const afterRuns = trimLeadingNewlines(rawAfter);
      const [afterOrder] = ordersBetween(block.order, nextSibling?.order, 1);
      const afterBlock = createBlock(idFactory(), "text", {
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
    return { mutations, focus: { id: block.id, offset: 0 }, semantic };
  }

  const beforeRuns = trimTrailingNewlines(rawBefore);
  const orders = ordersBetween(block.order, nextSibling?.order, afterHasContent ? 2 : 1);
  const codeBlock = createBlock(idFactory(), "code", {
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
    const afterBlock = createBlock(idFactory(), "text", {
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
  return { mutations, focus: { id: codeBlock.id, offset: 0 }, semantic };
}

function buildMultiBlockJsonTx(
  spanBlocks: readonly Block[],
  firstFrom: number,
  lastTo: number,
  codeContent: InlineContent,
  idFactory: () => string,
): EditorTransaction {
  const first = spanBlocks[0];
  const last = spanBlocks[spanBlocks.length - 1];
  const [rawBefore] = splitInlineContent(first.content, firstFrom);
  const [, rawAfter] = splitInlineContent(last.content, lastTo);
  const beforeHasContent = hasMeaningfulContent(rawBefore);
  const afterHasContent = hasMeaningfulContent(rawAfter);

  if (!beforeHasContent) {
    const converted = convertToJsonCode(first, codeContent);
    const mutations: BlockMutation[] = [{ action: "put", block: converted.block }];
    const semantic: EditorSemanticOp[] = [...converted.semantic];
    const deleteIds = (afterHasContent ? spanBlocks.slice(1, -1) : spanBlocks.slice(1)).map((item) => item.id);
    if (deleteIds.length) {
      mutations.push(...deleteIds.map((blockId) => ({ action: "delete" as const, blockId })));
      semantic.push({ type: "delete_blocks", blockIds: deleteIds });
    }
    if (afterHasContent) {
      const afterRuns = trimLeadingNewlines(rawAfter);
      mutations.push({ action: "put", block: { ...last, content: afterRuns } });
      semantic.push({ type: "text", blockId: last.id, content: afterRuns });
    }
    return { mutations, focus: { id: first.id, offset: 0 }, semantic };
  }

  const beforeRuns = trimTrailingNewlines(rawBefore);
  const mutations: BlockMutation[] = [{ action: "put", block: { ...first, content: beforeRuns } }];
  const semantic: EditorSemanticOp[] = [{ type: "text", blockId: first.id, content: beforeRuns }];

  if (afterHasContent && spanBlocks.length === 2) {
    const [codeOrder] = ordersBetween(first.order, last.order, 1);
    const codeBlock = createBlock(idFactory(), "code", {
      parent_id: first.parent_id,
      order: codeOrder,
      language: "json",
      content: codeContent,
    });
    const afterRuns = trimLeadingNewlines(rawAfter);
    mutations.push(
      { action: "put", block: codeBlock },
      { action: "put", block: { ...last, content: afterRuns } },
    );
    semantic.push(
      {
        type: "create_block",
        block: codeBlock,
        parentId: first.parent_id,
        afterId: first.id,
        beforeId: last.id,
      },
      { type: "text", blockId: last.id, content: afterRuns },
    );
    return { mutations, focus: { id: codeBlock.id, offset: 0 }, semantic };
  }

  const target = spanBlocks[1];
  const converted = convertToJsonCode(target, codeContent);
  mutations.push({ action: "put", block: converted.block });
  semantic.push(...converted.semantic);

  const deleteIds = (afterHasContent ? spanBlocks.slice(2, -1) : spanBlocks.slice(2)).map((item) => item.id);
  if (deleteIds.length) {
    mutations.push(...deleteIds.map((blockId) => ({ action: "delete" as const, blockId })));
    semantic.push({ type: "delete_blocks", blockIds: deleteIds });
  }
  if (afterHasContent) {
    const afterRuns = trimLeadingNewlines(rawAfter);
    mutations.push({ action: "put", block: { ...last, content: afterRuns } });
    semantic.push({ type: "text", blockId: last.id, content: afterRuns });
  }
  return { mutations, focus: { id: target.id, offset: 0 }, semantic };
}

/** Formats a valid JSON object/array selected within a single block or across
 *  contiguous sibling non-code blocks into a syntax-highlighted JSON code
 *  block, with full collaborative semantic ops for single-step undo/redo. */
export function formatSelectionRangesAsJsonCode(
  tree: BlockTree,
  ranges: readonly BlockTextRange[],
  idFactory: () => string,
): EditorTransaction | null {
  const resolved = resolveJsonSpan(tree, ranges);
  if (!resolved) return null;
  const codeContent = inlineFromText(resolved.formatted);
  if (resolved.spanBlocks.length === 1) {
    return buildSingleBlockJsonTx(
      resolved.spanBlocks[0],
      resolved.siblings[resolved.lastIdx + 1],
      resolved.firstFrom,
      resolved.lastTo,
      codeContent,
      idFactory,
    );
  }
  return buildMultiBlockJsonTx(resolved.spanBlocks, resolved.firstFrom, resolved.lastTo, codeContent, idFactory);
}

/** Single-block convenience wrapper around `formatSelectionRangesAsJsonCode`. */
export function formatSelectionAsJsonCode(
  tree: BlockTree,
  blockId: string,
  start: number,
  end: number,
  idFactory: () => string,
): EditorTransaction | null {
  return formatSelectionRangesAsJsonCode(tree, [{ blockId, start, end }], idFactory);
}

/** Formats one or more contiguous sibling non-code blocks (from `BlockMenu`)
 *  into a single syntax-highlighted JSON code block. */
export function formatBlocksAsJsonCode(
  tree: BlockTree,
  blockIds: readonly string[],
  idFactory: () => string,
): EditorTransaction | null {
  const ranges = contiguousRangesFromBlockIds(tree, blockIds);
  if (!ranges) return null;
  return formatSelectionRangesAsJsonCode(tree, ranges, idFactory);
}
