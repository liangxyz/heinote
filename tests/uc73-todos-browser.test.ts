import { test as base, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

type App = Awaited<ReturnType<typeof startServer>>;
const password = "Todos-browser-acceptance-2026!";

const test = base.extend<{ app: App }>({
  app: async ({}, use) => {
    const directory = await mkdtemp(join(tmpdir(), "notes-uc73-todos-browser-"));
    let server: App | undefined;
    try {
      server = await startServer({
        dataDir: directory,
        port: 0,
        host: "127.0.0.1",
        github: null,
        dev: process.env.HEINOTE_TEST_DEV === "1",
      });
      await use(server);
    } finally {
      await server?.close();
      const target = resolve(directory);
      expect(dirname(target)).toBe(resolve(tmpdir()));
      expect(basename(target)).toMatch(/^notes-uc73-todos-browser-/);
      await rm(target, { recursive: true, force: true });
    }
  },
});

async function register(page: Page, app: App, handle: string, displayName = handle) {
  await page.goto(app.url);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="displayName"]').fill(displayName);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "切换空间", exact: true })
      .or(page.getByRole("navigation", { name: "移动端命令坞", exact: true })),
  ).toBeVisible();
}

function todoRailTab(page: Page) {
  return page.getByRole("navigation", { name: "HeiNote navigation", exact: true })
    .getByRole("tab", { name: "Todos", exact: true });
}

test("new todo keeps the caret and committed IME words before the next render", async ({ page, app }) => {
  await register(page, app, "todo_caret");
  await todoRailTab(page).click();
  const composer = page.getByRole("textbox", { name: "新建待办", exact: true });
  await composer.fill("prefix");
  await composer.press("End");

  // Finish composition, then run its queued timer and frame in the same
  // browser task, before the parent's state update can render.
  const immediatelyAfterFrame = await composer.evaluate((element) => {
    const setTimer = window.setTimeout;
    const requestFrame = window.requestAnimationFrame;
    const timers: Array<() => void> = [];
    const frames: FrameRequestCallback[] = [];
    try {
      element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      document.execCommand("insertText", false, "中文");
      window.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
        if (delay !== 0 || typeof handler !== "function") return setTimer(handler, delay, ...args);
        timers.push(() => handler(...args));
        return 0;
      }) as typeof window.setTimeout;
      element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "中文" }));
      window.setTimeout = setTimer;
      if (timers.length !== 1) throw new Error(`Expected the composition finish timer, got ${timers.length}`);
      window.requestAnimationFrame = (callback) => { frames.push(callback); return 0; };
      timers[0]!();
      frames.forEach((callback) => callback(performance.now()));
      return element.textContent;
    } finally {
      window.setTimeout = setTimer;
      window.requestAnimationFrame = requestFrame;
    }
  });
  expect(immediatelyAfterFrame).toBe("prefix中文");
  await expect(composer).toHaveText("prefix中文");
  // Check the DOM range too: a later render can restore text but not the caret.
  await expect.poll(() => composer.evaluate((element) => {
    const selection = getSelection();
    if (!selection?.focusNode || !element.contains(selection.focusNode)) return -1;
    const range = document.createRange();
    range.selectNodeContents(element);
    range.setEnd(selection.focusNode, selection.focusOffset);
    return range.toString().length;
  })).toBe("prefix中文".length);

  await page.keyboard.type("ABCdef123");
  await expect(composer).toHaveText("prefix中文ABCdef123");
  await composer.press("ArrowLeft");
  await composer.press("ArrowLeft");
  await page.keyboard.type("XY");
  await expect(composer).toHaveText("prefix中文ABCdef1XY23");
  await composer.press("Enter");
  await expect(page.locator(".todo-row", { hasText: "prefix中文ABCdef1XY23" })).toBeVisible();
});

