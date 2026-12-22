import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { startServer } from "../server/index.ts";
import { sweepUploadSessions } from "../server/file-uploads.ts";
import { fsyncFile } from "../server/files.ts";
import { blockRecordId, historyId } from "../src/platform/record-ids.ts";

// Acceptance for content-addressed attachments: PUT/GET /api/files/:scope keeps
// the same HTTP contract, but bytes live at DATA_DIR/attachments/<hh>/<sha256>
// and SQLite keeps only files(scope,path,type,size,hash). scripts/backup.mjs
// copies an online SQLite snapshot plus the immutable attachments tree into a
// new directory. These tests drive the deployed boundary plus the filesystem.
type Json = any;
type RunningServer = Awaited<ReturnType<typeof startServer>>;
interface Reply {
  status: number;
  body: Json;
  headers: Headers;
}
interface RequestOptions {
  method?: string;
  body?: unknown;
  token?: string;
  raw?: BodyInit;
  contentType?: string;
  binary?: boolean;
}

class Browser {
  cookie = "";

  constructor(private readonly serverUrl: () => string) {}

  async request(path: string, options: RequestOptions = {}): Promise<Reply> {
    const headers: Record<string, string> = { Origin: this.serverUrl() };
    if (this.cookie && !options.token) headers.Cookie = this.cookie;
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.body);
    } else if (options.raw !== undefined) {
      headers["Content-Type"] = options.contentType ?? "application/octet-stream";
      body = options.raw;
    }
    const response = await fetch(`${this.serverUrl()}${path}`, {
      method: options.method ?? "GET",
      headers,
      body,
      redirect: "manual",
    });
    const cookies = response.headers.getSetCookie();
    if (cookies.length) {
      const known = new Map(this.cookie.split("; ").filter(Boolean).map((part) => {
        const at = part.indexOf("=");
        return [part.slice(0, at), part.slice(at + 1)];
      }));
      for (const cookie of cookies) {
        const first = cookie.split(";", 1)[0];
        const at = first.indexOf("=");
        const key = first.slice(0, at);
        const value = first.slice(at + 1);
        if (!value || /(?:^|;)\s*max-age=0(?:;|$)/i.test(cookie)) known.delete(key);
        else known.set(key, value);
      }
      this.cookie = [...known].map(([key, value]) => `${key}=${value}`).join("; ");
    }
    if (options.binary) {
      return { status: response.status, body: Buffer.from(await response.arrayBuffer()), headers: response.headers };
    }
    const text = await response.text();
    let parsed: Json = null;
    if (text) {
      const isJson = /application\/json/.test(response.headers.get("content-type") ?? "");
      assert.ok(isJson, `${path} returned a non-JSON API response: ${text.slice(0, 200)}`);
      parsed = JSON.parse(text);
    }
    return { status: response.status, body: parsed, headers: response.headers };
  }

  // Structure gestures only: preserves each supplied record and fills
  // expectedPages the way the real client does.
  async structure(path: string, options: RequestOptions): Promise<Reply> {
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

function status(reply: Reply, expected: number): Json {
  assert.equal(reply.status, expected, typeof reply.body === "object" && !Buffer.isBuffer(reply.body) ? JSON.stringify(reply.body) : `${reply.body?.byteLength ?? reply.body} bytes`);
  return reply.body;
}

function denied(reply: Reply): void {
  assert.ok([401, 403, 404].includes(reply.status), `Expected access refusal, got ${reply.status}: ${JSON.stringify(reply.body)}`);
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "heinote-files-"));
  let server: RunningServer | undefined = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1", serveStatic: false });
  t.after(async () => {
    await server?.close();
    const target = resolve(directory);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(basename(target).startsWith("heinote-files-"));
    await rm(target, { recursive: true, force: true });
  });
  return {
    directory,
    url: () => server!.url,
    browser: () => new Browser(() => server!.url),
    async restart() {
      await server!.close();
      server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1", serveStatic: false });
    },
    async stop() {
      await server?.close();
      server = undefined;
    },
  };
}

const password = "Correct-horse-battery-2026!";

async function register(browser: Browser, handle: string): Promise<Json> {
  status(await browser.request("/api/auth/register", {
    method: "POST", body: { handle, displayName: handle.toUpperCase(), password },
  }), 201);
  const session = status(await browser.request("/api/session"), 200);
  assert.equal(session.user.handle, handle);
  assert.ok(session.user.id);
  assert.ok(browser.cookie, "Registration must establish a session");
  return session.user;
}

