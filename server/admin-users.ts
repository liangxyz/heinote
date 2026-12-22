import type { Express, Request, Response } from "express";
import { z } from "zod";
import { LIMIT_BYTES, TEAM_LIMIT } from "./quotas.ts";
import { fail, id, type Store } from "./store.ts";
import {
  buildUserStats,
  formatAdminUser,
  generateTempPassword,
  githubLoginsByUser,
  hasTable,
  loadPageMetas,
  sessionCountsByUser,
  tokenCountsByUser,
  type AdminContext,
} from "./admin.ts";

const text = (value: unknown) => (typeof value === "string" ? value : "");
const currentTime = () => new Date().toISOString();

const handleSchema = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_.-]{1,39}$/, "用户名需为 2–40 位小写字母、数字或 ._-，且以字母或数字开头。");
const displayNameSchema = z.string().trim().min(1, "显示名称不能为空。").max(100, "显示名称不能超过 100 字。");
const passwordSchema = z.string().min(10, "密码至少需要 10 位。").max(256);

const limitInput = z.object({
  storageLimit: z.union([LIMIT_BYTES, z.null()]).optional(),
  teamCreationLimit: z.union([TEAM_LIMIT, z.null()]).optional(),
}).refine((input) => input.storageLimit !== undefined || input.teamCreationLimit !== undefined, "请提供限额修改。");

function buildUserAssets(store: Store, userId: string) {
  const ownedShareScopes = store.all(
    "SELECT s.id FROM spaces s LEFT JOIN knowledge_bases k ON k.space_id=s.id WHERE s.owner_id=? AND k.space_id IS NULL",
    userId,
  ).map((r) => String(r.id));
  const userScopes = new Set([`user:${userId}`, ...ownedShareScopes]);

  const assets = {
    documents: 0,
    databases: 0,
    apps: 0,
    memos: 0,
    todosActive: 0,
    todosCompleted: 0,
    trashed: 0,
    shares: Number(store.one("SELECT count(*) AS n FROM shares WHERE user_id=?", userId)?.n ?? 0),
    files: 0,
    fileBytes: 0,
  };
  for (const p of loadPageMetas(store)) {
    if (!userScopes.has(p.scope) || p.purging) continue;
    if (p.archived) { assets.trashed++; continue; }
    if (p.kind === "database") assets.databases++;
    else if (p.kind === "app") assets.apps++;
    else if (p.kind === "memo") assets.memos++;
    else if (p.kind === "todo") {
      if (p.completedAt) assets.todosCompleted++;
      else assets.todosActive++;
    } else assets.documents++;
  }
  const scopeList = [...userScopes];
  const marks = scopeList.map(() => "?").join(",");
  const fileAgg = store.one(
    `SELECT count(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM files WHERE scope IN (${marks})`,
    ...scopeList,
  );
  assets.files = Number(fileAgg?.n ?? 0);
  assets.fileBytes = Number(fileAgg?.bytes ?? 0);
  return assets;
}

