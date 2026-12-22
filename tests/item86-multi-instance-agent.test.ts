import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { startServer } from "../server/index.ts";
import { Browser, type Json, type Reply } from "./helpers/github.ts";

// ITEM-86: Agent profile carry-over on auth requests, per-token allowedScopes
// whitelist + Agent discovery, anti-cross-agent ping-pong agentHop circuit
// breaker, and cross-instance Ed25519 Browser Messenger identity handoff.

type RunningServer = Awaited<ReturnType<typeof startServer>>;

const password = "Correct-horse-battery-2026!";

// Valid 1x1 transparent PNG (67 bytes).
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;

function status(reply: Reply, expected: number): Json {
  assert.equal(reply.status, expected, JSON.stringify(reply.body));
  return reply.body;
}

async function fixture(t: TestContext, opts: Parameters<typeof startServer>[0] = {}) {
  const directory = await mkdtemp(join(tmpdir(), "heinote-item86-"));
  const server: RunningServer = await startServer({
    dataDir: directory,
    port: 0,
    host: "127.0.0.1",
    serveStatic: false,
    ...opts,
  });
  t.after(async () => {
    await server.close();
    const target = resolve(directory);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(basename(target).startsWith("heinote-item86-"));
    await rm(target, { recursive: true, force: true });
  });
  return { server, browser: () => new Browser(() => server.url) };
}

async function register(browser: Browser, handle: string, displayName = handle.toUpperCase()): Promise<Json> {
  status(await browser.request("/api/auth/register", {
    method: "POST",
    body: { handle, displayName, password },
  }), 201);
  return status(await browser.request("/api/session"), 200).user;
}

async function bearerJson(baseUrl: string, token: string, path: string, init: { method?: string; body?: unknown } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await res.text();
  let body: Json = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body };
}

async function startHookReceiver(t: TestContext) {
  const received: Array<{ event: string; json: Json }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let json: Json = null;
      try { json = JSON.parse(raw); } catch { /* ignore */ }
      received.push({ event: String(req.headers["x-heinote-event"] ?? ""), json });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  });
  return { url: `http://127.0.0.1:${port}/hook`, received };
}

test("ITEM-86 AC-02: auth/requests 捎带 displayName、avatarData 与 requestedScopes，批准后自动套用", async (t) => {
  const f = await fixture(t);
  const alice = f.browser();
  const anon = f.browser();
  await register(alice, "alice", "Alice");

  // Reject invalid avatarData immediately.
  status(await anon.request("/api/v1/auth/requests", {
    method: "POST",
    body: { name: "BadAgent", avatarData: "data:image/png;base64,bm90LWEtcG5n" },
  }), 400);

  // Create valid request with displayName, PNG avatarData, and requestedScopes.
  const created = status(await anon.request("/api/v1/auth/requests", {
    method: "POST",
    body: {
      name: "codex-cli",
      displayName: "Codex 小助手",
      avatarData: TINY_PNG_DATA_URL,
      requestedScopes: ["personal"],
      access: "write",
    },
  }), 201);

  const claimed = status(await alice.request(`/api/auth/requests/${created.id}/claim`, { method: "POST" }), 200);
  assert.equal(claimed.request.displayName, "Codex 小助手");
  assert.ok(String(claimed.request.avatarData).startsWith("data:image/"));
  assert.deepEqual(claimed.request.requestedScopes, ["personal"]);

  const approved = status(await alice.request(`/api/auth/requests/${created.id}/approve`, { method: "POST" }), 200);
  assert.equal(approved.displayName, "Codex 小助手");
  assert.match(String(approved.avatar), /^upload:[0-9a-f]{64}\.(?:webp|png|jpg)$/);
  assert.deepEqual(approved.allowedScopes, ["personal"]);

  const polled = status(await anon.request(`/api/v1/auth/requests/${created.id}`), 200);
  assert.equal(polled.status, "approved");
  assert.match(String(polled.token), /^notes_/);

  // Verify minted token carries displayName, upload avatar, and allowedScopes.
  const tokens = status(await alice.request("/api/tokens"), 200) as Json[];
  const minted = tokens.find((tok) => tok.id === approved.tokenId);
  assert.ok(minted);
  assert.equal(minted.displayName, "Codex 小助手");
  assert.equal(minted.avatar, approved.avatar);
  assert.deepEqual(minted.allowedScopes, ["personal"]);
});

