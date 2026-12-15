import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { startServer } from "../server/index.ts";
import { readZip } from "../server/import-zip.ts";
import { BoundedRateLimiter, readBufferWithLimit, readTextWithLimit } from "../server/rate-limit.ts";
import { PresenceHub } from "../server/collaboration-socket.ts";
import { appDocument } from "../src/core/artifact.ts";

function buildSingleDeflateZip(name: string, compressed: Buffer, declaredSize: number): Buffer {
  const nameBuf = Buffer.from(name, "utf8");
  const local = Buffer.alloc(30 + nameBuf.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8); // deflate
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(declaredSize >>> 0, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(local, 30);

  const cdOffset = local.length + compressed.length;
  const cd = Buffer.alloc(46 + nameBuf.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(8, 10); // deflate
  cd.writeUInt32LE(compressed.length, 20);
  cd.writeUInt32LE(declaredSize >>> 0, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt32LE(0, 42);
  nameBuf.copy(cd, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([local, compressed, cd, eocd]);
}

async function createTestServer(t: test.TestContext, opts: Parameters<typeof startServer>[0] = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "heinote-sec-"));
  const server = await startServer({ dataDir, port: 0, serveStatic: false, ...opts });
  t.after(async () => {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return server;
}

test("BoundedRateLimiter evicts old entries and enforces maxEntries ceiling", () => {
  const limiter = new BoundedRateLimiter({ windowMs: 60_000, max: 2, maxEntries: 64 });
  const t0 = 1_000_000;
  for (let i = 0; i < 200; i += 1) {
    assert.equal(limiter.hit(`ip-${i}`, t0 + i), true);
  }
  assert.ok(limiter.size <= 64, `size ${limiter.size} should stay <= 64`);
  assert.equal(limiter.hit("ip-199", t0 + 201), true);
  assert.equal(limiter.hit("ip-199", t0 + 202), false);
});

test("BoundedRateLimiter delete, deleteWhere, and release handle active counts and IPv6 keys", () => {
  const limiter = new BoundedRateLimiter({ windowMs: 60_000, max: 3 });
  const t0 = 2_000_000;
  limiter.record("::1:alice", t0);
  limiter.record("::1:alice", t0 + 10);
  limiter.record("127.0.0.1:alice", t0 + 20);
  limiter.record("127.0.0.1:bob", t0 + 30);
  limiter.record("::1:alice_old", t0 - 120_000);

  const removed = limiter.deleteWhere((key) => key.endsWith(":alice"), t0 + 50);
  assert.deepEqual(removed, [
    { key: "::1:alice", count: 2 },
    { key: "127.0.0.1:alice", count: 1 },
  ]);
  assert.equal(limiter.count("::1:alice", t0 + 50), 0);
  assert.equal(limiter.count("127.0.0.1:bob", t0 + 50), 1);

  const ipLimiter = new BoundedRateLimiter({ windowMs: 60_000, max: 3 });
  ipLimiter.record("::1", t0);
  ipLimiter.record("::1", t0 + 10);
  ipLimiter.record("::1", t0 + 20);
  assert.equal(ipLimiter.allowed("::1", t0 + 30), false);
  assert.equal(ipLimiter.release("::1", 2, t0 + 30), 2);
  assert.equal(ipLimiter.count("::1", t0 + 30), 1);
  assert.equal(ipLimiter.allowed("::1", t0 + 30), true);
  assert.equal(ipLimiter.release("::1", 5, t0 + 30), 1);
  assert.equal(ipLimiter.count("::1", t0 + 30), 0);
  assert.equal(ipLimiter.delete("missing"), false);
});

test("readTextWithLimit and readBufferWithLimit abort oversized streaming responses", async () => {
  let chunksProduced = 0;
  const makeStream = () => new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksProduced += 1;
      controller.enqueue(new Uint8Array(1024).fill(65));
      if (chunksProduced > 100) controller.close();
    },
  });

  const textRes = new Response(makeStream());
  const text = await readTextWithLimit(textRes, 2500);
  assert.equal(text.length, 2500);
  assert.ok(chunksProduced <= 5, `stream should cancel promptly, produced ${chunksProduced}`);

  chunksProduced = 0;
  const binRes = new Response(makeStream());
  await assert.rejects(() => readBufferWithLimit(binRes, 2500), /上限/);
  assert.ok(chunksProduced <= 5, `binary stream should cancel promptly, produced ${chunksProduced}`);
});

test("appDocument ignores commented or scripted <head> tags when injecting CSP", () => {
  const crafted = "<!--<head>--><script>const s = '<head>';</script><html><head><title>x</title></head><body>ok</body></html>";
  const out = appDocument(crafted, "dark");
  const commentEnd = out.indexOf("-->");
  const cspIdx = out.indexOf("Content-Security-Policy");
  assert.ok(cspIdx > commentEnd, "CSP meta must not be injected inside leading HTML comment");
  const realHeadIdx = out.indexOf("<head><meta http-equiv=\"Content-Security-Policy\"");
  assert.ok(realHeadIdx > out.indexOf("</script>"), "CSP meta must be inside real <head> after <script>");
  assert.ok(out.includes('<html data-theme="dark">'), "data-theme must be attached to real <html>");
});

test("import-zip blocks zip bomb deflate expansion via maxOutputLength", () => {
  // 260 MiB of zeros compresses to ~260 KiB, well above the 256 MiB single-entry cap,
  // while lying in the central directory that declaredSize is 10 bytes.
  const bomb = Buffer.alloc(260 * 1024 * 1024, 0);
  const compressed = deflateRawSync(bomb, { level: 1 });
  const zip = buildSingleDeflateZip("bomb.txt", compressed, 10);
  const entries = readZip(zip);
  assert.equal(entries.length, 1);
  assert.throws(() => entries[0]!.bytes(), /超出安全上限/);
});

test("PresenceHub enforces payload size limit and per-user client cap", () => {
  const hub = new PresenceHub();
  assert.throws(() => hub.set("s1", "u1", "c1", { blob: "x".repeat(5000) }), /过大/);
  for (let i = 0; i < 15; i += 1) {
    hub.set("s1", "u1", `client-${i}`, { cursor: i });
  }
  // Should not throw and should cap internal entries cleanly.
  hub.set("s1", "u1", "client-0", null);
});

test("Pre-auth import routes reject unauthenticated callers before buffering raw bodies", async (t) => {
  const server = await createTestServer(t);
  const res1 = await fetch(`${server.url}/api/account/import/obsidian`, {
    method: "POST",
    headers: { "Content-Type": "application/zip" },
    body: Buffer.alloc(1024, 1),
  });
  assert.equal(res1.status, 401);

  const res2 = await fetch(`${server.url}/api/v1/imports/fake-id/parts/0`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: Buffer.alloc(1024, 1),
  });
  assert.equal(res2.status, 401);
});

