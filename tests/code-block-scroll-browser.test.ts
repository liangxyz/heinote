import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "Code-scroll-password-2026";
const MOD = process.platform === "darwin" ? "Meta" : "Control";

function buildLongSqlFixture(sections = 80): string {
  const parts: string[] = [
    "-- Synthetic SQL schema fixture for scroll stability regression",
    "SET NAMES utf8mb4;",
    "SET FOREIGN_KEY_CHECKS = 0;",
    "",
  ];
  for (let i = 1; i <= sections; i += 1) {
    parts.push(
      `CREATE TABLE \`sample_entity_${i}\` (\n` +
      `  \`id\` bigint(20) NOT NULL AUTO_INCREMENT COMMENT 'Primary key ${i}',\n` +
      `  \`code\` varchar(64) NOT NULL COMMENT 'Entity code ${i}',\n` +
      `  \`status\` tinyint NOT NULL DEFAULT '1' COMMENT '1 active / 0 inactive',\n` +
      `  \`created_at\` datetime NOT NULL COMMENT 'Created timestamp',\n` +
      `  \`updated_at\` datetime NOT NULL COMMENT 'Updated timestamp',\n` +
      `  PRIMARY KEY (\`id\`)\n` +
      `) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Synthetic table ${i}';\n`,
    );
  }
  parts.push(
    "\n\n-- TRAILER SECTION\n-- Example comment block\n--   SELECT 1;\n\nSET FOREIGN_KEY_CHECKS = 1;\n",
  );
  return parts.join("\n");
}

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-code-scroll-"));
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
    expect(basename(target)).toMatch(/^notes-code-scroll-/);
    await rm(target, { recursive: true, force: true });
  }
});

async function setupLongSqlPage(page: Page, handle: string) {
  await page.goto(server.url);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="displayName"]').fill(handle);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(page.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "New page", exact: true }).first().click();
  await page.getByRole("textbox", { name: "Page title", exact: true }).fill("sample_schema.sql");
  await page.waitForFunction(() => {
    const id = new URL(window.location.href).searchParams.get("page");
    return id ? (window as { __collabSession?: (page: string) => boolean }).__collabSession?.(id) : false;
  });

  const first = page.locator('.block--text .block__editable[contenteditable="true"]').first();
  await first.click();
  await first.pressSequentially("```sql ");

  const codeEditable = page.locator(".block--code .block__editable").first();
  await expect(codeEditable).toBeVisible();

  const sql = buildLongSqlFixture(80);
  await codeEditable.evaluate((element, value) => {
    const data = new DataTransfer();
    data.setData("text/plain", value);
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, sql);

  await expect(codeEditable.locator(".hljs-keyword").first()).toBeVisible();
  // Wait for persistence, then reload so the page opens cleanly like an imported .sql file.
  await page.waitForTimeout(300);
  await page.reload();
  await expect(codeEditable).toBeVisible();
  await expect(codeEditable.locator(".hljs-keyword").first()).toBeVisible();
  return codeEditable;
}

async function placeCaretInCode(page: Page, anchorText: string, offsetDelta: number) {
  return page.evaluate(({ anchorText, offsetDelta }) => {
    const scroller = document.querySelector<HTMLElement>(".page-surface.scroller");
    const code = document.querySelector<HTMLElement>(".block--code .block__editable");
    if (!scroller || !code) throw new Error("Missing scroller or code block");
    const text = code.textContent ?? "";
    const idx = text.indexOf(anchorText) + offsetDelta;
    if (idx < 0 || idx > text.length) throw new Error(`Anchor not found: ${anchorText}`);

    const ratio = idx / Math.max(1, text.length);
    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    scroller.scrollTop = Math.max(0, Math.min(maxScroll, Math.round(ratio * scroller.scrollHeight) - 320));

    const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
    let rem = idx;
    let node: Node | null = walker.nextNode();
    while (node) {
      const len = node.textContent?.length ?? 0;
      if (rem <= len) {
        code.focus({ preventScroll: true });
        const range = document.createRange();
        range.setStart(node, rem);
        range.collapse(true);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        break;
      }
      rem -= len;
      node = walker.nextNode();
    }
    return { scrollTop: scroller.scrollTop, offset: idx, textLength: text.length };
  }, { anchorText, offsetDelta });
}

async function readCodeState(page: Page) {
  return page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>(".page-surface.scroller");
    const code = document.querySelector<HTMLElement>(".block--code .block__editable");
    const sel = window.getSelection();
    let caretOffset = -1;
    if (code && sel?.rangeCount && code.contains(sel.focusNode)) {
      const range = document.createRange();
      range.selectNodeContents(code);
      range.setEnd(sel.focusNode!, sel.focusOffset);
      caretOffset = range.toString().length;
    }
    return {
      scrollTop: scroller?.scrollTop ?? -1,
      scrollHeight: scroller?.scrollHeight ?? 0,
      caretOffset,
      text: code?.textContent ?? "",
      hasHighlight: Boolean(code?.querySelector(".hljs-keyword")),
    };
  });
}

