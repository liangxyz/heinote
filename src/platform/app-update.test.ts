import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetAppUpdateForTests,
  applyAppUpdate,
  checkForAppUpdate,
  dismissAppUpdate,
  getAppUpdateState,
  registerServiceWorkerUpdater,
  reportServerVersion,
  reportServiceWorkerUpdate,
  reportStaleChunk,
  subscribeAppUpdateState,
} from "./app-update";

describe("platform/app-update", () => {
  const reloadSpy = vi.fn();
  const metaValues = new Map<string, string>();
  const swListeners = new Map<string, Array<() => void>>();

  beforeEach(() => {
    reloadSpy.mockReset();
    metaValues.clear();
    swListeners.clear();

    vi.stubGlobal("document", {
      visibilityState: "visible",
      querySelector: (selector: string) => {
        const match = /^meta\[name="([^"]+)"\]$/.exec(selector);
        if (!match) return null;
        const val = metaValues.get(match[1]);
        if (val === undefined) return null;
        return { getAttribute: (attr: string) => (attr === "content" ? val : null) };
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    vi.stubGlobal("window", {
      location: { reload: reloadSpy },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    vi.stubGlobal("navigator", {
      onLine: true,
      serviceWorker: {
        addEventListener: (type: string, handler: () => void) => {
          const list = swListeners.get(type) ?? [];
          list.push(handler);
          swListeners.set(type, list);
        },
      },
    });

    metaValues.set("heinote-version", "0.1.68");
    metaValues.set("heinote-build", "build-aaa111");
    __resetAppUpdateForTests();
  });

  afterEach(() => {
    __resetAppUpdateForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("reads initial version and buildId from meta tags and ignores placeholder values", () => {
    expect(getAppUpdateState()).toEqual({
      available: false,
      dismissed: false,
      currentVersion: "0.1.68",
      currentBuildId: "build-aaa111",
      latestVersion: "",
      latestBuildId: "",
      source: null,
      desktopMode: null,
      desktopStaged: false,
      desktopState: "",
    });

    metaValues.set("heinote-version", "__HEINOTE_VERSION__");
    metaValues.set("heinote-build", "");
    __resetAppUpdateForTests();
    expect(getAppUpdateState().currentVersion).toBe("");
    expect(getAppUpdateState().currentBuildId).toBe("");
  });

  it("ignores matching version/buildId (same-build restart) and dev sentinel", () => {
    const listener = vi.fn();
    const unsub = subscribeAppUpdateState(listener);

    expect(reportServerVersion({ version: "0.1.68", buildId: "build-aaa111" })).toBe(false);
    expect(reportServerVersion({ version: "0.1.68", buildId: "dev" })).toBe(false);
    expect(reportServerVersion({})).toBe(false);

    expect(getAppUpdateState().available).toBe(false);
    expect(listener).not.toHaveBeenCalled();
    unsub();
  });

  it("detects both version upgrades and same-version frontend rebuilds, notifying swUpdater once per key", () => {
    const swUpdate = vi.fn().mockResolvedValue(undefined);
    registerServiceWorkerUpdater(swUpdate);

    // Same version, new buildId
    expect(reportServerVersion({ version: "0.1.68", buildId: "build-bbb222" })).toBe(true);
    expect(getAppUpdateState()).toMatchObject({
      available: true,
      dismissed: false,
      latestVersion: "0.1.68",
      latestBuildId: "build-bbb222",
      source: "server",
    });
    expect(swUpdate).toHaveBeenCalledTimes(1);

    // Reporting the same update again does not re-trigger swUpdater
    expect(reportServerVersion({ version: "0.1.68", buildId: "build-bbb222" })).toBe(true);
    expect(swUpdate).toHaveBeenCalledTimes(1);

    // Newer version with same buildId still triggers
    expect(reportServerVersion({ version: "0.1.69", buildId: "build-aaa111" })).toBe(true);
    expect(getAppUpdateState().latestVersion).toBe("0.1.69");
    expect(swUpdate).toHaveBeenCalledTimes(2);
  });

  it("captures baseline when page has no meta tags and prompts only on subsequent change", () => {
    metaValues.clear();
    __resetAppUpdateForTests();

    expect(reportServerVersion({ version: "0.1.68", buildId: "build-aaa111" })).toBe(false);
    expect(getAppUpdateState()).toMatchObject({
      available: false,
      currentVersion: "0.1.68",
      currentBuildId: "build-aaa111",
    });

    expect(reportServerVersion({ version: "0.1.68", buildId: "build-bbb222" })).toBe(true);
    expect(getAppUpdateState().available).toBe(true);
  });

  it("keeps dismissal per update key, suppresses racing SW registration, and re-prompts on newer build", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ version: "0.1.69", buildId: "build-bbb222" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    expect(reportServerVersion({ version: "0.1.69", buildId: "build-bbb222" })).toBe(true);
    dismissAppUpdate();
    expect(getAppUpdateState().dismissed).toBe(true);

    // Repeated report of same build stays dismissed
    reportServerVersion({ version: "0.1.69", buildId: "build-bbb222" });
    expect(getAppUpdateState().dismissed).toBe(true);

    // Racing SW install finishing for that same release stays dismissed (while checking /api/version)
    const waitingWorker = { postMessage: vi.fn() } as unknown as ServiceWorker;
    reportServiceWorkerUpdate({ waiting: waitingWorker } as unknown as ServiceWorkerRegistration);
    await Promise.resolve();
    expect(getAppUpdateState().dismissed).toBe(true);

    // A genuinely newer version re-surfaces the prompt
    reportServerVersion({ version: "0.1.70", buildId: "build-ccc333" });
    expect(getAppUpdateState()).toMatchObject({
      available: true,
      dismissed: false,
      latestVersion: "0.1.70",
      latestBuildId: "build-ccc333",
    });
  });

  it("silently activates a waiting SW without prompting when /api/version matches the loaded page", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ version: "0.1.68", buildId: "build-aaa111" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const postMessage = vi.fn();
    const waitingWorker = { postMessage } as unknown as ServiceWorker;
    reportServiceWorkerUpdate({ waiting: waitingWorker } as unknown as ServiceWorkerRegistration);

    // Must not flash an unverified SW-only prompt while /api/version is in flight
    expect(getAppUpdateState().available).toBe(false);

    await vi.waitFor(() => {
      expect(postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
    });
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(getAppUpdateState()).toMatchObject({
      available: false,
      dismissed: false,
      source: null,
      latestVersion: "",
    });
    expect(reloadSpy).not.toHaveBeenCalled();
  });

  it("verifies waiting SW against /api/version and surfaces versioned server update directly", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ version: "0.1.69", buildId: "build-bbb222" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const postMessage = vi.fn();
    const waitingWorker = { postMessage } as unknown as ServiceWorker;
    reportServiceWorkerUpdate({ waiting: waitingWorker } as unknown as ServiceWorkerRegistration);
    expect(getAppUpdateState().available).toBe(false);

    await vi.waitFor(() => {
      expect(getAppUpdateState()).toMatchObject({
        available: true,
        dismissed: false,
        source: "server",
        latestVersion: "0.1.69",
        latestBuildId: "build-bbb222",
      });
    });
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("falls back to SW-only prompt when verification fails, clears it once current, and suppresses dismissal adoption", async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);

    const postMessage = vi.fn();
    const waitingWorker = { postMessage } as unknown as ServiceWorker;
    reportServiceWorkerUpdate({ waiting: waitingWorker } as unknown as ServiceWorkerRegistration);

    await vi.waitFor(() => {
      expect(getAppUpdateState()).toMatchObject({ available: true, dismissed: false, source: "sw" });
    });

    // When /api/version later confirms the page is already current, clear stale SW prompt & silently activate
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ version: "0.1.68", buildId: "build-aaa111" }),
    });
    await expect(checkForAppUpdate({ force: true })).resolves.toBe(false);
    expect(getAppUpdateState()).toMatchObject({ available: false, source: null });
    expect(postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });

    // If an offline SW-only prompt is dismissed while a subsequent /api/version check is in flight,
    // adopting that version stays dismissed.
    __resetAppUpdateForTests({ version: "0.1.68", buildId: "build-aaa111" });
    let resolveFetch!: (value: unknown) => void;
    const secondFetch = vi.fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFetch = resolve; }));
    vi.stubGlobal("fetch", secondFetch);

    const waitingWorker2 = { postMessage: vi.fn() } as unknown as ServiceWorker;
    reportServiceWorkerUpdate({ waiting: waitingWorker2 } as unknown as ServiceWorkerRegistration);
    await vi.waitFor(() => {
      expect(getAppUpdateState()).toMatchObject({ available: true, dismissed: false, source: "sw" });
    });

    const pendingCheck = checkForAppUpdate({ force: true });
    dismissAppUpdate();
    expect(getAppUpdateState().dismissed).toBe(true);

    resolveFetch({
      ok: true,
      json: async () => ({ version: "0.1.69", buildId: "build-bbb222" }),
    });
    await pendingCheck;
    expect(getAppUpdateState().latestVersion).toBe("0.1.69");
    expect(getAppUpdateState().dismissed).toBe(true);
  });

  it("reportStaleChunk clears dismissal, marks available, and forces version recheck", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ version: "0.1.71", buildId: "build-ddd444" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    reportServerVersion({ version: "0.1.69", buildId: "build-bbb222" });
    dismissAppUpdate();
    expect(getAppUpdateState().dismissed).toBe(true);

    reportStaleChunk();
    expect(getAppUpdateState()).toMatchObject({ available: true, dismissed: false });
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(getAppUpdateState().latestVersion).toBe("0.1.71");
    });
  });

  it("throttles checkForAppUpdate, respects force/offline, and handles network failures quietly", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T10:00:00Z"));

    const swUpdate = vi.fn().mockResolvedValue(undefined);
    registerServiceWorkerUpdater(swUpdate);

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ version: "0.1.68", buildId: "build-aaa111" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await checkForAppUpdate({ checkSw: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/version", expect.objectContaining({ cache: "no-store" }));
    expect(swUpdate).toHaveBeenCalledTimes(1);

    // Throttled within 60s
    vi.advanceTimersByTime(30_000);
    await checkForAppUpdate({ checkSw: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Force bypasses throttle
    await checkForAppUpdate({ force: true, checkSw: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(swUpdate).toHaveBeenCalledTimes(2);

    // Skips when offline
    vi.stubGlobal("navigator", { onLine: false });
    await checkForAppUpdate({ force: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Network failure stays silent
    vi.stubGlobal("navigator", { onLine: true });
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(checkForAppUpdate({ force: true })).resolves.toBe(false);
  });

  it("flushes pending edits before SKIP_WAITING and reloads on controllerchange or fallback timeout", async () => {
    vi.useFakeTimers();

    let flushResolved = false;
    const flush = vi.fn().mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      flushResolved = true;
    });

    const postMessage = vi.fn();
    const waitingWorker = { postMessage } as unknown as ServiceWorker;
    reportServiceWorkerUpdate({ waiting: waitingWorker } as unknown as ServiceWorkerRegistration);

    const applyPromise = applyAppUpdate(flush);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(postMessage).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(50);
    await applyPromise;
    expect(flushResolved).toBe(true);
    expect(postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
    expect(reloadSpy).not.toHaveBeenCalled();

    // controllerchange triggers reload immediately
    for (const handler of swListeners.get("controllerchange") ?? []) handler();
    expect(reloadSpy).toHaveBeenCalledTimes(1);

    // Fallback timeout fires reload if controllerchange never arrives
    vi.advanceTimersByTime(2_000);
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it("caps flush wait by timeout and reloads via fallback or directly without SW", async () => {
    vi.useFakeTimers();

    const hangingFlush = vi.fn().mockImplementation(() => new Promise(() => {}));
    const postMessage = vi.fn();
    reportServiceWorkerUpdate({ waiting: { postMessage } as unknown as ServiceWorker } as unknown as ServiceWorkerRegistration);

    const applyPromise = applyAppUpdate(hangingFlush);
    await vi.advanceTimersByTimeAsync(1_500);
    await applyPromise;
    expect(postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });

    // No controllerchange arrives -> fallback reload fires
    await vi.advanceTimersByTimeAsync(1_200);
    expect(reloadSpy).toHaveBeenCalledTimes(1);

    // Without waiting SW, reloads directly
    __resetAppUpdateForTests({ version: "0.1.68", buildId: "build-aaa111" });
    await applyAppUpdate();
    expect(reloadSpy).toHaveBeenCalledTimes(2);
  });

  it("surfaces staged desktop update from /api/version and applies it with flush and reload", async () => {
    vi.useFakeTimers();
    let versionCalls = 0;
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/desktop-update/apply" && init?.method === "POST") {
        return {
          ok: true,
          status: 202,
          json: async () => ({ managed: true, state: "applying", latestVersion: "0.1.98" }),
        };
      }
      versionCalls += 1;
      if (versionCalls === 1 || versionCalls === 2) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            version: "0.1.68",
            buildId: "build-aaa111",
            startedAt: "2026-12-10T01:00:00.000Z",
            desktopUpdate: {
              managed: true,
              state: "ready",
              available: true,
              latestVersion: "0.1.98",
              mode: "hot_update",
              staged: true,
            },
          }),
        };
      }
      if (versionCalls === 3) {
        throw new TypeError("Failed to fetch");
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          version: "0.1.98",
          buildId: "build-new999",
          startedAt: "2026-12-10T01:05:00.000Z",
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(checkForAppUpdate({ force: true })).resolves.toBe(true);
    expect(getAppUpdateState()).toMatchObject({
      available: true,
      dismissed: false,
      latestVersion: "0.1.98",
      source: "desktop",
      desktopMode: "hot_update",
      desktopStaged: true,
    });

    const flush = vi.fn().mockResolvedValue(undefined);
    const applyPromise = applyAppUpdate(flush);
    await vi.advanceTimersByTimeAsync(2000);
    await applyPromise;

    expect(flush).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/desktop-update/apply",
      expect.objectContaining({ method: "POST" }),
    );
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });
});
