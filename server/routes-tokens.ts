import express, { type Express, type Request, type Response } from "express";
import { z } from "zod";
import type { AgentRunnerHub } from "./agent-runners.ts";
import { MAX_AVATAR_BYTES, prepareAvatarAsset } from "./avatars.ts";
import { serveStoredFile } from "./file-uploads.ts";
import { fail, hash, id, secret, type Actor, type Row, type Store } from "./store.ts";
import {
  AVATAR_PRESETS,
  eventDto,
  normalizeAllowedScopesInput,
  parseTokenAvatar,
  tokenAvatarRef,
  tokenAvatarScope,
  tokenDto,
} from "./token-identity.ts";
import {
  DEFAULT_WEBHOOK_EVENTS,
  generateWebhookSecret,
  parseWebhookEvents,
  webhookEventsSchema,
  type WebhookManager,
} from "./webhooks.ts";

const text = (value: unknown) => (typeof value === "string" ? value : "");
const currentTime = () => new Date().toISOString();
const parse = <T extends z.ZodType>(schema: T, input: unknown): z.infer<T> => schema.parse(input);
const MAX_TOKENS_PER_USER = 50;

export interface TokenRoutesDeps {
  store: Store;
  actor: (req: Request) => Actor;
  webhooks: WebhookManager;
  runners: AgentRunnerHub;
  isTokenSseOnline: (tokenId: string) => boolean;
  publicUrl?: string;
}

const createTokenSchema = z.object({
  name: z.string().trim().min(1).max(100),
  access: z.enum(["read", "write"]),
  displayName: z.string().trim().min(1).max(100).optional(),
  avatar: z.string().max(100).optional(),
  avatarPreset: z.string().max(40).optional(),
  embed: z.boolean().optional(),
  adminRead: z.boolean().optional(),
  allowedScopes: z.array(z.string().trim().min(1).max(128)).max(100).nullable().optional(),
  deviceId: z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9._-]+$/, "deviceId 仅支持字母、数字、点、下划线和连字符。").optional(),
  deviceName: z.string().trim().min(1).max(100).optional(),
  webhookUrl: z.string().trim().min(1).max(2048).optional(),
  webhookEvents: webhookEventsSchema.optional(),
  webhookSharedTrigger: z.boolean().optional(),
}).strict();

const patchTokenSchema = z.object({
  displayName: z.string().trim().min(1).max(100).optional(),
  avatar: z.string().max(100).optional(),
  embed: z.boolean().optional(),
  adminRead: z.boolean().optional(),
  allowedScopes: z.array(z.string().trim().min(1).max(128)).max(100).nullable().optional(),
  webhookUrl: z.string().trim().max(2048).nullable().optional(),
  webhookEvents: webhookEventsSchema.optional(),
  webhookEnabled: z.boolean().optional(),
  webhookSharedTrigger: z.boolean().optional(),
  rotateWebhookSecret: z.boolean().optional(),
}).strict();

function ownedToken(store: Store, who: Actor, tokenId: string): Row {
  const row = store.one("SELECT * FROM tokens WHERE id=? AND user_id=?", tokenId, who.user.id);
  if (!row) fail(404, "令牌不存在。", "not_found");
  return row;
}

function validateAllowedScopes(store: Store, userId: string, scopes: string[] | null): void {
  if (!scopes) return;
  for (const s of scopes) {
    if (s === "personal") continue;
    if (!store.one("SELECT 1 FROM members WHERE space_id=? AND user_id=?", s, userId)) {
      fail(400, `空间白名单包含当前账号无权访问的空间：${s}`, "invalid_scope");
    }
  }
}

