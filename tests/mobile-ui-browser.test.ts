import { test, expect, type Page } from "@playwright/test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "Mobile-ui-browser-password-2026!";
const evidence = resolve(".evidence/uc55");

test.use({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  deviceScaleFactor: 2,
  colorScheme: "light",
});

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-mobile-ui-browser-"));
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
});

test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-mobile-ui-browser-/);
    await rm(target, { recursive: true, force: true });
  }
});

async function registerMobile(page: Page, handle: string) {
  await page.goto(server.url);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="displayName"]').fill(handle);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(page.getByRole("button", { name: "All pages", exact: true })).toBeVisible();
}

async function createToken(page: Page, name: string): Promise<string> {
  const res = await page.request.post(`${server.url}/api/tokens`, {
    headers: { Origin: server.url },
    data: { name, access: "write" },
  });
  expect(res.status()).toBe(201);
  return String((await res.json()).token);
}

async function api(page: Page, path: string, method = "GET", data?: unknown, token?: string) {
  const response = await page.request.fetch(`${server.url}${path}`, {
    method,
    headers: {
      Origin: server.url,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(data === undefined ? {} : { data }),
  });
  return response;
}

async function waitCollab(page: Page) {
  await page.waitForFunction(() => {
    const id = new URL(window.location.href).searchParams.get("page");
    return id ? (window as { __collabSession?: (page: string) => boolean }).__collabSession?.(id) : false;
  });
}

async function saveShot(page: Page, name: string) {
  await mkdir(evidence, { recursive: true });
  await page.evaluate(async () => { await document.fonts.ready; });
  await page.screenshot({ path: join(evidence, name), animations: "disabled" });
}

async function waitSheetReady(page: Page, selector = ".bottom-sheet.is-shown") {
  const sheet = page.locator(selector).last();
  await expect(sheet).toBeVisible();
  await sheet.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished.catch(() => {}))));
  return sheet;
}

