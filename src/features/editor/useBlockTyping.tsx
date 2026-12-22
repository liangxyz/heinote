import type { ClipboardEvent } from "react";
import { linkTypedAddress } from "../../core/autolink";
import { createBlock, orderedBlocks } from "../../core/block-tree";
import { clipboardFiles, isFilePaste } from "../../core/clipboard";
import { embedFromUrl } from "../../core/embeds";
import { createId } from "../../core/ids";
import {
  inlineFromText,
  inlinePlainText,
  insertMention,
  isoDate,
  isWebAddress,
  MENTION_CHAR,
  normalizeInlineContent,
  replaceRange,
  sameInlineContent,
  sliceInlineContent,
  splitInlineContent,
} from "../../core/inline-content";
import { collapseInlineMarkdown, mentionQueryAt, resumeTyping, slashQueryAt } from "../../core/inline-markdown";
import { newSimpleTable } from "../../core/simple-table";
import type { Block, BlockMutation, InlineContent, Mention } from "../../core/types";
import type { HistoryFocus } from "../../core/workspace-history";
import { pointRect, rectOf } from "../../hooks/useAnchoredPosition";
import { newDatabaseConfig } from "../database/database-model";
import { markFresh } from "../database/fresh";
import { markdownShortcut } from "./adapters";
import { writeEditableHtml } from "./editable-dom";
import { readBlocks } from "./block-clipboard";
import { lastCodeLanguage, rememberCodeLanguage } from "./code-highlight";
import {
  applyEditorTransaction,
  embedPage,
  insertBlockAfter,
  lineIsOnlyLink,
  pageFromBlocks,
  pasteFragment,
  updateBlockContent,
  updateBlockFields,
  type EditorTransaction,
} from "./editor-commands";
import type { Editor, PendingFocus } from "./editor-state";
import { mentionItems, pageFromLink, type MentionItem } from "./mentions";
import { singleLinePasteContent } from "./rich-text";
import { caretOffset, caretRect, editableWithin, focusRange, placeCaretNear, selectedBlockRanges, selectionOffsets } from "./selection";
import { markFreshTable, tableEntryCell } from "./SimpleTable";
import { slashCommands, type Command } from "./SlashMenu";
import { mediaLanding, type useMedia } from "./useMedia";

type TypingEditor = Editor & Pick<ReturnType<typeof useMedia>, "placeFiles" | "pickMedia">;

function typedArrow(content: InlineContent, caret: number): InlineContent | null {
  if (caret < 2) return null;
  const text = inlinePlainText(content);
  const typed = text.slice(caret - 2, caret);
  let arrow: "→" | "←" | null = null;
  if (/^[-－][>》＞]$/.test(typed)) arrow = "→";
  else if (/^[<＜][-－]$/.test(typed)) arrow = "←";
  else if (/^《[-－]$/.test(typed) && text[caret] !== "》") arrow = "←";
  if (!arrow || sliceInlineContent(content, caret - 2, caret).some((run) => run.marks?.code)) return null;
  return replaceRange(content, caret - 2, caret, arrow);
}

function caretAt(pageId: string, blockId: string, offset: number): HistoryFocus {
  return { kind: "text", pageId, ranges: [{ blockId, start: offset, end: offset }] };
}

