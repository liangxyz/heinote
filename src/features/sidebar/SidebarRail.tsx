import { MessagesSquare, PanelLeft, Plus, Search, Shield } from "lucide-react";
import { Tooltip } from "../../components/Tooltip";
import { capitalized } from "../../core/title";
import type { SidebarView } from "../../core/types";
import { rectOf, type AnchorRect, type Placement } from "../../hooks/useAnchoredPosition";
import { AccountSettingsButton } from "../account/AccountMenu";
import { SpaceSwitcher } from "../knowledge/SpaceSwitcher";
import { handleTabListKeyDown, VIEW_ICONS, VIEW_LABELS } from "./sidebar-constants";

export interface SidebarRailProps {
  railed: boolean;
  adminOpen: boolean;
  writable: boolean;
  newMenuOpen: boolean;
  newShortcutTooltip: string;
  unreadChatOpen: boolean;
  totalUnread: number;
  visibleViews: readonly SidebarView[];
  view: SidebarView;
  viewCounts: Readonly<Partial<Record<SidebarView, number>>>;
  pendingJoinCount: number;
  isAdmin: boolean;
  onCreateDocument(): void;
  onToggleNewMenu(button: HTMLButtonElement, options: { includeDocument: boolean; placement: Placement }): void;
  onOpenSearch(): void;
  onToggleUnreadChat(anchor: AnchorRect): void;
  onSelectView(view: SidebarView): void;
  onShowList(): void;
  onToggleAdmin(): void;
  onAfterNavigate(): void;
  onBeforeAccountSettings(): void;
}

export function SidebarRail({
  railed,
  adminOpen,
  writable,
  newMenuOpen,
  newShortcutTooltip,
  unreadChatOpen,
  totalUnread,
  visibleViews,
  view,
  viewCounts,
  pendingJoinCount,
  isAdmin,
  onCreateDocument,
  onToggleNewMenu,
  onOpenSearch,
  onToggleUnreadChat,
  onSelectView,
  onShowList,
  onToggleAdmin,
  onAfterNavigate,
  onBeforeAccountSettings,
}: SidebarRailProps) {
  return (
    <nav className={`rail ${railed ? "rail--collapsed" : ""}`} aria-label="HeiNote navigation" data-window-drag="true">
      <div className="rail__group rail__group--verbs">
        {railed || adminOpen ? (
          <Tooltip label={writable ? "新建笔记（右键更多类型）" : "当前空间只读"} hint={newShortcutTooltip} placement="right-start">
            <button
              type="button"
              className={`sidebar__new rail__new ${newMenuOpen ? "is-active" : ""}`}
              aria-label="新建笔记"
              disabled={!writable}
              title={!writable ? "当前空间只读" : undefined}
              aria-haspopup="menu"
              aria-expanded={newMenuOpen}
              data-pop-group="sidebar-new"
              onClick={onCreateDocument}
              onContextMenu={(event) => {
                if (!writable) return;
                event.preventDefault();
                onToggleNewMenu(event.currentTarget, { includeDocument: true, placement: "right-start" });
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
            onClick={onOpenSearch}
          >
            <Search size={16} aria-hidden="true" />
          </button>
        </Tooltip>
        <Tooltip label={totalUnread > 0 ? `未读讨论 · ${totalUnread}` : "未读讨论"} placement="right-start">
          <button
            type="button"
            className={`icon-btn rail__btn ${unreadChatOpen ? "is-active" : ""}`}
            aria-label="未读讨论"
            onClick={(event) => onToggleUnreadChat(rectOf(event.currentTarget))}
          >
            <MessagesSquare size={16} aria-hidden="true" />
            {totalUnread > 0 ? (
              <span className="rail__badge" aria-hidden="true">
                {totalUnread > 9 ? "9+" : totalUnread}
              </span>
            ) : null}
          </button>
        </Tooltip>
      </div>

      <div className="rail__group rail__group--views" role="tablist" aria-label="Page list" aria-orientation="vertical">
        {visibleViews.map((value) => {
          const Icon = VIEW_ICONS[value];
          const count = viewCounts[value];
          const joinCount = value === "shared" ? pendingJoinCount : 0;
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
                onClick={() => onSelectView(value)}
                onKeyDown={(event) => handleTabListKeyDown(event, visibleViews, value, "vertical", onSelectView)}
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
                onClick={onShowList}
              >
                <PanelLeft size={16} />
              </button>
            </Tooltip>
            <SpaceSwitcher compact placement="right-start" onSwitch={onAfterNavigate} />
          </>
        ) : null}
        {isAdmin ? (
          <Tooltip label={adminOpen ? "返回笔记" : "后台管理"} placement="right-start">
            <button
              type="button"
              className={`icon-btn rail__btn rail__tab rail__tab--admin ${adminOpen ? "is-active" : ""}`}
              aria-label="后台管理"
              aria-pressed={adminOpen}
              onClick={onToggleAdmin}
            >
              <span className="sidebar__view-icon sidebar__view-icon--admin"><Shield size={16} aria-hidden="true" /></span>
            </button>
          </Tooltip>
        ) : null}
        <AccountSettingsButton onOpen={onBeforeAccountSettings} />
      </div>
    </nav>
  );
}
