import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { clearEditSurface, registerEditSurface } from "../../app/edit-surface";
import type { ToastTone } from "../../components/Toast";
import type { Rendered } from "../../core/block-layout";
import { orderedBlocks } from "../../core/block-tree";
import { copyText } from "../../core/clipboard";
import { createId } from "../../core/ids";
import {
  inlinePlainText,
  normalizeInlineContent,
  sliceInlineContent,
  splitInlineContent,
  type ToggleableMark,
} from "../../core/inline-content";
import type { TypingResume } from "../../core/inline-markdown";
import { newSimpleTable } from "../../core/simple-table";
import type { Block, BlockKind, BlockMutation, BlockTree, ContentColor, InlineMarks } from "../../core/types";
import type { AnchorRect } from "../../hooks/useAnchoredPosition";
import {
  applyEditorTransaction,
  colorBlocks,
  convertBlock,
  convertBlocks,
  indentBlocks,
  insertBlockAfter,
  outdentBlocks,
  updateBlockContent,
  type EditorTransaction,
} from "./editor-commands";
import type { EmbedOptions, EquationEditState, PendingFocus } from "./editor-state";
import type { FormatState } from "./FormatToolbar";
import { MARKS } from "./marks";
import { caretOffset, editableWithin, focusRange, selectRanges, selectionOffsets, type BlockTextRange } from "./selection";
import { markFreshTable } from "./SimpleTable";
import { mediaLanding, type Landing, type MediaInsertKind } from "./useMedia";
import type { SelectedToken, StandaloneEditorOptions, SubtreeEditorOptions } from "./document-types";

interface MobileEditSurfaceParams {
  pageId: string;
  surfaceId: string;
  surfaceContainer: "main" | "peek";
  mobile: boolean;
  mobileBrowseEnabled: boolean;
  readOnly: boolean;
  canQuoteChat: boolean;
  embed: EmbedOptions | undefined;
  tree: BlockTree;
  latestTree: RefObject<BlockTree>;
  rows: readonly Rendered[];
  format: FormatState | null;
  setFormat: Dispatch<SetStateAction<FormatState | null>>;
  setBlockMenu: Dispatch<SetStateAction<{ ids: string[]; anchor: AnchorRect } | null>>;
  setSelectedToken: Dispatch<SetStateAction<SelectedToken | null>>;
  blocksRef: RefObject<HTMLDivElement | null>;
  articleRef: RefObject<HTMLElement | null>;
  mountDocRef: RefObject<HTMLDivElement | null>;
  resume: RefObject<(TypingResume & { blockId: string }) | null>;
  standaloneRef: RefObject<StandaloneEditorOptions | undefined>;
  subtreeRef: RefObject<SubtreeEditorOptions | undefined>;
  equationEditRef: RefObject<EquationEditState | null>;
  effectiveCanUndo(): boolean;
  effectiveCanRedo(): boolean;
  effectiveUndo(): boolean;
  effectiveRedo(): boolean;
  execute(change: EditorTransaction | null, focus?: PendingFocus, options?: { cut?: readonly string[]; fold?: boolean }): void;
  executeOnBlocks(transaction: EditorTransaction | null, options?: { cut?: readonly string[] }): void;
  applyMarkToBlocks(ranges: BlockTextRange[], mark: ToggleableMark | "link" | "color", value: boolean | string | undefined): void;
  pickMediaRef: RefObject<((landing: Landing, options: { accept: string; multiple: boolean }) => void) | null>;
  openChat(options: { pageId: string; quoteBlockId?: string; quotePreview?: string }): void;
  onQuoteInChat?: (quote: { blockId: string; preview: string }) => void;
  toast(message: string, tone?: ToastTone): void;
}

interface MobileActionContext extends MobileEditSurfaceParams {
  focusedBlockId: string | null;
  setFocusedBlockId: Dispatch<SetStateAction<string | null>>;
  setEditingMode: Dispatch<SetStateAction<"block" | "title" | null>>;
  setCaretMarks: Dispatch<SetStateAction<Partial<Record<ToggleableMark, boolean>>>>;
  subOverlayOpenRef: RefObject<boolean>;
  savedBlockIdRef: RefObject<string | null>;
  savedCaretRef: RefObject<{ blockId: string; start: number; end: number } | null>;
  savedFormatRef: RefObject<FormatState | null>;
}