function syncSlashAndMentionMenus(editor: TypingEditor, block: Block, text: string, element: HTMLElement, caret: number) {
  const query = block.kind === "code" || block.kind === "file" ? null : slashQueryAt(text, caret);
  const dismissed = editor.slashDismissed.current;
  let slashOpen = false;
  if (!query) {
    editor.slashDismissed.current = null;
    editor.setSlash(null);
  } else if (dismissed?.blockId === block.id && dismissed.from === query.from) {
    editor.setSlash(null);
  } else if (/\s$/.test(query.query) && !slashCommands(query.query).length) {
    editor.slashDismissed.current = { blockId: block.id, from: query.from };
    editor.setSlash(null);
  } else {
    const rect = caretRect(element);
    editor.setSlash((current) => ({
      blockId: block.id,
      from: query.from,
      query: query.query,
      anchor: current?.blockId === block.id && current.from === query.from
        ? current.anchor
        : pointRect(rect?.left ?? 0, rect?.bottom ?? 0),
    }));
    editor.setSlashIndex(0);
    slashOpen = true;
  }

  const found = slashOpen || block.kind === "code" ? null : mentionQueryAt(text, caret);
  const waved = editor.mentionDismissed.current;
  if (!found) {
    editor.mentionDismissed.current = null;
    editor.setMention(null);
  } else if (waved?.blockId === block.id && waved.from === found.from) {
    editor.setMention(null);
  } else if (
    found.trigger === "@"
    && /\s$/.test(found.query)
    && !mentionItems(found.query, "@", editor.pagesRef.current, editor.page.id).some((item) => item.kind !== "new")
  ) {
    editor.mentionDismissed.current = { blockId: block.id, from: found.from };
    editor.setMention(null);
  } else {
    const rect = caretRect(element);
    editor.setMention((current) => ({
      blockId: block.id,
      from: found.from,
      query: found.query,
      trigger: found.trigger,
      anchor: current?.blockId === block.id && current.from === found.from
        ? current.anchor
        : pointRect(rect?.left ?? 0, rect?.bottom ?? 0),
    }));
    editor.setMentionIndex(0);
  }
}

function handleBlockChange(
  editor: TypingEditor,
  block: Block,
  typed: InlineContent,
  text: string,
  element: HTMLElement,
  composing: boolean,
) {
  editor.setFormat(null);
  const caret = caretOffset(element);
  let content = typed;
  let redraw: PendingFocus | undefined;
  const pending = editor.resume.current;
  if (pending) {
    const resumed = pending.blockId === block.id ? resumeTyping(pending, typed, caret) : null;
    if (resumed) content = resumed.content;
    if (resumed?.changed && !composing) redraw = { id: block.id, start: caret, force: true };
    if (!resumed || !composing) editor.resume.current = null;
  }

  const arrow = block.kind === "code" ? null : typedArrow(content, caret);
  if (arrow) {
    editor.execute(updateBlockContent(editor.tree, block.id, content));
    editor.checkpointHistory(caretAt(editor.page.id, block.id, caret));
    editor.execute(updateBlockContent(editor.tree, block.id, arrow), { id: block.id, start: caret - 1, force: true });
    editor.setSlash(null);
    return;
  }

  const collapsedMarkdown = block.kind === "code" ? null : collapseInlineMarkdown(content, caret);
  if (collapsedMarkdown) {
    editor.execute(updateBlockContent(editor.tree, block.id, content));
    editor.checkpointHistory(caretAt(editor.page.id, block.id, caret));
    editor.execute(updateBlockContent(editor.tree, block.id, collapsedMarkdown.content), {
      id: block.id,
      start: collapsedMarkdown.caret,
      force: true,
    });
    editor.resume.current = { blockId: block.id, ...collapsedMarkdown.resume };
    editor.setSlash(null);
    return;
  }

  const linkedAddress = block.kind === "code" || composing ? null : linkTypedAddress(content, caret);
  if (linkedAddress) {
    editor.execute(updateBlockContent(editor.tree, block.id, content));
    editor.checkpointHistory(caretAt(editor.page.id, block.id, caret));
    editor.execute(updateBlockContent(editor.tree, block.id, linkedAddress), { id: block.id, start: caret, force: true });
    editor.setSlash(null);
    return;
  }

  editor.execute(updateBlockContent(editor.tree, block.id, content), redraw, { fold: !redraw });
  syncSlashAndMentionMenus(editor, block, text, element, caret);
}

