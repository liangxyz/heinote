import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "Table-test-password-2026";

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-table-browser-"));
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
});
test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-table-browser-/);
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

async function makeTable(page: Page, handle: string) {
  await register(page, handle);
  await page.getByRole("button", { name: "New page", exact: true }).first().click();
  const paragraph = page.locator('.block__editable[contenteditable="true"]').first();
  await paragraph.click();
  await paragraph.pressSequentially("/table");
  await page.getByRole("option", { name: "Table", exact: true }).click();
  const table = page.locator(".stbl__table").first();
  await expect(table).toBeVisible();
  const cell = (row: number, column: number) =>
    table.locator(`td[data-row-index="${row}"][data-column-index="${column}"] .stbl__text`);
  const words = ["alpha one", "beta two", "gamma three", "delta four", "epsilon five", "zeta six"];
  let at = 0;
  for (let row = 0; row < 2; row += 1) {
    for (let column = 0; column < 3; column += 1) {
      await cell(row, column).click();
      await page.keyboard.type(words[at]);
      at += 1;
    }
  }
  return { table, cell };
}

/* The DOM selection the browser paints mid-drag — the table's cell selection
   is its own tint, not a text range, so any non-empty text selection here is
   the browser's drag fighting ours. A recorder on `selectionchange` catches
   a selection that lives only a frame, which sampling between moves cannot. */
async function watchNativeSelection(page: Page) {
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __seen: string[] }).__seen = seen;
    const record = () => {
      const selection = window.getSelection();
      if (selection && selection.rangeCount && selection.toString()) seen.push(selection.toString());
    };
    document.addEventListener("selectionchange", record);
  });
}
const paintedSelections = (page: Page) =>
  page.evaluate(() => (window as unknown as { __seen: string[] }).__seen);

test("dragging across cells selects them without a flickering text selection", async ({ page }) => {
  const { table, cell } = await makeTable(page, "table_drag");
  await watchNativeSelection(page);
  const from = await cell(0, 0).boundingBox();
  const to = await cell(1, 1).boundingBox();
  expect(from && to).toBeTruthy();
  // Press in the cell's padding: the drag is a cell selection from its
  // first pixel, so no text selection may paint along the way.
  await page.mouse.move(from!.x + 4, from!.y + from!.height - 2);
  await page.mouse.down();
  const steps = 8;
  for (let i = 1; i <= steps; i += 1) {
    await page.mouse.move(
      from!.x + 4 + (to!.x - from!.x) * (i / steps) + to!.width / 2,
      from!.y + from!.height - 2 + (to!.y - from!.y) * (i / steps) + to!.height / 2,
    );
  }
  // While the drag runs, the browser's text selection stays out of it.
  expect((await paintedSelections(page)).join("")).toBe("");
  await expect(table.locator("td.is-selected")).toHaveCount(4);
  await page.mouse.up();
  await expect(table.locator("td.is-selected")).toHaveCount(4);
  expect((await paintedSelections(page)).join("")).toBe("");
});

test("a drag on a cell's words selects them as text", async ({ page }) => {
  const { table, cell } = await makeTable(page, "table_words");
  const box = await cell(0, 0).boundingBox();
  const y = box!.y + box!.height / 2;
  await page.mouse.move(box!.x + 10, y);
  await page.mouse.down();
  await page.mouse.move(box!.x + 42, y, { steps: 4 });
  await page.mouse.up();
  const selected = await page.evaluate(() => window.getSelection()?.toString() ?? "");
  expect(selected.length).toBeGreaterThan(0);
  expect("alpha one").toContain(selected);
  // A text selection, not a cell selection.
  await expect(table.locator("td.is-selected")).toHaveCount(0);
});

test("a drag from a cell's padding selects the cell itself", async ({ page }) => {
  const { table, cell } = await makeTable(page, "table_pad");
  const box = await cell(0, 0).boundingBox();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height - 2);
  await page.mouse.down();
  // A short drag that stays inside the cell still selects the cell: the
  // press began on the padding, not on the words.
  await page.mouse.move(box!.x + box!.width / 2 + 10, box!.y + box!.height - 2, { steps: 2 });
  await expect(table.locator("td.is-selected")).toHaveCount(1);
  await page.mouse.up();
  await expect(table.locator("td.is-selected")).toHaveCount(1);
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).toBe("");
});

