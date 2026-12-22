import { test, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

const password = "Public-join-browser-password-2026!";

async function createTempDir() {
  return mkdtemp(join(tmpdir(), "notes-public-join-"));
}

async function cleanupDir(dir: string) {
  const target = resolve(dir);
  expect(dirname(target)).toBe(resolve(tmpdir()));
  expect(basename(target)).toMatch(/^notes-public-join-/);
  await rm(target, { recursive: true, force: true });
}

test("desktop: public share CTA registers visitor, notifies owner live via WS, approves into collab, and preserves /s/:token", async ({ browser }) => {
  const directory = await createTempDir();
  const server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
  const ownerCtx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const visitorCtx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  try {
    const ownerPage = await ownerCtx.newPage();
    const visitorPage = await visitorCtx.newPage();

    expect((await ownerPage.request.post(`${server.url}/api/auth/register`, {
      data: { handle: "joinowner", displayName: "林老板", password },
    })).status()).toBe(201);

    const rootRes = await ownerPage.request.post(`${server.url}/api/v1/pages`, {
      data: { title: "拉新共创主页", markdown: "初始正文" },
    });
    expect(rootRes.status()).toBe(201);
    const rootPage = await rootRes.json();

    const childRes = await ownerPage.request.post(`${server.url}/api/v1/pages`, {
      data: { title: "拉新子页面", parentId: rootPage.id, markdown: "子页内容" },
    });
    expect(childRes.status()).toBe(201);

    // Owner opens workspace and creates a public link (allowJoin default ON).
    await ownerPage.goto(`${server.url}/?page=${rootPage.id}`);
    await expect(ownerPage.locator(`article[data-page-id="${rootPage.id}"] .doc__title`)).toHaveText("拉新共创主页");

    await ownerPage.getByRole("button", { name: "Share", exact: true }).click();
    const shareDialog = ownerPage.getByRole("dialog");
    await expect(shareDialog).toBeVisible();
    await shareDialog.getByRole("button", { name: "创建链接", exact: true }).click();

    const linkItem = shareDialog.locator(".public-links__item").first();
    await expect(linkItem).toBeVisible();
    await expect(linkItem.getByRole("checkbox", { name: /允许读者通过.*申请加入共建/ })).toBeChecked();
    const publicUrl = await linkItem.locator(".public-links__input").inputValue();
    expect(publicUrl).toMatch(/\/s\/[^/]+$/);

    await shareDialog.getByRole("button", { name: "Close sharing", exact: true }).click();
    await expect(shareDialog).toBeHidden();

    // Anonymous visitor opens /s/:token and monitors for console errors or 4xx/5xx responses.
    const consoleErrors: string[] = [];
    const failedResponses: string[] = [];
    visitorPage.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    visitorPage.on("response", (res) => {
      if (res.status() >= 400) failedResponses.push(`${res.status()} ${new URL(res.url()).pathname}`);
    });

    await visitorPage.goto(publicUrl);
    await expect(visitorPage.locator(".doc__title")).toHaveText("拉新共创主页");
    await expect(visitorPage.locator(".public-reader__nav")).toContainText("拉新子页面");
    const joinBtn = visitorPage.locator(".public-reader__head").getByRole("button", { name: "加入共建" });
    await expect(joinBtn).toBeVisible();
    expect(failedResponses).toEqual([]);
    expect(consoleErrors).toEqual([]);

    // Click CTA -> inline modal renders inside document.body portal with bounded width.
    await joinBtn.click();
    const joinModal = visitorPage.locator(".public-join-modal");
    await expect(joinModal).toBeVisible();
    const modalMetrics = await joinModal.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return {
        inBodyOverlay: Boolean(el.closest("body > .overlay")),
        outsidePublicReader: !el.closest(".public-reader"),
        width: rect.width,
        left: rect.left,
        right: rect.right,
      };
    });
    expect(modalMetrics.inBodyOverlay).toBe(true);
    expect(modalMetrics.outsidePublicReader).toBe(true);
    expect(modalMetrics.width).toBeGreaterThan(280);
    expect(modalMetrics.width).toBeLessThanOrEqual(441);
    expect(modalMetrics.left).toBeGreaterThanOrEqual(0);
    expect(modalMetrics.right).toBeLessThanOrEqual(1280);

    // Visitor registers inside modal + enters note -> auto-submits join request.
    await joinModal.locator('input[name="handle"]').fill("joinvisitor");
    await joinModal.locator('input[name="displayName"]').fill("共建小明");
    await joinModal.locator('input[name="password"]').fill(password);
    await joinModal.locator('input[name="note"]').fill("想一起补充这节");
    await joinModal.getByRole("button", { name: "注册并发送申请", exact: true }).click();

    await expect(joinModal.getByRole("heading", { name: "加入申请已发送" })).toBeVisible();
    await expect(joinModal).toContainText("想一起补充这节");
    await expect(joinModal.getByRole("link", { name: "前往我的工作区", exact: true })).toBeVisible();
    await expect(joinModal.getByRole("button", { name: "继续阅读", exact: true })).toBeVisible();
    await expect(joinModal.getByRole("button", { name: "撤回申请", exact: true })).toBeVisible();

    await joinModal.getByRole("button", { name: "继续阅读", exact: true }).click();
    await expect(joinModal).toBeHidden();
    await expect(visitorPage.locator(".public-reader__head").getByRole("button", { name: "已申请 · 等待批准" })).toBeVisible();

    // Owner receives real-time WebSocket Toast, Sidebar badge, Sidebar Shared panel & ShareDialog list (zero reload).
    await expect(ownerPage.locator(".toast").filter({ hasText: "共建小明 申请加入共建《拉新共创主页》" })).toBeVisible();
    const sharedTab = ownerPage.getByRole("tab", { name: "Shared", exact: true });
    await expect(sharedTab.locator(".rail__badge")).toHaveText("1");
    await sharedTab.click();

    const sidebarRequests = ownerPage.locator('section[aria-label="加入申请"]');
    await expect(sidebarRequests).toBeVisible();
    await expect(sidebarRequests).toContainText("共建小明");
    await expect(sidebarRequests).toContainText("想一起补充这节");

    // ShareDialog also shows the pending request for that page, then owner approves (default editor).
    await ownerPage.getByRole("button", { name: "Share", exact: true }).click();
    const dialogRequests = ownerPage.getByRole("dialog").locator('section[aria-label="加入申请"]');
    await expect(dialogRequests).toBeVisible();
    await expect(dialogRequests).toContainText("共建小明");
    await dialogRequests.getByRole("button", { name: "批准", exact: true }).click();

    await expect(dialogRequests).toHaveCount(0);
    await expect(sharedTab.locator(".rail__badge")).toHaveCount(0);
    await ownerPage.getByRole("button", { name: "Close sharing", exact: true }).click();
    await ownerPage.getByRole("tab", { name: "Files", exact: true }).click();

    // Original public share link MUST stay alive (HTTP 200) after promotion to shared space!
    const publicResp = await visitorPage.goto(publicUrl);
    expect(publicResp?.status()).toBe(200);
    await expect(visitorPage.locator(".doc__title")).toHaveText("拉新共创主页");
    const goEditLink = visitorPage.locator(".public-reader__head").getByRole("link", { name: "前往编辑", exact: true });
    await expect(goEditLink).toBeVisible();

    // Visitor navigates to workspace via "前往编辑" and edits the promoted page live with owner.
    await goEditLink.click();
    const visitorArticle = visitorPage.locator(`article[data-page-id="${rootPage.id}"]`);
    await expect(visitorArticle.locator(".doc__title")).toHaveText("拉新共创主页");
    const visitorBlock = visitorArticle.locator(".blocks .block__editable").first();
    await expect(visitorBlock).toContainText("初始正文");
    await visitorBlock.click();
    await visitorBlock.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    await visitorPage.keyboard.insertText(" + 协作者已写入");

    await expect(ownerPage.locator(`article[data-page-id="${rootPage.id}"] .blocks`).first()).toContainText("初始正文 + 协作者已写入", { timeout: 10000 });
    expect(failedResponses).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    await ownerCtx.close();
    await visitorCtx.close();
    await server.close();
    await cleanupDir(directory);
  }
});

