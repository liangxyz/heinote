import { test, expect, type Locator, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "Sidebar-multiselect-password-2026";

test.use({ colorScheme: "light", deviceScaleFactor: 2 });

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-uc69-multiselect-"));
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
});

test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-uc69-multiselect-/);
    await rm(target, { recursive: true, force: true });
  }
});

async function register(page: Page, handle: string) {
  const mobile = (page.viewportSize()?.width ?? 1280) < 560;
  await page.goto(server.url);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="displayName"]').fill(handle);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  if (mobile) {
    await expect(page.getByRole("button", { name: "All pages", exact: true })).toBeVisible();
  } else {
    const identity = page.getByRole("button", { name: "切换空间", exact: true });
    await expect(identity).toBeVisible();
    await expect(identity.locator(".space-switcher__user")).toHaveText(handle);
  }
}

async function createDocument(page: Page, title: string, spaceScope = "personal") {
  await page.getByRole("button", { name: "新建笔记", exact: true }).click();
  const titleInput = page.getByLabel("Page title", { exact: true });
  await expect(titleInput).toBeEmpty();
  await titleInput.fill(title);
  await expect.poll(async () => {
    const response = await page.request.get(`${server.url}/api/records/${encodeURIComponent(spaceScope)}/pages`);
    if (response.status() !== 200) return false;
    const rows = (await response.json()) as Array<{ value: { title_content?: Array<{ text: string }> } }>;
    return rows.some((row) => (row.value.title_content ?? []).map((run) => run.text).join("") === title);
  }).toBe(true);
}

function rowByTitle(page: Page, title: string): Locator {
  return page
    .getByRole("tree", { name: "Files", exact: true })
    .locator(".tree-row")
    .filter({ has: page.locator(".tree-row__label", { hasText: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }) })
    .first();
}

