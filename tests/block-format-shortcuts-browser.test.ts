import { test, expect, type Locator, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "Block-shortcuts-password-2026";

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-block-shortcuts-"));
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
});

test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-block-shortcuts-/);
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

async function openPage(page: Page, handle: string, title: string) {
  await register(page, handle);
  await page.getByRole("button", { name: "New page", exact: true }).first().click();
  const titleField = page.getByRole("textbox", { name: "Page title", exact: true });
  await titleField.fill(title);
  await page.waitForFunction(() => {
    const id = new URL(window.location.href).searchParams.get("page");
    return id ? (window as { __collabSession?: (page: string) => boolean }).__collabSession?.(id) : false;
  });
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

const selectBetween = async (page: Page, from: Locator, fromOffset: number, to: Locator, toOffset: number) => {
  const fromHandle = await from.elementHandle();
  const toHandle = await to.elementHandle();
  await page.evaluate(([a, offA, b, offB]) => {
    const position = (element: Element, wanted: number) => {
      const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let at = 0;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const length = node.textContent?.length ?? 0;
        if (wanted <= at + length) return { node, offset: wanted - at };
        at += length;
      }
      return { node: element, offset: 0 };
    };
    const range = document.createRange();
    const start = position(a as Element, offA);
    const end = position(b as Element, offB);
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }, [fromHandle, fromOffset, toHandle, toOffset]);
};

test("⌘⌥0–8 converts block kinds, preserves text and mid-line caret, and toggles back to text", async ({ page }) => {
  await openPage(page, "blkfmt-single", "Block Format Single");
  const editable = () => page.locator('.block__editable[contenteditable="true"]').first();
  const blockRow = () => page.locator(".block").first();

  await editable().click();
  await editable().pressSequentially("hello world");

  // Put caret between "hello" and " world" (offset 5).
  await selectIn(editable(), 5, 5);

  const sequence: Array<[string, string]> = [
    ["1", "heading1"],
    ["2", "heading2"],
    ["3", "heading3"],
    ["4", "todo"],
    ["5", "bullet"],
    ["6", "numbered"],
    ["7", "quote"],
    ["8", "code"],
    ["0", "text"],
  ];

  for (const [digit, kind] of sequence) {
    await page.keyboard.press(`Meta+Alt+Digit${digit}`);
    await expect(blockRow()).toHaveClass(new RegExp(`\\bblock--${kind}\\b`));
    await expect(editable()).toHaveText("hello world");
  }

  // Caret offset 5 was preserved across conversions including code block -> text.
  await page.keyboard.type("!");
  await expect(editable()).toHaveText("hello! world");

  // Toggle back to text when pressing the same shortcut twice (todo & code).
  await page.keyboard.press("Meta+Alt+Digit4");
  await expect(blockRow()).toHaveClass(/\bblock--todo\b/);
  await page.keyboard.press("Meta+Alt+Digit4");
  await expect(blockRow()).toHaveClass(/\bblock--text\b/);

  await page.keyboard.press("Meta+Alt+Digit8");
  await expect(blockRow()).toHaveClass(/\bblock--code\b/);
  await page.keyboard.press("Meta+Alt+Digit8");
  await expect(blockRow()).toHaveClass(/\bblock--text\b/);
});

test("Control+Shift+4/6 works for Windows/Linux, and ⌘Z undoes cleanly without no-op ⌘⌥0 history", async ({ page }) => {
  await openPage(page, "blkfmt-win", "Block Format Win");
  const editable = () => page.locator('.block__editable[contenteditable="true"]').first();
  const blockRow = () => page.locator(".block").first();

  await editable().click();
  await editable().pressSequentially("alpha");

  // Pressing ⌘⌥0 on an already-text block should not insert º or create a bogus undo entry.
  await page.keyboard.press("Meta+Alt+Digit0");
  await expect(blockRow()).toHaveClass(/\bblock--text\b/);
  await expect(editable()).toHaveText("alpha");

  // Windows/Linux Ctrl+Shift+4 -> todo, Ctrl+Shift+6 -> numbered
  await page.keyboard.press("Control+Shift+Digit4");
  await expect(blockRow()).toHaveClass(/\bblock--todo\b/);

  await page.keyboard.press("Control+Shift+Digit6");
  await expect(blockRow()).toHaveClass(/\bblock--numbered\b/);

  // ⌘Z undoes numbered -> todo -> text cleanly
  await page.keyboard.press("Meta+z");
  await expect(blockRow()).toHaveClass(/\bblock--todo\b/);
  await page.keyboard.press("Meta+z");
  await expect(blockRow()).toHaveClass(/\bblock--text\b/);
});

