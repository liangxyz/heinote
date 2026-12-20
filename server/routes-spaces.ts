import type { Express, Request } from "express";
import { z } from "zod";
import type { PresenceHub } from "./collaboration-socket.ts";
import { spaceSummary } from "./knowledge-bases.ts";
import { BoundedRateLimiter } from "./rate-limit.ts";
import { handleSchema } from "./routes-auth.ts";
import type { RemoteMountsService } from "./server-middleware.ts";
import { fail, id, type Actor, type Store } from "./store.ts";

const text = (value: unknown) => (typeof value === "string" ? value : "");
const parse = <T extends z.ZodType>(schema: T, input: unknown): z.infer<T> => schema.parse(input);
const roleSchema = z.enum(["admin", "editor", "viewer"]);

export interface SpaceRoutesDeps {
  store: Store;
  actor: (req: Request) => Actor;
  presenceHub: PresenceHub;
  remoteMounts: RemoteMountsService;
}

function attachSpaceInvitationRoutes(app: Express, deps: SpaceRoutesDeps): void {
  const { store, actor } = deps;

  app.get("/api/spaces/:id/roster", (req, res) => {
    const who = actor(req);
    const spaceId = text(req.params.id);
    store.role(who, spaceId);
    const members = store.all("SELECT u.*,m.role FROM users u JOIN members m ON u.id=m.user_id WHERE m.space_id=? ORDER BY u.handle", spaceId).map((row) => {
      const { createdAt: _createdAt, ...person } = store.user(row);
      return { ...person, role: row.role };
    });
    const invitations = store.all("SELECT i.*,u.handle,u.display_name,u.site_role FROM invitations i JOIN users u ON u.id=i.user_id WHERE i.space_id=? AND i.status='pending' AND i.expires>?", spaceId, Date.now()).map((row) => {
      const { siteRole: _siteRole, createdAt: _createdAt, ...invitee } = store.user({ ...row, id: row.user_id });
      return { id: row.id, invitee, role: row.role, status: row.status, expiresAt: new Date(Number(row.expires)).toISOString() };
    });
    res.json({ members, invitations });
  });

  app.post("/api/spaces/:id/invitations", (req, res) => {
    const who = actor(req);
    const spaceId = text(req.params.id);
    const input = parse(z.object({ handle: handleSchema, role: roleSchema }), req.body);
    const result = store.transaction(() => {
      const myRole = store.manage(who, spaceId);
      if (store.knowledgeBases.get(spaceId)?.archived) fail(403, "知识库已归档，不能发出新邀请。", "read_only");
      if (input.role === "admin" && myRole !== "owner") fail(403, "只有所有者可以授予管理权限。");
      const user = store.one("SELECT id FROM users WHERE handle=?", input.handle);
      if (!user) fail(404, "用户尚未注册。请先让对方注册账号。");
      const userId = String(user.id);
      if (store.one("SELECT role FROM members WHERE space_id=? AND user_id=?", spaceId, userId)) return { created: false };
      if (store.one("SELECT id FROM invitations WHERE space_id=? AND user_id=? AND status='pending' AND expires>?", spaceId, userId, Date.now())) return { created: false };
      store.db.prepare("INSERT INTO invitations VALUES(?,?,?,?,?,?,?)").run(id(), spaceId, userId, who.user.id, input.role, "pending", Date.now() + 7 * 86400000);
      return { created: true };
    });
    if (result.created) store.collaboration.notifyPermissionChange({ scope: spaceId });
    res.json(result);
  });

  app.delete("/api/spaces/:id/invitations/:invitationId", (req, res) => {
    const who = actor(req);
    const spaceId = text(req.params.id);
    store.transaction(() => {
      const myRole = store.manage(who, spaceId);
      const invitation = store.one("SELECT * FROM invitations WHERE id=? AND space_id=?", text(req.params.invitationId), spaceId);
      if (!invitation) fail(404, "邀请不存在。", "not_found");
      if (myRole !== "owner" && invitation.role === "admin") fail(403, "只有所有者可以撤销管理员邀请。", "forbidden");
      if (invitation.status === "revoked") return;
      if (invitation.status !== "pending") fail(409, "邀请已处理，不能撤销。", "conflict");
      store.db.prepare("UPDATE invitations SET status='revoked' WHERE id=?").run(String(invitation.id));
    });
    store.collaboration.notifyPermissionChange({ scope: spaceId });
    res.json({ ok: true });
  });

  app.get("/api/invitations", (req, res) => {
    const who = actor(req);
    res.json(store.all("SELECT i.*,s.name,u.display_name FROM invitations i JOIN spaces s ON i.space_id=s.id JOIN users u ON u.id=i.inviter_id WHERE i.user_id=? AND i.status='pending' AND i.expires>?", who.user.id, Date.now()).map((row) => ({ id: row.id, spaceId: row.space_id, spaceName: row.name, role: row.role, inviter: row.display_name, expiresAt: new Date(Number(row.expires)).toISOString() })));
  });

  app.post("/api/invitations/:id", (req, res) => {
    const who = actor(req);
    const input = parse(z.object({ accept: z.boolean() }), req.body);
    const spaceId = store.transaction(() => {
      const invitation = store.one("SELECT * FROM invitations WHERE id=? AND user_id=?", text(req.params.id), who.user.id);
      if (!invitation) fail(404, "邀请不存在。");
      if (invitation.status !== "pending" || Number(invitation.expires) < Date.now()) fail(409, "邀请已处理或过期。");
      if (input.accept && store.knowledgeBases.get(String(invitation.space_id))?.archived) fail(409, "知识库已归档，此邀请不能接受。", "conflict");
      if (input.accept) store.db.prepare("INSERT INTO members VALUES(?,?,?) ON CONFLICT DO NOTHING").run(String(invitation.space_id), who.user.id, String(invitation.role));
      store.db.prepare("UPDATE invitations SET status=? WHERE id=?").run(input.accept ? "accepted" : "declined", String(invitation.id));
      return String(invitation.space_id);
    });
    store.collaboration.notifyPermissionChange({ scope: spaceId, userId: who.user.id });
    res.json({ ok: true });
  });
}

