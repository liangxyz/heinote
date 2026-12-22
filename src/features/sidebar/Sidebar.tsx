import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { SIDEBAR_VIEWS } from "../../../schema";
import { useUi } from "../../app/ui-context";
import { useWorkspace } from "../../app/workspace-context";
import { useWorkspaceState } from "../../app/workspace-store";
import { BottomSheet } from "../../components/BottomSheet";
import { pageName } from "../../core/block-tree";
import { isApplePlatform } from "../../core/keyboard";
import { descendantPageIds, inTrash, isPurging, spaceOfPage } from "../../core/page-tree";
import { pagesInSpace } from "../../core/space-navigation";
import { pinnedPageIdsInLayout } from "../../core/tab-layout";
import type { NotePage, PageKind, SidebarView } from "../../core/types";
import { rectOf, type Placement } from "../../hooks/useAnchoredPosition";
import { useCopyPageLink } from "../../hooks/useCopyPageLink";
import { useFold } from "../../hooks/useFold";
import { retryRemoteMount } from "../../platform/remote-mounts";
import { AccountSettingsButton } from "../account/AccountMenu";
import { useSession } from "../account/AuthGate";
import { useChatUnread } from "../chat/usePageChat";
import { SpaceSwitcher } from "../knowledge/SpaceSwitcher";
import { useJoinRequests } from "../share/useJoinRequests";
import { usePublicLinks } from "../share/usePublicLinks";
import { BatchSelectionBar } from "./BatchSelectionBar";
import { SIDEBAR_FOCUS_RING_KEYS } from "./sidebar-constants";
import {
  collectSpaceImports,
  computeBatchCapabilities,
  computeDeletableTrash,
  computeOrderedSelectedIds,
  filterActiveMultiSelected,
  isPageOwnedByMe,
} from "./sidebar-derived";
import {
  importLocalEntriesAction,
  importMarkdownFilesAction,
  performDragOver,
  performDragStart,
  performDrop,
  performNavigateTree,
  performSelectRow,
  performStepOrder,
  type DropIndicatorState,
} from "./sidebar-drag";
import { resolveCapturedDrop, type CapturedDrop } from "../../core/browser-drop";
import { SidebarHeader } from "./SidebarHeader";
import { SidebarMenus, type SidebarConfirmDialog, type SidebarMenuOverlay } from "./SidebarMenus";
import { SidebarRail } from "./SidebarRail";
import { SidebarTreePane } from "./SidebarTreePane";
import { buildShelvedTree, buildTree, countTree, flattenTree, linkedFromOutside, sameListing } from "./tree";
import {
  measureTree,
  readExpanded,
  ROW_HEIGHT_DESKTOP,
  ROW_HEIGHT_MOBILE,
  TREE_STEP,
  writeExpanded,
  type TreeActions,
} from "./TreeRow";
import { useSidebarBatchActions, useSidebarBatchShortcuts } from "./useSidebarBatch";
import {
  useMobileTabStripEffects,
  useSidebarAutoExpand,
  useSidebarResize,
  useSidebarScrollSync,
} from "./useSidebarLayout";
import { useSidebarMarquee } from "./useSidebarMarquee";
import "./sidebar.css";

