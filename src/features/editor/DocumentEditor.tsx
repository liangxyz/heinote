import "./editor.css";
import "./picker.css";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { flushSync } from "react-dom";
import { useLinkSurface } from "../../app/link-surface";
import { useUi } from "../../app/ui-context";
import { useWorkspace } from "../../app/workspace-context";
import { usePages, useWorkspaceStore } from "../../app/workspace-store";
import { PageFindBar } from "../../components/PageFindBar";
import { PageOutline } from "../../components/PageOutline";
import { layout } from "../../core/block-layout";
import { orderedBlocks, pageName } from "../../core/block-tree";
import { createId } from "../../core/ids";
import { inlinePlainText } from "../../core/inline-content";
import type { TypingResume } from "../../core/inline-markdown";
import { extractOutline } from "../../core/outline";
import { supportsPageChat } from "../../core/page-chat";
import type { NotePage } from "../../core/types";
import { isPageFullWidth } from "../../core/workspace-state";
import { pointRect, type AnchorRect } from "../../hooks/useAnchoredPosition";
import { useCopyPageLink } from "../../hooks/useCopyPageLink";
import { useFold } from "../../hooks/useFold";
import { KnowledgeBaseHome } from "../knowledge/KnowledgeBaseHome";
import type { BlockActions } from "./BlockRow";
import { applyLocalExpanded, composeTree } from "./composite";
import { DocumentBlockList } from "./DocumentBlockList";
import { DocumentCover, DocumentHeader } from "./DocumentHeader";
import { DocumentMediaOverlays } from "./DocumentMediaOverlays";
import { DocumentMenus } from "./DocumentMenus";
import { EmbedDocumentShell, StandaloneDocumentShell, SubtreeDocumentShell } from "./DocumentShells";
import {
  forwarded,
  ROW_ACTIONS,
  type LinkedPickState,
  type PageMenuOpen,
  type PickerOpen,
  type SelectedToken,
  type StandaloneEditorOptions,
  type SubtreeEditorOptions,
} from "./document-types";
import { insertBlockAfter } from "./editor-commands";
import { buildRowHandlers } from "./editor-row-actions";
import type { Editor, EmbedOptions, EquationEditState, MentionState, PendingFocus, SlashState } from "./editor-state";
import { notShown } from "./file-store";
import type { FormatState } from "./FormatToolbar";
import { mentionDescriber, mentionItems, referenceIndex } from "./mentions";
import { RemoteCarets } from "./RemoteCarets";
import { editableWithin, focusAtEnd, restoreEditingHosts, type PendingTextSelection } from "./selection";
import { slashCommands } from "./SlashMenu";
import { useBlockDrag } from "./useBlockDrag";
import { blockKeys } from "./useBlockKeys";
import { useBlockSelectionOps } from "./useBlockSelectionOps";
import { blockTyping } from "./useBlockTyping";
import { useCardOffer } from "./useCardOffer";
import { useDocumentQuotes } from "./useDocumentQuotes";
import { useDocumentFocusSync, useEditorPersistence, useStandaloneFocusEffects } from "./useEditorPersistence";
import { useFormatToolbar } from "./useFormatToolbar";
import { useInlineMediaTools } from "./useInlineMediaTools";
import { useMarquee } from "./useMarquee";
import { useMedia, type Landing } from "./useMedia";
import { useMobileEditSurface } from "./useMobileEditSurface";
import { usePageDecoration } from "./usePageDecoration";
import { usePageMountOps } from "./usePageMountOps";
import { usePointerSelection } from "./usePointerSelection";
import { useProgressiveRender } from "./useProgressiveRender";
import { useSelectedBlockKeys } from "./useSelectedBlockKeys";

export type { StandaloneEditorOptions, SubtreeEditorOptions } from "./document-types";

