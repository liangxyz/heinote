import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type DragEvent, type PointerEvent as ReactPointerEvent, type RefObject, type SetStateAction } from "react";
import { descendantsOf } from "../../core/block-tree";
import type { Block, BlockTree } from "../../core/types";
import { carry } from "./carry";
import { dropEdge } from "./document-types";
import { hideMarker, landingAt, sameSpot, showMarker, type Spot } from "./drop-spot";
import { moveBlocks, type EditorTransaction } from "./editor-commands";
import type { DropState } from "./editor-state";
import { isImageType } from "./file-store";
import { rowNear, rowsWithin } from "./selection";
import type { Landing } from "./useMedia";

interface BlockDragParams {
  tree: BlockTree;
  readOnly: boolean;
  blocksRef: RefObject<HTMLDivElement | null>;
  selectedIds: readonly string[];
  selectedSet: ReadonlySet<string>;
  blockSelection: { anchor: string; focus: string } | null;
  setBlockSelection: Dispatch<SetStateAction<{ anchor: string; focus: string } | null>>;
  selectBlocks(anchor: string, focus?: string): void;
  executeOnBlocks(transaction: EditorTransaction | null, options?: { cut?: readonly string[] }): void;
  placeFiles(files: readonly File[], landing: Landing): Promise<void>;
}

interface MoveContext {
  tree: BlockTree;
  selectedIds: readonly string[];
  blockSelection: { anchor: string; focus: string } | null;
  executeOnBlocks(transaction: EditorTransaction | null, options?: { cut?: readonly string[] }): void;
  selectBlocks(anchor: string, focus?: string): void;
}

function launchCarriedBlockDrag(
  root: HTMLDivElement,
  gesture: { x: number; y: number },
  event: MouseEvent,
  moveContext: RefObject<MoveContext>,
) {
  const { tree: current, selectedIds, blockSelection: selection, selectBlocks: select } = moveContext.current;
  const ids = [...selectedIds];
  if (selection) select(selection.anchor, selection.focus);
  const carried = new Set(ids.flatMap((id) => [id, ...descendantsOf(current, id).map((block) => block.id)]));
  const rows = rowsWithin(root).filter((row) => carried.has(row.dataset.blockId ?? ""));
  const first = rows[0]?.querySelector<HTMLElement>(":scope > :is(.block__content, .mount, .db-frame)");
  if (!first) return;
  carry({
    root,
    grab: { x: gesture.x, y: gesture.y },
    carried: rows,
    width: Math.min(first.getBoundingClientRect().width, 420),
    draw: (copy) => {
      copy.classList.add("carry-copy--lines");
      const shown = first.cloneNode(true) as HTMLElement;
      shown.querySelectorAll("[contenteditable]").forEach((node) => node.removeAttribute("contenteditable"));
      copy.append(shown);
      const more = ids.length - 1;
      if (more > 0) {
        const count = copy.ownerDocument.createElement("span");
        count.className = "carry-copy__count";
        count.textContent = `+${more}`;
        copy.append(count);
      }
    },
    spotAt: (x, y) => {
      const row = rowNear(root, y, (candidate) => "carried" in candidate.dataset);
      const target = row ? moveContext.current.tree.by_id[row.dataset.blockId ?? ""] : undefined;
      if (!row || !target || carried.has(target.id)) return null;
      const edge = dropEdge(target, row.getBoundingClientRect(), x, y);
      return { kind: "line", blockId: target.id, edge: edge === "above" ? "before" : "after", ...(edge === "inside" ? { inside: true } : {}) };
    },
    land: (spot) => {
      if (spot.kind !== "line") return;
      const { tree: now, executeOnBlocks: run } = moveContext.current;
      run(moveBlocks(now, ids, { id: spot.blockId, edge: spot.edge === "before" ? "above" : spot.inside ? "inside" : "below" }));
    },
  }, event);
}

