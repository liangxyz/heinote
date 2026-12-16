import { useEffect, useSyncExternalStore } from "react";

export type DesktopShellKind = "wails" | "pwa-wco" | null;
export type DesktopPlatform = "windows" | "darwin" | "linux" | "other";

export interface DesktopWindowState {
  maximized: boolean;
  fullscreen: boolean;
}

export interface DesktopBridgeApi {
  shell: "wails";
  platform: DesktopPlatform;
  getState(): DesktopWindowState;
  setState(next: Partial<DesktopWindowState>): void;
  subscribe(listener: (state: DesktopWindowState) => void): () => void;
  minimize(): boolean;
  toggleMaximize(): boolean;
  close(): boolean;
  setTheme(theme: "light" | "dark"): boolean;
  requestState(): boolean;
  startDrag(): boolean;
  toggleTitlebarDoubleClick(): boolean;
}

interface WindowControlsOverlayLike extends EventTarget {
  readonly visible: boolean;
  getTitlebarAreaRect(): DOMRect;
}

export interface DesktopShellSnapshot {
  active: boolean;
  shell: DesktopShellKind;
  platform: DesktopPlatform | null;
  maximized: boolean;
  fullscreen: boolean;
  chromeClaimed: boolean;
  wcoInsetLeft: number;
  wcoInsetRight: number;
  wcoHeight: number;
}

declare global {
  interface Window {
    __HEINOTE_DESKTOP_SHELL__?: string;
    __HEINOTE_DESKTOP_PLATFORM__?: DesktopPlatform;
    __HEINOTE_DESKTOP__?: DesktopBridgeApi;
  }
}

const INACTIVE_SNAPSHOT: DesktopShellSnapshot = {
  active: false,
  shell: null,
  platform: null,
  maximized: false,
  fullscreen: false,
  chromeClaimed: false,
  wcoInsetLeft: 0,
  wcoInsetRight: 0,
  wcoHeight: 0,
};

let chromeClaimCount = 0;
let listenersBound = false;
let bridgeUnsubscribe: (() => void) | null = null;
let cachedSnapshot: DesktopShellSnapshot = INACTIVE_SNAPSHOT;
const storeListeners = new Set<() => void>();
const wcoVisibilityCallbacks = new Set<() => void>();
let lastWcoVisible = false;

function normalizePlatform(raw: string | undefined): DesktopPlatform | null {
  if (raw === "windows" || raw === "darwin" || raw === "linux" || raw === "other") return raw;
  return null;
}

function getWindowControlsOverlay(): WindowControlsOverlayLike | null {
  if (typeof navigator === "undefined") return null;
  const candidate = (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlayLike }).windowControlsOverlay;
  if (!candidate || typeof candidate.getTitlebarAreaRect !== "function") return null;
  return candidate;
}

function clearWcoRootAttrs(root: HTMLElement | null): void {
  if (!root) return;
  if (root.dataset.desktopShell === "pwa-wco") {
    delete root.dataset.desktopShell;
  }
  delete root.dataset.wcoLeft;
  delete root.dataset.wcoRight;
  root.style.removeProperty("--wco-left");
  root.style.removeProperty("--wco-right");
  root.style.removeProperty("--wco-height");
}

function readSnapshot(): DesktopShellSnapshot {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return INACTIVE_SNAPSHOT;
  }
  const bridge = window.__HEINOTE_DESKTOP__;
  const root = document.documentElement;
  const chromeClaimed = chromeClaimCount > 0;

  const isWails = Boolean(
    bridge?.shell === "wails"
    || window.__HEINOTE_DESKTOP_SHELL__ === "wails"
    || root?.dataset.desktopShell === "wails",
  );
  if (isWails) {
    const platform = normalizePlatform(
      bridge?.platform
      ?? window.__HEINOTE_DESKTOP_PLATFORM__
      ?? root?.dataset.desktopPlatform,
    ) ?? "other";

    const state = bridge?.getState?.();
    const maximized = state ? Boolean(state.maximized) : root?.dataset.desktopMaximized === "true";
    const fullscreen = state ? Boolean(state.fullscreen) : root?.dataset.desktopFullscreen === "true";

    // WebView2's AddScriptToExecuteOnDocumentCreated runs before <html> exists,
    // so ensure root dataset attributes stay synced once the document mounts.
    if (root) {
      if (root.dataset.desktopShell !== "wails") root.dataset.desktopShell = "wails";
      if (root.dataset.desktopPlatform !== platform) root.dataset.desktopPlatform = platform;
      const maxStr = maximized ? "true" : "false";
      const fullStr = fullscreen ? "true" : "false";
      if (root.dataset.desktopMaximized !== maxStr) root.dataset.desktopMaximized = maxStr;
      if (root.dataset.desktopFullscreen !== fullStr) root.dataset.desktopFullscreen = fullStr;
    }

    if (
      cachedSnapshot.active
      && cachedSnapshot.shell === "wails"
      && cachedSnapshot.platform === platform
      && cachedSnapshot.maximized === maximized
      && cachedSnapshot.fullscreen === fullscreen
      && cachedSnapshot.chromeClaimed === chromeClaimed
      && cachedSnapshot.wcoInsetLeft === 0
      && cachedSnapshot.wcoInsetRight === 0
      && cachedSnapshot.wcoHeight === 0
    ) {
      return cachedSnapshot;
    }

    cachedSnapshot = {
      active: true,
      shell: "wails",
      platform,
      maximized,
      fullscreen,
      chromeClaimed,
      wcoInsetLeft: 0,
      wcoInsetRight: 0,
      wcoHeight: 0,
    };
    return cachedSnapshot;
  }

  const wco = getWindowControlsOverlay();
  if (wco && wco.visible) {
    const rect = wco.getTitlebarAreaRect();
    const viewportWidth = window.innerWidth || root?.clientWidth || 0;
    const insetLeft = Math.max(0, Math.round(rect?.x || 0));
    const rectWidth = rect?.width || 0;
    const insetRight = rectWidth > 0 && viewportWidth > 0
      ? Math.max(0, Math.round(viewportWidth - (insetLeft + rectWidth)))
      : 0;
    const height = Math.max(36, Math.round(rect?.height || 0));

    if (root) {
      root.dataset.desktopShell = "pwa-wco";
      root.dataset.wcoLeft = insetLeft > 8 ? "true" : "false";
      root.dataset.wcoRight = insetRight > 8 ? "true" : "false";
      root.style.setProperty("--wco-left", `${insetLeft}px`);
      root.style.setProperty("--wco-right", `${insetRight}px`);
      root.style.setProperty("--wco-height", `${height}px`);
    }

    if (
      cachedSnapshot.active
      && cachedSnapshot.shell === "pwa-wco"
      && cachedSnapshot.chromeClaimed === chromeClaimed
      && cachedSnapshot.wcoInsetLeft === insetLeft
      && cachedSnapshot.wcoInsetRight === insetRight
      && cachedSnapshot.wcoHeight === height
    ) {
      return cachedSnapshot;
    }

    cachedSnapshot = {
      active: true,
      shell: "pwa-wco",
      platform: null,
      maximized: false,
      fullscreen: false,
      chromeClaimed,
      wcoInsetLeft: insetLeft,
      wcoInsetRight: insetRight,
      wcoHeight: height,
    };
    return cachedSnapshot;
  }

  clearWcoRootAttrs(root);
  if (!cachedSnapshot.active) return INACTIVE_SNAPSHOT;
  cachedSnapshot = INACTIVE_SNAPSHOT;
  return cachedSnapshot;
}

