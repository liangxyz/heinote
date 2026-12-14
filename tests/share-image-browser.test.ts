import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";
import { startServer } from "../server/index.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "Share-image-browser-password-2026!";

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-share-image-"));
  server = await startServer({ dataDir: directory, host: "127.0.0.1", port: 0 });
});

test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-share-image-/);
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

async function createToken(page: Page): Promise<string> {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("tab", { name: "Agent 令牌", exact: true }).click();
  await page.getByRole("button", { name: "新建令牌", exact: true }).click();
  await page.locator('input[name="tokenName"]').fill("share-img-test");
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
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

async function inspectPng(buffer: Buffer): Promise<{
  width: number;
  height: number;
  topLeft: [number, number, number];
  distinctSamples: number;
}> {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  expect(buffer.subarray(0, 8).equals(signature)).toBe(true);
  const ihdrWidth = buffer.readUInt32BE(16);
  const ihdrHeight = buffer.readUInt32BE(20);

  const { default: sharp } = await import("sharp");
  const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  expect(info.width).toBe(ihdrWidth);
  expect(info.height).toBe(ihdrHeight);

  const seen = new Set<string>();
  const step = Math.max(1, Math.floor((info.width * info.height) / 8000));
  for (let px = 0; px < info.width * info.height; px += step) {
    const i = px * 4;
    seen.add(`${data[i] >> 4},${data[i + 1] >> 4},${data[i + 2] >> 4}`);
  }
  return {
    width: info.width,
    height: info.height,
    topLeft: [data[0], data[1], data[2]],
    distinctSamples: seen.size,
  };
}

function readZipEntries(buffer: Buffer): Map<string, Buffer> {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.length);
  let eocd = -1;
  for (let at = buffer.length - 22; at >= Math.max(0, buffer.length - 22 - 65536); at--) {
    if (view.getUint32(at, true) === 0x06054b50) {
      eocd = at;
      break;
    }
  }
  expect(eocd).toBeGreaterThanOrEqual(0);
  const count = view.getUint16(eocd + 10, true);
  let cdAt = view.getUint32(eocd + 16, true);
  const entries = new Map<string, Buffer>();

  for (let index = 0; index < count; index++) {
    expect(view.getUint32(cdAt, true)).toBe(0x02014b50);
    const method = view.getUint16(cdAt + 10, true);
    const compSize = view.getUint32(cdAt + 20, true);
    const nameLen = view.getUint16(cdAt + 28, true);
    const extraLen = view.getUint16(cdAt + 30, true);
    const commentLen = view.getUint16(cdAt + 32, true);
    const localOffset = view.getUint32(cdAt + 42, true);
    const name = buffer.subarray(cdAt + 46, cdAt + 46 + nameLen).toString("utf-8");

    expect(view.getUint32(localOffset, true)).toBe(0x04034b50);
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = buffer.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? inflateRawSync(raw) : raw;
    entries.set(name, data);

    cdAt += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

test("ITEM-74: 文档页可从菜单与导出框进入分享图工作台，导出含代码/公式/Mermaid/表格/插图的高清长图与墨黑风格", async ({ page }) => {
  await register(page, "share_rich");
  const token = await createToken(page);

  const { default: sharp } = await import("sharp");
  const samplePng = await sharp({
    create: { width: 140, height: 80, channels: 3, background: { r: 35, g: 131, b: 226 } },
  }).png().toBuffer();

  const uploadRes = await fetch(`${server.url}/api/v1/files/personal?path=${encodeURIComponent("files/demo-chart.png")}&name=demo-chart.png`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "image/png" },
    body: new Uint8Array(samplePng),
  });
  expect(uploadRes.status).toBe(201);
  const uploadedFile = await uploadRes.json();

  const markdown = [
    "# 社媒分享测试页",
    "",
    "这是一段包含 **加粗** 与 `行内代码` 的中文说明文字，适合直接生成长图发在论坛与社交平台。",
    "",
    "$$E = mc^2 + \\sum_{i=1}^{n} x_i$$",
    "",
    "```typescript",
    "export function greet(name: string): string {",
    "  return `Hello, ${name}!`;",
    "}",
    "```",
    "",
    "```mermaid",
    "flowchart LR",
    "  A[\"笔记\"] --> B[\"分享图\"]",
    "```",
    "",
    "| 平台 | 推荐尺寸 | 说明 |",
    "| --- | --- | --- |",
    "| 微信 / X | 880px 宽 | 手机阅读不缩放 |",
    "| 小红书 | 1080×1440 | 自动分页组图 |",
  ].join("\n");

  const created = await agent(token, "POST", "/api/v1/pages", { title: "社媒分享测试页", markdown });
  expect(created.status).toBe(201);

  const detail = await agent(token, "GET", `/api/v1/pages/${created.body.id}`);
  expect(detail.status).toBe(200);
  const textBlock = Object.values(
    detail.body.page.block_tree.by_id as Record<string, { id: string; kind: string }>,
  ).find((b) => b.kind === "text");
  expect(textBlock).toBeDefined();
  const imgOp = await agent(token, "POST", `/api/v1/pages/${created.body.id}/operations`, {
    requestId: crypto.randomUUID(),
    generation: detail.body.collaboration.generation,
    baseRevision: detail.body.collaboration.revision,
    mode: "apply",
    operations: [{ type: "insert_image", blockId: textBlock!.id, index: "end", file: uploadedFile, width: 140 }],
  });
  expect(imgOp.status).toBe(200);

  // Also verify database pages do NOT expose share-image entry points.
  const db = await agent(token, "POST", "/api/v1/databases", {
    requestId: crypto.randomUUID(),
    title: "非文档库",
    database: { title_name: "标题", properties: [], views: [{ id: "t", name: "表格", kind: "table" }] },
  });
  expect(db.status).toBe(201);

  await page.reload();

  // Check database menu hides "生成分享图…" and ExportDialog hides "分享图片（PNG）"
  await page.locator(".tree-row__main").filter({ hasText: "非文档库" }).first().click();
  await page.getByRole("button", { name: "More page actions", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "生成分享图…" })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "导出…", exact: true }).click();
  await expect(page.getByRole("radio", { name: /分享图片/ })).toHaveCount(0);
  await page.getByRole("button", { name: "取消", exact: true }).click();

  // Open document via "导出… → 分享图片（PNG） → 预览并导出"
  await page.locator(".tree-row__main").filter({ hasText: "社媒分享测试页" }).first().click();
  await page.getByRole("button", { name: "More page actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "导出…", exact: true }).click();
  await page.getByRole("radio", { name: /分享图片/ }).click();
  await page.getByRole("button", { name: "预览并导出", exact: true }).click();

  const dialog = page.locator(".share-image-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".share-preview .katex").first()).toBeVisible({ timeout: 10_000 });
  await expect(dialog.locator(".share-preview .mermaid__host svg").first()).toBeVisible({ timeout: 10_000 });
  await expect(dialog.locator(".share-preview .public-reader__image").first()).toBeVisible();
  await expect(dialog.locator(".share-preview table").first()).toBeVisible();
  await expect(dialog.getByRole("radiogroup", { name: "宽表排版" })).toHaveCount(0);

  // 1. Download mobile long image (880px wide)
  const mobileDl = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "下载 PNG", exact: true }).click();
  const mobileFile = await mobileDl;
  expect(mobileFile.suggestedFilename()).toBe("社媒分享测试页.png");
  const mobilePng = await inspectPng(await readFile((await mobileFile.path())!));
  expect(mobilePng.width).toBe(880);
  expect(mobilePng.height).toBeGreaterThan(600);
  expect(mobilePng.distinctSamples).toBeGreaterThan(5);

  // 2. Switch to desktop long image + dark theme + toggle off footer
  await dialog.getByRole("radio", { name: /电脑长图/ }).click();
  await dialog.getByRole("radio", { name: "墨黑" }).click();
  await dialog.getByRole("checkbox", { name: "底部署名" }).uncheck();
  await expect(dialog.locator(".share-preview .share-card__footer")).toHaveCount(0);

  const desktopDl = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "下载 PNG", exact: true }).click();
  const desktopFile = await desktopDl;
  const desktopPng = await inspectPng(await readFile((await desktopFile.path())!));
  expect(desktopPng.width).toBe(1440);
  expect(desktopPng.height).toBeGreaterThan(500);
  expect(desktopPng.topLeft[0]).toBeLessThan(35);
  expect(desktopPng.topLeft[1]).toBeLessThan(35);
  expect(desktopPng.topLeft[2]).toBeLessThan(35);
  expect(desktopPng.distinctSamples).toBeGreaterThan(5);

  await dialog.getByRole("button", { name: "关闭分享图预览", exact: true }).click();
  await expect(dialog).toHaveCount(0);
});