test("cross-block text selection converts all touched paragraphs and toggles back to text", async ({ page }) => {
  await openPage(page, "blkfmt-cross", "Block Format Cross");
  const blocks = page.locator(".block");
  const editables = page.locator('.block__editable[contenteditable="true"]');

  await editables.first().click();
  await editables.first().pressSequentially("first line");
  await page.keyboard.press("Enter");
  await editables.nth(1).pressSequentially("second line");

  await selectBetween(page, editables.first(), 2, editables.nth(1), 4);
  await page.keyboard.press("Meta+Alt+Digit4");

  await expect(blocks.nth(0)).toHaveClass(/\bblock--todo\b/);
  await expect(blocks.nth(1)).toHaveClass(/\bblock--todo\b/);

  // Pressing ⌘⌥4 again with selection still spanning both toggles both back to text.
  await page.keyboard.press("Meta+Alt+Digit4");
  await expect(blocks.nth(0)).toHaveClass(/\bblock--text\b/);
  await expect(blocks.nth(1)).toHaveClass(/\bblock--text\b/);
});

test("block-level selection converts and toggles all selected blocks", async ({ page }) => {
  await openPage(page, "blkfmt-sel", "Block Format Selection");
  const blocks = page.locator(".block");
  const editables = page.locator('.block__editable[contenteditable="true"]');

  await editables.first().click();
  await editables.first().pressSequentially("item A");
  await page.keyboard.press("Enter");
  await editables.nth(1).pressSequentially("item B");

  // Escape selects the focused block; Shift+ArrowUp selects both blocks.
  await page.keyboard.press("Escape");
  await page.keyboard.press("Shift+ArrowUp");
  await expect(blocks.nth(0)).toHaveClass(/\bis-selected\b/);
  await expect(blocks.nth(1)).toHaveClass(/\bis-selected\b/);

  await page.keyboard.press("Meta+Alt+Digit6");
  await expect(blocks.nth(0)).toHaveClass(/\bblock--numbered\b/);
  await expect(blocks.nth(1)).toHaveClass(/\bblock--numbered\b/);

  await page.keyboard.press("Meta+Alt+Digit6");
  await expect(blocks.nth(0)).toHaveClass(/\bblock--text\b/);
  await expect(blocks.nth(1)).toHaveClass(/\bblock--text\b/);
});

test("FormatToolbar offers text-only actions while BlockMenu Turn into menu displays shortcut hints and selected checkmarks", async ({ page }) => {
  await openPage(page, "blkfmt-menus", "Block Format Menus");
  const editable = page.locator('.block__editable[contenteditable="true"]').first();
  const blockRow = page.locator(".block").first();

  await editable.click();
  await expect(editable).toBeFocused();
  await editable.pressSequentially("menu check");
  await page.keyboard.press("Meta+Alt+Digit1");
  await expect(blockRow).toHaveClass(/\bblock--heading1\b/);

  // FormatToolbar holds text-selection controls only (no block-level Turn into / Group / Copy link to block).
  await selectIn(editable, 0, 4);
  const toolbar = page.getByRole("toolbar", { name: "Text formatting", exact: true });
  await expect(toolbar).toBeVisible();
  await expect(toolbar.locator(".format-bar__turn")).toHaveCount(0);
  await expect(toolbar.getByRole("button", { name: "Group", exact: true })).toHaveCount(0);
  await expect(toolbar.getByRole("button", { name: "Copy link to block", exact: true })).toHaveCount(0);
  await expect(toolbar.getByRole("button", { name: "Link to page", exact: true })).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Create equation", exact: true })).toBeVisible();

  // Dismiss FormatToolbar, select the block via Escape, and open BlockMenu via ⌘/
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(blockRow).toHaveClass(/\bis-selected\b/);
  await page.keyboard.press("Meta+/");

  const blockMenu = page.locator('.menu[aria-label="段落操作"]');
  await expect(blockMenu).toBeVisible();
  await blockMenu.getByRole("menuitem", { name: "转换为", exact: true }).click();

  const blockTurnMenu = page.locator('.menu[aria-label="转换为"]');
  await expect(blockTurnMenu).toBeVisible();
  const blockH1Option = blockTurnMenu.locator('[role="menuitem"]', { hasText: "标题 1" });
  await expect(blockH1Option).toContainText("⌘⌥1");
  await expect(blockH1Option).toHaveClass(/\bis-selected\b/);
  await expect(blockH1Option.locator(".menu__check")).toBeVisible();
  await expect(blockTurnMenu.locator('[role="menuitem"]', { hasText: "无序列表" })).toContainText("⌘⌥5");
  await expect(blockTurnMenu.locator('[role="menuitem"]', { hasText: "代码块" })).toContainText("⌘⌥8");
});

