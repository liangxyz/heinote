import type { KeyboardEvent } from "react";
import { linkAddressBefore } from "../../core/autolink";
import { orderedBlocks } from "../../core/block-tree";
import { createId } from "../../core/ids";
import {
  inlineFromText,
  inlinePlainText,
  mountedLink,
  rangeHasMark,
  replaceRange,
  splitInlineContent,
} from "../../core/inline-content";
import { imeComposing } from "../../core/keyboard";
import type { Block, BlockTree, InlineContent } from "../../core/types";
import { pointRect } from "../../hooks/useAnchoredPosition";
import { isEnterBlockShortcut } from "./adapters";
import { blockDefinition, blockKindForKey } from "./block-registry";
import { codeIndent, codeNewline } from "./code-editing";
import {
  applyEditorTransaction,
  checkLines,
  convertBlock,
  deleteBlock,
  duplicateBlocks,
  indentBlocks,
  insertBlockAfter,
  isLastInPage,
  leavePage,
  mergeBlockBackward,
  outdentBlocks,
  shiftBlocks,
  splitBlock,
  toggleBlockKind,
  updateBlockContent,
} from "./editor-commands";
import { CARET_KEYS, type Editor } from "./editor-state";
import { markForKey, selectionDelimiterMark, selectionMentionOpener, wordsCanQueryMention } from "./marks";
import {
  caretOffset,
  caretOnFirstLine,
  caretOnLastLine,
  caretRect,
  editableWithin,
  focusAtEnd,
  focusRange,
  selectedBlockRanges,
  selectionOffsets,
  type BlockTextRange,
} from "./selection";
import type { BlockTyping } from "./useBlockTyping";

type KeyEditor = Editor & BlockTyping;
type KeyEventLike = KeyboardEvent<HTMLElement> | globalThis.KeyboardEvent;

function liveTreeOf(editor: KeyEditor): BlockTree {
  return editor.latestTree?.current ?? editor.tree;
}

function openSelectionMention(
  editor: KeyEditor,
  block: Block,
  element: HTMLElement,
  start: number,
  end: number,
  baseContent?: InlineContent,
): boolean {
  if (block.kind === "code") return false;
  const tree = liveTreeOf(editor);
  const content = baseContent ?? (tree.by_id[block.id] ?? block).content;
  const words = inlinePlainText(content).slice(start, end);
  if (!wordsCanQueryMention(words)) return false;
  const anchor = caretRect(element);
  editor.checkpointHistory({ kind: "text", pageId: editor.page.id, ranges: [{ blockId: block.id, start, end: start }] });
  editor.execute(updateBlockContent(tree, block.id, replaceRange(content, start, start, "[[")), {
    id: block.id, start: start + 2 + words.length, force: true,
  });
  editor.setMention({
    blockId: block.id,
    from: start,
    query: words,
    trigger: "[[",
    anchor: pointRect(anchor?.left ?? 0, anchor?.bottom ?? 0),
    absorbSecondOpener: true,
  });
  editor.setMentionIndex(0);
  return true;
}

