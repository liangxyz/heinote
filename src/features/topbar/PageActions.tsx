import {
  Archive,
  ArchiveRestore,
  Clock3,
  Copy,
  CornerDownRight,
  CornerUpLeft,
  FileDown,
  FileText,
  FolderInput,
  Image as ImageIcon,
  Link,
  Maximize2,
  MessageSquareQuote,
  MessagesSquare,
  Minimize2,
  MoreHorizontal,
  MoveHorizontal,
  Redo2,
  Search,
  Star,
  Table2,
  Trash2,
  Undo2,
  UserPlus,
} from "lucide-react";
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { MenuDivider, MenuItem, MenuList } from "../../components/Menu";
import { Popover } from "../../components/Popover";
import { Tooltip } from "../../components/Tooltip";
import { rectOf, type AnchorRect } from "../../hooks/useAnchoredPosition";
import { useFold } from "../../hooks/useFold";
import { imeComposing } from "../../core/keyboard";
import type { NotePage } from "../../core/types";
import { lineLink, pageName } from "../../core/block-tree";
import { canConvertDatabaseToDocument, canConvertDocumentToDatabase, inTrash, shelvedRoot } from "../../core/page-tree";
import { databaseRows } from "../database/database-model";
import { ConvertDatabaseToPageModal } from "../database/ConvertDatabaseModal";
import { isPageFullWidth } from "../../core/workspace-state";
import { useWorkspace } from "../../app/workspace-context";
import { useUi } from "../../app/ui-context";
import { LAND_EVENT, PAGE_FIND_EVENT, requestLanding } from "../editor/landing";
import { MoveToMenu } from "../editor/MoveToMenu";
import { PAGE_FONTS, pageFont } from "../editor/page-decoration";
import { useCopyPageLink } from "../../hooks/useCopyPageLink";
import { sameItems, usePage, useWorkspaceState } from "../../app/workspace-store";
import { supportsPageChat } from "../../core/page-chat";
import { useChatUnread } from "../chat/usePageChat";
import { useShowQuoteAnchors } from "../chat/usePageQuotes";

const ExportDialog = lazy(() => import("../export/ExportDialog").then((module) => ({ default: module.ExportDialog })));

/* What a page's bar offers for the page it names: Share, the star, and the
   ··· menu — the same wherever the page is shown, full-page or in the side
   peek. The star stays out of the menu because it is a STATE as much as a
   verb: a filled star tells you something before you press it.

   A block is a page and has the same bar; its menu also leads back to its
   place in the page it is shown in. */
