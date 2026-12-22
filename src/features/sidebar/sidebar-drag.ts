import type { DragEvent, MouseEvent as ReactMouseEvent, MutableRefObject } from "react";
import { EMPTY_TREE, pageName } from "../../core/block-tree";
import { captureDropPayload, entriesFromFileList, type CapturedDrop, type DroppedFileEntry } from "../../core/browser-drop";
import { readBlobBytes } from "../../core/file-read";
import { planFolderImport, prepareImportedFilePage } from "../../core/folder-import";
import { createId } from "../../core/ids";
import {
  hasSharedDescendant,
  isShelved,
  normalizeMovedPageIds,
  pageAncestry,
  spaceOfPage,
} from "../../core/page-tree";
import type { BlockTree, NotePage, PageKind, SidebarSort, SidebarView, SourceFileMeta, SpaceSummary } from "../../core/types";
import { packEntriesToZipBlob, uploadImportArchive } from "../account/import-upload";
import { selectRange, stepTreeSelection, toggleItemSelection } from "./selection";
import { planSidebarBatchReorder, planSidebarReorder, type PageTree } from "./tree";
import { PAGE_DRAG, PAGE_DRAG_MULTI, type TreeDropPosition, type TreeTarget } from "./TreeRow";

export interface DropIndicatorState {
  pageId: string;
  position: TreeDropPosition;
  depth: number;
}

export interface DropPlacement {
  targetParentId: string | null;
  siblings: readonly NotePage[];
  insertIndex: number;
  indicatorDepth: number;
  revealId: string | null;
  explicitOrder: boolean;
}

export function isExternalFileDrag(transfer: DataTransfer): boolean {
  return !transfer.types.includes(PAGE_DRAG) && transfer.types.includes("Files");
}

export function orderSelectionIds(
  selected: ReadonlySet<string>,
  regionVisibleOrder: readonly string[],
  pages: Readonly<Record<string, NotePage>>,
): string[] {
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
}

export function moveBlockedMessage(
  pages: Readonly<Record<string, NotePage>>,
  spaces: Readonly<Record<string, SpaceSummary>>,
  pageId: string,
  targetParentId: string | null,
): string {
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
}

export function resolveDropPlacement(params: {
  target: TreeTarget;
  draggedIds: readonly string[];
  rowDepth?: number;
  pages: Readonly<Record<string, NotePage>>;
  tree: PageTree;
  shelvedTree: PageTree;
  expanded: ReadonlySet<string>;
  libraryHomeId: string | null;
  canEdit(id: string): boolean;
}): DropPlacement | null {
  const { target, draggedIds, rowDepth = 0, pages, tree, shelvedTree, expanded, libraryHomeId, canEdit } = params;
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
}

const FAST_IMPORT_MAX_FILES = 25;
const FAST_IMPORT_MAX_BYTES = 5 * 1024 * 1024;
const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

function comparePathSegments(a: string, b: string): number {
  const segA = a.split("/");
  const segB = b.split("/");
  const len = Math.min(segA.length, segB.length);
  for (let i = 0; i < len; i += 1) {
    const diff = collator.compare(segA[i], segB[i]);
    if (diff !== 0) return diff;
  }
  return segA.length - segB.length;
}

