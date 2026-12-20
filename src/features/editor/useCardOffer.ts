import { useCallback, useEffect, useState, type RefObject } from "react";
import { createId } from "../../core/ids";
import { copyText } from "../../core/clipboard";
import { blockOrderBetween, createBlock, orderedBlocks } from "../../core/block-tree";
import { inlinePlainText } from "../../core/inline-content";
import { embedFromUrl } from "../../core/embeds";
import { imeComposing } from "../../core/keyboard";
import type { BlockTree, Embed } from "../../core/types";
import { rectOf } from "../../hooks/useAnchoredPosition";
import type { ToastTone } from "../../components/Toast";
import { useLinkHover, type CardOfferState, type HoveredLink } from "./LinkHoverCard";
import { embedLink, lineIsOnlyLink, type EditorTransaction } from "./editor-commands";
import type { PendingFocus } from "./editor-state";
import { editableWithin } from "./selection";

interface CardOfferParams {
  readOnly: boolean;
  tree: BlockTree;
  blocksRef: RefObject<HTMLDivElement | null>;
  execute(change: EditorTransaction | null, focus?: PendingFocus, options?: { cut?: readonly string[]; fold?: boolean }): void;
  openLink(): void;
  toast(message: string, tone?: ToastTone): void;
}

function useHoveredLinkActions(
  tree: BlockTree,
  execute: CardOfferParams["execute"],
  openLink: () => void,
  toast: CardOfferParams["toast"],
) {
  const linkHover = useLinkHover();
  const copyHoveredLink = (link: HoveredLink) => {
    linkHover.close();
    void copyText(link.href)
      .then(() => toast("Link copied", "success"))
      .catch(() => toast("Could not copy that link", "error"));
  };
  const editHoveredLink = (link: HoveredLink) => {
    linkHover.close();
    const editable = link.element.closest<HTMLElement>(".block__editable");
    if (!link.element.isConnected || !editable) return;
    editable.focus({ preventScroll: true });
    const range = document.createRange();
    range.selectNodeContents(link.element);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    openLink();
  };
  const embedHoveredLink = (link: HoveredLink, embed: Embed) => {
    linkHover.close();
    execute(embedLink(tree, link.blockId, link.href, embed, createId("block")));
  };
  return { linkHover, copyHoveredLink, editHoveredLink, embedHoveredLink };
}

export function useCardOffer({ readOnly, tree, blocksRef, execute, openLink, toast }: CardOfferParams) {
  const [cardOffer, setCardOffer] = useState<CardOfferState | null>(null);

  const offerCard = useCallback((blockId: string, href: string) => {
    const embed = embedFromUrl(href);
    if (!embed || readOnly) return;
    requestAnimationFrame(() => {
      const line = editableWithin(blocksRef.current, blockId);
      if (line) setCardOffer({ blockId, href, embed, anchor: rectOf(line), index: 0 });
    });
  }, [blocksRef, readOnly]);

  const takeCardOffer = useCallback((offer: CardOfferState) => {
    const block = tree.by_id[offer.blockId];
    if (!block || !lineIsOnlyLink(block, offer.href)) return;
    const change = embedLink(tree, offer.blockId, offer.href, offer.embed, createId("block"));
    if (!change) return;
    if (orderedBlocks(tree, block.id).length) {
      execute(change);
      return;
    }
    const siblings = orderedBlocks(tree, block.parent_id);
    const next = siblings[siblings.findIndex((item) => item.id === block.id) + 1];
    const reuse = Boolean(next && next.kind === "text" && !inlinePlainText(next.content).trim() && !orderedBlocks(tree, next.id).length);
    const lineId = reuse && next ? next.id : createId("block");
    const mutations = [...change.mutations];
    if (!reuse) {
      mutations.push({
        action: "put",
        block: createBlock(lineId, "text", {
          parent_id: block.parent_id,
          order: blockOrderBetween(tree, block.parent_id, block.id, next?.id),
        }),
      });
    }
    execute({ mutations }, { id: lineId, start: 0, force: true });
  }, [execute, tree]);

  useEffect(() => {
    if (!cardOffer) return;
    const onKey = (event: KeyboardEvent) => {
      if (imeComposing(event)) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        setCardOffer((current) => current && { ...current, index: current.index === 0 ? 1 : 0 });
        return;
      }
      if (event.key === "Enter" || event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setCardOffer(null);
        if (event.key === "Enter" && cardOffer.index === 0) takeCardOffer(cardOffer);
        return;
      }
      if (!["Shift", "Meta", "Control", "Alt", "CapsLock"].includes(event.key)) setCardOffer(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [cardOffer, takeCardOffer]);

  const offeredLine = cardOffer ? tree.by_id[cardOffer.blockId] : undefined;
  const offerStands = Boolean(cardOffer && offeredLine && lineIsOnlyLink(offeredLine, cardOffer.href));
  useEffect(() => {
    if (cardOffer && !offerStands) setCardOffer(null);
  }, [cardOffer, offerStands]);

  const hovered = useHoveredLinkActions(tree, execute, openLink, toast);

  return { cardOffer, setCardOffer, offerStands, offerCard, takeCardOffer, ...hovered };
}
