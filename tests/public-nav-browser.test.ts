import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../server/index.ts";

/* UC-28: the public reader's left navigation keeps the shared tree's
 *  parent/child levels instead of a flat list. Pages seed over the real
 *  HTTP boundary; a guest reads the public link in a real browser. */

const password = "public-nav-password-2026";

async function makePage(page: Page, url: string, body: Record<string, string>): Promise<{ id: string }> {
  const created = await page.request.post(`${url}/api/v1/pages`, { data: body });
  expect(created.status()).toBe(201);
  return created.json();
}

async function shareToken(page: Page, url: string, pageId: string): Promise<string> {
  const share = await page.request.post(`${url}/api/shares`, { data: { pageId } });
  expect(share.status()).toBe(201);
  return String((await share.json()).url).replace("/s/", "");
}

test("the public reader's navigation shows the shared tree's levels", async ({ page, browser }) => {
  const directory = await mkdtemp(join(tmpdir(), "public-nav-"));
  const server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
  try {
    const r = await page.request.post(`${server.url}/api/auth/register`, {
      data: { handle: "navowner", displayName: "navowner", password },
    });
    expect(r.status()).toBe(201);
    const login = await page.request.post(`${server.url}/api/auth/login`, {
      data: { handle: "navowner", password },
    });
    expect(login.status()).toBe(200);

    const root = await makePage(page, server.url, { title: "母页", text: "根正文" });
    await makePage(page, server.url, { title: "子页B", parentId: root.id, text: "B" });
    const childA = await makePage(page, server.url, { title: "子页A", parentId: root.id, text: "A" });
    await makePage(page, server.url, { title: "孙页", parentId: childA.id, text: "孙" });
    const token = await shareToken(page, server.url, root.id);

    const guest = await browser.newContext();
    const reader = await guest.newPage();
    await reader.goto(`${server.url}/s/${token}`);

    const nav = reader.locator(".public-reader__nav");
    const items = nav.locator("a");
    // Sorted by name under each parent, children after their parent.
    await expect(items).toHaveText(["母页", "子页A", "孙页", "子页B"]);

    const child = nav.getByRole("link", { name: "子页A" });
    const leaf = nav.getByRole("link", { name: "孙页" });
    const childBox = (await child.boundingBox())!;
    const leafBox = (await leaf.boundingBox())!;
    expect(leafBox.x, "a grandchild row sits to the right of its parent row").toBeGreaterThan(childBox.x);

    // Clicking a leaf switches the document and marks the row current.
    await leaf.click();
    await expect(reader.locator(".doc__title")).toHaveText("孙页");
    await expect(leaf).toHaveAttribute("aria-current", "page");

    await reader.screenshot({ path: "test-results/public-nav-tree.png" });

    // A single-page share keeps no navigation at all.
    const lone = await makePage(page, server.url, { title: "单页", text: "alone" });
    const loneToken = await shareToken(page, server.url, lone.id);
    await reader.goto(`${server.url}/s/${loneToken}`);
    await expect(reader.locator(".public-reader__nav")).toHaveCount(0);
    await expect(reader.locator(".doc__title")).toHaveText("单页");

    await guest.close();
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

async function dragNavResize(reader: Page, deltaX: number) {
  const handle = reader.locator(".public-reader__nav-resize");
  const box = (await handle.boundingBox())!;
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  await reader.mouse.move(startX, startY);
  await reader.mouse.down();
  await reader.mouse.move(startX + deltaX, startY, { steps: 10 });
  await reader.mouse.up();
}

test("the public reader auto-sizes its navigation to fit page titles and supports user resizing", async ({ page, browser }) => {
  const directory = await mkdtemp(join(tmpdir(), "public-nav-resize-"));
  const server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
  try {
    const r = await page.request.post(`${server.url}/api/auth/register`, {
      data: { handle: "navresize", displayName: "navresize", password },
    });
    expect(r.status()).toBe(201);
    const login = await page.request.post(`${server.url}/api/auth/login`, {
      data: { handle: "navresize", password },
    });
    expect(login.status()).toBe(200);

    // 1. Short-title tree
    const shortRoot = await makePage(page, server.url, { title: "短根", text: "short" });
    await makePage(page, server.url, { title: "短子", parentId: shortRoot.id, text: "child" });
    const shortToken = await shareToken(page, server.url, shortRoot.id);

    // 2. Medium-long title tree (with nested child) that fits inside auto-max 420px
    const longChildTitle = "前端性能与跨团队协作优化实践指南";
    const longGrandchildTitle = "灰度发布与指标回归观察手册";
    const longRoot = await makePage(page, server.url, { title: "项目概览", text: "root" });
    const longChild = await makePage(page, server.url, { title: longChildTitle, parentId: longRoot.id, text: "child" });
    await makePage(page, server.url, { title: longGrandchildTitle, parentId: longChild.id, text: "grand" });
    const longToken = await shareToken(page, server.url, longRoot.id);

    // 3. Ultra-long title tree exceeding auto-max 420px
    const ultraTitle = "这是一个非常长用于测试自动上限与手动拖拽扩宽能力的超级长页面标题示例文档说明";
    const ultraRoot = await makePage(page, server.url, { title: "索引", text: "ultra" });
    await makePage(page, server.url, { title: ultraTitle, parentId: ultraRoot.id, text: "ultra child" });
    const ultraToken = await shareToken(page, server.url, ultraRoot.id);

    const guest = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
    const reader = await guest.newPage();

    // Short titles keep the 200px default width
    await reader.goto(`${server.url}/s/${shortToken}`);
    await expect(reader.locator(".public-reader__nav")).toBeVisible();
    const shortWidth = await reader.locator(".public-reader__nav").evaluate((el) => el.getBoundingClientRect().width);
    expect(Math.abs(shortWidth - 200)).toBeLessThanOrEqual(1);

    // Medium-long nested titles auto-size wider than 200px without truncating labels
    await reader.goto(`${server.url}/s/${longToken}`);
    await expect(reader.locator(".public-reader__nav")).toBeVisible();
    const longMetrics = await reader.evaluate(({ childText, grandText }) => {
      const nav = document.querySelector<HTMLElement>(".public-reader__nav")!;
      const shell = document.querySelector<HTMLElement>(".public-reader")!;
      const labels = [...nav.querySelectorAll<HTMLElement>(".public-reader__nav-label")];
      const childLabel = labels.find((el) => el.textContent === childText)!;
      const grandLabel = labels.find((el) => el.textContent === grandText)!;
      return {
        navWidth: nav.getBoundingClientRect().width,
        paneLeft: Number.parseFloat(getComputedStyle(shell).getPropertyValue("--pane-left")),
        childOverflow: childLabel.scrollWidth - childLabel.clientWidth,
        grandOverflow: grandLabel.scrollWidth - grandLabel.clientWidth,
        pageOverflowX: document.documentElement.scrollWidth - window.innerWidth,
      };
    }, { childText: longChildTitle, grandText: longGrandchildTitle });

    expect(longMetrics.navWidth).toBeGreaterThan(200);
    expect(longMetrics.navWidth).toBeLessThanOrEqual(420);
    expect(Math.abs(longMetrics.paneLeft - longMetrics.navWidth)).toBeLessThanOrEqual(1);
    expect(longMetrics.childOverflow).toBeLessThanOrEqual(1);
    expect(longMetrics.grandOverflow).toBeLessThanOrEqual(1);
    expect(longMetrics.pageOverflowX).toBeLessThanOrEqual(0);
    await reader.screenshot({ path: "test-results/public-nav-auto-fit.png" });

    // Drag resize wider and verify persistence + --pane-left sync
    const autoWidth = longMetrics.navWidth;
    await dragNavResize(reader, 120);
    const widenedMetrics = await reader.evaluate(() => {
      const nav = document.querySelector<HTMLElement>(".public-reader__nav")!;
      const shell = document.querySelector<HTMLElement>(".public-reader")!;
      return {
        navWidth: nav.getBoundingClientRect().width,
        paneLeft: Number.parseFloat(getComputedStyle(shell).getPropertyValue("--pane-left")),
      };
    });
    expect(Math.abs(widenedMetrics.navWidth - (autoWidth + 120))).toBeLessThanOrEqual(4);
    expect(Math.abs(widenedMetrics.paneLeft - widenedMetrics.navWidth)).toBeLessThanOrEqual(1);
    await reader.screenshot({ path: "test-results/public-nav-resized.png" });

    // Reloading the same share keeps the manually resized width
    await reader.reload();
    await expect(reader.locator(".public-reader__nav")).toBeVisible();
    const afterReloadWidth = await reader.locator(".public-reader__nav").evaluate((el) => el.getBoundingClientRect().width);
    expect(Math.abs(afterReloadWidth - widenedMetrics.navWidth)).toBeLessThanOrEqual(1);

    // Visiting a different share token uses its own auto-fit width, isolated from longToken
    await reader.goto(`${server.url}/s/${shortToken}`);
    await expect(reader.locator(".public-reader__nav")).toBeVisible();
    const isolatedShortWidth = await reader.locator(".public-reader__nav").evaluate((el) => el.getBoundingClientRect().width);
    expect(Math.abs(isolatedShortWidth - 200)).toBeLessThanOrEqual(1);

    // Ultra-long title caps auto-fit at <= 420px, and dragging wider reveals more label text
    await reader.goto(`${server.url}/s/${ultraToken}`);
    await expect(reader.locator(".public-reader__nav")).toBeVisible();
    const ultraBefore = await reader.evaluate((text) => {
      const nav = document.querySelector<HTMLElement>(".public-reader__nav")!;
      const label = [...nav.querySelectorAll<HTMLElement>(".public-reader__nav-label")].find((el) => el.textContent === text)!;
      return { navWidth: nav.getBoundingClientRect().width, labelClientWidth: label.clientWidth };
    }, ultraTitle);
    expect(ultraBefore.navWidth).toBeGreaterThan(200);
    expect(ultraBefore.navWidth).toBeLessThanOrEqual(420);

    await dragNavResize(reader, 100);
    const ultraAfter = await reader.evaluate((text) => {
      const nav = document.querySelector<HTMLElement>(".public-reader__nav")!;
      const label = [...nav.querySelectorAll<HTMLElement>(".public-reader__nav-label")].find((el) => el.textContent === text)!;
      return { navWidth: nav.getBoundingClientRect().width, labelClientWidth: label.clientWidth };
    }, ultraTitle);
    expect(ultraAfter.navWidth).toBeGreaterThan(420);
    expect(ultraAfter.labelClientWidth).toBeGreaterThan(ultraBefore.labelClientWidth + 50);

    // Return to longToken: double-clicking the handle resets to auto-fit and persists after reload
    await reader.goto(`${server.url}/s/${longToken}`);
    await expect(reader.locator(".public-reader__nav")).toBeVisible();
    await reader.locator(".public-reader__nav-resize").dblclick();
    const resetWidth = await reader.locator(".public-reader__nav").evaluate((el) => el.getBoundingClientRect().width);
    expect(Math.abs(resetWidth - autoWidth)).toBeLessThanOrEqual(1);
    await reader.reload();
    await expect(reader.locator(".public-reader__nav")).toBeVisible();
    const resetAfterReload = await reader.locator(".public-reader__nav").evaluate((el) => el.getBoundingClientRect().width);
    expect(Math.abs(resetAfterReload - autoWidth)).toBeLessThanOrEqual(1);

    // Dragging far left clamps to 168px and exposes full title in link `title` attribute
    await dragNavResize(reader, -400);
    const clampedMinWidth = await reader.locator(".public-reader__nav").evaluate((el) => el.getBoundingClientRect().width);
    expect(Math.abs(clampedMinWidth - 168)).toBeLessThanOrEqual(1);
    await expect(reader.locator(".public-reader__nav a", { hasText: longChildTitle })).toHaveAttribute("title", longChildTitle);

    // Keyboard resize: ArrowRight / Shift+ArrowRight / ArrowLeft / Enter reset
    const separator = reader.locator(".public-reader__nav-resize");
    await separator.focus();
    await reader.keyboard.press("ArrowRight");
    await expect(separator).toHaveAttribute("aria-valuenow", String(168 + 16));
    await reader.keyboard.press("Shift+ArrowRight");
    await expect(separator).toHaveAttribute("aria-valuenow", String(168 + 16 + 40));
    await reader.keyboard.press("ArrowLeft");
    await expect(separator).toHaveAttribute("aria-valuenow", String(168 + 40));
    await reader.keyboard.press("Enter");
    const afterEnterWidth = await reader.locator(".public-reader__nav").evaluate((el) => el.getBoundingClientRect().width);
    expect(Math.abs(afterEnterWidth - autoWidth)).toBeLessThanOrEqual(1);

    // Narrow desktop breakpoints (640px and 560px) clamp nav so surface retains >= 320px without horizontal overflow
    for (const vw of [640, 560]) {
      await reader.setViewportSize({ width: vw, height: 800 });
      await expect(reader.locator(".public-reader__nav-resize")).toBeVisible();
      await expect.poll(async () => {
        const narrow = await reader.evaluate(() => {
          const nav = document.querySelector<HTMLElement>(".public-reader__nav")!;
          const surface = document.querySelector<HTMLElement>(".public-reader__surface")!;
          return {
            navWidth: nav.getBoundingClientRect().width,
            surfaceWidth: surface.getBoundingClientRect().width,
            pageOverflowX: document.documentElement.scrollWidth - window.innerWidth,
          };
        });
        return narrow.surfaceWidth >= 319 && narrow.navWidth <= Math.floor(vw * 0.36) + 1 && narrow.pageOverflowX <= 0;
      }).toBe(true);
      if (vw === 560) {
        await reader.screenshot({ path: "test-results/public-nav-narrow-desktop.png" });
      }
    }

    // Mobile breakpoint (390px) folds to bottom pill & sheet with no resize handle or horizontal overflow
    await reader.setViewportSize({ width: 390, height: 844 });
    await expect(reader.locator(".public-reader__nav-pane")).toHaveCount(0);
    await expect(reader.locator(".public-reader__nav-resize")).toHaveCount(0);
    const pill = reader.locator(".public-mobile-pill");
    await expect(pill).toBeVisible();
    await pill.click();
    await expect(reader.locator(".bottom-sheet.is-shown .public-reader__nav--sheet")).toBeVisible();
    const mobileOverflowX = await reader.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(mobileOverflowX).toBeLessThanOrEqual(0);
    await reader.screenshot({ path: "test-results/public-nav-mobile.png" });

    await guest.close();
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