export async function importLocalEntriesAction(params: {
  entries: DroppedFileEntry[];
  parentId: string | null;
  activeSpaceId?: string;
  inRemote?: boolean;
  writable: boolean;
  createPage(parentId: string | null, kind: PageKind, opts: { title: string; blockTree: BlockTree; sourceFile?: SourceFileMeta; block: boolean; select: boolean }): string | null;
  revealParent(parentId: string | null): void;
  refreshImports?(): Promise<void>;
  afterNavigate(): void;
  toast(message: string, tone?: "info" | "success" | "error"): void;
}): Promise<void> {
  const { entries, parentId, activeSpaceId, inRemote, writable, createPage, revealParent, refreshImports, afterNavigate, toast } = params;
  if (!writable || !entries.length) return;

  const plan = planFolderImport(entries.map((entry) => ({ path: entry.path, size: entry.file.size })));
  const initialSkipped = plan.skippedBinaryCount + plan.skippedTooLarge.length;
  if (!plan.entries.length) {
    if (initialSkipped > 0) {
      toast(`未找到可导入的文本或笔记文件（已跳过 ${initialSkipped} 个非文本或超大文件；图片与附件可拖入正文）`, "info");
    } else {
      toast("文件夹中没有可导入的笔记或文本文件", "info");
    }
    return;
  }

  const fileByPath = new Map(entries.map((entry) => [entry.path, entry.file]));
  const totalBytes = plan.entries.reduce((sum, item) => sum + item.size, 0);

  // Large batch / large folder → pack filtered files & hand off to server async import pipeline.
  if (!inRemote && (plan.entries.length > FAST_IMPORT_MAX_FILES || totalBytes > FAST_IMPORT_MAX_BYTES)) {
    const title = plan.hasSingleRoot ? plan.rootName : `本地导入（${plan.entries.length} 个文件）`;
    toast(`正在打包「${title}」（${plan.entries.length} 个文件）并后台导入…`, "info");
    try {
      const toPack = plan.entries
        .map((item) => ({ name: item.originalPath, file: fileByPath.get(item.originalPath)! }))
        .filter((item) => Boolean(item.file));
      const zipBlob = await packEntriesToZipBlob(toPack, { source: "folder" });
      await uploadImportArchive({
        source: "folder",
        payload: zipBlob,
        title,
        ...(parentId ? { parentId } : {}),
        ...(!parentId && activeSpaceId ? { spaceId: activeSpaceId } : {}),
        ...(plan.hasSingleRoot ? { keepRootFolder: true } : {}),
        onSessionCreated: () => { void refreshImports?.(); },
      });
      await refreshImports?.();
      revealParent(parentId);
      const skipHint = initialSkipped > 0 ? `（已跳过 ${initialSkipped} 个非文本文件）` : "";
      toast(`「${title}」已开始后台导入${skipHint}`, "success");
    } catch (error) {
      toast(error instanceof Error ? error.message : "上传文件夹导入失败", "error");
    }
    return;
  }

  // Small batch / small folder → instant client-side import preserving exact folder hierarchy.
  const sorted = [...plan.entries].sort((a, b) => comparePathSegments(a.originalPath, b.originalPath));
  const folderIds = new Map<string, string>();
  const ensureFolder = (dir: string): string | null => {
    if (!dir) return parentId;
    const known = folderIds.get(dir);
    if (known) return known;
    const slash = dir.lastIndexOf("/");
    const parentDir = slash > 0 ? dir.slice(0, slash) : "";
    const holder = ensureFolder(parentDir);
    const id = createPage(holder, "document", {
      title: slash >= 0 ? dir.slice(slash + 1) : dir,
      blockTree: EMPTY_TREE,
      block: Boolean(holder),
      select: false,
    });
    if (!id) return null;
    folderIds.set(dir, id);
    return id;
  };

  const createdIds: string[] = [];
  let lastTitle = "";
  let skipped = initialSkipped;
  try {
    for (let i = 0; i < sorted.length; i += 1) {
      const item = sorted[i];
      const file = fileByPath.get(item.originalPath);
      if (!file) continue;
      const bytes = await readBlobBytes(file, { label: item.originalPath });
      const prepared = prepareImportedFilePage(item.originalPath, bytes, () => createId("block"));
      if (!prepared) {
        skipped += 1;
        continue;
      }
      const slash = item.originalPath.lastIndexOf("/");
      const dir = slash > 0 ? item.originalPath.slice(0, slash) : "";
      const holder = ensureFolder(dir);
      const id = createPage(holder, "document", {
        title: prepared.title,
        blockTree: prepared.blockTree,
        ...(prepared.sourceFile ? { sourceFile: prepared.sourceFile } : {}),
        block: Boolean(holder),
        select: i === sorted.length - 1,
      });
      if (id) {
        createdIds.push(id);
        lastTitle = prepared.title;
      }
    }
  } catch (error) {
    toast(error instanceof Error ? error.message : "读取导入文件失败", "error");
    return;
  }

  if (!createdIds.length) {
    toast(
      skipped > 0
        ? `未找到可导入的文本或笔记文件（已跳过 ${skipped} 个非文本文件；图片与附件可拖入正文）`
        : "当前空间无法创建页面",
      "info",
    );
    return;
  }
  revealParent(parentId);
  afterNavigate();
  const folderHint = folderIds.size > 0 ? `（含 ${folderIds.size} 个目录）` : "";
  const skipHint = skipped > 0 ? `，已跳过 ${skipped} 个非文本文件` : "";
  if (createdIds.length === 1 && folderIds.size === 0) {
    toast(`已导入《${lastTitle}》${skipHint}`, "success");
  } else {
    toast(`已导入 ${createdIds.length} 篇笔记${folderHint}${skipHint}`, "success");
  }
}

