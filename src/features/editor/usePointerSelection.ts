import {
  useCallback,
  useEffect,
  useRef,
  type ClipboardEvent,
  type Dispatch,
  type DragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import { createBlock } from "../../core/block-tree";
import { createId } from "../../core/ids";
import { inlinePlainText, inlineToHtml, replaceRange, sliceInlineContent } from "../../core/inline-content";
import { imeComposing } from "../../core/keyboard";
import type { Block, BlockTree, InlineContent } from "../../core/types";
import type { PlatformClient } from "../../platform/client";
import { copySingleImageBlocks, writeBlocks, type CopiedBlocks } from "./block-clipboard";
import { blockDefinition } from "./block-registry";
import { deleteAcrossBlocks, selectionFragment, updateBlockContent, type EditorTransaction } from "./editor-commands";
import type { PendingFocus } from "./editor-state";
import { readFileBlob } from "./file-store";
import type { FormatState } from "./FormatToolbar";
import {
  caretPointFromViewport,
  caretPointNear,
  editableWithin,
  rowNear,
  selectBetweenPoints,
  selectedBlockRanges,
  type DomCaretPoint,
} from "./selection";

interface PointerSelectionParams {
  pageId: string;
  readOnly: boolean;
  platform: PlatformClient | null;
  latestTree: RefObject<BlockTree>;
  blocksRef: RefObject<HTMLDivElement | null>;
  pointerDown: RefObject<boolean>;
  blockSelection: { anchor: string; focus: string } | null;
  selectedSet: ReadonlySet<string>;
  updateFormat: RefObject<() => void>;
  setFormat: Dispatch<SetStateAction<FormatState | null>>;
  titleOf(pageId: string): string;
  selectBlocks(anchor: string, focus?: string): void;
  execute(change: EditorTransaction | null, focus?: PendingFocus, options?: { cut?: readonly string[]; fold?: boolean }): void;
}

type PointerDragState = {
  start: DomCaretPoint | null;
  from: string;
  crossed: boolean;
  blocks: string | null;
  inEditable: boolean;
  originX: number;
  originY: number;
};

function useCrossBlockPointerDrag(
  blocksRef: RefObject<HTMLDivElement | null>,
  pointerDown: RefObject<boolean>,
  pointerSelection: RefObject<PointerDragState | null>,
  selectBlocks: (anchor: string, focus?: string) => void,
  updateFormat: RefObject<() => void>,
) {
  useEffect(() => {
    let frame = 0;
    const onMove = (event: MouseEvent) => {
      const drag = pointerSelection.current;
      const root = blocksRef.current;
      if (!drag || !root) return;
      if (!(event.buttons & 1)) return;
      if (!drag.inEditable && !drag.crossed && Math.hypot(event.clientX - drag.originX, event.clientY - drag.originY) < 4) {
        return;
      }
      const row = rowNear(root, event.clientY);
      const over = row?.dataset.blockId;
      const wordless = Boolean(over && (!editableWithin(root, over) || row?.querySelector(":scope > .block__content > .block__media")));
      if (!drag.start || drag.blocks || (over && over !== drag.from && wordless)) {
        if (!over || (!drag.blocks && over === drag.from)) return;
        event.preventDefault();
        if (over !== drag.blocks) {
          drag.blocks = over;
          selectBlocks(drag.from, over);
        }
        return;
      }
      const end = caretPointNear(root, event.clientX, event.clientY);
      if (!end) return;
      if (drag.inEditable && !drag.crossed && end.blockId === drag.start.blockId) return;
      drag.crossed = true;
      event.preventDefault();
      selectBetweenPoints(drag.start, end);
    };
    const finish = () => {
      if (!pointerDown.current && !pointerSelection.current) return;
      pointerDown.current = false;
      pointerSelection.current = null;
      blocksRef.current?.classList.remove("is-selecting");
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => updateFormat.current());
    };
    document.addEventListener("mousemove", onMove, { passive: false });
    document.addEventListener("pointerup", finish);
    document.addEventListener("pointercancel", finish);
    window.addEventListener("blur", finish);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("pointerup", finish);
      document.removeEventListener("pointercancel", finish);
      window.removeEventListener("blur", finish);
    };
  }, [blocksRef, pointerDown, pointerSelection, selectBlocks, updateFormat]);
}

