import { Globe, Maximize2, Menu, MessagesSquare, Search, UserPlus } from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { BottomSheet } from "../../components/BottomSheet";
import { FullscreenExitPill } from "../../components/FullscreenExitPill";
import { useLayer } from "../../components/layer-stack";
import { useUi, useThemeAttribute } from "../../app/ui-context";
import { imeComposing } from "../../core/keyboard";
import type { NotePage, StoredFile } from "../../core/types";
import { downloadFileName } from "../../core/files";
import { useFold } from "../../hooks/useFold";
import { githubMessages, type GithubResult } from "../../core/github-auth";
import { api, ApiError, errorMessage } from "../account/api";
import { PageProperties, SidePeek, usePeekLayout } from "../database/SidePeek";
import { DocumentEditor } from "../editor/DocumentEditor";
import { clearLanding, LAND_EVENT, requestLanding } from "../editor/landing";
import { pageIcon } from "../editor/page-decoration";
import { buildTree, type PageTree } from "../sidebar/tree";
import {
  PUBLIC_NAV_KEY_LARGE_STEP,
  PUBLIC_NAV_KEY_STEP,
  PUBLIC_NAV_MIN_WIDTH,
  clampPublicNavWidth,
  clearPublicNavWidth,
  measurePublicNavNaturalWidth,
  publicNavMaxWidth,
  readPublicNavWidth,
  resolvePublicNavWidth,
  writePublicNavWidth,
} from "./public-nav-width";
import type { PublicShareMeta, PublicViewerState } from "./PublicJoinModal";
import type { PublicSearchSelection } from "./PublicSearch";
import { PublicWorkspaceHost } from "./PublicWorkspaceHost";
import { ReaderInline, ReaderPageIcon, titleOf, type ReaderContext } from "./reader";
import { buildQuoteSnapshot, normalizeChatMode, supportsPageChat } from "../../core/page-chat";
import type { ChatPageCandidate, ChatQuoteDraft } from "../chat/PageChatDrawer";
import "./public-reader.css";

const DatabaseSheet = lazy(() => import("../database/DatabasePage").then((module) => ({ default: module.DatabaseSheet })));
const CanvasPage = lazy(() => import("../canvas/CanvasPage").then((module) => ({ default: module.CanvasPage })));
const TypstPage = lazy(() => import("../editor/typst/TypstPage").then((module) => ({ default: module.TypstPage })));
const SlidesPage = lazy(() => import("../editor/slides/SlidesPage").then((module) => ({ default: module.SlidesPage })));
const AppSurface = lazy(() => import("../artifact/AppSurface").then((module) => ({ default: module.AppSurface })));
const PublicChatHost = lazy(() => import("./PublicChatHost").then((module) => ({ default: module.PublicChatHost })));
const PublicJoinModal = lazy(() => import("./PublicJoinModal").then((module) => ({ default: module.PublicJoinModal })));
const PublicSearch = lazy(() => import("./PublicSearch").then((module) => ({ default: module.PublicSearch })));
const FilePreviewModal = lazy(() => import("../editor/FilePreviewModal").then((module) => ({ default: module.FilePreviewModal })));

function readInlinePublicBootstrap(expectedToken: string): PublicDocument | null {
  if (typeof window === "undefined" || !expectedToken) return null;
  const el = window.document.getElementById("heinote-public-bootstrap");
  if (!el) return null;
  const raw = el.textContent ?? "";
  el.remove();
  if (!raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as PublicDocument;
    if (!parsed || !Array.isArray(parsed.pages) || !parsed.share) return null;
    const matched = parsed.share.token === expectedToken
      || (parsed.share.slug && parsed.share.slug.toLowerCase() === expectedToken.toLowerCase());
    return matched ? parsed : null;
  } catch {
    return null;
  }
}

interface PublicDocument {
  title: string;
  pages: NotePage[];
  share: PublicShareMeta;
  viewer: PublicViewerState;
}
function selectedPage(): string {
  if (typeof window === "undefined") return "";
  const queryPage = new URLSearchParams(window.location.search).get("page");
  if (queryPage) return queryPage;
  return new URLSearchParams(window.location.hash.slice(1)).get("page") ?? "";
}
function selectedChatMessage(): string | null { return new URLSearchParams(window.location.hash.slice(1)).get("chat"); }
function tokenFromPath(): string {
  const match = window.location.pathname.match(/^\/s\/([^/]+)\/?$/);
  if (!match) return "";
  try { return decodeURIComponent(match[1]); } catch { return ""; }
}
function buildPublicPageHref(id: string, rootId: string | undefined, token: string, siteRoot: boolean): string {
  const base = siteRoot ? "/" : `/s/${encodeURIComponent(token)}`;
  if (!id || (rootId && id === rootId)) return base;
  return `${base}?page=${encodeURIComponent(id)}`;
}
/** A stored file's bytes on the public route, keyed by its path. */
function fileHref(file: { path: string }, token: string): string {
  return `/api/public/${encodeURIComponent(token)}/files?path=${encodeURIComponent(file.path)}`;
}
function searchShortcutLabel(): string {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)
    ? "⌘K"
    : "Ctrl K";
}

