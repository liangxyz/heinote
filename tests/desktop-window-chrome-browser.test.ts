import { test, expect, type Page } from "@playwright/test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "Desktop-chrome-password-2026!";
const SHOT_DIR = process.env.DESKTOP_CHROME_SHOT_DIR ?? "";

test.use({ colorScheme: "light", deviceScaleFactor: 2, viewport: { width: 1320, height: 860 } });

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-desktop-chrome-"));
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1", github: null, dev: process.env.HEINOTE_TEST_DEV === "1" });
  if (SHOT_DIR) await mkdir(SHOT_DIR, { recursive: true }).catch(() => undefined);
});

test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-desktop-chrome-/);
    await rm(target, { recursive: true, force: true });
  }
});

async function captureShot(page: Page, name: string) {
  if (!SHOT_DIR) return;
  await page.screenshot({ path: join(SHOT_DIR, name) });
}

async function installMockDesktopBridge(page: Page, platform: "windows" | "darwin") {
  await page.addInitScript((plat: "windows" | "darwin") => {
    const log: string[] = [];
    let state = { maximized: false, fullscreen: false };
    const listeners: Array<(s: { maximized: boolean; fullscreen: boolean }) => void> = [];

    const applyAttrs = () => {
      const root = document.documentElement;
      if (!root) return;
      root.dataset.desktopShell = "wails";
      root.dataset.desktopPlatform = plat;
      root.dataset.desktopMaximized = state.maximized ? "true" : "false";
      root.dataset.desktopFullscreen = state.fullscreen ? "true" : "false";
    };

    const setState = (next: Partial<{ maximized: boolean; fullscreen: boolean }>) => {
      state = {
        maximized: next.maximized ?? state.maximized,
        fullscreen: next.fullscreen ?? state.fullscreen,
      };
      applyAttrs();
      for (const fn of listeners) fn({ ...state });
    };

    (window as unknown as { __HEINOTE_TEST_DESKTOP_LOG__: string[] }).__HEINOTE_TEST_DESKTOP_LOG__ = log;
    (window as unknown as { __HEINOTE_DESKTOP_SHELL__: string }).__HEINOTE_DESKTOP_SHELL__ = "wails";
    (window as unknown as { __HEINOTE_DESKTOP_PLATFORM__: string }).__HEINOTE_DESKTOP_PLATFORM__ = plat;
    (window as unknown as { __HEINOTE_DESKTOP__: unknown }).__HEINOTE_DESKTOP__ = {
      shell: "wails",
      platform: plat,
      getState: () => ({ ...state }),
      setState,
      subscribe: (fn: (s: { maximized: boolean; fullscreen: boolean }) => void) => {
        listeners.push(fn);
        return () => {
          const i = listeners.indexOf(fn);
          if (i >= 0) listeners.splice(i, 1);
        };
      },
      minimize: () => { log.push("minimize"); return true; },
      toggleMaximize: () => {
        log.push("toggleMaximize");
        setState({ maximized: !state.maximized });
        return true;
      },
      close: () => { log.push("close"); return true; },
      setTheme: (theme: "light" | "dark") => { log.push(`theme:${theme}`); return true; },
      requestState: () => { log.push("requestState"); return true; },
      startDrag: () => { log.push("startDrag"); return true; },
      toggleTitlebarDoubleClick: () => { log.push("dblclick"); return true; },
    };

    applyAttrs();
    document.addEventListener("DOMContentLoaded", applyAttrs, { once: true });
  }, platform);
}

async function register(page: Page, handle: string) {
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="displayName"]').fill(handle);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  const identity = page.getByRole("button", { name: "切换空间", exact: true });
  await expect(identity).toBeVisible();
}

