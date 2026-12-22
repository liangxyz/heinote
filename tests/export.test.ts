import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { startServer } from "../server/index.ts";
import { ZipStream } from "../src/core/zip.ts";

/* 导出的 HTTP 验收：GET /api/account/export 产出合法的 STORE zip，含
   README、export.json、每页一个 Markdown、回收站镜像与 attachments/。
   压缩包只写局部头 + 数据描述符 + 中心目录，这里解析中心目录核对条目。 */

type Json = any;
type RunningServer = Awaited<ReturnType<typeof startServer>>;
interface Reply { status: number; body: Json; headers: Headers }

class Browser {
  cookie = "";
  constructor(private readonly url: () => string) {}
  async request(path: string, options: { method?: string; body?: unknown; raw?: BodyInit; contentType?: string; binary?: boolean; token?: string } = {}): Promise<Reply> {
    const headers: Record<string, string> = { Origin: this.url() };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    else if (this.cookie) headers.Cookie = this.cookie;
    let body: BodyInit | undefined;
    if (options.body !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(options.body); }
    else if (options.raw !== undefined) { headers["Content-Type"] = options.contentType ?? "application/octet-stream"; body = options.raw; }
    const response = await fetch(`${this.url()}${path}`, { method: options.method ?? "GET", headers, body, redirect: "manual" });
    const cookies = response.headers.getSetCookie();
    if (!options.token && cookies.length) {
      const known = new Map(this.cookie.split("; ").filter(Boolean).map((part) => { const at = part.indexOf("="); return [part.slice(0, at), part.slice(at + 1)]; }));
      for (const cookie of cookies) { const first = cookie.split(";", 1)[0]; const at = first.indexOf("="); const key = first.slice(0, at); const value = first.slice(at + 1); if (!value || /(?:^|;)\s*max-age=0(?:;|$)/i.test(cookie)) known.delete(key); else known.set(key, value); }
      this.cookie = [...known].map(([k, v]) => `${k}=${v}`).join("; ");
    }
    if (options.binary) return { status: response.status, body: Buffer.from(await response.arrayBuffer()), headers: response.headers };
    const text = await response.text();
    let parsed: Json = null;
    if (text && /application\/json/.test(response.headers.get("content-type") ?? "")) parsed = JSON.parse(text);
    return { status: response.status, body: parsed, headers: response.headers };
  }

  /* Structure gestures only: fills expectedPages the way the real client does. */
  async structure(path: string, options: { method?: string; body?: unknown } = {}): Promise<Reply> {
    const input = options.body as Json;
    const single = /^\/api\/records\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(path);
    const writes: Json[] = single ? [{ ...input, scope: decodeURIComponent(single[1]), collection: decodeURIComponent(single[2]), id: decodeURIComponent(single[3]) }] : input.writes;
    const expectedPages: Json[] = [];
    const seen = new Set<string>();
    for (const write of writes) {
      const pageId = write.collection === "pages" ? write.id : write.collection === "blocks" ? write.value?.page ?? write.base?.page : undefined;
      if (!pageId) continue;
      const key = JSON.stringify([write.scope, pageId]); if (seen.has(key)) continue; seen.add(key);
      const reply = await this.request(`/api/collaboration/${encodeURIComponent(write.scope)}/${encodeURIComponent(pageId)}`);
      assert.ok([200, 404].includes(reply.status), `Cannot establish the fixture's structure basis: ${JSON.stringify(reply.body)}`);
      if (reply.status === 200) expectedPages.push({ scope: write.scope, pageId, generation: reply.body.generation, revision: reply.body.revision });
    }
    const reply = await this.request("/api/records/batch", { ...options, body: { ...(!single ? input : {}), writes, expectedPages } });
    return single && reply.status === 200 ? { ...reply, body: reply.body[0] } : reply;
  }
}

const password = "Correct-horse-battery-2026!";

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "heinote-export-"));
  let server: RunningServer | undefined = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1", serveStatic: false });
  t.after(async () => {
    await server?.close();
    const target = resolve(directory);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(basename(target).startsWith("heinote-export-"));
    await rm(target, { recursive: true, force: true });
  });
  return { browser: () => new Browser(() => server!.url) };
}