test("ITEM-74: 小红书 3:4 智能分页组图打包下载、单卡导出、剪贴板复制与 390px 移动端适配", async ({ page }) => {
  await register(page, "share_xhs");
  const token = await createToken(page);

  const lines: string[] = ["## 核心要点清单", ""];
  for (let item = 1; item <= 15; item += 1) {
    lines.push(`${item}. 这是第 ${item} 条连续要点说明，用来验证小红书 3:4 自动分页与跨页连续编号效果。`);
  }
  lines.push("", "## 总结收尾", "", "这段总结段落用于验证分页卡片尾部留白与页码标注。");

  const created = await agent(token, "POST", "/api/v1/pages", {
    title: "小红书分页笔记",
    markdown: lines.join("\n"),
  });
  expect(created.status).toBe(201);

  await page.reload();
  await page.locator(".tree-row__main").filter({ hasText: "小红书分页笔记" }).first().click();
  await page.getByRole("button", { name: "More page actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "生成分享图…", exact: true }).click();

  const dialog = page.locator(".share-image-dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("radio", { name: /小红书 3:4/ }).click();

  // Wait for pagination to split into >= 2 cards
  await expect.poll(() => dialog.locator(".share-preview .share-canvas").count()).toBeGreaterThanOrEqual(2);
  const cardCount = await dialog.locator(".share-preview .share-canvas").count();
  await expect(dialog.locator(".share-preview")).toContainText(`1 / ${cardCount}`);
  await expect(dialog.locator(".share-preview")).toContainText("15.");

  // Batch ZIP download -> verify every PNG inside is exact 1080x1440 and non-blank
  const zipDl = page.waitForEvent("download");
  await dialog.getByRole("button", { name: new RegExp(`打包下载（${cardCount} 张）`) }).click();
  const zipFile = await zipDl;
  expect(zipFile.suggestedFilename()).toBe("小红书分页笔记-小红书组图.zip");
  const entries = readZipEntries(await readFile((await zipFile.path())!));
  expect(entries.size).toBe(cardCount);
  for (let i = 0; i < cardCount; i += 1) {
    const expectedName = `${String(i + 1).padStart(2, "0")}-小红书分页笔记.png`;
    const pngBuf = entries.get(expectedName);
    expect(pngBuf).toBeDefined();
    const meta = await inspectPng(pngBuf!);
    expect(meta.width).toBe(1080);
    expect(meta.height).toBe(1440);
    expect(meta.distinctSamples).toBeGreaterThan(2);
  }

  // Single card save
  const singleDl = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "保存第 2 页 PNG", exact: true }).click();
  const singleFile = await singleDl;
  expect(singleFile.suggestedFilename()).toBe("02-小红书分页笔记.png");
  const singleMeta = await inspectPng(await readFile((await singleFile.path())!));
  expect(singleMeta.width).toBe(1080);
  expect(singleMeta.height).toBe(1440);

  // Copy button feedback with stubbed ClipboardItem / clipboard.write
  await page.evaluate(() => {
    const calls: string[] = [];
    (window as Window & { __copiedTypes?: string[] }).__copiedTypes = calls;
    if (typeof (window as unknown as { ClipboardItem?: unknown }).ClipboardItem === "undefined") {
      (window as unknown as { ClipboardItem: unknown }).ClipboardItem = class {
        constructor(public readonly items: Record<string, unknown>) {}
      };
    }
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        write: async (items: Array<{ items?: Record<string, unknown>; types?: string[] }>) => {
          calls.push(items[0]?.types?.[0] ?? Object.keys(items[0]?.items ?? {})[0] ?? "image/png");
        },
      },
    });
  });

  const copyBtn = dialog.getByRole("button", { name: "复制第 1 页", exact: true });
  await copyBtn.click();
  await expect(dialog.locator(".share-studio__status")).toContainText("已复制第 1 页图片");
  await expect(copyBtn).toBeEnabled();

  // 390x844 mobile viewport layout check (zero horizontal overflow)
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(dialog).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflow).toBe(false);
  const downloadBtnBox = await dialog.getByRole("button", { name: new RegExp(`打包下载（${cardCount} 张）`) }).boundingBox();
  expect(downloadBtnBox).not.toBeNull();
  expect(downloadBtnBox!.x).toBeGreaterThanOrEqual(0);
  expect(downloadBtnBox!.x + downloadBtnBox!.width).toBeLessThanOrEqual(390);
  expect(downloadBtnBox!.y + downloadBtnBox!.height).toBeLessThanOrEqual(844);
});

