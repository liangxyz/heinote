import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { startServer } from "../server/index.ts";
import { ZipStream } from "../src/core/zip.ts";
import { ensureCliBinary } from "./helpers/cli-bin.ts";

const runExecFile = promisify(execFile);

type Json = any;
type RunningServer = Awaited<ReturnType<typeof startServer>>;
interface Reply { status: number; body: Json; headers: Headers }

// "远古笔记第一行\r\n# 保持原样\r\n\r\n第二段" in GBK
const GBK_TXT = Buffer.from([
  0xd4, 0xb6, 0xb9, 0xc5, 0xb1, 0xca, 0xbc, 0xc7, 0xb5, 0xda, 0xd2, 0xbb, 0xd0, 0xd0, // 远古笔记第一行
  0x0d, 0x0a,
  0x23, 0x20, 0xb1, 0xa3, 0xb3, 0xd6, 0xd4, 0xad, 0xd1, 0xf9, // # 保持原样
  0x0d, 0x0a, 0x0d, 0x0a,
  0xb5, 0xda, 0xb6, 0xfe, 0xb6, 0xce, // 第二段
]);

class Browser {
  cookie = "";
  constructor(private readonly url: () => string) {}
  async request(path: string, options: { method?: string; body?: unknown; raw?: BodyInit; contentType?: string; token?: string } = {}): Promise<Reply> {
    const headers: Record<string, string> = { Origin: this.url() };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    else if (this.cookie) headers.Cookie = this.cookie;
    let body: BodyInit | undefined;
    if (options.body !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(options.body); }
    else if (options.raw !== undefined) { headers["Content-Type"] = options.contentType ?? "application/octet-stream"; body = options.raw; }
    const response = await fetch(`${this.url()}${path}`, { method: options.method ?? "GET", headers, body, redirect: "manual" });
    const cookies = response.headers.getSetCookie();
    if (cookies.length) {
      const known = new Map(this.cookie.split("; ").filter(Boolean).map((part) => { const at = part.indexOf("="); return [part.slice(0, at), part.slice(at + 1)]; }));
      for (const cookie of cookies) { const first = cookie.split(";", 1)[0]; const at = first.indexOf("="); const key = first.slice(0, at); const value = first.slice(at + 1); if (!value || /(?:^|;)\s*max-age=0(?:;|$)/i.test(cookie)) known.delete(key); else known.set(key, value); }
      this.cookie = [...known].map(([k, v]) => `${k}=${v}`).join("; ");
    }
    const text = await response.text();
    let parsed: Json = null;
    if (text && /application\/json/.test(response.headers.get("content-type") ?? "")) parsed = JSON.parse(text);
    return { status: response.status, body: parsed, headers: response.headers };
  }
}

const password = "Folder-import-password-2026!";

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "heinote-import-folder-"));
  const server: RunningServer = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1", serveStatic: false });
  t.after(async () => {
    await server.close();
    const target = resolve(directory);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(basename(target).startsWith("heinote-import-folder-"));
    await rm(target, { recursive: true, force: true });
  });
  return {
    directory,
    url: () => server.url,
    browser: () => new Browser(() => server.url),
  };
}

async function register(browser: Browser, handle: string): Promise<void> {
  const r = await browser.request("/api/auth/register", { method: "POST", body: { handle, displayName: handle, password } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
}

async function zipOf(entries: Record<string, string | Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  const zip = new ZipStream({ write: (chunk) => chunks.push(chunk) });
  for (const [name, body] of Object.entries(entries)) await zip.add(name, body);
  zip.finish();
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)));
}

