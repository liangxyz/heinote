import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { startServer } from "../server/index.ts";

// ITEM-84 acceptance: user governance (create, reset password, revoke sessions,
// disable/enable across auth/session/token), login & activity telemetry,
// team admin actions, analytics pivot, dynamic registration setting & audit logs.
type Json = any;
type RunningServer = Awaited<ReturnType<typeof startServer>>;
interface Reply { status: number; body: Json; headers: Headers }
interface RequestOptions { method?: string; body?: unknown; token?: string; raw?: BodyInit; contentType?: string; headers?: Record<string, string> }

class Browser {
  cookie = "";
  constructor(private readonly serverUrl: () => string) {}

  async request(path: string, options: RequestOptions = {}): Promise<Reply> {
    const headers: Record<string, string> = {
      Origin: this.serverUrl(),
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36",
      ...options.headers,
    };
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
    const response = await fetch(`${this.serverUrl()}${path}`, { method: options.method ?? "GET", headers, body, redirect: "manual" });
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
    const text = await response.text();
    let parsed: Json = null;
    if (text) parsed = JSON.parse(text);
    return { status: response.status, body: parsed, headers: response.headers };
  }
}

function status(reply: Reply, expected: number): Json {
  assert.equal(reply.status, expected, typeof reply.body === "object" ? JSON.stringify(reply.body) : String(reply.body));
  return reply.body;
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "heinote-admin-gov-"));
  let server: RunningServer | undefined = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1", serveStatic: false });
  t.after(async () => {
    await server?.close();
    const target = resolve(directory);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(basename(target).startsWith("heinote-admin-gov-"));
    await rm(target, { recursive: true, force: true });
  });
  return {
    directory,
    browser: () => new Browser(() => server!.url),
    async restart() {
      await server!.close();
      server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1", serveStatic: false });
    },
  };
}

const password = "Admin-Gov-Password-2026!";

async function register(browser: Browser, handle: string): Promise<Json> {
  const res = status(await browser.request("/api/auth/register", {
    method: "POST",
    body: { handle, displayName: handle.toUpperCase(), password },
  }), 201);
  return res.user;
}

test("ITEM-84: user governance lifecycle (create, reset password, revoke sessions, disable/enable)", async (t) => {
  const fx = await fixture(t);
  const admin = fx.browser();
  const adminUser = await register(admin, "boss");

  // 1. Admin creates a new user with auto-generated temp password.
  const created = status(await admin.request("/api/admin/users", {
    method: "POST",
    body: { handle: "alice", displayName: "Alice Lin", siteRole: "user" },
  }), 201);
  assert.equal(created.user.handle, "alice");
  assert.ok(typeof created.tempPassword === "string" && created.tempPassword.length >= 12);

  // New user logs in with temp password and creates an Agent token.
  const alice = fx.browser();
  status(await alice.request("/api/auth/login", {
    method: "POST",
    body: { handle: "alice", password: created.tempPassword },
  }), 200);
  const minted = status(await alice.request("/api/tokens", {
    method: "POST",
    body: { name: "alice-bot", access: "write" },
  }), 201);
  const aliceToken = minted.token as string;
  // Agent hits /api/v1/spaces so agent activity is recorded.
  status(await alice.request("/api/v1/spaces", { token: aliceToken }), 200);

  // Non-admin cannot access any admin routes.
  status(await alice.request("/api/admin/analytics"), 403);
  status(await alice.request("/api/admin/settings"), 403);
  status(await alice.request("/api/admin/audit-logs"), 403);
  status(await alice.request(`/api/admin/users/${created.user.id}`), 403);

  // User detail shows login event, active session, token, and timestamps.
  const detail = status(await admin.request(`/api/admin/users/${created.user.id}`), 200);
  assert.ok(detail.user.lastLoginAt);
  assert.ok(detail.user.lastActiveAt);
  assert.equal(detail.sessions.length, 1);
  assert.equal(detail.tokens.length, 1);
  assert.equal(detail.recentLogins.length, 1);
  assert.equal(detail.recentLogins[0].method, "password");

  // 2. Revoke sessions forces re-login immediately.
  const revoked = status(await admin.request(`/api/admin/users/${created.user.id}/revoke-sessions`, { method: "POST" }), 200);
  assert.equal(revoked.revokedCount, 1);
  assert.equal(status(await alice.request("/api/session"), 200).user, null);

  // Re-login then reset password -> old session cleared and new temp password works.
  status(await alice.request("/api/auth/login", {
    method: "POST",
    body: { handle: "alice", password: created.tempPassword },
  }), 200);
  const reset = status(await admin.request(`/api/admin/users/${created.user.id}/reset-password`, {
    method: "POST",
    body: {},
  }), 200);
  assert.ok(typeof reset.tempPassword === "string" && reset.tempPassword !== created.tempPassword);
  assert.equal(reset.revokedSessions, 1);
  assert.equal(status(await alice.request("/api/session"), 200).user, null);
  status(await alice.request("/api/auth/login", {
    method: "POST",
    body: { handle: "alice", password: created.tempPassword },
  }), 401);
  status(await alice.request("/api/auth/login", {
    method: "POST",
    body: { handle: "alice", password: reset.tempPassword },
  }), 200);

  // 3. Cannot disable self or demote last active admin.
  status(await admin.request(`/api/admin/users/${adminUser.id}`, {
    method: "PATCH",
    body: { disabled: true },
  }), 409);

  // Disable Alice -> kills browser session, blocks login AND blocks Agent Bearer token.
  const disabledUser = status(await admin.request(`/api/admin/users/${created.user.id}`, {
    method: "PATCH",
    body: { disabled: true },
  }), 200);
  assert.equal(disabledUser.disabled, true);
  assert.ok(disabledUser.disabledAt);
  assert.equal(status(await alice.request("/api/session"), 200).user, null);
  const loginBlocked = status(await alice.request("/api/auth/login", {
    method: "POST",
    body: { handle: "alice", password: reset.tempPassword },
  }), 403);
  assert.equal(loginBlocked.code, "account_disabled");
  const tokenBlocked = status(await alice.request("/api/v1/spaces", { token: aliceToken }), 403);
  assert.equal(tokenBlocked.code, "account_disabled");

  // Re-enable Alice -> login & Agent token work again.
  const enabledUser = status(await admin.request(`/api/admin/users/${created.user.id}`, {
    method: "PATCH",
    body: { disabled: false },
  }), 200);
  assert.equal(enabledUser.disabled, false);
  status(await alice.request("/api/auth/login", {
    method: "POST",
    body: { handle: "alice", password: reset.tempPassword },
  }), 200);
  status(await alice.request("/api/v1/spaces", { token: aliceToken }), 200);

  // Audit logs captured all governance operations.
  const logs = status(await admin.request("/api/admin/audit-logs?action=user."), 200);
  const actions = logs.map((l: Json) => l.action);
  assert.ok(actions.includes("user.create"));
  assert.ok(actions.includes("user.revoke_sessions"));
  assert.ok(actions.includes("user.reset_password"));
  assert.ok(actions.includes("user.disable"));
  assert.ok(actions.includes("user.enable"));
});

