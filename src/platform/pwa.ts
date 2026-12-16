import type { Person, SpaceSummary } from "../core/types";
import { ApiError } from "./http";
import { registerServiceWorkerUpdater, reportServiceWorkerUpdate } from "./app-update";
import { isDesktopWcoActive, onWcoVisibilityChange, syncDesktopWindowTheme } from "./desktop-shell";

export type OfflineSessionUser = Person & { siteRole: "admin" | "user" };

export interface SharedFilePayload {
  name: string;
  type: string;
  blob: Blob;
}

export interface SharedPayload {
  title: string;
  text: string;
  url: string;
  files: SharedFilePayload[];
  receivedAt: number;
}

export interface PwaState {
  standalone: boolean;
  installed: boolean;
  supportsWebInstall: boolean;
  canPromptInstall: boolean;
  isIosSafari: boolean;
}

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

export const THEME_COLORS = {
  light: "#ffffff",
  dark: "#191919",
} as const;

export const DESKTOP_TRAY_THEME_COLORS = {
  light: "#f4f4f1",
  dark: "#202020",
} as const;

let lastSyncedTheme: "light" | "dark" | null = null;

const OFFLINE_SESSION_KEY = "heinote:offline-session";
const SPACES_CACHE_PREFIX = "heinote:spaces:";
const SHARE_DB_NAME = "heinote-share-target";
const SHARE_STORE_NAME = "pending";
const SHARE_KEY = "latest";

let deferredPrompt: BeforeInstallPromptEvent | null = null;
let listenersInitialized = false;
let externalLinksInitialized = false;
let swRegistrationStarted = false;
const stateListeners = new Set<() => void>();

function detectStandalone(): boolean {
  if (typeof window === "undefined") return false;
  const mediaMatch = typeof window.matchMedia === "function"
    && window.matchMedia("(display-mode: standalone)").matches;
  const iosStandalone = Boolean((window.navigator as { standalone?: boolean }).standalone);
  return mediaMatch || iosStandalone;
}

function detectSupportsWebInstall(): boolean {
  if (typeof Navigator === "undefined") return false;
  return typeof (Navigator.prototype as { install?: unknown }).install === "function";
}

export function isIosSafari(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  const isIosDevice = /iphone|ipad|ipod/i.test(ua)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (!isIosDevice) return false;
  return /safari/i.test(ua) && !/crios|fxios|edgios|opios|ucbrowser/i.test(ua);
}

let currentState: PwaState = {
  standalone: detectStandalone(),
  installed: detectStandalone(),
  supportsWebInstall: detectSupportsWebInstall(),
  canPromptInstall: false,
  isIosSafari: isIosSafari(),
};

function updateState(patch: Partial<PwaState>): void {
  const next = { ...currentState, ...patch };
  if (
    next.standalone === currentState.standalone
    && next.installed === currentState.installed
    && next.supportsWebInstall === currentState.supportsWebInstall
    && next.canPromptInstall === currentState.canPromptInstall
    && next.isIosSafari === currentState.isIosSafari
  ) {
    return;
  }
  currentState = next;
  for (const listener of stateListeners) listener();
}

export function getPwaState(): PwaState {
  return currentState;
}

export function subscribePwaState(listener: () => void): () => void {
  stateListeners.add(listener);
  return () => { stateListeners.delete(listener); };
}

export function isStandalonePwa(): boolean {
  return detectStandalone();
}

/** Keep the mobile/desktop PWA titlebar & status bar matched to the active workspace theme. */
export function syncThemeColor(theme: "light" | "dark"): void {
  lastSyncedTheme = theme;
  syncDesktopWindowTheme(theme);
  if (typeof document === "undefined") return;
  const color = isDesktopWcoActive() ? DESKTOP_TRAY_THEME_COLORS[theme] : THEME_COLORS[theme];
  const metas = document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
  if (metas.length > 0) {
    metas.forEach((meta, index) => {
      if (index === 0) {
        meta.removeAttribute("media");
        meta.content = color;
      } else {
        meta.remove();
      }
    });
    return;
  }
  if (!document.head) return;
  const meta = document.createElement("meta");
  meta.name = "theme-color";
  meta.content = color;
  document.head.appendChild(meta);
}

/** Listen for browser installability events and standalone display-mode changes. */
export function initPwaInstallListeners(): void {
  if (typeof window === "undefined" || listenersInitialized) return;
  listenersInitialized = true;

  onWcoVisibilityChange(() => {
    const theme = lastSyncedTheme
      ?? (document.documentElement?.dataset.theme === "dark" ? "dark" : "light");
    syncThemeColor(theme);
  });

  updateState({
    standalone: detectStandalone(),
    installed: detectStandalone(),
    supportsWebInstall: detectSupportsWebInstall(),
    isIosSafari: isIosSafari(),
  });

  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
    updateState({ canPromptInstall: true, installed: false });
  });

  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    updateState({ installed: true, canPromptInstall: false });
  });

  if (typeof window.matchMedia === "function") {
    const query = window.matchMedia("(display-mode: standalone)");
    const onChange = () => {
      const standalone = detectStandalone();
      updateState({ standalone, ...(standalone ? { installed: true, canPromptInstall: false } : {}) });
    };
    query.addEventListener("change", onChange);
  }
}

