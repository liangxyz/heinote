import { CircleAlert, NotebookPen } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { routes } from "../platform/schema";
import { SidePeek, usePeekLayout } from "../features/database/SidePeek";
import { DelegatedTooltip } from "../components/Tooltip";
import { QuickFind } from "../features/quickfind/QuickFind";
import { Sidebar } from "../features/sidebar/Sidebar";
import { DeletePageConfirm } from "../features/sidebar/TrashView";
import { MobileDock } from "../features/mobile/MobileDock";
import { MobileEditBar } from "../features/editor/MobileEditBar";
import { getActiveEditSurface } from "./edit-surface";
import { useSession } from "../features/account/AuthGate";
import { useFold } from "../hooks/useFold";
import { useVisualViewport } from "../hooks/useVisualViewport";
import type { NotePage } from "../core/types";
import { SIDEBAR_RAIL_WIDTH } from "../core/workspace-state";
import { clampSplitRatio, SPLIT_PANE_MIN, type PaneId } from "../core/tab-layout";
import { imeComposing, isApplePlatform } from "../core/keyboard";
import { useLayer } from "../components/layer-stack";
import { useUi } from "./ui-context";
import { pageName } from "../core/block-tree";
import { createId } from "../core/ids";
import { isMarkdownFileName, prepareMarkdownPage } from "../core/markdown-import";
import { readBlobText } from "../core/file-read";
import { descendantCount, inTrash, isPurging, pageAncestry } from "../core/page-tree";
import { useWorkspace } from "./workspace-context";
import { linkedPageId } from "../features/editor/mentions";
import { usePage, useWorkspaceState, useWorkspaceStore } from "./workspace-store";
import { WorkspacePane } from "./WorkspacePane";
import { consumePendingShare } from "../platform/pwa";
import { useClaimDesktopChrome, useDesktopShell } from "../platform/desktop-shell";
import { DesktopTrayStrip } from "../components/DesktopWindowControls";
import { resolveIncomingAppRoute } from "../core/deep-link";
import { useJoinRequestNotifications } from "../features/share/useJoinRequests";
import { subscribeAuthRequests, subscribeDesktopNavigate } from "../collaboration/client";
import { useChatNotifications } from "../features/chat/usePageChat";

/* Sharing, page history, the graph, databases, apps, settings and the admin
   console are loaded the first time they are opened. */
const AccountSettings = lazy(() => import("../features/account/AccountSettings").then((module) => ({ default: module.AccountSettings })));
const ShareDialog = lazy(() => import("../features/share/ShareDialog").then((module) => ({ default: module.ShareDialog })));
const ShareImageDialog = lazy(() => import("../features/export/ShareImageDialog").then((module) => ({ default: module.ShareImageDialog })));
const HistoryPanel = lazy(() => import("../features/history/HistoryPanel").then((module) => ({ default: module.HistoryPanel })));
const WorkspaceChatHost = lazy(() => import("../features/chat/WorkspaceChatHost").then((module) => ({ default: module.WorkspaceChatHost })));
const AdminConsole = lazy(() => import("../features/admin/AdminConsole").then((module) => ({ default: module.AdminConsole })));
const MemoStream = lazy(() => import("../features/memos/MemoStream").then((module) => ({ default: module.MemoStream })));
const TodoWorkspace = lazy(() => import("../features/todos/TodoWorkspace").then((module) => ({ default: module.TodoWorkspace })));

