import type { Express, Request, Response } from "express";
import { z } from "zod";
import { activePage } from "./mutation.ts";
import {
  commit, createPage, database, pagePatch, relationPeers, rowPatch,
} from "./agent-databases.ts";
import { BoundedRateLimiter, clientIpFromRequest } from "./rate-limit.ts";
import { fail, id as newId, type Actor, type Store } from "./store.ts";
import { validateWebhookUrl, verifyTargetHostBeforeSend } from "./webhooks.ts";

/** Server-side outbound HTTP connections and declarative scheduled sync jobs
 *  for `kind: "app"` pages.
 *
 *  Security invariants:
 *  - Secret headers live only in `app_connections.headers_json`, never in
 *    `records`, WebSocket sync, public share payloads, HTML source, or API GETs.
 *  - Every outbound request is constrained to its connection's `base_url`
 *    origin + path prefix, validated against SSRF / DNS rebinding via
 *    `verifyTargetHostBeforeSend`, and runs with `redirect: "manual"`.
 *  - Public shares may only call connections with `allow_public = 1`. */

export const ALLOWED_APP_HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] as const;
export type AppHttpMethod = (typeof ALLOWED_APP_HTTP_METHODS)[number];

const CONN_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MAX_CONNECTIONS_PER_APP = 30;
const MAX_SYNC_JOBS_PER_APP = 20;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 200;
const MAX_SYNC_ITEMS = 500;
const SCHEDULER_TICK_MS = 30_000;

const FORBIDDEN_CLIENT_HEADERS = new Set([
  "host",
  "cookie",
  "connection",
  "content-length",
  "transfer-encoding",
  "proxy-authorization",
  "proxy-connection",
  "keep-alive",
  "upgrade",
]);

const SAFE_RESPONSE_HEADERS = new Set([
  "content-type",
  "etag",
  "last-modified",
  "cache-control",
  "x-total",
  "x-total-pages",
  "x-next-page",
  "x-page",
  "x-per-page",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
]);

const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

const headersSchema = z.record(
  z.string().min(1).max(128).refine((k) => !/[\r\n:]/.test(k), "Header 名格式无效"),
  z.string().max(8192).refine((v) => !/[\r\n]/.test(v), "Header 值不能包含换行"),
).refine((obj) => Object.keys(obj).length <= 30, "Header 数量不能超过 30 个");

export const upsertConnectionSchema = z.object({
  baseUrl: z.string().min(1).max(2048),
  methods: z.array(z.enum(ALLOWED_APP_HTTP_METHODS)).min(1).max(6).optional(),
  headers: headersSchema.optional(),
  allowPublic: z.boolean().optional(),
  cacheSeconds: z.number().int().min(0).max(86400).optional(),
  timeoutMs: z.number().int().min(1000).max(30000).optional(),
}).strict();

export const appFetchInputSchema = z.object({
  path: z.string().max(2048).default(""),
  method: z.enum(ALLOWED_APP_HTTP_METHODS).default("GET"),
  headers: headersSchema.optional(),
  body: z.union([z.string().max(1_000_000), z.record(z.string(), z.unknown()), z.array(z.unknown())]).nullable().optional(),
}).strict();

export const syncMappingSchema = z.object({
  itemsPath: z.string().max(256).optional(),
  keyPath: z.string().max(256).optional(),
  keyProp: z.string().max(128).optional(),
  titlePath: z.string().max(256).optional(),
  fields: z.record(z.string().min(1).max(128), z.string().min(1).max(256))
    .refine((obj) => Object.keys(obj).length <= 50, "映射字段不能超过 50 个")
    .default({}),
  pruneMissing: z.boolean().default(false),
}).strict();

export const createSyncJobSchema = z.object({
  name: z.string().trim().min(1).max(120),
  connectionName: z.string().regex(CONN_NAME_RE, "连接名仅支持字母、数字、点、横线与下划线"),
  path: z.string().max(2048).default(""),
  method: z.enum(["GET", "POST"]).default("GET"),
  body: z.union([z.string().max(200_000), z.record(z.string(), z.unknown()), z.array(z.unknown())]).nullable().optional(),
  databaseId: z.string().min(1).max(256),
  mapping: syncMappingSchema,
  intervalMinutes: z.number().int().min(1).max(1440).default(5),
  enabled: z.boolean().default(true),
}).strict();

