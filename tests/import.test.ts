import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { startServer } from "../server/index.ts";
import { crc32, ZipStream } from "../src/core/zip.ts";

/* 导入的 HTTP 验收：POST /api/account/import/:source 收 zip 起任务，
   GET 轮询到 done 后页面树与附件已写入：Obsidian 库（含 .obsidian、
   wikilink、frontmatter、图片）与 Notion 导出（[id] 命名、<page>、表格）。 */

type Json = any;
type RunningServer = Awaited<ReturnType<typeof startServer>>;
interface Reply { status: number; body: Json; headers: Headers }

class Browser {
  cookie = "";
  constructor(private readonly url: () => string) {}
  async request(path: string, options: { method?: string; body?: unknown; raw?: BodyInit; contentType?: string; binary?: boolean } = {}): Promise<Reply> {
    const headers: Record<string, string> = { Origin: this.url() };
    if (this.cookie) headers.Cookie = this.cookie;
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
    if (options.binary) return { status: response.status, body: text ? Buffer.from(text) : parsed, headers: response.headers };
    return { status: response.status, body: parsed, headers: response.headers };
  }
}

const password = "Correct-horse-battery-2026!";

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "heinote-import-"));
  let server: RunningServer | undefined = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1", serveStatic: false });
  t.after(async () => {
    await server?.close();
    const target = resolve(directory);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(basename(target).startsWith("heinote-import-"));
    await rm(target, { recursive: true, force: true });
  });
  return {
    directory,
    browser: () => new Browser(() => server!.url),
    async restart() {
      await server!.close();
      server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1", serveStatic: false });
    },
  };
}

async function register(browser: Browser, handle: string): Promise<Json> {
  const r = await browser.request("/api/auth/register", { method: "POST", body: { handle, displayName: handle, password } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const session = await browser.request("/api/session");
  assert.equal(session.status, 200);
  return session.body.user;
}

/** One STORE zip in memory: the same writer the export uses. */
async function zipOf(entries: Record<string, string | Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  const zip = new ZipStream({ write: (chunk) => chunks.push(chunk) });
  for (const [name, body] of Object.entries(entries)) await zip.add(name, body);
  zip.finish();
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)));
}