test("UC-55 AC-01: 手机阅读态无窄条、悬浮命令坞与抽屉/搜索/新建交互正常", async ({ page }) => {
  await registerMobile(page, "uc55_nav");
  const lines = Array.from({ length: 24 }, (_, idx) => `第 ${idx + 1} 段用于测试移动端沉浸阅读与底部命令坞随滚动收起。`).join("\n\n");
  const parent = await (await api(page, "/api/v1/pages", "POST", { title: "移动端架构指南", text: lines })).json();
  await api(page, "/api/v1/pages", "POST", { title: "交互细则", parentId: parent.id, text: "子页面正文" });
  const extraTitles = [
    "设计系统原则",
    "周会纪要",
    "阅读清单",
    "架构草图",
    "需求拆解",
    "发布检查单",
    "知识库索引",
    "快捷键速查",
    "旅行计划",
  ];
  for (const title of extraTitles) {
    await api(page, "/api/v1/pages", "POST", { title, text: `${title} 正文` });
  }

  await page.goto(`${server.url}?page=${parent.id}`);
  await expect(page.getByRole("textbox", { name: "Page title", exact: true })).toHaveText("移动端架构指南");
  await expect(page.locator(".rail")).toHaveCount(0);
  await expect(page.locator(".topbar--mobile")).toBeVisible();
  await expect(page.getByRole("navigation", { name: "移动端命令坞", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await saveShot(page, "01-doc-reading.png");

  // Search trigger stays a consistent icon button and dock stays centered & stable across scroll.
  const dock = page.locator(".mobile-dock");
  const searchBtn = dock.getByRole("button", { name: "Search", exact: true });
  await expect(searchBtn).toHaveText("");
  const dockBefore = await dock.boundingBox();
  const searchBefore = await searchBtn.boundingBox();
  const viewportWidth = await page.evaluate(() => window.innerWidth);
  expect(dockBefore).not.toBeNull();
  expect(searchBefore).not.toBeNull();
  expect(Math.abs((dockBefore!.x + dockBefore!.width / 2) - viewportWidth / 2)).toBeLessThanOrEqual(2);
  expect(searchBefore!.width).toBeGreaterThanOrEqual(40);
  expect(searchBefore!.width).toBeLessThanOrEqual(46);

  const surface = page.locator(".page-surface");
  await surface.evaluate((el) => { el.scrollTop = 260; el.dispatchEvent(new Event("scroll")); });
  await expect(page.locator(".mobile-dock-wrap")).not.toHaveClass(/is-condensed/);
  const dockAfter = await dock.boundingBox();
  const searchAfter = await searchBtn.boundingBox();
  expect(dockAfter).not.toBeNull();
  expect(searchAfter).not.toBeNull();
  expect(Math.abs(dockAfter!.x - dockBefore!.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(dockAfter!.width - dockBefore!.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(searchAfter!.width - searchBefore!.width)).toBeLessThanOrEqual(1);
  await surface.evaluate((el) => { el.scrollTop = 0; el.dispatchEvent(new Event("scroll")); });

  // Open All pages BottomSheet and verify single-row 44px tab strip + breathing room + zero overflow.
  const allPages = page.getByRole("button", { name: "All pages", exact: true });
  await allPages.tap();
  const sheet = await waitSheetReady(page, ".bottom-sheet.sidebar--sheet.is-shown");
  const tabs = sheet.getByRole("tablist", { name: "Page list", exact: true });
  await expect(tabs).toHaveAttribute("aria-orientation", "horizontal");
  const tabsBox = await tabs.boundingBox();
  expect(tabsBox).not.toBeNull();
  expect(tabsBox!.height).toBeLessThanOrEqual(52);
  const tabRects = await tabs.getByRole("tab").evaluateAll((elements) => elements.map((el) => {
    const r = el.getBoundingClientRect();
    return { y: r.y, height: r.height };
  }));
  for (const r of tabRects) expect(r.height).toBeGreaterThanOrEqual(42);
  expect(Math.max(...tabRects.map((r) => r.y)) - Math.min(...tabRects.map((r) => r.y))).toBeLessThanOrEqual(1);
  await expect(sheet.locator(".sidebar__search kbd")).toHaveCount(0);
  const scrollBox = await sheet.locator(".sidebar__scroll").boundingBox();
  expect(scrollBox).not.toBeNull();
  expect(scrollBox!.height).toBeGreaterThanOrEqual(420);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await saveShot(page, "02-nav-sheet.png");

  // Tapping the rightmost tab activates it and reveals it within the strip; return to Files afterward.
  const trashTab = tabs.getByRole("tab", { name: "Trash", exact: true });
  await trashTab.tap();
  await expect(trashTab).toHaveAttribute("aria-selected", "true");
  const trashBox = await trashTab.boundingBox();
  expect(trashBox).not.toBeNull();
  expect(trashBox!.x).toBeGreaterThanOrEqual(tabsBox!.x - 1);
  expect(trashBox!.x + trashBox!.width).toBeLessThanOrEqual(tabsBox!.x + tabsBox!.width + 1);
  const filesTab = tabs.getByRole("tab", { name: "Files", exact: true });
  await filesTab.tap();
  await expect(filesTab).toHaveAttribute("aria-selected", "true");

  // Dismiss drawer via top scrim and confirm focus restores to All pages trigger.
  await page.getByRole("button", { name: "Close the page list", exact: true }).click({ position: { x: 195, y: 40 } });
  await expect(page.getByRole("dialog", { name: "Pages", exact: true })).toBeHidden();
  await expect(allPages).toBeFocused();

  // QuickFind opens in a tall BottomSheet and closes on Escape.
  await page.getByRole("button", { name: "Search", exact: true }).tap();
  await expect(page.getByRole("dialog", { name: "Search pages", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Search pages", exact: true })).toBeHidden();

  // Dock + opens 新建内容 sheet and closes on Escape.
  await page.getByRole("button", { name: "新建", exact: true }).tap();
  const createDialog = page.getByRole("dialog", { name: "新建", exact: true });
  await expect(createDialog).toBeVisible();
  await expect(createDialog.getByRole("menuitem", { name: "页面", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(createDialog).toBeHidden();
});

test("UC-55 AC-02: 既有无标题页不弹键盘；新建页及正文激活 MobileEditBar 与折叠选区样式", async ({ page }) => {
  await registerMobile(page, "uc55_edit");
  const untitled = await (await api(page, "/api/v1/pages", "POST", { title: "", text: "" })).json();
  await page.goto(`${server.url}?page=${untitled.id}`);
  await expect(page.getByRole("textbox", { name: "Page title", exact: true })).toBeVisible();
  await expect(page.locator(".mobile-edit-bar")).toHaveCount(0);
  await expect(page.locator(".topbar__done")).toHaveCount(0);

  // Create a fresh page via MobileDock + -> 页面: auto-focuses title and shows TopBar 完成.
  await page.getByRole("button", { name: "新建", exact: true }).tap();
  await waitSheetReady(page, ".bottom-sheet.is-shown");
  await page.getByRole("menuitem", { name: "页面", exact: true }).tap();
  const titleField = page.getByRole("textbox", { name: "Page title", exact: true });
  await expect(titleField).toBeFocused();
  await expect(page.locator(".topbar__done")).toBeVisible();
  await titleField.fill("手机端编辑验收页");
  await waitCollab(page);

  // Focus first body block -> MobileEditBar mounts, MobileDock yields, desktop FormatToolbar suppressed.
  const firstEditable = page.locator(".block__editable").first();
  await firstEditable.tap();
  await expect(firstEditable).toBeFocused();
  const editBar = page.getByRole("toolbar", { name: "正文编辑栏", exact: true });
  await expect(editBar).toBeVisible();
  await expect(page.locator(".mobile-dock-wrap")).toHaveAttribute("aria-hidden", "true");
  await expect(page.getByRole("toolbar", { name: "Text formatting", exact: true })).toHaveCount(0);

  // Collapsed-caret B toggle: press Bold before typing, verify aria-pressed and rendered <strong>.
  const boldBtn = editBar.getByRole("button", { name: "Bold", exact: true });
  await boldBtn.tap();
  await expect(boldBtn).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.type("加粗片段");
  await expect(firstEditable.locator("strong")).toHaveText("加粗片段");
  await saveShot(page, "03-doc-editing.png");

  // Turn into Heading 2 via 转换为 sheet.
  await editBar.getByRole("button", { name: "转换为", exact: true }).tap();
  await waitSheetReady(page, ".bottom-sheet.pop--sheet.is-shown");
  await page.getByRole("menuitem", { name: "Heading 2", exact: true }).tap();
  await expect(page.locator("h2.block__editable")).toContainText("加粗片段");

  // Insert To-do block via 插入块 sheet.
  await editBar.getByRole("button", { name: "插入块", exact: true }).tap();
  await waitSheetReady(page, ".bottom-sheet.pop--sheet.is-shown");
  await page.getByRole("menuitem", { name: "To-do list", exact: true }).tap();
  await expect(page.locator(".block--todo")).toHaveCount(1);

  // Tapping 完成 in TopBar ends editing and restores MobileDock.
  await page.locator(".topbar__done").tap();
  await expect(editBar).toHaveCount(0);
  await expect(page.locator(".mobile-dock-wrap")).not.toHaveAttribute("aria-hidden", "true");
});

test("UC-55 AC-03: 数据库适配、触摸排序上下移、底部 Filter/Sort 抽屉与两段式 SidePeek", async ({ page }) => {
  await registerMobile(page, "uc55_db");
  const token = await createToken(page, "UC-55 DB Seed");

  const dbRes = await api(page, "/api/v1/databases", "POST", {
    requestId: "uc55-db-create",
    title: "移动端任务看板",
    database: {
      properties: [
        { id: "prop_status", name: "状态", type: "select", options: ["待办", "进行中", "完成"], option_colors: { "待办": "gray", "进行中": "blue", "完成": "green" } },
        { id: "prop_score", name: "优先级", type: "number" },
      ],
      views: [{ id: "view_table", name: "全部任务", kind: "table" }],
    },
  }, token);
  expect(dbRes.status()).toBe(201);
  const db = await dbRes.json();

  const addRow = async (reqId: string, rowTitle: string, status: string, score: string) => {
    const revRes = await api(page, `/api/v1/databases/${db.id}`, "GET", undefined, token);
    const rev = (await revRes.json()).revision;
    const rowRes = await api(page, `/api/v1/databases/${db.id}/rows`, "POST", {
      requestId: reqId,
      baseRevision: rev,
      title: rowTitle,
      properties: { prop_status: status, prop_score: score },
    }, token);
    expect(rowRes.status()).toBe(201);
    return rowRes.json();
  };

  await addRow("uc55-r1", "这是一条特别长的第一列任务名称需要被安全截断在移动端列宽内", "进行中", "10");
  await addRow("uc55-r2", "补充移动端测试", "待办", "20");

  await page.goto(`${server.url}?page=${db.id}`);
  const wrap = page.locator(".db__table-wrap");
  await expect(wrap).toBeVisible();
  await expect(wrap).toHaveAttribute("role", "region");
  await expect(wrap).toHaveAttribute("tabindex", "0");

  const firstColBox = await page.locator("th.db__name").first().boundingBox();
  expect(firstColBox).not.toBeNull();
  expect(firstColBox!.width).toBeLessThanOrEqual(200);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // Filter opens inside a BottomSheet with zero horizontal overflow.
  await page.getByRole("button", { name: "Filter", exact: true }).tap();
  const filterSheet = await waitSheetReady(page, ".bottom-sheet.pop--sheet.is-shown");
  await expect(filterSheet.locator(".filter-panel")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(filterSheet).toBeHidden();

  // Sort opens as a BottomSheet and touch-accessible up/down buttons reorder sort rules.
  await page.getByRole("button", { name: "Sort", exact: true }).tap();
  const sortSheet = await waitSheetReady(page, ".bottom-sheet.pop--sheet.is-shown");
  await sortSheet.getByRole("menuitem", { name: "状态", exact: true }).tap();
  await expect(page.locator(".sort-panel")).toBeVisible();
  await page.locator(".sort-panel").getByRole("menuitem", { name: "Add sort", exact: true }).tap();
  const sortLines = page.locator(".sort-panel__line");
  await expect(sortLines).toHaveCount(2);
  const firstSortBefore = await sortLines.nth(0).getAttribute("data-sort");
  const secondSortBefore = await sortLines.nth(1).getAttribute("data-sort");
  await page.locator(".sort-panel__order button[aria-label$='down']").first().tap();
  expect(await sortLines.nth(0).getAttribute("data-sort")).toBe(secondSortBefore);
  expect(await sortLines.nth(1).getAttribute("data-sort")).toBe(firstSortBefore);
  await page.keyboard.press("Escape");
  await expect(page.locator(".sort-panel")).toBeHidden();

  // Open row into two-stage SidePeek BottomSheet, toggle height stage, edit inside peek.
  await page.getByRole("button", { name: "Open 补充移动端测试", exact: true }).tap();
  const peekSheet = await waitSheetReady(page, ".bottom-sheet.side-peek--sheet.is-shown");
  await expect(peekSheet).toHaveClass(/bottom-sheet--mid/);
  const midHeight = (await peekSheet.boundingBox())!.height;
  await saveShot(page, "04-database-peek.png");

  await peekSheet.getByRole("button", { name: "展开全屏", exact: true }).tap();
  await expect(peekSheet).toHaveClass(/bottom-sheet--expanded/);
  await peekSheet.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {}))));
  const expandedHeight = (await peekSheet.boundingBox())!.height;
  expect(expandedHeight).toBeGreaterThan(midHeight);

  await peekSheet.getByRole("button", { name: "恢复半屏", exact: true }).tap();
  await expect(peekSheet).toHaveClass(/bottom-sheet--mid/);

  // Focusing body inside peek transitions peek header to editing 完成/Undo/Redo + shows MobileEditBar.
  const peekEditable = peekSheet.locator(".block__editable").first();
  await peekEditable.tap();
  await expect(peekSheet.locator(".side-peek__head--mobile .topbar__done")).toBeVisible();
  await expect(page.getByRole("toolbar", { name: "正文编辑栏", exact: true })).toBeVisible();
  await peekSheet.locator(".side-peek__head--mobile .topbar__done").tap();
  await expect(peekSheet.getByRole("button", { name: "Close side peek", exact: true })).toBeVisible();
  await peekSheet.getByRole("button", { name: "Close side peek", exact: true }).tap();
  await expect(peekSheet).toBeHidden();
});

test("UC-55 AC-04: 公开分享底部目录胶囊、历史 peek 抽屉与全屏账号设置", async ({ page, browser }) => {
  await registerMobile(page, "uc55_sec");
  const root = await (await api(page, "/api/v1/pages", "POST", { title: "公开手册首页", text: "欢迎阅读移动端公开分享页面。" })).json();
  await api(page, "/api/v1/pages", "POST", { title: "第二章 · 安装说明", parentId: root.id, text: "安装步骤正文。" });

  await page.goto(`${server.url}?page=${root.id}`);
  await expect(page.getByRole("textbox", { name: "Page title", exact: true })).toHaveText("公开手册首页");

  // PageActions -> BottomSheet -> Version history (45dvh peek sheet).
  await page.getByRole("button", { name: "More page actions", exact: true }).tap();
  const actionsSheet = await waitSheetReady(page, ".bottom-sheet.pop--sheet.is-shown");
  await expect(actionsSheet.getByRole("menuitem", { name: "分享…", exact: true })).toBeVisible();
  await actionsSheet.getByRole("menuitem", { name: "页面历史", exact: true }).tap();
  const historySheet = await waitSheetReady(page, ".bottom-sheet--peek.is-shown");
  await expect(historySheet).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(historySheet).toBeHidden();

  // Fullscreen AccountSettings has zero horizontal overflow.
  await page.getByRole("button", { name: "All pages", exact: true }).tap();
  await waitSheetReady(page, ".bottom-sheet.sidebar--sheet.is-shown");
  await page.getByRole("button", { name: "设置", exact: true }).tap();
  const settingsDialog = page.getByRole("dialog", { name: "账号设置", exact: true });
  await expect(settingsDialog).toBeVisible();
  const settingsBox = await settingsDialog.boundingBox();
  expect(settingsBox!.width).toBe(390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await settingsDialog.getByRole("button", { name: "关闭设置", exact: true }).tap();
  await expect(settingsDialog).toBeHidden();
  await page.keyboard.press("Escape");

  // Public share multi-page bottom TOC capsule + sheet.
  const shareRes = await api(page, "/api/shares", "POST", { pageId: root.id });
  expect(shareRes.status()).toBe(201);
  const shareUrl = String((await shareRes.json()).url);

  const guest = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 2,
    colorScheme: "light",
  });
  try {
    const reader = await guest.newPage();
    await reader.goto(`${server.url}${shareUrl}`);
    await expect(reader.locator(".public-reader__nav")).toHaveCount(0);
    const pill = reader.locator(".public-mobile-pill");
    await expect(pill).toBeVisible();
    await pill.tap();
    const tocSheet = await waitSheetReady(reader, ".bottom-sheet.is-shown");
    await saveShot(reader, "05-public-share.png");
    await tocSheet.getByRole("link", { name: "第二章 · 安装说明" }).tap();
    await expect(reader.locator(".doc__title")).toHaveText("第二章 · 安装说明");
    await expect(tocSheet).toBeHidden();
    expect(await reader.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  } finally {
    await guest.close();
  }
});

test("UC-55 AC-05: SidePeek 编辑时 visualViewport 随键盘平移不会误触发收起并丢失焦点", async ({ page }) => {
  await page.addInitScript(() => {
    const target = new EventTarget();
    const state = {
      width: window.innerWidth,
      height: window.innerHeight,
      offsetTop: 0,
      offsetLeft: 0,
      pageTop: 0,
      pageLeft: 0,
      scale: 1,
    };
    const vv = {
      get width() { return state.width; },
      get height() { return state.height; },
      get offsetTop() { return state.offsetTop; },
      get offsetLeft() { return state.offsetLeft; },
      get pageTop() { return state.pageTop; },
      get pageLeft() { return state.pageLeft; },
      get scale() { return state.scale; },
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
    };
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      get: () => vv,
    });
    (window as Window & {
      __setVisualViewport?: (patch: Partial<typeof state>, events?: Array<"resize" | "scroll">) => void;
    }).__setVisualViewport = (patch, events = ["resize"]) => {
      Object.assign(state, patch);
      for (const type of events) target.dispatchEvent(new Event(type));
    };
  });

  await registerMobile(page, "uc55_peek_kb");
  const token = await createToken(page, "UC-55 Peek Keyboard");
  const dbRes = await api(page, "/api/v1/databases", "POST", {
    requestId: "uc55-peek-kb-db",
    title: "移动端键盘测试库",
    database: {
      properties: [{ id: "prop_tag", name: "分类", type: "text" }],
      views: [{ id: "view_table", name: "全部", kind: "table" }],
    },
  }, token);
  expect(dbRes.status()).toBe(201);
  const db = await dbRes.json();

  const rowRes = await api(page, `/api/v1/databases/${db.id}/rows`, "POST", {
    requestId: "uc55-peek-kb-row",
    baseRevision: db.revision,
    title: "待编辑行笔记",
    properties: { prop_tag: "随笔" },
  }, token);
  expect(rowRes.status()).toBe(201);

  await page.goto(`${server.url}?page=${db.id}`);
  await page.getByRole("button", { name: "Open 待编辑行笔记", exact: true }).tap();
  const peekSheet = await waitSheetReady(page, ".bottom-sheet.side-peek--sheet.is-shown");

  const peekEditable = peekSheet.locator(".block__editable").first();
  await peekEditable.tap();
  await expect(peekEditable).toBeFocused();
  await expect(peekSheet.locator(".side-peek__head--mobile .topbar__done")).toBeVisible();

  // 1) Soft keyboard opens: visualViewport.height shrinks while offsetTop is 0.
  await page.evaluate(() => {
    (window as Window & { __setVisualViewport?: (p: Record<string, number>, e?: string[]) => void })
      .__setVisualViewport?.({ height: 508, offsetTop: 0 }, ["resize"]);
  });
  await expect(peekEditable).toBeFocused();

  // 2) Browser pans visualViewport down (offsetTop increases) to keep the BottomSheet caret visible.
  await page.evaluate(() => {
    (window as Window & { __setVisualViewport?: (p: Record<string, number>, e?: string[]) => void })
      .__setVisualViewport?.({ height: 508, offsetTop: 300 }, ["scroll"]);
  });
  await expect(peekEditable).toBeFocused();
  await expect(peekSheet.locator(".side-peek__head--mobile .topbar__done")).toBeVisible();

  await page.keyboard.type("正常输入内容");
  await expect(peekEditable).toContainText("正常输入内容");

  // 3) Genuine keyboard dismissal restores visualViewport.height to full height.
  await page.evaluate(() => {
    (window as Window & { __setVisualViewport?: (p: Record<string, number>, e?: string[]) => void })
      .__setVisualViewport?.({ height: 844, offsetTop: 0 }, ["resize"]);
  });
  await expect(peekSheet.getByRole("button", { name: "Close side peek", exact: true })).toBeVisible();
  await expect(peekEditable).not.toBeFocused();
});

test("UC-55 AC-06: 手机端宽表（含桌面自定义宽标题列）可正常触摸横向滚动，不被粘性首列遮挡或表头调宽劫持", async ({ page, browser }) => {
  await registerMobile(page, "uc55_hscroll");
  const token = await createToken(page, "UC-55 HScroll");

  const dbRes = await api(page, "/api/v1/databases", "POST", {
    requestId: "uc55-hscroll-db",
    title: "移动端横向滚动宽表",
    database: {
      properties: [
        { id: "prop_status", name: "状态", type: "select", options: ["待办", "进行中", "完成"] },
        { id: "prop_owner", name: "负责人", type: "person" },
        { id: "prop_desc", name: "说明", type: "text" },
        { id: "prop_score", name: "分值", type: "number" },
        { id: "prop_date", name: "截止", type: "date" },
        { id: "prop_note", name: "尾部备注", type: "text" },
      ],
      views: [
        { id: "view_wide_name", name: "宽标题表", kind: "table", widths: { name: 380 } },
        { id: "view_board", name: "看板", kind: "board", group_by: "prop_status" },
      ],
    },
  }, token);
  expect(dbRes.status()).toBe(201);
  const db = await dbRes.json();

  const rowRes = await api(page, `/api/v1/databases/${db.id}/rows`, "POST", {
    requestId: "uc55-hscroll-r1",
    baseRevision: db.revision,
    title: "桌面端拖宽到 380px 的任务标题在手机上应被安全收窄以便横滑查看右侧列",
    properties: {
      prop_status: "进行中",
      prop_owner: "Alice",
      prop_desc: "描述文本内容",
      prop_score: "99",
      prop_date: "2026-12-08",
      prop_note: "最右侧列内容",
    },
  }, token);
  expect(rowRes.status()).toBe(201);

  await page.goto(`${server.url}?page=${db.id}`);
  const wrap = page.locator(".db__table-wrap");
  await expect(wrap).toBeVisible();

  // Sticky name column must be clamped by `<col>` width (not ignored cell max-width)
  // so plenty of horizontal viewport remains visible for scrolling property columns.
  const layout = await page.evaluate(() => {
    const surface = document.querySelector<HTMLElement>(".page-surface")!;
    const tableWrap = document.querySelector<HTMLElement>(".db__table-wrap")!;
    const thName = document.querySelector<HTMLElement>("th.db__name")!;
    const tdName = document.querySelector<HTMLElement>("td.db__name")!;
    const resize = document.querySelector<HTMLElement>(".db__resize");
    const wrapCs = getComputedStyle(tableWrap);
    const surfaceCs = getComputedStyle(surface);
    return {
      surfaceOverflowX: surfaceCs.overflowX,
      wrapOverflowX: wrapCs.overflowX,
      wrapOverflowY: wrapCs.overflowY,
      wrapOverscrollX: wrapCs.overscrollBehaviorX,
      wrapMaskImage: wrapCs.maskImage,
      resizeDisplay: resize ? getComputedStyle(resize).display : "none",
      wrapWidth: tableWrap.getBoundingClientRect().width,
      wrapScrollWidth: tableWrap.scrollWidth,
      thNameWidth: thName.getBoundingClientRect().width,
      tdNameWidth: tdName.getBoundingClientRect().width,
      visibleRightWidth: tableWrap.getBoundingClientRect().right - thName.getBoundingClientRect().right,
    };
  });
  expect(layout.surfaceOverflowX).toBe("hidden");
  expect(layout.wrapOverflowX).toBe("auto");
  expect(layout.wrapOverflowY).toBe("hidden");
  expect(layout.wrapOverscrollX).toBe("contain");
  expect(layout.wrapMaskImage).toBe("none");
  expect(layout.resizeDisplay).toBe("none");
  expect(layout.thNameWidth).toBeLessThanOrEqual(170);
  expect(layout.tdNameWidth).toBeLessThanOrEqual(170);
  expect(layout.visibleRightWidth).toBeGreaterThanOrEqual(180);
  expect(layout.wrapScrollWidth - layout.wrapWidth).toBeGreaterThan(400);

  // Real touch swipe starting on the column header right border must scroll the table
  // rather than being hijacked by column resizing.
  const cdp = await page.context().newCDPSession(page);
  const swipe = async (x1: number, y1: number, x2: number, y2: number) => {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x1, y: y1 }] });
    for (let i = 1; i <= 10; i++) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: x1 + ((x2 - x1) * i) / 10, y: y1 + ((y2 - y1) * i) / 10 }],
      });
      await page.waitForTimeout(12);
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForTimeout(150);
  };

  const thBox = (await page.locator("th.db__name").first().boundingBox())!;
  await swipe(thBox.x + thBox.width, thBox.y + thBox.height / 2, thBox.x + 20, thBox.y + thBox.height / 2);
  const afterHeaderSwipe = await page.evaluate(() => ({
    wrapScrollLeft: document.querySelector<HTMLElement>(".db__table-wrap")!.scrollLeft,
    surfaceScrollLeft: document.querySelector<HTMLElement>(".page-surface")!.scrollLeft,
    thNameWidth: document.querySelector<HTMLElement>("th.db__name")!.getBoundingClientRect().width,
  }));
  expect(afterHeaderSwipe.wrapScrollLeft).toBeGreaterThan(80);
  expect(afterHeaderSwipe.surfaceScrollLeft).toBe(0);
  expect(Math.abs(afterHeaderSwipe.thNameWidth - layout.thNameWidth)).toBeLessThanOrEqual(1);

  // Touch swipe across body cells continues scrolling horizontally to reveal far-right columns.
  const rowBox = (await page.locator("tbody tr").first().boundingBox())!;
  await swipe(350, rowBox.y + 14, 70, rowBox.y + 14);
  const afterCellSwipe = await wrap.evaluate((el) => el.scrollLeft);
  expect(afterCellSwipe).toBeGreaterThan(afterHeaderSwipe.wrapScrollLeft + 100);

  // Board view also isolates horizontal scroll cleanly.
  await page.locator(".db__view-switch").tap();
  await page.getByRole("menuitem", { name: "看板", exact: true }).tap();
  const board = page.locator(".board");
  await expect(board).toBeVisible();
  const boardStyle = await board.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { overflowX: cs.overflowX, overflowY: cs.overflowY, overscrollX: cs.overscrollBehaviorX, scrollable: el.scrollWidth > el.clientWidth };
  });
  expect(boardStyle.overflowX).toBe("auto");
  expect(boardStyle.overflowY).toBe("hidden");
  expect(boardStyle.overscrollX).toBe("contain");
  expect(boardStyle.scrollable).toBe(true);

  // Public share of the same wide-name database also clamps the sticky first column on mobile.
  const shareRes = await api(page, "/api/shares", "POST", { pageId: db.id });
  expect(shareRes.status()).toBe(201);
  const shareUrl = String((await shareRes.json()).url);
  const guest = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 2,
    colorScheme: "light",
  });
  try {
    const reader = await guest.newPage();
    await reader.goto(`${server.url}${shareUrl}`);
    const pubWrap = reader.locator(".db__table-wrap");
    await expect(pubWrap).toBeVisible();
    const pubMetrics = await reader.evaluate(() => {
      const w = document.querySelector<HTMLElement>(".db__table-wrap")!;
      const th = document.querySelector<HTMLElement>("th.db__name")!;
      return {
        thNameWidth: th.getBoundingClientRect().width,
        visibleRightWidth: w.getBoundingClientRect().right - th.getBoundingClientRect().right,
        scrollable: w.scrollWidth > w.clientWidth + 200,
      };
    });
    expect(pubMetrics.thNameWidth).toBeLessThanOrEqual(170);
    expect(pubMetrics.visibleRightWidth).toBeGreaterThanOrEqual(180);
    expect(pubMetrics.scrollable).toBe(true);
  } finally {
    await guest.close();
  }
});