function delimitSelection(editor: KeyEditor, block: Block, element: HTMLElement, char: string): boolean {
  const ch = char === "【】" ? "【" : char === "［］" ? "［" : char;
  const activeMention = editor.mentionRef.current ?? editor.mention;
  const atActiveMentionEnd = (() => {
    if (activeMention?.trigger !== "[[" || activeMention.blockId !== block.id) return false;
    const end = activeMention.from + activeMention.trigger.length + activeMention.query.length;
    const caret = selectionOffsets(element);
    if (caret && caret.start === end && caret.end === end) return true;
    return Boolean(
      activeMention.absorbSecondOpener
      && (element.textContent ?? "").slice(activeMention.from, activeMention.from + 2) !== "[[",
    );
  })();
  if ((ch === "]" || ch === "】" || ch === "］") && atActiveMentionEnd) return true;
  if (selectionMentionOpener(char) && activeMention?.absorbSecondOpener && atActiveMentionEnd) {
    editor.setMention({ ...activeMention, absorbSecondOpener: false });
    return true;
  }
  const tree = liveTreeOf(editor);
  const across = editor.blocksRef.current ? selectedBlockRanges(editor.blocksRef.current).filter((span) => span.start !== span.end) : [];
  const within = across.length ? null : selectionOffsets(element);
  const spans: BlockTextRange[] | null = across.length
    ? across
    : within && within.start !== within.end
      ? [{ blockId: block.id, start: Math.min(within.start, within.end), end: Math.max(within.start, within.end) }]
      : null;
  const singleWords = spans?.length === 1 && spans[0].blockId === block.id
    ? inlinePlainText((tree.by_id[block.id] ?? block).content).slice(spans[0].start, spans[0].end)
    : undefined;
  const mark = selectionDelimiterMark(char, singleWords);
  if (mark && spans
    && spans.every((span) => tree.by_id[span.blockId] && tree.by_id[span.blockId].kind !== "code")
    && spans.some((span) => inlinePlainText(tree.by_id[span.blockId]?.content ?? []).slice(span.start, span.end).trim().length > 0)) {
    const enabled = spans.every((span) => rangeHasMark(tree.by_id[span.blockId].content, span.start, span.end, mark));
    editor.applyMarkToBlocks(spans, mark, !enabled);
    return true;
  }
  if (spans?.length === 1 && spans[0].blockId === block.id && block.kind !== "code") {
    const liveBlock = tree.by_id[block.id] ?? block;
    const words = singleWords ?? inlinePlainText(liveBlock.content).slice(spans[0].start, spans[0].end);
    if (selectionMentionOpener(char, words)) {
      return openSelectionMention(editor, block, element, spans[0].start, spans[0].end, liveBlock.content);
    }
  }
  return false;
}

function handleCrossBlockKey(editor: KeyEditor, tree: BlockTree, event: KeyEventLike, meta: boolean): boolean {
  const isCrossDelete = event.key === "Backspace" || event.key === "Delete";
  const printable = !meta && !event.altKey && event.key.length === 1;
  const isCrossEnter = !meta && !event.altKey && event.key === "Enter";
  if (!isCrossDelete && !isCrossEnter && !printable) return false;
  const across = editor.replaceSelection(printable ? inlineFromText(event.key) : []);
  if (!across?.focus) return false;
  event.preventDefault();
  if (!isCrossEnter) {
    editor.runReplace(across);
    return true;
  }
  const merged = applyEditorTransaction(tree, across);
  const first = merged.by_id[across.focus.id];
  const split = first
    ? splitBlock(merged, first.id, across.focus.offset, createId("block"), blockDefinition(first.kind).continueAs)
    : null;
  if (!split) {
    editor.runReplace(across);
    return true;
  }
  editor.setFormat(null);
  editor.execute({ mutations: [...across.mutations, ...split.mutations], focus: split.focus });
  return true;
}

function handleSlashAndMentionKeys(editor: KeyEditor, block: Block, event: KeyboardEvent<HTMLElement>, phase: "slash" | "mention"): boolean {
  if (phase === "slash") {
    if (!editor.slash) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      editor.setSlashIndex((index) => (index + delta + editor.commands.length) % Math.max(1, editor.commands.length));
      return true;
    }
    if (event.key === "Enter" && editor.commands.length) {
      event.preventDefault();
      editor.runCommand(block, editor.commands[Math.min(editor.slashIndex, editor.commands.length - 1)]);
      return true;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      editor.slashDismissed.current = { blockId: editor.slash.blockId, from: editor.slash.from };
      editor.setSlash(null);
      return true;
    }
    return false;
  }
  if (!editor.mention) return false;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const delta = event.key === "ArrowDown" ? 1 : -1;
    editor.setMentionIndex((index) => (index + delta + editor.mentionOptions.length) % Math.max(1, editor.mentionOptions.length));
    return true;
  }
  if ((event.key === "Enter" || event.key === "Tab") && editor.mentionOptions.length) {
    event.preventDefault();
    editor.chooseMention(block, editor.mentionOptions[Math.min(editor.mentionIndex, editor.mentionOptions.length - 1)]);
    return true;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    editor.mentionDismissed.current = { blockId: editor.mention.blockId, from: editor.mention.from };
    editor.setMention(null);
    return true;
  }
  return false;
}

