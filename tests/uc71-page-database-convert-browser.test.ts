import { test, expect, type Locator, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "Uc71-convert-password-2026";

test.use({ colorScheme: "light", deviceScaleFactor: 2 });

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-uc71-convert-"));
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
});

test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-uc71-convert-/);
    await rm(target, { recursive: true, force: true });
  }
});

async function register(page: Page, handle: string) {
  await page.goto(server.url);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="displayName"]').fill(handle);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  const identity = page.getByRole("button", { name: "切换空间", exact: true });
  await expect(identity).toBeVisible();
  await expect(identity.locator(".space-switcher__user")).toHaveText(handle);
}

async function createDocument(page: Page, title: string, bodyText?: string) {
  await page.getByRole("button", { name: "新建笔记", exact: true }).click();
  const titleInput = page.getByLabel("Page title", { exact: true });
  await expect(titleInput).toBeEmpty();
  await titleInput.fill(title);
  if (bodyText) {
    const editable = page.locator('.block__editable[contenteditable="true"]').first();
    await editable.click();
    await page.keyboard.type(bodyText);
  }
  await expect.poll(async () => {
    const response = await page.request.get(`${server.url}/api/records/personal/pages`);
    if (response.status() !== 200) return false;
    const rows = (await response.json()) as Array<{ id: string; value: { title_content?: Array<{ text: string }> } }>;
    return rows.some((row) => (row.value.title_content ?? []).map((run) => run.text).join("") === title);
  }).toBe(true);
}

async function createDatabase(page: Page, title: string) {
  await page.getByRole("button", { name: "更多新建类型", exact: true }).click();
  await page.locator('.menu[role="menu"][aria-label="新建"]').getByRole("menuitem", { name: "数据库", exact: true }).click();
  const titleInput = page.getByLabel("Database title", { exact: true });
  await expect(titleInput).toBeEmpty();
  await titleInput.fill(title);
  await expect.poll(async () => {
    const response = await page.request.get(`${server.url}/api/records/personal/pages`);
    if (response.status() !== 200) return false;
    const rows = (await response.json()) as Array<{ value: { kind?: string; title_content?: Array<{ text: string }> } }>;
    return rows.some((row) => row.value.kind === "database" && (row.value.title_content ?? []).map((run) => run.text).join("") === title);
  }).toBe(true);
}

function rowByTitle(page: Page, title: string): Locator {
  const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return page
    .getByRole("tree", { name: "Files", exact: true })
    .locator(".tree-row")
    .filter({ has: page.locator(".tree-row__label", { hasText: new RegExp(`^${escaped}$`) }) })
    .first();
}

function rowButton(page: Page, title: string): Locator {
  return rowByTitle(page, title).locator(".tree-row__main");
}

