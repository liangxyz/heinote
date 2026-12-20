import { createHash } from "node:crypto";
import type { Express, Request } from "express";
import { z } from "zod";
import { prepareAvatarAsset } from "./avatars.ts";
import { BoundedRateLimiter, clientIpFromRequest } from "./rate-limit.ts";
import type { Actor, Row, Store } from "./store.ts";
import { fail, hash, id, secret } from "./store.ts";
import {
  normalizeAllowedScopesInput,
  parseAllowedScopes,
  parseTokenAvatar,
  presetForName,
  tokenAvatarScope,
} from "./token-identity.ts";
import {
  DEFAULT_WEBHOOK_EVENTS,
  generateWebhookSecret,
  parseWebhookEvents,
  webhookEventsSchema,
  type WebhookManager,
} from "./webhooks.ts";

/** UC-41 + ITEM-81 + ITEM-86: an anonymous agent asks for a token (optionally
 *  carrying its displayName, avatar/avatarData, requestedScopes, and webhook
 *  callback config). The site's logged-in user reviews and approves or denies
 *  it; the agent polls its request URL and receives the bearer token (and
 *  one-time `webhookSecret`, if approved) exactly once. */

const REQUEST_TTL_MS = 10 * 60 * 1000;
const CREATE_WINDOW_MS = 10 * 60 * 1000;
const CREATE_PER_IP = 10;
const MAX_PENDING = 50;
export const MAX_AUTH_AVATAR_BYTES = 64 * 1024;
const AVATAR_DATA_RE = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/;

const requestBodySchema = z.object({
  name: z.string().trim().min(1).max(100),
  displayName: z.string().trim().min(1).max(100).optional(),
  avatar: z.string().trim().max(100).optional(),
  avatarData: z.string().max(140_000).optional(),
  requestedScopes: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
  deviceId: z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9._-]+$/, "deviceId 仅支持字母、数字、点、下划线和连字符。").optional(),
  deviceName: z.string().trim().min(1).max(100).optional(),
  access: z.enum(["read", "write"]).default("write"),
  webhookUrl: z.string().trim().min(1).max(2048).optional(),
  webhookEvents: webhookEventsSchema.optional(),
}).strict();

const approveBodySchema = z.object({
  displayName: z.string().trim().min(1).max(100).optional(),
  avatar: z.string().trim().max(100).optional(),
  allowedScopes: z.array(z.string().trim().min(1).max(128)).max(100).nullable().optional(),
  webhookEnabled: z.boolean().optional(),
  webhookEvents: webhookEventsSchema.optional(),
  webhookSharedTrigger: z.boolean().optional(),
}).strict();

const sourceIp = (req: Request): string => clientIpFromRequest(req);

const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const result = schema.safeParse(value);
  if (!result.success) fail(400, result.error.issues[0]?.message ?? "请求参数无效。", "bad_request");
  return result.data;
};

const now = () => new Date().toISOString();

async function parseAndNormalizeAvatarData(raw: string): Promise<string> {
  const match = AVATAR_DATA_RE.exec(raw.trim());
  if (!match) fail(400, "头像数据必须为 PNG、JPEG 或 WebP Base64 Data URL。", "bad_request");
  const contentType = match[1]!;
  const decoded = Buffer.from(match[2]!, "base64");
  if (!decoded.length || decoded.length > MAX_AUTH_AVATAR_BYTES) {
    fail(413, `头像数据大小必须在 1 字节到 ${MAX_AUTH_AVATAR_BYTES / 1024} KiB 之间。`, "too_large");
  }
  const prepared = await prepareAvatarAsset(decoded, contentType);
  if (prepared.bytes.length > MAX_AUTH_AVATAR_BYTES) {
    fail(413, `处理后的头像超过 ${MAX_AUTH_AVATAR_BYTES / 1024} KiB 上限。`, "too_large");
  }
  return `data:${prepared.contentType};base64,${prepared.bytes.toString("base64")}`;
}