function notify(): void {
  const prevWco = lastWcoVisible;
  const next = readSnapshot();
  lastWcoVisible = next.shell === "pwa-wco";
  if (prevWco !== lastWcoVisible) {
    for (const cb of wcoVisibilityCallbacks) cb();
  }
  for (const listener of storeListeners) listener();
}

function attachBridgeSubscription(): void {
  if (typeof window === "undefined") return;
  if (bridgeUnsubscribe) {
    bridgeUnsubscribe();
    bridgeUnsubscribe = null;
  }
  const bridge = window.__HEINOTE_DESKTOP__;
  if (bridge && typeof bridge.subscribe === "function") {
    bridgeUnsubscribe = bridge.subscribe(() => notify());
  }
}

function ensureGlobalListeners(): void {
  if (typeof window === "undefined" || listenersBound) return;
  listenersBound = true;
  attachBridgeSubscription();

  window.addEventListener("heinote:desktop-bridge-ready", () => {
    attachBridgeSubscription();
    const theme = document.documentElement?.dataset.theme;
    if (theme === "light" || theme === "dark") {
      syncDesktopWindowTheme(theme);
    }
    notify();
  });

  const wco = getWindowControlsOverlay();
  if (wco && typeof wco.addEventListener === "function") {
    wco.addEventListener("geometrychange", () => notify());
    window.addEventListener("resize", () => {
      if (wco.visible) notify();
    });
  }

  const initial = readSnapshot();
  lastWcoVisible = initial.shell === "pwa-wco";
}

export function initDesktopShell(): void {
  ensureGlobalListeners();
  notify();
}

export function isDesktopWcoActive(): boolean {
  ensureGlobalListeners();
  return readSnapshot().shell === "pwa-wco";
}

export function onWcoVisibilityChange(listener: () => void): () => void {
  ensureGlobalListeners();
  wcoVisibilityCallbacks.add(listener);
  return () => {
    wcoVisibilityCallbacks.delete(listener);
  };
}

export function getDesktopShellSnapshot(): DesktopShellSnapshot {
  ensureGlobalListeners();
  return readSnapshot();
}

export function subscribeDesktopShell(listener: () => void): () => void {
  ensureGlobalListeners();
  storeListeners.add(listener);
  return () => {
    storeListeners.delete(listener);
  };
}

export function useDesktopShell(): DesktopShellSnapshot {
  return useSyncExternalStore(subscribeDesktopShell, getDesktopShellSnapshot, () => INACTIVE_SNAPSHOT);
}

/** Claims integrated workspace desktop chrome so the fallback top overlay hides. */
export function useClaimDesktopChrome(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    chromeClaimCount += 1;
    notify();
    return () => {
      chromeClaimCount = Math.max(0, chromeClaimCount - 1);
      notify();
    };
  }, [active]);
}

export function minimizeDesktopWindow(): void {
  window.__HEINOTE_DESKTOP__?.minimize?.();
}

export function toggleMaximizeDesktopWindow(): void {
  window.__HEINOTE_DESKTOP__?.toggleMaximize?.();
}

export function closeDesktopWindow(): void {
  window.__HEINOTE_DESKTOP__?.close?.();
}

export function syncDesktopWindowTheme(theme: "light" | "dark"): void {
  if (typeof window === "undefined") return;
  window.__HEINOTE_DESKTOP__?.setTheme?.(theme);
}