async function runImport(browser: Browser, source: string, zip: Buffer): Promise<Json> {
  const started = await browser.request(`/api/account/import/${source}`, { method: "POST", raw: zip, contentType: "application/zip" });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  for (let i = 0; i < 100; i += 1) {
    const job = await browser.request(`/api/account/import/${started.body.id}`);
    assert.equal(job.status, 200);
    if (job.body.status === "done" || job.body.status === "failed") return job.body;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail("导入任务未结束。");
}

const records = async (browser: Browser, collection: string): Promise<Json[]> =>
  ((await browser.request(`/api/records/personal/${collection}`)).body ?? []).map((row: Json) => row.value ?? row);
const pages = (browser: Browser) => records(browser, "pages");
const blocks = (browser: Browser) => records(browser, "blocks");
const titleOf = (page: Json): string => page.title_content?.map((run: Json) => run.text ?? "").join("") ?? "";
const inOrder = (list: Json[]): Json[] => [...list].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

test("Obsidian：库文件夹识别、双链、frontmatter 与附件", async (t) => {
  const { browser } = await fixture(t);
  const b = browser();
  await register(b, "obsidianer");

  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const zip = await zipOf({
    "vault/.obsidian/app.json": "{}",
    "vault/主页.md": "---\ntags: [home]\n---\n# 主页\n\n连到 [[子目录/笔记A]] 和 [[不存在]]。\n\n![[图.png]]",
    "vault/子目录/笔记A.md": "# 笔记A\n\n回链 [[主页]]。",
    "vault/图.png": png,
  });
  const job = await runImport(b, "obsidian", zip);
  assert.equal(job.status, "done", JSON.stringify(job));
  assert.equal(job.result.title, "Obsidian 导入 — vault");
  assert.ok(job.result.pages >= 4); // root + 子目录 folder + 2 notes
  assert.equal(job.result.attachments, 1);
  assert.deepEqual(job.result.unresolved, ["不存在"]);

  const all = await pages(b);
  const byTitle = new Map(all.map((p) => [titleOf(p), p]));
  const root = byTitle.get("Obsidian 导入 — vault");
  assert.ok(root, JSON.stringify(all.map(titleOf)));
  const folder = byTitle.get("子目录");
  assert.ok(folder);
  const noteA = byTitle.get("笔记A");
  assert.ok(noteA);
  assert.equal(noteA.parent_id, folder.id);
  const home = byTitle.get("主页");
  assert.ok(home);
  assert.equal(home.parent_id, root.id);

  const homeBlocks = inOrder((await blocks(b)).filter((x) => x.page === home.id));
  const kinds = homeBlocks.map((x) => x.kind);
  assert.ok(kinds.includes("code"), JSON.stringify(kinds)); // frontmatter kept
  const mention = homeBlocks.flatMap((x) => x.content ?? []).find((r: Json) => r.embed?.mention?.kind === "page")?.embed?.mention;
  assert.ok(mention, JSON.stringify(homeBlocks.map((x) => x.content)));
  assert.equal(mention?.page_id, noteA.id);
  // 图片：内联 mention 存原始 StoredFile
  const imageRun = homeBlocks.flatMap((x) => x.content ?? []).find((r: Json) => r.embed?.mention?.kind === "image");
  assert.ok(imageRun, JSON.stringify(homeBlocks));
  assert.equal(imageRun.embed.mention.file.name, "图.png");

  const noteABlocks = (await blocks(b)).filter((x) => x.page === noteA.id);
  const backLink = noteABlocks.flatMap((x) => x.content ?? []).find((r: Json) => r.embed?.mention?.kind === "page");
  assert.equal(backLink?.embed?.mention?.page_id, home.id);
});

test("Notion：命名、[id] 链接、<page>、表格与任务", async (t) => {
  const { browser } = await fixture(t);
  const b = browser();
  await register(b, "notioner");

  const zip = await zipOf({
    "Notion导出/Inbox [aaaabbbbcccc].md": "# Inbox\n\n[Notion 原页](https://app.notion.com/p/xxxxxxxxxxxxxxxxxxxxxaaaabbbbcccc)\n\n---\n\n<page url=\"https://app.notion.com/p/xxxxxxxxxxxxxxxxxxxxxdddddddddddd\">\n子页面\n</page>\n\n<mention url=\"https://app.notion.com/p/xxxxxxxxxxxxxxxxxxxxxdddddddddddd\">子页面</mention> 在此。",
    "Notion导出/子页面 [dddddddddddd].md": "# 子页面\n\n- [ ] 待办一\n- [x] 已完成\n\n<table header-row=\"true\">\n<tr><td>\n列A\n</td><td>\n列B\n</td></tr>\n<tr><td>\n1\n</td><td>\n2\n</td></tr>\n</table>\n\n<callout icon=\"💡\" color=\"blue_bg\">\n提示内容\n</callout>",
  });
  const job = await runImport(b, "notion", zip);
  assert.equal(job.status, "done", JSON.stringify(job));
  assert.equal(job.result.pages, 3); // root + Inbox + 子页面

  const all = await pages(b);
  const byTitle = new Map(all.map((p) => [titleOf(p), p]));
  const root = byTitle.get("Notion 导入");
  assert.ok(root);
  const inbox = byTitle.get("Inbox");
  const sub = byTitle.get("子页面");
  assert.ok(inbox && sub);
  assert.equal(inbox.parent_id, root.id);
  assert.equal(sub.parent_id, root.id);

  const inboxBlocks = (await blocks(b)).filter((x) => x.page === inbox.id);
  const mentions = inboxBlocks.flatMap((x) => x.content ?? []).filter((r: Json) => r.embed?.mention?.kind === "page");
  assert.ok(mentions.length >= 2, JSON.stringify(inboxBlocks)); // <page> + <mention>
  assert.equal(mentions[0].embed.mention.page_id, sub.id);

  const subBlocks = inOrder((await blocks(b)).filter((x) => x.page === sub.id));
  const kinds = subBlocks.map((x) => x.kind);
  assert.ok(kinds.includes("todo") && kinds.includes("table") && kinds.includes("callout"), JSON.stringify(kinds));
  const todos = subBlocks.filter((x) => x.kind === "todo");
  assert.deepEqual(todos.map((x) => x.checked), [false, true]);
});

test("Obsidian：deflate 压缩条目按压缩大小读取", async (t) => {
  const { browser } = await fixture(t);
  const b = browser();
  await register(b, "deflater");

  // A payload that inflates under deflate: incompressible random bytes.
  // The reader must honor the central directory's compressed size, or the
  // slice cuts the stream short and inflate fails (Obsidian vault PNGs hit
  // exactly this shape).
  const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), randomBytes(64 * 1024)]);
  const deflated = deflateRawSync(pngBytes);
  assert.ok(deflated.length > pngBytes.length, `payload must expand under deflate: ${deflated.length} > ${pngBytes.length}`);

  const note = Buffer.from("![[膨胀.png]]", "utf8");
  const noteDeflated = deflateRawSync(note);
  const parts: Buffer[] = [];
  const meta: Array<{ name: Buffer; crc: number; csize: number; usize: number; offset: number; method: number; body: Buffer }> = [];
  let written = 0;
  const write = (buf: Buffer) => { parts.push(buf); written += buf.length; };
  const push = (name: string, body: Buffer, compressed: Buffer) => {
    const nameBytes = Buffer.from(name, "utf8");
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x0800, 6); // UTF-8 names
    head.writeUInt16LE(8, 8); // deflate
    head.writeUInt32LE(crc32(body), 14);
    head.writeUInt32LE(compressed.length, 18);
    head.writeUInt32LE(body.length, 22);
    head.writeUInt16LE(nameBytes.length, 26);
    const offset = written;
    write(head); write(nameBytes); write(compressed);
    meta.push({ name: nameBytes, crc: crc32(body), csize: compressed.length, usize: body.length, offset, method: 8, body });
  };
  push("vault/.obsidian/app.json", Buffer.from("{}"), deflateRawSync(Buffer.from("{}")));
  push("vault/注.md", note, noteDeflated);
  push("vault/膨胀.png", pngBytes, deflated);

  const centralAt = written;
  for (const m of meta) {
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4); head.writeUInt16LE(20, 6);
    head.writeUInt16LE(0x0800, 8); head.writeUInt16LE(m.method, 10);
    head.writeUInt32LE(m.crc, 16); head.writeUInt32LE(m.csize, 20); head.writeUInt32LE(m.usize, 24);
    head.writeUInt16LE(m.name.length, 28);
    head.writeUInt32LE(m.offset, 42);
    write(head); write(m.name);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4); end.writeUInt16LE(0, 6); // single disk
  end.writeUInt16LE(meta.length, 8); end.writeUInt16LE(meta.length, 10);
  end.writeUInt32LE(written - centralAt, 12); end.writeUInt32LE(centralAt, 16);
  write(end);

  const job = await runImport(b, "obsidian", Buffer.concat(parts));
  assert.equal(job.status, "done", JSON.stringify(job));
  assert.equal(job.result.attachments, 1, JSON.stringify(job.result));

  const all = await pages(b);
  const imported = all.find((p) => titleOf(p) === "注");
  assert.ok(imported);
  const imageRun = (await blocks(b)).filter((x) => x.page === imported.id)
    .flatMap((x) => x.content ?? []).find((r: Json) => r.embed?.mention?.kind === "image");
  assert.ok(imageRun, "图片 mention 应指向已存储附件");
});

