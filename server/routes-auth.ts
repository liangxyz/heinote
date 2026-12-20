import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Express, Request, Response } from "express";
import { z } from "zod";
import type { attachDesktopAuth, LoginMethod } from "./desktop-auth.ts";
import type { createDesktopUpdateBridge } from "./desktop-update.ts";
import { clearEmbedCookie } from "./embed.ts";
import { fileUploadLimits } from "./files.ts";
import { BoundedRateLimiter, clientIpFromRequest } from "./rate-limit.ts";
import type { EmbedService, PackageMeta } from "./server-middleware.ts";
import { fail, hash, id, type Actor, type Store, type User } from "./store.ts";

const derive = promisify(scrypt);
const text = (value: unknown) => (typeof value === "string" ? value : "");
const currentTime = () => new Date().toISOString();
const parse = <T extends z.ZodType>(schema: T, input: unknown): z.infer<T> => schema.parse(input);

export const handleSchema = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_.-]{1,39}$/);
export const loginHandleSchema = z.string().transform((value) => value.trim().replace(/^@+/, "").toLowerCase()).pipe(handleSchema);
export const normalizeLoginHandle = (raw: unknown) => text(raw).trim().replace(/^@+/, "").toLowerCase();

export async function passwordHash(password: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${(await derive(password, salt, 64) as Buffer).toString("hex")}`;
}

export async function passwordMatches(password: string, encoded: string): Promise<boolean> {
  // GitHub-only accounts have no password credential.
  if (!encoded) return false;
  const [salt, expected] = encoded.split(":");
  const actual = await derive(password, salt, 64) as Buffer;
  return timingSafeEqual(actual, Buffer.from(expected, "hex"));
}

export interface AuthRoutesDeps {
  store: Store;
  actor: (req: Request) => Actor;
  sessionUser: (req: Request) => User | undefined;
  cookie: (req: Request) => string | undefined;
  establish: (req: Request, res: Response, userId: string, method?: LoginMethod) => void;
  embed: EmbedService;
  desktopAuth: ReturnType<typeof attachDesktopAuth>;
  desktopUpdate: ReturnType<typeof createDesktopUpdateBridge>;
  githubEnabled: boolean;
  isRegistrationOpen: () => boolean;
  packageMeta: PackageMeta;
  appVersion: string;
  resolveBuildId: () => string;
  startedAt: Date;
  publicUrl?: string;
  secure: boolean;
  getListenPort: () => number;
  shareOriginForRequest: (req: Request) => { shareOrigin: string | null; lanOrigins: string[] };
}

function createAuthLimiters() {
  const loginHandleLimiter = new BoundedRateLimiter({ windowMs: 10 * 60_000, max: 15 });
  const loginIpLimiter = new BoundedRateLimiter({ windowMs: 10 * 60_000, max: 60 });
  const registerLimitPer10Min = Math.max(1, Number(process.env.REGISTER_RATE_LIMIT_PER_10MIN ?? 15) || 15);
  const registerIpLimiter = new BoundedRateLimiter({ windowMs: 10 * 60_000, max: registerLimitPer10Min });
  const registerHourlyLimiter = new BoundedRateLimiter({ windowMs: 60 * 60_000, max: Math.max(registerLimitPer10Min * 2, 30) });
  const passwordChangeLimiter = new BoundedRateLimiter({ windowMs: 10 * 60_000, max: 10 });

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

  return {
    loginHandleLimiter,
    loginIpLimiter,
    passwordChangeLimiter,
    throttleLogin,
    clearLoginThrottle,
    throttleRegister,
  };
}

async function handleChangePassword(
  deps: AuthRoutesDeps,
  passwordChangeLimiter: BoundedRateLimiter,
  clearLoginThrottle: (userHandle: string) => void,
  req: Request,
  res: Response,
): Promise<void> {
  const { store, actor, cookie } = deps;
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
}

async function handleRegister(
  deps: AuthRoutesDeps,
  throttleRegister: (req: Request) => void,
  canRegister: (req?: Request) => boolean,
  req: Request,
  res: Response,
): Promise<void> {
  const { store, desktopAuth, establish } = deps;
  throttleRegister(req);
  const input = parse(z.object({ handle: handleSchema, displayName: z.string().trim().min(1).max(100), password: z.string().min(10).max(256) }), req.body);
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
  establish(req, res, userId, "register");
  res.status(201).json({ user: store.userById(userId) });
}

export function attachAuthRoutes(app: Express, deps: AuthRoutesDeps): { clearLoginThrottle: (handle: string) => void } {
  const {
    store, actor, sessionUser, cookie, establish, embed, desktopAuth, desktopUpdate,
    githubEnabled, isRegistrationOpen, packageMeta, appVersion, resolveBuildId,
    startedAt, publicUrl, secure, getListenPort, shareOriginForRequest,
  } = deps;

  const limiters = createAuthLimiters();
  const canRegister = (req?: Request) => {
    if (isRegistrationOpen()) return true;
    if (store.one("SELECT id FROM users LIMIT 1")) return false;
    return req ? desktopAuth.isFirstUserAllowed(req) : !desktopAuth.enabled;
  };

  app.get("/api/health", (_req, res) => { store.one("SELECT 1"); res.json({ status: "ok" }); });

  app.get("/api/version", async (req, res, next) => {
    try {
      res.set("Cache-Control", "no-store");
      let desktopStatus = null;
      if (desktopUpdate.enabled && !embed.resolve(req)) {
        const who = sessionUser(req);
        if (who?.siteRole === "admin") desktopStatus = await desktopUpdate.getStatus();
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

  app.get("/api/session", (req, res) => {
    const limits = fileUploadLimits();
    const shareNetwork = shareOriginForRequest(req);
    const embedded = embed.resolve(req);
    if (embedded) return res.json({ user: embedded.user, embed: true, registrationOpen: canRegister(req), githubEnabled: false, limits, ...shareNetwork });
    const user = sessionUser(req) ?? null;
    const hasPassword = user ? Boolean(store.one("SELECT password FROM users WHERE id=?", user.id)?.password) : undefined;
    const desktopSetup = !user && desktopAuth.hasSetupGrant(req);
    const exposedNetwork = !user && publicUrl ? { ...shareNetwork, lanOrigins: [] } : shareNetwork;
    res.json({
      user,
      ...(hasPassword !== undefined ? { hasPassword } : {}),
      ...(desktopSetup ? { desktopSetup: true } : {}),
      ...(desktopAuth.enabled ? { desktopMode: true, localOrigin: `http://127.0.0.1:${getListenPort()}` } : {}),
      registrationOpen: canRegister(req),
      githubEnabled,
      limits,
      ...exposedNetwork,
    });
  });

  app.patch("/api/account/profile", (req, res) => {
    const who = actor(req);
    const { displayName } = parse(z.object({ displayName: z.string().trim().min(1).max(100) }).strict(), req.body);
    store.db.prepare("UPDATE users SET display_name=? WHERE id=?").run(displayName, who.user.id);
    res.json({ user: store.userById(who.user.id) });
  });

  app.put("/api/account/password", async (req, res) => {
    await handleChangePassword(deps, limiters.passwordChangeLimiter, limiters.clearLoginThrottle, req, res);
  });

  app.post("/api/auth/register", async (req, res) => {
    await handleRegister(deps, limiters.throttleRegister, canRegister, req, res);
  });

  app.post("/api/auth/login", async (req, res) => {
    const { ip, handleKey } = limiters.throttleLogin(req);
    const input = parse(z.object({ handle: loginHandleSchema, password: z.string().min(1).max(256) }), req.body);
    const row = store.one("SELECT * FROM users WHERE handle=?", input.handle);
    if (!row || !await passwordMatches(input.password, String(row.password))) fail(401, "用户名或密码错误。");
    if (Number(row.disabled ?? 0) !== 0) fail(403, "此账号已被管理员停用，请联系站点管理员。", "account_disabled");
    limiters.loginHandleLimiter.delete(handleKey);
    limiters.loginIpLimiter.release(ip, 1);
    establish(req, res, String(row.id), "password");
    res.json({ user: store.user(row) });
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

  return { clearLoginThrottle: limiters.clearLoginThrottle };
}
