import express, { type Express, type NextFunction, type Request, type Response } from "express";
import compression from "compression";
import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { clientUserAgent, type ActivityTracker } from "./admin.ts";
import type { AgentRunnerHub } from "./agent-runners.ts";
import type { SocketCredentials } from "./collaboration-socket.ts";
import type { LoginMethod } from "./desktop-auth.ts";
import type { createEmbed } from "./embed.ts";
import { importCommitting } from "./import.ts";
import type { createRemoteMounts } from "./remote-mounts.ts";
import { fail, hash, HttpError, secret, type Actor, type Store, type User } from "./store.ts";
import { parseAllowedScopes, tokenAvatarUrl } from "./token-identity.ts";

export type EmbedService = ReturnType<typeof createEmbed>;
export type RemoteMountsService = ReturnType<typeof createRemoteMounts>;

export interface PackageMeta {
  name: string;
  version: string;
  repository: string;
  contact: string;
}

const currentTime = () => new Date().toISOString();

// Site about data (UC-29): name/version/repository come from the deployed
// package.json so the admin console never maintains a second copy.
export function loadPackageMeta(): PackageMeta {
  const fallback: PackageMeta = { name: "heinote", version: "", repository: "", contact: "" };
  try {
    const manifest = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"));
    const raw = manifest.repository;
    let repository = typeof raw === "string" ? raw : typeof raw?.url === "string" ? raw.url : "";
    repository = repository.replace(/^git\+/, "").replace(/^git:\/\//, "https://").replace(/\.git$/, "");
    const shorthand = /^github:(.+)$/.exec(repository);
    if (shorthand) repository = `https://github.com/${shorthand[1]}`;
    const rawAuthor = manifest.author;
    let contact = "";
    if (typeof rawAuthor === "string") {
      contact = /<([^>\s]+@[^>\s]+)>/.exec(rawAuthor)?.[1]?.trim() ?? "";
    } else if (rawAuthor && typeof rawAuthor.email === "string") {
      contact = rawAuthor.email.trim();
    }
    return {
      name: typeof manifest.name === "string" ? manifest.name : fallback.name,
      version: typeof manifest.version === "string" ? manifest.version : "",
      repository,
      contact,
    };
  } catch {
    return fallback;
  }
}

export function createBuildIdResolver(options: {
  buildId?: string;
  dev?: boolean;
  distIndexPath: string;
  appVersion: string;
}): () => string {
  let cachedDistBuild: { mtimeMs: number; buildId: string } | null = null;
  return (): string => {
    if (options.buildId !== undefined) return options.buildId;
    if (options.dev) return "dev";
    try {
      const mtimeMs = statSync(options.distIndexPath).mtimeMs;
      if (cachedDistBuild && cachedDistBuild.mtimeMs === mtimeMs) {
        return cachedDistBuild.buildId;
      }
      const html = readFileSync(options.distIndexPath, "utf8");
      const match = /<meta\s+name="heinote-build"\s+content="([^"]+)"/i.exec(html);
      const buildId = match?.[1]?.trim() || options.appVersion;
      cachedDistBuild = { mtimeMs, buildId };
      return buildId;
    } catch {
      return options.appVersion;
    }
  };
}

const isRawBodyPath = (path: string) =>
  path.startsWith("/api/files/")
  || path.startsWith("/api/v1/files/")
  || /^\/api\/v1\/imports\/[^/]+\/parts\/\d+\/?$/i.test(path)
  || /^\/api\/account\/import\/(obsidian|notion|onenote)\/?$/i.test(path)
  || /^\/api\/account\/avatar\/?$/i.test(path)
  || /^\/api\/tokens\/[^/]+\/avatar\/?$/i.test(path)
  || /^\/api\/admin\/update-upload\/?$/i.test(path);

const isLargeJsonPath = (path: string) =>
  path.startsWith("/api/records/")
  || path.startsWith("/api/v1/pages")
  || path.startsWith("/api/v1/databases")
  || path.startsWith("/api/v1/memos")
  || path.startsWith("/api/v1/todos")
  || path.startsWith("/api/v1/operations")
  || path === "/api/auth/desktop/import-markdown"
  || path === "/mcp";