export function App() {
  const {
    selectedPageId, tabLayout, loading, error, preferences, activeSpace, switchSpace, createPage, selectPage, openLocatedPage, goBack, goForward, closeTab, setSplitRatio, setPreference, graphOpen, closeGraph, deletePage, saveNow,
  } = useWorkspace();
  const store = useWorkspaceStore();
  const { user, githubOutcome, clearGithubOutcome } = useSession();
  useJoinRequestNotifications();
  useChatNotifications();
  const {
    quickFindOpen,
    setQuickFindOpen,
    drawerOpen,
    setDrawerOpen,
    sharePageId,
    closeShare,
    shareImagePageId,
    closeShareImage,
    peekPageId,
    closePeek,
    toast,
    adminOpen,
    setAdminOpen,
    closeAdmin,
    historyOpen,
    setHistoryOpen,
    chatOpen,
    setChatOpen,
    openChat,
    accountSettingsOpen,
    accountSettingsNotice,
    accountSettingsSection,
    openAccountSettings,
    closeAccountSettings,
    focusMemoComposer,
    setTodoNav,
    focusTodoComposer,
    setPendingMemoShare,
    importJobs,
    selectedImportId,
    selectImport,
  } = useUi();

  const selectedImportJob = selectedImportId ? (importJobs.find((job) => job.id === selectedImportId) ?? null) : null;
  const prevPageIdRef = useRef(selectedPageId);
  useEffect(() => {
    if (prevPageIdRef.current !== selectedPageId) {
      prevPageIdRef.current = selectedPageId;
      selectImport(null);
    }
  }, [selectImport, selectedPageId]);
  useEffect(() => {
    if (graphOpen) selectImport(null);
  }, [graphOpen, selectImport]);

  useEffect(() => {
    if (!user || !githubOutcome) return;
    openAccountSettings(githubOutcome);
    clearGithubOutcome();
  }, [clearGithubOutcome, githubOutcome, openAccountSettings, user]);
  const seenAgentAuthIdsRef = useRef<Set<string>>(new Set());
  const accountSettingsOpenRef = useRef(accountSettingsOpen);
  accountSettingsOpenRef.current = accountSettingsOpen;
  useEffect(() => {
    if (!user) return;
    seenAgentAuthIdsRef.current.clear();
    return subscribeAuthRequests((pending) => {
      const items = Array.isArray(pending)
        ? pending.filter((entry): entry is { id: string; name: string } => Boolean(entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string"))
        : [];
      const fresh = items.filter((entry) => !seenAgentAuthIdsRef.current.has(entry.id));
      for (const entry of items) seenAgentAuthIdsRef.current.add(entry.id);
      if (fresh.length > 0 && !accountSettingsOpenRef.current) {
        const latest = fresh[fresh.length - 1];
        toast(`「${latest.name || "Agent"}」请求接入小黑笔记`, "info", {
          action: {
            label: "去批准",
            onClick: () => openAccountSettings(null, "tokens"),
          },
        });
      }
    });
  }, [openAccountSettings, toast, user]);
  /* Opened once, the panel stays mounted, so it can slide out as it closes. */
  const [historyUsed, setHistoryUsed] = useState(false);
  useEffect(() => {
    if (historyOpen) setHistoryUsed(true);
  }, [historyOpen]);
  const [chatUsed, setChatUsed] = useState(false);
  useEffect(() => {
    if (chatOpen) setChatUsed(true);
  }, [chatOpen]);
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
  const [historyPreview, setHistoryPreview] = useState<NotePage | null>(null);
  const [surfaceEl, setSurfaceEl] = useState<HTMLElement | null>(null);
  const mobile = useFold();
  const { keyboardOpen } = useVisualViewport(mobile);
  const previousKeyboardOpen = useRef(false);
  useEffect(() => {
    const wasOpen = previousKeyboardOpen.current;
    previousKeyboardOpen.current = keyboardOpen;
    if (!mobile || !wasOpen || keyboardOpen) return;
    const current = getActiveEditSurface();
    if (current && !current.subOverlayOpen) current.done();
  }, [keyboardOpen, mobile]);
  /* Same sum the Sidebar does. The shell only needs it for the width of the
     first track; on mobile there is no rail track at all. */
  const railed = !mobile && preferences.sidebar_collapsed;

  /* The side peek is laid out by the shell: docked beside the page when the
     page pane holds both, over it when it does not. */
  const [shell, setShell] = useState<HTMLDivElement | null>(null);
  const paneLeft = mobile ? 0 : (railed ? SIDEBAR_RAIL_WIDTH : SIDEBAR_RAIL_WIDTH + preferences.sidebar_width) + 8;
  const peek = usePeekLayout(shell, paneLeft);
  /* What the shell draws of the workspace — the open page's kind, whether
     the row in the peek is still there, whether sharing still follows the
     page — each read on its own, so typing redraws none of it. */
  const selectedKind = useWorkspaceState((state) => {
    if (!selectedPageId || isPurging(state.pages, selectedPageId)) return null;
    return state.pages[selectedPageId]?.kind ?? null;
  });
  const [deleting, setDeleting] = useState(false);
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const [splittingRatio, setSplittingRatio] = useState<number | null>(null);
  const mainContainerRef = useRef<HTMLDivElement | null>(null);
  const trashedTitle = useWorkspaceState((state) => (deleteTargetId && state.pages[deleteTargetId] ? pageName(state.pages[deleteTargetId]) || "Untitled" : ""));
  const trashedChildCount = useWorkspaceState((state) => (deleteTargetId ? descendantCount(state.pages, deleteTargetId) : 0));

  const removeTrashedPage = useCallback(async () => {
    if (!deleteTargetId || deleting) return;
    setDeleting(true);
    const target = deleteTargetId;
    setDeleteTargetId(null);
    try { await deletePage(target); toast("Deleted permanently", "success"); }
    catch (reason) { toast(reason instanceof Error ? reason.message : "页面未删除。", "error"); }
    finally { setDeleting(false); }
  }, [deleteTargetId, deleting, deletePage, toast]);
  // Gone, the peek closes.
  const peekOpen = useWorkspaceState((state) => {
    const peeked = peekPageId ? state.pages[peekPageId] : undefined;
    return Boolean(peeked && !inTrash(state.pages, peeked.id));
  });
  const sharePage = usePage(sharePageId);
  const shareImagePage = usePage(shareImagePageId);
  /* Sharing follows the page it was opened for — the page, the row open
     beside it, or a page inside either, as a block drawn in it is. */
  const shareFollows = useWorkspaceState((state) => !sharePageId
    || pageAncestry(state.pages, sharePageId).some((page) => page.id === selectedPageId || page.id === peekPageId));

  useEffect(() => {
    if (shareImagePageId && (!shareImagePage || shareImagePage.kind !== "document")) {
      closeShareImage();
    }
  }, [closeShareImage, shareImagePage, shareImagePageId]);

  const closeHistory = useCallback(() => {
    setHistoryOpen(false);
    setHistoryPreview(null);
  }, [setHistoryOpen]);

  /* Workspace-level shortcuts. ⌘K opens Quick Find, ⌘\ folds the list and
     ⌘⇧N starts a page — the three Notion reaches for without a menu. On a
     window too narrow for the list, ⌘\ can only mean the drawer: the fold is
     already the window's, and toggling the member's preference there would
     change nothing they could see. */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey)) return;
      const key = event.key.toLowerCase();
      /* ⌘/Ctrl+S means "make sure it's saved", not the browser's page
         download: wait on what is still in flight and say where it landed.
         It is taken before the IME check — even mid-composition the system
         save dialog must never open. */
      if (key === "s") {
        event.preventDefault();
        void saveNow().then((status) => {
          if (status === "saved") toast("已保存", "success");
          else if (status === "refused") toast("部分更改未能保存，已保留为草稿", "error");
          else toast("尚未全部保存，联网后会自动完成", "info");
        });
        return;
      }
      if (imeComposing(event)) return;
      if (key === "k" && !event.shiftKey) {
        // Words selected in a page took it for a link.
        if (event.defaultPrevented) return;
        event.preventDefault();
        setQuickFindOpen(true);
        return;
      }
      if (key === "\\" || event.code === "Backslash") {
        event.preventDefault();
        if (mobile) setDrawerOpen(!drawerOpen);
        else setPreference("sidebar_collapsed", !preferences.sidebar_collapsed);
        return;
      }
      if (key === "n" && event.shiftKey) {
        event.preventDefault();
        createPage(null, "document");
        return;
      }
      if (key === "w" && !event.shiftKey && !mobile) {
        const activePaneState = tabLayout[tabLayout.activePane];
        const activeTab = activePaneState.tabs.find((tab) => tab.pageId === activePaneState.activePageId);
        const shouldHandleInApp = Boolean(
          tabLayout.split
          || activePaneState.tabs.length > 1
          || activeTab?.pinned,
        );
        if (!shouldHandleInApp || !activeTab) return;
        event.preventDefault();
        const result = closeTab(tabLayout.activePane, activeTab.pageId, { viaShortcut: true });
        if (result.blockedByPin) toast("已钉住页签受保护，请先取消钉住再关闭", "info");
        else if (result.collapsedSplit) toast("分屏已合并为单栏", "info");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeTab, createPage, drawerOpen, mobile, preferences.sidebar_collapsed, saveNow, setDrawerOpen, setPreference, setQuickFindOpen, tabLayout, toast]);

  useEffect(() => {
    const onPinProtected = () => {
      toast("当前页签已钉住，已在新页签打开", "info");
    };
    window.addEventListener("notes:tab-pin-protected", onPinProtected);
    return () => window.removeEventListener("notes:tab-pin-protected", onPinProtected);
  }, [toast]);

  /* A page id in the fragment opens that page — the target of every "Copy
     link" in the app, a block's too: a block is a page. So does a place
     the window is asked to go to, `/?page=<id>` — the address the window
     was opened at, or one handed to it while it is open (`routes.listen` in
     the platform shim: today a `popstate` listener). Each is honoured
     once: it is asked again as pages arrive, and must not drag the reader
     back after they navigate away. */
  const initialRawHrefRef = useRef<string | null>(typeof window !== "undefined" ? window.location.href : null);
  const consumedInitialLaunchRef = useRef(false);
  const initialRouteRef = useRef<string | null>(null);
  if (typeof window !== "undefined" && initialRouteRef.current === null) {
    initialRouteRef.current = resolveIncomingAppRoute(window.location.href, window.location.origin) ?? "/";
  }
  const initialRouteUrl = useRef(new URL(initialRouteRef.current ?? "/", "http://heinote.local")).current;

  const openedFromHash = useRef("");
  const wantedPage = useRef<string | null>(initialRouteUrl.searchParams.get("page"));
  const wantedChat = useRef<string | null>(initialRouteUrl.searchParams.get("chat"));
  const locating = useRef(new Set<string>());
  const sidebarViewRef = useRef(preferences.sidebar_view);
  sidebarViewRef.current = preferences.sidebar_view;

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (new URLSearchParams(window.location.search).has("protocol") && initialRouteRef.current) {
      window.history.replaceState(window.history.state, "", initialRouteRef.current);
    }
  }, []);

  const applyActionRef = useRef<((action: string, params: URLSearchParams) => void) | null>(null);
  applyActionRef.current = (action: string, params: URLSearchParams) => {
    const cleanActionUrl = () => {
      const cleaned = new URL(window.location.href);
      if (cleaned.pathname === "/admin") cleaned.pathname = "/";
      cleaned.searchParams.delete("protocol");
      cleaned.searchParams.delete("action");
      cleaned.searchParams.delete("title");
      cleaned.searchParams.delete("text");
      cleaned.searchParams.delete("url");
      if (cleaned.href !== window.location.href) {
        window.history.replaceState(window.history.state, "", cleaned);
      }
    };

    if (action === "memo") {
      setAdminOpen(false);
      closeGraph();
      selectImport(null);
      if (activeSpace?.knowledgeBase) switchSpace("personal");
      setPreference("sidebar_view", "memos");
      focusMemoComposer();
      cleanActionUrl();
      return;
    }

    if (action === "todo") {
      setAdminOpen(false);
      closeGraph();
      selectImport(null);
      if (activeSpace?.knowledgeBase) switchSpace("personal");
      setPreference("sidebar_view", "todos");
      setTodoNav({ kind: "active" });
      focusTodoComposer();
      cleanActionUrl();
      return;
    }

    if (action === "new") {
      setAdminOpen(false);
      closeGraph();
      selectImport(null);
      if (activeSpace?.knowledgeBase) switchSpace("personal");
      setPreference("sidebar_view", "files");
      createPage(null, "document");
      cleanActionUrl();
      return;
    }

    if (action === "share") {
      const snapshotParams = new URLSearchParams(params);
      cleanActionUrl();
      void consumePendingShare(snapshotParams).then((payload) => {
        if (!payload) return;
        setAdminOpen(false);
        closeGraph();
        selectImport(null);
        if (activeSpace?.knowledgeBase) switchSpace("personal");
        setPreference("sidebar_view", "memos");
        setPendingMemoShare(payload);
        focusMemoComposer();
      });
      return;
    }

    if (action === "open-file") {
      cleanActionUrl();
    }
  };

  const openWantedRef = useRef<(() => void) | null>(null);
  const applyIncomingRouteRef = useRef<((rawRoute: string) => void) | null>(null);
  applyIncomingRouteRef.current = (rawRoute: string) => {
    if (rawRoute === "") {
      window.focus?.();
      return;
    }
    const resolved = resolveIncomingAppRoute(rawRoute, window.location.origin);
    if (!resolved) return;
    const place = new URL(resolved, window.location.origin);
    const action = place.searchParams.get("action");
    if (action) {
      wantedPage.current = null;
      wantedChat.current = null;
      applyActionRef.current?.(action, place.searchParams);
      window.focus?.();
      return;
    }
    if (place.pathname === "/admin") {
      wantedPage.current = null;
      wantedChat.current = null;
      setAdminOpen(true);
      if (window.location.pathname !== "/admin") {
        window.history.replaceState(window.history.state, "", "/admin");
      }
      window.focus?.();
      return;
    }
    setAdminOpen(false);
    if (window.location.pathname === "/admin") {
      const cleaned = new URL(window.location.href);
      cleaned.pathname = "/";
      window.history.replaceState(window.history.state, "", cleaned);
    }
    const targetPage = place.searchParams.get("page") ?? (place.hash.length > 1 ? place.hash : null);
    const targetChat = place.searchParams.get("chat");
    if (targetPage) {
      closeGraph();
      selectImport(null);
      locating.current.delete(targetPage);
    }
    wantedPage.current = targetPage;
    wantedChat.current = targetChat;
    openWantedRef.current?.();
    window.focus?.();
  };

  useEffect(() => {
    const consumeWantedChat = (targetPageId: string) => {
      const chatId = wantedChat.current;
      if (!chatId) return;
      wantedChat.current = null;
      openChat({ pageId: targetPageId, messageId: chatId });
      const cleaned = new URL(window.location.href);
      if (cleaned.searchParams.has("chat")) {
        cleaned.searchParams.delete("chat");
        window.history.replaceState(window.history.state, "", cleaned);
      }
    };
    const openWanted = () => {
      const wanted = wantedPage.current;
      if (!wanted) return;
      const id = linkedPageId(wanted, store.getState().pages);
      if (id) {
        wantedPage.current = null;
        if (sidebarViewRef.current === "memos" || sidebarViewRef.current === "todos") setPreference("sidebar_view", "files");
        selectPage(id);
        consumeWantedChat(id);
        return;
      }
      if (!loading && !locating.current.has(wanted)) {
        locating.current.add(wanted);
        void openLocatedPage(wanted).then((opened) => {
          if (opened) {
            if (sidebarViewRef.current === "memos" || sidebarViewRef.current === "todos") setPreference("sidebar_view", "files");
            if (wantedPage.current === wanted) wantedPage.current = null;
            consumeWantedChat(wanted);
          }
        });
      }
    };
    openWantedRef.current = openWanted;
    const openFromHash = () => {
      const link = window.location.hash;
      if (!link || openedFromHash.current === link) return;
      const id = linkedPageId(link, store.getState().pages);
      if (!id) return;
      openedFromHash.current = link;
      if (sidebarViewRef.current === "memos") setPreference("sidebar_view", "files");
      selectPage(id);
    };
    const open = () => {
      openWanted();
      openFromHash();
    };
    open();
    const stop = store.subscribe(open);
    window.addEventListener("hashchange", openFromHash);
    const stopRoutes = routes.listen((route) => {
      applyIncomingRouteRef.current?.(route);
    });
    return () => {
      stop();
      stopRoutes();
      window.removeEventListener("hashchange", openFromHash);
      openWantedRef.current = null;
    };
  }, [loading, openChat, openLocatedPage, selectPage, setPreference, store]);

  /* The address says which page is open — `?page=<id>`, the place a link or
     an agent's `open` brings the window back to — so the desktop can tell an
     agent where the window is (`whats_open`). Replaced, never pushed: it is
     no step of the browser's history. */
  useEffect(() => {
    if (loading) return;
    const here = new URL(window.location.href);
    if (selectedPageId) here.searchParams.set("page", selectedPageId);
    else here.searchParams.delete("page");
    if (here.href !== window.location.href) window.history.replaceState(window.history.state, "", here);
  }, [loading, selectedPageId]);

  /* UC-72: handle PWA launcher shortcuts (?action=memo|new) and Web Share Target (?action=share) once ready. */
  const handledPwaAction = useRef(false);
  useEffect(() => {
    if (loading || handledPwaAction.current) return;
    handledPwaAction.current = true;
    if (initialRouteUrl.pathname === "/admin") {
      setAdminOpen(true);
    }
    const action = initialRouteUrl.searchParams.get("action");
    if (!action) return;
    applyActionRef.current?.(action, new URLSearchParams(initialRouteUrl.search));
  }, [initialRouteUrl, loading, setAdminOpen]);

  /* Desktop protocol / launcher in-place window navigation over the local WebSocket. */
  useEffect(() => {
    if (loading || !user) return;
    return subscribeDesktopNavigate((path) => {
      applyIncomingRouteRef.current?.(path);
    });
  }, [loading, user]);

  /* PWA Launch Handler & File Handling API: handle both opened `.md` / `.markdown`
     files and `launchQueue` `targetURL` (HTTPS Link Capturing & `web+heinote://`). */
  useEffect(() => {
    if (loading || !user || typeof window === "undefined") return;
    type LaunchFileHandle = { getFile(): Promise<File> };
    type LaunchQueue = { setConsumer(consumer: (params: { files?: LaunchFileHandle[]; targetURL?: string }) => void): void };
    const queue = (window as unknown as { launchQueue?: LaunchQueue }).launchQueue;
    if (!queue?.setConsumer) return;
    queue.setConsumer((params) => {
      const handles = params?.files ?? [];
      if (handles.length > 0) {
        void (async () => {
          const loaded: File[] = [];
          for (const handle of handles) {
            try {
              const file = await handle.getFile();
              if (isMarkdownFileName(file.name)) loaded.push(file);
            } catch {
              // Skip unreadable handles.
            }
          }
          if (!loaded.length) {
            toast("仅支持打开 .md 或 .markdown 文件", "info");
            return;
          }
          setAdminOpen(false);
          closeGraph();
          setPreference("sidebar_view", "files");
          let lastTitle = "";
          let count = 0;
          try {
            for (let i = 0; i < loaded.length; i += 1) {
              const file = loaded[i];
              const text = await readBlobText(file, { label: file.name });
              const { title, blockTree } = prepareMarkdownPage(file.name, text, () => createId("block"));
              const id = createPage(null, "document", {
                title,
                blockTree,
                select: i === loaded.length - 1,
              });
              if (id) {
                count += 1;
                lastTitle = title;
              }
            }
          } catch (error) {
            toast(error instanceof Error ? error.message : "读取 Markdown 文件失败", "error");
            return;
          }
          if (count === 1) toast(`已导入《${lastTitle}》`, "success");
          else if (count > 1) toast(`已导入 ${count} 篇 Markdown 笔记`, "success");
        })();
        return;
      }

      if (typeof params?.targetURL === "string" && params.targetURL.trim()) {
        let normalizedIncomingHref = params.targetURL;
        try {
          normalizedIncomingHref = new URL(params.targetURL, window.location.origin).href;
        } catch {
          // Keep raw value for resolver validation.
        }
        if (!consumedInitialLaunchRef.current && initialRawHrefRef.current && normalizedIncomingHref === initialRawHrefRef.current) {
          consumedInitialLaunchRef.current = true;
          return;
        }
        consumedInitialLaunchRef.current = true;
        applyIncomingRouteRef.current?.(params.targetURL);
      }
    });
  }, [closeGraph, createPage, loading, setAdminOpen, setPreference, toast, user]);

  /* A peeked row's history belongs to the row as a page: opening it selects
     the row, and the page-change cleanup below then opens it — doing it in
     the handler would race the same cleanup it must survive. */
  const historyForRef = useRef<string | null>(null);

  /* Going to another page closes what belonged to this one: its history, the
     drawer that led there, and the row open beside it — unless the move was
     the history itself reaching a peeked row. */
  useEffect(() => {
    if (historyForRef.current === selectedPageId) {
      historyForRef.current = null;
      setHistoryOpen(true);
      setHistoryUsed(true);
    } else {
      closeHistory();
    }
    if (selectedPageId) setDrawerOpen(false);
    closePeek();
  }, [closeHistory, closePeek, selectedPageId, setDrawerOpen]);

  // The graph opened in the page pane takes the page's history with it.
  useEffect(() => {
    if (graphOpen) closeHistory();
  }, [closeHistory, graphOpen]);

  // A row that undo took away, or that went to the trash, closes its peek
  // rather than leaving it open on nothing.
  useEffect(() => {
    if (peekPageId && !peekOpen) closePeek();
  }, [closePeek, peekOpen, peekPageId]);

  // Leaving the page sharing was opened for closes it.
  useEffect(() => {
    if (!shareFollows) closeShare();
  }, [closeShare, shareFollows]);

  const toggleHistoryPanel = useCallback(() => {
    if (historyOpen) {
      closeHistory();
      return;
    }
    // History is read beside the page it belongs to, where the peek was.
    closePeek();
    setHistoryOpen(true);
    setHistoryUsed(true);
  }, [closeHistory, closePeek, historyOpen, setHistoryOpen]);

  const liveSplitRatio = splittingRatio ?? tabLayout.splitRatio;

  const startSplitResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const container = mainContainerRef.current;
    if (!container) return;
    event.preventDefault();
    const rect = container.getBoundingClientRect();
    let next = liveSplitRatio;
    const seam = event.currentTarget;
    seam.classList.add("is-dragging");
    const onMove = (move: PointerEvent) => {
      const width = Math.max(rect.width, 1);
      const minRatio = Math.min(0.45, SPLIT_PANE_MIN / width);
      const raw = (move.clientX - rect.left) / width;
      next = clampSplitRatio(Math.min(1 - minRatio, Math.max(minRatio, raw)));
      setSplittingRatio(next);
    };
    const onUp = () => {
      seam.classList.remove("is-dragging");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      setSplittingRatio(null);
      setSplitRatio(next);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }, [liveSplitRatio, setSplitRatio]);

  const inMemos = !activeSpace?.knowledgeBase && preferences.sidebar_view === "memos" && !graphOpen && !adminOpen;
  const inTodos = !activeSpace?.knowledgeBase && preferences.sidebar_view === "todos" && !graphOpen && !adminOpen;
  const inPersonalFeed = inMemos || inTodos;
  const desktopShell = useDesktopShell();
  const desktopFeedShell = !mobile && inPersonalFeed && desktopShell.active && !(desktopShell.platform === "darwin" && desktopShell.fullscreen);
  useClaimDesktopChrome(!mobile && !loading && !error);

  /* Per-pane in-app Back/Forward navigation:
     - macOS: ⌘[ / ⌘] (leaves Option+←/→ free for word cursor navigation)
     - Windows/Linux: Alt+← / Alt+→ (and Ctrl+[ / Ctrl+])
     - Mouse side buttons (Back = 3, Forward = 4). */
  const canNavigateHistory = !mobile && !inPersonalFeed && !quickFindOpen && !adminOpen && !accountSettingsOpen && !sharePageId && !shareImagePageId;
  useEffect(() => {
    if (!canNavigateHistory) return;
    const apple = isApplePlatform();
    const onKeyDown = (event: KeyboardEvent) => {
      if (imeComposing(event) || event.defaultPrevented || event.shiftKey) return;
      const bracketBack = event.code === "BracketLeft" || event.key === "[";
      const bracketForward = event.code === "BracketRight" || event.key === "]";
      if (apple) {
        if (!event.metaKey || event.ctrlKey || event.altKey) return;
        if (bracketBack) {
          event.preventDefault();
          goBack();
        } else if (bracketForward) {
          event.preventDefault();
          goForward();
        }
        return;
      }
      const altArrow = event.altKey && !event.metaKey && !event.ctrlKey;
      const ctrlBracket = event.ctrlKey && !event.metaKey && !event.altKey;
      if ((altArrow && event.key === "ArrowLeft") || (ctrlBracket && bracketBack)) {
        event.preventDefault();
        goBack();
      } else if ((altArrow && event.key === "ArrowRight") || (ctrlBracket && bracketForward)) {
        event.preventDefault();
        goForward();
      }
    };
    const onMouseDown = (event: MouseEvent) => {
      if (event.button === 3 || event.button === 4) event.preventDefault();
    };
    const onMouseUp = (event: MouseEvent) => {
      if (event.button === 3) {
        event.preventDefault();
        goBack();
      } else if (event.button === 4) {
        event.preventDefault();
        goForward();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [canNavigateHistory, goBack, goForward]);
  const canFitSplit = !mobile && (peek.pane === 0 || peek.pane >= SPLIT_PANE_MIN * 2 + 8);
  const splitVisible = !mobile && !inPersonalFeed && tabLayout.split && canFitSplit;
  const activePaneId: PaneId = tabLayout.split ? tabLayout.activePane : "left";
  const peekDocked = !mobile && !adminOpen && peekOpen && peek.docked && !splitVisible;
  const chatDocked = chatUsed && Boolean(selectedPageId) && !mobile && !adminOpen && !splitVisible && !inPersonalFeed && canDockChatWidth && !peekDocked;

  const handlePeekHistory = useCallback(() => {
    if (!peekPageId) return;
    if (peekPageId !== selectedPageId) {
      historyForRef.current = peekPageId;
      selectPage(peekPageId);
    } else {
      closePeek();
      setHistoryOpen(true);
      setHistoryUsed(true);
    }
  }, [closePeek, peekPageId, selectPage, selectedPageId, setHistoryOpen]);

  const [fullscreenPane, setFullscreenPane] = useState<PaneId | null>(null);
  const exitPaneFullscreen = useCallback(() => {
    setFullscreenPane(null);
    if (typeof document !== "undefined" && document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    }
  }, []);
  const togglePaneFullscreen = useCallback((pane: PaneId) => {
    setFullscreenPane((current) => {
      if (current === pane) {
        if (typeof document !== "undefined" && document.fullscreenElement) {
          void document.exitFullscreen().catch(() => undefined);
        }
        return null;
      }
      return pane;
    });
  }, []);
  useEffect(() => {
    if (mobile || inPersonalFeed || adminOpen) {
      exitPaneFullscreen();
      return;
    }
    if (fullscreenPane === "right" && !splitVisible) {
      setFullscreenPane(tabLayout.left.activePageId ? "left" : null);
    }
  }, [adminOpen, exitPaneFullscreen, fullscreenPane, inPersonalFeed, mobile, splitVisible, tabLayout.left.activePageId]);
  useLayer(Boolean(fullscreenPane), exitPaneFullscreen, { phase: "bubble" });

  if (loading) {
    return (
      <div className="state-screen state-screen--loading" role="status" aria-label="正在打开小黑笔记">
        <span className="state-screen__mark"><NotebookPen size={20} /></span>
        <p>正在打开小黑笔记…</p>
      </div>
    );
  }

  if (error) {
    return (
      <main className="state-screen">
        <span className="state-screen__mark state-screen__mark--danger"><CircleAlert size={20} /></span>
        <h1>小黑笔记无法打开</h1>
        <p>{error}</p>
        <button type="button" className="btn btn--primary" onClick={() => window.location.reload()}>Try again</button>
      </main>
    );
  }

  const dockedSidePeek = peekDocked ? (
    <SidePeek
      docked
      width={peek.width}
      pane={peek.pane}
      onResize={peek.resize}
      onHistory={handlePeekHistory}
    />
  ) : null;

  return (
    <div
      ref={setShell}
      className={`app-shell ${mobile ? "app-shell--mobile" : ""} ${railed ? "app-shell--railed" : ""} ${!mobile && adminOpen ? "app-shell--admin" : ""} ${fullscreenPane ? "app-shell--fullscreen" : ""}`}
      style={{ ["--sidebar-w" as string]: `${preferences.sidebar_width}px`, ["--peek-w" as string]: `${peek.width}px` }}
    >
      <Sidebar />
      <div
        ref={mainContainerRef}
        className={`app-main ${!mobile && !inPersonalFeed ? "app-main--tabbed" : ""} ${!mobile && inPersonalFeed ? (desktopFeedShell ? "app-main--desktop-feed" : "app-main--feed") : ""}`}
      >
        {inPersonalFeed ? (() => {
          const feedContent = (
            <>
              <div className="pane-island__body">
                <Suspense fallback={<div className="page-loading" aria-busy="true"><span className="page-loading__line" /><span className="page-loading__line" /><span className="page-loading__line" /></div>}>
                  {inMemos ? <MemoStream onSurfaceRef={setSurfaceEl} /> : <TodoWorkspace onSurfaceRef={setSurfaceEl} />}
                </Suspense>
              </div>
              {dockedSidePeek}
            </>
          );
          return desktopFeedShell ? (
            <>
              <DesktopTrayStrip />
              <div className="pane-island">{feedContent}</div>
            </>
          ) : feedContent;
        })() : splitVisible ? (
          <>
            <WorkspacePane
              paneId="left"
              paneState={tabLayout.left}
              mobile={false}
              splitActive
              showWindowControls={false}
              isFocused={tabLayout.activePane === "left"}
              fullscreen={fullscreenPane === "left"}
              onToggleFullscreen={() => togglePaneFullscreen("left")}
              showSaveStatus={tabLayout.activePane === "left"}
              historyPreview={historyPreview}
              selectedImportJob={selectedImportJob}
              style={{ flex: `${liveSplitRatio} 1 0%` }}
              onHistory={toggleHistoryPanel}
              onSurfaceRef={setSurfaceEl}
              onConfirmPermanentDelete={setDeleteTargetId}
            />
            <div
              className="split-seam"
              role="separator"
              aria-label="调整左右分屏宽度"
              aria-orientation="vertical"
              onPointerDown={startSplitResize}
            />
            <WorkspacePane
              paneId="right"
              paneState={tabLayout.right}
              mobile={false}
              splitActive
              showWindowControls
              isFocused={tabLayout.activePane === "right"}
              fullscreen={fullscreenPane === "right"}
              onToggleFullscreen={() => togglePaneFullscreen("right")}
              showSaveStatus={tabLayout.activePane === "right"}
              historyPreview={historyPreview}
              selectedImportJob={selectedImportJob}
              style={{ flex: `${1 - liveSplitRatio} 1 0%` }}
              onHistory={toggleHistoryPanel}
              onSurfaceRef={setSurfaceEl}
              onConfirmPermanentDelete={setDeleteTargetId}
            />
          </>
        ) : (
          <WorkspacePane
            paneId={activePaneId}
            paneState={tabLayout.split ? tabLayout[tabLayout.activePane] : tabLayout.left}
            mobile={mobile}
            splitActive={tabLayout.split}
            showWindowControls
            isFocused
            fullscreen={!mobile && fullscreenPane === activePaneId}
            onToggleFullscreen={mobile ? undefined : () => togglePaneFullscreen(activePaneId)}
            showSaveStatus
            historyPreview={historyPreview}
            selectedImportJob={selectedImportJob}
            style={{ flex: "1 1 0%" }}
            sidePanel={dockedSidePeek ?? (chatDocked && selectedPageId ? (
              <Suspense fallback={null}>
                <WorkspaceChatHost
                  pageId={selectedPageId}
                  open={chatOpen}
                  docked
                  onClose={() => setChatOpen(false)}
                />
              </Suspense>
            ) : undefined)}
            onHistory={toggleHistoryPanel}
            onSurfaceRef={setSurfaceEl}
            onConfirmPermanentDelete={setDeleteTargetId}
          />
        )}
      </div>

      {!peekDocked ? (
        <SidePeek
          docked={false}
          width={peek.width}
          pane={peek.pane}
          onResize={peek.resize}
          onHistory={handlePeekHistory}
        />
      ) : null}
      {historyUsed ? (
        <Suspense fallback={null}>
          <HistoryPanel
            pageId={selectedKind ? selectedPageId : null}
            open={historyOpen}
            onClose={closeHistory}
            onPreview={setHistoryPreview}
          />
        </Suspense>
      ) : null}
      {chatUsed && selectedPageId && !chatDocked ? (
        <Suspense fallback={null}>
          <WorkspaceChatHost
            pageId={selectedPageId}
            open={chatOpen}
            onClose={() => setChatOpen(false)}
          />
        </Suspense>
      ) : null}
      {sharePage ? (
        <Suspense fallback={null}>
          <ShareDialog page={sharePage} onClose={closeShare} />
        </Suspense>
      ) : null}
      {shareImagePage && shareImagePage.kind === "document" ? (
        <Suspense fallback={null}>
          <ShareImageDialog key={shareImagePage.id} page={shareImagePage} onClose={closeShareImage} />
        </Suspense>
      ) : null}
      <DeletePageConfirm
        open={Boolean(deleteTargetId)}
        title={trashedTitle}
        childCount={trashedChildCount}
        onCancel={() => setDeleteTargetId(null)}
        onConfirm={() => void removeTrashedPage()}
      />
      <QuickFind />
      <DelegatedTooltip />
      {mobile ? <MobileDock surface={surfaceEl} historyOpen={historyOpen || chatOpen} /> : null}
      {mobile ? <MobileEditBar /> : null}
      {user && accountSettingsOpen ? (
        <Suspense fallback={null}>
          <AccountSettings
            key={`${user.id}:${accountSettingsNotice || "default"}:${accountSettingsSection || "profile"}`}
            notice={accountSettingsNotice}
            initialSection={accountSettingsSection}
            onClose={() => {
              closeAccountSettings();
              requestAnimationFrame(() => {
                const trigger = document.querySelector<HTMLElement>('.sidebar [aria-label="设置"], .rail [aria-label="设置"]');
                if (trigger?.getClientRects().length && !trigger.closest("[inert]")) trigger.focus({ preventScroll: true });
              });
            }}
          />
        </Suspense>
      ) : null}
      {adminOpen ? (
        <Suspense fallback={null}>
          <AdminConsole onClose={closeAdmin} />
        </Suspense>
      ) : null}
    </div>
  );
}