test("UC-55 AC-07: 手机端筛选/多选弹出层自适应全宽与两行栅格，且所有 BottomSheet 把手可拖动展开/收起/滑下关闭", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await registerMobile(page, "uc55_sheet_drag");
  const token = await createToken(page, "UC-55 Sheet Drag");

  const dbRes = await api(page, "/api/v1/databases", "POST", {
    requestId: "uc55-sheet-drag-db",
    title: "工作台",
    database: {
      properties: [
        {
          id: "prop_type",
          name: "类型",
          type: "select",
          options: ["结晶", "实验", "长标签名称示例"],
          option_colors: { "结晶": "brown", "实验": "blue", "长标签名称示例": "purple" },
        },
        {
          id: "prop_tags",
          name: "标签",
          type: "multi_select",
          options: ["核心", "性能", "移动端标签示例"],
          option_colors: { "核心": "orange", "性能": "green", "移动端标签示例": "purple" },
        },
        { id: "prop_status", name: "状态", type: "status" },
        { id: "prop_desc", name: "说明", type: "text" },
      ],
      views: [
        {
          id: "view_table",
          name: "工作台",
          kind: "table",
          filters: [{ property_id: "prop_type", op: "is", value: "结晶" }],
        },
      ],
    },
  }, token);
  expect(dbRes.status()).toBe(201);
  const db = await dbRes.json();

  const rowRes = await api(page, `/api/v1/databases/${db.id}/rows`, "POST", {
    requestId: "uc55-sheet-drag-r1",
    baseRevision: db.revision,
    title: "弹性多相波池 (A+B)",
    properties: {
      prop_type: "结晶",
      prop_tags: JSON.stringify(["核心", "性能"]),
      prop_status: "Not started",
      prop_desc: "移动端筛选与多选面板验收行",
    },
  }, token);
  expect(rowRes.status()).toBe(201);

  await page.goto(`${server.url}?page=${db.id}`);
  await expect(page.locator(".db__table-wrap")).toBeVisible();

  const cdp = await page.context().newCDPSession(page);
  const touchDrag = async (x1: number, y1: number, x2: number, y2: number, steps = 12, stepDelayMs = 16) => {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x1, y: y1 }] });
    for (let i = 1; i <= steps; i++) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: x1 + ((x2 - x1) * i) / steps, y: y1 + ((y2 - y1) * i) / steps }],
      });
      await page.waitForTimeout(stepDelayMs);
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForTimeout(180);
  };

  // 1. Open Filter BottomSheet and verify two-row grid layout + full sheet width in dark mode.
  await page.getByRole("button", { name: "Filtered by 1 condition", exact: true }).tap();
  const filterSheet = await waitSheetReady(page, ".bottom-sheet.pop--sheet.is-shown");
  const filterPanel = filterSheet.locator(".filter-panel");
  await expect(filterPanel).toBeVisible();

  const assertFilterGeometry = async () => {
    const sheetBox = (await filterSheet.boundingBox())!;
    const panelBox = (await filterPanel.boundingBox())!;
    expect(Math.abs(panelBox.width - sheetBox.width)).toBeLessThanOrEqual(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    const propTrigger = filterPanel.getByRole("combobox", { name: "Filter property", exact: true });
    const opTrigger = filterPanel.getByRole("combobox", { name: "Filter operator", exact: true });
    const valTrigger = filterPanel.getByRole("combobox", { name: "Filter value", exact: true });
    await expect(propTrigger).toContainText("类型");
    await expect(opTrigger).toContainText("Is");
    await expect(valTrigger).toContainText("结晶");

    const propBox = (await propTrigger.boundingBox())!;
    const opBox = (await opTrigger.boundingBox())!;
    const valBox = (await valTrigger.boundingBox())!;
    const chevronBox = (await propTrigger.locator("svg").last().boundingBox())!;
    expect(propBox.width).toBeGreaterThanOrEqual(120);
    expect(propBox.height).toBeGreaterThanOrEqual(35);
    expect(opBox.width).toBeGreaterThanOrEqual(120);
    expect(opBox.height).toBeGreaterThanOrEqual(35);
    expect(valBox.width).toBeGreaterThanOrEqual(120);
    expect(valBox.height).toBeGreaterThanOrEqual(35);
    expect(chevronBox.x + chevronBox.width).toBeLessThanOrEqual(propBox.x + propBox.width + 0.5);
    return { panelBox, opBox };
  };

  await assertFilterGeometry();
  await saveShot(page, "06-filter-sheet-mobile-dark.png");

  // Also check compact 360x800 phone viewport has zero overflow and uncrushed controls, then restore 390x844.
  await page.setViewportSize({ width: 360, height: 800 });
  await assertFilterGeometry();
  await page.setViewportSize({ width: 390, height: 844 });
  const { panelBox } = await assertFilterGeometry();

  // Switching operator to "Is empty" makes operator span row 2 cleanly without orphan gap; then restore "Is".
  await filterPanel.getByRole("combobox", { name: "Filter operator", exact: true }).tap();
  await page.getByRole("option", { name: "Is empty", exact: true }).tap();
  const emptyOpBox = (await filterPanel.getByRole("combobox", { name: "Filter operator", exact: true }).boundingBox())!;
  expect(emptyOpBox.width).toBeGreaterThanOrEqual(panelBox.width - 40);
  await filterPanel.getByRole("combobox", { name: "Filter operator", exact: true }).tap();
  await page.getByRole("option", { name: "Is", exact: true }).tap();
  await expect(filterPanel.getByRole("combobox", { name: "Filter value", exact: true })).toContainText("结晶");

  // 2. Drag BottomSheet handle UP to expand, moderately DOWN to collapse, and DOWN from rest to dismiss.
  const restBox = (await filterSheet.boundingBox())!;
  const handle = filterSheet.locator(".bottom-sheet__handle");
  const restHandle = (await handle.boundingBox())!;
  await touchDrag(
    restHandle.x + restHandle.width / 2,
    restHandle.y + restHandle.height / 2,
    restHandle.x + restHandle.width / 2,
    restHandle.y + restHandle.height / 2 - 260,
  );
  await expect(filterSheet).toHaveClass(/bottom-sheet--expanded/);
  await filterSheet.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {}))));
  const expandedBox = (await filterSheet.boundingBox())!;
  expect(expandedBox.height).toBeGreaterThan(restBox.height + 150);
  await saveShot(page, "07-filter-sheet-expanded.png");

  const expHandle = (await handle.boundingBox())!;
  await touchDrag(
    expHandle.x + expHandle.width / 2,
    expHandle.y + expHandle.height / 2,
    expHandle.x + expHandle.width / 2,
    expHandle.y + expHandle.height / 2 + 220,
    12,
    20,
  );
  await expect(filterSheet).not.toHaveClass(/bottom-sheet--expanded/);
  await expect(filterSheet).toBeVisible();
  await filterSheet.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {}))));
  const collapsedBox = (await filterSheet.boundingBox())!;
  expect(Math.abs(collapsedBox.height - restBox.height)).toBeLessThanOrEqual(8);

  const collapsedHandle = (await handle.boundingBox())!;
  await touchDrag(
    collapsedHandle.x + collapsedHandle.width / 2,
    collapsedHandle.y + collapsedHandle.height / 2,
    collapsedHandle.x + collapsedHandle.width / 2,
    collapsedHandle.y + collapsedHandle.height / 2 + 180,
  );
  await expect(filterSheet).toBeHidden();

  // Reopen Filter sheet and verify tapping the handle toggles expanded/rest cleanly.
  await page.getByRole("button", { name: "Filtered by 1 condition", exact: true }).tap();
  const reopenedFilter = await waitSheetReady(page, ".bottom-sheet.pop--sheet.is-shown");
  await reopenedFilter.locator(".bottom-sheet__handle").tap();
  await expect(reopenedFilter).toHaveClass(/bottom-sheet--expanded/);
  await reopenedFilter.locator(".bottom-sheet__handle").tap();
  await expect(reopenedFilter).not.toHaveClass(/bottom-sheet--expanded/);
  await page.keyboard.press("Escape");
  await expect(reopenedFilter).toBeHidden();

  // 3. MultiSelect cell sheet spans full width and dismisses via handle drag down.
  await page.locator("tbody .db__multi-cell").first().tap();
  const multiSheet = await waitSheetReady(page, ".bottom-sheet.pop--sheet.is-shown");
  const multiMenu = multiSheet.locator(".db-multi-menu");
  await expect(multiMenu).toBeVisible();
  const multiSheetBox = (await multiSheet.boundingBox())!;
  const multiMenuBox = (await multiMenu.boundingBox())!;
  expect(Math.abs(multiMenuBox.width - multiSheetBox.width)).toBeLessThanOrEqual(1);
  await saveShot(page, "08-multiselect-sheet-mobile.png");

  const multiHandle = (await multiSheet.locator(".bottom-sheet__handle").boundingBox())!;
  await touchDrag(
    multiHandle.x + multiHandle.width / 2,
    multiHandle.y + multiHandle.height / 2,
    multiHandle.x + multiHandle.width / 2,
    multiHandle.y + multiHandle.height / 2 + 200,
  );
  await expect(multiSheet).toBeHidden();

  // 4. Staged SidePeek handle supports drag UP -> expand, drag DOWN -> mid, drag DOWN -> dismiss.
  await page.getByRole("button", { name: "Open 弹性多相波池 (A+B)", exact: true }).tap();
  const peekSheet = await waitSheetReady(page, ".bottom-sheet.side-peek--sheet.is-shown");
  await expect(peekSheet).toHaveClass(/bottom-sheet--mid/);

  const peekHandle = peekSheet.locator(".bottom-sheet__handle");
  const peekMidHandle = (await peekHandle.boundingBox())!;
  await touchDrag(
    peekMidHandle.x + peekMidHandle.width / 2,
    peekMidHandle.y + peekMidHandle.height / 2,
    peekMidHandle.x + peekMidHandle.width / 2,
    peekMidHandle.y + peekMidHandle.height / 2 - 200,
  );
  await expect(peekSheet).toHaveClass(/bottom-sheet--expanded/);

  const peekExpHandle = (await peekHandle.boundingBox())!;
  await touchDrag(
    peekExpHandle.x + peekExpHandle.width / 2,
    peekExpHandle.y + peekExpHandle.height / 2,
    peekExpHandle.x + peekExpHandle.width / 2,
    peekExpHandle.y + peekExpHandle.height / 2 + 180,
    12,
    20,
  );
  await expect(peekSheet).toHaveClass(/bottom-sheet--mid/);

  const peekCollapseHandle = (await peekHandle.boundingBox())!;
  await touchDrag(
    peekCollapseHandle.x + peekCollapseHandle.width / 2,
    peekCollapseHandle.y + peekCollapseHandle.height / 2,
    peekCollapseHandle.x + peekCollapseHandle.width / 2,
    peekCollapseHandle.y + peekCollapseHandle.height / 2 + 260,
  );
  await expect(peekSheet).toBeHidden();
});

