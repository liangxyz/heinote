import { Archive, ChevronRight, FileUp, Plus, Star, UserPlus } from "lucide-react";
import {
  lazy,
  Suspense,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Tooltip } from "../../components/Tooltip";
import { capitalized } from "../../core/title";
import type { ChatUnreadItem } from "../../core/page-chat";
import type { NotePage, SidebarView, SpaceMember } from "../../core/types";
import type { ImportJobDto } from "../account/useImports";
import { MemoSidebarPane } from "../memos/MemoSidebarPane";
import { JoinRequestList } from "../share/JoinRequestList";
import type { OwnerJoinRequest } from "../share/useJoinRequests";
import { TodoSidebarPane } from "../todos/TodoSidebarPane";
import { isExternalFileDrag, type DropIndicatorState } from "./sidebar-drag";
import { TrashView } from "./TrashView";
import type { PageTree } from "./tree";
import {
  ImportTreeRow,
  PAGE_DRAG,
  TREE_OVERSCAN,
  TREE_STEP,
  TreeRow,
  type TreeActions,
  type TreeMetrics,
} from "./TreeRow";

/* The graph is loaded the first time it is looked at. */
const GraphView = lazy(() => import("./GraphView").then((module) => ({ default: module.GraphView })));

export interface SidebarTreePaneProps {
  view: SidebarView;
  writable: boolean;
  mobile: boolean;
  mobileSelectMode: boolean;
  directoryLoading: boolean;
  pages: Readonly<Record<string, NotePage>>;
  tree: PageTree;
  shelvedTree: PageTree;
  treeMetrics: TreeMetrics;
  favorites: readonly NotePage[];
  sharedWithMe: readonly NotePage[];
  sharedByMe: readonly NotePage[];
  linkedPages: readonly NotePage[];
  pendingJoinRequests: readonly OwnerJoinRequest[];
  rootImports: readonly ImportJobDto[];
  importsByParent: ReadonlyMap<string, ImportJobDto[]>;
  expanded: ReadonlySet<string>;
  archivedOpen: boolean;
  selectedPageId: string | null;
  selectedImportId: string | null;
  pinnedPageIds: ReadonlySet<string>;
  activeMultiSelected: ReadonlySet<string>;
  renaming: string | null;
  rowMenuPageId: string | null;
  draggingIds: ReadonlySet<string>;
  dropIndicator: DropIndicatorState | null;
  rootDrop: boolean;
  externalFileDrop: boolean;
  marquee: { left: number; top: number; width: number; height: number } | null;
  marqueeDraggedRef: RefObject<boolean>;
  scrollRef: RefObject<HTMLDivElement | null>;
  scrollBucket: number;
  viewportHeight: number;
  rowHeight: number;
  rosters: Readonly<Record<string, { members: SpaceMember[] }>>;
  me: string | undefined;
  chatUnreadByPage: ReadonlyMap<string, ChatUnreadItem>;
  actions: TreeActions;
  canEdit(id: string): boolean;
  canMovePage(id: string, parentId: string | null | undefined): boolean;
  canOrderPage(id: string): boolean;
  linkedPage(page: NotePage): boolean;
  onScrollBucketChange(next: number): void;
  onBeginMarquee(event: ReactPointerEvent<HTMLDivElement>): void;
  onMarqueeMouseDown(event: ReactMouseEvent<HTMLDivElement>): void;
  onClearMultiSelection(): void;
  onSetRootDrop(val: boolean): void;
  onSetExternalFileDrop(val: boolean): void;
  onClearDropIndicator(): void;
  onToggleArchivedOpen(): void;
  onCreateDocument(): void;
  onCreateShared(): void;
  onSelectImport(id: string): void;
  onOpenPage(pageId: string): void;
  onOpenGraphAsPage(): void;
  onExitMobileSelectMode(): void;
  onResolveJoinRequest(requestId: string, decision: "approve" | "reject", role: "editor" | "viewer"): Promise<unknown>;
  toast(message: string, tone?: "info" | "success" | "error"): void;
}

