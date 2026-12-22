import express, { type Express, type Request } from "express";
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ActivityTracker, attachAdminRoutes } from "./admin.ts";
import { attachAgentAuthRequests, pendingAuthRequests } from "./agent-auth-requests.ts";
import { attachAgentCopy } from "./agent-copy.ts";
import { attachAgentDatabases } from "./agent-databases.ts";
import { attachAgentFiles } from "./agent-files.ts";
import { attachAgentImports } from "./agent-imports.ts";
import { attachAgentOnboarding } from "./agent-onboarding.ts";
import { attachAgentOperations } from "./agent-operations.ts";
import { attachAgentOrganize } from "./agent-organize.ts";
import { AgentRunnerHub, attachAgentRunnerRoutes } from "./agent-runners.ts";
import { attachAgentSearch } from "./agent-search.ts";
import { attachAppConnections } from "./app-connections.ts";
import { attachAdminBackupRoutes, Backups } from "./backups.ts";
import { attachChangelogRoute } from "./changelog.ts";
import { attachCliDistribution, type CliDistributionOptions } from "./cli-distribution.ts";
import { attachCollaborationSocket, PresenceHub } from "./collaboration-socket.ts";
import { attachDesktopAuth } from "./desktop-auth.ts";
import { createDesktopStorageBridge } from "./desktop-storage.ts";
import { createDesktopUpdateBridge } from "./desktop-update.ts";
import { createEmbed } from "./embed.ts";
import { attachGithubAuth, githubConfigFromEnvironment, type GithubConfig } from "./github-auth.ts";
import { importActive, initializeImports, setImportUpdateListener, shutdownImports } from "./import.ts";
import { attachKnowledgeBases } from "./knowledge-bases.ts";
import { attachMcpOAuth, type CimdFetcher } from "./mcp-oauth.ts";
import { attachMcp } from "./mcp.ts";
import { attachMemos } from "./memos.ts";
import { migrateDatabase } from "./migrations/index.ts";
import { isLoopbackHost, resolveShareOrigin, type LanAddress } from "./network.ts";
import { attachPageChat, postWorkspaceMessage } from "./page-chat.ts";
import { attachPeerAuth } from "./peer-auth.ts";
import { attachPublicApp } from "./public-app.ts";
import { parseTrustProxy } from "./rate-limit.ts";
import { createRemoteMounts } from "./remote-mounts.ts";
import { attachAuthRoutes, passwordHash } from "./routes-auth.ts";
import { attachFileRoutes } from "./routes-files.ts";
import { attachV1PageRoutes } from "./routes-pages.ts";
import { attachPublicSiteRoutes } from "./routes-public-site.ts";
import { attachRecordRoutes } from "./routes-records.ts";
import { attachShareRoutes } from "./routes-shares.ts";
import { attachSpaceRoutes } from "./routes-spaces.ts";
import { attachTokenRoutes } from "./routes-tokens.ts";
import { attachUpdateRoutes } from "./routes-updates.ts";
import {
  attachErrorHandler,
  attachSecurityMiddleware,
  createAuthHelpers,
  createBuildIdResolver,
  loadPackageMeta,
} from "./server-middleware.ts";
import { attachShareJoinRequests, pendingJoinRequestsForOwner } from "./share-join-requests.ts";
import { hash, HttpError, Store } from "./store.ts";
import { attachTodos } from "./todos.ts";
import { attachTypstAssetRoutes } from "./typst-assets.ts";
import { reconcileUpdateOnBoot, type UpdateConfig } from "./update.ts";
import { attachAgentWebhooks, WebhookManager, type WebhookManagerOptions } from "./webhooks.ts";

export interface StartServerOptions {
  dataDir?: string;
  host?: string;
  port?: number;
  serveStatic?: boolean;
  htmlTemplate?: string;
  dev?: boolean;
  github?: GithubConfig | null;
  registrationOpen?: boolean;
  appVersion?: string;
  buildId?: string;
  update?: Pick<UpdateConfig, "apiBase" | "runnerPath">;
  backupRetryDelays?: number[];
  authRequestTtlMs?: number;
  cimdFetcher?: CimdFetcher;
  webhooks?: WebhookManagerOptions;
  cliDistribution?: Partial<Omit<CliDistributionOptions, "dataDir" | "appVersion">>;
  publicUrl?: string | null;
  lanAddresses?: LanAddress[];
  desktopSecret?: string;
  desktopControlUrl?: string;
  trustProxy?: boolean | number | string;
}

const packageMeta = loadPackageMeta();