function page(id: string, author: string, fields: Record<string, unknown> = {}) {
  return {
    id, title_content: [{ text: id }], icon: "", kind: "document",
    created_at: "2026-11-03T00:00:00.000Z", updated_at: "2026-11-03T00:00:00.000Z",
    created_by: author, updated_by: author, ...fields,
  };
}

async function put(browser: Browser, scope: string, collection: string, id: string, value: unknown) {
  return status(await browser.structure(`/api/records/${scope}/${collection}/${id}`, {
    method: "POST", body: { action: "put", value },
  }), 200);
}

const fileUrl = (scope: string, path: string) => `/api/files/${encodeURIComponent(scope)}?path=${encodeURIComponent(path)}`;

function putFile(browser: Browser, scope: string, path: string, bytes: Buffer, contentType = "application/octet-stream") {
  return browser.request(fileUrl(scope, path), { method: "PUT", raw: bytes, contentType });
}

async function getFile(browser: Browser, scope: string, path: string): Promise<{ status: number; bytes: Buffer; headers: Headers }> {
  const reply = await browser.request(fileUrl(scope, path), { binary: true });
  return { status: reply.status, bytes: reply.body as Buffer, headers: reply.headers };
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const blobPath = (dataDir: string, hash: string) => join(dataDir, "attachments", hash.slice(0, 2), hash);

// Every entry under attachments/ must be one immutable blob at <hh>/<64-hex>.
function attachmentFiles(dataDir: string): string[] {
  const root = join(dataDir, "attachments");
  if (!existsSync(root)) return [];
  const files: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), rel);
      else files.push(rel);
    }
  };
  walk(root, "");
  return files.sort();
}

const HASH_LAYOUT = /^[0-9a-f]{2}\/[0-9a-f]{64}$/;

function fileRows(dataDir: string): Array<Record<string, unknown>> {
  const db = new DatabaseSync(join(dataDir, "notes.sqlite"), { readOnly: true });
  try {
    return db.prepare("SELECT scope,path,type,size,hash FROM files ORDER BY scope,path").all() as Array<Record<string, unknown>>;
  } finally { db.close(); }
}

const BACKUP_SCRIPT = fileURLToPath(new URL("../scripts/backup.mjs", import.meta.url));

function runBackup(dataDir: string, target: string): { ok: boolean; output: string } {
  try {
    const stdout = execFileSync(process.execPath, [BACKUP_SCRIPT, target], {
      env: { ...process.env, DATA_DIR: dataDir },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, output: stdout };
  } catch (error) {
    const failure = error as { stdout?: string | Buffer; stderr?: string | Buffer };
    return { ok: false, output: `${String(failure.stdout ?? "")}${String(failure.stderr ?? "")}` };
  }
}

const png = () => Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from(Array.from({ length: 512 }, (_, i) => i % 256)),
]);

test("binary uploads land under attachments/<hh>/<sha256> and round-trip byte for byte", async (t) => {
  const f = await fixture(t);
  const browser = f.browser();
  const user = await register(browser, "alice");
  const bytes = png();
  assert.equal(bytes.includes(0x00) && bytes.includes(0xff), true, "fixture must cover 0x00 and 0xff");
  status(await browser.request("/api/files/personal", { method: "PUT", raw: bytes }), 400);
  status(await putFile(browser, "personal", "files/picture.png", bytes, "image/png"), 200);
  const hash = sha256(bytes);
  const stored = blobPath(f.directory, hash);
  assert.ok(statSync(stored).isFile(), `blob must live at ${stored}`);
  assert.deepEqual(statSync(stored).size, bytes.byteLength);
  assert.equal(readFileSync(stored).equals(bytes), true, "stored blob must equal uploaded bytes");
  const same = await getFile(browser, "personal", "files/picture.png");
  assert.equal(same.status, 200);
  assert.ok(same.bytes.equals(bytes), "GET must return the exact uploaded bytes");
  assert.equal(same.headers.get("content-type"), "image/png");
  // A second logical path with the same content dedups onto the same blob.
  status(await putFile(browser, "personal", "files/duplicate.png", bytes, "image/png"), 200);
  assert.deepEqual(attachmentFiles(f.directory), [`${hash.slice(0, 2)}/${hash}`], "identical content must share one blob; no temp files may remain");
  const missing = await getFile(browser, "personal", "files/missing.png");
  assert.equal(missing.status, 404);
  await f.stop();
  const rows = fileRows(f.directory);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.scope, `user:${user.id}`);
    assert.equal(row.type, "image/png");
    assert.equal(row.size, bytes.byteLength);
    assert.equal(row.hash, hash, "files.hash must be the content sha256");
  }
  assert.deepEqual(rows.map((row) => String(row.path)).sort((a, b) => a.localeCompare(b)), ["files/duplicate.png", "files/picture.png"]);
  // Acceptance target: no bytes column anywhere in the files index.
  const db = new DatabaseSync(join(f.directory, "notes.sqlite"), { readOnly: true });
  try {
    const columns = (db.prepare("PRAGMA table_info(files)").all() as Array<Record<string, unknown>>).map((column) => String(column.name)).sort();
    assert.deepEqual(columns, ["created_at", "hash", "path", "scope", "size", "type"]);
  } finally { db.close(); }
});