export const patchSyncJobSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  connectionName: z.string().regex(CONN_NAME_RE, "连接名仅支持字母、数字、点、横线与下划线").optional(),
  path: z.string().max(2048).optional(),
  method: z.enum(["GET", "POST"]).optional(),
  body: z.union([z.string().max(200_000), z.record(z.string(), z.unknown()), z.array(z.unknown())]).nullable().optional(),
  databaseId: z.string().min(1).max(256).optional(),
  mapping: syncMappingSchema.optional(),
  intervalMinutes: z.number().int().min(1).max(1440).optional(),
  enabled: z.boolean().optional(),
}).strict();

interface ConnectionRow {
  id: string;
  app_page_id: string;
  scope: string;
  name: string;
  base_url: string;
  methods_json: string;
  headers_json: string;
  allow_public: number;
  cache_seconds: number;
  timeout_ms: number;
  created_by: string;
  created_at: string;
  updated_at: string;
}

interface SyncJobRow {
  id: string;
  app_page_id: string;
  scope: string;
  name: string;
  connection_name: string;
  path: string;
  method: string;
  body_json: string | null;
  database_id: string;
  mapping_json: string;
  interval_minutes: number;
  enabled: number;
  owner_user_id: string;
  last_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
  last_summary: string | null;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ConnectionSummaryDto {
  id: string;
  name: string;
  baseUrl: string;
  methods: AppHttpMethod[];
  headerKeys: string[];
  allowPublic: boolean;
  cacheSeconds: number;
  timeoutMs: number;
  updatedAt: string;
}

export interface PublicConnectionDto {
  name: string;
  methods: AppHttpMethod[];
  cacheSeconds: number;
}

export interface AppFetchResult {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  json: unknown;
  cached: boolean;
  fetchedAt: string;
}

export interface SyncJobDto {
  id: string;
  name: string;
  connectionName: string;
  path: string;
  method: "GET" | "POST";
  body: unknown;
  databaseId: string;
  mapping: z.infer<typeof syncMappingSchema>;
  intervalMinutes: number;
  enabled: boolean;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  lastSummary: string | null;
  nextRunAt: string | null;
  updatedAt: string;
}

export interface AppConnectionsService {
  listConnections(appPageId: string, scope: string): ConnectionSummaryDto[];
  listPublicConnections(appPageId: string, scope: string): PublicConnectionDto[];
  fetchForApp(
    appPageId: string,
    scope: string,
    connectionName: string,
    input: z.infer<typeof appFetchInputSchema>,
    options: { isPublic: boolean; bypassCache?: boolean },
  ): Promise<AppFetchResult>;
  stop(): void;
}

const nowIso = () => new Date().toISOString();
const plusMinutesIso = (mins: number, from = Date.now()) => new Date(from + mins * 60_000).toISOString();

function parseMethods(json: string): AppHttpMethod[] {
  try {
    const parsed = JSON.parse(json);
    if (Array.isArray(parsed)) {
      const valid = parsed.filter((m): m is AppHttpMethod =>
        typeof m === "string" && (ALLOWED_APP_HTTP_METHODS as readonly string[]).includes(m),
      );
      if (valid.length) return [...new Set(valid)];
    }
  } catch { /* fallback */ }
  return ["GET"];
}

function parseHeaders(json: string): Record<string, string> {
  try {
    const parsed = JSON.parse(json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "string") out[k] = v;
      }
      return out;
    }
  } catch { /* fallback */ }
  return {};
}

function connectionDto(row: ConnectionRow): ConnectionSummaryDto {
  return {
    id: row.id,
    name: row.name,
    baseUrl: row.base_url,
    methods: parseMethods(row.methods_json),
    headerKeys: Object.keys(parseHeaders(row.headers_json)),
    allowPublic: row.allow_public === 1,
    cacheSeconds: row.cache_seconds,
    timeoutMs: row.timeout_ms,
    updatedAt: row.updated_at,
  };
}

function syncJobDto(row: SyncJobRow): SyncJobDto {
  let parsedBody: unknown = null;
  if (row.body_json) {
    try { parsedBody = JSON.parse(row.body_json); } catch { parsedBody = row.body_json; }
  }
  let mapping: z.infer<typeof syncMappingSchema> = { fields: {}, pruneMissing: false };
  try { mapping = syncMappingSchema.parse(JSON.parse(row.mapping_json)); } catch { /* default */ }
  return {
    id: row.id,
    name: row.name,
    connectionName: row.connection_name,
    path: row.path,
    method: row.method === "POST" ? "POST" : "GET",
    body: parsedBody,
    databaseId: row.database_id,
    mapping,
    intervalMinutes: row.interval_minutes,
    enabled: row.enabled === 1,
    lastRunAt: row.last_run_at,
    lastStatus: row.last_status,
    lastError: row.last_error,
    lastSummary: row.last_summary,
    nextRunAt: row.next_run_at,
    updatedAt: row.updated_at,
  };
}

