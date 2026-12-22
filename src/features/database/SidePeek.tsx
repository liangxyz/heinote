import "../../styles/panel.css";
import "./side-peek.css";
import { ChevronsDown, ChevronsRight, ChevronsUp, Link as LinkIcon, Maximize2, Redo2, Undo2, X } from "lucide-react";
import {
  Suspense,
  lazy,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useActiveEditSurface } from "../../app/edit-surface";
import { LinkSurfaceContext, type LinkSurface } from "../../app/link-surface";
import { BottomSheet } from "../../components/BottomSheet";
import { useLayer } from "../../components/layer-stack";
import { Tooltip } from "../../components/Tooltip";
import { useCopyPageLink } from "../../hooks/useCopyPageLink";
import { useFold } from "../../hooks/useFold";
import { useMountTransition } from "../../hooks/useMountTransition";
import { pageName } from "../../core/block-tree";
import type { NotePage } from "../../core/types";
import { useWorkspace, type PagePatch } from "../../app/workspace-context";
import { useUi } from "../../app/ui-context";
import { AppSurface } from "../artifact/AppSurface";
import { DocumentEditor } from "../editor/DocumentEditor";
import { PageActions } from "../topbar/PageActions";

const PEEK_LINK_SURFACE: LinkSurface = { kind: "peek" };

const AppPage = lazy(() => import("../artifact/AppPage").then((module) => ({ default: module.AppPage })));
const CanvasPage = lazy(() => import("../canvas/CanvasPage").then((module) => ({ default: module.CanvasPage })));
const TypstPage = lazy(() => import("../editor/typst/TypstPage").then((module) => ({ default: module.TypstPage })));
const SlidesPage = lazy(() => import("../editor/slides/SlidesPage").then((module) => ({ default: module.SlidesPage })));
const DatabaseSheet = lazy(() => import("./DatabasePage").then((module) => ({ default: module.DatabaseSheet })));
import { PropertyEditor, PropertyIcon } from "./properties";
import { propertyName, rowValues } from "./database-model";
import { relationPeerMutations } from "./relation";
import { pagePatchMutations } from "../../app/page-mutations";
import { usePage, useWorkspaceState } from "../../app/workspace-store";
import { spaceOfPage } from "../../core/page-tree";
import { useHomedImages } from "./ImageProperty";

const PEEK_EXIT_MS = 180;
/** The narrowest a docked peek gets, and the narrowest the page beside it. */
export const PEEK_MIN = 360;
export const PANE_MIN = 360;
/** Lying over the page, the peek leaves this much of it to press to go back. */
const PEEK_STRIP = 44;
/** Narrower than this, Share is an icon. */
const COMPACT_BELOW = 420;
/** How wide the docked peek was dragged is the reader's, on this device. */
const WIDTH_KEY = "notes.peek.width";

