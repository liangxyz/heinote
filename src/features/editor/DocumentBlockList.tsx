import { AppWindow, Frame, Link2, Presentation, Type } from "lucide-react";
import {
  lazy,
  Suspense,
  type ClipboardEvent,
  type CSSProperties,
  type Dispatch,
  type DragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import { flushSync } from "react-dom";
import { Popover } from "../../components/Popover";
import type { Item, Rendered } from "../../core/block-layout";
import { lineLink, orderedBlocks, pageName } from "../../core/block-tree";
import { createId } from "../../core/ids";
import { mountedLink, soleLink, type ShownLink, type ToggleableMark } from "../../core/inline-content";
import { evaluateQuoteStatus, type ChatBlockQuoteItem } from "../../core/page-chat";
import { inTrash, isPurging } from "../../core/page-tree";
import type { Block, BlockTree, NotePage } from "../../core/types";
import type { AnchorRect } from "../../hooks/useAnchoredPosition";
import { AppSurface } from "../artifact/AppSurface";
import { viewKindLabel } from "../database/database-model";
import { InlineDatabase } from "../database/InlineDatabase";
import { BlockRow, type BlockActions, type LinkLine } from "./BlockRow";
import { MentionMenu } from "./MentionMenu";
import { PageFrame } from "./PageFrame";
import { RemoteCarets } from "./RemoteCarets";
import { SlashMenu, type Command } from "./SlashMenu";
import { DatabaseIcon, PageIcon } from "./block-registry";
import type { PageMenuOpen, QuotePopoverState, SelectedToken, StandaloneEditorOptions } from "./document-types";
import { insertBlockAfter, type EditorTransaction } from "./editor-commands";
import type { DropState, EmbedOptions, MentionState, MountHandle, PendingFocus, ShownRef, SlashState } from "./editor-state";
import { mentionDescriber, type BlockReference, type MentionItem } from "./mentions";
import { caretPointFromViewport, editableWithin, focusAtEnd, placeCaretNear, rowsWithin } from "./selection";
import { PROGRESSIVE_BATCH, PROGRESSIVE_INITIAL } from "./useProgressiveRender";

const CanvasPage = lazy(() => import("../canvas/CanvasPage").then((module) => ({ default: module.CanvasPage })));

export interface DocumentBlockListProps {
  page: NotePage;
  activePage: NotePage;
  pages: Record<string, NotePage>;
  tree: BlockTree;
  latestTree: RefObject<BlockTree>;
  items: Item[];
  here: string;
  shownPages: readonly string[];
  embed: EmbedOptions | undefined;
  standalone: StandaloneEditorOptions | undefined;
  subtreeRootId: string | undefined;
  surfaceContainer: "main" | "peek";
  shareToken: string | undefined;
  readOnly: boolean;
  historical: boolean;
  mobile: boolean;
  mobileBrowseEnabled: boolean;
  blocksEditable: boolean;
  editingMode: "block" | "title" | null;
  lonely: boolean;
  visibleCount: number;
  hasMoreItems: boolean;
  tailSentinelRef: RefObject<HTMLDivElement | null>;
  blocksRef: RefObject<HTMLDivElement | null>;
  lastPointerTypeRef: RefObject<string>;
  hadSelectionOnPointerDownRef: RefObject<boolean>;
  selectedSet: ReadonlySet<string>;
  dragging: ReadonlySet<string>;
  dragIds: string[] | null;
  drop: DropState | null;
  uploads: Record<string, "uploading" | "failed">;
  uploadProgress: Record<string, number>;
  showQuotesFeature: boolean;
  showQuoteAnchors: boolean;
  quotesByBlock: ReadonlyMap<string, ChatBlockQuoteItem[]>;
  quotePopover: QuotePopoverState | null;
  pageMenu: PageMenuOpen | null;
  slash: SlashState | null;
  slashIndex: number;
  commands: Command[];
  mention: MentionState | null;
  mentionIndex: number;
  mentionOptions: MentionItem[];
  actions: BlockActions;
  ownerOf(blockId: string): string;
  canEdit(pageId: string): boolean;
  selectPage(pageId: string): void;
  linksOf(id: string): BlockReference[];
  nameOf(id: string): string;
  followLink(pageId: string, full?: boolean | "split-right"): void;
  setShown(ref: ShownRef, shown: boolean): void;
  setLocked(ref: ShownRef, locked: boolean): void;
  removeMount(block: Block, offset: number): void;
  nextEditable(blockId: string, direction: -1 | 1): HTMLElement | null;
  runCommand(block: Block, command: Command): void;
  chooseMention(block: Block, item: MentionItem): void;
  execute(change: EditorTransaction | null, focus?: PendingFocus, options?: { cut?: readonly string[]; fold?: boolean }): void;
  endDrag(): void;
  startFrameDrag(id: string, event: DragEvent<HTMLButtonElement>): void;
  beginBlockMove(event: ReactPointerEvent<HTMLDivElement>): void;
  beginPointerSelection(event: ReactPointerEvent<HTMLDivElement>): void;
  onBlocksMouseDown(event: ReactMouseEvent<HTMLDivElement>): void;
  onBlocksContextMenu(event: ReactMouseEvent<HTMLDivElement>): void;
  onCopySelection(event: ClipboardEvent<HTMLDivElement>): void;
  onCutSelection(event: ClipboardEvent<HTMLDivElement>): void;
  onPasteSelection(event: ClipboardEvent<HTMLDivElement>): void;
  openMentionedPage(event: ReactMouseEvent<HTMLDivElement>): void;
  openMentionedPageMiddle(event: ReactMouseEvent<HTMLDivElement>): void;
  handleReadOnlyQuoteClick(event: ReactMouseEvent<HTMLDivElement>): void;
  linkHoverOver(event: ReactPointerEvent<HTMLElement>): void;
  linkHoverOut(event: ReactPointerEvent<HTMLElement>): void;
  leaveFiles(): void;
  blockTextDrags(event: DragEvent<HTMLDivElement>): void;
  marksAtBlockCaret(block: Block, element: HTMLElement | null): Partial<Record<ToggleableMark, boolean>>;
  setBlockSelection: Dispatch<SetStateAction<{ anchor: string; focus: string } | null>>;
  setDragIds: Dispatch<SetStateAction<string[] | null>>;
  setPageMenu: Dispatch<SetStateAction<PageMenuOpen | null>>;
  setBacklinksFor: Dispatch<SetStateAction<{ id: string; anchor: AnchorRect } | null>>;
  setSlash: Dispatch<SetStateAction<SlashState | null>>;
  setMention: Dispatch<SetStateAction<MentionState | null>>;
  setSelectedToken: Dispatch<SetStateAction<SelectedToken | null>>;
  setFocusedBlockId: Dispatch<SetStateAction<string | null>>;
  setEditingMode: Dispatch<SetStateAction<"block" | "title" | null>>;
  setCaretMarks: Dispatch<SetStateAction<Partial<Record<ToggleableMark, boolean>>>>;
  renderNestedEditor(props: {
    page: NotePage;
    readOnly: boolean;
    historical: boolean;
    embed: EmbedOptions;
    surfaceContainer: "main" | "peek";
  }): ReactNode;
}

export function linkLineForBlock(
  block: Block,
  pages: Record<string, NotePage>,
  shownPages: readonly string[],
  shareToken: string | undefined,
  linksOf: (id: string) => BlockReference[],
): LinkLine | undefined {
  if (block.kind !== "text") return undefined;
  const link = soleLink(block.content);
  if (!link || link.expanded) return undefined;
  const view = mentionDescriber(() => pages, undefined, shownPages, shareToken ? "未公开页面" : "No access")(link);
  const target = link.page_id;
  return {
    target,
    label: view.label,
    mark: view.icon || (view.glyph === "database" ? <DatabaseIcon size={16} /> : view.glyph === "app" ? <AppWindow size={16} /> : view.glyph === "canvas" ? <Frame size={16} /> : view.glyph === "typst" ? <Type size={16} /> : view.glyph === "slides" ? <Presentation size={16} /> : <PageIcon size={16} />),
    count: view.state === "missing" ? 0 : linksOf(target).length,
    still: Boolean(view.state),
  };
}

export function headKindOf(
  list: Item[],
  linkLineOf: (block: Block) => LinkLine | undefined,
): string {
  const first = list[0];
  if (!first) return "text";
  if (first.kind === "page") return first.page.name ? "title" : headKindOf(first.items, linkLineOf);
  const { block } = first.row;
  if (linkLineOf(block)) return "row";
  return block.kind;
}

export function DocumentBlockList(props: DocumentBlockListProps) {
  const {
    page, activePage, pages, tree, latestTree, items, here, shownPages, embed, standalone,
    subtreeRootId, surfaceContainer, shareToken, readOnly, historical, mobile, mobileBrowseEnabled,
    blocksEditable, editingMode, lonely, visibleCount, hasMoreItems, tailSentinelRef, blocksRef,
    lastPointerTypeRef, hadSelectionOnPointerDownRef, selectedSet, dragging, dragIds, drop,
    uploads, uploadProgress, showQuotesFeature, showQuoteAnchors, quotesByBlock, quotePopover,
    pageMenu, slash, slashIndex, commands, mention, mentionIndex, mentionOptions, actions,
    ownerOf, canEdit, selectPage, linksOf, nameOf, followLink, setShown, setLocked, removeMount,
    nextEditable, runCommand, chooseMention, execute, endDrag, startFrameDrag, beginBlockMove,
    beginPointerSelection, onBlocksMouseDown, onBlocksContextMenu, onCopySelection, onCutSelection, onPasteSelection,
    openMentionedPage, openMentionedPageMiddle, handleReadOnlyQuoteClick, linkHoverOver,
    linkHoverOut, leaveFiles, blockTextDrags, marksAtBlockCaret, setBlockSelection, setDragIds,
    setPageMenu, setBacklinksFor, setSlash, setMention, setSelectedToken, setFocusedBlockId,
    setEditingMode, setCaretMarks, renderNestedEditor,
  } = props;

  const linkLineOf = (block: Block) => linkLineForBlock(block, pages, shownPages, shareToken, linksOf);

  const mountHandle = (row: Block, options: {
    locked: boolean;
    whole: boolean;
    removable: boolean;
    toggleLock(): void;
    showAsLink(): void;
    removeHere(): void;
  }): MountHandle => ({
    locked: options.locked,
    canChange: !readOnly,
    canToggle: !historical,
    movable: !readOnly && options.whole,
    removable: options.removable,
    toggleLock: options.toggleLock,
    showAsLink: options.showAsLink,
    removeHere: options.removeHere,
    dragStart: (event) => {
      const element = rowsWithin(blocksRef.current).find((item) => item.dataset.blockId === row.id);
      if (element) event.dataTransfer.setDragImage(element, 12, 12);
      event.dataTransfer.effectAllowed = "move";
      setBlockSelection(null);
      setDragIds([row.id]);
    },
    dragEnd: endDrag,
    stepOut: () => execute(insertBlockAfter(tree, row.id, createId("block"))),
    caretOut: (direction, x) => {
      const next = nextEditable(row.id, direction);
      if (!next) return false;
      placeCaretNear(next, x, direction === 1 ? "top" : "bottom");
      return true;
    },
  });

  const mountFrame = (key: string, content: ReactNode) => (
    <div
      key={key}
      className="mount"
      onPointerDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onCopy={(event) => event.stopPropagation()}
      onCut={(event) => event.stopPropagation()}
      onDragStart={(event) => event.stopPropagation()}
      onDragOver={(event) => event.stopPropagation()}
      onDrop={(event) => event.stopPropagation()}
    >
      {content}
    </div>
  );

  const renderDatabase = (key: string, target: NotePage, handle: MountHandle, pinnedViewId?: string): ReactNode => {
    const pinnedView = pinnedViewId ? target.database?.views.find((item) => item.id === pinnedViewId) : undefined;
    const caption = pinnedViewId ? (
      <span className="block-cap">
        <Link2 size={13} aria-hidden="true" />
        <span className="block-cap__text">
          Linked to {pageName(target) || "Untitled"}
          {pinnedView ? <> · {pinnedView.name || viewKindLabel(pinnedView.kind)}</> : null}
        </span>
        <button type="button" className="block-cap__open" onClick={() => selectPage(target.id)}>Open</button>
      </span>
    ) : undefined;
    return (
      <div key={key} className="db-frame">
        <PageFrame
          pageId={target.id}
          name={pageName(target)}
          title={caption}
          depth={0}
          readOnly={!handle.movable}
          locked={handle.locked}
          menuOpen={pageMenu?.from === "database" && pageMenu.key === key}
          dragging={false}
          references={linksOf(target.id).length}
          onMenu={(anchor) => setPageMenu({ from: "database", key, pageId: target.id, anchor, mount: handle })}
          onDragStart={handle.dragStart}
          onDragEnd={handle.dragEnd}
          onReferences={(anchor) => setBacklinksFor({ id: target.id, anchor })}
          mark={target.icon ? <span className="page-frame__mark-emoji">{target.icon}</span> : <DatabaseIcon size={16} />}
          headKind="database"
          onToggle={handle.showAsLink}
        >
          <InlineDatabase
            databaseId={target.id}
            readOnly={historical || handle.locked || !canEdit(target.id)}
            historical={historical}
            pinnedViewId={pinnedViewId}
          />
        </PageFrame>
      </div>
    );
  };

  const renderApp = (key: string, target: NotePage, handle: MountHandle): ReactNode => (
    <div key={key} className="db-frame">
      <PageFrame
        pageId={target.id}
        name={pageName(target)}
        depth={0}
        readOnly={!handle.movable}
        locked={handle.locked}
        menuOpen={pageMenu?.from === "app" && pageMenu.key === key}
        dragging={false}
        references={linksOf(target.id).length}
        onMenu={(anchor) => setPageMenu({ from: "app", key, pageId: target.id, anchor, mount: handle })}
        onDragStart={handle.dragStart}
        onDragEnd={handle.dragEnd}
        onReferences={(anchor) => setBacklinksFor({ id: target.id, anchor })}
        mark={target.icon ? <span className="page-frame__mark-emoji">{target.icon}</span> : <AppWindow size={16} />}
        headKind="app"
        onToggle={handle.showAsLink}
      >
        <AppSurface page={target} embedded shareToken={shareToken} onOpen={() => selectPage(target.id)} />
      </PageFrame>
    </div>
  );

  const renderCanvas = (key: string, target: NotePage, handle: MountHandle): ReactNode => (
    <div key={key} className="db-frame">
      <PageFrame
        pageId={target.id}
        name={pageName(target)}
        depth={0}
        readOnly={!handle.movable}
        locked={handle.locked}
        menuOpen={false}
        dragging={false}
        references={linksOf(target.id).length}
        onMenu={(anchor) => setPageMenu({ from: "app", key, pageId: target.id, anchor, mount: handle })}
        onDragStart={handle.dragStart}
        onDragEnd={handle.dragEnd}
        onReferences={(anchor) => setBacklinksFor({ id: target.id, anchor })}
        mark={target.icon ? <span className="page-frame__mark-emoji">{target.icon}</span> : <Frame size={16} />}
        headKind="canvas"
        onToggle={handle.showAsLink}
      >
        <div style={{ height: 420, display: "flex", borderRadius: 8, overflow: "hidden", border: "1px solid var(--hairline)" }}>
          {target.block_tree ? (
            <Suspense fallback={null}>
              <CanvasPage page={target as typeof target & { block_tree: NonNullable<typeof target.block_tree> }} readOnly shareToken={shareToken} />
            </Suspense>
          ) : (
            <div className="page-loading" aria-busy="true"><span className="page-loading__line" /><span className="page-loading__line" /></div>
          )}
        </div>
      </PageFrame>
    </div>
  );

  const renderPage = (key: string, target: NotePage, handle: MountHandle, pinnedViewId?: string): ReactNode => {
    if (target.id === here) return null;
    if (target.kind === "database") return renderDatabase(key, target, handle, pinnedViewId);
    if (target.kind === "app") return renderApp(key, target, handle);
    if (target.kind === "canvas") return renderCanvas(key, target, handle);
    if (shownPages.includes(target.id)) return <p key={key} className="mount-note" role="note">This page is shown above.</p>;
    return mountFrame(key, renderNestedEditor({
      page: target,
      readOnly: historical || handle.locked || !canEdit(target.id),
      historical,
      embed: { topPageId: here, shownPages, mount: handle },
      surfaceContainer,
    }));
  };

  const renderMount = (block: Block, link: ShownLink, at: number, whole: boolean): ReactNode => {
    const handle = mountHandle(block, {
      locked: Boolean(link.locked),
      whole,
      removable: true,
      toggleLock: () => setLocked({ line: block.id, at }, !link.locked),
      showAsLink: () => setShown({ line: block.id, at }, false),
      removeHere: () => removeMount(block, at),
    });
    const target = pages[link.page_id];
    const shown = Boolean(target && !target.archived && !isPurging(pages, target.id) && (inTrash(pages, page.id) || !inTrash(pages, target.id)));
    return shown && target ? renderPage(`${link.page_id}:${at}`, target, handle, link.view) : null;
  };

  const renderMounts = (block: Block): { replace?: ReactNode; after?: ReactNode } => {
    if (!block.content.some((run) => run.mention?.kind === "page" && run.mention.expanded)) return {};
    const whole = mountedLink(block.content);
    if (whole) {
      const at = block.content.findIndex((run) => run.mention);
      const offset = block.content.slice(0, at).reduce((sum, run) => sum + run.text.length, 0);
      const drawn = renderMount(block, whole, offset, true);
      if (drawn) return { replace: drawn };
    }
    const mounts: ReactNode[] = [];
    let offset = 0;
    for (const run of block.content) {
      const at = offset;
      offset += run.text.length;
      if (run.mention?.kind !== "page" || !run.mention.expanded) continue;
      const drawn = renderMount(block, run.mention, at, false);
      if (drawn) mounts.push(drawn);
    }
    return mounts.length ? { after: <div className="mounts">{mounts}</div> } : {};
  };

  const renderRow = (row: Rendered, lineMarks: number, frames: number) => {
    const blockQuotes = showQuotesFeature && showQuoteAnchors && ownerOf(row.block.id) === page.id
      ? quotesByBlock.get(row.block.id)
      : undefined;
    const quoteCount = blockQuotes?.length ?? 0;
    const quoteUnread = quoteCount > 0 ? Boolean(blockQuotes?.some((q) => q.unread)) : false;
    const quoteEdited = quoteCount > 0
      ? Boolean(blockQuotes?.every((q) => evaluateQuoteStatus(activePage, {
          quoteBlockId: q.blockId,
          quotePreview: q.quotePreview,
          quoteSnapshot: q.quoteSnapshot ?? null,
        }).status === "edited"))
      : false;
    return (
      <BlockRow
        key={row.block.id}
        {...renderMounts(row.block)}
        block={row.block}
        owningPageId={historical || standalone ? undefined : ownerOf(row.block.id)}
        depth={row.depth}
        index={row.index}
        lineMarks={lineMarks}
        frames={frames}
        readOnly={readOnly}
        editable={blocksEditable}
        canToggle={!historical}
        disableCollaboration={Boolean(shareToken)}
        selected={selectedSet.has(row.block.id)}
        lonely={lonely}
        references={lineLink(row.block) ? linksOf(lineLink(row.block)!.page_id).length : undefined}
        linkLine={linkLineOf(row.block)}
        dragging={dragging.has(row.block.id)}
        dropEdge={drop?.id === row.block.id ? drop.edge : null}
        upload={uploads[row.block.id]}
        uploadProgress={uploadProgress[row.block.id]}
        quoteCount={quoteCount || undefined}
        quoteUnread={quoteUnread || undefined}
        quoteEdited={quoteEdited || undefined}
        quoteActive={quotePopover?.blockId === row.block.id || undefined}
        surfaceContainer={surfaceContainer}
        slot={slash?.blockId === row.block.id ? (
          <Popover open anchor={slash.anchor} placement="bottom-start" role="presentation" label="Blocks" onDismiss={() => setSlash(null)} closeOnScroll={false}>
            <SlashMenu commands={commands} activeIndex={slashIndex} onSelect={(command) => runCommand(row.block, command)} />
          </Popover>
        ) : mention?.blockId === row.block.id ? (
          <Popover
            open
            anchor={mention.anchor}
            placement="bottom-start"
            role="presentation"
            label={mention.trigger === "[[" ? "Link to page" : "Mention"}
            onDismiss={() => setMention(null)}
            closeOnScroll={false}
          >
            <MentionMenu trigger={mention.trigger} items={mentionOptions} activeIndex={mentionIndex} onSelect={(item) => chooseMention(row.block, item)} />
          </Popover>
        ) : undefined}
        actions={actions}
      />
    );
  };

  const renderItems = (list: Item[], opening = 0, base = 0, level = 0): ReactNode[] => list.map((item, index) => {
    const marks = index === 0 ? opening : 0;
    if (item.kind === "row") return renderRow(item.row, marks, level);
    return (
      <PageFrame
        key={item.page.id}
        pageId={item.page.id}
        name={nameOf(item.page.id)}
        depth={item.depth}
        level={level}
        shift={item.depth - base}
        readOnly={readOnly}
        menuOpen={pageMenu?.from === "block" && pageMenu.id === item.page.id}
        dragging={dragging.has(item.page.id)}
        references={linksOf(item.page.id).length}
        onMenu={(anchor) => setPageMenu({ from: "block", id: item.page.id, anchor })}
        onDragStart={(event) => startFrameDrag(item.page.id, event)}
        onDragEnd={endDrag}
        onReferences={(anchor) => setBacklinksFor({ id: item.page.id, anchor })}
        mark={item.page.icon ? <span className="page-frame__mark-emoji">{item.page.icon}</span> : undefined}
        title={item.page.name ? (
          <button
            type="button"
            className="page-frame__title-open"
            onClick={(event) => { if (!event.shiftKey) followLink(item.page.id, event.altKey ? "split-right" : (event.metaKey || event.ctrlKey)); }}
          >
            <span className="page-frame__title-label">{item.page.name}</span>
          </button>
        ) : undefined}
        headKind={item.page.name ? "title" : headKindOf(item.items, linkLineOf)}
        onToggle={(id) => setShown({ row: id }, false)}
      >
        {renderItems(item.items, item.page.name ? 0 : marks + 1, item.depth, level + 1)}
      </PageFrame>
    );
  });

  const renderDocumentItems = (): ReactNode[] => {
    if (embed || standalone || subtreeRootId || items.length <= PROGRESSIVE_INITIAL) {
      return renderItems(items, embed && !page.title ? 1 : 0);
    }
    const firstEnd = Math.min(PROGRESSIVE_INITIAL, visibleCount);
    const nodes: ReactNode[] = renderItems(items.slice(0, firstEnd), 0);
    for (let start = PROGRESSIVE_INITIAL; start < visibleCount; start += PROGRESSIVE_BATCH) {
      const slice = items.slice(start, Math.min(start + PROGRESSIVE_BATCH, visibleCount));
      nodes.push(
        <div
          key={`chunk-${start}`}
          className="blocks__chunk"
          style={{ "--chunk-height": `${Math.max(240, slice.length * 34)}px` } as CSSProperties}
        >
          {renderItems(slice, 0)}
        </div>,
      );
    }
    if (hasMoreItems) {
      nodes.push(<div key="tail-sentinel" ref={tailSentinelRef} className="blocks__tail" aria-hidden="true" />);
    }
    return nodes;
  };

  return (
    <div
      ref={blocksRef}
      className={`blocks${readOnly ? " is-read-only" : ""}`}
      onPointerDown={(event) => {
        lastPointerTypeRef.current = event.pointerType;
        const sel = window.getSelection();
        const root = blocksRef.current;
        hadSelectionOnPointerDownRef.current = Boolean(
          sel && !sel.isCollapsed && root && (
            (sel.anchorNode && root.contains(sel.anchorNode))
            || (sel.focusNode && root.contains(sel.focusNode))
          ),
        );
        beginBlockMove(event);
        beginPointerSelection(event);
      }}
      onFocusCapture={(event) => {
        if (!mobile || readOnly) return;
        const target = event.target as HTMLElement | null;
        if (!target || target.closest(".stbl, .mount, .block__code-bar, button")) return;
        const editable = target.closest<HTMLElement>(".block__editable");
        if (!editable) return;
        const row = editable.closest<HTMLElement>("[data-block-id]");
        const blockId = row?.dataset.blockId;
        if (!blockId || row.closest(".blocks") !== blocksRef.current) return;
        setFocusedBlockId(blockId);
        setEditingMode("block");
        const blk = latestTree.current.by_id[blockId];
        if (blk) setCaretMarks(marksAtBlockCaret(blk, editable));
      }}
      onMouseDownCapture={onBlocksMouseDown}
      onContextMenu={onBlocksContextMenu}
      onCopy={onCopySelection}
      onCut={onCutSelection}
      onPaste={onPasteSelection}
      onAuxClick={openMentionedPageMiddle}
      onClick={(event) => {
        openMentionedPage(event);
        if (mobileBrowseEnabled && editingMode !== "block" && !event.defaultPrevented) {
          const sel = window.getSelection();
          const selInRoot = Boolean(
            sel && !sel.isCollapsed && blocksRef.current && (
              (sel.anchorNode && blocksRef.current.contains(sel.anchorNode))
              || (sel.focusNode && blocksRef.current.contains(sel.focusNode))
            ),
          );
          if (!hadSelectionOnPointerDownRef.current && !selInRoot) {
            const target = event.target as HTMLElement | null;
            if (target && !target.closest("button, a, .mention[data-mention], .stbl, .block__code-bar, .block__media")) {
              let editable = target.closest<HTMLElement>(".block__editable");
              let row = editable?.closest<HTMLElement>("[data-block-id]") ?? null;
              let blockId = row?.dataset.blockId;
              if ((!editable || !blockId) && standalone && target === blocksRef.current) {
                const last = orderedBlocks(latestTree.current).at(-1);
                if (last) {
                  editable = editableWithin(blocksRef.current, last.id);
                  row = editable?.closest<HTMLElement>("[data-block-id]") ?? null;
                  blockId = row?.dataset.blockId;
                }
              }
              if (editable && row && blockId && row.closest(".blocks") === blocksRef.current) {
                const point = blocksRef.current ? caretPointFromViewport(blocksRef.current, event.clientX, event.clientY) : null;
                flushSync(() => {
                  setSelectedToken(null);
                  setFocusedBlockId(blockId);
                  setEditingMode("block");
                });
                const blk = latestTree.current.by_id[blockId];
                if (point && editable.contains(point.node)) {
                  editable.focus({ preventScroll: true });
                  const nextSel = window.getSelection();
                  if (nextSel) {
                    const range = document.createRange();
                    range.setStart(point.node, point.offset);
                    range.collapse(true);
                    nextSel.removeAllRanges();
                    nextSel.addRange(range);
                  }
                } else {
                  focusAtEnd(editable);
                }
                if (blk) setCaretMarks(marksAtBlockCaret(blk, editable));
              }
            }
          }
          hadSelectionOnPointerDownRef.current = false;
        } else if (!mobileBrowseEnabled && standalone && !readOnly && !event.defaultPrevented && event.target === blocksRef.current) {
          const sel = window.getSelection();
          if (!hadSelectionOnPointerDownRef.current && (!sel || sel.isCollapsed)) {
            const last = orderedBlocks(latestTree.current).at(-1);
            const editable = last ? editableWithin(blocksRef.current, last.id) : null;
            if (editable) focusAtEnd(editable);
          }
          hadSelectionOnPointerDownRef.current = false;
        }
        handleReadOnlyQuoteClick(event);
      }}
      onPointerOver={linkHoverOver}
      onPointerOut={linkHoverOut}
      onDragLeave={(event) => {
        if (!dragIds && !event.currentTarget.contains(event.relatedTarget as Node | null)) leaveFiles();
      }}
      onDragStart={blockTextDrags}
    >
      {renderDocumentItems()}
      {historical || shareToken ? null : <RemoteCarets root={blocksRef} />}
    </div>
  );
}