test("slash menu creates code, diagram, heading, divider, and date blocks", async ({ page }) => {
  await openPage(page, "blkfmt-slash", "Block Format Slash");
  const blocks = page.locator(".block");
  const editable = () => page.locator('.block__editable[contenteditable="true"]').last();

  // 1. /code creates a code block; Meta+Enter leaves it for a new line below.
  await editable().click();
  await page.keyboard.type("/code");
  const slashMenu = page.getByRole("listbox", { name: "Blocks", exact: true });
  await expect(slashMenu).toBeVisible();
  await expect(slashMenu.getByRole("option").first()).toContainText("Code");
  await page.keyboard.press("Enter");
  await expect(blocks.nth(0)).toHaveClass(/\bblock--code\b/);
  await page.keyboard.type("const x = 1;");
  await expect(blocks.nth(0)).toContainText("const x = 1;");
  await page.keyboard.press("Meta+Enter");

  // 2. /mermaid creates a code block pre-selected to Mermaid.
  await page.keyboard.type("/mermaid");
  await expect(slashMenu.getByRole("option").first()).toContainText("Mermaid");
  await page.keyboard.press("Enter");
  await expect(blocks.nth(1)).toHaveClass(/\bblock--code\b/);
  await expect(blocks.nth(1).locator(".block__code-lang")).toContainText("Mermaid");
  await page.keyboard.press("Meta+Enter");

  // 3. /divider on an empty line converts it and focuses a new editable line below.
  await page.keyboard.type("/divider");
  await expect(slashMenu.getByRole("option").first()).toContainText("Divider");
  await page.keyboard.press("Enter");
  await expect(blocks.nth(2)).toHaveClass(/\bblock--divider\b/);
  await expect(blocks.nth(3)).toHaveClass(/\bblock--text\b/);

  // 4. Inline /divider after existing words keeps the words, inserts a divider, and moves caret below.
  await page.keyboard.type("keep me /hr");
  await expect(slashMenu.getByRole("option").first()).toContainText("Divider");
  await page.keyboard.press("Enter");
  await expect(blocks.nth(3)).toHaveClass(/\bblock--text\b/);
  await expect(blocks.nth(3)).toContainText("keep me");
  await expect(blocks.nth(4)).toHaveClass(/\bblock--divider\b/);
  await expect(blocks.nth(5)).toHaveClass(/\bblock--text\b/);

  // 5. /h2 and /date work seamlessly on the trailing block.
  await page.keyboard.type("/h2");
  await expect(slashMenu.getByRole("option").first()).toContainText("Heading 2");
  await page.keyboard.press("Enter");
  await expect(blocks.nth(5)).toHaveClass(/\bblock--heading2\b/);
  await page.keyboard.type("Today: /date");
  await expect(slashMenu.getByRole("option").first()).toContainText("Date");
  await page.keyboard.press("Enter");
  await expect(blocks.nth(5).locator('.mention[data-mention="date"]')).toHaveAttribute("data-label", "Today");
});
