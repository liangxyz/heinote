import { test, expect, type Locator, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "Context-menu-password-2026";

test.use({ colorScheme: "light", deviceScaleFactor: 2 });

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-context-menus-"));
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
});

test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-context-menus-/);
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
  await expect(page.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();
}

async function createDoc(page: Page, title: string, markdown = "") {
  await page.getByRole("button", { name: "新建笔记", exact: true }).first().click();
  const titleInput = page.getByRole("main").getByLabel("Page title", { exact: true });
  await expect(titleInput).toBeEmpty();
  await titleInput.fill(title);
  if (markdown) {
    const editor = page.getByRole("main").getByRole("textbox", { name: "Text", exact: true }).and(page.locator("[contenteditable='true']")).first();
    await editor.click();
    await editor.fill(markdown);
  }
  await expect(
    page.getByRole("tree", { name: "Files", exact: true }).getByRole("button", { name: title, exact: true }),
  ).toBeVisible();
}

async function menuLabels(menu: Locator): Promise<string[]> {
  return menu.locator('[role="menuitem"] .menu__label').evaluateAll((els) =>
    els.map((el) => (el.textContent ?? "").trim()),
  );
}

async function assertCleanDividers(menu: Locator) {
  const layout = await menu.evaluate((root) => {
    const kids = Array.from(root.children).filter(
      (el) => el.matches('[role="menuitem"], [role="separator"], .font-row, .menu__section-title, .batch-menu__header'),
    );
    const hasConsecutiveDividers = kids.some(
      (el, idx) => el.getAttribute("role") === "separator" && kids[idx + 1]?.getAttribute("role") === "separator",
    );
    const endsWithDivider = kids[kids.length - 1]?.getAttribute("role") === "separator";
    const startsWithDivider = kids[0]?.getAttribute("role") === "separator";
    return { hasConsecutiveDividers, endsWithDivider, startsWithDivider };
  });
  expect(layout).toEqual({ hasConsecutiveDividers: false, endsWithDivider: false, startsWithDivider: false });
}