/** Invoke the browser install consent UI directly inside a user click handler. */
export async function triggerPwaInstall(): Promise<{ outcome: "accepted" | "dismissed" | "aborted" | "unavailable" | "error"; message?: string }> {
  if (typeof navigator !== "undefined") {
    const navWithInstall = navigator as Navigator & { install?: () => Promise<void> };
    if (typeof navWithInstall.install === "function") {
      try {
        await navWithInstall.install();
        updateState({ installed: true, canPromptInstall: false });
        return { outcome: "accepted" };
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") {
          return { outcome: "aborted" };
        }
        return { outcome: "error", message: error instanceof Error ? error.message : "安装未能启动" };
      }
    }
  }

  if (!deferredPrompt) {
    return { outcome: "unavailable" };
  }

  // Save and clear the single-use event before awaiting the user's choice.
  const promptEvent = deferredPrompt;
  deferredPrompt = null;
  updateState({ canPromptInstall: Boolean(deferredPrompt) });
  try {
    await promptEvent.prompt();
    const { outcome } = await promptEvent.userChoice;
    if (outcome === "accepted") {
      updateState({ installed: true, canPromptInstall: false });
    }
    return { outcome };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      return { outcome: "aborted" };
    }
    return { outcome: "error", message: error instanceof Error ? error.message : "安装未能启动" };
  }
}

/** Register /sw.js in secure production contexts and surface waiting updates gently. */
export async function registerPwaServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (
    typeof window === "undefined"
    || typeof navigator === "undefined"
    || window.self !== window.top
    || !window.isSecureContext
    || !("serviceWorker" in navigator)
    || (import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV
    || swRegistrationStarted
  ) {
    return null;
  }
  swRegistrationStarted = true;

  const markWaiting = (reg: ServiceWorkerRegistration) => {
    reportServiceWorkerUpdate(reg);
  };

  try {
    const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    registerServiceWorkerUpdater(() => registration.update());
    if (registration.waiting && navigator.serviceWorker.controller) {
      markWaiting(registration);
    }
    registration.addEventListener("updatefound", () => {
      const installing = registration.installing;
      if (!installing) return;
      installing.addEventListener("statechange", () => {
        if (installing.state === "installed" && navigator.serviceWorker.controller) {
          markWaiting(registration);
        }
      });
    });

    return registration;
  } catch {
    swRegistrationStarted = false;
    return null;
  }
}

/** Prevent standalone PWA windows from navigating away to external origins without a back button. */
export function installStandaloneExternalLinkHandler(): void {
  if (typeof document === "undefined" || typeof window === "undefined" || externalLinksInitialized) return;
  externalLinksInitialized = true;
  document.addEventListener("click", (event) => {
    if (!detectStandalone() || event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest<HTMLAnchorElement>("a[href]");
    if (!anchor || anchor.target || anchor.hasAttribute("download")) return;
    let resolved: URL;
    try {
      resolved = new URL(anchor.href, window.location.href);
    } catch {
      return;
    }
    if ((resolved.protocol === "http:" || resolved.protocol === "https:") && resolved.origin !== window.location.origin) {
      event.preventDefault();
      window.open(resolved.href, "_blank", "noopener,noreferrer");
    }
  });
}

export function isNetworkError(reason: unknown): boolean {
  if (reason instanceof ApiError) return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  if (reason instanceof TypeError) return true;
  if (typeof DOMException !== "undefined" && reason instanceof DOMException && reason.name === "NetworkError") return true;
  if (reason instanceof Error) {
    return /failed to fetch|networkerror|network request failed|load failed|offline|err_internet_disconnected/i.test(reason.message);
  }
  return false;
}

export function readOfflineSession(): OfflineSessionUser | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(OFFLINE_SESSION_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const candidate = parsed as Record<string, unknown>;
    if (
      typeof candidate.id !== "string" || !candidate.id
      || typeof candidate.handle !== "string"
      || typeof candidate.displayName !== "string"
      || (candidate.siteRole !== "admin" && candidate.siteRole !== "user")
    ) {
      return null;
    }
    return {
      id: candidate.id,
      handle: candidate.handle,
      displayName: candidate.displayName,
      avatarUrl: typeof candidate.avatarUrl === "string" ? candidate.avatarUrl : null,
      siteRole: candidate.siteRole,
    };
  } catch {
    return null;
  }
}

export function writeOfflineSession(user: OfflineSessionUser): void {
  if (typeof localStorage === "undefined") return;
  try {
    const safeSnapshot: OfflineSessionUser = {
      id: user.id,
      handle: user.handle,
      displayName: user.displayName,
      avatarUrl: user.avatarUrl ?? null,
      siteRole: user.siteRole,
    };
    localStorage.setItem(OFFLINE_SESSION_KEY, JSON.stringify(safeSnapshot));
  } catch {
    // Ignore quota or storage-restricted failures.
  }
}