test("ITEM-86 AC-04: Token 空间白名单 allowedScopes 全链路隔离与 GET /api/v1/agents 发现", async (t) => {
  const f = await fixture(t);
  const alice = f.browser();
  await register(alice, "alice", "Alice");

  // Create 2 spaces S1 and S2.
  const s1 = status(await alice.request("/api/spaces", { method: "POST", body: { name: "项目一" } }), 201).spaceId as string;
  const s2 = status(await alice.request("/api/spaces", { method: "POST", body: { name: "机密二" } }), 201).spaceId as string;

  // Create an unrestricted token to seed pages across personal, S1, and S2.
  const fullTok = status(await alice.request("/api/tokens", {
    method: "POST",
    body: { name: "AdminBot", access: "write" },
  }), 201);

  const personalPage = await bearerJson(f.server.url, fullTok.token, "/api/v1/pages", {
    method: "POST", body: { title: "私密日记", text: "个人秘密内容" },
  });
  assert.equal(personalPage.status, 201);
  const s1Page = await bearerJson(f.server.url, fullTok.token, "/api/v1/pages", {
    method: "POST", body: { title: "项目一规划", text: "公开项目关键词 ALPHA", spaceId: s1 },
  });
  assert.equal(s1Page.status, 201);
  const s2Page = await bearerJson(f.server.url, fullTok.token, "/api/v1/pages", {
    method: "POST", body: { title: "机密二方案", text: "机密关键词 ALPHA", spaceId: s2 },
  });
  assert.equal(s2Page.status, 201);

  // Create token scoped ONLY to S1, and another scoped ONLY to S2.
  const s1Tok = status(await alice.request("/api/tokens", {
    method: "POST",
    body: { name: "S1Coder", displayName: "S1 编码助手", access: "write", allowedScopes: [s1] },
  }), 201);
  status(await alice.request("/api/tokens", {
    method: "POST",
    body: { name: "S2SecretBot", access: "write", allowedScopes: [s2] },
  }), 201);

  // 1. GET /api/v1/spaces only shows S1.
  const spacesRes = await bearerJson(f.server.url, s1Tok.token, "/api/v1/spaces");
  assert.equal(spacesRes.status, 200);
  assert.deepEqual((spacesRes.body as Json[]).map((s) => s.id), [s1]);

  // 2. GET /api/v1/pages & /api/v1/search only see S1 pages (zero leakage).
  const pagesRes = await bearerJson(f.server.url, s1Tok.token, "/api/v1/pages?summary=1");
  assert.equal(pagesRes.status, 200);
  assert.deepEqual((pagesRes.body as Json[]).map((p) => p.id), [s1Page.body.id]);

  const searchRes = await bearerJson(f.server.url, s1Tok.token, "/api/v1/search?q=ALPHA");
  assert.equal(searchRes.status, 200);
  assert.deepEqual((searchRes.body.hits as Json[]).map((r) => r.id), [s1Page.body.id]);

  // 3. Direct access to personal page, S2 page, memos, and todos is blocked.
  const personalRead = await bearerJson(f.server.url, s1Tok.token, `/api/v1/pages/${personalPage.body.id}`);
  assert.equal(personalRead.status, 404);
  const s2Read = await bearerJson(f.server.url, s1Tok.token, `/api/v1/pages/${s2Page.body.id}`);
  assert.equal(s2Read.status, 404);
  const personalCreate = await bearerJson(f.server.url, s1Tok.token, "/api/v1/pages", {
    method: "POST", body: { title: "越权私页", text: "x" },
  });
  assert.equal(personalCreate.status, 403);
  assert.equal(personalCreate.body.code, "scope_forbidden");

  const memosRes = await bearerJson(f.server.url, s1Tok.token, "/api/v1/memos");
  assert.equal(memosRes.status, 403);
  const todosRes = await bearerJson(f.server.url, s1Tok.token, "/api/v1/todos");
  assert.equal(todosRes.status, 403);

  // 4. Writing inside S1 succeeds.
  const s1Child = await bearerJson(f.server.url, s1Tok.token, "/api/v1/pages", {
    method: "POST", body: { title: "S1 子文档", text: "合法写入", spaceId: s1 },
  });
  assert.equal(s1Child.status, 201);

  // 5. GET /api/v1/agents?space=S1 returns AdminBot + S1Coder, NOT S2SecretBot!
  const agentsRes = await bearerJson(f.server.url, s1Tok.token, `/api/v1/agents?space=${encodeURIComponent(s1)}`);
  assert.equal(agentsRes.status, 200);
  const agentNames = (agentsRes.body.agents as Json[]).map((a) => String(a.name)).sort((a, b) => a.localeCompare(b));
  assert.deepEqual(agentNames, ["AdminBot", "S1Coder"]);
  const selfEntry = (agentsRes.body.agents as Json[]).find((a) => a.tokenId === s1Tok.id);
  assert.equal(selfEntry.isSelf, true);
  assert.equal(selfEntry.canMention, false);
  const peerEntry = (agentsRes.body.agents as Json[]).find((a) => a.tokenId === fullTok.id);
  assert.equal(peerEntry.isSelf, false);
  assert.equal(peerEntry.canMention, true);
  assert.equal(peerEntry.ownerName, "Alice");

  // Requesting agents for S2 using S1-scoped token is forbidden.
  const agentsS2 = await bearerJson(f.server.url, s1Tok.token, `/api/v1/agents?space=${encodeURIComponent(s2)}`);
  assert.equal(agentsS2.status, 403);
  assert.equal(agentsS2.body.code, "scope_forbidden");
});

