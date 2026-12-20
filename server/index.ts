import express, { type Request, type Response, type NextFunction } from "express";
import compression from "compression";
import { createHash, scrypt, timingSafeEqual, randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { Store, fail, hash, id, secret, HttpError, writeSchema, asAuthor, type Actor, type Row, type User } from "./store.ts";
import { restoredPage } from "../src/core/versions.ts";
import type { LoadedNotePage, StoredFile } from "../src/core/types.ts";
import { fileUploadLimits } from "./files.ts";
import {
  abortFileUploadSession,
  cloneStoredFile,
  completeFileUploadSession,
  createFileUploadSession,
  getFileUploadSession,
  listScopeFiles,
  serveStoredFile,
  streamDirectFileUpload,
  uploadFilePart,
} from "./file-uploads.ts";
import { pageOpSubmissionSchema } from "./collaboration.ts";
import { attachCollaborationSocket, PresenceHub, type SocketCredentials } from "./collaboration-socket.ts";
import { attachAgentFiles } from "./agent-files.ts";
import { attachAgentImports } from "./agent-imports.ts";
import { attachAgentCopy } from "./agent-copy.ts";
import { attachAgentOrganize } from "./agent-organize.ts";
import { transferPageTree, transferSchema } from "./tree-transfer.ts";
import { attachAgentOperations } from "./agent-operations.ts";
import { attachAgentDatabases } from "./agent-databases.ts";
import { attachAgentSearch } from "./agent-search.ts";
import {
  createDocumentPage,
  createDocumentPageWithScope,
  createPageInputSchema,
  exportPageMarkdown,
  listAgentPages,
  listAgentSpaces,
  patchDocumentPage,
  resolveTargetScopeForCreate,
} from "./agent-pages.ts";
import { attachMemos } from "./memos.ts";
import { attachTodos } from "./todos.ts";
import { attachPageChat, chatCountsForPages, postWorkspaceMessage, publicChatFileRefs } from "./page-chat.ts";
import { AgentRunnerHub, attachAgentRunnerRoutes } from "./agent-runners.ts";
import { normalizeChatMode } from "../src/core/page-chat.ts";
import { attachAgentAuthRequests, pendingAuthRequests } from "./agent-auth-requests.ts";
import {
  attachAgentWebhooks,
  DEFAULT_WEBHOOK_EVENTS,
  generateWebhookSecret,
  parseWebhookEvents,
  webhookEventsSchema,
  WebhookManager,
  type WebhookManagerOptions,
} from "./webhooks.ts";
import { attachShareJoinRequests, pendingJoinRequestsForOwner, viewerStateForPublicShare } from "./share-join-requests.ts";
import { attachAgentOnboarding } from "./agent-onboarding.ts";
import { attachCliDistribution, type CliDistributionOptions } from "./cli-distribution.ts";
import { attachAppConnections } from "./app-connections.ts";
import { attachPublicApp } from "./public-app.ts";
import {
  buildPublicShareRenderData,
  buildRobotsTxt,
  buildSitemapXml,
  escapeJsonForHtmlScript,
  injectPublicShareHead,
  normalizeSharePresentation,
  normalizeShareSlug,
  prefersMarkdownExplicitly,
} from "./public-meta.ts";
import { attachMcpOAuth, type CimdFetcher } from "./mcp-oauth.ts";
import { attachMcp } from "./mcp.ts";
import { activePage, mutation } from "./mutation.ts";
import { attachKnowledgeBases, spaceSummary } from "./knowledge-bases.ts";
import { ActivityTracker, attachAdminRoutes, clientUserAgent } from "./admin.ts";
import { MAX_AVATAR_BYTES, prepareAvatarAsset } from "./avatars.ts";
import { AVATAR_PRESETS, eventDto, normalizeAllowedScopesInput, parseAllowedScopes, parseTokenAvatar, recordTokenEvent, tokenAvatarRef, tokenAvatarScope, tokenAvatarUrl, tokenDto } from "./token-identity.ts";
import { attachGithubAuth, githubConfigFromEnvironment, type GithubConfig } from "./github-auth.ts";
import { attachPeerAuth } from "./peer-auth.ts";
import { createRemoteMounts } from "./remote-mounts.ts";
import { attachDesktopAuth, type LoginMethod } from "./desktop-auth.ts";
import { createDesktopUpdateBridge } from "./desktop-update.ts";
import { createDesktopStorageBridge } from "./desktop-storage.ts";
import { clearEmbedCookie, createEmbed } from "./embed.ts";
import { writeExport } from "./export.ts";
import { cancelImport, importActive, importCommitting, importJob, initializeImports, setImportUpdateListener, shutdownImports, startImport, toImportDto } from "./import.ts";
import { migrateDatabase } from "./migrations/index.ts";
import { applyUpdate, applyUploadedUpdate, checkUpdate, reconcileUpdateOnBoot, updateStatus, validateUploadHeaders, type UpdateConfig } from "./update.ts";
import { versionsDir } from "./update-core.ts";
import { attachAdminBackupRoutes, Backups } from "./backups.ts";
import { isLoopbackHost, resolveShareOrigin, type LanAddress } from "./network.ts";
import { attachChangelogRoute } from "./changelog.ts";
import { BoundedRateLimiter, clientIpFromRequest, parseTrustProxy } from "./rate-limit.ts";

const derive = promisify(scrypt);
const passwordHash = async (password: string) => {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${(await derive(password, salt, 64) as Buffer).toString("hex")}`;
};
const passwordMatches = async (password: string, encoded: string) => {
  // GitHub-only accounts have no password credential.
  if (!encoded) return false;
  const [salt, expected] = encoded.split(":");
  const actual = await derive(password, salt, 64) as Buffer;
  return timingSafeEqual(actual, Buffer.from(expected, "hex"));
};
const handle = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_.-]{1,39}$/);
const loginHandle = z.string().transform((value) => value.trim().replace(/^@+/, "").toLowerCase()).pipe(handle);
const normalizeLoginHandle = (raw: unknown) => text(raw).trim().replace(/^@+/, "").toLowerCase();
const roleSchema = z.enum(["admin", "editor", "viewer"]);

// Site about data (UC-29): name/version/repository come from the deployed
// package.json so the admin console never maintains a second copy. Git-style
// values like "github:owner/repo" or "git+https://..." normalize to an https
// URL the console can link directly.
const packageMeta = (() => {
  const fallback = { name: "heinote", version: "", repository: "", contact: "" };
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
})();
const parse = <T extends z.ZodType>(schema: T, input: unknown): z.infer<T> => schema.parse(input);
const text = (value: unknown) => typeof value === "string" ? value : "";
const currentTime = () => new Date().toISOString();

export async function startServer(options: { dataDir?: string; host?: string; port?: number; serveStatic?: boolean; htmlTemplate?: string; dev?: boolean; github?: GithubConfig | null; registrationOpen?: boolean; appVersion?: string; buildId?: string; update?: Pick<UpdateConfig, "apiBase" | "runnerPath">; backupRetryDelays?: number[]; authRequestTtlMs?: number; cimdFetcher?: CimdFetcher; webhooks?: WebhookManagerOptions; cliDistribution?: Partial<Omit<CliDistributionOptions, "dataDir" | "appVersion">>; publicUrl?: string | null; lanAddresses?: LanAddress[]; desktopSecret?: string; desktopControlUrl?: string; trustProxy?: boolean | number | string } = {}) {
  const githubConfig = options.github === undefined ? githubConfigFromEnvironment() : options.github;
  const publicUrl = options.publicUrl !== undefined ? (options.publicUrl ?? undefined) : (githubConfig?.publicUrl ?? process.env.PUBLIC_URL);
  const startedAt = new Date();
  const serverDir = dirname(fileURLToPath(import.meta.url));
  const publicDir = resolve(serverDir, "../public");
  const distIndexPath = resolve(serverDir, "../dist/index.html");
  const appVersion = options.appVersion ?? packageMeta.version;
  let cachedDistBuild: { mtimeMs: number; buildId: string } | null = null;
  const resolveBuildId = (): string => {
    if (options.buildId !== undefined) return options.buildId;
    if (options.dev) return "dev";
    try {
      const mtimeMs = statSync(distIndexPath).mtimeMs;
      if (cachedDistBuild && cachedDistBuild.mtimeMs === mtimeMs) {
        return cachedDistBuild.buildId;
      }
      const html = readFileSync(distIndexPath, "utf8");
      const match = /<meta\s+name="heinote-build"\s+content="([^"]+)"/i.exec(html);
      const buildId = match?.[1]?.trim() || appVersion;
      cachedDistBuild = { mtimeMs, buildId };
      return buildId;
    } catch {
      return appVersion;
    }
  };
  const currentServerVersion = () => ({ version: appVersion, buildId: resolveBuildId() });
  const dataDir = resolve(options.dataDir ?? process.env.DATA_DIR ?? "data");
  await migrateDatabase(dataDir);
  const store = new Store(dataDir);
  const defaultWebhookAllowPrivateNet = options.webhooks?.allowPrivateNet
    ?? /^(1|true|yes)$/i.test(process.env.WEBHOOK_ALLOW_PRIVATE_NET?.trim() ?? "");
  const isWebhookPrivateNetAllowed = (): boolean => {
    const saved = store.one("SELECT value FROM site_settings WHERE key='webhookAllowPrivateNet'");
    if (saved) return String(saved.value) === "true";
    return defaultWebhookAllowPrivateNet;
  };
  const setWebhookPrivateNetAllowed = (allow: boolean): void => {
    store.db.prepare("INSERT OR REPLACE INTO site_settings(key,value) VALUES('webhookAllowPrivateNet',?)").run(allow ? "true" : "false");
  };
  const webhooks = new WebhookManager(store, {
    siteUrl: publicUrl,
    ...options.webhooks,
    getAllowPrivateNet: isWebhookPrivateNetAllowed,
    isImportActive: importActive,
  });
  store.onPageMutation = (change) => webhooks.enqueuePageMutationEvent(change);
  initializeImports(store);
  store.purge.setPaused(importActive);
  store.purge.start();
  store.maintenance.setPaused(() => importActive() || store.purge.pendingCount() > 0);
  store.maintenance.setCurrentAppVersion(appVersion);
  store.maintenance.start();
  const updateConfig: UpdateConfig = {
    repository: packageMeta.repository, version: appVersion || "0.0.0",
    dataDir, apiBase: options.update?.apiBase, runnerPath: options.update?.runnerPath,
  };
  const app = express();
  const trustProxy = parseTrustProxy(options.trustProxy ?? process.env.TRUST_PROXY);
  if (trustProxy !== false) app.set("trust proxy", trustProxy);
  let collaborationSocket: ReturnType<typeof attachCollaborationSocket> | undefined;
  const isTokenSseOnline = (tokenId: string) => webhooks.activeStreamCount(tokenId) > 0;
  const runners = new AgentRunnerHub({
    store,
    defaultSiteUrl: publicUrl,
    notifyChat: (scope, event, ownerUserId) => {
      collaborationSocket?.notifyChat(scope, event, ownerUserId);
    },
    notifyUser: (userId, event) => {
      collaborationSocket?.notifyUser(userId, event);
    },
    postFallbackReply: ({ actor: runActor, pageId, body, replyToId }) => {
      postWorkspaceMessage(
        store,
        runActor,
        pageId,
        { body, replyToId },
        (scope, event) => collaborationSocket?.notifyChat(scope, event, runActor.user.id),
        (evt) => {
          webhooks.enqueueChatMessageEvent(evt);
          runners.handleChatMessage(evt);
        },
        { isTokenSseOnline, runners },
      );
    },
  });
  // ISS-12: record payloads are tens of MB of JSON; gzip them in-app so
  // compression doesn't depend on the reverse proxy's gzip_types. Skip SSE
  // event streams so frames flush immediately without gzip buffering.
  app.use(compression({
    filter: (req, res) => {
      if (req.path === "/api/v1/events" || req.path.endsWith("/events") || req.headers.accept?.includes("text/event-stream")) {
        return false;
      }
      return compression.filter(req, res);
    },
  }));
  app.disable("x-powered-by");
  const secure = publicUrl?.startsWith("https://") ?? false;
  const defaultRegistrationOpen = options.registrationOpen ?? process.env.REGISTRATION_OPEN !== "false";
  const isRegistrationOpen = (): boolean => {
    const saved = store.one("SELECT value FROM site_settings WHERE key='registrationOpen'");
    if (saved) return String(saved.value) === "true";
    return defaultRegistrationOpen;
  };
  const setRegistrationOpen = (open: boolean): void => {
    store.db.prepare("INSERT OR REPLACE INTO site_settings(key,value) VALUES('registrationOpen',?)").run(open ? "true" : "false");
  };
  const registrationAllowed = () => isRegistrationOpen() || !store.one("SELECT id FROM users LIMIT 1");
  const tracker = new ActivityTracker(store);
  const loginHandleLimiter = new BoundedRateLimiter({ windowMs: 10 * 60_000, max: 15 });
  const loginIpLimiter = new BoundedRateLimiter({ windowMs: 10 * 60_000, max: 60 });
  const registerLimitPer10Min = Math.max(1, Number(process.env.REGISTER_RATE_LIMIT_PER_10MIN ?? 15) || 15);
  const registerIpLimiter = new BoundedRateLimiter({ windowMs: 10 * 60_000, max: registerLimitPer10Min });
  const registerHourlyLimiter = new BoundedRateLimiter({ windowMs: 60 * 60_000, max: Math.max(registerLimitPer10Min * 2, 30) });
  const passwordChangeLimiter = new BoundedRateLimiter({ windowMs: 10 * 60_000, max: 10 });
  const userSearchLimiter = new BoundedRateLimiter({ windowMs: 60_000, max: 60 });
  const publicReadLimiter = new BoundedRateLimiter({ windowMs: 60_000, max: 240 });
  const activeExportsByUser = new Map<string, number>();
  let activeExportsGlobal = 0;
  const MAX_TOKENS_PER_USER = 50;
  const presenceHub = new PresenceHub();
  const embed = createEmbed(store);
  const remoteMounts = createRemoteMounts({
    store,
    actor: (req) => actor(req),
    sessionUser: (req) => sessionUser(req),
    publicUrl,
    secure,
  });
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
    /* UC-58: only a frameable response carrying a valid embed session drops
       the frame blockade, and then only for the origin the ticket declared.
       Everything else — api, assets, anonymous, plain sessions — stays DENY. */
    /* UC-58: only a frameable response carrying a valid embed session drops
       the frame blockade, and then only for the origin the ticket declared.
       Everything else — api, assets, anonymous, plain sessions — stays DENY.
       Express's default 404 page sets CSP default-src 'none'; reasserting our
       header on writeHead keeps the contract on every response. */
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
      const origin = reqOrigin;
      const expected = publicUrl ? new URL(publicUrl).origin : `${req.protocol}://${req.get("host")}`;
      /* UC-58 & UC-69 & ITEM-89: embed tickets, cookie-free OAuth/MCP, and
         Bearer-authenticated cross-instance mount requests enforce their own
         origin/token checks instead of ambient cookie CSRF guards. */
      const crossSiteApi = mountCors
        || isMountBearer
        || req.path === "/api/v1/embed/tickets"
        || req.path === "/mcp"
        || req.path === "/oauth/register"
        || req.path === "/oauth/token"
        || req.path === "/oauth/revoke"
        || req.path === "/share-target";
      if (!crossSiteApi && ((origin && origin !== expected) || req.get("sec-fetch-site") === "cross-site")) return next(new HttpError(403, "请求来源无效。"));
    }
    next();
  });
  const largeJsonParser = express.json({ limit: "16mb" });
  const defaultJsonParser = express.json({ limit: "1mb" });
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
  app.use((req, res, next) => {
    if (isRawBodyPath(req.path)) return next();
    return (isLargeJsonPath(req.path) ? largeJsonParser : defaultJsonParser)(req, res, next);
  });
  /* UC-58: embed sessions act with token identity — account, auth, member
     and token management are closed to them even on routes that never call
     actor() (login, register). req.path is mount-relative here. */
  app.use("/api", (req, _res, next) => {
    if (embed.resolve(req) && embed.denied(req.path, req.method)) fail(403, "嵌入会话不可访问账号管理。", "forbidden");
    next();
  });
  // A running import holds the site's write path; let writes fail fast with
  // a readable 503 instead of hanging on SQLite's busy timeout.
  app.use("/api", (req, _res, next) => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
    /* Embed tickets only write an in-memory map + last_used_at; the plugin
       must still be able to redeem a session while an import runs. */
    if (req.path.startsWith("/account/import") || req.path.startsWith("/v1/imports") || req.path.startsWith("/admin/update-apply") ||
        req.path.startsWith("/admin/update-upload") || req.path.startsWith("/admin/desktop-update/") || req.path.startsWith("/auth/") || req.path.startsWith("/v1/embed/")) return next();
    if (importCommitting()) return fail(503, "导入提交中，请稍后再试。", "import_running");
    next();
  });
  // UC-52: every /api/v1 response points back at the onboarding guide so an
  // agent that lands on the API can still discover the skill and contract.
  app.use("/api/v1", (_req, res, next) => {
    res.set("Link", '</llms.txt>; rel="describedby"');
    if (appVersion) res.set("X-HeiNote-Version", appVersion);
    next();
  });
  // Public, anonymous agent self-onboarding docs (guide, skill, contract)
  // and server-cached cross-platform Go CLI distribution (ITEM-82).
  attachAgentOnboarding(app);
  attachCliDistribution(app, {
    dataDir,
    appVersion,
    repository: packageMeta.repository,
    publicUrl,
    ...options.cliDistribution,
  });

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
    if (req.headers.authorization) {
      if (!req.path.startsWith("/api/v1/")) fail(403, "Agent 令牌仅可调用内容 API。");
      const token = /^Bearer (.+)$/.exec(req.headers.authorization)?.[1];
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
    const embedded = embed.actorFor(req);
    if (embedded) return embedded;
    const user = sessionUser(req);
    if (!user) fail(401, "请先登录。", "unauthorized");
    return { user };
  };
  embed.attach(app, actor);
  attachKnowledgeBases(app, { store, actor });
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
  // UC-31: scheduled site backups to a WebDAV target, admin-console managed.
  const backups = new Backups(dataDir, store, undefined, { retryDelays: options.backupRetryDelays });
  attachAdminBackupRoutes(app, backups, admin, (req, action, detail) => {
    tracker.audit(admin(req), action, "backup", "webdav", "WebDAV 备份", detail);
  });
  backups.startScheduler();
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
  const resolvedDesktopSecret = options.desktopSecret ?? process.env.HEINOTE_DESKTOP_SECRET;
  const desktopAuth = attachDesktopAuth(app, {
    store,
    desktopSecret: resolvedDesktopSecret,
    secure,
    establish,
    navigateLocalClients: (userId, path) => collaborationSocket?.notifyDesktopNavigate(userId, path) ?? 0,
  });
  const desktopControlUrl = options.desktopControlUrl ?? process.env.HEINOTE_DESKTOP_CONTROL_URL;
  const desktopUpdate = createDesktopUpdateBridge({
    controlUrl: desktopControlUrl,
    secret: resolvedDesktopSecret,
  });
  const desktopStorage = createDesktopStorageBridge({
    controlUrl: desktopControlUrl,
    secret: resolvedDesktopSecret,
    dataDir,
  });
  const canRegister = (req?: Request) => {
    if (isRegistrationOpen()) return true;
    if (store.one("SELECT id FROM users LIMIT 1")) return false;
    return req ? desktopAuth.isFirstUserAllowed(req) : !desktopAuth.enabled;
  };
  const throttleLogin = (req: Request) => {
    const ip = clientIpFromRequest(req);
    const handleKey = `${ip}:${normalizeLoginHandle(req.body?.handle)}`;
    if (!loginIpLimiter.allowed(ip) || !loginHandleLimiter.allowed(handleKey)) {
      fail(429, "尝试次数过多，请稍后重试。", "rate_limited");
    }
    loginIpLimiter.record(ip);
    loginHandleLimiter.record(handleKey);
    return { ip, handleKey };
  };
  const clearLoginThrottle = (userHandle: string) => {
    const normalized = normalizeLoginHandle(userHandle);
    if (!normalized) return;
    const suffix = `:${normalized}`;
    const removed = loginHandleLimiter.deleteWhere((key) => key.endsWith(suffix));
    for (const { key, count } of removed) {
      const ip = key.slice(0, key.length - suffix.length);
      if (ip && count > 0) loginIpLimiter.release(ip, count);
    }
  };
  const throttleRegister = (req: Request) => {
    const ip = clientIpFromRequest(req);
    registerIpLimiter.consume(ip, "注册过于频繁，请稍后重试。");
    registerHourlyLimiter.consume(ip, "注册过于频繁，请稍后重试。");
  };
  const github = attachGithubAuth(app, {
    store, config: githubConfig, secure, establish, registrationAllowed,
    session: (req) => ({ user: sessionUser(req), key: cookie(req) ? hash(cookie(req)!) : undefined }),
  });
  attachPeerAuth(app, {
    store,
    publicUrl,
    secure,
    establish,
    registrationAllowed,
    session: (req) => ({ user: sessionUser(req), key: cookie(req) ? hash(cookie(req)!) : undefined }),
  });
  remoteMounts.attach(app);
  app.get("/api/health", (_req, res) => { store.one("SELECT 1"); res.json({ status: "ok" }); });
  /* UC-51: public identity probe. name/version come from the deployed
     package.json (the same packageMeta the admin about page reads); startedAt
     lets a caller tell this process — and therefore this build — restarted.
     no-store: each answer must describe the process answering, not a cached
     deployment that was since replaced. */
  app.get("/api/version", async (req, res, next) => {
    try {
      res.set("Cache-Control", "no-store");
      let desktopStatus = null;
      if (desktopUpdate.enabled && !embed.resolve(req)) {
        const who = sessionUser(req);
        if (who?.siteRole === "admin") {
          desktopStatus = await desktopUpdate.getStatus();
        }
      }
      res.json({
        name: packageMeta.name,
        version: appVersion,
        buildId: resolveBuildId(),
        startedAt: startedAt.toISOString(),
        ...(desktopStatus ? { desktopUpdate: desktopStatus } : {}),
      });
    } catch (error) { next(error); }
  });
  attachChangelogRoute(app, {
    getCurrentVersion: () => appVersion,
    getExtraReleases: desktopUpdate.enabled ? () => desktopUpdate.getStagedChangelog() : undefined,
  });
  let listenPort = options.port ?? Number(process.env.PORT ?? 3000);
  const boundHost = options.host ?? process.env.HOST ?? "0.0.0.0";
  const boundLoopbackOnly = boundHost !== "0.0.0.0" && boundHost !== "::" && isLoopbackHost(boundHost);
  const resolvedLanAddresses = options.lanAddresses ?? (boundLoopbackOnly ? [] : undefined);
  const shareOriginForRequest = (req: Request) => {
    const forwardedProto = String(req.headers["x-forwarded-proto"] ?? "").split(",", 1)[0]?.trim().toLowerCase();
    const requestProtocol = forwardedProto === "https" || forwardedProto === "http"
      ? forwardedProto
      : (req.protocol || (secure ? "https" : "http"));
    const requestHost = String(req.headers["x-forwarded-host"] ?? "").split(",", 1)[0]?.trim() || req.get("host") || "";
    return resolveShareOrigin({
      publicUrl,
      requestHost,
      requestProtocol,
      listenPort,
      lanAddresses: resolvedLanAddresses,
    });
  };
  app.get("/api/session", (req, res) => {
    const limits = fileUploadLimits();
    const shareNetwork = shareOriginForRequest(req);
    const embedded = embed.resolve(req);
    if (embedded) return res.json({ user: embedded.user, embed: true, registrationOpen: canRegister(req), githubEnabled: false, limits, ...shareNetwork });
    const user = sessionUser(req) ?? null;
    const hasPassword = user ? Boolean(store.one("SELECT password FROM users WHERE id=?", user.id)?.password) : undefined;
    const desktopSetup = !user && desktopAuth.hasSetupGrant(req);
    const exposedNetwork = !user && publicUrl
      ? { ...shareNetwork, lanOrigins: [] }
      : shareNetwork;
    res.json({
      user,
      ...(hasPassword !== undefined ? { hasPassword } : {}),
      ...(desktopSetup ? { desktopSetup: true } : {}),
      ...(desktopAuth.enabled ? { desktopMode: true, localOrigin: `http://127.0.0.1:${listenPort}` } : {}),
      registrationOpen: canRegister(req),
      githubEnabled: github.enabled,
      limits,
      ...exposedNetwork,
    });
  });
  app.patch("/api/account/profile", (req, res) => {
    const who = actor(req); const { displayName } = parse(z.object({ displayName: z.string().trim().min(1).max(100) }).strict(), req.body);
    store.db.prepare("UPDATE users SET display_name=? WHERE id=?").run(displayName, who.user.id);
    res.json({ user: store.userById(who.user.id) });
  });
  app.put("/api/account/password", async (req, res) => {
    const who = actor(req);
    passwordChangeLimiter.consume(who.user.id, "修改密码尝试过于频繁，请稍后再试。");
    const input = parse(z.object({
      currentPassword: z.string().max(256).optional(),
      newPassword: z.string().min(10, "新密码至少需要 10 位。").max(256),
    }).strict(), req.body);
    const row = store.one("SELECT password FROM users WHERE id=?", who.user.id);
    if (!row) fail(404, "账号不存在。");
    const existing = String(row.password ?? "");
    if (existing) {
      if (!input.currentPassword || !await passwordMatches(input.currentPassword, existing)) {
        fail(401, "当前密码不正确。");
      }
    }
    const encoded = await passwordHash(input.newPassword);
    const currentToken = cookie(req);
    const currentHash = currentToken ? hash(currentToken) : "";
    let revokedHashes: string[] = [];
    store.transaction(() => {
      store.db.prepare("UPDATE users SET password=? WHERE id=?").run(encoded, who.user.id);
      if (existing) {
        revokedHashes = store.all(
          "SELECT hash FROM sessions WHERE user_id=? AND hash<>? AND token_id IS NULL",
          who.user.id,
          currentHash,
        ).map((entry) => String(entry.hash));
        store.db.prepare("DELETE FROM sessions WHERE user_id=? AND hash<>? AND token_id IS NULL").run(who.user.id, currentHash);
      }
    });
    for (const revoked of revokedHashes) {
      store.collaboration.notifyPermissionChange({ sessionHash: revoked });
    }
    clearLoginThrottle(who.user.handle);
    res.json({ ok: true, hasPassword: true });
  });
  app.post("/api/auth/register", async (req, res) => {
    throttleRegister(req);
    const input = parse(z.object({ handle, displayName: z.string().trim().min(1).max(100), password: z.string().min(10).max(256) }), req.body);
    if (!canRegister(req)) fail(403, "注册已关闭。");
    if (store.one("SELECT id FROM users WHERE handle=?", input.handle)) fail(409, "此用户名已注册。");
    const password = await passwordHash(input.password);
    const userId = id();
    let becameFirstAdmin = false;
    store.transaction(() => {
      if (store.one("SELECT id FROM users WHERE handle=?", input.handle)) fail(409, "此用户名已注册。");
      const siteRole = store.one("SELECT id FROM users LIMIT 1") ? "user" : "admin";
      if (siteRole === "admin") becameFirstAdmin = true;
      store.db.prepare("INSERT INTO users(id,handle,display_name,password,site_role,created_at) VALUES(?,?,?,?,?,?)").run(userId, input.handle, input.displayName, password, siteRole, currentTime());
      if (becameFirstAdmin && desktopAuth.enabled) {
        store.db.prepare("INSERT OR REPLACE INTO site_settings(key,value) VALUES('desktopOwnerUserId',?)").run(userId);
      }
    });
    if (becameFirstAdmin && desktopAuth.enabled) desktopAuth.clearSetupCookie(res);
    establish(req, res, userId, "register"); res.status(201).json({ user: store.userById(userId) });
  });
  app.post("/api/auth/login", async (req, res) => {
    const { ip, handleKey } = throttleLogin(req);
    const input = parse(z.object({ handle: loginHandle, password: z.string().min(1).max(256) }), req.body);
    const row = store.one("SELECT * FROM users WHERE handle=?", input.handle);
    if (!row || !await passwordMatches(input.password, String(row.password))) fail(401, "用户名或密码错误。");
    if (Number(row.disabled ?? 0) !== 0) fail(403, "此账号已被管理员停用，请联系站点管理员。", "account_disabled");
    loginHandleLimiter.delete(handleKey);
    loginIpLimiter.release(ip, 1);
    establish(req, res, String(row.id), "password"); res.json({ user: store.user(row) });
  });
  app.post("/api/auth/logout", (req, res) => {
    const embedded = embed.resolve(req);
    if (embedded) {
      store.db.prepare("DELETE FROM sessions WHERE hash=?").run(embedded.key);
      store.collaboration.notifyPermissionChange({ sessionHash: embedded.key });
    }
    const value = cookie(req);
    if (value) {
      const key = hash(value);
      store.db.prepare("DELETE FROM sessions WHERE hash=?").run(key);
      store.collaboration.notifyPermissionChange({ sessionHash: key });
    }
    res.clearCookie("notes_session", { path: "/", httpOnly: true, sameSite: "lax", secure });
    if (embedded) clearEmbedCookie(res);
    res.json({ ok: true });
  });
  attachAdminRoutes(app, {
    store,
    admin,
    adminRead,
    tracker,
    passwordHash,
    onPasswordReset: (userHandle) => clearLoginThrottle(userHandle),
    isRegistrationOpen,
    setRegistrationOpen,
    isWebhookPrivateNetAllowed,
    setWebhookPrivateNetAllowed,
    getOnlineStats: () => collaborationSocket?.stats() ?? { connections: 0, onlineUsers: 0 },
    aboutMeta: { name: packageMeta.name, version: appVersion, repository: packageMeta.repository, contact: packageMeta.contact, startedAt },
  });
  // UC-32: one-click update. The runner reports progress through state.json,
  // which update-status reads even while this process is restarting.
  app.get("/api/admin/update-check", async (req, res, next) => {
    try { admin(req); res.json(await checkUpdate(updateConfig)); }
    catch (error) { next(error); }
  });
  app.get("/api/admin/desktop-update/status", async (req, res, next) => {
    try {
      admin(req);
      res.set("Cache-Control", "no-store");
      if (!desktopUpdate.enabled) {
        res.json({
          managed: false,
          currentVersion: appVersion,
          launcherVersion: "",
          state: "idle",
          available: false,
          staged: false,
        });
        return;
      }
      const status = await desktopUpdate.getStatus();
      res.json(status ?? {
        managed: true,
        currentVersion: appVersion,
        launcherVersion: "",
        state: "error",
        available: false,
        staged: false,
        error: "无法连接桌面启动器控制服务",
      });
    } catch (error) { next(error); }
  });
  app.post("/api/admin/desktop-update/check", async (req, res, next) => {
    try {
      admin(req);
      res.set("Cache-Control", "no-store");
      const status = await desktopUpdate.triggerCheck();
      res.status(202).json(status);
    } catch (error) { next(error); }
  });
  app.post("/api/admin/desktop-update/apply", async (req, res, next) => {
    try {
      const who = admin(req);
      res.set("Cache-Control", "no-store");
      const { status, httpStatus } = await desktopUpdate.triggerApply();
      if (httpStatus === 409) {
        fail(409, "桌面端正在执行更新，请稍候。", "conflict");
      }
      tracker.audit(who, "site.update", "site", "update", "桌面端版本更新", status.latestVersion ? `更新到 v${status.latestVersion}` : "发起桌面端更新");
      res.status(202).json(status);
    } catch (error) { next(error); }
  });
  app.get("/api/admin/desktop-storage/status", async (req, res, next) => {
    try {
      admin(req);
      res.set("Cache-Control", "no-store");
      res.json(await desktopStorage.getStatus());
    } catch (error) { next(error); }
  });
  app.post("/api/admin/desktop-storage/inspect", async (req, res, next) => {
    try {
      admin(req);
      res.set("Cache-Control", "no-store");
      const targetDir = text(req.body?.targetDir);
      res.json(await desktopStorage.inspect(targetDir));
    } catch (error) { next(error); }
  });
  app.post("/api/admin/desktop-storage/pick", async (req, res, next) => {
    try {
      admin(req);
      res.set("Cache-Control", "no-store");
      res.json(await desktopStorage.pickFolder());
    } catch (error) { next(error); }
  });
  app.post("/api/admin/desktop-storage/open", async (req, res, next) => {
    try {
      admin(req);
      res.set("Cache-Control", "no-store");
      await desktopStorage.openCurrentDir();
      res.json({ ok: true });
    } catch (error) { next(error); }
  });
  app.post("/api/admin/desktop-storage/migrate", async (req, res, next) => {
    try {
      const who = admin(req);
      res.set("Cache-Control", "no-store");
      if (importActive()) fail(409, "当前有导入任务正在运行，请等待完成后再更改存储位置。", "import_running");
      if (backups.state().running) fail(409, "当前有云端备份任务正在运行，请等待完成后再更改存储位置。", "backup_running");
      const targetDir = text(req.body?.targetDir);
      const { status, httpStatus } = await desktopStorage.migrate(targetDir);
      tracker.audit(who, "site.storage", "site", "storage", "迁移桌面端数据目录", `${dataDir} -> ${status.targetDir || targetDir}`);
      res.status(httpStatus === 202 ? 202 : 200).json(status);
    } catch (error) { next(error); }
  });
  app.post("/api/admin/update-apply", async (req, res, next) => {
    try {
      const who = admin(req);
      if (desktopUpdate.enabled) {
        const { status, httpStatus } = await desktopUpdate.triggerApply();
        if (httpStatus === 409) fail(409, "已有更新任务进行中。", "conflict");
        tracker.audit(who, "site.update", "site", "update", "桌面端版本更新", status.latestVersion ? `更新到 v${status.latestVersion}` : "发起桌面端更新");
        res.status(202).json({
          status: "running",
          step: status.staged ? "switch" : "download",
          version: status.latestVersion ? `v${status.latestVersion}` : undefined,
          startedAt: new Date().toISOString(),
        });
        return;
      }
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const result = await applyUpdate(updateConfig, port);
      tracker.audit(who, "site.update", "site", "update", "版本更新", result.version ? `更新到 ${result.version}` : "发起在线更新");
      res.status(202).json(result);
    } catch (error) { next(error); }
  });
  app.post("/api/admin/update-upload", async (req, res, next) => {
    let uploadDir = "";
    try {
      const who = admin(req);
      if (desktopUpdate.enabled) {
        fail(409, "桌面版请点击系统托盘或菜单栏中的「检查更新」完成升级。", "desktop_managed_update");
      }
      const { tag, sha256: expectedSha } = validateUploadHeaders(
        updateConfig,
        String(req.get("x-heinote-update-tag") ?? ""),
        String(req.get("x-heinote-update-sha256") ?? ""),
      );
      const vDir = versionsDir(dataDir);
      mkdirSync(vDir, { recursive: true });
      uploadDir = mkdtempSync(join(vDir, ".upload-"));
      const archivePath = join(uploadDir, "runtime.tar.gz");
      const maxBytes = 64 * 1024 * 1024;
      let total = 0;
      const hash = createHash("sha256");
      const out = createWriteStream(archivePath, { mode: 0o600 });
      try {
        await new Promise<void>((resolveWrite, rejectWrite) => {
          let settled = false;
          const finishErr = (err: Error) => {
            if (settled) return;
            settled = true;
            out.destroy();
            rejectWrite(err);
          };
          out.on("error", finishErr);
          req.on("error", finishErr);
          req.on("aborted", () => finishErr(new HttpError(400, "上传连接已中断。", "bad_request")));
          req.on("data", (chunk: Buffer) => {
            if (settled) return;
            total += chunk.length;
            if (total > maxBytes) {
              req.pause();
              finishErr(new HttpError(413, "更新包超过 64 MiB 上限。", "payload_too_large"));
              return;
            }
            hash.update(chunk);
            if (!out.write(chunk)) {
              req.pause();
              out.once("drain", () => { if (!settled) req.resume(); });
            }
          });
          req.on("end", () => {
            if (settled) return;
            out.end(() => {
              if (!settled) {
                settled = true;
                resolveWrite();
              }
            });
          });
        });
      } catch (error) {
        rmSync(uploadDir, { recursive: true, force: true });
        uploadDir = "";
        throw error;
      }
      if (total === 0) {
        rmSync(uploadDir, { recursive: true, force: true });
        uploadDir = "";
        fail(400, "上传的更新包为空。", "bad_request");
      }
      const actualSha = hash.digest("hex");
      if (actualSha !== expectedSha) {
        rmSync(uploadDir, { recursive: true, force: true });
        uploadDir = "";
        fail(400, `更新包 SHA-256 校验失败：期望 ${expectedSha}，实际 ${actualSha}。`, "bad_request");
      }
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const result = await applyUploadedUpdate(updateConfig, port, { tag, archivePath, sha256: actualSha });
      uploadDir = ""; // Ownership transferred to detached update-runner.
      tracker.audit(who, "site.update", "site", "update", "直传版本更新", `直传并更新到 ${tag}`);
      res.status(202).json(result);
    } catch (error) {
      if (uploadDir) rmSync(uploadDir, { recursive: true, force: true });
      next(error);
    }
  });
  app.get("/api/admin/update-status", (req, res) => {
    admin(req); res.json(updateStatus(updateConfig));
  });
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
  app.get("/api/spaces", (req, res) => { const who = actor(req); res.json(store.all("SELECT s.*,m.role FROM spaces s JOIN members m ON s.id=m.space_id WHERE m.user_id=? ORDER BY s.id", who.user.id).map((row) => spaceSummary(store, row))); });
  app.post("/api/spaces", (req, res) => {
    const who = actor(req); const { name } = parse(z.object({ name: z.string().trim().min(1).max(200) }), req.body); const spaceId = id();
    store.transaction(() => { store.db.prepare("INSERT INTO spaces VALUES(?,?,?)").run(spaceId, name, who.user.id); store.db.prepare("INSERT INTO members VALUES(?,?,?)").run(spaceId, who.user.id, "owner"); });
    store.collaboration.notifyPermissionChange({ scope: spaceId, userId: who.user.id });
    res.status(201).json({ spaceId, name });
  });
  app.get("/api/spaces/:id/roster", (req, res) => {
    const who = actor(req); const spaceId = text(req.params.id); store.role(who, spaceId);
    const members = store.all("SELECT u.*,m.role FROM users u JOIN members m ON u.id=m.user_id WHERE m.space_id=? ORDER BY u.handle", spaceId).map((row) => { const { createdAt: _createdAt, ...person } = store.user(row); return { ...person, role: row.role }; });
    const invitations = store.all("SELECT i.*,u.handle,u.display_name,u.site_role FROM invitations i JOIN users u ON u.id=i.user_id WHERE i.space_id=? AND i.status='pending' AND i.expires>?", spaceId, Date.now()).map((row) => {
      const { siteRole: _siteRole, createdAt: _createdAt, ...invitee } = store.user({ ...row, id: row.user_id });
      return { id: row.id, invitee, role: row.role, status: row.status, expiresAt: new Date(Number(row.expires)).toISOString() };
    });
    res.json({ members, invitations });
  });
  app.post("/api/spaces/:id/invitations", (req, res) => {
    const who = actor(req); const spaceId = text(req.params.id);
    const input = parse(z.object({ handle, role: roleSchema }), req.body);
    const result = store.transaction(() => {
      const myRole = store.manage(who, spaceId);
      if (store.knowledgeBases.get(spaceId)?.archived) fail(403, "知识库已归档，不能发出新邀请。", "read_only");
      if (input.role === "admin" && myRole !== "owner") fail(403, "只有所有者可以授予管理权限。");
      const user = store.one("SELECT id FROM users WHERE handle=?", input.handle); if (!user) fail(404, "用户尚未注册。请先让对方注册账号。");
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
    const who = actor(req); const spaceId = text(req.params.id);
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
  app.get("/api/invitations", (req, res) => { const who = actor(req); res.json(store.all("SELECT i.*,s.name,u.display_name FROM invitations i JOIN spaces s ON i.space_id=s.id JOIN users u ON u.id=i.inviter_id WHERE i.user_id=? AND i.status='pending' AND i.expires>?", who.user.id, Date.now()).map((row) => ({ id: row.id, spaceId: row.space_id, spaceName: row.name, role: row.role, inviter: row.display_name, expiresAt: new Date(Number(row.expires)).toISOString() }))); });
  app.post("/api/invitations/:id", (req, res) => {
    const who = actor(req); const input = parse(z.object({ accept: z.boolean() }), req.body);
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
  const managedMember = (req: Request) => {
    const who = actor(req); const spaceId = text(req.params.id); const myRole = store.manage(who, spaceId);
    const member = store.one("SELECT * FROM members WHERE space_id=? AND user_id=?", spaceId, text(req.params.userId));
    if (!member) fail(404, "成员不存在。");
    if (member.role === "owner" || (myRole !== "owner" && member.role === "admin")) fail(403, "不能修改此成员。");
    return { spaceId, myRole };
  };
  app.patch("/api/spaces/:id/members/:userId", (req, res) => {
    const { spaceId, myRole } = managedMember(req); const { role } = parse(z.object({ role: roleSchema }), req.body);
    if (role === "admin" && myRole !== "owner") fail(403, "只有所有者可授予管理权限。");
    store.db.prepare("UPDATE members SET role=? WHERE space_id=? AND user_id=?").run(role, spaceId, text(req.params.userId));
    store.collaboration.notifyPermissionChange({ scope: spaceId, userId: text(req.params.userId) });
    res.json({ ok: true });
  });
  app.delete("/api/spaces/:id/members/:userId", (req, res) => {
    const { spaceId } = managedMember(req); const targetUser = text(req.params.userId);
    store.db.prepare("DELETE FROM members WHERE space_id=? AND user_id=?").run(spaceId, targetUser);
    remoteMounts.revokeGrantsForMember(spaceId, targetUser);
    store.collaboration.notifyPermissionChange({ scope: spaceId, userId: targetUser });
    res.json({ ok: true });
  });
  app.post("/api/spaces/:id/leave", (req, res) => {
    const who = actor(req); const spaceId = text(req.params.id); if (store.role(who, spaceId) === "owner") fail(403, "所有者不能退出自己的空间。");
    store.db.prepare("DELETE FROM members WHERE space_id=? AND user_id=?").run(spaceId, who.user.id);
    remoteMounts.revokeGrantsForMember(spaceId, who.user.id);
    store.collaboration.notifyPermissionChange({ scope: spaceId, userId: who.user.id });
    res.json({ ok: true });
  });
  app.post("/api/spaces/:id/presence", (req, res) => {
    const who = actor(req); const spaceId = text(req.params.id); store.role(who, spaceId);
    const input = parse(z.object({ clientId: z.string().max(100), state: z.record(z.string(), z.unknown()).nullable() }), req.body);
    presenceHub.set(spaceId, who.user.id, input.clientId, input.state);
    res.json({ ok: true });
  });
  app.get("/api/spaces/:id/presence", (req, res) => {
    const who = actor(req); const spaceId = text(req.params.id); store.role(who, spaceId);
    res.json(presenceHub.list(store, spaceId));
  });
  app.get("/api/records/locate", (req, res) => {
    const who = actor(req);
    const pageId = parse(z.string().min(1).max(256), req.query.page);
    const located = store.locatePage(who, pageId);
    if (!located) fail(404, "页面不存在。", "not_found");
    res.json(located);
  });
  app.get("/api/records/:scope/:collection", (req, res) => {
    const who = actor(req); const scope = store.scope(who, text(req.params.scope)); const collection = text(req.params.collection);
    if (!["pages", "blocks", "versions", "page_events", "workspace_settings"].includes(collection)) fail(404, "记录集合不存在。");
    if (collection === "workspace_settings" && !scope.startsWith("user:")) fail(403, "设置仅属于个人。");
    // ?after=<seq> asks for the delta since that watermark (ISS-12). Without
    // it the response stays the plain array older clients expect. ?pages=
    // narrows the delta to records of those pages (UC-48 lazy blocks);
    // ?ids= returns exactly the records named (write rebase).
    const after = req.query.after === undefined ? undefined : parse(z.number().int().min(0), Number(req.query.after));
    const ids = typeof req.query.ids === "string" && req.query.ids ? req.query.ids.split(",") : undefined;
    const pageSpecs = typeof req.query.pages === "string" && req.query.pages ? req.query.pages.split(",") : undefined;
    const ancestors = typeof req.query.ancestors === "string" && req.query.ancestors ? text(req.query.ancestors) : undefined;
    if (ancestors) {
      if (collection !== "pages") fail(400, "只有页面支持祖先路径查询。");
      res.json(store.pageAncestors(scope, ancestors));
    }
    else if (ids) res.json(store.recordsByIds(scope, collection, ids));
    else if (pageSpecs && after !== undefined) {
      const groups = pageSpecs.map((spec) => {
        const [pageId, since = "0"] = spec.split(":", 2);
        return { pageId: text(pageId), since: parse(z.number().int().min(0), Number(since)) };
      });
      // One watermark for the whole page set: take the freshest page
      // response shape — the collection watermark — with rows of every
      // group merged and ids deduped. Cold pages (since=0) share one query —
      // each per-page call would scan its own partition otherwise (ISS-13).
      const rows = new Map<string, Row>(); const deleted = new Set<string>(); let latest = 0; let reset = false;
      const merge = (delta: { latest: number; reset?: boolean; rows: Array<{ id: string; value: Row }>; deleted: string[] }) => {
        latest = Math.max(latest, delta.latest);
        if (delta.reset) reset = true;
        for (const row of delta.rows) rows.set(row.id, row.value);
        for (const id of delta.deleted) deleted.add(id);
      };
      const cold = groups.filter((group) => group.since <= 0).map((group) => group.pageId);
      if (cold.length) merge(store.recordsSincePages(scope, collection, cold, 0));
      for (const group of groups) if (group.since > 0) merge(store.recordsSincePages(scope, collection, [group.pageId], group.since));
      res.json({ latest, epoch: store.dbEpoch, ...(reset ? { reset: true } : {}), rows: [...rows].map(([id, value]) => ({ id, value })), deleted: [...deleted] });
    }
    else if (after === undefined) res.json(store.records(scope, collection, collection === "pages" ? { excludeKinds: ["memo", "todo"] } : {}));
    else res.json(store.recordsSince(scope, collection, after, collection === "pages" ? { excludeKinds: ["memo", "todo"] } : {}));
  });
  app.get("/api/collaboration/:scope/:pageId/ops", (req, res) => {
    const after = parse(z.number().int().min(0), Number(req.query.after ?? 0));
    const epoch = typeof req.query.epoch === "string" && req.query.epoch ? req.query.epoch : undefined;
    res.json(store.collaboration.opsSince(actor(req), text(req.params.scope), text(req.params.pageId), after, epoch));
  });
  app.get("/api/collaboration/:scope/:pageId", (req, res) => {
    res.json(store.collaboration.snapshot(actor(req), text(req.params.scope), text(req.params.pageId)));
  });
  app.post("/api/records/batch", (req, res) => {
    const who = actor(req);
    const { writes, requestId, pageOps, protocol } = parse(z.object({
      writes: z.array(writeSchema).max(10000).default([]),
      requestId: z.string().max(100).optional(),
      pageOps: z.array(pageOpSubmissionSchema).max(1000).default([]),
      protocol: z.number().int().optional(),
    }), req.body);
    const batchResult = store.applyBatch(who, writes, requestId, pageOps as Parameters<Store["applyBatch"]>[3]);
    if (pageOps.length || protocol === 2) {
      res.json(batchResult);
    } else {
      res.json(batchResult.writes);
    }
  });
  app.post("/api/records/:scope/:collection/:id", (req, res) => {
    const who = actor(req); const write = parse(writeSchema, { ...req.body, scope: req.params.scope, collection: req.params.collection, id: req.params.id });
    res.json(store.apply(who, [write])[0]);
  });
  app.post("/api/pages/:id/purge", (req, res) => {
    const who = actor(req);
    const input = parse(z.object({ scope: z.string().min(1).max(256).optional() }).strict(), req.body ?? {});
    const queued = store.purge.enqueue(who, input.scope, text(req.params.id));
    collaborationSocket?.notifyJoinRequests(who.user.id, pendingJoinRequestsForOwner(store, who.user.id), { kind: "updated" });
    res.status(202).json(queued);
  });
  app.post("/api/pages/:id/transfer", (req, res) => {
    const who = actor(req);
    const input = parse(transferSchema, req.body ?? {});
    const transferred = transferPageTree(store, who, text(req.params.id), input);
    if (input.action !== "share") {
      collaborationSocket?.notifyJoinRequests(who.user.id, pendingJoinRequestsForOwner(store, who.user.id), { kind: "updated" });
    }
    res.json(transferred);
  });
  const fileInput = (req: Request, write = false) => {
    const who = actor(req); const scope = store.scope(who, text(req.params.scope), write); const path = parse(z.string().min(1).max(2048), req.query.path);
    return { who, scope, path };
  };
  const sendFile = (req: Request, res: Response, scope: string, path: string, options?: { immutable?: boolean; publicCache?: boolean; defaultName?: string }) => {
    serveStoredFile(req, res, store, scope, path, options);
  };
  const fileJson = express.json({ limit: "64kb" });
  app.put("/api/account/avatar", (req, _res, next) => { actor(req); next(); }, express.raw({ type: () => true, limit: MAX_AVATAR_BYTES }), async (req, res) => {
    const who = actor(req);
    if (!Buffer.isBuffer(req.body)) fail(400, "需要照片内容。", "bad_request");
    const prepared = await prepareAvatarAsset(req.body, req.get("content-type") ?? "");
    store.transaction(() => {
      const current = actor(req);
      if (current.user.id !== who.user.id) fail(401, "账号已变化，请重新登录。", "unauthorized");
      store.avatars.put(current.user.id, prepared.bytes, prepared);
    });
    res.json({ user: store.userById(who.user.id) });
  });
  app.delete("/api/account/avatar", (req, res) => {
    const who = actor(req);
    store.transaction(() => store.avatars.remove(who.user.id));
    res.json({ user: store.userById(who.user.id) });
  });
  app.get("/api/account/avatars/:userId/:revision", (req, res) => {
    actor(req);
    const location = store.avatars.current(text(req.params.userId), text(req.params.revision));
    if (!location) fail(404, "头像不存在。", "not_found");
    sendFile(req, res, location.scope, location.path, { immutable: false });
  });
  app.post("/api/files/uploads", fileJson, (req, res) => {
    const who = actor(req);
    res.status(201).json(createFileUploadSession(store, who, req.body ?? {}, "uploads"));
  });
  app.get("/api/files/uploads/:id", (req, res) => {
    const who = actor(req);
    res.json(getFileUploadSession(store, who, text(req.params.id)));
  });
  app.put("/api/files/uploads/:id/parts/:index", async (req, res) => {
    const who = actor(req);
    const rawIndex = text(req.params.index);
    if (!/^\d+$/.test(rawIndex)) fail(400, "分片序号无效。", "bad_request");
    res.json(await uploadFilePart(store, who, text(req.params.id), Number(rawIndex), req));
  });
  app.post("/api/files/uploads/:id/complete", fileJson, async (req, res) => {
    const who = actor(req);
    res.status(201).json(await completeFileUploadSession(store, who, text(req.params.id)));
  });
  app.delete("/api/files/uploads/:id", (req, res) => {
    const who = actor(req);
    if (!abortFileUploadSession(store, who, text(req.params.id))) fail(404, "上传会话不存在。", "not_found");
    res.json({ ok: true });
  });
  app.post("/api/files/clone", fileJson, (req, res) => {
    const who = actor(req);
    res.json(cloneStoredFile(store, who, req.body ?? {}));
  });
  app.get("/api/files/:scope/list", (req, res) => {
    const who = actor(req);
    res.json(listScopeFiles(store, who, text(req.params.scope), req.query));
  });
  app.put("/api/files/:scope", async (req, res) => {
    const { who, scope, path } = fileInput(req, true);
    const type = (req.get("content-type") ?? "application/octet-stream").toLowerCase();
    await streamDirectFileUpload(req, store, who, scope, path, type, { allowEmpty: true });
    res.json({ ok: true });
  });
  app.get("/api/files/:scope", (req, res) => { const { scope, path } = fileInput(req); sendFile(req, res, scope, path); });
  const exportQuerySchema = z.object({
    space: z.string().trim().min(1).max(256).optional(),
  }).strict();
  const handleExport = async (req: Request, res: Response) => {
    const who = actor(req);
    const query = exportQuerySchema.parse(req.query ?? {});
    const onlyScope = query.space !== undefined
      ? store.scope(who, query.space === "personal" ? "personal" : query.space)
      : undefined;
    const userExports = activeExportsByUser.get(who.user.id) ?? 0;
    if (userExports >= 1) fail(429, "你已有一个导出任务正在进行，请等待完成后重试。", "export_busy");
    if (activeExportsGlobal >= 2) fail(503, "当前站点导出任务较忙，请稍后再试。", "export_busy");
    req.setTimeout(0);
    res.setTimeout(0);
    activeExportsByUser.set(who.user.id, userExports + 1);
    activeExportsGlobal += 1;
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="notes-export-${new Date().toISOString().slice(0, 10)}.zip"`);
    try {
      await writeExport(res, store, who, { onlyScope });
      res.end();
    } catch (error) {
      res.destroy(error instanceof Error ? error : new Error(String(error)));
    } finally {
      activeExportsGlobal = Math.max(0, activeExportsGlobal - 1);
      const remaining = (activeExportsByUser.get(who.user.id) ?? 1) - 1;
      if (remaining <= 0) activeExportsByUser.delete(who.user.id);
      else activeExportsByUser.set(who.user.id, remaining);
    }
  };
  app.get("/api/account/export", handleExport);
  app.post(
    "/api/account/import/:source",
    (req, _res, next) => { actor(req); req.setTimeout(0); next(); },
    express.raw({ type: () => true, limit: "256mb" }),
    (req, res) => {
      const who = actor(req);
      const source = req.params.source === "notion"
        ? "notion"
        : req.params.source === "obsidian"
          ? "obsidian"
          : req.params.source === "onenote"
            ? "onenote"
            : null;
      if (!source) fail(404, "不支持的导入来源。", "not_found");
      if (!Buffer.isBuffer(req.body) || !req.body.length) fail(400, "需要导入内容。");
      const job = startImport(store, who, source, req.body);
      res.status(202).json({ id: job.id, status: job.status });
    },
  );
  app.get("/api/account/import/:id", (req, res) => {
    const who = actor(req);
    const job = importJob(who.user.id, req.params.id);
    if (!job) fail(404, "导入任务不存在。", "not_found");
    res.json(toImportDto(job));
  });
  app.delete("/api/account/import/:id", (req, res) => {
    const who = actor(req);
    if (!cancelImport(who.user.id, req.params.id, who)) fail(404, "没有进行中的导入任务。", "not_found");
    res.json({ ok: true });
  });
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
  app.post("/api/tokens", (req, res) => {
    const who = actor(req);
    const tokenCount = Number(store.one("SELECT COUNT(*) AS n FROM tokens WHERE user_id=?", who.user.id)?.n ?? 0);
    if (tokenCount >= MAX_TOKENS_PER_USER) {
      fail(429, `单个账号最多创建 ${MAX_TOKENS_PER_USER} 个 Agent 令牌，请先撤销不再使用的令牌。`, "token_limit");
    }
    const input = parse(z.object({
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
    }).strict(), req.body);
    if (input.adminRead && who.user.siteRole !== "admin") {
      fail(403, "只有站点管理员可为令牌开启只读运维数据权限。", "forbidden");
    }
    const allowedScopes = input.allowedScopes !== undefined ? normalizeAllowedScopesInput(input.allowedScopes) : null;
    if (allowedScopes) {
      for (const s of allowedScopes) {
        if (s === "personal") continue;
        if (!store.one("SELECT 1 FROM members WHERE space_id=? AND user_id=?", s, who.user.id)) {
          fail(400, `空间白名单包含当前账号无权访问的空间：${s}`, "invalid_scope");
        }
      }
    }
    const avatar = tokenAvatarRef(input);
    const normalizedWebhookUrl = input.webhookUrl ? webhooks.validateUrl(input.webhookUrl) : null;
    const webhookSecret = normalizedWebhookUrl ? generateWebhookSecret() : null;
    const webhookEventsJson = JSON.stringify(input.webhookEvents ?? DEFAULT_WEBHOOK_EVENTS);
    const webhookEnabled = normalizedWebhookUrl ? 1 : 0;
    const webhookSharedTrigger = input.webhookSharedTrigger === false ? 0 : 1;
    const deviceId = input.deviceId ?? null;
    const deviceName = deviceId ? (input.deviceName ?? input.displayName ?? input.name) : null;
    const tokenId = id(); const token = `notes_${secret()}`; const createdAt = currentTime();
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
  });
  const ownedToken = (who: Actor, tokenId: string): Row => {
    const row = store.one("SELECT * FROM tokens WHERE id=? AND user_id=?", tokenId, who.user.id);
    if (!row) fail(404, "令牌不存在。", "not_found");
    return row;
  };
  app.get("/api/tokens/:id/activity", (req, res) => {
    const who = actor(req); const tokenId = text(req.params.id); ownedToken(who, tokenId);
    res.json(store.all("SELECT * FROM token_events WHERE token_id=? ORDER BY created_at DESC LIMIT 100", tokenId).map(eventDto));
  });
  app.patch("/api/tokens/:id", (req, res) => {
    const who = actor(req); const tokenId = text(req.params.id); const currentRow = ownedToken(who, tokenId);
    const input = parse(z.object({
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
    }).strict(), req.body);
    if (input.avatar !== undefined) parseTokenAvatar(input.avatar);
    const fields: string[] = []; const params: (string | number | null)[] = [];
    let generatedWebhookSecret: string | null = null;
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
      if (normalized) {
        for (const s of normalized) {
          if (s === "personal") continue;
          if (!store.one("SELECT 1 FROM members WHERE space_id=? AND user_id=?", s, who.user.id)) {
            fail(400, `空间白名单包含当前账号无权访问的空间：${s}`, "invalid_scope");
          }
        }
      }
      fields.push("allowed_scopes=?");
      params.push(normalized ? JSON.stringify(normalized) : null);
    }

    const clearingWebhook = input.webhookUrl === null || input.webhookUrl === "";
    if (clearingWebhook) {
      fields.push("webhook_url=NULL", "webhook_secret=NULL", "webhook_enabled=0", "webhook_fail_count=0", "webhook_paused_reason=NULL", "webhook_events=?");
      params.push(JSON.stringify(DEFAULT_WEBHOOK_EVENTS));
    } else {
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
        if (input.webhookEnabled && !hasUrlAfter) {
          fail(400, "请先配置 Webhook 地址再启用。", "webhook_not_configured");
        }
        fields.push("webhook_enabled=?"); params.push(input.webhookEnabled ? 1 : 0);
        if (input.webhookEnabled) {
          fields.push("webhook_fail_count=0", "webhook_paused_reason=NULL");
        }
      }
      if (input.webhookSharedTrigger !== undefined) {
        fields.push("webhook_shared_trigger=?"); params.push(input.webhookSharedTrigger ? 1 : 0);
      }
    }

    if (!fields.length) fail(400, "没有要修改的字段。", "bad_request");
    store.transaction(() => {
      store.db.prepare(`UPDATE tokens SET ${fields.join(",")} WHERE id=?`).run(...params, tokenId);
      if (clearingWebhook) webhooks.cancelDeliveriesForToken(tokenId);
    });
    if (input.embed === false) store.collaboration.notifyPermissionChange({ tokenId });
    res.json({
      ...tokenDto(ownedToken(who, tokenId)),
      ...(generatedWebhookSecret ? { webhookSecret: generatedWebhookSecret } : {}),
    });
  });
  app.post("/api/tokens/:id/webhook/test", async (req, res) => {
    const who = actor(req); const tokenId = text(req.params.id); ownedToken(who, tokenId);
    const siteBase = publicUrl || `${req.protocol}://${req.get("host")}`;
    const result = await webhooks.sendTestPing(tokenId, siteBase);
    res.json(result);
  });
  app.get("/api/tokens/:id/webhook/deliveries", (req, res) => {
    const who = actor(req); const tokenId = text(req.params.id); ownedToken(who, tokenId);
    const limit = req.query.limit ? Number(req.query.limit) : 20;
    res.json({ deliveries: webhooks.listDeliveries(tokenId, limit) });
  });
  app.post("/api/tokens/:id/webhook/deliveries/:deliveryId/retry", (req, res) => {
    const who = actor(req); const tokenId = text(req.params.id); ownedToken(who, tokenId);
    const deliveryId = text(req.params.deliveryId);
    res.json(webhooks.retryDelivery(tokenId, deliveryId));
  });
  app.put("/api/tokens/:id/avatar", (req, _res, next) => { actor(req); next(); }, express.raw({ type: () => true, limit: MAX_AVATAR_BYTES }), async (req, res) => {
    const who = actor(req); const tokenId = text(req.params.id); ownedToken(who, tokenId);
    if (!Buffer.isBuffer(req.body)) fail(400, "需要照片内容。", "bad_request");
    const prepared = await prepareAvatarAsset(req.body, req.get("content-type") ?? "");
    const path = `${hash(prepared.bytes)}.${prepared.ext}`;
    store.transaction(() => {
      if (!store.files.write(tokenAvatarScope(tokenId), path, prepared.contentType, prepared.bytes)) fail(409, "头像版本冲突，请重试。");
      store.db.prepare("UPDATE tokens SET avatar=? WHERE id=?").run(`upload:${path}`, tokenId);
    });
    res.json(tokenDto(ownedToken(who, tokenId)));
  });
  app.get("/api/tokens/:id/avatar/:path", (req, res) => {
    actor(req); const tokenId = text(req.params.id);
    const row = store.one("SELECT avatar FROM tokens WHERE id=?", tokenId);
    if (!row) fail(404, "头像不存在。", "not_found");
    const avatar = parseTokenAvatar(String(row.avatar));
    if (avatar.kind !== "upload" || avatar.path !== text(req.params.path)) fail(404, "头像不存在。", "not_found");
    sendFile(req, res, tokenAvatarScope(tokenId), avatar.path, { immutable: false });
  });
  app.delete("/api/tokens/:id", (req, res) => {
    const who = actor(req); const tokenId = text(req.params.id); ownedToken(who, tokenId);
    store.transaction(() => {
      store.db.prepare("DELETE FROM token_events WHERE token_id=?").run(tokenId);
      store.db.prepare("DELETE FROM webhook_deliveries WHERE token_id=?").run(tokenId);
      // UC-41 rows keep an FK pointer to the token they minted. Detach it so
      // the audit row survives the revoke while the token itself goes away.
      store.db.prepare("UPDATE agent_auth_requests SET token_id=NULL, granted_token=NULL, granted_webhook_secret=NULL WHERE token_id=?").run(tokenId);
      // UC-69: kill OAuth grant (access + refresh) and detach code FK before deleting the token row.
      store.db.prepare("DELETE FROM oauth_grants WHERE token_id=?").run(tokenId);
      store.db.prepare("UPDATE oauth_codes SET token_id=NULL WHERE token_id=?").run(tokenId);
      // UC-58: revoking the token kills its embed sessions in the same stroke.
      store.db.prepare("DELETE FROM sessions WHERE token_id=?").run(tokenId);
      store.db.prepare("DELETE FROM tokens WHERE id=?").run(tokenId);
      webhooks.disconnectTokenStreams(tokenId);
      store.collaboration.notifyPermissionChange({ tokenId });
    });
    runners.disconnectByToken(tokenId);
    res.json({ ok: true });
  });
  const ensureShareSlugAvailable = (slug: string | null, excludeShareId?: string) => {
    if (!slug) return;
    const conflict = store.one("SELECT id FROM shares WHERE slug=? OR token=? LIMIT 1", slug, slug);
    if (conflict && String(conflict.id) !== excludeShareId) {
      fail(409, "该短链已被占用，请换一个名称。", "conflict");
    }
  };
  const shareDto = (row: Row) => {
    const slug = row.slug ? String(row.slug) : null;
    const token = String(row.token);
    const presentation = normalizeSharePresentation(row.presentation);
    const homeShareId = store.siteHomeShareId();
    return {
      id: row.id,
      token,
      slug,
      url: `/s/${slug ?? token}`,
      pageId: row.page_id,
      createdAt: row.created_at,
      allowJoin: Number(row.allow_join ?? 1) !== 0,
      chatMode: normalizeChatMode(row.chat_mode),
      presentation,
      isSiteHome: Boolean(homeShareId && homeShareId === String(row.id)),
    };
  };
  app.get("/api/shares", (req, res) => {
    const who = actor(req);
    const pageId = req.query.pageId ? text(req.query.pageId) : "";
    // Without pageId: every public link of this user — the sidebar's
    // "公开链接" section groups them by page.
    res.json((pageId
      ? store.all("SELECT * FROM shares WHERE user_id=? AND page_id=?", who.user.id, pageId)
      : store.all("SELECT * FROM shares WHERE user_id=?", who.user.id)).map(shareDto));
  });
  app.post("/api/shares", (req, res) => {
    const who = actor(req);
    const { pageId, allowJoin, chatMode, slug: rawSlug, presentation: rawPresentation, isSiteHome } = parse(z.object({
      pageId: z.string(),
      allowJoin: z.boolean().optional(),
      chatMode: z.enum(["open", "readonly", "hidden"]).optional(),
      slug: z.string().nullable().optional(),
      presentation: z.enum(["share", "site"]).optional(),
      isSiteHome: z.boolean().optional(),
    }), req.body);
    const { scope, page } = store.page(who, pageId);
    if (page.kind === "memo") fail(400, "闪念需先转为正式页面后再公开分享。", "bad_request");
    if (page.kind === "todo") fail(400, "待办不支持公开分享。", "bad_request");
    if (store.knowledgeBases.get(scope)) fail(403, "团队知识库页面不能公开分享。", "forbidden");
    if (!scope.startsWith("user:") && store.role(who, scope) !== "owner") fail(403, "只有所有者可以公开分享。");
    if (isSiteHome !== undefined) {
      if (who.tokenAccess !== undefined || who.user.siteRole !== "admin") {
        fail(403, "只有站点管理员可以设置站点公开首页。", "forbidden");
      }
    }
    const slug = normalizeShareSlug(rawSlug);
    const presentation = normalizeSharePresentation(rawPresentation);
    const row = {
      id: id(),
      token: secret(),
      slug,
      created_at: currentTime(),
      allow_join: allowJoin === false ? 0 : 1,
      chat_mode: chatMode ?? "open",
      presentation,
      page_id: pageId,
    };
    store.transaction(() => {
      ensureShareSlugAvailable(slug);
      store.db.prepare("INSERT INTO shares(id,token,slug,user_id,scope,page_id,created_at,allow_join,chat_mode,presentation) VALUES(?,?,?,?,?,?,?,?,?,?)")
        .run(row.id, row.token, row.slug, who.user.id, scope, pageId, row.created_at, row.allow_join, row.chat_mode, row.presentation);
      if (isSiteHome === true) store.setSiteHomeShare(row.id);
    });
    res.status(201).json(shareDto(row));
  });
  app.patch("/api/shares/:id", (req, res) => {
    const who = actor(req);
    if (who.tokenAccess !== undefined) fail(403, "公开分享设置使用浏览器登录会话。", "forbidden");
    const shareId = text(req.params.id);
    const patch = parse(z.object({
      allowJoin: z.boolean().optional(),
      chatMode: z.enum(["open", "readonly", "hidden"]).optional(),
      slug: z.string().nullable().optional(),
      presentation: z.enum(["share", "site"]).optional(),
      isSiteHome: z.boolean().optional(),
    }).strict().refine(
      (v) => v.allowJoin !== undefined || v.chatMode !== undefined || v.slug !== undefined || v.presentation !== undefined || v.isSiteHome !== undefined,
      { message: "请提供要更新的设置。" },
    ), req.body);
    const existing = store.one("SELECT * FROM shares WHERE id=? AND user_id=?", shareId, who.user.id);
    if (!existing) fail(404, "公开链接不存在。", "not_found");
    if (patch.isSiteHome !== undefined && who.user.siteRole !== "admin") {
      fail(403, "只有站点管理员可以设置站点公开首页。", "forbidden");
    }
    const nextAllowJoin = patch.allowJoin !== undefined ? (patch.allowJoin ? 1 : 0) : Number(existing.allow_join ?? 1);
    const nextChatMode = patch.chatMode ?? normalizeChatMode(existing.chat_mode);
    const nextSlug = patch.slug !== undefined ? normalizeShareSlug(patch.slug) : (existing.slug ? String(existing.slug) : null);
    const nextPresentation = patch.presentation !== undefined ? normalizeSharePresentation(patch.presentation) : normalizeSharePresentation(existing.presentation);
    store.transaction(() => {
      if (patch.slug !== undefined) ensureShareSlugAvailable(nextSlug, shareId);
      store.db.prepare("UPDATE shares SET allow_join=?, chat_mode=?, slug=?, presentation=? WHERE id=? AND user_id=?")
        .run(nextAllowJoin, nextChatMode, nextSlug, nextPresentation, shareId, who.user.id);
      if (patch.isSiteHome === true) store.setSiteHomeShare(shareId);
      else if (patch.isSiteHome === false && store.siteHomeShareId() === shareId) store.setSiteHomeShare(null);
    });
    res.json(shareDto(store.one("SELECT * FROM shares WHERE id=?", shareId)!));
  });
  app.delete("/api/shares/:id", (req, res) => {
    const who = actor(req);
    const shareId = text(req.params.id);
    const revoked = store.transaction(() => {
      const info = store.db.prepare(
        "UPDATE share_join_requests SET status='revoked', resolved_at=? WHERE share_id=? AND owner_id=? AND status='pending'",
      ).run(currentTime(), shareId, who.user.id);
      const deleted = store.db.prepare("DELETE FROM shares WHERE id=? AND user_id=?").run(shareId, who.user.id);
      if (Number(deleted.changes) > 0 && store.siteHomeShareId() === shareId) {
        store.setSiteHomeShare(null);
      }
      return Number(info.changes) > 0;
    });
    if (revoked) collaborationSocket?.notifyJoinRequests(who.user.id, pendingJoinRequestsForOwner(store, who.user.id), { kind: "updated" });
    res.json({ ok: true });
  });
  const buildPublicDocumentResponse = (
    token: string,
    viewerUser: User | undefined,
    preloaded?: ReturnType<Store["published"]>,
  ) => {
    const published = preloaded ?? store.published(token);
    const share = store.shareByKey(token);
    if (!share) fail(404, "分享链接已失效。", "not_found");
    const owner = store.userById(String(share.user_id));
    if (!owner) fail(404, "分享链接已失效。", "not_found");
    const chatMode = normalizeChatMode(share.chat_mode);
    const presentation = normalizeSharePresentation(share.presentation);
    const homeShareId = store.siteHomeShareId();
    const chatCounts = chatMode === "hidden"
      ? {}
      : chatCountsForPages(store, published.scope, published.pages.map((p) => p.id));
    return {
      title: published.title,
      pages: published.pages,
      share: {
        token: String(share.token),
        slug: share.slug ? String(share.slug) : null,
        pageId: String(share.page_id),
        allowJoin: presentation === "site" ? false : Number(share.allow_join ?? 1) !== 0,
        chatMode,
        presentation,
        isSiteHome: Boolean(homeShareId && homeShareId === String(share.id)),
        chatCounts,
        owner: {
          displayName: owner.displayName,
          handle: owner.handle,
          avatarUrl: owner.avatarUrl?.startsWith("http") ? owner.avatarUrl : null,
        },
        registrationOpen: registrationAllowed(),
        githubEnabled: github.enabled,
      },
      viewer: viewerStateForPublicShare(store, share, published.scope, viewerUser),
    };
  };
  app.get("/api/public/:token", (req, res) => {
    publicReadLimiter.consume(clientIpFromRequest(req));
    const token = text(req.params.token);
    res.json(buildPublicDocumentResponse(token, sessionUser(req)));
  });
  app.get("/api/public/:token/files", (req, res) => {
    publicReadLimiter.consume(clientIpFromRequest(req));
    const token = text(req.params.token);
    const { pages, scope: publishedScope, fileRefsByPath } = store.publishedWithFiles(token);
    const path = text(req.query.path);
    const share = store.shareByKey(token);
    let file: StoredFile | undefined = fileRefsByPath.get(path);
    if (!file && share && normalizeChatMode(share.chat_mode) !== "hidden") {
      file = publicChatFileRefs(store, publishedScope, pages.map((p) => p.id))
        .find((ref) => ref.path === path || ref.preview === path);
    }
    if (!file) fail(404, "附件不属于此分享。");
    const publisher = share && store.userById(String(share.user_id));
    if (!publisher) fail(404, "分享链接已失效。");
    if (!file.space && file.owner !== publisher.id) fail(403, "此附件未移入分享空间。");
    const fileScope = store.scope({ user: publisher }, file.space ?? "personal");
    if (fileScope !== publishedScope) fail(403, "附件必须先移入发布页面所在的空间。");
    sendFile(req, res, fileScope, path, { defaultName: file.name, publicCache: true });
  });
  app.get("/api/v1/spaces", (req, res) => {
    res.json(listAgentSpaces(store, actor(req)));
  });
  app.get("/api/v1/pages", (req, res) => {
    res.json(listAgentPages(store, actor(req), req.query));
  });
  app.post("/api/v1/pages", (req, res) => {
    const input = createPageInputSchema.parse(req.body);
    if (!input.requestId) {
      res.status(201).json(createDocumentPage(store, actor(req), input));
      return;
    }
    mutation(
      store,
      actor,
      req,
      res,
      input as typeof input & { requestId: string },
      (who) => resolveTargetScopeForCreate(store, who, input),
      (who) => {
        const created = createDocumentPageWithScope(store, who, input);
        return { status: 201, body: created.dto, scope: created.scope, pageIds: [created.pageId] };
      },
    );
  });
  app.get("/api/v1/pages/:id", (req, res) => { const who = actor(req); res.json(store.pageDto(who, text(req.params.id))); });
  /* The body re-serialized as the Markdown the copy/export path writes —
     a readable projection for agents, not the lossless block tree. */
  app.get("/api/v1/pages/:id/markdown", (req, res) => {
    res.json(exportPageMarkdown(store, actor(req), text(req.params.id)));
  });
  app.patch("/api/v1/pages/:id", (req, res) => {
    res.json(patchDocumentPage(store, actor(req), text(req.params.id), req.body));
  });
  app.post("/api/v1/pages/:id/enable", (req, res) => {
    const input = parse(z.object({ requestId: z.string().min(1).max(256), baseRevision: z.string().min(1).max(100) }).strict(), req.body);
    mutation(store, actor, req, res, input,
      (who) => activePage(store, who, text(req.params.id), true),
      (who, found) => {
        const { page, scope } = found;
        if (page.kind !== "app") fail(400, "只有应用页面可以启用源码。", "bad_request");
        if (store.revision(scope, page.id) !== input.baseRevision) fail(409, "页面已被修改。请重新读取。", "conflict");
        const draft = page.app?.draft;
        if (!draft || !draft.trim()) fail(400, "没有可启用的草稿。", "bad_request");
        store.checkpoint(who, page.id, "启用应用源码前");
        const next: LoadedNotePage = { ...page, block_tree: page.block_tree, updated_at: currentTime(), updated_by: asAuthor(who), app: { ...(page.app ?? {}), enabled: draft } };
        delete next.app!.draft;
        store.savePage(scope, next, who, "启用了应用源码");
        recordTokenEvent(store.db, who.tokenId, { action: "edit", pageId: page.id, pageTitle: next.title });
        return { status: 200, body: store.pageDto(who, page.id), scope, pageIds: [page.id] };
      });
  });
  app.get("/api/v1/pages/:id/versions", (req, res) => { const who = actor(req); const pageId = text(req.params.id); res.json(Object.values(store.pageVersions(who, pageId)).sort((a, b) => a.created_at.localeCompare(b.created_at))); });
  app.get("/api/v1/pages/:id/events", (req, res) => { const who = actor(req); const pageId = text(req.params.id); res.json(store.pageEvents(who, pageId)); });
  app.post("/api/v1/pages/:id/checkpoint", (req, res) => {
    const who = actor(req); const pageId = text(req.params.id);
    const summary = text(req.body?.summary).trim().slice(0, 200) || "手动保存";
    const pinned = req.body?.pinned === true;
    const version = store.transaction(() => {
      const made = store.checkpoint(who, pageId, summary, { pinned });
      const title = made.snapshot.title ?? "";
      recordTokenEvent(store.db, who.tokenId, { action: "checkpoint", pageId, pageTitle: title, versionId: made?.id });
      return made;
    });
    res.json(version);
  });
  app.delete("/api/v1/pages/:id/versions/:versionId", (req, res) => {
    const who = actor(req);
    const pageId = text(req.params.id);
    const versionId = text(req.params.versionId);
    const result = store.transaction(() => {
      const deleted = store.deleteVersion(who, pageId, versionId);
      recordTokenEvent(store.db, who.tokenId, { action: "delete", pageId, pageTitle: deleted.pageTitle, versionId });
      return { deleted: true, id: versionId };
    });
    res.json(result);
  });
  app.post("/api/v1/pages/:id/restore", (req, res) => {
    const who = actor(req); const pageId = text(req.params.id); const { versionId, baseRevision } = parse(z.object({ versionId: z.string(), baseRevision: z.string().optional() }), req.body);
    store.transaction(() => {
      const { page, scope } = store.page(who, pageId); store.scope(who, scope.startsWith("user:") ? "personal" : scope, true);
      if (baseRevision && store.revision(scope, pageId) !== baseRevision) fail(409, "页面已有新修改。请重新检查后恢复。", "conflict");
      const version = store.pageVersions(who, pageId)[versionId]; if (!version) fail(404, "版本不存在。");
      store.checkpoint(who, pageId, "恢复前", { restored: true });
      // A version's snapshot was written from a whole page: it keeps its body.
      const restored: LoadedNotePage = restoredPage(version.snapshot, page) as LoadedNotePage; restored.updated_at = currentTime(); restored.updated_by = asAuthor(who);
      store.savePage(scope, restored, who, "恢复了历史版本");
      store.collaboration.reset(scope, pageId);
      recordTokenEvent(store.db, who.tokenId, { action: "restore", pageId, pageTitle: restored.title, versionId: version.id });
    }); res.json(store.pageDto(who, pageId));
  });

  attachAgentDatabases(app, store, actor);
  attachMemos(app, store, actor);
  attachTodos(app, store, actor);
  attachPageChat(app, {
    store,
    actor,
    sessionUser,
    isTokenSseOnline,
    runners,
    notifyChat: (scope, event, ownerUserId) => {
      collaborationSocket?.notifyChat(scope, event, ownerUserId);
    },
    onWebhookEvent: (event, req) => {
      const siteUrlOverride = publicUrl || (req?.get("host") ? `${req.protocol}://${req.get("host")}` : undefined);
      webhooks.enqueueChatMessageEvent({ ...event, siteUrlOverride });
      runners.handleChatMessage({ ...event, siteUrlOverride });
    },
  });
  attachAgentRunnerRoutes(app, { actor, runners });
  attachAgentSearch(app, store, actor);
  const desktopOwnerId = () => desktopAuth.ownerUserId();
  attachAgentAuthRequests(app, store, actor, (userId) => {
    collaborationSocket?.notifyAuthRequests(
      userId,
      pendingAuthRequests(store, userId, desktopOwnerId() === userId),
    );
  }, options.authRequestTtlMs, webhooks, desktopOwnerId);
  attachAgentWebhooks(app, { store, actor, webhooks, publicUrl });
  attachShareJoinRequests(app, {
    store,
    actor,
    sessionUser,
    notifyOwner: (userId, event) => {
      collaborationSocket?.notifyJoinRequests(userId, pendingJoinRequestsForOwner(store, userId), event);
    },
    notifyRequester: (userId, detail) => {
      collaborationSocket?.notifyJoinResolved(userId, detail);
    },
  });
  attachAgentOperations(app, store, actor);
  attachAgentCopy(app, { store, actor });
  attachAgentOrganize(app, { store, actor });
  attachAgentFiles(app, store, actor);
  attachAgentImports(app, store, actor);
  app.get("/api/v1/export", handleExport);
  const appConnections = attachAppConnections(app, {
    store,
    actor,
    isPrivateNetAllowed: isWebhookPrivateNetAllowed,
  });
  const publicApp = attachPublicApp(app, store, appConnections);
  const mcpOAuth = attachMcpOAuth(app, {
    store,
    sessionUser,
    publicUrl,
    cimdFetcher: options.cimdFetcher,
    onAgentActivity: (userId) => tracker.touch(userId, "agent"),
    resolveDelegatedToken: (raw) => runners.resolveDelegatedToken(raw),
  });
  attachMcp(app, {
    store,
    authenticateMcp: mcpOAuth.authenticateMcp,
    packageMeta,
    notifyChat: (scope, event, ownerUserId) => {
      collaborationSocket?.notifyChat(scope, event, ownerUserId);
    },
    onWebhookEvent: (event) => {
      webhooks.enqueueChatMessageEvent(event);
      runners.handleChatMessage(event);
    },
  });
  app.use("/api", (_req, _res, next) => next(new HttpError(404, "接口不存在。", "not_found")));

  const redirectShareTarget = (source: Record<string, unknown>, res: Response) => {
    const params = new URLSearchParams({ action: "share" });
    const limits: Record<string, number> = { title: 300, text: 4000, url: 1500 };
    for (const [key, max] of Object.entries(limits)) {
      const value = typeof source[key] === "string" ? source[key].trim().slice(0, max) : "";
      if (value) params.set(key, value);
    }
    res.redirect(303, `/?${params.toString()}`);
  };
  app.get("/share-target", (req, res) => redirectShareTarget(req.query as Record<string, unknown>, res));
  app.post("/share-target", express.urlencoded({ extended: false, limit: "64kb" }), (req, res) => {
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    redirectShareTarget(body, res);
  });

  const attachPwaMetadataRoutes = (primaryDir: string) => {
    const resolveAsset = (file: string) => {
      const primary = resolve(primaryDir, file);
      return existsSync(primary) ? primary : resolve(publicDir, file);
    };
    app.get("/sw.js", (_req, res) => {
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Content-Type", "application/javascript; charset=utf-8");
      res.setHeader("Service-Worker-Allowed", "/");
      res.sendFile(resolveAsset("sw.js"));
    });
    app.get("/manifest.webmanifest", (_req, res) => {
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
      res.sendFile(resolveAsset("manifest.webmanifest"));
    });
  };

  const WORKSPACE_ROOT_QUERY_KEYS = [
    "auth_request",
    "oauth_request",
    "peer_handoff",
    "peer_callback",
    "mount_callback",
    "mount_complete",
    "github",
    "github_signup",
    "action",
    "protocol",
  ];
  const hasWorkspaceRootQuery = (query: Request["query"]): boolean =>
    WORKSPACE_ROOT_QUERY_KEYS.some((key) => query[key] !== undefined);

  const MAX_INLINE_PUBLIC_BOOTSTRAP_BYTES = 512 * 1024;
  const attachPublicHtmlRoutes = (loadTemplate: (req: Request) => Promise<string | null> | string | null) => {
    const originOf = (req: Request) => {
      const shareNetwork = shareOriginForRequest(req);
      return shareNetwork.shareOrigin || `${req.protocol}://${req.get("host") || `127.0.0.1:${listenPort}`}`;
    };

    app.get("/robots.txt", (req, res) => {
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=3600");
      res.send(buildRobotsTxt(originOf(req)));
    });

    app.get("/sitemap.xml", (req, res) => {
      res.setHeader("Content-Type", "application/xml; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=300");
      res.send(buildSitemapXml(store, originOf(req)));
    });

    const sendPublicSharePage = async (
      req: Request,
      res: Response,
      next: NextFunction,
      shareKey: string,
      canonicalPath: string,
      bootShareKey?: string,
    ) => {
      try {
        const pageId = typeof req.query.page === "string" ? req.query.page.trim() : "";
        const origin = originOf(req);
        const renderData = buildPublicShareRenderData(store, shareKey, {
          pageId: pageId || undefined,
          origin,
          canonicalPath,
          siteRoot: Boolean(bootShareKey),
        });
        if (!renderData) return next();

        const wantsMarkdown = req.query.format === "md"
          || (!bootShareKey && prefersMarkdownExplicitly(req.headers.accept));
        if (wantsMarkdown) {
          res.setHeader("Content-Type", "text/markdown; charset=utf-8");
          res.setHeader("Cache-Control", "no-cache");
          res.vary("Accept");
          res.send(renderData.markdown);
          return;
        }

        const template = await loadTemplate(req);
        if (!template) return next();

        let bootstrapJson: string | undefined;
        const currentViewer = sessionUser(req);
        if (!currentViewer) {
          try {
            const payload = buildPublicDocumentResponse(shareKey, undefined, renderData.published);
            const serialized = escapeJsonForHtmlScript(payload);
            if (Buffer.byteLength(serialized, "utf8") <= MAX_INLINE_PUBLIC_BOOTSTRAP_BYTES) {
              bootstrapJson = serialized;
            }
          } catch {
            // Fall back cleanly to client-side fetch if bootstrap serialization fails.
          }
        }

        const html = injectPublicShareHead(template, renderData.meta, {
          bootShareKey,
          preloadImageUrl: renderData.preloadImageUrl,
          alternateMarkdownUrl: renderData.alternateMarkdownUrl,
          jsonLd: renderData.jsonLd,
          ssrHtml: renderData.ssrHtml,
          bootstrapJson,
        });
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.vary("Accept");
        res.vary("Cookie");
        if (bootShareKey) {
          res.setHeader("Cache-Control", "no-store");
          res.setHeader("X-HeiNote-Public-Share", "1");
        } else {
          res.setHeader("Cache-Control", "no-cache");
        }
        res.send(html);
      } catch (err) {
        next(err);
      }
    };

    app.get("/s/:key", (req, res, next) => {
      const key = text(req.params.key);
      const share = store.shareByKey(key);
      if (!share) return next();
      const effectiveKey = share.slug ? String(share.slug) : String(share.token);
      const pageId = typeof req.query.page === "string" ? req.query.page.trim() : "";
      const canonicalPath = `/s/${encodeURIComponent(effectiveKey)}${pageId ? `?page=${encodeURIComponent(pageId)}` : ""}`;
      void sendPublicSharePage(req, res, next, key, canonicalPath);
    });

    app.get("/", (req, res, next) => {
      if (hasWorkspaceRootQuery(req.query)) return next();
      if (embed.resolve(req) || sessionUser(req)) return next();
      const homeShare = store.siteHomeShare();
      if (!homeShare) return next();
      const homeKey = homeShare.slug ? String(homeShare.slug) : String(homeShare.token);
      const pageId = typeof req.query.page === "string" ? req.query.page.trim() : "";
      const canonicalPath = pageId ? `/?page=${encodeURIComponent(pageId)}` : "/";
      void sendPublicSharePage(req, res, next, homeKey, canonicalPath, homeKey);
    });
  };

  let vite: { close(): Promise<void> } | undefined;
  if (options.dev) {
    attachPwaMetadataRoutes(publicDir);
    const { createServer } = await import("vite");
    const server = await createServer({ server: { middlewareMode: true }, appType: "spa" });
    vite = server;
    const devIndexPath = resolve(serverDir, "../index.html");
    attachPublicHtmlRoutes(async (req) => {
      try {
        const raw = readFileSync(devIndexPath, "utf8");
        return await server.transformIndexHtml(req.originalUrl, raw);
      } catch {
        return null;
      }
    });
    app.use(server.middlewares);
  } else if (options.serveStatic !== false) {
    const root = resolve(serverDir, "../dist");
    const indexPath = resolve(root, "index.html");
    let cachedIndexHtml: { mtimeMs: number; html: string } | null = null;
    const readDistIndex = (): string | null => {
      if (options.htmlTemplate !== undefined) return options.htmlTemplate;
      try {
        const mtimeMs = statSync(indexPath).mtimeMs;
        if (cachedIndexHtml && cachedIndexHtml.mtimeMs === mtimeMs) return cachedIndexHtml.html;
        const html = readFileSync(indexPath, "utf8");
        cachedIndexHtml = { mtimeMs, html };
        return html;
      } catch {
        return null;
      }
    };
    attachPwaMetadataRoutes(root);
    attachPublicHtmlRoutes(() => readDistIndex());
    app.use("/assets", express.static(resolve(root, "assets"), { index: false, maxAge: "1y", immutable: true }));
    app.use(express.static(root, { index: false, maxAge: "1d" }));
    app.get("/{*path}", (_req, res) => {
      res.setHeader("Cache-Control", "no-cache");
      if (options.htmlTemplate !== undefined) {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.send(options.htmlTemplate);
        return;
      }
      res.sendFile(indexPath);
    });
  } else if (options.htmlTemplate !== undefined) {
    attachPublicHtmlRoutes(() => options.htmlTemplate!);
    app.get(["/", "/login", "/s/:key", "/m/:token"], (_req, res) => {
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.send(options.htmlTemplate);
    });
  }
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof z.ZodError) {
      // error 带出首个字段的位置和原因；调用方只展示 error 时也能定位。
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
    if ((error as { type?: string })?.type === "entity.too.large") { res.status(413).json({ error: "请求过大。", code: "too_large" }); return; }
    if (error instanceof SyntaxError) { res.status(400).json({ error: "JSON 格式无效。", code: "bad_request" }); return; }
    console.error(error); res.status(500).json({ error: "服务暂时无法完成请求。", code: "internal_error" });
  });
  const server = app.listen(options.port ?? Number(process.env.PORT ?? 3000), boundHost);
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 65_000;
  server.requestTimeout = 120_000;
  server.maxConnections = 512;
  collaborationSocket = attachCollaborationSocket(
    server,
    store,
    (req): SocketCredentials => {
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
    },
    (creds): Actor => {
      if (creds.mountGrantId) {
        return remoteMounts.resolveMountSocketActor(creds);
      }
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
    },
    presenceHub,
    currentServerVersion,
    publicUrl,
    (req, sock, head) => runners.handleUpgrade(req, sock, head),
  );
  setImportUpdateListener((targetScope, userId) => {
    collaborationSocket?.notifyImportUpdate(targetScope, userId);
  });
  await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  reconcileUpdateOnBoot(updateConfig);
  const address = server.address();
  listenPort = typeof address === "object" && address ? address.port : listenPort;
  const url = `http://${boundHost && boundHost !== "0.0.0.0" ? boundHost : "127.0.0.1"}:${listenPort}`;
  const defaultShare = resolveShareOrigin({ publicUrl, listenPort, lanAddresses: resolvedLanAddresses });
  webhooks.setDefaultSiteUrl(defaultShare.shareOrigin ?? url);
  runners.setDefaultSiteUrl(defaultShare.shareOrigin ?? url);
  webhooks.start();
  return { url, port: listenPort, shareOrigin: defaultShare.shareOrigin, lanOrigins: defaultShare.lanOrigins, webhooks, runners, async close() { runners.close(); webhooks.stop(); appConnections.stop(); publicApp.stop(); setImportUpdateListener(undefined); store.maintenance.stop(); store.purge.stop(); backups.stop(); collaborationSocket?.close(); await vite?.close(); await shutdownImports(); server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); store.db.close(); } };
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  const resolved = resolve(process.argv[1]);
  if (import.meta.url === pathToFileURL(resolved).href) return true;
  try {
    return import.meta.url === pathToFileURL(realpathSync(resolved)).href;
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  const server = await startServer({ dev: process.argv.includes("--dev") });
  console.log(`HeiNote: ${server.url}`);
  if (server.shareOrigin && server.shareOrigin !== server.url) {
    console.log(`HeiNote LAN: ${server.shareOrigin}`);
  }
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void server.close().then(() => process.exit(0), () => process.exit(1));
  };
  process.on("unhandledRejection", (reason) => {
    console.error("[HeiNote] Unhandled promise rejection:", reason);
  });
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  // Desktop launcher keeps stdin open and closes it to request a clean
  // cross-platform shutdown (including on Windows where SIGTERM is unsupported).
  if (process.env.HEINOTE_EXIT_ON_STDIN_EOF === "1") {
    process.stdin.resume();
    process.stdin.once("end", stop);
    process.stdin.once("close", stop);
  }
}