function handleCodeAndFileKeys(
  editor: KeyEditor,
  tree: BlockTree,
  block: Block,
  element: HTMLElement,
  event: KeyboardEvent<HTMLElement>,
  meta: boolean,
): boolean {
  if (block.kind === "code" && !event.altKey) {
    const caret = caretOffset(element);
    const range = selectionOffsets(element) ?? { start: caret, end: caret };
    const code = inlinePlainText(block.content);
    const write = (edit: { text: string; start: number; end: number }) => {
      if (edit.text === code) return;
      editor.execute(updateBlockContent(tree, block.id, inlineFromText(edit.text)), {
        id: block.id, start: edit.start, end: edit.end, force: true,
      });
    };
    if (event.key === "Enter") {
      event.preventDefault();
      if (meta) editor.execute(insertBlockAfter(tree, block.id, createId("block")));
      else write(codeNewline(code, range.start, range.end));
      return true;
    }
    if (event.key === "Tab" && !meta) {
      event.preventDefault();
      write(codeIndent(code, range.start, range.end, event.shiftKey));
      return true;
    }
    const key = event.key.toLowerCase();
    if (meta && (event.shiftKey ? key === "s" : ["b", "i", "u", "e"].includes(key))) {
      event.preventDefault();
      return true;
    }
  }
  if (block.kind === "file" && !meta && !event.altKey && !editor.mention) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      editor.execute(insertBlockAfter(tree, block.id, createId("block")));
      return true;
    }
    if (event.key === "Backspace" && caretOffset(element) === 0) {
      const range = selectionOffsets(element);
      if (!range || range.start === range.end) {
        event.preventDefault();
        editor.selectBlocks(block.id);
        return true;
      }
    }
  }
  return false;
}

function handleMetaKey(
  editor: KeyEditor,
  tree: BlockTree,
  block: Block,
  element: HTMLElement,
  event: KeyEventLike,
): boolean {
  const targetKind = blockKindForKey(event);
  if (targetKind) {
    event.preventDefault();
    const reached = editor.blocksRef.current ? selectedBlockRanges(editor.blocksRef.current) : [];
    const several = reached.length > 1;
    const converted = toggleBlockKind(tree, several ? reached.map((range) => range.blockId) : [block.id], targetKind);
    if (!converted) return true;
    editor.closeMenus();
    if (several) {
      editor.pendingTextSelection.current = { ranges: reached, forceIds: reached.map((range) => range.blockId) };
      editor.execute(converted);
    } else {
      const range = selectionOffsets(element) ?? { start: caretOffset(element), end: caretOffset(element) };
      editor.execute(converted, { id: block.id, start: range.start, end: range.end, force: true });
    }
    return true;
  }
  const shortcut = event.key.toLowerCase();
  if (shortcut === "a" && !event.shiftKey) {
    const range = selectionOffsets(element);
    const length = element.textContent?.length ?? 0;
    if (!length || (range && range.start === 0 && range.end >= length)) {
      event.preventDefault();
      const last = editor.rows.at(-1);
      if (last) editor.selectBlocks(editor.rows[0].block.id, last.block.id);
      return true;
    }
  }
  if (shortcut === "k" && !event.shiftKey) {
    const selected = editor.blocksRef.current ? selectedBlockRanges(editor.blocksRef.current) : [];
    if (selected.some((range) => range.start !== range.end) && selected.every((range) => tree.by_id[range.blockId]?.kind !== "code")) {
      event.preventDefault();
      editor.openLink();
      return true;
    }
  }
  if (shortcut === "p" && event.shiftKey) {
    event.preventDefault();
    editor.openMoveTo([block.id]);
    return true;
  }
  const mark = markForKey(event);
  if (mark) {
    const selected = editor.blocksRef.current ? selectedBlockRanges(editor.blocksRef.current).filter((each) => each.start !== each.end) : [];
    const range = selectionOffsets(element);
    const ranges = selected.length > 0 ? selected : range && range.start !== range.end ? [{ blockId: block.id, ...range }] : [];
    if (!ranges.length) return true;
    event.preventDefault();
    const enabled = ranges.every((each) => rangeHasMark(tree.by_id[each.blockId].content, each.start, each.end, mark));
    editor.applyMarkToBlocks(ranges, mark, !enabled);
    return true;
  }
  if (shortcut === "d") {
    event.preventDefault();
    const duplicated = duplicateBlocks(tree, [block.id], () => createId("block"));
    if (duplicated) editor.execute(duplicated.transaction, { id: duplicated.copies[0], start: inlinePlainText(block.content).length });
    return true;
  }
  if (event.shiftKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
    event.preventDefault();
    editor.execute(shiftBlocks(tree, [block.id], event.key === "ArrowUp" ? -1 : 1), {
      id: block.id,
      start: caretOffset(element),
    });
    return true;
  }
  return false;
}