export function Sidebar() {
  const {
    platform, preferences, selectedPageId, spaces, activeSpaceId, activeSpace,
    activateSpace, switchSpace, refreshSpaces, sidebarSort, setSidebarSort,
    rosters, setPageShelved, setPagesShelved, archivePage, archivePages,
    createPage, duplicatePage, copyPageTo, ensureShareSpace, movePage, movePages,
    groupPagesIntoDatabase, convertDocumentToDatabase, convertDatabaseToDocument,
    selectPage, tabLayout, openInNewTab, openInRightSplit, setPreference, updatePage,
    canEdit, canMovePage, canOrderPage, canShelvePage, canTrashPage, canDeletePage,
    deletePage, isFavorite, toggleFavorite, setFavorites, undo, openGraph,
    ensureAllSpaces, directoryLoading,
  } = useWorkspace();
  const {
    drawerOpen, setDrawerOpen, setQuickFindOpen, requestShare, toast,
    adminOpen, openAdmin, closeAdmin, importJobs, selectedImportId, selectImport, refreshImports, openChat,
  } = useUi();
  const { user: sessionUser } = useSession();
  const { summary: chatUnreadSummary, unreadByPage: chatUnreadByPage } = useChatUnread(Boolean(sessionUser));
  const isAdmin = sessionUser?.siteRole === "admin";
  const folded = useFold();

  const asideRef = useRef<HTMLElement | null>(null);
  const newTriggerRef = useRef<HTMLButtonElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const viewsRef = useRef<HTMLDivElement | null>(null);
  const mdInputRef = useRef<HTMLInputElement | null>(null);
  const selectionAnchorRef = useRef<string | null>(null);
  const draggingIdsRef = useRef<string[]>([]);

  const [menuOverlay, setMenuOverlay] = useState<SidebarMenuOverlay | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<SidebarConfirmDialog | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [resizing, setResizing] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(readExpanded);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [rootDrop, setRootDrop] = useState(false);
  const [externalFileDrop, setExternalFileDrop] = useState(false);
  const [multiSelectedIds, setMultiSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [selectionRegion, setSelectionRegion] = useState<"active" | "shelved">("active");
  const [mobileSelectMode, setMobileSelectMode] = useState(false);
  const [draggingIds, setDraggingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [dropIndicator, setDropIndicator] = useState<DropIndicatorState | null>(null);
  const [scrollBucket, setScrollBucket] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(800);

  useEffect(() => { if (menuOverlay?.kind === "copy") void ensureAllSpaces(); }, [menuOverlay?.kind, ensureAllSpaces]);

  const me = platform?.bootstrap.user.id;
  const sort = sidebarSort;
  const allPages = useWorkspaceState((state) => state.pages, (left, right) => sameListing(left, right, sort));
  const pages = useMemo(() => pagesInSpace(allPages, spaces, activeSpaceId), [allPages, spaces, activeSpaceId]);
  const inRemote = Boolean(activeSpace?.remote);
  const writable = !activeSpace || Boolean(
    (activeSpace.knowledgeBase || activeSpace.remote)
    && !activeSpace.knowledgeBase?.archived
    && activeSpace.remote?.status !== "revoked"
    && activeSpace.role !== "viewer",
  );
  const inLibrary = Boolean(activeSpace?.knowledgeBase);
  const inScopedSpace = Boolean(activeSpace?.knowledgeBase || activeSpace?.remote);
  const visibleViews = useMemo(
    () => SIDEBAR_VIEWS.filter((value) => !(inScopedSpace && (value === "shared" || value === "memos" || value === "todos"))),
    [inScopedSpace],
  );
  const view: SidebarView = inScopedSpace && (preferences.sidebar_view === "shared" || preferences.sidebar_view === "memos" || preferences.sidebar_view === "todos")
    ? "files"
    : preferences.sidebar_view;

  const tree = useMemo(() => buildTree(pages, sort), [pages, sort]);
  const shelvedTree = useMemo(() => buildShelvedTree(pages, sort), [pages, sort]);
  const favorites = useMemo(
    () => preferences.favorites.flatMap((id): NotePage[] => (pages[id] && !inTrash(pages, id) ? [pages[id]] : [])),
    [pages, preferences.favorites],
  );
  const sharedRoots = useMemo(() => flattenTree(tree).filter((page) => Boolean(page.share_space_id)), [tree]);
  const sharedWithMe = sharedRoots.filter((page) => !isPageOwnedByMe(page, me, spaces, rosters));
  const sharedByMe = sharedRoots.filter((page) => isPageOwnedByMe(page, me, spaces, rosters));
  const publicLinks = usePublicLinks();
  const { items: pendingJoinRequests, resolve: resolveJoinRequest } = useJoinRequests(Boolean(sessionUser));
  const linkedPages = useMemo(
    () => [...new Set(publicLinks.map((link) => link.pageId))]
      .filter((pageId) => pages[pageId] && !inTrash(pages, pageId))
      .map((pageId) => pages[pageId]),
    [publicLinks, pages],
  );
  const trashed = useMemo(() => Object.values(pages).filter((page) => page.archived && !isPurging(pages, page.id)), [pages]);
  const deletableTrash = useMemo(() => computeDeletableTrash(pages, trashed, canDeletePage), [canDeletePage, pages, trashed]);
  const viewCounts: Partial<Record<SidebarView, number>> = {
    files: countTree(tree),
    favorites: favorites.length,
    shared: new Set([...sharedRoots.map((page) => page.id), ...linkedPages.map((page) => page.id)]).size,
    trash: trashed.length,
  };
  const linked = linkedFromOutside(pages);
  const linkedPage = useCallback((page: NotePage) => linked.has(page.id), [linked]);

  const mobile = folded;
  const railed = !mobile && preferences.sidebar_collapsed;
  const rowHeight = mobile ? ROW_HEIGHT_MOBILE : ROW_HEIGHT_DESKTOP;
  const kbHomeId = activeSpace?.knowledgeBase?.homePageId;

  const { rootImports, importsByParent, extraImportCounts } = useMemo(
    () => collectSpaceImports({ importJobs, inLibrary, activeSpaceId, kbHomeId, pages, spaces }),
    [activeSpaceId, importJobs, inLibrary, kbHomeId, pages, spaces],
  );

  const treeMetrics = useMemo(() => measureTree(tree, expanded, extraImportCounts), [tree, expanded, extraImportCounts]);
  const shelvedTreeMetrics = useMemo(() => measureTree(shelvedTree, expanded), [shelvedTree, expanded]);
  const activeMultiSelected = useMemo(
    () => filterActiveMultiSelected(multiSelectedIds, pages, selectionRegion),
    [multiSelectedIds, pages, selectionRegion],
  );
  const regionVisibleOrder = selectionRegion === "shelved" ? shelvedTreeMetrics.visibleOrder : treeMetrics.visibleOrder;
  const orderedSelectedIds = useMemo(
    () => computeOrderedSelectedIds(activeMultiSelected, regionVisibleOrder),
    [activeMultiSelected, regionVisibleOrder],
  );
  const { selectedSummary, batchCapabilities } = useMemo(
    () => computeBatchCapabilities({
      activeMultiSelected, orderedSelectedIds, regionVisibleOrder, selectionRegion,
      mobile, mobileSelectMode, pages, spaces, kbHomeId,
      canEdit, canMovePage, canTrashPage, canShelvePage, isFavorite,
    }),
    [activeMultiSelected, canEdit, canMovePage, canShelvePage, canTrashPage, isFavorite, kbHomeId, mobile, mobileSelectMode, orderedSelectedIds, pages, regionVisibleOrder, selectionRegion, spaces],
  );

  const visibleOrderRef = useRef<readonly string[]>([]);
  visibleOrderRef.current = treeMetrics.visibleOrder;
  const rowIndexRef = useRef<ReadonlyMap<string, number>>(new Map());
  rowIndexRef.current = treeMetrics.rowIndex;
  const activeMultiSelectedRef = useRef<ReadonlySet<string>>(activeMultiSelected);
  activeMultiSelectedRef.current = activeMultiSelected;

  const closeSelectionMenus = useCallback(() => {
    setMenuOverlay((cur) => (cur && (cur.kind === "move" || cur.kind === "batch") ? null : cur));
  }, []);
  const clearMultiSelection = useCallback((exitMobileSelect = false) => {
    setMultiSelectedIds(new Set());
    closeSelectionMenus();
    if (exitMobileSelect) setMobileSelectMode(false);
  }, [closeSelectionMenus]);

  useEffect(() => { if (!activeMultiSelected.size && selectedPageId) selectionAnchorRef.current = selectedPageId; }, [activeMultiSelected.size, selectedPageId]);

  const handleMarqueeChange = useCallback((next: ReadonlySet<string>, anchorId?: string) => {
    setSelectionRegion("active");
    setMultiSelectedIds(next);
    setMenuOverlay((cur) => (cur?.kind === "batch" ? null : cur));
    if (anchorId) selectionAnchorRef.current = anchorId;
  }, []);

  const { marquee, marqueeStartRef, marqueeDraggedRef, beginMarquee, onMouseDown: onMarqueeMouseDown } = useSidebarMarquee({
    enabled: view === "files" && writable && !mobile && !renaming,
    scrollRef,
    visibleOrderRef,
    rowIndexRef,
    rowHeight,
    rootImportCount: rootImports.length,
    currentSelectionRef: activeMultiSelectedRef,
    onSelectionChange: handleMarqueeChange,
  });

  useEffect(() => { if (!folded && drawerOpen) setDrawerOpen(false); }, [drawerOpen, folded, setDrawerOpen]);
  useMobileTabStripEffects({ mobile, drawerOpen, view, visibleCount: visibleViews.length, viewsRef });

  useEffect(() => {
    setMenuOverlay(null);
    setConfirmDialog(null);
    setRenaming(null);
    setMultiSelectedIds(new Set());
    setMobileSelectMode(false);
    selectionAnchorRef.current = null;
  }, [activeSpaceId]);

  useEffect(() => {
    if (view !== "files" || !writable || renaming || (mobile && !mobileSelectMode)) {
      setMultiSelectedIds(new Set());
      closeSelectionMenus();
    }
  }, [closeSelectionMenus, mobile, mobileSelectMode, renaming, view, writable]);

  useEffect(() => { if (!mobile || !drawerOpen) setMobileSelectMode(false); }, [drawerOpen, mobile]);
  useEffect(() => { setMobileSelectMode(false); }, [view]);

  const afterNavigate = useCallback(() => setDrawerOpen(false), [setDrawerOpen]);
  const batchActions = useSidebarBatchActions({
    pages, kbHomeId, orderedSelectedIds, selectedRoots: selectedSummary.roots, batchCapabilities,
    canEdit, archivePages, setPagesShelved, duplicatePage, setFavorites, groupPagesIntoDatabase,
    openInNewTab, selectImport, copyPageTo, selectPage, clearMultiSelection,
    dismissMenu: () => setMenuOverlay(null),
    openTabsConfirm: (ids) => setConfirmDialog({ kind: "openTabs", ids }),
    afterNavigate, undo, toast,
  });

  useSidebarBatchShortcuts({
    disabled: Boolean(menuOverlay || confirmDialog || renaming),
    view, writable, mobile, mobileSelectMode,
    activeMultiSelectedSize: activeMultiSelected.size,
    selectionRegion, archivedOpen,
    treeVisibleOrder: treeMetrics.visibleOrder,
    shelvedVisibleOrder: shelvedTreeMetrics.visibleOrder,
    asideRef, selectionAnchorRef, setSelectionRegion, setMultiSelectedIds,
    clearMultiSelection, executeBatchTrash: batchActions.executeBatchTrash,
  });

  const updateExpanded = useCallback((update: (current: ReadonlySet<string>) => ReadonlySet<string>) => {
    setExpanded((current) => {
      const next = update(current);
      if (next !== current) writeExpanded(next);
      return next;
    });
  }, []);
  const revealParent = useCallback((parentId: string | null) => {
    if (parentId) updateExpanded((current) => new Set([...current, parentId]));
  }, [updateExpanded]);

  useSidebarAutoExpand({ pages, selectedPageId, importsByParent, updateExpanded });
  useSidebarScrollSync({ scrollRef, activeSpaceId, view, railed, selectedPageId, treeMetrics, rowHeight, viewportHeight, setViewportHeight, setScrollBucket });

  const commitSidebarWidth = useCallback((width: number) => setPreference("sidebar_width", width), [setPreference]);
  const onResizeStart = useSidebarResize(asideRef, setResizing, commitSidebarWidth);

  const copyPageLink = useCopyPageLink();
  const createShared = () => {
    if (!writable) return;
    const id = createPage();
    if (!id) return;
    void ensureShareSpace(id)
      .then(() => requestShare(id))
      .catch((reason: unknown) => toast(reason instanceof Error ? reason.message : "无法创建共享空间，请重试。", "error"));
    afterNavigate();
  };

  const toggleNewMenu = (
    button: HTMLButtonElement,
    options: { includeDocument: boolean; placement: Placement } = { includeDocument: true, placement: mobile ? "bottom-start" : "right-start" },
  ) => {
    if (!writable) return;
    newTriggerRef.current = button;
    setMenuOverlay((cur) => (cur?.kind === "new" ? null : { kind: "new", anchor: rectOf(button), ...options }));
  };

  const createIn = (parentId: string | null, kind: PageKind) => {
    if (!writable) return;
    if (adminOpen) closeAdmin();
    selectImport(null);
    const id = createPage(parentId, kind, { block: true });
    if (id && view !== "files") setPreference("sidebar_view", "files");
    setMenuOverlay(null);
    revealParent(parentId);
    afterNavigate();
  };

  const showList = () => {
    if (folded) setDrawerOpen(!drawerOpen);
    else setPreference("sidebar_collapsed", false);
  };

  const switchToManualSort = useCallback(() => {
    if (sidebarSort === "manual" || !writable) return;
    void setSidebarSort("manual").catch((reason: unknown) => toast(reason instanceof Error ? reason.message : "无法保存排序，请重试。", "error"));
  }, [setSidebarSort, sidebarSort, toast, writable]);

  const clearDrag = useCallback(() => {
    draggingIdsRef.current = [];
    setDraggingIds(new Set());
    setDropIndicator(null);
    setRootDrop(false);
    setExternalFileDrop(false);
  }, []);

  const importMarkdownFiles = useCallback(
    (files: File[], parentId: string | null) => importMarkdownFilesAction({
      files, parentId, activeSpaceId, inRemote, writable, createPage, revealParent, refreshImports, afterNavigate, toast,
    }),
    [activeSpaceId, afterNavigate, createPage, inRemote, refreshImports, revealParent, toast, writable],
  );

  const importDroppedPayload = useCallback(
    async (captured: CapturedDrop, parentId: string | null) => {
      try {
        const entries = await resolveCapturedDrop(captured);
        await importLocalEntriesAction({
          entries, parentId, activeSpaceId, inRemote, writable, createPage, revealParent, refreshImports, afterNavigate, toast,
        });
      } catch (error) {
        toast(error instanceof Error ? error.message : "读取拖入的文件或文件夹失败", "error");
      }
    },
    [activeSpaceId, afterNavigate, createPage, inRemote, refreshImports, revealParent, toast, writable],
  );

  const focusTreeRow = useCallback((pageId: string) => {
    const focusNow = () => {
      scrollRef.current?.querySelector<HTMLButtonElement>(`.tree-row[data-page-id="${CSS.escape(pageId)}"] .tree-row__main`)?.focus();
    };
    const idx = treeMetrics.rowIndex.get(pageId);
    const el = scrollRef.current;
    if (el && idx !== undefined) {
      const h = el.clientHeight || viewportHeight;
      const rowTop = idx * rowHeight;
      if (rowTop < el.scrollTop || rowTop + rowHeight > el.scrollTop + h) {
        const target = Math.max(0, rowTop < el.scrollTop ? rowTop : rowTop + rowHeight - h);
        el.scrollTop = target;
        const nextBucket = Math.floor(target / (rowHeight * TREE_STEP)) * TREE_STEP;
        setScrollBucket((current) => (current === nextBucket ? current : nextBucket));
        requestAnimationFrame(focusNow);
        return;
      }
    }
    focusNow();
  }, [rowHeight, treeMetrics.rowIndex, viewportHeight]);

  const handlers = useRef<TreeActions | null>(null);
  useLayoutEffect(() => {
    const libraryHomeId = activeSpace?.knowledgeBase?.homePageId ?? null;
    handlers.current = {
      select: (pageId, event) => performSelectRow({
        pageId, event, marqueeDragged: marqueeDraggedRef.current, pages,
        treeVisibleOrder: treeMetrics.visibleOrder, treeRowIndex: treeMetrics.rowIndex,
        shelvedVisibleOrder: shelvedTreeMetrics.visibleOrder, shelvedRowIndex: shelvedTreeMetrics.rowIndex,
        view, writable, mobile, mobileSelectMode, selectionRegion, activeMultiSelected,
        selectedPageId, selectionAnchorRef, setSelectionRegion, setMultiSelectedIds,
        closeMenus: closeSelectionMenus, clearMultiSelection, selectImport, selectPage,
        switchToFilesView: () => setPreference("sidebar_view", "files"), afterNavigate,
      }),
      openInNewTab: (pageId) => { selectImport(null); openInNewTab(pageId); if (view === "memos" || view === "todos") setPreference("sidebar_view", "files"); afterNavigate(); },
      openInRightSplit: (pageId) => { selectImport(null); openInRightSplit(pageId); if (view === "memos" || view === "todos") setPreference("sidebar_view", "files"); afterNavigate(); },
      toggle: (id) => updateExpanded((cur) => { const next = new Set(cur); if (next.has(id)) next.delete(id); else next.add(id); return next; }),
      openMenu: (pageId, anchor) => {
        if (view === "files" && writable && activeMultiSelected.size > 0 && activeMultiSelected.has(pageId)) {
          setMenuOverlay({ kind: "batch", anchor, placement: "bottom-start" });
          return;
        }
        if (activeMultiSelected.size) clearMultiSelection();
        setMenuOverlay({ kind: "row", pageId, anchor });
      },
      rename: (id) => setRenaming(id),
      finishRename: (pageId, name) => { const page = pages[pageId]; if (page && name !== null && name !== page.title) updatePage(pageId, { title: name }); setRenaming(null); },
      createInside: (pageId) => { selectImport(null); createPage(pageId, "document", { block: true }); revealParent(pageId); afterNavigate(); },
      dragStart: (pageId, event) => performDragStart({ pageId, event, marqueeStartRef, activeMultiSelected, regionVisibleOrder, pages, draggingIdsRef, setDraggingIds, clearMultiSelection }),
      dragEnd: clearDrag,
      dragOver: (target, depth, event) => performDragOver({ target, depth, event, writable, view, inLibrary, libraryHomeId, pages, tree, shelvedTree, expanded, activeIds: draggingIdsRef.current, canEdit, canOrderPage, canMovePage, setExternalFileDrop, setRootDrop, setDropIndicator }),
      dragLeave: (pageId) => setDropIndicator((cur) => (cur?.pageId === pageId ? null : cur)),
      drop: (target, event) => performDrop({ target, event, writable, view, sort, inLibrary, libraryHomeId, pages, spaces, tree, shelvedTree, expanded, draggingIds: draggingIdsRef.current, canEdit, canOrderPage, canMovePage, clearDrag, importDroppedPayload, movePages, switchToManualSort, revealParent, clearMultiSelection, undo, toast }),
      stepOrder: (pageId, delta) => performStepOrder({ pageId, delta, writable, view, sort, pages, tree, canOrderPage, movePage, switchToManualSort }),
      navigateTree: (pageId, key, shiftKey) => performNavigateTree({ pageId, key, shiftKey, view, writable, mobile, pages, tree, shelvedTree, treeVisibleOrder: treeMetrics.visibleOrder, shelvedVisibleOrder: shelvedTreeMetrics.visibleOrder, expanded, selectionRegion, activeMultiSelected, selectionAnchorRef, setSelectionRegion, setMultiSelectedIds, closeMenus: closeSelectionMenus, updateExpanded, focusTreeRow }),
    };
  });

  const actions = useMemo<TreeActions>(() => ({
    select: (pageId, event) => handlers.current?.select(pageId, event),
    openInNewTab: (pageId) => handlers.current?.openInNewTab?.(pageId),
    openInRightSplit: (pageId) => handlers.current?.openInRightSplit?.(pageId),
    toggle: (id) => handlers.current?.toggle(id),
    openMenu: (pageId, anchor) => handlers.current?.openMenu(pageId, anchor),
    rename: (id) => handlers.current?.rename(id),
    finishRename: (pageId, name) => handlers.current?.finishRename(pageId, name),
    createInside: (pageId) => handlers.current?.createInside(pageId),
    dragStart: (pageId, event) => handlers.current?.dragStart(pageId, event),
    dragEnd: () => handlers.current?.dragEnd(),
    dragOver: (target, depth, event) => handlers.current?.dragOver(target, depth, event),
    dragLeave: (pageId) => handlers.current?.dragLeave(pageId),
    drop: (target, event) => handlers.current?.drop(target, event),
    stepOrder: (pageId, delta) => handlers.current?.stepOrder(pageId, delta),
    navigateTree: (pageId, key, shiftKey) => handlers.current?.navigateTree?.(pageId, key, shiftKey),
  }), []);

  const pinnedPageIds = useMemo(() => new Set(pinnedPageIdsInLayout(tabLayout)), [tabLayout]);

  const emptyTrash = useCallback(async () => {
    const { topTargets } = deletableTrash;
    if (!topTargets.length) return;
    const deletedIds = new Set<string>();
    for (const page of topTargets) {
      const subtreeIds = [page.id, ...descendantPageIds(pages, page.id).filter((id) => !isPurging(pages, id))];
      try {
        await deletePage(page.id);
        for (const id of subtreeIds) deletedIds.add(id);
      } catch (reason) {
        toast(reason instanceof Error ? reason.message : "无法永久删除页面，请重试。", "error");
      }
    }
    if (deletedIds.size) toast(`${deletedIds.size} 个页面已永久删除`, "success");
  }, [deletableTrash, deletePage, pages, toast]);

  const beforeAccountSettings = useCallback(() => { if (folded) setDrawerOpen(true); }, [folded, setDrawerOpen]);
  const selectSidebarView = (nextView: SidebarView) => {
    if (adminOpen) closeAdmin();
    setPreference("sidebar_view", nextView);
    if (railed) setPreference("sidebar_collapsed", false);
  };

  const apple = isApplePlatform();
  const newShortcut = apple ? "⌘⇧N" : "⌃⇧N";
  const newShortcutTooltip = apple ? "⌘⇧N" : "Ctrl+Shift+N";

  const list = (
    <>
      <SidebarHeader
        mobile={mobile} writable={writable} inRemote={inRemote} activeSpace={activeSpace}
        view={view} sort={sort} visibleViews={visibleViews} viewCounts={viewCounts}
        sectionCount={viewCounts[view]} pendingJoinCount={pendingJoinRequests.length}
        totalUnread={chatUnreadSummary.totalUnread} totalMentions={chatUnreadSummary.totalMentions}
        unreadChatOpen={menuOverlay?.kind === "unreadChat"} newMenuOpen={menuOverlay?.kind === "new"}
        sortMenuOpen={menuOverlay?.kind === "sort"} newShortcut={newShortcut} newShortcutTooltip={newShortcutTooltip}
        mobileSelectMode={mobileSelectMode}
        hasSelectableFiles={Boolean(treeMetrics.visibleOrder.length || shelvedTreeMetrics.visibleOrder.length)}
        trashedCount={trashed.length} viewsRef={viewsRef}
        onOpenSearch={() => setQuickFindOpen(true)}
        onToggleUnreadChat={(anchor) => setMenuOverlay((cur) => (cur?.kind === "unreadChat" ? null : { kind: "unreadChat", anchor }))}
        onToggleNewMenu={toggleNewMenu} onSelectView={selectSidebarView} onAfterNavigate={afterNavigate}
        onCollapseToRail={() => setPreference("sidebar_collapsed", true)}
        onCreateDocument={() => createIn(null, "document")}
        onRetryRemote={() => void retryRemoteMount(activeSpaceId).then(() => { void refreshSpaces(); switchSpace(activeSpaceId); })}
        onLeaveRemote={() => { if (platform) void platform.spaces.leave(activeSpaceId).then(() => { switchSpace("personal"); return refreshSpaces(); }); }}
        onToggleMobileSelectMode={(clearWhenExiting) => setMobileSelectMode((cur) => { if (cur && clearWhenExiting) clearMultiSelection(); return !cur; })}
        onOpenEmptyTrash={() => setConfirmDialog({ kind: "emptyTrash" })}
        onOpenSortMenu={(anchor) => setMenuOverlay({ kind: "sort", anchor })}
        onCollapseAll={() => updateExpanded(() => new Set())}
      />

      <SidebarTreePane
        view={view} writable={writable} mobile={mobile} mobileSelectMode={mobileSelectMode}
        directoryLoading={directoryLoading} pages={pages} tree={tree} shelvedTree={shelvedTree}
        treeMetrics={treeMetrics} favorites={favorites} sharedWithMe={sharedWithMe} sharedByMe={sharedByMe}
        linkedPages={linkedPages} pendingJoinRequests={pendingJoinRequests} rootImports={rootImports}
        importsByParent={importsByParent} expanded={expanded} archivedOpen={archivedOpen}
        selectedPageId={selectedPageId} selectedImportId={selectedImportId} pinnedPageIds={pinnedPageIds}
        activeMultiSelected={activeMultiSelected} renaming={renaming}
        rowMenuPageId={menuOverlay?.kind === "row" ? menuOverlay.pageId : null}
        draggingIds={draggingIds} dropIndicator={dropIndicator} rootDrop={rootDrop} externalFileDrop={externalFileDrop}
        marquee={marquee} marqueeDraggedRef={marqueeDraggedRef} scrollRef={scrollRef}
        scrollBucket={scrollBucket} viewportHeight={viewportHeight} rowHeight={rowHeight}
        rosters={rosters} me={me} chatUnreadByPage={chatUnreadByPage} actions={actions}
        canEdit={canEdit} canMovePage={canMovePage} canOrderPage={canOrderPage} linkedPage={linkedPage}
        onScrollBucketChange={(next) => setScrollBucket((cur) => (cur === next ? cur : next))}
        onBeginMarquee={beginMarquee} onMarqueeMouseDown={onMarqueeMouseDown}
        onClearMultiSelection={clearMultiSelection} onSetRootDrop={setRootDrop}
        onSetExternalFileDrop={setExternalFileDrop} onClearDropIndicator={() => setDropIndicator(null)}
        onToggleArchivedOpen={() => setArchivedOpen((open) => !open)}
        onCreateDocument={() => createIn(null, "document")} onCreateShared={createShared}
        onSelectImport={(id) => { selectImport(id); afterNavigate(); }}
        onOpenPage={(pageId) => { selectPage(pageId); afterNavigate(); }}
        onOpenGraphAsPage={() => { openGraph(); afterNavigate(); }}
        onExitMobileSelectMode={() => setMobileSelectMode(false)}
        onResolveJoinRequest={resolveJoinRequest} toast={toast}
      />

      {view === "files" && writable && batchCapabilities && (!mobile || mobileSelectMode) ? (
        <BatchSelectionBar
          capabilities={batchCapabilities} mobile={mobile}
          allVisibleSelected={regionVisibleOrder.length > 0 && regionVisibleOrder.every((id) => activeMultiSelected.has(id))}
          moveOpen={menuOverlay?.kind === "move" && Boolean(menuOverlay.fromBatch)}
          moreOpen={menuOverlay?.kind === "batch"}
          onToggleSelectAll={() => {
            const allSelected = regionVisibleOrder.length > 0 && regionVisibleOrder.every((id) => activeMultiSelected.has(id));
            if (allSelected) setMultiSelectedIds(new Set());
            else { setMultiSelectedIds(new Set(regionVisibleOrder)); selectionAnchorRef.current = regionVisibleOrder[0] ?? null; }
          }}
          onOpenMove={(anchor) => {
            if (batchCapabilities.movable.eligible.length) setMenuOverlay({ kind: "move", pageIds: batchCapabilities.movable.eligible, anchor, fromBatch: true });
            else setMenuOverlay(null);
          }}
          onTrash={batchActions.executeBatchTrash}
          onUnshelve={() => batchActions.executeBatchShelve(false)}
          onOpenMore={(anchor) => setMenuOverlay({ kind: "batch", anchor, placement: "top-end" })}
          onClear={() => clearMultiSelection(true)}
        />
      ) : null}

      {mobile ? (
        <footer className="sidebar__foot">
          <SpaceSwitcher compact={false} onSwitch={afterNavigate} />
          <AccountSettingsButton onOpen={beforeAccountSettings} />
        </footer>
      ) : null}
    </>
  );

  return (
    <>
      {!mobile ? (
        <SidebarRail
          railed={railed} adminOpen={adminOpen} writable={writable}
          newMenuOpen={menuOverlay?.kind === "new"} newShortcutTooltip={newShortcutTooltip}
          unreadChatOpen={menuOverlay?.kind === "unreadChat"} totalUnread={chatUnreadSummary.totalUnread}
          visibleViews={visibleViews} view={view} viewCounts={viewCounts}
          pendingJoinCount={pendingJoinRequests.length} isAdmin={isAdmin}
          onCreateDocument={() => createIn(null, "document")} onToggleNewMenu={toggleNewMenu}
          onOpenSearch={() => { if (adminOpen) closeAdmin(); setQuickFindOpen(true); }}
          onToggleUnreadChat={(anchor) => setMenuOverlay((cur) => (cur?.kind === "unreadChat" ? null : { kind: "unreadChat", anchor }))}
          onSelectView={selectSidebarView} onShowList={showList}
          onToggleAdmin={() => { if (adminOpen) closeAdmin(); else openAdmin(); }}
          onAfterNavigate={afterNavigate} onBeforeAccountSettings={beforeAccountSettings}
        />
      ) : null}

      {mobile ? (
        <BottomSheet
          open={drawerOpen} label="Pages" size="tall" className="sidebar sidebar--sheet"
          scrimLabel="Close the page list"
          restoreFocusTo={() => document.querySelector<HTMLElement>('.mobile-dock [aria-label="All pages"]')}
          onClose={() => setDrawerOpen(false)}
        >
          {list}
        </BottomSheet>
      ) : !railed && !adminOpen ? (
        <aside
          ref={asideRef}
          className={["sidebar", resizing ? "is-resizing" : ""].filter(Boolean).join(" ")}
          aria-label="Pages"
          onPointerDownCapture={(event) => { event.currentTarget.dataset.pointerFocus = "true"; }}
          onKeyDownCapture={(event) => { if (!event.ctrlKey && !event.metaKey && SIDEBAR_FOCUS_RING_KEYS.has(event.key)) delete event.currentTarget.dataset.pointerFocus; }}
          onBlurCapture={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) delete event.currentTarget.dataset.pointerFocus; }}
        >
          {list}
          <div className={`sidebar__resize ${resizing ? "is-dragging" : ""}`} role="separator" aria-label="Resize the page list" aria-orientation="vertical" onPointerDown={onResizeStart} />
        </aside>
      ) : null}

      <SidebarMenus
        menuOverlay={menuOverlay} confirmDialog={confirmDialog} mobile={mobile} writable={writable}
        sidebarSort={sidebarSort} newShortcut={newShortcut} pages={pages} spaces={spaces}
        activeSpace={activeSpace} activeSpaceId={activeSpaceId} selectedPageId={selectedPageId}
        batchCapabilities={batchCapabilities} selectedSummaryRoots={selectedSummary.roots}
        deletableTrash={deletableTrash} chatUnreadSummary={chatUnreadSummary}
        newTriggerRef={newTriggerRef} mdInputRef={mdInputRef}
        canEdit={canEdit} canMovePage={canMovePage} canShelvePage={canShelvePage} canTrashPage={canTrashPage} isFavorite={isFavorite}
        onDismissMenu={() => setMenuOverlay(null)} onOpenMenu={setMenuOverlay}
        onDismissConfirm={() => setConfirmDialog(null)} onOpenConfirm={setConfirmDialog}
        onCreateIn={createIn} onImportMarkdownFiles={importMarkdownFiles}
        onSelectSort={(nextSort) => { if (writable) void setSidebarSort(nextSort).catch((r: unknown) => toast(r instanceof Error ? r.message : "无法保存排序，请重试。", "error")); }}
        onOpenInNewTab={(pageId) => { selectImport(null); openInNewTab(pageId); }}
        onOpenInRightSplit={(pageId) => { selectImport(null); openInRightSplit(pageId); }}
        onStartRename={setRenaming} onToggleFavorite={toggleFavorite}
        onSharePage={(pageId) => { selectPage(pageId); requestShare(pageId); }}
        onCopyPageLink={copyPageLink} onDuplicatePage={duplicatePage}
        onConvertDocumentToDatabase={(targetId) => {
          void convertDocumentToDatabase(targetId).then((res) => {
            if ("refusal" in res) { toast(res.refusal, "error"); return; }
            if (selectedPageId !== targetId) selectPage(targetId);
            toast(res.preservedBodyRowId ? "已转为数据库，原页面正文已保留为首条记录" : "已转为数据库", "success", { action: { label: "撤销", onClick: () => { undo(); } } });
          });
        }}
        onToggleShelvePage={(targetId, currentlyShelved) => {
          setPageShelved(targetId, !currentlyShelved);
          toast(currentlyShelved ? "已取消归档" : "已归档，默认在搜索中折叠", "success");
        }}
        onArchivePage={(pageId) => { archivePage(pageId); toast("已移入回收站", "success"); }}
        onBatchOpenInTabs={batchActions.executeBatchOpenInTabs}
        onBatchConvertToDatabase={() => void batchActions.executeBatchConvertToDatabase()}
        onBatchDuplicate={batchActions.executeBatchDuplicate}
        onBatchToggleFavorites={batchActions.executeBatchFavorites}
        onBatchShelve={batchActions.executeBatchShelve}
        onBatchTrash={batchActions.executeBatchTrash}
        onBatchCopyTo={batchActions.executeBatchCopyTo}
        onMovePagesConfirm={(ids, targetId, fromBatch) => {
          const skipped = fromBatch ? (batchCapabilities?.movable.skipped.length ?? 0) : 0;
          const targetDb = targetId && pages[targetId]?.kind === "database" ? pages[targetId] : null;
          const sameSpaceMove = targetId ? ids.every((id) => spaceOfPage(pages, id) === spaceOfPage(pages, targetId)) : false;
          movePages(ids, targetId);
          revealParent(targetId);
          if (fromBatch) clearMultiSelection(true);
          if (targetDb) {
            const skipText = skipped > 0 ? `，跳过 ${skipped} 个不可移动项` : "";
            toast(`已将 ${ids.length} 个页面移入数据库「${pageName(targetDb) || "Untitled"}」${skipText}`, "success", sameSpaceMove ? { action: { label: "撤销", onClick: () => { undo(); } } } : undefined);
          } else if (skipped > 0) {
            toast(`已移动 ${ids.length} 个页面，跳过 ${skipped} 个不可移动项`, "info");
          }
        }}
        onOpenPagesInTabs={batchActions.openPagesInTabs}
        onEmptyTrash={emptyTrash}
        onSelectUnreadChatPage={(pageId, spaceId, messageId) => {
          const finish = () => {
            if (preferences.sidebar_view === "memos" || preferences.sidebar_view === "todos") setPreference("sidebar_view", "files");
            selectPage(pageId);
            openChat({ pageId, messageId });
            afterNavigate();
          };
          if (pages[pageId] || !spaceId || spaceId === activeSpaceId) { finish(); return; }
          void activateSpace(spaceId, { seedPageId: pageId }).then(finish).catch(() => finish());
        }}
        onConfirmConvertDatabaseToDocument={(targetId) => {
          const res = convertDatabaseToDocument(targetId);
          if ("refusal" in res) { toast(res.refusal, "error"); return; }
          if (res.rowCount > 0) revealParent(targetId);
          toast(res.rowCount > 0 ? `已转为普通页面，保留 ${res.rowCount} 个子页面` : "已转为普通页面", "success", { action: { label: "撤销", onClick: () => { undo(); } } });
        }}
      />
    </>
  );
}
