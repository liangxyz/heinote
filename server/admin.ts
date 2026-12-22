import { randomBytes } from "node:crypto";
import type { Express, Request } from "express";
import { clientIpFromRequest } from "./rate-limit.ts";
import { id, type Actor, type Row, type Store } from "./store.ts";
import { attachAdminAnalyticsRoutes, attachAdminOverviewRoutes } from "./admin-analytics.ts";
import { attachAdminSettingsRoutes } from "./admin-settings.ts";
import { attachAdminTeamsRoutes } from "./admin-teams.ts";
import { attachAdminUsersRoutes } from "./admin-users.ts";

const currentTime = () => new Date().toISOString();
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

export function buildRecentDays(days: number, timezone: string, now = Date.now()): string[] {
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

export const FILE_CATEGORY_LABELS: Record<FileCategory, string> = {
  image: "图片",
  video: "视频",
  audio: "音频",
  document: "文档与文本",
  archive: "压缩包",
  other: "其他",
};

export function classifyMime(mime: string, path: string): FileCategory {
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

export interface AdminContext {
  store: Store;
  admin: (req: Request) => Actor;
  adminRead: (req: Request) => Actor;
  tracker: ActivityTracker;
  passwordHash: (password: string) => Promise<string>;
  onPasswordReset?: (handle: string) => void;
  isRegistrationOpen: () => boolean;
  setRegistrationOpen: (open: boolean) => void;
  isWebhookPrivateNetAllowed: () => boolean;
  setWebhookPrivateNetAllowed: (allow: boolean) => void;
  getOnlineStats: () => { connections: number; onlineUsers: number };
  aboutMeta: { name: string; version: string; repository: string; contact?: string; startedAt: Date };
}

export interface PageMetaRow {
  scope: string;
  kind: string;
  archived: number;
  shelved: number;
  purging: number;
  completedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export function loadPageMetas(store: Store): PageMetaRow[] {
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

export function hasTable(store: Store, name: string): boolean {
  return Boolean(store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name));
}

export function githubLoginsByUser(store: Store): Map<string, string> {
  const map = new Map<string, string>();
  if (!hasTable(store, "oauth_identities")) return map;
  for (const row of store.all("SELECT user_id, login FROM oauth_identities WHERE provider='github'")) {
    map.set(String(row.user_id), String(row.login));
  }
  return map;
}

export function sessionCountsByUser(store: Store): Map<string, number> {
  const map = new Map<string, number>();
  const now = Date.now();
  for (const row of store.all("SELECT user_id, count(*) AS n FROM sessions WHERE expires>? AND token_id IS NULL GROUP BY user_id", now)) {
    map.set(String(row.user_id), Number(row.n ?? 0));
  }
  return map;
}

export function tokenCountsByUser(store: Store): Map<string, number> {
  const map = new Map<string, number>();
  for (const row of store.all("SELECT user_id, count(*) AS n FROM tokens GROUP BY user_id")) {
    map.set(String(row.user_id), Number(row.n ?? 0));
  }
  return map;
}

export function scopeOwnerMap(store: Store): {
  scopeToUser: Map<string, string>;
  kbIds: Set<string>;
  kbNames: Map<string, string>;
  userLabels: Map<string, string>;
} {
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
}

export function buildUserStats(store: Store) {
  const { scopeToUser } = scopeOwnerMap(store);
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
}

export function buildTeamStats(store: Store) {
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
}

export function formatAdminUser(
  store: Store,
  row: Row,
  maps?: {
    github: Map<string, string>;
    sessions: Map<string, number>;
    tokens: Map<string, number>;
    stats: ReturnType<typeof buildUserStats>;
  },
) {
  const user = store.user(row);
  const uid = user.id;
  const storage = store.quotas.quota(`user:${uid}`);
  const teams = store.quotas.teamCount(uid);
  const teamLimit = store.quotas.teamLimitOf(uid);
  const githubLogin = maps
    ? (maps.github.get(uid) ?? null)
    : (hasTable(store, "oauth_identities")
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
}

export function formatAdminTeam(
  store: Store,
  row: Row,
  teamStats?: ReturnType<typeof buildTeamStats>,
) {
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
}

export function attachAdminRoutes(app: Express, options: AdminRoutesOptions): void {
  const ctx: AdminContext = {
    ...options,
    adminRead: options.adminRead ?? options.admin,
    isWebhookPrivateNetAllowed: options.isWebhookPrivateNetAllowed ?? (() => false),
    setWebhookPrivateNetAllowed: options.setWebhookPrivateNetAllowed ?? (() => {}),
  };
  attachAdminOverviewRoutes(app, ctx);
  attachAdminUsersRoutes(app, ctx);
  attachAdminTeamsRoutes(app, ctx);
  attachAdminAnalyticsRoutes(app, ctx);
  attachAdminSettingsRoutes(app, ctx);
}
