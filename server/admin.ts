import { randomBytes } from "node:crypto";
import type { Express, Request, Response } from "express";
import { z } from "zod";
import { clientIpFromRequest } from "./rate-limit.ts";
import { fail, id, type Actor, type Row, type Store } from "./store.ts";
import { LIMIT_BYTES, TEAM_LIMIT } from "./quotas.ts";
import { fileUploadLimits } from "./files.ts";
import { LATEST_VERSION } from "./migrations/index.ts";

const text = (value: unknown) => (typeof value === "string" ? value : "");
const currentTime = () => new Date().toISOString();

const handleSchema = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_.-]{1,39}$/, "用户名需为 2–40 位小写字母、数字或 ._-，且以字母或数字开头。");
const displayNameSchema = z.string().trim().min(1, "显示名称不能为空。").max(100, "显示名称不能超过 100 字。");
const passwordSchema = z.string().min(10, "密码至少需要 10 位。").max(256);

const TEMP_PASSWORD_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

export function generateTempPassword(length = 16): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += TEMP_PASSWORD_ALPHABET[bytes[i]! % TEMP_PASSWORD_ALPHABET.length];
  }
  return out;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();
function dayFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    formatterCache.set(timezone, fmt);
  }
  return fmt;
}

export function formatDayInTimezone(input: string | Date | number, timezone: string): string | null {
  try {
    const date = input instanceof Date ? input : new Date(input);
    if (Number.isNaN(date.getTime())) return null;
    return dayFormatter(timezone).format(date);
  } catch {
    return null;
  }
}

function buildRecentDays(days: number, timezone: string, now = Date.now()): string[] {
  const list: string[] = [];
  const seen = new Set<string>();
  // Walk backwards by 24h steps from now; handle DST shifts cleanly via dedupe + backfill.
  for (let offset = days - 1; offset >= 0; offset--) {
    const day = formatDayInTimezone(now - offset * 86_400_000, timezone);
    if (day && !seen.has(day)) {
      seen.add(day);
      list.push(day);
    }
  }
  const today = formatDayInTimezone(now, timezone);
  if (today && !seen.has(today)) {
    list.push(today);
  }
  return list.slice(-days);
}

export function clientIp(req: Request): string {
  return clientIpFromRequest(req);
}

export function clientUserAgent(req: Request): string {
  const raw = req.headers["user-agent"];
  return typeof raw === "string" ? raw.trim().slice(0, 240) : "";
}

export type FileCategory = "image" | "video" | "audio" | "document" | "archive" | "other";

const FILE_CATEGORY_LABELS: Record<FileCategory, string> = {
  image: "图片",
  video: "视频",
  audio: "音频",
  document: "文档与文本",
  archive: "压缩包",
  other: "其他",
};

function classifyMime(mime: string, path: string): FileCategory {
  const lower = mime.toLowerCase();
  if (lower.startsWith("image/")) return "image";
  if (lower.startsWith("video/")) return "video";
  if (lower.startsWith("audio/")) return "audio";
  if (
    lower === "application/pdf"
    || lower.startsWith("text/")
    || lower.includes("json")
    || lower.includes("xml")
    || lower.includes("word")
    || lower.includes("excel")
    || lower.includes("spreadsheet")
    || lower.includes("presentation")
    || lower.includes("powerpoint")
    || lower.includes("markdown")
    || /\.(md|txt|pdf|docx?|xlsx?|pptx?|csv|json|yaml|yml)$/i.test(path)
  ) {
    return "document";
  }
  if (
    lower.includes("zip")
    || lower.includes("tar")
    || lower.includes("gzip")
    || lower.includes("7z")
    || lower.includes("rar")
    || /\.(zip|tar|gz|tgz|7z|rar|bz2|xz)$/i.test(path)
  ) {
    return "archive";
  }
  return "other";
}

/**
 * Throttled telemetry writer for login events, last_active_at, daily DAU
 * (split between human web sessions and Agent API/MCP traffic), and admin audit logs.
 */
export class ActivityTracker {
  private readonly throttleMs: number;
  private readonly lastTouch = new Map<string, { at: number; day: string }>();

  constructor(private readonly store: Store, options: { throttleMs?: number } = {}) {
    this.throttleMs = Math.max(0, options.throttleMs ?? 5 * 60_000);
  }

  recordLogin(userId: string, method: "password" | "github" | "register" | "desktop" | "peer", req: Request): void {
    if (!this.store.db.isOpen) return;
    try {
      const nowIso = currentTime();
      const day = formatDayInTimezone(nowIso, this.store.quotas.timezone) ?? nowIso.slice(0, 10);
      this.store.db.prepare("UPDATE users SET last_login_at=?, last_active_at=? WHERE id=?").run(nowIso, nowIso, userId);
      this.store.db.prepare(
        "INSERT INTO login_events(id,user_id,method,ip,user_agent,created_at) VALUES(?,?,?,?,?,?)",
      ).run(id(), userId, method, clientIp(req), clientUserAgent(req), nowIso);
      this.store.db.prepare(
        `INSERT INTO user_daily_activity(user_id,day,web_hits,agent_hits,last_at) VALUES(?,?,1,0,?)
         ON CONFLICT(user_id,day) DO UPDATE SET web_hits=web_hits+1, last_at=excluded.last_at`,
      ).run(userId, day, nowIso);
      this.lastTouch.set(`${userId}:web`, { at: Date.now(), day });
    } catch {
      /* Telemetry must never break auth flows. */
    }
  }

  touch(userId: string, kind: "web" | "agent", sessionHash?: string): void {
    if (!this.store.db.isOpen || this.store.inTransaction) return;
    try {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const day = formatDayInTimezone(nowMs, this.store.quotas.timezone) ?? nowIso.slice(0, 10);
      const key = `${userId}:${kind}`;
      const prev = this.lastTouch.get(key);
      if (prev && prev.day === day && nowMs - prev.at < this.throttleMs) {
        return;
      }
      this.lastTouch.set(key, { at: nowMs, day });
      if (this.lastTouch.size > 20_000) {
        for (const [k, v] of this.lastTouch) {
          if (nowMs - v.at > Math.max(this.throttleMs, 3600_000)) this.lastTouch.delete(k);
        }
      }
      this.store.db.prepare("UPDATE users SET last_active_at=? WHERE id=?").run(nowIso, userId);
      if (sessionHash) {
        this.store.db.prepare("UPDATE sessions SET last_seen_at=? WHERE hash=?").run(nowIso, sessionHash);
      }
      if (kind === "web") {
        this.store.db.prepare(
          `INSERT INTO user_daily_activity(user_id,day,web_hits,agent_hits,last_at) VALUES(?,?,1,0,?)
           ON CONFLICT(user_id,day) DO UPDATE SET web_hits=web_hits+1, last_at=excluded.last_at`,
        ).run(userId, day, nowIso);
      } else {
        this.store.db.prepare(
          `INSERT INTO user_daily_activity(user_id,day,web_hits,agent_hits,last_at) VALUES(?,?,0,1,?)
           ON CONFLICT(user_id,day) DO UPDATE SET agent_hits=agent_hits+1, last_at=excluded.last_at`,
        ).run(userId, day, nowIso);
      }
    } catch {
      /* Telemetry must never break regular requests. */
    }
  }

