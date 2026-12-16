import { createHash, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import express, { type Express, type Request, type Response } from "express";
import { z } from "zod";
import { fail, hash, id, secret, type Actor, type Row, type Store, type User } from "./store.ts";
import { parseAllowedScopes, presetForName, tokenAvatarUrl } from "./token-identity.ts";
import { BoundedRateLimiter, clientIpFromRequest, readTextWithLimit } from "./rate-limit.ts";

const ACCESS_TTL_MS = 24 * 60 * 60_000;
const REFRESH_TTL_MS = 90 * 86_400_000;
const AUTH_REQUEST_TTL_MS = 10 * 60_000;
const AUTH_CODE_TTL_MS = 5 * 60_000;
const DCR_WINDOW_MS = 10 * 60_000;
const DCR_PER_IP = 60;
const MAX_CLIENTS = 2000;
const CIMD_TIMEOUT_MS = 5000;
const CIMD_MAX_BYTES = 64 * 1024;
const CIMD_CACHE_TTL_MS = 5 * 60_000;
const CIMD_CACHE_MAX_ENTRIES = 500;
const MAX_PENDING_AUTH_REQUESTS = 500;
const OAUTH_AUTHORIZE_PER_IP = 60;
const OAUTH_TOKEN_PER_IP = 120;

export type OAuthClientRecord = {
  id: string;
  name: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: "none" | "client_secret_post" | "client_secret_basic";
  secretHash: string | null;
};

export type CimdFetcher = (url: string) => Promise<unknown>;

export interface McpOAuthOptions {
  store: Store;
  sessionUser: (req: Request) => User | undefined;
  publicUrl?: string;
  cimdFetcher?: CimdFetcher;
  onAgentActivity?: (userId: string) => void;
  resolveDelegatedToken?: (rawToken: string) => Actor | null;
}

const isLoopbackHost = (hostname: string): boolean => {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]" || lower === "::1";
};

export const isValidRedirectUri = (raw: string): boolean => {
  try {
    const parsed = new URL(raw);
    if (parsed.hash) return false;
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) return true;
    return false;
  } catch {
    return false;
  }
};

const isPrivateOrReservedIp = (ip: string): boolean => {
  if (isIP(ip) === 4) {
    const parts = ip.split(".").map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (isIP(ip) === 6) {
    const lower = ip.toLowerCase();
    if (lower === "::" || lower === "::1") return true;
    if (lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")) return true;
    if (lower.startsWith("::ffff:")) return isPrivateOrReservedIp(lower.slice(7));
    return false;
  }
  return true;
};

const isSafeCimdUrl = (raw: string): URL | null => {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return null;
    if (!parsed.pathname || parsed.pathname === "/") return null;
    if (parsed.username || parsed.password || parsed.hash) return null;
    const host = parsed.hostname.toLowerCase();
    if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return null;
    if (isIP(host.replace(/^\[|\]$/g, ""))) return null;
    return parsed;
  } catch {
    return null;
  }
};

const safeHexEqual = (a: string, b: string): boolean => {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
};

const normalizeResource = (value: string): string => value.trim().replace(/\/+$/, "");

const parseScopeAccess = (scopeText: string): "read" | "write" => {
  const tokens = scopeText.split(/\s+/).filter(Boolean);
  if (tokens.includes("mcp:read") && !tokens.includes("mcp:write")) return "read";
  return "write";
};

const registerSchema = z.object({
  client_name: z.string().trim().min(1).max(100).optional(),
  redirect_uris: z.array(z.string().min(1).max(2048)).min(1).max(20),
  token_endpoint_auth_method: z.enum(["none", "client_secret_post", "client_secret_basic"]).default("none"),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  scope: z.string().max(500).optional(),
}).passthrough();

const cimdDocumentSchema = z.object({
  client_id: z.string().min(1).max(2048),
  client_name: z.string().trim().min(1).max(100).optional(),
  redirect_uris: z.array(z.string().min(1).max(2048)).min(1).max(20),
  token_endpoint_auth_method: z.enum(["none", "client_secret_post", "client_secret_basic"]).optional(),
}).passthrough();

const setCorsHeaders = (res: Response) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id");
  res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, MCP-Protocol-Version, Mcp-Session-Id");
};