function insertMobileBlock(ctx: MobileActionContext, kind: BlockKind) {
  const currentTree = ctx.latestTree.current;
  const afterId = ctx.savedBlockIdRef.current ?? ctx.focusedBlockId ?? ctx.rows.at(-1)?.block.id;
  if (!afterId) return;
  if (kind === "table") {
    const tableId = createId("block");
    const inserted = insertBlockAfter(currentTree, afterId, tableId, "table");
    if (!inserted) return;
    const made = (inserted.mutations[0] as Extract<BlockMutation, { action: "put" }>).block;
    const mutations: BlockMutation[] = [
      { action: "put", block: { ...made, table: newSimpleTable(3, 2, (part) => createId(part === "column" ? "col" : "row")) } },
    ];
    const placed = applyEditorTransaction(currentTree, { mutations });
    const parentId = placed.by_id[tableId]?.parent_id ?? null;
    if (orderedBlocks(placed, parentId).at(-1)?.id === tableId) {
      const trailing = insertBlockAfter(placed, tableId, createId("block"));
      if (trailing) mutations.push(...trailing.mutations);
    }
    markFreshTable(tableId);
    ctx.execute({ mutations });
    return;
  }
  if (kind === "divider") {
    const dividerId = createId("block");
    const inserted = insertBlockAfter(currentTree, afterId, dividerId, "divider");
    if (!inserted) return;
    const mutations: BlockMutation[] = [...inserted.mutations];
    const nextId = createId("block");
    const placed = applyEditorTransaction(currentTree, { mutations });
    const trailing = insertBlockAfter(placed, dividerId, nextId, "text");
    if (trailing) mutations.push(...trailing.mutations);
    ctx.execute({ mutations }, { id: nextId, start: 0, force: true });
    ctx.setFocusedBlockId(nextId);
    ctx.setEditingMode("block");
    return;
  }
  const nextId = createId("block");
  const inserted = insertBlockAfter(currentTree, afterId, nextId, kind);
  if (!inserted) return;
  if (kind === "todo") {
    const block = (inserted.mutations[0] as Extract<BlockMutation, { action: "put" }>).block;
    block.checked = false;
  }
  ctx.execute(inserted, { id: nextId, start: 0, force: true });
  ctx.setFocusedBlockId(nextId);
  ctx.setEditingMode("block");
}

function toggleMobileMark(ctx: MobileActionContext, mark: ToggleableMark) {
  const activeFormat = ctx.format ?? ctx.savedFormatRef.current;
  if (activeFormat?.ranges.length) {
    ctx.applyMarkToBlocks(activeFormat.ranges, mark, !activeFormat.marks[mark]);
    return;
  }
  const targetId = ctx.focusedBlockId ?? ctx.savedBlockIdRef.current;
  if (!targetId) return;
  const block = ctx.latestTree.current.by_id[targetId];
  const element = editableWithin(ctx.blocksRef.current, targetId);
  if (!block || !element || block.kind === "code") return;
  const at = caretOffset(element);
  const current = ctx.resume.current && ctx.resume.current.blockId === block.id && ctx.resume.current.at === at
    ? (ctx.resume.current.marks ?? {})
    : (at > 0 ? sliceInlineContent(block.content, at - 1, at)[0]?.marks ?? {} : {});
  const next: InlineMarks = { ...current };
  if (next[mark]) delete next[mark];
  else next[mark] = true;
  ctx.resume.current = {
    blockId: block.id,
    at,
    content: block.content,
    marks: Object.keys(next).length ? next : undefined,
  };
  ctx.setCaretMarks(Object.fromEntries(MARKS.map(({ mark: item }) => [item, Boolean(next[item])])) as Partial<Record<ToggleableMark, boolean>>);
  if (document.activeElement !== element) focusRange(element, at, at);
}