test("same-path retries keep identical bytes and reject changed bytes, even concurrently", async (t) => {
  const f = await fixture(t);
  const browser = f.browser();
  await register(browser, "alice");
  const first = Buffer.from("first payload \x00\xff");
  const second = Buffer.from("second payload");
  const path = "files/contended.bin";
  status(await putFile(browser, "personal", path, first), 200);
  status(await putFile(browser, "personal", path, first), 200);
  status(await putFile(browser, "personal", path, second), 409);
  let read = await getFile(browser, "personal", path);
  assert.equal(read.status, 200);
  assert.ok(read.bytes.equals(first), "a conflicting retry must not replace stored bytes");
  const identical = await Promise.all(Array.from({ length: 4 }, () => putFile(browser, "personal", "files/concurrent-same.bin", first)));
  assert.deepEqual(identical.map((reply) => reply.status), [200, 200, 200, 200]);
  const raced = await Promise.all([
    putFile(browser, "personal", "files/race.bin", first),
    putFile(browser, "personal", "files/race.bin", second),
    putFile(browser, "personal", "files/race.bin", Buffer.from("third payload")),
    putFile(browser, "personal", "files/race.bin", Buffer.from("fourth payload")),
  ]);
  assert.deepEqual(raced.map((reply) => reply.status).sort((a, b) => a - b), [200, 409, 409, 409], "one concurrent writer must win; the rest conflict");
  read = await getFile(browser, "personal", "files/race.bin");
  const winner = raced.findIndex((reply) => reply.status === 200);
  const winnerBytes = [first, second, Buffer.from("third payload"), Buffer.from("fourth payload")][winner];
  assert.ok(read.bytes.equals(winnerBytes), "GET must return the bytes of the winning writer");
  await f.stop();
  assert.equal(fileRows(f.directory).filter((row) => row.path === "files/race.bin").length, 1);
});

test("scopes keep separate indexes even for identical content", async (t) => {
  const f = await fixture(t);
  const alice = f.browser();
  const bob = f.browser();
  const carol = f.browser();
  await register(alice, "alice");
  await register(bob, "bob");
  await register(carol, "carol");
  const shared = Buffer.from("same bytes everywhere");
  const path = "files/shared.bin";
  status(await putFile(alice, "personal", path, shared), 200);
  status(await putFile(bob, "personal", path, shared), 200);
  const space = status(await alice.request("/api/spaces", { method: "POST", body: { name: "File scope" } }), 201);
  // Bob cannot read through Alice's scope, and the space has no file yet.
  denied(await carol.request(fileUrl(space.spaceId, path)));
  assert.equal((await getFile(alice, space.spaceId, path)).status, 404, "a personal upload must not leak into a space");
  const spaceBytes = Buffer.from("space-specific bytes");
  status(await putFile(alice, space.spaceId, path, spaceBytes), 200);
  denied(await carol.request(fileUrl(space.spaceId, path)));
  denied(await carol.request(fileUrl(space.spaceId, path), { method: "PUT", raw: shared }));
  const spaceRead = await getFile(alice, space.spaceId, path);
  assert.equal(spaceRead.status, 200);
  assert.ok(spaceRead.bytes.equals(spaceBytes));
  const personalRead = await getFile(alice, "personal", path);
  assert.ok(personalRead.bytes.equals(shared), "the space upload must not touch personal bytes");
  const bobRead = await getFile(bob, "personal", path);
  assert.ok(bobRead.bytes.equals(shared));
  await f.stop();
  const rows = fileRows(f.directory).filter((row) => row.path === path);
  assert.equal(rows.length, 3, "each scope indexes its own row for the same path");
  assert.deepEqual(new Set(rows.map((row) => row.scope)).size, 3);
  assert.equal(rows.filter((row) => row.hash === sha256(shared)).length, 2);
});