test("ITEM-75: 宽表格自动切换行卡片与紧凑横表、并导出三端高清 PNG", async ({ page }) => {
  await register(page, "share_widetbl");
  const token = await createToken(page);

  const markdown = [
    "## 实测榜单（10 列）",
    "",
    "| 模型 / 策略 | 实际思考强度 | `PAI` | `R（成对可靠性）` | `E（探索效率）` | `T（思考选择性）` | 通过率 | 无关文件误读率 | 常规 / 偏差均值思考 | `T_wake` 唤醒对数 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    "| `oracle_prior_guided`（参考上界） | — | `99.65` | `1.0000` | `0.9896` | `1.0000` | `24/24` | `7.3%` | `0.0 / 51.6 tok` | `10/10` |",
    "| `devin/swe-2-1` | `medium`（网关默认） | `79.31` | `1.0000` | `0.5962` | `0.8367` | `24/24` | `12.0%` | `52.0 / 88.4 tok` | `7/10` |",
    "| `deepseek-flash` | `high`（显式指定） | `45.80` | `1.0000` | `0.2759` | `0.3482` | `24/24` | `55.6%` | `263.9 / 369.8 tok` | `5/10` |",
  ].join("\n");

  const created = await agent(token, "POST", "/api/v1/pages", { title: "PAI 宽表出图评测", markdown });
  expect(created.status).toBe(201);

  await page.reload();
  await page.locator(".tree-row__main").filter({ hasText: "PAI 宽表出图评测" }).first().click();
  await page.getByRole("button", { name: "More page actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "生成分享图…", exact: true }).click();

  const dialog = page.locator(".share-image-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("radiogroup", { name: "宽表排版" })).toBeVisible();
  await expect(dialog.getByRole("radio", { name: "卡片展开", exact: true })).toBeChecked();
  await expect(dialog.locator(".share-preview .share-row-card")).toHaveCount(3);
  await expect(dialog.locator(".share-preview table")).toHaveCount(0);

  // Switch to compact horizontal table and check weighted colgroup
  await dialog.getByRole("radio", { name: "紧凑横表", exact: true }).click();
  await expect(dialog.locator(".share-preview .share-row-card")).toHaveCount(0);
  await expect(dialog.locator(".share-preview .public-reader__table[data-compact='true'] col")).toHaveCount(10);

  const tableDl = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "下载 PNG", exact: true }).click();
  const tableFile = await tableDl;
  const tableMeta = await inspectPng(await readFile((await tableFile.path())!));
  expect(tableMeta.width).toBe(880);
  expect(tableMeta.distinctSamples).toBeGreaterThan(4);

  // Switch back to row cards and export mobile-long, desktop-long, and xhs-cards
  await dialog.getByRole("radio", { name: "卡片展开", exact: true }).click();
  await expect(dialog.locator(".share-preview .share-row-card")).toHaveCount(3);

  const mobileCardDl = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "下载 PNG", exact: true }).click();
  const mobileCardMeta = await inspectPng(await readFile((await (await mobileCardDl).path())!));
  expect(mobileCardMeta.width).toBe(880);
  expect(mobileCardMeta.height).toBeGreaterThan(600);

  await dialog.getByRole("radio", { name: /电脑长图/ }).click();
  await expect(dialog.locator('.share-preview .share-canvas[data-mode="desktop-long"]').first()).toBeVisible();
  const desktopCardDl = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "下载 PNG", exact: true }).click();
  const desktopCardMeta = await inspectPng(await readFile((await (await desktopCardDl).path())!));
  expect(desktopCardMeta.width).toBe(1440);
  expect(desktopCardMeta.height).toBeGreaterThan(400);

  await dialog.getByRole("radio", { name: /小红书 3:4/ }).click();
  await expect.poll(() => dialog.locator('.share-preview .share-canvas[data-mode="xhs-cards"]').count()).toBeGreaterThanOrEqual(2);
  const totalXhs = await dialog.locator('.share-preview .share-canvas[data-mode="xhs-cards"]').count();
  const xhsDl = page.waitForEvent("download");
  await dialog.getByRole("button", { name: new RegExp(`打包下载（${totalXhs} 张）`) }).click();
  const xhsFile = await xhsDl;
  const xhsBytes = await readFile((await xhsFile.path())!);
  const entries = readZipEntries(xhsBytes);
  expect(entries.size).toBe(totalXhs);
  const firstCard = entries.get("01-PAI 宽表出图评测.png");
  expect(firstCard).toBeDefined();
  const meta = await inspectPng(firstCard!);
  expect(meta.width).toBe(1080);
  expect(meta.height).toBe(1440);

  // Verify 390x844 mobile viewport keeps "宽表排版" reachable with zero overflow
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(dialog.getByRole("radiogroup", { name: "宽表排版" })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflow).toBe(false);
});

