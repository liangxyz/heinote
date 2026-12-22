import { useCallback, useEffect, useLayoutEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import { stopTextHistory, type SemanticLocalOpInput } from "../../collaboration/client";
import { transformSelection } from "../../collaboration/ot/page";
import type { PageOp } from "../../collaboration/protocol";
import { createBlock, lineLink, orderedBlocks } from "../../core/block-tree";
import { createId } from "../../core/ids";
import { inlinePlainText, type DescribeMention } from "../../core/inline-content";
import type { TypingResume } from "../../core/inline-markdown";
import { consumeFresh } from "../database/fresh";
import { editableHtml } from "./block-html";
import { writeEditableHtml } from "./editable-dom";
import { repaintMentions } from "./mentions";
import type { BlockTree, NotePage } from "../../core/types";
import type { PlatformClient } from "../../platform/client";
import type { WorkspaceDocument, WorkspaceMutation } from "../../platform/workspace-document";
import { composeTree, extractSinglePageOps, routeTransaction, type Composite, type ShowInPlace } from "./composite";
import { applyEditorTransaction, withoutEmptyPages, type EditorTransaction } from "./editor-commands";
import type { EmbedOptions, PendingFocus } from "./editor-state";
import { HISTORY_REPLAY_EVENT, SELECT_BLOCK_EVENT } from "./history-cursor";
import {
  clearSearchHighlight,
  findMatchRanges,
  flashSearchHighlight,
  LAND_EVENT,
  scrollToLandingTarget,
  takeLanding,
} from "./landing";
import { editableWithin, focusAtEnd, focusRange, rowsWithin, scrollCaretIntoView, selectRanges, selectionPoints, type PendingTextSelection } from "./selection";
import type { SelectedToken, StandaloneEditorOptions, SubtreeEditorOptions } from "./document-types";

interface EditorPersistenceParams {
  page: NotePage;
  pages: Record<string, NotePage>;
  composite: Composite;
  tree: BlockTree;
  latestTree: RefObject<BlockTree>;
  embed: EmbedOptions | undefined;
  readOnly: boolean;
  subtreeRootId: string | undefined;
  standaloneRef: RefObject<StandaloneEditorOptions | undefined>;
  showInPlace: ShowInPlace;
  platform: PlatformClient | null;
  workspace: WorkspaceDocument | null;
  blocksRef: RefObject<HTMLDivElement | null>;
  pendingFocus: RefObject<PendingFocus | null>;
  progressiveRef: RefObject<{ pageId: string; hasMore: boolean }>;
  ensureAllRendered(): void;
  commitPageOps(pageId: string, ops: readonly SemanticLocalOpInput[], options?: { record?: boolean; fold?: boolean }): boolean;
  commitWrites(mutations: readonly WorkspaceMutation[], record?: boolean): void;
  undo(): boolean;
  redo(): boolean;
  canUndo(): boolean;
  canRedo(): boolean;
  closeMenus(): void;
  setBlockSelection: Dispatch<SetStateAction<{ anchor: string; focus: string } | null>>;
}

function useEditorLanding(
  pageId: string,
  embed: EmbedOptions | undefined,
  tree: BlockTree,
  compositeRows: ReadonlyMap<string, string>,
  blocksRef: RefObject<HTMLDivElement | null>,
  progressiveRef: RefObject<{ pageId: string; hasMore: boolean }>,
  ensureAllRendered: () => void,
) {
  const rowFlashTimers = useRef(new WeakMap<HTMLElement, number>());
  useEffect(() => {
    if (embed) return;
    const drawnAs = (id: string): string | null => {
      if (tree.by_id[id]) return id;
      const row = Object.values(tree.by_id).find((block) => lineLink(block)?.page_id === id);
      if (row) return row.id;
      for (const [childPageId, rowId] of compositeRows) {
        if (rowId === id && tree.by_id[childPageId]) return childPageId;
      }
      return null;
    };
    const land = () => {
      const pane = blocksRef.current?.closest<HTMLElement>(".workspace-pane");
      if (pane && !pane.classList.contains("is-focused")) return;
      const landing = takeLanding(pageId, (id) => drawnAs(id) !== null);
      const blockId = landing ? drawnAs(landing.blockId) : null;
      if (!blockId) return;
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
        const container = blocksRef.current;
        const findRow = () => rowsWithin(container).find((item) => item.dataset.blockId === blockId)
          ?? container?.querySelector<HTMLElement>(`[data-frame-of="${CSS.escape(blockId)}"]`);
        let row = findRow();
        if (!row && progressiveRef.current.hasMore) {
          ensureAllRendered();
          row = findRow();
        }
        if (!row) return;
        const ranges = landing?.query ? findMatchRanges(row, landing.query) : [];
        scrollToLandingTarget(row, ranges);
        const prevTimer = rowFlashTimers.current.get(row);
        if (prevTimer !== undefined) window.clearTimeout(prevTimer);
        row.classList.remove("is-flash");
        void row.offsetWidth;
        row.classList.add("is-flash");
        const timer = window.setTimeout(() => {
          row.classList.remove("is-flash");
          rowFlashTimers.current.delete(row);
        }, 1800);
        rowFlashTimers.current.set(row, timer);
        if (ranges.length) flashSearchHighlight(ranges);
        else clearSearchHighlight();
      }));
    };
    land();
    window.addEventListener(LAND_EVENT, land);
    return () => window.removeEventListener(LAND_EVENT, land);
  }, [blocksRef, compositeRows, embed, ensureAllRendered, pageId, progressiveRef, tree]);
}

