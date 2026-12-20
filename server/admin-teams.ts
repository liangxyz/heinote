import type { Express, Request, Response } from "express";
import { z } from "zod";
import { LIMIT_BYTES } from "./quotas.ts";
import { fail, type Store } from "./store.ts";
import {
  buildTeamStats,
  formatAdminTeam,
  hasTable,
  loadPageMetas,
  type AdminContext,
} from "./admin.ts";

const text = (value: unknown) => (typeof value === "string" ? value : "");

function buildTeamDetailPayload(store: Store, spaceId: string) {
  const space = store.one("SELECT s.* FROM spaces s JOIN knowledge_bases k ON k.space_id=s.id WHERE s.id=?", spaceId);
  if (!space) fail(404, "知识库不存在。", "not_found");
  const stats = buildTeamStats(store);
  const team = formatAdminTeam(store, space, stats);
  const members = store.all(
    `SELECT u.id, u.handle, u.display_name, u.disabled, m.role
     FROM members m JOIN users u ON u.id = m.user_id
     WHERE m.space_id = ?
     ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'editor' THEN 2 ELSE 3 END, u.handle`,
    spaceId,
  ).map((m) => ({
    userId: String(m.id),
    handle: String(m.handle),
    displayName: String(m.display_name),
    avatarUrl: store.userById(String(m.id))?.avatarUrl ?? null,
    disabled: Number(m.disabled ?? 0) !== 0,
    role: String(m.role),
  }));

  const assets = {
    documents: 0,
    databases: 0,
    apps: 0,
    trashed: 0,
    files: 0,
    fileBytes: 0,
    recordsBytes: Number(store.one("SELECT COALESCE(records_bytes,0) AS n FROM scope_usage WHERE scope=?", spaceId)?.n ?? 0),
    shares: Number(store.one("SELECT count(*) AS n FROM shares WHERE scope=?", spaceId)?.n ?? 0),
    chatMessages: hasTable(store, "page_messages")
      ? Number(store.one("SELECT count(*) AS n FROM page_messages WHERE scope=?", spaceId)?.n ?? 0)
      : 0,
  };
  for (const p of loadPageMetas(store)) {
    if (p.scope !== spaceId || p.purging) continue;
    if (p.archived) { assets.trashed++; continue; }
    if (p.kind === "database") assets.databases++;
    else if (p.kind === "app") assets.apps++;
    else assets.documents++;
  }
  const fileAgg = store.one("SELECT count(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM files WHERE scope=?", spaceId);
  assets.files = Number(fileAgg?.n ?? 0);
  assets.fileBytes = Number(fileAgg?.bytes ?? 0);

  return { team, members, assets };
}

function handlePatchTeam(ctx: AdminContext, req: Request, res: Response): void {
  const { store, admin, tracker } = ctx;
  const who = admin(req);
  const spaceId = text(req.params.id);
  const input = z.object({
    archived: z.boolean().optional(),
    ownerId: z.string().min(1).max(256).optional(),
  }).refine((v) => v.archived !== undefined || v.ownerId !== undefined, "请提供知识库修改。").parse(req.body);

  const space = store.one("SELECT s.* FROM spaces s JOIN knowledge_bases k ON k.space_id=s.id WHERE s.id=?", spaceId);
  if (!space) fail(404, "知识库不存在。", "not_found");

  const details: string[] = [];
  const affectedUsers = new Set<string>();

  store.transaction(() => {
    const currentMeta = store.knowledgeBases.get(spaceId);
    if (!currentMeta) fail(404, "知识库不存在。", "not_found");
    const currentOwnerId = String(store.one("SELECT owner_id FROM spaces WHERE id=?", spaceId)?.owner_id ?? "");

    if (input.archived !== undefined && input.archived !== currentMeta.archived) {
      store.db.prepare("UPDATE knowledge_bases SET archived=?, revision=revision+1 WHERE space_id=?")
        .run(input.archived ? 1 : 0, spaceId);
      details.push(input.archived ? "已归档" : "已恢复活跃");
    }

    if (input.ownerId !== undefined && input.ownerId !== currentOwnerId) {
      const nextOwner = store.one("SELECT id, handle, disabled FROM users WHERE id=?", input.ownerId);
      if (!nextOwner) fail(404, "目标用户不存在。", "not_found");
      if (Number(nextOwner.disabled ?? 0) !== 0) fail(409, "不能将知识库转让给已停用账号。", "conflict");

      // Ensure target is a member and promote to owner; demote previous owner to admin.
      const existingMember = store.one("SELECT role FROM members WHERE space_id=? AND user_id=?", spaceId, input.ownerId);
      if (existingMember) {
        store.db.prepare("UPDATE members SET role='owner' WHERE space_id=? AND user_id=?").run(spaceId, input.ownerId);
      } else {
        store.db.prepare("INSERT INTO members(space_id,user_id,role) VALUES(?,?,'owner')").run(spaceId, input.ownerId);
      }
      if (currentOwnerId) {
        store.db.prepare("UPDATE members SET role='admin' WHERE space_id=? AND user_id=?").run(spaceId, currentOwnerId);
        affectedUsers.add(currentOwnerId);
      }
      store.db.prepare("UPDATE spaces SET owner_id=? WHERE id=?").run(input.ownerId, spaceId);
      store.db.prepare("UPDATE knowledge_bases SET revision=revision+1 WHERE space_id=?").run(spaceId);
      affectedUsers.add(input.ownerId);
      details.push(`所有者变更为 @${String(nextOwner.handle)}`);
    }
  });

  store.collaboration.notifyPermissionChange({ scope: spaceId });
  for (const uid of affectedUsers) {
    store.collaboration.notifyPermissionChange({ scope: spaceId, userId: uid });
  }
  if (details.length) {
    const action = input.ownerId !== undefined ? "team.transfer_owner" : (input.archived ? "team.archive" : "team.unarchive");
    tracker.audit(who, action, "team", spaceId, String(space.name), details.join("；"));
  }
  const stats = buildTeamStats(store);
  res.json(formatAdminTeam(store, store.one("SELECT * FROM spaces WHERE id=?", spaceId)!, stats));
}