function chooseBlockMention(editor: TypingEditor, block: Block, item: MentionItem) {
  const current = editor.tree.by_id[block.id];
  if (!editor.mention || !current) return;
  let target: Mention;
  if (item.kind === "page") target = { kind: "page", page_id: item.page.id };
  else if (item.kind === "date") target = { kind: "date", date: item.date };
  else {
    const created = editor.createPage(editor.ownerOf(block.id), "document", { select: false, title: item.title });
    if (!created) return;
    target = { kind: "page", page_id: created };
  }
  let end = editor.mention.from + editor.mention.trigger.length + editor.mention.query.length;
  if (editor.mention.trigger === "[[") {
    const text = inlinePlainText(current.content);
    while (text[end] === "]" || text[end] === "】" || text[end] === "］") end += 1;
  }
  const inserted = insertMention(current.content, editor.mention.from, end, target);
  editor.setMention(null);
  editor.checkpointHistory(caretAt(editor.page.id, block.id, end));
  editor.execute(updateBlockContent(editor.tree, block.id, inserted.content), { id: block.id, start: inserted.caret, force: true });
}

function applyMarkdownBlockShortcut(editor: TypingEditor, block: Block, element: HTMLElement): boolean {
  if (block.kind !== "text") return false;
  const text = element.textContent ?? "";
  if (caretOffset(element) !== text.length) return false;
  const shortcut = markdownShortcut(text);
  if (!shortcut) return false;
  if (shortcut.language) rememberCodeLanguage(shortcut.language);
  if (shortcut.kind === "equation") {
    const convertedEq = updateBlockFields(editor.tree, block.id, { kind: "equation", content: [] });
    if (!convertedEq) return false;
    editor.execute(convertedEq);
    editor.setSlash(null);
    requestAnimationFrame(() => {
      const btn = editor.blocksRef.current?.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(block.id)}"] .block__equation`);
      editor.openEquation({
        mode: "block",
        blockId: block.id,
        expression: "",
        anchor: btn ? rectOf(btn) : (editor.anchorFor(block.id) ?? pointRect(0, 0)),
      });
    });
    return true;
  }
  const converted = updateBlockFields(editor.tree, block.id, {
    kind: shortcut.kind,
    content: [],
    checked: shortcut.kind === "todo" ? shortcut.checked ?? false : undefined,
    language: shortcut.kind === "code" ? shortcut.language ?? lastCodeLanguage() : undefined,
  });
  const inserted = shortcut.kind === "divider" ? insertBlockAfter(editor.tree, block.id, createId("block")) : null;
  if (!converted || (shortcut.kind === "divider" && !inserted)) return false;
  editor.execute(updateBlockContent(editor.tree, block.id, replaceRange(block.content, text.length, text.length, " ")));
  editor.annotateHistory("insert");
  editor.checkpointHistory(caretAt(editor.page.id, block.id, text.length + 1));
  writeEditableHtml(element, "", { force: true });
  if (inserted) {
    editor.execute({ mutations: [...converted.mutations, ...inserted.mutations], focus: inserted.focus });
  } else {
    editor.execute(converted, { id: block.id, start: 0, force: true });
  }
  editor.setSlash(null);
  return true;
}