test("ITEM-73 desktop: create todos with multi-page links, HH:mm timestamps, SidePeek backlinks, backfill, QuickFind, Trash & KB isolation", async ({ page, app }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await register(page, app, "todo_desktop", "待办桌面验收");

  // Seed two regular documents via REST API so they appear immediately in workspace
  const p1 = await page.request.post(`${app.url}/api/v1/pages`, {
    headers: { Origin: app.url },
    data: { title: "方案文档 A", markdown: "方案详情正文" },
  });
  expect(p1.status()).toBe(201);
  const docA = await p1.json();

  const p2 = await page.request.post(`${app.url}/api/v1/pages`, {
    headers: { Origin: app.url },
    data: { title: "会议纪要 B", markdown: "会议结论记录" },
  });
  expect(p2.status()).toBe(201);
  const docB = await p2.json();

  // Reload to ensure pages tree + workspace state include seeded pages cleanly
  await page.reload();
  await expect(todoRailTab(page)).toBeVisible();
  await todoRailTab(page).click();

  const main = page.getByRole("main", { name: "极简待办", exact: true });
  await expect(main).toBeVisible();

  // Inline @ autocomplete while typing in composer (keyboard + mouse click + non-email check)
  const composerInput = main.getByLabel("新建待办", { exact: true });
  await composerInput.click();
  await composerInput.pressSequentially("检查接口 @方案");
  const mentionList = page.getByRole("listbox", { name: "提及并关联页面", exact: true });
  await expect(mentionList).toBeVisible();
  await expect(mentionList).toContainText("方案文档 A");
  await composerInput.press("Enter");
  await expect(mentionList).toBeHidden();
  await expect(composerInput).toHaveText("检查接口 ");
  await expect(main.locator(".todo-composer__chips")).toContainText("@方案文档 A");

  await composerInput.pressSequentially("@会议");
  await expect(mentionList).toBeVisible();
  await mentionList.getByRole("option", { name: /会议纪要 B/ }).click();
  await expect(mentionList).toBeHidden();
  await expect(main.locator(".todo-composer__chips")).toContainText("@会议纪要 B");

  await composerInput.pressSequentially("发给 alice@example.com");
  await expect(mentionList).toBeHidden();
  await composerInput.press("Enter");

  const inlineRow = main.locator(".todo-row", { hasText: "检查接口 发给 alice@example.com" }).first();
  await expect(inlineRow).toBeVisible();
  await expect(inlineRow).toContainText("@方案文档 A");
  await expect(inlineRow).toContainText("@会议纪要 B");

  // Create todo linked to BOTH docA and docB via multi-select popover button
  await main.getByLabel("新建待办", { exact: true }).fill("联调极简待办与日报");
  await main.getByRole("button", { name: "关联页面到新待办", exact: true }).click();

  const picker = page.getByRole("dialog", { name: "关联小黑笔记页面", exact: true });
  await expect(picker).toBeVisible();
  await picker.getByRole("option", { name: /方案文档 A/ }).click();
  await picker.getByRole("option", { name: /会议纪要 B/ }).click();
  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();

  await main.getByLabel("新建待办", { exact: true }).press("Enter");

  const row = main.locator(".todo-row", { hasText: "联调极简待办与日报" }).first();
  await expect(row).toBeVisible();
  await expect(row.locator(".todo-row__time")).toHaveText(/^今天 \d{2}:\d{2}$/);
  await expect(row).toContainText("@方案文档 A");
  await expect(row).toContainText("@会议纪要 B");

  // Click @方案文档 A chip -> opens SidePeek and lists the todo in backlinks
  await row.locator(".todo-chip__open", { hasText: "方案文档 A" }).click();
  const peek = page.locator(".side-peek");
  await expect(peek).toBeVisible();
  await expect(peek).toContainText("方案文档 A");
  const backlinksToggle = peek.locator(".doc__backlinks-toggle");
  await expect(backlinksToggle).toBeVisible();
  await backlinksToggle.click();
  await expect(peek.locator(".doc__backlinks-list")).toContainText("联调极简待办与日报");
  await peek.getByRole("button", { name: "Close side peek", exact: true }).click();
  await expect(peek).toBeHidden();

  // Complete todo -> moves to 今日已完成 & creates 今天 entry in sidebar 完成日志
  await row.getByRole("button", { name: /完成 联调极简待办与日报/ }).click();
  await expect(main.locator(".todo-today-done__toggle")).toContainText("今日已完成 (1)");

  const todoNav = page.getByRole("navigation", { name: "极简待办导航", exact: true });
  const todayDayBtn = todoNav.locator(".todo-sidebar__day", { hasText: "今天" });
  await expect(todayDayBtn).toBeVisible();
  await todayDayBtn.click();

  const completedRow = main.locator(".todo-row", { hasText: "联调极简待办与日报" }).first();
  await expect(completedRow).toBeVisible();
  await expect(completedRow.locator(".todo-row__time")).toHaveText(/\d{2}:\d{2} → \d{2}:\d{2}/);

  // Open backfill popover -> move completion date to yesterday & time 21:45
  await completedRow.locator(".todo-row__time").click();
  const timeDialog = page.getByRole("dialog", { name: "补录完成时间", exact: true });
  await expect(timeDialog).toBeVisible();
  await timeDialog.getByRole("button", { name: "昨天", exact: true }).click();
  await timeDialog.getByLabel("完成时刻", { exact: true }).fill("21:45");
  await timeDialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect(timeDialog).toBeHidden();

  const yesterdayBtn = todoNav.locator(".todo-sidebar__day", { hasText: "昨天" });
  await expect(yesterdayBtn).toBeVisible();
  await yesterdayBtn.click();
  await expect(main.locator(".todo-row", { hasText: "联调极简待办与日报" }).locator(".todo-row__time")).toContainText("21:45");

  // Create another todo, test expandable note + 新建关联页 + unlink chip + degraded deleted page
  await todoNav.getByRole("button", { name: /^待办/ }).click();
  await main.getByLabel("新建待办", { exact: true }).fill("准备复盘材料");
  await main.getByLabel("新建待办", { exact: true }).press("Enter");

  const secondRow = main.locator(".todo-row", { hasText: "准备复盘材料" }).first();
  await expect(secondRow).toBeVisible();
  await secondRow.hover();
  await secondRow.getByRole("button", { name: /展开备注 准备复盘材料/ }).click();
  const noteEditor = secondRow.getByLabel(/待办备注 准备复盘材料/);
  await expect(noteEditor).toBeVisible();
  const noteEditable = noteEditor.locator(".block__editable").first();
  await noteEditable.click();
  await noteEditable.pressSequentially("附带验收要点");
  await secondRow.getByRole("button", { name: "新建关联页", exact: true }).click();
  await expect(peek).toBeVisible();
  await peek.getByRole("button", { name: "Close side peek", exact: true }).click();
  await expect(secondRow).toContainText("@准备复盘材料");

  // Permanently delete linked docB while preserving todo1 integrity (degraded chip)
  await page.request.post(`${app.url}/api/v1/pages/trash`, {
    headers: { Origin: app.url },
    data: { requestId: randomUUID(), pageIds: [docB.id] },
  });
  await page.request.post(`${app.url}/api/pages/${docB.id}/purge`, {
    headers: { Origin: app.url },
    data: {},
  });
  await yesterdayBtn.click();
  await expect(main.locator(".todo-chip--deleted")).toContainText("已删除页面");

  // Verify existing row inline title edit also opens @ mention autocomplete
  await todoNav.getByRole("button", { name: /^待办/ }).click();
  await inlineRow.locator(".todo-row__title").click();
  const rowTitleInput = main.getByLabel("编辑待办标题", { exact: true });
  await expect(rowTitleInput).toBeFocused();
  await rowTitleInput.pressSequentially(" @方案");
  await expect(mentionList).toBeVisible();
  await rowTitleInput.press("Escape");
  await expect(mentionList).toBeHidden();
  await expect(rowTitleInput).toBeFocused();
  await rowTitleInput.press("Escape");

  // Verify exclusion from normal Files tree & Graph view, and verify QuickFind jump
  await page.getByRole("navigation", { name: "HeiNote navigation", exact: true })
    .getByRole("tab", { name: "Files", exact: true }).click();
  await expect(page.getByRole("tree", { name: "Files", exact: true })).not.toContainText("检查接口");
  await expect(page.getByRole("tree", { name: "Files", exact: true })).not.toContainText("联调极简待办与日报");
  await page.getByRole("navigation", { name: "HeiNote navigation", exact: true })
    .getByRole("tab", { name: "Graph", exact: true }).click();
  await expect(page.locator(".sidebar .graph")).not.toContainText("检查接口");
  await expect(page.locator(".sidebar .graph")).not.toContainText("联调极简待办与日报");

  await page.locator(".rail__tab--search, button[aria-label='Search']").first().click();
  const qf = page.locator(".quickfind");
  await qf.getByLabel("Search pages", { exact: true }).fill("准备复盘材料");
  const todoHit = qf.locator('[role="option"]').filter({ hasText: "待办" }).first();
  await expect(todoHit).toBeVisible();
  await todoHit.click();
  await expect(qf).toBeHidden();
  await expect(main).toBeVisible();
  await expect(main.locator(".todo-row", { hasText: "准备复盘材料" })).toBeVisible();

  // Soft delete -> appears in Trash -> restore works
  const targetRow = main.locator(".todo-row", { hasText: "准备复盘材料" }).first();
  await targetRow.hover();
  await targetRow.getByRole("button", { name: /删除待办 准备复盘材料/ }).click();
  await expect(main.locator(".todo-row", { hasText: "准备复盘材料" })).toHaveCount(0);

  await page.getByRole("navigation", { name: "HeiNote navigation", exact: true })
    .getByRole("tab", { name: "Trash", exact: true }).click();
  const trashedOption = page.getByRole("listbox", { name: "Pages in the trash", exact: true })
    .getByRole("option", { name: /准备复盘材料/ });
  await expect(trashedOption).toBeVisible();
  await trashedOption.hover();
  await page.getByRole("button", { name: /恢复待办 .*准备复盘材料/ }).click();

  await todoRailTab(page).click();
  await expect(main.locator(".todo-row", { hasText: "准备复盘材料" })).toBeVisible();

  // Team knowledge base hides the Todos tab
  const kbRes = await page.request.post(`${app.url}/api/knowledge-bases`, {
    data: { requestId: randomUUID(), name: "团队协作空间" },
    headers: { Origin: app.url },
  });
  expect(kbRes.status()).toBe(201);
  const kb = await kbRes.json();
  await page.reload();
  await page.getByRole("button", { name: "切换空间", exact: true }).click();
  await page.getByRole("menu", { name: "切换空间", exact: true }).getByRole("menuitem", { name: /团队协作空间/ }).click();
  await expect(todoRailTab(page)).toHaveCount(0);

  expect(errors).toEqual([]);
});