async function runChunkedFolderImport(
  browser: Browser,
  zip: Buffer,
  opts: { parentId?: string; keepRootFolder?: boolean; title?: string; token?: string } = {},
): Promise<Json> {
  const create = await browser.request("/api/v1/imports", {
    method: "POST",
    token: opts.token,
    body: {
      source: "folder",
      totalBytes: zip.length,
      partSize: 1024,
      ...(opts.parentId ? { parentId: opts.parentId } : {}),
      ...(opts.keepRootFolder !== undefined ? { keepRootFolder: opts.keepRootFolder } : {}),
      ...(opts.title ? { title: opts.title } : {}),
    },
  });
  assert.equal(create.status, 201, JSON.stringify(create.body));
  const session = create.body;
  for (let i = 0; i < session.partCount; i += 1) {
    const start = i * session.partSize;
    const end = Math.min(zip.length, start + session.partSize);
    const put = await browser.request(`/api/v1/imports/${session.id}/parts/${i}`, {
      method: "PUT",
      token: opts.token,
      raw: zip.subarray(start, end),
    });
    assert.equal(put.status, 200, JSON.stringify(put.body));
  }
  const comp = await browser.request(`/api/v1/imports/${session.id}/complete`, {
    method: "POST",
    token: opts.token,
  });
  assert.equal(comp.status, 202, JSON.stringify(comp.body));

  for (let i = 0; i < 150; i += 1) {
    const poll = await browser.request(`/api/v1/imports/${session.id}`, { token: opts.token });
    assert.equal(poll.status, 200);
    if (poll.body.status === "done" || poll.body.status === "failed") return poll.body;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail("folder import job timed out");
}

const records = async (browser: Browser, collection: string): Promise<Json[]> =>
  ((await browser.request(`/api/records/personal/${collection}`)).body ?? []).map((row: Json) => row.value ?? row);
const titleOf = (page: Json): string => page.title_content?.map((run: Json) => run.text ?? "").join("") ?? "";
const textOf = (block: Json): string => block.content?.map((run: Json) => run.text ?? "").join("") ?? "";

test("folder import: preserves hierarchy, decodes GBK .txt, imports code/html/md, filters noise & binary", async (t) => {
  const { browser } = await fixture(t);
  const client = browser();
  await register(client, "folder_user");

  const zip = await zipOf({
    "远古资料/.DS_Store": "junk",
    "远古资料/__MACOSX/._a.txt": "junk",
    "远古资料/.git/HEAD": "ref: refs/heads/main\n",
    "远古资料/node_modules/pkg/index.js": "module.exports = 1;",
    "远古资料/图片/photo.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x01]),
    "远古资料/文档.pdf": new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00]),
    "远古资料/伪装文本.txt": new Uint8Array([0x41, 0x00, 0x42]),
    "远古资料/2018/老日记.txt": GBK_TXT,
    "远古资料/2018/清单.md": "# 清单\n\n- 父项\n  - 子项\n",
    "远古资料/代码/query.sql": "SELECT id, name FROM users;\n",
    "远古资料/代码/index.php": "<?php\necho 'hello';\n",
    "远古资料/网页/收藏.html": "<html><body><h2>网页标题</h2><p>正文段落</p></body></html>",
    "远古资料/备忘": "无扩展名纯文本\n",
  });

  const job = await runChunkedFolderImport(client, zip, { title: "远古资料" });
  assert.equal(job.status, "done", JSON.stringify(job));
  assert.equal(job.result.title, "远古资料");
  assert.equal(job.result.skippedFiles, 3); // photo.png, 文档.pdf, 伪装文本.txt (NUL detected)
  assert.ok(job.result.warnings.some((w: string) => w.includes("3 个非文本或二进制文件")));

  const allPages = await records(client, "pages");
  const allBlocks = await records(client, "blocks");
  const byTitle = new Map(allPages.map((p) => [titleOf(p), p]));

  // Root folder + 3 non-empty subfolders (2018, 代码, 网页) + 6 files = 10 pages (图片 folder skipped because empty!)
  assert.equal(byTitle.has("图片"), false, "folder containing only skipped binary files should not create empty page");
  assert.equal(byTitle.has("photo.png"), false);
  assert.equal(byTitle.has("伪装文本"), false);

  const root = byTitle.get("远古资料")!;
  const dir2018 = byTitle.get("2018")!;
  const dirCode = byTitle.get("代码")!;
  const dirWeb = byTitle.get("网页")!;
  assert.equal(dir2018.parent_id, root.id);
  assert.equal(dirCode.parent_id, root.id);
  assert.equal(dirWeb.parent_id, root.id);

  // Check GBK .txt blocks preserved verbatim without Markdown mangling
  const gbkPage = byTitle.get("老日记")!;
  assert.equal(gbkPage.parent_id, dir2018.id);
  const gbkBlocks = allBlocks.filter((b) => b.page === gbkPage.id).sort((a, b) => a.order - b.order);
  assert.deepEqual(gbkBlocks.map((b) => [b.kind, textOf(b)]), [
    ["text", "远古笔记第一行"],
    ["text", "# 保持原样"],
    ["text", ""],
    ["text", "第二段"],
  ]);

  // Check nested list in .md preserved
  const mdPage = byTitle.get("清单")!;
  const mdBlocks = allBlocks.filter((b) => b.page === mdPage.id);
  assert.equal(mdBlocks.length, 2);
  assert.ok(mdBlocks.some((b) => b.parent_id && textOf(b) === "子项"));

  // Check SQL & PHP code blocks
  const sqlPage = byTitle.get("query.sql")!;
  assert.equal(sqlPage.parent_id, dirCode.id);
  const sqlBlock = allBlocks.find((b) => b.page === sqlPage.id)!;
  assert.equal(sqlBlock.kind, "code");
  assert.equal(sqlBlock.language, "sql");
  assert.equal(textOf(sqlBlock), "SELECT id, name FROM users;");

  const phpPage = byTitle.get("index.php")!;
  assert.equal(allBlocks.find((b) => b.page === phpPage.id)!.language, "php");

  // Check HTML parsed into structured blocks
  const htmlPage = byTitle.get("收藏")!;
  const htmlBlocks = allBlocks.filter((b) => b.page === htmlPage.id).sort((a, b) => a.order - b.order);
  assert.deepEqual(htmlBlocks.map((b) => [b.kind, textOf(b)]), [
    ["heading2", "网页标题"],
    ["text", "正文段落"],
  ]);

  // Check extensionless readable text
  const noExtPage = byTitle.get("备忘")!;
  assert.equal(noExtPage.parent_id, root.id);
  assert.equal(textOf(allBlocks.find((b) => b.page === noExtPage.id)!), "无扩展名纯文本");
});