test("ITEM-86 AC-03: 跨 Agent 互 @ 死循环由 agentHop 熔断，人类发言后重置恢复", async (t) => {
  const hookA = await startHookReceiver(t);
  const hookB = await startHookReceiver(t);
  const f = await fixture(t, {
    webhooks: { allowPrivateNet: true, maxAgentHop: 3, retryDelaysMs: [50] },
  });
  const alice = f.browser();
  await register(alice, "alice", "Alice");

  const tokA = status(await alice.request("/api/tokens", {
    method: "POST",
    body: {
      name: "AgentA",
      access: "write",
      webhookUrl: hookA.url,
      webhookEvents: ["chat.mention"],
    },
  }), 201);
  const tokB = status(await alice.request("/api/tokens", {
    method: "POST",
    body: {
      name: "AgentB",
      access: "write",
      webhookUrl: hookB.url,
      webhookEvents: ["chat.mention"],
    },
  }), 201);

  const page = await bearerJson(f.server.url, tokA.token, "/api/v1/pages", {
    method: "POST", body: { title: "多Agent讨论室", text: "hello" },
  });
  assert.equal(page.status, 201);
  const pageId = page.body.id as string;

  // Hop 0 (human): wakes up AgentA.
  status(await alice.request(`/api/v1/pages/${pageId}/messages`, {
    method: "POST", body: { body: `请 @[agent:${tokA.id}:AgentA] 开始` },
  }), 201);
  await f.server.webhooks.waitForIdle();
  assert.equal(hookA.received.length, 1);
  assert.equal(hookA.received[0]!.json.data.senderIsAgent, false);
  assert.equal(hookA.received[0]!.json.data.agentHop, 0);

  // Hop 1 (AgentA -> @AgentB): wakes up AgentB.
  const m1 = await bearerJson(f.server.url, tokA.token, `/api/v1/pages/${pageId}/messages`, {
    method: "POST", body: { body: `第一轮 @[agent:${tokB.id}:AgentB]` },
  });
  assert.equal(m1.status, 201);
  await f.server.webhooks.waitForIdle();
  assert.equal(hookB.received.length, 1);
  assert.equal(hookB.received[0]!.json.data.senderIsAgent, true);
  assert.equal(hookB.received[0]!.json.data.agentHop, 1);

  // Hop 2 (AgentB -> @AgentA): wakes up AgentA.
  const m2 = await bearerJson(f.server.url, tokB.token, `/api/v1/pages/${pageId}/messages`, {
    method: "POST", body: { body: `第二轮 @[agent:${tokA.id}:AgentA]` },
  });
  assert.equal(m2.status, 201);
  await f.server.webhooks.waitForIdle();
  assert.equal(hookA.received.length, 2);
  assert.equal(hookA.received[1]!.json.data.agentHop, 2);

  // Hop 3 (AgentA -> @AgentB): hits maxAgentHop=3 -> message saved, wakeup SUPPRESSED!
  const m3 = await bearerJson(f.server.url, tokA.token, `/api/v1/pages/${pageId}/messages`, {
    method: "POST", body: { body: `第三轮 @[agent:${tokB.id}:AgentB]` },
  });
  assert.equal(m3.status, 201);
  await f.server.webhooks.waitForIdle();
  assert.equal(hookB.received.length, 1, "Hop 3 must NOT wake AgentB");
  assert.equal(f.server.webhooks.agentHopSuppressed, 1);

  // Human intervenes -> resets agentHop to 0!
  status(await alice.request(`/api/v1/pages/${pageId}/messages`, {
    method: "POST", body: { body: `人类拍板，继续 @[agent:${tokA.id}:AgentA]` },
  }), 201);
  await f.server.webhooks.waitForIdle();
  assert.equal(hookA.received.length, 3);
  assert.equal(hookA.received[2]!.json.data.agentHop, 0);

  // Next AgentA -> @AgentB is back to Hop 1 -> wakes AgentB cleanly!
  const m4 = await bearerJson(f.server.url, tokA.token, `/api/v1/pages/${pageId}/messages`, {
    method: "POST", body: { body: `重新出发 @[agent:${tokB.id}:AgentB]` },
  });
  assert.equal(m4.status, 201);
  await f.server.webhooks.waitForIdle();
  assert.equal(hookB.received.length, 2);
  assert.equal(hookB.received[1]!.json.data.agentHop, 1);
});