test("desktop: per-link allowJoin toggle hides CTA and requester can withdraw pending request", async ({ browser }) => {
  const directory = await createTempDir();
  const server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
  const ownerCtx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const visitorCtx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  try {
    const ownerPage = await ownerCtx.newPage();
    const visitorPage = await visitorCtx.newPage();

    expect((await ownerPage.request.post(`${server.url}/api/auth/register`, {
      data: { handle: "toggleowner", displayName: "ToggleOwner", password },
    })).status()).toBe(201);
    const created = await ownerPage.request.post(`${server.url}/api/v1/pages`, {
      data: { title: "开关测试页", markdown: "内容" },
    });
    const rootPage = await created.json();

    await ownerPage.goto(`${server.url}/?page=${rootPage.id}`);
    await ownerPage.getByRole("button", { name: "Share", exact: true }).click();
    const shareDialog = ownerPage.getByRole("dialog");
    await shareDialog.getByRole("button", { name: "创建链接", exact: true }).click();
    const linkItem = shareDialog.locator(".public-links__item").first();
    const toggleBox = linkItem.getByRole("checkbox", { name: /允许读者通过.*申请加入共建/ });
    await expect(toggleBox).toBeChecked();
    const publicUrl = await linkItem.locator(".public-links__input").inputValue();

    // Uncheck toggle -> CTA disappears on /s/:token.
    await toggleBox.uncheck();
    await expect(ownerPage.locator(".toast").filter({ hasText: "已关闭读者申请加入共建" })).toBeVisible();

    await visitorPage.goto(publicUrl);
    await expect(visitorPage.locator(".doc__title")).toHaveText("开关测试页");
    await expect(visitorPage.locator(".public-reader__join-btn")).toHaveCount(0);

    // Re-check toggle -> CTA returns -> visitor submits then withdraws request.
    await toggleBox.check();
    await expect(ownerPage.locator(".toast").filter({ hasText: "已开启读者申请加入共建" })).toBeVisible();

    await visitorPage.reload();
    await visitorPage.locator(".public-reader__head").getByRole("button", { name: "加入共建" }).click();
    const modal = visitorPage.locator(".public-join-modal");
    await modal.locator('input[name="handle"]').fill("withdrawuser");
    await modal.locator('input[name="displayName"]').fill("撤回用户");
    await modal.locator('input[name="password"]').fill(password);
    await modal.getByRole("button", { name: "注册并发送申请", exact: true }).click();
    await expect(modal.getByRole("heading", { name: "加入申请已发送" })).toBeVisible();
    await expect(ownerPage.locator(".rail__tab--shared .rail__badge")).toHaveText("1");

    await modal.getByRole("button", { name: "撤回申请", exact: true }).click();
    await expect(modal.getByRole("button", { name: "发送加入申请", exact: true })).toBeVisible();
    await modal.getByRole("button", { name: "关闭弹窗", exact: true }).click();
    await expect(visitorPage.locator(".public-reader__head").getByRole("button", { name: "加入共建" })).toBeVisible();
    await expect(ownerPage.locator(".rail__tab--shared .rail__badge")).toHaveCount(0);
  } finally {
    await ownerCtx.close();
    await visitorCtx.close();
    await server.close();
    await cleanupDir(directory);
  }
});