test("all context menus and adjacent action menus share unified Chinese terminology and ordering", async ({ page }) => {
  await register(page, "menu_owner");
  await createDoc(page, "Note A", "第一段正文用于测试块菜单");
  await createDoc(page, "Note B", "第二页正文");
  await createDoc(page, "Folder Target", "目标目录正文");

  const tree = page.getByRole("tree", { name: "Files", exact: true });
  const rowBtn = (title: string) => tree.getByRole("button", { name: title, exact: true });
  const rowItem = (title: string) =>
    tree.locator(".tree-row").filter({ has: page.locator(".tree-row__label", { hasText: new RegExp(`^${title}$`) }) }).first();

  // 1. Sidebar single-page right-click menu: order, Chinese terminology & new "移动到…"
  await rowBtn("Note A").click({ button: "right" });
  const rowMenu = page.locator('.menu[role="menu"][aria-label="页面操作"]');
  await expect(rowMenu).toBeVisible();
  await expect(rowMenu.locator("..")).toHaveCSS("opacity", "1");
  expect(await menuLabels(rowMenu)).toEqual([
    "在新标签页打开",
    "在右侧分屏打开",
    "重命名",
    "加入收藏",
    "分享…",
    "复制链接",
    "创建副本",
    "移动到…",
    "拷贝到…",
    "转为数据库",
    "归档",
    "移入回收站",
  ]);
  await assertCleanDividers(rowMenu);
  await page.screenshot({ path: "test-results/context-menu-sidebar.png" });

  // Verify single-page "移动到…" actually moves Note A under Folder Target and persists
  await rowMenu.getByRole("menuitem", { name: "移动到…", exact: true }).click();
  const moveDialog = page.getByRole("dialog", { name: "移动到…", exact: true });
  await expect(moveDialog).toBeVisible();
  await moveDialog.getByRole("option", { name: /Folder Target/ }).click();
  await expect(tree.getByRole("button", { name: "Collapse Folder Target", exact: true })).toBeVisible();
  await expect.poll(async () => rowItem("Note A").evaluate((el) => getComputedStyle(el).getPropertyValue("--depth").trim())).toBe("1");

  // 2. Sidebar batch multi-select right-click menu
  const mod = process.platform === "darwin" ? "Meta" : "Control";
  await rowBtn("Note B").click({ modifiers: [mod] });
  await rowBtn("Folder Target").click({ modifiers: [mod] });
  await rowItem("Note B").click({ button: "right" });
  const batchMenu = page.locator('.menu[role="menu"][aria-label="批量操作"]');
  await expect(batchMenu).toBeVisible();
  expect(await menuLabels(batchMenu)).toEqual([
    "在新标签页打开",
    "全部加入收藏",
    "创建副本",
    "移动到…",
    "拷贝到…",
    "转为数据库",
    "归档",
    "移入回收站",
  ]);
  await assertCleanDividers(batchMenu);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "取消多选", exact: true }).click();

  // 3. Sidebar Sort menu
  const filesToolbar = page.getByRole("toolbar", { name: "Files", exact: true });
  await filesToolbar.hover();
  await filesToolbar.getByRole("button", { name: "Change sort order", exact: true }).click();
  const sortMenu = page.locator('.menu[role="menu"][aria-label="排序"]');
  await expect(sortMenu).toBeVisible();
  expect(await menuLabels(sortMenu)).toEqual([
    "手动排序",
    "名称（A 到 Z）",
    "名称（Z 到 A）",
    "修改时间（新到旧）",
    "修改时间（旧到新）",
    "创建时间（新到旧）",
    "创建时间（旧到新）",
  ]);
  await page.keyboard.press("Escape");

  // 4. TabBar right-click menu ("关闭页签" first in close group)
  await rowBtn("Note B").click();
  await rowBtn("Folder Target").click({ button: "middle" });
  const tab = page.locator(".pane-tab").filter({ hasText: "Note B" }).first();
  await expect(tab).toBeVisible();
  await tab.click({ button: "right" });
  const tabMenu = page.locator('.menu[role="menu"][aria-label="标签页操作"]');
  await expect(tabMenu).toBeVisible();
  expect(await menuLabels(tabMenu)).toEqual([
    "钉住页签",
    "在右侧分屏打开",
    "关闭页签",
    "关闭其他页签",
    "关闭右侧页签",
  ]);
  await assertCleanDividers(tabMenu);
  await page.keyboard.press("Escape");

  // 5. TopBar PageActions ··· menu
  await rowBtn("Note B").click();
  await page.getByRole("button", { name: "More page actions", exact: true }).click();
  const pageActionsMenu = page.locator('.menu[role="menu"][aria-label="页面操作"].menu--page');
  await expect(pageActionsMenu).toBeVisible();
  await expect(pageActionsMenu.locator("..")).toHaveCSS("opacity", "1");
  expect(await pageActionsMenu.locator(".font-row__label").allInnerTexts()).toEqual(["默认", "衬线", "等宽"]);
  expect(await menuLabels(pageActionsMenu)).toEqual([
    "全宽显示",
    "全屏视图",
    "正文引用标记",
    "页内查找",
    "复制链接",
    "页面历史",
    "生成分享图…",
    "导出…",
    "创建副本",
    "移动到…",
    "拷贝到…",
    "转为数据库",
    "撤销",
    "重做",
    "归档",
    "移入回收站",
  ]);
  await assertCleanDividers(pageActionsMenu);
  await page.screenshot({ path: "test-results/context-menu-page-actions.png" });
  await page.keyboard.press("Escape");

  // 6. BlockMenu + 颜色 / 转换为 submenus ("删除" moved to bottom)
  const blockRow = page.locator(".block[data-block-id]").first();
  await blockRow.hover();
  await blockRow.locator(".block__handle").click();
  const blockMenu = page.locator('.menu[role="menu"][aria-label="段落操作"]');
  await expect(blockMenu).toBeVisible();
  await expect(blockMenu.locator("..")).toHaveCSS("opacity", "1");
  expect(await menuLabels(blockMenu)).toEqual([
    "转换为",
    "颜色",
    "创建副本",
    "移动到…",
    "组合为块",
    "复制块链接",
    "在聊天室讨论",
    "删除",
  ]);
  await assertCleanDividers(blockMenu);
  await page.screenshot({ path: "test-results/context-menu-block.png" });

  await blockMenu.getByRole("menuitem", { name: "颜色", exact: true }).click();
  const colorMenu = page.locator('.menu[role="menu"][aria-label="颜色"]');
  await expect(colorMenu).toBeVisible();
  await expect(colorMenu.getByRole("menuitem", { name: "红色", exact: true })).toBeVisible();
  await expect(colorMenu.getByRole("menuitem", { name: "蓝色背景", exact: true })).toBeVisible();
  await blockMenu.getByRole("menuitem", { name: "转换为", exact: true }).click();
  const turnMenu = page.locator('.menu[role="menu"][aria-label="转换为"]');
  await expect(turnMenu.getByRole("menuitem", { name: /标题 1/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  // 7. SimpleTable row, column & cells context menus
  await createDoc(page, "Table Doc");
  const editor = page.locator('.block__editable[contenteditable="true"]:visible').first();
  await editor.click();
  await editor.pressSequentially("/table");
  await page.getByRole("option", { name: "Table", exact: true }).click();
  const stbl = page.locator(".stbl").first();
  await expect(stbl).toBeVisible();

  await stbl.locator("td[data-row-index='0'][data-column-index='0']").hover();
  await page.getByRole("button", { name: "Row 1 options", exact: true }).click();
  const stblRowMenu = page.locator('.menu[role="menu"][aria-label="行操作"]');
  await expect(stblRowMenu).toBeVisible();
  expect(await menuLabels(stblRowMenu)).toEqual([
    "标题行",
    "在上方插入行",
    "在下方插入行",
    "创建副本",
    "清空内容",
    "删除行",
  ]);
  await assertCleanDividers(stblRowMenu);
  await page.keyboard.press("Escape");

  await stbl.locator("td[data-row-index='0'][data-column-index='0']").hover();
  await page.getByRole("button", { name: "Column 1 options", exact: true }).click();
  const stblColMenu = page.locator('.menu[role="menu"][aria-label="列操作"]');
  await expect(stblColMenu).toBeVisible();
  expect(await menuLabels(stblColMenu)).toEqual([
    "标题列",
    "在左侧插入列",
    "在右侧插入列",
    "创建副本",
    "自动适配列宽",
    "清空内容",
    "删除列",
  ]);
  await assertCleanDividers(stblColMenu);
  await page.keyboard.press("Escape");

  const c0 = await stbl.locator("td[data-row-index='0'][data-column-index='0']").boundingBox();
  const c1 = await stbl.locator("td[data-row-index='0'][data-column-index='1']").boundingBox();
  await page.mouse.move(c0!.x + c0!.width / 2, c0!.y + c0!.height / 2);
  await page.mouse.down();
  await page.mouse.move(c1!.x + c1!.width / 2, c1!.y + c1!.height / 2, { steps: 4 });
  await page.mouse.up();
  await page.mouse.click(c0!.x + c0!.width / 2, c0!.y + c0!.height / 2, { button: "right" });
  const cellMenu = page.locator('.menu[role="menu"][aria-label="单元格操作"]');
  await expect(cellMenu).toBeVisible();
  expect(await menuLabels(cellMenu)).toEqual([
    "合并 2×1 单元格",
    "拆分单元格",
    "清空内容",
  ]);
  await page.keyboard.press("Escape");

  // 8. Database row right-click menu, multi-view tab context menu ("删除视图" last) & PropertyMenu ("删除属性" last)
  await page.getByRole("button", { name: "更多新建类型", exact: true }).first().click();
  await page.locator('.menu[role="menu"][aria-label="新建"]').getByRole("menuitem", { name: "数据库", exact: true }).click();
  await expect(page.locator(".dbv--page")).toBeVisible();

  await page.locator(".db__add-row").click();
  await page.keyboard.press("Escape");
  const dbRow = page.locator("tr[data-page-id]").first();
  await expect(dbRow).toBeVisible();
  const dbRowNameCell = dbRow.locator("td.db__name .db__row-name").first();
  await expect(dbRowNameCell).toBeVisible();
  await dbRowNameCell.click({ button: "right" });
  const dbRowMenu = page.locator('.menu[role="menu"][aria-label="行操作"]');
  await expect(dbRowMenu).toBeVisible();
  expect(await menuLabels(dbRowMenu)).toEqual(["打开", "移入回收站"]);
  await page.keyboard.press("Escape");

  // Add second view so view tab right-click shows "删除视图" isolated at bottom
  await page.getByRole("button", { name: "View and database settings", exact: true }).click();
  const viewMenuSingle = page.locator('.menu[role="menu"][aria-label="视图设置"]');
  await viewMenuSingle.getByRole("menuitem", { name: "新建视图", exact: true }).click();
  await page.locator('.menu[role="menu"][aria-label="新建视图"]').getByRole("menuitem", { name: "看板", exact: true }).click();
  await page.getByRole("tab", { name: "Table" }).click({ button: "right" });
  const viewMenuMulti = page.locator('.menu[role="menu"][aria-label="视图设置"]');
  await expect(viewMenuMulti).toBeVisible();
  expect(await menuLabels(viewMenuMulti)).toEqual([
    "表格",
    "看板",
    "列表",
    "画廊",
    "日历",
    "精简表格",
    "普通表格",
    "列表",
    "普通页面",
    "复制视图",
    "删除视图",
  ]);
  await assertCleanDividers(viewMenuMulti);
  await page.keyboard.press("Escape");

  // Switch back to Table view, add a Select column, and verify PropertyMenu Chinese labels + "删除属性" at bottom
  await page.getByRole("tab", { name: "Table" }).click();
  await page.getByRole("button", { name: "Add property", exact: true }).click();
  const propTypeMenu = page.locator('.menu[role="menu"][aria-label="属性类型"]');
  await propTypeMenu.getByRole("menuitem", { name: "单选", exact: true }).click();
  const propMenu = page.locator('.menu[role="menu"][aria-label="属性操作"]');
  await expect(propMenu).toBeVisible();
  expect(await menuLabels(propMenu)).toEqual([
    "编辑属性",
    "更改类型",
    "升序排列",
    "降序排列",
    "在左侧插入列",
    "在右侧插入列",
    "复制属性",
    "删除属性",
  ]);
  await assertCleanDividers(propMenu);
  await propMenu.getByRole("menuitem", { name: /更改类型/ }).click();
  await expect(page.locator('.menu[role="menu"][aria-label="更改类型"]').getByRole("menuitem", { name: "复选框", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  // Also check Name column header exposes "文本换行" in Chinese
  await page.locator("th[data-column='name'] button.db__th").click();
  await expect(propMenu).toBeVisible();
  expect(await menuLabels(propMenu)).toEqual(["升序排列", "降序排列", "文本换行", "在右侧插入列"]);
  await page.keyboard.press("Escape");

  // 9. Mobile 390x844 BottomSheet PageActions menu check + zero overflow
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "More page actions", exact: true }).click();
  const mobileSheet = page.locator(".bottom-sheet.pop--sheet.is-shown");
  await expect(mobileSheet).toBeVisible();
  await expect(mobileSheet).toHaveCSS("opacity", "1");
  await expect(mobileSheet).toHaveCSS("transform", "none");
  const mobileMenu = mobileSheet.locator('.menu[role="menu"][aria-label="页面操作"]');
  await expect(mobileMenu.getByRole("menuitem", { name: "分享…", exact: true })).toBeVisible();
  await assertCleanDividers(mobileMenu);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: "test-results/context-menu-mobile-actions.png" });
});