function pasteSingleLineOrBlocks(
  editor: TypingEditor,
  block: Block,
  event: ClipboardEvent<HTMLElement>,
  element: HTMLElement,
  pastedText: string,
  pastedHtml: string,
  words: { start: number; end: number } | null,
) {
  const pasted = editor.pastedBlocks(event.clipboardData);
  if (!pasted) {
    const inserted = singleLinePasteContent(pastedText, pastedHtml);
    if (!inserted.length) {
      if (pastedText || pastedHtml) event.preventDefault();
      return;
    }
    event.preventDefault();
    const across = editor.replaceSelection(inserted);
    if (across) { editor.runReplace(across); return; }
    const currentTree = editor.latestTree?.current ?? editor.tree;
    const currentBlock = currentTree.by_id[block.id] ?? block;
    const caret = caretOffset(element);
    const range = words ?? { start: caret, end: caret };
    const [head, rest] = splitInlineContent(currentBlock.content, range.start);
    const [, tail] = splitInlineContent(rest, Math.max(0, range.end - range.start));
    const nextContent = normalizeInlineContent([...head, ...inserted, ...tail]);
    const nextCaret = range.start + inlinePlainText(inserted).length;
    if (sameInlineContent(currentBlock.content, nextContent)) {
      focusRange(element, nextCaret, nextCaret);
      return;
    }
    editor.execute(updateBlockContent(currentTree, block.id, nextContent), { id: block.id, start: nextCaret, force: true });
    const href = inserted.find((run) => run.marks?.link)?.marks?.link;
    if (href && !inlinePlainText(currentBlock.content).trim() && embedFromUrl(href) && lineIsOnlyLink({ ...currentBlock, content: nextContent }, href)) {
      editor.offerCard(block.id, href);
    }
    return;
  }
  event.preventDefault();
  let base = editor.latestTree?.current ?? editor.tree;
  let cleared: BlockMutation[] = [];
  let target = block.id;
  const caret = caretOffset(element);
  let range = selectionOffsets(element) ?? { start: caret, end: caret };
  const across = editor.replaceSelection();
  if (across?.focus) {
    base = applyEditorTransaction(base, across);
    cleared = across.mutations;
    target = across.focus.id;
    range = { start: across.focus.offset, end: across.focus.offset };
  }
  const transaction = pasteFragment(base, target, range, pasted.fragment, () => createId("block"));
  if (!transaction) return;
  editor.adoptCutPages(pasted.incoming, pasted.fragment, target);
  editor.setFormat(null);
  editor.setSlash(null);
  const focus = transaction.focus;
  if (focus) editor.pendingTextSelection.current = { ranges: [{ blockId: focus.id, start: focus.offset, end: focus.offset }], forceIds: [target, focus.id] };
  editor.execute({ mutations: [...cleared, ...transaction.mutations] });
}

function handleBlockPaste(
  editor: TypingEditor,
  block: Block,
  event: ClipboardEvent<HTMLElement>,
  element: HTMLElement = event.currentTarget,
) {
  if (block.kind === "code") {
    event.preventDefault();
    const text = event.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n");
    const caret = caretOffset(element);
    const range = selectionOffsets(element) ?? { start: caret, end: caret };
    const code = inlinePlainText(block.content);
    const next = code.slice(0, range.start) + text + code.slice(range.end);
    editor.execute(updateBlockContent(editor.tree, block.id, inlineFromText(next)), { id: block.id, start: range.start + text.length, force: true });
    return;
  }
  const pastedFiles = clipboardFiles(event.clipboardData);
  const pastedText = event.clipboardData.getData("text/plain");
  const pastedHtml = event.clipboardData.getData("text/html");
  if (pastedFiles.length && !readBlocks(event.clipboardData) && isFilePaste(pastedFiles, pastedText, pastedHtml)) {
    event.preventDefault();
    const blank = !inlinePlainText(block.content) && (block.kind !== "file" || !block.file);
    if (blank) void editor.placeFiles(pastedFiles, { kind: "line", blockId: block.id, edge: "fill" });
    else if (block.kind === "file") void editor.placeFiles(pastedFiles, { kind: "line", blockId: block.id, edge: "after" });
    else {
      const caret = caretOffset(element);
      const range = selectionOffsets(element) ?? { start: caret, end: caret };
      void editor.placeFiles(pastedFiles, { kind: "words", blockId: block.id, ...range });
    }
    return;
  }
  const words = selectionOffsets(element);
  const linked = pageFromLink(pastedText, editor.pagesRef.current, window.location);
  if (linked && (!words || words.start === words.end) && !editor.replaceSelection()) {
    event.preventDefault();
    const caret = caretOffset(element);
    const inserted = insertMention(block.content, caret, caret, { kind: "page", page_id: linked });
    editor.execute(updateBlockContent(editor.tree, block.id, inserted.content), { id: block.id, start: inserted.caret, force: true });
    return;
  }
  const url = pastedText.trim();
  if (words && words.start !== words.end && isWebAddress(url)) {
    event.preventDefault();
    editor.applyMarkToBlocks([{ blockId: block.id, start: words.start, end: words.end }], "link", url);
    return;
  }
  pasteSingleLineOrBlocks(editor, block, event, element, pastedText, pastedHtml, words);
}