test("移动端与窄屏：块编辑器、引用、标题、闪念与待办的占位提示单行截断且不与相邻文字重叠", async ({ page }) => {
  await registerMobile(page, "uc55_placeholder");
  const token = await createToken(page, "UC-55 Placeholder Seed");

  const created = await api(page, "/api/v1/pages", "POST", {
    title: "",
    markdown: "- 好看好看颜值高\n\n所以就有了小黑笔记：先扎扎实实做好 Notion 级的核心地基。",
  }, token);
  expect(created.status()).toBe(201);
  const doc = await created.json();

  await page.goto(`${server.url}?page=${doc.id}`);
  await waitCollab(page);

  // Insert an empty text block between the bullet and the following paragraph (repro from mobile screenshot).
  const firstEditable = page.locator(".block--bullet .block__editable").first();
  await firstEditable.tap();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  // Backspace converts the empty bullet into an empty text block right above the paragraph.
  await page.keyboard.press("Backspace");

  const emptyBlock = page.locator(".block--text .block__editable[data-blank]").first();
  await expect(emptyBlock).toBeFocused();

  const nextParagraph = page.locator(".block--text .block__editable").nth(1);
  await expect(nextParagraph).toContainText("所以就有了小黑笔记");

  // Also test on an extra-narrow 320px viewport to stress-test wrapping.
  await page.setViewportSize({ width: 320, height: 844 });

  const metrics = await page.evaluate(() => {
    const empty = document.querySelector<HTMLElement>(".block--text .block__editable[data-blank]");
    const editables = [...document.querySelectorAll<HTMLElement>(".block--text .block__editable")];
    const next = editables[1];
    const title = document.querySelector<HTMLElement>(".doc__title.title-field");
    if (!empty || !next || !title) throw new Error("missing expected editor elements");

    const emptyRect = empty.getBoundingClientRect();
    const nextRect = next.getBoundingClientRect();
    const emptyBefore = getComputedStyle(empty, "::before");
    const titleBefore = getComputedStyle(title, "::before");
    const titleStyle = getComputedStyle(title);

    return {
      emptyRect: { top: emptyRect.top, bottom: emptyRect.bottom, width: emptyRect.width, height: emptyRect.height },
      nextRect: { top: nextRect.top },
      emptyBefore: {
        opacity: Number(emptyBefore.opacity),
        whiteSpace: emptyBefore.whiteSpace,
        overflowX: emptyBefore.overflowX,
        textOverflow: emptyBefore.textOverflow,
        width: parseFloat(emptyBefore.width),
        height: parseFloat(emptyBefore.height),
        left: parseFloat(emptyBefore.left),
        right: parseFloat(emptyBefore.right),
      },
      titleBefore: {
        whiteSpace: titleBefore.whiteSpace,
        overflowX: titleBefore.overflowX,
        textOverflow: titleBefore.textOverflow,
        paddingLeft: parseFloat(titleBefore.paddingLeft),
        paddingTop: parseFloat(titleBefore.paddingTop),
      },
      titlePadding: {
        paddingLeft: parseFloat(titleStyle.paddingLeft),
        paddingTop: parseFloat(titleStyle.paddingTop),
      },
    };
  });

  expect(metrics.emptyBefore.opacity).toBeGreaterThan(0.9);
  expect(metrics.emptyBefore.whiteSpace).toBe("nowrap");
  expect(metrics.emptyBefore.overflowX).toBe("hidden");
  expect(metrics.emptyBefore.textOverflow).toBe("ellipsis");
  expect(metrics.emptyBefore.left).toBe(0);
  expect(metrics.emptyBefore.right).toBe(0);
  expect(metrics.emptyBefore.width).toBeLessThanOrEqual(metrics.emptyRect.width + 1);
  // Single-line placeholder height stays inside the empty block and never overlaps the next block.
  expect(metrics.emptyBefore.height).toBeLessThanOrEqual(metrics.emptyRect.height + 1);
  expect(metrics.emptyRect.top + metrics.emptyBefore.height).toBeLessThanOrEqual(metrics.nextRect.top + 1);

  // TitleField placeholder inherits padding and truncates cleanly within its box.
  expect(metrics.titleBefore.whiteSpace).toBe("nowrap");
  expect(metrics.titleBefore.overflowX).toBe("hidden");
  expect(metrics.titleBefore.textOverflow).toBe("ellipsis");
  expect(metrics.titleBefore.paddingLeft).toBeCloseTo(metrics.titlePadding.paddingLeft, 1);
  expect(metrics.titleBefore.paddingTop).toBeCloseTo(metrics.titlePadding.paddingTop, 1);

  // Convert the empty block into a quote to verify padding-inline inheritance keeps placeholder clear of the quote border.
  await emptyBlock.type("> ");
  const emptyQuote = page.locator(".block--quote .block__editable[data-blank]").first();
  await expect(emptyQuote).toBeVisible();
  const quoteMetrics = await emptyQuote.evaluate((el) => {
    const s = getComputedStyle(el);
    const b = getComputedStyle(el, "::before");
    return {
      elPadLeft: parseFloat(s.paddingLeft),
      beforePadLeft: parseFloat(b.paddingLeft),
      beforeWhiteSpace: b.whiteSpace,
      beforeHeight: parseFloat(b.height),
      elHeight: el.getBoundingClientRect().height,
    };
  });
  expect(quoteMetrics.beforePadLeft).toBeGreaterThanOrEqual(14);
  expect(quoteMetrics.beforePadLeft).toBeCloseTo(quoteMetrics.elPadLeft, 1);
  expect(quoteMetrics.beforeWhiteSpace).toBe("nowrap");
  expect(quoteMetrics.beforeHeight).toBeLessThanOrEqual(quoteMetrics.elHeight + 1);

  // Exit editing, then check Memos composer and Todos composer long Chinese placeholders on 320px mobile.
  await page.locator(".topbar__done").tap();
  await page.locator(".mobile-dock__memo").tap();
  const memoEditable = page.locator(".memo-composer .block__editable[data-blank]").first();
  await expect(memoEditable).toBeVisible();
  const memoMetrics = await memoEditable.evaluate((el) => {
    const b = getComputedStyle(el, "::before");
    return {
      whiteSpace: b.whiteSpace,
      overflowX: b.overflowX,
      textOverflow: b.textOverflow,
      beforeHeight: parseFloat(b.height),
      elHeight: el.getBoundingClientRect().height,
    };
  });
  expect(memoMetrics.whiteSpace).toBe("nowrap");
  expect(memoMetrics.overflowX).toBe("hidden");
  expect(memoMetrics.textOverflow).toBe("ellipsis");
  expect(memoMetrics.beforeHeight).toBeLessThanOrEqual(memoMetrics.elHeight + 1);

  await page.locator(".mobile-dock__todo").tap();
  const todoTitle = page.locator(".todo-composer__input.title-field[data-blank]").first();
  await expect(todoTitle).toBeVisible();
  const todoMetrics = await todoTitle.evaluate((el) => {
    const s = getComputedStyle(el);
    const b = getComputedStyle(el, "::before");
    return {
      whiteSpace: b.whiteSpace,
      overflowX: b.overflowX,
      textOverflow: b.textOverflow,
      beforePadTop: parseFloat(b.paddingTop),
      elPadTop: parseFloat(s.paddingTop),
      beforeHeight: parseFloat(b.height),
      elHeight: el.getBoundingClientRect().height,
    };
  });
  expect(todoMetrics.whiteSpace).toBe("nowrap");
  expect(todoMetrics.overflowX).toBe("hidden");
  expect(todoMetrics.textOverflow).toBe("ellipsis");
  expect(todoMetrics.beforePadTop).toBeCloseTo(todoMetrics.elPadTop, 1);
  expect(todoMetrics.beforeHeight).toBeLessThanOrEqual(todoMetrics.elHeight + 1);
});