/** One level of the public page list: each row, then the rows it holds,
 *  nested so their indent says where they live. On a narrow screen the
 *  branch box goes away and the rows read flat, in the same order. */
function NavBranch({
  pages,
  tree,
  active,
  context,
  onSelectPage,
}: {
  pages: NotePage[];
  tree: PageTree;
  active: string;
  context: ReaderContext;
  onSelectPage(id: string): void;
}) {
  return <>
    {pages.map((page) => {
      const title = titleOf(page);
      const href = context.pageHref?.(page.id) ?? `#page=${encodeURIComponent(page.id)}`;
      return (
        <div key={page.id} className="public-reader__nav-item">
          <a
            href={href}
            title={title}
            aria-current={page.id === active ? "page" : undefined}
            onClick={(event) => {
              if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              onSelectPage(page.id);
            }}
          >
            <ReaderPageIcon page={page} context={context} size={15} />
            <span className="public-reader__nav-label">{title}</span>
          </a>
          {(tree.children.get(page.id)?.length ?? 0) > 0 ? (
            <div className="public-reader__nav-branch">
              <NavBranch pages={tree.children.get(page.id)!} tree={tree} active={active} context={context} onSelectPage={onSelectPage} />
            </div>
          ) : null}
        </div>
      );
    })}
  </>;
}