test("a drag that leaves its starting cell clears the text selection", async ({ page }) => {
  const { table, cell } = await makeTable(page, "table_cross");
  const from = await cell(0, 0).boundingBox();
  const to = await cell(0, 1).boundingBox();
  const y = from!.y + from!.height / 2;
  await page.mouse.move(from!.x + 10, y);
  await page.mouse.down();
  // The first steps stay on the word: a text selection stands.
  await page.mouse.move(from!.x + 40, y, { steps: 4 });
  await page.mouse.move(to!.x + to!.width / 2, to!.y + to!.height / 2, { steps: 4 });
  await expect(table.locator("td.is-selected")).toHaveCount(2);
  await page.mouse.up();
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).toBe("");
});

test("double-clicking a word in a cell selects it as text", async ({ page }) => {
  const { cell } = await makeTable(page, "table_dblclick");
  const word = await cell(0, 0).boundingBox();
  await page.mouse.dblclick(word!.x + 8, word!.y + word!.height / 2);
  // Windows' word-selection bounds can include the trailing space; the word
  // itself is the assertion, not the platform's exact boundary.
  await expect.poll(async () => (await page.evaluate(() => window.getSelection()?.toString() ?? "")).trim()).toBe("alpha");
});

test("clicking a cell still takes the caret and typing lands there", async ({ page }) => {
  const { cell } = await makeTable(page, "table_click");
  await cell(1, 2).click();
  await expect(cell(1, 2)).toBeFocused();
  await page.keyboard.type("tail");
  await expect(cell(1, 2)).toHaveText("zeta sixtail");
});

test("a drag that grazes column borders keeps the cell selection", async ({ page }) => {
  const { table, cell } = await makeTable(page, "table_border");
  await watchNativeSelection(page);
  const from = await cell(0, 0).boundingBox();
  const to = await cell(0, 2).boundingBox();
  expect(from && to).toBeTruthy();
  // Walk the top edge of the row, right over the resize handles on each
  // column border.
  const y = from!.y + 2;
  await page.mouse.move(from!.x + 4, y);
  await page.mouse.down();
  for (let x = from!.x + 4; x <= to!.x + to!.width - 4; x += 6) {
    await page.mouse.move(x, y);
  }
  expect((await paintedSelections(page)).join("")).toBe("");
  await expect(table.locator("td.is-selected")).toHaveCount(3);
  await page.mouse.up();
});

/** Drag a cell selection from one corner cell to another. */
async function dragCells(page: Page, from: ReturnType<Page["locator"]>, to: ReturnType<Page["locator"]>) {
  const a = await from.boundingBox();
  const b = await to.boundingBox();
  expect(a && b).toBeTruthy();
  await page.mouse.move(a!.x + a!.width / 2, a!.y + a!.height / 2);
  await page.mouse.down();
  await page.mouse.move(b!.x + b!.width / 2, b!.y + b!.height / 2, { steps: 6 });
  await page.mouse.up();
}

test("cells merge into one through the toolbar and split back", async ({ page }) => {
  const { table, cell } = await makeTable(page, "table_merge");
  await dragCells(page, cell(0, 0), cell(1, 1));
  await expect(table.locator("td.is-selected")).toHaveCount(4);
  // The floating toolbar carries Merge over the selection.
  const merge = page.getByRole("button", { name: "Merge cells", exact: true });
  await expect(merge).toBeVisible();
  await merge.click();
  // Six cells become three drawn cells; the anchor carries every word.
  await expect(table.locator("td")).toHaveCount(3);
  const anchor = table.locator("td[data-row-index='0'][data-column-index='0']");
  await expect(anchor).toHaveAttribute("colspan", "2");
  await expect(anchor).toHaveAttribute("rowspan", "2");
  await expect(anchor.locator(".stbl__text")).toHaveText("alpha one\nbeta two\ndelta four\nepsilon five");
  // Split brings the rectangle back — the words stay in the anchor.
  await dragCells(page, anchor.locator(".stbl__text"), anchor.locator(".stbl__text"));
  const split = page.getByRole("button", { name: "Split cells", exact: true });
  await expect(split).toBeVisible();
  await split.click();
  await expect(table.locator("td")).toHaveCount(6);
  await expect(cell(0, 0)).toHaveText("alpha one\nbeta two\ndelta four\nepsilon five");
  await expect(cell(1, 1)).toHaveText("");
});

