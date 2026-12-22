import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { createId } from "../core/ids";
import { CornerStack, ToastStack, type ToastAction, type ToastMessage, type ToastTone } from "../components/Toast";
import type { GithubResult } from "../core/github-auth";
import { SaveRecovery } from "../features/account/SaveRecovery";
import { SyncIndicator } from "../features/account/SyncIndicator";
import { PwaStatusBar } from "../features/account/PwaStatusBar";
import { useSession } from "../features/account/AuthGate";
import { useImportJobs, type ImportJobDto } from "../features/account/useImports";
import { syncThemeColor, type SharedPayload } from "../platform/pwa";
import { useFold } from "../hooks/useFold";
import { useIsMobileEditing } from "./edit-surface";
import { useWorkspace } from "./workspace-context";
import type { TodoNavTarget } from "../features/todos/todo-api";

export type MemoQuickFilter = "all" | "pinned" | "commented" | "untagged";

export interface MemoJumpTarget {
  memoId: string;
  commentId?: string;
  nonce: number;
}

export interface TodoJumpTarget {
  id: string;
  completed?: boolean;
  nonce: number;
}

export interface ChatOpenTarget {
  pageId?: string;
  messageId?: string;
  quoteBlockId?: string;
  quotePreview?: string;
  nonce: number;
}

export interface HistoryOpenTarget {
  pageId: string;
  versionId: string;
  blockId?: string;
  query?: string;
  nonce: number;
}

export interface ToastOptions {
  action?: ToastAction;
}

export type AccountSettingsSection = "profile" | "preferences" | "invitations" | "tokens" | "data" | "users";

export interface UiContextValue {
  toast(message: string, tone?: ToastTone, options?: ToastOptions): void;
  quickFindOpen: boolean;
  setQuickFindOpen(open: boolean): void;
  drawerOpen: boolean;
  setDrawerOpen(open: boolean): void;
  memoQuickFilter: MemoQuickFilter;
  setMemoQuickFilter(filter: MemoQuickFilter): void;
  memoTagFilter: string | null;
  setMemoTagFilter(tag: string | null): void;
  memoTarget: MemoJumpTarget | null;
  openMemo(memoId?: string, commentId?: string): void;
  memoRefreshNonce: number;
  bumpMemoRefresh(): void;
  memoFocusNonce: number;
  focusMemoComposer(): void;
  todoNav: TodoNavTarget;
  setTodoNav(nav: TodoNavTarget): void;
  todoTarget: TodoJumpTarget | null;
  openTodo(id: string, completed?: boolean): void;
  todoRefreshNonce: number;
  bumpTodoRefresh(): void;
  todoFocusNonce: number;
  focusTodoComposer(): void;
  pendingMemoShare: SharedPayload | null;
  setPendingMemoShare(payload: SharedPayload | null): void;
  /** The page whose sharing is open, or null. Keyed by page rather than a
   *  boolean so that opening Share *as part of* a navigation — creating a page
   *  and immediately sharing it — cannot be undone by the navigation. */
  sharePageId: string | null;
  requestShare(pageId: string): void;
  closeShare(): void;
  /** Document page whose share-image studio is open, or null. Lives at app level
   *  so viewport changes across the 560px breakpoint do not unmount it inside TopBar. */
  shareImagePageId: string | null;
  openShareImage(pageId: string): void;
  closeShareImage(): void;
  /** The page open in the side peek, Notion's — a database row opened beside
   *  the page it is in, or a link followed (a block is a page) — or null. One
   *  at a time, for the window. */
  peekPageId: string | null;
  openPeek(pageId: string): void;
  closePeek(): void;
  /** The admin console view. Seamless integrated workspace on desktop, full-screen on mobile. */
  adminOpen: boolean;
  setAdminOpen(open: boolean): void;
  openAdmin(): void;
  closeAdmin(): void;
  /** Whether the page history sheet/panel is open, plus optional target version & block to preview. */
  historyOpen: boolean;
  setHistoryOpen(open: boolean): void;
  historyTarget: HistoryOpenTarget | null;
  openHistoryVersion(target: Omit<HistoryOpenTarget, "nonce">): void;
  clearHistoryTarget(): void;
  /** Whether the page chat room drawer is open, plus optional target message or block quote. */
  chatOpen: boolean;
  setChatOpen(open: boolean): void;
  chatTarget: ChatOpenTarget | null;
  openChat(options?: { pageId?: string; messageId?: string; quoteBlockId?: string; quotePreview?: string }): void;
  clearChatTarget(): void;
  /** Account settings dialog state lives at app level so viewport changes across
   *  the 560px breakpoint do not unmount open settings inside Sidebar. */
  accountSettingsOpen: boolean;
  accountSettingsNotice: GithubResult | null;
  accountSettingsSection: AccountSettingsSection | null;
  openAccountSettings(notice?: GithubResult | null, section?: AccountSettingsSection | null): void;
  closeAccountSettings(): void;
  importJobs: ImportJobDto[];
  selectedImportId: string | null;
  selectImport(id: string | null): void;
  refreshImports(): Promise<void>;
  cancelImportJob(id: string): Promise<void>;
  dismissImportJob(id: string): Promise<void>;
}