function setMobileLink(ctx: MobileActionContext, href: string | undefined) {
  const activeFormat = ctx.format ?? ctx.savedFormatRef.current;
  if (activeFormat?.ranges.length) {
    ctx.applyMarkToBlocks(activeFormat.ranges, "link", href);
    return;
  }
  if (!href) return;
  const targetId = ctx.savedBlockIdRef.current ?? ctx.focusedBlockId;
  if (!targetId) return;
  const block = ctx.latestTree.current.by_id[targetId];
  if (!block || block.kind === "code") return;
  const element = editableWithin(ctx.blocksRef.current, targetId);
  const len = inlinePlainText(block.content).length;
  const at = ctx.savedCaretRef.current?.blockId === targetId
    ? Math.min(ctx.savedCaretRef.current.end, len)
    : (element ? Math.min(caretOffset(element), len) : len);
  const [head, tail] = splitInlineContent(block.content, at);
  const nextContent = normalizeInlineContent([...head, { text: href, marks: { link: href } }, ...tail]);
  ctx.execute(updateBlockContent(ctx.latestTree.current, block.id, nextContent), { id: block.id, start: at + href.length, force: true });
}

function quoteMobileSelection(ctx: MobileActionContext) {
  const activeFormat = ctx.format ?? ctx.savedFormatRef.current;
  if (!activeFormat || !ctx.canQuoteChat) return;
  const currentTree = ctx.latestTree.current;
  const selected = (activeFormat.text ?? "").replace(/\s+/g, " ").trim()
    || activeFormat.ranges
      .map((r) => {
        const blk = currentTree.by_id[r.blockId];
        return blk ? inlinePlainText(sliceInlineContent(blk.content, r.start, r.end)) : "";
      })
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  const fallbackBlock = currentTree.by_id[activeFormat.blockId];
  const preview = (selected || (fallbackBlock ? inlinePlainText(fallbackBlock.content).trim() : "") || "正文段落").slice(0, 140);
  ctx.setFormat(null);
  window.getSelection()?.removeAllRanges();
  if (ctx.onQuoteInChat) ctx.onQuoteInChat({ blockId: activeFormat.blockId, preview });
  else ctx.openChat({ pageId: ctx.pageId, quoteBlockId: activeFormat.blockId, quotePreview: preview });
}

function setMobileSubOverlayOpen(ctx: MobileActionContext, open: boolean) {
  if (open) {
    ctx.savedBlockIdRef.current = ctx.focusedBlockId;
    ctx.savedFormatRef.current = ctx.format;
    const element = ctx.focusedBlockId ? editableWithin(ctx.blocksRef.current, ctx.focusedBlockId) : null;
    if (ctx.focusedBlockId && element && element.contains(document.activeElement)) {
      const caret = caretOffset(element);
      const range = selectionOffsets(element) ?? { start: caret, end: caret };
      ctx.savedCaretRef.current = { blockId: ctx.focusedBlockId, start: range.start, end: range.end };
    } else {
      ctx.savedCaretRef.current = null;
    }
    ctx.subOverlayOpenRef.current = true;
    return;
  }
  ctx.subOverlayOpenRef.current = false;
  const savedRanges = ctx.savedFormatRef.current?.ranges;
  const savedBlock = ctx.savedBlockIdRef.current;
  requestAnimationFrame(() => {
    if (savedRanges?.length) {
      selectRanges(ctx.blocksRef.current, savedRanges);
      return;
    }
    if (savedBlock) {
      const element = editableWithin(ctx.blocksRef.current, savedBlock);
      if (element && document.activeElement !== element) focusRange(element, caretOffset(element));
    }
  });
}