export function attachSecurityMiddleware(
  app: Express,
  deps: {
    secure: boolean;
    publicUrl?: string;
    embed: EmbedService;
    remoteMounts: RemoteMountsService;
    appVersion: string;
  },
): void {
  const { secure, publicUrl, embed, remoteMounts, appVersion } = deps;

  // ISS-12: gzip JSON payloads in-app; skip SSE streams so frames flush immediately.
  app.use(compression({
    filter: (req, res) => {
      if (req.path === "/api/v1/events" || req.path.endsWith("/events") || req.headers.accept?.includes("text/event-stream")) {
        return false;
      }
      return compression.filter(req, res);
    },
  }));
  app.disable("x-powered-by");

  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    // Keep microphone usable on same-origin for Memos voice recording.
    res.setHeader("Permissions-Policy", "camera=(), geolocation=()");
    if (secure) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    const reqOrigin = req.get("origin");
    if (req.method === "OPTIONS" && reqOrigin && remoteMounts.isAllowedCorsOrigin(reqOrigin)) {
      const requestedMethod = req.get("access-control-request-method") ?? "GET";
      if (remoteMounts.isMountAccessiblePath(req.path, requestedMethod)) {
        res.setHeader("Access-Control-Allow-Origin", reqOrigin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-File-Name, X-HeiNote-Profile");
        res.setHeader("Access-Control-Max-Age", "600");
        res.status(204).end();
        return;
      }
    }
    const isMountBearer = remoteMounts.isMountTokenHeader(req.headers.authorization);
    const hasMountTicket = typeof req.query.mount_ticket === "string" && req.query.mount_ticket.trim().length > 0;
    const mountCors = Boolean(
      reqOrigin
      && remoteMounts.isAllowedCorsOrigin(reqOrigin)
      && (isMountBearer || hasMountTicket)
      && remoteMounts.isMountAccessiblePath(req.path, req.method),
    );
    if (mountCors && reqOrigin) {
      res.setHeader("Access-Control-Allow-Origin", reqOrigin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Expose-Headers", "ETag, Content-Disposition, X-HeiNote-Version");
    }
    if (hasMountTicket && (req.method === "GET" || req.method === "HEAD")) {
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    }
    const frameOrigin = embed.frameOrigin(req);
    const frameable = !req.path.startsWith("/api/") && frameOrigin;
    if (frameable) {
      const writeHead = res.writeHead;
      res.writeHead = function (...args: Parameters<typeof writeHead>) {
        res.setHeader("Content-Security-Policy", `frame-ancestors 'self' ${frameOrigin}`);
        return writeHead.apply(res, args);
      } as typeof writeHead;
    } else res.setHeader("X-Frame-Options", "DENY");
    if (req.path.startsWith("/api/") || req.path.startsWith("/oauth/") || req.path === "/mcp") res.setHeader("Cache-Control", "no-store");
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      const expected = publicUrl ? new URL(publicUrl).origin : `${req.protocol}://${req.get("host")}`;
      const crossSiteApi = mountCors
        || isMountBearer
        || req.path === "/api/v1/embed/tickets"
        || req.path === "/mcp"
        || req.path === "/oauth/register"
        || req.path === "/oauth/token"
        || req.path === "/oauth/revoke"
        || req.path === "/share-target";
      if (!crossSiteApi && ((reqOrigin && reqOrigin !== expected) || req.get("sec-fetch-site") === "cross-site")) {
        return next(new HttpError(403, "请求来源无效。"));
      }
    }
    next();
  });

  attachBodyAndApiGuards(app, { embed, appVersion });
}

function attachBodyAndApiGuards(app: Express, deps: { embed: EmbedService; appVersion: string }): void {
  const { embed, appVersion } = deps;
  const largeJsonParser = express.json({ limit: "16mb" });
  const defaultJsonParser = express.json({ limit: "1mb" });
  app.use((req, res, next) => {
    if (isRawBodyPath(req.path)) return next();
    return (isLargeJsonPath(req.path) ? largeJsonParser : defaultJsonParser)(req, res, next);
  });
  app.use("/api", (req, _res, next) => {
    if (embed.resolve(req) && embed.denied(req.path, req.method)) fail(403, "嵌入会话不可访问账号管理。", "forbidden");
    next();
  });
  app.use("/api", (req, _res, next) => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
    if (
      req.path.startsWith("/account/import")
      || req.path.startsWith("/v1/imports")
      || req.path.startsWith("/admin/update-apply")
      || req.path.startsWith("/admin/update-upload")
      || req.path.startsWith("/admin/desktop-update/")
      || req.path.startsWith("/auth/")
      || req.path.startsWith("/v1/embed/")
    ) return next();
    if (importCommitting()) return fail(503, "导入提交中，请稍后再试。", "import_running");
    next();
  });
  app.use("/api/v1", (_req, res, next) => {
    res.set("Link", '</llms.txt>; rel="describedby"');
    if (appVersion) res.set("X-HeiNote-Version", appVersion);
    next();
  });
}

