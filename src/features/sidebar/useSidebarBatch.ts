import { useCallback, useEffect, type MutableRefObject, type RefObject } from "react";
import { imeComposing } from "../../core/keyboard";
import { normalizeMovedPageIds } from "../../core/page-tree";
import type { NotePage, SidebarView } from "../../core/types";
import type { BatchCapabilities } from "./BatchSelectionBar";
import { isEditableTarget } from "./selection";

export interface BatchToastFn {
  (message: string, tone?: "info" | "success" | "error", opts?: { action?: { label: string; onClick(): void } }): void;
}

export function useSidebarBatchShortcuts(params: {
  disabled: boolean;
  view: SidebarView;
  writable: boolean;
  mobile: boolean;
  mobileSelectMode: boolean;
  activeMultiSelectedSize: number;
  selectionRegion: "active" | "shelved";
  archivedOpen: boolean;
  treeVisibleOrder: readonly string[];
  shelvedVisibleOrder: readonly string[];
  asideRef: RefObject<HTMLElement | null>;
  selectionAnchorRef: MutableRefObject<string | null>;
  setSelectionRegion(region: "active" | "shelved"): void;
  setMultiSelectedIds(ids: ReadonlySet<string>): void;
  clearMultiSelection(exitMobileSelect?: boolean): void;
  executeBatchTrash(): void;
}) {
  const { disabled, view, writable, mobile, mobileSelectMode, activeMultiSelectedSize, selectionRegion, archivedOpen, treeVisibleOrder, shelvedVisibleOrder, asideRef, selectionAnchorRef, setSelectionRegion, setMultiSelectedIds, clearMultiSelection, executeBatchTrash } = params;
  useEffect(() => {
    if (disabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (imeComposing(event)) return;
      if (event.key === "Escape" && (activeMultiSelectedSize > 0 || mobileSelectMode)) {
        clearMultiSelection(true);
        return;
      }
      if (view !== "files" || !writable || mobile) return;
      if (isEditableTarget(event.target) || isEditableTarget(globalThis.document.activeElement)) return;
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "a") {
        if (!asideRef.current?.contains(globalThis.document.activeElement)) return;
        const order = selectionRegion === "shelved" && archivedOpen ? shelvedVisibleOrder : treeVisibleOrder;
        if (!order.length) return;
        event.preventDefault();
        if (selectionRegion !== "shelved") setSelectionRegion("active");
        setMultiSelectedIds(new Set(order));
        selectionAnchorRef.current = order[0];
        return;
      }
      if (activeMultiSelectedSize > 0 && (event.key === "Delete" || (event.key === "Backspace" && (event.metaKey || event.ctrlKey)))) {
        event.preventDefault();
        executeBatchTrash();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeMultiSelectedSize, archivedOpen, asideRef, clearMultiSelection, disabled, executeBatchTrash, mobile, mobileSelectMode, selectionAnchorRef, selectionRegion, setMultiSelectedIds, setSelectionRegion, shelvedVisibleOrder, treeVisibleOrder, view, writable]);
}

export async function runBatchCopyTo(params: {
  pageIds: readonly string[];
  targetId: string | null;
  copyPageTo(id: string, targetId: string | null): Promise<string | null>;
  selectPage(id: string): void;
  clearMultiSelection(exitMobileSelect?: boolean): void;
  toast: BatchToastFn;
}): Promise<void> {
  const { pageIds, targetId, copyPageTo, selectPage, clearMultiSelection, toast } = params;
  if (!pageIds.length) return;
  clearMultiSelection(true);
  let copied = 0;
  let lastId: string | null = null;
  let firstError = "";
  for (const id of pageIds) {
    try {
      const nextId = await copyPageTo(id, targetId);
      if (nextId) { copied += 1; lastId = nextId; }
    } catch (reason) {
      if (!firstError && reason instanceof Error) firstError = reason.message;
    }
  }
  if (copied === 0) { toast(firstError || "无法拷贝所选页面", "error"); return; }
  if (pageIds.length === 1 && lastId) selectPage(lastId);
  const failed = pageIds.length - copied;
  if (failed > 0) toast(`已拷贝 ${copied} 个页面，${failed} 个失败`, "info");
  else if (pageIds.length === 1) toast(targetId ? "已拷贝" : "已拷贝到个人空间", "success");
  else toast(targetId ? `已拷贝 ${copied} 个页面` : `已拷贝 ${copied} 个页面到个人空间`, "success");
}

export interface SidebarBatchActionsOptions {
  pages: Readonly<Record<string, NotePage>>;
  kbHomeId: string | undefined;
  orderedSelectedIds: readonly string[];
  selectedRoots: readonly string[];
  batchCapabilities: BatchCapabilities | null;
  canEdit(id: string): boolean;
  archivePages(ids: readonly string[]): { roots: string[]; totalAffected: number; skipped: number };
  setPagesShelved(ids: readonly string[], shelved: boolean): { roots: string[]; totalAffected: number; skipped: number };
  duplicatePage(id: string): void;
  setFavorites(ids: readonly string[], favorite: boolean): void;
  groupPagesIntoDatabase(ids: readonly string[]): Promise<{ movedCount: number; skipped: number; atomic?: boolean } | { refusal: string }>;
  openInNewTab(id: string): void;
  selectImport(id: string | null): void;
  copyPageTo(id: string, targetId: string | null): Promise<string | null>;
  selectPage(id: string): void;
  clearMultiSelection(exitMobileSelect?: boolean): void;
  dismissMenu(): void;
  openTabsConfirm(ids: string[]): void;
  afterNavigate(): void;
  undo(): void;
  toast: BatchToastFn;
}

export function useSidebarBatchActions(params: SidebarBatchActionsOptions) {
  const { pages, kbHomeId, orderedSelectedIds, selectedRoots, batchCapabilities, canEdit, archivePages, setPagesShelved, duplicatePage, setFavorites, groupPagesIntoDatabase, openInNewTab, selectImport, copyPageTo, selectPage, clearMultiSelection, dismissMenu, openTabsConfirm, afterNavigate, undo, toast } = params;

  const executeBatchTrash = useCallback(() => {
    if (!orderedSelectedIds.length) return;
    const result = archivePages(orderedSelectedIds);
    clearMultiSelection(true);
    if (!result.roots.length) { toast("所选页面不可移入回收站", "info"); return; }
    const detail = result.totalAffected > result.roots.length ? `（共 ${result.totalAffected} 个页面）` : "";
    const skipNote = result.skipped > 0 ? `，已跳过 ${result.skipped} 个不可删除项` : "";
    toast(`已将 ${result.roots.length} 个页面${detail}移入回收站${skipNote}`, "success", { action: { label: "撤销", onClick: () => { undo(); } } });
  }, [archivePages, clearMultiSelection, orderedSelectedIds, toast, undo]);

  const executeBatchShelve = useCallback((shelved: boolean) => {
    if (!orderedSelectedIds.length) return;
    const result = setPagesShelved(orderedSelectedIds, shelved);
    clearMultiSelection(true);
    if (!result.roots.length) { toast(shelved ? "所选页面不可归档" : "所选页面不可取消归档", "info"); return; }
    const detail = result.totalAffected > result.roots.length ? `（共 ${result.totalAffected} 个页面）` : "";
    const skipNote = result.skipped > 0 ? `，已跳过 ${result.skipped} 个不可操作项` : "";
    toast(shelved ? `已归档 ${result.roots.length} 个页面${detail}${skipNote}` : `已取消归档 ${result.roots.length} 个页面${detail}${skipNote}`, "success", { action: { label: "撤销", onClick: () => { undo(); } } });
  }, [clearMultiSelection, orderedSelectedIds, setPagesShelved, toast, undo]);

  const executeBatchDuplicate = useCallback(() => {
    const eligible = normalizeMovedPageIds(pages, orderedSelectedIds.filter((id) => canEdit(id) && id !== kbHomeId));
    clearMultiSelection(true);
    if (!eligible.length) { toast("所选页面不可复制", "info"); return; }
    for (const id of eligible) duplicatePage(id);
    const skipped = selectedRoots.length - eligible.length;
    toast(skipped > 0 ? `已复制 ${eligible.length} 个页面，跳过 ${skipped} 个` : `已复制 ${eligible.length} 个页面`, "success");
  }, [canEdit, clearMultiSelection, duplicatePage, kbHomeId, orderedSelectedIds, pages, selectedRoots.length, toast]);

  const executeBatchFavorites = useCallback(() => {
    if (!selectedRoots.length || !batchCapabilities) return;
    const adding = !batchCapabilities.allFavorited;
    setFavorites(selectedRoots, adding);
    clearMultiSelection(true);
    toast(adding ? `已收藏 ${selectedRoots.length} 个页面` : `已将 ${selectedRoots.length} 个页面移出收藏`, "success");
  }, [batchCapabilities, clearMultiSelection, selectedRoots, setFavorites, toast]);

  const executeBatchConvertToDatabase = useCallback(async () => {
    const eligible = batchCapabilities?.convertibleToDb.eligible ?? [];
    if (!eligible.length) { toast("仅支持将普通页面转为数据库", "info"); return; }
    const result = await groupPagesIntoDatabase(eligible);
    clearMultiSelection(true);
    afterNavigate();
    if ("refusal" in result) { toast(result.refusal, "error"); return; }
    const totalSkipped = (batchCapabilities?.convertibleToDb.skipped.length ?? 0) + result.skipped;
    const skipNote = totalSkipped > 0 ? `，已跳过 ${totalSkipped} 个不可转换项` : "";
    toast(`已将 ${result.movedCount} 个页面转为数据库${skipNote}`, "success", result.atomic ? { action: { label: "撤销", onClick: () => { undo(); } } } : undefined);
  }, [afterNavigate, batchCapabilities, clearMultiSelection, groupPagesIntoDatabase, toast, undo]);

  const openPagesInTabs = useCallback((ids: readonly string[]) => {
    if (!ids.length) return;
    selectImport(null);
    for (const id of ids) openInNewTab(id);
    clearMultiSelection(true);
    afterNavigate();
  }, [afterNavigate, clearMultiSelection, openInNewTab, selectImport]);

  const executeBatchOpenInTabs = useCallback(() => {
    if (!orderedSelectedIds.length) return;
    dismissMenu();
    if (orderedSelectedIds.length > 10) { openTabsConfirm([...orderedSelectedIds]); return; }
    openPagesInTabs(orderedSelectedIds);
  }, [dismissMenu, openPagesInTabs, openTabsConfirm, orderedSelectedIds]);

  const executeBatchCopyTo = useCallback(
    (pageIds: readonly string[], targetId: string | null) =>
      runBatchCopyTo({ pageIds, targetId, copyPageTo, selectPage, clearMultiSelection, toast }),
    [clearMultiSelection, copyPageTo, selectPage, toast],
  );

  return {
    executeBatchTrash,
    executeBatchShelve,
    executeBatchDuplicate,
    executeBatchFavorites,
    executeBatchConvertToDatabase,
    openPagesInTabs,
    executeBatchOpenInTabs,
    executeBatchCopyTo,
  };
}