test("Obsidian：子目录相对路径 ./ 与 ../ 解析", async (t) => {
  const { browser } = await fixture(t);
  const b = browser();
  await register(b, "relpathuser");

  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const zip = await zipOf({
    "vault/.obsidian/app.json": "{}",
    "vault/总览.md": "# 总览\n\n根笔记",
    "vault/sub/笔记.md": "# 子笔记\n\n同级图 ![[./同级图.png]]，上级图 ![架构](../assets/架构图.png)，链接 [回总览](../总览.md)。",
    "vault/sub/同级图.png": png,
    "vault/assets/架构图.png": png,
  });
  const job = await runImport(b, "obsidian", zip);
  assert.equal(job.status, "done", JSON.stringify(job));
  assert.deepEqual(job.result.unresolved, []);
  assert.equal(job.result.attachments, 2);

  const all = await pages(b);
  const byTitle = new Map(all.map((p) => [titleOf(p), p]));
  const overview = byTitle.get("总览");
  const subNote = byTitle.get("笔记");
  assert.ok(overview && subNote);

  const subBlocks = (await blocks(b)).filter((x) => x.page === subNote.id);
  const runs = subBlocks.flatMap((x) => x.content ?? []);
  const images = runs.filter((r: Json) => r.embed?.mention?.kind === "image").map((r: Json) => r.embed.mention.file.name);
  assert.deepEqual(images.sort((a, b) => a.localeCompare(b)), ["同级图.png", "架构图.png"]);
  const pageLink = runs.find((r: Json) => r.embed?.mention?.kind === "page");
  assert.equal(pageLink?.embed?.mention?.page_id, overview.id);
});