test("Enter on blank line and text line near bottom of a long SQL code block keeps scroll position and caret stable", async ({ page }) => {
  await setupLongSqlPage(page, "sqlenter");

  // 1. Place caret on the blank line right above `-- TRAILER SECTION` near the bottom (Issue #27 exact scenario).
  const beforeBlank = await placeCaretInCode(page, "-- TRAILER SECTION", -2);
  expect(beforeBlank.scrollTop).toBeGreaterThan(5000);

  await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
  const afterBlankEnter = await readCodeState(page);
  expect(afterBlankEnter.scrollTop).toBeGreaterThan(5000);
  expect(Math.abs(afterBlankEnter.scrollTop - beforeBlank.scrollTop)).toBeLessThan(80);
  expect(afterBlankEnter.caretOffset).toBe(beforeBlank.offset + 1);
  expect(afterBlankEnter.hasHighlight).toBe(true);

  // Typing immediately after Enter lands on the newly inserted line without scrolling to top.
  await page.keyboard.type("-- added after enter");
  await page.waitForTimeout(150);
  const afterType = await readCodeState(page);
  expect(afterType.scrollTop).toBeGreaterThan(5000);
  expect(Math.abs(afterType.scrollTop - beforeBlank.scrollTop)).toBeLessThan(80);
  expect(afterType.text.slice(beforeBlank.offset, beforeBlank.offset + 25)).toContain("\n-- added after enter");

  // 2. Press Enter at the very end of the SQL block (trailing newline) — scroll stays at bottom.
  const beforeEnd = await placeCaretInCode(page, "SET FOREIGN_KEY_CHECKS = 1;", "SET FOREIGN_KEY_CHECKS = 1;".length);
  expect(beforeEnd.scrollTop).toBeGreaterThan(5000);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
  const afterEndEnter = await readCodeState(page);
  expect(afterEndEnter.scrollTop).toBeGreaterThan(5000);
  expect(afterEndEnter.caretOffset).toBe(beforeEnd.offset + 2);
});

test("Tab, Paste, Undo, and Redo in the middle/lower section of a long SQL code block do not jump to top", async ({ page }) => {
  const codeEditable = await setupLongSqlPage(page, "sqlops");

  // 1. First action after reload: Tab indent near bottom.
  const beforeTab = await placeCaretInCode(page, "sample_entity_75", 0);
  expect(beforeTab.scrollTop).toBeGreaterThan(5000);
  await page.keyboard.press("Tab");
  await page.waitForTimeout(200);
  const afterTab = await readCodeState(page);
  expect(Math.abs(afterTab.scrollTop - beforeTab.scrollTop)).toBeLessThan(80);
  expect(afterTab.caretOffset).toBe(beforeTab.offset + 2);

  // 2. Shift+Tab outdent keeps scroll stable.
  await page.keyboard.press("Shift+Tab");
  await page.waitForTimeout(150);
  const afterOutdent = await readCodeState(page);
  expect(Math.abs(afterOutdent.scrollTop - beforeTab.scrollTop)).toBeLessThan(80);

  // 3. Reload and run Paste (multi-line) as first action near middle-bottom.
  await page.reload();
  await expect(codeEditable).toBeVisible();
  await expect(codeEditable.locator(".hljs-keyword").first()).toBeVisible();

  const beforePaste = await placeCaretInCode(page, "sample_entity_55", 0);
  expect(beforePaste.scrollTop).toBeGreaterThan(3000);
  const pastedSnippet = "-- pasted_marker_line_1\n-- pasted_marker_line_2\n";
  await codeEditable.evaluate((element, value) => {
    const data = new DataTransfer();
    data.setData("text/plain", value);
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, pastedSnippet);
  await page.waitForTimeout(200);
  const afterPaste = await readCodeState(page);
  expect(Math.abs(afterPaste.scrollTop - beforePaste.scrollTop)).toBeLessThan(120);
  expect(afterPaste.text).toContain("pasted_marker_line_1");
  expect(afterPaste.caretOffset).toBe(beforePaste.offset + pastedSnippet.length);

  // 4. Undo and Redo stay anchored near the edited line instead of jumping to scrollTop=0.
  await page.keyboard.press(`${MOD}+z`);
  await page.waitForTimeout(200);
  const afterUndo = await readCodeState(page);
  expect(afterUndo.text).not.toContain("pasted_marker_line_1");
  expect(Math.abs(afterUndo.scrollTop - beforePaste.scrollTop)).toBeLessThan(120);

  await page.keyboard.press(`${MOD}+Shift+z`);
  await page.waitForTimeout(200);
  const afterRedo = await readCodeState(page);
  expect(afterRedo.text).toContain("pasted_marker_line_1");
  expect(Math.abs(afterRedo.scrollTop - beforePaste.scrollTop)).toBeLessThan(120);
});
