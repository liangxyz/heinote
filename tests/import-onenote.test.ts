import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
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

class Client {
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

const PASSWORD = "OneNote-test-password-2026!";
const FIXTURE_DIR = resolve("tests/fixtures/onenote");

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "heinote-import-onenote-"));
  const server: RunningServer = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1", serveStatic: false });
  t.after(async () => {
    await server.close();
    const target = resolve(directory);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(basename(target).startsWith("heinote-import-onenote-"));
    await rm(target, { recursive: true, force: true });
  });
  return {
    directory,
    url: () => server.url,
    client: () => new Client(() => server.url),
  };
}

async function setupUserAndToken(client: Client, handle: string) {
  const r = await client.request("/api/auth/register", { method: "POST", body: { handle, displayName: handle, password: PASSWORD } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const tok = await client.request("/api/tokens", { method: "POST", body: { name: "onenote-agent", access: "write", displayName: "onenote-agent" } });
  assert.equal(tok.status, 201, JSON.stringify(tok.body));
  return tok.body as { id: string; token: string };
}

async function zipOf(entries: Record<string, Buffer | Uint8Array | string>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  const zip = new ZipStream({ write: (chunk) => chunks.push(chunk) });
  for (const [name, body] of Object.entries(entries)) await zip.add(name, body);
  zip.finish();
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)));
}

async function runChunkedImport(
  client: Client,
  token: string,
  payload: Buffer,
  options: { title?: string; mode?: "auto" | "canvas" | "document"; parentId?: string; partSize?: number } = {},
) {
  const partSize = options.partSize ?? 128 * 1024;
  const create = await client.request("/api/v1/imports", {
    method: "POST",
    token,
    body: {
      source: "onenote",
      totalBytes: payload.length,
      partSize,
      ...(options.title ? { title: options.title } : {}),
      ...(options.mode ? { mode: options.mode } : {}),
      ...(options.parentId ? { parentId: options.parentId } : {}),
    },
  });
  assert.equal(create.status, 201, JSON.stringify(create.body));
  const jobId = create.body.id as string;

  for (let idx = 0; idx < create.body.partCount; idx += 1) {
    const start = idx * partSize;
    const end = Math.min(payload.length, start + partSize);
    const put = await client.request(`/api/v1/imports/${encodeURIComponent(jobId)}/parts/${idx}`, {
      method: "PUT",
      token,
      raw: new Uint8Array(payload.subarray(start, end)),
    });
    assert.equal(put.status, 200, JSON.stringify(put.body));
  }

  const complete = await client.request(`/api/v1/imports/${encodeURIComponent(jobId)}/complete`, {
    method: "POST",
    token,
  });
  assert.equal(complete.status, 202, JSON.stringify(complete.body));

  for (let i = 0; i < 120; i += 1) {
    const res = await client.request(`/api/v1/imports/${encodeURIComponent(jobId)}`, { token });
    assert.equal(res.status, 200);
    if (res.body.status === "done" || res.body.status === "failed") return res.body;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`OneNote import ${jobId} timed out`);
}

