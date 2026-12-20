import { useCallback, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { ToastTone } from "../../components/Toast";
import type { Rendered } from "../../core/block-layout";
import { createBlock, descendantsOf, lineLink, orderedBlocks, pageLine, pageName } from "../../core/block-tree";
import { createId } from "../../core/ids";
import { inTrash, spaceOfPage } from "../../core/page-tree";
import { tableFromCells } from "../../core/simple-table";
import type { Block, BlockMutation, BlockTree, NotePage } from "../../core/types";
import { rectOf, type AnchorRect } from "../../hooks/useAnchoredPosition";
import type { PlatformClient } from "../../platform/client";
import type { WorkspaceDocument, WorkspaceMutation } from "../../platform/workspace-document";
import type { DescribeMention } from "../../core/inline-content";
import type { WorkspaceStateStore } from "../../app/workspace-store";
import { databaseFromList, databaseFromTable, isList, listRefusal, type ConversionIds } from "../database/convert";
import { markFresh } from "../database/fresh";
import { readBlocks, textToBlocks, type CopiedBlocks } from "./block-clipboard";
import { duplicateSelection, storedFragment, type Composite } from "./composite";
import {
  appendFragment,
  applyEditorTransaction,
  deleteBlocks,
  extractFragment,
  insertBlockAfter,
  pageFromBlocks,
  pageSpan,
  reidentify,
  topLevelBlocks,
  type EditorTransaction,
} from "./editor-commands";
import type { PendingFocus } from "./editor-state";
import type { FormatState } from "./FormatToolbar";
import type { BlockTextRange, PendingTextSelection } from "./selection";
import { readGrid } from "./table-clipboard";

interface BlockSelectionOpsParams {
  page: NotePage;
  tree: BlockTree;
  rows: readonly Rendered[];
  composite: Composite;
  readOnly: boolean;
  platform: PlatformClient | null;
  workspace: WorkspaceDocument | null;
  store: WorkspaceStateStore;
  spaces: Record<string, { role?: string; knowledgeBase?: unknown } | undefined>;
  blocksRef: RefObject<HTMLDivElement | null>;
  pendingTextSelection: RefObject<PendingTextSelection | null>;
  describeMention: DescribeMention;
  ownerOf(blockId: string): string;
  canEdit(pageId: string): boolean;
  canMovePage(pageId: string, parentId: string | null): boolean;
  duplicatePage(pageId: string): string | null;
  movePage(pageId: string, parentId: string | null): void;
  applyBlockMutations(pageId: string, mutations: readonly BlockMutation[]): void;
  write(change: EditorTransaction, options?: { cut?: readonly string[]; record?: boolean; fold?: boolean; extra?: readonly WorkspaceMutation[] }): EditorTransaction | null;
  execute(change: EditorTransaction | null, focus?: PendingFocus, options?: { cut?: readonly string[]; fold?: boolean }): void;
  setBlockSelection: Dispatch<SetStateAction<{ anchor: string; focus: string } | null>>;
  setBlockMenu: Dispatch<SetStateAction<{ ids: string[]; anchor: AnchorRect } | null>>;
  setFormat: Dispatch<SetStateAction<FormatState | null>>;
  setMoveTo: Dispatch<SetStateAction<{ ids: string[]; anchor: AnchorRect } | null>>;
  toast(message: string, tone?: ToastTone): void;
}

function filterBlockedCutSubtrees(
  blocks: BlockTree,
  pages: Record<string, NotePage>,
  pageId: string,
  canMovePage: (pageId: string, parentId: string | null) => boolean,
  toast: (message: string, tone?: ToastTone) => void,
): BlockTree {
  const targetSpace = spaceOfPage(pages, pageId);
  const blockedIds = new Set<string>();
  for (const block of Object.values(blocks.by_id)) {
    const link = lineLink(block);
    const moved = link?.expanded ? pages[link.page_id] : undefined;
    if (moved && spaceOfPage(pages, moved.id) !== targetSpace && !canMovePage(moved.id, pageId)) {
      blockedIds.add(block.id);
    }
  }
  if (!blockedIds.size) return blocks;
  let changed = true;
  while (changed) {
    changed = false;
    for (const block of Object.values(blocks.by_id)) {
      if (!blockedIds.has(block.id) && block.parent_id && blockedIds.has(block.parent_id)) {
        blockedIds.add(block.id);
        changed = true;
      }
    }
  }
  toast("不能跨空间移动子页面，请使用「拷贝到…」", "info");
  return {
    by_id: Object.fromEntries(Object.entries(blocks.by_id).filter(([id]) => !blockedIds.has(id))),
  };
}

function buildDatabaseConversion(
  tree: BlockTree,
  tops: readonly Block[],
  holder: string,
  platform: PlatformClient,
  describeMention: DescribeMention,
) {
  const table = tops[0].kind === "table" ? tops[0] : undefined;
  const stamp = { now: new Date().toISOString(), author: platform.bootstrap.user.displayName };
  const ids: ConversionIds = {
    page: (kind) => createId(kind),
    block: () => createId("block"),
    property: () => createId("property"),
    view: () => createId("view"),
    column: () => createId("col"),
    row: () => createId("row"),
  };
  const made = table ? databaseFromTable(table, holder, ids, stamp) : databaseFromList(tree, tops, holder, ids, stamp, describeMention);
  const database = made[0];
  const rowId = createId("block");
  const mutations: BlockMutation[] = [
    ...tops.flatMap((top) => [top, ...descendantsOf(tree, top.id)]).map((block) => ({ action: "delete" as const, blockId: block.id })),
    { action: "put", block: pageLine(rowId, database.id, { parent_id: tops[0].parent_id, order: tops[0].order, expanded: true }) },
  ];
  const placed = applyEditorTransaction(tree, { mutations });
  if (orderedBlocks(placed, tops[0].parent_id).at(-1)?.id === rowId) {
    const trailing = insertBlockAfter(placed, rowId, createId("block"));
    if (trailing) mutations.push(...trailing.mutations);
  }
  return { database, made, mutations };
}

function useMoveToOps(params: Pick<
  BlockSelectionOpsParams,
  "page" | "tree" | "composite" | "workspace" | "store" | "spaces" | "canEdit" | "canMovePage" | "movePage" | "applyBlockMutations" | "execute" | "setBlockSelection" | "setMoveTo" | "toast"
> & { anchorFor(blockId: string): AnchorRect | null }) {
  const {
    page, tree, composite, workspace, store, spaces, canEdit, canMovePage,
    movePage, applyBlockMutations, execute, setBlockSelection, setMoveTo, toast, anchorFor,
  } = params;

  const openMoveTo = useCallback((ids: readonly string[]) => {
    const anchor = ids[0] ? anchorFor(ids[0]) : null;
    if (anchor) setMoveTo({ ids: [...ids], anchor });
  }, [anchorFor, setMoveTo]);

  const movingPages = useCallback((ids: readonly string[]): string[] => (
    topLevelBlocks(tree, ids).filter((block) => composite.rows.has(block.id)).map((block) => block.id)
  ), [composite, tree]);

  const moveTargets = useCallback((ids: readonly string[]) => {
    const pages = store.getState().pages;
    const moving = movingPages(ids);
    const carried = new Set(moving);
    const reachable = (candidate: NotePage) => {
      const seen = new Set<string>();
      let cursor: NotePage | undefined = candidate;
      while (cursor && !seen.has(cursor.id)) {
        if (cursor.archived || cursor.purging || carried.has(cursor.id)) return false;
        seen.add(cursor.id);
        cursor = cursor.parent_id ? pages[cursor.parent_id] : undefined;
      }
      return true;
    };
    const here = spaceOfPage(pages, page.id);
    const ownsHere = !here || spaces[here]?.role === "owner";
    return Object.values(pages).filter((candidate) => {
      const there = spaceOfPage(pages, candidate.id);
      const sameSpace = there === here;
      const ownsThere = !there || spaces[there]?.role === "owner";
      const crossesLibrary = !sameSpace && Boolean((here && spaces[here]?.knowledgeBase) || (there && spaces[there]?.knowledgeBase));
      return candidate.kind === "document"
        && !composite.sources.has(candidate.id)
        && reachable(candidate)
        && canEdit(candidate.id)
        && (sameSpace || (!crossesLibrary && ownsHere && ownsThere))
        && moving.every((pageId) => canMovePage(pageId, candidate.id));
    });
  }, [canEdit, canMovePage, composite, movingPages, page.id, spaces, store]);

  const moveToPage = useCallback((ids: readonly string[], targetId: string) => {
    const pages = store.getState().pages;
    const target = pages[targetId];
    const tops = topLevelBlocks(tree, ids);
    if (!target?.block_tree || !tops.length) return;
    const blocks = new Set(tops.filter((block) => composite.rows.has(block.id)).map((block) => block.id));
    for (const pageId of movingPages(ids)) movePage(pageId, targetId);
    const lines = tops.filter((block) => !blocks.has(block.id)).map((block) => block.id);
    if (lines.length) {
      const fragment = storedFragment(composite, extractFragment(tree, lines));
      execute(deleteBlocks(tree, lines, createId("block")), undefined, { cut: lines });
      const latest = (workspace?.state.pages ?? pages)[targetId] ?? target;
      applyBlockMutations(targetId, appendFragment(latest.block_tree!, fragment));
    }
    setBlockSelection(null);
    toast(`Moved to ${pageName(target)}`, "success");
  }, [applyBlockMutations, composite, execute, movePage, movingPages, setBlockSelection, store, toast, tree, workspace]);

  return { openMoveTo, movingPages, moveTargets, moveToPage };
}

function usePasteAndFrameOps(params: Pick<
  BlockSelectionOpsParams,
  "page" | "tree" | "composite" | "store" | "blocksRef" | "pendingTextSelection" | "ownerOf" | "canMovePage" | "movePage" | "execute" | "toast"
>) {
  const { page, tree, composite, store, blocksRef, pendingTextSelection, ownerOf, canMovePage, movePage, execute, toast } = params;

  const adoptCutPages = useCallback((incoming: CopiedBlocks | null, fragment: BlockTree, at: string | null) => {
    if (!incoming?.cut) return;
    const pages = store.getState().pages;
    const holder = at ? ownerOf(at) : page.id;
    for (const block of Object.values(fragment.by_id)) {
      const link = lineLink(block);
      const moved = link?.expanded ? pages[link.page_id] : undefined;
      if (moved && !inTrash(pages, moved.id) && moved.parent_id !== holder) movePage(moved.id, holder);
    }
  }, [movePage, ownerOf, page.id, store]);

  const pastedBlocks = useCallback((data: DataTransfer): { incoming: CopiedBlocks | null; fragment: BlockTree } | null => {
    const incoming = readBlocks(data);
    const grid = incoming ? null : readGrid(data, false);
    const tableId = createId("block");
    const table = grid ? { by_id: { [tableId]: createBlock(tableId, "table", {
      table: tableFromCells(grid.rows, (kind) => createId(kind === "column" ? "col" : "row"), { headerRow: grid.header, spans: grid.spans, aligns: grid.aligns, colors: grid.colors }),
    }) } } : null;
    const blocks = incoming?.tree ?? table ?? textToBlocks(data.getData("text/plain"), () => createId("block"));
    if (!blocks) return null;
    const pages = store.getState().pages;
    const cleaned = incoming?.cut ? filterBlockedCutSubtrees(blocks, pages, page.id, canMovePage, toast) : blocks;
    const keep = (block: Block) => Boolean(incoming?.cut && block.kind === "page" && pages[block.id] && !composite.sources.has(block.id));
    return { incoming, fragment: reidentify(cleaned, () => createId("block"), keep) };
  }, [canMovePage, composite, page.id, store, toast]);

  const flashFrame = useCallback((id: string) => {
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
      const frame = blocksRef.current?.querySelector<HTMLElement>(`[data-frame-of="${CSS.escape(id)}"]`);
      if (!frame) return;
      frame.classList.add("is-flash");
      window.setTimeout(() => frame.classList.remove("is-flash"), 1800);
    }));
  }, [blocksRef]);

  const makeBlock = useCallback((ids: readonly string[], ranges?: BlockTextRange[]): string | null => {
    const result = pageFromBlocks(tree, ids, createId("page"));
    if (!result) return null;
    if (result.transaction) {
      if (ranges?.length) pendingTextSelection.current = { ranges, forceIds: [] };
      execute(result.transaction);
    }
    flashFrame(result.pageId);
    return result.pageId;
  }, [execute, flashFrame, pendingTextSelection, tree]);

  return { adoptCutPages, pastedBlocks, flashFrame, makeBlock };
}