async function makeTestPng(name: string, width = 320, height = 200) {
  const { default: sharp } = await import("sharp");
  const buffer = await sharp({
    create: { width, height, channels: 3, background: { r: 86, g: 142, b: 218 } },
  }).png().toBuffer();
  return { name, mimeType: "image/png", buffer };
}

test("ITEM-90 AC-01 & AC-05(ImageViewer): 手机端点击图片/文件/链接先选中出操作栏，二次点击才展开，看图器支持双指捏合缩放", async ({ page }) => {
  await registerMobile(page, "item90_select");
  const token = await createToken(page, "ITEM-90 Select First");
  const created = await api(page, "/api/v1/pages", "POST", {
    title: "触屏先选中验收",
    markdown: "访问示例：[官网链接](https://example.com)\n\n插图段落：",
  }, token);
  expect(created.status()).toBe(201);
  const doc = await created.json();

  await page.goto(`${server.url}?page=${doc.id}`);
  await waitCollab(page);

  // Tap second paragraph to enter edit mode and insert an inline image + inline file.
  const secondBlock = page.locator(".block__editable").nth(1);
  await secondBlock.tap();
  const editBar = page.getByRole("toolbar", { name: "正文编辑栏", exact: true });
  await expect(editBar).toBeVisible();

  const [imgChooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    editBar.getByRole("button", { name: "插入图片", exact: true }).tap(),
  ]);
  await imgChooser.setFiles(await makeTestPng("touch-sample.png"));
  const imageToken = page.locator('.mention[data-mention="image"]').first();
  await expect(imageToken).toBeVisible();
  await expect(imageToken).toHaveCSS("background-image", /url\(/);

  const [fileChooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    editBar.getByRole("button", { name: "插入文件", exact: true }).tap(),
  ]);
  await fileChooser.setFiles({ name: "touch-note.txt", mimeType: "text/plain", buffer: Buffer.from("hello touch") });
  const fileToken = page.locator('.mention[data-mention="file"]').first();
  await expect(fileToken).toBeVisible();

  // Exit edit mode back to browse mode.
  await page.locator(".topbar__done").tap();
  await expect(editBar).toHaveCount(0);

  // 1) First tap on inline image selects it and shows PictureTools instead of opening fullscreen viewer.
  await imageToken.tap();
  await expect(page.locator(".viewer")).toHaveCount(0);
  await expect(imageToken).toHaveClass(/is-selected/);
  const imgTools = page.getByRole("toolbar", { name: "Image actions", exact: true });
  await expect(imgTools).toBeVisible();
  await expect(imgTools).toHaveClass(/is-touch-selected/);

  // Tapping outside dismisses image selection cleanly without opening viewer or keyboard.
  await page.locator(".doc__title").tap({ position: { x: 10, y: 10 } });
  await expect(imgTools).toHaveCount(0);
  await expect(imageToken).not.toHaveClass(/is-selected/);

  // Tap image once to select, tap a second time to open fullscreen ImageViewer.
  await imageToken.tap();
  await expect(imgTools).toBeVisible();
  await imageToken.tap();
  const viewer = page.locator(".viewer");
  await expect(viewer).toBeVisible();
  await expect(viewer.locator(".viewer__stage")).toHaveCSS("touch-action", "none");

  // Two-finger pinch-out inside ImageViewer zooms the image smoothly.
  const zoomLabel = viewer.locator(".viewer__zoom");
  await expect(zoomLabel).toBeVisible();
  const zoomBefore = parseInt((await zoomLabel.textContent()) ?? "100", 10);
  const stageBox = (await viewer.locator(".viewer__stage").boundingBox())!;
  const cx = stageBox.x + stageBox.width / 2;
  const cy = stageBox.y + stageBox.height / 2;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [
      { id: 1, x: cx - 30, y: cy },
      { id: 2, x: cx + 30, y: cy },
    ],
  });
  for (let i = 1; i <= 6; i += 1) {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [
        { id: 1, x: cx - 30 - i * 16, y: cy },
        { id: 2, x: cx + 30 + i * 16, y: cy },
      ],
    });
    await page.waitForTimeout(16);
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  const zoomAfter = parseInt((await zoomLabel.textContent()) ?? "100", 10);
  expect(zoomAfter).toBeGreaterThan(zoomBefore + 20);
  await viewer.getByRole("button", { name: "Close", exact: true }).tap();
  await expect(viewer).toBeHidden();

  // 2) First tap on inline file selects it and opens FileTools instead of previewing immediately.
  await fileToken.tap();
  await expect(page.locator(".file-preview")).toHaveCount(0);
  await expect(fileToken).toHaveClass(/is-selected/);
  const fileTools = page.getByRole("toolbar", { name: "文件操作", exact: true });
  await expect(fileTools).toBeVisible();

  // 3) First tap on inline external link selects it and shows TouchTokenTools instead of navigating.
  const linkEl = page.locator(".block__editable a[href]").first();
  await linkEl.tap();
  await expect(linkEl).toHaveClass(/is-selected/);
  const linkTools = page.getByRole("toolbar", { name: "链接操作", exact: true });
  await expect(linkTools).toBeVisible();
  await expect(linkTools.getByRole("button", { name: "打开", exact: true })).toBeVisible();
  await expect(linkTools.getByRole("button", { name: "复制链接", exact: true })).toBeVisible();
  await expect(linkTools.getByRole("button", { name: "编辑链接", exact: true })).toBeVisible();
});

