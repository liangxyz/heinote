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

const SAMPLE_MULTILINE_JSON = `{
  "query": [],
  "body": {
    "title": "测试版本1",
    "content": "<div>测试测试</div><div>测试测试</div><div><font color=\\"#ff3849\\">测试测试测试测试</font></div><div><b>测试测试</b></div><div><i>测试测试</i></div><div><u>测试测试</u></div>",
    "version": "1.0.1",
    "channel": 1,
    "enabled": 1,
    "force_update": 0,
    "download_url": "https://example.invalid/app/#/orgInfo/orgAccess?userId=demo123456",
    "id": 1
  }
}`;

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

async function readDomSelection(page: Page) {
  return page.evaluate(() => {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed) {
      return { text: "", blockCount: 0, startBlockIndex: -1, endBlockIndex: -1, clientRects: 0, includesCode: false };
    }
    const range = sel.getRangeAt(0);
    const editables = [...document.querySelectorAll<HTMLElement>(".blocks .block__editable")];
    const touched = editables
      .map((el, index) => ({ el, index }))
      .filter(({ el }) => {
        try { return range.intersectsNode(el); } catch { return false; }
      });
    return {
      text: sel.toString(),
      blockCount: touched.length,
      startBlockIndex: touched[0]?.index ?? -1,
      endBlockIndex: touched.at(-1)?.index ?? -1,
      clientRects: range.getClientRects().length,
      includesCode: touched.some(({ el }) => Boolean(el.closest(".block--code"))),
    };
  });
}