function resolveBearerActor(
  req: Request,
  store: Store,
  tracker: ActivityTracker,
  runners: AgentRunnerHub,
): Actor {
  if (!req.path.startsWith("/api/v1/")) fail(403, "Agent 令牌仅可调用内容 API。");
  const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
  const delegated = token ? runners.resolveDelegatedToken(token) : null;
  if (delegated) {
    tracker.touch(delegated.user.id, "agent");
    return delegated;
  }
  const row = token && store.one("SELECT * FROM tokens WHERE hash=?", hash(token));
  if (!row) fail(401, "令牌无效或已撤销。", "unauthorized");
  const tokenId = String(row.id);
  if (store.one("SELECT 1 FROM oauth_grants WHERE token_id=?", tokenId)) {
    fail(403, "MCP OAuth 令牌仅可访问 /mcp 端点。", "forbidden");
  }
  const user = store.userById(String(row.user_id));
  if (!user) fail(401, "账号不存在。");
  if (store.isUserDisabled(user.id)) fail(403, "此账号已被管理员停用。", "account_disabled");
  store.db.prepare("UPDATE tokens SET last_used_at=? WHERE id=?").run(currentTime(), tokenId);
  tracker.touch(user.id, "agent");
  const avatar = String(row.avatar ?? "initial");
  const tokenDeviceId = row.device_id ? String(row.device_id) : null;
  const baseActor: Actor = {
    user,
    tokenId,
    tokenDeviceId,
    tokenAccess: row.access as "read" | "write",
    tokenAdminRead: Number(row.admin_read ?? 0) === 1,
    tokenAllowedScopes: parseAllowedScopes(row.allowed_scopes),
    displayName: row.display_name == null ? String(row.name) : String(row.display_name),
    avatar: tokenAvatarUrl(tokenId, avatar) ?? avatar,
  };
  const rawProfileHeader = req.headers["x-heinote-profile"];
  const requestedProfileId = typeof rawProfileHeader === "string" ? rawProfileHeader.trim() : "";
  if (requestedProfileId) {
    if (!tokenDeviceId) {
      fail(403, "仅已授权的设备令牌可切换持久 Agent Profile，普通 API 令牌不可指定其他身份。", "device_token_required");
    }
    const profile = runners.resolveProfileActor(user.id, requestedProfileId, tokenDeviceId);
    if (!profile) fail(400, "指定的 Agent Profile 不存在或不属于当前已授权设备。", "invalid_profile");
    return {
      ...baseActor,
      agentProfileId: profile.id,
      displayName: profile.displayName,
      avatar: profile.avatar,
    };
  }
  return baseActor;
}

function createSocketAuthResolvers(store: Store, embed: EmbedService, remoteMounts: RemoteMountsService) {
  const resolveSocketCredentials = (req: Parameters<typeof remoteMounts.resolveMountSocketCredentials>[0]): SocketCredentials => {
    const mountCreds = remoteMounts.resolveMountSocketCredentials(req);
    if (mountCreds) return mountCreds;
    if (req.headers.authorization) fail(403, "实时连接使用浏览器会话。");
    const embedHash = embed.cookieHash(req.headers.cookie);
    if (embedHash) {
      const embedded = embed.resolveByHash(embedHash);
      if (embedded) return { embedHash, userId: embedded.user.id, tokenId: embedded.tokenId };
    }
    const rawSession = /(?:^|;\s*)notes_session=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
    const sessionHash = rawSession ? hash(rawSession) : undefined;
    if (sessionHash) {
      const resolved = store.resolveSessionByHash(sessionHash);
      if (resolved) return { sessionHash, userId: resolved.user.id };
    }
    fail(401, "请重新登录。", "unauthorized");
  };

  const resolveSocketActor = (creds: SocketCredentials): Actor => {
    if (creds.mountGrantId) return remoteMounts.resolveMountSocketActor(creds);
    if (creds.embedHash) {
      const embedded = embed.resolveByHash(creds.embedHash);
      if (!embedded) fail(401, "请重新登录。", "unauthorized");
      return {
        user: embedded.user,
        tokenId: embedded.tokenId,
        tokenAccess: embedded.tokenAccess,
        displayName: embedded.displayName,
        avatar: embedded.avatar,
      };
    }
    if (creds.sessionHash) {
      const resolved = store.resolveSessionByHash(creds.sessionHash);
      if (!resolved) fail(401, "请重新登录。", "unauthorized");
      return resolved;
    }
    fail(401, "请重新登录。", "unauthorized");
  };

  return { resolveSocketCredentials, resolveSocketActor };
}