  audit(
    actor: Actor,
    action: string,
    targetType: "user" | "team" | "site" | "quota" | "backup",
    targetId: string,
    targetLabel: string,
    detail = "",
  ): void {
    if (!this.store.db.isOpen) return;
    try {
      this.store.db.prepare(
        "INSERT INTO admin_audit_logs(id,actor_id,actor_handle,action,target_type,target_id,target_label,detail,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
      ).run(id(), actor.user.id, actor.user.handle, action, targetType, targetId, targetLabel, detail, currentTime());
    } catch {
      /* Audit insert errors should not leave committed operations dangling. */
    }
  }
}

export interface AdminRoutesOptions {
  store: Store;
  admin: (req: Request) => Actor;
  adminRead?: (req: Request) => Actor;
  tracker: ActivityTracker;
  passwordHash: (password: string) => Promise<string>;
  onPasswordReset?: (handle: string) => void;
  isRegistrationOpen: () => boolean;
  setRegistrationOpen: (open: boolean) => void;
  isWebhookPrivateNetAllowed?: () => boolean;
  setWebhookPrivateNetAllowed?: (allow: boolean) => void;
  getOnlineStats: () => { connections: number; onlineUsers: number };
  aboutMeta: { name: string; version: string; repository: string; contact?: string; startedAt: Date };
}

interface PageMetaRow {
  scope: string;
  kind: string;
  archived: number;
  shelved: number;
  purging: number;
  completedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

function loadPageMetas(store: Store): PageMetaRow[] {
  return store.all(
    `SELECT scope,
            COALESCE(json_extract(value,'$.kind'), 'document') AS kind,
            COALESCE(json_extract(value,'$.archived'), 0) AS archived,
            COALESCE(json_extract(value,'$.shelved'), 0) AS shelved,
            COALESCE(json_extract(value,'$.purging'), 0) AS purging,
            json_extract(value,'$.completed_at') AS completed_at,
            json_extract(value,'$.created_at') AS created_at,
            json_extract(value,'$.updated_at') AS updated_at
     FROM records
     WHERE collection='pages'`,
  ).map((row) => ({
    scope: String(row.scope),
    kind: String(row.kind ?? "document"),
    archived: Number(row.archived ?? 0) ? 1 : 0,
    shelved: Number(row.shelved ?? 0) ? 1 : 0,
    purging: Number(row.purging ?? 0) ? 1 : 0,
    completedAt: row.completed_at == null ? null : String(row.completed_at),
    createdAt: row.created_at == null ? null : String(row.created_at),
    updatedAt: row.updated_at == null ? null : String(row.updated_at),
  }));
}

export function attachAdminRoutes(app: Express, options: AdminRoutesOptions): void {
  const {
    store,
    admin,
    tracker,
    passwordHash,
    onPasswordReset,
    isRegistrationOpen,
    setRegistrationOpen,
    isWebhookPrivateNetAllowed = () => false,
    setWebhookPrivateNetAllowed = () => {},
    getOnlineStats,
    aboutMeta,
  } = options;
  const adminRead = options.adminRead ?? admin;

  const hasTable = (name: string) =>
    Boolean(store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name));

  const githubLoginsByUser = (): Map<string, string> => {
    const map = new Map<string, string>();
    if (!hasTable("oauth_identities")) return map;
    for (const row of store.all("SELECT user_id, login FROM oauth_identities WHERE provider='github'")) {
      map.set(String(row.user_id), String(row.login));
    }
    return map;
  };

  const sessionCountsByUser = (): Map<string, number> => {
    const map = new Map<string, number>();
    const now = Date.now();
    for (const row of store.all("SELECT user_id, count(*) AS n FROM sessions WHERE expires>? AND token_id IS NULL GROUP BY user_id", now)) {
      map.set(String(row.user_id), Number(row.n ?? 0));
    }
    return map;
  };

  const tokenCountsByUser = (): Map<string, number> => {
    const map = new Map<string, number>();
    for (const row of store.all("SELECT user_id, count(*) AS n FROM tokens GROUP BY user_id")) {
      map.set(String(row.user_id), Number(row.n ?? 0));
    }
    return map;
  };

  const scopeOwnerMap = (): {
    scopeToUser: Map<string, string>;
    kbIds: Set<string>;
    kbNames: Map<string, string>;
    userLabels: Map<string, string>;
  } => {
    const scopeToUser = new Map<string, string>();
    const userLabels = new Map<string, string>();
    for (const row of store.all("SELECT id, handle, display_name FROM users")) {
      const uid = String(row.id);
      scopeToUser.set(`user:${uid}`, uid);
      scopeToUser.set(`avatar:${uid}`, uid);
      const display = String(row.display_name || row.handle);
      userLabels.set(uid, `${display} (@${String(row.handle)})`);
    }
    const kbIds = new Set<string>();
    const kbNames = new Map<string, string>();
    for (const row of store.all("SELECT s.id, s.name, s.owner_id, k.space_id AS kb_id FROM spaces s LEFT JOIN knowledge_bases k ON k.space_id=s.id")) {
      const sid = String(row.id);
      if (row.kb_id != null) {
        kbIds.add(sid);
        kbNames.set(sid, String(row.name));
      } else {
        scopeToUser.set(sid, String(row.owner_id));
      }
    }
    return { scopeToUser, kbIds, kbNames, userLabels };
  };

  const buildUserStats = () => {
    const { scopeToUser } = scopeOwnerMap();
    const pages = new Map<string, number>();
    const memos = new Map<string, number>();
    const todos = new Map<string, number>();
    const files = new Map<string, number>();
    for (const row of loadPageMetas(store)) {
      if (row.archived || row.purging) continue;
      const uid = scopeToUser.get(row.scope);
      if (!uid) continue;
      if (row.kind === "memo") memos.set(uid, (memos.get(uid) ?? 0) + 1);
      else if (row.kind === "todo") todos.set(uid, (todos.get(uid) ?? 0) + 1);
      else pages.set(uid, (pages.get(uid) ?? 0) + 1);
    }
    for (const row of store.all("SELECT scope, count(*) AS n FROM files GROUP BY scope")) {
      const scope = String(row.scope);
      if (scope.startsWith("avatar:")) continue;
      const uid = scopeToUser.get(scope);
      if (!uid) continue;
      files.set(uid, (files.get(uid) ?? 0) + Number(row.n ?? 0));
    }
    return { pages, memos, todos, files };
  };