function handleEnterKey(
  editor: KeyEditor,
  tree: BlockTree,
  block: Block,
  element: HTMLElement,
  event: KeyEventLike,
  meta: boolean,
): boolean {
  if (event.key !== "Enter") return false;
  if (meta && !event.shiftKey && !event.altKey) {
    const reached = editor.blocksRef.current ? selectedBlockRanges(editor.blocksRef.current) : [];
    const several = reached.length > 1;
    const checked = checkLines(tree, several ? reached.map((range) => range.blockId) : [block.id]);
    if (checked) {
      event.preventDefault();
      if (several) {
        editor.pendingTextSelection.current = { ranges: reached, forceIds: reached.map((range) => range.blockId) };
        editor.execute(checked);
      } else {
        const range = selectionOffsets(element) ?? { start: caretOffset(element), end: caretOffset(element) };
        editor.execute(checked, { id: block.id, start: range.start, end: range.end, force: true });
      }
      return true;
    }
  }
  event.preventDefault();
  const plainInput = element.textContent ?? "";
  if (!event.shiftKey && isEnterBlockShortcut(plainInput) && editor.applyBlockShortcut(block, element)) return true;
  if (event.shiftKey) {
    const caret = caretOffset(element);
    editor.execute(updateBlockContent(tree, block.id, replaceRange(block.content, caret, caret, "\n")), {
      id: block.id, start: caret + 1, force: true,
    });
    return true;
  }
  if (!inlinePlainText(block.content) && block.kind !== "text") {
    editor.execute(convertBlock(tree, block.id, "text"));
    return true;
  }
  if (block.kind === "quote") {
    const text = inlinePlainText(block.content);
    const caret = caretOffset(element);
    if (caret === text.length && text.endsWith("\n")) {
      const trimmed = updateBlockContent(tree, block.id, replaceRange(block.content, text.length - 1, text.length, ""));
      const after = trimmed ? insertBlockAfter(applyEditorTransaction(tree, trimmed), block.id, createId("block")) : null;
      if (trimmed && after) editor.execute({ mutations: [...trimmed.mutations, ...after.mutations], focus: after.focus });
      return true;
    }
    editor.execute(updateBlockContent(tree, block.id, replaceRange(block.content, caret, caret, "\n")), { id: block.id, start: caret + 1, force: true });
    return true;
  }
  if (!inlinePlainText(block.content) && editor.embed?.mount && !block.parent_id && orderedBlocks(tree).at(-1)?.id === block.id) {
    if (orderedBlocks(tree).length > 1) editor.execute({ ...deleteBlock(tree, block.id)!, focus: undefined });
    editor.embed.mount.stepOut();
    return true;
  }
  if (!inlinePlainText(block.content) && isLastInPage(tree, block.id)) {
    editor.execute(leavePage(tree, block.id));
    return true;
  }
  const caret = caretOffset(element);
  const newId = createId("block");
  const split = splitBlock(tree, block.id, caret, newId, blockDefinition(block.kind).continueAs);
  const linked = split ? linkAddressBefore(splitInlineContent(block.content, caret)[0], caret) : null;
  if (!split || !linked) {
    editor.execute(split);
    return true;
  }
  editor.pendingTextSelection.current = { ranges: [{ blockId: newId, start: 0, end: 0 }], forceIds: [block.id, newId] };
  editor.execute({ mutations: split.mutations, semantic: split.semantic });
  editor.checkpointHistory({ kind: "text", pageId: editor.page.id, ranges: [{ blockId: newId, start: 0, end: 0 }] });
  editor.execute(updateBlockContent(tree, block.id, linked));
  return true;
}