/** Resolves a relative path against a connection's `baseUrl` while strictly
 *  forbidding protocol/origin escape (`//evil.com`, `https://...`, `../`). */
export function resolveConnectionUrl(baseUrl: string, rawPath: string): string {
  const base = new URL(baseUrl);
  const path = rawPath.trim();
  if (!path) return base.toString();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path) || path.startsWith("//") || path.includes("\\") || /[\r\n\0]/.test(path)) {
    fail(400, "请求路径必须是相对路径，不能包含协议、主机名或反斜杠。", "invalid_path");
  }
  let resolved: URL;
  if (path.startsWith("?")) {
    resolved = new URL(base.toString());
    const extra = new URLSearchParams(path.slice(1));
    for (const [k, v] of extra.entries()) resolved.searchParams.set(k, v);
  } else {
    const stripped = path.replace(/^\/+/, "");
    const joinBase = base.pathname.endsWith("/")
      ? `${base.origin}${base.pathname}`
      : `${base.origin}${base.pathname}/`;
    resolved = new URL(stripped, joinBase);
  }
  const requiredPrefix = base.pathname.endsWith("/") ? base.pathname : `${base.pathname}/`;
  if (resolved.origin !== base.origin || (resolved.pathname !== base.pathname && !resolved.pathname.startsWith(requiredPrefix))) {
    fail(400, "请求路径超出了连接允许的基址范围。", "path_out_of_scope");
  }
  return resolved.toString();
}

/** Safe dot-path reader (`a.b.0.c`) blocking prototype traversal. */
export function readDotPath(source: unknown, path: string | undefined): unknown {
  if (!path || !path.trim()) return source;
  const parts = path.trim().split(".").filter(Boolean);
  let cur: unknown = source;
  for (const seg of parts) {
    if (cur == null || typeof cur !== "object") return undefined;
    if (FORBIDDEN_PATH_SEGMENTS.has(seg)) return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
      cur = (cur as Record<string, unknown>)[seg];
    }
  }
  return cur;
}

function scalarToPropertyValue(raw: unknown, propType?: string): string {
  if (raw === null || raw === undefined) return "";
  if (propType === "checkbox") {
    if (raw === true || raw === "true" || raw === 1) return "true";
    return "";
  }
  if (typeof raw === "boolean") return raw ? "true" : "false";
  if (typeof raw === "number") return Number.isFinite(raw) ? String(raw) : "";
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    return raw.every((x) => typeof x === "string" || typeof x === "number")
      ? JSON.stringify(raw.map(String))
      : JSON.stringify(raw);
  }
  return JSON.stringify(raw);
}