const appendQueryParams = (baseUri: string, params: Record<string, string | undefined>): string => {
  const url = new URL(baseUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return url.toString();
};

const escapeHtml = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const errorPageHtml = (title: string, message: string) => `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} — 小黑笔记</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;background:#f7f7f5;color:#1f2328}
.card{max-width:420px;padding:28px;background:#fff;border:1px solid #e5e7eb;border-radius:12px;box-shadow:0 4px 20px rgba(0,0,0,.04)}
h1{margin:0 0 10px;font-size:18px}p{margin:0;color:#57606a;font-size:14px;line-height:1.6}</style></head>
<body><div class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></div></body></html>`;

export function attachMcpOAuth(app: Express, options: McpOAuthOptions) {
  const { store, sessionUser, publicUrl, cimdFetcher } = options;

  const publicOrigin = (req: Request): string => {
    if (publicUrl) return new URL(publicUrl).origin;
    const proto = req.get("x-forwarded-proto")?.split(",")[0]?.trim() || req.protocol;
    const host = req.get("x-forwarded-host")?.split(",")[0]?.trim() || req.get("host");
    return `${proto}://${host}`;
  };

  const mcpResource = (req: Request): string => `${publicOrigin(req)}/mcp`;

  // CORS + no-store for OAuth & MCP endpoints
  app.use(["/.well-known", "/oauth", "/mcp"], (req, res, next) => {
    setCorsHeaders(res);
    if (req.path !== "/" && !req.path.startsWith("/.well-known")) {
      res.setHeader("Cache-Control", "no-store");
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  // RFC 9728 Protected Resource Metadata
  const sendProtectedResource = (req: Request, res: Response) => {
    const origin = publicOrigin(req);
    res.json({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp:read", "mcp:write"],
      resource_name: "小黑笔记 (HeiNote)",
    });
  };
  app.get("/.well-known/oauth-protected-resource", sendProtectedResource);
  app.get("/.well-known/oauth-protected-resource/mcp", sendProtectedResource);

  // RFC 8414 Authorization Server Metadata (and OIDC Discovery alias)
  const sendAuthServerMetadata = (req: Request, res: Response) => {
    const origin = publicOrigin(req);
    res.json({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      revocation_endpoint: `${origin}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["mcp:read", "mcp:write"],
      client_id_metadata_document_supported: true,
    });
  };
  app.get("/.well-known/oauth-authorization-server", sendAuthServerMetadata);
  app.get("/.well-known/openid-configuration", sendAuthServerMetadata);

  // CIMD cache & resolver
  const cimdCache = new Map<string, { client: OAuthClientRecord; expiresAt: number }>();

  const defaultCimdFetch: CimdFetcher = async (targetUrl: string) => {
    const parsed = new URL(targetUrl);
    const records = await lookup(parsed.hostname, { all: true });
    if (!records.length || records.some((entry) => isPrivateOrReservedIp(entry.address))) {
      throw new Error("CIMD 目标地址解析为受限网络地址。");
    }
    const response = await fetch(targetUrl, {
      method: "GET",
      redirect: "error",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(CIMD_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error("无法获取客户端元数据文档。");
    const contentLength = Number(response.headers.get("content-length") ?? "0");
    if (contentLength > CIMD_MAX_BYTES) throw new Error("客户端元数据文档过大。");
    const text = await readTextWithLimit(response, CIMD_MAX_BYTES, { throwOnExceed: true });
    if (Buffer.byteLength(text, "utf8") > CIMD_MAX_BYTES) throw new Error("客户端元数据文档过大。");
    return JSON.parse(text) as unknown;
  };

  const resolveClient = async (clientId: string): Promise<OAuthClientRecord | null> => {
    if (!clientId) return null;
    const row = store.one("SELECT * FROM oauth_clients WHERE id=?", clientId);
    if (row) {
      return {
        id: String(row.id),
        name: String(row.name),
        redirectUris: JSON.parse(String(row.redirect_uris)) as string[],
        tokenEndpointAuthMethod: String(row.token_endpoint_auth_method) as OAuthClientRecord["tokenEndpointAuthMethod"],
        secretHash: row.secret_hash == null ? null : String(row.secret_hash),
      };
    }
    const cimdUrl = isSafeCimdUrl(clientId);
    if (!cimdUrl) return null;
    const cached = cimdCache.get(clientId);
    if (cached && cached.expiresAt > Date.now()) return cached.client;
    try {
      const raw = await (cimdFetcher ?? defaultCimdFetch)(cimdUrl.toString());
      const doc = cimdDocumentSchema.parse(raw);
      if (doc.client_id !== clientId) return null;
      if (doc.redirect_uris.some((uri) => !isValidRedirectUri(uri))) return null;
      const client: OAuthClientRecord = {
        id: clientId,
        name: doc.client_name ?? cimdUrl.hostname,
        redirectUris: doc.redirect_uris,
        tokenEndpointAuthMethod: "none",
        secretHash: null,
      };
      if (cimdCache.size >= CIMD_CACHE_MAX_ENTRIES) {
        const nowTs = Date.now();
        for (const [k, v] of cimdCache) if (v.expiresAt <= nowTs) cimdCache.delete(k);
        while (cimdCache.size >= CIMD_CACHE_MAX_ENTRIES) {
          const oldest = cimdCache.keys().next().value;
          if (oldest === undefined) break;
          cimdCache.delete(oldest);
        }
      }
      cimdCache.set(clientId, { client, expiresAt: Date.now() + CIMD_CACHE_TTL_MS });
      return client;
    } catch {
      return null;
    }
  };

  // RFC 7591 Dynamic Client Registration
  const dcrLimiter = new BoundedRateLimiter({ windowMs: DCR_WINDOW_MS, max: DCR_PER_IP });
  const authorizeLimiter = new BoundedRateLimiter({ windowMs: DCR_WINDOW_MS, max: OAUTH_AUTHORIZE_PER_IP });
  const tokenLimiter = new BoundedRateLimiter({ windowMs: DCR_WINDOW_MS, max: OAUTH_TOKEN_PER_IP });
  app.post("/oauth/register", (req, res) => {
    const ip = clientIpFromRequest(req);
    const now = Date.now();
    if (!dcrLimiter.allowed(ip, now)) {
      res.status(429).json({ error: "too_many_requests", error_description: "注册请求过于频繁，请稍后再试。" });
      return;
    }
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_client_metadata", error_description: parsed.error.issues[0]?.message ?? "客户端元数据无效。" });
      return;
    }
    const input = parsed.data;
    if (input.redirect_uris.some((uri) => !isValidRedirectUri(uri))) {
      res.status(400).json({ error: "invalid_redirect_uri", error_description: "回调地址必须为 HTTPS 或本机回环 HTTP，且不能包含片段 #。" });
      return;
    }
    const totalClients = Number(store.one("SELECT COUNT(*) AS n FROM oauth_clients")?.n ?? 0);
    if (totalClients >= MAX_CLIENTS) {
      res.status(429).json({ error: "too_many_requests", error_description: "已注册客户端数量达到上限。" });
      return;
    }
    dcrLimiter.record(ip, now);

    const clientId = `mcp_${secret().slice(0, 18)}`;
    const clientName = input.client_name ?? new URL(input.redirect_uris[0]).hostname;
    const authMethod = input.token_endpoint_auth_method;
    const clientSecret = authMethod === "none" ? undefined : `mcp_sec_${secret()}`;
    const issuedAt = Math.floor(now / 1000);

    store.db.prepare(
      "INSERT INTO oauth_clients(id,name,redirect_uris,token_endpoint_auth_method,secret_hash,created_at) VALUES(?,?,?,?,?,?)",
    ).run(clientId, clientName, JSON.stringify(input.redirect_uris), authMethod, clientSecret ? hash(clientSecret) : null, new Date(now).toISOString());

    res.status(201).json({
      client_id: clientId,
      client_name: clientName,
      redirect_uris: input.redirect_uris,
      token_endpoint_auth_method: authMethod,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_id_issued_at: issuedAt,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
    });
  });

  // OAuth 2.1 Authorization Endpoint (browser entry)
  app.get("/oauth/authorize", async (req, res) => {
    const ip = clientIpFromRequest(req);
    if (!authorizeLimiter.hit(ip)) {
      res.status(429).setHeader("Content-Type", "text/html; charset=utf-8")
        .send(errorPageHtml("请求过于频繁", "授权请求过于频繁，请稍后再试。"));
      return;
    }
    const q = (key: string) => (typeof req.query[key] === "string" ? String(req.query[key]) : "");
    const clientId = q("client_id");
    const redirectUri = q("redirect_uri");
    const responseType = q("response_type");
    const codeChallenge = q("code_challenge");
    const codeChallengeMethod = q("code_challenge_method");
    const state = q("state") || undefined;
    const scope = q("scope").trim() || "mcp:read mcp:write";
    const resource = q("resource").trim();

    const client = await resolveClient(clientId);
    if (!client || !redirectUri || !client.redirectUris.includes(redirectUri)) {
      res.status(400).setHeader("Content-Type", "text/html; charset=utf-8")
        .send(errorPageHtml("无效的授权请求", "客户端未注册或回调地址不匹配，已拦截重定向。"));
      return;
    }

    const redirectError = (error: string, description: string) => {
      res.redirect(302, appendQueryParams(redirectUri, { error, error_description: description, state }));
    };

    if (responseType !== "code") {
      redirectError("unsupported_response_type", "只支持 response_type=code。");
      return;
    }
    if (codeChallengeMethod !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
      redirectError("invalid_request", "必须提供有效的 S256 code_challenge。");
      return;
    }

    const origin = publicOrigin(req);
    const expectedMcp = `${origin}/mcp`;
    let normalizedResource: string | null = null;
    if (resource) {
      const cleaned = normalizeResource(resource);
      if (cleaned !== expectedMcp && cleaned !== origin) {
        redirectError("invalid_target", "请求的 resource 与本 MCP 服务不匹配。");
        return;
      }
      normalizedResource = cleaned;
    }

    const requestId = id();
    const now = Date.now();
    store.db.prepare("DELETE FROM oauth_auth_requests WHERE expires <= ?").run(now);
    const pendingCount = Number(store.one("SELECT COUNT(*) AS n FROM oauth_auth_requests WHERE status='pending' AND expires > ?", now)?.n ?? 0);
    if (pendingCount >= MAX_PENDING_AUTH_REQUESTS) {
      res.status(429).setHeader("Content-Type", "text/html; charset=utf-8")
        .send(errorPageHtml("请求过多", "当前待处理的授权请求过多，请稍后再试。"));
      return;
    }
    store.db.prepare(
      `INSERT INTO oauth_auth_requests(id,client_id,client_name,redirect_uri,state,scope,resource,code_challenge,code_challenge_method,status,created_at,expires)
       VALUES(?,?,?,?,?,?,?,?,?,'pending',?,?)`,
    ).run(
      requestId,
      client.id,
      client.name,
      redirectUri,
      state ?? null,
      scope,
      normalizedResource,
      codeChallenge,
      codeChallengeMethod,
      new Date(now).toISOString(),
      now + AUTH_REQUEST_TTL_MS,
    );

    res.redirect(302, `/?oauth_request=${encodeURIComponent(requestId)}`);
  });

  // Browser-only consent inspection and decision endpoints
  const cookieUser = (req: Request): User => {
    if (req.headers.authorization) fail(403, "授权确认必须使用浏览器登录会话。", "forbidden");
    const user = sessionUser(req);
    if (!user) fail(401, "请先登录。", "unauthorized");
    return user;
  };

  app.get("/api/oauth/requests/:id", (req, res) => {
    cookieUser(req);
    const row = store.one("SELECT * FROM oauth_auth_requests WHERE id=?", String(req.params.id));
    if (!row) fail(404, "授权请求不存在。", "not_found");
    if (Number(row.expires) <= Date.now()) fail(410, "授权请求已过期。", "gone");
    if (row.status !== "pending") fail(409, "该授权请求已被处理。", "conflict");

    const redirectUri = String(row.redirect_uri);
    res.json({
      id: String(row.id),
      clientName: String(row.client_name),
      redirectUri,
      redirectHost: new URL(redirectUri).host,
      defaultAccess: parseScopeAccess(String(row.scope)),
      expiresAt: new Date(Number(row.expires)).toISOString(),
    });
  });

  const decisionSchema = z.object({
    approve: z.boolean(),
    access: z.enum(["read", "write"]).optional(),
  }).strict();

  app.post("/api/oauth/requests/:id/decision", (req, res) => {
    const user = cookieUser(req);
    const input = decisionSchema.parse(req.body ?? {});
    const requestId = String(req.params.id);

    const redirectTo = store.transaction(() => {
      const row = store.one("SELECT * FROM oauth_auth_requests WHERE id=?", requestId);
      if (!row) fail(404, "授权请求不存在。", "not_found");
      if (Number(row.expires) <= Date.now()) fail(410, "授权请求已过期。", "gone");
      if (row.status !== "pending") fail(409, "该授权请求已被处理。", "conflict");

      const redirectUri = String(row.redirect_uri);
      const state = row.state == null ? undefined : String(row.state);

      if (!input.approve) {
        const update = store.db.prepare("UPDATE oauth_auth_requests SET status='denied' WHERE id=? AND status='pending'").run(requestId);
        if (Number(update.changes) !== 1) fail(409, "该授权请求已被处理。", "conflict");
        return appendQueryParams(redirectUri, { error: "access_denied", error_description: "用户拒绝了访问授权。", state });
      }

      const access = input.access ?? parseScopeAccess(String(row.scope));
      const scope = access === "read" ? "mcp:read" : "mcp:read mcp:write";
      const code = secret();
      const now = Date.now();
      const update = store.db.prepare("UPDATE oauth_auth_requests SET status='approved' WHERE id=? AND status='pending'").run(requestId);
      if (Number(update.changes) !== 1) fail(409, "该授权请求已被处理。", "conflict");

      store.db.prepare(
        `INSERT INTO oauth_codes(code_hash,client_id,client_name,user_id,redirect_uri,access,scope,resource,code_challenge,used,token_id,expires)
         VALUES(?,?,?,?,?,?,?,?,?,0,NULL,?)`,
      ).run(
        hash(code),
        String(row.client_id),
        String(row.client_name),
        user.id,
        redirectUri,
        access,
        scope,
        row.resource == null ? null : String(row.resource),
        String(row.code_challenge),
        now + AUTH_CODE_TTL_MS,
      );

      return appendQueryParams(redirectUri, { code, state });
    });

    res.json({ redirectTo });
  });

  // Helper to revoke a token completely across all linked tables
  const revokeTokenById = (tokenId: string) => {
    store.transaction(() => {
      store.db.prepare("DELETE FROM token_events WHERE token_id=?").run(tokenId);
      store.db.prepare("DELETE FROM webhook_deliveries WHERE token_id=?").run(tokenId);
      store.db.prepare("UPDATE agent_auth_requests SET token_id=NULL, granted_token=NULL, granted_webhook_secret=NULL WHERE token_id=?").run(tokenId);
      store.db.prepare("UPDATE oauth_codes SET token_id=NULL WHERE token_id=?").run(tokenId);
      store.db.prepare("DELETE FROM oauth_grants WHERE token_id=?").run(tokenId);
      store.db.prepare("DELETE FROM sessions WHERE token_id=?").run(tokenId);
      store.db.prepare("DELETE FROM tokens WHERE id=?").run(tokenId);
      store.collaboration.notifyPermissionChange({ tokenId });
    });
  };

  // Token & Revoke Endpoints support both form-urlencoded and JSON
  const oauthBodyParser = express.urlencoded({ extended: false, limit: "64kb" });

  const extractClientCredentials = (req: Request, body: Record<string, unknown>) => {
    let basicId: string | undefined;
    let basicSecret: string | undefined;
    const auth = req.headers.authorization ?? "";
    const match = /^Basic\s+(.+)$/i.exec(auth);
    if (match) {
      const decoded = Buffer.from(match[1], "base64").toString("utf8");
      const sep = decoded.indexOf(":");
      if (sep >= 0) {
        basicId = decodeURIComponent(decoded.slice(0, sep));
        basicSecret = decodeURIComponent(decoded.slice(sep + 1));
      }
    }
    const bodyId = typeof body.client_id === "string" ? body.client_id : undefined;
    const bodySecret = typeof body.client_secret === "string" ? body.client_secret : undefined;
    if (basicId && bodyId && basicId !== bodyId) {
      return { conflict: true as const, clientId: "", clientSecret: undefined, usedBasic: true };
    }
    return {
      conflict: false as const,
      clientId: basicId ?? bodyId ?? "",
      clientSecret: basicSecret ?? bodySecret,
      usedBasic: Boolean(basicId),
    };
  };

  const verifyClientSecret = (client: OAuthClientRecord | null, clientSecret: string | undefined, usedBasic: boolean): boolean => {
    if (!client) return true; // CIMD public clients are stored with authMethod='none' when resolved
    if (client.tokenEndpointAuthMethod === "none") return true;
    if (client.tokenEndpointAuthMethod === "client_secret_basic" && !usedBasic) return false;
    if (!client.secretHash || !clientSecret) return false;
    return safeHexEqual(hash(clientSecret), client.secretHash);
  };

  app.post("/oauth/token", oauthBodyParser, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");

    const oauthErr = (status: number, error: string, error_description: string) => {
      res.status(status).json({ error, error_description });
    };
    if (!tokenLimiter.hit(clientIpFromRequest(req))) {
      return oauthErr(429, "too_many_requests", "令牌请求过于频繁，请稍后再试。");
    }

    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const grantType = typeof body.grant_type === "string" ? body.grant_type : "";
    const creds = extractClientCredentials(req, body);
    if (creds.conflict) return oauthErr(400, "invalid_request", "客户端标识不一致。");
    if (!creds.clientId) return oauthErr(400, "invalid_request", "缺少 client_id。");

    const client = await resolveClient(creds.clientId);
    if (!client) return oauthErr(401, "invalid_client", "无效的客户端。");
    if (!verifyClientSecret(client, creds.clientSecret, creds.usedBasic)) {
      return oauthErr(401, "invalid_client", "客户端凭据校验失败。");
    }

    if (grantType === "authorization_code") {
      const code = typeof body.code === "string" ? body.code : "";
      const redirectUri = typeof body.redirect_uri === "string" ? body.redirect_uri : "";
      const codeVerifier = typeof body.code_verifier === "string" ? body.code_verifier : "";
      const resource = typeof body.resource === "string" ? normalizeResource(body.resource) : "";
      if (!code || !redirectUri || !codeVerifier) {
        return oauthErr(400, "invalid_request", "缺少 code、redirect_uri 或 code_verifier。");
      }

      const codeHash = hash(code);
      const row = store.one("SELECT * FROM oauth_codes WHERE code_hash=?", codeHash);
      if (!row) return oauthErr(400, "invalid_grant", "授权码无效。");

      // OAuth 2.1 replay protection: revoke the previously minted grant on second use.
      if (Number(row.used) === 1) {
        if (row.token_id) revokeTokenById(String(row.token_id));
        return oauthErr(400, "invalid_grant", "检测到授权码重放，已撤销相关会话。");
      }
      if (Number(row.expires) <= Date.now()) return oauthErr(400, "invalid_grant", "授权码已过期。");
      if (String(row.client_id) !== creds.clientId || String(row.redirect_uri) !== redirectUri) {
        return oauthErr(400, "invalid_grant", "授权码与客户端或回调地址不匹配。");
      }

      const origin = publicOrigin(req);
      const expectedMcp = `${origin}/mcp`;
      const rowResource = row.resource == null ? null : String(row.resource);
      if (resource) {
        if (rowResource ? resource !== rowResource : resource !== expectedMcp && resource !== origin) {
          return oauthErr(400, "invalid_target", "resource 参数与授权时不一致。");
        }
      }

      const computedChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
      if (!safeHexEqual(computedChallenge, String(row.code_challenge))) {
        return oauthErr(400, "invalid_grant", "PKCE 校验失败。");
      }

      const now = Date.now();
      const accessToken = `notes_mcp_${secret()}`;
      const refreshToken = `notes_rt_${secret()}`;
      const tokenId = id();
      const clientName = String(row.client_name);
      const preset = presetForName(clientName);
      const avatar = preset ? `preset:${preset}` : "initial";

      const minted = store.transaction(() => {
        const consumed = store.db.prepare("UPDATE oauth_codes SET used=1 WHERE code_hash=? AND used=0").run(codeHash);
        if (Number(consumed.changes) !== 1) return false;
        store.db.prepare(
          "INSERT INTO tokens(id,hash,user_id,name,display_name,avatar,access,created_at,last_used_at,embed) VALUES(?,?,?,?,?,?,?,?,NULL,0)",
        ).run(
          tokenId,
          hash(accessToken),
          String(row.user_id),
          clientName,
          null,
          avatar,
          String(row.access),
          new Date(now).toISOString(),
        );
        store.db.prepare(
          "INSERT INTO oauth_grants(token_id,client_id,refresh_hash,scope,resource,access_expires,refresh_expires) VALUES(?,?,?,?,?,?,?)",
        ).run(
          tokenId,
          String(row.client_id),
          hash(refreshToken),
          String(row.scope),
          rowResource,
          now + ACCESS_TTL_MS,
          now + REFRESH_TTL_MS,
        );
        store.db.prepare("UPDATE oauth_codes SET token_id=? WHERE code_hash=?").run(tokenId, codeHash);
        return true;
      });

      if (!minted) return oauthErr(400, "invalid_grant", "授权码已被使用。");

      res.json({
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: Math.floor(ACCESS_TTL_MS / 1000),
        refresh_token: refreshToken,
        scope: String(row.scope),
      });
      return;
    }

    if (grantType === "refresh_token") {
      const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token : "";
      if (!refreshToken) return oauthErr(400, "invalid_request", "缺少 refresh_token。");

      const grant = store.one(
        `SELECT g.*, t.user_id, t.access FROM oauth_grants g
         JOIN tokens t ON t.id = g.token_id
         WHERE g.refresh_hash=?`,
        hash(refreshToken),
      );
      if (!grant) return oauthErr(400, "invalid_grant", "刷新令牌无效或已撤销。");
      if (store.isUserDisabled(String(grant.user_id))) return oauthErr(403, "invalid_grant", "此账号已被管理员停用。");
      if (Number(grant.refresh_expires) <= Date.now()) return oauthErr(400, "invalid_grant", "刷新令牌已过期。");
      if (String(grant.client_id) !== creds.clientId) {
        return oauthErr(400, "invalid_grant", "刷新令牌不属于该客户端。");
      }

      const now = Date.now();
      const nextAccess = `notes_mcp_${secret()}`;
      const nextRefresh = `notes_rt_${secret()}`;
      const tokenId = String(grant.token_id);

      store.transaction(() => {
        store.db.prepare("UPDATE tokens SET hash=? WHERE id=?").run(hash(nextAccess), tokenId);
        store.db.prepare(
          "UPDATE oauth_grants SET refresh_hash=?, access_expires=?, refresh_expires=? WHERE token_id=?",
        ).run(hash(nextRefresh), now + ACCESS_TTL_MS, now + REFRESH_TTL_MS, tokenId);
      });

      res.json({
        access_token: nextAccess,
        token_type: "Bearer",
        expires_in: Math.floor(ACCESS_TTL_MS / 1000),
        refresh_token: nextRefresh,
        scope: String(grant.scope),
      });
      return;
    }

    oauthErr(400, "unsupported_grant_type", "不支持的 grant_type。");
  });

  // RFC 7009 Token Revocation
  app.post("/oauth/revoke", oauthBodyParser, (req, res) => {
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const token = typeof body.token === "string" ? body.token : "";
    if (token) {
      const tokenHash = hash(token);
      const byAccess = store.one("SELECT id FROM tokens WHERE hash=?", tokenHash);
      const byRefresh = byAccess ? undefined : store.one("SELECT token_id AS id FROM oauth_grants WHERE refresh_hash=?", tokenHash);
      const targetId = byAccess?.id ?? byRefresh?.id;
      if (targetId) revokeTokenById(String(targetId));
    }
    res.status(200).json({});
  });

  const isOAuthToken = (tokenId: string): boolean =>
    Boolean(store.one("SELECT 1 FROM oauth_grants WHERE token_id=?", tokenId));

  const authenticateMcp = (req: Request, res: Response): Actor | null => {
    const origin = publicOrigin(req);
    const metadataUrl = `${origin}/.well-known/oauth-protected-resource/mcp`;
    const deny = (err?: string, headerDescription?: string, bodyMessage?: string): null => {
      const parts = [`Bearer resource_metadata="${metadataUrl}"`, 'scope="mcp:read mcp:write"'];
      if (err) parts.push(`error="${err}"`);
      if (headerDescription) parts.push(`error_description="${headerDescription.replace(/"/g, "'")}"`);
      res.setHeader("WWW-Authenticate", parts.join(", "));
      res.status(401).json({ error: bodyMessage ?? "需要 Bearer 令牌访问 MCP。", code: "unauthorized" });
      return null;
    };

    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "")?.[1]?.trim();
    if (!bearer) return deny();

    const delegated = options.resolveDelegatedToken?.(bearer);
    if (delegated) {
      options.onAgentActivity?.(delegated.user.id);
      return delegated;
    }

    const row = store.one("SELECT * FROM tokens WHERE hash=?", hash(bearer)) as Row | undefined;
    if (!row) return deny("invalid_token", "Invalid or revoked token", "令牌无效或已撤销。");

    const tokenId = String(row.id);
    const grant = store.one("SELECT * FROM oauth_grants WHERE token_id=?", tokenId);
    if (grant) {
      if (Number(grant.access_expires) <= Date.now()) {
        return deny("invalid_token", "Access token expired", "访问令牌已过期。");
      }
      if (grant.resource) {
        const resBound = normalizeResource(String(grant.resource));
        if (resBound !== mcpResource(req) && resBound !== origin) {
          return deny("invalid_token", "Token resource mismatch", "令牌资源范围不匹配。");
        }
      }
    }

    const user = store.userById(String(row.user_id));
    if (!user) return deny("invalid_token", "Account not found", "账号不存在。");
    if (store.isUserDisabled(user.id)) return deny("invalid_token", "Account disabled", "此账号已被管理员停用。");

    store.db.prepare("UPDATE tokens SET last_used_at=? WHERE id=?").run(new Date().toISOString(), tokenId);
    options.onAgentActivity?.(user.id);
    const avatar = String(row.avatar ?? "initial");
    return {
      user,
      tokenId,
      tokenAccess: row.access as "read" | "write",
      tokenAllowedScopes: parseAllowedScopes(row.allowed_scopes),
      displayName: row.display_name == null ? String(row.name) : String(row.display_name),
      avatar: tokenAvatarUrl(tokenId, avatar) ?? avatar,
    };
  };

  return { authenticateMcp, isOAuthToken, publicOrigin };
}