function insertMobileMedia(ctx: MobileActionContext, kind: MediaInsertKind) {
  const currentTree = ctx.latestTree.current;
  const targetId = (ctx.subOverlayOpenRef.current ? ctx.savedBlockIdRef.current : null)
    ?? ctx.focusedBlockId
    ?? ctx.savedBlockIdRef.current
    ?? ctx.rows.at(-1)?.block.id;
  if (!targetId) return;
  const block = currentTree.by_id[targetId];
  if (!block) return;
  const element = editableWithin(ctx.blocksRef.current, targetId);
  let range: { start: number; end: number } | null = null;
  if (element && element.contains(document.activeElement)) {
    const caret = caretOffset(element);
    range = selectionOffsets(element) ?? { start: caret, end: caret };
  } else if (ctx.savedCaretRef.current?.blockId === targetId) {
    range = { start: ctx.savedCaretRef.current.start, end: ctx.savedCaretRef.current.end };
  }
  ctx.subOverlayOpenRef.current = false;
  ctx.pickMediaRef.current?.(
    mediaLanding(block, kind, block.content, range),
    { accept: kind === "image" ? "image/*" : "", multiple: true },
  );
}

function copyMobileSelection(ctx: MobileActionContext) {
  const activeFormat = ctx.format ?? ctx.savedFormatRef.current;
  if (!activeFormat?.ranges.length) return;
  const currentTree = ctx.latestTree.current;
  const plain = activeFormat.ranges
    .map((r) => {
      const blk = currentTree.by_id[r.blockId];
      return blk ? inlinePlainText(sliceInlineContent(blk.content, r.start, r.end)) : "";
    })
    .join("\n");
  if (!plain) return;
  void copyText(plain)
    .then(() => {
      ctx.toast("已复制选中内容", "success");
      window.getSelection()?.removeAllRanges();
      ctx.setFormat(null);
    })
    .catch(() => ctx.toast("复制失败", "error"));
}

function buildMobileActions(ctx: MobileActionContext) {
  return {
    done: () => {
      ctx.subOverlayOpenRef.current = false;
      ctx.savedBlockIdRef.current = null;
      ctx.savedCaretRef.current = null;
      ctx.savedFormatRef.current = null;
      ctx.setSelectedToken(null);
      const root = (ctx.embed || ctx.standaloneRef.current || ctx.subtreeRef.current) ? ctx.mountDocRef.current : ctx.articleRef.current;
      const active = document.activeElement;
      if (active instanceof HTMLElement && root?.contains(active)) active.blur();
      window.getSelection()?.removeAllRanges();
      ctx.setFormat(null);
      ctx.setEditingMode(null);
      ctx.setFocusedBlockId(null);
      clearEditSurface(ctx.surfaceId);
    },
    toggleMark: (mark: ToggleableMark) => toggleMobileMark(ctx, mark),
    turnInto: (kind: BlockKind) => {
      const currentTree = ctx.latestTree.current;
      const activeFormat = ctx.format ?? ctx.savedFormatRef.current;
      if (activeFormat && activeFormat.ranges.length > 1) {
        ctx.executeOnBlocks(convertBlocks(currentTree, activeFormat.ranges.map((range) => range.blockId), kind));
        return;
      }
      const targetId = activeFormat?.ranges[0]?.blockId ?? ctx.savedBlockIdRef.current ?? ctx.focusedBlockId;
      if (!targetId) return;
      ctx.execute(convertBlock(currentTree, targetId, kind));
      ctx.setFocusedBlockId(targetId);
      ctx.setEditingMode("block");
    },
    insertBlock: (kind: BlockKind) => insertMobileBlock(ctx, kind),
    insertMedia: (kind: MediaInsertKind) => insertMobileMedia(ctx, kind),
    indent: () => {
      const targetId = ctx.savedBlockIdRef.current ?? ctx.focusedBlockId;
      if (targetId) { const tx = indentBlocks(ctx.latestTree.current, [targetId]); if (tx) ctx.execute(tx); }
    },
    outdent: () => {
      const targetId = ctx.savedBlockIdRef.current ?? ctx.focusedBlockId;
      if (targetId) { const tx = outdentBlocks(ctx.latestTree.current, [targetId]); if (tx) ctx.execute(tx); }
    },
    openBlockMenu: (anchor: AnchorRect) => {
      const targetId = ctx.savedBlockIdRef.current ?? ctx.focusedBlockId;
      if (!targetId) return;
      setMobileSubOverlayOpen(ctx, true);
      ctx.setBlockMenu({ ids: [targetId], anchor });
    },
    quoteInChat: () => quoteMobileSelection(ctx),
    copySelection: () => copyMobileSelection(ctx),
    setLink: (href: string | undefined) => setMobileLink(ctx, href),
    setColor: (color: ContentColor | undefined) => {
      const activeFormat = ctx.format ?? ctx.savedFormatRef.current;
      if (activeFormat?.ranges.length) {
        ctx.applyMarkToBlocks(activeFormat.ranges, "color", color);
        return;
      }
      const targetId = ctx.savedBlockIdRef.current ?? ctx.focusedBlockId;
      if (targetId) ctx.execute(colorBlocks(ctx.latestTree.current, [targetId], color));
    },
    setSubOverlayOpen: (open: boolean) => setMobileSubOverlayOpen(ctx, open),
  };
}