test("multi-paragraph pasted JSON supports smooth cross-block mouse drag, link-start drag, formatting, and single-step undo", async ({ page }) => {
  await openPage(page, "jsonmulti", "JSON Multi Paragraph");
  const first = page.locator('.block--text .block__editable[contenteditable="true"]').first();
  await pastePlainText(first, SAMPLE_MULTILINE_JSON);

  const blocks = page.locator(".block--text .block__editable");
  await expect(blocks).toHaveCount(13);

  const toolbar = page.getByRole("toolbar", { name: "Text formatting" });
  const formatBtn = toolbar.getByRole("button", { name: "格式化 JSON" });

  // 1. Top-down mouse drag from left of `{` down past the bottom of the last `}`
  //    (still near left edge) selects all 13 lines including the final `}`.
  const b0 = (await blocks.nth(0).boundingBox())!;
  const bLast = (await blocks.nth(12).boundingBox())!;
  await page.mouse.move(b0.x + 1, b0.y + b0.height / 2);
  await page.mouse.down();
  await page.mouse.move(b0.x + 2, bLast.y + bLast.height + 16, { steps: 10 });
  await page.mouse.up();
  await expect(toolbar).toBeVisible();
  await expect(formatBtn).toBeVisible();
  const topDownSel = await readDomSelection(page);
  expect(topDownSel.blockCount).toBe(13);
  expect(topDownSel.startBlockIndex).toBe(0);
  expect(topDownSel.endBlockIndex).toBe(12);
  expect(topDownSel.clientRects).toBeGreaterThanOrEqual(13);
  expect(topDownSel.text).toContain('"download_url"');
  expect(topDownSel.text.trim()).toMatch(/^\{/);
  expect(topDownSel.text.trim()).toMatch(/\}$/);

  // 2. Re-dragging from inside an already-selected region (bottom-up past the
  //    top of `{`) cleanly re-selects all 13 lines without leaking into page title.
  const b0Again = (await blocks.nth(0).boundingBox())!;
  const bLastAgain = (await blocks.nth(12).boundingBox())!;
  await page.mouse.move(bLastAgain.x + 40, bLastAgain.y + bLastAgain.height / 2);
  await page.mouse.down();
  await page.mouse.move(bLastAgain.x + 40, b0Again.y - 12, { steps: 10 });
  await page.mouse.up();
  await expect(toolbar).toBeVisible();
  await expect(formatBtn).toBeVisible();
  const bottomUpSel = await readDomSelection(page);
  expect(bottomUpSel.blockCount).toBe(13);
  expect(bottomUpSel.startBlockIndex).toBe(0);
  expect(bottomUpSel.endBlockIndex).toBe(12);
  expect(bottomUpSel.clientRects).toBeGreaterThanOrEqual(13);
  expect(bottomUpSel.text).toContain('"content"');
  expect(bottomUpSel.text.trim()).toMatch(/^\{/);
  expect(bottomUpSel.text.trim()).toMatch(/\}$/);

  // 2b. Middle-row downward drag (from `"content"` to `}`) and triple-click then re-drag.
  const bContent = (await blocks.nth(4).boundingBox())!;
  await page.mouse.move(bContent.x + 12, bContent.y + bContent.height / 2);
  await page.mouse.down();
  await page.mouse.move(bLastAgain.x + 40, bLastAgain.y + bLastAgain.height / 2, { steps: 8 });
  await page.mouse.up();
  const midDownSel = await readDomSelection(page);
  expect(midDownSel.blockCount).toBe(9);
  expect(midDownSel.startBlockIndex).toBe(4);
  expect(midDownSel.endBlockIndex).toBe(12);
  expect(midDownSel.text).toContain('"version"');
  expect(midDownSel.text).toContain("}");

  // Triple-click `"content"` row, then re-drag upward to `{`.
  await page.mouse.click(bContent.x + 24, bContent.y + bContent.height / 2, { clickCount: 3 });
  await page.mouse.move(bContent.x + 24, bContent.y + bContent.height / 2);
  await page.mouse.down();
  await page.mouse.move(b0Again.x + 1, b0Again.y + b0Again.height / 2, { steps: 8 });
  await page.mouse.up();
  const tripleRedragSel = await readDomSelection(page);
  expect(tripleRedragSel.blockCount).toBeGreaterThanOrEqual(4);
  expect(tripleRedragSel.startBlockIndex).toBe(0);
  expect(tripleRedragSel.text).toContain('"query"');

  // 3. Starting a drag on an autolinked `<a>` URL inside a paragraph crosses
  //    into neighboring blocks instead of trapping the user in a single line.
  const urlRow = blocks.nth(9);
  const urlLink = urlRow.locator("a").first();
  await expect(urlLink).toBeVisible();
  const linkBox = (await urlLink.boundingBox())!;
  const b0Link = (await blocks.nth(0).boundingBox())!;
  await page.mouse.move(linkBox.x + 12, linkBox.y + linkBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(b0Link.x + 1, b0Link.y + b0Link.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect(toolbar).toBeVisible();
  const linkDragSel = await readDomSelection(page);
  expect(linkDragSel.blockCount).toBeGreaterThanOrEqual(8);
  expect(linkDragSel.text).toContain('"title"');

  // 4. Drag-select the full 13 lines and click "格式化 JSON" -> single JSON code block.
  const topBox = (await blocks.nth(0).boundingBox())!;
  const bottomBox = (await blocks.nth(12).boundingBox())!;
  await page.mouse.move(topBox.x + 1, topBox.y + topBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(bottomBox.x + 40, bottomBox.y + bottomBox.height / 2, { steps: 10 });
  await page.mouse.up();
  await expect(formatBtn).toBeVisible();
  await formatBtn.click();

  await expect(page.locator(".block")).toHaveCount(1);
  const codeBlock = page.locator(".block--code").first();
  await expect(codeBlock).toBeVisible();
  await expect(codeBlock.locator(".block__code-lang")).toContainText("JSON");
  const codeEditable = codeBlock.locator('.block__editable[contenteditable="true"]');
  await expect(codeEditable).toContainText('"title": "测试版本1"');
  await expect(codeEditable).toContainText('color=\\"#ff3849\\"');
  await expect(codeEditable).toContainText("https://example.invalid/app/#/orgInfo/orgAccess?userId=demo123456");
  await expect(codeEditable.locator(".hljs-attr").first()).toBeVisible();

  // 5. Single undo restores all 13 original paragraphs (editable again); redo restores the JSON code block.
  await page.keyboard.press(`${MOD}+z`);
  await expect(page.locator(".block--code")).toHaveCount(0);
  await expect(page.locator('.block--text .block__editable[contenteditable="true"]')).toHaveCount(13);

  await page.keyboard.press(`${MOD}+Shift+z`);
  await expect(page.locator(".block--code")).toHaveCount(1);
});

test("bottom-up drag over multi-paragraph JSON directly below a code block selects only the JSON paragraphs", async ({ page }) => {
  await openPage(page, "jsonbelowcode", "JSON Below Code Block");
  const first = page.locator('.block--text .block__editable[contenteditable="true"]').first();
  await first.click();
  await first.pressSequentially("```json ");
  const codeBlock = page.locator(".block--code").first();
  await expect(codeBlock).toBeVisible();
  const codeEditable = codeBlock.locator(".block__editable");
  await pastePlainText(codeEditable, '{"upper": true}');
  await page.keyboard.press(`${MOD}+Enter`);

  const firstPara = page.locator('.block--text .block__editable[contenteditable="true"]').first();
  await expect(firstPara).toBeVisible();
  await pastePlainText(firstPara, SAMPLE_MULTILINE_JSON);

  const textBlocks = page.locator(".block--text .block__editable");
  await expect(textBlocks).toHaveCount(13);

  // Drag upward from last `}` (to the right of `}`) up to the top edge of `{`
  // (in the gap just below the code block): must capture all 13 paragraphs
  // without pulling the code block above into the selection.
  const openBraceBox = (await textBlocks.nth(0).boundingBox())!;
  const closeBraceBox = (await textBlocks.nth(12).boundingBox())!;
  await page.mouse.move(closeBraceBox.x + 48, closeBraceBox.y + closeBraceBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(closeBraceBox.x + 48, openBraceBox.y - 3, { steps: 12 });
  await page.mouse.up();

  const sel = await readDomSelection(page);
  expect(sel.includesCode).toBe(false);
  expect(sel.blockCount).toBe(13);
  expect(sel.text.trim()).toMatch(/^\{/);
  expect(sel.text.trim()).toMatch(/\}$/);

  const toolbar = page.getByRole("toolbar", { name: "Text formatting" });
  const formatBtn = toolbar.getByRole("button", { name: "格式化 JSON" });
  await expect(toolbar).toBeVisible();
  await expect(formatBtn).toBeVisible();
  await formatBtn.click();

  await expect(page.locator(".block--code")).toHaveCount(2);
  await expect(page.locator(".block--code").nth(0).locator(".block__editable")).toContainText('"upper": true');
  await expect(page.locator(".block--code").nth(1).locator(".block__editable")).toContainText('"title": "测试版本1"');
});

test("cross-block drag selection supports bold, color, copy, cut, typing replace, paste replace, and clean click-to-edit restore", async ({ page }) => {
  await openPage(page, "jsoncrossops", "Cross Block Operations");
  const first = page.locator('.block--text .block__editable[contenteditable="true"]').first();
  await pastePlainText(first, "Alpha first line\nBravo second line\nCharlie third line");

  const blocks = page.locator(".block--text .block__editable");
  await expect(blocks).toHaveCount(3);
  const toolbar = page.getByRole("toolbar", { name: "Text formatting" });

  // 1. Drag across all 3 blocks and apply Bold + Text color from toolbar; selection stays cross-block.
  const b0 = (await blocks.nth(0).boundingBox())!;
  const b2 = (await blocks.nth(2).boundingBox())!;
  await page.mouse.move(b2.x + b2.width - 6, b2.y + b2.height / 2);
  await page.mouse.down();
  await page.mouse.move(b0.x + 1, b0.y + b0.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect(toolbar).toBeVisible();
  const initialSel = await readDomSelection(page);
  expect(initialSel.blockCount).toBe(3);

  await toolbar.getByRole("button", { name: "Bold", exact: true }).click();
  await expect(blocks.nth(0).locator("strong")).toContainText("Alpha");
  await expect(blocks.nth(1).locator("strong")).toContainText("Bravo");
  await expect(blocks.nth(2).locator("strong")).toContainText("Charlie");
  const afterBoldSel = await readDomSelection(page);
  expect(afterBoldSel.blockCount).toBe(3);

  await toolbar.getByRole("button", { name: "Text color", exact: true }).click();
  await page.getByRole("menuitem", { name: "红色", exact: true }).click();
  await expect(blocks.nth(0).locator('[data-color="red"]')).toContainText("Alpha");
  await expect(blocks.nth(2).locator('[data-color="red"]')).toContainText("Charlie");

  // 2. Copy event writes full multi-block plain text while cross-block selection is held.
  const copiedText = await page.evaluate(() => {
    const blocksEl = document.querySelector<HTMLElement>(".blocks")!;
    const data = new DataTransfer();
    blocksEl.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }));
    return data.getData("text/plain");
  });
  expect(copiedText).toContain("Alpha first line");
  expect(copiedText).toContain("Bravo second line");
  expect(copiedText).toContain("Charlie third line");

  // 3. Single click inside a block immediately restores contenteditable="true" and accepts typing.
  const b1 = (await blocks.nth(1).boundingBox())!;
  await page.mouse.click(b1.x + b1.width - 4, b1.y + b1.height / 2);
  await expect(page.locator('.block--text .block__editable[contenteditable="true"]')).toHaveCount(3);
  await page.keyboard.type("!");
  await expect(blocks.nth(1)).toContainText("Bravo second line!");

  // 4. Drag across lines 0..1 and replace by typing -> collapses to 2 blocks, restores live editing, and undoes cleanly.
  const b0b = (await blocks.nth(0).boundingBox())!;
  const b1b = (await blocks.nth(1).boundingBox())!;
  await page.mouse.move(b0b.x + 2, b0b.y + b0b.height / 2);
  await page.mouse.down();
  await page.mouse.move(b1b.x + b1b.width - 4, b1b.y + b1b.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.press("X");
  await expect(blocks).toHaveCount(2);
  await expect(blocks.nth(0)).toContainText("X");
  await expect(page.locator('.block--text .block__editable[contenteditable="true"]')).toHaveCount(2);

  // Undo restores all 3 blocks.
  await page.keyboard.press(`${MOD}+z`);
  await expect(blocks).toHaveCount(3);

  // 5. Cut event across lines 1..2 copies text and deletes selected span cleanly.
  const b1c = (await blocks.nth(1).boundingBox())!;
  const b2c = (await blocks.nth(2).boundingBox())!;
  await page.mouse.move(b1c.x + 2, b1c.y + b1c.height / 2);
  await page.mouse.down();
  await page.mouse.move(b2c.x + b2c.width - 4, b2c.y + b2c.height / 2, { steps: 8 });
  await page.mouse.up();
  const cutText = await page.evaluate(() => {
    const blocksEl = document.querySelector<HTMLElement>(".blocks")!;
    const data = new DataTransfer();
    blocksEl.dispatchEvent(new ClipboardEvent("cut", { clipboardData: data, bubbles: true, cancelable: true }));
    return data.getData("text/plain");
  });
  expect(cutText).toContain("Bravo second line");
  expect(cutText).toContain("Charlie third line");
  await expect(blocks).toHaveCount(2);
  await expect(page.locator('.block--text .block__editable[contenteditable="true"]')).toHaveCount(2);

  // 6. Undo restores 3 blocks, then drag across lines 1..2 and paste over cross-block selection replaces cleanly.
  await page.keyboard.press(`${MOD}+z`);
  await expect(blocks).toHaveCount(3);
  const b1d = (await blocks.nth(1).boundingBox())!;
  const b2d = (await blocks.nth(2).boundingBox())!;
  await page.mouse.move(b2d.x + b2d.width - 4, b2d.y + b2d.height / 2);
  await page.mouse.down();
  await page.mouse.move(b1d.x + 2, b1d.y + b1d.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.evaluate(() => {
    const blocksEl = document.querySelector<HTMLElement>(".blocks")!;
    const data = new DataTransfer();
    data.setData("text/plain", "Pasted replacement");
    blocksEl.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(blocks).toHaveCount(2);
  await expect(blocks.nth(1)).toContainText("Pasted replacement");
  await expect(page.locator('.block--text .block__editable[contenteditable="true"]')).toHaveCount(2);
});

test("multi-paragraph partial JSON selection preserves prefix and suffix text and undoes cleanly", async ({ page }) => {
  await openPage(page, "jsonmultipart", "JSON Multi Partial");
  const first = page.locator('.block--text .block__editable[contenteditable="true"]').first();
  await pastePlainText(first, '响应体：{\n  "msg": "\\u6d4b\\u8bd5\\u4e2d\\u6587"\n} 尾注说明');

  const blocks = page.locator('.block--text .block__editable[contenteditable="true"]');
  await expect(blocks).toHaveCount(3);

  await page.evaluate(() => {
    const edits = [...document.querySelectorAll<HTMLElement>(".block__editable")];
    const startNode = edits[0].firstChild!;
    const endNode = edits[2].firstChild!;
    const range = document.createRange();
    range.setStart(startNode, "响应体：".length);
    range.setEnd(endNode, 1);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  });

  const toolbar = page.getByRole("toolbar", { name: "Text formatting" });
  const formatBtn = toolbar.getByRole("button", { name: "格式化 JSON" });
  await expect(formatBtn).toBeVisible();
  await formatBtn.click();

  await expect(page.locator(".block")).toHaveCount(3);
  await expect(page.locator(".block").nth(0)).toHaveClass(/block--text/);
  await expect(page.locator(".block").nth(0).locator(".block__editable")).toHaveText("响应体：");
  await expect(page.locator(".block").nth(1)).toHaveClass(/block--code/);
  await expect(page.locator(".block").nth(1).locator(".block__editable")).toContainText('"msg": "测试中文"');
  await expect(page.locator(".block").nth(2)).toHaveClass(/block--text/);
  await expect(page.locator(".block").nth(2).locator(".block__editable")).toHaveText(" 尾注说明");

  await page.keyboard.press(`${MOD}+z`);
  await expect(page.locator(".block--code")).toHaveCount(0);
  await expect(blocks).toHaveCount(3);
  await expect(blocks.nth(0)).toHaveText("响应体：{");
  await expect(blocks.nth(2)).toHaveText("} 尾注说明");
});

test("marquee and Shift+Click multi-block selection expose 格式化 JSON in BlockMenu", async ({ page }) => {
  await openPage(page, "jsonmarquee", "JSON Marquee Menu");
  const first = page.locator('.block--text .block__editable[contenteditable="true"]').first();
  await pastePlainText(first, SAMPLE_MULTILINE_JSON);

  const blocks = page.locator('.block--text .block__editable[contenteditable="true"]');
  await expect(blocks).toHaveCount(13);

  // 1. Marquee box-select from left margin across all 13 lines.
  const b0 = (await blocks.nth(0).boundingBox())!;
  const bLast = (await blocks.nth(12).boundingBox())!;
  await page.mouse.move(b0.x - 60, b0.y + b0.height / 2);
  await page.mouse.down();
  await page.mouse.move(bLast.x + 40, bLast.y + bLast.height / 2, { steps: 10 });
  await page.mouse.up();
  await expect(page.locator(".block.is-selected")).toHaveCount(13);

  // 2. Right-click on the selected blocks opens BlockMenu with "格式化 JSON".
  const bMid = (await blocks.nth(5).boundingBox())!;
  await page.mouse.click(bMid.x + 40, bMid.y + bMid.height / 2, { button: "right" });
  const blockMenu = page.locator('.menu[role="menu"][aria-label="段落操作"]');
  await expect(blockMenu).toBeVisible();
  await expect(page.locator(".block.is-selected")).toHaveCount(13);
  const jsonMenuItem = blockMenu.getByRole("menuitem", { name: "格式化 JSON", exact: true });
  await expect(jsonMenuItem).toBeVisible();
  await jsonMenuItem.click();

  await expect(page.locator(".block")).toHaveCount(1);
  await expect(page.locator(".block--code").first().locator(".block__editable")).toContainText('"title": "测试版本1"');

  // 3. Undo restores all 13 blocks; Shift+Click + Cmd/Ctrl+/ also formats via BlockMenu.
  await page.keyboard.press(`${MOD}+z`);
  await expect(blocks).toHaveCount(13);
  await blocks.nth(0).click();
  await blocks.nth(12).click({ modifiers: ["Shift"] });
  await expect(page.locator(".block.is-selected")).toHaveCount(13);
  await page.keyboard.press(`${MOD}+/`);
  await expect(blockMenu).toBeVisible();
  await blockMenu.getByRole("menuitem", { name: "格式化 JSON", exact: true }).click();
  await expect(page.locator(".block--code")).toHaveCount(1);

  // 4. Non-JSON multi-block selection hides "格式化 JSON" in BlockMenu.
  await page.keyboard.press(`${MOD}+z`);
  await expect(blocks).toHaveCount(13);
  await blocks.nth(1).click();
  await blocks.nth(3).click({ modifiers: ["Shift"] });
  await expect(page.locator(".block.is-selected")).toHaveCount(3);
  await page.keyboard.press(`${MOD}+/`);
  await expect(blockMenu).toBeVisible();
  await expect(blockMenu.getByRole("menuitem", { name: "格式化 JSON", exact: true })).toHaveCount(0);
});
