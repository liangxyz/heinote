import type { Express, Request, Response } from "express";
import { z } from "zod";
import { fileUploadLimits } from "./files.ts";
import { LATEST_VERSION } from "./migrations/index.ts";
import type { AdminContext } from "./admin.ts";

const text = (value: unknown) => (typeof value === "string" ? value : "");

function buildSettingsPayload(ctx: AdminContext) {
  const { store, getOnlineStats, isRegistrationOpen, isWebhookPrivateNetAllowed, aboutMeta } = ctx;
  const online = getOnlineStats();
  const limits = fileUploadLimits();
  return {
    registrationOpen: isRegistrationOpen(),
    webhookAllowPrivateNet: isWebhookPrivateNetAllowed(),
    runtime: {
      onlineUsers: online.onlineUsers,
      wsConnections: online.connections,
      purgeQueueCount: store.purge.pendingCount(),
      schemaVersion: LATEST_VERSION,
      maxAttachmentBytes: limits.maxFileBytes,
      timezone: store.quotas.timezone,
      startedAt: aboutMeta.startedAt.toISOString(),
      version: aboutMeta.version,
    },
  };
}

function handlePatchSettings(ctx: AdminContext, req: Request, res: Response): void {
  const {
    admin,
    tracker,
    isRegistrationOpen,
    setRegistrationOpen,
    isWebhookPrivateNetAllowed,
    setWebhookPrivateNetAllowed,
  } = ctx;
  const who = admin(req);
  const input = z.object({
    registrationOpen: z.boolean().optional(),
    webhookAllowPrivateNet: z.boolean().optional(),
  }).refine(
    (v) => v.registrationOpen !== undefined || v.webhookAllowPrivateNet !== undefined,
    { message: "至少需要提供一个站点设置项。" },
  ).parse(req.body);

  if (input.registrationOpen !== undefined) {
    const prev = isRegistrationOpen();
    setRegistrationOpen(input.registrationOpen);
    if (prev !== input.registrationOpen) {
      tracker.audit(
        who,
        "site.registration",
        "site",
        "registrationOpen",
        "公开注册",
        input.registrationOpen ? "已开启公开注册" : "已关闭公开注册",
      );
    }
  }
  if (input.webhookAllowPrivateNet !== undefined) {
    const prev = isWebhookPrivateNetAllowed();
    setWebhookPrivateNetAllowed(input.webhookAllowPrivateNet);
    if (prev !== input.webhookAllowPrivateNet) {
      tracker.audit(
        who,
        "site.webhook_policy",
        "site",
        "webhookAllowPrivateNet",
        "本机与内网 Webhook",
        input.webhookAllowPrivateNet ? "已允许本机与内网 Webhook" : "已恢复禁止本机与内网 Webhook",
      );
    }
  }
  res.json(buildSettingsPayload(ctx));
}

function sendAuditLogs(ctx: AdminContext, req: Request, res: Response): void {
  const { store } = ctx;
  const limit = Math.max(1, Math.min(200, Number(req.query.limit ?? 50) || 50));
  const actionPrefix = text(req.query.action).trim();
  const rows = actionPrefix
    ? store.all(
      "SELECT * FROM admin_audit_logs WHERE action LIKE ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
      `${actionPrefix}%`,
      limit,
    )
    : store.all("SELECT * FROM admin_audit_logs ORDER BY created_at DESC, rowid DESC LIMIT ?", limit);
  res.json(
    rows.map((r) => ({
      id: String(r.id),
      actorId: String(r.actor_id),
      actorHandle: String(r.actor_handle),
      action: String(r.action),
      targetType: String(r.target_type),
      targetId: String(r.target_id),
      targetLabel: String(r.target_label ?? ""),
      detail: String(r.detail ?? ""),
      createdAt: String(r.created_at),
    })),
  );
}

export function attachAdminSettingsRoutes(app: Express, ctx: AdminContext): void {
  const { store, admin, adminRead, aboutMeta } = ctx;

  app.get("/api/admin/settings", (req, res) => { admin(req); res.json(buildSettingsPayload(ctx)); });
  app.get("/api/v1/admin/settings", (req, res) => { adminRead(req); res.json(buildSettingsPayload(ctx)); });
  app.patch("/api/admin/settings", (req, res) => handlePatchSettings(ctx, req, res));

  app.get("/api/admin/audit-logs", (req, res) => { admin(req); sendAuditLogs(ctx, req, res); });
  app.get("/api/v1/admin/audit-logs", (req, res) => { adminRead(req); sendAuditLogs(ctx, req, res); });

  app.get("/api/admin/about", (req, res) => {
    admin(req);
    res.json({
      name: aboutMeta.name,
      version: aboutMeta.version,
      repository: aboutMeta.repository,
      contact: aboutMeta.contact ?? "",
      node: process.versions.node,
      timezone: store.quotas.timezone,
      startedAt: aboutMeta.startedAt.toISOString(),
    });
  });
}
