import { test, expect, type Locator, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "Json-format-password-2026";
const MOD = process.platform === "darwin" ? "Meta" : "Control";

const SAMPLE_HTML_AND_URL =
  '{"query":[],"body":{"title":"测试版本1","content":"<div>测试测试</div><div>测试测试</div><div><font color=\\"#ff3849\\">测试测试测试测试</font></div><div><b>测试测试</b></div><div><i>测试测试</i></div><div><u>测试测试</u></div>","version":"1.0.1","channel":1,"enabled":1,"force_update":0,"download_url":"https://evcharge.hainancce.com:8100/hncce_supervise_front/#/orgInfo/orgAccess?userId=a7dff3bc4b6b4753b51f221247cd94d6","id":1}}';

const SAMPLE_UNICODE_ZH =
  '{"msg":"\\u6d4b\\u8bd5\\u4e2d\\u6587","nested":{"arr":["\\u5c0f\\u9ed1\\u7b14\\u8bb0",1,true]}}';

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-json-format-"));
  const prevLimit = process.env.REGISTER_RATE_LIMIT_PER_10MIN;
  process.env.REGISTER_RATE_LIMIT_PER_10MIN = "100";
  try {
    server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
  } finally {
    if (prevLimit === undefined) delete process.env.REGISTER_RATE_LIMIT_PER_10MIN;
    else process.env.REGISTER_RATE_LIMIT_PER_10MIN = prevLimit;
  }
});

test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-json-format-/);
    await rm(target, { recursive: true, force: true });
  }
});

async function openPage(page: Page, handle: string, title: string) {
  await page.goto(server.url);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="displayName"]').fill(handle);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(page.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "New page", exact: true }).first().click();
  const titleField = page.getByRole("textbox", { name: "Page title", exact: true });
  await titleField.fill(title);
  await page.waitForFunction(() => {
    const id = new URL(window.location.href).searchParams.get("page");
    return id ? (window as { __collabSession?: (page: string) => boolean }).__collabSession?.(id) : false;
  });
}

async function pastePlainText(locator: Locator, text: string) {
  await locator.click();
  await locator.evaluate((element, value) => {
    const data = new DataTransfer();
    data.setData("text/plain", value);
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
}

const selectIn = (editable: Locator, start: number, end: number) =>
  editable.evaluate((element, { start, end }) => {
    const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let at = 0;
    let started = false;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = node.textContent?.length ?? 0;
      if (!started && start <= at + length) { range.setStart(node, start - at); started = true; }
      if (end <= at + length) { range.setEnd(node, end - at); break; }
      at += length;
    }
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }, { start, end });

test("format toolbar hides JSON button on non-JSON and formats whole paragraph with HTML + URL + undo/redo", async ({ page }) => {
  await openPage(page, "jsonwhole", "JSON Whole Paragraph");
  const paragraph = page.locator('.block--text .block__editable[contenteditable="true"]').first();
  await paragraph.click();
  await paragraph.pressSequentially('hello 12345 true "quoted"');

  // Plain word / number / quoted string never trigger the JSON button.
  await selectIn(paragraph, 0, 5);
  const toolbar = page.getByRole("toolbar", { name: "Text formatting" });
  await expect(toolbar).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "格式化 JSON" })).toHaveCount(0);

  await selectIn(paragraph, 6, 11);
  await expect(toolbar).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "格式化 JSON" })).toHaveCount(0);

  await selectIn(paragraph, 17, 25);
  await expect(toolbar).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "格式化 JSON" })).toHaveCount(0);

  // Replace paragraph with Sample 1 (embedded HTML, escaped quotes, auto-linked URL).
  await page.keyboard.press(`${MOD}+a`);
  await page.keyboard.press("Backspace");
  await pastePlainText(paragraph, SAMPLE_HTML_AND_URL);
  await expect(paragraph.locator("a")).toHaveCount(1);

  const length = (await paragraph.textContent())?.length ?? 0;
  await selectIn(paragraph, 0, length);
  const formatBtn = toolbar.getByRole("button", { name: "格式化 JSON" });
  await expect(formatBtn).toBeVisible();

  await formatBtn.click();

  // Whole paragraph becomes a syntax-highlighted JSON code block.
  const codeBlock = page.locator(".block--code").first();
  await expect(codeBlock).toBeVisible();
  await expect(codeBlock.locator(".block__code-lang")).toContainText("JSON");
  const codeEditable = codeBlock.locator(".block__editable");
  await expect(codeEditable).toContainText('"title": "测试版本1"');
  await expect(codeEditable).toContainText('color=\\"#ff3849\\"');
  await expect(codeEditable).toContainText("https://evcharge.hainancce.com:8100/hncce_supervise_front/#/orgInfo/orgAccess?userId=a7dff3bc4b6b4753b51f221247cd94d6");
  await expect(codeEditable.locator(".hljs-attr").first()).toBeVisible();

  // Undo restores the original paragraph; redo restores the JSON code block.
  await page.keyboard.press(`${MOD}+z`);
  await expect(page.locator(".block--code")).toHaveCount(0);
  await expect(page.locator(".block--text .block__editable").first()).toContainText('"download_url"');

  await page.keyboard.press(`${MOD}+Shift+z`);
  await expect(page.locator(".block--code")).toHaveCount(1);
});

