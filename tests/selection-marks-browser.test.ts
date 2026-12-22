import { test, expect, type Locator, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "Selection-marks-password-2026";

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-selection-marks-"));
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
    expect(basename(target)).toMatch(/^notes-selection-marks-/);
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
  /* The session opens after the editor mounts; keystrokes typed before it
   *  lands ride the record path and can double-write with later deltas. */
  await page.waitForFunction(() => {
    const id = new URL(window.location.href).searchParams.get("page");
    return id ? (window as { __collabSession?: (page: string) => boolean }).__collabSession?.(id) : false;
  });
}

/** A DOM selection over a plain-text span of one editable. */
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

/** A DOM selection from inside `from` to inside `to` — across the two blocks. */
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

test("typing a delimiter over selected words applies and toggles the mark", async ({ page }) => {
  await openPage(page, "selmarks", "Marks");
  const paragraph = page.locator('.block__editable[contenteditable="true"]').first();
  await paragraph.click();
  await paragraph.pressSequentially("hello world here");

  // ` over "world" → inline code, no bracket left behind.
  await selectIn(paragraph, 6, 11);
  await page.keyboard.type("`");
  await expect(paragraph.locator("code")).toHaveText("world");
  await expect(paragraph).toHaveText("hello world here");

  // The selection stays: typing ` again takes the mark off (AC-04 + AC-01's
  // no-residue check in one).
  await page.keyboard.type("`");
  await expect(paragraph.locator("code")).toHaveCount(0);
  await expect(paragraph).toHaveText("hello world here");
});

test("the IME-committed delimiters ·, ＊, ～ mark the selection too", async ({ page }) => {
  await openPage(page, "selmarks-ime", "Marks IME");
  const paragraph = page.locator('.block__editable[contenteditable="true"]').first();
  await paragraph.click();
  await paragraph.pressSequentially("one two three four");

  // A Chinese keyboard's `·` reaches the page as beforeinput insertText, not
  // a keydown — insertText models exactly that path.
  await selectIn(paragraph, 0, 3);
  await page.keyboard.insertText("·");
  await expect(paragraph.locator("code")).toHaveText("one");

  await selectIn(paragraph, 4, 7);
  await page.keyboard.insertText("＊");
  await expect(paragraph.locator("em")).toHaveText("two");

  await selectIn(paragraph, 8, 13);
  await page.keyboard.insertText("～");
  await expect(paragraph.locator("s")).toHaveText("three");
  await expect(paragraph).toHaveText("one two three four");
});

test("a delimiter marks a selection spanning blocks", async ({ page }) => {
  await openPage(page, "selmarks-cross", "Marks Across");
  const first = page.locator('.block__editable[contenteditable="true"]').first();
  await first.click();
  await first.pressSequentially("first line of text");
  await page.keyboard.press("Enter");
  const blocks = page.locator('.block__editable[contenteditable="true"]');
  const second = blocks.nth(1);
  await expect(second).toHaveCount(1);
  await second.pressSequentially("second line of text");

  await selectBetween(page, first, 6, second, 6);
  await page.keyboard.type("~");
  await expect(first.locator("s")).toHaveText("line of text");
  await expect(second.locator("s")).toHaveText("second");
  await expect(first).toHaveText("first line of text");
  await expect(second).toHaveText("second line of text");
});

test("an unmapped character still replaces the selection, and a code block keeps typing plain", async ({ page }) => {
  await openPage(page, "selmarks-plain", "Marks Plain");
  const paragraph = page.locator('.block__editable[contenteditable="true"]').first();
  await paragraph.click();
  await paragraph.pressSequentially("hello world");
  await selectIn(paragraph, 6, 11);
  await page.keyboard.type("x");
  await expect(paragraph).toHaveText("hello x");

  // A ` inside a code block is a backtick, not a mark.
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  const blocks = page.locator('.block__editable[contenteditable="true"]');
  const codeLine = blocks.nth(1);
  await codeLine.pressSequentially("``` ");
  const code = page.locator(".block--code").first();
  const editable = code.locator('.block__editable[contenteditable="true"]');
  await editable.pressSequentially("plain code");
  await selectIn(editable, 0, 5);
  await page.keyboard.type("`");
  await expect(editable).toHaveText("` code");
  await expect(editable.locator("code")).toHaveCount(0);
});