async function register(browser: Browser, handle: string): Promise<Json> {
  const r = await browser.request("/api/auth/register", { method: "POST", body: { handle, displayName: handle, password } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const session = await browser.request("/api/session");
  assert.equal(session.status, 200);
  assert.ok(browser.cookie);
  return session.body.user;
}

/* Minimal central-directory reader for our STORE-only writer. */
function zipEntries(zip: Buffer): { name: string; size: number; crc: number; offset: number }[] {
  const entries: { name: string; size: number; crc: number; offset: number }[] = [];
  let i = zip.length - 22;
  // Scan back for EOCD.
  while (i > 0 && zip.readUInt32LE(i) !== 0x06054b50) i--;
  assert.ok(zip.readUInt32LE(i) === 0x06054b50, "no EOCD found");
  const cdOffset = zip.readUInt32LE(i + 16);
  let p = cdOffset;
  while (p < zip.length) {
    const sig = zip.readUInt32LE(p);
    if (sig !== 0x02014b50) break;
    const nameLen = zip.readUInt16LE(p + 28);
    const extraLen = zip.readUInt16LE(p + 30);
    const commentLen = zip.readUInt16LE(p + 32);
    const name = zip.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    entries.push({ name, size: zip.readUInt32LE(p + 20), crc: zip.readUInt32LE(p + 16), offset: zip.readUInt32LE(p + 42) });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function entryContent(zip: Buffer, entry: { offset: number }): Buffer {
  const lh = entry.offset;
  assert.equal(zip.readUInt32LE(lh), 0x04034b50, "local header missing");
  const nameLen = zip.readUInt16LE(lh + 26);
  const extraLen = zip.readUInt16LE(lh + 28);
  return zip.subarray(lh + 30 + nameLen + extraLen, zip.length);
}

function readZipEntry(zip: Buffer, name: string): Buffer {
  const entry = zipEntries(zip).find((item) => item.name === name);
  assert.ok(entry, `zip entry missing: ${name}`);
  return entryContent(zip, entry).subarray(0, entry.size);
}

const today = () => new Date().toISOString().slice(0, 10);

test("未登录导出返回 401", async (t) => {
  const { browser } = await fixture(t);
  const r = await browser().request("/api/account/export", { binary: true });
  assert.equal(r.status, 401);
});

test("导出 zip 含 README、export.json、页面 Markdown 与回收站镜像", async (t) => {
  const { browser } = await fixture(t);
  const b = browser();
  await register(b, "exporter");

  const put = (collection: string, id: string, value: unknown) =>
    b.structure(`/api/records/personal/${collection}/${id}`, {
      method: "POST", body: { action: "put", value },
    });

  const parent = "aa11bb22-cc33-4dd4-9e55-ff6677889900";
  const child = "bb22cc33-dd44-4ee5-af66-778899001122";
  const trashed = "cc33dd44-ee55-4ff6-bg77-889900112233";

  assert.equal((await put("pages", parent, { id: parent, title_content: [{ text: "父页面" }], icon: "", kind: "document", created_at: "2026-11-11T00:00:00Z", updated_at: "2026-11-11T00:00:00Z", created_by: "u", updated_by: "u" })).status, 200);
  assert.equal((await put("pages", child, { id: child, title_content: [{ text: "子页面" }], icon: "", kind: "document", parent_id: parent, created_at: "2026-11-11T00:00:00Z", updated_at: "2026-11-11T00:00:00Z", created_by: "u", updated_by: "u" })).status, 200);
  assert.equal((await put("pages", trashed, { id: trashed, title_content: [{ text: "已删页面" }], icon: "", kind: "document", parent_id: parent, archived: true, archived_at: "2026-11-11T01:00:00Z", created_at: "2026-11-11T00:00:00Z", updated_at: "2026-11-11T00:00:00Z", created_by: "u", updated_by: "u" })).status, 200);

  assert.equal((await put("blocks", `${parent.length}_${parent}_b1`, { id: "b1", page: parent, kind: "text", order: 2048, content: [{ embed: { mention: { kind: "page", page_id: child } } }] })).status, 200);
  assert.equal((await put("blocks", `${child.length}_${child}_b1`, { id: "b1", page: child, kind: "text", order: 2048, content: [{ text: "子页面内容" }] })).status, 200);
  assert.equal((await put("blocks", `${trashed.length}_${trashed}_b1`, { id: "b1", page: trashed, kind: "text", order: 2048, content: [{ text: "回收站内容" }] })).status, 200);

  const r = await b.request("/api/account/export", { binary: true });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "application/zip");
  const cd = r.headers.get("content-disposition") ?? "";
  assert.match(cd, /notes-export-\d{4}-\d{2}-\d{2}\.zip/);

  const zip = r.body as Buffer;
  assert.equal(zip.readUInt32LE(0), 0x04034b50, "not a zip local header");
  const names = zipEntries(zip).map((e) => e.name);

  assert.ok(names.includes("README.md"), "README missing");
  assert.ok(names.includes("export.json"), "export.json missing");
  assert.ok(names.includes("个人笔记/records.json"), "records.json missing");
  assert.ok(names.includes(`个人笔记/pages/父页面.md`), `expected 父页面.md, got ${JSON.stringify(names)}`);
  assert.ok(names.includes(`个人笔记/pages/父页面/子页面.md`), `expected nested 子页面.md, got ${JSON.stringify(names)}`);
  assert.ok(names.includes(`个人笔记/trash/pages/父页面/已删页面.md`), `expected trashed page under trash/, got ${JSON.stringify(names)}`);

  const parentEntry = zipEntries(zip).find((e) => e.name === "个人笔记/pages/父页面.md")!;
  const md = entryContent(zip, parentEntry).subarray(0, parentEntry.size).toString("utf8");
  assert.match(md, /# 父页面/);
  assert.match(md, /\[\[子页面\]\]/, "page mention should export as wikilink");
});

test("导出的 export.json 记录范围与时间", async (t) => {
  const { browser } = await fixture(t);
  const b = browser();
  const me = await register(b, "exportmeta");
  const r = await b.request("/api/account/export", { binary: true });
  assert.equal(r.status, 200);
  const zip = r.body as Buffer;
  const meta = zipEntries(zip).find((e) => e.name === "export.json")!;
  const json = JSON.parse(entryContent(zip, meta).subarray(0, meta.size).toString("utf8"));
  assert.equal(json.version, 1);
  assert.equal(json.account.handle, "exportmeta");
  assert.ok(json.generated_at.startsWith(today()));
  assert.deepEqual(json.scopes.map((s: Json) => s.scope), [`user:${me.id}`]);
});

test("GET /api/v1/export 未授权返回 401，只读 Agent 令牌可导出完整工作区", async (t) => {
  const { browser } = await fixture(t);
  const b = browser();
  const anon = await b.request("/api/v1/export");
  assert.equal(anon.status, 401);

  const me = await register(b, "agentexporter");
  const spaceRes = await b.request("/api/spaces", { method: "POST", body: { name: "协作空间" } });
  assert.equal(spaceRes.status, 201);
  const spaceId = spaceRes.body.spaceId as string;

  const writer = (await b.request("/api/tokens", { method: "POST", body: { name: "Writer", access: "write" } })).body;
  const reader = (await b.request("/api/tokens", { method: "POST", body: { name: "Reader", access: "read" } })).body;

  const pPersonal = await b.request("/api/v1/pages", {
    method: "POST", token: writer.token, body: { title: "个人首页", text: "个人正文" },
  });
  assert.equal(pPersonal.status, 201);
  const pSpace = await b.request("/api/v1/pages", {
    method: "POST", token: writer.token, body: { title: "空间首页", text: "空间正文", spaceId },
  });
  assert.equal(pSpace.status, 201);

  const exported = await b.request("/api/v1/export", { token: reader.token, binary: true });
  assert.equal(exported.status, 200);
  assert.equal(exported.headers.get("content-type"), "application/zip");
  assert.match(exported.headers.get("content-disposition") ?? "", /notes-export-\d{4}-\d{2}-\d{2}\.zip/);
  assert.ok(exported.headers.get("x-heinote-version"));
  assert.match(exported.headers.get("link") ?? "", /rel="describedby"/);

  const zip = exported.body as Buffer;
  const names = zipEntries(zip).map((e) => e.name);
  assert.ok(names.includes("README.md"));
  assert.ok(names.includes("export.json"));
  assert.ok(names.includes("个人笔记/pages/个人首页.md"), `got ${JSON.stringify(names)}`);
  assert.ok(names.includes("个人笔记/records.json"));
  assert.ok(names.includes("空间-协作空间/pages/空间首页.md"), `got ${JSON.stringify(names)}`);
  assert.ok(names.includes("空间-协作空间/records.json"));

  const meta = JSON.parse(readZipEntry(zip, "export.json").toString("utf8"));
  assert.deepEqual(meta.scopes.map((s: Json) => s.scope), [`user:${me.id}`, spaceId]);
});

test("GET /api/v1/export 支持 ?space= 单空间筛选，并严格执行 allowedScopes 与参数校验", async (t) => {
  const { browser } = await fixture(t);
  const b = browser();
  const me = await register(b, "scopedexporter");
  const spaceRes = await b.request("/api/spaces", { method: "POST", body: { name: "团队一" } });
  assert.equal(spaceRes.status, 201);
  const spaceId = spaceRes.body.spaceId as string;

  const fullTok = (await b.request("/api/tokens", { method: "POST", body: { name: "Full", access: "write" } })).body;
  const personalOnlyTok = (await b.request("/api/tokens", {
    method: "POST", body: { name: "PersonalOnly", access: "read", allowedScopes: ["personal"] },
  })).body;
  const spaceOnlyTok = (await b.request("/api/tokens", {
    method: "POST", body: { name: "SpaceOnly", access: "read", allowedScopes: [spaceId] },
  })).body;

  assert.equal((await b.request("/api/v1/pages", {
    method: "POST", token: fullTok.token, body: { title: "私密笔记", text: "secret-personal" },
  })).status, 201);
  assert.equal((await b.request("/api/v1/pages", {
    method: "POST", token: fullTok.token, body: { title: "团队规划", text: "shared-space", spaceId },
  })).status, 201);

  // 1. ?space=personal with unrestricted token
  const onlyPersonal = await b.request("/api/v1/export?space=personal", { token: fullTok.token, binary: true });
  assert.equal(onlyPersonal.status, 200);
  const personalNames = zipEntries(onlyPersonal.body as Buffer).map((e) => e.name);
  assert.ok(personalNames.includes("个人笔记/pages/私密笔记.md"));
  assert.ok(!personalNames.some((n) => n.startsWith("空间-")));
  const personalMeta = JSON.parse(readZipEntry(onlyPersonal.body as Buffer, "export.json").toString("utf8"));
  assert.deepEqual(personalMeta.scopes.map((s: Json) => s.scope), [`user:${me.id}`]);

  // 2. ?space=<spaceId> with unrestricted token
  const onlySpace = await b.request(`/api/v1/export?space=${encodeURIComponent(spaceId)}`, { token: fullTok.token, binary: true });
  assert.equal(onlySpace.status, 200);
  const spaceNames = zipEntries(onlySpace.body as Buffer).map((e) => e.name);
  assert.ok(spaceNames.includes("空间-团队一/pages/团队规划.md"));
  assert.ok(!spaceNames.some((n) => n.startsWith("个人笔记/")));
  const spaceMeta = JSON.parse(readZipEntry(onlySpace.body as Buffer, "export.json").toString("utf8"));
  assert.deepEqual(spaceMeta.scopes.map((s: Json) => s.scope), [spaceId]);

  // 3. Token allowedScopes: ["personal"] excludes shared space & blocks ?space=<spaceId>
  const pScoped = await b.request("/api/v1/export", { token: personalOnlyTok.token, binary: true });
  assert.equal(pScoped.status, 200);
  const pScopedNames = zipEntries(pScoped.body as Buffer).map((e) => e.name);
  assert.ok(pScopedNames.includes("个人笔记/pages/私密笔记.md"));
  assert.ok(!pScopedNames.some((n) => n.startsWith("空间-")));

  const deniedSpace = await b.request(`/api/v1/export?space=${encodeURIComponent(spaceId)}`, { token: personalOnlyTok.token });
  assert.equal(deniedSpace.status, 403);
  assert.equal(deniedSpace.body.code, "scope_forbidden");

  // 4. Token allowedScopes: [spaceId] exports ONLY 空间-团队一/ and blocks ?space=personal
  const sScoped = await b.request("/api/v1/export", { token: spaceOnlyTok.token, binary: true });
  assert.equal(sScoped.status, 200);
  const sScopedNames = zipEntries(sScoped.body as Buffer).map((e) => e.name);
  assert.ok(sScopedNames.includes("空间-团队一/pages/团队规划.md"), `got ${JSON.stringify(sScopedNames)}`);
  assert.ok(!sScopedNames.some((n) => n.startsWith("个人笔记/")));
  const sScopedMeta = JSON.parse(readZipEntry(sScoped.body as Buffer, "export.json").toString("utf8"));
  assert.deepEqual(sScopedMeta.scopes.map((s: Json) => ({ scope: s.scope, label: s.label, dir: s.directory })), [
    { scope: spaceId, label: "团队一", dir: "空间-团队一" },
  ]);

  const deniedPersonal = await b.request("/api/v1/export?space=personal", { token: spaceOnlyTok.token });
  assert.equal(deniedPersonal.status, 403);
  assert.equal(deniedPersonal.body.code, "scope_forbidden");

  // 5. Invalid query params -> 400; non-member space -> 403
  const badQuery = await b.request("/api/v1/export?foo=1", { token: fullTok.token });
  assert.equal(badQuery.status, 400);
  assert.equal(badQuery.body.code, "bad_request");

  const missingSpace = await b.request("/api/v1/export?space=no-such-space", { token: fullTok.token });
  assert.equal(missingSpace.status, 403);
});

test("导出 Markdown 中的附件相对路径正确指向同范围 attachments/ 目录", async (t) => {
  const { browser } = await fixture(t);
  const b = browser();
  await register(b, "attachexporter");
  const writer = (await b.request("/api/tokens", { method: "POST", body: { name: "Writer", access: "write" } })).body;

  const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=", "base64");
  const uploaded = await b.request("/api/v1/files/personal?path=files/demo/pic.png", {
    method: "PUT", token: writer.token, raw: pngBytes, contentType: "image/png",
  });
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
  const file = uploaded.body;

  const parent = (await b.request("/api/v1/pages", {
    method: "POST", token: writer.token, body: { title: "图册", text: "主图" },
  })).body;
  const child = (await b.request("/api/v1/pages", {
    method: "POST", token: writer.token, body: { title: "子图册", text: "子图", parentId: parent.id },
  })).body;

  const parentDetail = (await b.request(`/api/v1/pages/${parent.id}`, { token: writer.token })).body;
  assert.equal((await b.request(`/api/v1/pages/${parent.id}/operations`, {
    method: "POST",
    token: writer.token,
    body: {
      requestId: randomUUID(),
      generation: parentDetail.collaboration.generation,
      baseRevision: parentDetail.collaboration.revision,
      mode: "apply",
      operations: [{ type: "insert_block", text: "图1", file, kind: "file" }],
    },
  })).status, 200);

  const childDetail = (await b.request(`/api/v1/pages/${child.id}`, { token: writer.token })).body;
  assert.equal((await b.request(`/api/v1/pages/${child.id}/operations`, {
    method: "POST",
    token: writer.token,
    body: {
      requestId: randomUUID(),
      generation: childDetail.collaboration.generation,
      baseRevision: childDetail.collaboration.revision,
      mode: "apply",
      operations: [{ type: "insert_block", text: "图2", file, kind: "file" }],
    },
  })).status, 200);

  const exported = await b.request("/api/v1/export", { token: writer.token, binary: true });
  assert.equal(exported.status, 200);
  const zip = exported.body as Buffer;
  const names = new Set(zipEntries(zip).map((e) => e.name));
  assert.ok(names.has("个人笔记/attachments/files/demo/pic.png"));

  const parentPath = "个人笔记/pages/图册.md";
  const parentMd = readZipEntry(zip, parentPath).toString("utf8");
  const parentMatch = /\]\(([^)]+files\/demo\/pic\.png)\)/.exec(parentMd);
  assert.ok(parentMatch, `expected attachment link in parent markdown: ${parentMd}`);
  assert.equal(parentMatch[1], "../attachments/files/demo/pic.png");
  assert.ok(names.has(posix.normalize(posix.join(posix.dirname(parentPath), parentMatch[1]))));

  const childPath = "个人笔记/pages/图册/子图册.md";
  const childMd = readZipEntry(zip, childPath).toString("utf8");
  const childMatch = /\]\(([^)]+files\/demo\/pic\.png)\)/.exec(childMd);
  assert.ok(childMatch, `expected attachment link in child markdown: ${childMd}`);
  assert.equal(childMatch[1], "../../attachments/files/demo/pic.png");
  assert.ok(names.has(posix.normalize(posix.join(posix.dirname(childPath), childMatch[1]))));
});

