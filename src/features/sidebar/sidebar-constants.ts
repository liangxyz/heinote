import { Files, ListTodo, Star, Trash2, Users, Waypoints, Zap } from "lucide-react";
import { SIDEBAR_SORTS } from "../../../schema";
import type { SidebarSort, SidebarView } from "../../core/types";

export const VIEW_ICONS: Record<SidebarView, typeof Files> = {
  files: Files,
  memos: Zap,
  todos: ListTodo,
  favorites: Star,
  shared: Users,
  graph: Waypoints,
  trash: Trash2,
};

/* One word for every way a page leaves the member's private space:
   member-shared trees and public read-only links. "空间" stays with
   knowledge bases — the only real space the member navigates between. */
export const VIEW_LABELS: Record<SidebarView, string> = {
  files: "全部页面",
  memos: "闪念",
  todos: "待办",
  favorites: "收藏夹",
  shared: "已分享",
  graph: "关系图谱",
  trash: "回收站",
};

export const MOBILE_VIEW_LABELS: Record<SidebarView, string> = {
  files: "全部",
  memos: "闪念",
  todos: "待办",
  favorites: "收藏",
  shared: "已分享",
  graph: "图谱",
  trash: "回收站",
};

export const SECTION_LABELS: Record<SidebarView, string> = {
  files: "笔记",
  memos: "闪念",
  todos: "待办",
  favorites: "星标置顶",
  shared: "已分享",
  graph: "知识拓扑",
  trash: "回收站",
};

export const SORTS: readonly SidebarSort[] = SIDEBAR_SORTS;

export const SIDEBAR_FOCUS_RING_KEYS = new Set([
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

export function handleTabListKeyDown(
  event: { key: string; preventDefault(): void; currentTarget: HTMLButtonElement },
  visibleViews: readonly SidebarView[],
  currentView: SidebarView,
  orientation: "horizontal" | "vertical",
  onSelectView: (view: SidebarView) => void,
): void {
  const index = visibleViews.indexOf(currentView);
  if (index < 0) return;
  const nextKey = orientation === "horizontal" ? "ArrowRight" : "ArrowDown";
  const prevKey = orientation === "horizontal" ? "ArrowLeft" : "ArrowUp";
  const next = event.key === nextKey ? (index + 1) % visibleViews.length
    : event.key === prevKey ? (index + visibleViews.length - 1) % visibleViews.length
    : event.key === "Home" ? 0
    : event.key === "End" ? visibleViews.length - 1
    : null;
  if (next === null) return;
  event.preventDefault();
  onSelectView(visibleViews[next]);
  event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
}