export function useBlockSelectionOps(params: BlockSelectionOpsParams) {
  const {
    tree, rows, composite, readOnly, platform, blocksRef,
    describeMention, ownerOf, duplicatePage, write, execute,
    setBlockSelection, setBlockMenu, setFormat, toast,
  } = params;

  const anchorFor = useCallback((blockId: string): AnchorRect | null => {
    const row = blocksRef.current?.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(blockId)}"] > :is(.block__content, .mount, .db-frame)`);
    return row ? rectOf(row) : null;
  }, [blocksRef]);

  const deleteSelected = useCallback((ids: readonly string[], options: { cut?: boolean } = {}) => {
    const tops = topLevelBlocks(tree, ids);
    if (!tops.length) return;
    const chosen = new Set(ids);
    const first = rows.findIndex((row) => chosen.has(row.block.id));
    const gone = new Set(ids);
    const after = rows.slice(first + 1).find((row) => !gone.has(row.block.id) && !tops.some((top) => row.block.parent_id === top.id));
    const fallback = rows[first - 1]?.block.id ?? after?.block.id ?? null;
    execute(deleteBlocks(tree, ids, createId("block")), undefined, options.cut ? { cut: ids } : {});
    setBlockSelection(fallback ? { anchor: fallback, focus: fallback } : null);
  }, [execute, rows, setBlockSelection, tree]);

  const databaseReady = useCallback((blockIds: readonly string[]): boolean => {
    const tops = topLevelBlocks(tree, blockIds);
    return !readOnly && ((tops.length === 1 && tops[0].kind === "table") || isList(tops));
  }, [readOnly, tree]);

  const convertToDatabase = useCallback((blockIds: readonly string[]) => {
    if (readOnly || !platform || !databaseReady(blockIds)) return;
    const tops = topLevelBlocks(tree, blockIds);
    const table = tops[0].kind === "table" ? tops[0] : undefined;
    const span = pageSpan(tree, tops.map((top) => top.id));
    if (!span || span.blocks.length !== tops.length) {
      toast("Only lines that stand together can become a database.", "error");
      return;
    }
    const refusal = table ? null : listRefusal(tree, tops);
    if (refusal) {
      toast(refusal, "error");
      return;
    }
    const { database, made, mutations } = buildDatabaseConversion(tree, tops, ownerOf(tops[0].id), platform, describeMention);
    setBlockSelection(null);
    setBlockMenu(null);
    setFormat(null);
    markFresh(database.id);
    write({ mutations }, {
      extra: made.map((item): WorkspaceMutation => ({ type: "set", path: ["pages", item.id], value: item })),
    });
  }, [databaseReady, describeMention, ownerOf, platform, readOnly, setBlockMenu, setBlockSelection, setFormat, toast, tree, write]);

  const duplicateSelected = useCallback((ids: readonly string[], options: { select?: boolean } = {}) => {
    const { transaction, copies } = duplicateSelection(composite, ids, { duplicatePage, newId: () => createId("block") });
    if (transaction) execute(transaction);
    if (options.select === false) return;
    const [first, last] = [copies[0], copies.at(-1)];
    if (first && last) setBlockSelection({ anchor: first, focus: last });
  }, [composite, duplicatePage, execute, setBlockSelection]);

  const moveOps = useMoveToOps({ ...params, anchorFor });
  const pasteAndFrame = usePasteAndFrameOps(params);

  return {
    anchorFor, deleteSelected, databaseReady, convertToDatabase, duplicateSelected,
    ...moveOps, ...pasteAndFrame,
  };
}