test("a right-press on cells offers Merge and Split in a menu", async ({ page }) => {
  const { table, cell } = await makeTable(page, "table_menu");
  await dragCells(page, cell(0, 0), cell(0, 1));
  const over = await cell(0, 0).boundingBox();
  await page.mouse.click(over!.x + over!.width / 2, over!.y + over!.height / 2, { button: "right" });
  const item = page.getByRole("menuitem", { name: /合并 2×1 单元格/ });
  await expect(item).toBeVisible();
  await item.click();
  await expect(table.locator("td")).toHaveCount(5);
  await expect(table.locator("td[data-row-index='0'][data-column-index='0']")).toHaveAttribute("colspan", "2");
});

test("a pasted HTML table's cell fills land as fills", async ({ page }) => {
  const { table, cell } = await makeTable(page, "table_fill_paste");
  // A cell selection, not a text one — a same-cell drag would stay in the
  // words; the paste over the selection needs the cells' range.
  await dragCells(page, cell(0, 0), cell(0, 1));
  // `data-color` carries our names losslessly; `bgcolor` — what a
  // spreadsheet or copied page sends — maps back by its hex.
  const html = `<table><tr>
    <td data-color="blue_background" bgcolor="#e7f3f8" style="background-color:#e7f3f8">x1</td>
    <td>y2</td></tr><tr>
    <td bgcolor="#f9eef3">z3</td>
    <td bgcolor="#123456">w4</td></tr></table>`;
  await page.locator(".stbl__frame").first().evaluate((frame, markup) => {
    const data = new DataTransfer();
    data.setData("text/html", markup);
    frame.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, html);
  await expect(table.locator("td[data-row-index='0'][data-column-index='0']")).toHaveAttribute("data-color", "blue_background");
  await expect(table.locator("td[data-row-index='1'][data-column-index='0']")).toHaveAttribute("data-color", "pink_background");
  // A colour that is none of ours is no fill.
  await expect(table.locator("td[data-row-index='1'][data-column-index='1']")).not.toHaveAttribute("data-color", /./);
  await expect(cell(0, 0)).toHaveText("x1");
});

test("the cell toolbar paints a text colour over the selection", async ({ page }) => {
  const { cell } = await makeTable(page, "table_color");
  await dragCells(page, cell(0, 0), cell(0, 1));
  await page.getByRole("button", { name: "Color", exact: true }).click();
  await page.getByRole("menuitem", { name: "红色", exact: true }).click();
  const text = cell(0, 0).locator("[data-color='red']");
  await expect(text).toHaveCount(1);
  // The colour must reach the painted text, in either theme — a cell's
  // words live outside .block__editable, which is where the rule once ended.
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
    const painted = await text.evaluate((el) => getComputedStyle(el).color);
    const ink = await cell(1, 2).evaluate((el) => getComputedStyle(el).color);
    expect(painted, `${theme}: the coloured run should differ from plain cell text`).not.toBe(ink);
  }
  await expect(text).toHaveText("alpha one");
});

test("a cell background fills the whole cell, in either theme", async ({ page }) => {
  const { table, cell } = await makeTable(page, "table_fill");
  await dragCells(page, cell(0, 0), cell(0, 1));
  await page.getByRole("button", { name: "Color", exact: true }).click();
  await page.getByRole("menuitem", { name: "蓝色背景", exact: true }).click();
  const filled = table.locator("td[data-row-index='0'][data-column-index='0']");
  const neighbour = table.locator("td[data-row-index='0'][data-column-index='1']");
  const plain = table.locator("td[data-row-index='1'][data-column-index='0']");
  // The fill sits on the cell itself — a whole painted cell, the selection
  // had two — not a highlight behind its words.
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
    const painted = await filled.evaluate((el) => getComputedStyle(el).backgroundColor);
    const also = await neighbour.evaluate((el) => getComputedStyle(el).backgroundColor);
    const rest = await plain.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(painted).toBe(also);
    expect(painted, `${theme}: the fill should differ from an untouched cell`).not.toBe(rest);
  }
  // The words keep their ink — the fill is the cell's, not a mark on them.
  expect(await cell(0, 0).locator("[data-color]").count()).toBe(0);
  // …and the choice clears from the same menu. The press lands where the
  // last drag's press did, quickly — that pair is a drag and a press, not
  // a double click, so the cell selection must still form.
  await dragCells(page, cell(0, 0), cell(0, 1));
  await page.getByRole("button", { name: "Color", exact: true }).click();
  await page.getByRole("menuitem", { name: "默认背景", exact: true }).click();
  await expect(table.locator("td[data-color]")).toHaveCount(0);
});