test("⌘Z undoes the mark in one step", async ({ page }) => {
  await openPage(page, "selmarks-undo", "Marks Undo");
  const paragraph = page.locator('.block__editable[contenteditable="true"]').first();
  await paragraph.click();
  await paragraph.pressSequentially("undo me please");
  await selectIn(paragraph, 0, 7);
  await page.keyboard.type("`");
  await expect(paragraph.locator("code")).toHaveText("undo me");
  /* The undo item must hold only the mark: the capture window is one
   *  second, so a keystroke still merging would ride along — waiting past
   *  the in-flight write's settle keeps the undo a single step. */
  await page.waitForTimeout(1100);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(paragraph.locator("code")).toHaveCount(0);
  await expect(paragraph).toHaveText("undo me please");
});

test("a selected cell in a simple table marks like a paragraph", async ({ page }) => {
  await openPage(page, "selmarks-cell", "Marks Cell");
  const paragraph = page.locator('.block__editable[contenteditable="true"]').first();
  await paragraph.click();
  await paragraph.pressSequentially("/table");
  await page.getByRole("option", { name: "Table", exact: true }).click();
  const table = page.locator(".stbl__table").first();
  await expect(table).toBeVisible();
  const cell = table.locator('td[data-row-index="0"][data-column-index="0"] .stbl__text');
  await cell.click();
  await page.keyboard.type("cell words");
  await selectIn(cell, 0, 4);
  await page.keyboard.type("`");
  await expect(cell.locator("code")).toHaveText("cell");

  // The input-method path works in a cell too.
  await selectIn(cell, 5, 10);
  await page.keyboard.insertText("·");
  await expect(cell.locator("code")).toHaveCount(2);
});