function useEditSurfaceRegistration(params: {
  mobile: boolean;
  readOnly: boolean;
  mobileBrowseEnabled: boolean;
  editingMode: "block" | "title" | null;
  focusedBlockId: string | null;
  format: FormatState | null;
  caretMarks: Partial<Record<ToggleableMark, boolean>>;
  tree: BlockTree;
  pageId: string;
  surfaceId: string;
  surfaceContainer: "main" | "peek";
  canQuoteChat: boolean;
  subOverlayOpenRef: RefObject<boolean>;
  mobileSurfaceActions: RefObject<ReturnType<typeof buildMobileActions>>;
  effectiveCanUndo(): boolean;
  effectiveCanRedo(): boolean;
  effectiveUndo(): boolean;
  effectiveRedo(): boolean;
}) {
  const {
    mobile, readOnly, mobileBrowseEnabled, editingMode, focusedBlockId, format, caretMarks,
    tree, pageId, surfaceId, surfaceContainer, canQuoteChat, subOverlayOpenRef, mobileSurfaceActions,
    effectiveCanUndo, effectiveCanRedo, effectiveUndo, effectiveRedo,
  } = params;

  useEffect(() => () => clearEditSurface(surfaceId), [surfaceId]);

  useEffect(() => {
    if (!mobile || readOnly) {
      clearEditSurface(surfaceId);
      return;
    }
    if (!editingMode) {
      if (mobileBrowseEnabled && format && format.ranges.length > 0) {
        registerEditSurface({
          surfaceId,
          mode: "selection",
          container: surfaceContainer,
          pageId,
          blockId: format.blockId,
          marks: format.marks,
          hasSelection: true,
          link: format.link,
          color: format.color,
          subOverlayOpen: subOverlayOpenRef.current,
          done: () => mobileSurfaceActions.current.done(),
          toggleMark: (mark) => mobileSurfaceActions.current.toggleMark(mark),
          setLink: (href) => mobileSurfaceActions.current.setLink(href),
          setColor: (color) => mobileSurfaceActions.current.setColor(color),
          copySelection: () => mobileSurfaceActions.current.copySelection(),
          quoteInChat: canQuoteChat ? () => mobileSurfaceActions.current.quoteInChat() : undefined,
          setSubOverlayOpen: (open) => mobileSurfaceActions.current.setSubOverlayOpen(open),
        });
        return;
      }
      clearEditSurface(surfaceId);
      return;
    }
    const block = focusedBlockId ? tree.by_id[focusedBlockId] : undefined;
    const isBlock = editingMode === "block" && Boolean(block);
    const hasSel = Boolean(format?.ranges.length);
    registerEditSurface({
      surfaceId,
      mode: editingMode === "title" || !isBlock ? "title" : "block",
      container: surfaceContainer,
      pageId,
      blockId: editingMode === "title" ? pageId : (block?.id ?? null),
      blockKind: block?.kind,
      marks: format ? format.marks : caretMarks,
      hasSelection: hasSel,
      link: format?.link,
      color: format?.color ?? block?.color,
      canUndo: effectiveCanUndo(),
      canRedo: effectiveCanRedo(),
      canIndent: isBlock && block ? Boolean(indentBlocks(tree, [block.id])) : false,
      canOutdent: isBlock && block ? Boolean(outdentBlocks(tree, [block.id])) : false,
      subOverlayOpen: subOverlayOpenRef.current,
      undo: effectiveUndo,
      redo: effectiveRedo,
      done: () => mobileSurfaceActions.current.done(),
      toggleMark: (mark) => mobileSurfaceActions.current.toggleMark(mark),
      turnInto: (kind) => mobileSurfaceActions.current.turnInto(kind),
      insertBlock: (kind) => mobileSurfaceActions.current.insertBlock(kind),
      insertMedia: isBlock ? (kind) => mobileSurfaceActions.current.insertMedia(kind) : undefined,
      indent: isBlock ? () => mobileSurfaceActions.current.indent() : undefined,
      outdent: isBlock ? () => mobileSurfaceActions.current.outdent() : undefined,
      openBlockMenu: isBlock ? (anchor) => mobileSurfaceActions.current.openBlockMenu(anchor) : undefined,
      quoteInChat: isBlock && canQuoteChat ? () => mobileSurfaceActions.current.quoteInChat() : undefined,
      setLink: (href) => mobileSurfaceActions.current.setLink(href),
      setColor: (color) => mobileSurfaceActions.current.setColor(color),
      setSubOverlayOpen: (open) => mobileSurfaceActions.current.setSubOverlayOpen(open),
    });
  }, [canQuoteChat, caretMarks, editingMode, effectiveCanRedo, effectiveCanUndo, effectiveRedo, effectiveUndo, focusedBlockId, format, mobile, mobileBrowseEnabled, mobileSurfaceActions, pageId, readOnly, subOverlayOpenRef, surfaceContainer, surfaceId, tree]);
}