function createBoolSetting(store: Store, key: string, defaultValue: boolean) {
  return {
    get: (): boolean => {
      const saved = store.one("SELECT value FROM site_settings WHERE key=?", key);
      return saved ? String(saved.value) === "true" : defaultValue;
    },
    set: (value: boolean): void => {
      store.db.prepare("INSERT OR REPLACE INTO site_settings(key,value) VALUES(?,?)").run(key, value ? "true" : "false");
    },
  };
}

async function createCoreServices(options: StartServerOptions) {
  const githubConfig = options.github === undefined ? githubConfigFromEnvironment() : options.github;
  const publicUrl = options.publicUrl !== undefined ? (options.publicUrl ?? undefined) : (githubConfig?.publicUrl ?? process.env.PUBLIC_URL);
  const startedAt = new Date();
  const serverDir = dirname(fileURLToPath(import.meta.url));
  const publicDir = resolve(serverDir, "../public");
  const appVersion = options.appVersion ?? packageMeta.version;
  const resolveBuildId = createBuildIdResolver({ buildId: options.buildId, dev: options.dev, distIndexPath: resolve(serverDir, "../dist/index.html"), appVersion });
  const dataDir = resolve(options.dataDir ?? process.env.DATA_DIR ?? "data");
  await migrateDatabase(dataDir);
  const store = new Store(dataDir);

  const webhookPrivateNet = createBoolSetting(
    store,
    "webhookAllowPrivateNet",
    options.webhooks?.allowPrivateNet ?? /^(1|true|yes)$/i.test(process.env.WEBHOOK_ALLOW_PRIVATE_NET?.trim() ?? ""),
  );
  const registrationSetting = createBoolSetting(
    store,
    "registrationOpen",
    options.registrationOpen ?? process.env.REGISTRATION_OPEN !== "false",
  );
  const webhooks = new WebhookManager(store, {
    siteUrl: publicUrl,
    ...options.webhooks,
    getAllowPrivateNet: webhookPrivateNet.get,
    isImportActive: importActive,
  });
  store.onPageMutation = (change) => webhooks.enqueuePageMutationEvent(change);
  initializeImports(store);
  store.purge.setPaused(importActive);
  store.purge.start();
  store.maintenance.setPaused(() => importActive() || store.purge.pendingCount() > 0);
  store.maintenance.setCurrentAppVersion(appVersion);
  store.maintenance.start();

  const secure = publicUrl?.startsWith("https://") ?? false;
  const resolvedDesktopSecret = options.desktopSecret ?? process.env.HEINOTE_DESKTOP_SECRET;
  const desktopControlUrl = options.desktopControlUrl ?? process.env.HEINOTE_DESKTOP_CONTROL_URL;
  const boundHost = options.host ?? process.env.HOST ?? "0.0.0.0";
  const boundLoopbackOnly = boundHost !== "0.0.0.0" && boundHost !== "::" && isLoopbackHost(boundHost);
  const resolvedLanAddresses = options.lanAddresses ?? (boundLoopbackOnly ? [] : undefined);
  let listenPort = options.port ?? Number(process.env.PORT ?? 3000);
  const shareOriginForRequest = (req: Request) => {
    const forwardedProto = String(req.headers["x-forwarded-proto"] ?? "").split(",", 1)[0]?.trim().toLowerCase();
    const requestProtocol = forwardedProto === "https" || forwardedProto === "http" ? forwardedProto : (req.protocol || (secure ? "https" : "http"));
    const requestHost = String(req.headers["x-forwarded-host"] ?? "").split(",", 1)[0]?.trim() || req.get("host") || "";
    return resolveShareOrigin({ publicUrl, requestHost, requestProtocol, listenPort, lanAddresses: resolvedLanAddresses });
  };

  return {
    githubConfig, publicUrl, startedAt, serverDir, publicDir, appVersion, resolveBuildId, dataDir, store, webhooks, secure,
    currentServerVersion: () => ({ version: appVersion, buildId: resolveBuildId() }),
    isWebhookPrivateNetAllowed: webhookPrivateNet.get,
    setWebhookPrivateNetAllowed: webhookPrivateNet.set,
    isRegistrationOpen: registrationSetting.get,
    setRegistrationOpen: registrationSetting.set,
    registrationAllowed: () => registrationSetting.get() || !store.one("SELECT id FROM users LIMIT 1"),
    updateConfig: { repository: packageMeta.repository, version: appVersion || "0.0.0", dataDir, apiBase: options.update?.apiBase, runnerPath: options.update?.runnerPath } as UpdateConfig,
    tracker: new ActivityTracker(store),
    presenceHub: new PresenceHub(),
    embed: createEmbed(store),
    backups: new Backups(dataDir, store, undefined, { retryDelays: options.backupRetryDelays }),
    resolvedDesktopSecret,
    desktopUpdate: createDesktopUpdateBridge({ controlUrl: desktopControlUrl, secret: resolvedDesktopSecret }),
    desktopStorage: createDesktopStorageBridge({ controlUrl: desktopControlUrl, secret: resolvedDesktopSecret, dataDir }),
    boundHost, resolvedLanAddresses,
    getListenPort: () => listenPort,
    setListenPort: (port: number) => { listenPort = port; },
    shareOriginForRequest,
  };
}

