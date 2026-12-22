import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

const password = "App-update-password-2026";

async function createTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

async function cleanupTempDir(directory: string): Promise<void> {
  const target = resolve(directory);
  expect(dirname(target)).toBe(resolve(tmpdir()));
  expect(basename(target)).toMatch(/^notes-app-update-/);
  await rm(target, { recursive: true, force: true });
}

async function register(page: Page, url: string, handle: string): Promise<void> {
  await page.goto(url);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="displayName"]').fill(handle);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(page.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();
}

function waitNextServerVersion(page: Page): Promise<string> {
  return new Promise((resolvePromise) => {
    const handler = (ws: import("@playwright/test").WebSocket) => {
      if (!ws.url().endsWith("/api/collaboration")) return;
      ws.on("framereceived", (frame) => {
        if (typeof frame.payload === "string" && frame.payload.includes("server_version")) {
          page.off("websocket", handler);
          resolvePromise(frame.payload);
        }
      });
    };
    page.on("websocket", handler);
  });
}

test("WS 升级推送、同版本重启不误报、关闭后新版本再提醒及刷新前落盘", async ({ page }) => {
  const directory = await createTempDir("notes-app-update-ws-");
  let server: Awaited<ReturnType<typeof startServer>> | undefined = await startServer({
    dataDir: directory,
    port: 0,
    host: "127.0.0.1",
  });
  const port = Number(new URL(server.url).port);

  try {
    await register(page, server.url, "upd_ws");

    await page.getByRole("button", { name: "新建笔记", exact: true }).click();
    await page.getByLabel("Page title", { exact: true }).fill("热更新测试页");
    const editable = page.locator('.block__editable[contenteditable="true"]').first();
    await editable.click();
    await page.keyboard.type("初始正文");

    await expect.poll(async () => {
      const res = await page.request.get(`${server!.url}/api/records/personal/blocks`);
      return JSON.stringify(await res.json());
    }).toContain("初始正文");

    await expect(page.locator(".pwa-pill--update")).toHaveCount(0);

    // 1. Same-build restart: WebSocket reconnects and must NOT show an update prompt.
    const sameBuildFrame = waitNextServerVersion(page);
    await server.close();
    server = await startServer({ dataDir: directory, port, host: "127.0.0.1" });
    await sameBuildFrame;
    await expect(page.locator(".pwa-pill--update")).toHaveCount(0);

    // 1b. Same-version rebuild (different buildId): update dialog must NOT fall back to full history.
    const sameVersionRebuildFrame = waitNextServerVersion(page);
    await server.close();
    server = await startServer({
      dataDir: directory,
      port,
      host: "127.0.0.1",
      buildId: "build-same-version-rebuild",
    });
    await sameVersionRebuildFrame;
    const rebuildPill = page.locator(".pwa-pill--update");
    await expect(rebuildPill).toBeVisible();
    await rebuildPill.getByRole("button", { name: "查看更新" }).click();
    const rebuildModal = page.getByRole("dialog", { name: "发现新版本", exact: true });
    await expect(rebuildModal).toBeVisible();
    await expect(rebuildModal).toContainText("有新的构建");
    await expect(rebuildModal).toContainText("新版本已准备就绪，刷新页面即可切换到最新版本。");
    await expect(rebuildModal).not.toContainText("显示最新 40 个");
    await rebuildModal.getByRole("button", { name: "稍后", exact: true }).click();
    await expect(rebuildModal).toHaveCount(0);
    await expect(rebuildPill).toHaveCount(0);

    // 2. Upgrade to v9.9.9: WebSocket push immediately surfaces the refresh prompt.
    const upgradeFrame = waitNextServerVersion(page);
    await server.close();
    server = await startServer({
      dataDir: directory,
      port,
      host: "127.0.0.1",
      appVersion: "9.9.9",
      buildId: "build-999",
    });
    await upgradeFrame;

    const pill = page.locator(".pwa-pill--update");
    await expect(pill).toBeVisible();
    await expect(pill).toContainText("发现新版本 v9.9.9");
    await expect(pill.getByRole("button", { name: "查看更新" })).toBeVisible();

    // 3. Clicking "查看更新" opens the changelog dialog; clicking "稍后" dismisses the prompt.
    await pill.getByRole("button", { name: "查看更新" }).click();
    const updateModal = page.getByRole("dialog", { name: "更新到 v9.9.9", exact: true });
    await expect(updateModal).toBeVisible();
    await updateModal.getByRole("button", { name: "稍后", exact: true }).click();
    await expect(updateModal).toHaveCount(0);
    await expect(pill).toHaveCount(0);
    await page.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect(pill).toHaveCount(0);

    // 4. Subsequent newer release re-surfaces the prompt.
    const newerFrame = waitNextServerVersion(page);
    await server.close();
    server = await startServer({
      dataDir: directory,
      port,
      host: "127.0.0.1",
      appVersion: "9.9.10",
      buildId: "build-910",
    });
    await newerFrame;

    await expect(pill).toBeVisible();
    await expect(pill).toContainText("发现新版本 v9.9.10");

    // 5. Clicking "查看更新" -> "刷新以更新" flushes pending un-debounced edits before reloading.
    await page.evaluate(() => {
      (window as Window & { __beforeReload?: boolean }).__beforeReload = true;
    });
    await editable.click();
    await page.keyboard.press("End");
    await page.keyboard.type("，刷新前未防抖文字");

    await pill.getByRole("button", { name: "查看更新" }).click();
    const confirmModal = page.getByRole("dialog", { name: "更新到 v9.9.10", exact: true });
    await expect(confirmModal).toBeVisible();
    await Promise.all([
      page.waitForEvent("load"),
      confirmModal.getByRole("button", { name: "刷新以更新", exact: true }).click(),
    ]);
    const stillBeforeReload = await page.evaluate(
      () => (window as Window & { __beforeReload?: boolean }).__beforeReload,
    );
    expect(stillBeforeReload).toBeUndefined();

    await expect(page.locator(".block__editable").first()).toContainText("初始正文，刷新前未防抖文字", { timeout: 10_000 });
    await expect.poll(async () => {
      const res = await page.request.get(`${server!.url}/api/records/personal/blocks`);
      return JSON.stringify(await res.json());
    }).toContain("初始正文，刷新前未防抖文字");
  } finally {
    await server?.close();
    await cleanupTempDir(directory);
  }
});

