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

test("ITEM-91: @ 提及上下文增强（引用快照、超窗回复、置顶共识、同空间提及页隔离、数据库摘要、超长截断标记与图片鉴权下载）", async (t) => {
  const { server } = await setupServer(t);
  const alice = new Browser(() => server.url);
  expectStatus(await alice.request("/api/auth/register", {
    method: "POST",
    body: { handle: "ctx_alice", password: "password123", displayName: "Alice" },
  }), 201);

  const tokRes = expectStatus(await alice.request("/api/tokens", {
    method: "POST",
    body: { name: "CtxRunner", access: "write" },
  }), 201);
  const token = String(tokRes.token);

  // Connect local runner
  const runner = await openWs(server.url, token);
  t.after(() => runner.ws.close());
  runner.sendJson({
    type: "hello",
    deviceId: "dev_ctx_01",
    deviceName: "Mac-Ctx",
    platform: "darwin/arm64",
    cliVersion: "0.1.126",
    agents: [
      { key: "claude", adapter: "claude", name: "Claude Code", avatar: "preset:claude", protocol: "claude-stream-json", supportsSteer: true },
    ],
  });
  const welcome = await runner.nextMessage((m) => m.type === "welcome");
  const claudeAgentId = String((welcome.agents as Json[])[0]!.id);

  // Create a private personal page (MUST NOT leak when referenced from a shared space!)
  const secretPersonalPage = expectStatus(await alice.request("/api/v1/pages", {
    method: "POST",
    body: { title: "私人机密页", markdown: "SECRET_PERSONAL_DO_NOT_LEAK" },
  }), 201);
  const secretPersonalPageId = String(secretPersonalPage.id);

  // Create a shared space with a long parent doc, a same-space linked doc, and a database
  const sharedSpace = expectStatus(await alice.request("/api/spaces", {
    method: "POST",
    body: { name: "上下文验证空间" },
  }), 201);
  const spaceId = String(sharedSpace.spaceId ?? sharedSpace.id);

  const longParagraph = "这是一段用于测试页面截断标记与预算控制的长正文内容。".repeat(900); // > 16,000 chars
  const discussionPage = expectStatus(await alice.request("/api/v1/pages", {
    method: "POST",
    body: { title: "超长讨论页", spaceId, markdown: longParagraph },
  }), 201);
  const discussionPageId = String(discussionPage.id);

  const linkedSharedPage = expectStatus(await alice.request("/api/v1/pages", {
    method: "POST",
    body: { title: "同空间引用规范", spaceId, markdown: "LINKED_SHARED_SPEC_OK" },
  }), 201);
  const linkedSharedPageId = String(linkedSharedPage.id);

  // Upload a tiny valid PNG attachment to the shared space
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8pQAAAAASUVORK5CYII=",
    "base64",
  );
  const uploadRes = await fetch(
    `${server.url}/api/v1/files/${encodeURIComponent(spaceId)}?name=${encodeURIComponent("shot.png")}`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "image/png",
      },
      body: pngBytes,
    },
  );
  assert.equal(uploadRes.status, 201);
  const uploadedFile = (await uploadRes.json()) as Json;

  // Post 33 messages so msg #1 & msg #2 fall outside the 30-message recent window.
  // Pin msg #2 so it MUST still arrive via pinnedMessages.
  let firstMsgId = "";
  let pinnedMsgId = "";
  for (let i = 1; i <= 33; i++) {
    const m = expectStatus(await alice.request(`/api/v1/pages/${discussionPageId}/messages`, {
      method: "POST",
      body: { body: `历史消息 #${i}${i === 1 ? "：这是最早的原始需求" : i === 2 ? "：已敲定架构共识" : ""}` },
    }), 201);
    if (i === 1) firstMsgId = String(m.id);
    if (i === 2) pinnedMsgId = String(m.id);
  }
  expectStatus(await alice.request(`/api/v1/pages/${discussionPageId}/messages/${pinnedMsgId}`, {
    method: "PATCH",
    body: { pinned: true },
  }), 200);

  // Send @mention with:
  // - replyToId pointing to msg #1 (outside 30-msg window)
  // - quoteSnapshot
  // - [[page:linkedSharedPageId]] (same-space -> MUST be included)
  // - [[page:secretPersonalPageId]] (cross-space -> MUST NOT be leaked)
  // - PNG attachment
  expectStatus(await alice.request(`/api/v1/pages/${discussionPageId}/messages`, {
    method: "POST",
    body: {
      body: `@[agent:${claudeAgentId}:Claude Code] 请结合 [[page:${linkedSharedPageId}]] 和 [[page:${secretPersonalPageId}]] 看看截图`,
      replyToId: firstMsgId,
      quoteBlockId: "blk_1",
      quotePreview: "引用的一句关键话",
      quoteSnapshot: {
        sectionTitle: "核心设计",
        selected: "引用的一句关键话",
        blockText: "完整段落包含引用的一句关键话以及上下文。",
        before: "前一段摘要",
        after: "后一段摘要",
      },
      attachments: [uploadedFile],
    },
  }), 201);

  const runStart = await runner.nextMessage((m) => m.type === "run_start");
  assert.equal(runStart.spaceName, "上下文验证空间");
  assert.deepEqual(runStart.pageBreadcrumb, ["上下文验证空间", "超长讨论页"]);
  assert.equal(runStart.pageKind, "document");
  assert.equal(runStart.pageTruncated, true);
  assert.ok(Number(runStart.pageTotalChars) > 16000);
  assert.ok(String(runStart.pageExcerpt).length <= 16000);

  // Recent chat window capped at <= 30 messages, olderMessageCount > 0, pinned msg #2 rescued!
  const recent = runStart.recentMessages as Json[];
  assert.equal(recent.length, 30);
  assert.equal(Number(runStart.totalMessages), 34);
  assert.equal(Number(runStart.olderMessageCount), 3);
  const pinned = runStart.pinnedMessages as Json[];
  assert.equal(pinned.length, 1);
  assert.equal(pinned[0]!.id, pinnedMsgId);
  assert.match(String(pinned[0]!.text), /已敲定架构共识/);

  // Reply target #1 rescued in full even though it aged out of the 30-message window
  const replyTo = runStart.replyTo as Json;
  assert.ok(replyTo);
  assert.equal(replyTo.id, firstMsgId);
  assert.match(String(replyTo.text), /最早的原始需求/);

  // Quote snapshot delivered completely
  const quote = runStart.quote as Json;
  assert.ok(quote);
  assert.equal(quote.sectionTitle, "核心设计");
  assert.equal(quote.selected, "引用的一句关键话");
  assert.equal(quote.before, "前一段摘要");

  // Linked pages: same-space included, cross-space personal page strictly filtered out!
  const mentionedPages = runStart.mentionedPages as Json[];
  assert.equal(mentionedPages.length, 1);
  assert.equal(mentionedPages[0]!.id, linkedSharedPageId);
  assert.match(String(mentionedPages[0]!.excerpt), /LINKED_SHARED_SPEC_OK/);

  // Attachment includes authenticated downloadUrl usable by delegatedToken
  const attachments = runStart.attachments as Json[];
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0]!.name, "shot.png");
  const dlUrl = String(attachments[0]!.downloadUrl);
  assert.ok(dlUrl.includes("/api/v1/files/"));
  const dlRes = await fetch(dlUrl, {
    headers: { Authorization: `Bearer ${String(runStart.delegatedToken)}` },
  });
  assert.equal(dlRes.status, 200);
  const dlBuf = Buffer.from(await dlRes.arrayBuffer());
  assert.deepEqual(dlBuf, pngBytes);

  // Finish first run cleanly
  runner.sendJson({ type: "run_done", runId: runStart.runId, finalText: "收到文档上下文" });
  await new Promise((r) => setTimeout(r, 60));

  // Database page context: create a database with a status property and a row, then @mention in its chat
  const dbPage = expectStatus(await alice.request("/api/v1/databases", {
    method: "POST",
    body: {
      requestId: "req-db-ctx-1",
      title: "迭代追踪表",
      spaceId,
      database: {
        properties: [
          { id: "prop_status", name: "状态", type: "select", options: ["待办", "进行中", "已完成"] },
        ],
      },
    },
  }), 201);
  const dbId = String(dbPage.id);
  const dbRevision = String(dbPage.revision);
  expectStatus(await alice.request(`/api/v1/databases/${dbId}/rows`, {
    method: "POST",
    body: {
      requestId: "req-db-row-1",
      baseRevision: dbRevision,
      title: "上线本机 Agent 中转",
      properties: { prop_status: "进行中" },
    },
  }), 201);

  expectStatus(await alice.request(`/api/v1/pages/${dbId}/messages`, {
    method: "POST",
    body: { body: `@[agent:${claudeAgentId}:Claude Code] 统计一下当前数据库进度` },
  }), 201);
  const dbRun = await runner.nextMessage((m) => m.type === "run_start");
  assert.equal(dbRun.pageKind, "database");
  assert.match(String(dbRun.pageExcerpt), /迭代追踪表（数据库）/);
  assert.match(String(dbRun.pageExcerpt), /状态\(select\)/);
  assert.match(String(dbRun.pageExcerpt), /上线本机 Agent 中转/);
  assert.match(String(dbRun.pageExcerpt), /状态=进行中/);
  runner.sendJson({ type: "run_done", runId: dbRun.runId, finalText: "收到数据库摘要" });
});