function useMobileBlurHandler(params: {
  readOnly: boolean;
  mobile: boolean;
  embed: EmbedOptions | undefined;
  surfaceId: string;
  standaloneRef: RefObject<StandaloneEditorOptions | undefined>;
  subtreeRef: RefObject<SubtreeEditorOptions | undefined>;
  subOverlayOpenRef: RefObject<boolean>;
  equationEditRef: RefObject<EquationEditState | null>;
  mountDocRef: RefObject<HTMLDivElement | null>;
  articleRef: RefObject<HTMLElement | null>;
  setEditingMode: Dispatch<SetStateAction<"block" | "title" | null>>;
  setFocusedBlockId: Dispatch<SetStateAction<string | null>>;
}) {
  const {
    readOnly, mobile, embed, surfaceId, standaloneRef, subtreeRef, subOverlayOpenRef,
    equationEditRef, mountDocRef, articleRef, setEditingMode, setFocusedBlockId,
  } = params;
  return useCallback(() => {
    if (readOnly) return;
    if (standaloneRef.current) {
      if (subOverlayOpenRef.current || equationEditRef.current) return;
      requestAnimationFrame(() => {
        if (subOverlayOpenRef.current || equationEditRef.current) return;
        const active = document.activeElement;
        const root = mountDocRef.current;
        if (active instanceof Element && (
          root?.contains(active)
          || active.closest(".popover, .pop, .overlay, .format-bar, .menu, .slash, .mobile-edit-bar, .bottom-sheet, .topbar--mobile, .memo-entry__actions, .memo-inline-edit__foot, .memo-composer__foot, .memo-suggest-pop, .memo-recorder")
        )) return;
        if (mobile) {
          setEditingMode(null);
          setFocusedBlockId(null);
          clearEditSurface(surfaceId);
        }
        standaloneRef.current?.onBlurOutside?.();
      });
      return;
    }
    if (!mobile) return;
    requestAnimationFrame(() => {
      if (subOverlayOpenRef.current) return;
      const active = document.activeElement;
      const root = (embed || standaloneRef.current || subtreeRef.current) ? mountDocRef.current : articleRef.current;
      if (active instanceof Element && (root?.contains(active) || active.closest(".mobile-edit-bar, .bottom-sheet, .topbar--mobile, .side-peek__head--mobile"))) return;
      setEditingMode(null);
      setFocusedBlockId(null);
      clearEditSurface(surfaceId);
    });
  }, [articleRef, embed, equationEditRef, mobile, mountDocRef, readOnly, setEditingMode, setFocusedBlockId, standaloneRef, subOverlayOpenRef, subtreeRef, surfaceId]);
}

