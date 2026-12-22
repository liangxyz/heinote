import { useCallback, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { SemanticLocalOpInput } from "../../collaboration/client";
import type { ToastTone } from "../../components/Toast";
import { blockOrderBetween, lineLink, orderedBlocks, pageLine, pageName, withLineLink } from "../../core/block-tree";
import { createId } from "../../core/ids";
import { inlinePlainText, mountedLink, replaceRange, updateMentionAt, type DescribeMention, type ShownLink } from "../../core/inline-content";
import { applyTableWrites, normalizeSimpleTable, TABLE_BYTE_BUDGET, tableBytes, type TableWrite } from "../../core/simple-table";
import type { Block, BlockMutation, BlockTree, NotePage } from "../../core/types";
import type { PlatformClient } from "../../platform/client";
import { storedTable } from "../../platform/records";
import type { WorkspaceDocument, WorkspaceMutation } from "../../platform/workspace-document";
import { localExpandKey, type Composite } from "./composite";
import { soleLinkOffset, type StandaloneEditorOptions } from "./document-types";
import { deleteBlocks, updateBlockContent, type EditorTransaction } from "./editor-commands";
import { VIEW_ONLY, type EmbedOptions, type PendingFocus, type ShownRef } from "./editor-state";
import { LAND_EVENT, requestLanding } from "./landing";
import { homeOf, outsideLinks, type BlockReference } from "./mentions";

interface PageMountOpsParams {
  here: string;
  pages: Record<string, NotePage>;
  pagesRef: RefObject<Record<string, NotePage>>;
  tree: BlockTree;
  latestTree: RefObject<BlockTree>;
  composite: Composite;
  references: ReadonlyMap<string, readonly BlockReference[]>;
  embed: EmbedOptions | undefined;
  readOnly: boolean;
  historical: boolean;
  standaloneRef: RefObject<StandaloneEditorOptions | undefined>;
  standaloneUndoRef: RefObject<BlockTree[]>;
  standaloneRedoRef: RefObject<BlockTree[]>;
  linkSurface: { kind: "pane" | "peek"; paneId?: string };
  platform: PlatformClient | null;
  workspace: WorkspaceDocument | null;
  describeMention: DescribeMention;
  ownerOf(blockId: string): string;
  canMovePage(pageId: string, parentId: string | null): boolean;
  selectPage(pageId: string, options?: { pane?: string }): void;
  openInNewTab(pageId: string, paneId?: string): void;
  openInRightSplit(pageId: string): void;
  openPeek(pageId: string): void;
  movePage(pageId: string, parentId: string | null): void;
  applyBlockMutations(pageId: string, mutations: readonly BlockMutation[]): void;
  commitPageOps(pageId: string, ops: readonly SemanticLocalOpInput[], options?: { record?: boolean; fold?: boolean }): boolean;
  commitWrites(mutations: readonly WorkspaceMutation[], record?: boolean): void;
  execute(change: EditorTransaction | null, focus?: PendingFocus, options?: { cut?: readonly string[]; fold?: boolean }): void;
  setLocalExpanded: Dispatch<SetStateAction<ReadonlyMap<string, boolean>>>;
  toast(message: string, tone?: ToastTone): void;
}

function resolveLocalExpandTarget(
  ref: ShownRef,
  tree: BlockTree,
  composite: Composite,
  pages: Record<string, NotePage>,
  ownerOf: (blockId: string) => string,
): string | null {
  let holder: string | undefined;
  let blockId: string | undefined;
  let at = -1;
  if ("line" in ref) {
    holder = ownerOf(ref.line);
    blockId = ref.line;
    at = ref.at;
  } else {
    const drawn = tree.by_id[ref.row];
    if (drawn && lineLink(drawn)) {
      holder = ownerOf(ref.row);
      blockId = ref.row;
      at = soleLinkOffset(drawn.content);
    } else {
      holder = composite.owner.get(ref.row);
      blockId = composite.rows.get(ref.row);
      const row = holder && blockId ? pages[holder]?.block_tree?.by_id[blockId] : undefined;
      if (row) at = soleLinkOffset(row.content);
    }
  }
  return holder && blockId && at >= 0 ? localExpandKey(holder, blockId, at) : null;
}

function buildTableMutations(owner: string, blockId: string, writes: readonly TableWrite[], author: string): WorkspaceMutation[] {
  const base = ["pages", owner, "block_tree", "by_id", blockId, "table"];
  const mutations: WorkspaceMutation[] = writes.map((item): WorkspaceMutation => {
    if (item.kind === "row") {
      return item.row ? { type: "set", path: [...base, "rows", item.rowId], value: item.row } : { type: "delete", path: [...base, "rows", item.rowId] };
    }
    if (item.kind === "columns") return { type: "set", path: [...base, "columns"], value: item.columns };
    if (item.kind === "spans") return item.spans.length ? { type: "set", path: [...base, "spans"], value: item.spans } : { type: "delete", path: [...base, "spans"] };
    if (item.kind === "aligns") return Object.keys(item.aligns).length ? { type: "set", path: [...base, "aligns"], value: item.aligns } : { type: "delete", path: [...base, "aligns"] };
    if (item.kind === "colors") return Object.keys(item.colors).length ? { type: "set", path: [...base, "colors"], value: item.colors } : { type: "delete", path: [...base, "colors"] };
    return item.on ? { type: "set", path: [...base, item.which], value: true } : { type: "delete", path: [...base, item.which] };
  });
  return [
    ...mutations,
    { type: "set", path: ["pages", owner, "updated_at"], value: new Date().toISOString() },
    { type: "set", path: ["pages", owner, "updated_by"], value: author },
  ];
}

function useTableWrite(params: Pick<
  PageMountOpsParams,
  "pages" | "latestTree" | "readOnly" | "standaloneRef" | "standaloneUndoRef" | "standaloneRedoRef" | "platform" | "workspace" | "ownerOf" | "commitPageOps" | "commitWrites" | "toast"
>) {
  const {
    pages, latestTree, readOnly, standaloneRef, standaloneUndoRef, standaloneRedoRef,
    platform, workspace, ownerOf, commitPageOps, commitWrites, toast,
  } = params;

  return useCallback((block: Block, writes: readonly TableWrite[]): boolean => {
    if (readOnly || !writes.length) return false;
    if (standaloneRef.current) {
      const current = latestTree.current;
      const stored = current.by_id[block.id];
      if (stored?.kind !== "table") return false;
      const before = stored.table ?? normalizeSimpleTable(undefined);
      const afterTable = applyTableWrites(before, writes);
      const size = tableBytes(afterTable);
      if (size > TABLE_BYTE_BUDGET && size > tableBytes(before)) {
        toast("This table is full — turn it into a database to keep adding to it.", "error");
        return false;
      }
      const nextTree: BlockTree = { by_id: { ...current.by_id, [block.id]: { ...stored, table: afterTable } } };
      standaloneUndoRef.current.push(current);
      if (standaloneUndoRef.current.length > 40) standaloneUndoRef.current.shift();
      standaloneRedoRef.current = [];
      latestTree.current = nextTree;
      standaloneRef.current.onTreeChange(nextTree);
      return true;
    }
    if (!platform) return false;
    const live = workspace?.state.pages ?? pages;
    const owner = ownerOf(block.id);
    const stored = live[owner]?.block_tree?.by_id[block.id];
    if (stored?.kind !== "table") return false;
    const before = stored.table ?? normalizeSimpleTable(undefined);
    const afterTable = applyTableWrites(before, writes);
    const size = tableBytes(afterTable);
    if (size > TABLE_BYTE_BUDGET && size > tableBytes(before)) {
      toast("This table is full — turn it into a database to keep adding to it.", "error");
      return false;
    }
    const removedTableRows = writes
      .filter((item): item is Extract<TableWrite, { kind: "row" }> => item.kind === "row" && !item.row)
      .map((item) => item.rowId);
    const afterColIds = new Set(afterTable.columns.map((col) => col.id));
    const removedTableColumns = before.columns.map((col) => col.id).filter((colId) => !afterColIds.has(colId));
    if ((removedTableRows.length || removedTableColumns.length) && commitPageOps(owner, [{
      op: {
        type: "set_block_fields",
        blockId: block.id,
        patch: { table: storedTable(afterTable) },
        ...(removedTableRows.length ? { removedTableRows } : {}),
        ...(removedTableColumns.length ? { removedTableColumns } : {}),
      },
    }])) {
      return true;
    }
    commitWrites(buildTableMutations(owner, block.id, writes, platform.bootstrap.user.displayName));
    return true;
  }, [commitPageOps, commitWrites, latestTree, ownerOf, pages, platform, readOnly, standaloneRedoRef, standaloneRef, standaloneUndoRef, toast, workspace]);
}

function useMountVisibility(params: Pick<
  PageMountOpsParams,
  "pages" | "tree" | "composite" | "readOnly" | "historical" | "platform" | "workspace" | "ownerOf" | "commitWrites" | "execute" | "setLocalExpanded" | "toast"
>) {
  const { pages, tree, composite, readOnly, historical, platform, workspace, ownerOf, commitWrites, execute, setLocalExpanded, toast } = params;

  const setShown = useCallback((ref: ShownRef, shown: boolean) => {
    if (historical) {
      toast(VIEW_ONLY, "info");
      return;
    }
    if (readOnly) {
      const key = resolveLocalExpandTarget(ref, tree, composite, pages, ownerOf);
      if (key) {
        setLocalExpanded((prev) => {
          const next = new Map(prev);
          next.set(key, shown);
          return next;
        });
      }
      return;
    }
    if ("line" in ref) {
      const line = tree.by_id[ref.line];
      if (line) execute(updateBlockContent(tree, line.id, updateMentionAt(line.content, ref.at, (mention) => (
        mention.kind === "page" ? { kind: "page", page_id: mention.page_id, ...(shown ? { expanded: true } : {}) } : mention
      ))));
      return;
    }
    const fold = (link: ShownLink): ShownLink => (shown ? { ...link, expanded: true } : { kind: "page", page_id: link.page_id });
    const drawn = tree.by_id[ref.row];
    if (drawn && lineLink(drawn)) {
      execute(updateBlockContent(tree, drawn.id, withLineLink(drawn, fold).content));
      return;
    }
    const live = workspace?.state.pages ?? pages;
    const holder = composite.owner.get(ref.row);
    const rowId = composite.rows.get(ref.row);
    const row = holder && rowId ? live[holder]?.block_tree?.by_id[rowId] : undefined;
    if (!platform || !holder || !row || Boolean(lineLink(row)?.expanded) === shown) return;
    const next: Block = withLineLink(row, fold);
    commitWrites([
      { type: "set", path: ["pages", holder, "block_tree", "by_id", row.id], value: next },
      { type: "set", path: ["pages", holder, "updated_at"], value: new Date().toISOString() },
      { type: "set", path: ["pages", holder, "updated_by"], value: platform.bootstrap.user.displayName },
    ]);
  }, [commitWrites, composite, execute, historical, ownerOf, pages, platform, readOnly, setLocalExpanded, toast, tree, workspace]);

  const setLocked = useCallback((ref: ShownRef, locked: boolean) => {
    if (readOnly) {
      toast(VIEW_ONLY, "info");
      return;
    }
    if ("line" in ref) {
      const line = tree.by_id[ref.line];
      if (line) execute(updateBlockContent(tree, line.id, updateMentionAt(line.content, ref.at, (mention) => (
        mention.kind === "page" ? { ...mention, locked: locked || undefined } : mention
      ))));
      return;
    }
    const drawn = tree.by_id[ref.row];
    if (drawn && lineLink(drawn)) {
      execute(updateBlockContent(tree, drawn.id, withLineLink(drawn, (link) => ({ ...link, locked: locked || undefined })).content));
    }
  }, [execute, readOnly, toast, tree]);

  return { setShown, setLocked };
}

export function usePageMountOps(params: PageMountOpsParams) {
  const {
    here, pages, pagesRef, tree, composite, references, embed, standaloneRef, linkSurface,
    describeMention, ownerOf, canMovePage, selectPage, openInNewTab, openInRightSplit,
    openPeek, movePage, applyBlockMutations, execute, toast,
  } = params;

  const followLink = useCallback((pageId: string, full: boolean | "split-right" = false) => {
    if (!pagesRef.current[pageId]) return;
    if (standaloneRef.current?.onFollowLink) {
      standaloneRef.current.onFollowLink(pageId, Boolean(full));
      return;
    }
    if (full === "split-right") openInRightSplit(pageId);
    else if (full) openInNewTab(pageId, linkSurface.kind === "pane" ? linkSurface.paneId : undefined);
    else if (linkSurface.kind === "peek") openPeek(pageId);
    else selectPage(pageId, linkSurface.paneId ? { pane: linkSurface.paneId } : undefined);
  }, [linkSurface, openInNewTab, openInRightSplit, openPeek, pagesRef, selectPage, standaloneRef]);

  const { setShown, setLocked } = useMountVisibility(params);

  const removeMount = useCallback((block: Block, offset: number) => {
    const words = replaceRange(block.content, offset, offset + 1, "");
    if (inlinePlainText(words).trim()) execute(updateBlockContent(tree, block.id, words));
    else execute(deleteBlocks(tree, [block.id], createId("block")));
  }, [execute, tree]);

  const linksOf = useCallback((id: string): BlockReference[] => (
    outsideLinks(references, id, pages[id] ? homeOf(pages, id) : ownerOf(id))
  ), [ownerOf, pages, references]);

  const nameOf = useCallback((id: string) => (
    pages[id] ? pageName(pages[id], describeMention) : "Untitled"
  ), [describeMention, pages]);

  const mountsOf = useCallback((pageId: string): BlockReference[] => (references.get(pageId) ?? []).filter((reference) => {
    if (reference.pageId === ownerOf(pageId)) return false;
    if (!canMovePage(pageId, reference.pageId)) return false;
    const paragraph = pages[reference.pageId]?.block_tree?.by_id[reference.paragraphId];
    return Boolean(paragraph?.content.some((run) => run.mention?.kind === "page" && run.mention.page_id === pageId && run.mention.expanded));
  }), [canMovePage, ownerOf, pages, references]);

  const rehomeBlock = useCallback((blockId: string) => {
    const mount = mountsOf(blockId)[0];
    const target = mount ? pages[mount.pageId] : undefined;
    const paragraph = mount ? target?.block_tree?.by_id[mount.paragraphId] : undefined;
    if (!mount || !target?.block_tree || !paragraph) return;
    const shownLink = mountedLink(paragraph.content);
    const whole = shownLink?.kind === "page" && shownLink.page_id === blockId;
    const siblings = orderedBlocks(target.block_tree, paragraph.parent_id);
    const next = siblings[siblings.findIndex((block) => block.id === paragraph.id) + 1];
    const row = pageLine(createId("block"), blockId, {
      expanded: true,
      parent_id: paragraph.parent_id,
      order: whole ? paragraph.order : blockOrderBetween(target.block_tree, paragraph.parent_id, paragraph.id, next?.id),
    });
    const offset = paragraph.content.findIndex((run) => run.mention?.kind === "page" && run.mention.page_id === blockId);
    const at = paragraph.content.slice(0, Math.max(0, offset)).reduce((sum, run) => sum + run.text.length, 0);
    const mutations: BlockMutation[] = whole
      ? [{ action: "delete", blockId: paragraph.id }, { action: "put", block: row }]
      : [
        { action: "put", block: { ...paragraph, content: updateMentionAt(paragraph.content, at, (mention) => (
          mention.kind === "page" ? { kind: "page", page_id: mention.page_id } : mention
        )) } },
        { action: "put", block: row },
      ];
    execute(deleteBlocks(tree, [blockId], createId("block")), undefined, { cut: [blockId] });
    movePage(blockId, target.id);
    applyBlockMutations(target.id, mutations);
    toast(`Removed from this page — it stays in ${pageName(target)}`, "success");
  }, [applyBlockMutations, execute, mountsOf, movePage, pages, toast, tree]);

  const openParagraph = useCallback((reference: BlockReference) => {
    const onScreen = reference.pageId === here || (!embed && composite.sources.has(reference.pageId));
    requestLanding(onScreen ? here : reference.pageId, reference.paragraphId);
    if (onScreen) window.dispatchEvent(new Event(LAND_EVENT));
    else if (linkSurface.kind === "peek") openPeek(reference.pageId);
    else selectPage(reference.pageId, linkSurface.paneId ? { pane: linkSurface.paneId } : undefined);
  }, [composite, embed, here, linkSurface, openPeek, selectPage]);

  const writeTable = useTableWrite(params);

  return {
    followLink,
    setShown,
    setLocked,
    removeMount,
    linksOf,
    nameOf,
    mountsOf,
    rehomeBlock,
    openParagraph,
    writeTable,
  };
}
