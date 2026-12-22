import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname, basename } from "node:path";
import { randomUUID } from "node:crypto";
import { startServer } from "../server/index.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "Browser-Admin-84-Password!";

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-item84-admin-"));
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
});

test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-item84-admin-/);
    await rm(target, { recursive: true, force: true });
  }
});

async function register(page: Page, handle: string) {
  await page.goto(server.url);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="displayName"]').fill(handle.toUpperCase());
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(page.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();
}

async function openConsole(page: Page) {
  await page.goto(`${server.url}/admin`);
  await expect(page.locator(".admin__brand")).toHaveText("小黑笔记");
}

test("ITEM-84 browser flow: analytics pivot, user governance, team controls, site settings & audit log", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await register(page, "chief");

  // Seed rich data via authenticated browser fetch: team KB, memo, todo, attachment & Agent token.
  await page.evaluate(async (reqId) => {
    const kbRes = await fetch("/api/knowledge-bases", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId: reqId, name: "工程知识库", description: "架构与排障" }),
    });
    const kb = await kbRes.json();
    await fetch("/api/v1/memos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ markdown: "管理后台改版上线 #ops" }),
    });
    await fetch("/api/v1/todos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "核对全站数据透视" }),
    });
    await fetch(`/api/files/${encodeURIComponent(kb.spaceId)}?path=design-spec.pdf`, {
      method: "PUT",
      headers: { "Content-Type": "application/pdf" },
      body: new Uint8Array(24 * 1024),
    });
    const tokRes = await fetch("/api/tokens", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "ops-agent", access: "write" }),
    });
    const tok = await tokRes.json();
    await fetch("/api/v1/spaces", { headers: { Authorization: `Bearer ${tok.token}` } });
  }, randomUUID());

  await openConsole(page);

  const shotsDir = process.env.ITEM84_SHOTS_DIR;
  const snap = async (name: string) => {
    if (!shotsDir) return;
    await page.screenshot({ path: join(shotsDir, `${name}.png`), fullPage: false });
  };

  // 1. Overview shows pulse strip & 4 top tiles
  await expect(page.locator(".ac-tile")).toHaveCount(4);
  await expect(page.locator(".ac-pulse-grid")).toBeVisible();
  await expect(page.locator(".ac-pulse-grid")).toContainText("日活 / 7日活 / 30日活");
  await snap("01-overview-desktop");

  // 2. Analytics pivot: switch 7/30/90 days & verify charts, content & largest files
  await page.getByRole("tab", { name: "数据透视", exact: true }).click();
  await expect(page.getByRole("img", { name: "用户活跃趋势图" })).toBeVisible();
  await expect(page.getByRole("img", { name: "内容新增趋势图" })).toBeVisible();
  await expect(page.locator(".ac-analytics")).toContainText("design-spec.pdf");
  await expect(page.locator(".ac-analytics")).toContainText("ops-agent");
  await snap("02-analytics-desktop");
  await page.getByRole("button", { name: "近 7 天", exact: true }).click();
  await page.getByRole("button", { name: "总活跃", exact: true }).click();

  // 3. Users: create user, reveal temp password, inspect profile, reset password, disable & re-enable
  await page.getByRole("tab", { name: "用户", exact: true }).click();
  await page.getByRole("button", { name: "新建用户", exact: true }).click();
  const modal = page.getByRole("dialog", { name: "新建用户" });
  await expect(modal).toBeVisible();
  await modal.locator('input[placeholder="alice"]').fill("member1");
  await modal.locator('input[placeholder="留空默认同用户名"]').fill("成员一号");
  await modal.getByRole("button", { name: "创建用户", exact: true }).click();

  const secretDialog = page.getByRole("dialog", { name: "用户已创建" });
  await expect(secretDialog).toBeVisible();
  const tempPwd = await secretDialog.getByTestId("temp-password-value").innerText();
  expect(tempPwd.length).toBeGreaterThanOrEqual(12);
  await secretDialog.getByRole("button", { name: "我已保存", exact: true }).click();

  // Filter & inspect created user
  const memberRow = page.locator(".ac-item", { hasText: "成员一号" });
  await expect(memberRow).toBeVisible();
  await memberRow.click();
  await expect(page.locator(".ac-ins__inner")).toContainText("最近登录");
  await expect(page.locator(".ac-ins__inner")).toContainText("账号治理");
  await snap("03-users-desktop");

  // Disable user -> badge updates -> filter "已停用" shows user -> re-enable
  await page.getByRole("button", { name: "停用账号", exact: true }).click();
  await page.locator(".ac-confirm").getByRole("button", { name: "确认停用", exact: true }).click();
  await expect(page.locator(".ac-ins__inner")).toContainText("已停用");
  await page.getByRole("button", { name: "已停用", exact: true }).click();
  await expect(page.locator(".ac-item", { hasText: "成员一号" })).toBeVisible();
  await page.getByRole("button", { name: "恢复账号", exact: true }).click();
  await page.locator(".ac-confirm").getByRole("button", { name: "确认恢复", exact: true }).click();
  await page.getByRole("button", { name: "全部", exact: true }).click();

  // 4. Teams: inspect member list, archive & unarchive
  await page.getByRole("tab", { name: "团队知识库", exact: true }).click();
  const kbRow = page.locator(".ac-item", { hasText: "工程知识库" });
  await expect(kbRow).toBeVisible();
  await kbRow.click();
  await expect(page.locator(".ac-ins__inner")).toContainText("成员清单");
  await page.getByRole("button", { name: "归档知识库", exact: true }).click();
  await page.locator(".ac-confirm").getByRole("button", { name: "确认归档", exact: true }).click();
  await expect(page.locator(".ac-ins__inner")).toContainText("已归档");
  await page.getByRole("button", { name: "恢复为活跃", exact: true }).click();
  await page.locator(".ac-confirm").getByRole("button", { name: "确认恢复", exact: true }).click();

  // 5. Site settings & audit log: toggle registration switch & check audit records
  await page.getByRole("tab", { name: "站点与审计", exact: true }).click();
  const regSwitch = page.getByRole("switch", { name: "允许公开注册" });
  await expect(regSwitch).toHaveAttribute("aria-checked", "true");
  await regSwitch.click();
  await expect(regSwitch).toHaveAttribute("aria-checked", "false");
  await expect(page.locator(".ac-table")).toContainText("切换公开注册");
  await expect(page.locator(".ac-table")).toContainText("创建用户");
  await expect(page.locator(".ac-table")).toContainText("停用账号");
  await snap("04-governance-desktop");

  // 6. Widescreen check at 1920x1080: panels fill the island & charts keep crisp fixed height
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.getByRole("tab", { name: "数据透视", exact: true }).click();
  await expect(page.getByRole("img", { name: "用户活跃趋势图" })).toBeVisible();
  await page.waitForTimeout(150);
  const wideMetrics = await page.evaluate(() => {
    const island = document.querySelector(".admin__island")?.getBoundingClientRect();
    const overview = document.querySelector(".ac-overview")?.getBoundingClientRect();
    const trend = document.querySelector('svg[aria-label="用户活跃趋势图"]')?.getBoundingClientRect();
    return {
      islandW: island?.width ?? 0,
      overviewW: overview?.width ?? 0,
      trendW: trend?.width ?? 0,
      trendH: trend?.height ?? 0,
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  expect(Math.abs(wideMetrics.islandW - wideMetrics.overviewW)).toBeLessThanOrEqual(2);
  expect(wideMetrics.trendW).toBeGreaterThanOrEqual(1200);
  expect(wideMetrics.trendH).toBeLessThanOrEqual(240);
  expect(wideMetrics.overflowX).toBeLessThanOrEqual(2);

  // 7. Responsive check at mobile 390px: no horizontal overflow
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("tab", { name: "数据透视", exact: true }).click();
  await expect(page.getByRole("img", { name: "用户活跃趋势图" })).toBeVisible();
  await snap("05-analytics-mobile");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(2);
});

test("AuthGate browser flow: reset password login accepts pasted @handle and shows clear error for display name", async ({ page, browser }) => {
  // Reuse the seeded admin & member1 from the same server fixture; log in as chief to reset member1.
  await page.goto(server.url);
  await page.locator('input[name="handle"]').fill("chief");
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();

  await openConsole(page);
  await page.getByRole("tab", { name: "用户", exact: true }).click();
  await page.locator(".ac-item", { hasText: "成员一号" }).click();
  await page.getByRole("button", { name: "重置密码", exact: true }).click();
  await page.locator(".ac-confirm").getByRole("button", { name: "确认重置", exact: true }).click();
  const reveal = page.getByRole("dialog", { name: "已生成临时密码" });
  await expect(reveal).toBeVisible();
  const resetPassword = (await reveal.getByTestId("temp-password-value").innerText()).trim();
  await reveal.getByRole("button", { name: "我已保存", exact: true }).click();

  const memberContext = await browser.newContext();
  try {
    const memberPage = await memberContext.newPage();
    await memberPage.goto(server.url);

    // Typing a Chinese display name shows an inline error instead of native HTML5 pattern blocking.
    await memberPage.locator('input[name="handle"]').fill("成员一号");
    await memberPage.locator('input[name="password"]').fill(resetPassword);
    await memberPage.getByRole("button", { name: "登录", exact: true }).click();
    await expect(memberPage.locator(".account-error")).toContainText("不是显示名称");

    // Pasting `@Member1` with surrounding whitespace logs in smoothly.
    await memberPage.locator('input[name="handle"]').fill("  @Member1  ");
    await memberPage.locator('input[name="password"]').fill(resetPassword);
    await memberPage.getByRole("button", { name: "登录", exact: true }).click();
    await expect(memberPage.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();
  } finally {
    await memberContext.close();
  }
});