test("client-supplied paths never escape onto the filesystem", async (t) => {
  const f = await fixture(t);
  const browser = f.browser();
  await register(browser, "alice");
  const bytes = Buffer.from("traversal payload");
  for (const path of ["../../evil.bin", "..%2f..%2fnested", "files/../../inside.bin"]) {
    const logical = decodeURIComponent(path);
    status(await putFile(browser, "personal", logical, bytes), 200);
    const read = await getFile(browser, "personal", logical);
    assert.equal(read.status, 200);
    assert.ok(read.bytes.equals(bytes));
  }
  assert.equal(existsSync(resolve(f.directory, "../../evil.bin")), false);
  assert.equal(existsSync(resolve(f.directory, "../../nested")), false);
  assert.equal(existsSync(resolve(f.directory, "../inside.bin")), false);
  for (const entry of readdirSync(f.directory)) {
    // `backups/` + `backup-config.json` are the UC-31 backup feature's own
    // DATA_DIR entries, not something a traversal path can create.
    assert.ok(/^notes\.sqlite(-wal|-shm)?$/.test(entry) || ["attachments", "backups", "backup-config.json"].includes(entry), `traversal paths must not create ${entry} in DATA_DIR`);
  }
  for (const rel of attachmentFiles(f.directory)) {
    assert.match(rel, HASH_LAYOUT, `attachment ${rel} must be addressed by content hash, never by client path`);
  }
  assert.equal(attachmentFiles(f.directory).length, 1, "identical traversal payloads must dedup to one blob");
});

test("streaming uploads enforce configurable MAX_ATTACHMENT_BYTES and refuse larger bodies", async (t) => {
  const prevLimit = process.env.MAX_ATTACHMENT_BYTES;
  const limit = 256 * 1024;
  process.env.MAX_ATTACHMENT_BYTES = String(limit);
  t.after(() => {
    if (prevLimit === undefined) delete process.env.MAX_ATTACHMENT_BYTES;
    else process.env.MAX_ATTACHMENT_BYTES = prevLimit;
  });
  const f = await fixture(t);
  const browser = f.browser();
  await register(browser, "alice");
  const sessionReply = await browser.request("/api/session");
  status(sessionReply, 200);
  assert.equal(sessionReply.body.limits?.maxFileBytes, limit, "/api/session must publish active maxFileBytes");
  const max = Buffer.alloc(limit);
  for (let i = 0; i < max.byteLength; i += 4096) max[i] = i % 256;
  status(await putFile(browser, "personal", "files/max.bin", max), 200);
  const read = await getFile(browser, "personal", "files/max.bin");
  assert.equal(read.status, 200);
  assert.equal(sha256(read.bytes), sha256(max));
  const over = Buffer.alloc(limit + 1);
  const reply = await putFile(browser, "personal", "files/over.bin", over);
  assert.equal(reply.status, 413, `limit+1 must be refused, got ${reply.status}`);
  assert.equal((await getFile(browser, "personal", "files/over.bin")).status, 404);
  await f.stop();
  assert.equal(fileRows(f.directory).some((row) => row.path === "files/over.bin"), false, "a refused upload must not leave metadata");
});

