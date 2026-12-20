import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-plantuml-browser-"));
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
});
test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-plantuml-browser-/);
    await rm(target, { recursive: true, force: true });
  }
});

async function register(page: Page, handle: string) {
  await page.goto(server.url);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="displayName"]').fill(handle);
  await page.locator('input[name="password"]').fill("Plantuml-test-password-2026");
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(page.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();
}

test("a plantuml code block draws sequence & Viz-laid-out class diagrams and keeps edits & errors safe", async ({ page }) => {
  await register(page, "plantuml-user");
  await page.getByRole("button", { name: "New page", exact: true }).first().click();
  const paragraph = page.locator('.block__editable[contenteditable="true"]').first();
  await paragraph.click();
  await paragraph.pressSequentially("```uml ");
  const code = page.locator(".block--code").first();
  await expect(code.getByRole("combobox", { name: "Code language" })).toContainText("PlantUML");

  // Class diagram exercises Viz.js (Graphviz dot) inside @plantuml/core.
  const editable = code.locator('.block__editable[contenteditable="true"]');
  const sourceToggle = code.getByRole("button", { name: "源码", exact: true });
  await editable.pressSequentially("@startuml\nclass Author\nclass Note\nAuthor --> Note\n@enduml");
  const diagram = code.locator(".plantuml svg");
  await expect(diagram).toBeVisible({ timeout: 30000 });
  await expect(diagram).toContainText("Author");
  await expect(diagram).toContainText("Note");

  // Leaving focus collapses the source so only the rendered PlantUML diagram stays visible.
  await page.locator(".doc__title").first().click();
  await expect(diagram).toBeVisible();
  await expect(code.locator(".block__editable")).toHaveCount(0);
  await expect(sourceToggle).toHaveAttribute("aria-pressed", "false");

  // Clicking the source toggle re-opens the source for editing and redraws on change.
  await sourceToggle.click();
  await expect(editable).toBeVisible();
  await expect(editable).toBeFocused();
  await page.keyboard.press("ControlOrMeta+a");
  await editable.pressSequentially("@startuml\nclass Author\nclass Memo\nAuthor --> Memo\n@enduml");
  await expect(diagram).toContainText("Memo", { timeout: 20000 });

  // Broken syntax shows our clean error indicator without losing editability.
  await editable.click();
  await page.keyboard.press("ControlOrMeta+a");
  await editable.pressSequentially("@startuml\nclass {\n@enduml");
  await expect(code.locator(".plantuml__error")).toBeVisible({ timeout: 20000 });
  await expect(editable).toBeEditable();
});

test("a shared page and offline HTML export render PlantUML diagrams for guests", async ({ page, browser }) => {
  await register(page, "plantuml-share");
  await page.getByRole("button", { name: "New page", exact: true }).first().click();
  await expect(page).toHaveURL(/page=/);
  const pageId = new URL(page.url()).searchParams.get("page")!;
  const paragraph = page.locator('.block__editable[contenteditable="true"]').first();
  await paragraph.click();
  await paragraph.pressSequentially("```plantuml ");
  const code = page.locator(".block--code").first();
  await code.locator('.block__editable[contenteditable="true"]').pressSequentially("@startuml\n读者 -> 笔记: 打开分享页\n笔记 --> 读者: 出图\n@enduml");
  await code.locator(".plantuml svg").waitFor({ timeout: 30000 });

  await expect.poll(async () => {
    const drawn = await code.locator('.block__editable[contenteditable="true"]').innerText();
    const rows = await (await page.request.get(`${server.url}/api/records/personal/blocks`)).json();
    return rows.some((row: { value: { kind?: string; language?: string; page?: string; content?: { text?: string }[] } }) =>
      row.value.page === pageId && row.value.kind === "code" && row.value.language === "plantuml" &&
      (row.value.content ?? []).map((run) => run.text ?? "").join("") === drawn);
  }, { timeout: 15000 }).toBe(true);

  let status = 0;
  let body: { url?: string } = {};
  await expect.poll(async () => {
    const reply = await page.request.post(`${server.url}/api/shares`, { data: { pageId } });
    status = reply.status();
    body = await reply.json().catch(() => ({}));
    return status;
  }, { timeout: 10000 }).toBe(201);
  const token = String(body.url).replace("/s/", "");

  const guest = await browser.newContext();
  const reader = await guest.newPage();
  await reader.goto(`${server.url}/s/${token}`);
  const diagram = reader.locator(".plantuml svg");
  await expect(diagram).toBeVisible({ timeout: 30000 });
  await expect(diagram).toContainText("读者");
  await expect(reader.locator('.block__editable[contenteditable="true"]')).toHaveCount(0);
  await expect(reader.locator(".block--code .block__editable")).toHaveCount(0);
  const readerToggle = reader.locator(".block--code").first().getByRole("button", { name: "源码", exact: true });
  await readerToggle.click();
  await expect(reader.locator(".block--code .block__editable")).toBeVisible();
  await expect(reader.locator(".block--code .block__editable")).toContainText("@startuml");
  await readerToggle.click();
  await expect(reader.locator(".block--code .block__editable")).toHaveCount(0);
  await guest.close();

  // Also verify offline HTML export embeds pre-rendered PlantUML SVG cleanly.
  await page.getByRole("button", { name: "More page actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "导出…", exact: true }).click();
  await page.getByRole("radio", { name: "HTML" }).click();
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出", exact: true }).last().click();
  const download = await downloadPromise;
  const htmlPath = await download.path();
  const html = await readFile(htmlPath!, "utf8");

  const offlineContext = await browser.newContext({ javaScriptEnabled: false });
  const preview = await offlineContext.newPage();
  try {
    await preview.setContent(html);
    const svg = preview.locator(".plantuml .plantuml__host svg").first();
    await expect(svg).toBeVisible();
    await expect(svg).toContainText("读者");
    await expect(preview.locator("details.plantuml__source")).toHaveCount(1);
  } finally {
    await offlineContext.close();
  }
});
