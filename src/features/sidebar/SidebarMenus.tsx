import {
  AppWindow,
  Archive,
  ArchiveRestore,
  Columns2,
  Copy,
  CornerDownRight,
  FileText,
  FileUp,
  FolderInput,
  Frame,
  Link,
  Presentation,
  Type,
  Plus,
  Star,
  Table2,
  Trash2,
  UserPlus,
} from "lucide-react";
import { useMemo, type RefObject } from "react";
import { sameItems, useWorkspaceState } from "../../app/workspace-store";
import { MenuDivider, MenuItem, MenuList } from "../../components/Menu";
import { Popover } from "../../components/Popover";
import { pageName } from "../../core/block-tree";
import {
  canConvertDatabaseToDocument,
  canConvertDocumentToDatabase,
  inTrash,
  isShelved,
  shelvedRoot,
  spaceOfPage,
} from "../../core/page-tree";
import type { NotePage, PageKind, SidebarSort, SpaceSummary } from "../../core/types";
import type { AnchorRect, Placement } from "../../hooks/useAnchoredPosition";
import { ChatUnreadPopover } from "../chat/ChatUnreadPopover";
import type { ChatUnreadSummary } from "../../core/page-chat";
import { ConvertDatabaseToPageModal } from "../database/ConvertDatabaseModal";
import { databaseRows } from "../database/database-model";
import { MoveToMenu } from "../editor/MoveToMenu";
import { BatchActionMenu, OpenManyTabsConfirm, type BatchCapabilities } from "./BatchSelectionBar";
import { SORTS } from "./sidebar-constants";
import { EmptyTrashConfirm } from "./TrashView";
import { SORT_LABELS } from "./tree";

export type SidebarMenuOverlay =
  | { kind: "row"; pageId: string; anchor: AnchorRect }
  | { kind: "batch"; anchor: AnchorRect; placement?: Placement }
  | { kind: "copy"; pageIds: string[]; anchor: AnchorRect }
  | { kind: "move"; pageIds: string[]; anchor: AnchorRect; fromBatch?: boolean }
  | { kind: "new"; anchor: AnchorRect; includeDocument: boolean; placement: Placement }
  | { kind: "sort"; anchor: AnchorRect }
  | { kind: "unreadChat"; anchor: AnchorRect };

export type SidebarConfirmDialog =
  | { kind: "emptyTrash" }
  | { kind: "openTabs"; ids: string[] }
  | { kind: "convertDb"; targetId: string };

export interface SidebarMenusProps {
  menuOverlay: SidebarMenuOverlay | null;
  confirmDialog: SidebarConfirmDialog | null;
  mobile: boolean;
  writable: boolean;
  sidebarSort: SidebarSort;
  newShortcut: string;
  pages: Readonly<Record<string, NotePage>>;
  spaces: Readonly<Record<string, SpaceSummary>>;
  activeSpace: SpaceSummary | null | undefined;
  activeSpaceId: string;
  selectedPageId: string | null;
  batchCapabilities: BatchCapabilities | null;
  selectedSummaryRoots: readonly string[];
  deletableTrash: { topTargets: NotePage[]; totalCount: number };
  chatUnreadSummary: ChatUnreadSummary;
  newTriggerRef: RefObject<HTMLButtonElement | null>;
  mdInputRef: RefObject<HTMLInputElement | null>;
  canEdit(id: string): boolean;
  canMovePage(id: string, targetParentId: string | null | undefined): boolean;
  canShelvePage(id: string): boolean;
  canTrashPage(id: string): boolean;
  isFavorite(id: string): boolean;
  onDismissMenu(): void;
  onOpenMenu(next: SidebarMenuOverlay | null): void;
  onDismissConfirm(): void;
  onOpenConfirm(next: SidebarConfirmDialog): void;
  onCreateIn(parentId: string | null, kind: PageKind): void;
  onImportMarkdownFiles(files: File[], parentId: string | null): Promise<void>;
  onSelectSort(sort: SidebarSort): void;
  onOpenInNewTab(pageId: string): void;
  onOpenInRightSplit(pageId: string): void;
  onStartRename(pageId: string): void;
  onToggleFavorite(pageId: string): void;
  onSharePage(pageId: string): void;
  onCopyPageLink(pageId: string): void;
  onDuplicatePage(pageId: string): void;
  onConvertDocumentToDatabase(pageId: string): void;
  onToggleShelvePage(targetId: string, currentlyShelved: boolean): void;
  onArchivePage(pageId: string): void;
  onBatchOpenInTabs(): void;
  onBatchConvertToDatabase(): void;
  onBatchDuplicate(): void;
  onBatchToggleFavorites(): void;
  onBatchShelve(shelved: boolean): void;
  onBatchTrash(): void;
  onBatchCopyTo(ids: readonly string[], targetId: string | null): Promise<void>;
  onMovePagesConfirm(ids: readonly string[], targetId: string | null, fromBatch: boolean): void;
  onOpenPagesInTabs(ids: readonly string[]): void;
  onEmptyTrash(): Promise<void>;
  onSelectUnreadChatPage(pageId: string, spaceId: string | undefined, messageId: string | undefined): void;
  onConfirmConvertDatabaseToDocument(targetId: string): void;
}