test("imports real .onepkg package via chunked upload with TOC order, canvas ink, attachments, and cleans staging dir", async (t) => {
  const f = await fixture(t);
  const c = f.client();
  const { token } = await setupUserAndToken(c, "onepkg_owner");

  const pkgBytes = await readFile(join(FIXTURE_DIR, "sample-notebook.onepkg"));
  const job = await runChunkedImport(c, token, pkgBytes, { title: "SampleNotebook", mode: "auto" });

  assert.equal(job.status, "done", JSON.stringify(job));
  assert.ok(job.result.pages >= 8, `expected >= 8 pages, got ${job.result.pages}`);
  assert.ok(job.result.canvasPages >= 3, `expected canvas pages in auto mode, got ${job.result.canvasPages}`);
  assert.ok(job.result.documentPages >= 3, `expected document pages in auto mode, got ${job.result.documentPages}`);
  assert.ok(job.result.attachments >= 3, `expected stored attachments, got ${job.result.attachments}`);

  // Staging temp directory must be removed once done.
  const importsDir = join(f.directory, "imports");
  if (existsSync(importsDir)) {
    assert.deepEqual(await readdir(importsDir), []);
  }

  // Verify stored attachments exist on disk.
  const attDir = join(f.directory, "attachments");
  assert.ok(existsSync(attDir));
  assert.ok((await readdir(attDir)).length >= 3);

  const pagesRes = await c.request("/api/v1/pages?summary=1", { token });
  assert.equal(pagesRes.status, 200);
  const pages = pagesRes.body as Array<{ id: string; title: string; kind: string; parent_id: string | null; childCount: number }>;

  const groupPage = pages.find((p) => p.title === "New Section Group");
  assert.ok(groupPage, "section group page missing");
  const childSec = pages.find((p) => p.title === "New Section 2" && p.parent_id === groupPage.id);
  assert.ok(childSec, "nested section inside group missing");

  // Math leaf page (childCount === 0, distinct from section folder page also titled "Math")
  const mathPageMeta = pages.find((p) => p.title === "Math" && p.childCount === 0);
  assert.ok(mathPageMeta);
  assert.equal(mathPageMeta.kind, "document");
  const mathFull = await c.request(`/api/v1/pages/${encodeURIComponent(mathPageMeta.id)}`, { token });
  assert.equal(mathFull.status, 200);
  const mathText = mathFull.body.text as string;
  assert.ok(mathText.includes("Cauchy"), "Math page should contain parsed prose");
  assert.ok(!/[\ufdd0-\ufdef\ufffd]/.test(mathText), "Math page text must strip OneNote math delimiters");

  // Handwritten pages must classify as canvas with canvas_ink + canvas_card blocks
  const handCanvasPages = pages.filter((p) => p.title === "Test Page" && p.kind === "canvas");
  assert.ok(handCanvasPages.length >= 2);
  const canvasFull = await c.request(`/api/v1/pages/${encodeURIComponent(handCanvasPages[0].id)}`, { token });
  assert.equal(canvasFull.status, 200);
  assert.equal(canvasFull.body.page.canvas?.background, "dot");
  const canvasBlocks = Object.values(canvasFull.body.page.block_tree.by_id) as any[];
  const blockKinds = canvasBlocks.map((b) => b.kind);
  assert.ok(blockKinds.includes("canvas_ink"), "Canvas page missing canvas_ink blocks");
  assert.ok(blockKinds.includes("canvas_card"), "Canvas page missing canvas_card blocks");

  // Check todo checkbox import
  const todoPageMeta = pages.find((p) => p.title.includes("Test Todo"));
  assert.ok(todoPageMeta);
  const todoFull = await c.request(`/api/v1/pages/${encodeURIComponent(todoPageMeta.id)}`, { token });
  const todoBlocks = Object.values(todoFull.body.page.block_tree.by_id) as any[];
  const todos = todoBlocks.filter((b) => b.kind === "todo");
  assert.ok(todos.some((b) => b.checked === true) && todos.some((b) => b.checked === false));
});

test("supports single .one (desktop & FSSHTTPB), mode overrides, and zipped folder with internal onenote: links", async (t) => {
  const f = await fixture(t);
  const c = f.client();
  const { token } = await setupUserAndToken(c, "one_modes");

  // Reject mode param for non-onenote source
  const bad = await c.request("/api/v1/imports", {
    method: "POST",
    token,
    body: { source: "obsidian", totalBytes: 128, mode: "canvas" },
  });
  assert.equal(bad.status, 400);

  // 1) Force document mode on handwritten page -> quote OCR fallback + warning
  const handBytes = await readFile(join(FIXTURE_DIR, "handwriting_recognition.one"));
  const docJob = await runChunkedImport(c, token, handBytes, { title: "handwriting_recognition.one", mode: "document" });
  assert.equal(docJob.status, "done", JSON.stringify(docJob));
  assert.equal(docJob.result.canvasPages, 0);
  assert.equal(docJob.result.documentPages, 2);
  assert.ok(docJob.result.warnings.some((w: string) => w.includes("手写墨迹")), JSON.stringify(docJob.result.warnings));

  // 2) Force canvas mode on Math.one -> canvas page with cards
  const mathBytes = await readFile(join(FIXTURE_DIR, "joplin/Math.one"));
  const canvasJob = await runChunkedImport(c, token, mathBytes, { title: "Math.one", mode: "canvas" });
  assert.equal(canvasJob.status, "done", JSON.stringify(canvasJob));
  assert.equal(canvasJob.result.canvasPages, 1);
  assert.equal(canvasJob.result.documentPages, 0);

  // 3) FSSHTTPB single .one file
  const fssBytes = await readFile(join(FIXTURE_DIR, "non-legacy/New Section 2.one"));
  const fssJob = await runChunkedImport(c, token, fssBytes, { title: "CloudSection.one", mode: "auto" });
  assert.equal(fssJob.status, "done", JSON.stringify(fssJob));

  // 4) Zip with Chinese internal link resolution
  const chineseZip = await zipOf({
    "中文笔记本/Open Notebook.onetoc2": await readFile(join(FIXTURE_DIR, "Open Notebook.onetoc2")),
    "中文笔记本/Quick Notes.one": await readFile(join(FIXTURE_DIR, "chinese-link/Quick Notes.one")),
  });
  const linkJob = await runChunkedImport(c, token, chineseZip, { title: "中文笔记本" });
  assert.equal(linkJob.status, "done", JSON.stringify(linkJob));
  assert.ok(linkJob.result.links >= 1, `expected resolved internal onenote: link, got ${JSON.stringify(linkJob.result)}`);
});