function runSlashAction(editor: TypingEditor, block: Block, command: Command, stripped: InlineContent, slashFrom: number, slashAnchor: NonNullable<Editor["slash"]>["anchor"]): boolean {
  if (!command.action) return false;
  if (command.action === "inline-equation") {
    const offset = Math.min(slashFrom, inlinePlainText(stripped).length);
    const [head, tail] = splitInlineContent(stripped, offset);
    const nextContent = normalizeInlineContent([...head, { text: MENTION_CHAR, mention: { kind: "equation", expression: "" } }, ...tail]);
    editor.execute(updateBlockContent(editor.tree, block.id, nextContent), { id: block.id, start: offset + 1, force: true });
    requestAnimationFrame(() => {
      const rowEl = editor.blocksRef.current?.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(block.id)}"]`);
      const token = [...(rowEl?.querySelectorAll<HTMLElement>('.mention[data-mention="equation"]') ?? [])].at(-1);
      editor.openEquation({ mode: "inline", blockId: block.id, offset, expression: "", anchor: token ? rectOf(token) : slashAnchor, removeIfEmpty: true });
    });
    return true;
  }
  if (command.action === "date") {
    const offset = Math.min(slashFrom, inlinePlainText(stripped).length);
    const inserted = insertMention(stripped, offset, offset, { kind: "date", date: isoDate(new Date()) });
    editor.execute(updateBlockContent(editor.tree, block.id, inserted.content), { id: block.id, start: inserted.caret, force: true });
    return true;
  }
  if (command.action === "image" || command.action === "file") {
    editor.execute(updateBlockContent(editor.tree, block.id, stripped), { id: block.id, start: slashFrom, force: true });
    editor.pickMedia(
      mediaLanding(block, command.action, stripped, { start: slashFrom, end: slashFrom }),
      { accept: command.action === "image" ? "image/*" : "", multiple: true },
    );
    return true;
  }
  if (command.action === "database-linked") {
    editor.pickLinkedView(block.id, stripped, (databaseId, viewId) => {
      editor.execute(embedPage(editor.tree, block.id, databaseId, stripped, { embed: createId("block"), trailing: createId("block") }, {
        shown: true, database: true, locked: true, view: viewId,
      }));
    });
    return true;
  }
  const ids = { embed: createId("block"), trailing: createId("block") };
  if (command.action === "database-inline") {
    const created = editor.createPage(editor.ownerOf(block.id), "database", {
      select: false,
      database: newDatabaseConfig(command.view ?? "table", createId("view"), () => createId("property")),
    });
    if (!created) return true;
    markFresh(created);
    editor.execute(embedPage(editor.tree, block.id, created, stripped, ids, { shown: true, database: true }));
    return true;
  }
  const created = editor.createPage(editor.ownerOf(block.id), command.action === "page" ? "document" : "database");
  if (!created) return true;
  editor.execute(embedPage(editor.tree, block.id, created, stripped, ids, { database: command.action !== "page" }));
  return true;
}