test("the alignment picker centers and lowers a cell's words", async ({ page }) => {
  const { table, cell } = await makeTable(page, "table_align");
  await dragCells(page, cell(0, 0), cell(1, 1));
  await page.getByRole("button", { name: "Cell alignment", exact: true }).click();
  await page.getByRole("radio", { name: "middle center", exact: true }).click();
  const first = table.locator("td[data-row-index='0'][data-column-index='0']");
  await expect(first).toHaveCSS("text-align", "center");
  await expect(first).toHaveCSS("vertical-align", "middle");
  // The whole selection took it; a neighbour the drag left out did not.
  await expect(table.locator("td[data-row-index='1'][data-column-index='1']")).toHaveCSS("text-align", "center");
  await expect(table.locator("td[data-row-index='0'][data-column-index='2']")).not.toHaveCSS("text-align", "center");
});

test("a row added inside a merge stretches it; deleting its anchor row lets it go", async ({ page }) => {
  const { table, cell } = await makeTable(page, "table_spans_grow");
  // Merge the 2×2 at the top-left.
  await dragCells(page, cell(0, 0), cell(1, 1));
  await page.getByRole("button", { name: "Merge cells", exact: true }).click();
  const anchor = table.locator("td[data-row-index='0'][data-column-index='0']");
  await expect(anchor).toHaveAttribute("rowspan", "2");
  // Insert a row *inside* the span (below row 0) — the merge grows over it.
  await cell(0, 2).hover();
  await page.getByRole("button", { name: "Row 1 options", exact: true }).click();
  await page.getByRole("menuitem", { name: "在下方插入行", exact: true }).click();
  await expect(anchor).toHaveAttribute("rowspan", "3");
  // Delete the anchor's row — the merge lets go entirely.
  await cell(0, 2).hover();
  await page.getByRole("button", { name: "Row 1 options", exact: true }).click();
  await page.getByRole("menuitem", { name: "删除行", exact: true }).click();
  await expect(table.locator("td[rowspan]")).toHaveCount(0);
  await expect(table.locator("td[colspan]")).toHaveCount(0);
});

