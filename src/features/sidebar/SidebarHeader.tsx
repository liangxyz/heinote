import {
  ArrowUpNarrowWide,
  ChevronDown,
  ChevronsDownUp,
  Globe,
  MessagesSquare,
  PanelLeft,
  Plus,
  RefreshCw,
  Search,
  SquarePen,
  Trash2,
  Unplug,
} from "lucide-react";
import type { RefObject } from "react";
import { Tooltip } from "../../components/Tooltip";
import { capitalized } from "../../core/title";
import type { SidebarSort, SidebarView, SpaceSummary } from "../../core/types";
import { rectOf, type AnchorRect, type Placement } from "../../hooks/useAnchoredPosition";
import { remoteMountHostLabel } from "../../platform/remote-mounts";
import { SpaceSwitcher } from "../knowledge/SpaceSwitcher";
import { handleTabListKeyDown, MOBILE_VIEW_LABELS, SECTION_LABELS, VIEW_ICONS } from "./sidebar-constants";
import { SORT_LABELS } from "./tree";

export interface SidebarHeaderProps {
  mobile: boolean;
  writable: boolean;
  inRemote: boolean;
  activeSpace: SpaceSummary | null | undefined;
  view: SidebarView;
  sort: SidebarSort;
  visibleViews: readonly SidebarView[];
  viewCounts: Readonly<Partial<Record<SidebarView, number>>>;
  sectionCount: number | undefined;
  pendingJoinCount: number;
  totalUnread: number;
  totalMentions: number;
  unreadChatOpen: boolean;
  newMenuOpen: boolean;
  sortMenuOpen: boolean;
  newShortcut: string;
  newShortcutTooltip: string;
  mobileSelectMode: boolean;
  hasSelectableFiles: boolean;
  trashedCount: number;
  viewsRef: RefObject<HTMLDivElement | null>;
  onOpenSearch(): void;
  onToggleUnreadChat(anchor: AnchorRect): void;
  onToggleNewMenu(button: HTMLButtonElement, options?: { includeDocument: boolean; placement: Placement }): void;
  onSelectView(view: SidebarView): void;
  onAfterNavigate(): void;
  onCollapseToRail(): void;
  onCreateDocument(): void;
  onRetryRemote(): void;
  onLeaveRemote(): void;
  onToggleMobileSelectMode(clearWhenExiting: boolean): void;
  onOpenEmptyTrash(): void;
  onOpenSortMenu(anchor: AnchorRect): void;
  onCollapseAll(): void;
}