function useEditorWindowEvents(
  blocksRef: RefObject<HTMLDivElement | null>,
  pendingFocus: RefObject<PendingFocus | null>,
  readOnly: boolean,
  closeMenus: () => void,
  setBlockSelection: Dispatch<SetStateAction<{ anchor: string; focus: string } | null>>,
) {
  useEffect(() => {
    const onCaretShift = (event: Event) => {
      const detail = (event as CustomEvent<{ pageId?: string; ops?: PageOp[] }>).detail;
      if (!detail?.ops?.length || !blocksRef.current) return;
      const active = document.activeElement;
      if (!(active instanceof HTMLElement) || !blocksRef.current.contains(active)) return;
      const currentSel = selectionPoints();
      if (!currentSel) return;
      const shifted = transformSelection(currentSel, detail.ops);
      if (shifted.focus.blockId !== currentSel.focus.blockId) {
        pendingFocus.current = { id: shifted.focus.blockId, start: shifted.focus.offset, end: shifted.focus.offset };
        requestAnimationFrame(() => {
          const el = editableWithin(blocksRef.current, shifted.focus.blockId);
          if (el) focusRange(el, shifted.focus.offset, shifted.focus.offset);
        });
      }
    };
    window.addEventListener("notes:collaboration-caret-shift", onCaretShift);
    return () => window.removeEventListener("notes:collaboration-caret-shift", onCaretShift);
  }, [blocksRef, pendingFocus]);

  useEffect(() => {
    window.addEventListener(HISTORY_REPLAY_EVENT, closeMenus);
    return () => window.removeEventListener(HISTORY_REPLAY_EVENT, closeMenus);
  }, [closeMenus]);

  useEffect(() => {
    const root = blocksRef.current;
    if (!root || readOnly) return;
    const onSelect = (event: Event) => {
      const ids = event instanceof CustomEvent && Array.isArray(event.detail)
        ? event.detail.filter((id): id is string => typeof id === "string")
        : [];
      const last = ids.at(-1);
      if (ids[0] && last) setBlockSelection({ anchor: ids[0], focus: last });
    };
    root.addEventListener(SELECT_BLOCK_EVENT, onSelect);
    return () => root.removeEventListener(SELECT_BLOCK_EVENT, onSelect);
  }, [blocksRef, readOnly, setBlockSelection]);
}

