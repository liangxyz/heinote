import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import { startServer } from "../server/index.ts";
import { Browser, type Json, type Reply } from "./helpers/github.ts";

function expectStatus(reply: Reply, status: number): Json {
  assert.equal(reply.status, status, `Expected HTTP ${status}, got ${reply.status}: ${reply.text}`);
  return reply.body;
}

async function setupServer(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "heinote-runner-test-"));
  const server = await startServer({
    port: 0,
    host: "127.0.0.1",
    dataDir: dir,
    vite: false,
    publicUrl: undefined,
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { server, dir };
}

async function openWs(url: string, token: string): Promise<{
  ws: WebSocket;
  nextMessage: (predicate?: (msg: Json) => boolean, timeoutMs?: number) => Promise<Json>;
  sendJson: (payload: unknown) => void;
}> {
  const wsUrl = url.replace(/^http/, "ws") + "/api/v1/runner/ws";
  const ws = new WebSocket(wsUrl, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const queue: Json[] = [];
  const waiters: Array<{ predicate?: (msg: Json) => boolean; resolve: (m: Json) => void }> = [];

  ws.on("message", (raw) => {
    const parsed = JSON.parse(raw.toString("utf8")) as Json;
    for (let i = 0; i < waiters.length; i++) {
      const w = waiters[i]!;
      if (!w.predicate || w.predicate(parsed)) {
        waiters.splice(i, 1);
        w.resolve(parsed);
        return;
      }
    }
    queue.push(parsed);
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  return {
    ws,
    sendJson: (payload) => ws.send(JSON.stringify(payload)),
    nextMessage: (predicate, timeoutMs = 5000) => {
      for (let i = 0; i < queue.length; i++) {
        const m = queue[i]!;
        if (!predicate || predicate(m)) {
          queue.splice(i, 1);
          return Promise.resolve(m);
        }
      }
      return new Promise<Json>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for WebSocket message")), timeoutMs);
        waiters.push({
          predicate,
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m);
          },
        });
      });
    },
  };
}