export async function importMarkdownFilesAction(params: {
  files: File[];
  parentId: string | null;
  activeSpaceId?: string;
  inRemote?: boolean;
  writable: boolean;
  createPage(parentId: string | null, kind: PageKind, opts: { title: string; blockTree: BlockTree; sourceFile?: SourceFileMeta; block: boolean; select: boolean }): string | null;
  revealParent(parentId: string | null): void;
  refreshImports?(): Promise<void>;
  afterNavigate(): void;
  toast(message: string, tone?: "info" | "success" | "error"): void;
}): Promise<void> {
  return importLocalEntriesAction({
    ...params,
    entries: entriesFromFileList(params.files),
  });
}

export function performDragStart(params: {
  pageId: string;
  event: DragEvent;
  marqueeStartRef: MutableRefObject<unknown>;
  activeMultiSelected: ReadonlySet<string>;
  regionVisibleOrder: readonly string[];
  pages: Readonly<Record<string, NotePage>>;
  draggingIdsRef: MutableRefObject<string[]>;
  setDraggingIds(ids: ReadonlySet<string>): void;
  clearMultiSelection(): void;
}): void {
  const { pageId, event, marqueeStartRef, activeMultiSelected, regionVisibleOrder, pages, draggingIdsRef, setDraggingIds, clearMultiSelection } = params;
  if (marqueeStartRef.current) {
    event.preventDefault();
    return;
  }
  const batch = activeMultiSelected.has(pageId) && activeMultiSelected.size > 1;
  const movingIds = batch ? orderSelectionIds(activeMultiSelected, regionVisibleOrder, pages) : [pageId];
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
}

export function performDragOver(params: {
  target: TreeTarget;
  depth: number;
  event: DragEvent;
  writable: boolean;
  view: SidebarView;
  inLibrary: boolean;
  libraryHomeId: string | null;
  pages: Readonly<Record<string, NotePage>>;
  tree: PageTree;
  shelvedTree: PageTree;
  expanded: ReadonlySet<string>;
  activeIds: readonly string[];
  canEdit(id: string): boolean;
  canOrderPage(id: string): boolean;
  canMovePage(id: string, targetParentId: string | null | undefined): boolean;
  setExternalFileDrop(val: boolean): void;
  setRootDrop(val: boolean): void;
  setDropIndicator(updater: DropIndicatorState | null | ((cur: DropIndicatorState | null) => DropIndicatorState | null)): void;
}): void {
  const { target, depth, event, writable, view, inLibrary, libraryHomeId, pages, tree, shelvedTree, expanded, activeIds, canEdit, canOrderPage, canMovePage, setExternalFileDrop, setRootDrop, setDropIndicator } = params;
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
      setDropIndicator((cur) => (cur && cur.pageId === target.pageId && cur.position === "inside" && cur.depth === depth ? cur : { pageId: target.pageId, position: "inside", depth }));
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
  if (!target) {
    setDropIndicator(null);
    return;
  }
  const targetPage = pages[target.pageId];
  if (!targetPage || activeIds.some((id) => id === targetPage.id || pageAncestry(pages, targetPage.id).some((ancestor) => ancestor.id === id))) {
    setDropIndicator(null);
    return;
  }
  const placement = resolveDropPlacement({ target, draggedIds: activeIds, rowDepth: depth, pages, tree, shelvedTree, expanded, libraryHomeId, canEdit });
  if (!placement || (inLibrary && placement.targetParentId === null)) {
    setDropIndicator(null);
    return;
  }
  if (placement.targetParentId !== null && activeIds.some((id) => id === placement.targetParentId || pageAncestry(pages, placement.targetParentId!).some((ancestor) => ancestor.id === id))) {
    setDropIndicator(null);
    return;
  }
  const allAllowed = activeIds.every((id) => {
    const activePage = pages[id];
    if (!activePage) return false;
    return (activePage.parent_id ?? null) === placement.targetParentId ? canOrderPage(id) : canMovePage(id, placement.targetParentId);
  });
  if (target.position === "inside") {
    if (targetPage.kind === "app" || !canEdit(targetPage.id)) {
      setDropIndicator(null);
      return;
    }
    event.preventDefault();
    setDropIndicator(allAllowed ? { pageId: target.pageId, position: "inside", depth } : null);
    return;
  }
  if (!allAllowed) {
    setDropIndicator(null);
    return;
  }
  event.preventDefault();
  setDropIndicator((cur) => (cur && cur.pageId === target.pageId && cur.position === target.position && cur.depth === placement.indicatorDepth ? cur : { pageId: target.pageId, position: target.position, depth: placement.indicatorDepth }));
}