export function useMobileEditSurface(params: MobileEditSurfaceParams) {
  const {
    surfaceId, mobile, readOnly, embed, latestTree, blocksRef, articleRef, mountDocRef,
    resume, standaloneRef, subtreeRef, equationEditRef,
  } = params;

  const [focusedBlockId, setFocusedBlockId] = useState<string | null>(null);
  const [editingMode, setEditingMode] = useState<"block" | "title" | null>(null);
  const [caretMarks, setCaretMarks] = useState<Partial<Record<ToggleableMark, boolean>>>({});
  const subOverlayOpenRef = useRef(false);
  const savedBlockIdRef = useRef<string | null>(null);
  const savedCaretRef = useRef<{ blockId: string; start: number; end: number } | null>(null);
  const savedFormatRef = useRef<FormatState | null>(null);

  const marksAtBlockCaret = useCallback((block: Block, element: HTMLElement | null): Partial<Record<ToggleableMark, boolean>> => {
    if (!element) return {};
    const at = caretOffset(element);
    const active = resume.current && resume.current.blockId === block.id && resume.current.at === at
      ? (resume.current.marks ?? {})
      : (at > 0 ? sliceInlineContent(block.content, at - 1, at)[0]?.marks ?? {} : {});
    return Object.fromEntries(MARKS.map(({ mark }) => [mark, Boolean(active[mark])])) as Partial<Record<ToggleableMark, boolean>>;
  }, [resume]);

  useEffect(() => {
    if (!mobile || readOnly || editingMode !== "block" || !focusedBlockId) return;
    let frame = 0;
    const syncCaret = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (document.activeElement?.closest(".mobile-edit-bar, .bottom-sheet")) return;
        const element = editableWithin(blocksRef.current, focusedBlockId);
        const block = latestTree.current.by_id[focusedBlockId];
        if (!block || !element || !element.contains(document.activeElement)) return;
        setCaretMarks(marksAtBlockCaret(block, element));
      });
    };
    document.addEventListener("selectionchange", syncCaret);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("selectionchange", syncCaret);
    };
  }, [blocksRef, editingMode, focusedBlockId, latestTree, marksAtBlockCaret, mobile, readOnly]);

  const actionCtx: MobileActionContext = {
    ...params, focusedBlockId, setFocusedBlockId, setEditingMode, setCaretMarks,
    subOverlayOpenRef, savedBlockIdRef, savedCaretRef, savedFormatRef,
  };
  const mobileSurfaceActions = useRef(buildMobileActions(actionCtx));
  mobileSurfaceActions.current = buildMobileActions(actionCtx);

  useEditSurfaceRegistration({
    ...params, editingMode, focusedBlockId, caretMarks, subOverlayOpenRef, mobileSurfaceActions,
  });

  const handleContainerBlur = useMobileBlurHandler({
    readOnly, mobile, embed, surfaceId, standaloneRef, subtreeRef, subOverlayOpenRef,
    equationEditRef, mountDocRef, articleRef, setEditingMode, setFocusedBlockId,
  });

  const resetMobileEditSurface = useCallback(() => {
    setFocusedBlockId(null);
    setEditingMode(null);
    setCaretMarks({});
    subOverlayOpenRef.current = false;
    savedBlockIdRef.current = null;
    savedCaretRef.current = null;
    savedFormatRef.current = null;
    clearEditSurface(surfaceId);
  }, [surfaceId]);

  return {
    focusedBlockId, setFocusedBlockId, editingMode, setEditingMode, caretMarks, setCaretMarks,
    subOverlayOpenRef, marksAtBlockCaret, mobileSurfaceActions, handleContainerBlur, resetMobileEditSurface,
  };
}