function handleBackspaceAtStart(
  editor: KeyEditor,
  tree: BlockTree,
  block: Block,
  element: HTMLElement,
  event: KeyboardEvent<HTMLElement>,
): boolean {
  if (event.key !== "Backspace" || caretOffset(element) !== 0) return false;
  const range = selectionOffsets(element);
  if (range && range.start !== range.end) return true;
  event.preventDefault();
  if (block.kind === "code" && inlinePlainText(block.content)) return true;
  if (block.kind !== "text") {
    editor.execute(convertBlock(tree, block.id, "text"));
    return true;
  }
  if (block.parent_id && tree.by_id[block.parent_id]?.kind !== "page") {
    editor.execute(outdentBlocks(tree, [block.id]), { id: block.id, start: 0 });
    return true;
  }
  const siblings = orderedBlocks(tree, block.parent_id);
  if (!inlinePlainText(block.content)) {
    editor.execute(deleteBlock(tree, block.id));
    return true;
  }
  if (siblings[0]?.id === block.id) return true;
  const previous = siblings[siblings.findIndex((item) => item.id === block.id) - 1];
  if (previous && (mountedLink(previous.content) || previous.kind === "table")) {
    editor.selectBlocks(previous.id);
    return true;
  }
  editor.execute(mergeBlockBackward(tree, block.id));
  return true;
}

function handleCaretAndNavKeys(
  editor: KeyEditor,
  block: Block,
  element: HTMLElement,
  event: KeyboardEvent<HTMLElement>,
  meta: boolean,
): void {
  if (event.shiftKey && !meta && !event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
    const up = event.key === "ArrowUp";
    const range = selectionOffsets(element) ?? { start: caretOffset(element), end: caretOffset(element) };
    const length = element.textContent?.length ?? 0;
    if (up ? range.start === 0 : range.end >= length) {
      event.preventDefault();
      const position = editor.rows.findIndex((row) => row.block.id === block.id);
      const neighbour = editor.rows[position + (up ? -1 : 1)];
      editor.selectBlocks(block.id, neighbour?.block.id ?? block.id);
    }
    return;
  }
  if (event.key === "ArrowUp" && !event.shiftKey && caretOnFirstLine(element)) {
    if (editor.moveCaret(block, -1, element)) event.preventDefault();
    return;
  }
  if (event.key === "ArrowDown" && !event.shiftKey && caretOnLastLine(element)) {
    if (editor.moveCaret(block, 1, element)) event.preventDefault();
    return;
  }
  if (event.key === "ArrowLeft" && !event.shiftKey && caretOffset(element) === 0) {
    const previous = editor.nextEditable(block.id, -1);
    if (previous) {
      event.preventDefault();
      focusAtEnd(previous);
    }
    return;
  }
  if (event.key === "ArrowRight" && !event.shiftKey && caretOffset(element) === inlinePlainText(block.content).length) {
    const next = editor.nextEditable(block.id, 1);
    if (next) {
      event.preventDefault();
      focusRange(next, 0);
    }
  }
}

/** A key pressed in a block: the slash and mention menus' keys while one is
 *  open, then Notion's — Enter and Backspace at a line's edges, Tab and
 *  Shift+Tab, the arrows across lines and into pages shown here, Escape to
 *  select the block, the shortcuts for marks and moves. */