test("ITEM-73 mobile (390px): MobileDock todos pill, + composer focus, completion drawer & zero horizontal overflow", async ({ page, app }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await register(page, app, "todo_mobile", "移动端待办");

  const dock = page.getByRole("navigation", { name: "移动端命令坞", exact: true });
  await expect(dock).toBeVisible();
  const todoBtn = dock.getByRole("button", { name: "Todos", exact: true });
  await expect(todoBtn).toBeVisible();

  await todoBtn.click();
  const main = page.getByRole("main", { name: "极简待办", exact: true });
  await expect(main).toBeVisible();

  // Tapping + focuses composer directly
  await dock.getByRole("button", { name: "新建", exact: true }).click();
  const composerInput = main.getByLabel("新建待办", { exact: true });
  await expect(composerInput).toBeFocused();
  await composerInput.fill("手机记录极简待办");
  await composerInput.press("Enter");

  const row = main.locator(".todo-row", { hasText: "手机记录极简待办" }).first();
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: /完成 手机记录极简待办/ }).click();

  // Open mobile completion log bottom sheet & switch to 今天
  await main.getByRole("button", { name: "切换完成日志", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "待办视图与完成日志", exact: true });
  await expect(sheet).toBeVisible();
  await sheet.getByRole("button", { name: /今天/ }).click();
  await expect(main.locator(".todo-row", { hasText: "手机记录极简待办" })).toBeVisible();

  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("todos rich editing: paste links, images & file attachments in composer and expanded detail editor", async ({ page, app }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await register(page, app, "todo_rich", "待办富媒体验收");

  // Seed a regular page so we can verify pasting an internal page URL auto-links it
  const seeded = await page.request.post(`${app.url}/api/v1/pages`, {
    headers: { Origin: app.url },
    data: { title: "设计规范页", markdown: "正文内容" },
  });
  expect(seeded.status()).toBe(201);
  const seededDoc = await seeded.json();

  await page.reload();
  await todoRailTab(page).click();

  const main = page.getByRole("main", { name: "极简待办", exact: true });
  await expect(main).toBeVisible();

  const composer = main.getByLabel("新建待办", { exact: true });

  // 1. Select words in composer & paste URL -> turns selected words into a clickable link
  await composer.click();
  await composer.pressSequentially("查看 官方文档 细节");
  await page.evaluate(() => {
    const field = document.querySelector('[aria-label="新建待办"]') as HTMLElement;
    const textNode = field.firstChild as Text;
    const range = document.createRange();
    range.setStart(textNode, 3);
    range.setEnd(textNode, 7);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    const dt = new DataTransfer();
    dt.setData("text/plain", "https://example.com/spec");
    field.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await expect(composer.locator('a[href="https://example.com/spec"]')).toHaveText("官方文档");

  // Paste an internal page link -> automatically attaches as @设计规范页
  const pageUrl = `${app.url}/#${seededDoc.id}`;
  await page.evaluate((url) => {
    const field = document.querySelector('[aria-label="新建待办"]') as HTMLElement;
    const sel = window.getSelection()!;
    sel.collapseToEnd();
    const dt = new DataTransfer();
    dt.setData("text/plain", url);
    field.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, pageUrl);
  await expect(main.locator(".todo-composer__chips")).toContainText("@设计规范页");

  await composer.press("Enter");
  const linkedRow = main.locator(".todo-row", { hasText: "查看 官方文档 细节" }).first();
  await expect(linkedRow).toBeVisible();
  const titleLink = linkedRow.locator('.todo-row__title .name-link[data-href="https://example.com/spec"]');
  await expect(titleLink).toHaveText("官方文档");
  await expect(linkedRow).toContainText("@设计规范页");

  // 2. Paste image + file attachment into the top composer (with empty title -> fallback title)
  await composer.click();
  await page.evaluate(() => {
    const field = document.querySelector('[aria-label="新建待办"]') as HTMLElement;
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const bin = Uint8Array.from(atob(pngBase64), (c) => c.charCodeAt(0));
    const imgFile = new File([bin], "capture.png", { type: "image/png" });
    const txtFile = new File(["hello attachment"], "spec-notes.txt", { type: "text/plain" });
    const dt = new DataTransfer();
    dt.items.add(imgFile);
    dt.items.add(txtFile);
    field.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await expect(main.locator(".todo-composer__attachments img[alt='capture.png']")).toBeVisible();
  await expect(main.locator(".todo-composer__attachments")).toContainText("spec-notes.txt");
  await composer.press("Enter");

  const mediaRow = main.locator(".todo-row", { hasText: "capture.png" }).first();
  await expect(mediaRow).toBeVisible();
  await expect(mediaRow.locator('[aria-label="包含 1 张图片"]')).toBeVisible();
  await expect(mediaRow.locator('[aria-label="包含 1 个附件"]')).toBeVisible();

  // Expand media row -> verify rich DocumentEditor renders image token + file block
  await mediaRow.locator('[aria-label="包含 1 张图片"]').click();
  const mediaEditor = mediaRow.locator(".todo-row__editor");
  const mediaImageToken = mediaEditor.locator('.mention[data-mention="image"][data-label="capture.png"]');
  await expect(mediaImageToken).toBeVisible();
  await expect(mediaImageToken).toHaveCSS("background-image", /url\(/);
  await expect(mediaEditor).toContainText("spec-notes.txt");

  // 3. Expand linkedRow -> paste a URL, an image, and a PDF file inside DocumentEditor -> reload -> verify persistence
  await linkedRow.hover();
  await linkedRow.getByRole("button", { name: /展开备注/ }).click();
  const detailEditor = linkedRow.locator(".todo-row__editor");
  const editable = detailEditor.locator(".block__editable").first();
  await editable.click();
  await page.evaluate(() => {
    const el = document.querySelector(".todo-row.is-expanded .todo-row__editor .block__editable") as HTMLElement;
    const dt = new DataTransfer();
    dt.setData("text/plain", "参考 https://example.com/guide");
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await expect(detailEditor.locator('a[href="https://example.com/guide"]')).toBeVisible();

  // Paste an image & a file inside the detail DocumentEditor
  await page.evaluate(() => {
    const el = document.querySelector(".todo-row.is-expanded .todo-row__editor .block__editable") as HTMLElement;
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const bin = Uint8Array.from(atob(pngBase64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bin], "inline-shot.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await expect(detailEditor.locator('.mention[data-mention="image"][data-label="inline-shot.png"]')).toBeVisible();
  await expect(detailEditor.locator('.mention[data-mention="image"][data-label="inline-shot.png"]')).toHaveCSS("background-image", /url\(/);

  await page.evaluate(() => {
    const el = document.querySelector(".todo-row.is-expanded .todo-row__editor .block__editable") as HTMLElement;
    const dt = new DataTransfer();
    dt.items.add(new File(["%PDF-1.4\n%%EOF\n"], "detail-doc.pdf", { type: "application/pdf" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  const detailFileToken = detailEditor.locator('.mention[data-mention="file"][data-label="detail-doc.pdf"]');
  await expect(detailFileToken).toBeVisible();
  await expect(detailEditor.locator('.mention[data-mention="file"][data-upload]')).toHaveCount(0);

  // Trigger blur/save and wait for PATCH completion
  await page.keyboard.press("Meta+Enter").catch(() => undefined);
  await page.waitForTimeout(1200);

  // Reload and verify title link + detail link + image + PDF attachment all persisted cleanly
  await page.reload();
  await todoRailTab(page).click();
  const reloadedRow = main.locator(".todo-row", { hasText: "查看 官方文档 细节" }).first();
  await expect(reloadedRow.locator('.todo-row__title .name-link[data-href="https://example.com/spec"]')).toHaveText("官方文档");
  await expect(reloadedRow.locator('[aria-label="包含 1 张图片"]')).toBeVisible();
  await expect(reloadedRow.locator('[aria-label="包含 1 个附件"]')).toBeVisible();
  await reloadedRow.locator('[aria-label="包含 1 张图片"]').click();
  const reloadedEditor = reloadedRow.locator(".todo-row__editor");
  await expect(reloadedEditor.locator('a[href="https://example.com/guide"]')).toBeVisible();
  const reloadedImageToken = reloadedEditor.locator('.mention[data-mention="image"][data-label="inline-shot.png"]');
  await expect(reloadedImageToken).toBeVisible();
  await expect(reloadedImageToken).toHaveCSS("background-image", /url\(/);
  await expect(reloadedEditor.locator('.mention[data-mention="file"][data-label="detail-doc.pdf"]')).toBeVisible();

  expect(errors).toEqual([]);
});

test("todos Option B background coloring: all 9 colors, inline type rename, filter & composer inheritance", async ({ page, app }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await register(page, app, "todo_colors", "待办着色验收");
  await todoRailTab(page).click();

  const main = page.getByRole("main", { name: "极简待办", exact: true });
  await expect(main).toBeVisible();
  const composer = main.getByLabel("新建待办", { exact: true });

  // 1. Open composer color popover -> verify "无颜色" + all 9 colors render
  await main.getByRole("button", { name: "给新待办着色", exact: true }).click();
  const colorPop = page.getByRole("dialog", { name: "选择待办背景颜色类型", exact: true });
  await expect(colorPop).toBeVisible();
  await expect(colorPop.locator('[role="option"]')).toHaveCount(9);
  await expect(colorPop).toContainText("无颜色");

  // Pick blue & create first colored todo
  await colorPop.locator('[data-todo-color="blue"]').click();
  await expect(colorPop).toBeHidden();
  await expect(main.locator(".todo-composer__color-pill")).toContainText("蓝色");
  await composer.fill("联调 9 色待办背景");
  await composer.press("Enter");

  const blueRow = main.locator(".todo-row", { hasText: "联调 9 色待办背景" }).first();
  await expect(blueRow).toHaveAttribute("data-todo-color", "blue");
  await expect(blueRow).toHaveClass(/is-tinted/);

  // Create red, pink, and untinted todos
  await main.getByRole("button", { name: "给新待办着色", exact: true }).click();
  await page.getByRole("dialog", { name: "选择待办背景颜色类型", exact: true }).locator('[data-todo-color="red"]').click();
  await composer.fill("处理紧急告警");
  await composer.press("Enter");
  await expect(main.locator(".todo-row", { hasText: "处理紧急告警" })).toBeVisible();

  await main.getByRole("button", { name: "给新待办着色", exact: true }).click();
  await page.getByRole("dialog", { name: "选择待办背景颜色类型", exact: true }).locator('[data-todo-color="pink"]').click();
  await composer.fill("买花送给朋友");
  await composer.press("Enter");
  await expect(main.locator(".todo-row", { hasText: "买花送给朋友" })).toBeVisible();

  await composer.fill("普通未着色事项");
  await composer.press("Enter");
  await expect(main.locator(".todo-row", { hasText: "普通未着色事项" })).toBeVisible();

  const filterBar = main.getByRole("group", { name: "按颜色类型筛选待办", exact: true });
  await expect(filterBar).toBeVisible();
  await expect(filterBar).toContainText("全部4");
  await expect(filterBar).toContainText("蓝色1");
  await expect(filterBar).toContainText("红色1");
  await expect(filterBar).toContainText("粉色1");
  await expect(filterBar).toContainText("无色1");

  // 2. Rename "蓝色" -> "研发" inside row popover; verify Escape cancels edit without closing popover, then Enter saves
  await blueRow.hover();
  await blueRow.getByRole("button", { name: /设置颜色 联调 9 色待办背景/ }).click();
  const rowPop = page.getByRole("dialog", { name: "选择待办背景颜色类型", exact: true });
  await expect(rowPop).toBeVisible();
  await rowPop.getByRole("button", { name: "重命名蓝色", exact: true }).click();
  const renameInput = rowPop.getByLabel("编辑蓝色类型名称", { exact: true });
  await expect(renameInput).toBeFocused();
  await renameInput.fill("临时误改");
  await renameInput.press("Escape");
  await expect(rowPop).toBeVisible();
  await expect(rowPop).toContainText("蓝色");

  await rowPop.getByRole("button", { name: "重命名蓝色", exact: true }).click();
  await rowPop.getByLabel("编辑蓝色类型名称", { exact: true }).fill("研发");
  await rowPop.getByLabel("编辑蓝色类型名称", { exact: true }).press("Enter");
  await expect(rowPop).toBeVisible();
  await expect(rowPop).toContainText("研发");
  await expect(filterBar).toContainText("研发1");
  await page.keyboard.press("Escape");
  await expect(rowPop).toBeHidden();

  // 3. Click "研发" filter pill -> filters list AND composer auto-inherits "研发"
  await filterBar.getByRole("button", { name: /研发/ }).click();
  await expect(main.locator(".todo-list .todo-row")).toHaveCount(1);
  await expect(main.locator(".todo-composer__color-pill")).toContainText("研发");

  // Add new todo while filtered -> auto-inherits blue color
  await composer.fill("补充前端单元测试");
  await composer.press("Enter");
  await expect(main.locator(".todo-list .todo-row")).toHaveCount(2);
  await expect(main.locator(".todo-row", { hasText: "补充前端单元测试" })).toHaveAttribute("data-todo-color", "blue");

  // Reload and verify colors & custom label persisted
  await page.reload();
  await todoRailTab(page).click();
  const reloadedFilterBar = main.getByRole("group", { name: "按颜色类型筛选待办", exact: true });
  await expect(reloadedFilterBar).toContainText("研发2");
  await expect(main.locator(".todo-row", { hasText: "买花送给朋友" })).toHaveAttribute("data-todo-color", "pink");

  // Clear color via "无颜色"
  const pinkRow = main.locator(".todo-row", { hasText: "买花送给朋友" }).first();
  await pinkRow.hover();
  await pinkRow.getByRole("button", { name: /设置颜色 买花送给朋友/ }).click();
  await page.getByRole("dialog", { name: "选择待办背景颜色类型", exact: true }).getByRole("button", { name: /无颜色/ }).click();
  await expect(pinkRow).not.toHaveClass(/is-tinted/);

  // Mobile 390px sanity check: filter bar & composer color pill render with zero horizontal overflow
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(main.locator(".todo-mobile-filters")).toContainText("研发2");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  expect(errors).toEqual([]);
});

test("todo detail mermaid diagram hides source after blur and re-opens via source toggle", async ({ page, app }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await register(page, app, "todo_mermaid", "待办流程图验收");
  await todoRailTab(page).click();
  const main = page.getByRole("main");

  const composer = main.getByRole("textbox", { name: "新建待办", exact: true });
  await composer.fill("梳理发布流程");
  await composer.press("Enter");

  const row = main.locator(".todo-row", { hasText: "梳理发布流程" }).first();
  await expect(row).toBeVisible();
  await row.hover();
  await row.getByRole("button", { name: /展开备注 梳理发布流程/ }).click();

  const detailEditor = row.locator(".todo-row__editor");
  const paragraph = detailEditor.locator('.block__editable[contenteditable="true"]').first();
  await paragraph.click();
  await paragraph.pressSequentially("```mermaid ");

  const code = detailEditor.locator(".block--code").first();
  await expect(code.getByRole("combobox", { name: "Code language" })).toContainText("Mermaid");
  const editable = code.locator('.block__editable[contenteditable="true"]');
  const sourceToggle = code.getByRole("button", { name: "源码", exact: true });

  await editable.pressSequentially("flowchart LR\n  开始 --> 结束");
  const diagram = code.locator(".mermaid svg");
  await expect(diagram).toBeVisible({ timeout: 30000 });
  await expect(diagram).toContainText("开始");
  await expect(diagram).toContainText("结束");

  // Blurring out of the detail editor collapses the raw Mermaid source and saves the todo detail.
  await composer.click();
  await expect(diagram).toBeVisible();
  await expect(code.locator(".block__editable")).toHaveCount(0);
  await expect(sourceToggle).toHaveAttribute("aria-pressed", "false");

  // Re-open the source via the toggle button, update the diagram, and collapse again on blur.
  await sourceToggle.click();
  await expect(editable).toBeVisible();
  await expect(editable).toBeFocused();
  await page.keyboard.press("ControlOrMeta+a");
  await editable.pressSequentially("flowchart LR\n  开始 --> 完成");
  await expect(diagram).toContainText("完成", { timeout: 20000 });

  await composer.click();
  await expect(code.locator(".block__editable")).toHaveCount(0);
  await expect(diagram).toBeVisible();

  // Wait briefly for debounced/blur detail persistence, then reload and confirm source stays collapsed by default.
  await page.waitForTimeout(800);
  await page.reload();
  await todoRailTab(page).click();
  const reloadedRow = main.locator(".todo-row", { hasText: "梳理发布流程" }).first();
  await expect(reloadedRow).toBeVisible();
  await reloadedRow.hover();
  await reloadedRow.getByRole("button", { name: /展开备注 梳理发布流程/ }).click();

  const reloadedCode = reloadedRow.locator(".todo-row__editor .block--code").first();
  await expect(reloadedCode.locator(".mermaid svg")).toBeVisible({ timeout: 30000 });
  await expect(reloadedCode.locator(".mermaid svg")).toContainText("完成");
  await expect(reloadedCode.locator(".block__editable")).toHaveCount(0);

  expect(errors).toEqual([]);
});