function PublicShareShell({
  token,
  siteRoot,
  document,
  pagesMap,
  root,
  active,
  tree,
  listedCount,
  context,
  mobile,
  fullscreen,
  onEnterFullscreen,
  onExitFullscreen,
  navOpen,
  onOpenNav,
  onCloseNav,
  onSelectPage,
  searchOpen,
  onOpenSearch,
  onCloseSearch,
  onSelectSearchHit,
  onOpenJoin,
  chatVisible,
  chatOpen,
  chatDocked,
  chatPanel,
  chatCount,
  onToggleChat,
  onCloseChat,
  onQuoteInChat,
  onOpenChatFromQuote,
}: {
  token: string;
  siteRoot: boolean;
  document: PublicDocument;
  pagesMap: Map<string, NotePage>;
  root: NotePage;
  active: NotePage;
  tree: PageTree | undefined;
  listedCount: number;
  context: ReaderContext;
  mobile: boolean;
  fullscreen: boolean;
  onEnterFullscreen(): void;
  onExitFullscreen(): void;
  navOpen: boolean;
  onOpenNav(): void;
  onCloseNav(): void;
  onSelectPage(id: string): void;
  searchOpen: boolean;
  onOpenSearch(): void;
  onCloseSearch(): void;
  onSelectSearchHit(hit: PublicSearchSelection, query: string): void;
  onOpenJoin(): void;
  chatVisible: boolean;
  chatOpen: boolean;
  chatDocked: boolean;
  chatPanel?: ReactNode;
  chatCount: number;
  onToggleChat(): void;
  onCloseChat(): void;
  onQuoteInChat?(quote: ChatQuoteDraft): void;
  onOpenChatFromQuote?(messageId: string): void;
}) {
  const { peekPageId, closePeek } = useUi();
  const [shellEl, setShellEl] = useState<HTMLElement | null>(null);
  const [navEl, setNavEl] = useState<HTMLElement | null>(null);
  const [surfaceEl, setSurfaceEl] = useState<HTMLDivElement | null>(null);
  const [shellWidth, setShellWidth] = useState(0);
  const [measuredNavWidth, setMeasuredNavWidth] = useState<number | null>(null);
  const [manualNavWidth, setManualNavWidth] = useState<number | null>(() => readPublicNavWidth(token));
  const [resizingNav, setResizingNav] = useState(false);
  const stopNavDragRef = useRef<(() => void) | null>(null);

  useEffect(() => () => { stopNavDragRef.current?.(); }, []);

  useLayoutEffect(() => {
    if (!shellEl) return;
    const measure = () => setShellWidth(Math.round(shellEl.clientWidth));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(shellEl);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [shellEl]);

  const isApp = active.kind === "app";
  const isCanvas = active.kind === "canvas";
  const isTypst = active.kind === "typst";
  const isSlides = active.kind === "slides";
  const isDatabase = active.kind === "database";
  const isDatabaseRow = Boolean(active.parent_id && pagesMap.get(active.parent_id)?.kind === "database");
  const hasNav = Boolean(tree && listedCount > 1);
  const hasDesktopNav = hasNav && !mobile && !fullscreen;

  useLayoutEffect(() => {
    if (!hasDesktopNav || !navEl) return;
    const measured = measurePublicNavNaturalWidth(navEl);
    if (measured !== null) setMeasuredNavWidth(measured);
  }, [hasDesktopNav, navEl, tree]);

  useEffect(() => {
    if (!hasDesktopNav || !navEl) return;
    const fonts = typeof window !== "undefined" ? window.document.fonts : undefined;
    if (!fonts?.ready) return;
    let cancelled = false;
    void fonts.ready.then(() => {
      if (cancelled) return;
      const measured = measurePublicNavNaturalWidth(navEl);
      if (measured !== null) setMeasuredNavWidth(measured);
    });
    return () => { cancelled = true; };
  }, [hasDesktopNav, navEl, tree]);

  const effectiveViewportWidth = shellWidth > 0
    ? shellWidth
    : (typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1280);
  const resolvedNavWidth = resolvePublicNavWidth({
    manualWidth: manualNavWidth,
    measuredWidth: measuredNavWidth,
    viewportWidth: effectiveViewportWidth,
  });
  const navWidth = hasDesktopNav ? resolvedNavWidth : 0;
  const manualNavMax = publicNavMaxWidth(effectiveViewportWidth, "manual");
  const peek = usePeekLayout(shellEl, navWidth);
  const peekOpen = Boolean(peekPageId && pagesMap.has(peekPageId));
  const prevPeekOpenRef = useRef(peekOpen);
  const prevChatOpenRef = useRef(chatOpen);
  useEffect(() => {
    const peekJustOpened = peekOpen && !prevPeekOpenRef.current;
    const chatJustOpened = chatOpen && !prevChatOpenRef.current;
    prevPeekOpenRef.current = peekOpen;
    prevChatOpenRef.current = chatOpen;
    if (peekJustOpened && chatOpen) onCloseChat();
    else if (chatJustOpened && peekOpen) closePeek();
  }, [chatOpen, closePeek, onCloseChat, peekOpen]);
  const peekDocked = !mobile && peekOpen && peek.docked && !chatDocked;

  const resetNavWidth = useCallback(() => {
    setManualNavWidth(null);
    clearPublicNavWidth(token);
  }, [token]);

  const onNavResizeStart = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    if (!navEl || !shellEl) return;
    stopNavDragRef.current?.();
    const startX = event.clientX;
    const startWidth = navEl.getBoundingClientRect().width;
    const liveViewportWidth = shellEl.clientWidth || window.innerWidth;
    let width = startWidth;
    let finished = false;
    setResizingNav(true);
    shellEl.classList.add("is-resizing-nav");
    const onMove = (move: PointerEvent) => {
      width = clampPublicNavWidth(startWidth + move.clientX - startX, liveViewportWidth, "manual");
      const rounded = Math.round(width);
      shellEl.style.setProperty("--public-nav-w", `${rounded}px`);
      shellEl.style.setProperty("--pane-left", `${rounded}px`);
    };
    const cleanup = () => {
      if (finished) return;
      finished = true;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      shellEl.classList.remove("is-resizing-nav");
      if (stopNavDragRef.current === onCancel) stopNavDragRef.current = null;
      setResizingNav(false);
    };
    const onCancel = () => {
      cleanup();
      const fallback = Math.round(navWidth);
      shellEl.style.setProperty("--public-nav-w", `${fallback}px`);
      shellEl.style.setProperty("--pane-left", `${fallback}px`);
    };
    const onUp = () => {
      cleanup();
      const committed = Math.round(width);
      if (Math.abs(committed - Math.round(startWidth)) >= 1) {
        setManualNavWidth(committed);
        writePublicNavWidth(token, committed);
      } else {
        const fallback = Math.round(navWidth);
        shellEl.style.setProperty("--public-nav-w", `${fallback}px`);
        shellEl.style.setProperty("--pane-left", `${fallback}px`);
      }
    };
    stopNavDragRef.current = onCancel;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  }, [navEl, navWidth, shellEl, token]);

  const onNavResizeKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      resetNavWidth();
      return;
    }
    const step = event.shiftKey ? PUBLIC_NAV_KEY_LARGE_STEP : PUBLIC_NAV_KEY_STEP;
    let next: number | null = null;
    if (event.key === "ArrowLeft") next = navWidth - step;
    else if (event.key === "ArrowRight") next = navWidth + step;
    else if (event.key === "Home") next = PUBLIC_NAV_MIN_WIDTH;
    else if (event.key === "End") next = manualNavMax;
    if (next === null) return;
    event.preventDefault();
    const committed = clampPublicNavWidth(next, effectiveViewportWidth, "manual");
    setManualNavWidth(committed);
    writePublicNavWidth(token, committed);
  }, [effectiveViewportWidth, manualNavMax, navWidth, resetNavWidth, token]);

  useEffect(() => {
    if (surfaceEl) surfaceEl.scrollTop = 0;
  }, [active.id, surfaceEl]);

  const shellStyle = {
    "--peek-w": `${peek.width}px`,
    "--pane-left": `${navWidth}px`,
    "--public-nav-w": `${navWidth}px`,
  } as CSSProperties;

  const isSiteMode = document.share.presentation === "site";
  const isRootPage = active.id === root.id;
  const rootHref = buildPublicPageHref(root.id, root.id, token, siteRoot);

  return (
    <main
      ref={setShellEl}
      style={shellStyle}
      className={[
        "public-reader",
        isSiteMode ? "public-reader--site" : "",
        isApp ? "public-reader--app" : "",
        isCanvas ? "public-reader--canvas" : "",
        isTypst ? "public-reader--canvas" : "",
        isSlides ? "public-reader--canvas" : "",
        isDatabase ? "public-reader--db" : "",
        fullscreen ? "public-reader--fullscreen" : "",
      ].filter(Boolean).join(" ")}
    >
      <header className="public-reader__head">
        {isSiteMode ? (
          <a
            href={rootHref}
            className="public-reader__brand public-reader__brand--site"
            onClick={(event) => {
              if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              onSelectPage(root.id);
            }}
          >
            {pageIcon(root) ? <ReaderPageIcon page={root} context={context} size={18} /> : null}
            <span>{titleOf(root)}</span>
          </a>
        ) : (
          <a href="/" className="public-reader__brand">HeiNote</a>
        )}
        {(isApp || isCanvas || isTypst || isSlides) && (!isSiteMode || !isRootPage) ? (
          <h1 className="public-reader__head-title">
            {pageIcon(active) ? <ReaderPageIcon page={active} context={context} size={18} /> : null}
            <span>{active.title_content?.length ? <ReaderInline content={active.title_content} context={context} /> : titleOf(active)}</span>
          </h1>
        ) : null}
        {!isSiteMode ? (
          <span className="public-reader__badge"><Globe size={14} aria-hidden="true" />公开阅读</span>
        ) : (
          <span className="public-reader__spacer" aria-hidden="true" />
        )}
        {hasNav ? (
          <button
            type="button"
            className="public-reader__search-btn"
            aria-label="搜索公开页面"
            onClick={onOpenSearch}
          >
            <Search size={14} aria-hidden="true" />
            <span>搜索</span>
            <kbd aria-hidden="true">{searchShortcutLabel()}</kbd>
          </button>
        ) : null}
        <button
          type="button"
          className="public-reader__fullscreen-btn"
          aria-label="全屏视图"
          onClick={onEnterFullscreen}
        >
          <Maximize2 size={14} aria-hidden="true" />
          <span>全屏</span>
        </button>
        {chatVisible ? (
          <button
            type="button"
            className={`public-reader__chat-btn ${chatOpen ? "is-active" : ""}`}
            aria-label="页面讨论"
            aria-pressed={chatOpen}
            onClick={onToggleChat}
          >
            <MessagesSquare size={14} aria-hidden="true" />
            <span>讨论{chatCount > 0 ? ` (${chatCount})` : ""}</span>
          </button>
        ) : null}
        {document.viewer.membership !== "none" ? (
          <a
            className="public-reader__join-btn public-reader__join-btn--member"
            href={`/?page=${encodeURIComponent(active.id)}`}
          >
            {document.viewer.membership === "viewer" ? "在工作区打开" : "前往编辑"}
          </a>
        ) : !isSiteMode && document.viewer.joinRequest?.status === "pending" ? (
          <button
            type="button"
            className="public-reader__join-btn public-reader__join-btn--pending"
            onClick={onOpenJoin}
          >
            已申请 · 等待批准
          </button>
        ) : !isSiteMode && document.share.allowJoin ? (
          <button
            type="button"
            className="public-reader__join-btn"
            onClick={onOpenJoin}
          >
            <UserPlus size={14} aria-hidden="true" />
            <span>加入共建</span>
          </button>
        ) : null}
      </header>
      {fullscreen ? <FullscreenExitPill onExit={onExitFullscreen} /> : null}
      <div className={`public-reader__stage${hasDesktopNav ? " public-reader__stage--with-nav" : ""}${chatDocked ? " public-reader__stage--chat" : ""}${peekDocked ? " public-reader__stage--peek" : ""}`}>
        {hasDesktopNav && tree ? (
          <div className={`public-reader__nav-pane${resizingNav ? " is-resizing" : ""}`}>
            <nav ref={setNavEl} className="public-reader__nav" aria-label="公开页面">
              <NavBranch pages={tree.roots} tree={tree} active={active.id} context={context} onSelectPage={onSelectPage} />
            </nav>
            <div
              className={`public-reader__nav-resize${resizingNav ? " is-dragging" : ""}`}
              role="separator"
              tabIndex={0}
              aria-label="调整目录宽度"
              aria-orientation="vertical"
              aria-valuemin={PUBLIC_NAV_MIN_WIDTH}
              aria-valuemax={manualNavMax}
              aria-valuenow={Math.round(navWidth)}
              onPointerDown={onNavResizeStart}
              onDoubleClick={resetNavWidth}
              onKeyDown={onNavResizeKeyDown}
            />
          </div>
        ) : null}
        <div ref={setSurfaceEl} className="public-reader__surface scroller">
          {isApp ? (
            <article
              key={active.id}
              className={`public-reader__document public-reader__document--app${mobile && hasNav ? " public-reader__document--with-mobile-pill" : ""}`}
              aria-label={titleOf(active)}
            >
              {active.app?.enabled
                ? (
                  <Suspense fallback={<p className="public-reader__status account-muted" role="status">正在加载应用…</p>}>
                    <AppSurface page={active} shareToken={token} fill />
                  </Suspense>
                )
                : <p className="public-reader__app-empty account-muted">小应用尚未启用。</p>}
            </article>
          ) : isCanvas ? (
            <article
              key={active.id}
              className={`public-reader__document public-reader__document--canvas${mobile && hasNav ? " public-reader__document--with-mobile-pill" : ""}`}
              aria-label={titleOf(active)}
            >
              <Suspense fallback={<p className="public-reader__status account-muted" role="status">正在加载画布…</p>}>
                <CanvasPage
                  page={{ ...active, block_tree: active.block_tree ?? { by_id: {} } }}
                  readOnly
                  shareToken={token}
                />
              </Suspense>
            </article>
          ) : isTypst ? (
            <article
              key={active.id}
              className={`public-reader__document public-reader__document--canvas${mobile && hasNav ? " public-reader__document--with-mobile-pill" : ""}`}
              aria-label={titleOf(active)}
            >
              <Suspense fallback={<p className="public-reader__status account-muted" role="status">正在加载 Typst 文档…</p>}>
                <TypstPage
                  page={{ ...active, block_tree: active.block_tree ?? { by_id: {} } }}
                  readOnly
                  shareToken={token}
                />
              </Suspense>
            </article>
          ) : isSlides ? (
            <article
              key={active.id}
              className={`public-reader__document public-reader__document--canvas${mobile && hasNav ? " public-reader__document--with-mobile-pill" : ""}`}
              aria-label={titleOf(active)}
            >
              <Suspense fallback={<p className="public-reader__status account-muted" role="status">正在加载演示文稿…</p>}>
                <SlidesPage
                  page={{ ...active, block_tree: active.block_tree ?? { by_id: {} } }}
                  readOnly
                  shareToken={token}
                />
              </Suspense>
            </article>
          ) : isDatabase ? (
            <div
              key={active.id}
              className={`public-reader__document public-reader__document--wide public-reader__document--db${mobile && hasNav ? " public-reader__document--with-mobile-pill" : ""}`}
            >
              <Suspense fallback={<p className="public-reader__status account-muted" role="status">正在加载数据库…</p>}>
                <DatabaseSheet database={active} readOnly />
              </Suspense>
            </div>
          ) : (
            <div
              key={active.id}
              className={`public-reader__document${mobile && hasNav ? " public-reader__document--with-mobile-pill" : ""}`}
            >
              <DocumentEditor
                key={active.id}
                page={active}
                readOnly
                properties={isDatabaseRow ? <PageProperties page={active} /> : undefined}
                chatVisible={chatVisible}
                chatOpen={chatOpen}
                onQuoteInChat={onQuoteInChat}
                onOpenChatFromQuote={onOpenChatFromQuote}
              />
            </div>
          )}
        </div>
        {peekDocked ? <SidePeek docked width={peek.width} pane={peek.pane} onResize={peek.resize} /> : null}
        {chatDocked ? chatPanel : null}
        {!peekDocked ? <SidePeek docked={false} width={peek.width} pane={peek.pane} onResize={peek.resize} /> : null}
        {mobile && hasNav && tree ? (
          <>
            <div className="public-mobile-pill-wrap">
              <button
                type="button"
                className="public-mobile-pill"
                aria-label="打开公开页面目录"
                aria-expanded={navOpen}
                onClick={onOpenNav}
              >
                <Menu size={16} aria-hidden="true" />
                <span>目录 · {document.title || titleOf(active)}</span>
              </button>
            </div>
            <BottomSheet open={navOpen} label="公开页面" title={document.title || "公开页面"} size="tall" onClose={onCloseNav}>
              <nav className="public-reader__nav public-reader__nav--sheet" aria-label="公开页面" onClick={onCloseNav}>
                <NavBranch pages={tree.roots} tree={tree} active={active.id} context={context} onSelectPage={onSelectPage} />
              </nav>
            </BottomSheet>
          </>
        ) : null}
      </div>
      {hasNav && searchOpen ? (
        <Suspense fallback={null}>
          <PublicSearch
            open={searchOpen}
            token={token}
            chatEnabled={normalizeChatMode(document.share.chatMode) !== "hidden"}
            pages={document.pages}
            tree={tree}
            context={context}
            onClose={onCloseSearch}
            onSelect={onSelectSearchHit}
          />
        </Suspense>
      ) : null}
    </main>
  );
}