test("ITEM-90 AC-02: 手机端浏览态原生跨块选字、选区操作栏批量加粗、以及轻点平滑进编辑与块菜单", async ({ page }) => {
  await registerMobile(page, "item90_crosssel");
  const token = await createToken(page, "ITEM-90 Cross Selection");
  const created = await api(page, "/api/v1/pages", "POST", {
    title: "跨块选字验收",
    markdown: "第一段文字内容\n\n第二段文字内容\n\n第三段文字内容",
  }, token);
  expect(created.status()).toBe(201);
  const doc = await created.json();

  await page.goto(`${server.url}?page=${doc.id}`);
  await waitCollab(page);

  // In mobile browse mode, blocks mount non-contentEditable so native selection crosses blocks freely.
  const editableStates = await page.locator(".block__editable").evaluateAll((els) =>
    els.map((el) => el.getAttribute("contenteditable")),
  );
  expect(editableStates).toEqual(["false", "false", "false"]);

  // Select text spanning from block 0 to block 2 (as native mobile selection handles do).
  const selectedText = await page.evaluate(() => {
    const blocks = [...document.querySelectorAll<HTMLElement>(".block__editable")];
    const firstNode = blocks[0].firstChild!;
    const lastNode = blocks[2].firstChild!;
    const range = document.createRange();
    range.setStart(firstNode, 1);
    range.setEnd(lastNode, 4);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    return sel.toString();
  });
  expect(selectedText).toContain("一段文字内容");
  expect(selectedText).toContain("第二段文字内容");
  expect(selectedText).toContain("第三段文");

  // Selection bar appears with copy, formatting, quote, and dismiss actions.
  const selBar = page.getByRole("toolbar", { name: "选区操作栏", exact: true });
  await expect(selBar).toBeVisible();
  await expect(selBar.getByRole("button", { name: "复制选中文字", exact: true })).toBeVisible();
  await expect(selBar.getByRole("button", { name: "引用到讨论", exact: true })).toBeVisible();

  // Bold across all 3 blocks directly from selection bar!
  await selBar.getByRole("button", { name: "Bold", exact: true }).tap();
  await expect(page.locator(".block__editable").nth(0).locator("strong")).toContainText("一段文字内容");
  await expect(page.locator(".block__editable").nth(1).locator("strong")).toContainText("第二段文字内容");
  await expect(page.locator(".block__editable").nth(2).locator("strong")).toContainText("第三段文");

  // Dismiss selection -> MobileDock restores.
  await selBar.getByRole("button", { name: "取消选择", exact: true }).tap();
  await expect(selBar).toHaveCount(0);
  await expect(page.locator(".mobile-dock-wrap")).not.toHaveAttribute("aria-hidden", "true");

  // Clean tap on block 1 smoothly enters edit mode synchronously and exposes BlockMenu in MobileEditBar.
  const secondBlock = page.locator(".block__editable").nth(1);
  await secondBlock.tap();
  await expect(secondBlock).toHaveAttribute("contenteditable", "true");
  await expect(secondBlock).toBeFocused();
  const editBar = page.getByRole("toolbar", { name: "正文编辑栏", exact: true });
  await expect(editBar).toBeVisible();

  await editBar.getByRole("button", { name: "段落操作", exact: true }).tap();
  const blockMenuSheet = await waitSheetReady(page, ".bottom-sheet.pop--sheet.is-shown");
  await expect(blockMenuSheet.getByRole("menuitem", { name: "删除" })).toBeVisible();
  await expect(blockMenuSheet.getByRole("menuitem", { name: "创建副本" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(blockMenuSheet).toBeHidden();

  // Exit edit mode returns blocks cleanly to browse mode.
  await page.locator(".topbar__done").tap();
  await expect(secondBlock).toHaveAttribute("contenteditable", "false");
});

test("ITEM-90 AC-03 & AC-04: 手机端滑屏防劫持（图片/简单表格/边距框选/Tooltip 静音）与单元格文字格式", async ({ page }) => {
  await registerMobile(page, "item90_guards");
  const token = await createToken(page, "ITEM-90 Guards");
  const created = await api(page, "/api/v1/pages", "POST", {
    title: "滑屏防劫持验收",
    markdown: [
      "| 列一标题很长 | 列二详情内容 | 列三补充说明 | 列四末尾字段 |",
      "| --- | --- | --- | --- |",
      "| 单元格A | 单元格B | 单元格C | 单元格D |",
      "",
      "下方正文段落用于边距滑动测试。",
    ].join("\n"),
  }, token);
  expect(created.status()).toBe(201);
  const doc = await created.json();

  await page.goto(`${server.url}?page=${doc.id}`);
  await waitCollab(page);

  const cdp = await page.context().newCDPSession(page);
  const touchSwipe = async (x1: number, y1: number, x2: number, y2: number) => {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x1, y: y1 }] });
    for (let i = 1; i <= 10; i += 1) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: x1 + ((x2 - x1) * i) / 10, y: y1 + ((y2 - y1) * i) / 10 }],
      });
      await page.waitForTimeout(14);
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForTimeout(120);
  };

  // 1) Horizontal touch swipe across SimpleTable scrolls it without focusing any cell or selecting range.
  const scrollWrap = page.locator(".stbl__scroll").first();
  await expect(scrollWrap).toBeVisible();
  const tableBox = (await scrollWrap.boundingBox())!;
  await touchSwipe(tableBox.x + tableBox.width - 20, tableBox.y + 45, tableBox.x + 20, tableBox.y + 45);
  const afterTableSwipe = await page.evaluate(() => ({
    scrollLeft: document.querySelector<HTMLElement>(".stbl__scroll")?.scrollLeft ?? 0,
    activeIsCell: Boolean(document.activeElement?.closest(".stbl__text")),
    hasRange: Boolean(document.querySelector(".stbl__range")),
    hasEditBar: Boolean(document.querySelector(".mobile-edit-bar")),
  }));
  expect(afterTableSwipe.scrollLeft).toBeGreaterThan(20);
  expect(afterTableSwipe.activeIsCell).toBe(false);
  expect(afterTableSwipe.hasRange).toBe(false);
  expect(afterTableSwipe.hasEditBar).toBe(false);

  // Genuine tap on a SimpleTable cell focuses it and exposes text marks (Bold, Link) in MobileEditBar.
  await scrollWrap.evaluate((el) => { el.scrollLeft = 0; });
  const firstCell = page.locator(".stbl__cell .stbl__text").first();
  await firstCell.tap();
  await expect(firstCell).toBeFocused();
  const cellBar = page.getByRole("toolbar", { name: "单元格编辑栏", exact: true });
  await expect(cellBar).toBeVisible();
  await cellBar.getByRole("button", { name: "Bold", exact: true }).tap();
  await expect(firstCell.locator("strong")).toContainText("列一标题很长");
  await page.locator(".topbar__done").tap();
  await expect(cellBar).toHaveCount(0);

  // 2) Touch swipe along left margin must not trigger marquee box selection or select blocks.
  const paraBox = (await page.locator(".block--text").first().boundingBox())!;
  await touchSwipe(6, paraBox.y, 14, paraBox.y + 80);
  await expect(page.locator(".marquee")).toHaveCount(0);
  await expect(page.locator(".block.is-selected")).toHaveCount(0);

  // 3) Cover actions remain visible under hover:none and Tooltip never pops up after touch tap.
  await page.getByRole("button", { name: "Add cover", exact: true }).tap();
  await expect(page.locator(".doc__cover-actions")).toHaveCSS("opacity", "1");
  await page.waitForTimeout(500);
  await expect(page.locator(".tooltip")).toHaveCount(0);
});