function attachSpaceMemberAndPresenceRoutes(app: Express, deps: SpaceRoutesDeps): void {
  const { store, actor, presenceHub, remoteMounts } = deps;

  const managedMember = (req: Request) => {
    const who = actor(req);
    const spaceId = text(req.params.id);
    const myRole = store.manage(who, spaceId);
    const member = store.one("SELECT * FROM members WHERE space_id=? AND user_id=?", spaceId, text(req.params.userId));
    if (!member) fail(404, "成员不存在。");
    if (member.role === "owner" || (myRole !== "owner" && member.role === "admin")) fail(403, "不能修改此成员。");
    return { spaceId, myRole };
  };

  app.patch("/api/spaces/:id/members/:userId", (req, res) => {
    const { spaceId, myRole } = managedMember(req);
    const { role } = parse(z.object({ role: roleSchema }), req.body);
    if (role === "admin" && myRole !== "owner") fail(403, "只有所有者可授予管理权限。");
    store.db.prepare("UPDATE members SET role=? WHERE space_id=? AND user_id=?").run(role, spaceId, text(req.params.userId));
    store.collaboration.notifyPermissionChange({ scope: spaceId, userId: text(req.params.userId) });
    res.json({ ok: true });
  });

  app.delete("/api/spaces/:id/members/:userId", (req, res) => {
    const { spaceId } = managedMember(req);
    const targetUser = text(req.params.userId);
    store.db.prepare("DELETE FROM members WHERE space_id=? AND user_id=?").run(spaceId, targetUser);
    remoteMounts.revokeGrantsForMember(spaceId, targetUser);
    store.collaboration.notifyPermissionChange({ scope: spaceId, userId: targetUser });
    res.json({ ok: true });
  });

  app.post("/api/spaces/:id/leave", (req, res) => {
    const who = actor(req);
    const spaceId = text(req.params.id);
    if (store.role(who, spaceId) === "owner") fail(403, "所有者不能退出自己的空间。");
    store.db.prepare("DELETE FROM members WHERE space_id=? AND user_id=?").run(spaceId, who.user.id);
    remoteMounts.revokeGrantsForMember(spaceId, who.user.id);
    store.collaboration.notifyPermissionChange({ scope: spaceId, userId: who.user.id });
    res.json({ ok: true });
  });

  app.post("/api/spaces/:id/presence", (req, res) => {
    const who = actor(req);
    const spaceId = text(req.params.id);
    store.role(who, spaceId);
    const input = parse(z.object({ clientId: z.string().max(100), state: z.record(z.string(), z.unknown()).nullable() }), req.body);
    presenceHub.set(spaceId, who.user.id, input.clientId, input.state);
    res.json({ ok: true });
  });

  app.get("/api/spaces/:id/presence", (req, res) => {
    const who = actor(req);
    const spaceId = text(req.params.id);
    store.role(who, spaceId);
    res.json(presenceHub.list(store, spaceId));
  });
}