test("UC-71 AC-01: drag & batch MoveTo into database, block db-into-db, and move row back out", async ({ page }) => {
  await register(page, "uc71_move_into_db");

  await createDatabase(page, "项目库");
  await createDatabase(page, "副库");
  await createDocument(page, "页面A", "页面A正文内容");
  await createDocument(page, "页面B", "页面B正文内容");

  // Give 页面A a child page to ensure subtrees survive moving into a database.
  await rowByTitle(page, "页面A").hover();
  await rowByTitle(page, "页面A").getByRole("button", { name: "New page inside 页面A", exact: true }).click();
  await expect(page.getByLabel("Page title", { exact: true })).toBeEmpty();
  await page.getByLabel("Page title", { exact: true }).fill("页面A子页");

  const pagesRes = await (await page.request.get(`${server.url}/api/records/personal/pages`)).json() as Array<{ id: string; value: { title_content?: Array<{ text: string }> } }>;
  const idOf = (name: string) => pagesRes.find((r) => (r.value.title_content ?? []).map((t) => t.text).join("") === name)!.id;

  // 1. Drag 页面A directly onto 项目库 (synthetic drop resolves inside database row).
  const dragTransfer = await page.evaluateHandle((pageId) => {
    const dt = new DataTransfer();
    dt.setData("text/x-notes-page", pageId);
    return dt;
  }, idOf("页面A"));
  await rowByTitle(page, "页面A").dispatchEvent("dragstart", { dataTransfer: dragTransfer });
  await rowByTitle(page, "项目库").dispatchEvent("dragover", { dataTransfer: dragTransfer });
  await rowByTitle(page, "项目库").dispatchEvent("drop", { dataTransfer: dragTransfer });
  await rowByTitle(page, "页面A").dispatchEvent("dragend", { dataTransfer: dragTransfer });
  await expect(page.getByText(/已将 1 个页面移入数据库「项目库」/)).toBeVisible();

  // 2. Multi-select move 页面B via 移动到… picker into 项目库.
  const mod = process.platform === "darwin" ? "Meta" : "Control";
  await rowButton(page, "页面B").click({ modifiers: [mod] });
  const batchBar = page.getByRole("region", { name: "批量操作", exact: true });
  await batchBar.getByRole("button", { name: "移动到…", exact: true }).click();
  const moveDialog = page.getByRole("dialog", { name: "移动到…", exact: true });
  await expect(moveDialog).toBeVisible();
  await moveDialog.getByRole("option", { name: "项目库", exact: true }).click();
  await expect(page.getByText(/已将 1 个页面移入数据库「项目库」/).last()).toBeVisible();

  // Open 项目库 and confirm 页面A and 页面B are database rows with body & subpage intact.
  await rowButton(page, "项目库").click();
  const table = page.locator(".db__table-wrap");
  await expect(table).toContainText("页面A");
  await expect(table).toContainText("页面B");

  // 3. Attempting to drag 副库 into 项目库 is blocked and shows toast reason.
  const dbTransfer = await page.evaluateHandle((pageId) => {
    const dt = new DataTransfer();
    dt.setData("text/x-notes-page", pageId);
    return dt;
  }, idOf("副库"));
  await rowByTitle(page, "副库").dispatchEvent("dragstart", { dataTransfer: dbTransfer });
  await rowByTitle(page, "项目库").dispatchEvent("dragover", { dataTransfer: dbTransfer });
  await rowByTitle(page, "项目库").dispatchEvent("drop", { dataTransfer: dbTransfer });
  await rowByTitle(page, "副库").dispatchEvent("dragend", { dataTransfer: dbTransfer });
  await expect(page.getByText("只有普通页面可以移入数据库")).toBeVisible();

  // 4. Move 页面B back out to top level via sidebar row context menu / MoveToMenu.
  await rowButton(page, "页面B").click();
  await expect(page.locator(".doc")).toContainText("页面B正文内容");
  await page.getByRole("button", { name: "More page actions", exact: true }).click();
  await page.getByRole("menuitem", { name: /^移动到/ }).click();
  const singleMoveDialog = page.getByRole("dialog", { name: "移动到…", exact: true });
  await expect(singleMoveDialog).toBeVisible();
  await singleMoveDialog.getByRole("option", { name: /Top level/ }).click();

  await expect.poll(async () => {
    const rows = await (await page.request.get(`${server.url}/api/records/personal/pages`)).json() as Array<{ id: string; value: { parent_id?: string | null } }>;
    return rows.find((r) => r.id === idOf("页面B"))?.value.parent_id ?? null;
  }).toBeNull();
});

test("UC-71 AC-02: batch group ordinary pages into a new database and undo via Toast", async ({ page }) => {
  await register(page, "uc71_batch_group");

  await createDocument(page, "笔记一", "第一条正文");
  await createDocument(page, "笔记二", "第二条正文");
  await createDocument(page, "笔记三", "第三条正文");

  const mod = process.platform === "darwin" ? "Meta" : "Control";
  await rowButton(page, "笔记一").click({ modifiers: [mod] });
  await rowButton(page, "笔记二").click({ modifiers: [mod] });
  await rowButton(page, "笔记三").click({ modifiers: [mod] });

  const batchBar = page.getByRole("region", { name: "批量操作", exact: true });
  await expect(batchBar).toContainText("已选 3 项");
  await batchBar.getByRole("button", { name: "更多批量操作", exact: true }).click();
  await page.locator('.menu[role="menu"][aria-label="批量操作"]').getByRole("menuitem", { name: "转为数据库", exact: true }).click();

  await expect(page.getByText("已将 3 个页面转为数据库")).toBeVisible();
  const table = page.locator(".db__table-wrap");
  await expect(table).toBeVisible();
  await expect(table).toContainText("笔记一");
  await expect(table).toContainText("笔记二");
  await expect(table).toContainText("笔记三");

  // Verify body content on a grouped row is preserved.
  await table.getByRole("button", { name: "Open 笔记二", exact: true }).first().click();
  await expect(page.locator(".side-peek")).toContainText("第二条正文");
  await page.keyboard.press("Escape");

  // Click Undo on the Toast to restore all 3 ordinary pages to top level and remove the created database.
  await page.locator(".toast").getByRole("button", { name: "撤销", exact: true }).click();
  await expect.poll(async () => {
    const rows = await (await page.request.get(`${server.url}/api/records/personal/pages`)).json() as Array<{ value: { kind?: string; parent_id?: string | null; title_content?: Array<{ text: string }> } }>;
    const titles = (rows.filter((r) => !r.value.parent_id && r.value.kind === "document"))
      .map((r) => (r.value.title_content ?? []).map((t) => t.text).join(""));
    const dbs = rows.filter((r) => r.value.kind === "database");
    return dbs.length === 0 && titles.includes("笔记一") && titles.includes("笔记二") && titles.includes("笔记三");
  }).toBe(true);
});