export const UiContext = createContext<UiContextValue | null>(null);

/** Applies the member's theme choice to the document element, always as a
 *  concrete value: "system" is resolved here against the media query and
 *  re-resolved when the desk changes underneath it. */
export function useThemeAttribute(theme: string): void {
  useEffect(() => {
    const root = document.documentElement;
    if (theme === "light" || theme === "dark") {
      root.dataset.theme = theme;
      syncThemeColor(theme);
      return;
    }
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const resolved = query.matches ? "dark" : "light";
      root.dataset.theme = resolved;
      syncThemeColor(resolved);
    };
    apply();
    query.addEventListener("change", apply);
    return () => query.removeEventListener("change", apply);
  }, [theme]);
}

export function UiProvider({ children }: { children: ReactNode }) {
  const { preferences } = useWorkspace();
  const { user } = useSession();
  const { jobs: importJobs, refresh: refreshImports, cancelJob: cancelImportJob, dismissJob: dismissImportJob } = useImportJobs(Boolean(user));
  const [selectedImportId, setSelectedImportId] = useState<string | null>(null);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [quickFindOpen, setQuickFindOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sharePageId, setSharePageId] = useState<string | null>(null);
  const [shareImagePageId, setShareImagePageId] = useState<string | null>(null);
  const [peekPageId, setPeekPageId] = useState<string | null>(null);
  const [historyOpen, setHistoryOpenRaw] = useState(false);
  const [historyTarget, setHistoryTarget] = useState<HistoryOpenTarget | null>(null);
  const [chatOpen, setChatOpenRaw] = useState(false);
  const [chatTarget, setChatTarget] = useState<ChatOpenTarget | null>(null);
  const setHistoryOpen = useCallback((open: boolean) => {
    setHistoryOpenRaw(open);
    if (open) {
      setChatOpenRaw(false);
      setPeekPageId(null);
    } else {
      setHistoryTarget(null);
    }
  }, []);
  const openHistoryVersion = useCallback((target: Omit<HistoryOpenTarget, "nonce">) => {
    setChatOpenRaw(false);
    setPeekPageId(null);
    setHistoryOpenRaw(true);
    setHistoryTarget({ ...target, nonce: Date.now() + Math.random() });
  }, []);
  const clearHistoryTarget = useCallback(() => setHistoryTarget(null), []);
  const setChatOpen = useCallback((open: boolean) => {
    setChatOpenRaw(open);
    if (open) {
      setHistoryOpenRaw(false);
      setPeekPageId(null);
    }
  }, []);
  const openChat = useCallback((options?: { pageId?: string; messageId?: string; quoteBlockId?: string; quotePreview?: string }) => {
    setHistoryOpenRaw(false);
    setPeekPageId(null);
    setChatOpenRaw(true);
    if (options && (options.pageId || options.messageId || options.quoteBlockId || options.quotePreview)) {
      setChatTarget({ ...options, nonce: Date.now() + Math.random() });
    }
  }, []);
  const clearChatTarget = useCallback(() => setChatTarget(null), []);
  const [accountSettingsOpen, setAccountSettingsOpen] = useState(false);
  const [accountSettingsNotice, setAccountSettingsNotice] = useState<GithubResult | null>(null);
  const [accountSettingsSection, setAccountSettingsSection] = useState<AccountSettingsSection | null>(null);
  const [memoQuickFilter, setMemoQuickFilter] = useState<MemoQuickFilter>("all");
  const [memoTagFilter, setMemoTagFilter] = useState<string | null>(null);
  const [memoTarget, setMemoTarget] = useState<MemoJumpTarget | null>(null);
  const [memoRefreshNonce, setMemoRefreshNonce] = useState(0);
  const [memoFocusNonce, setMemoFocusNonce] = useState(0);
  const [todoNav, setTodoNav] = useState<TodoNavTarget>({ kind: "active" });
  const [todoTarget, setTodoTarget] = useState<TodoJumpTarget | null>(null);
  const [todoRefreshNonce, setTodoRefreshNonce] = useState(0);
  const [todoFocusNonce, setTodoFocusNonce] = useState(0);
  const [pendingMemoShare, setPendingMemoShare] = useState<SharedPayload | null>(null);
  // `/admin` is a real URL: deep links and reloads land back on the console.
  const [adminOpen, setAdminOpen] = useState(() => window.location.pathname === "/admin");
  const mobile = useFold();
  const mobileEditing = useIsMobileEditing();

  useThemeAttribute(preferences.theme);

  useEffect(() => {
    const root = document.documentElement;
    if (!mobile) {
      root.style.removeProperty("--mobile-bottom-offset");
      return;
    }
    if (mobileEditing) {
      root.style.setProperty("--mobile-bottom-offset", "calc(var(--vv-keyboard, 0px) + 56px)");
      return;
    }
    const overlayActive = drawerOpen || quickFindOpen || Boolean(peekPageId) || historyOpen || Boolean(sharePageId) || Boolean(shareImagePageId) || adminOpen || accountSettingsOpen;
    root.style.setProperty(
      "--mobile-bottom-offset",
      overlayActive
        ? "calc(max(12px, env(safe-area-inset-bottom, 0px)) + 16px)"
        : "calc(max(12px, env(safe-area-inset-bottom, 0px)) + 68px)",
    );
  }, [accountSettingsOpen, adminOpen, drawerOpen, historyOpen, mobile, mobileEditing, peekPageId, quickFindOpen, shareImagePageId, sharePageId]);

  const toast = useCallback((message: string, tone: ToastTone = "info", options?: ToastOptions) => {
    setToasts((current) => [...current.slice(-2), { id: createId("toast"), message, tone, ...(options?.action ? { action: options.action } : {}) }]);
  }, []);

  const dismiss = useCallback((id: string) => {
    setToasts((current) => current.filter((item) => item.id !== id));
  }, []);

  const requestShare = useCallback((pageId: string) => setSharePageId(pageId), []);
  const closeShare = useCallback(() => setSharePageId(null), []);
  const openShareImage = useCallback((pageId: string) => setShareImagePageId(pageId), []);
  const closeShareImage = useCallback(() => setShareImagePageId(null), []);
  const openPeek = useCallback((pageId: string) => {
    setChatOpenRaw(false);
    setHistoryOpenRaw(false);
    setHistoryTarget(null);
    setPeekPageId(pageId);
  }, []);
  const closePeek = useCallback(() => setPeekPageId(null), []);
  const openAccountSettings = useCallback((notice: GithubResult | null = null, section: AccountSettingsSection | null = null) => {
    setAccountSettingsNotice(notice);
    setAccountSettingsSection(section);
    setAccountSettingsOpen(true);
  }, []);
  const closeAccountSettings = useCallback(() => {
    setAccountSettingsOpen(false);
    setAccountSettingsNotice(null);
    setAccountSettingsSection(null);
  }, []);
  const openAdmin = useCallback(() => {
    if (window.location.pathname !== "/admin") window.history.pushState(null, "", "/admin");
    setAdminOpen(true);
  }, []);
  const closeAdmin = useCallback(() => {
    // The console opened by pushing /admin, so back returns to the
    // workspace; landing straight on the URL has nothing to go back to.
    if (window.location.pathname === "/admin" && window.history.length > 1) window.history.back();
    else if (window.location.pathname === "/admin") window.history.replaceState(null, "", "/");
    setAdminOpen(false);
  }, []);
  const openMemo = useCallback((memoId?: string, commentId?: string) => {
    setAdminOpen(false);
    setDrawerOpen(false);
    setQuickFindOpen(false);
    if (memoId) {
      setMemoQuickFilter("all");
      setMemoTagFilter(null);
      setMemoTarget((prev) => ({ memoId, ...(commentId ? { commentId } : {}), nonce: (prev?.nonce ?? 0) + 1 }));
    }
  }, []);
  const bumpMemoRefresh = useCallback(() => {
    setMemoRefreshNonce((value) => value + 1);
  }, []);
  const focusMemoComposer = useCallback(() => {
    setMemoFocusNonce((value) => value + 1);
  }, []);
  const openTodo = useCallback((id: string, completed?: boolean) => {
    setAdminOpen(false);
    setDrawerOpen(false);
    setQuickFindOpen(false);
    setTodoTarget({ id, ...(completed !== undefined ? { completed } : {}), nonce: Date.now() + Math.random() });
  }, []);
  const bumpTodoRefresh = useCallback(() => {
    setTodoRefreshNonce((value) => value + 1);
  }, []);
  const focusTodoComposer = useCallback(() => {
    setTodoFocusNonce((value) => value + 1);
  }, []);
  const selectImport = useCallback((id: string | null) => {
    setSelectedImportId(id);
    if (id) {
      setAdminOpen(false);
      setPeekPageId(null);
      setHistoryOpen(false);
    }
  }, [setHistoryOpen]);

  useEffect(() => {
    if (selectedImportId && !importJobs.some((job) => job.id === selectedImportId)) {
      setSelectedImportId(null);
    }
  }, [importJobs, selectedImportId]);

  const value = useMemo<UiContextValue>(
    () => ({
      toast,
      quickFindOpen,
      setQuickFindOpen,
      drawerOpen,
      setDrawerOpen,
      memoQuickFilter,
      setMemoQuickFilter,
      memoTagFilter,
      setMemoTagFilter,
      memoTarget,
      openMemo,
      memoRefreshNonce,
      bumpMemoRefresh,
      memoFocusNonce,
      focusMemoComposer,
      todoNav,
      setTodoNav,
      todoTarget,
      openTodo,
      todoRefreshNonce,
      bumpTodoRefresh,
      todoFocusNonce,
      focusTodoComposer,
      pendingMemoShare,
      setPendingMemoShare,
      sharePageId,
      requestShare,
      closeShare,
      shareImagePageId,
      openShareImage,
      closeShareImage,
      peekPageId,
      openPeek,
      closePeek,
      adminOpen,
      setAdminOpen,
      openAdmin,
      closeAdmin,
      historyOpen,
      setHistoryOpen,
      historyTarget,
      openHistoryVersion,
      clearHistoryTarget,
      chatOpen,
      setChatOpen,
      chatTarget,
      openChat,
      clearChatTarget,
      accountSettingsOpen,
      accountSettingsNotice,
      accountSettingsSection,
      openAccountSettings,
      closeAccountSettings,
      importJobs,
      selectedImportId,
      selectImport,
      refreshImports,
      cancelImportJob,
      dismissImportJob,
    }),
    [accountSettingsNotice, accountSettingsOpen, accountSettingsSection, adminOpen, bumpMemoRefresh, bumpTodoRefresh, cancelImportJob, chatOpen, chatTarget, clearChatTarget, clearHistoryTarget, closeAccountSettings, closeAdmin, closePeek, closeShare, closeShareImage, dismissImportJob, drawerOpen, focusMemoComposer, focusTodoComposer, historyOpen, historyTarget, importJobs, memoFocusNonce, memoQuickFilter, memoRefreshNonce, memoTagFilter, memoTarget, openAccountSettings, openAdmin, openChat, openHistoryVersion, openMemo, openPeek, openShareImage, openTodo, peekPageId, pendingMemoShare, quickFindOpen, refreshImports, requestShare, selectImport, selectedImportId, setChatOpen, setHistoryOpen, shareImagePageId, sharePageId, toast, todoFocusNonce, todoNav, todoRefreshNonce, todoTarget],
  );

  return (
    <UiContext.Provider value={value}>
      {children}
      <CornerStack activity={<><PwaStatusBar /><SyncIndicator /><SaveRecovery /></>}>
        <ToastStack toasts={toasts} onDismiss={dismiss} />
      </CornerStack>
    </UiContext.Provider>
  );
}

export function useUi(): UiContextValue {
  const context = useContext(UiContext);
  if (!context) throw new Error("useUi must be used inside UiProvider");
  return context;
}