type CoreServices = Awaited<ReturnType<typeof createCoreServices>>;
type CollabSocket = ReturnType<typeof attachCollaborationSocket>;

function attachAgentAndMcpRoutes(
  app: Express,
  core: CoreServices,
  auth: ReturnType<typeof createAuthHelpers>,
  runners: AgentRunnerHub,
  desktopOwnerId: () => string | undefined,
  getCollabSocket: () => CollabSocket | undefined,
  handleExport: (req: Request, res: express.Response) => Promise<void>,
  options: StartServerOptions,
) {
  const { store, webhooks, tracker, publicUrl, isWebhookPrivateNetAllowed } = core;
  const { actor, sessionUser } = auth;
  const isTokenSseOnline = (tokenId: string) => webhooks.activeStreamCount(tokenId) > 0;

  attachV1PageRoutes(app, { store, actor });
  attachAgentDatabases(app, store, actor);
  attachMemos(app, store, actor);
  attachTodos(app, store, actor);
  attachPageChat(app, {
    store,
    actor,
    sessionUser,
    isTokenSseOnline,
    runners,
    notifyChat: (scope, event, ownerUserId) => getCollabSocket()?.notifyChat(scope, event, ownerUserId),
    onWebhookEvent: (event, req) => {
      const siteUrlOverride = publicUrl || (req?.get("host") ? `${req.protocol}://${req.get("host")}` : undefined);
      webhooks.enqueueChatMessageEvent({ ...event, siteUrlOverride });
      runners.handleChatMessage({ ...event, siteUrlOverride });
    },
  });
  attachAgentRunnerRoutes(app, { actor, runners });
  attachAgentSearch(app, store, actor);
  attachAgentAuthRequests(app, store, actor, (userId) => {
    getCollabSocket()?.notifyAuthRequests(userId, pendingAuthRequests(store, userId, desktopOwnerId() === userId));
  }, options.authRequestTtlMs, webhooks, desktopOwnerId);
  attachAgentWebhooks(app, { store, actor, webhooks, publicUrl });
  attachShareJoinRequests(app, {
    store,
    actor,
    sessionUser,
    notifyOwner: (userId, event) => getCollabSocket()?.notifyJoinRequests(userId, pendingJoinRequestsForOwner(store, userId), event),
    notifyRequester: (userId, detail) => getCollabSocket()?.notifyJoinResolved(userId, detail),
  });
  attachAgentOperations(app, store, actor);
  attachAgentCopy(app, { store, actor });
  attachAgentOrganize(app, { store, actor });
  attachAgentFiles(app, store, actor);
  attachAgentImports(app, store, actor);
  app.get("/api/v1/export", handleExport);
  const appConnections = attachAppConnections(app, { store, actor, isPrivateNetAllowed: isWebhookPrivateNetAllowed });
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
    notifyChat: (scope, event, ownerUserId) => getCollabSocket()?.notifyChat(scope, event, ownerUserId),
    onWebhookEvent: (event) => {
      webhooks.enqueueChatMessageEvent(event);
      runners.handleChatMessage(event);
    },
  });
  app.use("/api", (_req, _res, next) => next(new HttpError(404, "接口不存在。", "not_found")));
  return { appConnections, publicApp };
}