export function PageActions({
  page,
  compact,
  link = false,
  onHistory,
  widthOption = false,
  moveShortcut = false,
  fullscreen = false,
  onToggleFullscreen,
}: {
  page: NotePage;
  /** Too narrow for the word: Share is an icon. */
  compact: boolean;
  /** Copy link as a button of its own, as Notion's side peek has it. */
  link?: boolean;
  /** The page's history, where this bar's page can show it. */
  onHistory?: () => void;
  /** Full width, for a page in the page pane; a peek has its own width. */
  widthOption?: boolean;
  /** Answers ⌘⇧P — only the page pane's bar does. */
  moveShortcut?: boolean;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
}) {
  const {
    selectedPageId,
    selectPage,
    setPageShelved,
    archivePage,
    duplicatePage,
    copyPageTo,
    movePage,
    convertDocumentToDatabase,
    convertDatabaseToDocument,
    updatePage,
    undo,
    redo,
    canUndo,
    canRedo,
    isFavorite,
    toggleFavorite,
    canEdit,
    canMovePage,
    canShelvePage,
    canTrashPage,
    preferences,
    spaces,
    spaceOf,
    ensureAllSpaces,
  } = useWorkspace();
  const fullWidth = isPageFullWidth(page, preferences.default_full_width);
  const { toast, sharePageId, requestShare, closeShare, openShareImage, closePeek, chatOpen, setChatOpen, openChat } = useUi();
  const { unreadByPage } = useChatUnread();
  const [showQuoteAnchors, setShowQuoteAnchors] = useShowQuoteAnchors();
  const pageChatSupported = supportsPageChat(page.kind);
  const pageUnread = pageChatSupported ? unreadByPage.get(page.id) : undefined;
  const toggleChat = () => {
    if (page.id !== selectedPageId) {
      selectPage(page.id);
      openChat({ pageId: page.id });
    } else {
      setChatOpen(!chatOpen);
    }
  };
  const mobile = useFold();
  const [moreAnchor, setMoreAnchor] = useState<AnchorRect | null>(null);
  const [moveAnchor, setMoveAnchor] = useState<AnchorRect | null>(null);
  const [copyAnchor, setCopyAnchor] = useState<AnchorRect | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [convertDbOpen, setConvertDbOpen] = useState(false);
  useEffect(() => {
    if (copyAnchor) void ensureAllSpaces();
  }, [copyAnchor, ensureAllSpaces]);
  // Where the page may go, read only while the picker is open.
  const moveTargets = useWorkspaceState(
    (state) => (moveAnchor ? Object.values(state.pages).filter((candidate) => canMovePage(page.id, candidate.id)) : null),
    (left, right) => (left && right ? sameItems(left, right) : left === right),
  );
  // Where a copy may land: a document page the member can write to, in this
  // space or another (knowledge bases take it under their home).
  const copyTargets = useWorkspaceState(
    (state) => (copyAnchor
      ? Object.values(state.pages).filter((candidate) =>
          candidate.id !== page.id && candidate.kind === "document" && !inTrash(state.pages, candidate.id) && canEdit(candidate.id))
      : null),
    (left, right) => (left && right ? sameItems(left, right) : left === right),
  );
  const moreRef = useRef<HTMLButtonElement | null>(null);

  const editable = canEdit(page.id);
  const pageInTrash = useWorkspaceState((state) => inTrash(state.pages, page.id));
  const convertDocOk = useWorkspaceState((state) => (
    editable && page.kind === "document" && canConvertDocumentToDatabase(state.pages, spaces, page.id).ok
  ));
  const convertDbOk = useWorkspaceState((state) => (
    editable && page.kind === "database" && canConvertDatabaseToDocument(state.pages, spaces, page.id).ok
  ));
  const databaseRowCount = useWorkspaceState((state) => (
    convertDbOpen ? databaseRows(state.pages, page.id).length : 0
  ));
  const shelvedBy = useWorkspaceState((state) => shelvedRoot(state.pages, page.id));
  const shelveTargetId = shelvedBy?.id ?? page.id;
  const shelvable = canShelvePage(shelveTargetId);
  const trashable = canTrashPage(page.id);
  const spaceId = spaceOf(page.id);
  const library = spaces[spaceId ?? ""]?.knowledgeBase;
  const isLibraryHome = library?.homePageId === page.id;
  const shareLabel = library ? "成员" : "Share";
  const mobileShareLabel = library ? "成员…" : "分享…";
  const showWidthOption = widthOption && editable && page.kind !== "canvas" && page.kind !== "typst" && page.kind !== "slides";
  const hasStyleOrView = (editable && page.kind === "document") || showWidthOption || Boolean(onToggleFullscreen) || page.kind === "document";
  // Where to, the picker asks the one move rule.
  const movable = canMovePage(page.id, undefined);
  const font = pageFont(page);
  const favorite = isFavorite(page.id);
  /* The page it is drawn in, in place, when it is a block there. */
  const holder = usePage(page.parent_id);
  const shownIn = holder?.kind === "document"
    && Object.values(holder.block_tree?.by_id ?? {}).some((row) => lineLink(row)?.page_id === page.id && lineLink(row)?.expanded)
    ? holder
    : undefined;
  const sharing = sharePageId === page.id;

  /* ⌘⇧P, Notion's "Move to". With the caret in a block, or blocks selected,
     the editor moves THOSE (and cancels the key); anywhere else it moves the
     page. The selection check is made here too because the editor's selection
     listener may run after this one. While a page is open in the side peek
     the key is left to it: which page it would move is not obvious. */
  const moveState = useRef({ movable, page, isLibraryHome });
  useLayoutEffect(() => {
    moveState.current = { movable, page, isLibraryHome };
  });
  useEffect(() => {
    if (!moveShortcut) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey || imeComposing(event)) return;
      if (event.key.toLowerCase() !== "p" || event.defaultPrevented) return;
      if (globalThis.document.querySelector(".block.is-selected, .side-peek")) return;
      const { movable: canMove, page: current, isLibraryHome: currentIsLibraryHome } = moveState.current;
      if (!moreRef.current) return;
      event.preventDefault();
      if (!canMove) {
        toast(
          currentIsLibraryHome
            ? "团队知识库首页不能移动位置"
            : current.share_space_id
              ? "只有所有者可以移动已共享的根页面"
              : "当前页面没有移动权限",
          "info",
        );
        return;
      }
      setMoreAnchor(null);
      setMoveAnchor(rectOf(moreRef.current));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [moveShortcut, toast]);

  const copyPageLink = useCopyPageLink();
  const copyLink = () => copyPageLink(page.id);
  /** Back to the page a block is shown in, landed on it there — by that
   *  page's editor in the page pane: the one open already, or the one that
   *  opens. From the side peek, the peek goes. */
  const openInPage = () => {
    if (!shownIn) return;
    closePeek();
    requestLanding(shownIn.id, page.id);
    if (selectedPageId === shownIn.id) window.dispatchEvent(new Event(LAND_EVENT));
    else selectPage(shownIn.id);
  };
  const toggleShare = () => (sharing ? closeShare() : requestShare(page.id));

  return (
    <>
      {mobile ? null : compact ? (
        <Tooltip label={shareLabel}>
          <button
            type="button"
            className={`icon-btn ${sharing ? "is-on" : ""}`}
            aria-label={shareLabel}
            aria-pressed={sharing}
            onClick={toggleShare}
          >
            <UserPlus size={16} />
          </button>
        </Tooltip>
      ) : (
        <button
          type="button"
          className={`btn topbar__share ${sharing ? "is-on" : ""}`}
          aria-pressed={sharing}
          onClick={toggleShare}
        >
          {shareLabel}
        </button>
      )}
      {link && !mobile ? (
        <Tooltip label="Copy link">
          <button type="button" className="icon-btn" aria-label="Copy link" onClick={copyLink}>
            <Link size={16} />
          </button>
        </Tooltip>
      ) : null}
      {fullscreen && onToggleFullscreen && !mobile ? (
        <Tooltip label="退出全屏 (Esc)">
          <button
            type="button"
            className="btn topbar__share is-on"
            aria-label="退出全屏"
            onClick={onToggleFullscreen}
          >
            <Minimize2 size={14} aria-hidden="true" />
            退出全屏
          </button>
        </Tooltip>
      ) : null}
      {pageChatSupported ? (
        <Tooltip label={pageUnread ? `讨论（${pageUnread.unreadCount} 条未读）` : "页面讨论"}>
          <button
            type="button"
            className={`icon-btn topbar__chat-btn ${chatOpen && page.id === selectedPageId ? "is-on" : ""}`}
            aria-label="页面讨论"
            aria-pressed={chatOpen && page.id === selectedPageId}
            onClick={toggleChat}
          >
            <MessagesSquare size={16} />
            {pageUnread && pageUnread.unreadCount > 0 ? (
              <span className={`topbar__chat-dot ${pageUnread.mentionCount > 0 ? "is-mention" : ""}`} aria-hidden="true" />
            ) : null}
          </button>
        </Tooltip>
      ) : null}
      <Tooltip label={favorite ? "Remove from favorites" : "Add to favorites"}>
        <button
          type="button"
          className={`icon-btn topbar__star ${favorite ? "is-on" : ""}`}
          aria-label={favorite ? "Remove from favorites" : "Add to favorites"}
          aria-pressed={favorite}
          onClick={() => toggleFavorite(page.id)}
        >
          <Star size={16} fill={favorite ? "currentColor" : "none"} />
        </button>
      </Tooltip>
      <button
        ref={moreRef}
        type="button"
        className={`icon-btn ${moreAnchor ? "is-active" : ""}`}
        aria-label="More page actions"
        aria-haspopup="menu"
        aria-expanded={Boolean(moreAnchor)}
        onClick={(event) => setMoreAnchor(moreAnchor ? null : rectOf(event.currentTarget))}
      >
        <MoreHorizontal size={16} />
      </button>

      <Popover
        open={Boolean(moreAnchor)}
        anchor={moreAnchor}
        placement="bottom-end"
        label="页面操作"
        mobileSheet={{ title: pageName(page) || "页面操作" }}
        onDismiss={() => setMoreAnchor(null)}
      >
        <MenuList label="页面操作" className="menu--page" autoFocus>
          {mobile ? (
            <>
              <MenuItem icon={<UserPlus size={16} />} label={mobileShareLabel} onSelect={() => { setMoreAnchor(null); toggleShare(); }} />
              <MenuDivider />
            </>
          ) : null}
          {/* Notion opens this menu on the page's font. A pick leaves the
              menu open, so the page can be seen changing behind it. */}
          {editable && page.kind === "document" ? (
            <div className="font-row" role="group" aria-label="页面字体">
              {PAGE_FONTS.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  data-menu-item
                  role="menuitemradio"
                  aria-checked={font === option.id}
                  className={`font-row__option font-row__option--${option.id} ${font === option.id ? "is-selected" : ""}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => { if (font !== option.id) updatePage(page.id, { font: option.id }); }}
                >
                  <span className="font-row__sample" aria-hidden="true">Ag</span>
                  <span className="font-row__label">{option.label}</span>
                </button>
              ))}
            </div>
          ) : null}
          {showWidthOption ? (
            <MenuItem
              icon={<MoveHorizontal size={16} />}
              label="全宽显示"
              selected={fullWidth}
              onSelect={() => { updatePage(page.id, { full_width: !fullWidth }); setMoreAnchor(null); }}
            />
          ) : null}
          {onToggleFullscreen ? (
            <MenuItem
              icon={fullscreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
              label={fullscreen ? "退出全屏" : "全屏视图"}
              selected={fullscreen}
              onSelect={() => { setMoreAnchor(null); onToggleFullscreen(); }}
            />
          ) : null}
          {page.kind === "document" ? (
            <MenuItem
              icon={<MessageSquareQuote size={16} />}
              label="正文引用标记"
              selected={showQuoteAnchors}
              onSelect={() => { setShowQuoteAnchors(!showQuoteAnchors); setMoreAnchor(null); }}
            />
          ) : null}
          {hasStyleOrView ? <MenuDivider /> : null}
          {page.kind === "document" || page.kind === "database" ? (
            <MenuItem
              icon={<Search size={16} />}
              label="页内查找"
              hint={mobile ? undefined : "⌘F"}
              onSelect={() => {
                const inPeek = Boolean(moreRef.current?.closest(".side-peek"));
                setMoreAnchor(null);
                window.dispatchEvent(new CustomEvent(PAGE_FIND_EVENT, { detail: { pageId: page.id, inPeek } }));
              }}
            />
          ) : null}
          <MenuItem icon={<Link size={16} />} label="复制链接" onSelect={() => { setMoreAnchor(null); copyLink(); }} />
          {shownIn ? (
            <MenuItem
              icon={<CornerUpLeft size={16} />}
              label={`在「${pageName(shownIn)}」中定位`}
              onSelect={() => { setMoreAnchor(null); openInPage(); }}
            />
          ) : null}
          {onHistory ? (
            <MenuItem icon={<Clock3 size={16} />} label="页面历史" onSelect={() => { setMoreAnchor(null); onHistory(); }} />
          ) : null}
          {page.kind === "document" ? (
            <MenuItem icon={<ImageIcon size={16} />} label="生成分享图…" onSelect={() => { setMoreAnchor(null); openShareImage(page.id); }} />
          ) : null}
          {page.kind !== "app" ? (
            <MenuItem icon={<FileDown size={16} />} label="导出…" onSelect={() => { setMoreAnchor(null); setExportOpen(true); }} />
          ) : null}
          <MenuDivider />
          {editable ? (
            <MenuItem icon={<Copy size={16} />} label="创建副本" disabled={isLibraryHome} onSelect={() => { if (!isLibraryHome) { setMoreAnchor(null); duplicatePage(page.id); } }} />
          ) : null}
          {movable ? (
            <MenuItem
              icon={<CornerDownRight size={16} />}
              label="移动到…"
              hint={moveShortcut ? "⌘⇧P" : undefined}
              onSelect={() => { setMoveAnchor(moreAnchor); setMoreAnchor(null); }}
            />
          ) : null}
          {/* The only way a page leaves a shared space or a knowledge base:
              a copy the server makes there (fresh ids, attachments re-stored
              under the destination). */}
          <MenuItem
            icon={<FolderInput size={16} />}
            label="拷贝到…"
            onSelect={() => { setCopyAnchor(moreAnchor); setMoreAnchor(null); }}
          />
          {!pageInTrash && convertDocOk ? (
            <MenuItem
              icon={<Table2 size={16} />}
              label="转为数据库"
              onSelect={() => {
                setMoreAnchor(null);
                void convertDocumentToDatabase(page.id).then((res) => {
                  if ("refusal" in res) {
                    toast(res.refusal, "error");
                    return;
                  }
                  toast(
                    res.preservedBodyRowId ? "已转为数据库，原页面正文已保留为首条记录" : "已转为数据库",
                    "success",
                    { action: { label: "撤销", onClick: () => { undo(); } } },
                  );
                });
              }}
            />
          ) : null}
          {!pageInTrash && convertDbOk ? (
            <MenuItem
              icon={<FileText size={16} />}
              label="转为普通页面"
              onSelect={() => { setMoreAnchor(null); setConvertDbOpen(true); }}
            />
          ) : null}
          <MenuDivider />
          {/* Where Notion keeps Undo too: in the page's own menu, with the
              shortcut that does the same thing from anywhere. */}
          <MenuItem icon={<Undo2 size={16} />} label="撤销" hint="⌘Z" disabled={!canUndo()} onSelect={() => { setMoreAnchor(null); undo(); }} />
          <MenuItem icon={<Redo2 size={16} />} label="重做" hint="⌘⇧Z" disabled={!canRedo()} onSelect={() => { setMoreAnchor(null); redo(); }} />
          {shelvable || trashable ? (
            <>
              <MenuDivider />
              {shelvable ? (
                <MenuItem
                  icon={shelvedBy ? <ArchiveRestore size={16} /> : <Archive size={16} />}
                  label={shelvedBy ? (shelvedBy.id === page.id ? "取消归档" : `取消「${pageName(shelvedBy)}」归档`) : "归档"}
                  onSelect={() => {
                    setMoreAnchor(null);
                    setPageShelved(shelveTargetId, !shelvedBy);
                    toast(shelvedBy ? "已取消归档" : "已归档，默认在搜索中折叠", "success");
                  }}
                />
              ) : null}
              {trashable ? (
                <MenuItem
                  icon={<Trash2 size={16} />}
                  label="移入回收站"
                  tone="danger"
                  onSelect={() => { setMoreAnchor(null); archivePage(page.id); toast("已移入回收站", "success"); }}
                />
              ) : null}
            </>
          ) : null}
        </MenuList>
      </Popover>

      {/* The page's own "Move to": the list's move rule decides every place it
          offers, and the top of Files leads when the page may go there. */}
      {moveAnchor ? (
        <MoveToMenu
          anchor={moveAnchor}
          pages={moveTargets ?? []}
          count={1}
          label="移动到…"
          placeholder="移动到…"
          onMove={(targetId) => {
            setMoveAnchor(null);
            const target = moveTargets?.find((candidate) => candidate.id === targetId);
            movePage(page.id, targetId);
            if (target?.kind === "database") {
              const sameSpaceMove = spaceOf(page.id) === spaceOf(targetId);
              toast(
                `已将 1 个页面移入数据库「${pageName(target) || "Untitled"}」`,
                "success",
                sameSpaceMove ? { action: { label: "撤销", onClick: () => { undo(); } } } : undefined,
              );
            }
          }}
          onMoveToTop={canMovePage(page.id, null)
            ? () => { setMoveAnchor(null); movePage(page.id, null); }
            : undefined}
          onClose={() => setMoveAnchor(null)}
        />
      ) : null}

      {/* "Copy to…": the same picker, but choosing lands a copy of this page
          and its subtree under the chosen page — or at Files' top. */}
      {copyAnchor ? (
        <MoveToMenu
          anchor={copyAnchor}
          pages={copyTargets ?? []}
          count={1}
          label="拷贝到…"
          placeholder="拷贝到…"
          onMove={(targetId) => {
            setCopyAnchor(null);
            void copyPageTo(page.id, targetId).then((copyId) => {
              if (copyId) { selectPage(copyId); toast("已拷贝", "success"); }
              else toast("无法拷贝此页面", "error");
            }).catch((reason: unknown) => toast(reason instanceof Error ? reason.message : "无法拷贝此页面", "error"));
          }}
          onMoveToTop={() => {
            setCopyAnchor(null);
            void copyPageTo(page.id, null).then((copyId) => {
              if (copyId) { selectPage(copyId); toast("已拷贝到个人空间", "success"); }
              else toast("无法拷贝此页面", "error");
            }).catch((reason: unknown) => toast(reason instanceof Error ? reason.message : "无法拷贝此页面", "error"));
          }}
          onClose={() => setCopyAnchor(null)}
        />
      ) : null}

      {exportOpen ? (
        <Suspense fallback={null}>
          <ExportDialog
            page={page}
            onOpenShareImage={page.kind === "document" ? () => { setExportOpen(false); openShareImage(page.id); } : undefined}
            onClose={() => setExportOpen(false)}
          />
        </Suspense>
      ) : null}
      <ConvertDatabaseToPageModal
        database={convertDbOpen ? page : null}
        rowCount={databaseRowCount}
        onCancel={() => setConvertDbOpen(false)}
        onConfirm={() => {
          setConvertDbOpen(false);
          const res = convertDatabaseToDocument(page.id);
          if ("refusal" in res) {
            toast(res.refusal, "error");
            return;
          }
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