function handlePatchTeamLimits(ctx: AdminContext, req: Request, res: Response): void {
  const { store, admin, tracker } = ctx;
  const who = admin(req);
  const input = z.object({
    storageLimit: z.union([LIMIT_BYTES, z.null()]),
    base: z.object({ storageLimit: z.union([LIMIT_BYTES, z.null()]) }).optional(),
  }).parse(req.body);
  const row = store.one("SELECT s.* FROM spaces s JOIN knowledge_bases k ON k.space_id=s.id WHERE s.id=?", text(req.params.id));
  if (!row) fail(404, "知识库不存在。", "not_found");
  const current = store.one("SELECT storage_limit FROM knowledge_bases WHERE space_id=?", String(row.id))?.storage_limit;
  if (input.base && Number(current ?? -1) !== (input.base.storageLimit ?? -1)) {
    res.status(409).json({ error: "限额已被其他管理员修改。", code: "conflict", current: formatAdminTeam(store, row) });
    return;
  }
  store.transaction(() => store.quotas.setKbLimit(String(row.id), input.storageLimit));
  tracker.audit(
    who,
    "team.limits",
    "team",
    String(row.id),
    String(row.name),
    `存储=${input.storageLimit == null ? "默认" : `${input.storageLimit}B`}`,
  );
  const stats = buildTeamStats(store);
  res.json(formatAdminTeam(store, store.one("SELECT * FROM spaces WHERE id=?", String(row.id))!, stats));
}

function handleUpdateQuotaSettings(ctx: AdminContext, req: Request, res: Response): void {
  const { store, admin, tracker } = ctx;
  const who = admin(req);
  const input = z.object({
    key: z.enum(["personal", "team", "creation"]),
    value: z.number().int().min(0).max(1_000_000_000_000_000),
    base: z.object({ personalStorageBytes: z.number(), teamStorageBytes: z.number(), teamCreation: z.number() }).optional(),
  }).parse(req.body);
  if (input.key !== "creation" && input.value <= 0) fail(400, "存储限额必须为正值。", "bad_request");
  if (input.base) {
    const current = store.quotas.defaults();
    const stale = current.personalStorageBytes !== input.base.personalStorageBytes
      || current.teamStorageBytes !== input.base.teamStorageBytes
      || current.teamCreation !== input.base.teamCreation;
    if (stale) {
      res.status(409).json({ error: "默认限额已被其他管理员修改。", code: "conflict", current });
      return;
    }
  }
  store.transaction(() => store.quotas.setDefault(input.key, input.value));
  tracker.audit(who, "quota.default", "quota", input.key, input.key, `新默认值=${input.value}`);
  res.json(store.quotas.defaults());
}

export function attachAdminTeamsRoutes(app: Express, ctx: AdminContext): void {
  const { store, admin, adminRead } = ctx;

  const sendTeamsList = (_req: Request, res: Response) => {
    const stats = buildTeamStats(store);
    res.json(
      store.all("SELECT s.* FROM spaces s JOIN knowledge_bases k ON k.space_id=s.id ORDER BY s.name")
        .map((row) => formatAdminTeam(store, row, stats)),
    );
  };

  app.get("/api/admin/teams", (req, res) => { admin(req); sendTeamsList(req, res); });
  app.get("/api/v1/admin/teams", (req, res) => { adminRead(req); sendTeamsList(req, res); });
  app.get("/api/admin/teams/:id", (req, res) => { admin(req); res.json(buildTeamDetailPayload(store, text(req.params.id))); });
  app.get("/api/v1/admin/teams/:id", (req, res) => { adminRead(req); res.json(buildTeamDetailPayload(store, text(req.params.id))); });
  app.patch("/api/admin/teams/:id", (req, res) => handlePatchTeam(ctx, req, res));
  app.patch("/api/admin/teams/:id/limits", (req, res) => handlePatchTeamLimits(ctx, req, res));

  app.get("/api/admin/quota-settings", (req, res) => {
    admin(req);
    const defaults = store.quotas.defaults();
    res.json({
      personalStorageBytes: defaults.personalStorageBytes,
      teamStorageBytes: defaults.teamStorageBytes,
      teamCreation: defaults.teamCreation,
    });
  });

  app.post("/api/admin/quota-settings/preview", (req, res) => {
    admin(req);
    const input = z.object({
      key: z.enum(["personal", "team", "creation"]),
      value: z.number().int().min(0).max(1_000_000_000_000_000),
    }).parse(req.body);
    if (input.key !== "creation" && input.value <= 0) fail(400, "存储限额必须为正值。", "bad_request");
    res.json(store.quotas.impact(input.key, input.value));
  });

  app.put("/api/admin/quota-settings", (req, res) => handleUpdateQuotaSettings(ctx, req, res));
}