export function SidebarMenus({
  menuOverlay,
  confirmDialog,
  mobile,
  writable,
  sidebarSort,
  newShortcut,
  pages,
  spaces,
  activeSpace,
  selectedPageId: _selectedPageId,
  batchCapabilities,
  selectedSummaryRoots,
  deletableTrash,
  chatUnreadSummary,
  newTriggerRef,
  mdInputRef,
  canEdit,
  canMovePage,
  canShelvePage,
  canTrashPage,
  isFavorite,
  onDismissMenu,
  onOpenMenu,
  onDismissConfirm,
  onOpenConfirm,
  onCreateIn,
  onImportMarkdownFiles,
  onSelectSort,
  onOpenInNewTab,
  onOpenInRightSplit,
  onStartRename,
  onToggleFavorite,
  onSharePage,
  onCopyPageLink,
  onDuplicatePage,
  onConvertDocumentToDatabase,
  onToggleShelvePage,
  onArchivePage,
  onBatchOpenInTabs,
  onBatchConvertToDatabase,
  onBatchDuplicate,
  onBatchToggleFavorites,
  onBatchShelve,
  onBatchTrash,
  onBatchCopyTo,
  onMovePagesConfirm,
  onOpenPagesInTabs,
  onEmptyTrash,
  onSelectUnreadChatPage,
  onConfirmConvertDatabaseToDocument,
}: SidebarMenusProps) {
  const newMenu = menuOverlay?.kind === "new" ? menuOverlay : null;
  const sortMenu = menuOverlay?.kind === "sort" ? menuOverlay : null;
  const rowMenu = menuOverlay?.kind === "row" ? menuOverlay : null;
  const batchMenu = menuOverlay?.kind === "batch" ? menuOverlay : null;
  const copyPicker = menuOverlay?.kind === "copy" ? menuOverlay : null;
  const movePicker = menuOverlay?.kind === "move" ? menuOverlay : null;
  const unreadChatAnchor = menuOverlay?.kind === "unreadChat" ? menuOverlay.anchor : null;

  const menuPage = rowMenu ? pages[rowMenu.pageId] : null;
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

  const moveSelectionIds = useMemo(() => (movePicker ? movePicker.pageIds : []), [movePicker]);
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
  const convertDbTargetId = confirmDialog?.kind === "convertDb" ? confirmDialog.targetId : null;
  const openTabsConfirmIds = confirmDialog?.kind === "openTabs" ? confirmDialog.ids : null;

  return (
    <>
      <Popover
        open={Boolean(newMenu)}
        anchor={newMenu?.anchor ?? null}
        placement={newMenu?.placement ?? (mobile ? "bottom-start" : "right-start")}
        role="presentation"
        group="sidebar-new"
        mobileSheet={{ title: "新建" }}
        onDismiss={(reason) => {
          onDismissMenu();
          if (reason === "escape") newTriggerRef.current?.focus({ preventScroll: true });
        }}
      >
        <MenuList label="新建" autoFocus>
          {newMenu?.includeDocument !== false ? (
            <MenuItem icon={<FileText size={16} />} label="页面" hint={mobile ? undefined : newShortcut} disabled={!writable} onSelect={() => onCreateIn(null, "document")} />
          ) : null}
          <MenuItem icon={<Frame size={16} />} label="画布" disabled={!writable} onSelect={() => onCreateIn(null, "canvas")} />
          <MenuItem icon={<Type size={16} />} label="Typst 排版" disabled={!writable} onSelect={() => onCreateIn(null, "typst")} />
          <MenuItem icon={<Presentation size={16} />} label="演示文稿" disabled={!writable} onSelect={() => onCreateIn(null, "slides")} />
          <MenuItem icon={<Table2 size={16} />} label="数据库" disabled={!writable} onSelect={() => onCreateIn(null, "database")} />
          <MenuItem icon={<AppWindow size={16} />} label="小应用" disabled={!writable} onSelect={() => onCreateIn(null, "app")} />
          <MenuDivider />
          <MenuItem
            icon={<FileUp size={16} />}
            label="导入本地文件"
            disabled={!writable}
            onSelect={() => {
              onDismissMenu();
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
        onChange={(event) => {
          const picked = event.target.files ? [...event.target.files] : [];
          event.target.value = "";
          if (picked.length) void onImportMarkdownFiles(picked, null);
        }}
      />

      <Popover open={Boolean(sortMenu)} anchor={sortMenu?.anchor ?? null} placement="bottom-start" label="排序" mobileSheet={{ title: "排序" }} onDismiss={onDismissMenu}>
        <MenuList label="排序" autoFocus>
          {SORTS.map((sort, index) => (
            <div key={sort}>
              {index === 1 || index === 3 || index === 5 ? <MenuDivider /> : null}
              <MenuItem
                label={SORT_LABELS[sort]}
                selected={sidebarSort === sort}
                disabled={!writable}
                onSelect={() => {
                  onDismissMenu();
                  onSelectSort(sort);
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
        onDismiss={onDismissMenu}
      >
        {menuPage ? (
          <MenuList label="页面操作" autoFocus>
            {!mobile ? (
              <>
                <MenuItem
                  icon={<Plus size={16} />}
                  label="在新标签页打开"
                  onSelect={() => { onOpenInNewTab(menuPage.id); onDismissMenu(); }}
                />
                <MenuItem
                  icon={<Columns2 size={16} />}
                  label="在右侧分屏打开"
                  onSelect={() => { onOpenInRightSplit(menuPage.id); onDismissMenu(); }}
                />
                <MenuDivider />
              </>
            ) : null}
            {menuEditable ? (
              <MenuItem icon={<FileText size={16} />} label="重命名" onSelect={() => { onStartRename(menuPage.id); onDismissMenu(); }} />
            ) : null}
            <MenuItem
              icon={<Star size={16} />}
              label={isFavorite(menuPage.id) ? "移出收藏" : "加入收藏"}
              onSelect={() => { onToggleFavorite(menuPage.id); onDismissMenu(); }}
            />
            <MenuItem
              icon={<UserPlus size={16} />}
              label={menuInLibrary ? "成员…" : "分享…"}
              onSelect={() => { onSharePage(menuPage.id); onDismissMenu(); }}
            />
            <MenuItem icon={<Link size={16} />} label="复制链接" onSelect={() => { onCopyPageLink(menuPage.id); onDismissMenu(); }} />
            <MenuDivider />
            {menuEditable ? (
              <MenuItem icon={<Copy size={16} />} label="创建副本" disabled={menuIsHome} onSelect={() => { if (!menuIsHome) { onDuplicatePage(menuPage.id); onDismissMenu(); } }} />
            ) : null}
            {menuMovable ? (
              <MenuItem
                icon={<CornerDownRight size={16} />}
                label="移动到…"
                onSelect={() => {
                  if (rowMenu) onOpenMenu({ kind: "move", pageIds: [rowMenu.pageId], anchor: rowMenu.anchor, fromBatch: false });
                }}
              />
            ) : null}
            <MenuItem
              icon={<FolderInput size={16} />}
              label="拷贝到…"
              onSelect={() => {
                if (rowMenu) onOpenMenu({ kind: "copy", pageIds: [rowMenu.pageId], anchor: rowMenu.anchor });
              }}
            />
            {menuEditable && menuPage.kind === "document" && canConvertDocumentToDatabase(pages, spaces, menuPage.id).ok ? (
              <MenuItem
                icon={<Table2 size={16} />}
                label="转为数据库"
                onSelect={() => {
                  onDismissMenu();
                  onConvertDocumentToDatabase(menuPage.id);
                }}
              />
            ) : null}
            {menuEditable && menuPage.kind === "database" && canConvertDatabaseToDocument(pages, spaces, menuPage.id).ok ? (
              <MenuItem
                icon={<FileText size={16} />}
                label="转为普通页面"
                onSelect={() => {
                  onDismissMenu();
                  onOpenConfirm({ kind: "convertDb", targetId: menuPage.id });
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
                      onDismissMenu();
                      onToggleShelvePage(menuShelveTargetId, Boolean(menuShelvedBy));
                    }}
                  />
                ) : null}
                {menuTrashable ? (
                  <MenuItem
                    icon={<Trash2 size={16} />}
                    label="移入回收站"
                    tone="danger"
                    onSelect={() => { onDismissMenu(); onArchivePage(menuPage.id); }}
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
        onDismiss={onDismissMenu}
      >
        {batchCapabilities ? (
          <BatchActionMenu
            capabilities={batchCapabilities}
            mobile={mobile}
            onOpenInNewTabs={onBatchOpenInTabs}
            onOpenMove={() => {
              const anchor = batchMenu?.anchor;
              if (anchor && batchCapabilities.movable.eligible.length) {
                onOpenMenu({ kind: "move", pageIds: batchCapabilities.movable.eligible, anchor, fromBatch: true });
              } else {
                onDismissMenu();
              }
            }}
            onConvertToDatabase={() => {
              onDismissMenu();
              onBatchConvertToDatabase();
            }}
            onOpenCopy={() => {
              const anchor = batchMenu?.anchor;
              if (anchor && selectedSummaryRoots.length) {
                onOpenMenu({ kind: "copy", pageIds: [...selectedSummaryRoots], anchor });
              } else {
                onDismissMenu();
              }
            }}
            onDuplicate={() => { onDismissMenu(); onBatchDuplicate(); }}
            onToggleFavorites={() => { onDismissMenu(); onBatchToggleFavorites(); }}
            onShelve={() => { onDismissMenu(); onBatchShelve(true); }}
            onUnshelve={() => { onDismissMenu(); onBatchShelve(false); }}
            onTrash={() => { onDismissMenu(); onBatchTrash(); }}
          />
        ) : null}
      </Popover>

      {copyPicker && copyPicker.pageIds.length > 0 ? (
        <MoveToMenu
          anchor={copyPicker.anchor}
          pages={copyTargets ?? []}
          count={copyPicker.pageIds.length}
          label="拷贝到…"
          placeholder={copyPicker.pageIds.length > 1 ? `将 ${copyPicker.pageIds.length} 个页面拷贝到…` : "拷贝到…"}
          onMove={(targetId) => {
            const ids = copyPicker.pageIds;
            onDismissMenu();
            void onBatchCopyTo(ids, targetId);
          }}
          onMoveToTop={() => {
            const ids = copyPicker.pageIds;
            onDismissMenu();
            void onBatchCopyTo(ids, null);
          }}
          onClose={onDismissMenu}
        />
      ) : null}

      {movePicker && moveSelectionIds.length > 0 ? (
        <MoveToMenu
          anchor={movePicker.anchor}
          pages={moveTargets}
          count={moveSelectionIds.length}
          label="移动到…"
          placeholder={moveSelectionIds.length > 1 ? `将 ${moveSelectionIds.length} 个页面移动到…` : "移动到…"}
          onMove={(targetId) => {
            const fromBatch = Boolean(movePicker.fromBatch);
            onDismissMenu();
            onMovePagesConfirm(moveSelectionIds, targetId, fromBatch);
          }}
          onMoveToTop={canMoveAllToTop ? () => {
            const fromBatch = Boolean(movePicker.fromBatch);
            onDismissMenu();
            onMovePagesConfirm(moveSelectionIds, topTargetId, fromBatch);
          } : undefined}
          onClose={onDismissMenu}
        />
      ) : null}

      <OpenManyTabsConfirm
        open={Boolean(openTabsConfirmIds)}
        count={openTabsConfirmIds?.length ?? 0}
        onCancel={onDismissConfirm}
        onConfirm={() => {
          const ids = openTabsConfirmIds ?? [];
          onDismissConfirm();
          onOpenPagesInTabs(ids);
        }}
      />

      <EmptyTrashConfirm
        open={confirmDialog?.kind === "emptyTrash"}
        count={deletableTrash.topTargets.length}
        totalCount={deletableTrash.totalCount}
        onCancel={onDismissConfirm}
        onConfirm={() => void onEmptyTrash()}
      />

      <ChatUnreadPopover
        open={Boolean(unreadChatAnchor)}
        anchor={unreadChatAnchor}
        summary={chatUnreadSummary}
        onClose={onDismissMenu}
        onSelectPage={onSelectUnreadChatPage}
      />

      <ConvertDatabaseToPageModal
        database={convertDbTargetId ? (pages[convertDbTargetId] ?? null) : null}
        rowCount={convertDbTargetId ? databaseRows(pages, convertDbTargetId).length : 0}
        onCancel={onDismissConfirm}
        onConfirm={() => {
          if (!convertDbTargetId) return;
          onDismissConfirm();
          onConfirmConvertDatabaseToDocument(convertDbTargetId);
        }}
      />
    </>
  );
}