test("ITEM-83 M1: chunked upload supports resume, completion, cancellation, and expiry sweep", async (t) => {
  const f = await fixture(t);
  const browser = f.browser();
  await register(browser, "alice");
  const partSize = 64 * 1024;
  const totalBytes = partSize * 2 + 12345;
  const payload = Buffer.alloc(totalBytes);
  for (let i = 0; i < payload.length; i += 97) payload[i] = (i * 31) % 256;

  // 1. Create chunked upload session & upload parts out of order, checking resume status.
  const createdReply = await browser.request("/api/files/uploads", {
    method: "POST",
    body: { scope: "personal", path: "files/big/demo.bin", name: "demo.bin", type: "application/octet-stream", size: totalBytes, partSize },
  });
  status(createdReply, 201);
  const created = createdReply.body;
  assert.equal(created.totalParts, 3);
  assert.deepEqual(created.receivedParts, []);

  status(await browser.request(`/api/files/uploads/${created.id}/parts/2`, {
    method: "PUT",
    raw: payload.subarray(partSize * 2),
  }), 200);
  status(await browser.request(`/api/files/uploads/${created.id}/parts/0`, {
    method: "PUT",
    raw: payload.subarray(0, partSize),
  }), 200);

  // Incomplete complete must refuse cleanly.
  status(await browser.request(`/api/files/uploads/${created.id}/complete`, { method: "POST", body: {} }), 400);

  // Resume query reports already-uploaded part indices.
  const resumedReply = await browser.request(`/api/files/uploads/${created.id}`);
  status(resumedReply, 200);
  assert.deepEqual(resumedReply.body.receivedParts, [0, 2]);

  // Upload final missing part & complete.
  status(await browser.request(`/api/files/uploads/${created.id}/parts/1`, {
    method: "PUT",
    raw: payload.subarray(partSize, partSize * 2),
  }), 200);
  const storedReply = await browser.request(`/api/files/uploads/${created.id}/complete`, { method: "POST", body: {} });
  status(storedReply, 201);
  const stored = storedReply.body;
  assert.equal(stored.path, "files/big/demo.bin");
  assert.equal(stored.size, totalBytes);

  const readBack = await getFile(browser, "personal", "files/big/demo.bin");
  assert.equal(readBack.status, 200);
  assert.equal(sha256(readBack.bytes), sha256(payload));

  // 2. Abort removes session directory immediately.
  const abortedReply = await browser.request("/api/files/uploads", {
    method: "POST",
    body: { scope: "personal", path: "files/big/cancel.bin", name: "cancel.bin", size: partSize + 10, partSize },
  });
  status(abortedReply, 201);
  const aborted = abortedReply.body;
  status(await browser.request(`/api/files/uploads/${aborted.id}/parts/0`, { method: "PUT", raw: Buffer.alloc(partSize) }), 200);
  status(await browser.request(`/api/files/uploads/${aborted.id}`, { method: "DELETE" }), 200);
  status(await browser.request(`/api/files/uploads/${aborted.id}`), 404);
  assert.equal(existsSync(join(f.directory, "attachments", ".uploads", aborted.id)), false);

  // 3. Expired sessions are reclaimed by sweepUploadSessions.
  const staleReply = await browser.request("/api/files/uploads", {
    method: "POST",
    body: { scope: "personal", path: "files/big/stale.bin", name: "stale.bin", size: partSize + 10, partSize },
  });
  status(staleReply, 201);
  const stale = staleReply.body;
  const removed = sweepUploadSessions(join(f.directory, "attachments", ".uploads"), Date.now() + 25 * 3600_000);
  assert.ok(removed >= 1);
  assert.equal(existsSync(join(f.directory, "attachments", ".uploads", stale.id)), false);
});

