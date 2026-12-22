import { test as base, expect, type Page } from "@playwright/test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";
import { ZipStream } from "../src/core/zip.ts";

// UC-20: the 导入 group exposes Obsidian / Notion entries that open a
// pick → confirm → upload wizard; a finished import creates a real page tree.
type App = Awaited<ReturnType<typeof startServer>>;
const password = "Import-browser-password-2026!";
const evidence = resolve(".evidence/data-import");

const test = base.extend<{ app: App; scratch: string }>({
  app: async ({}, use) => {
    const directory = await mkdtemp(join(tmpdir(), "notes-import-browser-"));
    let server: App | undefined;
    try {
      server = await startServer({ dataDir: directory, host: "127.0.0.1", port: 0, github: null });
      await use(server);
    } finally {
      await server?.close();
      const target = resolve(directory);
      expect(dirname(target)).toBe(resolve(tmpdir()));
      expect(basename(target)).toMatch(/^notes-import-browser-/);
      await rm(target, { recursive: true, force: true });
    }
  },
  scratch: async ({}, use) => {
    const directory = await mkdtemp(join(tmpdir(), "import-scratch-"));
    await use(directory);
    await rm(directory, { recursive: true, force: true });
  },
});
test.use({ trace: "off", screenshot: "off", video: "off", deviceScaleFactor: 2 });

function settings(page: Page) { return page.getByRole("dialog", { name: "账号设置", exact: true }); }

async function register(page: Page, app: App, handle: string) {
  await page.goto(app.url);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="displayName"]').fill(handle);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  const identity = page.getByRole("button", { name: "切换空间", exact: true });
  const pages = page.getByRole("button", { name: "All pages", exact: true });
  await expect.poll(async () => await identity.isVisible() || await pages.isVisible()).toBe(true);
  if (!await identity.isVisible()) await pages.click();
  await expect(identity).toBeVisible();
}

async function openData(page: Page) {
  const entry = page.getByRole("button", { name: "设置", exact: true });
  const pages = page.getByRole("button", { name: "All pages", exact: true });
  await expect.poll(async () => await entry.isVisible() || await pages.isVisible()).toBe(true);
  if (!await entry.isVisible()) await pages.click();
  await entry.click();
  await expect(settings(page)).toBeVisible();
  const dialog = settings(page);
  await dialog.getByRole("tab", { name: "数据", exact: true }).or(dialog.getByRole("button", { name: "数据", exact: true })).click();
}

async function screenshot(page: Page, name: string) {
  await mkdir(evidence, { recursive: true });
  await page.screenshot({ path: join(evidence, `${name}@2x.png`), fullPage: true, animations: "disabled" });
}

async function notionZip(path: string) {
  const chunks: Uint8Array[] = [];
  const zip = new ZipStream({ write: (chunk) => chunks.push(chunk) });
  await zip.add("Notion导出/Inbox [aaaabbbbcccc].md", "# Inbox\n\n<page url=\"https://app.notion.com/p/xxxxxxxxxxxxxxxxxxxxxdddddddddddd\">\n子页面\n</page>\n");
  await zip.add("Notion导出/子页面 [dddddddddddd].md", "# 子页面\n\n- [x] 已完成\n\n<table header-row=\"true\">\n<tr><td>\n列\n</td></tr>\n</table>\n");
  zip.finish();
  await writeFile(path, Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))));
}