test("mobile (390px): public reader header and join modal fit without overflow, and owner approves from mobile drawer", async ({ browser }) => {
  const directory = await createTempDir();
  const server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
  const ownerCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 2,
  });
  const visitorCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 2,
  });
  try {
    const ownerPage = await ownerCtx.newPage();
    const visitorPage = await visitorCtx.newPage();

    expect((await ownerPage.request.post(`${server.url}/api/auth/register`, {
      data: { handle: "mobileowner", displayName: "手机拥有者", password },
    })).status()).toBe(201);
    const rootRes = await ownerPage.request.post(`${server.url}/api/v1/pages`, {
      data: { title: "移动端公开长标题验证", markdown: "手机阅读内容" },
    });
    const rootPage = await rootRes.json();
    await ownerPage.request.post(`${server.url}/api/v1/pages`, {
      data: { title: "移动端公开子页", parentId: rootPage.id, markdown: "子页" },
    });
    const shareRes = await ownerPage.request.post(`${server.url}/api/shares`, {
      data: { pageId: rootPage.id },
    });
    expect(shareRes.status()).toBe(201);
    const shareUrl = `${server.url}${(await shareRes.json()).url}`;

    // Multi-page public share on 390px: badge hidden, header fits on one row without horizontal overflow.
    await visitorPage.goto(shareUrl);
    await expect(visitorPage.locator(".doc__title")).toHaveText("移动端公开长标题验证");
    const mobileHeadStats = await visitorPage.evaluate(() => {
      const badge = document.querySelector(".public-reader__badge") as HTMLElement;
      const head = document.querySelector(".public-reader__head") as HTMLElement;
      const join = document.querySelector(".public-reader__join-btn") as HTMLElement;
      return {
        badgeDisplay: getComputedStyle(badge).display,
        headOverflow: head.scrollWidth > head.clientWidth,
        docOverflow: document.documentElement.scrollWidth > window.innerWidth,
        joinHeight: join.getBoundingClientRect().height,
        joinRight: join.getBoundingClientRect().right,
      };
    });
    expect(mobileHeadStats.badgeDisplay).toBe("none");
    expect(mobileHeadStats.headOverflow).toBe(false);
    expect(mobileHeadStats.docOverflow).toBe(false);
    expect(mobileHeadStats.joinRight).toBeLessThanOrEqual(390);

    // Join modal fits inside 390px viewport and keeps single-row header after entering pending state.
    await visitorPage.locator(".public-reader__head").getByRole("button", { name: "加入共建" }).tap();
    const joinModal = visitorPage.locator(".public-join-modal");
    await expect(joinModal).toBeVisible();
    const modalRect = await joinModal.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, width: r.width };
    });
    expect(modalRect.left).toBeGreaterThanOrEqual(0);
    expect(modalRect.right).toBeLessThanOrEqual(390);

    await joinModal.locator('input[name="handle"]').fill("mobilejoiner");
    await joinModal.locator('input[name="displayName"]').fill("手机访客");
    await joinModal.locator('input[name="password"]').fill(password);
    await joinModal.locator('input[name="note"]').fill("手机端申请加入");
    await joinModal.getByRole("button", { name: "注册并发送申请", exact: true }).tap();
    await expect(joinModal.getByRole("heading", { name: "加入申请已发送" })).toBeVisible();
    await joinModal.getByRole("button", { name: "继续阅读", exact: true }).tap();
    await expect(visitorPage.locator(".public-reader__head").getByRole("button", { name: "已申请 · 等待批准" })).toBeVisible();
    const pendingOverflow = await visitorPage.evaluate(() => {
      const head = document.querySelector(".public-reader__head") as HTMLElement;
      return head.scrollWidth > head.clientWidth || document.documentElement.scrollWidth > window.innerWidth;
    });
    expect(pendingOverflow).toBe(false);

    // Owner on 390px opens mobile sidebar sheet, sees badge on "Shared" tab, and approves cleanly.
    await ownerPage.goto(`${server.url}/?page=${rootPage.id}`);
    await ownerPage.getByRole("button", { name: "All pages", exact: true }).tap();
    const sheet = ownerPage.locator(".bottom-sheet.sidebar--sheet.is-shown").last();
    await expect(sheet).toBeVisible();
    await sheet.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {}))));

    const mobileSharedTab = sheet.getByRole("tab", { name: "Shared", exact: true });
    await expect(mobileSharedTab.locator(".sidebar__view-badge")).toHaveText("1");
    await mobileSharedTab.tap();

    const card = sheet.locator(".join-request").first();
    await expect(card).toBeVisible();
    await expect(card).toContainText("手机访客");
    await expect(card).toContainText("手机端申请加入");
    const sheetOverflow = await sheet.evaluate((el) => el.scrollWidth > el.clientWidth);
    expect(sheetOverflow).toBe(false);

    await card.getByRole("button", { name: "批准", exact: true }).tap();
    await expect(sheet.locator(".join-request")).toHaveCount(0);
    await expect(mobileSharedTab.locator(".sidebar__view-badge")).toHaveCount(0);
  } finally {
    await ownerCtx.close();
    await visitorCtx.close();
    await server.close();
    await cleanupDir(directory);
  }
});