function readWidth(): number | null {
  try {
    const stored = Number(window.localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(stored) && stored > 0 ? stored : null;
  } catch {
    return null;
  }
}

function writeWidth(width: number): void {
  try {
    window.localStorage.setItem(WIDTH_KEY, String(Math.round(width)));
  } catch {
    // Not remembered: the next peek opens at half the pane.
  }
}

export function clampPeekWidth(width: number, pane: number): number {
  return Math.round(Math.min(Math.max(width, PEEK_MIN), Math.max(PEEK_MIN, pane - PANE_MIN)));
}

/** Where the side peek goes in this window: docked beside the page when the
 *  page pane holds both at a readable width, over the page when it does not.
 *  `shell` is the app shell once it is drawn (it is not while the workspace
 *  loads); `paneLeft` is where the page pane starts — the list's track. */
export function usePeekLayout(shell: HTMLElement | null, paneLeft: number) {
  const [shellWidth, setShellWidth] = useState(0);
  const [stored, setStored] = useState<number | null>(readWidth);
  useLayoutEffect(() => {
    if (!shell) return;
    const measure = () => setShellWidth(Math.round(shell.clientWidth));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(shell);
    return () => observer.disconnect();
  }, [shell]);
  const pane = Math.max(0, shellWidth - paneLeft);
  const docked = pane >= PEEK_MIN + PANE_MIN;
  const width = docked ? clampPeekWidth(stored ?? Math.round(pane * 0.46), pane) : Math.max(0, pane - PEEK_STRIP);
  return {
    docked,
    width,
    pane,
    resize: (next: number) => {
      const clamped = clampPeekWidth(next, pane);
      setStored(clamped);
      writeWidth(clamped);
    },
  };
}

/** A database row's properties, set in the page between its title and its
 *  body — Notion's arrangement, so the row reads as one page. */
export function PageProperties({ page }: { page: NotePage }) {
  const { updatePage: writePage, canEdit, commitWrites, document, platform } = useWorkspace();
  const updatePage = (pageId: string, patch: PagePatch) => { if (canEdit(pageId)) writePage(pageId, patch); };
  const database = usePage(page.parent_id)?.database;
  const properties = database?.properties ?? [];
  const author = platform?.bootstrap.user.displayName ?? "";
  /** A relation cell writes its mirror's cells with it, in the same commit. */
  const setValue = (property: (typeof properties)[number], next: string) => {
    const pages = document?.state.pages ?? {};
    if (property.type === "relation" && canEdit(page.id)) {
      const peer = relationPeerMutations(pages, author, property, page.id, page.properties?.[property.id] ?? "", next);
      const mutations = pagePatchMutations(pages, author, page.id, rowValues(page, { [property.id]: next }));
      if (peer && (peer.target.id === page.parent_id || canEdit(peer.target.id))) mutations.push(...peer.mutations);
      commitWrites(mutations);
      return;
    }
    updatePage(page.id, rowValues(page, { [property.id]: next }));
  };
  const space = useWorkspaceState((state) => spaceOfPage(state.pages, page.id));
  useHomedImages([page], properties, space);
  if (!properties.length) return null;
  const values = page.properties ?? {};
  return (
    <div className="page-props" aria-label="Properties">
      {properties.map((property) => (
        <label className="page-props__row" key={property.id} data-type={property.type}>
          <span className="page-props__name"><PropertyIcon property={property} />{propertyName(property)}</span>
          <span className="page-props__value">
            <PropertyEditor
              property={property}
              value={values[property.id] ?? ""}
              row={page}
              allProperties={properties}
              readOnly={!canEdit(page.id)}
              onChange={(next) => setValue(property, next)}
            />
          </span>
        </label>
      ))}
    </div>
  );
}

/** Notion's side peek: a page opened on the right, beside the page it came
 *  from, which stays open and live — a database row pressed, or a link
 *  followed (a page's, a database's, or a block's, which opens as a page of
 *  its own). Press another and the peek follows. It is the real editor, not
 *  a preview: the name, the properties and the whole body are edited in
 *  place, and its bar carries the page's own Share, link, star and ··· menu.
 *  » closes it, putting you back where you were; ⤢ opens it full-page.
 *
 *  Too narrow for two pages side by side, it lies over the page instead,
 *  leaving a strip of it to press to go back. */
export function SidePeek({
  docked,
  width,
  pane,
  onResize,
  onHistory,
}: {
  docked: boolean;
  width: number;
  pane: number;
  onResize(width: number): void;
  /** The peeked page's history: the caller decides where it opens — it
   *  belongs to a row of the page the peek sits on, not that page. */
  onHistory?(): void;
}) {
  const { canEdit, selectPage, loadPages, shareToken, setPreference } = useWorkspace();
  const { peekPageId, closePeek } = useUi();
  const sidebarView = useWorkspaceState((state) => state.preferences.sidebar_view);
  const copyLink = useCopyPageLink();
  const mobile = useFold();
  const activeSurface = useActiveEditSurface();
  const page = usePage(peekPageId);
  // The peeked page's body is pulled in as it opens (UC-48).
  useEffect(() => { if (peekPageId) loadPages([peekPageId]); }, [loadPages, peekPageId]);
  const open = Boolean(page && !page.archived);
  const { mounted, shown } = useMountTransition(open && !mobile && !docked, PEEK_EXIT_MS);
  const panelRef = useRef<HTMLElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  // What it shows outlives the close, so the panel still has something to
  // draw while it slides away.
  const shownPageId = page?.id ?? null;
  const [lastPageId, setLastPageId] = useState<string | null>(shownPageId);
  const lastPage = usePage(lastPageId);
  useEffect(() => {
    if (open && shownPageId) setLastPageId(shownPageId);
  }, [open, shownPageId]);

  /* Opening moves the keyboard into the peek, and closing gives it back to
     whatever had it — the row that was pressed. Another row pressed while it
     is open keeps the first place to go back to. */
  useEffect(() => {
    if (!open || mobile) return;
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      returnFocus.current?.focus({ preventScroll: true });
    };
  }, [mobile, open]);
  useLayoutEffect(() => {
    if (!open || mobile) return;
    // Each page opens at its top.
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    const panel = panelRef.current;
    // A page with a name opens with the panel itself focused, so the keyboard
    // is inside the peek; a new page's editor moves the caret to its title.
    const frame = window.requestAnimationFrame(() => {
      if (panel && !panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [mobile, open, peekPageId]);

  useLayer(open && !mobile, closePeek, { phase: "bubble" });

  /* The seam follows the pointer, written straight to the shell's variable,
     and commits the width on release — as the list's seam does. */
  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const shell = panelRef.current?.closest<HTMLElement>(".app-shell, .public-reader");
    if (!shell) return;
    const startX = event.clientX;
    let next = width;
    shell.classList.add("is-resizing-dock");
    const onMove = (move: PointerEvent) => {
      next = clampPeekWidth(width + startX - move.clientX, pane);
      shell.style.setProperty("--peek-w", `${Math.round(next)}px`);
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      shell.classList.remove("is-resizing-dock");
    };
    const onUp = () => {
      cleanup();
      onResize(next);
    };
    const onCancel = () => {
      cleanup();
      shell.style.setProperty("--peek-w", `${Math.round(width)}px`);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };

  const drawn = open && page ? page : lastPage;
  const title = drawn ? pageName(drawn) : "";

  const peekBody = drawn ? (
    <LinkSurfaceContext.Provider value={PEEK_LINK_SURFACE}>
      {drawn.kind === "database" ? (
        <Suspense fallback={null}><DatabaseSheet database={drawn} readOnly={Boolean(shareToken)} surfaceContainer={mobile ? "peek" : "main"} /></Suspense>
      ) : drawn.kind === "app" ? (
        shareToken ? (
          drawn.app?.enabled
            ? <AppSurface page={drawn} shareToken={shareToken} fill />
            : <p className="public-reader__app-empty account-muted">小应用尚未启用。</p>
        ) : (
          <Suspense fallback={null}><AppPage page={drawn} /></Suspense>
        )
      ) : drawn.block_tree === undefined ? (
        <div className="page-loading" aria-busy="true"><span className="page-loading__line" /><span className="page-loading__line" /><span className="page-loading__line" /></div>
      ) : drawn.kind === "canvas" ? (
        <div style={{ flex: 1, minHeight: 360, display: "flex", height: "100%" }}>
          <Suspense fallback={null}>
            <CanvasPage page={drawn as typeof drawn & { block_tree: NonNullable<typeof drawn.block_tree> }} readOnly={Boolean(shareToken) || !canEdit(drawn.id)} shareToken={shareToken} />
          </Suspense>
        </div>
      ) : drawn.kind === "typst" ? (
        <div style={{ flex: 1, minHeight: 360, display: "flex", height: "100%" }}>
          <Suspense fallback={null}>
            <TypstPage page={drawn as typeof drawn & { block_tree: NonNullable<typeof drawn.block_tree> }} readOnly={Boolean(shareToken) || !canEdit(drawn.id)} shareToken={shareToken} />
          </Suspense>
        </div>
      ) : drawn.kind === "slides" ? (
        <div style={{ flex: 1, minHeight: 360, display: "flex", height: "100%" }}>
          <Suspense fallback={null}>
            <SlidesPage page={drawn as typeof drawn & { block_tree: NonNullable<typeof drawn.block_tree> }} readOnly={Boolean(shareToken) || !canEdit(drawn.id)} shareToken={shareToken} />
          </Suspense>
        </div>
      ) : (
        <DocumentEditor
          key="page"
          page={drawn}
          readOnly={!canEdit(drawn.id)}
          properties={<PageProperties page={drawn} />}
          surfaceContainer={mobile ? "peek" : "main"}
        />
      )}
    </LinkSurfaceContext.Provider>
  ) : null;

  if (mobile) {
    if (!drawn) return null;
    const editingPeek = activeSurface?.container === "peek" && activeSurface.mode !== "selection";
    return (
      <BottomSheet
        open={open}
        label={title || "详情"}
        size="staged"
        escapePhase="bubble"
        className="side-peek--sheet"
        onClose={closePeek}
        header={({ expanded, toggleExpanded }) => (
          <header className="side-peek__head side-peek__head--mobile">
            {editingPeek ? (
              <>
                <button
                  type="button"
                  className="btn topbar__done"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => activeSurface.done()}
                >
                  完成
                </button>
                <div className="side-peek__head-actions">
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="Undo"
                    disabled={!activeSurface.canUndo}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => activeSurface.undo?.()}
                  >
                    <Undo2 size={16} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="Redo"
                    disabled={!activeSurface.canRedo}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => activeSurface.redo?.()}
                  >
                    <Redo2 size={16} />
                  </button>
                  <PageActions page={drawn} compact link onHistory={onHistory} />
                </div>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={expanded ? "恢复半屏" : "展开全屏"}
                  onClick={toggleExpanded}
                >
                  {expanded ? <ChevronsDown size={16} /> : <ChevronsUp size={16} />}
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Open as full page"
                  onClick={() => {
                    if (sidebarView === "memos" || sidebarView === "todos") setPreference("sidebar_view", "files");
                    selectPage(drawn.id);
                    closePeek();
                  }}
                >
                  <Maximize2 size={16} />
                </button>
                <span className="side-peek__spacer" />
                <div className="side-peek__head-actions">
                  {shareToken ? (
                    <button type="button" className="icon-btn" aria-label="Copy link" onClick={() => copyLink(drawn.id)}>
                      <LinkIcon size={16} />
                    </button>
                  ) : (
                    <PageActions page={drawn} compact link onHistory={onHistory} />
                  )}
                  <button type="button" className="icon-btn" aria-label="Close side peek" onClick={closePeek}>
                    <X size={16} />
                  </button>
                </div>
              </>
            )}
          </header>
        )}
      >
        <div ref={scrollRef} className="side-peek__scroll scroller">
          {peekBody}
        </div>
      </BottomSheet>
    );
  }

  if (!drawn || (docked ? !open : !mounted)) return null;
  const activeShown = docked ? open : shown;

  return (
    <>
      {docked ? null : (
        // The strip of the page left showing is a way back, not a control:
        // the close button and Escape are how the keyboard leaves.
        <div className={`side-peek__strip ${shown ? "is-shown" : ""}`} aria-hidden="true" onClick={closePeek} />
      )}
      <aside
        ref={panelRef}
        className={`side-peek ${docked ? "island-dock side-peek--docked" : "side-peek--over"} ${activeShown ? "is-shown" : ""}`}
        aria-label={title}
        tabIndex={-1}
      >
        {docked ? (
          <div
            className="island-dock__seam side-peek__seam"
            role="separator"
            aria-label="Resize the side peek"
            aria-orientation="vertical"
            onPointerDown={startResize}
          />
        ) : null}
        <header className="island-dock__head side-peek__bar">
          <div className="side-peek__bar-left">
            <Tooltip label="Close" hint="Esc">
              <button type="button" className="icon-btn" aria-label="Close side peek" onClick={closePeek}>
                <ChevronsRight size={16} />
              </button>
            </Tooltip>
            <Tooltip label="Open as full page">
              <button
                type="button"
                className="icon-btn"
                aria-label="Open as full page"
                onClick={() => {
                  if (sidebarView === "memos" || sidebarView === "todos") setPreference("sidebar_view", "files");
                  selectPage(drawn.id);
                  closePeek();
                }}
              >
                <Maximize2 size={16} />
              </button>
            </Tooltip>
            {title ? (
              <>
                <span className="side-peek__bar-sep" aria-hidden="true" />
                <span className="side-peek__bar-title" title={title}>{title}</span>
              </>
            ) : null}
          </div>
          <div className="topbar__actions">
            {shareToken ? (
              <Tooltip label="Copy link">
                <button type="button" className="icon-btn" aria-label="Copy link" onClick={() => copyLink(drawn.id)}>
                  <LinkIcon size={16} />
                </button>
              </Tooltip>
            ) : (
              <PageActions page={drawn} compact={width < COMPACT_BELOW} onHistory={onHistory} />
            )}
          </div>
        </header>
        <div ref={scrollRef} className="side-peek__scroll scroller">
          {/* A database is its views, an app its surface — never a page's words. */}
          {peekBody}
        </div>
      </aside>
    </>
  );
}