test("HTTP 版本检查、320px 窄屏不溢出与 vite:preloadError 兜底唤醒", async ({ page }) => {
  const directory = await createTempDir("notes-app-update-http-");
  const server = await startServer({
    dataDir: directory,
    port: 0,
    host: "127.0.0.1",
  });

  try {
    await register(page, server.url, "upd_http");
    await expect(page.locator(".pwa-pill--update")).toHaveCount(0);

    await page.route("**/api/version", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "Cache-Control": "no-store" },
        body: JSON.stringify({
          name: "heinote",
          version: "9.9.11",
          buildId: "build-911",
          startedAt: new Date().toISOString(),
        }),
      });
    });

    await page.evaluate(() => {
      window.dispatchEvent(new Event("online"));
    });

    const pill = page.locator(".pwa-pill--update");
    await expect(pill).toBeVisible();
    await expect(pill).toContainText("发现新版本 v9.9.11");

    // 320px narrow viewport reflow check
    await page.setViewportSize({ width: 320, height: 568 });
    await expect(pill).toBeVisible();
    const box = await pill.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(320);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(568);
    await expect(pill.getByRole("button", { name: "查看更新" })).toBeVisible();
    await expect(pill.getByRole("button", { name: "暂不更新" })).toBeVisible();

    // Dismiss then trigger vite:preloadError -> re-surfaces immediately
    await pill.getByRole("button", { name: "暂不更新" }).click();
    await expect(pill).toHaveCount(0);
    await page.evaluate(() => {
      window.dispatchEvent(new Event("vite:preloadError"));
    });
    await expect(pill).toBeVisible();
    await expect(pill).toContainText("发现新版本 v9.9.11");

    // 6. Settings footer shows version alongside "更新日志" history modal.
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settingsDialog = page.getByRole("dialog", { name: "账号设置", exact: true });
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.getByRole("button", { name: "更新日志", exact: true }).click();
    const historyModal = page.getByRole("dialog", { name: "更新日志", exact: true });
    await expect(historyModal).toBeVisible();
    const changelogRes = await page.request.get(`${server.url}/api/changelog?limit=40`);
    const changelogData = await changelogRes.json() as { releases?: Array<{ version?: string }> };
    const latestChangelogVersion = changelogData.releases?.[0]?.version;
    expect(latestChangelogVersion).toBeTruthy();
    await expect(historyModal.getByText(latestChangelogVersion!).first()).toBeVisible();
    await historyModal.getByRole("radio", { name: "按类别", exact: true }).click();
    await expect(historyModal.getByRole("region", { name: "新功能", exact: true })).toBeVisible();
    await historyModal.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(historyModal).toHaveCount(0);
  } finally {
    await server.close();
    await cleanupTempDir(directory);
  }
});