function useSelectionClipboard(params: {
  pageId: string;
  readOnly: boolean;
  platform: PlatformClient | null;
  latestTree: RefObject<BlockTree>;
  blocksRef: RefObject<HTMLDivElement | null>;
  pointerDown: RefObject<boolean>;
  blockSelection: { anchor: string; focus: string } | null;
  setFormat: Dispatch<SetStateAction<FormatState | null>>;
  titleOf(pageId: string): string;
  execute(change: EditorTransaction | null, focus?: PendingFocus, options?: { cut?: readonly string[]; fold?: boolean }): void;
}) {
  const { pageId, readOnly, platform, latestTree, blocksRef, blockSelection, setFormat, titleOf, execute } = params;

  const copyTextSelection = useCallback((data: DataTransfer, cut: boolean): boolean => {
    const currentTree = latestTree.current;
    const ranges = blocksRef.current ? selectedBlockRanges(blocksRef.current) : [];
    if (ranges.length === 1) {
      const [range] = ranges;
      const sourceBlock = currentTree.by_id[range.blockId];
      const words = sliceInlineContent(sourceBlock?.content ?? [], range.start, range.end);
      if (!words.length) return false;
      if (words.some((run) => run.mention)) {
        const lineId = createId("block");
        const payload: CopiedBlocks = { tree: { by_id: { [lineId]: createBlock(lineId, "text", { content: words }) } }, cut, source: pageId };
        writeBlocks(data, payload, titleOf);
        if (platform) {
          void copySingleImageBlocks(payload, titleOf, (image) => readFileBlob(platform.files, image.file))?.catch(() => undefined);
        }
        return true;
      }
      data.setData("text/plain", inlinePlainText(words));
      if (sourceBlock?.kind !== "code" && words.some((run) => Boolean(run.marks))) {
        data.setData("text/html", `<meta charset="utf-8">${inlineToHtml(words)}`);
      }
      return true;
    }
    if (ranges.length < 2) return false;
    writeBlocks(data, { tree: selectionFragment(currentTree, ranges), cut, source: pageId }, titleOf);
    return true;
  }, [blocksRef, latestTree, pageId, platform, titleOf]);

  const onCopySelection = useCallback((event: ClipboardEvent<HTMLDivElement>) => {
    if (copyTextSelection(event.clipboardData, false)) event.preventDefault();
  }, [copyTextSelection]);

  const replaceSelection = useCallback((insert: InlineContent = []): EditorTransaction | null => {
    const root = blocksRef.current;
    const ranges = root ? selectedBlockRanges(root) : [];
    if (ranges.length < 2) return null;
    return deleteAcrossBlocks(latestTree.current, ranges, insert, (block: Block) => blockDefinition(block.kind).canHaveChildren);
  }, [blocksRef, latestTree]);

  const runReplace = useCallback((transaction: EditorTransaction | null, options: { cut?: readonly string[] } = {}): boolean => {
    if (!transaction?.focus) return false;
    setFormat(null);
    execute(transaction, { id: transaction.focus.id, start: transaction.focus.offset, force: true }, options);
    return true;
  }, [execute, setFormat]);

  useEffect(() => {
    if (readOnly || blockSelection) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || imeComposing(event)) return;
      if (event.key !== "Backspace" && event.key !== "Delete") return;
      const target = event.target as HTMLElement | null;
      if (target?.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target?.tagName ?? "") || target?.closest?.(".pop")) return;
      const across = replaceSelection([]);
      if (!across?.focus) return;
      event.preventDefault();
      runReplace(across);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [blockSelection, readOnly, replaceSelection, runReplace]);

  const onCutSelection = useCallback((event: ClipboardEvent<HTMLDivElement>) => {
    if (readOnly) return;
    const currentTree = latestTree.current;
    const ranges = blocksRef.current ? selectedBlockRanges(blocksRef.current) : [];
    const single = ranges.length === 1 ? currentTree.by_id[ranges[0].blockId] : undefined;
    if (single && copyTextSelection(event.clipboardData, true)) {
      event.preventDefault();
      execute(updateBlockContent(currentTree, single.id, replaceRange(single.content, ranges[0].start, ranges[0].end, "")), {
        id: single.id, start: ranges[0].start, force: true,
      });
      return;
    }
    const transaction = replaceSelection();
    if (!transaction || !copyTextSelection(event.clipboardData, true)) return;
    event.preventDefault();
    runReplace(transaction, { cut: Object.keys(selectionFragment(currentTree, ranges).by_id) });
  }, [blocksRef, copyTextSelection, execute, latestTree, readOnly, replaceSelection, runReplace]);

  return { onCopySelection, onCutSelection, replaceSelection, runReplace };
}