function readDraggedPageIds(event: DragEvent, activeIds: readonly string[]): string[] {
  const multiRaw = event.dataTransfer.getData(PAGE_DRAG_MULTI);
  if (multiRaw) {
    try {
      const parsed: unknown = JSON.parse(multiRaw);
      if (Array.isArray(parsed)) {
        const ids = parsed.filter((id): id is string => typeof id === "string");
        if (ids.length) return ids;
      }
    } catch {
      // Fall back to active drag state or single PAGE_DRAG below.
    }
  }
  if (activeIds.length) return [...activeIds];
  const single = event.dataTransfer.getData(PAGE_DRAG);
  return single ? [single] : [];
}

export function performDrop(params: {
  target: TreeTarget;
  event: DragEvent;
  writable: boolean;
  view: SidebarView;
  sort: SidebarSort;
  inLibrary: boolean;
  libraryHomeId: string | null;
  pages: Readonly<Record<string, NotePage>>;
  spaces: Readonly<Record<string, SpaceSummary>>;
  tree: PageTree;
  shelvedTree: PageTree;
  expanded: ReadonlySet<string>;
  draggingIds: readonly string[];
  canEdit(id: string): boolean;
  canOrderPage(id: string): boolean;
  canMovePage(id: string, targetParentId: string | null | undefined): boolean;
  clearDrag(): void;
  importDroppedPayload(captured: CapturedDrop, parentId: string | null): Promise<void>;
  movePages(ids: readonly string[], parentId: string | null, opts?: { sidebarOrders?: Readonly<Record<string, number>>; rewriteOrders?: Readonly<Record<string, number>> }): void;
  switchToManualSort(): void;
  revealParent(parentId: string | null): void;
  clearMultiSelection(): void;
  undo(): void;
  toast(message: string, tone?: "info" | "success" | "error", opts?: { action?: { label: string; onClick(): void } }): void;
}): void {
  const { target, event, writable, view, sort, inLibrary, libraryHomeId, pages, spaces, tree, shelvedTree, expanded, draggingIds, canEdit, canOrderPage, canMovePage, clearDrag, importDroppedPayload, movePages, switchToManualSort, revealParent, clearMultiSelection, undo, toast } = params;
  event.preventDefault();
  if (isExternalFileDrag(event.dataTransfer)) {
    const captured = captureDropPayload(event.dataTransfer);
    clearDrag();
    if (!writable || view !== "files" || (!captured.entries.length && !captured.fallbackFiles.length)) return;
    const targetPage = target ? pages[target.pageId] : null;
    const parentId = targetPage && targetPage.kind !== "app" && canEdit(targetPage.id) ? targetPage.id : null;
    void importDroppedPayload(captured, parentId);
    return;
  }
  const rawIds = readDraggedPageIds(event, draggingIds);
  clearDrag();
  if (!rawIds.length || !writable || view !== "files") return;
  const movingIds = normalizeMovedPageIds(pages, rawIds);
  if (!movingIds.length) return;
  if (target && movingIds.some((id) => id === target.pageId || pageAncestry(pages, target.pageId).some((ancestor) => ancestor.id === id))) return;
  const placement = resolveDropPlacement({ target, draggedIds: movingIds, pages, tree, shelvedTree, expanded, libraryHomeId, canEdit });
  if (!placement || (inLibrary && placement.targetParentId === null)) return;
  if (placement.targetParentId !== null && movingIds.some((id) => id === placement.targetParentId || pageAncestry(pages, placement.targetParentId!).some((ancestor) => ancestor.id === id))) return;
  for (const id of movingIds) {
    const dragged = pages[id];
    if (!dragged) return;
    const sameParent = (dragged.parent_id ?? null) === placement.targetParentId;
    if (!sameParent) {
      if (!canMovePage(id, placement.targetParentId)) {
        if (id !== placement.targetParentId) toast(moveBlockedMessage(pages, spaces, id, placement.targetParentId), "info");
        return;
      }
    } else if (!canOrderPage(id)) {
      return;
    }
  }
  const draggedPages = movingIds.map((id) => pages[id]);
  const plan = planSidebarBatchReorder(placement.siblings, draggedPages, placement.insertIndex, { currentSort: sort, now: Date.now(), canOrder: canOrderPage });
  const allSameParent = draggedPages.every((page) => (page.parent_id ?? null) === placement.targetParentId);
  if (allSameParent && !plan) return;
  movePages(movingIds, placement.targetParentId, plan ? { sidebarOrders: plan.orders, rewriteOrders: plan.rewrite } : {});
  if (placement.explicitOrder) switchToManualSort();
  revealParent(placement.revealId);
  clearMultiSelection();
  if (placement.targetParentId && pages[placement.targetParentId]?.kind === "database" && draggedPages.some((item) => (item.parent_id ?? null) !== placement.targetParentId)) {
    const targetDb = pages[placement.targetParentId];
    const sameSpaceDrop = draggedPages.every((item) => spaceOfPage(pages, item.id) === spaceOfPage(pages, targetDb.id));
    toast(
      `已将 ${movingIds.length} 个页面移入数据库「${pageName(targetDb) || "Untitled"}」`,
      "success",
      sameSpaceDrop ? { action: { label: "撤销", onClick: () => { undo(); } } } : undefined,
    );
  }
}