  const buildTeamStats = () => {
    const pages = new Map<string, number>();
    const files = new Map<string, number>();
    const lastActivity = new Map<string, string>();
    const kbSet = new Set(store.all("SELECT space_id FROM knowledge_bases").map((r) => String(r.space_id)));
    for (const row of loadPageMetas(store)) {
      if (!kbSet.has(row.scope)) continue;
      if (!row.archived && !row.purging) {
        pages.set(row.scope, (pages.get(row.scope) ?? 0) + 1);
      }
      const ts = row.updatedAt ?? row.createdAt;
      if (ts && (!lastActivity.get(row.scope) || ts > lastActivity.get(row.scope)!)) {
        lastActivity.set(row.scope, ts);
      }
    }
    for (const row of store.all("SELECT scope, count(*) AS n FROM files GROUP BY scope")) {
      const scope = String(row.scope);
      if (kbSet.has(scope)) files.set(scope, Number(row.n ?? 0));
    }
    return { pages, files, lastActivity };
  };

  const formatAdminUser = (
    row: Row,
    maps?: {
      github: Map<string, string>;
      sessions: Map<string, number>;
      tokens: Map<string, number>;
      stats: ReturnType<typeof buildUserStats>;
    },
  ) => {
    const user = store.user(row);
    const uid = user.id;
    const storage = store.quotas.quota(`user:${uid}`);
    const teams = store.quotas.teamCount(uid);
    const teamLimit = store.quotas.teamLimitOf(uid);
    const githubLogin = maps
      ? (maps.github.get(uid) ?? null)
      : (hasTable("oauth_identities")
        ? ((store.one("SELECT login FROM oauth_identities WHERE provider='github' AND user_id=?", uid)?.login as string | undefined) ?? null)
        : null);
    const activeSessions = maps
      ? (maps.sessions.get(uid) ?? 0)
      : Number(store.one("SELECT count(*) AS n FROM sessions WHERE user_id=? AND expires>? AND token_id IS NULL", uid, Date.now())?.n ?? 0);
    const tokenCount = maps
      ? (maps.tokens.get(uid) ?? 0)
      : Number(store.one("SELECT count(*) AS n FROM tokens WHERE user_id=?", uid)?.n ?? 0);
    const stats = maps?.stats;
    return {
      ...user,
      disabled: Boolean(Number(row.disabled ?? 0)),
      disabledAt: row.disabled_at == null ? null : String(row.disabled_at),
      lastLoginAt: row.last_login_at == null ? null : String(row.last_login_at),
      lastActiveAt: row.last_active_at == null ? null : String(row.last_active_at),
      hasPassword: Boolean(row.password),
      hasGithub: githubLogin !== null,
      githubLogin,
      activeSessions,
      tokenCount,
      pageCount: stats ? (stats.pages.get(uid) ?? 0) : 0,
      memoCount: stats ? (stats.memos.get(uid) ?? 0) : 0,
      todoCount: stats ? (stats.todos.get(uid) ?? 0) : 0,
      fileCount: stats ? (stats.files.get(uid) ?? 0) : 0,
      storageBytes: storage.used,
      storageLimit: storage.limit,
      storageSource: storage.source,
      storageOver: storage.over,
      teamCount: teams,
      teamLimit: teamLimit.limit,
      teamLimitSource: teamLimit.source,
    };
  };

  const formatAdminTeam = (
    row: Row,
    teamStats?: ReturnType<typeof buildTeamStats>,
  ) => {
    const spaceId = String(row.id);
    const meta = store.knowledgeBases.get(spaceId)!;
    const storage = store.quotas.quota(`kb:${spaceId}`);
    const members = Number(store.one("SELECT count(*) AS n FROM members WHERE space_id=?", spaceId)?.n ?? 0);
    const ownerRow = store.one("SELECT handle, display_name FROM users WHERE id=?", String(row.owner_id));
    return {
      spaceId,
      name: String(row.name),
      description: meta.description,
      ownerId: String(row.owner_id),
      ownerHandle: ownerRow ? String(ownerRow.handle) : "",
      ownerName: ownerRow ? String(ownerRow.display_name) : "",
      memberCount: members,
      archived: meta.archived,
      createdAt: meta.createdAt,
      pageCount: teamStats ? (teamStats.pages.get(spaceId) ?? 0) : 0,
      fileCount: teamStats ? (teamStats.files.get(spaceId) ?? 0) : 0,
      lastActivityAt: teamStats ? (teamStats.lastActivity.get(spaceId) ?? null) : null,
      storageBytes: storage.used,
      storageLimit: storage.limit,
      storageSource: storage.source,
      storageOver: storage.over,
    };
  };

