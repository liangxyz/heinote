import { useEffect, useSyncExternalStore } from "react";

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

export interface DesktopShellSnapshot {
  active: boolean;
  platform: DesktopPlatform | null;
  maximized: boolean;
  fullscreen: boolean;
  chromeClaimed: boolean;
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
  platform: null,
  maximized: false,
  fullscreen: false,
  chromeClaimed: false,
};

let chromeClaimCount = 0;
let listenersBound = false;
let bridgeUnsubscribe: (() => void) | null = null;
let cachedSnapshot: DesktopShellSnapshot = INACTIVE_SNAPSHOT;
const storeListeners = new Set<() => void>();

function normalizePlatform(raw: string | undefined): DesktopPlatform | null {
  if (raw === "windows" || raw === "darwin" || raw === "linux" || raw === "other") return raw;
  return null;
}

function readSnapshot(): DesktopShellSnapshot {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return INACTIVE_SNAPSHOT;
  }
  const bridge = window.__HEINOTE_DESKTOP__;
  const root = document.documentElement;
  const active = Boolean(
    bridge?.shell === "wails"
    || window.__HEINOTE_DESKTOP_SHELL__ === "wails"
    || root?.dataset.desktopShell === "wails",
  );
  if (!active) return INACTIVE_SNAPSHOT;

  const platform = normalizePlatform(
    bridge?.platform
    ?? window.__HEINOTE_DESKTOP_PLATFORM__
    ?? root?.dataset.desktopPlatform,
  ) ?? "other";

  const state = bridge?.getState?.();
  const maximized = state ? Boolean(state.maximized) : root?.dataset.desktopMaximized === "true";
  const fullscreen = state ? Boolean(state.fullscreen) : root?.dataset.desktopFullscreen === "true";
  const chromeClaimed = chromeClaimCount > 0;

  if (
    cachedSnapshot.active === active
    && cachedSnapshot.platform === platform
    && cachedSnapshot.maximized === maximized
    && cachedSnapshot.fullscreen === fullscreen
    && cachedSnapshot.chromeClaimed === chromeClaimed
  ) {
    return cachedSnapshot;
  }

  cachedSnapshot = { active, platform, maximized, fullscreen, chromeClaimed };
  return cachedSnapshot;
}

function notify(): void {
  readSnapshot();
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