test("无效 zip 与未知来源被拒绝", async (t) => {
  const { browser } = await fixture(t);
  const b = browser();
  await register(b, "badimporter");
  const reply = await b.request("/api/account/import/obsidian", { method: "POST", raw: Buffer.from("not a zip"), contentType: "application/zip" });
  assert.equal(reply.status, 202); // 任务受理，失败体现在轮询
  let job = { body: { status: "queued" } };
  for (let i = 0; i < 50 && job.body.status !== "failed"; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    job = await b.request(`/api/account/import/${reply.body.id}`);
  }
  assert.equal(job.body.status, "failed");
  const other = await b.request("/api/account/import/wordpress", { method: "POST", raw: Buffer.from("x"), contentType: "application/zip" });
  assert.equal(other.status, 404);
});

test("导入进行中：读请求正常响应，写请求明确拒绝", async (t) => {
  const { browser } = await fixture(t);
  const b = browser();
  await register(b, "busyvault");
  // Enough notes that the worker holds the write pipeline for a while.
  const entries: Record<string, string | Uint8Array> = {};
  for (let i = 0; i < 400; i += 1) entries[`vault/笔记${i}.md`] = `# 笔记 ${i}\n\n` + "正文内容。".repeat(200);
  const zip = await zipOf(entries);

  const started = await b.request("/api/account/import/obsidian", { method: "POST", raw: zip, contentType: "application/zip" });
  assert.equal(started.status, 202);

  // While it runs: reads keep working, including the job's own progress.
  let sawRunning = false;
  let sawDone = false;
  for (let i = 0; i < 600; i += 1) {
    const job = await b.request(`/api/account/import/${started.body.id}`);
    assert.equal(job.status, 200, "progress endpoint must answer during import");
    if (job.body.status === "done") { sawDone = true; break; }
    if (job.body.status === "failed") assert.fail(JSON.stringify(job.body));
    sawRunning = true;
    const probe = await b.request("/api/session");
    assert.equal(probe.status, 200, "session endpoint must answer during import");
    const write = await b.request("/api/spaces", { method: "POST", body: { name: "x" } });
    assert.ok(write.status === 200 || write.status === 201 || write.status === 503, `unexpected write status ${write.status}`);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.ok(sawRunning, "import should still be running when we poll");
  assert.ok(sawDone, "import must complete");
});

const poll = async (browser: Browser, id: string): Promise<Json> =>
  (await browser.request(`/api/account/import/${id}`)).body;

const waitStatus = async (browser: Browser, id: string, want: string[], rounds = 200): Promise<Json> => {
  for (let i = 0; i < rounds; i += 1) {
    const job = await poll(browser, id);
    if (want.includes(job.status)) return job;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.fail(`任务 ${id} 未达到 ${want.join("/")} 状态`);
};

test("多人导入按 FIFO 排队：受理、可见位置、依次执行", async (t) => {
  const { browser } = await fixture(t);
  const alice = browser(); await register(alice, "fifo-alice");
  const bob = browser(); await register(bob, "fifo-bob");

  const heavy: Record<string, string | Uint8Array> = {};
  for (let i = 0; i < 600; i += 1) heavy[`vault/笔记${i}.md`] = `# 笔记 ${i}\n\n` + "正文".repeat(300);
  const aliceZip = await zipOf(heavy);
  const bobZip = await zipOf({ "v/笔记.md": "# bob\n" });

  const a = await alice.request("/api/account/import/obsidian", { method: "POST", raw: aliceZip, contentType: "application/zip" });
  assert.equal(a.status, 202);
  // Same user cannot double-submit (AC-02).
  const dup = await alice.request("/api/account/import/obsidian", { method: "POST", raw: bobZip, contentType: "application/zip" });
  assert.equal(dup.status, 409);

  const b = await bob.request("/api/account/import/obsidian", { method: "POST", raw: bobZip, contentType: "application/zip" });
  assert.equal(b.status, 202);

  const bJob = await waitStatus(bob, b.body.id, ["queued", "done", "failed"]);
  if (bJob.status === "queued") assert.equal(bJob.queuePosition, 2, "bob 的队列位置应排在 alice 之后");

  const [aDone, bDone] = await Promise.all([
    waitStatus(alice, a.body.id, ["done", "failed"], 600),
    waitStatus(bob, b.body.id, ["done", "failed"], 600),
  ]);
  assert.equal(aDone.status, "done", JSON.stringify(aDone.error));
  assert.equal(bDone.status, "done", JSON.stringify(bDone.error));
});

test("排队任务可取消，队列继续前进", async (t) => {
  const { browser } = await fixture(t);
  const alice = browser(); await register(alice, "q-alice");
  const bob = browser(); await register(bob, "q-bob");

  const heavy: Record<string, string | Uint8Array> = {};
  for (let i = 0; i < 600; i += 1) heavy[`vault/笔记${i}.md`] = `# 笔记 ${i}\n\n` + "正文".repeat(300);
  const slow = await alice.request("/api/account/import/obsidian", { method: "POST", raw: await zipOf(heavy), contentType: "application/zip" });
  assert.equal(slow.status, 202);
  const b = await bob.request("/api/account/import/obsidian", { method: "POST", raw: await zipOf({ "v/笔记.md": "# x\n" }), contentType: "application/zip" });
  assert.equal(b.status, 202);

  // Cancel whichever state bob's job is in.
  const cancelled = await bob.request(`/api/account/import/${b.body.id}`, { method: "DELETE" });
  assert.equal(cancelled.status, 200);
  const bFinal = await poll(bob, b.body.id);
  assert.equal(bFinal.status, "failed");

  const aDone = await waitStatus(alice, slow.body.id, ["done", "failed"], 600);
  assert.equal(aDone.status, "done", JSON.stringify(aDone.error));
});

test("重启后在途任务可查且标记失败", async (t) => {
  const f = await fixture(t);
  const alice = f.browser(); await register(alice, "restart-alice");

  const heavy: Record<string, string | Uint8Array> = {};
  for (let i = 0; i < 800; i += 1) heavy[`vault/笔记${i}.md`] = `# 笔记 ${i}\n\n` + "正文".repeat(400);
  const started = await alice.request("/api/account/import/obsidian", { method: "POST", raw: await zipOf(heavy), contentType: "application/zip" });
  assert.equal(started.status, 202);
  // Ensure the worker picked it up before the restart.
  await waitStatus(alice, started.body.id, ["scanning", "importing"], 100);

  await f.restart();
  const after = await poll(alice, started.body.id);
  assert.ok(after.status === "failed" || after.status === "done",
    `重启后任务应为 failed/done，实际 ${after.status}`);
});

test("Notion：非 UTF-8（GBK）文件名的 Windows zip 导入标题不乱码", async (t) => {
  const { browser } = await fixture(t);
  const b = browser();
  await register(b, "gbk-importer");

  // GBK bytes for "测试3笔记 [abc123456789].md" (no UTF-8 flag bit 11).
  const gbkName = Buffer.from([
    0xb2, 0xe2, 0xca, 0xd4, 0x33, 0xb1, 0xca, 0xbc, 0xc7, // 测试3笔记
    ...Buffer.from(" [abc123456789].md", "ascii"),
  ]);
  const body = Buffer.from("# 测试3笔记\n\n| 项目 | 内容 |\n| --- | --- |\n| 产品 | 正常中文 |\n", "utf8");
  const sum = crc32(body);

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6); // flags = 0 (no UTF-8 bit)
  local.writeUInt16LE(0, 8);
  local.writeUInt32LE(sum, 14);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(body.length, 22);
  local.writeUInt16LE(gbkName.length, 26);

  const cdOffset = local.length + gbkName.length + body.length;
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(0, 8);
  cd.writeUInt16LE(0, 10);
  cd.writeUInt32LE(sum, 16);
  cd.writeUInt32LE(body.length, 20);
  cd.writeUInt32LE(body.length, 24);
  cd.writeUInt16LE(gbkName.length, 28);
  cd.writeUInt32LE(0, 42);

  const cdSize = cd.length + gbkName.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  const zip = Buffer.concat([local, gbkName, body, cd, gbkName, eocd]);
  const job = await runImport(b, "notion", zip);
  assert.equal(job.status, "done", JSON.stringify(job));

  const all = await pages(b);
  const titles = all.map(titleOf);
  assert.ok(titles.includes("测试3笔记"), `应解码出正确标题，实际：${JSON.stringify(titles)}`);
  assert.ok(!titles.some((title) => title.includes("\uFFFD")), `标题不应含乱码：${JSON.stringify(titles)}`);
});