test("ITEM-84: team governance, analytics pivot, and dynamic registration switch persist across restart", async (t) => {
  const fx = await fixture(t);
  const admin = fx.browser();
  await register(admin, "owner");
  const bob = fx.browser();
  const bobUser = await register(bob, "bob");

  // Create a team KB, a memo, a todo, and upload an attachment.
  const kb = status(await admin.request("/api/knowledge-bases", {
    method: "POST",
    body: { requestId: randomUUID(), name: "产品研发库", description: "核心文档" },
  }), 201);
  status(await admin.request("/api/v1/memos", {
    method: "POST",
    body: { markdown: "一条测试闪念 #admin" },
  }), 201);
  status(await admin.request("/api/v1/todos", {
    method: "POST",
    body: { title: "完成管理员后台测试" },
  }), 201);
  status(await admin.request(`/api/files/${encodeURIComponent(kb.spaceId)}?path=report.pdf`, {
    method: "PUT",
    raw: Buffer.alloc(16_384, 65),
    contentType: "application/pdf",
  }), 200);

  // Team detail reports members & assets.
  const teamDetail = status(await admin.request(`/api/admin/teams/${kb.spaceId}`), 200);
  assert.equal(teamDetail.members.length, 1);
  assert.equal(teamDetail.assets.files, 1);
  assert.equal(teamDetail.assets.fileBytes, 16_384);
  assert.ok(teamDetail.assets.documents >= 1);

  // Admin archives KB and transfers ownership to bob.
  const archived = status(await admin.request(`/api/admin/teams/${kb.spaceId}`, {
    method: "PATCH",
    body: { archived: true },
  }), 200);
  assert.equal(archived.archived, true);

  const transferred = status(await admin.request(`/api/admin/teams/${kb.spaceId}`, {
    method: "PATCH",
    body: { ownerId: bobUser.id, archived: false },
  }), 200);
  assert.equal(transferred.ownerId, bobUser.id);
  assert.equal(transferred.archived, false);
  assert.equal(transferred.memberCount, 2);

  // Analytics pivot returns consistent series, content, storage, and largest files.
  const analytics7 = status(await admin.request("/api/admin/analytics?days=7"), 200);
  assert.equal(analytics7.days, 7);
  assert.equal(analytics7.activitySeries.length, 7);
  assert.equal(analytics7.userBreakdown.total, 2);
  assert.ok(analytics7.userBreakdown.active7d >= 2);
  assert.ok(analytics7.contentBreakdown.memos >= 1);
  assert.ok(analytics7.contentBreakdown.todosActive >= 1);
  assert.ok(analytics7.storageBreakdown.filesBytes >= 16_384);
  assert.equal(analytics7.storageBreakdown.largestFiles[0].fileName, "report.pdf");
  assert.equal(analytics7.storageBreakdown.largestFiles[0].ownerKind, "kb");

  // Overview includes enhanced telemetry fields while keeping legacy fields.
  const overview = status(await admin.request("/api/admin/overview"), 200);
  assert.equal(overview.users, 2);
  assert.ok(overview.activeUsers.dau >= 2);
  assert.ok(overview.content.memos >= 1);
  assert.equal(overview.registrationOpen, true);

  // Dynamic registration toggle blocks public signup and persists across server restart.
  const closed = status(await admin.request("/api/admin/settings", {
    method: "PATCH",
    body: { registrationOpen: false },
  }), 200);
  assert.equal(closed.registrationOpen, false);
  assert.ok(closed.runtime.schemaVersion >= 15);

  const stranger = fx.browser();
  status(await stranger.request("/api/auth/register", {
    method: "POST",
    body: { handle: "stranger", displayName: "Stranger", password },
  }), 403);

  await fx.restart();
  const afterRestart = status(await fx.browser().request("/api/session"), 200);
  assert.equal(afterRestart.registrationOpen, false);
  status(await stranger.request("/api/auth/register", {
    method: "POST",
    body: { handle: "stranger2", displayName: "Stranger 2", password },
  }), 403);
});