export function performSelectRow(params: {
  pageId: string;
  event?: ReactMouseEvent;
  marqueeDragged: boolean;
  pages: Readonly<Record<string, NotePage>>;
  treeVisibleOrder: readonly string[];
  treeRowIndex: ReadonlyMap<string, number>;
  shelvedVisibleOrder: readonly string[];
  shelvedRowIndex: ReadonlyMap<string, number>;
  view: SidebarView;
  writable: boolean;
  mobile: boolean;
  mobileSelectMode: boolean;
  selectionRegion: "active" | "shelved";
  activeMultiSelected: ReadonlySet<string>;
  selectedPageId: string | null;
  selectionAnchorRef: MutableRefObject<string | null>;
  setSelectionRegion(region: "active" | "shelved"): void;
  setMultiSelectedIds(ids: ReadonlySet<string>): void;
  closeMenus(): void;
  clearMultiSelection(): void;
  selectImport(id: string | null): void;
  selectPage(id: string): void;
  switchToFilesView(): void;
  afterNavigate(): void;
}): void {
  const { pageId, event, marqueeDragged, pages, treeVisibleOrder, treeRowIndex, shelvedVisibleOrder, shelvedRowIndex, view, writable, mobile, mobileSelectMode, selectionRegion, activeMultiSelected, selectedPageId, selectionAnchorRef, setSelectionRegion, setMultiSelectedIds, closeMenus, clearMultiSelection, selectImport, selectPage, switchToFilesView, afterNavigate } = params;
  if (marqueeDragged) return;
  const rowRegion: "active" | "shelved" = isShelved(pages, pageId) ? "shelved" : "active";
  const order = rowRegion === "shelved" ? shelvedVisibleOrder : treeVisibleOrder;
  const indexMap = rowRegion === "shelved" ? shelvedRowIndex : treeRowIndex;
  const canMultiSelect = view === "files" && writable && (!mobile || mobileSelectMode) && indexMap.has(pageId);
  const currentInRegion = rowRegion === selectionRegion ? activeMultiSelected : new Set<string>();

  if (canMultiSelect && mobile && mobileSelectMode) {
    event?.preventDefault();
    const next = toggleItemSelection(currentInRegion, pageId);
    setSelectionRegion(rowRegion);
    setMultiSelectedIds(next.selection);
    closeMenus();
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
    closeMenus();
    selectionAnchorRef.current = next.anchor;
    return;
  }
  if (canMultiSelect && (event?.metaKey || event?.ctrlKey)) {
    event.preventDefault();
    const next = toggleItemSelection(currentInRegion, pageId);
    setSelectionRegion(rowRegion);
    setMultiSelectedIds(next.selection);
    closeMenus();
    selectionAnchorRef.current = next.anchor;
    return;
  }
  if (activeMultiSelected.size) clearMultiSelection();
  setSelectionRegion(rowRegion);
  selectionAnchorRef.current = pageId;
  selectImport(null);
  selectPage(pageId);
  if (view === "memos" || view === "todos") switchToFilesView();
  afterNavigate();
}

