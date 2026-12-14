import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startServer } from "../server/index.ts";
import { readDotPath, resolveConnectionUrl } from "../server/app-connections.ts";

async function startUpstream(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void) {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => handler(req, res, Buffer.concat(chunks).toString("utf8")));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function createAccountAndToken(baseUrl: string, handle: string) {
  const reg = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ handle, displayName: handle, password: "App-connections-test-2026!" }),
  });
  assert.equal(reg.status, 201);
  const cookie = reg.headers.get("set-cookie")?.split(";")[0] ?? "";
  assert.ok(cookie);

  // Enable private-net outbound for local loopback upstream testing (first user is site admin).
  const setting = await fetch(`${baseUrl}/api/admin/settings`, {
    method: "PATCH",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ webhookAllowPrivateNet: true }),
  });
  assert.equal(setting.status, 200);

  const tok = await fetch(`${baseUrl}/api/tokens`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ name: "app-conn-agent", access: "write" }),
  });
  assert.equal(tok.status, 201);
  const { token } = (await tok.json()) as { token: string };
  return { cookie, token };
}

async function apiJson(baseUrl: string, token: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() };
}

test("resolveConnectionUrl and readDotPath enforce strict path prefix and safe traversal", () => {
  assert.equal(resolveConnectionUrl("https://api.example.com/v1/", "users/me?x=1"), "https://api.example.com/v1/users/me?x=1");
  assert.equal(resolveConnectionUrl("https://api.example.com/v1", "/users"), "https://api.example.com/v1/users");
  assert.equal(resolveConnectionUrl("https://api.example.com/v1/items", "?page=2"), "https://api.example.com/v1/items?page=2");
  assert.throws(() => resolveConnectionUrl("https://api.example.com/v1/", "../admin"), /基址范围/);
  assert.throws(() => resolveConnectionUrl("https://api.example.com/v1/", "https://evil.com/x"), /相对路径/);
  assert.throws(() => resolveConnectionUrl("https://api.example.com/v1/", "//evil.com/x"), /相对路径/);

  const obj = { data: { items: [{ author: { name: "Alice" } }] } };
  assert.equal(readDotPath(obj, "data.items.0.author.name"), "Alice");
  assert.equal(readDotPath(obj, "__proto__.polluted"), undefined);
  assert.equal(readDotPath(obj, "constructor.name"), undefined);
});