function buildUserDetailPayload(store: Store, userId: string) {
  const row = store.one("SELECT * FROM users WHERE id=?", userId);
  if (!row) fail(404, "用户不存在。", "not_found");
  const base = formatAdminUser(store, row, {
    github: githubLoginsByUser(store),
    sessions: sessionCountsByUser(store),
    tokens: tokenCountsByUser(store),
    stats: buildUserStats(store),
  });
  const assets = buildUserAssets(store, userId);

  const teams = store.all(
    `SELECT s.id AS space_id, s.name, m.role, k.archived, k.created_at
     FROM members m
     JOIN spaces s ON s.id = m.space_id
     JOIN knowledge_bases k ON k.space_id = s.id
     WHERE m.user_id = ?
     ORDER BY s.name`,
    userId,
  ).map((t) => ({
    spaceId: String(t.space_id),
    name: String(t.name),
    role: String(t.role),
    archived: Number(t.archived) !== 0,
    createdAt: String(t.created_at),
  }));

  const sessions = store.all(
    `SELECT created_at, last_seen_at, expires, user_agent
     FROM sessions
     WHERE user_id=? AND expires>? AND token_id IS NULL
     ORDER BY COALESCE(last_seen_at, created_at) DESC, expires DESC
     LIMIT 20`,
    userId,
    Date.now(),
  ).map((s) => ({
    createdAt: s.created_at == null ? null : String(s.created_at),
    lastSeenAt: s.last_seen_at == null ? null : String(s.last_seen_at),
    expiresAt: new Date(Number(s.expires)).toISOString(),
    userAgent: s.user_agent == null ? "" : String(s.user_agent),
  }));

  const mcpTokenIds = new Set(
    hasTable(store, "oauth_grants")
      ? store.all("SELECT token_id FROM oauth_grants").map((r) => String(r.token_id))
      : [],
  );
  const tokens = store.all(
    `SELECT id, name, display_name, access, created_at, last_used_at, webhook_enabled, webhook_paused_reason, webhook_last_status
     FROM tokens
     WHERE user_id=?
     ORDER BY COALESCE(last_used_at, created_at) DESC`,
    userId,
  ).map((t) => {
    const tid = String(t.id);
    return {
      id: tid,
      name: String(t.name),
      displayName: t.display_name == null ? String(t.name) : String(t.display_name),
      access: String(t.access) as "read" | "write",
      createdAt: String(t.created_at),
      lastUsedAt: t.last_used_at == null ? null : String(t.last_used_at),
      isMcp: mcpTokenIds.has(tid),
      webhookEnabled: Number(t.webhook_enabled ?? 0) !== 0,
      webhookPausedReason: t.webhook_paused_reason == null ? null : String(t.webhook_paused_reason),
      webhookLastStatus: t.webhook_last_status == null ? null : Number(t.webhook_last_status),
    };
  });

  const recentLogins = store.all(
    `SELECT id, method, ip, user_agent, created_at
     FROM login_events
     WHERE user_id=?
     ORDER BY created_at DESC
     LIMIT 10`,
    userId,
  ).map((e) => ({
    id: String(e.id),
    method: String(e.method),
    ip: String(e.ip ?? ""),
    userAgent: String(e.user_agent ?? ""),
    createdAt: String(e.created_at),
  }));

  return { user: base, assets, teams, sessions, tokens, recentLogins };
}

async function handleCreateUser(ctx: AdminContext, req: Request, res: Response): Promise<void> {
  const { store, admin, tracker, passwordHash } = ctx;
  const who = admin(req);
  const input = z.object({
    handle: handleSchema,
    displayName: displayNameSchema,
    password: passwordSchema.optional(),
    siteRole: z.enum(["admin", "user"]).default("user"),
  }).parse(req.body);

  if (store.one("SELECT id FROM users WHERE handle=?", input.handle)) {
    fail(409, "此用户名已注册。", "conflict");
  }
  const rawPassword = input.password ?? generateTempPassword(16);
  const encoded = await passwordHash(rawPassword);
  const userId = id();
  store.transaction(() => {
    if (store.one("SELECT id FROM users WHERE handle=?", input.handle)) {
      fail(409, "此用户名已注册。", "conflict");
    }
    store.db.prepare(
      "INSERT INTO users(id,handle,display_name,password,site_role,created_at) VALUES(?,?,?,?,?,?)",
    ).run(userId, input.handle, input.displayName, encoded, input.siteRole, currentTime());
  });
  tracker.audit(who, "user.create", "user", userId, `@${input.handle}`, `角色=${input.siteRole}`);
  const row = store.one("SELECT * FROM users WHERE id=?", userId)!;
  res.status(201).json({
    user: formatAdminUser(store, row),
    tempPassword: input.password ? undefined : rawPassword,
  });
}