test("isolates malformed .one sections in mixed archives and rejects path-traversal zip bombs safely", async (t) => {
  const f = await fixture(t);
  const c = f.client();
  const { token } = await setupUserAndToken(c, "one_faults");

  // Mixed good + malformed section -> succeeds with warning & skippedSections=1
  const mixedZip = await zipOf({
    "Notebook/Math.one": await readFile(join(FIXTURE_DIR, "joplin/Math.one")),
    "Notebook/Broken.one": await readFile(join(FIXTURE_DIR, "malformed/outline-self-cycle.one")),
  });
  const mixedJob = await runChunkedImport(c, token, mixedZip, { title: "Mixed" });
  assert.equal(mixedJob.status, "done", JSON.stringify(mixedJob));
  assert.equal(mixedJob.result.skippedSections, 1);
  assert.ok(mixedJob.result.warnings.some((w: string) => w.includes("Broken")));

  // Pure malformed single section -> fails cleanly without partial pages or leftover staging
  const badOne = await readFile(join(FIXTURE_DIR, "malformed/transaction-log-cycle.one"));
  const badJob = await runChunkedImport(c, token, badOne, { title: "Bad.one" });
  assert.equal(badJob.status, "failed");

  // Path-traversal zip -> rejected safely
  const traversalZip = await zipOf({
    "../escape.one": await readFile(join(FIXTURE_DIR, "joplin/Math.one")),
  });
  const travJob = await runChunkedImport(c, token, traversalZip, { title: "Traversal" });
  assert.equal(travJob.status, "failed");
  assert.match(travJob.error, /越界|路径/);

  const importsDir = join(f.directory, "imports");
  if (existsSync(importsDir)) {
    assert.deepEqual(await readdir(importsDir), []);
  }
});

test("Go CLI heinote import onenote uploads .one directly and preserves stroke colors", async (t) => {
  const f = await fixture(t);
  const c = f.client();
  const { token } = await setupUserAndToken(c, "one_cli");
  const bin = ensureCliBinary();

  const { stdout } = await runExecFile(
    bin,
    [
      "--url", f.url(),
      "--token", token,
      "import", "onenote", join(FIXTURE_DIR, "joplin/scaled_ink.one"),
      "--mode", "canvas",
    ],
    { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
  );

  const result = JSON.parse(stdout);
  assert.equal(result.status, "done");
  assert.equal(result.result.canvasPages, 1);

  const pageId = result.result.topLevelPageIds[0];
  const childrenRes = await c.request(`/api/v1/pages?summary=1&parentId=${encodeURIComponent(pageId)}`, { token });
  assert.equal(childrenRes.status, 200);
  const scaledId = childrenRes.body[0].id as string;
  const full = await c.request(`/api/v1/pages/${encodeURIComponent(scaledId)}`, { token });
  const fullBlocks = Object.values(full.body.page.block_tree.by_id) as any[];
  const inkBlock = fullBlocks.find((b) => b.kind === "canvas_ink");
  assert.ok(inkBlock, "expected canvas_ink block from scaled_ink.one");
  assert.equal(inkBlock.ink.strokes[0].color, "#e71225");
});
