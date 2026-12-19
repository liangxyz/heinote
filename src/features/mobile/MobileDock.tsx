import { AppWindow, FileText, ListTodo, Menu, Plus, Search, Table2, Zap } from "lucide-react";
import { useState } from "react";
import { useIsMobileEditing } from "../../app/edit-surface";
import { useUi } from "../../app/ui-context";
import { useWorkspace } from "../../app/workspace-context";
import { BottomSheet } from "../../components/BottomSheet";
import { MenuItem, MenuList } from "../../components/Menu";
import type { PageKind } from "../../core/types";
import "./mobile.css";

/** Direction C floating bottom command pill on mobile (<560px). Keeps the
 *  frequent entry points (All pages, Memos/Todos in personal space, Search
 *  icon, New) centered within thumb reach, and yields whenever editing or an
 *  overlay takes over. */
export function MobileDock({
  historyOpen,
}: {
  historyOpen: boolean;
}) {
  const { activeSpace, createPage, preferences, setPreference } = useWorkspace();
  const {
    drawerOpen,
    setDrawerOpen,
    quickFindOpen,
    setQuickFindOpen,
    peekPageId,
    sharePageId,
    shareImagePageId,
    adminOpen,
    focusMemoComposer,
    focusTodoComposer,
  } = useUi();
  const inPersonal = !activeSpace?.knowledgeBase;
  const inMemos = inPersonal && preferences.sidebar_view === "memos";
  const inTodos = inPersonal && preferences.sidebar_view === "todos";
  const editing = useIsMobileEditing();
  const [newSheetOpen, setNewSheetOpen] = useState(false);

  const writable = !activeSpace
    || Boolean(activeSpace.knowledgeBase && !activeSpace.knowledgeBase.archived && activeSpace.role !== "viewer");

  const hidden = drawerOpen
    || quickFindOpen
    || Boolean(peekPageId)
    || historyOpen
    || Boolean(sharePageId)
    || Boolean(shareImagePageId)
    || editing
    || adminOpen
    || newSheetOpen;

  const createIn = (kind: PageKind) => {
    if (!writable) return;
    const id = createPage(null, kind, { block: true });
    if (id && preferences.sidebar_view !== "files") setPreference("sidebar_view", "files");
    setNewSheetOpen(false);
  };

  return (
    <>
      <div
        className={`mobile-dock-wrap ${hidden ? "is-hidden" : ""}`}
        inert={hidden ? true : undefined}
        aria-hidden={hidden || undefined}
      >
        <nav className="mobile-dock" aria-label="移动端命令坞">
          <button
            type="button"
            className="mobile-dock__nav"
            aria-label="All pages"
            aria-expanded={drawerOpen}
            onClick={() => setDrawerOpen(!drawerOpen)}
          >
            <Menu size={17} aria-hidden="true" />
            <span>目录</span>
          </button>

          {inPersonal ? (
            <>
              <button
                type="button"
                className={`mobile-dock__memo ${inMemos ? "is-active" : ""}`}
                aria-label="Memos"
                aria-pressed={inMemos}
                onClick={() => setPreference("sidebar_view", inMemos ? "files" : "memos")}
              >
                <Zap size={16} aria-hidden="true" />
                <span>闪念</span>
              </button>
              <button
                type="button"
                className={`mobile-dock__todo ${inTodos ? "is-active" : ""}`}
                aria-label="Todos"
                aria-pressed={inTodos}
                onClick={() => setPreference("sidebar_view", inTodos ? "files" : "todos")}
              >
                <ListTodo size={16} aria-hidden="true" />
                <span>待办</span>
              </button>
            </>
          ) : null}

          <button
            type="button"
            className="mobile-dock__search"
            aria-label="Search"
            onClick={() => setQuickFindOpen(true)}
          >
            <Search size={17} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="mobile-dock__add"
            aria-label="新建"
            disabled={!writable}
            aria-haspopup={inMemos || inTodos ? undefined : "dialog"}
            aria-expanded={inMemos || inTodos ? undefined : newSheetOpen}
            onClick={() => {
              if (inMemos) focusMemoComposer();
              else if (inTodos) focusTodoComposer();
              else setNewSheetOpen(true);
            }}
          >
            <Plus size={18} aria-hidden="true" />
          </button>
        </nav>
      </div>

      <BottomSheet
        open={newSheetOpen}
        label="新建"
        title="新建内容"
        size="auto"
        onClose={() => setNewSheetOpen(false)}
      >
        <MenuList label="新建" autoFocus>
          <MenuItem icon={<FileText size={16} />} label="页面" disabled={!writable} onSelect={() => createIn("document")} />
          <MenuItem icon={<Table2 size={16} />} label="数据库" disabled={!writable} onSelect={() => createIn("database")} />
          <MenuItem icon={<AppWindow size={16} />} label="小应用" disabled={!writable} onSelect={() => createIn("app")} />
        </MenuList>
      </BottomSheet>
    </>
  );
}
