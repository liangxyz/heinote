import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { startServer } from "../server/index.ts";
import { ensureCliBinary } from "./helpers/cli-bin.ts";

const execFileAsync = promisify(execFile);

// UC-42 acceptance: the Agent submits Markdown and the server stores the same
// blocks and inline marks a paste or import would produce. HTTP only.

type Json = any;
type Server = Awaited<ReturnType<typeof startServer>>;
interface Reply { status: number; body: Json }
interface Options { method?: string; body?: unknown; raw?: Buffer; token?: string }

class Browser {
  cookie = "";
  constructor(private readonly url: () => string) {}
  async request(path: string, options: Options = {}): Promise<Reply> {
    const response = await fetch(this.url() + path, {
      method: options.method ?? "GET",
      headers: {
        Origin: this.url(),
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : this.cookie ? { Cookie: this.cookie } : {}),
        ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(options.raw !== undefined ? { "Content-Type": "image/png" } : {}),
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : options.raw,
      redirect: "manual",
    });
    if (!options.token) for (const entry of response.headers.getSetCookie()) {
      const first = entry.split(";", 1)[0];
      if (first.startsWith("notes_session=")) this.cookie = /max-age=0/i.test(entry) ? "" : first;
    }
    const raw = await response.text();
    if (raw) assert.match(response.headers.get("content-type") ?? "", /application\/json/, `${path}: ${raw.slice(0, 200)}`);
    return { status: response.status, body: raw ? JSON.parse(raw) : null };
  }
}

function ok(reply: Reply, expected = 200): Json {
  assert.equal(reply.status, expected, JSON.stringify(reply.body));
  return reply.body;
}
function invalid(reply: Reply): Json {
  const body = ok(reply, 400);
  assert.equal(typeof body.error, "string");
  return body;
}
function dto(value: Json): Json {
  assert.equal(typeof value.id, "string");
  assert.equal(typeof value.revision, "string");
  assert.equal(typeof value.collaboration.generation, "string");
  return value;
}
function blocksOf(dtoValue: Json): Json[] {
  const byId = dtoValue.page.block_tree.by_id as Record<string, Json>;
  const result: Json[] = [];
  const roots = Object.values(byId).filter((block) => !block.parent_id).sort((a, b) => Number(a.order) - Number(b.order));
  const walk = (block: Json) => {
    result.push(block);
    for (const child of Object.values(byId).filter((entry) => entry.parent_id === block.id).sort((a, b) => Number(a.order) - Number(b.order))) walk(child);
  };
  for (const root of roots) walk(root);
  return result;
}
function plain(content: Json[]): string {
  return (content ?? []).map((run: Json) => run.text ?? "").join("");
}

async function register(browser: Browser, handle: string) {
  ok(await browser.request("/api/auth/register", {
    method: "POST", body: { handle, displayName: handle, password: "Independent-markdown-acceptance-2026!" },
  }), 201);
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "notes-agent-markdown-"));
  let server: Server | undefined;
  t.after(async () => {
    try { await server?.close(); }
    finally {
      const target = resolve(directory);
      assert.equal(dirname(target), resolve(tmpdir()));
      assert.ok(basename(target).startsWith("notes-agent-markdown-"));
      await rm(target, { recursive: true, force: true });
    }
  });
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1", serveStatic: false });
  const owner = new Browser(() => server!.url);
  await register(owner, "owner");
  const writer = ok(await owner.request("/api/tokens", { method: "POST", body: { name: "UC-42 write", access: "write" } }), 201);
  const reader = ok(await owner.request("/api/tokens", { method: "POST", body: { name: "UC-42 read", access: "read" } }), 201);
  const agent = new Browser(() => server!.url);
  const request = (path: string, options: Options = {}) => agent.request(`/api/v1${path}`, { ...options, token: writer.token });
  const readOnly = (path: string, options: Options = {}) => agent.request(`/api/v1${path}`, { ...options, token: reader.token });
  return { url: server.url, token: writer.token as string, owner, request, readOnly };
}