test("导入组呈现品牌行，Notion 向导跑完并建立页面树", async ({ page, app, scratch }) => {
  await register(page, app, "importer");
  await openData(page);

  const dialog = settings(page);
  await expect(dialog.getByRole("heading", { name: "导出", exact: true })).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "导入", exact: true })).toBeVisible();
  const obsidian = dialog.locator('[data-setting="import-obsidian"]');
  const notion = dialog.locator('[data-setting="import-notion"]');
  await expect(obsidian).toBeVisible();
  await expect(notion).toBeVisible();
  await screenshot(page, "import-rows-light-1440x900");

  await obsidian.click();
  await expect(dialog.getByRole("group", { name: "从 Obsidian 导入", exact: true })).toBeVisible();
  await expect(dialog.getByText("选择 Obsidian 库文件夹", { exact: true })).toBeVisible();
  await screenshot(page, "import-wizard-obsidian-pick");
  await dialog.getByRole("button", { name: "关闭导入", exact: true }).click();

  const zipPath = join(scratch, "notion.zip");
  await notionZip(zipPath);
  await notion.click();
  await page.locator('input[type="file"][accept*=".zip"]').setInputFiles(zipPath);
  await expect(dialog.getByText("notion.zip", { exact: true })).toBeVisible();
  await expect(dialog.getByText(/2 篇笔记/)).toBeVisible();
  await screenshot(page, "import-wizard-notion-confirm");
  await dialog.getByRole("button", { name: "开始导入", exact: true }).click();

  await expect(dialog.getByText(/导入完成：3 个页面/)).toBeVisible({ timeout: 20000 });
  await screenshot(page, "import-wizard-done");
  await dialog.getByRole("button", { name: /打开「Notion 导入」/ }).click();
  await expect(dialog).toBeHidden();

  const pagesResponse = await page.request.get(`${app.url}/api/records/personal/pages`);
  const titles = (await pagesResponse.json()).map((row: { value: { title_content?: { text?: string }[] } }) => row.value.title_content?.map((run) => run.text ?? "").join(""));
  expect(titles).toContain("Notion 导入");
  expect(titles).toContain("Inbox");
  expect(titles).toContain("子页面");
});