export function DocumentEditor({
  page,
  readOnly = false,
  historical = false,
  properties,
  embed,
  standalone,
  subtree,
  surfaceContainer = "main",
  chatVisible,
  chatOpen: chatOpenProp,
  onQuoteInChat,
  onOpenChatFromQuote,
}: {
  page: NotePage;
  readOnly?: boolean;
  historical?: boolean;
  properties?: ReactNode;
  embed?: EmbedOptions;
  standalone?: StandaloneEditorOptions;
  subtree?: SubtreeEditorOptions;
  surfaceContainer?: "main" | "peek";
  chatVisible?: boolean;
  chatOpen?: boolean;
  onQuoteInChat?(quote: { blockId: string; preview: string }): void;
  onOpenChatFromQuote?(messageId: string): void;
}) {
  const {
    annotateHistory,
    applyBlockMutations,
    archivePage,
    checkpointHistory,
    checkpointPage,
    commitPageOps,
    commitWrites,
    createPage,
    document: workspace,
    duplicatePage,
    loadPages,
    platform,
    movePage,
    selectPage,
    openInNewTab,
    openInRightSplit,
    updatePage,
    canEdit,
    canMovePage,
    canTrashPage,
    preferences,
    spaces,
    activeSpace,
    switchSpace,
    setPreference,
    undo,
    redo,
    canUndo,
    canRedo,
    shareToken,
  } = useWorkspace();
  const { sharePageId, toast, openPeek, closePeek, requestShare, openTodo, todoRefreshNonce, openChat, chatOpen: uiChatOpen } = useUi();
  const linkSurface = useLinkSurface();
  const mobile = useFold();
  const surfaceId = useId();
  const store = useWorkspaceStore();
  const rawPages = usePages();
  const [localExpanded, setLocalExpanded] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const pages = useMemo(
    () => (readOnly && !historical && localExpanded.size ? applyLocalExpanded(rawPages, localExpanded) : rawPages),
    [historical, localExpanded, rawPages, readOnly],
  );
  const activePage = historical ? page : (pages[page.id] ?? page);
  const subtreeRootId = subtree?.rootId;
  const subtreeRef = useRef(subtree);
  subtreeRef.current = subtree;
  const showInPlace = useCallback((_row: unknown, target: NotePage) => !subtreeRootId && (readOnly || canEdit(target.id)), [canEdit, readOnly, subtreeRootId]);
  const composite = useMemo(() => composeTree(pages, activePage, showInPlace, subtreeRootId), [activePage, pages, showInPlace, subtreeRootId]);
  const tree = composite.tree;
  const latestTree = useRef(tree);
  latestTree.current = tree;
  useEffect(() => { if (composite.unloaded.size) loadPages([...composite.unloaded]); }, [composite, loadPages]);
  const ownerOf = useCallback((blockId: string): string => composite.owner.get(blockId) ?? page.id, [composite, page.id]);

  const [blockSelection, setBlockSelection] = useState<{ anchor: string; focus: string } | null>(null);
  const [slash, setSlash] = useState<SlashState | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [mention, setMentionState] = useState<MentionState | null>(null);
  const mentionRef = useRef<MentionState | null>(null);
  const setMention = useCallback<Dispatch<SetStateAction<MentionState | null>>>((next) => {
    const resolved = typeof next === "function" ? next(mentionRef.current) : next;
    mentionRef.current = resolved;
    setMentionState(resolved);
  }, []);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [blockMenu, setBlockMenu] = useState<{ ids: string[]; anchor: AnchorRect } | null>(null);
  const [pageMenu, setPageMenu] = useState<PageMenuOpen | null>(null);
  const [naming, setNaming] = useState<{ id: string; anchor: AnchorRect } | null>(null);
  const [backlinksFor, setBacklinksFor] = useState<{ id: string; anchor: AnchorRect } | null>(null);
  const [moveTo, setMoveTo] = useState<{ ids: string[]; anchor: AnchorRect } | null>(null);
  const [linkedPick, setLinkedPick] = useState<LinkedPickState | null>(null);
  const [format, setFormat] = useState<FormatState | null>(null);
  const [equationEdit, setEquationEdit] = useState<EquationEditState | null>(null);
  const equationEditRef = useRef<EquationEditState | null>(null);
  equationEditRef.current = equationEdit;
  const [selectedToken, setSelectedToken] = useState<SelectedToken | null>(null);
  const [picker, setPicker] = useState<PickerOpen | null>(null);

  const mobileBrowseEnabled = mobile && !readOnly && !subtreeRootId;
  const canQuoteChat = Boolean(!standalone && !subtreeRootId && !historical && !embed && supportsPageChat(page.kind) && (!shareToken || onQuoteInChat));
  const lastPointerTypeRef = useRef<string>("mouse");
  const hadSelectionOnPointerDownRef = useRef(false);
  const mountDocRef = useRef<HTMLDivElement | null>(null);
  const standaloneRef = useRef(standalone);
  standaloneRef.current = standalone;
  const pendingFocus = useRef<PendingFocus | null>(null);
  const slashDismissed = useRef<{ blockId: string; from: number } | null>(null);
  const mentionDismissed = useRef<{ blockId: string; from: number } | null>(null);
  const resume = useRef<(TypingResume & { blockId: string }) | null>(null);
  const pendingTextSelection = useRef<PendingTextSelection | null>(null);
  const blocksRef = useRef<HTMLDivElement | null>(null);
  const pointerDown = useRef(false);
  const titleRef = useRef<HTMLElement | null>(null);
  const articleRef = useRef<HTMLElement | null>(null);
  const [articleEl, setArticleEl] = useState<HTMLElement | null>(null);
  const setArticleRef = useCallback((element: HTMLElement | null) => {
    articleRef.current = element;
    setArticleEl(element);
  }, []);
  const caretX = useRef(0);
  const pickMediaRef = useRef<((landing: Landing, options: { accept: string; multiple: boolean }) => void) | null>(null);

  const { rows, items } = useMemo(() => layout(tree), [tree]);
  const { visibleCount, hasMoreItems, tailSentinelRef, progressiveRef, ensureAllRendered, showAll } = useProgressiveRender(
    page.id,
    items.length,
    Boolean(embed || standalone || subtreeRootId),
  );
  const selectedIds = useMemo(() => {
    if (!blockSelection) return [] as string[];
    const from = rows.findIndex((row) => row.block.id === blockSelection.anchor);
    const to = rows.findIndex((row) => row.block.id === blockSelection.focus);
    if (from < 0 || to < 0) return [] as string[];
    return rows.slice(Math.min(from, to), Math.max(from, to) + 1).map((row) => row.block.id);
  }, [blockSelection, rows]);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const commands = useMemo(() => (slash ? slashCommands(slash.query) : []), [slash]);

  const pagesRef = useRef(pages);
  const here = embed?.topPageId ?? page.id;
  const shownKey = [...(embed?.shownPages ?? []), ...composite.sources.keys()].join(" ");
  const shownPages = useMemo(() => shownKey.split(" ").filter(Boolean), [shownKey]);
  const describeMention = useMemo(
    () => mentionDescriber(() => pagesRef.current, undefined, shownPages, shareToken ? "未公开页面" : "No access"),
    [shareToken, shownPages],
  );
  const mentionOptions = useMemo(
    () => (mention ? mentionItems(mention.query, mention.trigger, pages, page.id) : []),
    [mention, page.id, pages],
  );
  const references = useMemo(() => referenceIndex(pages), [pages]);
  const lonely = rows.length === 1 && rows[0].block.kind === "text";

  const closeMenus = useCallback(() => {
    setSlash(null);
    setMention(null);
    setBlockMenu(null);
    setFormat(null);
  }, [setMention]);

  const {
    standaloneUndoRef,
    standaloneRedoRef,
    effectiveCanUndo,
    effectiveCanRedo,
    effectiveUndo,
    effectiveRedo,
    write,
    execute,
    executeOnBlocks,
  } = useEditorPersistence({
    page, pages, composite, tree, latestTree, embed, readOnly, subtreeRootId, standaloneRef,
    showInPlace, platform, workspace, blocksRef, pendingFocus, progressiveRef, ensureAllRendered,
    commitPageOps, commitWrites, undo, redo, canUndo, canRedo, closeMenus, setBlockSelection,
  });

  const { updateFormat, applyMark, applyMarkToBlocks, openLink, formatJson } = useFormatToolbar({
    readOnly, tree, blocksRef, pointerDown, pendingTextSelection, format, setFormat, execute,
  });

  const {
    setFocusedBlockId,
    editingMode,
    setEditingMode,
    setCaretMarks,
    subOverlayOpenRef,
    marksAtBlockCaret,
    mobileSurfaceActions,
    handleContainerBlur,
    resetMobileEditSurface,
  } = useMobileEditSurface({
    pageId: page.id, surfaceId, surfaceContainer, mobile, mobileBrowseEnabled, readOnly, canQuoteChat,
    embed, tree, latestTree, rows, format, setFormat, setBlockMenu, setSelectedToken, blocksRef,
    articleRef, mountDocRef, resume, standaloneRef, subtreeRef, equationEditRef,
    effectiveCanUndo, effectiveCanRedo, effectiveUndo, effectiveRedo, execute, executeOnBlocks,
    applyMarkToBlocks, pickMediaRef, openChat, onQuoteInChat, toast,
  });
  const blocksEditable = !readOnly && (!mobileBrowseEnabled || editingMode === "block");

  useStandaloneFocusEffects({
    pageId: page.id, readOnly, mobileBrowseEnabled, blocksEditable, standalone, subtree, subtreeRootId,
    latestTree, blocksRef, pendingFocus, setSelectedToken, setFocusedBlockId, setEditingMode,
  });

  useEffect(() => {
    setLocalExpanded(new Map());
    setBlockSelection(null);
    setSlash(null);
    setMention(null);
    setFormat(null);
    setSelectedToken(null);
    resetMobileEditSurface();
  }, [page.id, resetMobileEditSurface, setMention]);

  const { claimCaret } = useDocumentFocusSync({
    page, pages, pagesRef, tree, readOnly, mobile, mobileBrowseEnabled, blocksEditable,
    embed, standalone, subtreeRootId, sharePageId, hasMoreItems, visibleCount,
    blocksRef, titleRef, pendingFocus, pendingTextSelection, resume, describeMention, showAll,
  });

  const titleOf = useCallback((pageId: string) => {
    const target = store.getState().pages[pageId];
    return target ? pageName(target) : "";
  }, [store]);

  const selectBlocks = useCallback((anchor: string, focus: string = anchor) => {
    if (progressiveRef.current.hasMore) showAll(progressiveRef.current.pageId);
    const active = document.activeElement;
    if (active instanceof HTMLElement && blocksRef.current?.contains(active)) active.blur();
    window.getSelection()?.removeAllRanges();
    restoreEditingHosts(blocksRef.current);
    setSlash(null);
    setFormat(null);
    setBlockSelection({ anchor, focus });
  }, [progressiveRef, showAll]);

  const cardOfferOps = useCardOffer({ readOnly, tree, blocksRef, execute, openLink, toast });
  const pointerSel = usePointerSelection({
    pageId: page.id, readOnly, platform, latestTree, blocksRef, pointerDown, blockSelection,
    selectedSet, updateFormat, setFormat, titleOf, selectBlocks, execute,
  });
  const blockOps = useBlockSelectionOps({
    page, tree, rows, composite, readOnly, platform, workspace, store, spaces, blocksRef,
    pendingTextSelection, describeMention, ownerOf, canEdit, canMovePage, duplicatePage,
    movePage, applyBlockMutations, write, execute, setBlockSelection, setBlockMenu, setFormat,
    setMoveTo, toast,
  });

  const editor: Editor = {
    page, pages, pagesRef, tree, rows, embed, subtreeRootId, readOnly, platform, workspace, blocksRef, caretX,
    slash, setSlash, slashIndex, setSlashIndex, slashDismissed, commands,
    mention, mentionRef, setMention, mentionIndex, setMentionIndex, mentionDismissed, mentionOptions,
    setFormat, resume, pendingTextSelection, latestTree,
    undo: effectiveUndo, redo: effectiveRedo, canUndo: effectiveCanUndo, canRedo: effectiveCanRedo,
    blockSelection, setBlockSelection, selectedIds, setBlockMenu,
    showInPlace, ownerOf, titleOf, anchorFor: blockOps.anchorFor, createPage, checkpointHistory, annotateHistory,
    write, execute, executeOnBlocks,
    runReplace: pointerSel.runReplace, replaceSelection: pointerSel.replaceSelection,
    selectBlocks, deleteSelected: blockOps.deleteSelected, duplicateSelected: blockOps.duplicateSelected,
    openMoveTo: blockOps.openMoveTo, closeMenus, applyMarkToBlocks, openLink,
    pastedBlocks: blockOps.pastedBlocks, adoptCutPages: blockOps.adoptCutPages,
    offerCard: cardOfferOps.offerCard, toast,
    openEquation: (request) => { if (!readOnly) setEquationEdit(request); },
    pickLinkedView: (blockId, stripped, pick) => {
      const anchor = blockOps.anchorFor(blockId);
      if (anchor) setLinkedPick({ blockId, stripped, pick, anchor });
    },
  };

  const media = useMedia(editor);
  pickMediaRef.current = media.pickMedia;
  const standaloneUploading = Boolean(
    standalone && (
      Object.values(media.uploads).some((state) => state === "uploading")
      || Object.values(media.pictureUploads).some((state) => state === "uploading")
    ),
  );
  useEffect(() => {
    if (!standaloneRef.current?.onUploadingChange) return;
    standaloneRef.current.onUploadingChange(standaloneUploading);
  }, [standaloneUploading]);

  const typing = blockTyping({ ...editor, placeFiles: media.placeFiles, pickMedia: media.pickMedia });
  const keys = blockKeys({ ...editor, ...typing, latestTree });
  const crossBlockKeyDownRef = useRef(keys.onCrossBlockKeyDown);
  crossBlockKeyDownRef.current = keys.onCrossBlockKeyDown;
  useEffect(() => {
    if (readOnly || blockSelection) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => crossBlockKeyDownRef.current(event);
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [blockSelection, readOnly]);
  useSelectedBlockKeys({ ...editor, placeFiles: media.placeFiles });

  const mountOps = usePageMountOps({
    here, pages, pagesRef, tree, latestTree, composite, references, embed, readOnly, historical,
    standaloneRef, standaloneUndoRef, standaloneRedoRef, linkSurface, platform, workspace,
    describeMention, ownerOf, canMovePage, selectPage, openInNewTab, openInRightSplit,
    openPeek, movePage, applyBlockMutations, commitPageOps, commitWrites, execute,
    setLocalExpanded, toast,
  });

  const inlineMedia = useInlineMediaTools({
    tree, rows, pagesRef, blocksRef, lastPointerTypeRef, readOnly, historical, mobile, platform,
    pictureUploads: media.pictureUploads, uploadProgress: media.uploadProgress, retries: media.retries,
    selectedToken, setSelectedToken, setEquationEdit,
    followLink: mountOps.followLink, setShown: mountOps.setShown, execute, toast,
  });

  const clearBlockSelection = useCallback(() => setBlockSelection(null), []);
  const { marquee, marqueeStart, marqueeDragged, beginMarquee } = useMarquee({
    readOnly, articleRef, blocksRef, selectBlocks, clearSelection: clearBlockSelection,
  });

  const quotes = useDocumentQuotes({
    page, tree, readOnly, historical, embed, standalone, subtreeRootId, shareToken,
    chatVisible, chatOpenProp, uiChatOpen, canQuoteChat, surfaceId, blocksRef,
    openChat, onOpenChatFromQuote,
  });

  const copyPageLink = useCopyPageLink();
  const drag = useBlockDrag({
    tree, readOnly, blocksRef, selectedIds, selectedSet, blockSelection,
    setBlockSelection, selectBlocks, executeOnBlocks, placeFiles: media.placeFiles,
  });

  const rowHandlers = useRef<Omit<BlockActions, "describeMention"> | null>(null);
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- intentionally syncs ref with latest render closures without calling setState
  useLayoutEffect(() => {
    rowHandlers.current = buildRowHandlers({
      page, tree, embed, subtreeRootId, readOnly, effectiveChatOpen: quotes.effectiveChatOpen,
      platform, workspace, blocksRef, caretX, retries: media.retries, selectedIds, selectedSet,
      quotesByBlock: quotes.quotesByBlock, showInPlace,
      onDragOver: drag.onDragOver, onDrop: drag.onDrop, startRowDrag: drag.startRowDrag, endDrag: drag.endDrag,
      onBlockChange: typing.onBlockChange, onBlockKeyDown: keys.onBlockKeyDown,
      onBlockBeforeInput: keys.onBlockBeforeInput, onBlockCompositionCommit: keys.onBlockCompositionCommit,
      onBlockPaste: typing.onBlockPaste, pickFile: media.pickFile, cancelUpload: media.cancelUpload,
      writeTable: mountOps.writeTable, nextEditable: typing.nextEditable,
      openFilePreview: inlineMedia.openFilePreview, followLink: mountOps.followLink,
      setShown: mountOps.setShown, selectBlocks, openChatFromQuote: quotes.openChatFromQuote,
      write, execute, setSlash, setSlashIndex, setBacklinksFor, setPageMenu, setBlockMenu,
      setQuotePopover: quotes.setQuotePopover, setEquationEdit, setPicker, toast,
    });
  });
  const actions = useMemo<BlockActions>(() => ({
    ...forwarded(rowHandlers, ROW_ACTIONS),
    showFile: (file, which) => rowHandlers.current?.showFile(file, which) ?? notShown(),
    writeTable: (block, writes) => rowHandlers.current?.writeTable(block, writes) ?? false,
    describeMention,
  }), [describeMention]);

  const { cover, titleContent, icon, font, uploadCover, uploadIcon } = usePageDecoration({
    page, pages, embed, readOnly, standalone, subtreeRootId, tree, platform, workspace,
    commitWrites, updatePage, toast,
  });

  const appendBlock = useCallback(() => {
    if (readOnly) return;
    if (progressiveRef.current.hasMore) ensureAllRendered();
    const last = rows.at(-1);
    if (!last) return;
    if (last.block.kind === "text" && !inlinePlainText(last.block.content)) {
      if (mobileBrowseEnabled && editingMode !== "block") {
        flushSync(() => {
          setFocusedBlockId(last.block.id);
          setEditingMode("block");
        });
      }
      const element = editableWithin(blocksRef.current, last.block.id);
      if (element) focusAtEnd(element);
      return;
    }
    const end = orderedBlocks(tree).at(-1) ?? last.block;
    const nextId = createId("block");
    if (mobileBrowseEnabled && editingMode !== "block") {
      setFocusedBlockId(nextId);
      setEditingMode("block");
    }
    execute(insertBlockAfter(tree, end.id, nextId));
  }, [editingMode, ensureAllRendered, execute, mobileBrowseEnabled, progressiveRef, readOnly, rows, setEditingMode, setFocusedBlockId, tree]);

  const showOutline = !embed && !standalone && !subtree && surfaceContainer === "main";
  const outlineItems = useMemo(
    () => (showOutline ? extractOutline(tree, describeMention) : []),
    [describeMention, showOutline, tree],
  );

  const blocksContainer = (
    <DocumentBlockList
      page={page} activePage={activePage} pages={pages} tree={tree} latestTree={latestTree} items={items}
      here={here} shownPages={shownPages} embed={embed} standalone={standalone} subtreeRootId={subtreeRootId}
      surfaceContainer={surfaceContainer} shareToken={shareToken} readOnly={readOnly} historical={historical}
      mobile={mobile} mobileBrowseEnabled={mobileBrowseEnabled} blocksEditable={blocksEditable}
      editingMode={editingMode} lonely={lonely} visibleCount={visibleCount} hasMoreItems={hasMoreItems}
      tailSentinelRef={tailSentinelRef} blocksRef={blocksRef} lastPointerTypeRef={lastPointerTypeRef}
      hadSelectionOnPointerDownRef={hadSelectionOnPointerDownRef} selectedSet={selectedSet}
      dragging={drag.dragging} dragIds={drag.dragIds} drop={drag.drop}
      uploads={media.uploads} uploadProgress={media.uploadProgress}
      showQuotesFeature={quotes.showQuotesFeature} showQuoteAnchors={quotes.showQuoteAnchors}
      quotesByBlock={quotes.quotesByBlock} quotePopover={quotes.quotePopover}
      pageMenu={pageMenu} slash={slash} slashIndex={slashIndex} commands={commands}
      mention={mention} mentionIndex={mentionIndex} mentionOptions={mentionOptions} actions={actions}
      ownerOf={ownerOf} canEdit={canEdit} selectPage={selectPage} linksOf={mountOps.linksOf}
      nameOf={mountOps.nameOf} followLink={mountOps.followLink} setShown={mountOps.setShown}
      setLocked={mountOps.setLocked} removeMount={mountOps.removeMount} nextEditable={typing.nextEditable}
      runCommand={typing.runCommand} chooseMention={typing.chooseMention} execute={execute}
      endDrag={drag.endDrag} startFrameDrag={drag.startFrameDrag} beginBlockMove={drag.beginBlockMove}
      beginPointerSelection={pointerSel.beginPointerSelection} onBlocksMouseDown={pointerSel.onBlocksMouseDown}
      onBlocksContextMenu={(event) => {
        inlineMedia.onBlocksContextMenu(event);
        if (event.defaultPrevented || readOnly || !selectedIds.length) return;
        const target = event.target as Element | null;
        const row = target?.closest<HTMLElement>("[data-block-id]");
        const blockId = row?.dataset.blockId;
        if (!row || !blockId || row.closest(".blocks") !== event.currentTarget || !selectedSet.has(blockId)) return;
        event.preventDefault();
        setBlockMenu({ ids: [...selectedIds], anchor: pointRect(event.clientX, event.clientY) });
      }} onCopySelection={pointerSel.onCopySelection}
      onCutSelection={pointerSel.onCutSelection}
      onPasteSelection={typing.onCrossBlockPaste} openMentionedPage={inlineMedia.openMentionedPage}
      openMentionedPageMiddle={inlineMedia.openMentionedPageMiddle}
      handleReadOnlyQuoteClick={quotes.handleReadOnlyQuoteClick}
      linkHoverOver={cardOfferOps.linkHover.onPointerOver} linkHoverOut={cardOfferOps.linkHover.onPointerOut}
      leaveFiles={drag.leaveFiles} blockTextDrags={pointerSel.blockTextDrags} marksAtBlockCaret={marksAtBlockCaret}
      setBlockSelection={setBlockSelection} setDragIds={drag.setDragIds} setPageMenu={setPageMenu}
      setBacklinksFor={setBacklinksFor} setSlash={setSlash} setMention={setMention}
      setSelectedToken={setSelectedToken} setFocusedBlockId={setFocusedBlockId}
      setEditingMode={setEditingMode} setCaretMarks={setCaretMarks}
      renderNestedEditor={(nestedProps) => <DocumentEditor {...nestedProps} />}
    />
  );

  const overlays = (
    <>
      <DocumentMenus
        page={page} activePage={activePage} pages={pages} pagesRef={pagesRef} tree={tree} latestTree={latestTree}
        embed={embed} standalone={standalone} shownPages={shownPages} shareToken={shareToken}
        readOnly={readOnly} historical={historical} mobile={mobile} canQuoteChat={canQuoteChat}
        showQuotesFeature={quotes.showQuotesFeature} showQuoteAnchors={quotes.showQuoteAnchors}
        quotesByBlock={quotes.quotesByBlock} cover={cover} platform={platform} blocksRef={blocksRef}
        subOverlayOpenRef={subOverlayOpenRef} describeMention={describeMention} actions={actions}
        linkHover={cardOfferOps.linkHover} copyHoveredLink={cardOfferOps.copyHoveredLink}
        editHoveredLink={cardOfferOps.editHoveredLink} embedHoveredLink={cardOfferOps.embedHoveredLink}
        cardOffer={cardOfferOps.cardOffer} offerStands={cardOfferOps.offerStands}
        setCardOffer={cardOfferOps.setCardOffer} takeCardOffer={cardOfferOps.takeCardOffer}
        blockMenu={blockMenu} setBlockMenu={setBlockMenu} pageMenu={pageMenu} setPageMenu={setPageMenu}
        backlinksFor={backlinksFor} setBacklinksFor={setBacklinksFor} naming={naming} setNaming={setNaming}
        moveTo={moveTo} setMoveTo={setMoveTo} linkedPick={linkedPick} setLinkedPick={setLinkedPick}
        format={format} setFormat={setFormat} quotePopover={quotes.quotePopover}
        setQuotePopover={quotes.setQuotePopover} readOnlyQuote={quotes.readOnlyQuote}
        setReadOnlyQuote={quotes.setReadOnlyQuote} equationEdit={equationEdit} setEquationEdit={setEquationEdit}
        picker={picker} setPicker={setPicker} setBlockSelection={setBlockSelection}
        setSubOverlayOpen={(open) => mobileSurfaceActions.current.setSubOverlayOpen(open)}
        ownerOf={ownerOf} canEdit={canEdit} canTrashPage={canTrashPage} requestShare={requestShare}
        archivePage={archivePage} updatePage={updatePage} createPage={createPage}
        deleteSelected={blockOps.deleteSelected} duplicateSelected={blockOps.duplicateSelected}
        databaseReady={blockOps.databaseReady} convertToDatabase={blockOps.convertToDatabase}
        openMoveTo={blockOps.openMoveTo} moveTargets={blockOps.moveTargets} moveToPage={blockOps.moveToPage}
        makeBlock={blockOps.makeBlock} copyPageLink={copyPageLink} openChat={openChat}
        onQuoteInChat={onQuoteInChat} openChatFromQuote={quotes.openChatFromQuote}
        copyPicture={inlineMedia.copyPicture} downloadPicture={inlineMedia.downloadPicture}
        pickPictureReplacement={media.pickPictureReplacement} pickFile={media.pickFile}
        writeTable={mountOps.writeTable} execute={execute} executeOnBlocks={executeOnBlocks}
        applyMark={applyMark} formatJson={formatJson} linkAt={inlineMedia.linkAt} linksOf={mountOps.linksOf} nameOf={mountOps.nameOf}
        mountsOf={mountOps.mountsOf} rehomeBlock={mountOps.rehomeBlock} openParagraph={mountOps.openParagraph}
        followLink={mountOps.followLink} setShown={mountOps.setShown} removeMount={mountOps.removeMount}
        uploadCover={uploadCover} uploadIcon={uploadIcon} toast={toast}
      />
      <DocumentMediaOverlays
        tree={tree} pagesRef={pagesRef} blocksRef={blocksRef} fileInput={media.fileInput}
        onFileInputChange={media.onFileInputChange} readOnly={readOnly} historical={historical}
        mobileBrowseEnabled={mobileBrowseEnabled} editingMode={editingMode} platform={platform}
        actions={actions} selectedToken={selectedToken} setSelectedToken={setSelectedToken}
        pictureHover={inlineMedia.pictureHover} setPictureHover={inlineMedia.setPictureHover}
        holdPicture={inlineMedia.holdPicture} fileHover={inlineMedia.fileHover}
        setFileHover={inlineMedia.setFileHover} holdFile={inlineMedia.holdFile}
        pictureMenu={inlineMedia.pictureMenu} setPictureMenu={inlineMedia.setPictureMenu}
        fileMenu={inlineMedia.fileMenu} setFileMenu={inlineMedia.setFileMenu}
        previewingFile={inlineMedia.previewingFile} setPreviewingFile={inlineMedia.setPreviewingFile}
        pageImages={inlineMedia.pageImages} viewingIndex={inlineMedia.viewingIndex}
        viewingEntry={inlineMedia.viewingEntry} setViewingTarget={inlineMedia.setViewingTarget}
        setPageMenu={setPageMenu} setFocusedBlockId={setFocusedBlockId} setEditingMode={setEditingMode}
        linkAt={inlineMedia.linkAt} copyPicture={inlineMedia.copyPicture}
        downloadPicture={inlineMedia.downloadPicture} openFilePreview={inlineMedia.openFilePreview}
        toggleInlineFileDisplay={inlineMedia.toggleInlineFileDisplay}
        pickPictureReplacement={media.pickPictureReplacement} pickFileReplacement={media.pickFileReplacement}
        resetPictureWidth={inlineMedia.resetPictureWidth} deletePicture={inlineMedia.deletePicture}
        followLink={mountOps.followLink} toggleShownAt={inlineMedia.toggleShownAt}
        execute={execute} toast={toast}
      />
    </>
  );

  const hasActiveOverlay = Boolean(slash || mention || cardOfferOps.cardOffer || blockMenu || pageMenu || linkedPick || equationEdit);

  if (standalone) {
    return (
      <StandaloneDocumentShell
        pageId={page.id} standalone={standalone} mountDocRef={mountDocRef}
        hasActiveOverlay={hasActiveOverlay} effectiveUndo={effectiveUndo} effectiveRedo={effectiveRedo}
        handleContainerBlur={handleContainerBlur} blocksContainer={blocksContainer} overlays={overlays}
      />
    );
  }

  if (subtree) {
    return (
      <SubtreeDocumentShell
        pageId={page.id} subtree={subtree} subtreeRef={subtreeRef} mountDocRef={mountDocRef}
        hasBlockingState={Boolean(hasActiveOverlay || format || blockSelection)}
        handleContainerBlur={handleContainerBlur} blocksContainer={blocksContainer} overlays={overlays}
      />
    );
  }

  if (embed) {
    return (
      <EmbedDocumentShell
        page={page} pages={pages} items={items} embed={embed} shownPages={shownPages}
        shareToken={shareToken} pageMenu={pageMenu} mountDocRef={mountDocRef}
        linksOf={mountOps.linksOf} followLink={mountOps.followLink} setPageMenu={setPageMenu}
        setBacklinksFor={setBacklinksFor} handleContainerBlur={handleContainerBlur}
        blocksContainer={blocksContainer} overlays={overlays}
      />
    );
  }

  const fullWidth = isPageFullWidth(page, preferences.default_full_width);
  return (
    <article
      ref={setArticleRef}
      className={`doc ${cover ? "doc--covered" : ""} ${icon ? "doc--iconed" : ""} ${fullWidth ? "doc--full" : ""} ${font === "default" ? "" : `doc--font-${font}`}`}
      data-page-id={page.id}
      onPointerDownCapture={claimCaret}
      onKeyDownCapture={claimCaret}
      onBlurCapture={handleContainerBlur}
      onPointerDown={beginMarquee}
      onMouseDown={(event) => { if (marqueeStart.current) event.preventDefault(); }}
    >
      {historical || shareToken ? null : <RemoteCarets root={articleRef} />}
      <DocumentCover page={page} cover={cover} readOnly={readOnly} updatePage={updatePage} setPicker={setPicker} />
      <div className="doc__inner">
        <DocumentHeader
          page={page} pages={pages} pagesRef={pagesRef} rows={rows} readOnly={readOnly}
          historical={historical} mobile={mobile} mobileBrowseEnabled={mobileBrowseEnabled}
          editingMode={editingMode} shareToken={shareToken} todoRefreshNonce={todoRefreshNonce}
          activeSpace={activeSpace} cover={cover} icon={icon} titleContent={titleContent}
          titleRef={titleRef} blocksRef={blocksRef} describeMention={describeMention}
          nextEditable={typing.nextEditable} updatePage={updatePage} checkpointPage={checkpointPage}
          followLink={mountOps.followLink} switchSpace={switchSpace} setPreference={setPreference}
          closePeek={closePeek} openTodo={openTodo} setPicker={setPicker}
          setFocusedBlockId={setFocusedBlockId} setEditingMode={setEditingMode}
        />
        <KnowledgeBaseHome pageId={page.id} />
        {properties}
        {blocksContainer}
        <div
          className="doc__pad"
          aria-hidden="true"
          onDragOver={(event) => { if (!drag.dragIds) drag.overFiles(event); }}
          onDrop={(event) => { if (!drag.dragIds) drag.onDrop(event); }}
          onClick={() => {
            if (marqueeDragged.current) { marqueeDragged.current = false; return; }
            if (selectedToken) { setSelectedToken(null); return; }
            if (hadSelectionOnPointerDownRef.current) { hadSelectionOnPointerDownRef.current = false; return; }
            appendBlock();
          }}
        />
      </div>
      {marquee ? (
        <div className="marquee" style={{ left: marquee.left, top: marquee.top, width: marquee.width, height: marquee.height }} aria-hidden="true" />
      ) : null}
      {showOutline && outlineItems.length > 0 ? (
        <PageOutline
          items={outlineItems}
          contentRoot={articleEl}
          topOffset={0}
          pinnedTopOffset={24}
          onEnsureBlock={ensureAllRendered}
          renderRevision={visibleCount}
        />
      ) : null}
      {!embed ? (
        <PageFindBar
          pageId={page.id}
          contentRoot={articleEl}
          onEnsureAllRendered={ensureAllRendered}
          renderRevision={visibleCount}
        />
      ) : null}
      {overlays}
    </article>
  );
}