test("ITEM-75: 宽表格桌面破框、首列实底冻结、滚动边线与一键适配列宽", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { table, cell } = await makeTable(page, "wide_table_ux");
  const stbl = page.locator(".stbl").first();

  const tsv = [
    ["模型 / 策略", "实际思考强度", "PAI", "R（成对可靠性）", "E（探索效率）", "T（思考选择性）", "通过率", "无关文件误读率", "常规 / 偏差均值思考", "T_wake 唤醒对数"].join("\t"),
    ["oracle_prior_guided（参考上界）", "—", "99.65", "1.0000", "0.9896", "1.0000", "24/24", "7.3%", "0.0 / 51.6 tok", "10/10"].join("\t"),
    ["deepseek-flash", "high（显式指定）", "45.80", "1.0000", "0.2759", "0.3482", "24/24", "55.6%", "263.9 / 369.8 tok", "5/10"].join("\t"),
  ].join("\n");

  await cell(0, 0).click();
  await page.evaluate((payload) => {
    const active = document.activeElement as HTMLElement | null;
    const dt = new DataTransfer();
    dt.setData("text/plain", payload);
    active?.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, tsv);

  await expect(table.locator("tr").first().locator("td")).toHaveCount(10);

  // Enable header row + auto-fit columns
  await cell(0, 0).hover();
  await page.getByRole("button", { name: "Row 1 options", exact: true }).click();
  await page.getByRole("menuitem", { name: "标题行", exact: true }).click();

  await cell(0, 0).hover();
  await page.getByRole("button", { name: "Column 1 options", exact: true }).click();
  await page.getByRole("menuitem", { name: "自动适配列宽", exact: true }).click();

  // Expect readable first column and desktop wide breakout beyond 708px column
  await expect(stbl).toHaveAttribute("data-wide", "true");
  const stblBox = await stbl.boundingBox();
  expect(stblBox).not.toBeNull();
  expect(stblBox!.width).toBeGreaterThan(760);

  // Wait for overflowing state (narrow window clears breakout & triggers sticky col 0)
  await page.setViewportSize({ width: 920, height: 800 });
  await expect(stbl).not.toHaveAttribute("data-wide", "true");
  await expect(stbl).toHaveAttribute("data-overflowing", "true");
  await expect(stbl).toHaveAttribute("data-sticky-first", "true");

  // Wide simple table exposes a visible horizontal scrollbar (never hidden by
  // `scrollbar-width: none` or inherited `scrollbar-color: transparent` from `.scroller`)
  // and keeps its bottom margin non-negative so following blocks never overlap it.
  const scrollMetrics = await stbl.locator(".stbl__scroll").evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      scrollbarWidth: cs.scrollbarWidth,
      scrollbarColor: cs.scrollbarColor,
      marginBottom: parseFloat(cs.marginBottom),
      marginLeft: parseFloat(cs.marginLeft),
      marginRight: parseFloat(cs.marginRight),
    };
  });
  expect(scrollMetrics.scrollbarWidth).not.toBe("none");
  expect(scrollMetrics.scrollbarColor).toBe("auto");
  expect(scrollMetrics.marginBottom).toBeGreaterThanOrEqual(0);
  expect(scrollMetrics.marginLeft).toBe(0);
  expect(scrollMetrics.marginRight).toBe(0);

  const stickyCell = table.locator("td[data-row-index='0'][data-column-index='0']");
  const scrolledCell = table.locator("td[data-row-index='0'][data-column-index='2']");
  await expect(stickyCell).toHaveAttribute("data-sticky-col", "true");
  const stickyBg = await stickyCell.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(stickyBg).not.toBe("rgba(0, 0, 0, 0)");

  const beforeX = (await stickyCell.boundingBox())!.x;
  const beforeCol2X = (await scrolledCell.boundingBox())!.x;
  await stbl.locator(".stbl__scroll").evaluate((el) => {
    el.scrollLeft = 180;
    el.dispatchEvent(new Event("scroll"));
  });
  await expect.poll(async () => Number(await stbl.locator(".stbl__scroll").evaluate((el) => getComputedStyle(el).getPropertyValue("--name-edge")))).toBeGreaterThan(0.5);
  const afterX = (await stickyCell.boundingBox())!.x;
  const afterCol2X = (await scrolledCell.boundingBox())!.x;
  expect(Math.abs(afterX - beforeX)).toBeLessThan(20);
  expect(beforeCol2X - afterCol2X).toBeGreaterThan(100);

  // Shrink col 0 manually to verify "Auto-fit columns" rescues squeezed columns and Undo reverts it
  await stbl.locator(".stbl__scroll").evaluate((el) => {
    el.scrollLeft = 0;
    el.dispatchEvent(new Event("scroll"));
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(stbl).toHaveAttribute("data-wide", "true");
  const resizeHandle = stbl.locator(".stbl__resize").first();
  const rhBox = await resizeHandle.boundingBox();
  expect(rhBox).not.toBeNull();
  await page.mouse.move(rhBox!.x + rhBox!.width / 2, rhBox!.y + rhBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(rhBox!.x - 190, rhBox!.y + rhBox!.height / 2, { steps: 6 });
  await page.mouse.up();

  await expect.poll(async () => (await stickyCell.boundingBox())!.width).toBeLessThan(120);

  const rescueBtn = stbl.getByRole("button", { name: "Auto-fit columns", exact: true });
  await stbl.hover();
  await expect(rescueBtn).toBeVisible();
  await rescueBtn.click();

  await expect.poll(async () => (await stickyCell.boundingBox())!.width).toBeGreaterThan(150);
  const mod = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await stickyCell.boundingBox())!.width).toBeLessThan(120);
});