test("ITEM-84-1: adminRead token grants read-only /api/v1/admin/* access while blocking non-admins and writes", async (t) => {
  const fx = await fixture(t);
  const admin = fx.browser();
  const adminUser = await register(admin, "opsadmin");
  const member = fx.browser();
  const memberUser = await register(member, "normaluser");

  // Create a team KB so team detail endpoint has real data.
  const kb = status(await admin.request("/api/knowledge-bases", {
    method: "POST",
    body: { requestId: randomUUID(), name: "运维测试库", description: "" },
  }), 201);

  // Non-admin cannot mint a token with adminRead=true or toggle it on.
  status(await member.request("/api/tokens", {
    method: "POST",
    body: { name: "bad-bot", access: "read", adminRead: true },
  }), 403);
  const memberTok = status(await member.request("/api/tokens", {
    method: "POST",
    body: { name: "member-bot", access: "read" },
  }), 201);
  assert.equal(memberTok.adminRead, false);
  status(await member.request(`/api/tokens/${memberTok.id}`, {
    method: "PATCH",
    body: { adminRead: true },
  }), 403);

  // Admin token WITHOUT adminRead is rejected on /api/v1/admin/*.
  const plainAdminTok = status(await admin.request("/api/tokens", {
    method: "POST",
    body: { name: "content-bot", access: "write" },
  }), 201);
  assert.equal(plainAdminTok.adminRead, false);
  const denied = status(await admin.request("/api/v1/admin/overview", { token: plainAdminTok.token }), 403);
  assert.equal(denied.code, "admin_read_required");

  // Enable adminRead on the token -> all 8 read-only /api/v1/admin/* endpoints succeed.
  const upgraded = status(await admin.request(`/api/tokens/${plainAdminTok.id}`, {
    method: "PATCH",
    body: { adminRead: true },
  }), 200);
  assert.equal(upgraded.adminRead, true);

  const ov = status(await admin.request("/api/v1/admin/overview", { token: plainAdminTok.token }), 200);
  assert.equal(ov.users, 2);
  const an = status(await admin.request("/api/v1/admin/analytics?days=7", { token: plainAdminTok.token }), 200);
  assert.equal(an.days, 7);
  const usersList = status(await admin.request("/api/v1/admin/users", { token: plainAdminTok.token }), 200);
  assert.equal(usersList.length, 2);
  const userDetail = status(await admin.request(`/api/v1/admin/users/${memberUser.id}`, { token: plainAdminTok.token }), 200);
  assert.equal(userDetail.user.handle, "normaluser");
  const teamsList = status(await admin.request("/api/v1/admin/teams", { token: plainAdminTok.token }), 200);
  assert.equal(teamsList.length, 1);
  const teamDetail = status(await admin.request(`/api/v1/admin/teams/${kb.spaceId}`, { token: plainAdminTok.token }), 200);
  assert.equal(teamDetail.team.name, "运维测试库");
  const siteSettings = status(await admin.request("/api/v1/admin/settings", { token: plainAdminTok.token }), 200);
  assert.equal(siteSettings.registrationOpen, true);
  const auditLogs = status(await admin.request("/api/v1/admin/audit-logs?limit=10", { token: plainAdminTok.token }), 200);
  assert.ok(Array.isArray(auditLogs));

  // Admin write endpoints remain strictly blocked for Bearer tokens even with adminRead=true.
  status(await admin.request("/api/admin/settings", {
    method: "PATCH",
    token: plainAdminTok.token,
    body: { registrationOpen: false },
  }), 403);
  status(await admin.request(`/api/admin/users/${memberUser.id}`, {
    method: "PATCH",
    token: plainAdminTok.token,
    body: { disabled: true },
  }), 403);
  status(await admin.request("/api/v1/admin/settings", {
    method: "PATCH",
    token: plainAdminTok.token,
    body: { registrationOpen: false },
  }), 404);

  // Turning off adminRead immediately revokes access.
  status(await admin.request(`/api/tokens/${plainAdminTok.id}`, {
    method: "PATCH",
    body: { adminRead: false },
  }), 200);
  status(await admin.request("/api/v1/admin/overview", { token: plainAdminTok.token }), 403);

  // Promoting member -> minting adminRead token -> demoting member immediately revokes access.
  status(await admin.request(`/api/admin/users/${memberUser.id}`, {
    method: "PATCH",
    body: { siteRole: "admin" },
  }), 200);
  const promotedTok = status(await member.request("/api/tokens", {
    method: "POST",
    body: { name: "ops-read-bot", access: "read", adminRead: true },
  }), 201);
  assert.equal(promotedTok.adminRead, true);
  status(await member.request("/api/v1/admin/overview", { token: promotedTok.token }), 200);

  // Demote member back to regular user -> adminRead token immediately denied.
  status(await admin.request(`/api/admin/users/${memberUser.id}`, {
    method: "PATCH",
    body: { siteRole: "user" },
  }), 200);
  assert.ok(adminUser.id);
  status(await member.request("/api/v1/admin/overview", { token: promotedTok.token }), 403);
});