export function useStandaloneFocusEffects(params: {
  pageId: string;
  readOnly: boolean;
  mobileBrowseEnabled: boolean;
  blocksEditable: boolean;
  standalone: StandaloneEditorOptions | undefined;
  subtree: SubtreeEditorOptions | undefined;
  subtreeRootId: string | undefined;
  latestTree: RefObject<BlockTree>;
  blocksRef: RefObject<HTMLDivElement | null>;
  pendingFocus: RefObject<PendingFocus | null>;
  setSelectedToken: Dispatch<SetStateAction<SelectedToken | null>>;
  setFocusedBlockId: Dispatch<SetStateAction<string | null>>;
  setEditingMode: Dispatch<SetStateAction<"block" | "title" | null>>;
}) {
  const {
    pageId, readOnly, mobileBrowseEnabled, blocksEditable, standalone, subtree, subtreeRootId,
    latestTree, blocksRef, pendingFocus, setSelectedToken, setFocusedBlockId, setEditingMode,
  } = params;

  useEffect(() => {
    if (!(standalone?.autoFocus || subtree?.autoFocus) || readOnly) return;
    const first = orderedBlocks(latestTree.current)[0];
    if (!first) return;
    if (mobileBrowseEnabled) {
      pendingFocus.current = { id: first.id, start: inlinePlainText(first.content).length };
      setSelectedToken(null);
      setFocusedBlockId(first.id);
      setEditingMode("block");
      return;
    }
    const frame = requestAnimationFrame(() => {
      const element = editableWithin(blocksRef.current, first.id);
      if (element) focusAtEnd(element);
    });
    return () => cancelAnimationFrame(frame);
  }, [blocksRef, latestTree, mobileBrowseEnabled, pageId, pendingFocus, readOnly, setEditingMode, setFocusedBlockId, setSelectedToken, standalone?.autoFocus, subtree?.autoFocus, subtreeRootId]);

  const focusRequestNonce = standalone?.focusRequest?.nonce;
  const focusRequestBlockId = standalone?.focusRequest?.blockId;
  useEffect(() => {
    if (!focusRequestNonce || readOnly) return;
    const target = (focusRequestBlockId ? latestTree.current.by_id[focusRequestBlockId] : undefined)
      ?? orderedBlocks(latestTree.current)[0];
    if (!target) return;
    if (mobileBrowseEnabled && !blocksEditable) {
      pendingFocus.current = { id: target.id, start: inlinePlainText(target.content).length };
      setSelectedToken(null);
      setFocusedBlockId(target.id);
      setEditingMode("block");
      return;
    }
    const frame = requestAnimationFrame(() => {
      const element = editableWithin(blocksRef.current, target.id);
      if (element) focusAtEnd(element);
    });
    return () => cancelAnimationFrame(frame);
  }, [blocksEditable, blocksRef, focusRequestBlockId, focusRequestNonce, latestTree, mobileBrowseEnabled, pendingFocus, readOnly, setEditingMode, setFocusedBlockId, setSelectedToken]);
}

function useStandaloneUndoRedo(
  pageId: string,
  latestTree: RefObject<BlockTree>,
  pendingFocus: RefObject<PendingFocus | null>,
  standaloneRef: RefObject<StandaloneEditorOptions | undefined>,
  undo: () => boolean,
  redo: () => boolean,
  canUndo: () => boolean,
  canRedo: () => boolean,
) {
  const standaloneUndoRef = useRef<BlockTree[]>([]);
  const standaloneRedoRef = useRef<BlockTree[]>([]);

  useEffect(() => {
    standaloneUndoRef.current = [];
    standaloneRedoRef.current = [];
  }, [pageId]);

  const effectiveCanUndo = useCallback(() => (standaloneRef.current ? standaloneUndoRef.current.length > 0 : canUndo()), [canUndo, standaloneRef]);
  const effectiveCanRedo = useCallback(() => (standaloneRef.current ? standaloneRedoRef.current.length > 0 : canRedo()), [canRedo, standaloneRef]);

  const effectiveUndo = useCallback(() => {
    if (!standaloneRef.current) return undo();
    const prev = standaloneUndoRef.current.pop();
    if (!prev) return false;
    standaloneRedoRef.current.push(latestTree.current);
    latestTree.current = prev;
    const first = orderedBlocks(prev)[0];
    if (first) pendingFocus.current = { id: first.id, start: inlinePlainText(first.content).length, force: true };
    standaloneRef.current.onTreeChange(prev);
    return true;
  }, [latestTree, pendingFocus, standaloneRef, undo]);

  const effectiveRedo = useCallback(() => {
    if (!standaloneRef.current) return redo();
    const next = standaloneRedoRef.current.pop();
    if (!next) return false;
    standaloneUndoRef.current.push(latestTree.current);
    latestTree.current = next;
    const first = orderedBlocks(next)[0];
    if (first) pendingFocus.current = { id: first.id, start: inlinePlainText(first.content).length, force: true };
    standaloneRef.current.onTreeChange(next);
    return true;
  }, [latestTree, pendingFocus, redo, standaloneRef]);

  return { standaloneUndoRef, standaloneRedoRef, effectiveCanUndo, effectiveCanRedo, effectiveUndo, effectiveRedo };
}