test("TRUST_PROXY isolates IP rate limits per forwarded client and blocks registration handle rotation", async (t) => {
  const server = await createTestServer(t, {
    trustProxy: "loopback",
    publicUrl: "https://notes.example.test",
  });

  // Verify security headers & hidden lanOrigins for unauthenticated session probe.
  const sessionRes = await fetch(`${server.url}/api/session`);
  assert.equal(sessionRes.status, 200);
  assert.match(sessionRes.headers.get("strict-transport-security") ?? "", /max-age=31536000/);
  assert.equal(sessionRes.headers.get("permissions-policy"), "camera=(), geolocation=()");
  const sessionJson = await sessionRes.json() as { lanOrigins: string[] };
  assert.deepEqual(sessionJson.lanOrigins, []);

  // Spam 15 different handles from IP A -> 16th is rate limited.
  for (let i = 0; i < 15; i += 1) {
    const res = await fetch(`${server.url}/api/auth/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://notes.example.test",
        "X-Forwarded-For": "203.0.113.10",
      },
      body: JSON.stringify({ handle: `spammer_${i}`, displayName: "Spam", password: "password12345" }),
    });
    assert.equal(res.status, 201, `register #${i} should succeed`);
  }
  const blocked = await fetch(`${server.url}/api/auth/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://notes.example.test",
      "X-Forwarded-For": "203.0.113.10",
    },
    body: JSON.stringify({ handle: "spammer_16", displayName: "Spam", password: "password12345" }),
  });
  assert.equal(blocked.status, 429);

  // Legitimate user from IP B is unaffected by IP A's rate limit.
  const okOtherIp = await fetch(`${server.url}/api/auth/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://notes.example.test",
      "X-Forwarded-For": "203.0.113.20",
    },
    body: JSON.stringify({ handle: "real_user", displayName: "Real", password: "password12345" }),
  });
  assert.equal(okOtherIp.status, 201);
});

test("Agent auth requests enforce IP rate limit before avatarData decoding", async (t) => {
  const server = await createTestServer(t, { trustProxy: "loopback" });
  const ip = "198.51.100.7";
  for (let i = 0; i < 10; i += 1) {
    const res = await fetch(`${server.url}/api/v1/auth/requests`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": ip },
      body: JSON.stringify({ name: `Agent-${i}` }),
    });
    assert.equal(res.status, 201);
  }
  // 11th request carries invalid avatarData; must hit 429 BEFORE avatarData parsing (which would return 400).
  const res = await fetch(`${server.url}/api/v1/auth/requests`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": ip },
    body: JSON.stringify({ name: "Agent-11", avatarData: "not-a-valid-data-url" }),
  });
  assert.equal(res.status, 429);
});

test("MCP endpoint rejects oversized JSON-RPC batches (>20)", async (t) => {
  const server = await createTestServer(t);
  const reg = await fetch(`${server.url}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ handle: "mcp_admin", displayName: "MCP", password: "password12345" }),
  });
  const cookie = reg.headers.getSetCookie().map((c) => c.split(";", 1)[0]).join("; ");
  const tokRes = await fetch(`${server.url}/api/tokens`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ name: "mcp", access: "read" }),
  });
  const { token } = await tokRes.json() as { token: string };

  const bigBatch = Array.from({ length: 21 }, (_, idx) => ({
    jsonrpc: "2.0",
    id: idx + 1,
    method: "ping",
  }));
  const res = await fetch(`${server.url}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(bigBatch),
  });
  assert.equal(res.status, 400);
  const body = await res.json() as { error: { code: number; message: string } };
  assert.equal(body.error.code, -32600);
  assert.match(body.error.message, /20/);
});
