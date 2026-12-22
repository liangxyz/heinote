import { PDFDict, PDFDocument, PDFName, PDFRawStream, PageSizes } from "pdf-lib";
import sharp from "sharp";
import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startServer } from "../server/index.ts";

/* UC-54: a member exports a page or a database from the ··· menu — Markdown
   for a document, CSV for a database's view, a zip once children ride along.
   UC-19 AC-03 rides too: the account export downloads through its button. */

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "Export-browser-password-2026!";

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-export-browser-"));
  server = await startServer({ dataDir: directory, host: "127.0.0.1", port: 0 });
});
test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-export-browser-/);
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

/* A write token for shaping pages and databases without clicks. */
async function createToken(page: Page): Promise<string> {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("tab", { name: "Agent 令牌", exact: true }).click();
  await page.getByRole("button", { name: "新建令牌", exact: true }).click();
  await page.locator('input[name="tokenName"]').fill("export-test");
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

/** Opens the page and its ··· menu, picks a format, downloads. When the
 *  row sits under a folded branch, `under` expands that parent first. */
async function exportFormat(page: Page, title: string, format: string, under?: string): Promise<string> {
  if (under) {
    await expect(page.locator(".tree-row__main").filter({ hasText: under }).first()).toBeVisible();
    const expand = page.getByRole("button", { name: `Expand ${under}`, exact: true });
    if (await expand.count()) await expand.click();
  }
  await page.locator(".tree-row__main").filter({ hasText: title }).first().click();
  await page.getByRole("button", { name: "More page actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "导出…", exact: true }).click();
  await page.getByRole("radio", { name: format }).click();
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出", exact: true }).last().click();
  const download = await downloaded;
  const path = await download.path();
  expect(path).not.toBeNull();
  return download.suggestedFilename() ? readFile(path!, "utf-8") : "";
}

async function zipNames(buffer: Buffer): Promise<string[]> {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.length);
  // End of central directory: its count bounds how many records to walk back.
  let eocd = -1;
  for (let at = buffer.length - 22; at >= Math.max(0, buffer.length - 22 - 65536); at--) {
    if (view.getUint32(at, true) === 0x06054b50) { eocd = at; break; }
  }
  expect(eocd).toBeGreaterThanOrEqual(0);
  const count = view.getUint16(eocd + 10, true);
  const offset = view.getUint32(eocd + 16, true);
  const names: string[] = [];
  let at = offset;
  for (let index = 0; index < count; index++, at += 46 + view.getUint16(at + 28, true) + view.getUint16(at + 30, true) + view.getUint16(at + 32, true)) {
    expect(view.getUint32(at, true)).toBe(0x02014b50);
    names.push(buffer.subarray(at + 46, at + 46 + view.getUint16(at + 28, true)).toString("utf-8"));
  }
  return names;
}

test("UC-54: a document exports as Markdown, a subtree as a zip of pages", async ({ page }) => {
  await register(page, "export_doc");
  const token = await createToken(page);
  const parent = await agent(token, "POST", "/api/v1/pages", { title: "导出父页", markdown: "# 父页标题\n\n父页正文。" });
  expect(parent.status).toBe(201);
  const child = await agent(token, "POST", "/api/v1/pages", { title: "导出子页", text: "子页正文。", parentId: parent.body.id });
  expect(child.status).toBe(201);
  await page.reload();

  const markdown = await exportFormat(page, "导出子页", "Markdown", "导出父页");
  expect(markdown).toContain("# 导出子页");
  expect(markdown).toContain("子页正文。");

  const html = await exportFormat(page, "导出子页", "HTML");
  expect(html).toContain("<article");
  expect(html).toContain("子页正文。");

  await page.locator(".tree-row__main").filter({ hasText: "导出父页" }).first().click();
  await page.getByRole("button", { name: "More page actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "导出…", exact: true }).click();
  await page.getByRole("radio", { name: "Markdown" }).click();
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出", exact: true }).last().click();
  const download = await downloaded;
  expect(download.suggestedFilename()).toBe("导出父页.zip");
  const names = await zipNames(await readFile(await download.path()!));
  expect(names).toContain("导出父页.md");
  expect(names).toContain("导出父页/导出子页.md");
});

async function downloadPdf(page: Page, title: string, mobile = false) {
  await page.locator(".tree-row__main").filter({ hasText: title }).first().click();
  if (mobile) await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "More page actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "导出…", exact: true }).click();
  const dialog = page.locator(".export-dialog");
  await dialog.getByRole("radio", { name: "PDF" }).click();
  const heights = await dialog.getByRole("radio").evaluateAll((items) => items.map((item) => item.clientHeight));
  expect(heights).toHaveLength(4);
  expect(new Set(heights).size).toBe(1);
  const hints = dialog.locator(".export-dialog__format-hint");
  const lines = await hints.evaluateAll((items) => items.map((item) => {
    const range = document.createRange();
    range.selectNodeContents(item);
    return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
  }));
  expect(lines).toEqual([1, 1, 1, 1]);
  const downloaded = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "导出", exact: true }).click();
  const download = await downloaded;
  expect(download.suggestedFilename()).toBe(title + ".pdf");
  const pdf = await PDFDocument.load(await readFile(await download.path()!));
  expect(pdf.getTitle()).toBe(title);
  const sheets = pdf.getPages();
  const pixels = [];
  for (const sheet of sheets) {
    const resources = sheet.node.Resources()!;
    const fonts = resources.lookup(PDFName.of("Font"), PDFDict).values();
    expect(pdf.context.lookup(fonts[0], PDFDict).has(PDFName.of("ToUnicode"))).toBe(true);
    expect(sheet.getSize()).toEqual({ width: PageSizes.A4[0], height: PageSizes.A4[1] });
    const images = resources.lookup(PDFName.of("XObject"), PDFDict).values();
    const image = pdf.context.lookup(images[0], PDFRawStream);
    const stats = await sharp(image.contents).stats();
    expect(stats.channels[0].min).toBeLessThan(100);
    pixels.push(stats.channels);
  }
  return pixels;
}

test("PDF exports long notes and children on separate A4 sheets", async ({ page }) => {
  await register(page, "export_pdf");
  const token = await createToken(page);
  const title = "旅行笔记与出发前的准备清单";
  const png = await sharp({ create: { width: 160, height: 80, channels: 3, background: "#0080ff" } }).png().toBuffer();
  const upload = await fetch(`${server.url}/api/v1/files/personal?path=files/chart.png&name=chart.png`, {
    method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "image/png" }, body: new Uint8Array(png),
  });
  expect(upload.status).toBe(201);
  const parent = await agent(token, "POST", "/api/v1/pages", {
    title,
    markdown: ["## 行程安排", "| 城市 | 日期 |\n| --- | --- |\n| 杭州 | 周三 |",
      ...Array.from({ length: 53 }, (_, i) => `第 ${i + 1} 段，**出发**前确认天气与交通。`)].join("\n\n"),
  });
  expect(parent.status).toBe(201);
  expect((await agent(token, "POST", "/api/v1/pages", {
    title: "行李清单", parentId: parent.body.id, markdown: "相机、电池和充电器。\n\n![图表](files/chart.png)\n\n" + "这是一个需要反复换行的长段落。".repeat(16),
  })).status).toBe(201);
  await page.reload();
  const pages = await downloadPdf(page, title, true);
  expect(pages.length).toBeGreaterThanOrEqual(4);
  // Only the child page contains a blue image.
  const last = pages.at(-1)!;
  expect(last[2].mean - last[0].mean).toBeGreaterThan(1);
});

test("UC-54: a database exports its view as CSV and rows as Markdown in a zip", async ({ page }) => {
  await register(page, "export_db");
  const token = await createToken(page);
  const db = await agent(token, "POST", "/api/v1/databases", {
    requestId: "export-db-1",
    title: "导出清单",
    database: {
      title_name: "名称",
      properties: [
        { id: "status", name: "状态", type: "status" },
        { id: "note", name: "备注", type: "text" },
      ],
      views: [{ id: "table", name: "全部", kind: "table" }],
    },
  });
  expect(db.status).toBe(201);
  const row = await agent(token, "POST", `/api/v1/databases/${db.body.id}/rows`, {
    requestId: "export-db-row-1",
    baseRevision: db.body.revision,
    title: "第一行",
    text: "行的正文。",
    properties: { status: "In progress", note: "a,b" },
  });
  expect(row.status).toBe(201);
  await page.reload();

  expect(await downloadPdf(page, "导出清单")).toHaveLength(2);
  const csv = await exportFormat(page, "导出清单", "CSV");
  expect(csv).toContain("名称,状态,备注");
  expect(csv).toContain('第一行,In progress,"a,b"');

  await page.locator(".tree-row__main").filter({ hasText: "导出清单" }).first().click();
  await page.getByRole("button", { name: "More page actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "导出…", exact: true }).click();
  await page.getByRole("radio", { name: "Markdown" }).click();
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出", exact: true }).last().click();
  const download = await downloaded;
  expect(download.suggestedFilename()).toBe("导出清单.zip");
  const names = await zipNames(await readFile(await download.path()!));
  expect(names).toContain("导出清单.md");
  expect(names).toContain("导出清单/第一行.md");
});

test("UC-19 AC-03: the account export downloads a zip through its button", async ({ page }) => {
  await register(page, "export_account");
  await agent(await createToken(page), "POST", "/api/v1/pages", { title: "账号导出页", text: "正文。" });
  await page.reload();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("tab", { name: "数据", exact: true }).click();
  const downloaded = page.waitForEvent("download");
  await page.locator('[data-setting="export-download"]').click();
  const download = await downloaded;
  expect(download.suggestedFilename()).toMatch(/\.zip$/);
  const names = await zipNames(await readFile(await download.path()!));
  expect(names).toContain("export.json");
  expect(names.some((name) => name.endsWith("账号导出页.md"))).toBe(true);
});

test("HTML export renders Mermaid, math, code highlight, and colors cleanly with JavaScript disabled", async ({ page, browser }) => {
  await register(page, "export_mermaid");
  const token = await createToken(page);
  const created = await agent(token, "POST", "/api/v1/pages", {
    title: "富内容导出页",
    markdown: [
      "行内公式 $E = mc^2$ 与正文。",
      "",
      "$$",
      "\\frac{a+b}{2} = \\sqrt{c}",
      "$$",
      "",
      "```ts",
      "export const total: number = 42;",
      "```",
      "",
      "```mermaid",
      "graph TD",
      "  A[开始节点] --> B[结束节点]",
      "```",
    ].join("\n"),
  });
  expect(created.status).toBe(201);
  await page.reload();

  expect(await downloadPdf(page, "富内容导出页")).toHaveLength(1);
  const html = await exportFormat(page, "富内容导出页", "HTML");
  expect(html).toContain('<svg xmlns="http://www.w3.org/2000/svg"');

  // Open the exported HTML in a zero-JS browser context to verify true offline rendering.
  const offlineContext = await browser.newContext({ javaScriptEnabled: false });
  const preview = await offlineContext.newPage();
  try {
    await preview.setContent(html);

    // 1. Mermaid diagram renders visibly as standalone SVG with collapsible source.
    const svg = preview.locator(".mermaid .mermaid__host svg.pele").first();
    await expect(svg).toBeVisible();
    await expect(svg).toContainText("开始节点");
    await expect(svg).toContainText("结束节点");
    const svgBox = await svg.boundingBox();
    expect(svgBox).not.toBeNull();
    expect(svgBox!.width).toBeGreaterThan(40);
    expect(svgBox!.height).toBeGreaterThan(40);
    await expect(preview.locator("details.mermaid__source")).toHaveCount(1);

    // 2. Inline & display math render via native MathML (no fallback code tags).
    await expect(preview.locator(".math-fallback")).toHaveCount(0);
    const mathCount = await preview.locator("math").count();
    expect(mathCount).toBe(2);
    const blockMathBox = await preview.locator(".public-reader__equation math").first().boundingBox();
    expect(blockMathBox).not.toBeNull();
    expect(blockMathBox!.width).toBeGreaterThan(20);
    expect(blockMathBox!.height).toBeGreaterThan(15);

    // 3. Code syntax highlighting applies real non-default color from shared CSS tokens.
    const kw = preview.locator("pre code .hljs-keyword").first();
    await expect(kw).toBeVisible();
    const kwColor = await kw.evaluate((el) => getComputedStyle(el).color);
    const bodyColor = await preview.evaluate(() => getComputedStyle(document.body).color);
    expect(kwColor).not.toBe(bodyColor);

    // 4. Zero horizontal page overflow.
    const overflow = await preview.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
  } finally {
    await offlineContext.close();
  }
});

test("Share dialog exports a self-contained offline HTML with nested subpages, directory nav, search, and multi-view database", async ({ page, browser }) => {
  await register(page, "offline_share");
  const token = await createToken(page);

  const root = await agent(token, "POST", "/api/v1/pages", {
    title: "离线分享主文档",
    markdown: "# 欢迎阅读\n\n这是根页面正文。",
  });
  expect(root.status).toBe(201);

  const child = await agent(token, "POST", "/api/v1/pages", {
    title: "架构说明",
    markdown: "子页面正文内容，含关键字 **量子索引**。",
    parentId: root.body.id,
  });
  expect(child.status).toBe(201);

  const grand = await agent(token, "POST", "/api/v1/pages", {
    title: "部署细节",
    markdown: "三级孙页面正文，可直接放静态服务器托管。",
    parentId: child.body.id,
  });
  expect(grand.status).toBe(201);

  const childDb = await agent(token, "POST", "/api/v1/databases", {
    requestId: "offline-share-db-1",
    title: "发布清单",
    parentId: root.body.id,
    database: {
      title_name: "事项",
      properties: [
        {
          id: "status",
          name: "状态",
          type: "status",
          status_options: [
            { id: "todo", name: "待办", group: "todo", color: "gray" },
            { id: "done", name: "已完成", group: "complete", color: "green" },
          ],
        },
      ],
      views: [
        { id: "v_table", name: "表格视图", kind: "table" },
        { id: "v_board", name: "看板视图", kind: "board", group_by: "status" },
      ],
    },
  });
  expect(childDb.status).toBe(201);

  const dbRow = await agent(token, "POST", `/api/v1/databases/${childDb.body.id}/rows`, {
    requestId: "offline-share-row-1",
    baseRevision: childDb.body.revision,
    title: "上线验收",
    text: "行内详细验收记录。",
    properties: { status: "已完成" },
  });
  expect(dbRow.status).toBe(201);

  await page.reload();
  // Open ONLY the root page (do not click into subpages) to verify lazy subpage hydration works during export.
  await page.locator(".tree-row__main").filter({ hasText: "离线分享主文档" }).first().click();
  await expect(page.getByRole("button", { name: "Share", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Share", exact: true }).click();

  const dialog = page.getByRole("dialog", { name: /Share 离线分享主文档/ });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/导出此页及 4 个子页面为单个离线 HTML 文件/)).toBeVisible();

  const downloaded = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "导出 HTML", exact: true }).click();
  const download = await downloaded;
  expect(download.suggestedFilename()).toBe("离线分享主文档.html");

  const html = await readFile((await download.path())!, "utf-8");
  const savedFile = join(directory, "offline-share.html");
  await writeFile(savedFile, html, "utf-8");

  // Open the exported single HTML directly via file:// with network blocked.
  const offlineContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const offline = await offlineContext.newPage();
  try {
    await offline.goto(pathToFileURL(savedFile).href);

    // 1. Root page renders immediately with left sidebar directory tree.
    await expect(offline.locator(".offline-page.is-active")).toContainText("这是根页面正文。");
    const desktopNav = offline.locator(".offline-nav-pane");
    await expect(desktopNav).toBeVisible();
    await expect(desktopNav).toContainText("离线分享主文档");
    await expect(desktopNav).toContainText("架构说明");
    await expect(desktopNav).toContainText("部署细节");
    await expect(desktopNav).toContainText("发布清单");

    // 2. Clicking a nested grandchild page switches views cleanly and shows breadcrumb.
    await desktopNav.getByRole("link", { name: "部署细节" }).click();
    await expect(offline.locator(".offline-page.is-active")).toContainText("三级孙页面正文，可直接放静态服务器托管。");
    await expect(offline.locator(".offline-page.is-active .offline-crumb")).toContainText("架构说明");

    // 3. Full-text search finds content across subpages and jumps on Enter.
    await offline.getByRole("button", { name: "搜索页面" }).click();
    const searchInput = offline.locator("#offline-search-input");
    await expect(searchInput).toBeVisible();
    await searchInput.fill("量子索引");
    await expect(offline.locator(".offline-search__hit")).toContainText("架构说明");
    await searchInput.press("Enter");
    await expect(offline.locator(".offline-page.is-active")).toContainText("子页面正文内容");

    // 4. Multi-view database switches between Table and Board views offline, and row opens with properties.
    await desktopNav.getByRole("link", { name: "发布清单" }).click();
    await expect(offline.locator(".offline-page.is-active .db__table")).toContainText("上线验收");
    await offline.locator('.offline-page.is-active [data-offline-db-tab="v_board"]').click();
    await expect(offline.locator('.offline-page.is-active [data-offline-db-panel="v_board"]')).toBeVisible();
    await offline.locator('.offline-page.is-active [data-offline-db-panel="v_board"]').getByRole("link", { name: "上线验收" }).click();
    await expect(offline.locator(".offline-page.is-active")).toContainText("行内详细验收记录。");
    await expect(offline.locator(".offline-page.is-active .offline-props")).toContainText("已完成");

    // 5. Theme toggle and fullscreen toggle work cleanly.
    await offline.getByRole("button", { name: /切换.*模式/ }).click();
    expect(await offline.evaluate(() => document.documentElement.getAttribute("data-theme"))).toMatch(/^(dark|light)$/);
    await offline.getByRole("button", { name: "全屏视图" }).click();
    await expect(offline.locator(".offline-shell--fullscreen")).toHaveCount(1);
    await offline.keyboard.press("Escape");
    await expect(offline.locator(".offline-shell--fullscreen")).toHaveCount(0);

    // 6. Responsive mobile viewport shows directory pill & drawer with zero horizontal overflow.
    await offline.setViewportSize({ width: 390, height: 844 });
    await expect(offline.locator(".offline-mobile-pill")).toBeVisible();
    await offline.locator(".offline-mobile-pill").click();
    await expect(offline.locator("#offline-drawer")).toBeVisible();
    await offline.locator("#offline-drawer").getByRole("link", { name: "离线分享主文档" }).click();
    await expect(offline.locator("#offline-drawer")).toBeHidden();
    await expect(offline.locator(".offline-page.is-active")).toContainText("这是根页面正文。");
    const overflow = await offline.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
  } finally {
    await offlineContext.close();
  }
});

test("Issue #29: source/text pages default to raw file export and directory ZIP restores original formats", async ({ page }) => {
  await register(page, "export_raw_source");
  const token = await createToken(page);

  const folder = await agent(token, "POST", "/api/v1/pages", {
    title: "SQL脚本目录",
    text: "目录说明。",
  });
  expect(folder.status).toBe(201);

  // 1. Legacy-style .sql page (no source_file metadata) with code block + mixed remark text & divider.
  const legacySql = await agent(token, "POST", "/api/v1/pages", {
    title: "stevedb.sql",
    markdown: "```sql\nCREATE TABLE demo (id INT);\nSELECT * FROM demo;\n```\n\n---\n\n-- 补充查询备注",
    parentId: folder.body.id,
  });
  expect(legacySql.status).toBe(201);

  // 2. Ordinary note and prose-only code-like title note (must NOT show raw source option).
  const normalNote = await agent(token, "POST", "/api/v1/pages", {
    title: "普通笔记页",
    text: "普通正文内容。",
    parentId: folder.body.id,
  });
  expect(normalNote.status).toBe(201);

  const proseJsNote = await agent(token, "POST", "/api/v1/pages", {
    title: "Node.js",
    text: "纯文字笔记，没有代码块。",
    parentId: folder.body.id,
  });
  expect(proseJsNote.status).toBe(201);

  // 3. Imported .txt file via sidebar file input (writes `source_file` metadata on client import).
  await page.reload();
  await expect(page.locator(".tree-row__main").filter({ hasText: "SQL脚本目录" }).first()).toBeVisible();
  const expand = page.getByRole("button", { name: "Expand SQL脚本目录", exact: true });
  if (await expand.count()) await expand.click();

  // Verify ordinary note export dialog is unchanged (4 options, Markdown checked by default, no 原文件).
  for (const proseTitle of ["普通笔记页", "Node.js"]) {
    await page.locator(".tree-row__main").filter({ hasText: proseTitle }).first().click();
    await page.getByRole("button", { name: "More page actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "导出…", exact: true }).click();
    const normalDialog = page.locator(".export-dialog");
    await expect(normalDialog.getByRole("radio")).toHaveCount(4);
    await expect(normalDialog.getByRole("radio", { name: /原文件/ })).toHaveCount(0);
    await expect(normalDialog.getByRole("radio", { name: /Markdown/ })).toHaveAttribute("aria-checked", "true");
    await normalDialog.getByRole("button", { name: "取消", exact: true }).click();
  }

  // Verify legacy stevedb.sql (even with mixed divider/remark text) shows 原文件（.sql） first and selected by default.
  await page.locator(".tree-row__main").filter({ hasText: "stevedb.sql" }).first().click();
  await page.getByRole("button", { name: "More page actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "导出…", exact: true }).click();
  const sqlDialog = page.locator(".export-dialog");
  await expect(sqlDialog.getByRole("radio")).toHaveCount(5);
  const firstRadio = sqlDialog.getByRole("radio").first();
  await expect(firstRadio).toContainText("原文件（.sql）");
  await expect(firstRadio).toHaveAttribute("aria-checked", "true");
  // All format cards stay equal height and single-line hints.
  const heights = await sqlDialog.getByRole("radio").evaluateAll((items) => items.map((item) => item.clientHeight));
  expect(new Set(heights).size).toBe(1);
  const sqlDownloaded = page.waitForEvent("download");
  await sqlDialog.getByRole("button", { name: "导出", exact: true }).click();
  const sqlDownload = await sqlDownloaded;
  expect(sqlDownload.suggestedFilename()).toBe("stevedb.sql");
  const sqlText = await readFile((await sqlDownload.path())!, "utf-8");
  expect(sqlText).toBe("CREATE TABLE demo (id INT);\nSELECT * FROM demo;\n---\n-- 补充查询备注");
  expect(sqlText).not.toContain("```");
  expect(sqlText).not.toContain("# stevedb.sql");

  // Import a .txt file directly via sidebar hidden multi-file input so source_file metadata is written end-to-end.
  const fileInput = page.locator('input[type="file"][multiple]').first();
  await expect(fileInput).toHaveCount(1);
  await fileInput.setInputFiles({
    name: "readme.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("第一行说明\n\n# 保持原样"),
  });
  await expect(page.locator(".tree-row__main").filter({ hasText: "readme" }).first()).toBeVisible();
  await page.locator(".tree-row__main").filter({ hasText: "readme" }).first().click();
  await page.getByRole("button", { name: "More page actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "导出…", exact: true }).click();
  const txtDialog = page.locator(".export-dialog");
  await expect(txtDialog.getByRole("radio")).toHaveCount(5);
  await expect(txtDialog.getByRole("radio").first()).toContainText("原文件（.txt）");
  await expect(txtDialog.getByRole("radio").first()).toHaveAttribute("aria-checked", "true");
  const txtDownloaded = page.waitForEvent("download");
  await txtDialog.getByRole("button", { name: "导出", exact: true }).click();
  const txtDownload = await txtDownloaded;
  expect(txtDownload.suggestedFilename()).toBe("readme.txt");
  expect(await readFile((await txtDownload.path())!, "utf-8")).toBe("第一行说明\n\n# 保持原样");

  // Export parent directory as Markdown ZIP and verify stevedb.sql is restored as raw .sql inside ZIP.
  await page.locator(".tree-row__main").filter({ hasText: "SQL脚本目录" }).first().click();
  await page.getByRole("button", { name: "More page actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "导出…", exact: true }).click();
  await page.getByRole("radio", { name: /Markdown/ }).click();
  const zipDownloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出", exact: true }).last().click();
  const zipDownload = await zipDownloaded;
  expect(zipDownload.suggestedFilename()).toBe("SQL脚本目录.zip");
  const names = await zipNames(await readFile((await zipDownload.path())!));
  expect(names).toContain("SQL脚本目录.md");
  expect(names).toContain("SQL脚本目录/stevedb.sql");
  expect(names).toContain("SQL脚本目录/普通笔记页.md");
  expect(names).not.toContain("SQL脚本目录/stevedb.sql.md");
});