async function readResponseTextBounded(res: globalThis.Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* ignore */ }
        fail(502, `上游响应体超过 ${Math.round(maxBytes / (1024 * 1024))} MB 上限。`, "upstream_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

export interface AttachAppConnectionsOptions {
  store: Store;
  actor: (req: Request) => Actor;
  isPrivateNetAllowed: () => boolean;
  fetchImpl?: typeof fetch;
  lookupImpl?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

export function attachAppConnections(app: Express, options: AttachAppConnectionsOptions): AppConnectionsService {
  const { store, actor, isPrivateNetAllowed } = options;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const fetchLimiter = new BoundedRateLimiter({ windowMs: 60_000, max: 60 });
  const cache = new Map<string, { expiresAt: number; result: AppFetchResult }>();
  const runningJobs = new Set<string>();

  const requireApp = (who: Actor, pageId: string, write = false) => {
    const found = activePage(store, who, pageId, write);
    if (found.page.kind !== "app") fail(400, "目标页面不是小应用。", "bad_request");
    return found;
  };

  const getConnectionRow = (appPageId: string, scope: string, name: string): ConnectionRow | undefined =>
    store.one(
      "SELECT * FROM app_connections WHERE app_page_id=? AND scope=? AND name=?",
      appPageId, scope, name,
    ) as ConnectionRow | undefined;

  const listConnectionRows = (appPageId: string, scope: string): ConnectionRow[] =>
    store.all(
      "SELECT * FROM app_connections WHERE app_page_id=? AND scope=? ORDER BY name ASC",
      appPageId, scope,
    ) as unknown as ConnectionRow[];

  const evictConnectionCache = (connId: string) => {
    const prefix = `${connId}|`;
    for (const key of cache.keys()) {
      if (key.startsWith(prefix)) cache.delete(key);
    }
  };

  const executeFetch = async (
    conn: ConnectionRow,
    input: z.infer<typeof appFetchInputSchema>,
    opts: { isPublic: boolean; bypassCache?: boolean },
  ): Promise<AppFetchResult> => {
    if (opts.isPublic && conn.allow_public !== 1) {
      fail(403, "该连接未对公开分享开放。", "forbidden");
    }
    const methods = parseMethods(conn.methods_json);
    if (!methods.includes(input.method)) {
      fail(403, `连接「${conn.name}」不允许使用 ${input.method} 方法。`, "forbidden");
    }
    const targetUrl = resolveConnectionUrl(conn.base_url, input.path);
    const cacheKey = `${conn.id}|${targetUrl}`;
    const canCache = input.method === "GET" && conn.cache_seconds > 0 && !opts.bypassCache;
    if (canCache) {
      const hit = cache.get(cacheKey);
      if (hit && hit.expiresAt > Date.now()) {
        return { ...hit.result, cached: true };
      }
      if (hit) cache.delete(cacheKey);
    }

    const policy = { allowPrivateNet: isPrivateNetAllowed() };
    await verifyTargetHostBeforeSend(targetUrl, policy, options.lookupImpl);

    const outHeaders = new Headers();
    if (input.headers) {
      for (const [k, v] of Object.entries(input.headers)) {
        if (FORBIDDEN_CLIENT_HEADERS.has(k.toLowerCase())) continue;
        outHeaders.set(k, v);
      }
    }
    const secretHeaders = parseHeaders(conn.headers_json);
    for (const [k, v] of Object.entries(secretHeaders)) {
      outHeaders.set(k, v);
    }

    let bodyToSend: string | undefined;
    if (input.body !== undefined && input.body !== null && input.method !== "GET" && input.method !== "HEAD") {
      if (typeof input.body === "string") {
        bodyToSend = input.body;
      } else {
        bodyToSend = JSON.stringify(input.body);
        if (!outHeaders.has("content-type")) outHeaders.set("content-type", "application/json");
      }
    }

    let response: globalThis.Response;
    try {
      response = await fetchFn(targetUrl, {
        method: input.method,
        headers: outHeaders,
        ...(bodyToSend !== undefined ? { body: bodyToSend } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(conn.timeout_ms || 15000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      fail(502, `上游请求失败：${msg.slice(0, 200)}`, "upstream_error");
    }

    if (response.status >= 300 && response.status < 400) {
      fail(502, `上游返回重定向（${response.status}），出于 SSRF 安全限制不自动跟随跳转。`, "upstream_redirect_blocked");
    }

    const bodyText = input.method === "HEAD" ? "" : await readResponseTextBounded(response, MAX_RESPONSE_BYTES);
    const respHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (SAFE_RESPONSE_HEADERS.has(lower)) respHeaders[lower] = value;
    });

    let parsedJson: unknown = null;
    const ct = (respHeaders["content-type"] || "").toLowerCase();
    const trimmed = bodyText.trim();
    if (trimmed && (ct.includes("json") || trimmed.startsWith("{") || trimmed.startsWith("["))) {
      try { parsedJson = JSON.parse(bodyText); } catch { parsedJson = null; }
    }

    const result: AppFetchResult = {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText || "",
      headers: respHeaders,
      body: bodyText,
      json: parsedJson,
      cached: false,
      fetchedAt: nowIso(),
    };

    if (canCache && response.ok) {
      if (cache.size >= MAX_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(cacheKey, { expiresAt: Date.now() + conn.cache_seconds * 1000, result });
    }
    return result;
  };

  const runSyncJob = async (job: SyncJobRow, triggerActor?: Actor): Promise<{ status: "ok" | "error"; summary: string; error: string | null }> => {
    if (runningJobs.has(job.id)) {
      return { status: "ok", summary: "任务正在执行中，已跳过重叠触发。", error: null };
    }
    runningJobs.add(job.id);
    const started = Date.now();
    try {
      let who = triggerActor;
      if (!who) {
        const user = store.userById(job.owner_user_id);
        if (!user || store.isUserDisabled(job.owner_user_id)) {
          throw new Error("定时任务所属账号不可用。");
        }
        who = { user, displayName: `定时同步 · ${job.name}` };
      }

      const appFound = requireApp(who, job.app_page_id, true);
      if (appFound.scope !== job.scope) throw new Error("应用空间已变更，请重新配置定时任务。");
      const conn = getConnectionRow(job.app_page_id, job.scope, job.connection_name);
      if (!conn) throw new Error(`连接「${job.connection_name}」不存在。`);
      const targetDb = database(store, who, job.database_id, true);
      if (targetDb.scope !== job.scope) throw new Error("目标数据库与应用不在同一空间。");

      const mapping = syncMappingSchema.parse(JSON.parse(job.mapping_json));
      let parsedBody: z.infer<typeof appFetchInputSchema>["body"] = undefined;
      if (job.body_json) {
        try { parsedBody = JSON.parse(job.body_json); } catch { parsedBody = job.body_json; }
      }

      const fetched = await executeFetch(
        conn,
        { path: job.path, method: job.method === "POST" ? "POST" : "GET", body: parsedBody },
        { isPublic: false, bypassCache: true },
      );
      if (!fetched.ok) {
        throw new Error(`上游返回 HTTP ${fetched.status} ${fetched.statusText}`.trim());
      }
      if (fetched.json === null || fetched.json === undefined) {
        throw new Error("上游响应不是有效的 JSON，无法映射到数据库。");
      }

      const rawItems = readDotPath(fetched.json, mapping.itemsPath);
      const items = Array.isArray(rawItems)
        ? rawItems.slice(0, MAX_SYNC_ITEMS)
        : rawItems && typeof rawItems === "object"
          ? [rawItems]
          : [];

      const propById = new Map(targetDb.config.properties.map((p) => [p.id, p]));
      const existingByKey = new Map<string, typeof targetDb.rows[number]>();
      if (mapping.keyPath && mapping.keyProp) {
        for (const row of targetDb.rows) {
          const k = row.properties?.[mapping.keyProp];
          if (k && !existingByKey.has(k)) existingByKey.set(k, row);
        }
      }

      let created = 0;
      let updated = 0;
      let pruned = 0;
      const seenKeys = new Set<string>();

      for (const item of items) {
        const mappedProps: Record<string, string> = {};
        for (const [propId, dotPath] of Object.entries(mapping.fields)) {
          const propDef = propById.get(propId);
          if (!propDef) continue;
          const val = scalarToPropertyValue(readDotPath(item, dotPath), propDef.type);
          if (propDef.type === "select" || propDef.type === "status") {
            const opts = propDef.options ?? [];
            if (val && opts.length > 0 && !opts.includes(val)) continue;
          }
          mappedProps[propId] = val;
        }
        const keyVal = mapping.keyPath ? scalarToPropertyValue(readDotPath(item, mapping.keyPath)) : "";
        if (mapping.keyProp && keyVal && !(mapping.keyProp in mappedProps) && propById.has(mapping.keyProp)) {
          mappedProps[mapping.keyProp] = keyVal;
        }
        const titleRaw = mapping.titlePath ? readDotPath(item, mapping.titlePath) : undefined;
        const title = scalarToPropertyValue(titleRaw).trim() || keyVal || job.name;

        const existing = keyVal ? existingByKey.get(keyVal) : undefined;
        if (keyVal) seenKeys.add(keyVal);

        if (!existing) {
          const patch = rowPatch(store, who, targetDb, { title, properties: mappedProps });
          const kept = patch.properties
            ? Object.fromEntries(Object.entries(patch.properties as Record<string, string | null>).filter(([, v]) => v !== null)) as Record<string, string>
            : undefined;
          if (kept) patch.properties = kept;
          const pageId = createPage(store, who, targetDb.scope, "document", targetDb.page.id, title, undefined, { ...patch, row_order: Date.now() });
          const peers = kept ? relationPeers(store, who, targetDb, pageId, undefined, kept) : [];
          if (peers.length) commit(store, who, peers);
          created += 1;
        } else {
          const curProps = existing.properties ?? {};
          let changed = (existing.title ?? "") !== title;
          if (!changed) {
            for (const [k, v] of Object.entries(mappedProps)) {
              if ((curProps[k] ?? "") !== v) { changed = true; break; }
            }
          }
          if (changed) {
            const patch = rowPatch(store, who, targetDb, { title, properties: mappedProps });
            const normalized = patch.properties as Record<string, string | null> | undefined;
            const peers = normalized ? relationPeers(store, who, targetDb, existing.id, existing.properties, normalized) : [];
            commit(store, who, [pagePatch(store, who, targetDb.scope, existing.id, patch), ...peers], [existing.id]);
            updated += 1;
          }
        }
      }

      if (mapping.pruneMissing && mapping.keyPath && mapping.keyProp) {
        const ts = nowIso();
        const toPrune = targetDb.rows.filter((r) => {
          const k = r.properties?.[mapping.keyProp!];
          return Boolean(k && !seenKeys.has(k));
        });
        if (toPrune.length) {
          store.apply(who, toPrune.map((r) => pagePatch(store, who, targetDb.scope, r.id, { archived: true, archived_at: ts })));
          pruned = toPrune.length;
        }
      }

      const elapsedSec = ((Date.now() - started) / 1000).toFixed(1);
      const summary = created || updated || pruned
        ? `新增 ${created} · 更新 ${updated} · 关闭 ${pruned} (${elapsedSec}s)`
        : `无变更 · 共 ${items.length} 条 (${elapsedSec}s)`;
      const runAt = nowIso();
      const nextAt = plusMinutesIso(job.interval_minutes);
      store.db.prepare(
        "UPDATE app_sync_jobs SET last_run_at=?, last_status='ok', last_error=NULL, last_summary=?, next_run_at=?, updated_at=? WHERE id=?",
      ).run(runAt, summary, nextAt, runAt, job.id);
      return { status: "ok", summary, error: null };
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      const runAt = nowIso();
      const nextAt = plusMinutesIso(job.interval_minutes);
      store.db.prepare(
        "UPDATE app_sync_jobs SET last_run_at=?, last_status='error', last_error=?, next_run_at=?, updated_at=? WHERE id=?",
      ).run(runAt, msg, nextAt, runAt, job.id);
      return { status: "error", summary: "", error: msg };
    } finally {
      runningJobs.delete(job.id);
    }
  };

  // ── Connection CRUD & Fetch Proxy Routes ──────────────────────────────────

  app.get("/api/v1/pages/:id/connections", (req: Request, res: Response) => {
    const who = actor(req);
    const found = requireApp(who, String(req.params.id), false);
    res.json({ connections: listConnectionRows(found.page.id, found.scope).map(connectionDto) });
  });

  app.put("/api/v1/pages/:id/connections/:name", (req: Request, res: Response) => {
    const who = actor(req);
    const found = requireApp(who, String(req.params.id), true);
    const name = z.string().regex(CONN_NAME_RE, "连接名仅支持字母、数字、点、横线与下划线").parse(String(req.params.name));
    const input = upsertConnectionSchema.parse(req.body ?? {});
    const normalizedUrl = validateWebhookUrl(input.baseUrl, { allowPrivateNet: isPrivateNetAllowed() });
    const existing = getConnectionRow(found.page.id, found.scope, name);
    if (!existing) {
      const count = listConnectionRows(found.page.id, found.scope).length;
      if (count >= MAX_CONNECTIONS_PER_APP) {
        fail(400, `单个小应用最多配置 ${MAX_CONNECTIONS_PER_APP} 个外部连接。`, "limit_exceeded");
      }
    }
    const methods = [...new Set(input.methods ?? (existing ? parseMethods(existing.methods_json) : ["GET"]))];
    const headers = input.headers !== undefined ? input.headers : (existing ? parseHeaders(existing.headers_json) : {});
    const allowPublic = input.allowPublic ?? (existing ? existing.allow_public === 1 : false);
    const cacheSeconds = input.cacheSeconds ?? (existing ? existing.cache_seconds : 0);
    const timeoutMs = input.timeoutMs ?? (existing ? existing.timeout_ms : 15000);
    const ts = nowIso();

    if (existing) {
      store.db.prepare(
        `UPDATE app_connections
         SET base_url=?, methods_json=?, headers_json=?, allow_public=?, cache_seconds=?, timeout_ms=?, updated_at=?
         WHERE id=?`,
      ).run(normalizedUrl, JSON.stringify(methods), JSON.stringify(headers), allowPublic ? 1 : 0, cacheSeconds, timeoutMs, ts, existing.id);
      evictConnectionCache(existing.id);
      const updated = getConnectionRow(found.page.id, found.scope, name)!;
      res.json({ connection: connectionDto(updated) });
    } else {
      const connId = newId();
      store.db.prepare(
        `INSERT INTO app_connections
         (id, app_page_id, scope, name, base_url, methods_json, headers_json, allow_public, cache_seconds, timeout_ms, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(connId, found.page.id, found.scope, name, normalizedUrl, JSON.stringify(methods), JSON.stringify(headers), allowPublic ? 1 : 0, cacheSeconds, timeoutMs, who.user.id, ts, ts);
      const created = getConnectionRow(found.page.id, found.scope, name)!;
      res.status(201).json({ connection: connectionDto(created) });
    }
  });

  app.delete("/api/v1/pages/:id/connections/:name", (req: Request, res: Response) => {
    const who = actor(req);
    const found = requireApp(who, String(req.params.id), true);
    const name = String(req.params.name);
    const existing = getConnectionRow(found.page.id, found.scope, name);
    if (!existing) fail(404, "连接不存在。", "not_found");
    store.db.prepare("DELETE FROM app_connections WHERE id=?").run(existing.id);
    evictConnectionCache(existing.id);
    res.json({ ok: true, deleted: name });
  });

  app.post("/api/v1/pages/:id/connections/:name/fetch", async (req: Request, res: Response, next) => {
    try {
      const who = actor(req);
      fetchLimiter.consume(`${who.user.id}:${clientIpFromRequest(req)}`, "外部请求过于频繁，请稍后再试。");
      const found = requireApp(who, String(req.params.id), false);
      const name = String(req.params.name);
      const input = appFetchInputSchema.parse(req.body ?? {});
      const conn = getConnectionRow(found.page.id, found.scope, name);
      if (!conn) fail(404, `连接「${name}」不存在。`, "not_found");
      const result = await executeFetch(conn, input, { isPublic: false });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // ── Scheduled Sync Job CRUD & Manual Trigger ──────────────────────────────

  app.get("/api/v1/pages/:id/sync-jobs", (req: Request, res: Response) => {
    const who = actor(req);
    const found = requireApp(who, String(req.params.id), false);
    const rows = store.all(
      "SELECT * FROM app_sync_jobs WHERE app_page_id=? AND scope=? ORDER BY created_at ASC",
      found.page.id, found.scope,
    ) as unknown as SyncJobRow[];
    res.json({ jobs: rows.map(syncJobDto) });
  });

  app.post("/api/v1/pages/:id/sync-jobs", (req: Request, res: Response) => {
    const who = actor(req);
    const found = requireApp(who, String(req.params.id), true);
    const input = createSyncJobSchema.parse(req.body ?? {});
    const existingCount = (store.one(
      "SELECT COUNT(*) AS n FROM app_sync_jobs WHERE app_page_id=? AND scope=?",
      found.page.id, found.scope,
    ) as { n: number } | undefined)?.n ?? 0;
    if (existingCount >= MAX_SYNC_JOBS_PER_APP) {
      fail(400, `单个小应用最多配置 ${MAX_SYNC_JOBS_PER_APP} 个定时同步任务。`, "limit_exceeded");
    }
    const conn = getConnectionRow(found.page.id, found.scope, input.connectionName);
    if (!conn) fail(400, `连接「${input.connectionName}」不存在，请先创建连接。`, "bad_request");
    resolveConnectionUrl(conn.base_url, input.path);
    const targetDb = database(store, who, input.databaseId, true);
    if (targetDb.scope !== found.scope) fail(400, "目标数据库必须与应用在同一权限范围。", "bad_request");

    const jobId = newId();
    const ts = nowIso();
    const nextAt = input.enabled ? plusMinutesIso(input.intervalMinutes) : null;
    const bodyJson = input.body === undefined || input.body === null
      ? null
      : typeof input.body === "string" ? input.body : JSON.stringify(input.body);
    store.db.prepare(
      `INSERT INTO app_sync_jobs
       (id, app_page_id, scope, name, connection_name, path, method, body_json, database_id, mapping_json, interval_minutes, enabled, owner_user_id, next_run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      jobId, found.page.id, found.scope, input.name, input.connectionName, input.path, input.method,
      bodyJson, input.databaseId, JSON.stringify(input.mapping), input.intervalMinutes,
      input.enabled ? 1 : 0, who.user.id, nextAt, ts, ts,
    );
    const created = store.one("SELECT * FROM app_sync_jobs WHERE id=?", jobId) as unknown as SyncJobRow;
    res.status(201).json({ job: syncJobDto(created) });
  });

  app.patch("/api/v1/pages/:id/sync-jobs/:jobId", (req: Request, res: Response) => {
    const who = actor(req);
    const found = requireApp(who, String(req.params.id), true);
    const jobId = String(req.params.jobId);
    const existing = store.one(
      "SELECT * FROM app_sync_jobs WHERE id=? AND app_page_id=? AND scope=?",
      jobId, found.page.id, found.scope,
    ) as SyncJobRow | undefined;
    if (!existing) fail(404, "定时同步任务不存在。", "not_found");
    const input = patchSyncJobSchema.parse(req.body ?? {});

    const connectionName = input.connectionName ?? existing.connection_name;
    const conn = getConnectionRow(found.page.id, found.scope, connectionName);
    if (!conn) fail(400, `连接「${connectionName}」不存在。`, "bad_request");
    const nextPath = input.path ?? existing.path;
    resolveConnectionUrl(conn.base_url, nextPath);

    const databaseId = input.databaseId ?? existing.database_id;
    const targetDb = database(store, who, databaseId, true);
    if (targetDb.scope !== found.scope) fail(400, "目标数据库必须与应用在同一权限范围。", "bad_request");

    const name = input.name ?? existing.name;
    const method = input.method ?? (existing.method === "POST" ? "POST" : "GET");
    const bodyJson = input.body === undefined
      ? existing.body_json
      : input.body === null ? null : typeof input.body === "string" ? input.body : JSON.stringify(input.body);
    const mappingJson = input.mapping ? JSON.stringify(input.mapping) : existing.mapping_json;
    const intervalMinutes = input.intervalMinutes ?? existing.interval_minutes;
    const enabled = input.enabled ?? (existing.enabled === 1);
    const ts = nowIso();
    const nextAt = enabled ? plusMinutesIso(intervalMinutes) : null;

    store.db.prepare(
      `UPDATE app_sync_jobs
       SET name=?, connection_name=?, path=?, method=?, body_json=?, database_id=?, mapping_json=?, interval_minutes=?, enabled=?, next_run_at=?, updated_at=?
       WHERE id=?`,
    ).run(name, connectionName, nextPath, method, bodyJson, databaseId, mappingJson, intervalMinutes, enabled ? 1 : 0, nextAt, ts, jobId);
    const updated = store.one("SELECT * FROM app_sync_jobs WHERE id=?", jobId) as unknown as SyncJobRow;
    res.json({ job: syncJobDto(updated) });
  });

  app.delete("/api/v1/pages/:id/sync-jobs/:jobId", (req: Request, res: Response) => {
    const who = actor(req);
    const found = requireApp(who, String(req.params.id), true);
    const jobId = String(req.params.jobId);
    const existing = store.one(
      "SELECT id FROM app_sync_jobs WHERE id=? AND app_page_id=? AND scope=?",
      jobId, found.page.id, found.scope,
    );
    if (!existing) fail(404, "定时同步任务不存在。", "not_found");
    store.db.prepare("DELETE FROM app_sync_jobs WHERE id=?").run(jobId);
    res.json({ ok: true, deleted: jobId });
  });

  app.post("/api/v1/pages/:id/sync-jobs/:jobId/run", async (req: Request, res: Response, next) => {
    try {
      const who = actor(req);
      fetchLimiter.consume(`${who.user.id}:${clientIpFromRequest(req)}`, "外部请求过于频繁，请稍后再试。");
      const found = requireApp(who, String(req.params.id), true);
      const jobId = String(req.params.jobId);
      const existing = store.one(
        "SELECT * FROM app_sync_jobs WHERE id=? AND app_page_id=? AND scope=?",
        jobId, found.page.id, found.scope,
      ) as SyncJobRow | undefined;
      if (!existing) fail(404, "定时同步任务不存在。", "not_found");
      const outcome = await runSyncJob(existing, who);
      const refreshed = store.one("SELECT * FROM app_sync_jobs WHERE id=?", jobId) as unknown as SyncJobRow;
      res.json({ ...outcome, job: syncJobDto(refreshed) });
    } catch (err) {
      next(err);
    }
  });

  // ── Background Scheduler Loop ─────────────────────────────────────────────
  let stopped = false;
  const tick = () => {
    if (stopped) return;
    const now = nowIso();
    let due: SyncJobRow[];
    try {
      due = store.all(
        "SELECT * FROM app_sync_jobs WHERE enabled=1 AND (next_run_at IS NULL OR next_run_at <= ?) LIMIT 10",
        now,
      ) as unknown as SyncJobRow[];
    } catch {
      return;
    }
    for (const job of due) {
      if (stopped || runningJobs.has(job.id)) continue;
      void runSyncJob(job);
    }
  };
  const timer = setInterval(tick, SCHEDULER_TICK_MS);
  timer.unref?.();

  return {
    listConnections(appPageId: string, scope: string): ConnectionSummaryDto[] {
      return listConnectionRows(appPageId, scope).map(connectionDto);
    },
    listPublicConnections(appPageId: string, scope: string): PublicConnectionDto[] {
      return listConnectionRows(appPageId, scope)
        .filter((row) => row.allow_public === 1)
        .map((row) => ({
          name: row.name,
          methods: parseMethods(row.methods_json),
          cacheSeconds: row.cache_seconds,
        }));
    },
    async fetchForApp(appPageId, scope, connectionName, input, opts): Promise<AppFetchResult> {
      const conn = getConnectionRow(appPageId, scope, connectionName);
      if (!conn) fail(404, `连接「${connectionName}」不存在。`, "not_found");
      return executeFetch(conn, input, opts);
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      cache.clear();
    },
  };
}