export function SidebarHeader({
  mobile,
  writable,
  inRemote,
  activeSpace,
  view,
  sort,
  visibleViews,
  viewCounts,
  sectionCount,
  pendingJoinCount,
  totalUnread,
  totalMentions,
  unreadChatOpen,
  newMenuOpen,
  sortMenuOpen,
  newShortcut,
  newShortcutTooltip,
  mobileSelectMode,
  hasSelectableFiles,
  trashedCount,
  viewsRef,
  onOpenSearch,
  onToggleUnreadChat,
  onToggleNewMenu,
  onSelectView,
  onAfterNavigate,
  onCollapseToRail,
  onCreateDocument,
  onRetryRemote,
  onLeaveRemote,
  onToggleMobileSelectMode,
  onOpenEmptyTrash,
  onOpenSortMenu,
  onCollapseAll,
}: SidebarHeaderProps) {
  return (
    <>
      {mobile ? (
        <div className="sidebar__head">
          <div className="sidebar__topbar">
            <button type="button" className="sidebar__search" aria-label="Search" onClick={onOpenSearch}>
              <Search size={15} aria-hidden="true" />
              <span>搜索或跳转…</span>
            </button>
            <Tooltip label={totalUnread > 0 ? `未读讨论 · ${totalUnread}` : "未读讨论"}>
              <button
                type="button"
                className={`icon-btn topbar__chat-btn ${unreadChatOpen ? "is-active" : ""}`}
                aria-label="未读讨论"
                onClick={(event) => onToggleUnreadChat(rectOf(event.currentTarget))}
              >
                <MessagesSquare size={15} aria-hidden="true" />
                {totalUnread > 0 ? (
                  <span className={`topbar__chat-dot ${totalMentions > 0 ? "is-mention" : ""}`} aria-hidden="true" />
                ) : null}
              </button>
            </Tooltip>
            <Tooltip label="新建页面或数据库">
              <button
                type="button"
                className={`sidebar__new ${newMenuOpen ? "is-active" : ""}`}
                aria-label="新建"
                disabled={!writable}
                title={!writable ? "当前空间只读" : undefined}
                aria-haspopup="menu"
                aria-expanded={newMenuOpen}
                data-pop-group="sidebar-new"
                onClick={(event) => onToggleNewMenu(event.currentTarget)}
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
                  onClick={() => onSelectView(value)}
                  onKeyDown={(event) => handleTabListKeyDown(event, visibleViews, value, "horizontal", onSelectView)}
                >
                  <span className={`sidebar__view-icon sidebar__view-icon--${value}`}><Icon size={15} aria-hidden="true" /></span>
                  <span className="sidebar__view-label">{MOBILE_VIEW_LABELS[value]}</span>
                  {value === "shared" && pendingJoinCount > 0 ? (
                    <span className="sidebar__view-badge" aria-label={`${pendingJoinCount} 条加入申请`}>
                      {pendingJoinCount > 99 ? "99+" : pendingJoinCount}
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
            <SpaceSwitcher header placement="bottom-start" onSwitch={onAfterNavigate} />
            <Tooltip label="Collapse to rail" hint="⌘\">
              <button
                type="button"
                className="icon-btn sidebar__collapse"
                aria-label="Collapse to rail"
                onClick={onCollapseToRail}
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
                onClick={onCreateDocument}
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
                className={`sidebar__new-more ${newMenuOpen ? "is-active" : ""}`}
                aria-label="更多新建类型"
                disabled={!writable}
                title={!writable ? "当前空间只读" : undefined}
                aria-haspopup="menu"
                aria-expanded={newMenuOpen}
                data-pop-group="sidebar-new"
                onClick={(event) => onToggleNewMenu(event.currentTarget, { includeDocument: false, placement: "bottom-start" })}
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
                onClick={onRetryRemote}
              >
                <RefreshCw size={12} />
              </button>
            ) : null}
            <button
              type="button"
              className="icon-btn"
              title="卸载远程挂载"
              aria-label="卸载远程挂载"
              onClick={onLeaveRemote}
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
                disabled={!trashedCount}
                onClick={() => onToggleMobileSelectMode(false)}
              >
                {mobileSelectMode ? "完成" : "选择"}
              </button>
            ) : null}
            <Tooltip label="Empty trash">
              <button
                type="button"
                className="icon-btn"
                aria-label="Empty trash"
                disabled={!trashedCount || !writable}
                onClick={onOpenEmptyTrash}
              >
                <Trash2 size={13} />
              </button>
            </Tooltip>
          </span>
        ) : null}
        {view === "files" ? (
          <span className={`sidebar__section-actions ${sortMenuOpen || mobileSelectMode ? "is-active" : ""}`}>
            {mobile && writable ? (
              <button
                type="button"
                className={`sidebar__mobile-select ${mobileSelectMode ? "is-active" : ""}`}
                disabled={!hasSelectableFiles}
                onClick={() => onToggleMobileSelectMode(true)}
              >
                {mobileSelectMode ? "完成" : "选择"}
              </button>
            ) : null}
            <Tooltip label={`排序：${SORT_LABELS[sort]}`}>
              <button
                type="button"
                className={`icon-btn ${sortMenuOpen ? "is-active" : ""}`}
                aria-label="Change sort order"
                aria-haspopup="menu"
                aria-expanded={sortMenuOpen}
                disabled={!writable}
                onClick={(event) => onOpenSortMenu(rectOf(event.currentTarget))}
              >
                <ArrowUpNarrowWide size={13} />
              </button>
            </Tooltip>
            <Tooltip label="收起全部子页面">
              <button type="button" className="icon-btn" aria-label="Collapse all" onClick={onCollapseAll}>
                <ChevronsDownUp size={13} />
              </button>
            </Tooltip>
          </span>
        ) : null}
      </div>
    </>
  );
}