function attachCoreApiRoutes(
  app: Express,
  core: CoreServices,
  auth: ReturnType<typeof createAuthHelpers>,
  remoteMounts: ReturnType<typeof createRemoteMounts>,
  runners: AgentRunnerHub,
  getCollabSocket: () => CollabSocket | undefined,
  getServerPort: () => number,
  options: StartServerOptions,
) {
  const { store, webhooks, tracker, embed, backups, presenceHub, desktopUpdate, desktopStorage, publicUrl, secure, appVersion } = core;
  const { cookie, sessionUser, actor, admin, adminRead, establish } = auth;
  const notifyJoinRequestsUpdated = (userId: string) => {
    getCollabSocket()?.notifyJoinRequests(userId, pendingJoinRequestsForOwner(store, userId), { kind: "updated" });
  };

  embed.attach(app, actor);
  attachKnowledgeBases(app, { store, actor });
  attachAdminBackupRoutes(app, backups, admin, (req, action, detail) => {
    tracker.audit(admin(req), action, "backup", "webdav", "WebDAV 备份", detail);
  });
  backups.startScheduler();

  const desktopAuth = attachDesktopAuth(app, {
    store,
    desktopSecret: core.resolvedDesktopSecret,
    secure,
    establish,
    navigateLocalClients: (userId, path) => getCollabSocket()?.notifyDesktopNavigate(userId, path) ?? 0,
  });
  const github = attachGithubAuth(app, {
    store,
    config: core.githubConfig,
    secure,
    establish,
    registrationAllowed: core.registrationAllowed,
    session: (req) => ({ user: sessionUser(req), key: cookie(req) ? hash(cookie(req)!) : undefined }),
  });
  attachPeerAuth(app, {
    store,
    publicUrl,
    secure,
    establish,
    registrationAllowed: core.registrationAllowed,
    session: (req) => ({ user: sessionUser(req), key: cookie(req) ? hash(cookie(req)!) : undefined }),
  });
  remoteMounts.attach(app);

  const { clearLoginThrottle } = attachAuthRoutes(app, {
    store, actor, sessionUser, cookie, establish, embed, desktopAuth, desktopUpdate,
    githubEnabled: github.enabled,
    isRegistrationOpen: core.isRegistrationOpen,
    packageMeta, appVersion,
    resolveBuildId: core.resolveBuildId,
    startedAt: core.startedAt,
    publicUrl, secure,
    getListenPort: core.getListenPort,
    shareOriginForRequest: core.shareOriginForRequest,
  });
  attachChangelogRoute(app, {
    getCurrentVersion: () => appVersion,
    getExtraReleases: desktopUpdate.enabled ? () => desktopUpdate.getStagedChangelog() : undefined,
  });
  attachAdminRoutes(app, {
    store, admin, adminRead, tracker, passwordHash,
    onPasswordReset: (userHandle) => clearLoginThrottle(userHandle),
    isRegistrationOpen: core.isRegistrationOpen,
    setRegistrationOpen: core.setRegistrationOpen,
    isWebhookPrivateNetAllowed: core.isWebhookPrivateNetAllowed,
    setWebhookPrivateNetAllowed: core.setWebhookPrivateNetAllowed,
    getOnlineStats: () => getCollabSocket()?.stats() ?? { connections: 0, onlineUsers: 0 },
    aboutMeta: { name: packageMeta.name, version: appVersion, repository: packageMeta.repository, contact: packageMeta.contact, startedAt: core.startedAt },
  });
  attachUpdateRoutes(app, { admin, tracker, appVersion, dataDir: core.dataDir, updateConfig: core.updateConfig, desktopUpdate, desktopStorage, backups, getServerPort });
  attachSpaceRoutes(app, { store, actor, presenceHub, remoteMounts });
  attachRecordRoutes(app, { store, actor, notifyJoinRequestsUpdated });
  attachTypstAssetRoutes(app, { dataDir: core.dataDir });
  const { handleExport } = attachFileRoutes(app, { store, actor });
  attachTokenRoutes(app, {
    store, actor, webhooks, runners, publicUrl,
    isTokenSseOnline: (tokenId) => webhooks.activeStreamCount(tokenId) > 0,
  });
  attachShareRoutes(app, {
    store, actor, sessionUser,
    registrationAllowed: core.registrationAllowed,
    githubEnabled: github.enabled,
    notifyJoinRequestsUpdated,
  });

  const { appConnections, publicApp } = attachAgentAndMcpRoutes(
    app, core, auth, runners, () => desktopAuth.ownerUserId(), getCollabSocket, handleExport, options,
  );
  return { githubEnabled: github.enabled, appConnections, publicApp };
}

function createRunnerHub(core: CoreServices, getCollabSocket: () => CollabSocket | undefined) {
  const { store, webhooks, publicUrl } = core;
  const isTokenSseOnline = (tokenId: string) => webhooks.activeStreamCount(tokenId) > 0;
  const runners = new AgentRunnerHub({
    store,
    defaultSiteUrl: publicUrl,
    notifyChat: (scope, event, ownerUserId) => getCollabSocket()?.notifyChat(scope, event, ownerUserId),
    notifyUser: (userId, event) => getCollabSocket()?.notifyUser(userId, event),
    postFallbackReply: ({ actor: runActor, pageId, body, replyToId }) => {
      postWorkspaceMessage(
        store, runActor, pageId, { body, replyToId },
        (scope, event) => getCollabSocket()?.notifyChat(scope, event, runActor.user.id),
        (evt) => { webhooks.enqueueChatMessageEvent(evt); runners.handleChatMessage(evt); },
        { isTokenSseOnline, runners },
      );
    },
  });
  return runners;
}