async function runCli(baseUrl: string, token: string, args: string[]): Promise<{ json: Json; stderr: string }> {
  const cliBin = ensureCliBinary();
  const { stdout, stderr } = await execFileAsync(cliBin, args, {
    cwd: process.cwd(),
    env: { ...process.env, HEINOTE_URL: baseUrl, HEINOTE_TOKEN: token, HEINOTE_AUTO_UPDATE: "0" },
    encoding: "utf8",
  });
  return { json: stdout.trim() ? JSON.parse(stdout) : null, stderr };
}

const MD = [
  "# 需求记录",
  "",
  "正文 `inline code` 与 **加粗** 以及 [链接](https://example.com)。",
  "",
  "- 列表一",
  "  - 嵌套条目",
  "- [x] 已完成事项",
  "",
  "> 一段引用",
  "",
  "```mermaid",
  "flowchart LR",
  "  A --> B",
  "```",
  "",
  "| 列一 | 列二 |",
  "| --- | --- |",
  "| a | b |",
  "",
  "---",
].join("\n");

test("UC-42: POST /pages accepts markdown and builds the full block tree", async (t) => {
  const { request } = await fixture(t);
  const created = dto(ok(await request("/pages", { method: "POST", body: { title: "UC-42 页", markdown: MD } }), 201));
  const blocks = blocksOf(created);
  const kinds = blocks.map((block) => block.kind);
  assert.deepEqual(kinds, ["heading1", "text", "bullet", "bullet", "todo", "quote", "code", "table", "divider"]);
  const text = blocks[1];
  assert.match(plain(text.content), /inline code/);
  const codeRun = text.content.find((run: Json) => run.text === "inline code");
  assert.equal(codeRun.marks?.code, true);
  const boldRun = text.content.find((run: Json) => run.text === "加粗");
  assert.equal(boldRun.marks?.bold, true);
  const linkRun = text.content.find((run: Json) => run.marks?.link === "https://example.com");
  assert.ok(linkRun, "Inline Markdown links keep their URL mark");
  const nested = blocks[3];
  assert.equal(nested.parent_id, blocks[2].id, "Indented list item nests under its parent");
  assert.equal(blocks[4].checked, true);
  assert.equal(blocks[6].language, "mermaid");
  assert.match(plain(blocks[6].content), /flowchart LR/);
  const table = blocks[7];
  assert.ok(table.table, "Markdown table keeps its grid");
  const header = Object.values(table.table.rows as Record<string, Json>).sort((a, b) => a.order - b.order)[0];
  const firstColumn = table.table.columns[0].id;
  assert.equal(plain(header.cells[firstColumn]), "列一");
  // `text` stays the ordered plain projection.
  assert.match(created.text, /需求记录[\s\S]*一段引用[\s\S]*flowchart LR/);
});

test("UC-42: PATCH /pages markdown replaces the body as blocks", async (t) => {
  const { request } = await fixture(t);
  const created = dto(ok(await request("/pages", { method: "POST", body: { title: "旧页", text: "旧正文" } }), 201));
  const patched = dto(ok(await request(`/pages/${created.id}`, {
    method: "PATCH",
    body: { baseRevision: created.revision, markdown: "## 新标题\n\n- 甲\n- 乙" },
  })));
  const kinds = blocksOf(patched).map((block) => block.kind);
  assert.deepEqual(kinds, ["heading2", "bullet", "bullet"]);
  assert.equal(patched.text, "新标题\n甲\n乙");
});

