import { test as base, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";
import { ZipStream } from "../src/core/zip.ts";

// UC-20 回归：覆盖浏览器端目录打包扫描、单文件 zip 切片检视、Markdown 导入的文件读超时/报错、
// 超上限预拒、扫描中取消与取消后立即重选的竞态隔离。
type App = Awaited<ReturnType<typeof startServer>>;
const password = "Import-scan-browser-password-2026!";

type PickedFile = {
  name: string;
  rel?: string;
  body?: string;
  /** 伪造 Blob.size，用来在不真的读 4 GB 的前提下踩到打包上限。 */
  size?: number;
  /** 伪造读取失败，模拟被其他程序独占或不可用的句柄。 */
  fail?: string;
  /** 延迟 ms 后才失败/返回，用来验证扫描中取消与新旧扫描隔离。 */
  delayMs?: number;
};

const test = base.extend<{ app: App }>({
  app: async ({}, use) => {
    const directory = await mkdtemp(join(tmpdir(), "notes-import-scan-browser-"));
    let server: App | undefined;
    try {
      server = await startServer({ dataDir: directory, host: "127.0.0.1", port: 0, github: null });
      await use(server);
    } finally {
      await server?.close();
      const target = resolve(directory);
      expect(dirname(target)).toBe(resolve(tmpdir()));
      expect(basename(target)).toMatch(/^notes-import-scan-browser-/);
      await rm(target, { recursive: true, force: true });
    }
  },
});
test.use({ trace: "off", screenshot: "off", video: "off" });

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

async function openImportWizard(
  page: Page,
  app: App,
  handle: string,
  settingKey: "import-obsidian" | "import-onenote" | "import-folder",
  groupName: string,
) {
  await register(page, app, handle);
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await expect(settings(page)).toBeVisible();
  const dialog = settings(page);
  await dialog.getByRole("tab", { name: "数据", exact: true }).or(dialog.getByRole("button", { name: "数据", exact: true })).click();
  await dialog.locator(`[data-setting="${settingKey}"]`).click();
  await expect(dialog.getByRole("group", { name: groupName, exact: true })).toBeVisible();
  return dialog;
}

/** Feed the hidden webkitdirectory input a synthetic folder, the way the OS picker would. */
async function pickFolder(page: Page, files: PickedFile[]) {
  await page.evaluate((picked) => {
    const input = document.querySelector('input[type="file"][webkitdirectory]');
    if (!(input instanceof HTMLInputElement)) throw new Error("folder input not found");
    const transfer = new DataTransfer();
    for (const spec of picked) {
      const file = new File([spec.body ?? "# 笔记"], spec.name, { type: "text/markdown" });
      if (spec.rel) Object.defineProperty(file, "webkitRelativePath", { value: spec.rel });
      if (typeof spec.size === "number") Object.defineProperty(file, "size", { value: spec.size });
      if (spec.fail || spec.delayMs) {
        const original = file.arrayBuffer.bind(file);
        Object.defineProperty(file, "arrayBuffer", {
          value: () => new Promise<ArrayBuffer>((resolveBuf, rejectBuf) => {
            const finish = () => {
              if (spec.fail) rejectBuf(new Error(spec.fail));
              else void original().then(resolveBuf, rejectBuf);
            };
            if (spec.delayMs) window.setTimeout(finish, spec.delayMs);
            else finish();
          }),
        });
      }
      transfer.items.add(file);
    }
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, files);
}

async function buildTestZipBytes(): Promise<number[]> {
  const chunks: Uint8Array[] = [];
  const zip = new ZipStream({ write: (chunk) => chunks.push(chunk) });
  await zip.add("vault/.obsidian/app.json", "{}");
  await zip.add("vault/note.md", "# 压缩包笔记\n");
  zip.finish();
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return [...out];
}

test("扫描阶段读不动某个文件时给出带文件名的明确错误，不停在“正在扫描文件…”", async ({ page, app }) => {
  const dialog = await openImportWizard(page, app, "scanfail", "import-obsidian", "从 Obsidian 导入");
  await pickFolder(page, [
    { name: "a.md", rel: "vault/a.md" },
    { name: "busy.md", rel: "vault/busy.md", fail: "文件被其他程序独占。" },
  ]);

  const alert = dialog.getByRole("alert");
  await expect(alert).toContainText("vault/busy.md");
  await expect(alert).toContainText("文件被其他程序独占");
  await expect(dialog.getByText(/正在扫描文件…/)).toBeHidden();
  await expect(dialog.getByRole("button", { name: "重试", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "关闭导入", exact: true })).toBeEnabled();
});

test("超过浏览器打包上限时在读字节前拒绝，并按来源指向对应 CLI 命令", async ({ page, app }) => {
  const obsidianDialog = await openImportWizard(page, app, "scantoolarge", "import-obsidian", "从 Obsidian 导入");
  await pickFolder(obsidianDialog.page(), [
    { name: "huge.md", rel: "vault/huge.md", size: 5 * 1024 ** 3 },
  ]);
  await expect(obsidianDialog.getByRole("alert")).toContainText("超过浏览器内存打包上限 4 GB");
  await expect(obsidianDialog.getByRole("alert")).toContainText("heinote import obsidian");

  await obsidianDialog.getByRole("button", { name: "关闭导入", exact: true }).click();
  await obsidianDialog.locator('[data-setting="import-onenote"]').click();
  await expect(obsidianDialog.getByRole("group", { name: "从 OneNote 导入", exact: true })).toBeVisible();
  await pickFolder(obsidianDialog.page(), [
    { name: "section.one", rel: "notebook/section.one", size: 5 * 1024 ** 3 },
  ]);
  await expect(obsidianDialog.getByRole("alert")).toContainText("超过浏览器内存打包上限 4 GB");
  await expect(obsidianDialog.getByRole("alert")).toContainText("heinote import onenote");
});

test("扫描中可取消，且取消后立即重选不会被旧扫描延迟报错覆盖", async ({ page, app }) => {
  const dialog = await openImportWizard(page, app, "scancancel", "import-obsidian", "从 Obsidian 导入");

  // 第一次选一个会延迟 600ms 才失败的目录，立刻在扫描中点「取消扫描」
  await pickFolder(page, [
    { name: "slow.md", rel: "vault/slow.md", delayMs: 600, fail: "旧扫描延迟失败" },
  ]);
  await expect(dialog.getByText(/正在扫描文件…/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: "关闭导入", exact: true })).toBeEnabled();
  await dialog.getByRole("button", { name: "取消扫描", exact: true }).click();
  await expect(dialog.getByText("选择 Obsidian 库文件夹", { exact: true })).toBeVisible();

  // 立即选择正常文件夹走到确认页，等待超过旧扫描 600ms 延迟后确认页仍完好无损
  await pickFolder(page, [
    { name: "app.json", rel: "vault/.obsidian/app.json", body: "{}" },
    { name: "a.md", rel: "vault/a.md" },
    { name: "b.md", rel: "vault/b.md" },
  ]);
  await expect(dialog.getByText(/2 篇笔记 · 3 个文件/)).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(800);
  await expect(dialog.getByText(/2 篇笔记 · 3 个文件/)).toBeVisible();
  await expect(dialog.getByRole("alert")).toBeHidden();
});

test("单文件 zip 预览按切片读中央目录，不触发整包 arrayBuffer 读取", async ({ page, app }) => {
  const dialog = await openImportWizard(page, app, "scanzip", "import-obsidian", "从 Obsidian 导入");
  const zipBytes = await buildTestZipBytes();

  await page.evaluate((rawBytes) => {
    const input = document.querySelector('.import-wizard input[type="file"]:not([webkitdirectory])');
    if (!(input instanceof HTMLInputElement)) throw new Error("file input not found");
    const file = new File([new Uint8Array(rawBytes)], "vault.zip", { type: "application/zip" });
    Object.defineProperty(file, "arrayBuffer", {
      value: () => Promise.reject(new Error("不应整包读取 zip")),
    });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, zipBytes);

  await expect(dialog.getByText(/1 篇笔记 · 2 个文件/)).toBeVisible({ timeout: 15000 });
  await expect(dialog.getByRole("alert")).toBeHidden();
});

test("导入本地文件失败时给出带文件名的错误且允许重试", async ({ page, app }) => {
  const dialog = await openImportWizard(page, app, "scanmd", "import-folder", "导入本地文件 / 文件夹");

  await page.evaluate(() => {
    const input = document.querySelector('.import-wizard input[type="file"]:not([webkitdirectory])');
    if (!(input instanceof HTMLInputElement)) throw new Error("file input not found");
    const file = new File(["# broken"], "locked.txt", { type: "text/plain" });
    Object.defineProperty(file, "arrayBuffer", {
      value: () => Promise.reject(new Error("句柄不可用")),
    });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });

  const alert = dialog.getByRole("alert");
  await expect(alert).toContainText("locked.txt");
  await expect(alert).toContainText("句柄不可用");
  await expect(dialog.getByRole("button", { name: "重试", exact: true })).toBeVisible();
});