export async function startServer(options: StartServerOptions = {}) {
  const core = await createCoreServices(options);
  const { store, webhooks, tracker, embed, backups, presenceHub, publicUrl, secure, appVersion } = core;
  const app = express();
  const trustProxy = parseTrustProxy(options.trustProxy ?? process.env.TRUST_PROXY);
  if (trustProxy !== false) app.set("trust proxy", trustProxy);

  let collaborationSocket: CollabSocket | undefined;
  let httpServer: ReturnType<Express["listen"]> | undefined;
  const runners = createRunnerHub(core, () => collaborationSocket);

  let auth!: ReturnType<typeof createAuthHelpers>;
  const remoteMounts = createRemoteMounts({
    store,
    actor: (req) => auth.actor(req),
    sessionUser: (req) => auth.sessionUser(req),
    publicUrl,
    secure,
  });
  auth = createAuthHelpers({ store, tracker, embed, remoteMounts, runners, secure });

  attachSecurityMiddleware(app, { secure, publicUrl, embed, remoteMounts, appVersion });
  attachAgentOnboarding(app);
  attachCliDistribution(app, { dataDir: core.dataDir, appVersion, repository: packageMeta.repository, publicUrl, ...options.cliDistribution });

  const getServerPort = () => {
    const address = httpServer?.address();
    return typeof address === "object" && address ? address.port : 0;
  };
  const { githubEnabled, appConnections, publicApp } = attachCoreApiRoutes(
    app, core, auth, remoteMounts, runners, () => collaborationSocket, getServerPort, options,
  );
  const { vite } = await attachPublicSiteRoutes(app, {
    store, embed, sessionUser: auth.sessionUser, registrationAllowed: core.registrationAllowed,
    githubEnabled, shareOriginForRequest: core.shareOriginForRequest, getListenPort: core.getListenPort,
    serverDir: core.serverDir, publicDir: core.publicDir,
    dev: options.dev, serveStatic: options.serveStatic, htmlTemplate: options.htmlTemplate,
  });
  attachErrorHandler(app);

  const server = app.listen(options.port ?? Number(process.env.PORT ?? 3000), core.boundHost);
  httpServer = server;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 65_000;
  server.requestTimeout = 120_000;
  server.maxConnections = 512;
  collaborationSocket = attachCollaborationSocket(
    server, store, auth.resolveSocketCredentials, auth.resolveSocketActor,
    presenceHub, core.currentServerVersion, publicUrl,
    (req, sock, head) => runners.handleUpgrade(req, sock, head),
  );
  setImportUpdateListener((targetScope, userId) => collaborationSocket?.notifyImportUpdate(targetScope, userId));
  await new Promise<void>((resolveReady, rejectReady) => { server.once("listening", resolveReady); server.once("error", rejectReady); });
  reconcileUpdateOnBoot(core.updateConfig);

  const address = server.address();
  const listenPort = typeof address === "object" && address ? address.port : core.getListenPort();
  core.setListenPort(listenPort);
  const url = `http://${core.boundHost && core.boundHost !== "0.0.0.0" ? core.boundHost : "127.0.0.1"}:${listenPort}`;
  const defaultShare = resolveShareOrigin({ publicUrl, listenPort, lanAddresses: core.resolvedLanAddresses });
  webhooks.setDefaultSiteUrl(defaultShare.shareOrigin ?? url);
  runners.setDefaultSiteUrl(defaultShare.shareOrigin ?? url);
  webhooks.start();

  return {
    url, port: listenPort, shareOrigin: defaultShare.shareOrigin, lanOrigins: defaultShare.lanOrigins, webhooks, runners,
    async close() {
      runners.close(); webhooks.stop(); appConnections.stop(); publicApp.stop();
      setImportUpdateListener(undefined);
      store.maintenance.stop(); store.purge.stop(); backups.stop();
      collaborationSocket?.close();
      await vite?.close();
      await shutdownImports();
      server.closeAllConnections();
      await new Promise<void>((resolveClose, rejectClose) => server.close((error) => error ? rejectClose(error) : resolveClose()));
      store.db.close();
    },
  };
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
  if (process.env.HEINOTE_EXIT_ON_STDIN_EOF === "1") {
    process.stdin.resume();
    process.stdin.once("end", stop);
    process.stdin.once("close", stop);
  }
}