test("ITEM-86 AC-05: 跨实例 Ed25519 浏览器信使一键登录、分享链接自动建号、防重放与资料同步", async (t) => {
  // Instance A (Alice's own local instance) and Instance B (Bob's closed-registration instance).
  const instA = await fixture(t, { registrationOpen: true });
  const instB = await fixture(t, { registrationOpen: false });

  const aliceOnA = instA.browser();
  const bobOnB = instB.browser();
  const aliceOnB = instB.browser();

  // First user on B is Bob (admin). Also occupy handle "alice" on B to test handle collision!
  await register(bobOnB, "bob", "Bob");
  // Enable registration briefly only to create a colliding local handle "alice" on B, then close registration.
  status(await bobOnB.request("/api/admin/settings", { method: "PATCH", body: { registrationOpen: true } }), 200);
  const existingOnB = instB.browser();
  await register(existingOnB, "alice", "Local Alice");
  status(await bobOnB.request("/api/admin/settings", { method: "PATCH", body: { registrationOpen: false } }), 200);

  // Alice registers on Instance A.
  await register(aliceOnA, "alice", "Alice From A");

  // 1. Direct peer login to closed-registration B homepage must be rejected with 403 registration_closed.
  const startDirect = status(await aliceOnB.request("/api/auth/peer/start", {
    method: "POST",
    body: { peerUrl: instA.server.url },
  }), 200);
  const redirectDirect = new URL(String(startDirect.redirectUrl));
  const signedDirect = status(await aliceOnA.request("/api/auth/peer/sign", {
    method: "POST",
    body: {
      aud: redirectDirect.searchParams.get("aud"),
      nonce: redirectDirect.searchParams.get("nonce"),
      returnTo: redirectDirect.searchParams.get("return_to"),
    },
  }), 200);
  const directComplete = await aliceOnB.request("/api/auth/peer/complete", {
    method: "POST",
    body: { assertion: signedDirect.assertion },
  });
  assert.equal(directComplete.status, 403);
  assert.equal(directComplete.body.code, "registration_closed");

  // 2. Bob creates a page and a public share link with allowJoin=true on Instance B.
  const bobTok = status(await bobOnB.request("/api/tokens", {
    method: "POST", body: { name: "BobHelper", access: "write" },
  }), 201);
  const bobPage = await bearerJson(instB.server.url, bobTok.token, "/api/v1/pages", {
    method: "POST", body: { title: "跨实例共建文档", text: "欢迎加入" },
  });
  assert.equal(bobPage.status, 201);
  const share = status(await bobOnB.request("/api/shares", {
    method: "POST", body: { pageId: bobPage.body.id, allowJoin: true },
  }), 201);
  const shareToken = String(share.url).replace(/^\/s\//, "");

  // 3. Alice starts peer login on B via the share link -> auto-provisions account cleanly!
  const startShare = status(await aliceOnB.request("/api/auth/peer/start", {
    method: "POST",
    body: { peerUrl: instA.server.url, shareJoin: shareToken },
  }), 200);
  const redirectShare = new URL(String(startShare.redirectUrl));
  const signedShare = status(await aliceOnA.request("/api/auth/peer/sign", {
    method: "POST",
    body: {
      aud: redirectShare.searchParams.get("aud"),
      nonce: redirectShare.searchParams.get("nonce"),
      returnTo: redirectShare.searchParams.get("return_to"),
    },
  }), 200);

  // Tampering with the assertion payload breaks Ed25519 verification.
  const [rawPayloadB64, rawSigB64] = String(signedShare.assertion).split(".");
  const tamperedPayload = JSON.parse(Buffer.from(rawPayloadB64!, "base64url").toString("utf8"));
  tamperedPayload.profile.displayName = "Hacked Name";
  const tamperedB64 = Buffer.from(JSON.stringify(tamperedPayload), "utf8").toString("base64url");
  // Test tampered signature on a fresh flow so we don't consume startShare's nonce yet.
  const startTamper = status(await aliceOnB.request("/api/auth/peer/start", {
    method: "POST",
    body: { peerUrl: instA.server.url, shareJoin: shareToken },
  }), 200);
  const tamperUrl = new URL(String(startTamper.redirectUrl));
  const signedTamper = status(await aliceOnA.request("/api/auth/peer/sign", {
    method: "POST",
    body: {
      aud: tamperUrl.searchParams.get("aud"),
      nonce: tamperUrl.searchParams.get("nonce"),
      returnTo: tamperUrl.searchParams.get("return_to"),
    },
  }), 200);
  const [tpB64, tsB64] = String(signedTamper.assertion).split(".");
  const tpObj = JSON.parse(Buffer.from(tpB64!, "base64url").toString("utf8"));
  tpObj.profile.displayName = "Tampered";
  const badAssertion = `${Buffer.from(JSON.stringify(tpObj), "utf8").toString("base64url")}.${tsB64}`;
  const badComplete = await aliceOnB.request("/api/auth/peer/complete", {
    method: "POST",
    body: { assertion: badAssertion },
  });
  assert.equal(badComplete.status, 403);
  assert.equal(badComplete.body.code, "invalid_signature");

  // Also ensure unused tamperedPayload check doesn't warn lint.
  assert.ok(tamperedB64 && rawSigB64);

  // Complete genuine share-link peer login!
  const completed = status(await aliceOnB.request("/api/auth/peer/complete", {
    method: "POST",
    body: { assertion: signedShare.assertion },
  }), 200);
  assert.equal(completed.created, true);
  assert.equal(completed.user.displayName, "Alice From A");
  assert.equal(completed.user.handle, "alice_2", "colliding handle should auto-suffix cleanly");
  assert.equal(completed.redirectTo, `/s/${encodeURIComponent(shareToken)}?join=1`);

  // 4. Replaying the exact same assertion must fail!
  const replay = await aliceOnB.request("/api/auth/peer/complete", {
    method: "POST",
    body: { assertion: signedShare.assertion },
  });
  assert.equal(replay.status, 403);

  // 5. Alice updates displayName on Instance A, logs out on B, then logs back into B directly (without shareJoin) ->
  //    existing peer identity logs in even though B has registrationOpen=false, and refreshes displayName!
  status(await aliceOnA.request("/api/account/profile", {
    method: "PATCH",
    body: { displayName: "Alice Updated" },
  }), 200);
  status(await aliceOnB.request("/api/auth/logout", { method: "POST" }), 200);

  const startAgain = status(await aliceOnB.request("/api/auth/peer/start", {
    method: "POST",
    body: { peerUrl: instA.server.url },
  }), 200);
  const againUrl = new URL(String(startAgain.redirectUrl));
  const signedAgain = status(await aliceOnA.request("/api/auth/peer/sign", {
    method: "POST",
    body: {
      aud: againUrl.searchParams.get("aud"),
      nonce: againUrl.searchParams.get("nonce"),
      returnTo: againUrl.searchParams.get("return_to"),
    },
  }), 200);
  const completedAgain = status(await aliceOnB.request("/api/auth/peer/complete", {
    method: "POST",
    body: { assertion: signedAgain.assertion },
  }), 200);
  assert.equal(completedAgain.created, false);
  assert.equal(completedAgain.user.id, completed.user.id);
  assert.equal(completedAgain.user.displayName, "Alice Updated");
});