function handlePatchUser(ctx: AdminContext, req: Request, res: Response): void {
  const { store, admin, tracker } = ctx;
  const who = admin(req);
  const input = z.object({
    siteRole: z.enum(["admin", "user"]).optional(),
    disabled: z.boolean().optional(),
  }).refine((v) => v.siteRole !== undefined || v.disabled !== undefined, "请提供要修改的字段。").parse(req.body);

  const targetId = text(req.params.id);
  const targetRow = store.one("SELECT * FROM users WHERE id=?", targetId);
  if (!targetRow) fail(404, "用户不存在。", "not_found");

  let disabledChangedToTrue = false;
  const details: string[] = [];

  store.transaction(() => {
    const row = store.one("SELECT * FROM users WHERE id=?", targetId);
    if (!row) fail(404, "用户不存在。", "not_found");
    const currentRole = String(row.site_role) as "admin" | "user";
    const currentDisabled = Number(row.disabled ?? 0) !== 0;
    const nextRole = input.siteRole ?? currentRole;
    const nextDisabled = input.disabled ?? currentDisabled;

    if (nextDisabled && targetId === who.user.id) {
      fail(409, "不能停用当前正在操作的管理员账号。", "conflict");
    }

    const wasActiveAdmin = currentRole === "admin" && !currentDisabled;
    const willBeActiveAdmin = nextRole === "admin" && !nextDisabled;
    if (wasActiveAdmin && !willBeActiveAdmin) {
      const activeAdmins = Number(
        store.one("SELECT count(*) AS count FROM users WHERE site_role='admin' AND COALESCE(disabled,0)=0")?.count ?? 0,
      );
      if (activeAdmins <= 1) {
        fail(409, "至少保留一位活跃站点管理员。", "conflict");
      }
    }

    if (input.siteRole !== undefined && input.siteRole !== currentRole) {
      store.db.prepare("UPDATE users SET site_role=? WHERE id=?").run(input.siteRole, targetId);
      details.push(`角色 ${currentRole} → ${input.siteRole}`);
    }
    if (input.disabled !== undefined && input.disabled !== currentDisabled) {
      const disabledAt = input.disabled ? currentTime() : null;
      store.db.prepare("UPDATE users SET disabled=?, disabled_at=? WHERE id=?").run(input.disabled ? 1 : 0, disabledAt, targetId);
      if (input.disabled) {
        store.db.prepare("DELETE FROM sessions WHERE user_id=?").run(targetId);
        disabledChangedToTrue = true;
        details.push("账号已停用并清除会话");
      } else {
        details.push("账号已恢复");
      }
    }
  });

  if (disabledChangedToTrue) {
    store.collaboration.notifyPermissionChange({ userId: targetId });
  }
  if (details.length) {
    const action = input.disabled !== undefined ? (input.disabled ? "user.disable" : "user.enable") : "user.role";
    tracker.audit(who, action, "user", targetId, `@${String(targetRow.handle)}`, details.join("；"));
  }
  res.json(formatAdminUser(store, store.one("SELECT * FROM users WHERE id=?", targetId)!));
}

function handleRevokeUserSessions(ctx: AdminContext, req: Request, res: Response): void {
  const { store, admin, tracker } = ctx;
  const who = admin(req);
  const targetId = text(req.params.id);
  const targetRow = store.one("SELECT * FROM users WHERE id=?", targetId);
  if (!targetRow) fail(404, "用户不存在。", "not_found");
  const removed = store.transaction(() => {
    const count = Number(store.one("SELECT count(*) AS n FROM sessions WHERE user_id=?", targetId)?.n ?? 0);
    store.db.prepare("DELETE FROM sessions WHERE user_id=?").run(targetId);
    return count;
  });
  store.collaboration.notifyPermissionChange({ userId: targetId });
  tracker.audit(who, "user.revoke_sessions", "user", targetId, `@${String(targetRow.handle)}`, `吊销 ${removed} 个会话`);
  res.json({ ok: true, revokedCount: removed });
}

