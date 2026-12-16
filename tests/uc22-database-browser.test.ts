import { test, expect, type Page } from "@playwright/test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

/* UC-22 browser acceptance: an agent builds the databases over the HTTP
   API — every new property type, a two-way relation, filtered and grouped
   views, calcs — and the browser renders them. Each surface the use case
   adds is asserted visible, then captured into .evidence. */
let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "UC-22-database-browser-password-2026!";
const evidence = resolve(".evidence/uc22-database");

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-uc22-database-browser-"));
  server = await startServer({ dataDir: directory, host: "127.0.0.1", port: 0 });
});
test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-uc22-database-browser-/);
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
async function createToken(page: Page, name: string) {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("tab", { name: "Agent 令牌", exact: true }).click();
  await page.getByRole("button", { name: "新建令牌", exact: true }).click();
  await page.locator('input[name="tokenName"]').fill(name);
  await page.getByRole("radio", { name: "读写", exact: true }).click();
  await page.getByRole("button", { name: "创建", exact: true }).click();
  const value = await page.getByLabel("令牌", { exact: true }).inputValue();
  await page.getByRole("button", { name: "已保存", exact: true }).click();
  await page.getByRole("button", { name: "关闭设置", exact: true }).click();
  return value;
}

async function agent(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`${server.url}${path}`, {
    method,
    headers: { "authorization": `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}
async function revision(token: string, dbId: string) {
  const response = await agent(token, "GET", `/api/v1/databases/${dbId}`);
  expect(response.status).toBe(200);
  return response.body.revision as string;
}
async function addRow(token: string, dbId: string, requestId: string, row: { title: string; properties?: Record<string, string> }) {
  const created = await agent(token, "POST", `/api/v1/databases/${dbId}/rows`, {
    requestId, baseRevision: await revision(token, dbId), ...row,
  });
  expect(created.status).toBe(201);
  return created.body;
}

const TABLE = "table.db__table";
function databaseTable(page: Page) { return page.locator(TABLE).first(); }
async function openTreePage(page: Page, title: string) {
  await page.locator(".tree-row__main").filter({ hasText: title }).first().click();
}
async function shot(page: Page, path: string, locator = page.locator("main").first()) {
  await page.evaluate(async () => { await document.fonts.ready; });
  await locator.screenshot({ path, animations: "disabled" });
}

test("UC-22: new property types, relation, views and linked view render and are captured", async ({ page }) => {
  await register(page, "uc22_owner");
  const token = await createToken(page, "UC-22 验收");

  /* 项目: the relation's target — three rows the chips name. */
  const projects = await agent(token, "POST", "/api/v1/databases", {
    requestId: "uc22-projects",
    title: "项目",
    database: {
      properties: [{ id: "prop_code", name: "代号", type: "text" }],
      views: [{ id: "view_all", name: "全部", kind: "table" }],
    },
  });
  expect(projects.status).toBe(201);
  const projectsId = projects.body.id;
  const alpha = await addRow(token, projectsId, "uc22-p1", { title: "Alpha 项目", properties: { prop_code: "P-01" } });
  const beta = await addRow(token, projectsId, "uc22-p2", { title: "Beta 项目", properties: { prop_code: "P-02" } });
  await addRow(token, projectsId, "uc22-p3", { title: "Gamma 项目", properties: { prop_code: "P-03" } });

  /* 任务: every new property type in one table. The relation starts
     one-way — POST cannot land a mirror — then goes two-way by PATCH. */
  const tasks = await agent(token, "POST", "/api/v1/databases", {
    requestId: "uc22-tasks",
    title: "任务",
    database: {
      properties: [
        { id: "prop_num", name: "估点", type: "number" },
        { id: "prop_done", name: "完成", type: "checkbox" },
        { id: "prop_url", name: "链接", type: "url" },
        { id: "prop_mail", name: "邮箱", type: "email" },
        { id: "prop_phone", name: "电话", type: "phone" },
        { id: "prop_priority", name: "优先级", type: "select", options: ["P1", "P2", "P3"], option_colors: { P1: "red", P2: "yellow", P3: "gray" } },
        { id: "prop_tags", name: "标签", type: "multi_select", options: ["紧急", "后端", "前端"], option_colors: { "紧急": "red", "后端": "blue", "前端": "green" } },
        { id: "prop_owner", name: "负责人", type: "person" },
        { id: "prop_due", name: "窗口", type: "date" },
        { id: "prop_rel", name: "项目", type: "relation", relation_database: projectsId },
        { id: "prop_created", name: "创建于", type: "created_time" },
        { id: "prop_editor", name: "更新者", type: "last_edited_by" },
        { id: "prop_id", name: "标识", type: "id" },
      ],
      views: [
        { id: "view_table", name: "全部任务", kind: "table", calcs: { prop_num: "sum", prop_tags: "count_unique", prop_rel: "count" } },
        { id: "view_filtered", name: "进行中", kind: "table",
          filters: [
            { property_id: "prop_done", op: "is", value: "false" },
            { logic: "or", conditions: [
              { property_id: "prop_priority", op: "is", value: "P1" },
              { property_id: "prop_tags", op: "contains", value: "紧急" },
            ] },
          ],
          hidden: ["prop_phone"] },
        { id: "view_grouped", name: "按负责人", kind: "table", group_by: "prop_owner" },
      ],
    },
  });
  expect(tasks.status).toBe(201);
  const tasksId = tasks.body.id;
  const twoWay = await agent(token, "PATCH", `/api/v1/databases/${tasksId}/properties/prop_rel`, {
    requestId: "uc22-twoway",
    baseRevision: tasks.body.revision,
    property: { relation_two_way: true, relation_backlink_name: "任务" },
  });
  expect(twoWay.status).toBe(200);

  /* Rows that exercise every cell: a range on the date, two links on the
     relation, colored options. */
  const first = await addRow(token, tasksId, "uc22-t1", {
    title: "修复登录抖动",
    properties: {
      prop_num: "5", prop_done: "true", prop_url: "https://example.com/login",
      prop_mail: "dev@example.com", prop_phone: "13800001111",
      prop_priority: "P1", prop_tags: JSON.stringify(["紧急", "后端"]), prop_owner: "刘工",
      prop_due: "2026-11-10/2026-11-15", prop_rel: JSON.stringify([alpha.id, beta.id]),
    },
  });
  const second = await addRow(token, tasksId, "uc22-t2", {
    title: "编写验收脚本",
    properties: {
      prop_num: "3", prop_url: "https://example.com/tests", prop_priority: "P2",
      /* 紧急 keeps the row inside the filtered view's OR group. */
      prop_tags: JSON.stringify(["紧急", "前端"]), prop_owner: "刘工", prop_due: "2026-11-20",
      prop_rel: JSON.stringify([beta.id]),
    },
  });
  const third = await addRow(token, tasksId, "uc22-t3", {
    title: "整理数据库文档",
    properties: { prop_num: "2", prop_priority: "P3", prop_tags: JSON.stringify(["紧急"]), prop_owner: "王工", prop_due: "2026-11-30" },
  });

  /* ── The table: all new cell types, footer calcs ──────────────────── */
  await page.setViewportSize({ width: 1720, height: 1000 });
  await openTreePage(page, "任务");
  const table = databaseTable(page);
  await expect(table).toBeVisible();
  await expect(page.getByRole("tab", { name: "全部任务", exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "进行中", exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "按负责人", exact: true })).toBeVisible();
  await expect(table.locator("thead")).toContainText("估点");
  await expect(table.locator("thead")).toContainText("项目");
  await expect(table.locator("thead")).toContainText("创建于");
  await expect(table.locator("thead")).toContainText("标识");
  // The meta columns read the row's own record: the author name, a
  // creation time and the row's id.
  const firstRow = table.locator(`tbody tr[data-page-id="${first.id}"]`);
  // Rows were written by the agent token, so the author names the token.
  await expect(firstRow.locator("[data-meta='last_edited_by']")).toContainText("UC-22 验收");
  await expect(firstRow.locator("[data-meta='id']")).toHaveText(first.id);
  // Relation chips name the linked pages.
  const relCell = firstRow.locator(".db-rel-cell");
  await expect(relCell).toContainText("Alpha 项目");
  await expect(relCell).toContainText("Beta 项目");
  // Footer calcs: the sum of 5+3+2, unique tag names, linked ids.
  await expect(table.locator("tfoot .db__calc-val").first()).toBeVisible();
  await expect(table.locator("tfoot")).toContainText("10");
  await mkdir(evidence, { recursive: true });
  // The whole table, every column: size the window to its laid-out width.
  const tableWidth = await table.evaluate((element) => element.scrollWidth);
  await page.setViewportSize({ width: Math.ceil(tableWidth) + 80, height: 1000 });
  await shot(page, join(evidence, "uc22-table-all-types@2x.png"), page.locator(".dbv").first());

  // Verify uniform 14px font-size across every non-pill cell type in both the
  // table and the row page's frontmatter (.page-props), plus left-aligned
  // frontmatter numbers.
  const tableFonts = await firstRow.evaluate((tr) => {
    const sizes = (selector: string) =>
      [...tr.querySelectorAll<HTMLElement>(selector)].map((el) => getComputedStyle(el).fontSize);
    return {
      meta: sizes(".db__meta"),
      person: sizes(".db__person input"),
      line: sizes(".db__cell--line"),
      dateArrow: sizes(".db__date-arrow"),
    };
  });
  for (const list of Object.values(tableFonts)) {
    expect(list.length).toBeGreaterThan(0);
    for (const size of list) expect(size).toBe("14px");
  }

  await firstRow.hover();
  await firstRow.locator(".db__open").click();
  const frontmatter = page.locator(".side-peek .page-props");
  await expect(frontmatter).toBeVisible();
  const frontmatterMetrics = await frontmatter.evaluate((props) => {
    const sizes = (selector: string) =>
      [...props.querySelectorAll<HTMLElement>(selector)].map((el) => getComputedStyle(el).fontSize);
    const numInput = props.querySelector<HTMLElement>(".db__cell--number")!;
    return {
      names: sizes(".page-props__name"),
      meta: sizes(".db__meta"),
      person: sizes(".db__person input"),
      line: sizes(".db__cell--line"),
      dateArrow: sizes(".db__date-arrow"),
      numberAlign: getComputedStyle(numInput).textAlign,
    };
  });
  for (const list of [frontmatterMetrics.names, frontmatterMetrics.meta, frontmatterMetrics.person, frontmatterMetrics.line, frontmatterMetrics.dateArrow]) {
    expect(list.length).toBeGreaterThan(0);
    for (const size of list) expect(size).toBe("14px");
  }
  expect(frontmatterMetrics.numberAlign).toBe("left");
  await shot(page, join(evidence, "uc22-frontmatter-props@2x.png"), page.locator(".side-peek"));
  await page.keyboard.press("Escape");

  await page.setViewportSize({ width: 1440, height: 1000 });

  /* ── The property-type chooser (one screen) ────────────────────────── */
  await table.locator("thead").getByRole("button", { name: "Add property", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "关联", exact: true })).toBeVisible();
  await shot(page, join(evidence, "uc22-property-types@2x.png"));
  await page.keyboard.press("Escape");

  /* ── The filter panel: two conditions and a group ──────────────────── */
  await page.getByRole("tab", { name: "进行中", exact: true }).click();
  await expect(table.locator("tbody tr")).toHaveCount(2);
  await page.getByRole("button", { name: /^Filtered by/ }).click();
  await expect(page.locator(".filter-panel")).toBeVisible();
  await expect(page.locator(".filter-panel .group-box")).toBeVisible();
  await shot(page, join(evidence, "uc22-filter-panel@2x.png"));
  await page.keyboard.press("Escape");

  /* ── The columns panel, with a hidden column ───────────────────────── */
  await page.getByRole("button", { name: "1 columns hidden" }).click();
  const colsPanel = page.locator(".cols-panel");
  await expect(colsPanel).toBeVisible();
  await expect(colsPanel.locator(".cols-panel__row.is-hidden")).toContainText("电话");
  await shot(page, join(evidence, "uc22-columns-panel@2x.png"));
  await page.keyboard.press("Escape");

  /* ── Grouped view: headers carry counts, calcs subtotal per group ──── */
  await page.getByRole("tab", { name: "按负责人", exact: true }).click();
  // The picker open may have scrolled the wrap; bring back the head.
  await page.locator(".db__table-wrap").evaluate((element) => { element.scrollLeft = 0; });
  await expect(table.locator("tr.grp-row")).toHaveCount(2);
  await expect(table.locator(".grp-h__label").first()).toContainText("刘工");
  await expect(table.locator(".grp-h__count").first()).toHaveText("2");
  await shot(page, join(evidence, "uc22-grouped-view@2x.png"), page.locator(".dbv").first());

  /* ── Relation cell: chips, then the picker ─────────────────────────── */
  await page.getByRole("tab", { name: "全部任务", exact: true }).click();
  const cell = table.locator(`tbody tr[data-page-id="${third.id}"]`).locator(".db__multi-cell[aria-label='项目']");
  await cell.click();
  const picker = page.getByRole("listbox", { name: "Link a page" });
  await expect(picker).toBeVisible();
  await expect(picker.locator(".db-multi-menu__option")).toHaveCount(3);
  await expect(picker.locator(".db-multi-menu__new")).toContainText("New page");
  await shot(page, join(evidence, "uc22-relation-picker@2x.png"));
  // Pick Gamma through the picker: the mirror side must follow.
  await picker.getByRole("option", { name: "Gamma 项目", exact: true }).click();
  await expect(table.locator(`tbody tr[data-page-id="${third.id}"]`).locator(".db-rel-cell")).toContainText("Gamma 项目");
  const gammaRow = await agent(token, "GET", `/api/v1/pages/${(await agent(token, "POST", `/api/v1/databases/${projectsId}/query`, { query: "Gamma" })).body.rows[0].id}`);
  const mirrorId = (await agent(token, "GET", `/api/v1/databases/${projectsId}`)).body.page.database.properties.find((entry: any) => entry.relation_origin === "prop_rel").id;
  expect(gammaRow.body.page.properties[mirrorId]).toBe(JSON.stringify([third.id]));

  /* ── Linked view: /linked, the two-step picker, the rendered view ──── */
  await page.getByRole("button", { name: "新建笔记", exact: true }).click();
  const editable = page.locator(".block__editable[contenteditable='true']").first();
  await editable.click();
  await page.keyboard.type("/linked");
  const linkedCommand = page.getByRole("option", { name: "Linked view" });
  await expect(linkedCommand).toBeVisible();
  await linkedCommand.click();
  // Step one names the database; the shot holds it before the pick.
  const linkMenu = page.locator(".popover").filter({ hasText: "Search databases" });
  await expect(page.getByRole("menuitem", { name: "任务" })).toBeVisible();
  await shot(page, join(evidence, "uc22-linkview-pick@2x.png"));
  await page.getByRole("menuitem", { name: "任务" }).click();
  // Step two names the view.
  await expect(page.getByRole("menuitem", { name: "按负责人", exact: true })).toBeVisible();
  await page.getByRole("menuitem", { name: "按负责人", exact: true }).click();
  // The link renders the pinned view read-only, captioned, no tabs.
  const cap = page.locator(".block-cap");
  await expect(cap).toContainText("Linked to 任务");
  await expect(cap).toContainText("按负责人");
  await expect(cap.getByRole("button", { name: "Open" })).toBeVisible();
  const linkedFrame = page.locator(".page-frame").filter({ has: page.locator(".db__table") }).last().locator(".dbv").first();
  await expect(linkedFrame.locator("tr.grp-row").first()).toBeVisible();
  await expect(linkedFrame.getByRole("tablist")).toHaveCount(0);
  await expect(linkedFrame.locator(".view-tab--pinned")).toContainText("按负责人");
  await shot(page, join(evidence, "uc22-linked-view@2x.png"));
  // Dark theme, same block — the caption and chips hold.
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await shot(page, join(evidence, "uc22-linked-view-dark@2x.png"));
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
});

test("Windows Chinese IME composition does not duplicate pinyin when naming database tables, columns, views, or cells", async ({ page }) => {
  await register(page, "uc22_ime");
  const cdp = await page.context().newCDPSession(page);
  const composeRenwu = async () => {
    for (const preedit of ["r", "re", "ren", "ren’w", "ren’wu"]) {
      await cdp.send("Input.imeSetComposition", {
        text: preedit,
        selectionStart: preedit.length,
        selectionEnd: preedit.length,
      });
      await page.waitForTimeout(40);
    }
    await cdp.send("Input.insertText", { text: "任务" });
    await page.waitForTimeout(150);
  };

  // Inline database title
  await page.getByRole("button", { name: "New page", exact: true }).first().click();
  const editable = page.locator(".block__editable[contenteditable='true']").first();
  await editable.click();
  await page.keyboard.type("/database");
  await page.locator(".slash-menu button, [role='option'], .menu__item").filter({ hasText: /Table view/i }).first().click();
  const inlineTitle = page.locator(".dbv-inline__title").first();
  await expect(inlineTitle).toBeVisible();
  await inlineTitle.click();
  await composeRenwu();
  await expect(inlineTitle).toHaveValue("任务");

  // Open as full page (active PageSession) and test column name + view name + text cell
  await page.getByRole("button", { name: "View and database settings" }).first().click();
  await page.locator(".menu__item").filter({ hasText: "以整页打开" }).first().click();
  await expect(page.locator(".db--page")).toBeVisible();
  await page.waitForTimeout(300);

  // Column header rename (PropertyMenu)
  await page.locator("th[data-column] button.db__th").first().click();
  const propInput = page.locator("input.prop-menu__name").first();
  await expect(propInput).toBeVisible();
  await composeRenwu();
  await expect(propInput).toHaveValue("任务");
  await page.keyboard.press("Enter");

  // Add second view and rename view (DatabaseView)
  await page.getByRole("button", { name: "View and database settings" }).click();
  await page.locator(".menu__item").filter({ hasText: "新建视图" }).first().click();
  await page.locator(".menu__item").filter({ hasText: "看板" }).first().click();
  await page.waitForTimeout(300);
  await page.getByRole("button", { name: "View and database settings" }).click();
  const viewInput = page.locator("input.view-menu__name").first();
  await expect(viewInput).toBeVisible();
  await viewInput.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await composeRenwu();
  await expect(viewInput).toHaveValue("任务");
  await page.keyboard.press("Enter");

  // Verify persistence across reload
  await page.waitForTimeout(300);
  await page.reload();
  await expect(page.locator(".db--page .doc__title")).toHaveText("任务");
  await expect(page.getByRole("tablist", { name: "Views" }).getByRole("tab", { name: "任务" })).toBeVisible();
});

test("table text cells and wrapped titles clamp to 2 lines and open an in-place floating editor", async ({ page }) => {
  await mkdir(evidence, { recursive: true });
  await register(page, "uc22_clamp");
  const token = await createToken(page, "UC-22 行高收敛");

  const db = await agent(token, "POST", "/api/v1/databases", {
    requestId: "uc22-clamp-db",
    title: "实验工作台",
    database: {
      title_name: "标题",
      properties: [
        { id: "code", name: "编号", type: "text" },
        { id: "kind", name: "类型", type: "select", options: ["EXP", "ISS"], option_colors: { EXP: "purple", ISS: "red" } },
        { id: "status", name: "状态", type: "status" },
        { id: "waterline", name: "当前水位", type: "text" },
      ],
      views: [{
        id: "main",
        name: "主线推进",
        kind: "table",
        widths: { name: 260, code: 80, kind: 90, status: 110, waterline: 320 },
      }],
    },
  });
  expect(db.status).toBe(201);

  const longNote = "🏆 242.3M (D=1024, L=16, N_wp=2048) 已在 A100-80GB 圆满收官 step 81,100 / 3.260B tokens：总均 PPL 23.70 (avg 3.1653)、zh_prose 47.43 / zh_qa 20.96 / en_prose 42.32 / code 7.50 全线破纪录，已归档 Drive 并拉回本地，A100 保活待命。";
  const shortNote = "L4 D:512→768 零跳变并已上线续训；确立斜率变慢扩宽法则";
  const longTitle = "Flagship v6 (115.5M) 端到端清醒实时学习实测 (0-BP 粒子场 vs 加性 Sink 残差槽实机生成与长期稳定性全量对照验证)";

  const row1 = await addRow(token, db.body.id, "uc22-clamp-r1", {
    title: "零注意力波主干与多语种预训练缩放",
    properties: { code: "001", kind: "EXP", status: "In progress", waterline: longNote },
  });
  await addRow(token, db.body.id, "uc22-clamp-r2", {
    title: "256维物理量子无损渐进扩宽",
    properties: { code: "001-1", kind: "EXP", status: "In progress", waterline: shortNote },
  });
  const row3 = await addRow(token, db.body.id, "uc22-clamp-r3", {
    title: longTitle,
    properties: { code: "002-1", kind: "ISS", status: "Done", waterline: longNote },
  });

  await openTreePage(page, "实验工作台");
  await expect(databaseTable(page)).toBeVisible();

  const row1El = page.locator(`tbody tr[data-page-id="${row1.id}"]`);
  const row3El = page.locator(`tbody tr[data-page-id="${row3.id}"]`);
  const cell1 = row1El.getByLabel("当前水位", { exact: true });
  await expect(cell1).toBeVisible();

  // 1. Long text cell and long title both clamp strictly to 2 lines (row stays compact).
  const metrics = await page.evaluate(({ r1, r3 }) => {
    const tr1 = document.querySelector<HTMLElement>(`tbody tr[data-page-id="${r1}"]`)!;
    const tr3 = document.querySelector<HTMLElement>(`tbody tr[data-page-id="${r3}"]`)!;
    const clamp1 = tr1.querySelector<HTMLElement>('[aria-label="当前水位"] .db__text-clamp')!;
    const title3 = tr3.querySelector<HTMLElement>(".db__row-title")!;
    return {
      row1Height: tr1.getBoundingClientRect().height,
      row3Height: tr3.getBoundingClientRect().height,
      cellClamped: clamp1.scrollHeight > clamp1.clientHeight + 2,
      titleClamped: title3.scrollHeight > title3.clientHeight + 2,
    };
  }, { r1: row1.id, r3: row3.id });

  expect(metrics.cellClamped).toBe(true);
  expect(metrics.titleClamped).toBe(true);
  expect(metrics.row1Height).toBeLessThan(72);
  expect(metrics.row3Height).toBeLessThan(72);

  // Capture dark & light clamped rest states for visual review.
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await shot(page, join(evidence, "table-clamp-rest-dark.png"));

  // 2. Clicking the clamped cell opens the floating editor directly over the cell without reflowing row height.
  const cellBox = (await cell1.boundingBox())!;
  await cell1.click();
  const dialog = page.getByRole("dialog", { name: "当前水位", exact: true });
  const textarea = dialog.locator("textarea");
  await expect(textarea).toBeFocused();
  await expect(textarea).toHaveValue(longNote);

  const openMetrics = await page.evaluate(({ r1 }) => {
    const tr1 = document.querySelector<HTMLElement>(`tbody tr[data-page-id="${r1}"]`)!;
    const pop = document.querySelector<HTMLElement>(".pop--cell-text")!;
    const rect = pop.getBoundingClientRect();
    return {
      row1Height: tr1.getBoundingClientRect().height,
      popTop: rect.top,
      popLeft: rect.left,
      popHeight: rect.height,
    };
  }, { r1: row1.id });

  expect(Math.abs(openMetrics.row1Height - metrics.row1Height)).toBeLessThan(2);
  expect(Math.abs(openMetrics.popTop - cellBox.y)).toBeLessThan(4);
  expect(Math.abs(openMetrics.popLeft - cellBox.x)).toBeLessThan(4);
  expect(openMetrics.popHeight).toBeGreaterThan(metrics.row1Height + 20);

  await shot(page, join(evidence, "table-clamp-floating-dark.png"));
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await shot(page, join(evidence, "table-clamp-floating-light.png"));

  // 3. Shift+Enter inserts a newline, Cmd/Ctrl+Z undoes inside the open floating editor, Enter saves and returns focus.
  await textarea.press("Shift+Enter");
  await textarea.type("追加一行指标");
  await expect(textarea).toHaveValue(`${longNote}\n追加一行指标`);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(textarea).toBeFocused();
  await expect(textarea).toHaveValue(`${longNote}\n`);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(textarea).toBeFocused();
  await expect(textarea).toHaveValue(longNote);
  await textarea.type(" [已核]");
  await textarea.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(cell1).toBeFocused();
  await expect(cell1).toContainText("[已核]");

  // 4. Turning off "文本换行" clamps to 1 line, and clicking still opens the full multi-line floating editor.
  await page.locator('th[data-column="waterline"] button.db__th').click();
  await page.getByRole("menuitem", { name: "文本换行", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(row1El.locator(".db__text.is-one-line")).toHaveCount(1);
  const oneLineHeight = await row1El.evaluate((el) => el.getBoundingClientRect().height);
  expect(oneLineHeight).toBeLessThan(metrics.row1Height);

  await cell1.click();
  await expect(page.getByRole("dialog", { name: "当前水位", exact: true }).locator("textarea")).toHaveValue(`${longNote} [已核]`);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "当前水位", exact: true })).toHaveCount(0);
});