  /* ── 1. Overview ─────────────────────────────────────────────────────── */
  const sendOverview = (_req: Request, res: Response) => {
    const tz = store.quotas.timezone;
    const today = store.quotas.today();
    const userRows = store.all("SELECT id, created_at, disabled FROM users");
    const users = userRows.length;
    const disabledUsers = userRows.filter((row) => Number(row.disabled ?? 0) !== 0).length;
    const newToday = userRows.filter((row) => row.created_at != null && formatDayInTimezone(String(row.created_at), tz) === today).length;

    const active = Number(store.one("SELECT count(*) AS n FROM knowledge_bases WHERE archived=0")?.n ?? 0);
    const archived = Number(store.one("SELECT count(*) AS n FROM knowledge_bases WHERE archived=1")?.n ?? 0);
    const rows = store.quotas.usageRows();
    const personal = rows.filter((row) => row.kind === "user").reduce((sum, row) => sum + row.used, 0);
    const teams = rows.filter((row) => row.kind === "kb").reduce((sum, row) => sum + row.used, 0);
    const disk = store.quotas.diskUsage();
    const over = rows.filter((row) => row.over > 0).map((row) => ({ ...row, label: store.quotas.describe(`${row.kind}:${row.id}`) }));

    // Active users (DAU / WAU / MAU) from user_daily_activity
    const days7 = buildRecentDays(7, tz);
    const days30 = buildRecentDays(30, tz);
    const day7Start = days7[0] ?? today;
    const day30Start = days30[0] ?? today;
    const dau = Number(store.one("SELECT count(DISTINCT user_id) AS n FROM user_daily_activity WHERE day=?", today)?.n ?? 0);
    const wau = Number(store.one("SELECT count(DISTINCT user_id) AS n FROM user_daily_activity WHERE day>=?", day7Start)?.n ?? 0);
    const mau = Number(store.one("SELECT count(DISTINCT user_id) AS n FROM user_daily_activity WHERE day>=?", day30Start)?.n ?? 0);
    const online = getOnlineStats();

    // Content snapshot
    const pageMetas = loadPageMetas(store);
    let docCount = 0;
    let dbCount = 0;
    let appCount = 0;
    let memoCount = 0;
    let todoCount = 0;
    for (const p of pageMetas) {
      if (p.archived || p.purging) continue;
      if (p.kind === "database") dbCount++;
      else if (p.kind === "app") appCount++;
      else if (p.kind === "memo") memoCount++;
      else if (p.kind === "todo") todoCount++;
      else docCount++;
    }
    const shareCount = Number(store.one("SELECT count(*) AS n FROM shares")?.n ?? 0);
    const chatCount = hasTable("page_messages")
      ? Number(store.one("SELECT count(*) AS n FROM page_messages")?.n ?? 0)
      : 0;

    // Agent & Webhook snapshot
    const cutoff7dIso = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const tokenTotal = Number(store.one("SELECT count(*) AS n FROM tokens")?.n ?? 0);
    const tokenActive7d = Number(store.one("SELECT count(*) AS n FROM tokens WHERE last_used_at IS NOT NULL AND last_used_at>=?", cutoff7dIso)?.n ?? 0);
    const mcpGrants = hasTable("oauth_grants")
      ? Number(store.one("SELECT count(*) AS n FROM oauth_grants")?.n ?? 0)
      : 0;
    const webhooksEnabled = Number(store.one("SELECT count(*) AS n FROM tokens WHERE webhook_enabled=1")?.n ?? 0);
    const webhooksPaused = Number(store.one("SELECT count(*) AS n FROM tokens WHERE webhook_paused_reason IS NOT NULL AND webhook_paused_reason != ''")?.n ?? 0);

    const nowMs = Date.now();
    const pendingAgentAuth = Number(store.one("SELECT count(*) AS n FROM agent_auth_requests WHERE status='pending' AND expires>?", nowMs)?.n ?? 0);
    const pendingShareJoin = hasTable("share_join_requests")
      ? Number(store.one("SELECT count(*) AS n FROM share_join_requests WHERE status='pending' AND expires>?", nowMs)?.n ?? 0)
      : 0;

    res.json({
      timezone: tz,
      users,
      newToday,
      teams: { active, archived },
      quotaBytes: { personal, teams, total: personal + teams },
      disk,
      over,
      activeUsers: { dau, wau, mau, onlineNow: online.onlineUsers, connections: online.connections, disabled: disabledUsers },
      content: { pages: docCount, databases: dbCount, apps: appCount, memos: memoCount, todos: todoCount, shares: shareCount, chatMessages: chatCount },
      agents: { tokens: tokenTotal, active7d: tokenActive7d, mcpGrants, webhooksEnabled, webhooksPaused },
      registrationOpen: isRegistrationOpen(),
      pendingApprovals: { agentAuth: pendingAgentAuth, shareJoin: pendingShareJoin },
    });
  };
  app.get("/api/admin/overview", (req, res) => { admin(req); sendOverview(req, res); });
  app.get("/api/v1/admin/overview", (req, res) => { adminRead(req); sendOverview(req, res); });

  /* ── 2. Users list, detail & governance ──────────────────────────────── */
  const sendUsersList = (_req: Request, res: Response) => {
    const maps = {
      github: githubLoginsByUser(),
      sessions: sessionCountsByUser(),
      tokens: tokenCountsByUser(),
      stats: buildUserStats(),
    };
    res.json(store.all("SELECT * FROM users ORDER BY handle").map((row) => formatAdminUser(row, maps)));
  };
  app.get("/api/admin/users", (req, res) => { admin(req); sendUsersList(req, res); });
  app.get("/api/v1/admin/users", (req, res) => { adminRead(req); sendUsersList(req, res); });

  const sendUserDetail = (req: Request, res: Response) => {
    const userId = text(req.params.id);
    const row = store.one("SELECT * FROM users WHERE id=?", userId);
    if (!row) fail(404, "用户不存在。", "not_found");
    const stats = buildUserStats();
    const base = formatAdminUser(row, {
      github: githubLoginsByUser(),
      sessions: sessionCountsByUser(),
      tokens: tokenCountsByUser(),
      stats,
    });

    const ownedShareScopes = store.all(
      "SELECT s.id FROM spaces s LEFT JOIN knowledge_bases k ON k.space_id=s.id WHERE s.owner_id=? AND k.space_id IS NULL",
      userId,
    ).map((r) => String(r.id));
    const userScopes = new Set([`user:${userId}`, ...ownedShareScopes]);

    const assets = {
      documents: 0,
      databases: 0,
      apps: 0,
      memos: 0,
      todosActive: 0,
      todosCompleted: 0,
      trashed: 0,
      shares: Number(store.one("SELECT count(*) AS n FROM shares WHERE user_id=?", userId)?.n ?? 0),
      files: 0,
      fileBytes: 0,
    };
    for (const p of loadPageMetas(store)) {
      if (!userScopes.has(p.scope) || p.purging) continue;
      if (p.archived) { assets.trashed++; continue; }
      if (p.kind === "database") assets.databases++;
      else if (p.kind === "app") assets.apps++;
      else if (p.kind === "memo") assets.memos++;
      else if (p.kind === "todo") {
        if (p.completedAt) assets.todosCompleted++;
        else assets.todosActive++;
      } else assets.documents++;
    }
    const scopeList = [...userScopes];
    const marks = scopeList.map(() => "?").join(",");
    const fileAgg = store.one(
      `SELECT count(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM files WHERE scope IN (${marks})`,
      ...scopeList,
    );
    assets.files = Number(fileAgg?.n ?? 0);
    assets.fileBytes = Number(fileAgg?.bytes ?? 0);

    const teams = store.all(
      `SELECT s.id AS space_id, s.name, m.role, k.archived, k.created_at
       FROM members m
       JOIN spaces s ON s.id = m.space_id
       JOIN knowledge_bases k ON k.space_id = s.id
       WHERE m.user_id = ?
       ORDER BY s.name`,
      userId,
    ).map((t) => ({
      spaceId: String(t.space_id),
      name: String(t.name),
      role: String(t.role),
      archived: Number(t.archived) !== 0,
      createdAt: String(t.created_at),
    }));

    const nowMs = Date.now();
    const sessions = store.all(
      `SELECT created_at, last_seen_at, expires, user_agent
       FROM sessions
       WHERE user_id=? AND expires>? AND token_id IS NULL
       ORDER BY COALESCE(last_seen_at, created_at) DESC, expires DESC
       LIMIT 20`,
      userId,
      nowMs,
    ).map((s) => ({
      createdAt: s.created_at == null ? null : String(s.created_at),
      lastSeenAt: s.last_seen_at == null ? null : String(s.last_seen_at),
      expiresAt: new Date(Number(s.expires)).toISOString(),
      userAgent: s.user_agent == null ? "" : String(s.user_agent),
    }));

    const mcpTokenIds = new Set(
      hasTable("oauth_grants")
        ? store.all("SELECT token_id FROM oauth_grants").map((r) => String(r.token_id))
        : [],
    );
    const tokens = store.all(
      `SELECT id, name, display_name, access, created_at, last_used_at, webhook_enabled, webhook_paused_reason, webhook_last_status
       FROM tokens
       WHERE user_id=?
       ORDER BY COALESCE(last_used_at, created_at) DESC`,
      userId,
    ).map((t) => {
      const tid = String(t.id);
      return {
        id: tid,
        name: String(t.name),
        displayName: t.display_name == null ? String(t.name) : String(t.display_name),
        access: String(t.access) as "read" | "write",
        createdAt: String(t.created_at),
        lastUsedAt: t.last_used_at == null ? null : String(t.last_used_at),
        isMcp: mcpTokenIds.has(tid),
        webhookEnabled: Number(t.webhook_enabled ?? 0) !== 0,
        webhookPausedReason: t.webhook_paused_reason == null ? null : String(t.webhook_paused_reason),
        webhookLastStatus: t.webhook_last_status == null ? null : Number(t.webhook_last_status),
      };
    });

    const recentLogins = store.all(
      `SELECT id, method, ip, user_agent, created_at
       FROM login_events
       WHERE user_id=?
       ORDER BY created_at DESC
       LIMIT 10`,
      userId,
    ).map((e) => ({
      id: String(e.id),
      method: String(e.method),
      ip: String(e.ip ?? ""),
      userAgent: String(e.user_agent ?? ""),
      createdAt: String(e.created_at),
    }));

    res.json({ user: base, assets, teams, sessions, tokens, recentLogins });
  };
  app.get("/api/admin/users/:id", (req, res) => { admin(req); sendUserDetail(req, res); });
  app.get("/api/v1/admin/users/:id", (req, res) => { adminRead(req); sendUserDetail(req, res); });

