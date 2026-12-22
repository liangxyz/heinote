import { useCallback, useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import { createId } from "../../core/ids";
import { applyMarkToRange, inlinePlainText, rangeColor, rangeHasMark, rangeLink, sliceInlineContent, type ToggleableMark } from "../../core/inline-content";
import { isFormattableJson } from "../../core/json-format";
import type { BlockMutation, BlockTree } from "../../core/types";
import { updateBlockContent, type EditorTransaction } from "./editor-commands";
import type { PendingFocus } from "./editor-state";
import type { FormatState } from "./FormatToolbar";
import { formatSelectionAsJsonCode } from "./json-commands";
import { selectedBlockRanges, selectionRect, type BlockTextRange, type PendingTextSelection } from "./selection";
import { MARKS } from "./marks";

/** What the format toolbar needs of the editor. */
interface FormatContext {
  readOnly: boolean;
  tree: BlockTree;
  blocksRef: RefObject<HTMLDivElement | null>;
  /** A press still down: the toolbar waits for the release. */
  pointerDown: RefObject<boolean>;
  pendingTextSelection: RefObject<PendingTextSelection | null>;
  format: FormatState | null;
  setFormat: Dispatch<SetStateAction<FormatState | null>>;
  execute(change: EditorTransaction | null, focus?: PendingFocus): void;
}

/** Notion's toolbar over selected text: where it stands and what the text
 *  already is (bold, a link, a colour), kept up as the selection moves, and
 *  the marks it puts on the text — across blocks, the selection kept. */
export function useFormatToolbar({ readOnly, tree, blocksRef, pointerDown, pendingTextSelection, format, setFormat, execute }: FormatContext) {
  const updateFormat = useRef<() => void>(() => {});
  const treeRef = useRef(tree);
  treeRef.current = tree;

  /* ── Format toolbar ─────────────────────────────────────────────────── */

  useEffect(() => {
    if (readOnly) return;
    let frame = 0;
    /* A mention's words are drawn, not written, so the browser's selection
       colour cannot reach them: a mention inside a selection is tinted here. */
    const tintMentions = () => {
      const root = blocksRef.current;
      if (!root) return;
      const selection = window.getSelection();
      const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
      for (const token of root.querySelectorAll<HTMLElement>(".mention")) {
        const inside = Boolean(range?.intersectsNode(token));
        if (token.classList.contains("is-selected") !== inside) token.classList.toggle("is-selected", inside);
      }
    };
    const onSelectionChange = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        updateFormat.current();
        tintMentions();
      });
    };
    updateFormat.current = () => {
      if (pointerDown.current) {
        setFormat(null);
        return;
      }
      // Typing in the toolbar's own fields — or opening mobile bottom sheets
      // from the formatting bar — moves focus out of the block temporarily.
      if (document.activeElement?.closest('[data-pop-group="format"], .mobile-edit-bar, .bottom-sheet')) return;
      {
        const currentTree = treeRef.current;
        const rect = selectionRect();
        const ranges = blocksRef.current ? selectedBlockRanges(blocksRef.current) : [];
        const nonEmpty = ranges.filter((range) => range.start !== range.end);
        const blocks = nonEmpty.map((range) => currentTree.by_id[range.blockId]).filter(Boolean);
        const block = blocks[0];
        if (!rect || !block || !nonEmpty.length || blocks.some((item) => item.kind === "code")) {
          setFormat(null);
          return;
        }
        const sharedLink = rangeLink(block.content, nonEmpty[0].start, nonEmpty[0].end);
        const singleRange = nonEmpty.length === 1 ? nonEmpty[0] : null;
        const selectedRuns = singleRange ? sliceInlineContent(block.content, singleRange.start, singleRange.end) : null;
        const selectedText = selectedRuns ? inlinePlainText(selectedRuns) : undefined;
        const canFormatJson = Boolean(
          selectedRuns
          && selectedText
          && !selectedRuns.some((run) => Boolean(run.mention))
          && isFormattableJson(selectedText),
        );
        setFormat({
          anchor: {
            top: rect.top, left: rect.left, bottom: rect.bottom,
            right: rect.right, width: rect.width, height: rect.height,
          },
          blockId: block.id,
          kind: block.kind,
          ranges: nonEmpty,
          marks: Object.fromEntries(MARKS.map(({ mark }) => [
            mark,
            nonEmpty.every((range) => rangeHasMark(currentTree.by_id[range.blockId].content, range.start, range.end, mark)),
          ])) as Record<ToggleableMark, boolean>,
          link: nonEmpty.every((range) => rangeLink(currentTree.by_id[range.blockId].content, range.start, range.end) === sharedLink)
            ? sharedLink
            : undefined,
          color: (() => {
            const shared = rangeColor(block.content, nonEmpty[0].start, nonEmpty[0].end);
            return nonEmpty.every((range) => rangeColor(currentTree.by_id[range.blockId].content, range.start, range.end) === shared) ? shared : undefined;
          })(),
          text: selectedText,
          canFormatJson,
        });
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [blocksRef, pointerDown, readOnly, setFormat]);

  const applyMarkToBlocks = useCallback((ranges: BlockTextRange[], mark: ToggleableMark | "link" | "color", value: boolean | string | undefined) => {
    const mutations: BlockMutation[] = [];
    const semantic: NonNullable<EditorTransaction["semantic"]> = [];
    const forceIds: string[] = [];
    for (const range of ranges) {
      if (range.start === range.end) continue;
      const block = tree.by_id[range.blockId];
      if (!block || block.kind === "code") continue;
      const transaction = updateBlockContent(
        tree,
        block.id,
        applyMarkToRange(block.content, range.start, range.end, mark, value),
      );
      if (transaction) {
        mutations.push(...transaction.mutations);
        if (transaction.semantic) semantic.push(...transaction.semantic);
      }
      forceIds.push(block.id);
    }
    if (!mutations.length) return;
    pendingTextSelection.current = { ranges, forceIds };
    execute({ mutations, ...(semantic.length ? { semantic } : {}) });
  }, [execute, pendingTextSelection, tree]);

  const applyMark = useCallback((mark: ToggleableMark | "link" | "color", value: boolean | string | undefined) => {
    if (format) applyMarkToBlocks(format.ranges, mark, value);
  }, [applyMarkToBlocks, format]);

  /** ⌘K: the toolbar for the words selected, its Link box open. */
  const openLink = useCallback(() => {
    updateFormat.current();
    setFormat((current) => current && { ...current, linkRequested: true });
  }, [setFormat]);

  /** Formats a valid JSON selection into a syntax-highlighted JSON code block. */
  const formatJson = useCallback(() => {
    if (!format || format.ranges.length !== 1) return;
    const range = format.ranges[0];
    const transaction = formatSelectionAsJsonCode(
      treeRef.current,
      range.blockId,
      range.start,
      range.end,
      () => createId("block"),
    );
    if (!transaction) return;
    setFormat(null);
    window.getSelection()?.removeAllRanges();
    execute(
      transaction,
      transaction.focus ? { id: transaction.focus.id, start: transaction.focus.offset, force: true } : undefined,
    );
  }, [execute, format, setFormat]);

  return { updateFormat, applyMark, applyMarkToBlocks, openLink, formatJson };
}
