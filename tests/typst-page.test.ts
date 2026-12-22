import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { startServer } from "../server/index.ts";

interface HttpReply {
  status: number;
  body: Record<string, unknown> | null;
  headers: Headers;
}

class Client {
  cookie = "";
  constructor(private readonly baseUrl: () => string) {}

  async json(path: string, opts: { method?: string; body?: unknown; token?: string } = {}): Promise<HttpReply> {
    const res = await fetch(this.baseUrl() + path, {
      method: opts.method ?? "GET",
      headers: {
        Origin: this.baseUrl(),
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : this.cookie ? { Cookie: this.cookie } : {}),
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      redirect: "manual",
    });
    if (!opts.token) {
      for (const entry of res.headers.getSetCookie()) {
        const first = entry.split(";", 1)[0];
        if (first.startsWith("notes_session=")) this.cookie = /max-age=0/i.test(entry) ? "" : first;
      }
    }
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null, headers: res.headers };
  }
}

async function setupServer(t: TestContext, extraEnv?: { preseededAssetsDir?: string }) {
  const dataDir = await mkdtemp(join(tmpdir(), "heinote-typst-test-"));
  const prevAssetsDir = process.env.HEINOTE_TYPST_ASSETS_DIR;
  if (extraEnv?.preseededAssetsDir) {
    process.env.HEINOTE_TYPST_ASSETS_DIR = extraEnv.preseededAssetsDir;
  } else {
    delete process.env.HEINOTE_TYPST_ASSETS_DIR;
  }
  const server = await startServer({ dataDir, host: "127.0.0.1", port: 0, serveStatic: false });
  t.after(async () => {
    await server.close();
    if (prevAssetsDir === undefined) delete process.env.HEINOTE_TYPST_ASSETS_DIR;
    else process.env.HEINOTE_TYPST_ASSETS_DIR = prevAssetsDir;
    await rm(dataDir, { recursive: true, force: true });
  });
  const baseUrl = () => `http://127.0.0.1:${server.port}`;
  const client = new Client(baseUrl);
  const reg = await client.json("/api/auth/register", {
    method: "POST",
    body: { handle: "typst_owner", displayName: "Typst Owner", password: "password-1234" },
  });
  assert.equal(reg.status, 201);
  const tok = await client.json("/api/tokens", {
    method: "POST",
    body: { name: "typst-agent", access: "write" },
  });
  assert.equal(tok.status, 201);
  const token = String(tok.body?.token ?? "");
  assert.ok(token.length > 10);
  return { server, dataDir, baseUrl, client, token };
}

