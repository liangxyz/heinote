import { createId } from "../core/ids";
import { bodyBlock, createBlock, lineLink, orderedBlocks, withLineLink } from "../core/block-tree";
import type { Block } from "../core/types";
import { markdownToBlockTree } from "../features/editor/adapters";
import { duplicateSelection } from "../features/editor/composite";
import {
  appendFragment,
  deleteBlocks as deleteBlocksIn,
  moveBlocks as moveBlocksIn,
  ordersBetween,
  pageFromBlocks,
  unwrapPage,
} from "../features/editor/editor-commands";
import {
  blockIds,
  blockIn,
  change,
  composed,
  documentPage,
  pagesOf,
  refuse,
  shaped,
  writeTree,
  type HeiNoteCommands,
  type OpenedHost,
} from "./commands-shared";

type BlockCommandKeys =
  | "createBlock"
  | "updateBlock"
  | "deleteBlocks"
  | "duplicateBlocks"
  | "moveBlocks"
  | "groupBlocks"
  | "ungroupBlock"
  | "importMarkdown";

type BlockCommands = Pick<HeiNoteCommands, BlockCommandKeys>;

async function handleCreateBlock(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["createBlock"]>>[0]) {
  const h = await opened();
  const page = documentPage(h, input.page_id);
  const { tree } = composed(h, page);
  const anchors = [input.before_id, input.after_id, input.parent_block_id].filter((value) => value !== undefined);
  if (anchors.length > 1) refuse("bad_request", "Give one of before_id, after_id or parent_block_id, or none for the end of the page.");
  let parentId: string | null = null;
  let order: number;
  const anchorId = input.before_id ?? input.after_id;
  if (anchorId !== undefined) {
    const anchor = blockIn(tree, anchorId);
    parentId = anchor.parent_id;
    const siblings = orderedBlocks(tree, parentId);
    const at = siblings.findIndex((block) => block.id === anchor.id);
    const left = input.before_id !== undefined ? siblings[at - 1]?.order : anchor.order;
    const right = input.before_id !== undefined ? anchor.order : siblings[at + 1]?.order;
    order = ordersBetween(left, right, 1)[0];
  } else {
    if (input.parent_block_id !== undefined) parentId = blockIn(tree, input.parent_block_id).id;
    order = ordersBetween(orderedBlocks(tree, parentId).at(-1)?.order, undefined, 1)[0];
  }
  const id = createId("block");
  const block = shaped(h, input, createBlock(id, input.kind ?? "text", { parent_id: parentId, order }));
  return change(h, () => {
    writeTree(h, page, { mutations: [{ action: "put", block }] });
    return { page_id: page.id, block_id: id };
  });
}

async function handleUpdateBlock(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["updateBlock"]>>[0]) {
  const h = await opened();
  const page = documentPage(h, input.page_id);
  const current = composed(h, page);
  const original = blockIn(current.tree, input.block_id);
  const fields = Object.keys(input).filter((key) => !["page_id", "block_id", "expanded", "locked", "view"].includes(key));
  const shows = input.expanded !== undefined || input.locked !== undefined || input.view !== undefined;
  if (!fields.length && !shows) refuse("bad_request", "Say what to change.");
  // A page shown in place, or folded on its line: shown, folded or read
  // only here is its link's, in the page that holds it — as the block's
  // mark and menu do it (DocumentEditor `setShown`, `setLocked`). A view
  // pins one of a database's views on the link — a linked view — and
  // goes with the fold.
  const rowId = current.rows.get(original.id) ?? (lineLink(original) ? original.id : undefined);
  const holder = current.owner.get(original.id) ?? page.id;
  if (shows && !rowId) refuse("bad_request", "expanded and locked are a page's link's: block_id is a line holding nothing but a link to a page, or the block shown in place.");
  if (input.view) {
    const row = bodyBlock(pagesOf(h)[holder], rowId ?? "");
    const linked = row ? lineLink(row) : null;
    const target = linked?.page_id ? pagesOf(h)[linked.page_id] : undefined;
    if (target?.kind !== "database" || !target.database?.views.some((view) => view.id === input.view)) {
      refuse("bad_request", "view pins a database view's id on the linked database.");
    }
  }
  // The paragraph whole, as the editor puts one: a field taken away (a
  // card's address, once it is words again) is gone from it.
  const edited = fields.length ? shaped(h, input, original) : null;
  return change(h, () => {
    if (edited) writeTree(h, page, { mutations: [{ action: "put", block: edited }] });
    if (shows && rowId) {
      const row = bodyBlock(pagesOf(h)[holder], rowId);
      if (!row) refuse("not_found", "That row is no longer in its page.");
      const next: Block = withLineLink(row, (link) => {
        const shown = { ...link };
        if (input.expanded === true) shown.expanded = true;
        if (input.expanded === false) {
          delete shown.expanded;
          delete shown.locked;
          delete shown.view;
        }
        if (input.locked === true) shown.locked = true;
        if (input.locked === false) delete shown.locked;
        if (input.view) {
          shown.view = input.view;
          shown.expanded = true;
        }
        if (input.view === "") delete shown.view;
        return shown;
      });
      h.workspace.applyBlockMutations(holder, [{ action: "put", block: next }]);
    }
    return { page_id: page.id, block_id: rowId && shows && !fields.length ? rowId : original.id };
  });
}