test("ITEM-83 M1: GET supports Range 206/416, ?download=1, ETag 304, and POST /api/files/clone zero-copy", async (t) => {
  const f = await fixture(t);
  const alice = f.browser();
  const bob = f.browser();
  await register(alice, "alice");
  await register(bob, "bob");

  const data = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");
  status(await putFile(alice, "personal", "files/media/clip.mp4", data, "video/mp4"), 200);

  // Range 206 Partial Content
  const rangeRes = await fetch(`${f.url()}/api/files/personal?path=${encodeURIComponent("files/media/clip.mp4")}`, {
    headers: { Cookie: alice.cookie, Range: "bytes=10-19" },
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get("accept-ranges"), "bytes");
  assert.equal(rangeRes.headers.get("content-range"), `bytes 10-19/${data.length}`);
  assert.equal(Buffer.from(await rangeRes.arrayBuffer()).toString(), "abcdefghij");
  assert.match(rangeRes.headers.get("cache-control") ?? "", /immutable/);

  // Out-of-bounds Range 416
  const badRange = await fetch(`${f.url()}/api/files/personal?path=${encodeURIComponent("files/media/clip.mp4")}`, {
    headers: { Cookie: alice.cookie, Range: "bytes=999-1000" },
  });
  assert.equal(badRange.status, 416);

  // ?download=1&name=演示 appends .mp4 and forces attachment disposition
  const dlRes = await fetch(`${f.url()}/api/files/personal?path=${encodeURIComponent("files/media/clip.mp4")}&download=1&name=${encodeURIComponent("演示")}`, {
    headers: { Cookie: alice.cookie },
  });
  assert.equal(dlRes.status, 200);
  const disp = dlRes.headers.get("content-disposition") ?? "";
  assert.match(disp, /^attachment;/);
  assert.ok(disp.includes(encodeURIComponent("演示.mp4")), disp);
  const etag = dlRes.headers.get("etag");
  assert.ok(etag);

  // ETag conditional 304
  const notMod = await fetch(`${f.url()}/api/files/personal?path=${encodeURIComponent("files/media/clip.mp4")}`, {
    headers: { Cookie: alice.cookie, "If-None-Match": etag! },
  });
  assert.equal(notMod.status, 304);

  // Zero-copy cross-scope clone + permission isolation
  const spaceReply = await alice.request("/api/spaces", { method: "POST", body: { name: "Shared" } });
  status(spaceReply, 201);
  const space = spaceReply.body;
  status(await alice.request("/api/files/clone", {
    method: "POST",
    body: { fromScope: "personal", fromPath: "files/media/clip.mp4", toScope: space.spaceId },
  }), 200);
  const cloned = await getFile(alice, space.spaceId, "files/media/clip.mp4");
  assert.equal(cloned.status, 200);
  assert.ok(cloned.bytes.equals(data));
  status(await bob.request("/api/files/clone", {
    method: "POST",
    body: { fromScope: space.spaceId, fromPath: "files/media/clip.mp4", toScope: "personal" },
  }), 403);
});

test("ITEM-83 M3: GET /api/files/:scope/list sorts by size, reverse-looks up pages, flags history-only, and isolates spaces", async (t) => {
  const f = await fixture(t);
  const alice = f.browser();
  const bob = f.browser();
  const aliceUser = await register(alice, "alice");
  await register(bob, "bob");

  const small = Buffer.alloc(128, 1);
  const large = Buffer.alloc(4096, 2);
  const historyOnly = Buffer.alloc(1024, 3);
  status(await putFile(alice, "personal", "files/p1/small.txt", small, "text/plain"), 200);
  status(await putFile(alice, "personal", "files/p1/large.pdf", large, "application/pdf"), 200);
  status(await putFile(alice, "personal", "files/p1/old.zip", historyOnly, "application/zip"), 200);
  // Internal .page preview must not clutter the attachment list.
  status(await putFile(alice, "personal", "files/p1/large.pdf.page", Buffer.alloc(64, 9), "image/webp"), 200);

  await put(alice, "personal", "pages", "p1", page("p1", aliceUser.id, { title_content: [{ text: "项目资料页" }] }));
  const bRecId = blockRecordId("p1", "b1");
  await put(alice, "personal", "blocks", bRecId, {
    id: "b1",
    page: "p1",
    order: 1000,
    kind: "text",
    content: [{
      embed: {
        mention: {
          kind: "file",
          file: { path: "files/p1/large.pdf", owner: aliceUser.id, name: "架构方案.pdf", size: large.length, type: "application/pdf" },
        },
      },
    }],
  });
  const vRecId = historyId("p1", "v1", 0);
  await put(alice, "personal", "versions", vRecId, {
    page: "p1",
    version: "v1",
    generation: "g1",
    part: 0,
    parts: 1,
    payload: JSON.stringify({ path: "files/p1/old.zip" }),
    created_at: "2026-12-07T00:00:00.000Z",
  });

  const listedReply = await alice.request("/api/files/personal/list?sort=size_desc");
  status(listedReply, 200);
  const listed = listedReply.body;
  assert.equal(listed.totalCount, 3);
  assert.equal(listed.totalBytes, large.length + historyOnly.length + small.length);
  assert.deepEqual(listed.items.map((item: Json) => item.path), [
    "files/p1/large.pdf",
    "files/p1/old.zip",
    "files/p1/small.txt",
  ]);
  assert.equal(listed.items[0].name, "架构方案.pdf");
  assert.deepEqual(listed.items[0].pages, [{ id: "p1", title: "项目资料页", archived: false }]);
  assert.equal(listed.items[0].onlyInHistory, false);
  assert.equal(listed.items[1].onlyInHistory, true);
  assert.deepEqual(listed.items[1].pages, []);

  // Category & search filter work cleanly.
  const onlyDocs = await alice.request("/api/files/personal/list?category=pdf");
  status(onlyDocs, 200);
  assert.equal(onlyDocs.body.items.length, 1);
  assert.equal(onlyDocs.body.items[0].path, "files/p1/large.pdf");

  // Bob sees only his own personal space (empty) and cannot read Alice's shared space.
  const bobPersonal = await bob.request("/api/files/personal/list");
  status(bobPersonal, 200);
  assert.equal(bobPersonal.body.totalCount, 0);
  const spaceReply = await alice.request("/api/spaces", { method: "POST", body: { name: "Secret" } });
  status(spaceReply, 201);
  status(await bob.request(`/api/files/${spaceReply.body.spaceId}/list`), 403);
});

test("attachments survive a server restart", async (t) => {
  const f = await fixture(t);
  const browser = f.browser();
  await register(browser, "alice");
  const bytes = png();
  status(await putFile(browser, "personal", "files/restart.png", bytes, "image/png"), 200);
  await f.restart();
  const read = await getFile(browser, "personal", "files/restart.png");
  assert.equal(read.status, 200);
  assert.ok(read.bytes.equals(bytes));
  status(await putFile(browser, "personal", "files/restart.png", bytes, "image/png"), 200);
  status(await putFile(browser, "personal", "files/restart.png", Buffer.from("changed"), "image/png"), 409);
});

test("a deleted blob reads as missing until an identical upload heals it", async (t) => {
  const f = await fixture(t);
  const browser = f.browser();
  await register(browser, "alice");
  const bytes = png();
  status(await putFile(browser, "personal", "files/healed.png", bytes, "image/png"), 200);
  const hash = sha256(bytes);
  const stored = blobPath(f.directory, hash);
  assert.ok(statSync(stored).isFile());
  await unlink(stored);
  // The metadata row still exists, but its bytes are gone from disk.
  const gone = await getFile(browser, "personal", "files/healed.png");
  assert.equal(gone.status, 404, "a missing blob must read as absent");
  // Re-uploading the same bytes is a legal identical retry that restores the blob.
  status(await putFile(browser, "personal", "files/healed.png", bytes, "image/png"), 200);
  assert.ok(statSync(stored).isFile(), "the identical retry must rewrite the blob");
  assert.equal(readFileSync(stored).equals(bytes), true);
  const healed = await getFile(browser, "personal", "files/healed.png");
  assert.equal(healed.status, 200);
  assert.ok(healed.bytes.equals(bytes));
});

test("a failed disk write returns an error and leaves no file metadata", async (t) => {
  const f = await fixture(t);
  const browser = f.browser();
  await register(browser, "alice");
  const bytes = Buffer.from("must survive the fault injection");
  const hash = sha256(bytes);
  // A regular file where the blob's shard directory must be created.
  const attachments = join(f.directory, "attachments");
  mkdirSync(attachments, { recursive: true });
  const blocker = join(attachments, hash.slice(0, 2));
  writeFileSync(blocker, "not a directory");
  const failed = await putFile(browser, "personal", "files/faulty.bin", bytes);
  assert.ok(failed.status >= 400, `a failed disk write must not succeed, got ${failed.status}`);
  assert.equal((await getFile(browser, "personal", "files/faulty.bin")).status, 404);
  assert.equal(fileRows(f.directory).some((row) => row.path === "files/faulty.bin"), false, "a failed write must not commit files metadata");
  // Once the fault clears the same upload succeeds.
  await unlink(blocker);
  status(await putFile(browser, "personal", "files/faulty.bin", bytes), 200);
  const read = await getFile(browser, "personal", "files/faulty.bin");
  assert.ok(read.bytes.equals(bytes));
  assert.equal(readFileSync(blobPath(f.directory, hash)).equals(bytes), true);
});

test("backup writes a self-contained directory that restores accounts, pages, and attachments", async (t) => {
  const f = await fixture(t);
  const alice = f.browser();
  const user = await register(alice, "alice");
  const original = png();
  const preview = Buffer.from("small preview \x00\xff of the cover");
  status(await putFile(alice, "personal", "files/cover.png", original, "image/png"), 200);
  status(await putFile(alice, "personal", "files/cover.preview.png", preview, "image/png"), 200);
  await put(alice, "personal", "pages", "media", page("media", user.id, {
    cover_image: { path: "files/cover.png", preview: "files/cover.preview.png", owner: user.id, name: "cover.png", size: original.byteLength, type: "image/png" },
  }));
  const share = status(await alice.request("/api/shares", { method: "POST", body: { pageId: "media" } }), 201);
  const shareToken = new URL(share.url, "http://unused.invalid").pathname.split("/").at(-1);
  assert.ok(shareToken);
  // A leftover temp upload must not be copied into the backup.
  const orphan = join(f.directory, "attachments", sha256(original).slice(0, 2), "upload-in-progress.tmp");
  writeFileSync(orphan, "half-written bytes");
  // The backup may live inside DATA_DIR/backups, but never inside attachments —
  // not even when a symlinked parent directory hides it there.
  const target = join(f.directory, "backups", "snapshot-a");
  const insideAttachments = runBackup(f.directory, join(f.directory, "attachments", "nested-backup"));
  assert.equal(insideAttachments.ok, false, "the backup target must not sit inside attachments/");
  mkdirSync(join(f.directory, "backups"), { recursive: true });
  symlinkSync(join(f.directory, "attachments"), join(f.directory, "backups", "alias"));
  const symlinked = runBackup(f.directory, join(f.directory, "backups", "alias", "snapshot-b"));
  assert.equal(symlinked.ok, false, "a symlinked parent must not smuggle the target into attachments/");
  const result = runBackup(f.directory, target);
  assert.ok(result.ok, `backup failed: ${result.output}`);
  assert.ok(statSync(target).isDirectory(), "the backup product must be a directory");
  assert.deepEqual(readdirSync(target).sort(), ["attachments", "notes.sqlite"], "the backup holds exactly the database and the blob store");
  assert.ok(statSync(join(target, "notes.sqlite")).isFile());
  assert.ok(statSync(join(target, "attachments")).isDirectory());
  const backedUp = attachmentFiles(target);
  assert.deepEqual(backedUp, [sha256(original), sha256(preview)].map((h) => `${h.slice(0, 2)}/${h}`).sort(), "backup must copy each blob and skip .tmp files");
  assert.equal(readFileSync(blobPath(target, sha256(original))).equals(original), true);
  const again = runBackup(f.directory, target);
  assert.equal(again.ok, false, "the script must refuse an existing backup target");
  const preexisting = join(f.directory, "backups", "already-there");
  mkdirSync(preexisting, { recursive: true });
  const occupied = runBackup(f.directory, preexisting);
  assert.equal(occupied.ok, false, "the script must refuse an existing directory even when empty");
  // Restore from a copy: the backup itself stays a pristine, retained artifact.
  const restoredDir = join(f.directory, "restored");
  cpSync(target, restoredDir, { recursive: true });
  const restored = await startServer({ dataDir: restoredDir, port: 0, host: "127.0.0.1", serveStatic: false });
  try {
    const url = () => restored.url;
    const aliceRestored = new Browser(url);
    status(await aliceRestored.request("/api/auth/login", { method: "POST", body: { handle: "alice", password } }), 200);
    assert.equal(status(await aliceRestored.request("/api/session"), 200).user.id, user.id);
    const aliceCookie = new Browser(url);
    aliceCookie.cookie = alice.cookie;
    assert.equal(status(await aliceCookie.request("/api/session"), 200).user.id, user.id, "backed-up sessions must still authenticate");
    const guestRestored = new Browser(url);
    const pages = status(await aliceRestored.request("/api/records/personal/pages"), 200);
    assert.ok(pages.some((row: Json) => row.id === "media"), "the restored page index must include the uploaded record");
    for (const [path, expected] of [["files/cover.png", original], ["files/cover.preview.png", preview]] as const) {
      const read = await getFile(aliceRestored, "personal", path);
      assert.equal(read.status, 200, `${path} must read back after restore`);
      assert.ok(read.bytes.equals(expected));
      const viaShare = await guestRestored.request(`/api/public/${shareToken}/files?path=${encodeURIComponent(path)}`, { binary: true });
      assert.equal(viaShare.status, 200, `${path} must stay readable through the backed-up share`);
      assert.ok((viaShare.body as Buffer).equals(expected));
    }
  } finally {
    await restored.close();
  }
  await f.stop();
  const rows = fileRows(restoredDir);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => typeof row.hash === "string" && String(row.hash).length === 64));
});