test("format toolbar splits partial selection and decodes Unicode Chinese escapes", async ({ page }) => {
  await openPage(page, "jsonpartial", "JSON Partial Split");
  const paragraph = page.locator('.block--text .block__editable[contenteditable="true"]').first();
  const prefix = "接口返回：";
  const suffix = " 结束备注";
  await pastePlainText(paragraph, `${prefix}${SAMPLE_UNICODE_ZH}${suffix}`);

  await selectIn(paragraph, prefix.length, prefix.length + SAMPLE_UNICODE_ZH.length);
  const toolbar = page.getByRole("toolbar", { name: "Text formatting" });
  const formatBtn = toolbar.getByRole("button", { name: "格式化 JSON" });
  await expect(formatBtn).toBeVisible();
  await formatBtn.click();

  await expect(page.locator(".block")).toHaveCount(3);
  await expect(page.locator(".block").nth(0)).toHaveClass(/block--text/);
  await expect(page.locator(".block").nth(0).locator(".block__editable")).toHaveText("接口返回：");
  await expect(page.locator(".block").nth(1)).toHaveClass(/block--code/);
  const codeEditable = page.locator(".block").nth(1).locator(".block__editable");
  await expect(codeEditable).toContainText('"msg": "测试中文"');
  await expect(codeEditable).toContainText('"小黑笔记"');
  await expect(page.locator(".block").nth(2)).toHaveClass(/block--text/);
  await expect(page.locator(".block").nth(2).locator(".block__editable")).toHaveText(" 结束备注");

  // Single undo restores the original combined paragraph.
  await page.keyboard.press(`${MOD}+z`);
  await expect(page.locator(".block--code")).toHaveCount(0);
  await expect(page.locator(".block").first().locator(".block__editable")).toHaveText(`${prefix}${SAMPLE_UNICODE_ZH}${suffix}`);
});

test("JSON code block top bar formats in place, handles invalid JSON, and hides for other languages", async ({ page }) => {
  await openPage(page, "jsoncodebar", "JSON Code Block Bar");
  const first = page.locator('.block--text .block__editable[contenteditable="true"]').first();
  await first.click();
  await first.pressSequentially("```json ");

  const codeBlock = page.locator(".block--code").first();
  await expect(codeBlock).toBeVisible();
  const formatBtn = codeBlock.getByRole("button", { name: "格式化 JSON" });
  await expect(formatBtn).toBeVisible();
  await expect(formatBtn).toBeDisabled();

  const codeEditable = codeBlock.locator(".block__editable");
  await pastePlainText(codeEditable, SAMPLE_UNICODE_ZH);
  await expect(formatBtn).toBeEnabled();

  await formatBtn.click();
  await expect(codeEditable).toContainText('"msg": "测试中文"');
  await expect(codeEditable).toContainText('"小黑笔记"');
  await expect(page.getByText("已格式化 JSON")).toBeVisible();

  // Clicking again on already formatted JSON reports it cleanly.
  await formatBtn.click();
  await expect(page.getByText("JSON 已是标准格式")).toBeVisible();

  // Undo restores the unformatted Unicode JSON.
  await page.keyboard.press(`${MOD}+z`);
  await expect(codeEditable).toContainText("\\u6d4b\\u8bd5\\u4e2d\\u6587");

  // Invalid JSON shows clear error feedback without corrupting content.
  await codeEditable.click();
  await page.keyboard.press(`${MOD}+a`);
  await page.keyboard.press("Backspace");
  await pastePlainText(codeEditable, '{"broken": ');
  await formatBtn.click();
  await expect(page.getByText("当前内容不是合法 JSON")).toBeVisible();
  await expect(codeEditable).toHaveText('{"broken": ');

  // Switching language away from JSON hides the format button.
  await codeBlock.locator(".block__code-lang").click();
  await page.getByRole("option", { name: "Plain text", exact: true }).click();
  await expect(codeBlock.getByRole("button", { name: "格式化 JSON" })).toHaveCount(0);
});
