import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import { inlinePlainText } from "../../core/inline-content";
import { isPhraseQuote, supportsPageChat, type ChatBlockQuoteItem } from "../../core/page-chat";
import type { Block, BlockTree, NotePage } from "../../core/types";
import {
  getHoveredQuoteAnchor,
  subscribeHoveredQuoteAnchor,
  usePageQuotes,
  useShowQuoteAnchors,
} from "../chat/usePageQuotes";
import type { EmbedOptions } from "./editor-state";
import { clearChatQuoteHighlights, findMatchRanges, rangeContainsPoint, setChatQuoteHighlights } from "./landing";
import type { QuotePopoverState, ReadOnlyQuoteState, StandaloneEditorOptions } from "./document-types";

interface DocumentQuotesParams {
  page: NotePage;
  tree: BlockTree;
  readOnly: boolean;
  historical: boolean;
  embed: EmbedOptions | undefined;
  standalone: StandaloneEditorOptions | undefined;
  subtreeRootId: string | undefined;
  shareToken: string | undefined;
  chatVisible: boolean | undefined;
  chatOpenProp: boolean | undefined;
  uiChatOpen: boolean;
  canQuoteChat: boolean;
  surfaceId: string;
  blocksRef: RefObject<HTMLDivElement | null>;
  openChat(options: { pageId: string; messageId?: string; quoteBlockId?: string; quotePreview?: string }): void;
  onOpenChatFromQuote?: (messageId: string) => void;
}

type QuotePhraseHit = { blockId: string; messageId: string; selected: string; range: Range };

export function quoteBlockPlainText(block: Block): string {
  let blockText = inlinePlainText(block.content).replace(/\s+/g, " ").trim();
  if (!blockText && block.kind === "table" && block.table?.rows) {
    blockText = Object.values(block.table.rows)
      .sort((a, b) => a.order - b.order)
      .flatMap((r) => Object.values(r.cells).map((cell) => inlinePlainText(cell).trim()))
      .filter(Boolean)
      .join(" · ");
  }
  return blockText;
}

function collectQuoteHighlights(
  root: HTMLDivElement,
  pageId: string,
  tree: BlockTree,
  quotesByBlock: ReadonlyMap<string, ChatBlockQuoteItem[]>,
  quotePopover: QuotePopoverState | null,
): { passiveRanges: Range[]; activeRanges: Range[]; hits: QuotePhraseHit[] } {
  const hovered = getHoveredQuoteAnchor();
  const activeHover = hovered && hovered.pageId === pageId ? hovered : null;
  const passiveRanges: Range[] = [];
  const activeRanges: Range[] = [];
  const hits: QuotePhraseHit[] = [];
  const activeMatchedBlocks = new Set<string>();

  for (const [blockId, items] of quotesByBlock) {
    const block = tree.by_id[blockId];
    if (!block) continue;
    const blockEl = root.querySelector<HTMLElement>(`.block[data-block-id="${CSS.escape(blockId)}"]`);
    if (!blockEl || blockEl.closest(".blocks") !== root) continue;
    const blockText = quoteBlockPlainText(block);
    for (const item of items) {
      if (!isPhraseQuote(blockText, item.selected)) continue;
      const ranges = findMatchRanges(blockEl, item.selected);
      if (!ranges.length) continue;
      const isHoveredItem = Boolean(
        activeHover
        && activeHover.blockId === blockId
        && (!activeHover.messageId || activeHover.messageId === item.messageId),
      );
      const isPopoverFocused = Boolean(
        quotePopover
        && quotePopover.blockId === blockId
        && (!quotePopover.focusedMessageId || quotePopover.focusedMessageId === item.messageId),
      );
      if (isHoveredItem || isPopoverFocused) {
        activeMatchedBlocks.add(blockId);
        for (const r of ranges) activeRanges.push(r);
      } else {
        for (const r of ranges) passiveRanges.push(r);
      }
      for (const r of ranges) {
        hits.push({ blockId, messageId: item.messageId, selected: item.selected, range: r });
      }
    }
  }

  if (activeHover && !activeMatchedBlocks.has(activeHover.blockId)) {
    const targetEl = root.querySelector<HTMLElement>(`.block[data-block-id="${CSS.escape(activeHover.blockId)}"]`);
    if (targetEl && targetEl.closest(".blocks") === root) {
      targetEl.classList.add("is-quote-hover");
    }
  }

  return { passiveRanges, activeRanges, hits };
}