test("ITEM-91: 解绑 Webhook @ 限制，支持普通令牌/SSE 在线状态，以及本机 Runner 长连上报、短时委派凭证、流式状态与兜底回帖", async (t) => {
  const { server } = await setupServer(t);

  // 1. Register Alice (admin) & Bob (space collaborator)
  const alice = new Browser(() => server.url);
  expectStatus(await alice.request("/api/auth/register", {
    method: "POST",
    body: { handle: "alice", password: "password123", displayName: "Alice" },
  }), 201);

  const bob = new Browser(() => server.url);
  expectStatus(await bob.request("/api/auth/register", {
    method: "POST",
    body: { handle: "bob", password: "password123", displayName: "Bob" },
  }), 201);

  // 2. Mint a plain token WITHOUT webhook -> MUST still appear in chat @ candidates as offline
  const plainTok = expectStatus(await alice.request("/api/tokens", {
    method: "POST",
    body: { name: "无Webhook助手", access: "write" },
  }), 201);
  const plainTokenId = String(plainTok.id);
  const plainToken = String(plainTok.token);

  const personalPage = expectStatus(await alice.request("/api/v1/pages", {
    method: "POST",
    body: { title: "架构笔记", markdown: "讨论本机 Agent 中转" },
  }), 201);
  const personalPageId = String(personalPage.id);

  const listOffline = expectStatus(await alice.request(`/api/v1/pages/${personalPageId}/messages`), 200);
  const offlineAgents = listOffline.agents as Json[];
  assert.equal(offlineAgents.length, 1);
  assert.equal(offlineAgents[0]!.tokenId, plainTokenId);
  assert.equal(offlineAgents[0]!.channel, "offline");
  assert.equal(offlineAgents[0]!.online, false);

  // 3. Connect SSE /api/v1/events with plainToken -> immediately switches to channel="sse", online=true
  const sseAbort = new AbortController();
  const sseRes = await fetch(`${server.url}/api/v1/events`, {
    headers: { Authorization: `Bearer ${plainToken}`, Accept: "text/event-stream" },
    signal: sseAbort.signal,
  });
  assert.equal(sseRes.status, 200);
  // Wait briefly for SSE subscriber registration.
  await new Promise((r) => setTimeout(r, 80));

  const listSse = expectStatus(await alice.request(`/api/v1/pages/${personalPageId}/messages`), 200);
  const sseAgents = listSse.agents as Json[];
  assert.equal(sseAgents.length, 1);
  assert.equal(sseAgents[0]!.channel, "sse");
  assert.equal(sseAgents[0]!.online, true);
  sseAbort.abort();
  await new Promise((r) => setTimeout(r, 80));

  // 4. Connect local runner WebSocket and report Claude Code + Gemini CLI
  const runner = await openWs(server.url, plainToken);
  t.after(() => runner.ws.close());

  runner.sendJson({
    type: "hello",
    deviceId: "dev_macmini_01",
    deviceName: "Mac-mini",
    platform: "darwin/arm64",
    cliVersion: "0.1.126",
    agents: [
      { key: "claude", adapter: "claude", name: "Claude Code", avatar: "preset:claude", protocol: "claude-stream-json", supportsSteer: true },
      { key: "gemini", adapter: "gemini", name: "Gemini CLI", avatar: "preset:gemini", protocol: "acp", supportsSteer: false },
    ],
  });

  const welcome = await runner.nextMessage((m) => m.type === "welcome");
  const registered = welcome.agents as Json[];
  assert.equal(registered.length, 2);
  const claudeAgentId = String(registered.find((a) => a.key === "claude")!.id);
  assert.ok(claudeAgentId.startsWith("ra_"));

  // Runner agents appear first in chat @ list (online=true, channel="runner")
  const listWithRunner = expectStatus(await alice.request(`/api/v1/pages/${personalPageId}/messages`), 200);
  const allAgents = listWithRunner.agents as Json[];
  assert.equal(allAgents.length, 3);
  assert.equal(allAgents[0]!.channel, "runner");
  assert.equal(allAgents[0]!.online, true);
  assert.equal(allAgents[0]!.deviceName, "Mac-mini");

  // GET /api/v1/runners lists online device and agents
  const runnersRes = expectStatus(await alice.request("/api/v1/runners"), 200);
  assert.equal((runnersRes.devices as Json[]).length, 1);
  assert.equal((runnersRes.agents as Json[]).length, 2);

  // 5. Alice creates a shared space with Bob (to test scope isolation & sharedTrigger)
  const sharedSpace = expectStatus(await alice.request("/api/spaces", {
    method: "POST",
    body: { name: "团队空间" },
  }), 201);
  const spaceId = String(sharedSpace.spaceId ?? sharedSpace.id);
  expectStatus(await alice.request(`/api/spaces/${spaceId}/invitations`, {
    method: "POST",
    body: { handle: "bob", role: "editor" },
  }), 200);
  const bobInvs = expectStatus(await bob.request("/api/invitations"), 200) as unknown as Json[];
  expectStatus(await bob.request(`/api/invitations/${bobInvs[0]!.id}`, {
    method: "POST",
    body: { accept: true },
  }), 200);

  const sharedPage = expectStatus(await alice.request("/api/v1/pages", {
    method: "POST",
    body: { title: "共享讨论页", spaceId, markdown: "团队共享内容" },
  }), 201);
  const sharedPageId = String(sharedPage.id);

  // By default, Bob MUST NOT see Alice's local runner agents (owner-only security boundary)
  const bobBefore = expectStatus(await bob.request(`/api/v1/pages/${sharedPageId}/messages`), 200);
  const bobRunnerBefore = (bobBefore.agents as Json[]).filter((a) => a.kind === "runner");
  assert.equal(bobRunnerBefore.length, 0);

  // 6. Alice mentions her local Claude Code in the shared page -> receives run_start with single-scope delegated token
  const triggerMsg = expectStatus(await alice.request(`/api/v1/pages/${sharedPageId}/messages`, {
    method: "POST",
    body: { body: `请 @[agent:${claudeAgentId}:Claude Code] 总结一下这个页面` },
  }), 201);

  const runStart = await runner.nextMessage((m) => m.type === "run_start");
  assert.equal(runStart.agentId, claudeAgentId);
  assert.equal(runStart.pageId, sharedPageId);
  assert.equal(runStart.scope, spaceId);
  const runId = String(runStart.runId);
  const delegatedToken = String(runStart.delegatedToken);
  assert.ok(delegatedToken.startsWith("hnd_"));

  // Delegated token CAN read sharedPage in its bound space
  const readSharedRes = await fetch(`${server.url}/api/v1/pages/${sharedPageId}`, {
    headers: { Authorization: `Bearer ${delegatedToken}` },
  });
  assert.equal(readSharedRes.status, 200);

  // Delegated token MUST NOT read Alice's personal page (strict single-space isolation!)
  const readPersonalRes = await fetch(`${server.url}/api/v1/pages/${personalPageId}`, {
    headers: { Authorization: `Bearer ${delegatedToken}` },
  });
  assert.ok(readPersonalRes.status === 403 || readPersonalRes.status === 404, `expected 403/404 for cross-space read, got ${readPersonalRes.status}`);

  // Active runs list exposes live run status
  const activeMid = expectStatus(await alice.request(`/api/v1/pages/${sharedPageId}/messages`), 200);
  assert.equal((activeMid.activeRuns as Json[]).length, 1);
  assert.equal((activeMid.activeRuns as Json[])[0]!.runId, runId);

  // Streaming status update
  runner.sendJson({ type: "run_status", runId, phase: "streaming", textDelta: "总结要点：1. 解绑 Webhook" });
  await new Promise((r) => setTimeout(r, 40));

  // Finish run with finalText -> server auto-posts fallback reply as Claude Code and revokes delegated token
  runner.sendJson({
    type: "run_done",
    runId,
    finalText: "总结要点：\n1. 解绑 Webhook 限制\n2. 通过本机中转自动唤醒",
  });
  await new Promise((r) => setTimeout(r, 80));

  const afterReply = expectStatus(await alice.request(`/api/v1/pages/${sharedPageId}/messages`), 200);
  const msgs = afterReply.messages as Json[];
  assert.equal(msgs.length, 2);
  const botReply = msgs[1]!;
  assert.equal((botReply.author as Json).name, "Claude Code");
  assert.equal((botReply.author as Json).tokenId, claudeAgentId);
  assert.equal((botReply.author as Json).isAgent, true);
  assert.equal(botReply.replyToId, triggerMsg.id);
  assert.ok(String(botReply.body).includes("解绑 Webhook"));
  assert.equal((afterReply.activeRuns as Json[]).length, 0);

  // Delegated token MUST be revoked immediately after run_done
  const readAfterRevoke = await fetch(`${server.url}/api/v1/pages/${sharedPageId}`, {
    headers: { Authorization: `Bearer ${delegatedToken}` },
  });
  assert.equal(readAfterRevoke.status, 401);

  // 7. Enable sharedTrigger -> Bob can now see & trigger, and cancel works cleanly
  expectStatus(await alice.request(`/api/v1/runners/agents/${claudeAgentId}`, {
    method: "PATCH",
    body: { sharedTrigger: true },
  }), 200);

  const bobAfter = expectStatus(await bob.request(`/api/v1/pages/${sharedPageId}/messages`), 200);
  const bobRunnerAfter = (bobAfter.agents as Json[]).filter((a) => a.kind === "runner");
  assert.equal(bobRunnerAfter.length, 1);
  assert.equal(bobRunnerAfter[0]!.tokenId, claudeAgentId);

  expectStatus(await bob.request(`/api/v1/pages/${sharedPageId}/messages`, {
    method: "POST",
    body: { body: `@[agent:${claudeAgentId}:Claude Code] 请看下这个问题` },
  }), 201);
  const run2 = await runner.nextMessage((m) => m.type === "run_start");
  const run2Id = String(run2.runId);
  const run2Token = String(run2.delegatedToken);

  // Bob cancels his run -> CLI receives run_cancel and token is revoked
  expectStatus(await bob.request(`/api/v1/runners/runs/${run2Id}/cancel`, { method: "POST" }), 200);
  const cancelMsg = await runner.nextMessage((m) => m.type === "run_cancel");
  assert.equal(cancelMsg.runId, run2Id);
  const readAfterCancel = await fetch(`${server.url}/api/v1/pages/${sharedPageId}`, {
    headers: { Authorization: `Bearer ${run2Token}` },
  });
  assert.equal(readAfterCancel.status, 401);

  // 8. Disconnect runner -> immediately goes offline, while historical @ mentions still resolve name/avatar
  runner.ws.close();
  await new Promise((r) => setTimeout(r, 80));

  const listAfterClose = expectStatus(await alice.request(`/api/v1/pages/${sharedPageId}/messages`), 200);
  assert.equal((listAfterClose.agents as Json[]).filter((a) => a.kind === "runner").length, 0);
  const hydratedFirst = (listAfterClose.messages as Json[])[0]!;
  assert.equal(((hydratedFirst.resolvedAgents as Json)[claudeAgentId] as Json).name, "Claude Code");
  assert.equal(((hydratedFirst.resolvedAgents as Json)[claudeAgentId] as Json).active, false);
});