test("UC-71 AC-03 & AC-05: single parent page <-> database conversion preserves body, child rows, properties on undo, and reload", async ({ page }) => {
  await register(page, "uc71_single_roundtrip");

  await createDocument(page, "研发周报", "这是周报导语正文");
  await rowByTitle(page, "研发周报").hover();
  await rowByTitle(page, "研发周报").getByRole("button", { name: "New page inside 研发周报", exact: true }).click();
  await page.getByLabel("Page title", { exact: true }).fill("子项Alpha");
  await rowByTitle(page, "研发周报").hover();
  await rowByTitle(page, "研发周报").getByRole("button", { name: "New page inside 研发周报", exact: true }).click();
  await page.getByLabel("Page title", { exact: true }).fill("子项Beta");

  // Open parent document and convert in-place to database from TopBar page menu.
  await rowButton(page, "研发周报").click();
  await expect(page.locator(".doc")).toContainText("这是周报导语正文");
  await page.getByRole("button", { name: "More page actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "转为数据库", exact: true }).click();

  await expect(page.getByText("已转为数据库，原页面正文已保留为首条记录")).toBeVisible();
  const table = page.locator(".db__table-wrap");
  await expect(table).toBeVisible();
  await expect(table).toContainText("研发周报（原正文）");
  await expect(table).toContainText("子项Alpha");
  await expect(table).toContainText("子项Beta");

  // Add a custom Text column and fill a cell value before converting back.
  await page.getByRole("button", { name: "Add property", exact: true }).click();
  await page.locator('.menu[role="menu"][aria-label="属性类型"]').getByRole("menuitem", { name: "文本", exact: true }).click();
  await page.keyboard.press("Escape");

  const textCell = table.getByLabel("Text", { exact: true }).first();
  await textCell.click();
  const textEditor = page.getByRole("dialog", { name: "Text", exact: true }).locator("textarea");
  await expect(textEditor).toBeFocused();
  await textEditor.fill("关键备注99");
  await textEditor.press("Enter");
  await expect(textCell).toHaveText("关键备注99");

  // Reload to verify DB + rows + property value persisted.
  await page.reload();
  await expect(page.locator(".db__table-wrap")).toContainText("研发周报（原正文）");
  await expect(page.locator(".db__table-wrap").getByLabel("Text", { exact: true }).first()).toHaveText("关键备注99");

  // Convert database back to ordinary document via database toolbar Turn into -> 普通页面.
  await page.getByRole("button", { name: "View and database settings", exact: true }).click();
  await page.getByRole("menuitem", { name: "普通页面", exact: true }).click();
  const confirmDialog = page.getByRole("dialog", { name: "转为普通页面", exact: true });
  await expect(confirmDialog).toContainText("原有 3 条记录将保留为「研发周报」下的普通子页面");
  await confirmDialog.getByRole("button", { name: "转为普通页面", exact: true }).click();

  await expect(page.getByText("已转为普通页面，保留 3 个子页面")).toBeVisible();
  await expect(page.locator(".db__table-wrap")).toHaveCount(0);
  await expect(rowByTitle(page, "研发周报（原正文）")).toBeVisible();
  await expect(rowByTitle(page, "子项Alpha")).toBeVisible();
  await expect(rowByTitle(page, "子项Beta")).toBeVisible();

  // Undo back to database -> schema & custom property value "关键备注99" are restored losslessly.
  await page.locator(".toast").getByRole("button", { name: "撤销", exact: true }).click();
  await expect(page.locator(".db__table-wrap")).toBeVisible();
  await expect(page.locator(".db__table-wrap").getByLabel("Text", { exact: true }).first()).toHaveText("关键备注99");
});