test("深色与窄屏下导入行不破版", async ({ page, app }) => {
  await register(page, app, "importer_dark");
  const entry = page.getByRole("button", { name: "设置", exact: true });
  const pagesButton = page.getByRole("button", { name: "All pages", exact: true });
  await expect.poll(async () => await entry.isVisible() || await pagesButton.isVisible()).toBe(true);
  if (!await entry.isVisible()) await pagesButton.click();
  await entry.click();
  await expect(settings(page)).toBeVisible();
  const dialog = settings(page);
  await dialog.getByRole("tab", { name: "偏好", exact: true }).or(dialog.getByRole("button", { name: "偏好", exact: true })).click();
  await expect(dialog.getByRole("combobox", { name: "外观", exact: true })).toBeEnabled();
  await dialog.getByRole("combobox", { name: "外观", exact: true }).click();
  await page.getByRole("listbox", { name: "外观", exact: true }).getByRole("option", { name: "深色", exact: true }).click();
  await dialog.getByRole("tab", { name: "数据", exact: true }).or(dialog.getByRole("button", { name: "数据", exact: true })).click();
  await expect(dialog.locator('[data-setting="import-obsidian"]')).toBeVisible();
  await screenshot(page, "import-rows-dark-1440x900");

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(dialog.locator('[data-setting="import-notion"]')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await screenshot(page, "import-rows-mobile-390x844");
});

test("UC-66：侧边栏展示导入中虚拟占位条目，点击看实时进度，完成替换与失败可关闭", async ({ page, app }) => {
  await register(page, app, "uc66_ui");
  await page.getByRole("button", { name: "New page", exact: true }).first().click();
  const titleField = page.locator('.page-title [contenteditable="true"], [contenteditable="true"][aria-label="Page title"], .title-field.doc__title[contenteditable="true"]').first();
  await expect(titleField).toBeVisible();
  await titleField.fill("父页A");
  await expect.poll(() => new URL(page.url()).searchParams.get("page")).not.toBeNull();
  const parentId = new URL(page.url()).searchParams.get("page")!;
  await expect(page.locator(".tree-row__label", { hasText: "父页A" })).toBeVisible();
  await expect(page.getByRole("status", { name: "All changes saved", exact: true })).toHaveCount(1);

  const tokRes = await page.request.post(`${app.url}/api/tokens`, {
    data: { name: "SyncAgent", access: "write", displayName: "SyncAgent" },
    headers: { Origin: app.url },
  });
  expect(tokRes.status()).toBe(201);
  const { token } = await tokRes.json() as { token: string };

  const chunks: Uint8Array[] = [];
  const zs = new ZipStream({ write: (chunk) => chunks.push(chunk) });
  await zs.add("MyVault/.obsidian/app.json", "{}");
  await zs.add("MyVault/导入笔记一.md", "# 导入笔记一\n\n" + "内容".repeat(400));
  zs.finish();
  const zipBuf = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));

  const partSize = 1024;
  const sessionRes = await page.request.post(`${app.url}/api/v1/imports`, {
    data: { source: "obsidian", totalBytes: zipBuf.length, partSize, parentId, title: "MyVault" },
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(sessionRes.status()).toBe(201);
  const session = await sessionRes.json() as { id: string; partCount: number };
  expect(session.partCount).toBeGreaterThanOrEqual(2);

  // Upload part 0 only so the job stays in `uploading` state for UI inspection.
  const put0 = await page.request.put(`${app.url}/api/v1/imports/${session.id}/parts/0`, {
    data: zipBuf.subarray(0, partSize),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" },
  });
  expect(put0.status()).toBe(200);

  const placeholder = page.locator(`[data-import-id="${session.id}"]`);
  await expect(placeholder).toBeVisible({ timeout: 10000 });
  await expect(placeholder).toContainText("MyVault");

  // Virtual projection must NOT create fake pages in records or search.
  const searchRes = await page.request.get(`${app.url}/api/v1/search?q=MyVault`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect((await searchRes.json()).hits).toHaveLength(0);

  await placeholder.click();
  const view = page.locator(`[data-import-view="${session.id}"]`);
  await expect(view).toBeVisible();
  await expect(view).toContainText("MyVault");
  await expect(view).toContainText("Agent「SyncAgent」");
  await expect(view).toContainText("上传分片");
  await screenshot(page, "uc66-import-progress");

  // Reloading preserves the virtual placeholder.
  await page.reload();
  await expect(page.locator(`[data-import-id="${session.id}"]`)).toBeVisible({ timeout: 10000 });

  // Finish uploading remaining parts and complete.
  for (let idx = 1; idx < session.partCount; idx += 1) {
    const start = idx * partSize;
    const end = Math.min(zipBuf.length, start + partSize);
    const putN = await page.request.put(`${app.url}/api/v1/imports/${session.id}/parts/${idx}`, {
      data: zipBuf.subarray(start, end),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" },
    });
    expect(putN.status()).toBe(200);
  }
  const comp = await page.request.post(`${app.url}/api/v1/imports/${session.id}/complete`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(comp.status()).toBe(202);

  // Placeholder disappears automatically and real imported page appears under 父页A.
  await expect(page.locator(`[data-import-id="${session.id}"]`)).toBeHidden({ timeout: 15000 });
  await expect(page.locator(".tree-row__label", { hasText: "导入笔记一" })).toBeVisible({ timeout: 10000 });

  // Failed import shows error row and can be dismissed cleanly.
  const badBuf = Buffer.from("not-a-valid-zip-payload-1234567890");
  const badCreate = await page.request.post(`${app.url}/api/v1/imports`, {
    data: { source: "obsidian", totalBytes: badBuf.length, partSize: 1024, parentId, title: "BrokenVault" },
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(badCreate.status()).toBe(201);
  const badJob = await badCreate.json() as { id: string };
  await page.request.put(`${app.url}/api/v1/imports/${badJob.id}/parts/0`, {
    data: badBuf,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" },
  });
  await page.request.post(`${app.url}/api/v1/imports/${badJob.id}/complete`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  const badRow = page.locator(`[data-import-id="${badJob.id}"]`);
  await expect(badRow).toContainText("失败", { timeout: 10000 });
  await badRow.click();
  await expect(page.locator(`[data-import-view="${badJob.id}"] [role="alert"]`)).toBeVisible();
  await page.getByRole("button", { name: "关闭并移除提示" }).click();
  await expect(badRow).toBeHidden();
});

test("Issue #24：侧边栏拖入本地文件夹与 GBK .txt / 代码文件，保留目录层级并跳过图片噪声", async ({ page, app }) => {
  await register(page, app, "folder_drop_ui");

  // Simulate dropping a folder tree via webkitGetAsEntry on the sidebar root
  await page.evaluate(() => {
    const sidebarScroll = document.querySelector(".sidebar__scroll");
    if (!sidebarScroll) throw new Error("sidebar scroll container not found");

    // GBK bytes for "远古日记\r\n# 保持原样"
    const gbkBytes = new Uint8Array([
      0xd4, 0xb6, 0xb9, 0xc5, 0xc8, 0xd5, 0xbc, 0xc7,
      0x0d, 0x0a,
      0x23, 0x20, 0xb1, 0xa3, 0xb3, 0xd6, 0xd4, 0xad, 0xd1, 0xf9,
    ]);
    const txtFile = new File([gbkBytes], "老笔记.txt", { type: "text/plain" });
    const sqlFile = new File(["SELECT 1;\n"], "init.sql", { type: "text/plain" });
    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00])], "shot.png", { type: "image/png" });
    const dsStore = new File(["junk"], ".DS_Store");

    const fileEntry = (name: string, file: File) => ({
      isFile: true,
      isDirectory: false,
      name,
      file: (cb: (f: File) => void) => cb(file),
    });
    const dirEntry = (name: string, children: unknown[]) => ({
      isFile: false,
      isDirectory: true,
      name,
      createReader: () => {
        let sent = false;
        return {
          readEntries: (cb: (list: unknown[]) => void) => {
            if (sent) cb([]);
            else { sent = true; cb(children); }
          },
        };
      },
    });

    const rootDir = dirEntry("远古笔记", [
      dsStore ? fileEntry(".DS_Store", dsStore) : null,
      fileEntry("shot.png", pngFile),
      dirEntry("2016", [fileEntry("老笔记.txt", txtFile)]),
      fileEntry("init.sql", sqlFile),
    ].filter(Boolean));

    const dt = {
      types: ["Files"],
      files: [txtFile, sqlFile, pngFile],
      items: [{ kind: "file", webkitGetAsEntry: () => rootDir }],
      dropEffect: "copy",
    };

    const dropEvt = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvt, "dataTransfer", { value: dt });
    sidebarScroll.dispatchEvent(dropEvt);
  });

  await expect(page.locator(".tree-row__label", { hasText: "远古笔记" })).toBeVisible({ timeout: 10000 });
  await expect(page.getByRole("status", { name: "All changes saved", exact: true })).toHaveCount(1, { timeout: 10000 });

  const pagesRes = await page.request.get(`${app.url}/api/records/personal/pages`);
  const allPages = (await pagesRes.json()).map((r: { value: Record<string, unknown> }) => r.value);
  const titleOf = (p: Record<string, unknown>) =>
    ((p.title_content as Array<{ text?: string }> | undefined) ?? []).map((r) => r.text ?? "").join("");
  const byTitle = new Map(allPages.map((p: Record<string, unknown>) => [titleOf(p), p]));

  expect(byTitle.has("远古笔记")).toBe(true);
  expect(byTitle.has("2016")).toBe(true);
  expect(byTitle.has("老笔记")).toBe(true);
  expect(byTitle.has("init.sql")).toBe(true);
  expect(byTitle.has("shot.png")).toBe(false);
  expect((byTitle.get("2016") as Record<string, unknown>).parent_id).toBe((byTitle.get("远古笔记") as Record<string, unknown>).id);
  expect((byTitle.get("老笔记") as Record<string, unknown>).parent_id).toBe((byTitle.get("2016") as Record<string, unknown>).id);

  const blocksRes = await page.request.get(`${app.url}/api/records/personal/blocks`);
  const allBlocks = (await blocksRes.json()).map((r: { value: Record<string, unknown> }) => r.value);
  const txtBlocks = allBlocks
    .filter((b: Record<string, unknown>) => b.page === (byTitle.get("老笔记") as Record<string, unknown>).id)
    .sort((a: Record<string, unknown>, b: Record<string, unknown>) => Number(a.order) - Number(b.order));
  expect(txtBlocks.map((b: Record<string, unknown>) => [
    b.kind,
    ((b.content as Array<{ text?: string }>) ?? []).map((r) => r.text ?? "").join(""),
  ])).toEqual([
    ["text", "远古日记"],
    ["text", "# 保持原样"],
  ]);

  const sqlBlock = allBlocks.find((b: Record<string, unknown>) => b.page === (byTitle.get("init.sql") as Record<string, unknown>).id);
  expect(sqlBlock?.kind).toBe("code");
  expect(sqlBlock?.language).toBe("sql");
});

test("Issue #24：导入向导选择本地文件夹走预览、跳过统计、上传与建树闭环", async ({ page, app }) => {
  await register(page, app, "folder_wizard_ui");
  await openData(page);

  const dialog = settings(page);
  const folderEntry = dialog.locator('[data-setting="import-folder"]');
  await expect(folderEntry).toBeVisible();
  await folderEntry.click();
  await expect(dialog.getByRole("group", { name: "导入本地文件 / 文件夹", exact: true })).toBeVisible();

  await page.evaluate(() => {
    const input = document.querySelector('.import-wizard input[type="file"][webkitdirectory]');
    if (!(input instanceof HTMLInputElement)) throw new Error("folder input not found");
    const transfer = new DataTransfer();
    const gbkBytes = new Uint8Array([0xd4, 0xb6, 0xb9, 0xc5, 0xb1, 0xca, 0xbc, 0xc7]); // 远古笔记
    const items: Array<{ name: string; rel: string; body: BlobPart }> = [
      { name: ".DS_Store", rel: "旧资料/.DS_Store", body: "junk" },
      { name: "封面.png", rel: "旧资料/封面.png", body: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00]) },
      { name: "记录.txt", rel: "旧资料/2015/记录.txt", body: gbkBytes },
      { name: "index.php", rel: "旧资料/脚本/index.php", body: "<?php echo 42;\n" },
      { name: "指南.html", rel: "旧资料/指南.html", body: "<html><body><h1>网页说明</h1><p>内容正文</p></body></html>" },
    ];
    for (const item of items) {
      const file = new File([item.body], item.name);
      Object.defineProperty(file, "webkitRelativePath", { value: item.rel });
      transfer.items.add(file);
    }
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });

  await expect(dialog.getByText("旧资料/", { exact: true })).toBeVisible({ timeout: 10000 });
  await expect(dialog.getByText(/2 篇笔记 \/ 文本 · 1 个代码文件/)).toBeVisible();
  await expect(dialog.getByText(/已跳过 1 个非文本文件/)).toBeVisible();

  await dialog.getByRole("button", { name: "开始导入", exact: true }).click();
  await expect(dialog.getByText(/导入完成：6 个页面/)).toBeVisible({ timeout: 20000 });
  await dialog.getByRole("button", { name: /打开「旧资料」/ }).click();
  await expect(dialog).toBeHidden();

  const pagesRes = await page.request.get(`${app.url}/api/records/personal/pages`);
  const titles = (await pagesRes.json()).map(
    (row: { value: { title_content?: { text?: string }[] } }) =>
      row.value.title_content?.map((run) => run.text ?? "").join(""),
  );
  expect(titles).toContain("旧资料");
  expect(titles).toContain("2015");
  expect(titles).toContain("记录");
  expect(titles).toContain("index.php");
  expect(titles).toContain("指南");
  expect(titles).not.toContain("封面.png");
});