export function useDocumentFocusSync(params: {
  page: NotePage;
  pages: Record<string, NotePage>;
  pagesRef: RefObject<Record<string, NotePage>>;
  tree: BlockTree;
  readOnly: boolean;
  mobile: boolean;
  mobileBrowseEnabled: boolean;
  blocksEditable: boolean;
  embed: EmbedOptions | undefined;
  standalone: StandaloneEditorOptions | undefined;
  subtreeRootId: string | undefined;
  sharePageId: string | null;
  hasMoreItems: boolean;
  visibleCount: number;
  blocksRef: RefObject<HTMLDivElement | null>;
  titleRef: RefObject<HTMLElement | null>;
  pendingFocus: RefObject<PendingFocus | null>;
  pendingTextSelection: RefObject<PendingTextSelection | null>;
  resume: RefObject<(TypingResume & { blockId: string }) | null>;
  describeMention: DescribeMention;
  showAll(pageId?: string): void;
}) {
  const {
    page, pages, pagesRef, tree, readOnly, mobile, mobileBrowseEnabled, blocksEditable,
    embed, standalone, subtreeRootId, sharePageId, hasMoreItems, visibleCount,
    blocksRef, titleRef, pendingFocus, pendingTextSelection, resume, describeMention, showAll,
  } = params;

  useLayoutEffect(() => {
    const textSelection = pendingTextSelection.current;
    if (textSelection) {
      if (hasMoreItems && textSelection.ranges.some((range) => !editableWithin(blocksRef.current, range.blockId))) {
        showAll(page.id);
        return;
      }
      pendingTextSelection.current = null;
      for (const blockId of textSelection.forceIds) {
        const element = editableWithin(blocksRef.current, blockId);
        const block = tree.by_id[blockId];
        if (element && block) writeEditableHtml(element, editableHtml(block, describeMention));
      }
      selectRanges(blocksRef.current, textSelection.ranges);
      return;
    }
    const focus = pendingFocus.current;
    if (!focus) return;
    if (mobileBrowseEnabled && !blocksEditable) return;
    const element = editableWithin(blocksRef.current, focus.id);
    if (!element) {
      if (hasMoreItems && tree.by_id[focus.id]) showAll(page.id);
      else pendingFocus.current = null;
      return;
    }
    pendingFocus.current = null;
    const forced = tree.by_id[focus.id];
    if (focus.force && forced) writeEditableHtml(element, editableHtml(forced, describeMention));
    focusRange(element, focus.start, focus.end ?? focus.start);
    scrollCaretIntoView(element);
  }, [blocksEditable, blocksRef, describeMention, hasMoreItems, mobileBrowseEnabled, page.id, pendingFocus, pendingTextSelection, showAll, tree, visibleCount]);

  useLayoutEffect(() => {
    pagesRef.current = pages;
    if (blocksRef.current) repaintMentions(blocksRef.current, describeMention);
  }, [blocksRef, describeMention, pages, pagesRef]);

  useEffect(() => {
    const letGo = (event: PointerEvent) => {
      if ((event.target as Element | null)?.closest(".mobile-edit-bar, .bottom-sheet")) return;
      resume.current = null;
    };
    document.addEventListener("pointerdown", letGo, true);
    return () => document.removeEventListener("pointerdown", letGo, true);
  }, [resume]);

  const caretClaimed = useRef(false);
  const titleAutoFocusRef = useRef({ embed, standalone, subtreeRootId, title: page.title, blockTree: page.block_tree });
  titleAutoFocusRef.current = { embed, standalone, subtreeRootId, title: page.title, blockTree: page.block_tree };
  useEffect(() => {
    const cur = titleAutoFocusRef.current;
    if (readOnly || cur.embed || cur.standalone || cur.subtreeRootId || cur.title || sharePageId || !cur.blockTree) return;
    if (caretClaimed.current) return;
    if (mobile && !consumeFresh(page.id)) return;
    const blocks = Object.values(cur.blockTree.by_id);
    if (blocks.length > 1 || blocks.some((block) => inlinePlainText(block.content))) return;
    caretClaimed.current = true;
    titleRef.current?.focus();
  }, [mobile, page.id, readOnly, sharePageId, titleRef]);
  const claimCaret = useCallback(() => { caretClaimed.current = true; }, []);
  useEffect(() => { caretClaimed.current = false; }, [page.id]);

  return { claimCaret };
}