async function handleResetUserPassword(ctx: AdminContext, req: Request, res: Response): Promise<void> {
  const { store, admin, tracker, passwordHash, onPasswordReset } = ctx;
  const who = admin(req);
  const targetId = text(req.params.id);
  const targetRow = store.one("SELECT * FROM users WHERE id=?", targetId);
  if (!targetRow) fail(404, "用户不存在。", "not_found");
  const input = z.object({ password: passwordSchema.optional() }).parse(req.body ?? {});
  const rawPassword = input.password ?? generateTempPassword(16);
  const encoded = await passwordHash(rawPassword);
  const revoked = store.transaction(() => {
    store.db.prepare("UPDATE users SET password=? WHERE id=?").run(encoded, targetId);
    if (targetId !== who.user.id) {
      const count = Number(store.one("SELECT count(*) AS n FROM sessions WHERE user_id=?", targetId)?.n ?? 0);
      store.db.prepare("DELETE FROM sessions WHERE user_id=?").run(targetId);
      return count;
    }
    return 0;
  });
  if (targetId !== who.user.id) {
    store.collaboration.notifyPermissionChange({ userId: targetId });
  }
  onPasswordReset?.(String(targetRow.handle));
  tracker.audit(
    who,
    "user.reset_password",
    "user",
    targetId,
    `@${String(targetRow.handle)}`,
    revoked > 0 ? `已重置密码并吊销 ${revoked} 个旧会话` : "已重置密码",
  );
  res.json({ ok: true, tempPassword: input.password ? undefined : rawPassword, revokedSessions: revoked });
}

function handlePatchUserLimits(ctx: AdminContext, req: Request, res: Response): void {
  const { store, admin, tracker } = ctx;
  const who = admin(req);
  const input = limitInput.parse(req.body);
  const row = store.one("SELECT * FROM users WHERE id=?", text(req.params.id));
  if (!row) fail(404, "用户不存在。", "not_found");
  const expected = z.object({
    storageLimit: z.union([LIMIT_BYTES, z.null()]),
    teamCreationLimit: z.union([TEAM_LIMIT, z.null()]),
  }).parse(req.body.base ?? {});
  if (Number(row.storage_limit ?? -1) !== (expected.storageLimit ?? -1) || Number(row.team_creation_limit ?? -1) !== (expected.teamCreationLimit ?? -1)) {
    res.status(409).json({ error: "限额已被其他管理员修改。", code: "conflict", current: formatAdminUser(store, row) });
    return;
  }
  const storage = input.storageLimit === undefined ? (row.storage_limit == null ? null : Number(row.storage_limit)) : input.storageLimit;
  const teams = input.teamCreationLimit === undefined ? (row.team_creation_limit == null ? null : Number(row.team_creation_limit)) : input.teamCreationLimit;
  store.transaction(() => store.quotas.setUserLimits(String(row.id), storage, teams));
  tracker.audit(
    who,
    "user.limits",
    "user",
    String(row.id),
    `@${String(row.handle)}`,
    `存储=${storage == null ? "默认" : `${storage}B`}，建库=${teams == null ? "默认" : teams}`,
  );
  res.json(formatAdminUser(store, store.one("SELECT * FROM users WHERE id=?", String(row.id))!));
}

export function attachAdminUsersRoutes(app: Express, ctx: AdminContext): void {
  const { store, admin, adminRead } = ctx;

  const sendUsersList = (_req: Request, res: Response) => {
    const maps = {
      github: githubLoginsByUser(store),
      sessions: sessionCountsByUser(store),
      tokens: tokenCountsByUser(store),
      stats: buildUserStats(store),
    };
    res.json(store.all("SELECT * FROM users ORDER BY handle").map((row) => formatAdminUser(store, row, maps)));
  };

  app.get("/api/admin/users", (req, res) => { admin(req); sendUsersList(req, res); });
  app.get("/api/v1/admin/users", (req, res) => { adminRead(req); sendUsersList(req, res); });
  app.get("/api/admin/users/:id", (req, res) => { admin(req); res.json(buildUserDetailPayload(store, text(req.params.id))); });
  app.get("/api/v1/admin/users/:id", (req, res) => { adminRead(req); res.json(buildUserDetailPayload(store, text(req.params.id))); });
  app.post("/api/admin/users", async (req, res, next) => {
    try { await handleCreateUser(ctx, req, res); } catch (error) { next(error); }
  });
  app.patch("/api/admin/users/:id", (req, res) => handlePatchUser(ctx, req, res));
  app.post("/api/admin/users/:id/revoke-sessions", (req, res) => handleRevokeUserSessions(ctx, req, res));
  app.post("/api/admin/users/:id/reset-password", async (req, res, next) => {
    try { await handleResetUserPassword(ctx, req, res); } catch (error) { next(error); }
  });
  app.patch("/api/admin/users/:id/limits", (req, res) => handlePatchUserLimits(ctx, req, res));
}