  app.post("/api/admin/users", async (req, res, next) => {
    try {
      const who = admin(req);
      const input = z.object({
        handle: handleSchema,
        displayName: displayNameSchema,
        password: passwordSchema.optional(),
        siteRole: z.enum(["admin", "user"]).default("user"),
      }).parse(req.body);

      if (store.one("SELECT id FROM users WHERE handle=?", input.handle)) {
        fail(409, "此用户名已注册。", "conflict");
      }
      const rawPassword = input.password ?? generateTempPassword(16);
      const encoded = await passwordHash(rawPassword);
      const userId = id();
      store.transaction(() => {
        if (store.one("SELECT id FROM users WHERE handle=?", input.handle)) {
          fail(409, "此用户名已注册。", "conflict");
        }
        store.db.prepare(
          "INSERT INTO users(id,handle,display_name,password,site_role,created_at) VALUES(?,?,?,?,?,?)",
        ).run(userId, input.handle, input.displayName, encoded, input.siteRole, currentTime());
      });
      tracker.audit(who, "user.create", "user", userId, `@${input.handle}`, `角色=${input.siteRole}`);
      const row = store.one("SELECT * FROM users WHERE id=?", userId)!;
      res.status(201).json({
        user: formatAdminUser(row),
        tempPassword: input.password ? undefined : rawPassword,
      });
    } catch (error) {
      next(error);
    }
  });

  app.patch("/api/admin/users/:id", (req, res) => {
    const who = admin(req);
    const input = z.object({
      siteRole: z.enum(["admin", "user"]).optional(),
      disabled: z.boolean().optional(),
    }).refine((v) => v.siteRole !== undefined || v.disabled !== undefined, "请提供要修改的字段。").parse(req.body);

    const targetId = text(req.params.id);
    const targetRow = store.one("SELECT * FROM users WHERE id=?", targetId);
    if (!targetRow) fail(404, "用户不存在。", "not_found");

    let disabledChangedToTrue = false;
    const details: string[] = [];

    store.transaction(() => {
      const row = store.one("SELECT * FROM users WHERE id=?", targetId);
      if (!row) fail(404, "用户不存在。", "not_found");
      const currentRole = String(row.site_role) as "admin" | "user";
      const currentDisabled = Number(row.disabled ?? 0) !== 0;
      const nextRole = input.siteRole ?? currentRole;
      const nextDisabled = input.disabled ?? currentDisabled;

      if (nextDisabled && targetId === who.user.id) {
        fail(409, "不能停用当前正在操作的管理员账号。", "conflict");
      }

      const wasActiveAdmin = currentRole === "admin" && !currentDisabled;
      const willBeActiveAdmin = nextRole === "admin" && !nextDisabled;
      if (wasActiveAdmin && !willBeActiveAdmin) {
        const activeAdmins = Number(
          store.one("SELECT count(*) AS count FROM users WHERE site_role='admin' AND COALESCE(disabled,0)=0")?.count ?? 0,
        );
        if (activeAdmins <= 1) {
          fail(409, "至少保留一位活跃站点管理员。", "conflict");
        }
      }

      if (input.siteRole !== undefined && input.siteRole !== currentRole) {
        store.db.prepare("UPDATE users SET site_role=? WHERE id=?").run(input.siteRole, targetId);
        details.push(`角色 ${currentRole} → ${input.siteRole}`);
      }
      if (input.disabled !== undefined && input.disabled !== currentDisabled) {
        const disabledAt = input.disabled ? currentTime() : null;
        store.db.prepare("UPDATE users SET disabled=?, disabled_at=? WHERE id=?").run(input.disabled ? 1 : 0, disabledAt, targetId);
        if (input.disabled) {
          store.db.prepare("DELETE FROM sessions WHERE user_id=?").run(targetId);
          disabledChangedToTrue = true;
          details.push("账号已停用并清除会话");
        } else {
          details.push("账号已恢复");
        }
      }
    });

    if (disabledChangedToTrue) {
      store.collaboration.notifyPermissionChange({ userId: targetId });
    }
    if (details.length) {
      const action = input.disabled !== undefined ? (input.disabled ? "user.disable" : "user.enable") : "user.role";
      tracker.audit(who, action, "user", targetId, `@${String(targetRow.handle)}`, details.join("；"));
    }
    res.json(formatAdminUser(store.one("SELECT * FROM users WHERE id=?", targetId)!));
  });