export function clearOfflineSession(): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(OFFLINE_SESSION_KEY);
  } catch {
    // Ignore storage errors on logout.
  }
}

export function readCachedSpaces(userId: string): SpaceSummary[] | null {
  if (typeof localStorage === "undefined" || !userId) return null;
  try {
    const raw = localStorage.getItem(`${SPACES_CACHE_PREFIX}${userId}`);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((item): item is SpaceSummary => Boolean(
      item
      && typeof item === "object"
      && typeof (item as SpaceSummary).spaceId === "string"
      && typeof (item as SpaceSummary).name === "string",
    ));
  } catch {
    return null;
  }
}

export function writeCachedSpaces(userId: string, spaces: readonly SpaceSummary[]): void {
  if (typeof localStorage === "undefined" || !userId) return;
  try {
    localStorage.setItem(`${SPACES_CACHE_PREFIX}${userId}`, JSON.stringify(spaces));
  } catch {
    // Ignore storage errors.
  }
}

export function clearCachedSpaces(userId?: string): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (userId) {
      localStorage.removeItem(`${SPACES_CACHE_PREFIX}${userId}`);
      return;
    }
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key?.startsWith(SPACES_CACHE_PREFIX)) keys.push(key);
    }
    for (const key of keys) localStorage.removeItem(key);
  } catch {
    // Ignore storage errors.
  }
}

function openShareDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(SHARE_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(SHARE_STORE_NAME)) {
          db.createObjectStore(SHARE_STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function normalizeShareRecord(raw: unknown): SharedPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const title = typeof obj.title === "string" ? obj.title.trim() : "";
  const text = typeof obj.text === "string" ? obj.text.trim() : "";
  const url = typeof obj.url === "string" ? obj.url.trim() : "";
  const rawFiles = Array.isArray(obj.files) ? obj.files : [];
  const files: SharedFilePayload[] = [];
  for (const item of rawFiles) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as Record<string, unknown>;
    if (candidate.blob instanceof Blob && candidate.blob.size > 0) {
      files.push({
        name: typeof candidate.name === "string" && candidate.name ? candidate.name : "shared-image",
        type: typeof candidate.type === "string" ? candidate.type : candidate.blob.type,
        blob: candidate.blob,
      });
    }
  }
  if (!title && !text && !url && files.length === 0) return null;
  return {
    title,
    text,
    url,
    files,
    receivedAt: typeof obj.receivedAt === "number" ? obj.receivedAt : Date.now(),
  };
}

export async function consumePendingShare(searchParams?: URLSearchParams): Promise<SharedPayload | null> {
  const db = await openShareDb();
  if (db) {
    try {
      const stored = await new Promise<unknown>((resolve) => {
        try {
          const tx = db.transaction(SHARE_STORE_NAME, "readwrite");
          const store = tx.objectStore(SHARE_STORE_NAME);
          const getReq = store.get(SHARE_KEY);
          getReq.onsuccess = () => {
            const value = getReq.result;
            store.delete(SHARE_KEY);
            resolve(value);
          };
          getReq.onerror = () => resolve(null);
          tx.onabort = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
      const normalized = normalizeShareRecord(stored);
      if (normalized) return normalized;
    } finally {
      db.close();
    }
  }

  if (!searchParams) return null;
  return normalizeShareRecord({
    title: searchParams.get("title") ?? "",
    text: searchParams.get("text") ?? "",
    url: searchParams.get("url") ?? "",
    files: [],
    receivedAt: Date.now(),
  });
}

export async function clearPendingShare(): Promise<void> {
  const db = await openShareDb();
  if (db) {
    try {
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(SHARE_STORE_NAME, "readwrite");
          tx.objectStore(SHARE_STORE_NAME).delete(SHARE_KEY);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
    } finally {
      db.close();
    }
  }
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    navigator.serviceWorker.controller?.postMessage({ type: "CLEAR_SHARE_CACHE" });
  }
}

export function formatSharedText(payload: Pick<SharedPayload, "title" | "text" | "url">): string {
  const title = payload.title.trim();
  const text = payload.text.trim();
  const url = payload.url.trim();
  const parts: string[] = [];
  if (title && title !== text && title !== url) {
    parts.push(title);
  }
  if (text) {
    parts.push(text);
  }
  if (url && !text.includes(url)) {
    parts.push(url);
  }
  return parts.join("\n").trim();
}

export function __resetPwaForTests(): void {
  deferredPrompt = null;
  registerServiceWorkerUpdater(null);
  listenersInitialized = false;
  externalLinksInitialized = false;
  swRegistrationStarted = false;
  stateListeners.clear();
  currentState = {
    standalone: false,
    installed: false,
    supportsWebInstall: false,
    canPromptInstall: false,
    isIosSafari: false,
  };
}