test("[ and 【 turn selected words into a [[ page-mention query", async ({ page }) => {
  await register(page, "selmarks-link");
  // The link's target made through the API — one browser page stays the one
  // written in.
  const created = await page.request.post(`${server.url}/api/v1/pages`, { data: { title: "link target" } });
  expect(created.status()).toBe(201);
  await page.getByRole("button", { name: "New page", exact: true }).first().click();
  const paragraph = page.locator('.block__editable[contenteditable="true"]').first();
  await paragraph.click();
  await paragraph.pressSequentially("see link target please");

  await selectIn(paragraph, 4, 15);
  await page.keyboard.type("[");
  const menu = page.locator(".mention-menu");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Enter");
  // `[[link target` becomes the page's mention in place — its label rides on
  // `data-label`; the span's own text is the invisible separator.
  const mention = paragraph.locator(".mention");
  await expect(mention).toHaveAttribute("data-label", "link target");
  await expect(paragraph).toContainText("see ⁣ please");

  // 【 over new words: Escape leaves the literal [[ behind, like Obsidian.
  await secondLine(page);
  const blocks = page.locator('.block__editable[contenteditable="true"]');
  const second = blocks.nth(1);
  await second.click();
  await second.pressSequentially("more words here");
  await selectIn(second, 0, 4);
  await page.keyboard.insertText("【");
  await expect(page.locator(".mention-menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".mention-menu")).toHaveCount(0);
  await expect(second).toHaveText("[[more words here");
});

async function secondLine(page: Page) {
  await page.keyboard.press("Escape");
  const first = page.locator('.block__editable[contenteditable="true"]').first();
  await first.click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
}

test("【【 typed through an IME auto-pair opens the menu; choosing eats the 】", async ({ page }) => {
  await register(page, "fw-pair");
  await page.getByRole("button", { name: "New page", exact: true }).first().click();
  const paragraph = page.locator('.block__editable[contenteditable="true"]').first();
  await paragraph.click();
  await paragraph.pressSequentially("see ");
  // The IME commits 【 and the method pairs it with 】 at once; the next 【
  // lands inside the pair — the typist ends with 【【|】.
  await page.keyboard.insertText("【");
  await page.keyboard.insertText("】");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.insertText("【");
  await expect(paragraph).toHaveText("see 【【】");
  const menu = page.locator(".mention-menu");
  await expect(menu).toBeVisible();
  // No page named "pair" exists — the menu's first option makes it.
  await page.keyboard.insertText("pair");
  await page.keyboard.press("Enter");
  const mention = paragraph.locator(".mention");
  await expect(mention).toHaveAttribute("data-label", "pair");
  await expect(paragraph).toHaveText("see ⁣ ");
});

test("an IME-paired 】 over a selected word does not close the [[ menu", async ({ page }) => {
  await register(page, "fw-sel-pair");
  await page.getByRole("button", { name: "New page", exact: true }).first().click();
  const paragraph = page.locator('.block__editable[contenteditable="true"]').first();
  await paragraph.click();
  await paragraph.pressSequentially("more words here");
  await selectIn(paragraph, 0, 4);
  await page.keyboard.insertText("【");
  const menu = page.locator(".mention-menu");
  await expect(menu).toBeVisible();
  // The auto-paired 】 follows the commit — it is swallowed, menu and words stay.
  await page.keyboard.insertText("】");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(paragraph).toHaveText("[[more words here");
});

test("an atomic 【】 commit over a selection still opens the [[ query", async ({ page }) => {
  await register(page, "fw-atomic");
  await page.getByRole("button", { name: "New page", exact: true }).first().click();
  const paragraph = page.locator('.block__editable[contenteditable="true"]').first();
  await paragraph.click();
  await paragraph.pressSequentially("more words here");
  await selectIn(paragraph, 0, 4);
  // Some methods commit the pair as one event, data "【】".
  await page.keyboard.insertText("【】");
  const menu = page.locator(".mention-menu");
  await expect(menu).toBeVisible();
  await expect(paragraph).toHaveText("[[more words here");
});

test("[ over a selection spanning blocks just replaces it", async ({ page }) => {
  await openPage(page, "selmarks-linkcross", "Link Across");
  const first = page.locator('.block__editable[contenteditable="true"]').first();
  await first.click();
  await first.pressSequentially("first part");
  await page.keyboard.press("Enter");
  const blocks = page.locator('.block__editable[contenteditable="true"]');
  const second = blocks.nth(1);
  await second.pressSequentially("second part");
  await selectBetween(page, first, 6, second, 6);
  await page.keyboard.type("[");
  // A plain replace: the bracket stands for everything selected and the two
  // blocks' remainders merge, as any typed character would have it.
  await expect(first).toHaveText("first [ part");
  await expect(page.locator(".mention-menu")).toHaveCount(0);
});

test("selecting a word and typing 【 twice with auto-paired 】 links or creates a page cleanly", async ({ page }) => {
  await openPage(page, "fw-double-sel", "Double Bracket Selection");
  const paragraph = page.locator('.block__editable[contenteditable="true"]').first();
  await paragraph.click();
  await paragraph.pressSequentially("use Softmax here");

  await selectIn(paragraph, 4, 11);
  // First 【 + auto-paired 】, then habitual second 【 + auto-paired 】.
  await page.keyboard.insertText("【");
  await page.keyboard.insertText("】");
  await page.keyboard.insertText("【");
  await page.keyboard.insertText("】");

  const menu = page.locator(".mention-menu");
  await expect(menu).toBeVisible();
  await expect(menu).toContainText("New page “Softmax”");
  await page.keyboard.press("Enter");

  const mention = paragraph.locator(".mention");
  await expect(mention).toHaveAttribute("data-label", "Softmax");
  await expect(paragraph).toHaveText("use ⁣ here");
});

test("IME wrapped insertText 【Softmax】 over a selection opens the menu and swallows a second 【", async ({ page }) => {
  await openPage(page, "fw-wrap-insert", "Wrap Insert");
  const created = await page.request.post(`${server.url}/api/v1/pages`, { data: { title: "Softmax" } });
  expect(created.status()).toBe(201);

  const paragraph = page.locator('.block__editable[contenteditable="true"]').first();
  await paragraph.click();
  await paragraph.pressSequentially("use Softmax here");

  await selectIn(paragraph, 4, 11);
  await page.keyboard.insertText("【Softmax】");
  await page.keyboard.insertText("【");

  const menu = page.locator(".mention-menu");
  await expect(menu).toBeVisible();
  await expect(menu.locator(".menu__label").first()).toHaveText("Softmax");
  await page.keyboard.press("Enter");

  const mention = paragraph.locator(".mention");
  await expect(mention).toHaveAttribute("data-label", "Softmax");
  await expect(paragraph).toHaveText("use ⁣ here");
});

test("real IME composition wrapping a selection into 【Softmax】 opens the menu and creates/links cleanly", async ({ page }) => {
  await openPage(page, "fw-ime-comp", "IME Composition Wrap");
  const cdp = await page.context().newCDPSession(page);
  const paragraph = page.locator('.block__editable[contenteditable="true"]').first();
  await paragraph.click();
  await paragraph.pressSequentially("use Softmax here");

  await selectIn(paragraph, 4, 11);
  await cdp.send("Input.imeSetComposition", { text: "【Softmax】", selectionStart: 1, selectionEnd: 8 });
  await cdp.send("Input.insertText", { text: "【Softmax】" });

  const menu = page.locator(".mention-menu");
  await expect(menu).toBeVisible();
  await expect(menu).toContainText("New page “Softmax”");
  await page.keyboard.press("Enter");

  const mention = paragraph.locator(".mention");
  await expect(mention).toHaveAttribute("data-label", "Softmax");
  await expect(paragraph).toHaveText("use ⁣ here");
});

test("caret inside 【【|Softmax】 recovers Softmax as query and replaces the whole pair", async ({ page }) => {
  await openPage(page, "fw-enclosed-caret", "Enclosed Caret");
  const paragraph = page.locator('.block__editable[contenteditable="true"]').first();
  await paragraph.click();
  await paragraph.pressSequentially("use Softmax here");

  // Simulate ending up with literal 【【Softmax】 and caret right after 【【.
  await selectIn(paragraph, 4, 4);
  await page.keyboard.insertText("【");
  await page.keyboard.insertText("【");
  await selectIn(paragraph, 13, 13);
  await page.keyboard.insertText("】");
  await selectIn(paragraph, 6, 6);
  await page.keyboard.insertText("a");
  await page.keyboard.press("Backspace");

  const menu = page.locator(".mention-menu");
  await expect(menu).toBeVisible();
  await expect(menu).toContainText("New page “Softmax”");
  await page.keyboard.press("Enter");

  const mention = paragraph.locator(".mention");
  await expect(mention).toHaveAttribute("data-label", "Softmax");
  await expect(paragraph).toHaveText("use ⁣ here");
});

test("FormatToolbar links or converts selected text to a page and omits block-level actions", async ({ page }) => {
  await openPage(page, "fmt-link-page", "Format Link Page");
  const created = await page.request.post(`${server.url}/api/v1/pages`, { data: { title: "已有目标页" } });
  expect(created.status()).toBe(201);

  const paragraph = page.locator('.block__editable[contenteditable="true"]').first();
  await paragraph.click();
  await paragraph.pressSequentially("关于 新概念页面 和 已有目标 的笔记");

  // 1. Single-block selection shows Link to page & Create equation, without block actions.
  const firstStart = "关于 ".length;
  const firstEnd = firstStart + "新概念页面".length;
  await selectIn(paragraph, firstStart, firstEnd);

  const toolbar = page.getByRole("toolbar", { name: "Text formatting", exact: true });
  await expect(toolbar).toBeVisible();
  await expect(toolbar.locator(".format-bar__turn")).toHaveCount(0);
  await expect(toolbar.getByRole("button", { name: "Group", exact: true })).toHaveCount(0);
  await expect(toolbar.getByRole("button", { name: "Copy link to block", exact: true })).toHaveCount(0);
  const linkPageBtn = toolbar.getByRole("button", { name: "Link to page", exact: true });
  await expect(linkPageBtn).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Create equation", exact: true })).toBeVisible();

  // 2. Opening Link to page pre-fills selected text; Escape cancels without inserting [[.
  await linkPageBtn.click();
  const picker = page.getByRole("dialog", { name: "Link to page", exact: true });
  await expect(picker).toBeVisible();
  const searchInput = picker.getByRole("textbox", { name: "Search or create page", exact: true });
  await expect(searchInput).toBeFocused();
  await expect(searchInput).toHaveValue("新概念页面");
  await expect(picker.locator(".mention-menu")).toContainText("New page “新概念页面”");

  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();
  await expect(paragraph).toHaveText("关于 新概念页面 和 已有目标 的笔记");

  // 3. Re-opening and confirming creates the child page and replaces selected text; ⌘Z undoes cleanly.
  await selectIn(paragraph, firstStart, firstEnd);
  await expect(toolbar).toBeVisible();
  await linkPageBtn.click();
  await expect(picker).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(picker).toBeHidden();

  const createdMention = paragraph.locator('.mention[data-mention="page"]');
  await expect(createdMention).toHaveCount(1);
  await expect(createdMention).toHaveAttribute("data-label", "新概念页面");
  await expect(paragraph).toHaveText("关于 ⁣ 和 已有目标 的笔记");

  await page.keyboard.press("ControlOrMeta+z");
  await expect(paragraph.locator('.mention[data-mention="page"]')).toHaveCount(0);
  await expect(paragraph).toHaveText("关于 新概念页面 和 已有目标 的笔记");

  // 4. Selecting existing target phrase shows matching existing page and links it on click.
  const secondStart = "关于 新概念页面 和 ".length;
  const secondEnd = secondStart + "已有目标".length;
  await selectIn(paragraph, secondStart, secondEnd);
  await expect(toolbar).toBeVisible();
  await linkPageBtn.click();
  await expect(picker).toBeVisible();
  const existingOption = picker.getByRole("option", { name: /已有目标页/ });
  await expect(existingOption).toBeVisible();
  await existingOption.click();

  const linkedMention = paragraph.locator('.mention[data-mention="page"]');
  await expect(linkedMention).toHaveCount(1);
  await expect(linkedMention).toHaveAttribute("data-label", "已有目标页");
  await expect(paragraph).toHaveText("关于 新概念页面 和 ⁣ 的笔记");

  // 5. Cross-block selection shows inline marks / Link / Text color, and hides Link to page & Create equation.
  await paragraph.click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  const secondParagraph = page.locator('.block__editable[contenteditable="true"]').nth(1);
  await secondParagraph.pressSequentially("第二段文字");

  await selectBetween(page, paragraph, 0, secondParagraph, 3);
  await expect(toolbar).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Bold", exact: true })).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Link", exact: true })).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Text color", exact: true })).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Link to page", exact: true })).toHaveCount(0);
  await expect(toolbar.getByRole("button", { name: "Create equation", exact: true })).toHaveCount(0);
});

