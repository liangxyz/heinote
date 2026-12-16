import {
  AppWindow,
  Archive,
  ArchiveRestore,
  ArrowUpNarrowWide,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  Columns2,
  Copy,
  CornerDownRight,
  FileText,
  FileUp,
  Files,
  Frame,
  Globe,
  Link,
  FolderInput,
  MessagesSquare,
  PanelLeft,
  Plus,
  RefreshCw,
  Search,
  Shield,
  SquarePen,
  Star,
  Table2,
  Trash2,
  ListTodo,
  Unplug,
  UserPlus,
  Users,
  Waypoints,
  Zap,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { BottomSheet } from "../../components/BottomSheet";
import { MenuDivider, MenuItem, MenuList } from "../../components/Menu";
import { Popover } from "../../components/Popover";
import { Tooltip } from "../../components/Tooltip";
import { rectOf, type AnchorRect, type Placement } from "../../hooks/useAnchoredPosition";
import { useFold } from "../../hooks/useFold";
import { SIDEBAR_SORTS, SIDEBAR_VIEWS } from "../../../schema";
import { SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH, SIDEBAR_RAIL_WIDTH } from "../../core/workspace-state";
import { pinnedPageIdsInLayout } from "../../core/tab-layout";
import type { NotePage, PageKind, SidebarSort, SidebarView } from "../../core/types";
import { pagesInSpace } from "../../core/space-navigation";
import { remoteMountHostLabel, retryRemoteMount } from "../../platform/remote-mounts";
import { useWorkspace } from "../../app/workspace-context";
import { useUi } from "../../app/ui-context";
import { pageName } from "../../core/block-tree";
import { createId } from "../../core/ids";
import { isMarkdownFileName, prepareMarkdownPage } from "../../core/markdown-import";
import { readBlobText } from "../../core/file-read";
import { imeComposing, isApplePlatform } from "../../core/keyboard";
import {
  canConvertDatabaseToDocument,
  canConvertDocumentToDatabase,
  descendantPageIds,
  hasSharedDescendant,
  inTrash,
  isPurging,
  isShelved,
  normalizeMovedPageIds,
  pageAncestry,
  shelvedRoot,
  spaceOfPage,
} from "../../core/page-tree";
import { databaseRows } from "../database/database-model";
import { ConvertDatabaseToPageModal } from "../database/ConvertDatabaseModal";
import { partitionGroupIntoDatabase } from "../database/page-convert";
import { buildShelvedTree, buildTree, countTree, flattenTree, linkedFromOutside, planSidebarBatchReorder, planSidebarReorder, sameListing, SORT_LABELS, type PageTree } from "./tree";
import { sameItems, useWorkspaceState } from "../../app/workspace-store";
import { useCopyPageLink } from "../../hooks/useCopyPageLink";
import { usePublicLinks } from "../share/usePublicLinks";
import { useJoinRequests } from "../share/useJoinRequests";
import { JoinRequestList } from "../share/JoinRequestList";
import { capitalized } from "../../core/title";
import { EmptyTrashConfirm, TrashView } from "./TrashView";
import { MemoSidebarPane } from "../memos/MemoSidebarPane";
import { TodoSidebarPane } from "../todos/TodoSidebarPane";
import { MoveToMenu } from "../editor/MoveToMenu";
import { AccountSettingsButton } from "../account/AccountMenu";
import { useSession } from "../account/AuthGate";
import type { ImportJobDto } from "../account/useImports";
import { ChatUnreadPopover } from "../chat/ChatUnreadPopover";
import { useChatUnread } from "../chat/usePageChat";
import { SpaceSwitcher } from "../knowledge/SpaceSwitcher";
import {
  ImportTreeRow,
  measureTree,
  PAGE_DRAG,
  PAGE_DRAG_MULTI,
  readExpanded,
  ROW_HEIGHT_DESKTOP,
  ROW_HEIGHT_MOBILE,
  TREE_OVERSCAN,
  TREE_STEP,
  TreeRow,
  writeExpanded,
  type TreeActions,
  type TreeDropPosition,
  type TreeTarget,
} from "./TreeRow";
import {
  BatchActionMenu,
  BatchSelectionBar,
  OpenManyTabsConfirm,
  type BatchCapabilities,
} from "./BatchSelectionBar";
import {
  isEditableTarget,
  partitionBatchRoots,
  resolveSelectedSubtrees,
  selectRange,
  stepTreeSelection,
  toggleItemSelection,
} from "./selection";
import { useSidebarMarquee } from "./useSidebarMarquee";
import "./sidebar.css";

/* The graph is loaded the first time it is looked at. */
const GraphView = lazy(() => import("./GraphView").then((module) => ({ default: module.GraphView })));

const VIEW_ICONS: Record<SidebarView, typeof Files> = { files: Files, memos: Zap, todos: ListTodo, favorites: Star, shared: Users, graph: Waypoints, trash: Trash2 };
/* One word for every way a page leaves the member's private space:
   member-shared trees and public read-only links. "空间" stays with
   knowledge bases — the only real space the member navigates between. */
const VIEW_LABELS: Record<SidebarView, string> = { files: "全部页面", memos: "闪念", todos: "待办", favorites: "收藏夹", shared: "已分享", graph: "关系图谱", trash: "回收站" };
const MOBILE_VIEW_LABELS: Record<SidebarView, string> = { files: "全部", memos: "闪念", todos: "待办", favorites: "收藏", shared: "已分享", graph: "图谱", trash: "回收站" };
const SECTION_LABELS: Record<SidebarView, string> = { files: "笔记", memos: "闪念", todos: "待办", favorites: "星标置顶", shared: "已分享", graph: "知识拓扑", trash: "回收站" };

const SORTS: readonly SidebarSort[] = SIDEBAR_SORTS;
const SIDEBAR_FOCUS_RING_KEYS = new Set([
  "Tab",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Enter",
  " ",
]);

export function Sidebar() {
  const {
    platform,
    preferences,
    selectedPageId,
    spaces,
    activeSpaceId,
    activeSpace,
    activateSpace,
    switchSpace,
    refreshSpaces,
    sidebarSort,
    setSidebarSort,
    rosters,
    setPageShelved,
    setPagesShelved,
    archivePage,
    archivePages,
    createPage,
    duplicatePage,
    copyPageTo,
    ensureShareSpace,
    movePage,
    movePages,
    groupPagesIntoDatabase,
    convertDocumentToDatabase,
    convertDatabaseToDocument,
    selectPage,
    tabLayout,
    openInNewTab,
    openInRightSplit,
    setPreference,
    updatePage,
    canEdit,
    canMovePage,
    canOrderPage,
    canShelvePage,
    canTrashPage,
    canDeletePage,
    deletePage,
    isFavorite,
    toggleFavorite,
    setFavorites,
    undo,
    openGraph,
    ensureAllSpaces,
    directoryLoading,
  } = useWorkspace();
  const { drawerOpen, setDrawerOpen, setQuickFindOpen, requestShare, toast, adminOpen, openAdmin, closeAdmin, importJobs, selectedImportId, selectImport, openChat } = useUi();
  const { user: sessionUser } = useSession();
  const { summary: chatUnreadSummary, unreadByPage: chatUnreadByPage } = useChatUnread(Boolean(sessionUser));
  const [unreadChatAnchor, setUnreadChatAnchor] = useState<AnchorRect | null>(null);
  const isAdmin = sessionUser?.siteRole === "admin";
  const folded = useFold();

  const asideRef = useRef<HTMLElement | null>(null);
  const newTriggerRef = useRef<HTMLButtonElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const viewsRef = useRef<HTMLDivElement | null>(null);
  const lastScrolledRef = useRef("");

  const [rowMenu, setRowMenu] = useState<{ pageId: string; anchor: AnchorRect } | null>(null);
  const [batchMenu, setBatchMenu] = useState<{ anchor: AnchorRect; placement?: Placement } | null>(null);
  const [copyPicker, setCopyPicker] = useState<{ pageIds: string[]; anchor: AnchorRect } | null>(null);
  const [movePicker, setMovePicker] = useState<{ pageIds: string[]; anchor: AnchorRect; fromBatch?: boolean } | null>(null);
  const [openTabsConfirmIds, setOpenTabsConfirmIds] = useState<string[] | null>(null);
  useEffect(() => {
    if (copyPicker) void ensureAllSpaces();
  }, [copyPicker, ensureAllSpaces]);
  const [newMenu, setNewMenu] = useState<{ anchor: AnchorRect; includeDocument: boolean; placement: Placement } | null>(null);
  const [sortMenu, setSortMenu] = useState<AnchorRect | null>(null);
  const [emptyTrashConfirm, setEmptyTrashConfirm] = useState(false);
  const [convertDbTargetId, setConvertDbTargetId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [resizing, setResizing] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(readExpanded);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [rootDrop, setRootDrop] = useState(false);
  const [externalFileDrop, setExternalFileDrop] = useState(false);
  const mdInputRef = useRef<HTMLInputElement | null>(null);
  const [multiSelectedIds, setMultiSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [selectionRegion, setSelectionRegion] = useState<"active" | "shelved">("active");
  const [mobileSelectMode, setMobileSelectMode] = useState(false);
  const selectionAnchorRef = useRef<string | null>(null);
  const [draggingIds, setDraggingIds] = useState<ReadonlySet<string>>(() => new Set());
  const draggingIdsRef = useRef<string[]>([]);
  const [dropIndicator, setDropIndicator] = useState<{ pageId: string; position: TreeDropPosition; depth: number } | null>(null);

  const me = platform?.bootstrap.user.id;
  /* The pages as the list shows them: a new state of the workspace is taken
     only when the list would look different (`sameListing`) — typing in a
     page redraws the list only when it renames the page. Anything written
     from here names the fields it changes, so an older copy of a page here
     never puts back what was written since. */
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
  /* "已分享" lives in the personal space only: inside a knowledge base or
     mounted remote space the tab is meaningless, so fall back to the page list
     and hide personal-only tabs below. */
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
  /* A page shared with others is a root of its own space; whose it is comes
     from the member's role there. */
  const ownedByMe = useCallback((page: NotePage) => {
    const spaceId = page.share_space_id;
    if (!spaceId) return true;
    const role = spaces[spaceId]?.role;
    if (role) return role === "owner";
    const owner = rosters[spaceId]?.members.find((member) => member.role === "owner");
    return owner ? owner.id === me : true;
  }, [me, rosters, spaces]);
  const sharedRoots = useMemo(
    () => flattenTree(tree).filter((page) => Boolean(page.share_space_id)),
    [tree],
  );
  const sharedWithMe = sharedRoots.filter((page) => !ownedByMe(page));
  const sharedByMe = sharedRoots.filter((page) => ownedByMe(page));
  /* Public read-only links: pages the member published without inviting
     anyone. Distinct pages — one page can hold several links. */
  const publicLinks = usePublicLinks();
  const { items: pendingJoinRequests, resolve: resolveJoinRequest } = useJoinRequests(Boolean(sessionUser));
  const linkedPages = useMemo(
    () => [...new Set(publicLinks.map((link) => link.pageId))]
      .filter((pageId) => pages[pageId] && !inTrash(pages, pageId))
      .map((pageId) => pages[pageId]),
    [publicLinks, pages],
  );
  const trashed = useMemo(() => Object.values(pages).filter((page) => page.archived && !isPurging(pages, page.id)), [pages]);
  const deletableTrash = useMemo(() => {
    const candidates = trashed.filter((page) => canDeletePage(page.id));
    const candidateIds = new Set(candidates.map((page) => page.id));
    const topTargets = candidates.filter((page) => !pageAncestry(pages, page.id).slice(0, -1).some((ancestor) => candidateIds.has(ancestor.id)));
    const affected = new Set<string>();
    for (const target of topTargets) {
      affected.add(target.id);
      for (const descendantId of descendantPageIds(pages, target.id)) {
        if (!isPurging(pages, descendantId)) affected.add(descendantId);
      }
    }
    return { topTargets, totalCount: affected.size };
  }, [canDeletePage, pages, trashed]);
  const viewCounts: Partial<Record<SidebarView, number>> = {
    files: countTree(tree),
    favorites: favorites.length,
    shared: new Set([...sharedRoots.map((page) => page.id), ...linkedPages.map((page) => page.id)]).size,
    trash: trashed.length,
  };
  /* The link mark says something links to a page from outside where it
     lives — by the one rule, a block's too. */
  const linked = linkedFromOutside(pages);
  const linkedPage = useCallback((page: NotePage) => linked.has(page.id), [linked]);

  const mobile = folded;
  const railed = !mobile && preferences.sidebar_collapsed;
  const rowHeight = mobile ? ROW_HEIGHT_MOBILE : ROW_HEIGHT_DESKTOP;
  const [scrollBucket, setScrollBucket] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(800);

  const { rootImports, importsByParent, extraImportCounts } = useMemo(() => {
    const roots: ImportJobDto[] = [];
    const byParent = new Map<string, ImportJobDto[]>();
    const counts = new Map<string, number>();
    const kbHomeId = activeSpace?.knowledgeBase?.homePageId;
    for (const job of importJobs) {
      if (job.status === "done") continue;
      const inCurrentSpace = inLibrary
        ? job.targetScope === activeSpaceId
        : job.targetScope === "personal" || Boolean(spaces[job.targetScope] && !spaces[job.targetScope].knowledgeBase);
      if (!inCurrentSpace) continue;
      if (job.parentId && job.parentId !== kbHomeId && pages[job.parentId] && !inTrash(pages, job.parentId)) {
        const list = byParent.get(job.parentId) ?? [];
        list.push(job);
        byParent.set(job.parentId, list);
        counts.set(job.parentId, list.length);
      } else {
        roots.push(job);
      }
    }
    return { rootImports: roots, importsByParent: byParent, extraImportCounts: counts };
  }, [activeSpace?.knowledgeBase?.homePageId, activeSpaceId, importJobs, inLibrary, pages, spaces]);

  const treeMetrics = useMemo(() => measureTree(tree, expanded, extraImportCounts), [tree, expanded, extraImportCounts]);
  const shelvedTreeMetrics = useMemo(() => measureTree(shelvedTree, expanded), [shelvedTree, expanded]);
  const activeMultiSelected = useMemo(() => {
    if (!multiSelectedIds.size) return multiSelectedIds;
    const next = new Set<string>();
    for (const id of multiSelectedIds) {
      if (!pages[id] || inTrash(pages, id)) continue;
      if (selectionRegion === "shelved" ? isShelved(pages, id) : !isShelved(pages, id)) next.add(id);
    }
    return next.size === multiSelectedIds.size ? multiSelectedIds : next;
  }, [multiSelectedIds, pages, selectionRegion]);

  const regionVisibleOrder = selectionRegion === "shelved" ? shelvedTreeMetrics.visibleOrder : treeMetrics.visibleOrder;
  const orderedSelectedIds = useMemo(() => {
    if (!activeMultiSelected.size) return [];
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const id of regionVisibleOrder) {
      if (activeMultiSelected.has(id)) {
        ordered.push(id);
        seen.add(id);
      }
    }
    for (const id of activeMultiSelected) {
      if (!seen.has(id)) ordered.push(id);
    }
    return ordered;
  }, [activeMultiSelected, regionVisibleOrder]);
  const selectedSummary = useMemo(
    () => resolveSelectedSubtrees(pages, regionVisibleOrder, activeMultiSelected),
    [activeMultiSelected, pages, regionVisibleOrder],
  );
  const kbHomeId = activeSpace?.knowledgeBase?.homePageId;
  const batchCapabilities = useMemo<BatchCapabilities | null>(() => {
    if (!activeMultiSelected.size && !(mobile && mobileSelectMode)) return null;
    const roots = selectedSummary.roots;
    return {
      selectedCount: activeMultiSelected.size,
      rootCount: roots.length,
      descendantCount: selectedSummary.descendantCount,
      totalAffected: selectedSummary.totalAffected,
      region: selectionRegion,
      movable: partitionBatchRoots(pages, orderedSelectedIds, (id) => canMovePage(id, undefined)),
      convertibleToDb: (() => {
        const part = partitionGroupIntoDatabase(pages, spaces, orderedSelectedIds);
        return { eligible: part.eligible, skipped: part.skipped, eligibleAffected: part.eligibleAffected };
      })(),
      trashable: partitionBatchRoots(pages, orderedSelectedIds, (id) => canTrashPage(id)),
      shelvable: partitionBatchRoots(pages, orderedSelectedIds, (id) => {
        const targetId = selectionRegion === "shelved" ? (shelvedRoot(pages, id)?.id ?? id) : id;
        return canShelvePage(targetId);
      }),
      duplicableCount: normalizeMovedPageIds(pages, orderedSelectedIds.filter((id) => canEdit(id) && id !== kbHomeId)).length,
      allFavorited: roots.length > 0 && roots.every((id) => isFavorite(id)),
    };
  }, [activeMultiSelected.size, canEdit, canMovePage, canShelvePage, canTrashPage, isFavorite, kbHomeId, mobile, mobileSelectMode, orderedSelectedIds, pages, selectedSummary, selectionRegion, spaces]);

  const visibleOrderRef = useRef<readonly string[]>([]);
  visibleOrderRef.current = treeMetrics.visibleOrder;
  const rowIndexRef = useRef<ReadonlyMap<string, number>>(new Map());
  rowIndexRef.current = treeMetrics.rowIndex;
  const activeMultiSelectedRef = useRef<ReadonlySet<string>>(activeMultiSelected);
  activeMultiSelectedRef.current = activeMultiSelected;

  const clearMultiSelection = useCallback((exitMobileSelect = false) => {
    setMultiSelectedIds(new Set());
    setMovePicker(null);
    setBatchMenu(null);
    if (exitMobileSelect) setMobileSelectMode(false);
  }, []);

  useEffect(() => {
    if (!activeMultiSelected.size && selectedPageId) {
      selectionAnchorRef.current = selectedPageId;
    }
  }, [activeMultiSelected.size, selectedPageId]);

  const handleMarqueeChange = useCallback((next: ReadonlySet<string>, anchorId?: string) => {
    setSelectionRegion("active");
    setMultiSelectedIds(next);
    setBatchMenu(null);
    if (anchorId) selectionAnchorRef.current = anchorId;
  }, []);

  const marqueeEnabled = view === "files" && writable && !mobile && !renaming;
  const {
    marquee,
    marqueeStartRef,
    marqueeDraggedRef,
    beginMarquee,
    onMouseDown: onMarqueeMouseDown,
  } = useSidebarMarquee({
    enabled: marqueeEnabled,
    scrollRef,
    visibleOrderRef,
    rowIndexRef,
    rowHeight,
    rootImportCount: rootImports.length,
    currentSelectionRef: activeMultiSelectedRef,
    onSelectionChange: handleMarqueeChange,
  });

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [railed, view]);

  const prevScopeViewRef = useRef(`${activeSpaceId}:${view}`);

  useEffect(() => {
    if (!folded && drawerOpen) setDrawerOpen(false);
  }, [drawerOpen, folded, setDrawerOpen]);

  useEffect(() => {
    if (!mobile || !drawerOpen) return;
    const strip = viewsRef.current;
    if (!strip || strip.scrollWidth <= strip.clientWidth) return;
    const activeTab = strip.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
    activeTab?.scrollIntoView({ block: "nearest", inline: "nearest", container: "nearest" } as ScrollIntoViewOptions);
  }, [mobile, drawerOpen, view, visibleViews.length]);

  useEffect(() => {
    if (!mobile || !drawerOpen) return;
    const strip = viewsRef.current;
    if (!strip) return;
    if (typeof CSS !== "undefined" && CSS.supports("animation-timeline", "scroll()")) return;
    const [first, last] = [strip.firstElementChild, strip.lastElementChild];
    if (!first || !last || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const { target, intersectionRatio } of entries) {
          if (target === first) strip.classList.toggle("more-start", intersectionRatio < 1);
          if (target === last) strip.classList.toggle("more-end", intersectionRatio < 1);
        }
      },
      { root: strip, threshold: 1, rootMargin: "1px" },
    );
    observer.observe(first);
    observer.observe(last);
    return () => {
      observer.disconnect();
      strip.classList.remove("more-start", "more-end");
    };
  }, [mobile, drawerOpen, visibleViews.length]);

  useEffect(() => {
    setNewMenu(null);
    setSortMenu(null);
    setRowMenu(null);
    setBatchMenu(null);
    setCopyPicker(null);
    setMovePicker(null);
    setOpenTabsConfirmIds(null);
    setEmptyTrashConfirm(false);
    setConvertDbTargetId(null);
    setRenaming(null);
    setMultiSelectedIds(new Set());
    setMobileSelectMode(false);
    selectionAnchorRef.current = null;
  }, [activeSpaceId]);

  useEffect(() => {
    if (view !== "files" || !writable || renaming || (mobile && !mobileSelectMode)) {
      setMultiSelectedIds(new Set());
      setMovePicker(null);
      setBatchMenu(null);
    }
  }, [mobile, mobileSelectMode, renaming, view, writable]);

  useEffect(() => {
    if (!mobile || !drawerOpen) {
      setMobileSelectMode(false);
    }
  }, [drawerOpen, mobile]);

  useEffect(() => {
    setMobileSelectMode(false);
  }, [view]);

  const executeBatchTrash = useCallback(() => {
    if (!orderedSelectedIds.length) return;
    const result = archivePages(orderedSelectedIds);
    clearMultiSelection(true);
    if (!result.roots.length) {
      toast("所选页面不可移入回收站", "info");
      return;
    }
    const detail = result.totalAffected > result.roots.length ? `（共 ${result.totalAffected} 个页面）` : "";
    const skipNote = result.skipped > 0 ? `，已跳过 ${result.skipped} 个不可删除项` : "";
    toast(`已将 ${result.roots.length} 个页面${detail}移入回收站${skipNote}`, "success", {
      action: { label: "撤销", onClick: () => { undo(); } },
    });
  }, [archivePages, clearMultiSelection, orderedSelectedIds, toast, undo]);

  const executeBatchShelve = useCallback((shelved: boolean) => {
    if (!orderedSelectedIds.length) return;
    const result = setPagesShelved(orderedSelectedIds, shelved);
    clearMultiSelection(true);
    if (!result.roots.length) {
      toast(shelved ? "所选页面不可归档" : "所选页面不可取消归档", "info");
      return;
    }
    const detail = result.totalAffected > result.roots.length ? `（共 ${result.totalAffected} 个页面）` : "";
    const skipNote = result.skipped > 0 ? `，已跳过 ${result.skipped} 个不可操作项` : "";
    toast(
      shelved
        ? `已归档 ${result.roots.length} 个页面${detail}${skipNote}`
        : `已取消归档 ${result.roots.length} 个页面${detail}${skipNote}`,
      "success",
      { action: { label: "撤销", onClick: () => { undo(); } } },
    );
  }, [clearMultiSelection, orderedSelectedIds, setPagesShelved, toast, undo]);

  const executeBatchDuplicate = useCallback(() => {
    const eligible = normalizeMovedPageIds(pages, orderedSelectedIds.filter((id) => canEdit(id) && id !== kbHomeId));
    clearMultiSelection(true);
    if (!eligible.length) {
      toast("所选页面不可复制", "info");
      return;
    }
    for (const id of eligible) duplicatePage(id);
    const skipped = selectedSummary.roots.length - eligible.length;
    toast(skipped > 0 ? `已复制 ${eligible.length} 个页面，跳过 ${skipped} 个` : `已复制 ${eligible.length} 个页面`, "success");
  }, [canEdit, clearMultiSelection, duplicatePage, kbHomeId, orderedSelectedIds, pages, selectedSummary.roots.length, toast]);

  const executeBatchFavorites = useCallback(() => {
    if (!selectedSummary.roots.length || !batchCapabilities) return;
    const adding = !batchCapabilities.allFavorited;
    setFavorites(selectedSummary.roots, adding);
    clearMultiSelection(true);
    toast(adding ? `已收藏 ${selectedSummary.roots.length} 个页面` : `已将 ${selectedSummary.roots.length} 个页面移出收藏`, "success");
  }, [batchCapabilities, clearMultiSelection, selectedSummary.roots, setFavorites, toast]);

  const afterNavigate = useCallback(() => setDrawerOpen(false), [setDrawerOpen]);

  const executeBatchConvertToDatabase = useCallback(async () => {
    const eligible = batchCapabilities?.convertibleToDb.eligible ?? [];
    if (!eligible.length) {
      toast("仅支持将普通页面转为数据库", "info");
      return;
    }
    const result = await groupPagesIntoDatabase(eligible);
    clearMultiSelection(true);
    afterNavigate();
    if ("refusal" in result) {
      toast(result.refusal, "error");
      return;
    }
    const totalSkipped = (batchCapabilities?.convertibleToDb.skipped.length ?? 0) + result.skipped;
    const skipNote = totalSkipped > 0 ? `，已跳过 ${totalSkipped} 个不可转换项` : "";
    toast(
      `已将 ${result.movedCount} 个页面转为数据库${skipNote}`,
      "success",
      result.atomic ? { action: { label: "撤销", onClick: () => { undo(); } } } : undefined,
    );
  }, [afterNavigate, batchCapabilities, clearMultiSelection, groupPagesIntoDatabase, toast, undo]);

  const orderedSelectedPageIds = useCallback(() => {
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const id of regionVisibleOrder) {
      if (activeMultiSelected.has(id)) {
        ordered.push(id);
        seen.add(id);
      }
    }
    for (const id of activeMultiSelected) {
      if (!seen.has(id)) ordered.push(id);
    }
    return ordered;
  }, [activeMultiSelected, regionVisibleOrder]);

  const openPagesInTabs = useCallback((ids: readonly string[]) => {
    if (!ids.length) return;
    selectImport(null);
    for (const id of ids) openInNewTab(id);
    clearMultiSelection(true);
    afterNavigate();
  }, [afterNavigate, clearMultiSelection, openInNewTab, selectImport]);

  const executeBatchOpenInTabs = useCallback(() => {
    const ids = orderedSelectedPageIds();
    if (!ids.length) return;
    setBatchMenu(null);
    if (ids.length > 10) {
      setOpenTabsConfirmIds(ids);
      return;
    }
    openPagesInTabs(ids);
  }, [openPagesInTabs, orderedSelectedPageIds]);

  const executeBatchCopyTo = useCallback(async (pageIds: readonly string[], targetId: string | null) => {
    if (!pageIds.length) return;
    let copied = 0;
    let lastId: string | null = null;
    let firstError = "";
    for (const id of pageIds) {
      try {
        const nextId = await copyPageTo(id, targetId);
        if (nextId) {
          copied += 1;
          lastId = nextId;
        }
      } catch (reason) {
        if (!firstError && reason instanceof Error) firstError = reason.message;
      }
    }
    if (copied === 0) {
      toast(firstError || "无法拷贝所选页面", "error");
      return;
    }
    if (pageIds.length === 1 && lastId) selectPage(lastId);
    const failed = pageIds.length - copied;
    if (failed > 0) {
      toast(`已拷贝 ${copied} 个页面，${failed} 个失败`, "info");
    } else if (pageIds.length === 1) {
      toast(targetId ? "已拷贝" : "已拷贝到个人空间", "success");
    } else {
      toast(targetId ? `已拷贝 ${copied} 个页面` : `已拷贝 ${copied} 个页面到个人空间`, "success");
    }
  }, [copyPageTo, selectPage, toast]);

  useEffect(() => {
    const modalOrPopoverOpen = Boolean(movePicker || batchMenu || rowMenu || copyPicker || newMenu || sortMenu || emptyTrashConfirm || convertDbTargetId || renaming || openTabsConfirmIds);
    if (modalOrPopoverOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (imeComposing(event)) return;
      if (event.key === "Escape" && (activeMultiSelected.size > 0 || mobileSelectMode)) {
        clearMultiSelection(true);
        return;
      }
      if (view !== "files" || !writable || mobile) return;
      if (isEditableTarget(event.target) || isEditableTarget(globalThis.document.activeElement)) return;

      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "a") {
        if (!asideRef.current?.contains(globalThis.document.activeElement)) return;
        const order = selectionRegion === "shelved" && archivedOpen
          ? shelvedTreeMetrics.visibleOrder
          : treeMetrics.visibleOrder;
        if (!order.length) return;
        event.preventDefault();
        if (selectionRegion !== "shelved") setSelectionRegion("active");
        setMultiSelectedIds(new Set(order));
        selectionAnchorRef.current = order[0];
        return;
      }

      if (activeMultiSelected.size > 0 && (event.key === "Delete" || (event.key === "Backspace" && (event.metaKey || event.ctrlKey)))) {
        event.preventDefault();
        executeBatchTrash();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeMultiSelected.size,
    archivedOpen,
    batchMenu,
    clearMultiSelection,
    copyPicker,
    convertDbTargetId,
    emptyTrashConfirm,
    executeBatchTrash,
    mobile,
    mobileSelectMode,
    movePicker,
    newMenu,
    openTabsConfirmIds,
    renaming,
    rowMenu,
    selectionRegion,
    shelvedTreeMetrics.visibleOrder,
    sortMenu,
    treeMetrics.visibleOrder,
    view,
    writable,
  ]);

  const updateExpanded = useCallback((update: (current: ReadonlySet<string>) => ReadonlySet<string>) => {
    setExpanded((current) => {
      const next = update(current);
      if (next !== current) writeExpanded(next);
      return next;
    });
  }, []);

  const revealedImportsRef = useRef(new Set<string>());
  useEffect(() => {
    const toReveal: string[] = [];
    for (const [parentId, list] of importsByParent) {
      if (!list.some((job) => !revealedImportsRef.current.has(job.id))) continue;
      for (const job of list) revealedImportsRef.current.add(job.id);
      for (const ancestor of pageAncestry(pages, parentId)) toReveal.push(ancestor.id);
    }
    if (!toReveal.length) return;
    updateExpanded((current) => (toReveal.every((id) => current.has(id)) ? current : new Set([...current, ...toReveal])));
  }, [importsByParent, pages, updateExpanded]);

  /* The page being read is always in view in the tree: the pages above it
     open, as Obsidian reveals the active file. */
  useEffect(() => {
    if (!selectedPageId) return;
    const above = pageAncestry(pages, selectedPageId).slice(0, -1).map((page) => page.id);
    if (!above.length) return;
    updateExpanded((current) => (above.every((id) => current.has(id)) ? current : new Set([...current, ...above])));
  }, [pages, selectedPageId, updateExpanded]);

  useLayoutEffect(() => {
    const scopeKey = `${activeSpaceId}:${view}`;
    if (prevScopeViewRef.current !== scopeKey) {
      prevScopeViewRef.current = scopeKey;
      setScrollBucket(0);
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
    }
    if (!selectedPageId) return;
    const key = `${activeSpaceId}:${view}:${selectedPageId}`;
    if (lastScrolledRef.current === key) return;
    if (view === "files") {
      const idx = treeMetrics.rowIndex.get(selectedPageId);
      if (idx === undefined) return;
      lastScrolledRef.current = key;
      const el = scrollRef.current;
      if (!el) return;
      const h = el.clientHeight || viewportHeight;
      const rowTop = idx * rowHeight;
      const rowBottom = rowTop + rowHeight;
      if (rowTop < el.scrollTop || rowBottom > el.scrollTop + h) {
        const target = Math.max(0, Math.round(rowTop - h / 2 + rowHeight / 2));
        el.scrollTop = target;
        const nextBucket = Math.floor(target / (rowHeight * TREE_STEP)) * TREE_STEP;
        setScrollBucket((current) => (current === nextBucket ? current : nextBucket));
      }
      return;
    }
    lastScrolledRef.current = key;
    scrollRef.current?.querySelector(`[data-page-id="${CSS.escape(selectedPageId)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [activeSpaceId, rowHeight, selectedPageId, treeMetrics, view, viewportHeight]);

  /* Dragging the seam writes straight to the DOM variable and only commits the
     preference on release, so a resize never round-trips through the operation
     log frame by frame. The upper bound protects the OTHER pane: a list you
     can drag over the page it exists to open is not a split. */
  const onResizeStart = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const aside = asideRef.current;
    const shell = aside?.closest<HTMLElement>(".app-shell");
    if (!aside || !shell) return;
    const startX = event.clientX;
    const startWidth = aside.getBoundingClientRect().width;
    const ceiling = Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, window.innerWidth - SIDEBAR_RAIL_WIDTH - 280));
    let width = startWidth;
    setResizing(true);
    shell.classList.add("is-resizing");
    const onMove = (move: PointerEvent) => {
      width = Math.min(ceiling, Math.max(SIDEBAR_MIN_WIDTH, startWidth + move.clientX - startX));
      shell.style.setProperty("--sidebar-w", `${width}px`);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      shell.classList.remove("is-resizing");
      setResizing(false);
      setPreference("sidebar_width", Math.round(width));
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }, [setPreference]);

  const menuPage = rowMenu ? pages[rowMenu.pageId] : null;

  const copyPageLink = useCopyPageLink();

  /* "New shared page" means what it says: the page becomes a shared root
     right away (its own space is created), then the dialog invites the
     first member. Before this the page stayed private until someone was
     invited — a "shared" page that no list could see. */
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
    setNewMenu((current) => (current ? null : { anchor: rectOf(button), ...options }));
  };

  const createIn = (parentId: string | null, kind: PageKind) => {
    if (!writable) return;
    if (adminOpen) closeAdmin();
    selectImport(null);
    const id = createPage(parentId, kind, { block: true });
    if (id && view !== "files") setPreference("sidebar_view", "files");
    setNewMenu(null);
    if (parentId) updateExpanded((current) => new Set([...current, parentId]));
    afterNavigate();
  };

  const showList = () => {
    if (folded) setDrawerOpen(!drawerOpen);
    else setPreference("sidebar_collapsed", false);
  };

  /* Cross-space moves are only allowed between spaces the member owns
     (personal <-> their own shared space); pages shared by others stay in
     their own tree, and content transfers across ownership via Copy to. */

  /** Opens a parent page in the list so what was dropped inside can be seen. */
  const revealParent = (parentId: string | null) => {
    if (parentId) updateExpanded((current) => new Set([...current, parentId]));
  };

  const switchToManualSort = () => {
    if (sidebarSort === "manual" || !writable) return;
    void setSidebarSort("manual").catch((reason: unknown) => toast(reason instanceof Error ? reason.message : "无法保存排序，请重试。", "error"));
  };

  /** Translates a row/root drop target into its destination parent, sibling
   *  insertion index, and indicator indent depth. */
  const resolveDropPlacement = (target: TreeTarget, draggedIds: readonly string[], rowDepth = 0) => {
    const libraryHomeId = activeSpace?.knowledgeBase?.homePageId ?? null;
    const draggedSet = new Set(draggedIds);
    if (!target) {
      const targetParentId = libraryHomeId;
      const siblings = targetParentId ? (tree.children.get(targetParentId) ?? []) : tree.roots;
      const rest = draggedSet.size ? siblings.filter((item) => !draggedSet.has(item.id)) : siblings;
      return { targetParentId, siblings, insertIndex: rest.length, indicatorDepth: 0, revealId: targetParentId, explicitOrder: true };
    }
    const targetPage = pages[target.pageId];
    if (!targetPage) return null;
    const targetChildren = tree.children.get(targetPage.id) ?? shelvedTree.children.get(targetPage.id) ?? [];
    const targetCanHold = targetPage.kind === "document" && canEdit(targetPage.id);
    if (target.position === "inside") {
      const rest = draggedSet.size ? targetChildren.filter((item) => !draggedSet.has(item.id)) : targetChildren;
      return { targetParentId: targetPage.id, siblings: targetChildren, insertIndex: rest.length, indicatorDepth: rowDepth, revealId: targetPage.id, explicitOrder: false };
    }
    if (target.position === "after" && expanded.has(targetPage.id) && targetChildren.length > 0 && targetCanHold) {
      return { targetParentId: targetPage.id, siblings: targetChildren, insertIndex: 0, indicatorDepth: rowDepth + 1, revealId: targetPage.id, explicitOrder: true };
    }
    const targetParentId = targetPage.parent_id ?? null;
    const siblings = targetParentId ? (tree.children.get(targetParentId) ?? shelvedTree.children.get(targetParentId) ?? []) : tree.roots;
    const rest = draggedSet.size ? siblings.filter((item) => !draggedSet.has(item.id)) : siblings;
    const index = rest.findIndex((item) => item.id === targetPage.id);
    if (index < 0) return null;
    return {
      targetParentId,
      siblings,
      insertIndex: target.position === "before" ? index : index + 1,
      indicatorDepth: rowDepth,
      revealId: targetParentId,
      explicitOrder: true,
    };
  };

  const orderedSelectionIds = useCallback((selected: ReadonlySet<string>): string[] => {
    if (!selected.size) return [];
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const id of regionVisibleOrder) {
      if (selected.has(id)) {
        ordered.push(id);
        seen.add(id);
      }
    }
    for (const id of selected) {
      if (!seen.has(id)) ordered.push(id);
    }
    return normalizeMovedPageIds(pages, ordered);
  }, [pages, regionVisibleOrder]);

  const moveBlockedMessage = useCallback((pageId: string, targetParentId: string | null): string => {
    const dragged = pages[pageId];
    if (!dragged) return "无法将页面移动到此处";
    const fromSpace = spaceOfPage(pages, pageId);
    const toSpace = targetParentId ? spaceOfPage(pages, targetParentId) : undefined;
    if (dragged.share_space_id) {
      if (spaces[dragged.share_space_id]?.knowledgeBase?.homePageId === pageId) {
        return "团队知识库首页不能移动位置";
      }
      if (spaces[dragged.share_space_id]?.role !== "owner") {
        return "只有所有者可以移动已共享的根页面";
      }
      if (targetParentId && pages[targetParentId]?.kind === "database") {
        return "已共享的根页面不能直接移入数据库";
      }
      if (toSpace !== undefined) {
        return "已共享的根页面只能在个人空间内整理位置，不能移入其他共享空间或知识库";
      }
      return "无法将页面移动到此处";
    }
    if (targetParentId && pages[targetParentId]?.kind === "database" && dragged.kind !== "document") {
      return "只有普通页面可以移入数据库";
    }
    if (toSpace !== undefined && fromSpace !== toSpace && hasSharedDescendant(pages, pageId, toSpace)) {
      return "该页面包含已单独共享的子页面，不能移入其他共享空间";
    }
    if (toSpace && fromSpace !== toSpace && spaces[toSpace]?.role !== "owner") {
      return "不能将页面移入他人共享的空间，请使用「拷贝到…」";
    }
    if (fromSpace && fromSpace !== toSpace && spaces[fromSpace]?.role !== "owner") {
      return "不能将他人共享空间中的页面移出，请使用「拷贝到…」";
    }
    return "无法将页面移动到此处";
  }, [pages, spaces]);

  const clearDrag = () => {
    draggingIdsRef.current = [];
    setDraggingIds(new Set());
    setDropIndicator(null);
    setRootDrop(false);
    setExternalFileDrop(false);
  };

  const isExternalFileDrag = (transfer: DataTransfer): boolean =>
    !transfer.types.includes(PAGE_DRAG) && transfer.types.includes("Files");

  const importMarkdownFiles = useCallback(async (files: File[], parentId: string | null) => {
    if (!writable || !files.length) return;
    const mdFiles = files.filter((file) => isMarkdownFileName(file.name));
    if (!mdFiles.length) {
      toast("侧边栏仅支持拖入 .md 文件导入（其他文件可拖入正文作为附件）", "info");
      return;
    }
    const createdIds: string[] = [];
    let lastTitle = "";
    try {
      for (let i = 0; i < mdFiles.length; i += 1) {
        const file = mdFiles[i];
        const raw = await readBlobText(file, { label: file.name });
        const { title, blockTree } = prepareMarkdownPage(file.name, raw, () => createId("block"));
        const id = createPage(parentId, "document", {
          title,
          blockTree,
          block: Boolean(parentId),
          select: i === mdFiles.length - 1,
        });
        if (id) {
          createdIds.push(id);
          lastTitle = title;
        }
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : "读取 Markdown 文件失败", "error");
      return;
    }
    if (!createdIds.length) {
      toast("当前空间无法创建页面", "info");
      return;
    }
    if (parentId) updateExpanded((current) => new Set([...current, parentId]));
    afterNavigate();
    const skipped = files.length - mdFiles.length;
    if (createdIds.length === 1) {
      toast(skipped > 0 ? `已导入《${lastTitle}》（已忽略 ${skipped} 个非 .md 文件）` : `已导入《${lastTitle}》`, "success");
    } else {
      toast(skipped > 0 ? `已导入 ${createdIds.length} 篇 Markdown 笔记（已忽略 ${skipped} 个非 .md 文件）` : `已导入 ${createdIds.length} 篇 Markdown 笔记`, "success");
    }
  }, [afterNavigate, createPage, toast, updateExpanded, writable]);

  const focusTreeRow = useCallback((pageId: string) => {
    const focusNow = () => {
      scrollRef.current?.querySelector<HTMLButtonElement>(`.tree-row[data-page-id="${CSS.escape(pageId)}"] .tree-row__main`)?.focus();
    };
    const idx = treeMetrics.rowIndex.get(pageId);
    const el = scrollRef.current;
    if (el && idx !== undefined) {
      const h = el.clientHeight || viewportHeight;
      const rowTop = idx * rowHeight;
      const rowBottom = rowTop + rowHeight;
      if (rowTop < el.scrollTop || rowBottom > el.scrollTop + h) {
        const target = Math.max(0, rowTop < el.scrollTop ? rowTop : rowBottom - h);
        el.scrollTop = target;
        const nextBucket = Math.floor(target / (rowHeight * TREE_STEP)) * TREE_STEP;
        setScrollBucket((current) => (current === nextBucket ? current : nextBucket));
        requestAnimationFrame(focusNow);
        return;
      }
    }
    focusNow();
  }, [rowHeight, treeMetrics.rowIndex, viewportHeight]);

  /* The row actions, one object for the list's whole life (see TreeActions),
     each reaching the list as it is now through a ref. */
  const handlers = useRef<TreeActions | null>(null);
  useLayoutEffect(() => {
    handlers.current = {
      select: (pageId, event) => {
        if (marqueeDraggedRef.current) return;
        const rowRegion: "active" | "shelved" = isShelved(pages, pageId) ? "shelved" : "active";
        const order = rowRegion === "shelved" ? shelvedTreeMetrics.visibleOrder : treeMetrics.visibleOrder;
        const indexMap = rowRegion === "shelved" ? shelvedTreeMetrics.rowIndex : treeMetrics.rowIndex;
        const canMultiSelect = view === "files" && writable && (!mobile || mobileSelectMode) && indexMap.has(pageId);
        const currentInRegion = rowRegion === selectionRegion ? activeMultiSelected : new Set<string>();

        if (canMultiSelect && mobile && mobileSelectMode) {
          event?.preventDefault();
          const next = toggleItemSelection(currentInRegion, pageId);
          setSelectionRegion(rowRegion);
          setMultiSelectedIds(next.selection);
          setMovePicker(null);
          setBatchMenu(null);
          selectionAnchorRef.current = next.anchor;
          return;
        }
        if (canMultiSelect && event?.shiftKey) {
          event.preventDefault();
          const baseAnchor = rowRegion === selectionRegion && selectionAnchorRef.current && indexMap.has(selectionAnchorRef.current)
            ? selectionAnchorRef.current
            : rowRegion === "active" && selectedPageId && indexMap.has(selectedPageId)
              ? selectedPageId
              : pageId;
          const next = selectRange(order, baseAnchor, pageId, currentInRegion, Boolean(event.metaKey || event.ctrlKey));
          setSelectionRegion(rowRegion);
          setMultiSelectedIds(next.selection);
          setMovePicker(null);
          setBatchMenu(null);
          selectionAnchorRef.current = next.anchor;
          return;
        }
        if (canMultiSelect && (event?.metaKey || event?.ctrlKey)) {
          event.preventDefault();
          const next = toggleItemSelection(currentInRegion, pageId);
          setSelectionRegion(rowRegion);
          setMultiSelectedIds(next.selection);
          setMovePicker(null);
          setBatchMenu(null);
          selectionAnchorRef.current = next.anchor;
          return;
        }
        if (activeMultiSelected.size) clearMultiSelection();
        setSelectionRegion(rowRegion);
        selectionAnchorRef.current = pageId;
        selectImport(null);
        selectPage(pageId);
        if (view === "memos" || view === "todos") setPreference("sidebar_view", "files");
        afterNavigate();
      },
      openInNewTab: (pageId) => {
        selectImport(null);
        openInNewTab(pageId);
        if (view === "memos" || view === "todos") setPreference("sidebar_view", "files");
        afterNavigate();
      },
      openInRightSplit: (pageId) => {
        selectImport(null);
        openInRightSplit(pageId);
        if (view === "memos" || view === "todos") setPreference("sidebar_view", "files");
        afterNavigate();
      },
      toggle: (id) => updateExpanded((current) => {
        const next = new Set(current);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
      openMenu: (pageId, anchor) => {
        if (view === "files" && writable && activeMultiSelected.size > 0 && activeMultiSelected.has(pageId)) {
          setRowMenu(null);
          setBatchMenu({ anchor, placement: "bottom-start" });
          return;
        }
        if (activeMultiSelected.size) clearMultiSelection();
        setRowMenu({ pageId, anchor });
      },
      rename: (id) => setRenaming(id),
      finishRename: (pageId, name) => {
        const page = pages[pageId];
        if (page && name !== null && name !== page.title) updatePage(pageId, { title: name });
        setRenaming(null);
      },
      createInside: (pageId) => {
        selectImport(null);
        createPage(pageId, "document", { block: true });
        updateExpanded((current) => new Set([...current, pageId]));
        afterNavigate();
      },
      dragStart: (pageId, event) => {
        if (marqueeStartRef.current) {
          event.preventDefault();
          return;
        }
        const batch = activeMultiSelected.has(pageId) && activeMultiSelected.size > 1;
        const movingIds = batch ? orderedSelectionIds(activeMultiSelected) : [pageId];
        const visualDragging = batch ? new Set(activeMultiSelected) : new Set([pageId]);
        if (!batch && activeMultiSelected.size) clearMultiSelection();
        draggingIdsRef.current = movingIds;
        setDraggingIds(visualDragging);
        event.dataTransfer.setData(PAGE_DRAG, movingIds[0]);
        event.dataTransfer.setData(PAGE_DRAG_MULTI, JSON.stringify(movingIds));
        event.dataTransfer.effectAllowed = "move";
        if (movingIds.length > 1 && typeof event.dataTransfer.setDragImage === "function") {
          const ghost = document.createElement("div");
          ghost.className = "sidebar__drag-ghost";
          const badge = document.createElement("span");
          badge.className = "sidebar__drag-ghost-count";
          badge.textContent = String(movingIds.length);
          const label = document.createElement("span");
          label.textContent = `移动 ${movingIds.length} 个页面`;
          ghost.append(badge, label);
          document.body.appendChild(ghost);
          event.dataTransfer.setDragImage(ghost, -12, -12);
          requestAnimationFrame(() => ghost.remove());
        }
      },
      dragEnd: () => clearDrag(),
      dragOver: (target, depth, event) => {
        if (!writable || view !== "files") {
          setDropIndicator(null);
          return;
        }
        if (isExternalFileDrag(event.dataTransfer)) {
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
          setExternalFileDrop(true);
          const targetPage = target ? pages[target.pageId] : null;
          if (target && targetPage && targetPage.kind !== "app" && canEdit(targetPage.id)) {
            setRootDrop(false);
            setDropIndicator((current) => (
              current && current.pageId === target.pageId && current.position === "inside" && current.depth === depth
                ? current
                : { pageId: target.pageId, position: "inside", depth }
            ));
          } else {
            setDropIndicator(null);
            setRootDrop(true);
          }
          return;
        }
        if (!event.dataTransfer.types.includes(PAGE_DRAG)) {
          setDropIndicator(null);
          return;
        }
        setRootDrop(false);
        const activeIds = draggingIdsRef.current;
        if (!target) {
          setDropIndicator(null);
          return;
        }
        const targetPage = pages[target.pageId];
        if (!targetPage || activeIds.some((id) => id === targetPage.id || pageAncestry(pages, targetPage.id).some((ancestor) => ancestor.id === id))) {
          setDropIndicator(null);
          return;
        }
        const placement = resolveDropPlacement(target, activeIds, depth);
        if (!placement) {
          setDropIndicator(null);
          return;
        }
        if (inLibrary && placement.targetParentId === null) {
          setDropIndicator(null);
          return;
        }
        if (
          placement.targetParentId !== null
          && activeIds.some((id) => id === placement.targetParentId || pageAncestry(pages, placement.targetParentId!).some((ancestor) => ancestor.id === id))
        ) {
          setDropIndicator(null);
          return;
        }
        const allAllowed = activeIds.length === 0 || activeIds.every((id) => {
          const activePage = pages[id];
          if (!activePage) return false;
          const sameParent = (activePage.parent_id ?? null) === placement.targetParentId;
          return sameParent ? canOrderPage(id) : canMovePage(id, placement.targetParentId);
        });
        if (target.position === "inside") {
          if (targetPage.kind === "app" || !canEdit(targetPage.id)) {
            setDropIndicator(null);
            return;
          }
          // Allow drop even across unauthorized spaces so onDrop surfaces the clear toast hint.
          event.preventDefault();
          setDropIndicator(allAllowed ? { pageId: target.pageId, position: "inside", depth } : null);
          return;
        }
        if (!allAllowed) {
          setDropIndicator(null);
          return;
        }
        event.preventDefault();
        setDropIndicator((current) => (
          current && current.pageId === target.pageId && current.position === target.position && current.depth === placement.indicatorDepth
            ? current
            : { pageId: target.pageId, position: target.position, depth: placement.indicatorDepth }
        ));
      },
      dragLeave: (pageId) => {
        setDropIndicator((current) => (current?.pageId === pageId ? null : current));
      },
      drop: (target, event) => {
        event.preventDefault();
        if (isExternalFileDrag(event.dataTransfer)) {
          const droppedFiles = [...event.dataTransfer.files];
          clearDrag();
          if (!writable || view !== "files" || !droppedFiles.length) return;
          const targetPage = target ? pages[target.pageId] : null;
          const parentId = targetPage && targetPage.kind !== "app" && canEdit(targetPage.id) ? targetPage.id : null;
          void importMarkdownFiles(droppedFiles, parentId);
          return;
        }
        let rawIds: string[] = [];
        const multiRaw = event.dataTransfer.getData(PAGE_DRAG_MULTI);
        if (multiRaw) {
          try {
            const parsed: unknown = JSON.parse(multiRaw);
            if (Array.isArray(parsed)) rawIds = parsed.filter((id): id is string => typeof id === "string");
          } catch {
            // Fall back to active drag state or single PAGE_DRAG below.
          }
        }
        if (!rawIds.length && draggingIdsRef.current.length) rawIds = [...draggingIdsRef.current];
        if (!rawIds.length) {
          const single = event.dataTransfer.getData(PAGE_DRAG);
          if (single) rawIds = [single];
        }
        clearDrag();
        if (!rawIds.length || !writable || view !== "files") return;
        const movingIds = normalizeMovedPageIds(pages, rawIds);
        if (!movingIds.length) return;
        if (target && movingIds.some((id) => id === target.pageId || pageAncestry(pages, target.pageId).some((ancestor) => ancestor.id === id))) {
          return;
        }
        const placement = resolveDropPlacement(target, movingIds);
        if (!placement) return;
        if (inLibrary && placement.targetParentId === null) return;
        if (
          placement.targetParentId !== null
          && movingIds.some((id) => id === placement.targetParentId || pageAncestry(pages, placement.targetParentId!).some((ancestor) => ancestor.id === id))
        ) {
          return;
        }
        for (const id of movingIds) {
          const dragged = pages[id];
          if (!dragged) return;
          const sameParent = (dragged.parent_id ?? null) === placement.targetParentId;
          if (!sameParent) {
            if (!canMovePage(id, placement.targetParentId)) {
              if (id !== placement.targetParentId) toast(moveBlockedMessage(id, placement.targetParentId), "info");
              return;
            }
          } else if (!canOrderPage(id)) {
            return;
          }
        }
        const draggedPages = movingIds.map((id) => pages[id]);
        const plan = planSidebarBatchReorder(placement.siblings, draggedPages, placement.insertIndex, {
          currentSort: sort,
          now: Date.now(),
          canOrder: canOrderPage,
        });
        const allSameParent = draggedPages.every((page) => (page.parent_id ?? null) === placement.targetParentId);
        if (allSameParent && !plan) return;
        movePages(movingIds, placement.targetParentId, plan ? { sidebarOrders: plan.orders, rewriteOrders: plan.rewrite } : {});
        if (placement.explicitOrder) switchToManualSort();
        revealParent(placement.revealId);
        clearMultiSelection();
        if (
          placement.targetParentId
          && pages[placement.targetParentId]?.kind === "database"
          && draggedPages.some((item) => (item.parent_id ?? null) !== placement.targetParentId)
        ) {
          const targetDb = pages[placement.targetParentId];
          const sameSpaceDrop = draggedPages.every((item) => spaceOfPage(pages, item.id) === spaceOfPage(pages, targetDb.id));
          toast(
            `已将 ${movingIds.length} 个页面移入数据库「${pageName(targetDb) || "Untitled"}」`,
            "success",
            sameSpaceDrop ? { action: { label: "撤销", onClick: () => { undo(); } } } : undefined,
          );
        }
      },
      stepOrder: (pageId, delta) => {
        if (!writable || view !== "files" || !canOrderPage(pageId)) return;
        const page = pages[pageId];
        if (!page) return;
        const parentId = page.parent_id ?? null;
        const siblings = parentId ? (tree.children.get(parentId) ?? []) : tree.roots;
        const currentIndex = siblings.findIndex((item) => item.id === pageId);
        if (currentIndex < 0) return;
        const targetIndex = currentIndex + delta;
        if (targetIndex < 0 || targetIndex >= siblings.length) return;
        const plan = planSidebarReorder(siblings, page, targetIndex, {
          currentSort: sort,
          now: Date.now(),
          canOrder: canOrderPage,
        });
        if (!plan) return;
        movePage(pageId, parentId, { sidebarOrder: plan.sidebar_order, rewriteOrders: plan.rewrite });
        switchToManualSort();
      },
      navigateTree: (pageId, key, shiftKey) => {
        if (view !== "files") return;
        const rowRegion: "active" | "shelved" = isShelved(pages, pageId) ? "shelved" : "active";
        const sourceTree = rowRegion === "shelved" ? shelvedTree : tree;
        const order = rowRegion === "shelved" ? shelvedTreeMetrics.visibleOrder : treeMetrics.visibleOrder;
        if (key === "ArrowUp" || key === "ArrowDown") {
          const delta: -1 | 1 = key === "ArrowUp" ? -1 : 1;
          const extend = shiftKey && writable && !mobile;
          const currentInRegion = rowRegion === selectionRegion ? activeMultiSelected : new Set<string>();
          const anchor = rowRegion === selectionRegion ? selectionAnchorRef.current : pageId;
          const next = stepTreeSelection(order, pageId, anchor, delta, extend, currentInRegion);
          if (!next) return;
          if (extend) {
            setSelectionRegion(rowRegion);
            setMultiSelectedIds(next.selection);
            setMovePicker(null);
            setBatchMenu(null);
            selectionAnchorRef.current = next.anchor;
          }
          focusTreeRow(next.focusId);
          return;
        }
        const children = sourceTree.children.get(pageId) ?? [];
        const isOpen = expanded.has(pageId);
        if (key === "ArrowRight") {
          if (children.length > 0 && !isOpen) {
            updateExpanded((current) => new Set([...current, pageId]));
          } else if (children.length > 0 && isOpen) {
            focusTreeRow(children[0].id);
          }
        } else if (key === "ArrowLeft") {
          if (children.length > 0 && isOpen) {
            updateExpanded((current) => {
              const next = new Set(current);
              next.delete(pageId);
              return next;
            });
          } else {
            const parentId = pages[pageId]?.parent_id;
            if (parentId && order.includes(parentId)) focusTreeRow(parentId);
          }
        }
      },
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

  const winStart = Math.max(0, scrollBucket - TREE_OVERSCAN);
  const winEnd = Math.min(treeMetrics.totalRows, scrollBucket + Math.ceil(viewportHeight / rowHeight) + TREE_STEP + TREE_OVERSCAN);

  const renderList = (items: readonly NotePage[], depth: number, startRow: number): ReactNode => {
    let cursor = startRow;
    let topSkip = 0;
    let bottomSkip = 0;
    const visible: ReactNode[] = [];
    for (const page of items) {
      const size = treeMetrics.counts.get(page.id) ?? 1;
      const end = cursor + size;
      if (end <= winStart) {
        topSkip += size;
      } else if (cursor >= winEnd) {
        bottomSkip += size;
      } else {
        visible.push(branch(page, depth, tree, cursor));
      }
      cursor = end;
    }
    return (
      <>
        {topSkip > 0 ? <div className="tree-spacer" style={{ height: topSkip * rowHeight }} aria-hidden="true" /> : null}
        {visible}
        {bottomSkip > 0 ? <div className="tree-spacer" style={{ height: bottomSkip * rowHeight }} aria-hidden="true" /> : null}
      </>
    );
  };

  const pinnedPageIds = useMemo(() => new Set(pinnedPageIdsInLayout(tabLayout)), [tabLayout]);

  /** A block's row, in the tree or in Favorites. */
  const branch = (page: NotePage, depth: number, source: PageTree, startRow?: number): ReactNode => {
    // A page holds pages — its blocks among them, a block being a page —
    // listed under it; a database, its rows.
    const children = source.children.get(page.id) ?? [];
    const childImports = view === "files" ? (importsByParent.get(page.id) ?? []) : [];
    const open = expanded.has(page.id);
    return (
      <div className="tree-branch" key={page.id}>
        <TreeRow
          page={page}
          depth={depth}
          branch={children.length > 0 || childImports.length > 0}
          open={open}
          selected={!selectedImportId && selectedPageId === page.id}
          pinned={pinnedPageIds.has(page.id)}
          multiSelected={view === "files" && activeMultiSelected.has(page.id)}
          selectMode={view === "files" && mobile && mobileSelectMode}
          renaming={renaming === page.id}
          menuOpen={rowMenu?.pageId === page.id}
          editable={canEdit(page.id)}
          movable={canMovePage(page.id, undefined)}
          reorderable={view === "files" && canOrderPage(page.id)}
          dragging={draggingIds.has(page.id)}
          dropPosition={dropIndicator?.pageId === page.id ? dropIndicator.position : null}
          dropDepth={dropIndicator?.pageId === page.id ? dropIndicator.depth : depth}
          linked={linkedPage(page)}
          chatUnread={chatUnreadByPage.get(page.id) ? { count: chatUnreadByPage.get(page.id)!.unreadCount, mention: chatUnreadByPage.get(page.id)!.mentionCount > 0 } : undefined}
          people={page.share_space_id ? rosters[page.share_space_id]?.members : undefined}
          me={me}
          actions={actions}
        />
        {open && (children.length > 0 || childImports.length > 0) ? (
          <div className="tree-children" style={{ "--tree-depth": depth } as CSSProperties}>
            {childImports.map((job) => (
              <ImportTreeRow
                key={job.id}
                job={job}
                depth={depth + 1}
                selected={selectedImportId === job.id}
                onSelect={() => { selectImport(job.id); afterNavigate(); }}
              />
            ))}
            {startRow !== undefined ? renderList(children, depth + 1, startRow + 1 + childImports.length) : children.map((child) => branch(child, depth + 1, source))}
          </div>
        ) : null}
      </div>
    );
  };

  /** Every deletable page in the trash, gone for good root-by-root. */
  const emptyTrash = useCallback(async () => {
    const { topTargets } = deletableTrash;
    setEmptyTrashConfirm(false);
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

  const accountFoot = (compact: boolean) => (
    <>
      <SpaceSwitcher compact={compact} onSwitch={afterNavigate} />
      <AccountSettingsButton onOpen={beforeAccountSettings} />
    </>
  );

  const flatRow = (page: NotePage) => (
    <div className="tree-branch" key={page.id}>
      <TreeRow
        page={page}
        depth={0}
        branch={false}
        open={false}
        selected={selectedPageId === page.id}
        pinned={pinnedPageIds.has(page.id)}
        multiSelected={false}
        renaming={renaming === page.id}
        menuOpen={rowMenu?.pageId === page.id}
        editable={canEdit(page.id)}
        movable={false}
        reorderable={false}
        dragging={false}
        dropPosition={null}
        dropDepth={0}
        linked={linkedPage(page)}
        chatUnread={chatUnreadByPage.get(page.id) ? { count: chatUnreadByPage.get(page.id)!.unreadCount, mention: chatUnreadByPage.get(page.id)!.mentionCount > 0 } : undefined}
        people={page.share_space_id ? rosters[page.share_space_id]?.members : undefined}
        me={me}
        actions={actions}
      />
    </div>
  );

  const selectSidebarView = (nextView: SidebarView) => {
    if (adminOpen) closeAdmin();
    setPreference("sidebar_view", nextView);
    if (railed) setPreference("sidebar_collapsed", false);
  };

  const apple = isApplePlatform();
  const newShortcut = apple ? "⌘⇧N" : "⌃⇧N";
  const newShortcutTooltip = apple ? "⌘⇧N" : "Ctrl+Shift+N";
  const sectionCount = viewCounts[view];

  const list = (
    <>
      {mobile ? (
        <div className="sidebar__head">
          <div className="sidebar__topbar">
            <button type="button" className="sidebar__search" aria-label="Search" onClick={() => setQuickFindOpen(true)}>
              <Search size={15} aria-hidden="true" />
              <span>搜索或跳转…</span>
            </button>
            <Tooltip label={chatUnreadSummary.totalUnread > 0 ? `未读讨论 · ${chatUnreadSummary.totalUnread}` : "未读讨论"}>
              <button
                type="button"
                className={`icon-btn topbar__chat-btn ${unreadChatAnchor ? "is-active" : ""}`}
                aria-label="未读讨论"
                onClick={(event) => setUnreadChatAnchor(unreadChatAnchor ? null : rectOf(event.currentTarget))}
              >
                <MessagesSquare size={15} aria-hidden="true" />
                {chatUnreadSummary.totalUnread > 0 ? (
                  <span className={`topbar__chat-dot ${chatUnreadSummary.totalMentions > 0 ? "is-mention" : ""}`} aria-hidden="true" />
                ) : null}
              </button>
            </Tooltip>
            <Tooltip label="新建页面或数据库">
              <button
                type="button"
                className={`sidebar__new ${newMenu ? "is-active" : ""}`}
                aria-label="新建"
                disabled={!writable}
                title={!writable ? "当前空间只读" : undefined}
                aria-haspopup="menu"
                aria-expanded={Boolean(newMenu)}
                data-pop-group="sidebar-new"
                onClick={(event) => toggleNewMenu(event.currentTarget)}
              >
                <SquarePen size={15} aria-hidden="true" />
              </button>
            </Tooltip>
          </div>
          <div ref={viewsRef} className="sidebar__views" role="tablist" aria-label="Page list" aria-orientation="horizontal">
            {visibleViews.map((value) => {
              const Icon = VIEW_ICONS[value];
              const count = viewCounts[value];
              return (
                <button
                  key={value}
                  type="button"
                  role="tab"
                  aria-selected={view === value}
                  aria-label={capitalized(value)}
                  tabIndex={view === value ? 0 : -1}
                  className={`sidebar__view ${view === value ? "is-active" : ""}`}
                  onClick={() => selectSidebarView(value)}
                  onKeyDown={(event) => {
                    const index = visibleViews.indexOf(value);
                    if (index < 0) return;
                    const next = event.key === "ArrowRight" ? (index + 1) % visibleViews.length
                      : event.key === "ArrowLeft" ? (index + visibleViews.length - 1) % visibleViews.length
                      : event.key === "Home" ? 0
                      : event.key === "End" ? visibleViews.length - 1
                      : null;
                    if (next === null) return;
                    event.preventDefault();
                    selectSidebarView(visibleViews[next]);
                    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
                  }}
                >
                  <span className={`sidebar__view-icon sidebar__view-icon--${value}`}><Icon size={15} aria-hidden="true" /></span>
                  <span className="sidebar__view-label">{MOBILE_VIEW_LABELS[value]}</span>
                  {value === "shared" && pendingJoinRequests.length > 0 ? (
                    <span className="sidebar__view-badge" aria-label={`${pendingJoinRequests.length} 条加入申请`}>
                      {pendingJoinRequests.length > 99 ? "99+" : pendingJoinRequests.length}
                    </span>
                  ) : count !== undefined && count > 0 ? (
                    <span className="sidebar__view-count" aria-hidden="true">{count}</span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      ) : (
        <>
          <div className="sidebar__head sidebar__head--pane" data-window-drag="true">
            <SpaceSwitcher header placement="bottom-start" onSwitch={afterNavigate} />
            <Tooltip label="Collapse to rail" hint="⌘\">
              <button
                type="button"
                className="icon-btn sidebar__collapse"
                aria-label="Collapse to rail"
                onClick={() => setPreference("sidebar_collapsed", true)}
              >
                <PanelLeft size={15} />
              </button>
            </Tooltip>
          </div>
          <div className={`sidebar__new-split ${!writable ? "is-disabled" : ""}`}>
            <Tooltip label={writable ? "新建笔记" : "当前空间只读"} hint={newShortcutTooltip}>
              <button
                type="button"
                className="sidebar__new-main"
                aria-label="新建笔记"
                disabled={!writable}
                title={!writable ? "当前空间只读" : undefined}
                onClick={() => createIn(null, "document")}
              >
                <Plus size={15} className="sidebar__new-icon" aria-hidden="true" />
                <span className="sidebar__new-label">新建笔记</span>
                <kbd className="sidebar__new-kbd" aria-hidden="true">{newShortcut}</kbd>
              </button>
            </Tooltip>
            <span className="sidebar__new-sep" aria-hidden="true" />
            <Tooltip label={writable ? "更多新建类型" : "当前空间只读"}>
              <button
                type="button"
                className={`sidebar__new-more ${newMenu ? "is-active" : ""}`}
                aria-label="更多新建类型"
                disabled={!writable}
                title={!writable ? "当前空间只读" : undefined}
                aria-haspopup="menu"
                aria-expanded={Boolean(newMenu)}
                data-pop-group="sidebar-new"
                onClick={(event) => toggleNewMenu(event.currentTarget, { includeDocument: false, placement: "bottom-start" })}
              >
                <ChevronDown size={13} aria-hidden="true" />
              </button>
            </Tooltip>
          </div>
        </>
      )}

      {inRemote && activeSpace?.remote ? (
        <div
          className="sidebar__remote-bar"
          role="status"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
            margin: "0 10px 6px",
            padding: "5px 8px",
            borderRadius: 6,
            border: "1px solid var(--border)",
            fontSize: 12,
            color: "var(--ink-secondary)",
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            <Globe size={12} aria-hidden="true" style={{ flexShrink: 0 }} />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
              {remoteMountHostLabel(activeSpace.remote.origin)}
            </span>
            {activeSpace.remote.status === "offline" ? <span style={{ color: "var(--warn, #b45309)" }}>· 离线</span> : null}
            {activeSpace.remote.status === "revoked" ? <span style={{ color: "var(--danger, #b91c1c)" }}>· 已失效</span> : null}
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
            {activeSpace.remote.status === "offline" ? (
              <button
                type="button"
                className="icon-btn"
                title="重试连接远程实例"
                aria-label="重试连接远程实例"
                onClick={() => void retryRemoteMount(activeSpaceId).then(() => { void refreshSpaces(); switchSpace(activeSpaceId); })}
              >
                <RefreshCw size={12} />
              </button>
            ) : null}
            <button
              type="button"
              className="icon-btn"
              title="卸载远程挂载"
              aria-label="卸载远程挂载"
              onClick={() => {
                if (!platform) return;
                void platform.spaces.leave(activeSpaceId).then(() => {
                  switchSpace("personal");
                  return refreshSpaces();
                });
              }}
            >
              <Unplug size={12} />
            </button>
          </span>
        </div>
      ) : null}

      <div className="sidebar__tools" role="toolbar" aria-label={capitalized(view)}>
        <span className="sidebar__section-title">
          <span>{SECTION_LABELS[view]}</span>
          {sectionCount !== undefined ? <span className="sidebar__section-count">{sectionCount}</span> : null}
        </span>
        {view === "trash" ? (
          <span className="sidebar__section-actions">
            {mobile && writable ? (
              <button
                type="button"
                className={`sidebar__mobile-select ${mobileSelectMode ? "is-active" : ""}`}
                disabled={!trashed.length}
                onClick={() => setMobileSelectMode((current) => !current)}
              >
                {mobileSelectMode ? "完成" : "选择"}
              </button>
            ) : null}
            <Tooltip label="Empty trash">
              <button
                type="button"
                className="icon-btn"
                aria-label="Empty trash"
                disabled={!trashed.length || !writable}
                onClick={() => setEmptyTrashConfirm(true)}
              >
                <Trash2 size={13} />
              </button>
            </Tooltip>
          </span>
        ) : null}
        {view === "files" ? (
          <span className={`sidebar__section-actions ${sortMenu || mobileSelectMode ? "is-active" : ""}`}>
            {mobile && writable ? (
              <button
                type="button"
                className={`sidebar__mobile-select ${mobileSelectMode ? "is-active" : ""}`}
                disabled={!treeMetrics.visibleOrder.length && !shelvedTreeMetrics.visibleOrder.length}
                onClick={() => {
                  setMobileSelectMode((current) => {
                    if (current) clearMultiSelection();
                    return !current;
                  });
                }}
              >
                {mobileSelectMode ? "完成" : "选择"}
              </button>
            ) : null}
            <Tooltip label={`排序：${SORT_LABELS[sort]}`}>
              <button
                type="button"
                className={`icon-btn ${sortMenu ? "is-active" : ""}`}
                aria-label="Change sort order"
                aria-haspopup="menu"
                aria-expanded={Boolean(sortMenu)}
                disabled={!writable}
                onClick={(event) => setSortMenu(rectOf(event.currentTarget))}
              >
                <ArrowUpNarrowWide size={13} />
              </button>
            </Tooltip>
            <Tooltip label="收起全部子页面">
              <button type="button" className="icon-btn" aria-label="Collapse all" onClick={() => updateExpanded(() => new Set())}>
                <ChevronsDownUp size={13} />
              </button>
            </Tooltip>
          </span>
        ) : null}
      </div>

      {view === "graph" ? (
        <Suspense fallback={<div className="graph" aria-busy="true" />}>
          <GraphView
            selectedPageId={selectedPageId}
            onOpenPage={(pageId) => { selectPage(pageId); afterNavigate(); }}
            onOpenAsPage={() => { openGraph(); afterNavigate(); }}
          />
        </Suspense>
      ) : (
        <div
          ref={scrollRef}
          className={`sidebar__scroll scroller ${rootDrop ? "is-drop-target" : ""} ${marquee ? "is-marquee" : ""}`}
          role={view === "trash" ? undefined : "tree"}
          aria-label={capitalized(view)}
          onScroll={(event) => {
            if (view !== "files") return;
            const next = Math.floor(event.currentTarget.scrollTop / (rowHeight * TREE_STEP)) * TREE_STEP;
            setScrollBucket((current) => (current === next ? current : next));
          }}
          onPointerDown={beginMarquee}
          onMouseDown={onMarqueeMouseDown}
          onClick={(event) => {
            if (marqueeDraggedRef.current) return;
            if (activeMultiSelected.size && !(event.target as Element | null)?.closest(".tree-row")) {
              clearMultiSelection();
            }
          }}
          onDragOver={(event) => {
            if (!writable || view !== "files") return;
            if (isExternalFileDrag(event.dataTransfer)) {
              event.preventDefault();
              event.dataTransfer.dropEffect = "copy";
              setDropIndicator(null);
              setRootDrop(true);
              setExternalFileDrop(true);
              return;
            }
            if (!event.dataTransfer.types.includes(PAGE_DRAG)) return;
            event.preventDefault();
            setDropIndicator(null);
            setRootDrop(true);
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              setRootDrop(false);
              setExternalFileDrop(false);
              setDropIndicator(null);
            }
          }}
          onDrop={(event) => {
            setRootDrop(false);
            setExternalFileDrop(false);
            if (view === "files") actions.drop(null, event);
          }}
        >
          {externalFileDrop && view === "files" ? (
            <div className="sidebar__md-drop-hint" aria-live="polite">
              <FileUp size={13} aria-hidden="true" />
              <span>松开导入 Markdown 为新笔记</span>
            </div>
          ) : null}
          {marquee ? (
            <div
              className="sidebar__marquee"
              style={{ left: marquee.left, top: marquee.top, width: marquee.width, height: marquee.height }}
              aria-hidden="true"
            />
          ) : null}
          {view === "files" ? (
            <>
              {rootImports.map((job) => (
                <ImportTreeRow
                  key={job.id}
                  job={job}
                  depth={0}
                  selected={selectedImportId === job.id}
                  onSelect={() => { selectImport(job.id); afterNavigate(); }}
                />
              ))}
              {tree.roots.length ? renderList(tree.roots, 0, 0) : !directoryLoading && !rootImports.length ? (
                writable ? <button type="button" className="rail-invite" onClick={() => createIn(null, "document")}>
                  <Plus size={15} />New page
                </button> : !shelvedTree.roots.length ? <div className="sidebar__empty"><p>当前空间没有页面</p></div> : null
              ) : null}
              {shelvedTree.roots.length ? (
                <section className="sidebar__group sidebar__archived" aria-label="已归档">
                  <button
                    type="button"
                    className="sidebar__archived-toggle"
                    aria-expanded={archivedOpen}
                    onClick={() => setArchivedOpen((open) => !open)}
                  >
                    <ChevronRight size={13} className={`sidebar__archived-chevron ${archivedOpen ? "is-open" : ""}`} aria-hidden="true" />
                    <Archive size={13} aria-hidden="true" />
                    <span>已归档</span>
                    <span className="sidebar__archived-count">{shelvedTree.roots.length}</span>
                  </button>
                  {archivedOpen ? (
                    <div className="sidebar__archived-list">
                      {shelvedTree.roots.map((page) => branch(page, 0, shelvedTree))}
                    </div>
                  ) : null}
                </section>
              ) : null}
              {directoryLoading ? <div className="sidebar__empty" aria-busy="true"><p>正在加载目录…</p></div> : null}
            </>
          ) : null}

          {view === "memos" ? <MemoSidebarPane /> : null}
          {view === "todos" ? <TodoSidebarPane /> : null}

          {view === "favorites" ? (
            favorites.length ? favorites.map((favorite) => flatRow(favorite)) : (
              <div className="sidebar__empty">
                <Star size={18} />
                <p>Star a page or a block to keep it here.</p>
              </div>
            )
          ) : null}

          {view === "trash" ? (
            <TrashView
              pages={pages}
              selectMode={mobile && mobileSelectMode}
              onExitSelectMode={() => setMobileSelectMode(false)}
              onOpenPage={(pageId) => {
                selectPage(pageId);
                afterNavigate();
              }}
            />
          ) : null}

          {view === "shared" ? (
            <>
              {pendingJoinRequests.length ? (
                <section className="sidebar__group sidebar__join-requests" aria-label="加入申请">
                  <h3 className="sidebar__group-title">
                    <span>加入申请</span>
                    <span className="sidebar__join-badge">{pendingJoinRequests.length}</span>
                  </h3>
                  <JoinRequestList
                    requests={pendingJoinRequests}
                    variant="sidebar"
                    onResolve={resolveJoinRequest}
                    onOpenPage={(pageId) => {
                      selectPage(pageId);
                      afterNavigate();
                    }}
                    onResolved={(decision, req) => {
                      if (decision === "approve") toast(`已将 ${req.requester.displayName} 加入「${req.pageTitle}」`, "success");
                      else toast(`已拒绝 ${req.requester.displayName} 的申请`, "info");
                    }}
                  />
                </section>
              ) : null}
              {sharedWithMe.length ? (
                <section className="sidebar__group">
                  <h3 className="sidebar__group-title">与我共享</h3>
                  {sharedWithMe.map((page) => branch(page, 0, tree))}
                </section>
              ) : null}
              <section className="sidebar__group">
                <h3 className="sidebar__group-title">
                  <span>我共享的</span>
                  <Tooltip label="新建共享页面">
                    <button type="button" className="icon-btn icon-btn--sm" aria-label="新建共享页面" disabled={!writable} onClick={createShared}>
                      <Plus size={15} />
                    </button>
                  </Tooltip>
                </h3>
                {sharedByMe.length ? sharedByMe.map((page) => branch(page, 0, tree)) : (
                  <button type="button" className="rail-invite" disabled={!writable} onClick={createShared}>
                    <UserPlus size={15} />新建共享页面
                  </button>
                )}
              </section>
              {linkedPages.length ? (
                <section className="sidebar__group">
                  <h3 className="sidebar__group-title">公开链接</h3>
                  {linkedPages.map((page) => flatRow(page))}
                </section>
              ) : null}
            </>
          ) : null}
        </div>
      )}

      {view === "files" && writable && batchCapabilities && (!mobile || mobileSelectMode) ? (
        <BatchSelectionBar
          capabilities={batchCapabilities}
          mobile={mobile}
          allVisibleSelected={
            regionVisibleOrder.length > 0 && regionVisibleOrder.every((id) => activeMultiSelected.has(id))
          }
          moveOpen={Boolean(movePicker?.fromBatch)}
          moreOpen={Boolean(batchMenu)}
          onToggleSelectAll={() => {
            const allSelected = regionVisibleOrder.length > 0 && regionVisibleOrder.every((id) => activeMultiSelected.has(id));
            if (allSelected) {
              setMultiSelectedIds(new Set());
            } else {
              setMultiSelectedIds(new Set(regionVisibleOrder));
              selectionAnchorRef.current = regionVisibleOrder[0] ?? null;
            }
          }}
          onOpenMove={(anchor) => {
            setBatchMenu(null);
            if (batchCapabilities.movable.eligible.length) {
              setMovePicker({ pageIds: batchCapabilities.movable.eligible, anchor, fromBatch: true });
            }
          }}
          onTrash={executeBatchTrash}
          onUnshelve={() => executeBatchShelve(false)}
          onOpenMore={(anchor) => { setMovePicker(null); setBatchMenu({ anchor, placement: "top-end" }); }}
          onClear={() => clearMultiSelection(true)}
        />
      ) : null}

      {mobile ? <footer className="sidebar__foot">{accountFoot(false)}</footer> : null}
    </>
  );

  const menuEditable = menuPage ? canEdit(menuPage.id) : false;
  const menuMovable = menuPage ? canMovePage(menuPage.id, undefined) : false;
  const menuShelvedBy = menuPage ? shelvedRoot(pages, menuPage.id) : null;
  const menuShelveTargetId = menuShelvedBy?.id ?? menuPage?.id ?? "";
  const menuShelvable = Boolean(menuPage && canShelvePage(menuShelveTargetId));
  const menuTrashable = menuPage ? canTrashPage(menuPage.id) : false;
  const menuIsHome = Boolean(menuPage && activeSpace?.knowledgeBase?.homePageId === menuPage.id);
  const menuSpaceId = menuPage ? spaceOfPage(pages, menuPage.id) : undefined;
  const menuInLibrary = Boolean(menuSpaceId && spaces[menuSpaceId]?.knowledgeBase);
  const copyTargets = useWorkspaceState(
    (state) => {
      if (!copyPicker?.pageIds.length) return null;
      const excluded = new Set(copyPicker.pageIds);
      return Object.values(state.pages).filter((candidate) =>
        !excluded.has(candidate.id) && candidate.kind === "document" && !inTrash(state.pages, candidate.id) && canEdit(candidate.id));
    },
    (left, right) => (left && right ? sameItems(left, right) : left === right),
  );
  const moveSelectionIds = useMemo(
    () => (movePicker ? movePicker.pageIds : []),
    [movePicker],
  );
  const moveTargets = useMemo(() => {
    if (!movePicker || !moveSelectionIds.length) return [];
    return Object.values(pages).filter(
      (candidate) =>
        (candidate.kind === "document" || candidate.kind === "database")
        && !inTrash(pages, candidate.id)
        && !isShelved(pages, candidate.id)
        && moveSelectionIds.every((id) => canMovePage(id, candidate.id)),
    );
  }, [canMovePage, movePicker, moveSelectionIds, pages]);
  const topTargetId = activeSpace?.knowledgeBase?.homePageId ?? null;
  const canMoveAllToTop = moveSelectionIds.length > 0 && moveSelectionIds.every((id) => canMovePage(id, topTargetId));

  return (
    <>
      {!mobile ? (
        <nav className={`rail ${railed ? "rail--collapsed" : ""}`} aria-label="HeiNote navigation" data-window-drag="true">
          <div className="rail__group rail__group--verbs">
            {railed || adminOpen ? (
              <Tooltip label={writable ? "新建笔记（右键更多类型）" : "当前空间只读"} hint={newShortcutTooltip} placement="right-start">
                <button
                  type="button"
                  className={`sidebar__new rail__new ${newMenu ? "is-active" : ""}`}
                  aria-label="新建笔记"
                  disabled={!writable}
                  title={!writable ? "当前空间只读" : undefined}
                  aria-haspopup="menu"
                  aria-expanded={Boolean(newMenu)}
                  data-pop-group="sidebar-new"
                  onClick={() => createIn(null, "document")}
                  onContextMenu={(event) => {
                    if (!writable) return;
                    event.preventDefault();
                    toggleNewMenu(event.currentTarget, { includeDocument: true, placement: "right-start" });
                  }}
                >
                  <Plus size={16} aria-hidden="true" />
                </button>
              </Tooltip>
            ) : null}
            <Tooltip label="搜索或跳转…" hint="⌘K" placement="right-start">
              <button
                type="button"
                className="icon-btn rail__btn sidebar__search"
                aria-label="Search"
                onClick={() => {
                  if (adminOpen) closeAdmin();
                  setQuickFindOpen(true);
                }}
              >
                <Search size={16} aria-hidden="true" />
              </button>
            </Tooltip>
            <Tooltip label={chatUnreadSummary.totalUnread > 0 ? `未读讨论 · ${chatUnreadSummary.totalUnread}` : "未读讨论"} placement="right-start">
              <button
                type="button"
                className={`icon-btn rail__btn ${unreadChatAnchor ? "is-active" : ""}`}
                aria-label="未读讨论"
                onClick={(event) => setUnreadChatAnchor(unreadChatAnchor ? null : rectOf(event.currentTarget))}
              >
                <MessagesSquare size={16} aria-hidden="true" />
                {chatUnreadSummary.totalUnread > 0 ? (
                  <span className="rail__badge" aria-hidden="true">
                    {chatUnreadSummary.totalUnread > 9 ? "9+" : chatUnreadSummary.totalUnread}
                  </span>
                ) : null}
              </button>
            </Tooltip>
          </div>

          <div className="rail__group rail__group--views" role="tablist" aria-label="Page list" aria-orientation="vertical">
            {visibleViews.map((value) => {
              const Icon = VIEW_ICONS[value];
              const count = viewCounts[value];
              const joinCount = value === "shared" ? pendingJoinRequests.length : 0;
              const tip = joinCount > 0
                ? `${VIEW_LABELS[value]} · ${joinCount} 条加入申请`
                : (count !== undefined ? `${VIEW_LABELS[value]} · ${count}` : VIEW_LABELS[value]);
              const selectedTab = !adminOpen && view === value;
              return (
                <Tooltip key={value} label={tip} placement="right-start">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={selectedTab}
                    aria-label={capitalized(value)}
                    tabIndex={view === value ? 0 : -1}
                    data-count={count}
                    data-join-count={joinCount || undefined}
                    className={`icon-btn rail__btn rail__tab rail__tab--${value} ${selectedTab ? "is-active" : ""}`}
                    onClick={() => selectSidebarView(value)}
                    onKeyDown={(event) => {
                      const index = visibleViews.indexOf(value);
                      if (index < 0) return;
                      const next = event.key === "ArrowDown" ? (index + 1) % visibleViews.length
                        : event.key === "ArrowUp" ? (index + visibleViews.length - 1) % visibleViews.length
                        : event.key === "Home" ? 0
                        : event.key === "End" ? visibleViews.length - 1
                        : null;
                      if (next === null) return;
                      event.preventDefault();
                      selectSidebarView(visibleViews[next]);
                      event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
                    }}
                  >
                    <span className={`sidebar__view-icon sidebar__view-icon--${value}`}><Icon size={16} aria-hidden="true" /></span>
                    {joinCount > 0 ? <span className="rail__badge" aria-hidden="true">{joinCount > 9 ? "9+" : joinCount}</span> : null}
                  </button>
                </Tooltip>
              );
            })}
          </div>

          <div className="rail__group rail__group--foot">
            {railed && !adminOpen ? (
              <>
                <Tooltip label="Show the list" hint="⌘\" placement="right-start">
                  <button
                    type="button"
                    className="icon-btn rail__btn"
                    aria-label="All pages"
                    onClick={showList}
                  >
                    <PanelLeft size={16} />
                  </button>
                </Tooltip>
                <SpaceSwitcher compact placement="right-start" onSwitch={afterNavigate} />
              </>
            ) : null}
            {isAdmin ? (
              <Tooltip label={adminOpen ? "返回笔记" : "后台管理"} placement="right-start">
                <button
                  type="button"
                  className={`icon-btn rail__btn rail__tab rail__tab--admin ${adminOpen ? "is-active" : ""}`}
                  aria-label="后台管理"
                  aria-pressed={adminOpen}
                  onClick={() => { if (adminOpen) closeAdmin(); else openAdmin(); }}
                >
                  <span className="sidebar__view-icon sidebar__view-icon--admin"><Shield size={16} aria-hidden="true" /></span>
                </button>
              </Tooltip>
            ) : null}
            <AccountSettingsButton onOpen={beforeAccountSettings} />
          </div>
        </nav>
      ) : null}

      {mobile ? (
        <BottomSheet
          open={drawerOpen}
          label="Pages"
          size="tall"
          className="sidebar sidebar--sheet"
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
          onPointerDownCapture={(event) => {
            event.currentTarget.dataset.pointerFocus = "true";
          }}
          onKeyDownCapture={(event) => {
            if (!event.ctrlKey && !event.metaKey && SIDEBAR_FOCUS_RING_KEYS.has(event.key)) {
              delete event.currentTarget.dataset.pointerFocus;
            }
          }}
          onBlurCapture={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              delete event.currentTarget.dataset.pointerFocus;
            }
          }}
        >
          {list}
          <div
            className={`sidebar__resize ${resizing ? "is-dragging" : ""}`}
            role="separator"
            aria-label="Resize the page list"
            aria-orientation="vertical"
            onPointerDown={onResizeStart}
          />
        </aside>
      ) : null}

      <Popover
        open={Boolean(newMenu)}
        anchor={newMenu?.anchor ?? null}
        placement={newMenu?.placement ?? (mobile ? "bottom-start" : "right-start")}
        role="presentation"
        group="sidebar-new"
        mobileSheet={{ title: "新建" }}
        onDismiss={(reason) => {
          setNewMenu(null);
          if (reason === "escape") newTriggerRef.current?.focus({ preventScroll: true });
        }}
      >
        <MenuList label="新建" autoFocus>
          {newMenu?.includeDocument !== false ? (
            <MenuItem icon={<FileText size={16} />} label="页面" hint={mobile ? undefined : newShortcut} disabled={!writable} onSelect={() => createIn(null, "document")} />
          ) : null}
          <MenuItem icon={<Frame size={16} />} label="画布" disabled={!writable} onSelect={() => createIn(null, "canvas")} />
          <MenuItem icon={<Table2 size={16} />} label="数据库" disabled={!writable} onSelect={() => createIn(null, "database")} />
          <MenuItem icon={<AppWindow size={16} />} label="小应用" disabled={!writable} onSelect={() => createIn(null, "app")} />
          <MenuDivider />
          <MenuItem
            icon={<FileUp size={16} />}
            label="导入 Markdown (.md)"
            disabled={!writable}
            onSelect={() => {
              setNewMenu(null);
              mdInputRef.current?.click();
            }}
          />
        </MenuList>
      </Popover>
      <input
        ref={mdInputRef}
        type="file"
        hidden
        multiple
        accept=".md,.markdown,text/markdown"
        onChange={(event) => {
          const picked = event.target.files ? [...event.target.files] : [];
          event.target.value = "";
          if (picked.length) void importMarkdownFiles(picked, null);
        }}
      />

      <Popover open={Boolean(sortMenu)} anchor={sortMenu} placement="bottom-start" label="排序" mobileSheet={{ title: "排序" }} onDismiss={() => setSortMenu(null)}>
        <MenuList label="排序" autoFocus>
          {SORTS.map((sort, index) => (
            <div key={sort}>
              {index === 1 || index === 3 || index === 5 ? <MenuDivider /> : null}
              <MenuItem
                label={SORT_LABELS[sort]}
                selected={sidebarSort === sort}
                disabled={!writable}
                onSelect={() => {
                  setSortMenu(null);
                  if (writable) void setSidebarSort(sort).catch((reason: unknown) => toast(reason instanceof Error ? reason.message : "无法保存排序，请重试。", "error"));
                }}
              />
            </div>
          ))}
        </MenuList>
      </Popover>

      <Popover
        open={Boolean(rowMenu)}
        anchor={rowMenu?.anchor ?? null}
        placement="bottom-start"
        label="页面操作"
        mobileSheet={{ title: menuPage ? pageName(menuPage) || "页面操作" : "页面操作" }}
        onDismiss={() => setRowMenu(null)}
      >
        {menuPage ? (
          <MenuList label="页面操作" autoFocus>
            {!mobile ? (
              <>
                <MenuItem
                  icon={<Plus size={16} />}
                  label="在新标签页打开"
                  onSelect={() => { selectImport(null); openInNewTab(menuPage.id); setRowMenu(null); }}
                />
                <MenuItem
                  icon={<Columns2 size={16} />}
                  label="在右侧分屏打开"
                  onSelect={() => { selectImport(null); openInRightSplit(menuPage.id); setRowMenu(null); }}
                />
                <MenuDivider />
              </>
            ) : null}
            {menuEditable ? (
              <MenuItem icon={<FileText size={16} />} label="重命名" onSelect={() => { setRenaming(menuPage.id); setRowMenu(null); }} />
            ) : null}
            <MenuItem
              icon={<Star size={16} />}
              label={isFavorite(menuPage.id) ? "移出收藏" : "加入收藏"}
              onSelect={() => { toggleFavorite(menuPage.id); setRowMenu(null); }}
            />
            <MenuItem
              icon={<UserPlus size={16} />}
              label={menuInLibrary ? "成员…" : "分享…"}
              onSelect={() => { selectPage(menuPage.id); requestShare(menuPage.id); setRowMenu(null); }}
            />
            <MenuItem icon={<Link size={16} />} label="复制链接" onSelect={() => { copyPageLink(menuPage.id); setRowMenu(null); }} />
            <MenuDivider />
            {menuEditable ? (
              <MenuItem icon={<Copy size={16} />} label="创建副本" disabled={menuIsHome} onSelect={() => { if (!menuIsHome) { duplicatePage(menuPage.id); setRowMenu(null); } }} />
            ) : null}
            {menuMovable ? (
              <MenuItem
                icon={<CornerDownRight size={16} />}
                label="移动到…"
                onSelect={() => {
                  if (rowMenu) setMovePicker({ pageIds: [rowMenu.pageId], anchor: rowMenu.anchor, fromBatch: false });
                  setRowMenu(null);
                }}
              />
            ) : null}
            {/* The only way content leaves a shared space or a knowledge
                base: a copy the server makes at the destination (fresh ids,
                attachments re-stored). */}
            <MenuItem
              icon={<FolderInput size={16} />}
              label="拷贝到…"
              onSelect={() => {
                if (rowMenu) setCopyPicker({ pageIds: [rowMenu.pageId], anchor: rowMenu.anchor });
                setRowMenu(null);
              }}
            />
            {menuEditable && menuPage.kind === "document" && canConvertDocumentToDatabase(pages, spaces, menuPage.id).ok ? (
              <MenuItem
                icon={<Table2 size={16} />}
                label="转为数据库"
                onSelect={() => {
                  const targetId = menuPage.id;
                  setRowMenu(null);
                  void convertDocumentToDatabase(targetId).then((res) => {
                    if ("refusal" in res) {
                      toast(res.refusal, "error");
                      return;
                    }
                    if (selectedPageId !== targetId) selectPage(targetId);
                    toast(
                      res.preservedBodyRowId ? "已转为数据库，原页面正文已保留为首条记录" : "已转为数据库",
                      "success",
                      { action: { label: "撤销", onClick: () => { undo(); } } },
                    );
                  });
                }}
              />
            ) : null}
            {menuEditable && menuPage.kind === "database" && canConvertDatabaseToDocument(pages, spaces, menuPage.id).ok ? (
              <MenuItem
                icon={<FileText size={16} />}
                label="转为普通页面"
                onSelect={() => {
                  const targetId = menuPage.id;
                  setRowMenu(null);
                  setConvertDbTargetId(targetId);
                }}
              />
            ) : null}
            {menuShelvable || menuTrashable ? (
              <>
                <MenuDivider />
                {menuShelvable ? (
                  <MenuItem
                    icon={menuShelvedBy ? <ArchiveRestore size={16} /> : <Archive size={16} />}
                    label={menuShelvedBy ? (menuShelvedBy.id === menuPage.id ? "取消归档" : `取消「${pageName(menuShelvedBy)}」归档`) : "归档"}
                    onSelect={() => {
                      setPageShelved(menuShelveTargetId, !menuShelvedBy);
                      setRowMenu(null);
                      toast(menuShelvedBy ? "已取消归档" : "已归档，默认在搜索中折叠", "success");
                    }}
                  />
                ) : null}
                {menuTrashable ? (
                  <MenuItem
                    icon={<Trash2 size={16} />}
                    label="移入回收站"
                    tone="danger"
                    onSelect={() => { archivePage(menuPage.id); setRowMenu(null); toast("已移入回收站", "success"); }}
                  />
                ) : null}
              </>
            ) : null}
          </MenuList>
        ) : null}
      </Popover>

      <Popover
        open={Boolean(batchMenu && batchCapabilities)}
        anchor={batchMenu?.anchor ?? null}
        placement={batchMenu?.placement ?? "bottom-start"}
        label="批量操作"
        mobileSheet={{ title: batchCapabilities ? `已选 ${batchCapabilities.selectedCount} 项` : "批量操作" }}
        onDismiss={() => setBatchMenu(null)}
      >
        {batchCapabilities ? (
          <BatchActionMenu
            capabilities={batchCapabilities}
            mobile={mobile}
            onOpenInNewTabs={executeBatchOpenInTabs}
            onOpenMove={() => {
              const anchor = batchMenu?.anchor;
              setBatchMenu(null);
              if (anchor && batchCapabilities.movable.eligible.length) {
                setMovePicker({ pageIds: batchCapabilities.movable.eligible, anchor, fromBatch: true });
              }
            }}
            onConvertToDatabase={() => {
              setBatchMenu(null);
              void executeBatchConvertToDatabase();
            }}
            onOpenCopy={() => {
              const anchor = batchMenu?.anchor;
              setBatchMenu(null);
              if (anchor && selectedSummary.roots.length) setCopyPicker({ pageIds: selectedSummary.roots, anchor });
            }}
            onDuplicate={() => { setBatchMenu(null); executeBatchDuplicate(); }}
            onToggleFavorites={() => { setBatchMenu(null); executeBatchFavorites(); }}
            onShelve={() => { setBatchMenu(null); executeBatchShelve(true); }}
            onUnshelve={() => { setBatchMenu(null); executeBatchShelve(false); }}
            onTrash={() => { setBatchMenu(null); executeBatchTrash(); }}
          />
        ) : null}
      </Popover>

      {/* "拷贝到…": choosing a page lands a copy of the selected page(s) and
          their subtrees under it — or at Files' top. */}
      {copyPicker && copyPicker.pageIds.length > 0 ? (
        <MoveToMenu
          anchor={copyPicker.anchor}
          pages={copyTargets ?? []}
          count={copyPicker.pageIds.length}
          label="拷贝到…"
          placeholder={copyPicker.pageIds.length > 1 ? `将 ${copyPicker.pageIds.length} 个页面拷贝到…` : "拷贝到…"}
          onMove={(targetId) => {
            const ids = copyPicker.pageIds;
            setCopyPicker(null);
            clearMultiSelection(true);
            void executeBatchCopyTo(ids, targetId);
          }}
          onMoveToTop={() => {
            const ids = copyPicker.pageIds;
            setCopyPicker(null);
            clearMultiSelection(true);
            void executeBatchCopyTo(ids, null);
          }}
          onClose={() => setCopyPicker(null)}
        />
      ) : null}

      {/* "移动到…": moves the selected page(s) under a target page or back to
          top level. */}
      {movePicker && moveSelectionIds.length > 0 ? (
        <MoveToMenu
          anchor={movePicker.anchor}
          pages={moveTargets}
          count={moveSelectionIds.length}
          label="移动到…"
          placeholder={moveSelectionIds.length > 1 ? `将 ${moveSelectionIds.length} 个页面移动到…` : "移动到…"}
          onMove={(targetId) => {
            const skipped = movePicker.fromBatch ? (batchCapabilities?.movable.skipped.length ?? 0) : 0;
            const targetDb = pages[targetId]?.kind === "database" ? pages[targetId] : null;
            const sameSpaceMove = moveSelectionIds.every((id) => spaceOfPage(pages, id) === spaceOfPage(pages, targetId));
            const fromBatch = Boolean(movePicker.fromBatch);
            setMovePicker(null);
            movePages(moveSelectionIds, targetId);
            revealParent(targetId);
            if (fromBatch) clearMultiSelection(true);
            if (targetDb) {
              const skipText = skipped > 0 ? `，跳过 ${skipped} 个不可移动项` : "";
              toast(
                `已将 ${moveSelectionIds.length} 个页面移入数据库「${pageName(targetDb) || "Untitled"}」${skipText}`,
                "success",
                sameSpaceMove ? { action: { label: "撤销", onClick: () => { undo(); } } } : undefined,
              );
            } else if (skipped > 0) {
              toast(`已移动 ${moveSelectionIds.length} 个页面，跳过 ${skipped} 个不可移动项`, "info");
            }
          }}
          onMoveToTop={canMoveAllToTop ? () => {
            const skipped = movePicker.fromBatch ? (batchCapabilities?.movable.skipped.length ?? 0) : 0;
            const fromBatch = Boolean(movePicker.fromBatch);
            setMovePicker(null);
            movePages(moveSelectionIds, topTargetId);
            revealParent(topTargetId);
            if (fromBatch) clearMultiSelection(true);
            if (skipped > 0) toast(`已移动 ${moveSelectionIds.length} 个页面，跳过 ${skipped} 个不可移动项`, "info");
          } : undefined}
          onClose={() => setMovePicker(null)}
        />
      ) : null}

      <OpenManyTabsConfirm
        open={Boolean(openTabsConfirmIds)}
        count={openTabsConfirmIds?.length ?? 0}
        onCancel={() => setOpenTabsConfirmIds(null)}
        onConfirm={() => {
          const ids = openTabsConfirmIds ?? [];
          setOpenTabsConfirmIds(null);
          openPagesInTabs(ids);
        }}
      />

      <EmptyTrashConfirm
        open={emptyTrashConfirm}
        count={deletableTrash.topTargets.length}
        totalCount={deletableTrash.totalCount}
        onCancel={() => setEmptyTrashConfirm(false)}
        onConfirm={() => void emptyTrash()}
      />

      <ChatUnreadPopover
        open={Boolean(unreadChatAnchor)}
        anchor={unreadChatAnchor}
        summary={chatUnreadSummary}
        onClose={() => setUnreadChatAnchor(null)}
        onSelectPage={(pageId, spaceId, messageId) => {
          const finish = () => {
            if (preferences.sidebar_view === "memos" || preferences.sidebar_view === "todos") {
              setPreference("sidebar_view", "files");
            }
            selectPage(pageId);
            openChat({ pageId, messageId });
            afterNavigate();
          };
          if (pages[pageId] || !spaceId || spaceId === activeSpaceId) {
            finish();
            return;
          }
          void activateSpace(spaceId, { seedPageId: pageId }).then(finish).catch(() => finish());
        }}
      />

      <ConvertDatabaseToPageModal
        database={convertDbTargetId ? (pages[convertDbTargetId] ?? null) : null}
        rowCount={convertDbTargetId ? databaseRows(pages, convertDbTargetId).length : 0}
        onCancel={() => setConvertDbTargetId(null)}
        onConfirm={() => {
          const targetId = convertDbTargetId;
          setConvertDbTargetId(null);
          if (!targetId) return;
          const res = convertDatabaseToDocument(targetId);
          if ("refusal" in res) {
            toast(res.refusal, "error");
            return;
          }
          if (res.rowCount > 0) revealParent(targetId);
          toast(
            res.rowCount > 0 ? `已转为普通页面，保留 ${res.rowCount} 个子页面` : "已转为普通页面",
            "success",
            { action: { label: "撤销", onClick: () => { undo(); } } },
          );
        }}
      />

    </>
  );
}