test("ITEM-90 AC-05(Canvas): 手机端无限画布支持双指捏合缩放与单指平滑拖拽", async ({ page }) => {
  await registerMobile(page, "item90_canvas");
  const token = await createToken(page, "ITEM-90 Canvas");
  const created = await api(page, "/api/v1/pages", "POST", {
    title: "移动端白板手势",
    kind: "canvas",
  }, token);
  expect(created.status()).toBe(201);
  const canvas = await created.json();

  await page.goto(`${server.url}?page=${canvas.id}`);
  const stage = page.locator(".canvas-stage");
  await expect(stage).toBeVisible();

  const readTransform = () => page.evaluate(() => {
    const world = document.querySelector<HTMLElement>(".canvas-world");
    return world ? world.style.transform : "";
  });

  const before = await readTransform();
  const box = (await stage.boundingBox())!;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const cdp = await page.context().newCDPSession(page);

  // Two-finger pinch-out zooms the canvas smoothly.
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [
      { id: 1, x: cx - 30, y: cy },
      { id: 2, x: cx + 30, y: cy },
    ],
  });
  for (let i = 1; i <= 6; i += 1) {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [
        { id: 1, x: cx - 30 - i * 18, y: cy },
        { id: 2, x: cx + 30 + i * 18, y: cy },
      ],
    });
    await page.waitForTimeout(16);
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  const afterPinch = await readTransform();
  expect(afterPinch).not.toBe(before);
  const scaleMatch = afterPinch.match(/scale\(([\d.]+)\)/);
  expect(scaleMatch).not.toBeNull();
  expect(parseFloat(scaleMatch![1])).toBeGreaterThan(1.3);

  // Single-finger drag on empty stage pans the canvas.
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ id: 3, x: cx, y: cy }] });
  for (let i = 1; i <= 6; i += 1) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ id: 3, x: cx + i * 15, y: cy + i * 10 }] });
    await page.waitForTimeout(16);
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  const afterPan = await readTransform();
  expect(afterPan).not.toBe(afterPinch);
});