test("UC-70 desktop files tree: anchor sync, keyboard selection, batch trash/undo, archive, copy, tabs & context menu", async ({ page }) => {
  await register(page, "uc69_desktop");

  // Desktop toolbar keeps quiet: no persistent "选择" toggle button.
  await expect(page.getByRole("toolbar", { name: "Files", exact: true }).getByRole("button", { name: "选择", exact: true })).toHaveCount(0);

  await createDocument(page, "Parent");
  await rowByTitle(page, "Parent").hover();
  await page.getByRole("button", { name: "New page inside Parent", exact: true }).click();
  const childTitle = page.getByLabel("Page title", { exact: true });
  await expect(childTitle).toBeEmpty();
  await childTitle.fill("Child");
  await expect(rowByTitle(page, "Child")).toBeVisible();

  await createDocument(page, "Alpha");
  await createDocument(page, "Beta");
  await createDocument(page, "Gamma");
  await createDocument(page, "Delta");

  const tree = page.getByRole("tree", { name: "Files", exact: true });
  const selectionBar = page.getByRole("region", { name: "批量操作", exact: true });

  // 1. Anchor syncs with Cmd+K Quick Find -> Shift+Click selects from Alpha to Gamma without browser text selection.
  await page.keyboard.press("ControlOrMeta+k");
  const quickFindDialog = page.getByRole("dialog", { name: "Search pages", exact: true });
  await expect(quickFindDialog).toBeVisible();
  await quickFindDialog.getByLabel("Search pages", { exact: true }).fill("Alpha");
  await quickFindDialog.getByRole("option", { name: /Alpha/ }).first().click();
  await expect(page.getByRole("textbox", { name: "Page title", exact: true })).toHaveText("Alpha");

  await rowByTitle(page, "Gamma").locator(".tree-row__main").click({ modifiers: ["Shift"] });
  await expect(selectionBar).toContainText("已选 3 项");
  for (const name of ["Alpha", "Beta", "Gamma"]) {
    await expect(rowByTitle(page, name)).toHaveClass(/is-multi-selected/);
  }
  const alphaStyle = await rowByTitle(page, "Alpha").evaluate((el) => {
    const cs = getComputedStyle(el);
    return { boxShadow: cs.boxShadow, backgroundColor: cs.backgroundColor };
  });
  expect(alphaStyle.boxShadow).toBe("none");
  expect(alphaStyle.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
  const selectedText = await page.evaluate(() => window.getSelection()?.toString() ?? "");
  expect(selectedText).toBe("");

  // 2. Marquee syncs anchor -> Shift+Click Delta extends from marquee hit.
  await page.keyboard.press("Escape");
  await expect(selectionBar).toBeHidden();
  const alphaBox = (await rowByTitle(page, "Alpha").boundingBox())!;
  const betaBox = (await rowByTitle(page, "Beta").boundingBox())!;
  await page.mouse.move(alphaBox.x + alphaBox.width - 4, alphaBox.y + alphaBox.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(betaBox.x + betaBox.width - 4, betaBox.y + betaBox.height * 0.5, { steps: 6 });
  await page.mouse.up();
  await expect(selectionBar).toContainText("已选 2 项");
  await rowByTitle(page, "Delta").locator(".tree-row__main").click({ modifiers: ["Shift"] });
  await expect(selectionBar).toContainText("已选 4 项");

  // 3. Keyboard Shift+ArrowDown / Shift+ArrowUp & Cmd/Ctrl+A & editor safety.
  //    Also verify pressing Shift after clicking a row does not flash a title focus ring,
  //    while real keyboard navigation moves the ring onto the whole row.
  await rowByTitle(page, "Alpha").locator(".tree-row__main").click();
  await expect(selectionBar).toBeHidden();
  await page.keyboard.down("Shift");
  await page.keyboard.up("Shift");
  const afterShiftStyle = await rowByTitle(page, "Alpha").evaluate((el) => {
    const rowCs = getComputedStyle(el);
    const main = el.querySelector(".tree-row__main")!;
    const mainCs = getComputedStyle(main);
    return { rowOutline: rowCs.outlineStyle, mainOutline: mainCs.outlineStyle };
  });
  expect(afterShiftStyle.mainOutline).toBe("none");
  expect(afterShiftStyle.rowOutline).toBe("none");

  await page.keyboard.press("Shift+ArrowDown");
  const afterArrowStyle = await rowByTitle(page, "Beta").evaluate((el) => {
    const rowCs = getComputedStyle(el);
    const main = el.querySelector(".tree-row__main")!;
    const mainCs = getComputedStyle(main);
    return {
      activeIsMain: document.activeElement === main,
      rowOutline: rowCs.outlineStyle,
      mainOutline: mainCs.outlineStyle,
    };
  });
  expect(afterArrowStyle.activeIsMain).toBe(true);
  expect(afterArrowStyle.rowOutline).not.toBe("none");
  expect(afterArrowStyle.mainOutline).toBe("none");

  await page.keyboard.press("Shift+ArrowDown");
  await expect(selectionBar).toContainText("已选 3 项");
  await page.keyboard.press("Shift+ArrowUp");
  await expect(selectionBar).toContainText("已选 2 项");

  await page.keyboard.press("ControlOrMeta+a");
  await expect(selectionBar).toContainText("已选 6 项");

  // Inside editor body, Cmd+A / Delete must NOT delete selected sidebar pages.
  const editorBlock = page.locator(".block__editable").first();
  await editorBlock.click();
  await editorBlock.fill("Keep me");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await expect(rowByTitle(page, "Parent")).toBeVisible();
  await expect(rowByTitle(page, "Delta")).toBeVisible();

  // 4. Right-click unselected row clears multi-selection and opens single-page menu;
  //    right-click selected row opens batch menu.
  await rowByTitle(page, "Alpha").locator(".tree-row__main").click();
  await rowByTitle(page, "Beta").locator(".tree-row__main").click({ modifiers: ["Shift"] });
  await expect(selectionBar).toContainText("已选 2 项");

  await rowByTitle(page, "Delta").click({ button: "right" });
  await expect(page.locator('.menu[role="menu"][aria-label="页面操作"]')).toBeVisible();
  await expect(selectionBar).toBeHidden();
  await page.keyboard.press("Escape");

  await rowByTitle(page, "Alpha").locator(".tree-row__main").click();
  await rowByTitle(page, "Beta").locator(".tree-row__main").click({ modifiers: ["Shift"] });
  await rowByTitle(page, "Beta").click({ button: "right" });
  const batchMenu = page.locator('.menu[role="menu"][aria-label="批量操作"]');
  await expect(batchMenu).toBeVisible();

  // Batch favorite & Open in new tabs via batch menu.
  await batchMenu.getByRole("menuitem", { name: "全部加入收藏", exact: true }).click();
  await expect(page.locator(".toast")).toContainText("已收藏 2 个页面");

  await rowByTitle(page, "Alpha").locator(".tree-row__main").click();
  await rowByTitle(page, "Beta").locator(".tree-row__main").click({ modifiers: ["Shift"] });
  await selectionBar.getByRole("button", { name: "更多批量操作", exact: true }).click();
  await batchMenu.getByRole("menuitem", { name: "在新标签页打开", exact: true }).click();
  await expect(page.locator(".pane-tab").filter({ hasText: "Alpha" })).toHaveCount(1);
  await expect(page.locator(".pane-tab").filter({ hasText: "Beta" })).toHaveCount(1);

  // Batch Copy to… Parent
  await rowByTitle(page, "Gamma").locator(".tree-row__main").click();
  await rowByTitle(page, "Delta").locator(".tree-row__main").click({ modifiers: ["Shift"] });
  await selectionBar.getByRole("button", { name: "更多批量操作", exact: true }).click();
  await batchMenu.getByRole("menuitem", { name: "拷贝到…", exact: true }).click();
  const copyDialog = page.getByRole("dialog", { name: "拷贝到…", exact: true });
  await expect(copyDialog).toBeVisible();
  await copyDialog.getByRole("option", { name: "Parent", exact: true }).click();
  await expect(page.locator(".toast").last()).toContainText("已拷贝 2 个页面");

  const parentBranch = rowByTitle(page, "Parent").locator("xpath=ancestor::div[contains(@class,'tree-branch')][1]");
  await expect(parentBranch.locator(":scope > .tree-children > .tree-branch > .tree-row .tree-row__label")).toHaveText(["Child", "Gamma", "Delta"]);

  // 5. Batch Move to Trash with parent+child normalization + Toast Undo + restore parent restores child!
  await rowByTitle(page, "Parent").locator(".tree-row__main").click();
  await rowByTitle(page, "Alpha").locator(".tree-row__main").click({ modifiers: ["Shift"] });
  // Selection spans Parent, Child, Gamma, Delta, Alpha (5 rows, 2 outermost roots, 5 total pages).
  await expect(selectionBar).toContainText("已选 5 项");
  await page.keyboard.press("Delete");
  const trashToast = page.locator(".toast").filter({ hasText: "移入回收站" }).last();
  await expect(trashToast).toContainText("已将 2 个页面（共 5 个页面）移入回收站");
  await trashToast.getByRole("button", { name: "撤销", exact: true }).click();
  await expect(rowByTitle(page, "Parent")).toBeVisible();
  await expect(rowByTitle(page, "Alpha")).toBeVisible();

  // Delete via selection bar button and verify restoring Parent brings Child back too (not orphaned in trash).
  await rowByTitle(page, "Parent").locator(".tree-row__main").click();
  await rowByTitle(page, "Alpha").locator(".tree-row__main").click({ modifiers: ["Shift"] });
  await selectionBar.getByRole("button", { name: "移入回收站", exact: true }).click();
  await expect(rowByTitle(page, "Parent")).toHaveCount(0);

  await page.getByRole("tab", { name: "Trash", exact: true }).click();
  await page.locator(".trash__item").filter({ hasText: "Parent" }).first().hover();
  await page.getByRole("button", { name: "Restore Parent", exact: true }).click();
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  await expect(rowByTitle(page, "Parent")).toBeVisible();
  await expect(rowByTitle(page, "Child")).toBeVisible();

  // 6. Batch Archive ("归档") and Unarchive ("取消归档") inside "已归档" section.
  const rootRow = (title: string) => tree.locator(":scope > .tree-branch > .tree-row").filter({ hasText: title }).first();
  await rootRow("Beta").locator(".tree-row__main").click();
  await rootRow("Delta").locator(".tree-row__main").click({ modifiers: ["Shift"] });
  await selectionBar.getByRole("button", { name: "更多批量操作", exact: true }).click();
  await batchMenu.getByRole("menuitem", { name: "归档", exact: true }).click();
  await expect(rowByTitle(page, "Beta")).toHaveCount(0);

  const archivedGroup = page.locator(".sidebar__archived");
  await archivedGroup.getByRole("button", { name: /已归档/ }).click();
  const archivedBeta = archivedGroup.locator(".tree-row").filter({ hasText: "Beta" }).first();
  const archivedDelta = archivedGroup.locator(".tree-row").filter({ hasText: "Delta" }).first();
  await archivedBeta.locator(".tree-row__main").click();
  await archivedDelta.locator(".tree-row__main").click({ modifiers: ["Shift"] });
  await expect(selectionBar).toContainText("已选 3 项");
  await selectionBar.getByRole("button", { name: "取消归档", exact: true }).click();
  await expect(tree.locator(":scope > .tree-branch > .tree-row .tree-row__label")).toContainText(["Beta", "Gamma", "Delta"]);
});

test("UC-70 mixed permissions in KB + Trash view multi-select batch restore & permanent delete", async ({ page }) => {
  await register(page, "uc69_trash");

  const kbRes = await page.request.post(`${server.url}/api/knowledge-bases`, {
    data: { requestId: crypto.randomUUID(), name: "团队手册", description: "多选权限测试" },
  });
  expect(kbRes.status()).toBe(201);
  const kb = (await kbRes.json()) as { spaceId: string };

  await page.reload();
  await page.getByRole("button", { name: "切换空间", exact: true }).click();
  await page.getByRole("menuitem", { name: /团队手册/ }).click();
  await expect(rowByTitle(page, "团队手册")).toBeVisible();

  await createDocument(page, "KB One", kb.spaceId);
  await rowByTitle(page, "KB One").hover();
  await page.getByRole("button", { name: "New page inside KB One", exact: true }).click();
  const subInput = page.getByLabel("Page title", { exact: true });
  await expect(subInput).toBeEmpty();
  await subInput.fill("KB Sub");
  await expect(rowByTitle(page, "KB Sub")).toBeVisible();
  await createDocument(page, "KB Two", kb.spaceId);

  // Mixed permission selection: KB Home + KB One + KB Two.
  await rowByTitle(page, "团队手册").locator(".tree-row__main").click();
  await rowByTitle(page, "KB Two").locator(".tree-row__main").click({ modifiers: ["Shift"] });
  const selectionBar = page.getByRole("region", { name: "批量操作", exact: true });
  await expect(selectionBar).toBeVisible();
  await selectionBar.getByRole("button", { name: "移入回收站", exact: true }).click();
  await expect(page.locator(".toast").last()).toContainText("已将 2 个页面（共 3 个页面）移入回收站，已跳过 1 个不可删除项");
  await expect(rowByTitle(page, "团队手册")).toBeVisible();
  await expect(rowByTitle(page, "KB One")).toHaveCount(0);

  // Trash view multi-select batch restore.
  await page.getByRole("tab", { name: "Trash", exact: true }).click();
  const trashList = page.getByRole("listbox", { name: "Pages in the trash", exact: true });
  const trashOne = trashList.locator(".trash__item").filter({ hasText: "KB One" }).first();
  const trashTwo = trashList.locator(".trash__item").filter({ hasText: "KB Two" }).first();
  await trashOne.click();
  await trashTwo.click({ modifiers: ["Shift"] });
  const trashBar = page.getByRole("region", { name: "回收站批量操作", exact: true });
  await expect(trashBar).toContainText("已选 2 项");
  await trashBar.getByRole("button", { name: "恢复所选", exact: true }).click();
  await expect(page.locator(".toast").last()).toContainText("已恢复 2 项");

  // Move back to trash and batch permanent delete with exact root + descendant count confirmation.
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  await rowByTitle(page, "KB One").locator(".tree-row__main").click({ modifiers: ["ControlOrMeta"] });
  await rowByTitle(page, "KB Two").locator(".tree-row__main").click({ modifiers: ["ControlOrMeta"] });
  await selectionBar.getByRole("button", { name: "移入回收站", exact: true }).click();

  await page.getByRole("tab", { name: "Trash", exact: true }).click();
  await trashOne.click();
  await trashTwo.click({ modifiers: ["Shift"] });
  await trashBar.getByRole("button", { name: "永久删除所选", exact: true }).click();
  const confirmDialog = page.getByRole("dialog", { name: "批量永久删除", exact: true });
  await expect(confirmDialog).toContainText("选中的 2 个主页面及底下 1 个子页面（共 3 个页面）将被永久删除");
  await confirmDialog.getByRole("button", { name: "Delete permanently", exact: true }).click();
  await expect(trashList.locator(".trash__item")).toHaveCount(0);

  await page.reload();
  await page.getByRole("tab", { name: "Trash", exact: true }).click();
  await expect(page.getByRole("listbox", { name: "Pages in the trash", exact: true }).locator(".trash__item")).toHaveCount(0);
});

test("UC-70 mobile drawer select mode: batch trash in Files and batch restore/delete in Trash", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await register(page, "uc69_mobile");

  // Create two pages from mobile drawer.
  for (const title of ["Mob A", "Mob B"]) {
    await page.getByRole("button", { name: "All pages", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "Pages", exact: true });
    await expect(sheet).toBeVisible();
    await sheet.getByRole("button", { name: "新建", exact: true }).click();
    await page.getByRole("menuitem", { name: "页面", exact: true }).click();
    const titleInput = page.getByLabel("Page title", { exact: true });
    await expect(titleInput).toBeEmpty();
    await titleInput.fill(title);
    await titleInput.evaluate((el) => (el as HTMLElement).blur());
    await expect.poll(async () => {
      const response = await page.request.get(`${server.url}/api/records/personal/pages`);
      if (response.status() !== 200) return false;
      const rows = (await response.json()) as Array<{ value: { title_content?: Array<{ text: string }> } }>;
      return rows.some((row) => (row.value.title_content ?? []).map((run) => run.text).join("") === title);
    }).toBe(true);
  }

  await page.getByRole("button", { name: "All pages", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "Pages", exact: true });
  await sheet.getByRole("button", { name: "选择", exact: true }).click();
  await expect(sheet.locator(".tree-row__check").first()).toBeVisible();

  await sheet.locator(".tree-row").filter({ hasText: "Mob A" }).first().click();
  await sheet.locator(".tree-row").filter({ hasText: "Mob B" }).first().click();
  const selectionBar = sheet.getByRole("region", { name: "批量操作", exact: true });
  await expect(selectionBar).toContainText("已选 2 项");
  await selectionBar.getByRole("button", { name: "移入回收站", exact: true }).click();
  await expect(sheet.locator(".tree-row").filter({ hasText: "Mob A" })).toHaveCount(0);

  // Switch to Trash tab in mobile drawer and batch restore.
  await sheet.getByRole("tab", { name: "Trash", exact: true }).click();
  await sheet.getByRole("button", { name: "选择", exact: true }).click();
  const trashBar = sheet.getByRole("region", { name: "回收站批量操作", exact: true });
  await trashBar.getByRole("button", { name: "全选", exact: true }).click();
  await expect(trashBar).toContainText("已选 2 项");
  await trashBar.getByRole("button", { name: "恢复所选", exact: true }).click();
  await expect(page.locator(".toast").last()).toContainText("已恢复 2 项");
});