test("UC-42: text and markdown are mutually exclusive on every body entry", async (t) => {
  const { request } = await fixture(t);
  invalid(await request("/pages", { method: "POST", body: { title: "x", text: "a", markdown: "b" } }));
  const created = dto(ok(await request("/pages", { method: "POST", body: { title: "x", text: "a" } }), 201));
  invalid(await request(`/pages/${created.id}`, { method: "PATCH", body: { baseRevision: created.revision, text: "a", markdown: "b" } }));
  // Database row creation follows the same rule.
  const db = dto(ok(await request("/databases", { method: "POST", body: { requestId: randomUUID(), title: "db" } }), 201));
  invalid(await request(`/databases/${db.id}/rows`, {
    method: "POST", body: { requestId: randomUUID(), baseRevision: db.revision, title: "r", text: "a", markdown: "b" },
  }));
  const row = dto(ok(await request(`/databases/${db.id}/rows`, {
    method: "POST", body: { requestId: randomUUID(), baseRevision: db.revision, title: "r", markdown: "- 项目\n\n`code`" },
  }), 201));
  const rowBlocks = blocksOf(row);
  assert.equal(rowBlocks[0].kind, "bullet");
  const codeRun = rowBlocks[1].content.find((run: Json) => run.text === "code");
  assert.equal(codeRun.marks?.code, true);
});

test("UC-42: insert_blocks expands markdown after the given block", async (t) => {
  const { request } = await fixture(t);
  const created = dto(ok(await request("/pages", { method: "POST", body: { title: "ops", text: "首段" } }), 201));
  const first = blocksOf(created)[0];
  const applied = dto(ok(await request(`/pages/${created.id}/operations`, {
    method: "POST",
    body: {
      requestId: randomUUID(), generation: created.collaboration.generation, baseRevision: created.revision, mode: "apply",
      operations: [{ type: "insert_blocks", afterId: first.id, markdown: "> 引用\n\n- 一\n  - 二\n\n```ts\nconst x = 1\n```" }],
    },
  })));
  const blocks = blocksOf(applied);
  assert.deepEqual(blocks.map((block) => block.kind), ["text", "quote", "bullet", "bullet", "code"]);
  assert.equal(blocks[3].parent_id, blocks[2].id);
  // Structural ops need baseRevision; replay returns the same result.
  const replay = dto(ok(await request(`/pages/${created.id}/operations`, {
    method: "POST",
    body: {
      requestId: randomUUID(), generation: applied.collaboration.generation, baseRevision: applied.revision, mode: "apply",
      operations: [{ type: "insert_blocks", markdown: "| a |\n| --- |\n| 1 |" }],
    },
  })));
  const kinds = blocksOf(replay).map((block) => block.kind);
  assert.equal(kinds.at(-1), "table");
});

test("UC-42: insert_text and insert_block honour format markdown inline", async (t) => {
  const { request } = await fixture(t);
  const created = dto(ok(await request("/pages", { method: "POST", body: { title: "inline", text: "前缀 " } }), 201));
  const first = blocksOf(created)[0];
  const applied = dto(ok(await request(`/pages/${created.id}/operations`, {
    method: "POST",
    body: {
      requestId: randomUUID(), generation: created.collaboration.generation, baseRevision: created.revision, mode: "apply",
      operations: [
        { type: "insert_text", blockId: first.id, index: "end", text: "`code` 与 *斜体*", format: "markdown" },
        { type: "insert_block", text: "**粗** 与 https://example.com", format: "markdown" },
      ],
    },
  })));
  const blocks = blocksOf(applied);
  const codeRun = blocks[0].content.find((run: Json) => run.text === "code");
  assert.equal(codeRun?.marks?.code, true);
  const italic = blocks[0].content.find((run: Json) => run.text === "斜体");
  assert.equal(italic?.marks?.italic, true);
  const bold = blocks[1].content.find((run: Json) => run.text === "粗");
  assert.equal(bold?.marks?.bold, true);
  assert.ok(blocks[1].content.some((run: Json) => run.marks?.link === "https://example.com"), "Bare address links up");
  // Plain text is untouched: backticks stay literal without format.
  const plainApplied = dto(ok(await request(`/pages/${applied.id}/operations`, {
    method: "POST",
    body: {
      requestId: randomUUID(), generation: applied.collaboration.generation, mode: "apply",
      operations: [{ type: "insert_text", blockId: first.id, index: "end", text: " `raw`" }],
    },
  })));
  const rawRun = blocksOf(plainApplied)[0].content.find((run: Json) => run.text === " `raw`");
  assert.equal(rawRun?.marks, undefined, "Without format, backticks stay plain text");
});