export function useEditorPersistence(params: EditorPersistenceParams) {
  const {
    page, pages, composite, tree, latestTree, embed, readOnly, subtreeRootId, standaloneRef,
    showInPlace, platform, workspace, blocksRef, pendingFocus, progressiveRef, ensureAllRendered,
    commitPageOps, commitWrites, undo, redo, canUndo, canRedo, closeMenus, setBlockSelection,
  } = params;

  const history = useStandaloneUndoRedo(page.id, latestTree, pendingFocus, standaloneRef, undo, redo, canUndo, canRedo);

  const write = useCallback((change: EditorTransaction, options: {
    cut?: readonly string[];
    record?: boolean;
    fold?: boolean;
    extra?: readonly WorkspaceMutation[];
  } = {}): EditorTransaction | null => {
    if (standaloneRef.current) {
      const base = latestTree.current;
      let nextTree = applyEditorTransaction(base, change);
      if (!Object.keys(nextTree.by_id).length) {
        const blankId = createId("block");
        nextTree = { by_id: { [blankId]: createBlock(blankId) } };
        if (pendingFocus.current) pendingFocus.current = { id: blankId, start: 0, force: true };
      }
      if (options.record !== false) {
        history.standaloneUndoRef.current.push(base);
        if (history.standaloneUndoRef.current.length > 40) history.standaloneUndoRef.current.shift();
        history.standaloneRedoRef.current = [];
      }
      latestTree.current = nextTree;
      standaloneRef.current.onTreeChange(nextTree);
      return change;
    }
    if (!platform) return null;
    const live = workspace?.state.pages ?? pages;
    const current = composeTree(live, live[page.id] ?? page, showInPlace, subtreeRootId);
    const transaction = withoutEmptyPages(current.tree, change, () => createId("block"));
    if (!options.extra?.length) {
      const semantic = extractSinglePageOps(current, transaction, options.cut);
      if (semantic && commitPageOps(semantic.pageId, semantic.ops, { record: options.record ?? true, fold: options.fold })) {
        return transaction;
      }
    }
    commitWrites([...(options.extra ?? []), ...routeTransaction(current, live, transaction, {
      author: platform.bootstrap.user.displayName,
      now: new Date().toISOString(),
      newId: () => createId("block"),
      cut: options.cut,
    })], options.record ?? true);
    return transaction;
  }, [commitPageOps, commitWrites, history.standaloneRedoRef, history.standaloneUndoRef, latestTree, page, pages, pendingFocus, platform, showInPlace, standaloneRef, subtreeRootId, workspace]);

  const execute = useCallback((change: EditorTransaction | null, focus?: PendingFocus, options: { cut?: readonly string[]; fold?: boolean } = {}) => {
    if (!change) return;
    if (!options.fold) stopTextHistory();
    if (focus) pendingFocus.current = focus;
    else if (change.focus) pendingFocus.current = { id: change.focus.id, start: change.focus.offset };
    write(change, options);
  }, [pendingFocus, write]);

  const executeOnBlocks = useCallback((transaction: EditorTransaction | null, options: { cut?: readonly string[] } = {}) => {
    execute(transaction ? { ...transaction, focus: undefined } : null, undefined, options);
  }, [execute]);

  useEditorWindowEvents(blocksRef, pendingFocus, readOnly, closeMenus, setBlockSelection);
  useEditorLanding(page.id, embed, tree, composite.rows, blocksRef, progressiveRef, ensureAllRendered);

  return { ...history, write, execute, executeOnBlocks };
}