export function performStepOrder(params: {
  pageId: string;
  delta: -1 | 1;
  writable: boolean;
  view: SidebarView;
  sort: SidebarSort;
  pages: Readonly<Record<string, NotePage>>;
  tree: PageTree;
  canOrderPage(id: string): boolean;
  movePage(id: string, parentId: string | null, opts: { sidebarOrder: number; rewriteOrders?: Readonly<Record<string, number>> }): void;
  switchToManualSort(): void;
}): void {
  const { pageId, delta, writable, view, sort, pages, tree, canOrderPage, movePage, switchToManualSort } = params;
  if (!writable || view !== "files" || !canOrderPage(pageId)) return;
  const page = pages[pageId];
  if (!page) return;
  const parentId = page.parent_id ?? null;
  const siblings = parentId ? (tree.children.get(parentId) ?? []) : tree.roots;
  const currentIndex = siblings.findIndex((item) => item.id === pageId);
  if (currentIndex < 0) return;
  const targetIndex = currentIndex + delta;
  if (targetIndex < 0 || targetIndex >= siblings.length) return;
  const plan = planSidebarReorder(siblings, page, targetIndex, { currentSort: sort, now: Date.now(), canOrder: canOrderPage });
  if (!plan) return;
  movePage(pageId, parentId, { sidebarOrder: plan.sidebar_order, rewriteOrders: plan.rewrite });
  switchToManualSort();
}

export function performNavigateTree(params: {
  pageId: string;
  key: "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight";
  shiftKey: boolean;
  view: SidebarView;
  writable: boolean;
  mobile: boolean;
  pages: Readonly<Record<string, NotePage>>;
  tree: PageTree;
  shelvedTree: PageTree;
  treeVisibleOrder: readonly string[];
  shelvedVisibleOrder: readonly string[];
  expanded: ReadonlySet<string>;
  selectionRegion: "active" | "shelved";
  activeMultiSelected: ReadonlySet<string>;
  selectionAnchorRef: MutableRefObject<string | null>;
  setSelectionRegion(region: "active" | "shelved"): void;
  setMultiSelectedIds(ids: ReadonlySet<string>): void;
  closeMenus(): void;
  updateExpanded(updater: (cur: ReadonlySet<string>) => ReadonlySet<string>): void;
  focusTreeRow(pageId: string): void;
}): void {
  const { pageId, key, shiftKey, view, writable, mobile, pages, tree, shelvedTree, treeVisibleOrder, shelvedVisibleOrder, expanded, selectionRegion, activeMultiSelected, selectionAnchorRef, setSelectionRegion, setMultiSelectedIds, closeMenus, updateExpanded, focusTreeRow } = params;
  if (view !== "files") return;
  const rowRegion: "active" | "shelved" = isShelved(pages, pageId) ? "shelved" : "active";
  const sourceTree = rowRegion === "shelved" ? shelvedTree : tree;
  const order = rowRegion === "shelved" ? shelvedVisibleOrder : treeVisibleOrder;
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
      closeMenus();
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
}