test("UC-42: insert_blocks requires baseRevision and rejects suggest mode", async (t) => {
  const { request } = await fixture(t);
  const created = dto(ok(await request("/pages", { method: "POST", body: { title: "guard", text: "base" } }), 201));
  invalid(await request(`/pages/${created.id}/operations`, {
    method: "POST",
    body: { requestId: randomUUID(), generation: created.collaboration.generation, mode: "apply", operations: [{ type: "insert_blocks", markdown: "- x" }] },
  }));
  invalid(await request(`/pages/${created.id}/operations`, {
    method: "POST",
    body: { requestId: randomUUID(), generation: created.collaboration.generation, baseRevision: created.revision, mode: "suggest", operations: [{ type: "insert_blocks", markdown: "- x" }] },
  }));
  const reread = dto(ok(await request(`/pages/${created.id}`)));
  assert.equal(blocksOf(reread).length, 1, "Rejected suggest must not modify the page");
  assert.equal(reread.revision, created.revision);
});

test("UC-42: read-only tokens cannot use markdown write paths", async (t) => {
  const { request, readOnly } = await fixture(t);
  const denied = await readOnly("/pages", { method: "POST", body: { title: "x", markdown: "- a" } });
  assert.ok([401, 403].includes(denied.status), JSON.stringify(denied.body));
  const created = dto(ok(await request("/pages", { method: "POST", body: { title: "x", text: "a" } }), 201));
  const deniedPatch = await readOnly(`/pages/${created.id}`, { method: "PATCH", body: { baseRevision: created.revision, markdown: "- a" } });
  assert.ok([401, 403].includes(deniedPatch.status), JSON.stringify(deniedPatch.body));
});

test("UC-42: app pages reject markdown like text", async (t) => {
  const { request } = await fixture(t);
  invalid(await request("/pages", { method: "POST", body: { title: "app", kind: "app", markdown: "# x" } }));
});