export function usePointerSelection(params: PointerSelectionParams) {
  const { readOnly, blocksRef, pointerDown, blockSelection, selectedSet, updateFormat, selectBlocks } = params;
  const pointerSelection = useRef<PointerDragState | null>(null);

  const beginPointerSelection = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || event.shiftKey || event.pointerType === "touch") return;
    const root = blocksRef.current;
    const target = event.target as Element | null;
    if (!root || !target) return;
    if (target.closest("button, a, input, textarea, select, .block__gutter, .block__check, .block__toggle, .block__code-bar, .stbl, .db-frame, .mount, .block__media")) {
      return;
    }
    const row = target.closest<HTMLElement>("[data-block-id]");
    if (row && (row.closest(".blocks") !== root || selectedSet.has(row.dataset.blockId ?? ""))) return;
    const editable = target.closest(".block__editable");
    const whole = !editable && Boolean(target.closest(".block__rule"));
    const start = editable
      ? (caretPointFromViewport(root, event.clientX, event.clientY) ?? caretPointNear(root, event.clientX, event.clientY))
      : (!whole ? caretPointNear(root, event.clientX, event.clientY) : null);
    if (!start && !whole) return;
    pointerDown.current = true;
    root.classList.add("is-selecting");
    pointerSelection.current = {
      start,
      from: start?.blockId ?? row?.dataset.blockId ?? "",
      crossed: false,
      blocks: null,
      inEditable: Boolean(editable),
      originX: event.clientX,
      originY: event.clientY,
    };
  }, [blocksRef, pointerDown, selectedSet]);

  useCrossBlockPointerDrag(blocksRef, pointerDown, pointerSelection, selectBlocks, updateFormat);

  const blockTextDrags = useCallback((event: DragEvent<HTMLDivElement>) => {
    if ((event.target as Element | null)?.closest?.(".block__editable")) event.preventDefault();
  }, []);

  const onBlocksMouseDown = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (!event.shiftKey || event.button !== 0 || readOnly) return;
    const target = event.target as Element;
    if (target.closest(".blocks") !== event.currentTarget) return;
    const clicked = target.closest<HTMLElement>("[data-block-id]")?.dataset.blockId;
    if (!clicked || target.closest(".page-frame__mark, .page-frame__refs")) return;
    const caretRow = document.activeElement?.closest<HTMLElement>(".blocks [data-block-id]");
    const from = blockSelection?.anchor ?? (caretRow && blocksRef.current?.contains(caretRow) ? caretRow.dataset.blockId : undefined);
    if (!from || (from === clicked && !blockSelection)) return;
    event.preventDefault();
    selectBlocks(from, clicked);
  }, [blockSelection, blocksRef, readOnly, selectBlocks]);

  const clipboard = useSelectionClipboard(params);

  return {
    pointerDown,
    beginPointerSelection,
    blockTextDrags,
    onBlocksMouseDown,
    ...clipboard,
  };
}