function useReadOnlyQuoteSelection(
  readOnly: boolean,
  canQuoteChat: boolean,
  blocksRef: RefObject<HTMLDivElement | null>,
  setReadOnlyQuote: (value: ReadOnlyQuoteState | null) => void,
) {
  useEffect(() => {
    if (!readOnly || !canQuoteChat) {
      setReadOnlyQuote(null);
      return;
    }
    const syncSelection = () => {
      const root = blocksRef.current;
      const sel = window.getSelection();
      if (!root || !sel || sel.isCollapsed || sel.rangeCount === 0) {
        setReadOnlyQuote(null);
        return;
      }
      const range = sel.getRangeAt(0);
      const startEl = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
      const endEl = range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement;
      if (!startEl || !endEl || !root.contains(startEl) || !root.contains(endEl)) {
        setReadOnlyQuote(null);
        return;
      }
      const blockId = startEl.closest<HTMLElement>("[data-block-id]")?.dataset.blockId;
      const preview = sel.toString().replace(/\s+/g, " ").trim().slice(0, 140);
      if (!blockId || !preview) {
        setReadOnlyQuote(null);
        return;
      }
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        setReadOnlyQuote(null);
        return;
      }
      setReadOnlyQuote({
        blockId,
        preview,
        anchor: { top: rect.top, left: rect.left, bottom: rect.bottom, right: rect.right, width: rect.width, height: rect.height },
      });
    };
    let frame = 0;
    const onMouseUp = () => {
      cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(syncSelection);
    };
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        setReadOnlyQuote(null);
        return;
      }
      cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(syncSelection);
    };
    document.addEventListener("mouseup", onMouseUp);
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("mouseup", onMouseUp);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [blocksRef, canQuoteChat, readOnly, setReadOnlyQuote]);
}

function useQuoteHighlightSync(
  blocksRef: RefObject<HTMLDivElement | null>,
  quotePhraseHitsRef: RefObject<QuotePhraseHit[]>,
  pageId: string,
  tree: BlockTree,
  quotesByBlock: ReadonlyMap<string, ChatBlockQuoteItem[]>,
  quotePopover: QuotePopoverState | null,
  showQuotesFeature: boolean,
  showQuoteAnchors: boolean,
  surfaceId: string,
) {
  useEffect(() => {
    const syncQuoteVisuals = () => {
      const root = blocksRef.current;
      if (!root) {
        clearChatQuoteHighlights(surfaceId);
        quotePhraseHitsRef.current = [];
        return;
      }
      for (const prev of root.querySelectorAll<HTMLElement>(".block.is-quote-hover")) {
        prev.classList.remove("is-quote-hover");
      }
      if (!showQuotesFeature || !showQuoteAnchors || quotesByBlock.size === 0) {
        clearChatQuoteHighlights(surfaceId);
        quotePhraseHitsRef.current = [];
        return;
      }
      const { passiveRanges, activeRanges, hits } = collectQuoteHighlights(root, pageId, tree, quotesByBlock, quotePopover);
      quotePhraseHitsRef.current = hits;
      setChatQuoteHighlights(surfaceId, passiveRanges, activeRanges);
    };

    const rafId = window.requestAnimationFrame(syncQuoteVisuals);
    const stopHover = subscribeHoveredQuoteAnchor(syncQuoteVisuals);
    const mountedRoot = blocksRef.current;
    return () => {
      window.cancelAnimationFrame(rafId);
      stopHover();
      clearChatQuoteHighlights(surfaceId);
      quotePhraseHitsRef.current = [];
      if (mountedRoot) {
        for (const prev of mountedRoot.querySelectorAll<HTMLElement>(".block.is-quote-hover")) {
          prev.classList.remove("is-quote-hover");
        }
      }
    };
  }, [blocksRef, pageId, quotePhraseHitsRef, quotePopover, quotesByBlock, showQuoteAnchors, showQuotesFeature, surfaceId, tree]);
}