test("startup reclaims attachment bytes no index row names", async (t) => {
  const f = await fixture(t);
  const browser = f.browser();
  await register(browser, "orphanowner");
  const bytes = png();
  status(await putFile(browser, "personal", "files/kept.png", bytes), 200);
  const kept = sha256(bytes);

  // Simulate the crash window: bytes fsynced, index row never committed.
  const stray = Buffer.from("receipt-less bytes");
  const strayHash = sha256(stray);
  const strayPath = blobPath(f.directory, strayHash);
  mkdirSync(join(f.directory, "attachments", strayHash.slice(0, 2)), { recursive: true });
  writeFileSync(strayPath, stray);
  // And an interrupted temporary upload beside the stray blob.
  writeFileSync(join(f.directory, "attachments", strayHash.slice(0, 2), `.${"0".repeat(8)}.tmp`), Buffer.from("partial"));

  await f.restart();
  assert.deepEqual(attachmentFiles(f.directory), [strayHash.slice(0, 2) + "/" === kept.slice(0, 2) + "/" ? "" : "", `${kept.slice(0, 2)}/${kept}`].filter(Boolean),
    "only the indexed blob may survive restart");
  const read = await getFile(browser, "personal", "files/kept.png");
  assert.equal(read.status, 200);
  assert.ok(read.bytes.equals(bytes));
});

test("fsyncFile flushes a regular file on all platforms and server modules route file fsync through it", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "heinote-fsync-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sample = join(dir, "sample.bin");
  writeFileSync(sample, Buffer.from("hello"));
  fsyncFile(sample);

  const serverDir = fileURLToPath(new URL("../server", import.meta.url));
  const offenders = readdirSync(serverDir)
    .filter((name) => name.endsWith(".ts") && name !== "files.ts")
    .filter((name) => /\bfsyncSync\s*\(/.test(readFileSync(join(serverDir, name), "utf8")));
  assert.deepEqual(offenders, [], `use fsyncFile() from server/files.ts instead of raw fsyncSync in ${offenders.join(", ")}`);
});