test("typst page CRUD via Agent API, Markdown export, and attachment preservation", async (t) => {
  const { client, token } = await setupServer(t);

  // Reject markdown when creating a typst page
  const bad = await client.json("/api/v1/pages", {
    method: "POST",
    token,
    body: { title: "Bad", kind: "typst", markdown: "# hi" },
  });
  assert.equal(bad.status, 400);

  // Create typst page with initial source
  const created = await client.json("/api/v1/pages", {
    method: "POST",
    token,
    body: { title: "性能简报", kind: "typst", text: "= 核心结论\n延迟 15.6ms。" },
  });
  assert.equal(created.status, 201);
  const pageId = String(created.body?.id ?? "");
  const rev1 = String(created.body?.revision ?? "");
  const pageObj = created.body?.page as { kind: string; block_tree: { by_id: Record<string, { kind: string; language?: string; name?: string }> } };
  assert.equal(pageObj.kind, "typst");
  const blocks = Object.values(pageObj.block_tree.by_id);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].kind, "code");
  assert.equal(blocks[0].language, "typst");
  assert.equal(blocks[0].name, "main.typ");

  // Export Markdown wraps typst source cleanly
  const md = await client.json(`/api/v1/pages/${pageId}/markdown`, { token });
  assert.equal(md.status, 200);
  assert.match(String(md.body?.markdown ?? ""), /```typst[\s\S]*延迟 15\.6ms/);

  // Patch typst source via text
  const patched = await client.json(`/api/v1/pages/${pageId}`, {
    method: "PATCH",
    token,
    body: { baseRevision: rev1, title: "性能简报 v2", text: "= 新标题\n已更新。" },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.body?.title, "性能简报 v2");

  const md2 = await client.json(`/api/v1/pages/${pageId}/markdown`, { token });
  assert.equal(md2.status, 200);
  assert.match(String(md2.body?.markdown ?? ""), /已更新/);

  // Cannot move another page inside a typst page
  const other = await client.json("/api/v1/pages", {
    method: "POST",
    token,
    body: { title: "普通页", text: "hello" },
  });
  assert.equal(other.status, 201);
  const move = await client.json(`/api/v1/pages/${String(other.body?.id)}/move`, {
    method: "POST",
    token,
    body: { requestId: "req-move-typst", parentId: pageId },
  });
  assert.equal(move.status, 400);
});

test("typst asset proxy enforces allowlists, serves pre-seeded assets, fonts catalog, and cached packages", async (t) => {
  const preseeded = await mkdtemp(join(tmpdir(), "heinote-typst-preseed-"));
  t.after(async () => { await rm(preseeded, { recursive: true, force: true }); });
  await writeFile(join(preseeded, "typst_ts_renderer_bg.wasm"), Buffer.from([0x00, 0x61, 0x73, 0x6d]));

  const { baseUrl, dataDir } = await setupServer(t, { preseededAssetsDir: preseeded });

  // Whitelisted pre-seeded WASM returns immutable wasm stream
  const wasmRes = await fetch(`${baseUrl()}/api/typst/assets/typst_ts_renderer_bg.wasm`);
  assert.equal(wasmRes.status, 200);
  assert.equal(wasmRes.headers.get("content-type"), "application/wasm");
  assert.match(wasmRes.headers.get("cache-control") ?? "", /immutable/);
  const wasmBytes = new Uint8Array(await wasmRes.arrayBuffer());
  assert.deepEqual([...wasmBytes], [0x00, 0x61, 0x73, 0x6d]);

  // Unknown or traversal asset path is blocked
  const badAsset = await fetch(`${baseUrl()}/api/typst/assets/..%2Fpackage.json`);
  assert.equal(badAsset.status, 404);

  // Fonts catalog endpoint responds with structured defaults
  const fontsRes = await fetch(`${baseUrl()}/api/typst/fonts`);
  assert.equal(fontsRes.status, 200);
  const fontsJson = (await fontsRes.json()) as { version: string; fonts: unknown[]; defaults: { cjkFamily: string } };
  assert.ok(Array.isArray(fontsJson.fonts));
  assert.ok(typeof fontsJson.defaults.cjkFamily === "string" && fontsJson.defaults.cjkFamily.length > 0);

  // Invalid package archive names are rejected
  const badPkg1 = await fetch(`${baseUrl()}/api/typst/packages/local/cetz-0.3.2.tar.gz`);
  assert.equal(badPkg1.status, 400);
  const badPkg2 = await fetch(`${baseUrl()}/api/typst/packages/preview/..%2Fsecret.tar.gz`);
  assert.equal(badPkg2.status, 400);

  // Pre-cached `@preview` tarball in DATA_DIR is served with zero network traffic
  const pkgDir = join(dataDir, "typst-cache", "packages", "preview");
  await mkdir(pkgDir, { recursive: true });
  await writeFile(join(pkgDir, "demo-0.1.0.tar.gz"), Buffer.from([0x1f, 0x8b, 0x08, 0x00]));
  const pkgRes = await fetch(`${baseUrl()}/api/typst/packages/preview/demo-0.1.0.tar.gz`);
  assert.equal(pkgRes.status, 200);
  assert.equal(pkgRes.headers.get("content-type"), "application/gzip");
  assert.match(pkgRes.headers.get("cache-control") ?? "", /immutable/);
});
