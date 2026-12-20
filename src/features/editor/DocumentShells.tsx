import type { Dispatch, ReactNode, RefObject, SetStateAction } from "react";
import type { Item } from "../../core/block-layout";
import { pageName } from "../../core/block-tree";
import { imeComposing } from "../../core/keyboard";
import type { NotePage } from "../../core/types";
import type { AnchorRect } from "../../hooks/useAnchoredPosition";
import { PageIcon } from "./block-registry";
import { headKindOf, linkLineForBlock } from "./DocumentBlockList";
import type { PageMenuOpen, StandaloneEditorOptions, SubtreeEditorOptions } from "./document-types";
import type { EmbedOptions } from "./editor-state";
import type { BlockReference } from "./mentions";
import { PageFrame } from "./PageFrame";
import { PageIconMark } from "./PageIcon";

export function StandaloneDocumentShell({
  pageId,
  standalone,
  mountDocRef,
  hasActiveOverlay,
  effectiveUndo,
  effectiveRedo,
  handleContainerBlur,
  blocksContainer,
  overlays,
}: {
  pageId: string;
  standalone: StandaloneEditorOptions;
  mountDocRef: RefObject<HTMLDivElement | null>;
  hasActiveOverlay: boolean;
  effectiveUndo(): boolean;
  effectiveRedo(): boolean;
  handleContainerBlur(): void;
  blocksContainer: ReactNode;
  overlays: ReactNode;
}) {
  return (
    <div
      ref={mountDocRef}
      className={`memo-doc ${standalone.compact ? "memo-doc--compact" : ""}`}
      data-page-id={pageId}
      aria-label={standalone.ariaLabel}
      onKeyDownCapture={(event) => {
        if (imeComposing(event)) return;
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
          event.preventDefault();
          event.stopPropagation();
          if (event.shiftKey) effectiveRedo();
          else effectiveUndo();
          return;
        }
        if (hasActiveOverlay) return;
        if (standalone.onShortcut?.(event)) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onBlurCapture={handleContainerBlur}
    >
      {blocksContainer}
      {overlays}
    </div>
  );
}

export function SubtreeDocumentShell({
  pageId,
  subtree,
  subtreeRef,
  mountDocRef,
  hasBlockingState,
  handleContainerBlur,
  blocksContainer,
  overlays,
}: {
  pageId: string;
  subtree: SubtreeEditorOptions;
  subtreeRef: RefObject<SubtreeEditorOptions | undefined>;
  mountDocRef: RefObject<HTMLDivElement | null>;
  hasBlockingState: boolean;
  handleContainerBlur(): void;
  blocksContainer: ReactNode;
  overlays: ReactNode;
}) {
  return (
    <div
      ref={mountDocRef}
      className="canvas-card-editor"
      data-page-id={pageId}
      data-card-id={subtree.rootId}
      onPointerDown={(event) => { event.stopPropagation(); }}
      onMouseDown={(event) => { event.stopPropagation(); }}
      onClick={(event) => { event.stopPropagation(); }}
      onDoubleClick={(event) => { event.stopPropagation(); }}
      onKeyDownCapture={(event) => {
        if (imeComposing(event)) return;
        if (event.key === "Escape" && !hasBlockingState) {
          event.preventDefault();
          event.stopPropagation();
          subtreeRef.current?.onExit?.();
          return;
        }
        const lower = event.key.toLowerCase();
        if (event.metaKey || event.ctrlKey) {
          if (["z", "y", "a", "c", "x", "v"].includes(lower)) event.stopPropagation();
        } else if (
          event.key.startsWith("Arrow") || event.key === "Backspace" || event.key === "Delete"
          || event.key === "Enter" || event.key === " " || event.key === "Tab"
        ) {
          event.stopPropagation();
        }
      }}
      onBlurCapture={handleContainerBlur}
    >
      {blocksContainer}
      {overlays}
    </div>
  );
}

export function EmbedDocumentShell({
  page,
  pages,
  items,
  embed,
  shownPages,
  shareToken,
  pageMenu,
  mountDocRef,
  linksOf,
  followLink,
  setPageMenu,
  setBacklinksFor,
  handleContainerBlur,
  blocksContainer,
  overlays,
}: {
  page: NotePage;
  pages: Record<string, NotePage>;
  items: Item[];
  embed: EmbedOptions;
  shownPages: readonly string[];
  shareToken: string | undefined;
  pageMenu: PageMenuOpen | null;
  mountDocRef: RefObject<HTMLDivElement | null>;
  linksOf(id: string): BlockReference[];
  followLink(pageId: string, full?: boolean | "split-right"): void;
  setPageMenu: Dispatch<SetStateAction<PageMenuOpen | null>>;
  setBacklinksFor: Dispatch<SetStateAction<{ id: string; anchor: AnchorRect } | null>>;
  handleContainerBlur(): void;
  blocksContainer: ReactNode;
  overlays: ReactNode;
}) {
  const mount = embed.mount;
  const linkLineOf = (block: Parameters<typeof linkLineForBlock>[0]) => linkLineForBlock(block, pages, shownPages, shareToken, linksOf);
  return (
    <div ref={mountDocRef} className="mount-doc" data-page-id={page.id} onBlurCapture={handleContainerBlur}>
      <PageFrame
        pageId={page.id}
        name={pageName(page)}
        depth={0}
        readOnly={!mount?.movable}
        locked={mount?.locked}
        menuOpen={pageMenu?.from === "frame"}
        dragging={false}
        references={linksOf(page.id).length}
        onMenu={(anchor) => setPageMenu({ from: "frame", anchor })}
        onDragStart={(event) => mount?.dragStart(event)}
        onDragEnd={() => mount?.dragEnd()}
        onReferences={(anchor) => setBacklinksFor({ id: page.id, anchor })}
        mark={page.icon || page.icon_image ? <span className="page-frame__mark-emoji"><PageIconMark page={page} size={15} /></span> : <PageIcon size={16} />}
        headKind={page.title ? "page-title" : headKindOf(items, linkLineOf)}
        onToggle={() => mount?.showAsLink()}
      >
        {page.title ? (
          <div className="mount-title">
            <button type="button" className="mount-title__open" onClick={(event) => followLink(page.id, event.altKey ? "split-right" : (event.metaKey || event.ctrlKey))}>
              <span className="mount-title__label">{page.title}</span>
            </button>
          </div>
        ) : null}
        {blocksContainer}
      </PageFrame>
      {overlays}
    </div>
  );
}