function runSlashKind(editor: TypingEditor, block: Block, command: Command, stripped: InlineContent, slashFrom: number, slashAnchor: NonNullable<Editor["slash"]>["anchor"]) {
  if (!command.kind) return;
  const target = command.kind;
  if (target === "equation") {
    const initialExpression = inlinePlainText(stripped);
    editor.execute(updateBlockFields(editor.tree, block.id, { kind: "equation", content: stripped }));
    requestAnimationFrame(() => {
      const btn = editor.blocksRef.current?.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(block.id)}"] .block__equation`);
      editor.openEquation({ mode: "block", blockId: block.id, expression: initialExpression, anchor: btn ? rectOf(btn) : slashAnchor });
    });
    return;
  }
  if (target === "table") {
    const tableId = inlinePlainText(stripped) ? createId("block") : block.id;
    const table = newSimpleTable(3, 2, (kind) => createId(kind === "column" ? "col" : "row"));
    const mutations: BlockMutation[] = [];
    if (tableId === block.id) {
      mutations.push({ action: "put", block: createBlock(block.id, "table", { parent_id: block.parent_id, order: block.order, table }) });
    } else {
      const inserted = insertBlockAfter(editor.tree, block.id, tableId, "table");
      if (!inserted) return;
      const made = (inserted.mutations[0] as Extract<BlockMutation, { action: "put" }>).block;
      mutations.push({ action: "put", block: { ...block, content: stripped } }, { action: "put", block: { ...made, table } });
    }
    const placed = applyEditorTransaction(editor.tree, { mutations });
    const parentId = placed.by_id[tableId]?.parent_id ?? null;
    if (orderedBlocks(placed, parentId).at(-1)?.id === tableId) {
      const trailing = insertBlockAfter(placed, tableId, createId("block"));
      if (trailing) mutations.push(...trailing.mutations);
    }
    markFreshTable(tableId);
    editor.execute({ mutations });
    return;
  }
  if (target === "page") {
    const stripping: EditorTransaction = { mutations: [{ action: "put", block: { ...block, content: stripped } }] };
    const wrapped = pageFromBlocks(applyEditorTransaction(editor.tree, stripping), [block.id], createId("page"));
    editor.execute({ mutations: [...stripping.mutations, ...(wrapped?.transaction?.mutations ?? [])] }, { id: block.id, start: slashFrom, force: true });
    return;
  }
  if (target === "divider") {
    if (!inlinePlainText(stripped)) {
      const converted = updateBlockFields(editor.tree, block.id, { kind: "divider", content: [], checked: undefined });
      if (!converted) return;
      const trailing = insertBlockAfter(applyEditorTransaction(editor.tree, converted), block.id, createId("block"));
      editor.execute({
        mutations: [...converted.mutations, ...(trailing?.mutations ?? [])],
        focus: trailing?.focus,
        ...(converted.semantic && (!trailing || trailing.semantic) ? { semantic: [...converted.semantic, ...(trailing?.semantic ?? [])] } : {}),
      });
      return;
    }
    const dividerId = createId("block");
    const updated = updateBlockContent(editor.tree, block.id, stripped);
    if (!updated) return;
    const afterUpdated = applyEditorTransaction(editor.tree, updated);
    const inserted = insertBlockAfter(afterUpdated, block.id, dividerId, "divider");
    if (!inserted) return;
    const trailing = insertBlockAfter(applyEditorTransaction(afterUpdated, inserted), dividerId, createId("block"));
    const allSemantic = updated.semantic && inserted.semantic && (!trailing || trailing.semantic)
      ? [...updated.semantic, ...inserted.semantic, ...(trailing?.semantic ?? [])]
      : undefined;
    editor.execute({
      mutations: [...updated.mutations, ...inserted.mutations, ...(trailing?.mutations ?? [])],
      ...(trailing?.focus ? { focus: trailing.focus } : {}),
      ...(allSemantic ? { semantic: allSemantic } : {}),
    });
    return;
  }
  if (target === "code") {
    const language = command.language ?? lastCodeLanguage();
    if (command.language) rememberCodeLanguage(command.language);
    editor.execute(updateBlockFields(editor.tree, block.id, { kind: "code", content: stripped, checked: undefined, language }), { id: block.id, start: slashFrom, force: true });
    return;
  }
  editor.execute(updateBlockFields(editor.tree, block.id, { kind: target, content: stripped, checked: target === "todo" ? false : undefined }), { id: block.id, start: slashFrom, force: true });
}