function decodeStoredAvatarData(raw: string): { bytes: Buffer; contentType: string; ext: "webp" | "png" | "jpg" } | null {
  const match = AVATAR_DATA_RE.exec(raw.trim());
  if (!match) return null;
  const contentType = match[1]!;
  const bytes = Buffer.from(match[2]!, "base64");
  if (!bytes.length || bytes.length > MAX_AUTH_AVATAR_BYTES) return null;
  const ext = contentType === "image/webp" ? "webp" : contentType === "image/png" ? "png" : "jpg";
  return { bytes, contentType, ext };
}

function validateRequestAvatarRef(raw: string | undefined): string | null {
  if (raw === undefined || raw === "") return null;
  const parsed = parseTokenAvatar(raw);
  if (parsed.kind === "upload") {
    fail(400, "跨实例授权请求不能直接引用 upload 路径，请改用 avatarData 或 preset。", "bad_request");
  }
  return raw;
}

function assertUserOwnsAllowedScopes(store: Store, userId: string, scopes: string[] | null): void {
  if (!scopes) return;
  for (const scope of scopes) {
    if (scope === "personal") continue;
    const member = store.one("SELECT 1 FROM members WHERE space_id=? AND user_id=?", scope, userId);
    if (!member) fail(400, `空间白名单包含当前账号无权访问的空间：${scope}`, "invalid_scope");
  }
}

interface AuthRequestRow extends Row {
  id: string;
  name: string;
  display_name: string | null;
  avatar: string | null;
  avatar_data: string | null;
  requested_scopes: string | null;
  device_id: string | null;
  device_name: string | null;
  access: string;
  ip: string;
  status: "pending" | "approved" | "denied";
  user_id: string | null;
  token_id: string | null;
  granted_token: string | null;
  webhook_url: string | null;
  webhook_events: string | null;
  granted_webhook_secret: string | null;
  created_at: string;
  expires: number;
  resolved_at: string | null;
}

type Status = "pending" | "approved" | "denied" | "expired";

const statusOf = (row: AuthRequestRow): Status =>
  row.status === "pending" && row.expires <= Date.now() ? "expired" : row.status;

/** DTO for the requester: never carries secrets beyond the one-time grant. */
const agentDto = (row: AuthRequestRow, includeSecrets: boolean) => ({
  id: String(row.id),
  status: statusOf(row),
  name: String(row.name),
  displayName: row.display_name ? String(row.display_name) : String(row.name),
  ...(row.avatar ? { avatar: String(row.avatar) } : {}),
  ...(row.device_id ? { deviceId: String(row.device_id), deviceName: row.device_name ? String(row.device_name) : String(row.display_name || row.name) } : {}),
  access: String(row.access),
  createdAt: String(row.created_at),
  expiresAt: new Date(Number(row.expires)).toISOString(),
  ...(row.webhook_url ? {
    webhookUrl: String(row.webhook_url),
    webhookEvents: parseWebhookEvents(row.webhook_events),
  } : {}),
  ...(includeSecrets && row.granted_token ? { token: String(row.granted_token) } : {}),
  ...(includeSecrets && row.granted_webhook_secret ? { webhookSecret: String(row.granted_webhook_secret) } : {}),
});

/** DTO for the approver: who claims to be asking, where from, optional profile & webhook request. */
const pendingDto = (row: AuthRequestRow) => ({
  id: String(row.id),
  name: String(row.name),
  displayName: row.display_name ? String(row.display_name) : String(row.name),
  avatar: row.avatar ? String(row.avatar) : null,
  avatarData: row.avatar_data ? String(row.avatar_data) : null,
  requestedScopes: parseAllowedScopes(row.requested_scopes),
  deviceId: row.device_id ? String(row.device_id) : null,
  deviceName: row.device_name ? String(row.device_name) : (row.device_id ? String(row.display_name || row.name) : null),
  access: String(row.access),
  ip: String(row.ip),
  webhookUrl: row.webhook_url ? String(row.webhook_url) : null,
  webhookEvents: row.webhook_url ? parseWebhookEvents(row.webhook_events) : [],
  createdAt: String(row.created_at),
  expiresAt: new Date(Number(row.expires)).toISOString(),
});