test("device shared token with persistent Agent Profiles: first-class device auth, strict device binding, attribution, scope/access enforcement, and token revoke disconnects runner WS", async (t) => {
  const { server } = await setupServer(t);
  const alice = new Browser(() => server.url);
  expectStatus(await alice.request("/api/auth/register", {
    method: "POST",
    body: { handle: "alice_prof", password: "password123", displayName: "Alice" },
  }), 201);
  const bob = new Browser(() => server.url);
  expectStatus(await bob.request("/api/auth/register", {
    method: "POST",
    body: { handle: "bob_prof", password: "password123", displayName: "Bob" },
  }), 201);

  // 1a. Complete a real first-class device auth request flow (POST /api/v1/auth/requests with deviceId/deviceName -> claim -> approve -> poll).
  const reqRes = await fetch(`${server.url}/api/v1/auth/requests`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Mac-Mini",
      displayName: "Mac-Mini",
      deviceId: "dev_mac_1",
      deviceName: "Mac-Mini",
      access: "write",
    }),
  });
  assert.equal(reqRes.status, 201);
  const reqCreated = (await reqRes.json()) as Json;
  assert.equal(reqCreated.deviceId, "dev_mac_1");
  assert.equal(reqCreated.deviceName, "Mac-Mini");
  const authReqId = String(reqCreated.id);

  const claimed = expectStatus(await alice.request(`/api/auth/requests/${authReqId}/claim`, { method: "POST" }), 200);
  assert.equal((claimed.request as Json).deviceId, "dev_mac_1");
  assert.equal((claimed.request as Json).deviceName, "Mac-Mini");

  const approved = expectStatus(await alice.request(`/api/auth/requests/${authReqId}/approve`, { method: "POST" }), 200);
  assert.equal(approved.deviceId, "dev_mac_1");
  assert.equal(approved.deviceName, "Mac-Mini");
  const deviceTokenId = String(approved.tokenId);

  const polledRes = await fetch(`${server.url}/api/v1/auth/requests/${authReqId}`);
  assert.equal(polledRes.status, 200);
  const polled = (await polledRes.json()) as Json;
  assert.equal(polled.status, "approved");
  assert.equal(polled.deviceId, "dev_mac_1");
  const deviceToken = String(polled.token);
  assert.ok(deviceToken.startsWith("notes_"));

  // Device token itself must carry deviceId in /api/tokens and MUST NOT pollute chat @ mentionable standalone tokens.
  const tokenList = expectStatus(await alice.request("/api/tokens"), 200) as unknown as Json[];
  const devTokDto = tokenList.find((item) => String(item.id) === deviceTokenId);
  assert.equal(devTokDto?.deviceId, "dev_mac_1");
  assert.equal(devTokDto?.deviceName, "Mac-Mini");

  // 1b. Mint standalone plain API token (NO deviceId), another device B token, read-only device A token, personal-only device A token, and Bob's device token.
  const plainApiRes = expectStatus(await alice.request("/api/tokens", {
    method: "POST",
    body: { name: "PlainBot", access: "write" },
  }), 201);
  const plainApiToken = String(plainApiRes.token);

  const otherDeviceRes = expectStatus(await alice.request("/api/tokens", {
    method: "POST",
    body: { name: "MacBook-Air", deviceId: "dev_mac_2", deviceName: "MacBook-Air", access: "write" },
  }), 201);
  const otherDeviceToken = String(otherDeviceRes.token);

  const readDeviceRes = expectStatus(await alice.request("/api/tokens", {
    method: "POST",
    body: { name: "ReadOnly-Mac", deviceId: "dev_mac_1", deviceName: "Mac-Mini", access: "read" },
  }), 201);
  const readDeviceToken = String(readDeviceRes.token);

  const personalOnlyDeviceRes = expectStatus(await alice.request("/api/tokens", {
    method: "POST",
    body: { name: "PersonalOnly-Mac", deviceId: "dev_mac_1", deviceName: "Mac-Mini", access: "write", allowedScopes: ["personal"] },
  }), 201);
  const personalOnlyDeviceToken = String(personalOnlyDeviceRes.token);

  const bobTokRes = expectStatus(await bob.request("/api/tokens", {
    method: "POST",
    body: { name: "Bob-PC", deviceId: "dev_mac_1", deviceName: "Bob-PC", access: "write" },
  }), 201);
  const bobToken = String(bobTokRes.token);

  const apiWith = async (token: string, path: string, init: { method?: string; body?: unknown; profileId?: string } = {}): Promise<Reply> => {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    if (init.profileId) headers["X-HeiNote-Profile"] = init.profileId;
    const res = await fetch(`${server.url}${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const text = await res.text();
    let body: Json = {};
    try { body = text ? JSON.parse(text) as Json : {}; } catch { /* ignore */ }
    return { status: res.status, body, text, headers: res.headers };
  };

  // 2. Plain API token (not bound to any device) CANNOT create profiles (403 device_token_required).
  const plainCreate = await apiWith(plainApiToken, "/api/v1/runners/profiles", {
    method: "POST",
    body: { deviceId: "dev_mac_1", key: "antigravity", displayName: "Antigravity" },
  });
  assert.equal(plainCreate.status, 403);
  assert.equal(plainCreate.body.code, "device_token_required");

  // 2b. Read-only device token CANNOT create a profile (403).
  const readCreate = await apiWith(readDeviceToken, "/api/v1/runners/profiles", {
    method: "POST",
    body: { deviceId: "dev_mac_1", key: "antigravity", displayName: "Antigravity" },
  });
  assert.equal(readCreate.status, 403);

  // 2c. Device B token CANNOT create a profile under Device A's deviceId (403 device_mismatch).
  const mismatchCreate = await apiWith(otherDeviceToken, "/api/v1/runners/profiles", {
    method: "POST",
    body: { deviceId: "dev_mac_1", key: "antigravity", displayName: "Antigravity" },
  });
  assert.equal(mismatchCreate.status, 403);
  assert.equal(mismatchCreate.body.code, "device_mismatch");

  // 3. Create a persistent profile under Device A's device token (201).
  const created1 = expectStatus(await apiWith(deviceToken, "/api/v1/runners/profiles", {
    method: "POST",
    body: {
      deviceId: "dev_mac_1",
      deviceName: "Mac-Mini",
      key: "antigravity",
      displayName: "Antigravity",
      avatar: "preset:gemini",
    },
  }), 201);
  assert.equal(created1.created, true);
  const agyProfile = created1.profile as Json;
  const agyId = String(agyProfile.id);
  assert.ok(agyId.startsWith("ra_"));
  assert.equal(agyProfile.displayName, "Antigravity");
  assert.equal(agyProfile.avatar, "preset:gemini");

  // 4. Idempotent re-claim with a drifted name ("AGY") MUST preserve original displayName unless update=true.
  const reclaimed = expectStatus(await apiWith(deviceToken, "/api/v1/runners/profiles", {
    method: "POST",
    body: {
      deviceId: "dev_mac_1",
      key: "antigravity",
      displayName: "AGY",
      avatar: "preset:gpt",
    },
  }), 200);
  assert.equal(reclaimed.created, false);
  assert.equal((reclaimed.profile as Json).id, agyId);
  assert.equal((reclaimed.profile as Json).displayName, "Antigravity");
  assert.equal((reclaimed.profile as Json).avatar, "preset:gemini");

  // 5. Explicit update=true updates the persistent profile in place under the same stable ID.
  const updated = expectStatus(await apiWith(deviceToken, "/api/v1/runners/profiles", {
    method: "POST",
    body: {
      deviceId: "dev_mac_1",
      key: "antigravity",
      displayName: "斑斑·丰",
      update: true,
    },
  }), 200);
  assert.equal((updated.profile as Json).id, agyId);
  assert.equal((updated.profile as Json).displayName, "斑斑·丰");

  // 6a. Device B token attempting runner WS hello claiming Device A's deviceId MUST be rejected with device_mismatch.
  const wrongRunner = await openWs(server.url, otherDeviceToken);
  t.after(() => wrongRunner.ws.close());
  wrongRunner.sendJson({
    type: "hello",
    deviceId: "dev_mac_1",
    deviceName: "Spoofed-Mac",
    platform: "darwin/arm64",
    cliVersion: "0.1.133",
    agents: [],
  });
  const wrongErr = await wrongRunner.nextMessage((m) => m.type === "error");
  assert.equal(wrongErr.code, "device_mismatch");

  // 6b. Connect `agent serve` from Device A with `antigravity` -> MUST unify onto the exact same ra_ ID!
  const runner = await openWs(server.url, deviceToken);
  t.after(() => runner.ws.close());
  runner.sendJson({
    type: "hello",
    deviceId: "dev_mac_1",
    deviceName: "Mac-Mini",
    platform: "darwin/arm64",
    cliVersion: "0.1.133",
    agents: [
      { key: "antigravity", adapter: "antigravity", name: "Antigravity", protocol: "acp" },
    ],
  });
  const welcome = await runner.nextMessage((m) => m.type === "welcome");
  const reported = (welcome.agents as Json[])[0]!;
  assert.equal(reported.id, agyId, "CLI profile and runner agent must unify onto one stable ID");
  assert.equal(reported.displayName, "斑斑·丰", "runner hello must preserve user/profile displayName");

  // Chat agent discovery lists the runner agent (ra_...) and plain API token, NOT the raw device token itself.
  const chatAgents = expectStatus(await alice.request("/api/v1/agents"), 200);
  const listedIds = ((chatAgents.agents as Json[]) ?? []).map((a) => String(a.tokenId));
  assert.ok(listedIds.includes(agyId), "runner agent should appear in chat agents");
  assert.ok(!listedIds.includes(deviceTokenId), "device token itself must not pollute chat @ mention list");

  // 7. Create a page & post a chat message with X-HeiNote-Profile -> attribution uses profile, audit stays on device token.
  const pageRes = expectStatus(await apiWith(deviceToken, "/api/v1/pages", {
    method: "POST",
    profileId: agyId,
    body: { title: "设备共享令牌测试页", markdown: "由持久 Profile 创建" },
  }), 201);
  const pageId = String(pageRes.id);

  // Page checkpoint / versions record author as profile displayName & avatar
  const checkpoint = expectStatus(await apiWith(deviceToken, `/api/v1/pages/${pageId}/checkpoint`, {
    method: "POST",
    profileId: agyId,
    body: { summary: "profile checkpoint" },
  }), 200);
  assert.equal(checkpoint.author_name, "斑斑·丰");
  assert.equal(checkpoint.author_avatar_url, "preset:gemini");
  const versions = expectStatus(await apiWith(deviceToken, `/api/v1/pages/${pageId}/versions`), 200);
  const versionList = (Array.isArray(versions) ? versions : (versions.versions as Json[])) ?? [];
  assert.ok(versionList.some((v) => String(v.author_name) === "斑斑·丰"), `expected version author_name '斑斑·丰', got ${JSON.stringify(versionList)}`);

  // Chat message carries profile's ra_ ID, displayName, and avatar
  const msg = expectStatus(await apiWith(deviceToken, `/api/v1/pages/${pageId}/messages`, {
    method: "POST",
    profileId: agyId,
    body: { body: "你好，这是斑斑·丰用共享设备令牌发的消息" },
  }), 201);
  assert.equal((msg.author as Json).tokenId, agyId);
  assert.equal((msg.author as Json).name, "斑斑·丰");
  assert.equal((msg.author as Json).avatarUrl, "preset:gemini");

  // Device token's audit trail (`token_events`) still records the write under the parent device token!
  const tokenEvents = expectStatus(await alice.request(`/api/tokens/${deviceTokenId}/activity`), 200);
  const evList = Array.isArray(tokenEvents) ? tokenEvents : ((tokenEvents.events as Json[]) ?? []);
  assert.ok(evList.some((e) => String(e.pageId) === pageId && String(e.action) === "create"), "device token audit events must include profile writes");

  // 8. Security boundaries:
  // 8a. Plain API token (no deviceId) CANNOT spoof ANY device's Profile via X-HeiNote-Profile (403 device_token_required)!
  const plainSpoof = await apiWith(plainApiToken, "/api/v1/pages", { profileId: agyId });
  assert.equal(plainSpoof.status, 403);
  assert.equal(plainSpoof.body.code, "device_token_required");

  // 8b. Device B token CANNOT use Device A's Profile even under the same user account (400 invalid_profile)!
  const crossDevice = await apiWith(otherDeviceToken, "/api/v1/pages", { profileId: agyId });
  assert.equal(crossDevice.status, 400);
  assert.equal(crossDevice.body.code, "invalid_profile");

  // 8c. Unknown / arbitrary string profile ID is rejected (no ad-hoc free-text spoofing).
  const bogus = await apiWith(deviceToken, "/api/v1/pages", { profileId: "ad-hoc-agent-name" });
  assert.equal(bogus.status, 400);
  assert.equal(bogus.body.code, "invalid_profile");

  // 8d. Cross-user profile ID is rejected (Bob cannot use Alice's ra_ ID even with same deviceId string).
  const crossUser = await apiWith(bobToken, "/api/v1/pages", { profileId: agyId });
  assert.equal(crossUser.status, 400);
  assert.equal(crossUser.body.code, "invalid_profile");

  // 8e. Read-only device token with same-device profile ID can GET but still CANNOT write (403).
  const readGet = await apiWith(readDeviceToken, `/api/v1/pages/${pageId}`, { profileId: agyId });
  assert.equal(readGet.status, 200);
  const readWrite = await apiWith(readDeviceToken, "/api/v1/pages", {
    method: "POST",
    profileId: agyId,
    body: { title: "should fail" },
  });
  assert.equal(readWrite.status, 403);

  // 8f. Scope-restricted device token with valid profile ID still CANNOT cross into a shared space (403).
  const sharedSpace = expectStatus(await alice.request("/api/spaces", {
    method: "POST",
    body: { name: "隔离空间" },
  }), 201);
  const sharedSpaceId = String(sharedSpace.spaceId ?? sharedSpace.id);
  const scopeDenied = await apiWith(personalOnlyDeviceToken, "/api/v1/pages", {
    method: "POST",
    profileId: agyId,
    body: { title: "越界测试", spaceId: sharedSpaceId },
  });
  assert.equal(scopeDenied.status, 403);

  // 9. Revoking the device token IMMEDIATELY disconnects its live runner WebSocket!
  const closedPromise = new Promise<void>((resolve) => {
    if (runner.ws.readyState === WebSocket.CLOSED) { resolve(); return; }
    runner.ws.once("close", () => resolve());
  });
  expectStatus(await alice.request(`/api/tokens/${deviceTokenId}`, { method: "DELETE" }), 200);
  await Promise.race([
    closedPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("runner WS was not disconnected after token revoke")), 3000)),
  ]);
  const afterRevoke = expectStatus(await alice.request("/api/v1/runners"), 200);
  assert.equal((afterRevoke.devices as Json[]).length, 0, "revoked device token must have 0 online runner devices");
});