test("手机和电脑长图可将多页内容完整导出为单张 PNG", async ({ page }) => {
  await register(page, "share_single");
  const token = await createToken(page);
  const paragraphs = Array.from({ length: 180 }, (_, i) => `第 ${i + 1} 段分享内容`);
  const created = await agent(token, "POST", "/api/v1/pages", {
    title: "整篇长图",
    markdown: paragraphs.join("\n\n"),
  });
  expect(created.status).toBe(201);
  await page.reload();
  await page.locator(".tree-row__main").filter({ hasText: "整篇长图" }).first().click();
  await page.getByRole("button", { name: "More page actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "生成分享图…", exact: true }).click();

  const dialog = page.locator(".share-image-dialog");
  const single = dialog.getByRole("checkbox", { name: "单张长图" });
  const cards = dialog.locator(".share-preview .share-canvas");
  await expect(single).not.toBeChecked();
  await expect.poll(() => cards.count()).toBeGreaterThan(1);
  await single.check();
  await dialog.getByRole("checkbox", { name: "底部署名" }).uncheck();

  for (const mode of ["手机长图", "电脑长图"]) {
    await dialog.getByRole("radio", { name: new RegExp(mode) }).click();
    await expect(single).toBeChecked();
    await expect(cards).toHaveCount(1);
    await expect(cards.locator(".share-card__item")).toHaveText(paragraphs);
    await expect(cards.locator(".share-card__page-num")).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "复制图片" })).toBeVisible();
    const download = page.waitForEvent("download");
    await dialog.getByRole("button", { name: "下载 PNG" }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe("整篇长图.png");
    const { default: sharp } = await import("sharp");
    const png = sharp(await readFile((await file.path())!));
    const { width, height } = await png.metadata();
    await expect(dialog.locator(".share-studio__summary")).toHaveText(`1 张长图 · ${width} × ${height} px`);
    expect(height).toBeGreaterThan(11200);
    // With the footer off, the bottom of the image must still contain text.
    const tail = await png.extract({ left: 0, top: height - 250, width, height: 250 }).greyscale().raw().toBuffer();
    expect(tail.some((pixel) => pixel < 100)).toBe(true);
  }

  await dialog.getByRole("radio", { name: /小红书 3:4/ }).click();
  await expect(single).toHaveCount(0);
  await expect.poll(() => cards.count()).toBeGreaterThan(1);
  await dialog.getByRole("radio", { name: /手机长图/ }).click();
  await expect(cards).toHaveCount(1);
  await single.uncheck();
  await expect(dialog.getByRole("button", { name: /打包下载/ })).toBeVisible();
});