test("app connections proxy secrets, cache GET, block redirects/disallowed methods, enforce public rules, and run declarative DB sync", async () => {
  let upstreamHits = 0;
  let upstreamItems = [
    { id: "mr-1", title: "Fix login", author: { name: "Alice" }, ci: "success", conflict: false },
    { id: "mr-2", title: "Add chart", author: { name: "Bob" }, ci: "failed", conflict: true },
  ];
  const upstream = await startUpstream((req, res, body) => {
    upstreamHits += 1;
    if (req.url?.startsWith("/api/redirect")) {
      res.writeHead(302, { location: "http://127.0.0.1:9999/secret" });
      res.end();
      return;
    }
    if (req.url?.startsWith("/api/echo")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        method: req.method,
        auth: req.headers["x-api-key"] ?? null,
        clientHdr: req.headers["x-client"] ?? null,
        body: body ? JSON.parse(body) : null,
        hits: upstreamHits,
      }));
      return;
    }
    if (req.url?.startsWith("/api/mrs")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { items: upstreamItems } }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  const dataDir = mkdtempSync(join(tmpdir(), "notes-app-conn-"));
  const server = await startServer({ dataDir, host: "127.0.0.1", port: 0 });
  try {
    const { cookie, token } = await createAccountAndToken(server.url, "connowner");

    // Create target database & app page.
    const dbRes = await apiJson(server.url, token, "POST", "/api/v1/databases", {
      requestId: "conn-db-1",
      title: "同步 MR 表",
      database: {
        title_name: "标题",
        properties: [
          { id: "ext_id", name: "外部ID", type: "text" },
          { id: "author", name: "作者", type: "text" },
          { id: "ci", name: "流水线", type: "select", options: ["success", "failed", "running"] },
          { id: "conflict", name: "冲突", type: "checkbox" },
        ],
      },
    });
    assert.equal(dbRes.status, 201);
    const dbId = dbRes.body.id as string;

    const appRes = await apiJson(server.url, token, "POST", "/api/v1/pages", { kind: "app", title: "微服务看板" });
    assert.equal(appRes.status, 201);
    const appId = appRes.body.id as string;
    const patchRes = await apiJson(server.url, token, "PATCH", `/api/v1/pages/${appId}`, {
      baseRevision: appRes.body.revision,
      app: {
        draft: "<!doctype html><html><body><h1>Live</h1></body></html>",
        databases: [{ id: dbId, read: true, write: false }],
      },
    });
    assert.equal(patchRes.status, 200);
    const enableRes = await apiJson(server.url, token, "POST", `/api/v1/pages/${appId}/enable`, {
      requestId: "conn-enable-1",
      baseRevision: patchRes.body.revision,
    });
    assert.equal(enableRes.status, 200);

    // 1. Create private connection with secret header & cache.
    const putPrivate = await apiJson(server.url, token, "PUT", `/api/v1/pages/${appId}/connections/upstream`, {
      baseUrl: `${upstream.url}/api/`,
      methods: ["GET", "POST"],
      headers: { "X-Api-Key": "super-secret-token" },
      allowPublic: false,
      cacheSeconds: 60,
    });
    assert.equal(putPrivate.status, 201);
    assert.deepEqual(putPrivate.body.connection.headerKeys, ["X-Api-Key"]);
    assert.equal(JSON.stringify(putPrivate.body).includes("super-secret-token"), false);

    // Updating without headers preserves secret header.
    const updPrivate = await apiJson(server.url, token, "PUT", `/api/v1/pages/${appId}/connections/upstream`, {
      baseUrl: `${upstream.url}/api/`,
      methods: ["GET", "POST"],
      cacheSeconds: 60,
    });
    assert.equal(updPrivate.status, 200);
    assert.deepEqual(updPrivate.body.connection.headerKeys, ["X-Api-Key"]);

    // 2. Fetch GET injects secret (overriding untrusted client header) and caches second call.
    const f1 = await apiJson(server.url, token, "POST", `/api/v1/pages/${appId}/connections/upstream/fetch`, {
      path: "echo",
      method: "GET",
      headers: { "X-Api-Key": "spoofed", "X-Client": "hello" },
    });
    assert.equal(f1.status, 200);
    assert.equal(f1.body.ok, true);
    assert.equal(f1.body.cached, false);
    assert.equal(f1.body.json.auth, "super-secret-token");
    assert.equal(f1.body.json.clientHdr, "hello");

    const f2 = await apiJson(server.url, token, "POST", `/api/v1/pages/${appId}/connections/upstream/fetch`, {
      path: "echo",
      method: "GET",
    });
    assert.equal(f2.status, 200);
    assert.equal(f2.body.cached, true);
    assert.equal(f2.body.json.hits, f1.body.json.hits);

    // POST sends JSON body and is not cached; DELETE is rejected as disallowed method.
    const fPost = await apiJson(server.url, token, "POST", `/api/v1/pages/${appId}/connections/upstream/fetch`, {
      path: "echo",
      method: "POST",
      body: { ping: 42 },
    });
    assert.equal(fPost.status, 200);
    assert.equal(fPost.body.json.method, "POST");
    assert.deepEqual(fPost.body.json.body, { ping: 42 });

    const fDel = await apiJson(server.url, token, "POST", `/api/v1/pages/${appId}/connections/upstream/fetch`, {
      path: "echo",
      method: "DELETE",
    });
    assert.equal(fDel.status, 403);

    // Path escape and redirects are blocked.
    const fEsc = await apiJson(server.url, token, "POST", `/api/v1/pages/${appId}/connections/upstream/fetch`, {
      path: "../outside",
    });
    assert.equal(fEsc.status, 400);

    const fRedir = await apiJson(server.url, token, "POST", `/api/v1/pages/${appId}/connections/upstream/fetch`, {
      path: "redirect",
    });
    assert.equal(fRedir.status, 502);

    // 3. Public share cannot access allowPublic=false connection, but can access allowPublic=true connection.
    const shareRes = await fetch(`${server.url}/api/shares`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ pageId: appId }),
    });
    assert.equal(shareRes.status, 201);
    const shareToken = ((await shareRes.json()) as { token: string }).token;

    const pubHandshake1 = await fetch(`${server.url}/api/public/${shareToken}/apps/${appId}`);
    assert.equal(pubHandshake1.status, 200);
    const hs1 = (await pubHandshake1.json()) as { connections: unknown[] };
    assert.deepEqual(hs1.connections, []);

    const pubBlocked = await fetch(`${server.url}/api/public/${shareToken}/apps/${appId}/fetch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connection: "upstream", path: "echo" }),
    });
    assert.equal(pubBlocked.status, 403);

    // Enable allowPublic on a second read-only connection.
    const putPub = await apiJson(server.url, token, "PUT", `/api/v1/pages/${appId}/connections/pubapi`, {
      baseUrl: `${upstream.url}/api/`,
      methods: ["GET"],
      headers: { "X-Api-Key": "pub-server-secret" },
      allowPublic: true,
      cacheSeconds: 60,
    });
    assert.equal(putPub.status, 201);

    const pubOk = await fetch(`${server.url}/api/public/${shareToken}/apps/${appId}/fetch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connection: "pubapi", path: "echo" }),
    });
    assert.equal(pubOk.status, 200);
    const pubJson = (await pubOk.json()) as { ok: boolean; json: { auth: string } };
    assert.equal(pubJson.ok, true);
    assert.equal(pubJson.json.auth, "pub-server-secret");

    // 4. Declarative scheduled sync job creates, updates, and prunes DB rows incrementally.
    const createJob = await apiJson(server.url, token, "POST", `/api/v1/pages/${appId}/sync-jobs`, {
      name: "拉取 MR",
      connectionName: "upstream",
      path: "mrs",
      method: "GET",
      databaseId: dbId,
      intervalMinutes: 5,
      mapping: {
        itemsPath: "data.items",
        keyPath: "id",
        keyProp: "ext_id",
        titlePath: "title",
        fields: {
          author: "author.name",
          ci: "ci",
          conflict: "conflict",
        },
        pruneMissing: true,
      },
    });
    assert.equal(createJob.status, 201);
    const jobId = createJob.body.job.id as string;

    const run1 = await apiJson(server.url, token, "POST", `/api/v1/pages/${appId}/sync-jobs/${jobId}/run`);
    assert.equal(run1.status, 200);
    assert.equal(run1.body.status, "ok");
    assert.match(run1.body.summary, /新增 2/);

    const q1 = await apiJson(server.url, token, "POST", `/api/v1/databases/${dbId}/query`, { limit: 50 });
    assert.equal(q1.body.total, 2);
    const bobRow = q1.body.rows.find((r: { values: { ext_id: string } }) => r.values.ext_id === "mr-2");
    assert.equal(bobRow.title, "Add chart");
    assert.equal(bobRow.values.author, "Bob");
    assert.equal(bobRow.values.ci, "failed");
    assert.equal(bobRow.values.conflict, "true");

    // Mutate upstream: update mr-2, drop mr-1, add mr-3 -> sync updates 1, prunes 1, creates 1.
    upstreamItems = [
      { id: "mr-2", title: "Add chart (fixed)", author: { name: "Bob" }, ci: "success", conflict: false },
      { id: "mr-3", title: "New API", author: { name: "Cara" }, ci: "running", conflict: false },
    ];
    const run2 = await apiJson(server.url, token, "POST", `/api/v1/pages/${appId}/sync-jobs/${jobId}/run`);
    assert.equal(run2.status, 200);
    assert.equal(run2.body.status, "ok");
    assert.match(run2.body.summary, /新增 1 · 更新 1 · 关闭 1/);

    const q2 = await apiJson(server.url, token, "POST", `/api/v1/databases/${dbId}/query`, { limit: 50 });
    assert.equal(q2.body.total, 2);
    const titles = q2.body.rows.map((r: { title: string }) => r.title).sort();
    assert.deepEqual(titles, ["Add chart (fixed)", "New API"]);

    // 3rd run with unchanged upstream reports 无变更.
    const run3 = await apiJson(server.url, token, "POST", `/api/v1/pages/${appId}/sync-jobs/${jobId}/run`);
    assert.equal(run3.status, 200);
    assert.match(run3.body.summary, /无变更/);
  } finally {
    await server.close();
    await upstream.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