test("GET /api/v1/pages/:id/raw 与整库 ZIP 导出还原原文件名与纯文本内容 (Issue #29)", async (t) => {
  const { browser } = await fixture(t);
  const b = browser();
  await register(b, "rawexporter");
  const writer = (await b.request("/api/tokens", { method: "POST", body: { name: "Writer", access: "write" } })).body;

  const put = (collection: string, id: string, value: unknown) =>
    b.structure(`/api/records/personal/${collection}/${id}`, {
      method: "POST", body: { action: "put", value },
    });

  const folderId = "11111111-2222-4333-8444-555555555551";
  const sql1Id = "11111111-2222-4333-8444-555555555552";
  const sql2Id = "11111111-2222-4333-8444-555555555553";
  const txtId = "11111111-2222-4333-8444-555555555554";
  const legacySqlId = "11111111-2222-4333-8444-555555555555";
  const noteId = "11111111-2222-4333-8444-555555555556";

  const ts = "2026-12-22T00:00:00Z";
  assert.equal((await put("pages", folderId, { id: folderId, title_content: [{ text: "脚本库" }], icon: "", kind: "document", created_at: ts, updated_at: ts, created_by: "u", updated_by: "u" })).status, 200);
  assert.equal((await put("pages", sql1Id, { id: sql1Id, parent_id: folderId, title_content: [{ text: "stevedb.sql" }], icon: "", kind: "document", source_file: { name: "stevedb.sql", kind: "code" }, created_at: ts, updated_at: ts, created_by: "u", updated_by: "u" })).status, 200);
  assert.equal((await put("pages", sql2Id, { id: sql2Id, parent_id: folderId, title_content: [{ text: "stevedb.sql" }], icon: "", kind: "document", source_file: { name: "stevedb.sql", kind: "code" }, created_at: ts, updated_at: ts, created_by: "u", updated_by: "u" })).status, 200);
  assert.equal((await put("pages", txtId, { id: txtId, parent_id: folderId, title_content: [{ text: "readme" }], icon: "", kind: "document", source_file: { name: "readme.txt", kind: "text" }, created_at: ts, updated_at: ts, created_by: "u", updated_by: "u" })).status, 200);
  assert.equal((await put("pages", legacySqlId, { id: legacySqlId, parent_id: folderId, title_content: [{ text: "legacy.sql" }], icon: "", kind: "document", created_at: ts, updated_at: ts, created_by: "u", updated_by: "u" })).status, 200);
  assert.equal((await put("pages", noteId, { id: noteId, parent_id: folderId, title_content: [{ text: "普通说明" }], icon: "", kind: "document", created_at: ts, updated_at: ts, created_by: "u", updated_by: "u" })).status, 200);

  assert.equal((await put("blocks", `${sql1Id.length}_${sql1Id}_b1`, { id: "b1", page: sql1Id, kind: "code", language: "sql", order: 1024, content: [{ text: "SELECT 1;" }] })).status, 200);
  assert.equal((await put("blocks", `${sql2Id.length}_${sql2Id}_b1`, { id: "b1", page: sql2Id, kind: "code", language: "sql", order: 1024, content: [{ text: "SELECT 2;" }] })).status, 200);
  assert.equal((await put("blocks", `${txtId.length}_${txtId}_b1`, { id: "b1", page: txtId, kind: "text", order: 1024, content: [{ text: "第一行" }] })).status, 200);
  assert.equal((await put("blocks", `${txtId.length}_${txtId}_b2`, { id: "b2", page: txtId, kind: "text", order: 2048, content: [{ text: "第二行" }] })).status, 200);
  assert.equal((await put("blocks", `${legacySqlId.length}_${legacySqlId}_b1`, { id: "b1", page: legacySqlId, kind: "code", language: "sql", order: 1024, content: [{ text: "SELECT 'legacy';" }] })).status, 200);
  assert.equal((await put("blocks", `${noteId.length}_${noteId}_b1`, { id: "b1", page: noteId, kind: "text", order: 1024, content: [{ text: "正文" }] })).status, 200);

  // 1. /api/v1/pages/:id/raw for metadata source, txt, legacy code, and normal note rejection
  const rawSql = await b.request(`/api/v1/pages/${sql1Id}/raw`, { token: writer.token });
  assert.equal(rawSql.status, 200);
  assert.equal(rawSql.body.fileName, "stevedb.sql");
  assert.equal(rawSql.body.ext, ".sql");
  assert.equal(rawSql.body.content, "SELECT 1;");

  const rawTxt = await b.request(`/api/v1/pages/${txtId}/raw`, { token: writer.token });
  assert.equal(rawTxt.status, 200);
  assert.equal(rawTxt.body.fileName, "readme.txt");
  assert.equal(rawTxt.body.content, "第一行\n第二行");

  const rawLegacy = await b.request(`/api/v1/pages/${legacySqlId}/raw`, { token: writer.token });
  assert.equal(rawLegacy.status, 200);
  assert.equal(rawLegacy.body.fileName, "legacy.sql");
  assert.equal(rawLegacy.body.content, "SELECT 'legacy';");

  const rawNormal = await b.request(`/api/v1/pages/${noteId}/raw`, { token: writer.token });
  assert.equal(rawNormal.status, 400);
  assert.equal(rawNormal.body.code, "not_source_file");

  // 2. Full workspace ZIP export restores original filenames & raw contents under pages/
  const exported = await b.request("/api/v1/export", { token: writer.token, binary: true });
  assert.equal(exported.status, 200);
  const zip = exported.body as Buffer;
  const names = zipEntries(zip).map((e) => e.name);
  assert.ok(names.includes("个人笔记/pages/脚本库/stevedb.sql"), `got ${JSON.stringify(names)}`);
  assert.ok(names.includes("个人笔记/pages/脚本库/stevedb (2).sql"), `got ${JSON.stringify(names)}`);
  assert.ok(names.includes("个人笔记/pages/脚本库/readme.txt"), `got ${JSON.stringify(names)}`);
  assert.ok(names.includes("个人笔记/pages/脚本库/legacy.sql"), `got ${JSON.stringify(names)}`);
  assert.ok(names.includes("个人笔记/pages/脚本库/普通说明.md"), `got ${JSON.stringify(names)}`);

  assert.equal(readZipEntry(zip, "个人笔记/pages/脚本库/stevedb.sql").toString("utf8"), "SELECT 1;");
  assert.equal(readZipEntry(zip, "个人笔记/pages/脚本库/stevedb (2).sql").toString("utf8"), "SELECT 2;");
  assert.equal(readZipEntry(zip, "个人笔记/pages/脚本库/readme.txt").toString("utf8"), "第一行\n第二行");
  assert.equal(readZipEntry(zip, "个人笔记/pages/脚本库/legacy.sql").toString("utf8"), "SELECT 'legacy';");
  assert.match(readZipEntry(zip, "个人笔记/pages/脚本库/普通说明.md").toString("utf8"), /^# 普通说明/);
});

test("服务端文件夹导入自动写入 source_file 并可通过 /raw 与 /export 原格式还原", async (t) => {
  const { browser } = await fixture(t);
  const b = browser();
  await register(b, "folderroundtrip");
  const writer = (await b.request("/api/tokens", { method: "POST", body: { name: "Writer", access: "write" } })).body;

  // Build an in-memory folder import ZIP containing .sql, .txt, and .md files.
  const chunks: Buffer[] = [];
  const z = new ZipStream({ write: (chunk) => { chunks.push(Buffer.from(chunk)); } });
  await z.add("myproj/db/init.sql", "CREATE TABLE t (id INT);\n");
  await z.add("myproj/readme.txt", "第一行\n\n# 保留井号\n");
  await z.add("myproj/guide.md", "# 指南\n\n正文内容。\n");
  z.finish();
  const archive = Buffer.concat(chunks);

  const created = await b.request("/api/v1/imports", {
    method: "POST",
    token: writer.token,
    body: { source: "folder", title: "myproj", totalBytes: archive.length, partSize: Math.max(1024, archive.length) },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const jobId = created.body.id as string;

  const partRes = await b.request(`/api/v1/imports/${jobId}/parts/0`, {
    method: "PUT",
    token: writer.token,
    raw: archive,
    contentType: "application/octet-stream",
  });
  assert.equal(partRes.status, 200, JSON.stringify(partRes.body));

  const doneStart = await b.request(`/api/v1/imports/${jobId}/complete`, {
    method: "POST",
    token: writer.token,
    body: {},
  });
  assert.ok([200, 202].includes(doneStart.status), JSON.stringify(doneStart.body));

  let status = doneStart.body;
  for (let i = 0; i < 60 && status.status !== "done" && status.status !== "failed"; i += 1) {
    await new Promise((r) => setTimeout(r, 50));
    status = (await b.request(`/api/v1/imports/${jobId}`, { token: writer.token })).body;
  }
  assert.equal(status.status, "done", JSON.stringify(status));

  const pagesRes = await b.request("/api/v1/pages", { token: writer.token });
  assert.equal(pagesRes.status, 200);
  const allPages = pagesRes.body as Array<{ id: string; title: string; page?: { source_file?: { name: string; kind: string } } }>;
  const sqlEntry = allPages.find((p) => p.title === "init.sql");
  const txtEntry = allPages.find((p) => p.title === "readme");
  const mdEntry = allPages.find((p) => p.title === "指南" || p.title === "guide");
  assert.ok(sqlEntry, `init.sql not found in ${JSON.stringify(allPages.map((p) => p.title))}`);
  assert.ok(txtEntry, `readme not found in ${JSON.stringify(allPages.map((p) => p.title))}`);
  assert.ok(mdEntry, `guide not found in ${JSON.stringify(allPages.map((p) => p.title))}`);
  assert.deepEqual(sqlEntry!.page?.source_file, { name: "init.sql", kind: "code" });
  assert.deepEqual(txtEntry!.page?.source_file, { name: "readme.txt", kind: "text" });
  assert.equal(mdEntry!.page?.source_file, undefined);

  const rawTxt = await b.request(`/api/v1/pages/${txtEntry!.id}/raw`, { token: writer.token });
  assert.equal(rawTxt.status, 200);
  assert.equal(rawTxt.body.fileName, "readme.txt");
  assert.equal(rawTxt.body.content, "第一行\n\n# 保留井号");

  const exported = await b.request("/api/v1/export", { token: writer.token, binary: true });
  assert.equal(exported.status, 200);
  const outZip = exported.body as Buffer;
  const outNames = zipEntries(outZip).map((e) => e.name);
  assert.ok(outNames.includes("个人笔记/pages/myproj/db/init.sql"), `got ${JSON.stringify(outNames)}`);
  assert.ok(outNames.includes("个人笔记/pages/myproj/readme.txt"), `got ${JSON.stringify(outNames)}`);
  assert.equal(readZipEntry(outZip, "个人笔记/pages/myproj/db/init.sql").toString("utf8"), "CREATE TABLE t (id INT);");
  assert.equal(readZipEntry(outZip, "个人笔记/pages/myproj/readme.txt").toString("utf8"), "第一行\n\n# 保留井号");
});