/** Standalone public route. It does not require a workspace or a session. */
export function PublicShare({ token: tokenProp, siteRoot = false }: { token?: string; siteRoot?: boolean } = {}) {
  const token = tokenProp ?? tokenFromPath();
  const initialBootstrapRef = useRef<{ token: string; doc: PublicDocument | null } | null>(null);
  if (initialBootstrapRef.current === null) {
    initialBootstrapRef.current = { token, doc: readInlinePublicBootstrap(token) };
  }
  const [document, setDocument] = useState<PublicDocument | null>(() => initialBootstrapRef.current?.doc ?? null);
  useThemeAttribute("system");

  const [loading, setLoading] = useState(() => !initialBootstrapRef.current?.doc);
  const [error, setError] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  const [revision, setRevision] = useState(0);
  const [pageId, setPageId] = useState(selectedPage);
  const [navOpen, setNavOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [joinOpen, setJoinOpen] = useState(false);
  const [previewingFile, setPreviewingFile] = useState<StoredFile | null>(null);
  const [joinPurpose, setJoinPurpose] = useState<"join" | "chat">("join");
  const [chatOpen, setChatOpen] = useState(() => Boolean(selectedChatMessage()));
  const [chatTargetMsgId, setChatTargetMsgId] = useState<string | null>(selectedChatMessage);
  const [chatTargetNonce, setChatTargetNonce] = useState(0);
  const [chatInitialQuote, setChatInitialQuote] = useState<ChatQuoteDraft | null>(null);
  const [viewerVersion, setViewerVersion] = useState(0);
  const [autoJoinPending, setAutoJoinPending] = useState(false);
  const [autoJoinError, setAutoJoinError] = useState("");
  const [githubSignupTicket, setGithubSignupTicket] = useState<string | null>(null);
  const [githubNotice, setGithubNotice] = useState<GithubResult | null>(null);
  const parsedQueryRef = useRef(false);
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const mobile = useFold();
  const [canDockChatWidth, setCanDockChatWidth] = useState(
    () => typeof window === "undefined" || window.innerWidth >= 860,
  );
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(min-width: 860px)");
    const sync = () => setCanDockChatWidth(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  useEffect(() => {
    if (parsedQueryRef.current || typeof window === "undefined") return;
    parsedQueryRef.current = true;
    const params = new URLSearchParams(window.location.search);
    const wantsJoin = params.get("join") === "1";
    const ticket = params.get("github_signup");
    const code = params.get("github");
    if (ticket) {
      setGithubSignupTicket(ticket);
      setJoinOpen(true);
    } else if (code && Object.hasOwn(githubMessages, code)) {
      setGithubNotice(code as GithubResult);
      setJoinOpen(true);
    } else if (wantsJoin) {
      setAutoJoinPending(true);
    }
    if (params.has("join") || params.has("github_signup") || params.has("github")) {
      const url = new URL(window.location.href);
      url.searchParams.delete("join");
      url.searchParams.delete("github_signup");
      url.searchParams.delete("github");
      window.history.replaceState(null, "", url);
    }
  }, []);
  useEffect(() => {
    const changed = () => {
      setPageId(selectedPage());
      const chatMsg = selectedChatMessage();
      if (chatMsg) {
        setChatTargetMsgId(chatMsg);
        setChatOpen(true);
      }
      setNavOpen(false);
      setSearchOpen(false);
    };
    window.addEventListener("hashchange", changed);
    window.addEventListener("popstate", changed);
    return () => {
      window.removeEventListener("hashchange", changed);
      window.removeEventListener("popstate", changed);
    };
  }, []);
  useEffect(() => {
    setSearchOpen(false);
    setJoinOpen(false);
    setAutoJoinError("");
  }, [token]);
  const [liveChatCounts, setLiveChatCounts] = useState<Record<string, number>>({});
  const handleLiveChatCount = useCallback((targetPageId: string, count: number) => {
    setLiveChatCounts((prev) => (prev[targetPageId] === count ? prev : { ...prev, [targetPageId]: count }));
  }, []);
  useEffect(() => {
    if (revision === 0 && initialBootstrapRef.current?.token === token && initialBootstrapRef.current.doc) {
      // Initial document was already hydrated from SSR bootstrap JSON; skip duplicate round-trip.
      initialBootstrapRef.current = { token, doc: null };
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setDocument(null);
    setError("");
    setUnavailable(false);
    if (!token) { setError("链接无效"); setUnavailable(true); setLoading(false); return; }
    void api<PublicDocument>(`/api/public/${encodeURIComponent(token)}`, { signal: controller.signal }).then((next) => {
      if (!controller.signal.aborted) setDocument(next);
    }).catch((reason) => {
      if (controller.signal.aborted) return;
      const missing = reason instanceof ApiError && [403, 404, 410].includes(reason.status);
      setUnavailable(missing);
      setError(missing ? "链接已失效，或页面已停止公开。" : errorMessage(reason));
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [token, revision]);

  const refreshDocument = useCallback(async () => {
    if (!token) return;
    const expectedToken = token;
    try {
      const next = await api<PublicDocument>(`/api/public/${encodeURIComponent(token)}`);
      if (tokenRef.current === expectedToken) {
        setDocument(next);
        setViewerVersion((v) => v + 1);
      }
    } catch (reason) {
      if (tokenRef.current !== expectedToken) return;
      if (reason instanceof ApiError && [403, 404, 410].includes(reason.status)) {
        setUnavailable(true);
        setError("链接已失效，或页面已停止公开。");
      }
    }
  }, [token]);

  useEffect(() => {
    if (!document || loading || !autoJoinPending || !token) return;
    setAutoJoinPending(false);
    if (!document.viewer.user || document.viewer.membership !== "none" || document.viewer.joinRequest?.status === "pending" || !document.share.allowJoin) {
      setJoinOpen(true);
      return;
    }
    let note = "";
    try {
      const storageKey = `heinote:share-join-note:${token}`;
      note = window.sessionStorage.getItem(storageKey) ?? "";
      window.sessionStorage.removeItem(storageKey);
    } catch { /* ignore storage restrictions */ }
    void api(`/api/public/${encodeURIComponent(token)}/join-requests`, {
      method: "POST",
      body: JSON.stringify({ note }),
    })
      .catch((reason) => {
        setAutoJoinError(errorMessage(reason));
      })
      .finally(() => {
        void refreshDocument().finally(() => setJoinOpen(true));
      });
  }, [autoJoinPending, document, loading, refreshDocument, token]);

  const isPendingJoin = Boolean(document && document.viewer.membership === "none" && document.viewer.joinRequest?.status === "pending");
  useEffect(() => {
    if (!isPendingJoin || !token) return;
    const check = () => {
      if (window.document.visibilityState === "visible") void refreshDocument();
    };
    window.addEventListener("focus", check);
    window.document.addEventListener("visibilitychange", check);
    const timer = window.setInterval(check, 10_000);
    return () => {
      window.removeEventListener("focus", check);
      window.document.removeEventListener("visibilitychange", check);
      window.clearInterval(timer);
    };
  }, [isPendingJoin, refreshDocument, token]);

  const pagesMap = useMemo(() => new Map((document?.pages ?? []).map((page) => [page.id, page])), [document]);
  const root = document?.pages.find((page) => !page.parent_id || !pagesMap.has(page.parent_id)) ?? document?.pages[0];
  const active = pageId ? pagesMap.get(pageId) ?? root : root;

  const effectiveShareKey = document?.share.slug || token;
  const pageHrefFor = useCallback(
    (id: string) => buildPublicPageHref(id, root?.id, effectiveShareKey, siteRoot),
    [effectiveShareKey, root?.id, siteRoot],
  );

  const context = useMemo<ReaderContext>(() => ({
    pages: pagesMap,
    fileHref: (file) => fileHref(file, token),
    pageHref: (id) => (pagesMap.has(id) ? pageHrefFor(id) : undefined),
    unresolvedPageLabel: "未公开页面",
    onFileClick: (file) => setPreviewingFile(file),
  }), [pageHrefFor, pagesMap, token]);

  const tree = useMemo<PageTree | undefined>(() => (document
    ? buildTree(Object.fromEntries(document.pages.map((page) => [page.id, page])), "name")
    : undefined), [document]);
  const listedCount = tree ? tree.roots.length + [...tree.children.values()].reduce((count, pages) => count + pages.length, 0) : 0;
  const hasNav = Boolean(tree && listedCount > 1);
  useEffect(() => {
    if (!hasNav) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || imeComposing(event)) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      setSearchOpen(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hasNav]);
  useEffect(() => {
    if (!document) return;
    const previous = window.document.title;
    const rootTitle = root ? titleOf(root) : document.title;
    const activeTitle = active ? titleOf(active) : rootTitle;
    if (document.share.presentation === "site") {
      window.document.title = !active || (root && active.id === root.id)
        ? rootTitle
        : `${activeTitle} · ${rootTitle}`;
    } else {
      window.document.title = `${activeTitle} · HeiNote`;
    }
    return () => { window.document.title = previous; };
  }, [active, document, root]);

  const [fullscreen, setFullscreen] = useState(
    () => typeof window !== "undefined" && new URLSearchParams(window.location.search).get("fullscreen") === "1",
  );
  const exitFullscreen = useCallback(() => {
    setFullscreen(false);
    if (typeof window !== "undefined" && window.document.fullscreenElement) {
      void window.document.exitFullscreen().catch(() => undefined);
    }
  }, []);
  useLayer(fullscreen, exitFullscreen, { phase: "bubble" });

  const navigateToPage = useCallback((targetId: string) => {
    const nextUrl = pageHrefFor(targetId);
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (currentUrl !== nextUrl || window.location.hash) {
      window.history.pushState(null, "", nextUrl);
    }
    setPageId(targetId);
    setNavOpen(false);
    setSearchOpen(false);
  }, [pageHrefFor]);

  const handleSelectSearchHit = useCallback((hit: PublicSearchSelection, query: string) => {
    const trimmed = query.trim();
    if (hit.chatMessageId) {
      clearLanding();
      setSearchOpen(false);
      navigateToPage(hit.page.id);
      setChatTargetMsgId(hit.chatMessageId);
      setChatOpen(true);
      return;
    }
    if (hit.blockId) requestLanding(hit.page.id, hit.blockId, trimmed || undefined);
    else clearLanding();
    setSearchOpen(false);
    navigateToPage(hit.page.id);
    if (hit.blockId) {
      window.requestAnimationFrame(() => window.dispatchEvent(new Event(LAND_EVENT)));
    }
  }, [navigateToPage]);

  const publicChatMode = normalizeChatMode(document?.share.chatMode);
  const chatVisible = Boolean(active && supportsPageChat(active.kind) && publicChatMode !== "hidden");
  const publicPageCandidates = useMemo<ChatPageCandidate[]>(
    () => (document?.pages ?? [])
      .filter((p) => supportsPageChat(p.kind))
      .map((p) => ({ id: p.id, title: titleOf(p), icon: p.icon || "" })),
    [document?.pages],
  );
  const activeChatCount = active && active.id in liveChatCounts
    ? liveChatCounts[active.id]!
    : (document?.share.chatCounts?.[active?.id ?? ""] ?? 0);

  if (loading || error || !document || !active) {
    return (
      <main className="public-reader">
        <header className="public-reader__head">
          <a href="/" className="public-reader__brand">HeiNote</a>
          <span className="public-reader__badge"><Globe size={14} aria-hidden="true" />公开阅读</span>
        </header>
        {loading ? <p className="public-reader__status account-muted" role="status">正在加载笔记…</p>
          : error ? <section className="public-reader__status"><h1>{unavailable ? "无法打开此页" : "加载失败"}</h1><p className="account-error" role="alert">{error}</p>
            <button type="button" className="btn btn--outline" onClick={() => setRevision((current) => current + 1)}>重试</button></section>
          : <p className="public-reader__status account-muted">暂无公开内容</p>}
      </main>
    );
  }

  const publicChatDocked = Boolean(chatVisible && chatOpen && !mobile && canDockChatWidth);
  const publicChatDrawer = chatVisible && chatOpen ? (
    <Suspense fallback={null}>
      <PublicChatHost
        token={token}
        open={chatOpen}
        docked={publicChatDocked}
        chatMode={publicChatMode}
        active={active}
        pageTitle={titleOf(active)}
        publicShareUrl={pageHrefFor(active.id)}
        pages={publicPageCandidates}
        viewerVersion={viewerVersion}
        targetMessageId={chatTargetMsgId}
        targetNonce={chatTargetNonce}
        initialQuote={chatInitialQuote}
        onClearTarget={() => setChatTargetMsgId(null)}
        onClose={() => { setChatOpen(false); setChatInitialQuote(null); }}
        onNavigatePage={(targetId) => navigateToPage(targetId)}
        onLocateBlock={(blockId, quotePreview) => {
          requestLanding(active.id, blockId, quotePreview);
          window.requestAnimationFrame(() => window.dispatchEvent(new Event(LAND_EVENT)));
          if (mobile) setChatOpen(false);
        }}
        resolveFileUrl={(file) => fileHref(file, token)}
        onRequestLogin={() => { setAutoJoinError(""); setJoinPurpose("chat"); setJoinOpen(true); }}
        onCountChange={handleLiveChatCount}
      />
    </Suspense>
  ) : null;

  return (
    <PublicWorkspaceHost
      token={token}
      pages={document.pages}
      selectedPageId={active.id}
      onSelectPage={navigateToPage}
    >
      <PublicShareShell
        key={token}
        token={token}
        siteRoot={siteRoot}
        document={document}
        pagesMap={pagesMap}
        root={root ?? active}
        active={active}
        tree={tree}
        listedCount={listedCount}
        context={context}
        mobile={mobile}
        fullscreen={fullscreen}
        onEnterFullscreen={() => setFullscreen(true)}
        onExitFullscreen={exitFullscreen}
        navOpen={navOpen}
        onOpenNav={() => setNavOpen(true)}
        onCloseNav={() => setNavOpen(false)}
        onSelectPage={navigateToPage}
        searchOpen={searchOpen}
        onOpenSearch={() => setSearchOpen(true)}
        onCloseSearch={() => setSearchOpen(false)}
        onSelectSearchHit={handleSelectSearchHit}
        onOpenJoin={() => { setAutoJoinError(""); setJoinPurpose("join"); setJoinOpen(true); }}
        chatVisible={chatVisible}
        chatOpen={chatOpen}
        chatDocked={publicChatDocked}
        chatPanel={publicChatDrawer}
        chatCount={activeChatCount}
        onToggleChat={() => setChatOpen((v) => !v)}
        onCloseChat={() => { setChatOpen(false); setChatInitialQuote(null); }}
        onQuoteInChat={chatVisible && publicChatMode === "open" ? (quote) => {
          setChatInitialQuote({
            ...quote,
            snapshot: buildQuoteSnapshot(active, quote.blockId, quote.preview),
          });
          setChatOpen(true);
        } : undefined}
        onOpenChatFromQuote={chatVisible ? (messageId) => {
          setChatTargetMsgId(messageId);
          setChatTargetNonce(Date.now() + Math.random());
          setChatOpen(true);
        } : undefined}
      />
      {!publicChatDocked ? publicChatDrawer : null}
      {joinOpen ? (
        <Suspense fallback={null}>
          <PublicJoinModal
            open={joinOpen}
            purpose={joinPurpose}
            token={token}
            pageTitle={document.title || titleOf(active)}
            activePageId={active.id}
            share={document.share}
            viewer={document.viewer}
            githubSignupTicket={githubSignupTicket}
            githubNotice={githubNotice}
            initialError={autoJoinError}
            onClearGithubSignup={() => setGithubSignupTicket(null)}
            onClearGithubNotice={() => setGithubNotice(null)}
            onRefresh={refreshDocument}
            onClose={() => { setAutoJoinError(""); setJoinOpen(false); }}
          />
        </Suspense>
      ) : null}
      {previewingFile ? (
        <Suspense fallback={null}>
          <FilePreviewModal
            file={previewingFile}
            streamUrl={fileHref(previewingFile, token)}
            downloadUrl={`${fileHref(previewingFile, token)}&download=1&name=${encodeURIComponent(downloadFileName(previewingFile))}`}
            onClose={() => setPreviewingFile(null)}
          />
        </Suspense>
      ) : null}
    </PublicWorkspaceHost>
  );
}