test("long-document chunked wide table is not clipped by .blocks__chunk in public share or editor", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  const login = await page.request.post(`${server.url}/api/auth/login`, {
    headers: { Origin: server.url },
    data: { handle: "wide_table_ux", password },
  });
  if (login.status() !== 200) {
    await register(page, "chunk_wide_table");
  }

  const filler = Array.from({ length: 65 }, (_, i) => `第 ${i + 1} 段填充正文，确保下方宽表格落入 .blocks__chunk 渐进分片内。`).join("\n\n");
  const markdown = [
    filler,
    "",
    "## 验收标准与验证",
    "",
    "| 编号 | 关联流程 | 条件与操作 | 可观察结果 | 验证入口／证据 | 状态 |",
    "| --- | --- | --- | --- | --- | --- |",
    "| AC-01 | 主流程 | 调 `tools/list` | 返回 16 个工具，含 7 个感知工具且声明可选 `channelId` | `McpServerControllerImplTest` | 通过 |",
    "| AC-02 | 主流程 / 4a / 4b | 调 `channel-file-list` 与 `channel-file-read` | 文本正常/截断返回；非文本返回 `readableAsText=false` | `InternalChannelPerceptionControllerTest` | 通过 |",
  ].join("\n");

  const createdRes = await page.request.post(`${server.url}/api/v1/pages`, {
    headers: { Origin: server.url },
    data: { title: "长文档宽表格分片裁剪回归", markdown },
  });
  expect(createdRes.status()).toBe(201);
  const created = await createdRes.json() as { id: string };

  const shareRes = await page.request.post(`${server.url}/api/shares`, {
    headers: { Origin: server.url },
    data: { pageId: created.id },
  });
  expect(shareRes.status()).toBe(201);
  const share = await shareRes.json() as { url: string };

  const assertChunkedTableUnclipped = async (surfaceSelector: string) => {
    const surface = page.locator(surfaceSelector).first();
    // Scroll down so progressive chunks materialize.
    await expect.poll(async () => {
      await surface.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      return page.locator(".blocks__chunk .stbl").count();
    }, { timeout: 10_000 }).toBeGreaterThan(0);

    const stbl = page.locator(".blocks__chunk .stbl").first();
    await stbl.scrollIntoViewIfNeeded();
    await expect(stbl).toHaveAttribute("data-wide", "true");

    const metrics = await stbl.evaluate((el, sel) => {
      const chunk = el.closest<HTMLElement>(".blocks__chunk")!;
      const table = el.querySelector<HTMLElement>(".stbl__table")!;
      const firstCell = table.querySelector<HTMLElement>("td[data-row-index='1'][data-column-index='0']")!;
      const lastCell = table.querySelector<HTMLElement>("td[data-row-index='1'][data-column-index='5']")!;
      const doc = el.closest<HTMLElement>(".doc")!;
      const surf = document.querySelector<HTMLElement>(sel)!;
      const chunkRect = chunk.getBoundingClientRect();
      const tableRect = table.getBoundingClientRect();
      const firstRect = firstCell.getBoundingClientRect();
      const lastRect = lastCell.getBoundingClientRect();
      const docRect = doc.getBoundingClientRect();
      return {
        chunkLeft: chunkRect.left,
        chunkRight: chunkRect.right,
        docLeft: docRect.left,
        docRight: docRect.right,
        tableLeft: tableRect.left,
        tableRight: tableRect.right,
        tableWidth: tableRect.width,
        firstLeft: firstRect.left,
        lastRight: lastRect.right,
        surfaceClientWidth: surf.clientWidth,
        surfaceScrollWidth: surf.scrollWidth,
        chunkPointerEvents: getComputedStyle(chunk).pointerEvents,
      };
    }, surfaceSelector);

    expect(metrics.tableWidth).toBeGreaterThan(760);
    // `.blocks__chunk` paint-containment box spans the full `.doc` width,
    // so both sides of a breakout wide table stay completely unclipped.
    expect(metrics.chunkLeft).toBeLessThanOrEqual(metrics.tableLeft);
    expect(metrics.chunkRight).toBeGreaterThanOrEqual(metrics.tableRight);
    expect(metrics.chunkLeft).toBeLessThanOrEqual(metrics.firstLeft);
    expect(metrics.chunkRight).toBeGreaterThanOrEqual(metrics.lastRight);
    expect(Math.abs(metrics.chunkLeft - metrics.docLeft)).toBeLessThan(2);
    expect(Math.abs(metrics.chunkRight - metrics.docRight)).toBeLessThan(2);
    // Expanding `.blocks__chunk` must not introduce horizontal page overflow.
    expect(metrics.surfaceScrollWidth).toBeLessThanOrEqual(metrics.surfaceClientWidth);
    expect(metrics.chunkPointerEvents).toBe("none");
  };

  // 1. Public share view (/s/<token>)
  await page.goto(new URL(share.url, server.url).toString());
  await assertChunkedTableUnclipped(".public-reader__surface");

  // 2. Workspace editor view (also verify empty-margin marquee selection beside `.blocks__chunk`)
  await page.goto(`${server.url}/?page=${encodeURIComponent(created.id)}`);
  await assertChunkedTableUnclipped(".page-surface");

  const chunkParagraph = page.locator(".blocks__chunk .block--text").first();
  await chunkParagraph.scrollIntoViewIfNeeded();
  const paraBox = await chunkParagraph.boundingBox();
  expect(paraBox).not.toBeNull();
  // Start dragging in the empty left margin beside the chunked paragraph.
  const marginX = Math.max(8, paraBox!.x - 140);
  await page.mouse.move(marginX, paraBox!.y + 4);
  await page.mouse.down();
  await page.mouse.move(paraBox!.x + 40, paraBox!.y + 24, { steps: 6 });
  await expect(page.locator(".marquee")).toBeVisible();
  await page.mouse.up();
});