export function createAuthHelpers(deps: {
  store: Store;
  tracker: ActivityTracker;
  embed: EmbedService;
  remoteMounts: RemoteMountsService;
  runners: AgentRunnerHub;
  secure: boolean;
}) {
  const { store, tracker, embed, remoteMounts, runners, secure } = deps;

  const cookie = (req: Request) => /(?:^|;\s*)notes_session=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];

  const sessionUser = (req: Request): User | undefined => {
    const token = cookie(req);
    if (!token) return;
    const tokenHash = hash(token);
    const row = store.one("SELECT u.* FROM users u JOIN sessions s ON u.id=s.user_id WHERE s.hash=? AND s.expires>? AND COALESCE(u.disabled,0)=0", tokenHash, Date.now());
    if (!row) return;
    const user = store.user(row);
    tracker.touch(user.id, "web", tokenHash);
    return user;
  };

  const actor = (req: Request): Actor => {
    const mounted = remoteMounts.resolveMountActor(req);
    if (mounted) return mounted;
    if (req.headers.authorization) return resolveBearerActor(req, store, tracker, runners);
    const embedded = embed.actorFor(req);
    if (embedded) return embedded;
    const user = sessionUser(req);
    if (!user) fail(401, "请先登录。", "unauthorized");
    return { user };
  };

  const admin = (req: Request) => {
    const who = actor(req);
    if (who.user.siteRole !== "admin") fail(403, "需要站点管理员权限。");
    return who;
  };

  const adminRead = (req: Request) => {
    const who = actor(req);
    if (who.user.siteRole !== "admin") fail(403, "需要站点管理员权限。", "forbidden");
    if (who.tokenId !== undefined && !who.tokenAdminRead) {
      fail(403, "此令牌未开启只读运维数据权限。请在账号设置中为该令牌勾选「允许只读访问站点运维数据」。", "admin_read_required");
    }
    return who;
  };

  const establish = (req: Request, res: Response, userId: string, method: LoginMethod = "password") => {
    const previous = cookie(req);
    if (previous) {
      const prevHash = hash(previous);
      store.db.prepare("DELETE FROM sessions WHERE hash=?").run(prevHash);
      store.collaboration.notifyPermissionChange({ sessionHash: prevHash });
    }
    const token = secret();
    const nowIso = currentTime();
    store.db.prepare(
      "INSERT INTO sessions(hash,user_id,expires,created_at,last_seen_at,user_agent) VALUES(?,?,?,?,?,?)",
    ).run(hash(token), userId, Date.now() + 30 * 86400000, nowIso, nowIso, clientUserAgent(req));
    tracker.recordLogin(userId, method, req);
    res.cookie("notes_session", token, { httpOnly: true, sameSite: "lax", secure, maxAge: 30 * 86400000, path: "/" });
  };

  const { resolveSocketCredentials, resolveSocketActor } = createSocketAuthResolvers(store, embed, remoteMounts);
  return { cookie, sessionUser, actor, admin, adminRead, establish, resolveSocketCredentials, resolveSocketActor };
}

export function attachErrorHandler(app: Express): void {
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof z.ZodError) {
      const [first] = error.issues;
      const where = first?.path?.join(".") ?? "";
      const reason = first?.message ?? "";
      res.status(400).json({
        error: reason ? (where ? `${where}：${reason}` : `输入格式无效：${reason}`) : "输入格式无效。",
        code: "bad_request",
        details: error.issues.map((issue) => ({ path: issue.path, message: issue.message })),
      });
      return;
    }
    if (error instanceof HttpError) {
      const quota = (error as { quota?: unknown }).quota;
      const missingParts = (error as { missingParts?: unknown }).missingParts;
      res.status(error.status).json({
        error: error.message,
        code: error.code,
        ...(quota ? { quota } : {}),
        ...(missingParts ? { missingParts } : {}),
      });
      return;
    }
    if ((error as { type?: string })?.type === "entity.too.large") {
      res.status(413).json({ error: "请求过大。", code: "too_large" });
      return;
    }
    if (error instanceof SyntaxError) {
      res.status(400).json({ error: "JSON 格式无效。", code: "bad_request" });
      return;
    }
    console.error(error);
    res.status(500).json({ error: "服务暂时无法完成请求。", code: "internal_error" });
  });
}