test("Windows frameless desktop shell integrates caption buttons into TabBar, Feeds, Admin, and Auth fallback", async ({ page }) => {
  await installMockDesktopBridge(page, "windows");
  await page.goto(server.url);

  // 1. Auth screen shows fallback chrome flush top-right.
  const fallback = page.locator(".desktop-fallback-chrome");
  await expect(fallback).toBeVisible();
  const fallbackClose = fallback.getByRole("button", { name: "关闭窗口" });
  await expect(fallbackClose).toBeVisible();
  const fbBox = await fallbackClose.boundingBox();
  expect(fbBox).not.toBeNull();
  expect(Math.round(fbBox!.x + fbBox!.width)).toBe(1320);
  expect(Math.round(fbBox!.y)).toBe(0);
  await captureShot(page, "win-auth-light.png");

  // 2. Register & enter workspace: fallback hides, TabBar owns controls flush top-right.
  await register(page, "winuser");
  await expect(fallback).toHaveCount(0);

  // Create two pages so tabs & split view are active and visually verifiable.
  await page.locator(".tabbar").getByRole("button", { name: "新建标签页" }).click();
  await expect(page.locator(".pane-tab")).toHaveCount(1);
  await page.locator(".tabbar").getByRole("button", { name: "新建标签页" }).click();
  await expect(page.locator(".pane-tab")).toHaveCount(2);

  const controls = page.locator(".tabbar .desktop-win-controls");
  await expect(controls).toHaveCount(1);
  const closeBox = await controls.getByRole("button", { name: "关闭窗口" }).boundingBox();
  expect(closeBox).not.toBeNull();
  expect(Math.round(closeBox!.x + closeBox!.width)).toBe(1320);
  expect(Math.round(closeBox!.y)).toBe(0);
  expect(Math.round(closeBox!.height)).toBe(36);

  const spacerBox = await page.locator(".tabbar__spacer").boundingBox();
  expect(spacerBox).not.toBeNull();
  expect(spacerBox!.width).toBeGreaterThanOrEqual(36);

  // Clicking minimize, maximize/restore, close routes cleanly to native bridge.
  await controls.getByRole("button", { name: "最小化" }).click();
  await controls.getByRole("button", { name: "最大化" }).click();
  await expect(controls.getByRole("button", { name: "还原窗口" })).toBeVisible();
  await controls.getByRole("button", { name: "还原窗口" }).click();
  await expect(controls.getByRole("button", { name: "最大化" })).toBeVisible();
  await controls.getByRole("button", { name: "关闭窗口" }).click();
  await page.mouse.move(10, 10);

  const log = await page.evaluate(() => (window as unknown as { __HEINOTE_TEST_DESKTOP_LOG__: string[] }).__HEINOTE_TEST_DESKTOP_LOG__);
  expect(log).toContain("minimize");
  expect(log.filter((item) => item === "toggleMaximize").length).toBe(2);
  expect(log).toContain("close");
  expect(log).toContain("theme:light");

  const notesIslandTop = Math.round((await page.locator(".pane-island").boundingBox())!.y);
  expect(notesIslandTop).toBe(36);
  await captureShot(page, "win-notes-light.png");

  // 3. Split view renders controls ONLY on the right pane.
  await page.locator(".tabbar").getByRole("button", { name: "左右分屏" }).click();
  await expect(page.locator(".tabbar")).toHaveCount(2);
  await expect(page.locator(".tabbar .desktop-win-controls")).toHaveCount(1);
  await expect(page.locator('.tabbar[data-pane-id="right"] .desktop-win-controls')).toHaveCount(1);
  await expect(page.locator('.tabbar[data-pane-id="left"] .desktop-win-controls')).toHaveCount(0);
  await captureShot(page, "win-split-light.png");
  await page.locator('.tabbar[data-pane-id="right"]').getByRole("button", { name: "合并为单栏" }).click();

  // 4. Memos feed view keeps a 36px draggable tray strip + flush top-right controls aligned with Notes.
  await page.locator(".rail").getByRole("tab", { name: "Memos", exact: true }).click();
  await expect(page.locator(".desktop-tray-strip .desktop-win-controls")).toHaveCount(1);
  const memosIslandTop = Math.round((await page.locator(".app-main--desktop-feed .pane-island").boundingBox())!.y);
  expect(memosIslandTop).toBe(notesIslandTop);
  await captureShot(page, "win-memos-light.png");

  // 5. Admin console (first registered user is site admin) also gets the 36px tray strip.
  await page.locator(".rail").getByRole("button", { name: "后台管理", exact: true }).click();
  await expect(page.locator(".admin .desktop-tray-strip .desktop-win-controls")).toHaveCount(1);
  const adminIslandTop = Math.round((await page.locator(".admin__island").boundingBox())!.y);
  expect(adminIslandTop).toBe(notesIslandTop);
  await captureShot(page, "win-admin-light.png");
});

test("macOS HiddenInset desktop shell omits Windows controls and clears traffic lights across states", async ({ page }) => {
  await installMockDesktopBridge(page, "darwin");
  await page.goto(server.url);
  await register(page, "macuser");
  await page.locator(".tabbar").getByRole("button", { name: "新建标签页" }).click();
  await expect(page.locator(".pane-tab")).toHaveCount(1);

  // Never renders Windows caption buttons on macOS.
  await expect(page.locator(".desktop-win-controls")).toHaveCount(0);

  // Rail and sidebar head clear top-left macOS traffic lights.
  const railPadTop = await page.locator(".rail").evaluate((el) => parseFloat(getComputedStyle(el).paddingTop));
  const headPadTop = await page.locator(".sidebar__head--pane").evaluate((el) => parseFloat(getComputedStyle(el).paddingTop));
  expect(railPadTop).toBeGreaterThanOrEqual(38);
  expect(headPadTop).toBeGreaterThanOrEqual(38);
  await captureShot(page, "mac-notes-expanded.png");

  // Collapsing sidebar shifts the first pane's tabbar right of the traffic lights.
  await page.getByRole("button", { name: "Collapse to rail" }).click();
  await expect(page.locator(".app-shell--railed")).toBeVisible();
  const tabPadLeft = await page.locator(".workspace-pane:first-child .tabbar").evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft));
  expect(tabPadLeft).toBeGreaterThanOrEqual(34);
  await captureShot(page, "mac-notes-collapsed.png");

  // Entering native macOS fullscreen collapses traffic-light safe areas.
  await page.evaluate(() => {
    (window as unknown as { __HEINOTE_DESKTOP__: { setState(s: { fullscreen: boolean }): void } }).__HEINOTE_DESKTOP__.setState({ fullscreen: true });
  });
  const railPadFullscreen = await page.locator(".rail").evaluate((el) => parseFloat(getComputedStyle(el).paddingTop));
  const tabPadFullscreen = await page.locator(".workspace-pane:first-child .tabbar").evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft));
  expect(railPadFullscreen).toBeLessThanOrEqual(12);
  expect(tabPadFullscreen).toBeLessThanOrEqual(8);
});

test("Regular Web browser renders zero desktop window chrome", async ({ page }) => {
  await page.goto(server.url);
  await expect(page.locator(".desktop-fallback-chrome")).toHaveCount(0);
  await expect(page.locator(".desktop-win-controls")).toHaveCount(0);
  await expect(page.locator(".desktop-tray-strip")).toHaveCount(0);
});