test("UC-42: GET /pages/:id/markdown re-serializes the body", async (t) => {
  const { request, readOnly } = await fixture(t);
  const created = dto(ok(await request("/pages", { method: "POST", body: { title: "UC-42 页", markdown: MD } }), 201));
  const reply = ok(await readOnly(`/pages/${created.id}/markdown`));
  assert.equal(reply.id, created.id);
  assert.equal(reply.title, "UC-42 页");
  assert.equal(reply.revision, created.revision);
  const markdown = reply.markdown;
  assert.equal(typeof markdown, "string");
  // Structures survive: headings, lists, todo, quote, code fence, table, divider.
  assert.match(markdown, /^# 需求记录$/m);
  assert.match(markdown, /^- 列表一$/m);
  assert.match(markdown, /^ {2}- 嵌套条目$/m);
  assert.match(markdown, /^- \[x\] 已完成事项$/m);
  assert.match(markdown, /^> 一段引用$/m);
  assert.match(markdown, /^```mermaid$/m);
  assert.match(markdown, /\| 列一 \| 列二 \|/);
  assert.match(markdown, /^---$/m);
  // Inline marks round-trip through their Markdown spelling.
  assert.match(markdown, /`inline code` 与 \*\*加粗\*\* 以及 \[链接\]\(https:\/\/example\.com\)/);
});

test("UC-42: markdown projection names page mentions and links files", async (t) => {
  const { request } = await fixture(t);
  const parent = dto(ok(await request("/pages", { method: "POST", body: { title: "父页", text: "" } }), 201));
  await request("/pages", {
    method: "POST", body: { title: "子页标题", parentId: parent.id, text: "子正文" },
  });
  // Attach a file block so the projection must emit a downloadable link.
  const file = ok(await request(`/files/personal?name=${encodeURIComponent("说明图.png")}`, {
    method: "PUT", raw: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  }), 201);
  const fresh = dto(ok(await request(`/pages/${parent.id}`)));
  const last = blocksOf(fresh).at(-1)!;
  await dto(ok(await request(`/pages/${parent.id}/operations`, {
    method: "POST",
    body: {
      requestId: randomUUID(), generation: fresh.collaboration.generation,
      baseRevision: fresh.revision, mode: "apply",
      operations: [{ type: "insert_block", afterId: last.id, text: "附件说明", file }],
    },
  })));
  const reply = ok(await request(`/pages/${parent.id}/markdown`));
  // The expanded child link reads as the child's title, not a raw page id.
  assert.match(reply.markdown, /^子页标题$/m);
  // The file block links the downloadable attachment URL with its caption.
  assert.match(reply.markdown, /\[说明图\.png\]\(\/api\/v1\/files\/personal\?path=[^)\s]+\) 附件说明/);
});

test("UC-42: non-document pages reject the markdown projection", async (t) => {
  const { request } = await fixture(t);
  const app = dto(ok(await request("/pages", { method: "POST", body: { title: "app", kind: "app" } }), 201));
  invalid(await request(`/pages/${app.id}/markdown`));
  const db = dto(ok(await request("/databases", { method: "POST", body: { requestId: randomUUID(), title: "db" } }), 201));
  invalid(await request(`/pages/${db.id}/markdown`));
});

test("Markdown attachment round-trip across pages, operations, database rows, memos, and POST /pages idempotency", async (t) => {
  const { url, token, owner, request } = await fixture(t);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const pdf = Buffer.from("%PDF-1.4\n%test\n");

  const imgFile = ok(await request("/files/personal?name=arch.png", { method: "PUT", raw: png }), 201);
  const pdfRes = await fetch(`${url}/api/v1/files/personal?name=guide.pdf`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/pdf" },
    body: pdf,
  });
  assert.equal(pdfRes.status, 201);
  const pdfFile = await pdfRes.json();

  const imgHref = `/api/v1/files/personal?path=${encodeURIComponent(imgFile.path)}`;
  const pdfHref = `/api/v1/files/personal?path=${encodeURIComponent(pdfFile.path)}`;
  const reqId = randomUUID();
  const bodyMd = [
    "# 图文笔记",
    "",
    `看这里 ![架构图](${imgHref}) 以及外链 ![外链](https://example.com/a.png) 和 \`![示例](${imgHref})\`。`,
    "",
    `[${pdfFile.name}](${pdfHref}) 附件说明`,
    "",
    `![设计稿](${pdfHref})`,
  ].join("\n");

  const created = dto(ok(await request("/pages", {
    method: "POST",
    body: { requestId: reqId, title: "带图笔记", markdown: bodyMd },
  }), 201));

  // Idempotent replay on POST /pages with same requestId returns same page; different body returns 409.
  const replayed = dto(ok(await request("/pages", {
    method: "POST",
    body: { requestId: reqId, title: "带图笔记", markdown: bodyMd },
  }), 201));
  assert.equal(replayed.id, created.id);
  const conflict = await request("/pages", {
    method: "POST",
    body: { requestId: reqId, title: "改标题", markdown: bodyMd },
  });
  assert.equal(conflict.status, 409);

  const blocks = blocksOf(created);
  const pBlock = blocks[1];
  const imgMention = pBlock.content.find((r: Json) => r.mention?.kind === "image");
  assert.equal(imgMention?.mention?.file?.path, imgFile.path);
  assert.equal(imgMention?.mention?.file?.name, "架构图");
  assert.ok(pBlock.content.some((r: Json) => r.marks?.code && r.text === `![示例](${imgHref})`));
  assert.ok(pBlock.content.some((r: Json) => r.text.includes("![外链]")));
  assert.equal(blocks[2].kind, "file");
  assert.equal(blocks[2].file.path, pdfFile.path);
  assert.equal(plain(blocks[2].content), "附件说明");
  assert.equal(blocks[3].kind, "file");
  assert.equal(blocks[3].file.path, pdfFile.path);

  // Round-trip: exported markdown written back via PATCH keeps image & file blocks.
  const exported = ok(await request(`/pages/${created.id}/markdown`));
  const patched = dto(ok(await request(`/pages/${created.id}`, {
    method: "PATCH",
    body: { baseRevision: created.revision, markdown: exported.markdown },
  })));
  const patchedBlocks = blocksOf(patched);
  assert.equal(patchedBlocks[1].content.find((r: Json) => r.mention?.kind === "image")?.mention?.file?.path, imgFile.path);
  assert.equal(patchedBlocks[2].kind, "file");
  assert.equal(patchedBlocks[2].file.path, pdfFile.path);

  // insert_blocks + database row + memo all resolve /api/v1/files/... images.
  const appended = dto(ok(await request(`/pages/${patched.id}/operations`, {
    method: "POST",
    body: {
      requestId: randomUUID(),
      generation: patched.collaboration.generation,
      baseRevision: patched.revision,
      mode: "apply",
      operations: [{ type: "insert_blocks", markdown: `追加图 ![追加](${imgHref})` }],
    },
  })));
  assert.equal(blocksOf(appended).at(-1).content.find((r: Json) => r.mention?.kind === "image")?.mention?.file?.path, imgFile.path);

  const db = dto(ok(await request("/databases", { method: "POST", body: { requestId: randomUUID(), title: "DB" } }), 201));
  const row = dto(ok(await request(`/databases/${db.id}/rows`, {
    method: "POST",
    body: { requestId: randomUUID(), baseRevision: db.revision, title: "Row1", markdown: `行图 ![行内图](${imgHref})` },
  }), 201));
  assert.equal(blocksOf(row)[0].content.find((r: Json) => r.mention?.kind === "image")?.mention?.file?.path, imgFile.path);

  const memo = ok(await request("/memos", { method: "POST", body: { markdown: `闪念 ![m](${imgHref}) #图` } }), 201);
  assert.equal(memo.attachments.length, 1);
  assert.equal(memo.attachments[0].path, imgFile.path);
  assert.ok(memo.markdown.includes(imgHref));

  // Error boundaries: missing file, non-image inline, and cross-space reference.
  invalid(await request("/pages", { method: "POST", body: { title: "missing", markdown: "![x](/api/v1/files/personal?path=files/missing.png)" } }));
  invalid(await request("/pages", { method: "POST", body: { title: "nonimg", markdown: `句子中间 ![x](${pdfHref}) 不可` } }));
  const kb = ok(await owner.request("/api/knowledge-bases", { method: "POST", body: { requestId: randomUUID(), name: "KB" } }), 201);
  invalid(await request("/pages", { method: "POST", body: { title: "cross", spaceId: kb.spaceId, markdown: `![x](${imgHref})` } }));
});

test("CLI --markdown-file uploads local images/files in one step and deduplicates", async (t) => {
  const { url, token, owner } = await fixture(t);
  const workDir = await mkdtemp(join(tmpdir(), "notes-cli-md-"));
  t.after(async () => rm(workDir, { recursive: true, force: true }));

  const subDir = join(workDir, "sub");
  const subFilesDir = join(subDir, "files");
  const assetsDir = join(workDir, "assets");
  await mkdir(subFilesDir, { recursive: true });
  await mkdir(assetsDir, { recursive: true });

  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  await writeFile(join(subDir, "local.png"), png);
  await writeFile(join(assetsDir, "diagram (1).png"), png);
  await writeFile(join(subFilesDir, "spec.pdf"), Buffer.from("%PDF-1.4\n"));

  const mdFile = join(subDir, "迁移笔记.md");
  await writeFile(mdFile, [
    "# 迁移标题",
    "",
    "第一张 ![本地图](./local.png) 和重复 ![再贴一次](./local.png)。",
    "",
    "第二张 ![架构](../assets/diagram%20(1).png)。",
    "",
    "![[spec.pdf]]",
    "",
    "代码块跳过：",
    "```md",
    "![忽略](./not-found-in-code.png)",
    "```",
    "",
    "行内代码跳过 `![忽略2](./not-found-inline.png)`。",
  ].join("\n"), "utf8");

  const created = await runCli(url, token, ["create-page", "--markdown-file", mdFile]);
  assert.equal(created.json.title, "迁移笔记");
  assert.match(created.stderr, /已自动上传 3 个本地附件/);
  const blocks = blocksOf(created.json);
  const imgPaths = blocks.flatMap((b) => b.content ?? []).filter((r: Json) => r.mention?.kind === "image").map((r: Json) => r.mention.file.path);
  assert.equal(imgPaths.length, 3);
  assert.equal(imgPaths[0], imgPaths[1], "Duplicate local image should be uploaded once and reused");
  const fileBlock = blocks.find((b) => b.kind === "file");
  assert.equal(fileBlock?.file?.name, "spec.pdf");

  // update-page and append with --markdown-file and --assets-dir
  const mdUpdate = join(workDir, "update.md");
  await writeFile(mdUpdate, "更新图 ![图](diagram%20(1).png)", "utf8");
  const updated = await runCli(url, token, ["update-page", created.json.id, "--markdown-file", mdUpdate, "--assets-dir", assetsDir]);
  assert.equal(blocksOf(updated.json)[0].content.find((r: Json) => r.mention?.kind === "image")?.mention?.file?.name, "图");

  const appended = await runCli(url, token, ["append", created.json.id, "--markdown-file", mdUpdate, "--assets-dir", assetsDir]);
  assert.equal(blocksOf(appended.json).length, 2);

  // upload --page automatically picks KB space
  const kb = ok(await owner.request("/api/knowledge-bases", { method: "POST", body: { requestId: randomUUID(), name: "Team KB" } }), 201);
  const uploadedKb = await runCli(url, token, ["upload", join(subDir, "local.png"), "--page", kb.knowledgeBase.homePageId]);
  assert.equal(uploadedKb.json.space, kb.spaceId);

  // memo-add --attach
  const memoAdded = await runCli(url, token, ["memo-add", "--markdown", "带图闪念 #cli", "--attach", join(subDir, "local.png")]);
  assert.equal(memoAdded.json.attachments.length, 1);

  // Missing local asset fails cleanly before creating page
  const badMd = join(subDir, "bad.md");
  await writeFile(badMd, "![缺失](./no-such-file.png)", "utf8");
  await assert.rejects(() => runCli(url, token, ["create-page", "--markdown-file", badMd]));
});

test("ITEM-83 M2: inline file mentions sit side by side with text and round-trip via markdown", async (t) => {
  const { request } = await fixture(t);
  const pdf = ok(await request("/files/personal?name=spec.pdf", {
    method: "PUT",
    raw: Buffer.from("%PDF-1.4\n"),
    contentType: "application/pdf",
  }), 201);
  const csv = ok(await request("/files/personal?name=metrics.csv", {
    method: "PUT",
    raw: Buffer.from("a,b\n1,2\n"),
    contentType: "text/csv",
  }), 201);

  const md = `详见 [spec.pdf](/api/v1/files/personal?path=${encodeURIComponent(pdf.path)}) 和 [metrics.csv](${csv.path}) 对照。`;
  const created = dto(ok(await request("/pages", {
    method: "POST",
    body: { requestId: randomUUID(), title: "并排附件测试", markdown: md },
  }), 201));

  const blocks = blocksOf(created);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].kind, "text");
  const fileMentions = blocks[0].content.filter((r: Json) => r.mention?.kind === "file");
  assert.equal(fileMentions.length, 2);
  assert.equal(fileMentions[0].mention.file.path, pdf.path);
  assert.equal(fileMentions[1].mention.file.path, csv.path);

  const exported = ok(await request(`/pages/${created.id}/markdown`), 200);
  assert.ok(exported.markdown.includes(`[spec.pdf](/api/v1/files/personal?path=${encodeURIComponent(pdf.path)})`), exported.markdown);
  assert.ok(exported.markdown.includes(`[metrics.csv](/api/v1/files/personal?path=${encodeURIComponent(csv.path)})`), exported.markdown);
});