export function SidebarTreePane({
  view,
  writable,
  mobile,
  mobileSelectMode,
  directoryLoading,
  pages,
  tree,
  shelvedTree,
  treeMetrics,
  favorites,
  sharedWithMe,
  sharedByMe,
  linkedPages,
  pendingJoinRequests,
  rootImports,
  importsByParent,
  expanded,
  archivedOpen,
  selectedPageId,
  selectedImportId,
  pinnedPageIds,
  activeMultiSelected,
  renaming,
  rowMenuPageId,
  draggingIds,
  dropIndicator,
  rootDrop,
  externalFileDrop,
  marquee,
  marqueeDraggedRef,
  scrollRef,
  scrollBucket,
  viewportHeight,
  rowHeight,
  rosters,
  me,
  chatUnreadByPage,
  actions,
  canEdit,
  canMovePage,
  canOrderPage,
  linkedPage,
  onScrollBucketChange,
  onBeginMarquee,
  onMarqueeMouseDown,
  onClearMultiSelection,
  onSetRootDrop,
  onSetExternalFileDrop,
  onClearDropIndicator,
  onToggleArchivedOpen,
  onCreateDocument,
  onCreateShared,
  onSelectImport,
  onOpenPage,
  onOpenGraphAsPage,
  onExitMobileSelectMode,
  onResolveJoinRequest,
  toast,
}: SidebarTreePaneProps) {
  if (view === "graph") {
    return (
      <Suspense fallback={<div className="graph" aria-busy="true" />}>
        <GraphView
          selectedPageId={selectedPageId}
          onOpenPage={onOpenPage}
          onOpenAsPage={onOpenGraphAsPage}
        />
      </Suspense>
    );
  }

  const winStart = Math.max(0, scrollBucket - TREE_OVERSCAN);
  const winEnd = Math.min(
    treeMetrics.totalRows,
    scrollBucket + Math.ceil(viewportHeight / rowHeight) + TREE_STEP + TREE_OVERSCAN,
  );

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

  const branch = (page: NotePage, depth: number, source: PageTree, startRow?: number): ReactNode => {
    const children = source.children.get(page.id) ?? [];
    const childImports = view === "files" ? (importsByParent.get(page.id) ?? []) : [];
    const open = expanded.has(page.id);
    const unread = chatUnreadByPage.get(page.id);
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
          menuOpen={rowMenuPageId === page.id}
          editable={canEdit(page.id)}
          movable={canMovePage(page.id, undefined)}
          reorderable={view === "files" && canOrderPage(page.id)}
          dragging={draggingIds.has(page.id)}
          dropPosition={dropIndicator?.pageId === page.id ? dropIndicator.position : null}
          dropDepth={dropIndicator?.pageId === page.id ? dropIndicator.depth : depth}
          linked={linkedPage(page)}
          chatUnread={unread ? { count: unread.unreadCount, mention: unread.mentionCount > 0 } : undefined}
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
                onSelect={() => onSelectImport(job.id)}
              />
            ))}
            {startRow !== undefined
              ? renderList(children, depth + 1, startRow + 1 + childImports.length)
              : children.map((child) => branch(child, depth + 1, source))}
          </div>
        ) : null}
      </div>
    );
  };

  const flatRow = (page: NotePage) => {
    const unread = chatUnreadByPage.get(page.id);
    return (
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
          menuOpen={rowMenuPageId === page.id}
          editable={canEdit(page.id)}
          movable={false}
          reorderable={false}
          dragging={false}
          dropPosition={null}
          dropDepth={0}
          linked={linkedPage(page)}
          chatUnread={unread ? { count: unread.unreadCount, mention: unread.mentionCount > 0 } : undefined}
          people={page.share_space_id ? rosters[page.share_space_id]?.members : undefined}
          me={me}
          actions={actions}
        />
      </div>
    );
  };

  return (
    <div
      ref={scrollRef}
      className={`sidebar__scroll scroller ${rootDrop ? "is-drop-target" : ""} ${marquee ? "is-marquee" : ""}`}
      role={view === "trash" ? undefined : "tree"}
      aria-label={capitalized(view)}
      onScroll={(event) => {
        if (view !== "files") return;
        const next = Math.floor(event.currentTarget.scrollTop / (rowHeight * TREE_STEP)) * TREE_STEP;
        onScrollBucketChange(next);
      }}
      onPointerDown={onBeginMarquee}
      onMouseDown={onMarqueeMouseDown}
      onClick={(event) => {
        if (marqueeDraggedRef.current) return;
        if (activeMultiSelected.size && !(event.target as Element | null)?.closest(".tree-row")) {
          onClearMultiSelection();
        }
      }}
      onDragOver={(event) => {
        if (!writable || view !== "files") return;
        if (isExternalFileDrag(event.dataTransfer)) {
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
          onClearDropIndicator();
          onSetRootDrop(true);
          onSetExternalFileDrop(true);
          return;
        }
        if (!event.dataTransfer.types.includes(PAGE_DRAG)) return;
        event.preventDefault();
        onClearDropIndicator();
        onSetRootDrop(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          onSetRootDrop(false);
          onSetExternalFileDrop(false);
          onClearDropIndicator();
        }
      }}
      onDrop={(event) => {
        onSetRootDrop(false);
        onSetExternalFileDrop(false);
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
              onSelect={() => onSelectImport(job.id)}
            />
          ))}
          {tree.roots.length ? renderList(tree.roots, 0, 0) : !directoryLoading && !rootImports.length ? (
            writable ? (
              <button type="button" className="rail-invite" onClick={onCreateDocument}>
                <Plus size={15} />New page
              </button>
            ) : !shelvedTree.roots.length ? (
              <div className="sidebar__empty"><p>当前空间没有页面</p></div>
            ) : null
          ) : null}
          {shelvedTree.roots.length ? (
            <section className="sidebar__group sidebar__archived" aria-label="已归档">
              <button
                type="button"
                className="sidebar__archived-toggle"
                aria-expanded={archivedOpen}
                onClick={onToggleArchivedOpen}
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
          onExitSelectMode={onExitMobileSelectMode}
          onOpenPage={onOpenPage}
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
                onResolve={onResolveJoinRequest}
                onOpenPage={onOpenPage}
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
                <button type="button" className="icon-btn icon-btn--sm" aria-label="新建共享页面" disabled={!writable} onClick={onCreateShared}>
                  <Plus size={15} />
                </button>
              </Tooltip>
            </h3>
            {sharedByMe.length ? sharedByMe.map((page) => branch(page, 0, tree)) : (
              <button type="button" className="rail-invite" disabled={!writable} onClick={onCreateShared}>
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
  );
}