test("folder import: parentId direct mount vs keepRootFolder & parameter validation", async (t) => {
  const { browser } = await fixture(t);
  const client = browser();
  await register(client, "folder_mount");

  const tokRes = await client.request("/api/tokens", { method: "POST", body: { name: "bot", access: "write" } });
  const token = tokRes.body.token as string;

  // Reject keepRootFolder on non-folder source, and mode on folder source
  const badKeep = await client.request("/api/v1/imports", {
    method: "POST",
    token,
    body: { source: "obsidian", totalBytes: 100, keepRootFolder: true },
  });
  assert.equal(badKeep.status, 400);

  const badMode = await client.request("/api/v1/imports", {
    method: "POST",
    token,
    body: { source: "folder", totalBytes: 100, mode: "auto" },
  });
  assert.equal(badMode.status, 400);

  // Create target parent page
  const pRes = await client.request("/api/v1/pages", {
    method: "POST",
    token,
    body: { title: "目标父页" },
  });
  assert.equal(pRes.status, 201);
  const parentId = pRes.body.page.id as string;

  const zip = await zipOf({ "资料包/子目录/笔记.txt": "hello" });

  // keepRootFolder=true mounts 资料包 as child of 目标父页
  const kept = await runChunkedFolderImport(client, zip, { parentId, keepRootFolder: true, token });
  assert.equal(kept.status, "done", JSON.stringify(kept));
  assert.equal(kept.result.topLevelPageIds.length, 1);

  const pagesAfterKeep = await records(client, "pages");
  const folderNode = pagesAfterKeep.find((p) => p.id === kept.result.topLevelPageIds[0])!;
  assert.equal(titleOf(folderNode), "资料包");
  assert.equal(folderNode.parent_id, parentId);

  // Only binary files -> clean failure with zero orphan pages
  const onlyBinZip = await zipOf({ "杂物/img.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00]) });
  const failed = await runChunkedFolderImport(client, onlyBinZip, { token });
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /未找到可导入的文本或笔记文件/);
});

test("CLI: heinote import folder uploads local directory end-to-end", async (t) => {
  const { browser, url } = await fixture(t);
  const client = browser();
  await register(client, "cli_folder_user");
  const tokRes = await client.request("/api/tokens", { method: "POST", body: { name: "cli", access: "write" } });
  const token = tokRes.body.token as string;

  const localDir = await mkdtemp(join(tmpdir(), "heinote-cli-folder-src-"));
  t.after(async () => { await rm(localDir, { recursive: true, force: true }); });
  await mkdir(join(localDir, "子章节"), { recursive: true });
  await mkdir(join(localDir, ".git"), { recursive: true });
  await writeFile(join(localDir, ".DS_Store"), "junk");
  await writeFile(join(localDir, ".git", "config"), "ignored");
  await writeFile(join(localDir, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
  await writeFile(join(localDir, "子章节", "古早笔记.txt"), GBK_TXT);
  await writeFile(join(localDir, "config.json"), '{"ok":true}\n');

  const bin = ensureCliBinary();
  const { stdout } = await runExecFile(bin, [
    "--url", url(),
    "--token", token,
    "import", "folder", localDir,
  ], { env: { ...process.env, HOME: localDir } });

  const parsed = JSON.parse(stdout);
  assert.equal(parsed.status, "done");
  assert.equal(parsed.source, "folder");
  assert.equal(parsed.result.pages, 4); // root dir + 子章节 + 古早笔记 + config.json

  const allPages = await records(client, "pages");
  const titles = allPages.map(titleOf);
  assert.ok(titles.includes("古早笔记"));
  assert.ok(titles.includes("config.json"));
  assert.ok(!titles.includes("logo.png"));
});