async function handleDeleteBlocks(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["deleteBlocks"]>>[0]) {
  const h = await opened();
  const page = documentPage(h, input.page_id);
  const { tree } = composed(h, page);
  const ids = blockIds(tree, input.block_ids);
  return change(h, () => {
    writeTree(h, page, deleteBlocksIn(tree, ids, createId("block")));
    return { page_id: page.id, deleted_block_ids: ids };
  });
}

async function handleDuplicateBlocks(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["duplicateBlocks"]>>[0]) {
  const h = await opened();
  const page = documentPage(h, input.page_id);
  const current = composed(h, page);
  const ids = blockIds(current.tree, input.block_ids);
  // As the editor duplicates a selection (DocumentEditor
  // `duplicateSelected`): a block shown in place is copied as the page it
  // is, under its name; lines are copied in place, a link among them a
  // link to the same page.
  return change(h, () => {
    const { transaction, copies } = duplicateSelection(current, ids, {
      duplicatePage: h.workspace.duplicatePage,
      newId: () => createId("block"),
    });
    if (transaction) writeTree(h, page, transaction);
    return { page_id: page.id, block_ids: copies };
  });
}

async function handleMoveBlocks(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["moveBlocks"]>>[0]) {
  const h = await opened();
  const page = documentPage(h, input.page_id);
  const { tree } = composed(h, page);
  const ids = blockIds(tree, input.block_ids);
  const target = blockIn(tree, input.target_id);
  const edit = moveBlocksIn(tree, ids, { id: target.id, edge: input.position });
  if (!edit) refuse("bad_request", "Paragraphs cannot move into themselves or what is under them.");
  return change(h, () => {
    writeTree(h, page, edit);
    return { page_id: page.id, block_ids: ids };
  });
}

async function handleGroupBlocks(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["groupBlocks"]>>[0]) {
  const h = await opened();
  const page = documentPage(h, input.page_id);
  const { tree } = composed(h, page);
  const ids = blockIds(tree, input.block_ids);
  const result = pageFromBlocks(tree, ids, createId("page"));
  if (!result) refuse("bad_request", "Those paragraphs cannot become a block.");
  return change(h, () => {
    if (result.transaction) writeTree(h, page, result.transaction);
    if (input.title !== undefined && pagesOf(h)[result.pageId]) h.workspace.updatePage(result.pageId, { title: input.title });
    return { page_id: page.id, block_page_id: result.pageId };
  });
}

async function handleUngroupBlock(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["ungroupBlock"]>>[0]) {
  const h = await opened();
  const page = documentPage(h, input.page_id);
  const { tree } = composed(h, page);
  const block = blockIn(tree, input.block_id);
  const edit = unwrapPage(tree, block.id);
  if (!edit) refuse("bad_request", "That is not a block shown in place: block_id is the block's page id.");
  return change(h, () => {
    writeTree(h, page, edit);
    return { page_id: page.id };
  });
}

async function handleImportMarkdown(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["importMarkdown"]>>[0]) {
  const h = await opened();
  const page = documentPage(h, input.page_id);
  const { tree } = composed(h, page);
  const fragment = markdownToBlockTree(input.markdown, () => createId("block"));
  if (!Object.keys(fragment.by_id).length) refuse("bad_request", "markdown holds nothing to add.");
  return change(h, () => {
    writeTree(h, page, { mutations: appendFragment(tree, fragment) });
    return { page_id: page.id, block_ids: orderedBlocks(fragment).map((block) => block.id) };
  });
}

export function blockCommands(opened: OpenedHost): BlockCommands {
  return {
    createBlock: (input) => handleCreateBlock(opened, input),
    updateBlock: (input) => handleUpdateBlock(opened, input),
    deleteBlocks: (input) => handleDeleteBlocks(opened, input),
    duplicateBlocks: (input) => handleDuplicateBlocks(opened, input),
    moveBlocks: (input) => handleMoveBlocks(opened, input),
    groupBlocks: (input) => handleGroupBlocks(opened, input),
    ungroupBlock: (input) => handleUngroupBlock(opened, input),
    importMarkdown: (input) => handleImportMarkdown(opened, input),
  };
}