function handleCreateToken(deps: TokenRoutesDeps, req: Request, res: Response): void {
  const { store, actor, webhooks } = deps;
  const who = actor(req);
  const tokenCount = Number(store.one("SELECT COUNT(*) AS n FROM tokens WHERE user_id=?", who.user.id)?.n ?? 0);
  if (tokenCount >= MAX_TOKENS_PER_USER) {
    fail(429, `单个账号最多创建 ${MAX_TOKENS_PER_USER} 个 Agent 令牌，请先撤销不再使用的令牌。`, "token_limit");
  }
  const input = parse(createTokenSchema, req.body);
  if (input.adminRead && who.user.siteRole !== "admin") {
    fail(403, "只有站点管理员可为令牌开启只读运维数据权限。", "forbidden");
  }
  const allowedScopes = input.allowedScopes !== undefined ? normalizeAllowedScopesInput(input.allowedScopes) : null;
  validateAllowedScopes(store, who.user.id, allowedScopes);
  const avatar = tokenAvatarRef(input);
  const normalizedWebhookUrl = input.webhookUrl ? webhooks.validateUrl(input.webhookUrl) : null;
  const webhookSecret = normalizedWebhookUrl ? generateWebhookSecret() : null;
  const webhookEventsJson = JSON.stringify(input.webhookEvents ?? DEFAULT_WEBHOOK_EVENTS);
  const webhookEnabled = normalizedWebhookUrl ? 1 : 0;
  const webhookSharedTrigger = input.webhookSharedTrigger === false ? 0 : 1;
  const deviceId = input.deviceId ?? null;
  const deviceName = deviceId ? (input.deviceName ?? input.displayName ?? input.name) : null;
  const tokenId = id();
  const token = `notes_${secret()}`;
  const createdAt = currentTime();
  store.db.prepare(
    `INSERT INTO tokens(
      id, hash, user_id, name, display_name, avatar, access, created_at, last_used_at, embed, admin_read, allowed_scopes,
      device_id, device_name,
      webhook_url, webhook_secret, webhook_events, webhook_enabled, webhook_shared_trigger
    ) VALUES(?,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    tokenId, hash(token), who.user.id, input.name, input.displayName ?? null, avatar, input.access, createdAt, input.embed ? 1 : 0, input.adminRead ? 1 : 0,
    allowedScopes ? JSON.stringify(allowedScopes) : null,
    deviceId, deviceName,
    normalizedWebhookUrl, webhookSecret, webhookEventsJson, webhookEnabled, webhookSharedTrigger,
  );
  res.status(201).json({
    ...tokenDto(store.one("SELECT * FROM tokens WHERE id=?", tokenId)!),
    token,
    ...(webhookSecret ? { webhookSecret } : {}),
  });
}

function appendWebhookPatchFields(
  currentRow: Row,
  input: z.infer<typeof patchTokenSchema>,
  webhooks: WebhookManager,
  fields: string[],
  params: (string | number | null)[],
): { clearingWebhook: boolean; generatedWebhookSecret: string | null } {
  const clearingWebhook = input.webhookUrl === null || input.webhookUrl === "";
  let generatedWebhookSecret: string | null = null;
  if (clearingWebhook) {
    fields.push("webhook_url=NULL", "webhook_secret=NULL", "webhook_enabled=0", "webhook_fail_count=0", "webhook_paused_reason=NULL", "webhook_events=?");
    params.push(JSON.stringify(DEFAULT_WEBHOOK_EVENTS));
    return { clearingWebhook, generatedWebhookSecret };
  }
  let hasUrlAfter = Boolean(currentRow.webhook_url);
  if (typeof input.webhookUrl === "string" && input.webhookUrl.length > 0) {
    const normalizedUrl = webhooks.validateUrl(input.webhookUrl);
    fields.push("webhook_url=?"); params.push(normalizedUrl);
    fields.push("webhook_fail_count=0", "webhook_paused_reason=NULL");
    hasUrlAfter = true;
    if (!currentRow.webhook_secret) {
      generatedWebhookSecret = generateWebhookSecret();
      fields.push("webhook_secret=?"); params.push(generatedWebhookSecret);
    }
    if (input.webhookEnabled === undefined && !currentRow.webhook_url) {
      fields.push("webhook_enabled=1");
    }
  }
  if (input.rotateWebhookSecret) {
    if (!hasUrlAfter) fail(400, "请先配置 Webhook 地址再轮换密钥。", "webhook_not_configured");
    if (!generatedWebhookSecret) {
      generatedWebhookSecret = generateWebhookSecret();
      fields.push("webhook_secret=?"); params.push(generatedWebhookSecret);
    }
  }
  if (input.webhookEvents !== undefined) {
    fields.push("webhook_events=?");
    params.push(JSON.stringify(parseWebhookEvents(input.webhookEvents)));
  }
  if (input.webhookEnabled !== undefined) {
    if (input.webhookEnabled && !hasUrlAfter) fail(400, "请先配置 Webhook 地址再启用。", "webhook_not_configured");
    fields.push("webhook_enabled=?"); params.push(input.webhookEnabled ? 1 : 0);
    if (input.webhookEnabled) fields.push("webhook_fail_count=0", "webhook_paused_reason=NULL");
  }
  if (input.webhookSharedTrigger !== undefined) {
    fields.push("webhook_shared_trigger=?"); params.push(input.webhookSharedTrigger ? 1 : 0);
  }
  return { clearingWebhook, generatedWebhookSecret };
}

function handlePatchToken(deps: TokenRoutesDeps, req: Request, res: Response): void {
  const { store, actor, webhooks } = deps;
  const who = actor(req);
  const tokenId = text(req.params.id);
  const currentRow = ownedToken(store, who, tokenId);
  const input = parse(patchTokenSchema, req.body);
  if (input.avatar !== undefined) parseTokenAvatar(input.avatar);
  const fields: string[] = [];
  const params: (string | number | null)[] = [];
  if (input.displayName !== undefined) { fields.push("display_name=?"); params.push(input.displayName); }
  if (input.avatar !== undefined) { fields.push("avatar=?"); params.push(input.avatar); }
  if (input.embed !== undefined) { fields.push("embed=?"); params.push(input.embed ? 1 : 0); }
  if (input.adminRead !== undefined) {
    if (input.adminRead && who.user.siteRole !== "admin") {
      fail(403, "只有站点管理员可为令牌开启只读运维数据权限。", "forbidden");
    }
    fields.push("admin_read=?"); params.push(input.adminRead ? 1 : 0);
  }
  if (input.allowedScopes !== undefined) {
    const normalized = normalizeAllowedScopesInput(input.allowedScopes);
    validateAllowedScopes(store, who.user.id, normalized);
    fields.push("allowed_scopes=?");
    params.push(normalized ? JSON.stringify(normalized) : null);
  }
  const { clearingWebhook, generatedWebhookSecret } = appendWebhookPatchFields(currentRow, input, webhooks, fields, params);
  if (!fields.length) fail(400, "没有要修改的字段。", "bad_request");
  store.transaction(() => {
    store.db.prepare(`UPDATE tokens SET ${fields.join(",")} WHERE id=?`).run(...params, tokenId);
    if (clearingWebhook) webhooks.cancelDeliveriesForToken(tokenId);
  });
  if (input.embed === false) store.collaboration.notifyPermissionChange({ tokenId });
  res.json({
    ...tokenDto(ownedToken(store, who, tokenId)),
    ...(generatedWebhookSecret ? { webhookSecret: generatedWebhookSecret } : {}),
  });
}

function handleDeleteToken(deps: TokenRoutesDeps, req: Request, res: Response): void {
  const { store, actor, webhooks, runners } = deps;
  const who = actor(req);
  const tokenId = text(req.params.id);
  ownedToken(store, who, tokenId);
  store.transaction(() => {
    store.db.prepare("DELETE FROM token_events WHERE token_id=?").run(tokenId);
    store.db.prepare("DELETE FROM webhook_deliveries WHERE token_id=?").run(tokenId);
    store.db.prepare("UPDATE agent_auth_requests SET token_id=NULL, granted_token=NULL, granted_webhook_secret=NULL WHERE token_id=?").run(tokenId);
    store.db.prepare("DELETE FROM oauth_grants WHERE token_id=?").run(tokenId);
    store.db.prepare("UPDATE oauth_codes SET token_id=NULL WHERE token_id=?").run(tokenId);
    store.db.prepare("DELETE FROM sessions WHERE token_id=?").run(tokenId);
    store.db.prepare("DELETE FROM tokens WHERE id=?").run(tokenId);
    webhooks.disconnectTokenStreams(tokenId);
    store.collaboration.notifyPermissionChange({ tokenId });
  });
  runners.disconnectByToken(tokenId);
  res.json({ ok: true });
}

export function attachTokenRoutes(app: Express, deps: TokenRoutesDeps): void {
  const { store, actor, webhooks, isTokenSseOnline, publicUrl } = deps;

  app.get("/api/tokens/presets", (_req, res) => res.json(AVATAR_PRESETS.map((preset) => ({ id: preset }))));

  app.get("/api/tokens", (req, res) => {
    const who = actor(req);
    res.json(
      store.all("SELECT * FROM tokens WHERE user_id=? ORDER BY created_at", who.user.id).map((row) => {
        const dto = tokenDto(row);
        return { ...dto, sseOnline: isTokenSseOnline(dto.id) };
      }),
    );
  });

  app.post("/api/tokens", (req, res) => handleCreateToken(deps, req, res));

  app.get("/api/tokens/:id/activity", (req, res) => {
    const who = actor(req);
    const tokenId = text(req.params.id);
    ownedToken(store, who, tokenId);
    res.json(store.all("SELECT * FROM token_events WHERE token_id=? ORDER BY created_at DESC LIMIT 100", tokenId).map(eventDto));
  });

  app.patch("/api/tokens/:id", (req, res) => handlePatchToken(deps, req, res));

  app.post("/api/tokens/:id/webhook/test", async (req, res) => {
    const who = actor(req);
    const tokenId = text(req.params.id);
    ownedToken(store, who, tokenId);
    const siteBase = publicUrl || `${req.protocol}://${req.get("host")}`;
    res.json(await webhooks.sendTestPing(tokenId, siteBase));
  });

  app.get("/api/tokens/:id/webhook/deliveries", (req, res) => {
    const who = actor(req);
    const tokenId = text(req.params.id);
    ownedToken(store, who, tokenId);
    const limit = req.query.limit ? Number(req.query.limit) : 20;
    res.json({ deliveries: webhooks.listDeliveries(tokenId, limit) });
  });

  app.post("/api/tokens/:id/webhook/deliveries/:deliveryId/retry", (req, res) => {
    const who = actor(req);
    const tokenId = text(req.params.id);
    ownedToken(store, who, tokenId);
    res.json(webhooks.retryDelivery(tokenId, text(req.params.deliveryId)));
  });

  app.put("/api/tokens/:id/avatar", (req, _res, next) => { actor(req); next(); }, express.raw({ type: () => true, limit: MAX_AVATAR_BYTES }), async (req, res) => {
    const who = actor(req);
    const tokenId = text(req.params.id);
    ownedToken(store, who, tokenId);
    if (!Buffer.isBuffer(req.body)) fail(400, "需要照片内容。", "bad_request");
    const prepared = await prepareAvatarAsset(req.body, req.get("content-type") ?? "");
    const path = `${hash(prepared.bytes)}.${prepared.ext}`;
    store.transaction(() => {
      if (!store.files.write(tokenAvatarScope(tokenId), path, prepared.contentType, prepared.bytes)) fail(409, "头像版本冲突，请重试。");
      store.db.prepare("UPDATE tokens SET avatar=? WHERE id=?").run(`upload:${path}`, tokenId);
    });
    res.json(tokenDto(ownedToken(store, who, tokenId)));
  });

  app.get("/api/tokens/:id/avatar/:path", (req, res) => {
    actor(req);
    const tokenId = text(req.params.id);
    const row = store.one("SELECT avatar FROM tokens WHERE id=?", tokenId);
    if (!row) fail(404, "头像不存在。", "not_found");
    const avatar = parseTokenAvatar(String(row.avatar));
    if (avatar.kind !== "upload" || avatar.path !== text(req.params.path)) fail(404, "头像不存在。", "not_found");
    serveStoredFile(req, res, store, tokenAvatarScope(tokenId), avatar.path, { immutable: false });
  });

  app.delete("/api/tokens/:id", (req, res) => handleDeleteToken(deps, req, res));
}