/** Typing in a block: what is typed, and what it turns into — Markdown
 *  that writes a heading or a list, "/" and "@" and "[[" opening their
 *  menus, an arrow for "->" — what is pasted into it, the slash commands,
 *  and the caret going on past a line into the next. */
export function blockTyping(editor: TypingEditor) {
  const nextEditable = (blockId: string, direction: -1 | 1): HTMLElement | null => {
    const container = editor.blocksRef.current;
    for (let position = editor.rows.findIndex((row) => row.block.id === blockId) + direction; position >= 0 && position < editor.rows.length; position += direction) {
      const target = editor.rows[position].block.id;
      if (editor.rows[position].block.kind === "table") {
        const drawn = container?.querySelector(`[data-block-id="${CSS.escape(target)}"]`);
        const cell = drawn ? tableEntryCell(drawn, direction, editor.caretX.current) : null;
        if (cell) return cell;
        continue;
      }
      const shown = [...(container?.querySelectorAll<HTMLElement>(`[data-block-id="${CSS.escape(target)}"] > .mount .block__editable`) ?? [])];
      const next = editableWithin(container, target) ?? (direction === 1 ? shown[0] : shown.at(-1));
      if (next) return next;
    }
    return null;
  };

  const moveCaret = (block: Block, direction: -1 | 1, element: HTMLElement): boolean => {
    const rect = caretRect(element);
    if (rect) editor.caretX.current = rect.left;
    const next = nextEditable(block.id, direction);
    if (!next) return editor.embed?.mount?.caretOut(direction, editor.caretX.current) ?? false;
    placeCaretNear(next, editor.caretX.current, direction === 1 ? "top" : "bottom");
    return true;
  };

  const runCommand = (block: Block, command: Command) => {
    if (!editor.slash) return;
    const { from, query, anchor } = editor.slash;
    const stripped = replaceRange(block.content, from, from + 1 + query.length, "");
    editor.setSlash(null);
    if (runSlashAction(editor, block, command, stripped, from, anchor)) return;
    runSlashKind(editor, block, command, stripped, from, anchor);
  };

  const onCrossBlockPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (editor.readOnly || event.defaultPrevented) return;
    const target = event.target instanceof Element ? event.target : (event.target as Node | null)?.parentElement;
    if ((target as HTMLElement | null)?.isContentEditable) return;
    const root = editor.blocksRef.current;
    if (!root) return;
    const ranges = selectedBlockRanges(root);
    if (ranges.length < 2) return;
    const firstBlock = (editor.latestTree?.current ?? editor.tree).by_id[ranges[0].blockId];
    const firstEditable = firstBlock ? editableWithin(root, firstBlock.id) : null;
    if (!firstBlock || !firstEditable) return;
    handleBlockPaste(editor, firstBlock, event, firstEditable);
  };

  return {
    onBlockChange: (block: Block, typed: InlineContent, text: string, element: HTMLElement, composing: boolean) =>
      handleBlockChange(editor, block, typed, text, element, composing),
    chooseMention: (block: Block, item: MentionItem) => chooseBlockMention(editor, block, item),
    applyBlockShortcut: (block: Block, element: HTMLElement) => applyMarkdownBlockShortcut(editor, block, element),
    onBlockPaste: (block: Block, event: ClipboardEvent<HTMLElement>) => handleBlockPaste(editor, block, event),
    onCrossBlockPaste,
    nextEditable,
    moveCaret,
    runCommand,
  };
}

/** What typing hands the keys: the menus' choices, the caret across lines. */
export type BlockTyping = ReturnType<typeof blockTyping>;