  app.post("/api/admin/users/:id/revoke-sessions", (req, res) => {
    const who = admin(req);
    const targetId = text(req.params.id);
    const targetRow = store.one("SELECT * FROM users WHERE id=?", targetId);
    if (!targetRow) fail(404, "用户不存在。", "not_found");
    const removed = store.transaction(() => {
      const count = Number(store.one("SELECT count(*) AS n FROM sessions WHERE user_id=?", targetId)?.n ?? 0);
      store.db.prepare("DELETE FROM sessions WHERE user_id=?").run(targetId);
      return count;
    });
    store.collaboration.notifyPermissionChange({ userId: targetId });
    tracker.audit(who, "user.revoke_sessions", "user", targetId, `@${String(targetRow.handle)}`, `吊销 ${removed} 个会话`);
    res.json({ ok: true, revokedCount: removed });
  });

  app.post("/api/admin/users/:id/reset-password", async (req, res, next) => {
    try {
      const who = admin(req);
      const targetId = text(req.params.id);
      const targetRow = store.one("SELECT * FROM users WHERE id=?", targetId);
      if (!targetRow) fail(404, "用户不存在。", "not_found");
      const input = z.object({ password: passwordSchema.optional() }).parse(req.body ?? {});
      const rawPassword = input.password ?? generateTempPassword(16);
      const encoded = await passwordHash(rawPassword);
      const revoked = store.transaction(() => {
        store.db.prepare("UPDATE users SET password=? WHERE id=?").run(encoded, targetId);
        if (targetId !== who.user.id) {
          const count = Number(store.one("SELECT count(*) AS n FROM sessions WHERE user_id=?", targetId)?.n ?? 0);
          store.db.prepare("DELETE FROM sessions WHERE user_id=?").run(targetId);
          return count;
        }
        return 0;
      });
      if (targetId !== who.user.id) {
        store.collaboration.notifyPermissionChange({ userId: targetId });
      }
      onPasswordReset?.(String(targetRow.handle));
      tracker.audit(
        who,
        "user.reset_password",
        "user",
        targetId,
        `@${String(targetRow.handle)}`,
        revoked > 0 ? `已重置密码并吊销 ${revoked} 个旧会话` : "已重置密码",
      );
      res.json({ ok: true, tempPassword: input.password ? undefined : rawPassword, revokedSessions: revoked });
    } catch (error) {
      next(error);
    }
  });

  const limitInput = z.object({
    storageLimit: z.union([LIMIT_BYTES, z.null()]).optional(),
    teamCreationLimit: z.union([TEAM_LIMIT, z.null()]).optional(),
  }).refine((input) => input.storageLimit !== undefined || input.teamCreationLimit !== undefined, "请提供限额修改。");

  app.patch("/api/admin/users/:id/limits", (req, res) => {
    const who = admin(req);
    const input = limitInput.parse(req.body);
    const row = store.one("SELECT * FROM users WHERE id=?", text(req.params.id));
    if (!row) fail(404, "用户不存在。", "not_found");
    const expected = z.object({
      storageLimit: z.union([LIMIT_BYTES, z.null()]),
      teamCreationLimit: z.union([TEAM_LIMIT, z.null()]),
    }).parse(req.body.base ?? {});
    if (Number(row.storage_limit ?? -1) !== (expected.storageLimit ?? -1) || Number(row.team_creation_limit ?? -1) !== (expected.teamCreationLimit ?? -1)) {
      res.status(409).json({ error: "限额已被其他管理员修改。", code: "conflict", current: formatAdminUser(row) });
      return;
    }
    const storage = input.storageLimit === undefined ? (row.storage_limit == null ? null : Number(row.storage_limit)) : input.storageLimit;
    const teams = input.teamCreationLimit === undefined ? (row.team_creation_limit == null ? null : Number(row.team_creation_limit)) : input.teamCreationLimit;
    store.transaction(() => store.quotas.setUserLimits(String(row.id), storage, teams));
    tracker.audit(
      who,
      "user.limits",
      "user",
      String(row.id),
      `@${String(row.handle)}`,
      `存储=${storage == null ? "默认" : `${storage}B`}，建库=${teams == null ? "默认" : teams}`,
    );
    res.json(formatAdminUser(store.one("SELECT * FROM users WHERE id=?", String(row.id))!));
  });

  /* ── 3. Teams list, detail & governance ──────────────────────────────── */
  const sendTeamsList = (_req: Request, res: Response) => {
    const stats = buildTeamStats();
    res.json(
      store.all("SELECT s.* FROM spaces s JOIN knowledge_bases k ON k.space_id=s.id ORDER BY s.name")
        .map((row) => formatAdminTeam(row, stats)),
    );
  };
  app.get("/api/admin/teams", (req, res) => { admin(req); sendTeamsList(req, res); });
  app.get("/api/v1/admin/teams", (req, res) => { adminRead(req); sendTeamsList(req, res); });

  const sendTeamDetail = (req: Request, res: Response) => {
    const spaceId = text(req.params.id);
    const space = store.one("SELECT s.* FROM spaces s JOIN knowledge_bases k ON k.space_id=s.id WHERE s.id=?", spaceId);
    if (!space) fail(404, "知识库不存在。", "not_found");
    const stats = buildTeamStats();
    const team = formatAdminTeam(space, stats);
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
      chatMessages: hasTable("page_messages")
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

    res.json({ team, members, assets });
  };
  app.get("/api/admin/teams/:id", (req, res) => { admin(req); sendTeamDetail(req, res); });
  app.get("/api/v1/admin/teams/:id", (req, res) => { adminRead(req); sendTeamDetail(req, res); });

  app.patch("/api/admin/teams/:id", (req, res) => {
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
    const stats = buildTeamStats();
    res.json(formatAdminTeam(store.one("SELECT * FROM spaces WHERE id=?", spaceId)!, stats));
  });