function useFileDropSpot(
  blocksRef: RefObject<HTMLDivElement | null>,
  readOnly: boolean,
  dragIds: string[] | null,
  drop: DropState | null,
  dragging: ReadonlySet<string>,
  tree: BlockTree,
  setDragIds: Dispatch<SetStateAction<string[] | null>>,
  setDrop: Dispatch<SetStateAction<DropState | null>>,
  executeOnBlocks: (transaction: EditorTransaction | null, options?: { cut?: readonly string[] }) => void,
  placeFiles: (files: readonly File[], landing: Landing) => Promise<void>,
) {
  const fileSpot = useRef<Spot | null>(null);
  const overFiles = useCallback((event: DragEvent<HTMLElement>) => {
    const root = blocksRef.current;
    if (readOnly || !root || !event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    const items = [...event.dataTransfer.items].filter((item) => item.kind === "file");
    const pictures = items.length > 0 && items.every((item) => isImageType(item.type));
    const spot = landingAt(root, event.clientX, event.clientY, pictures);
    if (sameSpot(spot, fileSpot.current)) return;
    fileSpot.current = spot;
    showMarker(root, spot);
  }, [blocksRef, readOnly]);

  const leaveFiles = useCallback(() => {
    fileSpot.current = null;
    if (blocksRef.current) hideMarker(blocksRef.current);
  }, [blocksRef]);

  const onDragOver = useCallback((target: Block, event: DragEvent<HTMLDivElement>) => {
    if (!dragIds) {
      overFiles(event);
      return;
    }
    if (dragging.has(target.id)) return;
    event.preventDefault();
    setDrop({ id: target.id, edge: dropEdge(target, event.currentTarget.getBoundingClientRect(), event.clientX, event.clientY) });
  }, [dragIds, dragging, overFiles, setDrop]);

  const onDrop = useCallback((event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    const moving = dragIds;
    const target = drop;
    setDragIds(null);
    setDrop(null);
    if (!moving) {
      const files = [...event.dataTransfer.files];
      const spot = fileSpot.current;
      leaveFiles();
      if (!spot || !files.length) return;
      void placeFiles(files, spot.kind === "words"
        ? { kind: "words", blockId: spot.blockId, start: spot.offset, end: spot.offset }
        : { kind: "line", blockId: spot.blockId, edge: spot.edge, ...(spot.inside ? { inside: true } : {}) });
      return;
    }
    if (!target) return;
    executeOnBlocks(moveBlocks(tree, moving, target));
  }, [dragIds, drop, executeOnBlocks, leaveFiles, placeFiles, setDragIds, setDrop, tree]);

  return { overFiles, leaveFiles, onDragOver, onDrop };
}

export function useBlockDrag({
  tree,
  readOnly,
  blocksRef,
  selectedIds,
  selectedSet,
  blockSelection,
  setBlockSelection,
  selectBlocks,
  executeOnBlocks,
  placeFiles,
}: BlockDragParams) {
  const [dragIds, setDragIds] = useState<string[] | null>(null);
  const [drop, setDrop] = useState<DropState | null>(null);

  const dragging = useMemo(
    () => new Set((dragIds ?? []).flatMap((id) => [id, ...descendantsOf(tree, id).map((block) => block.id)])),
    [dragIds, tree],
  );

  const moveContext = useRef<MoveContext>({ tree, selectedIds, blockSelection, executeOnBlocks, selectBlocks });
  useLayoutEffect(() => {
    moveContext.current = { tree, selectedIds, blockSelection, executeOnBlocks, selectBlocks };
  });

  const startFrameDrag = useCallback((id: string, event: DragEvent<HTMLButtonElement>) => {
    const frame = event.currentTarget.closest<HTMLElement>(".page-frame");
    if (frame) event.dataTransfer.setDragImage(frame, 12, 12);
    event.dataTransfer.effectAllowed = "move";
    setBlockSelection(null);
    setDragIds([id]);
  }, [setBlockSelection]);

  const endDrag = useCallback(() => {
    setDragIds(null);
    setDrop(null);
  }, []);

  const startRowDrag = useCallback((block: Block, event: DragEvent<HTMLButtonElement>) => {
    const row = event.currentTarget.closest<HTMLElement>(".block");
    if (row) event.dataTransfer.setDragImage(row, 12, 12);
    event.dataTransfer.effectAllowed = "move";
    const selected = moveContext.current.selectedIds;
    setBlockSelection(null);
    setDragIds(selected.includes(block.id) && selected.length > 1 ? [...selected] : [block.id]);
  }, [setBlockSelection]);

  const blockMove = useRef<{ x: number; y: number } | null>(null);
  const beginBlockMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const target = event.target as Element | null;
    const row = target?.closest<HTMLElement>("[data-block-id]");
    const id = row?.dataset.blockId ?? "";
    if (readOnly || event.button !== 0 || event.shiftKey || event.pointerType === "touch" || !row || row.closest(".blocks") !== blocksRef.current) return;
    if (!selectedSet.has(id)) return;
    blockMove.current = { x: event.clientX, y: event.clientY };
  }, [blocksRef, readOnly, selectedSet]);

  useEffect(() => {
    const onMove = (event: MouseEvent) => {
      const gesture = blockMove.current;
      const root = blocksRef.current;
      if (!gesture || !root || !(event.buttons & 1)) return;
      if (Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) < 4) return;
      blockMove.current = null;
      event.preventDefault();
      launchCarriedBlockDrag(root, gesture, event, moveContext);
    };
    const finish = () => { blockMove.current = null; };
    document.addEventListener("mousemove", onMove, { passive: false });
    document.addEventListener("pointerup", finish);
    document.addEventListener("pointercancel", finish);
    window.addEventListener("blur", finish);
    return () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("pointerup", finish);
      document.removeEventListener("pointercancel", finish);
      window.removeEventListener("blur", finish);
    };
  }, [blocksRef]);

  const fileDrop = useFileDropSpot(
    blocksRef, readOnly, dragIds, drop, dragging, tree, setDragIds, setDrop, executeOnBlocks, placeFiles,
  );

  return {
    dragIds,
    setDragIds,
    drop,
    dragging,
    startFrameDrag,
    endDrag,
    startRowDrag,
    beginBlockMove,
    ...fileDrop,
  };
}