export function useDocumentQuotes({
  page,
  tree,
  readOnly,
  historical,
  embed,
  standalone,
  subtreeRootId,
  shareToken,
  chatVisible,
  chatOpenProp,
  uiChatOpen,
  canQuoteChat,
  surfaceId,
  blocksRef,
  openChat,
  onOpenChatFromQuote,
}: DocumentQuotesParams) {
  const [readOnlyQuote, setReadOnlyQuote] = useState<ReadOnlyQuoteState | null>(null);
  const showQuotesFeature = Boolean(
    !standalone && !subtreeRootId && !historical && !embed && supportsPageChat(page.kind) && (chatVisible ?? !shareToken),
  );
  const effectiveChatOpen = chatOpenProp ?? (uiChatOpen && !shareToken);
  const [showQuoteAnchors] = useShowQuoteAnchors();
  const { quotesByBlock } = usePageQuotes({ pageId: page.id, enabled: showQuotesFeature, shareToken });
  const [quotePopover, setQuotePopover] = useState<QuotePopoverState | null>(null);
  const quotePhraseHitsRef = useRef<QuotePhraseHit[]>([]);

  const openChatFromQuote = useCallback((messageId: string) => {
    if (onOpenChatFromQuote) onOpenChatFromQuote(messageId);
    else openChat({ pageId: page.id, messageId });
  }, [onOpenChatFromQuote, openChat, page.id]);

  useEffect(() => {
    if (!showQuoteAnchors || !showQuotesFeature) setQuotePopover(null);
  }, [page.id, showQuoteAnchors, showQuotesFeature]);

  useQuoteHighlightSync(
    blocksRef, quotePhraseHitsRef, page.id, tree, quotesByBlock, quotePopover,
    showQuotesFeature, showQuoteAnchors, surfaceId,
  );
  useReadOnlyQuoteSelection(readOnly, canQuoteChat, blocksRef, setReadOnlyQuote);

  const handleReadOnlyQuoteClick = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (!readOnly || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (!showQuotesFeature || !showQuoteAnchors || quotePhraseHitsRef.current.length === 0) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    const target = event.target as HTMLElement | null;
    if (!target || target.closest("a, button, .mention, .quote-pop, .block__quote-badge")) return;
    const hit = quotePhraseHitsRef.current.find((entry) => rangeContainsPoint(entry.range, event.clientX, event.clientY));
    if (!hit) return;
    const rect = hit.range.getClientRects()[0] ?? hit.range.getBoundingClientRect();
    if (effectiveChatOpen) {
      setQuotePopover(null);
      openChatFromQuote(hit.messageId);
      return;
    }
    setQuotePopover({
      blockId: hit.blockId,
      focusedMessageId: hit.messageId,
      anchor: { top: rect.top, left: rect.left, bottom: rect.bottom, right: rect.right, width: rect.width, height: rect.height },
    });
  }, [effectiveChatOpen, openChatFromQuote, readOnly, showQuoteAnchors, showQuotesFeature]);

  return {
    showQuotesFeature, effectiveChatOpen, showQuoteAnchors, quotesByBlock,
    quotePopover, setQuotePopover, readOnlyQuote, setReadOnlyQuote,
    openChatFromQuote, handleReadOnlyQuoteClick,
  };
}