/** What a subscribed socket needs right now: that user's actionable rows.
 *  When `includeUnclaimed` is true (the local desktop owner), newly created
 *  anonymous requests are surfaced immediately in-app without needing an
 *  external browser round-trip to claim the verification URL. */
export const pendingAuthRequests = (store: Store, userId: string, includeUnclaimed = false) =>
  (store.all(
    includeUnclaimed
      ? "SELECT * FROM agent_auth_requests WHERE status='pending' AND (user_id=? OR user_id IS NULL) AND expires>? ORDER BY created_at"
      : "SELECT * FROM agent_auth_requests WHERE status='pending' AND user_id=? AND expires>? ORDER BY created_at",
    userId, Date.now(),
  ) as AuthRequestRow[]).map(pendingDto);

export function attachAgentAuthRequests(
  app: Express,
  store: Store,
  actor: (req: Request) => Actor,
  broadcastPending: (userId: string) => void,
  ttlMs: number = REQUEST_TTL_MS,
  webhooks?: WebhookManager,
  getDesktopOwnerId?: () => string | undefined,
): void {

  /** Agent-facing. Anonymous: the requester holds no credentials by design. */
  const createLimiter = new BoundedRateLimiter({ windowMs: CREATE_WINDOW_MS, max: CREATE_PER_IP });
  app.post("/api/v1/auth/requests", async (req, res) => {
    const ip = sourceIp(req);
    if (!createLimiter.allowed(ip)) fail(429, "请求过于频繁，请稍后再试。", "rate_limited");

    const row = store.one(
      "SELECT COUNT(*) AS n FROM agent_auth_requests WHERE status='pending' AND expires>?",
      Date.now(),
    );
    if (Number(row?.n ?? 0) >= MAX_PENDING) fail(429, "待处理的请求过多，请稍后再试。", "rate_limited");

    const input = parse(requestBodySchema, req.body);
    const avatarRef = validateRequestAvatarRef(input.avatar);
    const normalizedAvatarData = input.avatarData ? await parseAndNormalizeAvatarData(input.avatarData) : null;
    const requestedScopes = input.requestedScopes !== undefined
      ? normalizeAllowedScopesInput(input.requestedScopes)
      : null;
    const normalizedWebhookUrl = input.webhookUrl
      ? (webhooks ? webhooks.validateUrl(input.webhookUrl) : input.webhookUrl)
      : null;
    const webhookEventsJson = normalizedWebhookUrl
      ? JSON.stringify(input.webhookEvents ?? DEFAULT_WEBHOOK_EVENTS)
      : null;

    const deviceId = input.deviceId ?? null;
    const deviceName = deviceId ? (input.deviceName ?? input.displayName ?? input.name) : null;

    const requestId = id();
    const expires = Date.now() + ttlMs;
    store.db.prepare(
      `INSERT INTO agent_auth_requests(
        id, name, display_name, avatar, avatar_data, requested_scopes, device_id, device_name, access, ip, status,
        webhook_url, webhook_events, created_at, expires
      ) VALUES(?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?)`,
    ).run(
      requestId,
      input.name,
      input.displayName ?? null,
      avatarRef,
      normalizedAvatarData,
      requestedScopes ? JSON.stringify(requestedScopes) : null,
      deviceId,
      deviceName,
      input.access,
      ip,
      normalizedWebhookUrl,
      webhookEventsJson,
      now(),
      expires,
    );
    createLimiter.record(ip);
    const desktopOwner = getDesktopOwnerId?.();
    if (desktopOwner) broadcastPending(desktopOwner);
    const base = `${req.protocol}://${req.get("host")}`;
    res.status(201).json({
      id: requestId,
      status: "pending",
      verificationUrl: `${base}/?auth_request=${requestId}`,
      expiresAt: new Date(expires).toISOString(),
      ...(input.displayName ? { displayName: input.displayName } : {}),
      ...(avatarRef ? { avatar: avatarRef } : {}),
      ...(deviceId ? { deviceId, deviceName } : {}),
      ...(normalizedWebhookUrl ? {
        webhookUrl: normalizedWebhookUrl,
        webhookEvents: input.webhookEvents ?? DEFAULT_WEBHOOK_EVENTS,
      } : {}),
    });
  });

  /** Agent-facing. First response after approval hands back the token (and
   *  `webhookSecret`, when enabled) once; later reads only see the status. */
  app.get("/api/v1/auth/requests/:id", (req, res) => {
    const row = store.one("SELECT * FROM agent_auth_requests WHERE id=?", String(req.params.id)) as AuthRequestRow | undefined;
    if (!row) fail(404, "请求不存在。", "not_found");
    const fresh = row.status === "approved" && Boolean(row.granted_token);
    if (fresh) {
      store.db.prepare("UPDATE agent_auth_requests SET granted_token=NULL, granted_webhook_secret=NULL WHERE id=?").run(row.id);
    }
    res.json(agentDto(row, fresh));
  });

  /** User-facing: the calling user's own pending requests (plus unclaimed ones
   *  for the local desktop owner so approval happens directly in-app). */
  app.get("/api/auth/requests", (req, res) => {
    const who = actor(req);
    const includeUnclaimed = Boolean(getDesktopOwnerId && getDesktopOwnerId() === who.user.id);
    res.json({ requests: pendingAuthRequests(store, who.user.id, includeUnclaimed) });
  });

  /** Claim-on-open: the logged-in user opening a request's link binds it to
   *  their account — this is how an anonymous request finds its approver. */
  const claim = (who: Actor, row: AuthRequestRow) => {
    if (row.user_id === who.user.id) return;
    if (row.user_id !== null) fail(404, "请求不存在。", "not_found"); // bound to someone else
    store.db.prepare("UPDATE agent_auth_requests SET user_id=? WHERE id=?").run(who.user.id, row.id);
    row.user_id = who.user.id;
  };

  const resolve = (req: Request, approve: boolean) => {
    const who = actor(req);
    const row = store.one("SELECT * FROM agent_auth_requests WHERE id=?", String(req.params.id)) as AuthRequestRow | undefined;
    if (!row) fail(404, "请求不存在。", "not_found");
    claim(who, row);
    if (statusOf(row) === "expired") fail(410, "请求已过期。", "gone");
    if (row.status !== "pending") fail(409, "请求已被处理。", "conflict");

    if (!approve) {
      store.db.prepare("UPDATE agent_auth_requests SET status='denied',resolved_at=? WHERE id=?")
        .run(now(), row.id);
      broadcastPending(who.user.id);
      return { status: "denied" };
    }

    const approveOpts = req.body && typeof req.body === "object" && Object.keys(req.body as object).length > 0
      ? parse(approveBodySchema, req.body)
      : {};
    if (approveOpts.avatar !== undefined) validateRequestAvatarRef(approveOpts.avatar);

    const requestedScopes = parseAllowedScopes(row.requested_scopes);
    const allowedScopes = approveOpts.allowedScopes !== undefined
      ? normalizeAllowedScopesInput(approveOpts.allowedScopes)
      : requestedScopes;
    assertUserOwnsAllowedScopes(store, who.user.id, allowedScopes);

    return store.transaction(() => {
      // A second approve on the same row must hit the conflict above, so the
      // transaction also re-reads before minting — no double grant.
      const again = store.one("SELECT * FROM agent_auth_requests WHERE id=?", row.id) as AuthRequestRow | undefined;
      if (!again || again.status !== "pending") fail(409, "请求已被处理。", "conflict");
      const tokenId = id();
      const token = `notes_${secret()}`;
      const displayName = approveOpts.displayName ?? (again.display_name ? String(again.display_name) : String(again.name));

      let avatar = approveOpts.avatar
        ?? (again.avatar ? String(again.avatar) : null)
        ?? (presetForName(displayName) ? `preset:${presetForName(displayName)}` : (presetForName(again.name) ? `preset:${presetForName(again.name)}` : "initial"));

      if (!approveOpts.avatar && again.avatar_data) {
        const decoded = decodeStoredAvatarData(String(again.avatar_data));
        if (decoded) {
          const filename = `${createHash("sha256").update(decoded.bytes).digest("hex")}.${decoded.ext}`;
          if (store.files.write(tokenAvatarScope(tokenId), filename, decoded.contentType, decoded.bytes)) {
            avatar = `upload:${filename}`;
          }
        }
      }

      const hasWebhook = Boolean(again.webhook_url) && approveOpts.webhookEnabled !== false;
      const webhookUrl = hasWebhook ? String(again.webhook_url) : null;
      const webhookSecret = hasWebhook ? generateWebhookSecret() : null;
      const webhookEvents = hasWebhook
        ? JSON.stringify(approveOpts.webhookEvents ?? parseWebhookEvents(again.webhook_events))
        : JSON.stringify(DEFAULT_WEBHOOK_EVENTS);
      const webhookEnabled = hasWebhook ? 1 : 0;
      const webhookSharedTrigger = approveOpts.webhookSharedTrigger === false ? 0 : 1;

      const deviceId = again.device_id ? String(again.device_id) : null;
      const deviceName = deviceId ? String(again.device_name || displayName) : null;

      store.db.prepare(
        `INSERT INTO tokens(
          id, hash, user_id, name, display_name, avatar, access, created_at, allowed_scopes,
          device_id, device_name,
          webhook_url, webhook_secret, webhook_events, webhook_enabled, webhook_shared_trigger
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        tokenId,
        hash(token),
        who.user.id,
        again.name,
        displayName,
        avatar,
        again.access,
        now(),
        allowedScopes ? JSON.stringify(allowedScopes) : null,
        deviceId,
        deviceName,
        webhookUrl,
        webhookSecret,
        webhookEvents,
        webhookEnabled,
        webhookSharedTrigger,
      );
      store.db.prepare(
        `UPDATE agent_auth_requests
         SET status='approved', user_id=?, token_id=?, granted_token=?, granted_webhook_secret=?, resolved_at=?
         WHERE id=?`,
      ).run(who.user.id, tokenId, token, webhookSecret, now(), row.id);
      return { status: "approved", tokenId, displayName, avatar, allowedScopes, deviceId, deviceName };
    });
  };

  /** User-facing: opening a request's verificationUrl claims it for the
   *  logged-in user and returns the pending details for the confirm page.
   *  Binding is the side effect; approve/deny still do their own claim. */
  app.post("/api/auth/requests/:id/claim", (req, res) => {
    const who = actor(req);
    const row = store.one("SELECT * FROM agent_auth_requests WHERE id=?", String(req.params.id)) as AuthRequestRow | undefined;
    if (!row) fail(404, "请求不存在。", "not_found");
    claim(who, row);
    broadcastPending(who.user.id);
    res.json({ request: pendingDto(row), status: statusOf(row) });
  });

  app.post("/api/auth/requests/:id/approve", (req, res) => {
    const who = actor(req);
    const result = resolve(req, true);
    broadcastPending(who.user.id);
    res.json(result);
  });

  app.post("/api/auth/requests/:id/deny", (req, res) => {
    const result = resolve(req, false);
    res.json(result);
  });
}