  app.patch("/api/admin/teams/:id/limits", (req, res) => {
    const who = admin(req);
    const input = z.object({
      storageLimit: z.union([LIMIT_BYTES, z.null()]),
      base: z.object({ storageLimit: z.union([LIMIT_BYTES, z.null()]) }).optional(),
    }).parse(req.body);
    const row = store.one("SELECT s.* FROM spaces s JOIN knowledge_bases k ON k.space_id=s.id WHERE s.id=?", text(req.params.id));
    if (!row) fail(404, "知识库不存在。", "not_found");
    const current = store.one("SELECT storage_limit FROM knowledge_bases WHERE space_id=?", String(row.id))?.storage_limit;
    if (input.base && Number(current ?? -1) !== (input.base.storageLimit ?? -1)) {
      res.status(409).json({ error: "限额已被其他管理员修改。", code: "conflict", current: formatAdminTeam(row) });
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
    const stats = buildTeamStats();
    res.json(formatAdminTeam(store.one("SELECT * FROM spaces WHERE id=?", String(row.id))!, stats));
  });

  /* ── 4. Quota settings ───────────────────────────────────────────────── */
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

  app.put("/api/admin/quota-settings", (req, res) => {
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
  });

  /* ── 5. Analytics / Data Pivot ───────────────────────────────────────── */
  const sendAnalytics = (req: Request, res: Response) => {
    const rawDays = Number(req.query.days ?? 30);
    const days = rawDays === 7 || rawDays === 90 ? rawDays : 30;
    const tz = store.quotas.timezone;
    const dayList = buildRecentDays(days, tz);
    const dayIndex = new Map<string, number>();
    const series = dayList.map((day, idx) => {
      dayIndex.set(day, idx);
      return {
        day,
        dauWeb: 0,
        dauAgent: 0,
        dauTotal: 0,
        newUsers: 0,
        pagesCreated: 0,
        memosCreated: 0,
        todosCreated: 0,
        chatMessages: 0,
      };
    });
    const startDay = dayList[0] ?? store.quotas.today();

    // Daily active users split by human web vs Agent API/MCP
    for (const row of store.all(
      `SELECT day,
              COUNT(DISTINCT user_id) AS dau_total,
              COUNT(DISTINCT CASE WHEN web_hits > 0 THEN user_id END) AS dau_web,
              COUNT(DISTINCT CASE WHEN agent_hits > 0 THEN user_id END) AS dau_agent
       FROM user_daily_activity
       WHERE day >= ?
       GROUP BY day`,
      startDay,
    )) {
      const idx = dayIndex.get(String(row.day));
      if (idx === undefined) continue;
      series[idx]!.dauTotal = Number(row.dau_total ?? 0);
      series[idx]!.dauWeb = Number(row.dau_web ?? 0);
      series[idx]!.dauAgent = Number(row.dau_agent ?? 0);
    }

    // Users breakdown & registration trend
    const githubUsers = githubLoginsByUser();
    const userRows = store.all("SELECT id, site_role, password, created_at, disabled, last_active_at FROM users");
    const nowMs = Date.now();
    const cut7 = new Date(nowMs - 7 * 86_400_000).toISOString();
    const cut30 = new Date(nowMs - 30 * 86_400_000).toISOString();
    let active7d = 0;
    let active30d = 0;
    let dormant30d = 0;
    let disabled = 0;
    let admins = 0;
    let githubBound = 0;
    let passwordOnly = 0;
    for (const u of userRows) {
      const uid = String(u.id);
      const isDisabled = Number(u.disabled ?? 0) !== 0;
      if (isDisabled) disabled++;
      if (String(u.site_role) === "admin") admins++;
      const hasGh = githubUsers.has(uid);
      if (hasGh) githubBound++;
      else if (u.password) passwordOnly++;
      const lastAct = u.last_active_at == null ? null : String(u.last_active_at);
      if (lastAct && lastAct >= cut7) active7d++;
      if (lastAct && lastAct >= cut30) active30d++;
      else if (!isDisabled) dormant30d++;
      if (u.created_at != null) {
        const d = formatDayInTimezone(String(u.created_at), tz);
        const idx = d ? dayIndex.get(d) : undefined;
        if (idx !== undefined) series[idx]!.newUsers++;
      }
    }

    // Content breakdown & creation trend
    const pageMetas = loadPageMetas(store);
    const contentBreakdown = {
      documents: 0,
      databases: 0,
      apps: 0,
      memos: 0,
      todosActive: 0,
      todosCompleted: 0,
      shelved: 0,
      trashed: 0,
      shares: Number(store.one("SELECT count(*) AS n FROM shares")?.n ?? 0),
      chatMessages: 0,
    };
    for (const p of pageMetas) {
      if (p.purging) continue;
      if (p.archived) {
        contentBreakdown.trashed++;
        continue;
      }
      if (p.shelved) contentBreakdown.shelved++;
      if (p.kind === "database") contentBreakdown.databases++;
      else if (p.kind === "app") contentBreakdown.apps++;
      else if (p.kind === "memo") contentBreakdown.memos++;
      else if (p.kind === "todo") {
        if (p.completedAt) contentBreakdown.todosCompleted++;
        else contentBreakdown.todosActive++;
      } else {
        contentBreakdown.documents++;
      }
      if (p.createdAt) {
        const d = formatDayInTimezone(p.createdAt, tz);
        const idx = d ? dayIndex.get(d) : undefined;
        if (idx !== undefined) {
          if (p.kind === "memo") series[idx]!.memosCreated++;
          else if (p.kind === "todo") series[idx]!.todosCreated++;
          else series[idx]!.pagesCreated++;
        }
      }
    }

    if (hasTable("page_messages")) {
      contentBreakdown.chatMessages = Number(store.one("SELECT count(*) AS n FROM page_messages")?.n ?? 0);
      const windowStartIso = new Date(nowMs - (days + 1) * 86_400_000).toISOString();
      for (const m of store.all("SELECT created_at FROM page_messages WHERE created_at>=?", windowStartIso)) {
        const d = formatDayInTimezone(String(m.created_at), tz);
        const idx = d ? dayIndex.get(d) : undefined;
        if (idx !== undefined) series[idx]!.chatMessages++;
      }
    }

    // Storage breakdown: records vs versions, file MIME categories, top consumers & largest files
    let recordsBytes = 0;
    let versionsBytes = 0;
    for (const r of store.all("SELECT collection, COALESCE(SUM(length(CAST(value AS BLOB))),0) AS bytes FROM records GROUP BY collection")) {
      const col = String(r.collection);
      const b = Number(r.bytes ?? 0);
      if (col === "versions") versionsBytes += b;
      else recordsBytes += b;
    }

    const categoryAgg = new Map<FileCategory, { count: number; bytes: number }>();
    const allCats: FileCategory[] = ["image", "video", "audio", "document", "archive", "other"];
    for (const cat of allCats) categoryAgg.set(cat, { count: 0, bytes: 0 });

    let deduplicatedFileBytes = 0;
    for (const f of store.all("SELECT hash, MIN(type) AS type, MIN(path) AS path, MIN(size) AS size FROM files GROUP BY hash")) {
      const size = Number(f.size ?? 0);
      deduplicatedFileBytes += size;
      const cat = classifyMime(String(f.type ?? ""), String(f.path ?? ""));
      const bucket = categoryAgg.get(cat)!;
      bucket.count++;
      bucket.bytes += size;
    }
    const fileTypes = allCats
      .map((category) => ({
        category,
        label: FILE_CATEGORY_LABELS[category],
        count: categoryAgg.get(category)!.count,
        bytes: categoryAgg.get(category)!.bytes,
      }))
      .sort((a, b) => b.bytes - a.bytes);

    const quotaRows = store.quotas.usageRows();
    const { scopeToUser, kbIds, kbNames, userLabels } = scopeOwnerMap();
    const topUsers = quotaRows
      .filter((r) => r.kind === "user")
      .sort((a, b) => b.used - a.used)
      .slice(0, 10)
      .map((r) => ({
        id: r.id,
        label: userLabels.get(r.id) ?? store.quotas.describe(`user:${r.id}`),
        used: r.used,
        limit: r.limit,
        over: r.over,
      }));
    const topTeams = quotaRows
      .filter((r) => r.kind === "kb")
      .sort((a, b) => b.used - a.used)
      .slice(0, 10)
      .map((r) => ({
        id: r.id,
        label: kbNames.get(r.id) ?? store.quotas.describe(`kb:${r.id}`),
        used: r.used,
        limit: r.limit,
        over: r.over,
      }));

    const largestFiles = store.all(
      `SELECT scope, path, type, size, created_at
       FROM files
       WHERE scope NOT LIKE 'avatar:%'
       ORDER BY size DESC
       LIMIT 20`,
    ).map((f) => {
      const scope = String(f.scope);
      const isKb = kbIds.has(scope);
      const ownerId = isKb ? scope : (scopeToUser.get(scope) ?? scope);
      const ownerLabel = isKb
        ? (kbNames.get(scope) ?? scope)
        : (userLabels.get(ownerId) ?? scope);
      const rawPath = String(f.path ?? "");
      const fileName = rawPath.split("/").pop() || rawPath;
      return {
        scope,
        ownerKind: isKb ? ("kb" as const) : ("user" as const),
        ownerId,
        ownerLabel,
        fileName,
        category: classifyMime(String(f.type ?? ""), rawPath),
        type: String(f.type ?? "application/octet-stream"),
        size: Number(f.size ?? 0),
        createdAt: f.created_at == null ? null : String(f.created_at),
      };
    });

    const disk = store.quotas.diskUsage();

    // Agent, MCP & Webhook ecosystem
    const mcpTokenIds = new Set(
      hasTable("oauth_grants")
        ? store.all("SELECT token_id FROM oauth_grants").map((r) => String(r.token_id))
        : [],
    );
    const tokenRows = store.all(
      `SELECT t.id, t.user_id, t.name, t.display_name, t.access, t.last_used_at,
              t.webhook_enabled, t.webhook_paused_reason, t.webhook_fail_count, t.webhook_last_status,
              u.handle AS user_handle, u.display_name AS user_name
       FROM tokens t
       JOIN users u ON u.id = t.user_id
       ORDER BY COALESCE(t.last_used_at, t.created_at) DESC`,
    );
    let active7dTokens = 0;
    let webhooksEnabled = 0;
    let webhooksPaused = 0;
    for (const t of tokenRows) {
      if (t.last_used_at != null && String(t.last_used_at) >= cut7) active7dTokens++;
      if (Number(t.webhook_enabled ?? 0) !== 0) webhooksEnabled++;
      if (t.webhook_paused_reason != null && String(t.webhook_paused_reason) !== "") webhooksPaused++;
    }
    const mcpClients = hasTable("oauth_clients")
      ? Number(store.one("SELECT count(*) AS n FROM oauth_clients")?.n ?? 0)
      : 0;

    const deliveriesWindow = { total: 0, delivered: 0, failed: 0, pending: 0 };
    if (hasTable("webhook_deliveries")) {
      const winIso = new Date(nowMs - days * 86_400_000).toISOString();
      for (const row of store.all(
        "SELECT status, count(*) AS n FROM webhook_deliveries WHERE created_at>=? GROUP BY status",
        winIso,
      )) {
        const st = String(row.status);
        const n = Number(row.n ?? 0);
        deliveriesWindow.total += n;
        if (st === "delivered") deliveriesWindow.delivered += n;
        else if (st === "failed" || st === "cancelled") deliveriesWindow.failed += n;
        else deliveriesWindow.pending += n;
      }
    }

    const topTokens = tokenRows.slice(0, 10).map((t) => ({
      id: String(t.id),
      name: String(t.display_name || t.name),
      userId: String(t.user_id),
      userLabel: `${String(t.user_name || t.user_handle)} (@${String(t.user_handle)})`,
      access: String(t.access) as "read" | "write",
      isMcp: mcpTokenIds.has(String(t.id)),
      lastUsedAt: t.last_used_at == null ? null : String(t.last_used_at),
      webhookEnabled: Number(t.webhook_enabled ?? 0) !== 0,
      webhookPausedReason: t.webhook_paused_reason == null ? null : String(t.webhook_paused_reason),
      webhookFailCount: Number(t.webhook_fail_count ?? 0),
    }));

    res.json({
      days,
      timezone: tz,
      activitySeries: series,
      userBreakdown: {
        total: userRows.length,
        active7d,
        active30d,
        dormant30d,
        disabled,
        admins,
        githubBound,
        passwordOnly,
      },
      contentBreakdown,
      storageBreakdown: {
        recordsBytes,
        versionsBytes,
        filesBytes: deduplicatedFileBytes,
        databaseBytes: disk.databaseBytes,
        attachmentsBytes: disk.attachmentsBytes,
        freeBytes: disk.freeBytes,
        fileTypes,
        topUsers,
        topTeams,
        largestFiles,
      },
      agentEcosystem: {
        totalTokens: tokenRows.length,
        active7dTokens,
        mcpClients,
        mcpGrants: mcpTokenIds.size,
        webhooksEnabled,
        webhooksPaused,
        deliveriesWindow,
        topTokens,
      },
    });
  };
  app.get("/api/admin/analytics", (req, res) => { admin(req); sendAnalytics(req, res); });
  app.get("/api/v1/admin/analytics", (req, res) => { adminRead(req); sendAnalytics(req, res); });

  /* ── 6. Site settings & runtime status ───────────────────────────────── */
  const sendSettings = (_req: Request, res: Response) => {
    const online = getOnlineStats();
    const limits = fileUploadLimits();
    res.json({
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
    });
  };
  app.get("/api/admin/settings", (req, res) => { admin(req); sendSettings(req, res); });
  app.get("/api/v1/admin/settings", (req, res) => { adminRead(req); sendSettings(req, res); });

  app.patch("/api/admin/settings", (req, res) => {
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
    const online = getOnlineStats();
    const limits = fileUploadLimits();
    res.json({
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
    });
  });

  /* ── 7. Admin audit logs ─────────────────────────────────────────────── */
  const sendAuditLogs = (req: Request, res: Response) => {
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
  };
  app.get("/api/admin/audit-logs", (req, res) => { admin(req); sendAuditLogs(req, res); });
  app.get("/api/v1/admin/audit-logs", (req, res) => { adminRead(req); sendAuditLogs(req, res); });

  /* ── 8. About ────────────────────────────────────────────────────────── */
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