export function attachSpaceRoutes(app: Express, deps: SpaceRoutesDeps): void {
  const { store, actor } = deps;
  const userSearchLimiter = new BoundedRateLimiter({ windowMs: 60_000, max: 60 });

  app.get("/api/account/quota", (req, res) => {
    const who = actor(req);
    const storage = store.quotas.quota(`user:${who.user.id}`);
    const managed = store.all("SELECT s.id FROM spaces s JOIN knowledge_bases k ON k.space_id=s.id JOIN members m ON m.space_id=s.id WHERE m.user_id=? AND m.role IN ('owner','admin')", who.user.id).map((row) => {
      const quota = store.quotas.quota(`kb:${String(row.id)}`);
      return { spaceId: String(row.id), name: String(store.one("SELECT name FROM spaces WHERE id=?", String(row.id))?.name ?? ""), used: quota.used, limit: quota.limit, over: quota.over };
    });
    const teams = { count: store.quotas.teamCount(who.user.id), ...store.quotas.teamLimitOf(who.user.id) };
    res.json({ storage: { used: storage.used, limit: storage.limit, source: storage.source, over: storage.over }, teams, managed });
  });

  app.get("/api/users", (req, res) => {
    const who = actor(req);
    userSearchLimiter.consume(who.user.id, "搜索用户过于频繁，请稍后再试。");
    const query = text(req.query.query).trim().replace(/^@/, "").toLowerCase();
    res.json(query.length < 2 ? [] : store.all("SELECT * FROM users WHERE instr(handle,?)>0 OR instr(lower(display_name),?)>0 ORDER BY handle LIMIT 20", query, query).map((row) => { const { siteRole: _siteRole, createdAt: _createdAt, ...person } = store.user(row); return person; }));
  });

  app.get("/api/spaces", (req, res) => {
    const who = actor(req);
    res.json(store.all("SELECT s.*,m.role FROM spaces s JOIN members m ON s.id=m.space_id WHERE m.user_id=? ORDER BY s.id", who.user.id).map((row) => spaceSummary(store, row)));
  });

  app.post("/api/spaces", (req, res) => {
    const who = actor(req);
    const { name } = parse(z.object({ name: z.string().trim().min(1).max(200) }), req.body);
    const spaceId = id();
    store.transaction(() => {
      store.db.prepare("INSERT INTO spaces VALUES(?,?,?)").run(spaceId, name, who.user.id);
      store.db.prepare("INSERT INTO members VALUES(?,?,?)").run(spaceId, who.user.id, "owner");
    });
    store.collaboration.notifyPermissionChange({ scope: spaceId, userId: who.user.id });
    res.status(201).json({ spaceId, name });
  });

  attachSpaceInvitationRoutes(app, deps);
  attachSpaceMemberAndPresenceRoutes(app, deps);
}