export function blockKeys(editor: KeyEditor) {
  const onBlockBeforeInput = (block: Block, element: HTMLElement, data: string | null, inputType?: string): boolean => {
    if (
      inputType === "deleteContentBackward" || inputType === "deleteContentForward"
      || inputType === "deleteWordBackward" || inputType === "deleteWordForward"
      || inputType === "deleteSoftLineBackward" || inputType === "deleteHardLineBackward"
    ) {
      const across = editor.replaceSelection([]);
      if (across?.focus) { editor.runReplace(across); return true; }
      return false;
    }
    if (inputType === "insertText" && (data === " " || data === "\u3000" || data === "\u00a0")) {
      const across = editor.blocksRef.current ? selectedBlockRanges(editor.blocksRef.current).filter((span) => span.start !== span.end) : [];
      const within = across.length ? null : selectionOffsets(element);
      if (!across.length && (!within || within.start === within.end) && editor.applyBlockShortcut(block, element)) return true;
    }
    if (data !== null && data.length > 0 && delimitSelection(editor, block, element, data)) return true;
    if (inputType === "insertText" && data) {
      const across = editor.replaceSelection(inlineFromText(data));
      if (across?.focus) { editor.runReplace(across); return true; }
    }
    return false;
  };

  const onBlockCompositionCommit = (
    block: Block,
    element: HTMLElement,
    prevContent: InlineContent,
    start: number,
    end: number,
    inserted: string,
  ): boolean => {
    if (block.kind === "code") return false;
    const words = inlinePlainText(prevContent).slice(start, end);
    const mark = selectionDelimiterMark(inserted, words);
    if (mark && words.trim().length > 0) {
      const enabled = rangeHasMark(prevContent, start, end, mark);
      editor.applyMarkToBlocks([{ blockId: block.id, start, end }], mark, !enabled);
      return true;
    }
    if (selectionMentionOpener(inserted, words)) {
      return openSelectionMention(editor, block, element, start, end, prevContent);
    }
    return false;
  };

  const onBlockKeyDown = (block: Block, event: KeyboardEvent<HTMLElement>) => {
    const tree = liveTreeOf(editor);
    if (imeComposing(event)) return;
    if (CARET_KEYS.has(event.key)) editor.resume.current = null;
    const element = event.currentTarget;
    const meta = event.metaKey || event.ctrlKey;

    if (!meta && !event.altKey && delimitSelection(editor, block, element, event.key)) { event.preventDefault(); return; }
    if (handleCrossBlockKey(editor, tree, event, meta)) return;
    if (handleSlashAndMentionKeys(editor, block, event, "slash")) return;
    if (handleCodeAndFileKeys(editor, tree, block, element, event, meta)) return;
    if (handleSlashAndMentionKeys(editor, block, event, "mention")) return;
    if (meta && handleMetaKey(editor, tree, block, element, event)) return;
    if (event.key === "Escape") { event.preventDefault(); editor.closeMenus(); editor.selectBlocks(block.id); return; }
    if (event.key === " " && !event.shiftKey && !meta && !event.altKey && editor.applyBlockShortcut(block, element)) {
      event.preventDefault();
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      editor.execute(event.shiftKey ? outdentBlocks(tree, [block.id]) : indentBlocks(tree, [block.id]), {
        id: block.id, start: caretOffset(element),
      });
      return;
    }
    if (handleEnterKey(editor, tree, block, element, event, meta)) return;
    if (handleBackspaceAtStart(editor, tree, block, element, event)) return;
    handleCaretAndNavKeys(editor, block, element, event, meta);
  };

  const onCrossBlockKeyDown = (event: globalThis.KeyboardEvent) => {
    if (editor.readOnly || editor.blockSelection || event.defaultPrevented) return;
    const target = event.target as HTMLElement | null;
    if (target?.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target?.tagName ?? "") || target?.closest?.(".pop")) return;
    const root = editor.blocksRef.current;
    if (!root) return;
    const ranges = selectedBlockRanges(root);
    if (ranges.length < 2) return;
    const tree = liveTreeOf(editor);
    const firstBlock = tree.by_id[ranges[0].blockId];
    const firstEditable = firstBlock ? editableWithin(root, firstBlock.id) : null;
    if (!firstBlock || !firstEditable) return;

    if (imeComposing(event)) {
      const across = editor.replaceSelection([]);
      if (across?.focus) editor.runReplace(across);
      return;
    }

    const meta = event.metaKey || event.ctrlKey;
    if (!meta && !event.altKey && delimitSelection(editor, firstBlock, firstEditable, event.key)) {
      event.preventDefault();
      return;
    }
    if (handleCrossBlockKey(editor, tree, event, meta)) return;
    if (meta) {
      const shortcut = event.key.toLowerCase();
      if (shortcut === "a" && !event.shiftKey) {
        const last = editor.rows.at(-1);
        if (last) {
          event.preventDefault();
          editor.selectBlocks(editor.rows[0].block.id, last.block.id);
        }
        return;
      }
      if (shortcut === "d" || (event.shiftKey && (event.key === "ArrowUp" || event.key === "ArrowDown"))) return;
      if (handleMetaKey(editor, tree, firstBlock, firstEditable, event)) return;
      if (event.key === "Enter" && !event.shiftKey && !event.altKey && handleEnterKey(editor, tree, firstBlock, firstEditable, event, true)) return;
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      editor.closeMenus();
      editor.selectBlocks(ranges[0].blockId, ranges.at(-1)!.blockId);
      return;
    }
    if (!event.shiftKey && !event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowUp" || event.key === "ArrowRight" || event.key === "ArrowDown")) {
      event.preventDefault();
      const toStart = event.key === "ArrowLeft" || event.key === "ArrowUp";
      const edge = toStart ? ranges[0] : ranges.at(-1)!;
      const el = editableWithin(root, edge.blockId);
      if (el) focusRange(el, toStart ? edge.start : edge.end);
    }
  };

  return { onBlockKeyDown, onBlockBeforeInput, onBlockCompositionCommit, onCrossBlockKeyDown };
}