test("mouse-drag cross-block text selection deletes the entire selection across boundary, empty, margin, and modifier cases", async ({ page }) => {
  await openPage(page, "sel-cross-delete", "Cross Delete");
  const blocks = page.locator('.block__editable[contenteditable="true"]');

  // 1. Drag from end of line 1 into line 2 -> Backspace deletes selected text in line 2 and merges
  await blocks.first().click();
  await blocks.first().pressSequentially("Alpha one");
  await page.keyboard.press("Enter");
  await blocks.nth(1).pressSequentially("Bravo two");
  const b0 = (await blocks.nth(0).boundingBox())!;
  const b1 = (await blocks.nth(1).boundingBox())!;
  await page.mouse.move(b0.x + b0.width - 10, b0.y + b0.height / 2);
  await page.mouse.down();
  await page.mouse.move(b1.x + 48, b1.y + b1.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.press("Backspace");
  await expect(blocks).toHaveCount(1);
  await expect(blocks.first()).toContainText("Alpha one");
  await expect(blocks.first()).not.toContainText("Bravo");

  // 2. Drag from line 1 across an empty line onto line 2 -> Backspace removes the empty line too
  await blocks.first().click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await blocks.first().pressSequentially("First line");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await blocks.nth(2).pressSequentially("Third line");
  const e0 = (await blocks.nth(0).boundingBox())!;
  const e1 = (await blocks.nth(1).boundingBox())!;
  await page.mouse.move(e0.x + 28, e0.y + e0.height / 2);
  await page.mouse.down();
  await page.mouse.move(e1.x + 12, e1.y + e1.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.press("Backspace");
  await expect(blocks).toHaveCount(2);
  await expect(blocks.nth(1)).toHaveText("Third line");

  // 3. Drag across 2 blocks and press Meta+Backspace (Cmd+Delete) -> deletes full cross-block selection
  const m0 = (await blocks.nth(0).boundingBox())!;
  const m1 = (await blocks.nth(1).boundingBox())!;
  await page.mouse.move(m0.x + 16, m0.y + m0.height / 2);
  await page.mouse.down();
  await page.mouse.move(m1.x + 42, m1.y + m1.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.press("Meta+Backspace");
  await expect(blocks).toHaveCount(1);
  await expect(blocks.first()).not.toContainText("Third");

  // 4. Drag starting from heading top margin down into paragraph -> deletes across both blocks
  await blocks.first().click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await blocks.first().pressSequentially("# Heading Title");
  await page.keyboard.press("Enter");
  await blocks.nth(1).pressSequentially("Body paragraph text");
  const hRow = (await page.locator(".block").nth(0).boundingBox())!;
  const pBox = (await blocks.nth(1).boundingBox())!;
  await page.mouse.move(hRow.x + 36, hRow.y + 3);
  await page.mouse.down();
  await page.mouse.move(pBox.x + 56, pBox.y + pBox.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.press("Backspace");
  await expect(blocks).toHaveCount(1);
  await expect(blocks.first()).not.toContainText("Heading");
  await expect(blocks.first()).toContainText("text");
});

test("Chinese IME inline markdown collapses ·code·, mixed delimiters, fullwidth marks, and exits code on IME typing", async ({ page }) => {
  await openPage(page, "cn-inline-md", "Chinese Inline Markdown");
  const cdp = await page.context().newCDPSession(page);
  const paragraph = page.locator('.block__editable[contenteditable="true"]').first();
  await paragraph.click();

  // 1. Typing ·code· collapses to inline code; subsequent Chinese IME input exits the code mark.
  await page.keyboard.insertText("·");
  await page.keyboard.press("c");
  await page.keyboard.press("o");
  await page.keyboard.press("d");
  await page.keyboard.press("e");
  await page.keyboard.insertText("·");
  await expect(paragraph.locator("code")).toHaveText("code");

  await cdp.send("Input.imeSetComposition", { text: "测试", selectionStart: 2, selectionEnd: 2 });
  await cdp.send("Input.insertText", { text: "测试" });
  await expect(paragraph).toHaveText("code测试");
  await expect(paragraph.locator("code")).toHaveText("code");

  // 2. Mixed IME delimiter ·npm test` and fullwidth ～～过时～～ / ＊＊重点＊＊ collapse cleanly.
  await page.keyboard.press("Enter");
  const second = page.locator('.block__editable[contenteditable="true"]').nth(1);
  await page.keyboard.insertText("·");
  await second.pressSequentially("npm test` ");
  await page.keyboard.insertText("～～");
  await page.keyboard.insertText("过时");
  await page.keyboard.insertText("～～");
  await page.keyboard.insertText(" ");
  await page.keyboard.insertText("＊＊");
  await page.keyboard.insertText("重点");
  await page.keyboard.insertText("＊＊");
  await expect(second.locator("code")).toHaveText("npm test");
  await expect(second.locator("s")).toHaveText("过时");
  await expect(second.locator("strong")).toHaveText("重点");

  // 3. Spaced middot separators stay literal prose.
  await page.keyboard.press("Enter");
  const third = page.locator('.block__editable[contenteditable="true"]').nth(2);
  await page.keyboard.insertText("2026 · 标签 · 作者");
  await expect(third.locator("code")).toHaveCount(0);
  await expect(third).toHaveText("2026 · 标签 · 作者");
});

test("IME composition delimiter commits over selections toggle marks in paragraphs and table cells, and cells collapse inline markdown", async ({ page }) => {
  await openPage(page, "cn-ime-delims", "Chinese IME Delimiters");
  const cdp = await page.context().newCDPSession(page);
  const paragraph = page.locator('.block__editable[contenteditable="true"]').first();
  await paragraph.click();
  await paragraph.pressSequentially("wrap target and pair");

  // 1. Selecting text and committing · through real IME composition applies code mark instead of deleting text.
  await selectIn(paragraph, 5, 11);
  await cdp.send("Input.imeSetComposition", { text: "·", selectionStart: 1, selectionEnd: 1 });
  await cdp.send("Input.insertText", { text: "·" });
  await expect(paragraph.locator("code")).toHaveText("target");
  await expect(paragraph).toHaveText("wrap target and pair");

  // 2. Auto-paired ·· over a selection also toggles inline code cleanly.
  await selectIn(paragraph, 16, 20);
  await page.keyboard.insertText("··");
  await expect(paragraph.locator("code")).toHaveCount(2);
  await expect(paragraph.locator("code").nth(1)).toHaveText("pair");
  await expect(paragraph).toHaveText("wrap target and pair");

  // 3. Table cells collapse both `code` and ·代码·, and support IME composition delimiter wrapping.
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.insertText("、表格");
  const tableOption = page.getByRole("option", { name: "Table", exact: true });
  await expect(tableOption).toBeVisible();
  await tableOption.click();

  const table = page.locator(".stbl__table").first();
  await expect(table).toBeVisible();
  const cell0 = table.locator('td[data-row-index="0"][data-column-index="0"] .stbl__text');
  await cell0.click();
  await page.keyboard.type("`cell` ");
  await page.keyboard.insertText("·");
  await page.keyboard.insertText("代码");
  await page.keyboard.insertText("·");
  await expect(cell0.locator("code")).toHaveCount(2);
  await expect(cell0.locator("code").nth(0)).toHaveText("cell");
  await expect(cell0.locator("code").nth(1)).toHaveText("代码");

  const cell1 = table.locator('td[data-row-index="0"][data-column-index="1"] .stbl__text');
  await cell1.click();
  await page.keyboard.insertText("选中标记");
  await selectIn(cell1, 0, 4);
  await cdp.send("Input.imeSetComposition", { text: "·", selectionStart: 1, selectionEnd: 1 });
  await cdp.send("Input.insertText", { text: "·" });
  await expect(cell1.locator("code")).toHaveText("选中标记");
  await expect(cell1).toHaveText("选中标记");
});

test("Chinese IME block shortcuts, CJK @date mentions, and CJK-terminated autolinks work naturally", async ({ page }) => {
  await openPage(page, "cn-blocks", "Chinese Blocks");
  const blocks = page.locator('.block__editable[contenteditable="true"]');

  // 1. 1、 + fullwidth space -> numbered list
  await blocks.first().click();
  await page.keyboard.insertText("1、");
  await page.keyboard.insertText("\u3000");
  await expect(page.locator(".block--numbered")).toHaveCount(1);
  await page.keyboard.insertText("第一条");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");

  // 2. 【】 + space -> to-do list
  await page.keyboard.insertText("【】");
  await page.keyboard.press("Space");
  await expect(page.locator(".block--todo")).toHaveCount(1);
  await page.keyboard.insertText("完成适配");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");

  // 3. ···python + Enter -> Python code block
  await page.keyboard.insertText("···python");
  await page.keyboard.press("Enter");
  const codeBlock = page.locator(".block--code").first();
  await expect(codeBlock).toBeVisible();
  await expect(codeBlock).toContainText("Python");
  await page.keyboard.press("ControlOrMeta+Enter");

  // 4. Chinese prose + @今天 opens mention menu and inserts Today; Chinese punctuation terminates URL autolink.
  await page.keyboard.insertText("参考@今天");
  const menu = page.locator(".mention-menu");
  await expect(menu).toBeVisible();
  await expect(menu).toContainText("Today");
  await page.keyboard.press("Enter");
  const lastParagraph = blocks.last();
  await expect(lastParagraph.locator('.mention[data-mention="date"]')).toHaveAttribute("data-label", "Today");

  await page.keyboard.insertText("与https://example.com。");
  await expect(lastParagraph.locator('a[href="https://example.com"]')).toHaveText("https://example.com");
});