test("Password reset clears login rate limit and login accepts @handle formatting", async (t) => {
  const fx = await fixture(t);
  const admin = fx.browser();
  await register(admin, "rootadmin");

  const created = status(await admin.request("/api/admin/users", {
    method: "POST",
    body: { handle: "forgetful", displayName: "忘密码用户" },
  }), 201);

  const user = fx.browser();
  // Exhaust the 15-attempt per-handle login rate limit with wrong passwords.
  for (let i = 0; i < 15; i += 1) {
    status(await user.request("/api/auth/login", {
      method: "POST",
      body: { handle: "forgetful", password: `wrong-password-${i}` },
    }), 401);
  }
  const blocked = status(await user.request("/api/auth/login", {
    method: "POST",
    body: { handle: "forgetful", password: created.tempPassword },
  }), 429);
  assert.equal(blocked.code, "rate_limited");

  // Extra blocked retries must not burn the shared IP bucket for other users.
  for (let i = 0; i < 50; i += 1) {
    status(await user.request("/api/auth/login", {
      method: "POST",
      body: { handle: "forgetful", password: "still-wrong-password" },
    }), 429);
  }

  // Admin resets password -> user can immediately log in with the new temp password
  // even if they paste the handle with `@`, spaces, or uppercase letters.
  const reset = status(await admin.request(`/api/admin/users/${created.user.id}/reset-password`, {
    method: "POST",
    body: {},
  }), 200);
  assert.ok(typeof reset.tempPassword === "string" && reset.tempPassword.length >= 16);

  const signedIn = status(await user.request("/api/auth/login", {
    method: "POST",
    body: { handle: "  @Forgetful  ", password: reset.tempPassword },
  }), 200);
  assert.equal(signedIn.user.handle, "forgetful");

  // Successful login resets per-handle failed counter so subsequent logouts/logins work cleanly.
  status(await user.request("/api/auth/logout", { method: "POST" }), 200);
  for (let i = 0; i < 14; i += 1) {
    status(await user.request("/api/auth/login", {
      method: "POST",
      body: { handle: "forgetful", password: `wrong-again-${i}` },
    }), 401);
  }
  status(await user.request("/api/auth/login", {
    method: "POST",
    body: { handle: "@forgetful", password: reset.tempPassword },
  }), 200);
  status(await user.request("/api/auth/logout", { method: "POST" }), 200);
  status(await user.request("/api/auth/login", {
    method: "POST",
    body: { handle: "forgetful", password: reset.tempPassword },
  }), 200);
});
