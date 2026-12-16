import { createHmac } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Express, Request } from "express";
import { z } from "zod";
import { blocksInOrder, normalizeBlockTree } from "../src/core/block-tree.ts";
import { extractTagsFromBlockTree, memoMatchesTag, normalizeMemoTag } from "../src/core/memos.ts";
import type { ChatMessageDto, ChatMessageSource } from "../src/core/page-chat.ts";
import { formatChatPlainText } from "../src/core/page-chat.ts";
import { contentOfRuns } from "../src/core/stored-runs.ts";
import { fail, id, secret, type Actor, type PageMutationEvent, type Row, type Store } from "./store.ts";
import { parseAllowedScopes, recordTokenEvent } from "./token-identity.ts";
import { readTextWithLimit } from "./rate-limit.ts";

export const WEBHOOK_EVENTS = [
  "chat.mention",
  "chat.message",
  "database.row.created",
  "database.row.updated",
  "memo.created",
  "todo.created",
  "todo.completed",
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENTS)[number];
export type WebhookDispatchEvent = "ping" | WebhookEventType;
export const DEFAULT_WEBHOOK_EVENTS: WebhookEventType[] = ["chat.mention"];

const DEFAULT_RETRY_DELAYS_MS = [5_000, 30_000, 120_000];
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 10;
const DEFAULT_RATE_LIMIT_PER_MIN = 20;
const RATE_WINDOW_MS = 60_000;
const MAX_DELIVERIES_PER_TOKEN = 50;
const MAX_RESPONSE_EXCERPT = 500;
const MAX_WEBHOOK_URL_LEN = 2048;
const MAX_SSE_STREAMS_PER_TOKEN = 8;
const MAX_GLOBAL_SSE_STREAMS = 200;
const MAX_WEBHOOK_RESPONSE_READ_BYTES = 8192;
const MAX_SSE_REPLAY_EVENTS = 200;
const DEFAULT_SSE_HEARTBEAT_MS = 25_000;
export const DEFAULT_MAX_AGENT_HOP = 4;

export interface WebhookSecurityPolicy {
  allowPrivateNet?: boolean;
  allowedHosts?: string[];
}

export interface WebhookManagerOptions {
  siteUrl?: string;
  retryDelaysMs?: number[];
  timeoutMs?: number;
  maxConsecutiveFailures?: number;
  rateLimitPerMinute?: number;
  allowPrivateNet?: boolean;
  getAllowPrivateNet?: () => boolean;
  isImportActive?: () => boolean;
  allowedHosts?: string[];
  sseHeartbeatMs?: number;
  maxAgentHop?: number;
  fetchImpl?: typeof fetch;
  lookupImpl?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

export interface WebhookConfigDto {
  url: string;
  events: WebhookEventType[];
  enabled: boolean;
  sharedTrigger: boolean;
  failCount: number;
  pausedReason: string | null;
  lastStatus: number | null;
  lastAt: string | null;
  hasSecret: boolean;
}

export interface WebhookDeliveryDto {
  id: string;
  tokenId: string;
  event: string;
  scope: string;
  pageId: string;
  messageId: string | null;
  targetUrl: string;
  status: "pending" | "delivering" | "delivered" | "failed" | "cancelled";
  attempts: number;
  httpStatus: number | null;
  durationMs: number | null;
  errorMessage: string | null;
  responseExcerpt: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface WebhookPingResult {
  ok: boolean;
  deliveryId: string;
  httpStatus: number | null;
  durationMs: number;
  error: string | null;
  responseExcerpt: string | null;
}

export interface ChatWebhookEventInput {
  canonicalScope: string;
  pageId: string;
  pageTitle: string;
  pageKind: string;
  message: ChatMessageDto;
  source: ChatMessageSource;
  senderUserId: string;
  senderTokenId: string | null;
  mentionedAgentTokenIds: string[];
  replyToTokenId: string | null;
  agentHop?: number;
  siteUrlOverride?: string;
}

interface TokenWebhookRow extends Row {
  id: string;
  user_id: string;
  name: string;
  display_name: string | null;
  allowed_scopes: string | null;
  webhook_url: string | null;
  webhook_secret: string | null;
  webhook_events: string | null;
  webhook_enabled: number;
  webhook_shared_trigger: number;
  webhook_fail_count: number;
  webhook_paused_reason: string | null;
  webhook_last_status: number | null;
  webhook_last_at: string | null;
}

interface DeliveryRow extends Row {
  id: string;
  token_id: string;
  event_type: string;
  scope: string;
  page_id: string;
  message_id: string | null;
  target_url: string;
  payload_json: string;
  status: string;
  attempts: number;
  next_attempt_at: number;
  http_status: number | null;
  duration_ms: number | null;
  error_message: string | null;
  response_excerpt: string | null;
  created_at: string;
  completed_at: string | null;
}

const nowIso = () => new Date().toISOString();

export const webhookEventsSchema = z.array(z.enum(WEBHOOK_EVENTS)).min(1).max(10).transform((list) => [...new Set(list)]);

export function parseWebhookEvents(raw: unknown): WebhookEventType[] {
  if (Array.isArray(raw)) {
    const valid = [...new Set(raw.filter((v): v is WebhookEventType => typeof v === "string" && (WEBHOOK_EVENTS as readonly string[]).includes(v)))];
    return valid.length ? valid : [...DEFAULT_WEBHOOK_EVENTS];
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      return parseWebhookEvents(JSON.parse(raw));
    } catch {
      return [...DEFAULT_WEBHOOK_EVENTS];
    }
  }
  return [...DEFAULT_WEBHOOK_EVENTS];
}

export function generateWebhookSecret(): string {
  return `whsec_${secret()}`;
}

export function signWebhookPayload(webhookSecret: string, timestampSec: number | string, rawBody: string): string {
  const mac = createHmac("sha256", webhookSecret).update(`${timestampSec}.${rawBody}`).digest("hex");
  return `sha256=${mac}`;
}

export function webhookConfigFromRow(row: Row): WebhookConfigDto | null {
  const url = typeof row.webhook_url === "string" ? row.webhook_url.trim() : "";
  if (!url) return null;
  return {
    url,
    events: parseWebhookEvents(row.webhook_events),
    enabled: Number(row.webhook_enabled ?? 0) === 1,
    sharedTrigger: Number(row.webhook_shared_trigger ?? 1) === 1,
    failCount: Number(row.webhook_fail_count ?? 0),
    pausedReason: row.webhook_paused_reason == null ? null : String(row.webhook_paused_reason),
    lastStatus: row.webhook_last_status == null ? null : Number(row.webhook_last_status),
    lastAt: row.webhook_last_at == null ? null : String(row.webhook_last_at),
    hasSecret: Boolean(row.webhook_secret),
  };
}

export function deliveryDto(row: DeliveryRow): WebhookDeliveryDto {
  return {
    id: String(row.id),
    tokenId: String(row.token_id),
    event: String(row.event_type),
    scope: String(row.scope ?? ""),
    pageId: String(row.page_id ?? ""),
    messageId: row.message_id == null ? null : String(row.message_id),
    targetUrl: String(row.target_url),
    status: row.status as WebhookDeliveryDto["status"],
    attempts: Number(row.attempts ?? 0),
    httpStatus: row.http_status == null ? null : Number(row.http_status),
    durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
    errorMessage: row.error_message == null ? null : String(row.error_message),
    responseExcerpt: row.response_excerpt == null ? null : String(row.response_excerpt),
    createdAt: String(row.created_at),
    completedAt: row.completed_at == null ? null : String(row.completed_at),
  };
}

// ── SSRF & URL Validation ──────────────────────────────────────────────────

const METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
]);

export function securityPolicyFromEnv(overrides?: WebhookSecurityPolicy): Required<WebhookSecurityPolicy> {
  const envAllow = /^(1|true|yes)$/i.test(process.env.WEBHOOK_ALLOW_PRIVATE_NET?.trim() ?? "");
  const envHosts = (process.env.WEBHOOK_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return {
    allowPrivateNet: overrides?.allowPrivateNet ?? envAllow,
    allowedHosts: overrides?.allowedHosts
      ? overrides.allowedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean)
      : envHosts,
  };
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function hostMatchesAllowlist(hostname: string, allowedHosts: readonly string[]): boolean {
  const normalized = stripBrackets(hostname).toLowerCase().replace(/\.$/, "");
  for (const entry of allowedHosts) {
    if (!entry) continue;
    if (entry.startsWith(".")) {
      if (normalized.endsWith(entry) && normalized.length > entry.length) return true;
    } else if (normalized === entry) {
      return true;
    }
  }
  return false;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

function expandIpv6Hex(ip: string): number[] | null {
  const clean = ip.toLowerCase().split("%")[0];
  // Handle IPv4-mapped suffix like ::ffff:127.0.0.1
  const lastColon = clean.lastIndexOf(":");
  let working = clean;
  if (lastColon !== -1 && clean.slice(lastColon + 1).includes(".")) {
    const octets = parseIpv4Octets(clean.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = working.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length >= 8) return null;
  const fill = halves.length === 2 ? Array<string>(8 - left.length - right.length).fill("0") : [];
  const groups = [...left, ...fill, ...right];
  if (groups.length !== 8) return null;
  const parsed: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    parsed.push(parseInt(g, 16));
  }
  return parsed;
}

export type IpClass = "public" | "private" | "forbidden";

export function classifyIpAddress(rawIp: string): IpClass {
  const ip = stripBrackets(rawIp.trim()).split("%")[0].toLowerCase();
  const family = isIP(ip);
  if (family === 4) {
    const octets = parseIpv4Octets(ip);
    if (!octets) return "forbidden";
    const [a, b] = octets;
    // Always forbidden: 0.0.0.0/8, 169.254.0.0/16 (cloud metadata / link-local), multicast & reserved
    if (a === 0) return "forbidden";
    if (a === 169 && b === 254) return "forbidden";
    if (a >= 224) return "forbidden";
    // Private / loopback / CGNAT (Tailscale)
    if (a === 127) return "private";
    if (a === 10) return "private";
    if (a === 172 && b >= 16 && b <= 31) return "private";
    if (a === 192 && b === 168) return "private";
    if (a === 100 && b >= 64 && b <= 127) return "private";
    if (a === 192 && b === 0 && octets[2] === 0) return "private";
    if (a === 198 && (b === 18 || b === 19)) return "private";
    return "public";
  }
  if (family === 6) {
    const groups = expandIpv6Hex(ip);
    if (!groups) return "forbidden";
    // IPv4-mapped ::ffff:0:0/96 -> classify the embedded IPv4 address
    if (
      groups[0] === 0 && groups[1] === 0 && groups[2] === 0
      && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff
    ) {
      const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
      return classifyIpAddress(v4);
    }
    const allZero = groups.every((g) => g === 0);
    if (allZero) return "forbidden"; // ::
    if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0 && groups[6] === 0 && groups[7] === 1) {
      return "private"; // ::1
    }
    if ((groups[0] & 0xffc0) === 0xfe80) return "forbidden"; // fe80::/10 link-local
    if ((groups[0] & 0xff00) === 0xff00) return "forbidden"; // ff00::/8 multicast
    if ((groups[0] & 0xfe00) === 0xfc00) return "private"; // fc00::/7 ULA
    if ((groups[0] & 0xffc0) === 0xfec0) return "private"; // fec0::/10 deprecated site-local
    if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) {
      return "forbidden"; // 64:ff9b::/96 NAT64 well-known prefix
    }
    if (groups[0] === 0x2002) return "forbidden"; // 2002::/16 6to4
    if (groups[0] === 0x2001 && groups[1] === 0x0000) return "forbidden"; // 2001::/32 Teredo
    return "public";
  }
  return "forbidden";
}

export function validateWebhookUrl(rawUrl: string, policyOverrides?: WebhookSecurityPolicy): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_WEBHOOK_URL_LEN) {
    fail(400, "Webhook 地址不能为空且长度不能超过 2048 字符。", "invalid_webhook_url");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    fail(400, "Webhook 地址格式无效，请提供完整的 http:// 或 https:// URL。", "invalid_webhook_url");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    fail(400, "Webhook 地址仅支持 http:// 或 https:// 协议。", "invalid_webhook_url");
  }
  if (parsed.username || parsed.password) {
    fail(400, "Webhook 地址不允许包含用户名或密码。", "invalid_webhook_url");
  }
  const host = stripBrackets(parsed.hostname).toLowerCase().replace(/\.$/, "");
  if (!host) {
    fail(400, "Webhook 地址缺少有效主机名。", "invalid_webhook_url");
  }
  if (METADATA_HOSTS.has(host)) {
    fail(400, "安全限制：禁止将 Webhook 指向云元数据地址。", "webhook_ssrf_blocked");
  }

  const policy = securityPolicyFromEnv(policyOverrides);
  const hostAllowed = policy.allowPrivateNet || hostMatchesAllowlist(host, policy.allowedHosts);

  if (host === "localhost" || host.endsWith(".localhost")) {
    if (!hostAllowed) {
      fail(400, "安全限制：默认禁止访问本地回环地址，可在管理后台「治理 → 站点访问控制」开启「允许本机与内网 Webhook」，或配置 WEBHOOK_ALLOW_PRIVATE_NET=true / WEBHOOK_ALLOWED_HOSTS。", "webhook_ssrf_blocked");
    }
  } else if (isIP(host) !== 0) {
    const cls = classifyIpAddress(host);
    if (cls === "forbidden") {
      fail(400, "安全限制：禁止将 Webhook 指向云元数据、链路本地或保留地址。", "webhook_ssrf_blocked");
    }
    if (cls === "private" && !hostAllowed) {
      fail(400, "安全限制：默认禁止访问私有网段或回环地址，可在管理后台「治理 → 站点访问控制」开启「允许本机与内网 Webhook」，或配置 WEBHOOK_ALLOW_PRIVATE_NET=true / WEBHOOK_ALLOWED_HOSTS。", "webhook_ssrf_blocked");
    }
  }
  return parsed.toString();
}

export async function verifyTargetHostBeforeSend(
  targetUrl: string,
  policyOverrides?: WebhookSecurityPolicy,
  lookupImpl?: (hostname: string) => Promise<Array<{ address: string; family: number }>>,
): Promise<void> {
  const normalized = validateWebhookUrl(targetUrl, policyOverrides);
  const parsed = new URL(normalized);
  const host = stripBrackets(parsed.hostname).toLowerCase().replace(/\.$/, "");
  const policy = securityPolicyFromEnv(policyOverrides);
  const hostAllowed = policy.allowPrivateNet || hostMatchesAllowlist(host, policy.allowedHosts);

  if (isIP(host) !== 0) {
    const cls = classifyIpAddress(host);
    if (cls === "forbidden" || (cls === "private" && !hostAllowed)) {
      fail(400, "安全限制：目标地址被 SSRF 防护拦截。", "webhook_ssrf_blocked");
    }
    return;
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = lookupImpl
      ? await lookupImpl(host)
      : await dnsLookup(host, { all: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`DNS 解析失败：${msg}`);
  }
  if (!records.length) {
    throw new Error("DNS 未返回任何有效地址。");
  }
  for (const record of records) {
    const cls = classifyIpAddress(record.address);
    if (cls === "forbidden") {
      fail(400, `安全限制：域名解析到禁止访问的地址（${record.address}）。`, "webhook_ssrf_blocked");
    }
    if (cls === "private" && !hostAllowed) {
      fail(400, `安全限制：域名解析到未放行的私有地址（${record.address}）。`, "webhook_ssrf_blocked");
    }
  }
}

// ── Webhook Manager (Dispatch + Persistent Queue + Async Worker) ───────────

export interface EventStreamFilter {
  space?: string;
  database?: string;
  property?: string;
  value?: string;
  tag?: string;
}

interface ChangedProperty {
  id: string;
  name: string;
  type: string;
  before: string;
  after: string;
  beforeLabel?: string;
  afterLabel?: string;
}

interface StoredEventPayload {
  event: WebhookEventType;
  deliveryId?: string;
  occurredAt: string;
  siteUrl: string;
  data: Record<string, unknown>;
}

interface AgentEventRow extends Row {
  seq: number;
  event_type: string;
  scope: string;
  actor_user_id: string;
  actor_token_id: string | null;
  target_token_id: string | null;
  resource_id: string;
  payload_json: string;
  created_at: string;
}

interface SseSubscriber {
  tokenId: string;
  userId: string;
  agentName: string;
  events: WebhookEventType[];
  sharedTrigger: boolean;
  once: boolean;
  filter: EventStreamFilter;
  writeEvent: (seq: number, eventType: WebhookEventType, payloadJson: string) => void;
  writeTruncated?: (info: { reason: "replay_limit"; dropped: number; kept: number; firstSeq: number; latestSeq: number }) => void;
  close: () => void;
}

function extractPageTitle(row: Row | null | undefined): string {
  if (!row) return "";
  const runs = contentOfRuns(row.title_content);
  if (runs.length) {
    const joined = runs.map((run) => run.text).join("");
    if (joined) return joined;
  }
  return typeof row.title === "string" ? row.title : "";
}

function extractMemoPlainTextAndTags(
  store: Store,
  scope: string,
  pageId: string,
  pageRow: Row,
): { text: string; tags: string[] } {
  const blockRows = store.blocksOf(scope, pageId);
  const byId: Record<string, unknown> = {};
  for (const row of blockRows) {
    const { page: _page, ...rest } = row.value;
    const rawId = typeof rest.id === "string" && rest.id ? rest.id : row.id;
    byId[rawId] = { ...rest, id: rawId, content: contentOfRuns(rest.content) };
  }
  const tree = normalizeBlockTree({ by_id: byId });
  const text = [...blocksInOrder(tree)]
    .map((block) => block.content.map((run) => run.text).join(""))
    .join("\n")
    .trim();
  const explicitTags = Array.isArray(pageRow.tags)
    ? pageRow.tags.filter((tag): tag is string => typeof tag === "string" && tag.trim().length > 0)
    : [];
  const tags = explicitTags.length ? explicitTags : extractTagsFromBlockTree(tree);
  return { text, tags };
}

function statusOptionLabel(propDef: Row | undefined, rawValue: string): string | undefined {
  if (!propDef || propDef.type !== "status" || !rawValue) return undefined;
  const opts = Array.isArray(propDef.status_options) ? (propDef.status_options as Row[]) : [];
  const hit = opts.find((opt) => String(opt.id ?? "") === rawValue || String(opt.name ?? "") === rawValue);
  return hit && typeof hit.name === "string" ? hit.name : undefined;
}

function matchesEventFilter(
  eventType: WebhookEventType,
  canonicalScope: string,
  ownerUserId: string,
  data: Record<string, unknown>,
  filter: EventStreamFilter,
): boolean {
  if (filter.space) {
    const expectedScope = filter.space === "personal" ? `user:${ownerUserId}` : filter.space;
    if (canonicalScope !== expectedScope) return false;
  }
  if (filter.database) {
    if (eventType !== "database.row.created" && eventType !== "database.row.updated") return false;
    const db = data.database as { id?: string } | undefined;
    if (!db || db.id !== filter.database) return false;
  }
  if (filter.property) {
    if (eventType !== "database.row.created" && eventType !== "database.row.updated") return false;
    const changed = Array.isArray(data.changedProperties) ? (data.changedProperties as ChangedProperty[]) : [];
    const hit = changed.some((prop) => {
      if (prop.id !== filter.property && prop.name !== filter.property) return false;
      if (filter.value === undefined) return true;
      return prop.after === filter.value || (prop.afterLabel !== undefined && prop.afterLabel === filter.value);
    });
    if (!hit) return false;
  }
  if (filter.tag) {
    if (eventType !== "memo.created") return false;
    const memo = data.memo as { tags?: string[] } | undefined;
    const tags = Array.isArray(memo?.tags) ? memo.tags : [];
    if (!memoMatchesTag(tags, filter.tag)) return false;
  }
  return true;
}

export class WebhookManager {
  private readonly store: Store;
  private readonly retryDelaysMs: number[];
  private readonly timeoutMs: number;
  private readonly maxConsecutiveFailures: number;
  private readonly rateLimitPerMinute: number;
  private readonly policy: WebhookSecurityPolicy;
  private readonly getAllowPrivateNet?: () => boolean;
  private readonly isImportActive?: () => boolean;
  readonly sseHeartbeatMs: number;
  readonly maxAgentHop: number;
  private readonly fetchImpl: typeof fetch;
  private readonly lookupImpl?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  private defaultSiteUrl: string;

  private timer: ReturnType<typeof setTimeout> | undefined;
  private processing = false;
  private stopped = false;
  private readonly activeControllers = new Set<AbortController>();
  private readonly rateLog = new Map<string, number[]>();
  private readonly idleWaiters = new Set<() => void>();
  private readonly sseSubscribers = new Map<string, Set<SseSubscriber>>();
  rateLimitDrops = 0;
  agentHopSuppressed = 0;

  constructor(store: Store, options: WebhookManagerOptions = {}) {
    this.store = store;
    this.defaultSiteUrl = (options.siteUrl ?? "").replace(/\/+$/, "");
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxConsecutiveFailures = options.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
    this.rateLimitPerMinute = options.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT_PER_MIN;
    this.policy = {
      allowPrivateNet: options.allowPrivateNet,
      allowedHosts: options.allowedHosts,
    };
    this.getAllowPrivateNet = options.getAllowPrivateNet;
    this.isImportActive = options.isImportActive;
    this.sseHeartbeatMs = options.sseHeartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS;
    const envHop = Number(process.env.HEINOTE_MAX_AGENT_HOP);
    const configuredHop = options.maxAgentHop ?? (Number.isFinite(envHop) && envHop >= 1 ? Math.floor(envHop) : DEFAULT_MAX_AGENT_HOP);
    this.maxAgentHop = Math.max(1, configuredHop);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.lookupImpl = options.lookupImpl;

    // Recover any interrupted `delivering` rows from an unclean previous exit.
    if (this.store.db.isOpen && this.store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='webhook_deliveries'")) {
      this.store.db.prepare("UPDATE webhook_deliveries SET status='pending' WHERE status='delivering'").run();
    }
  }

  setDefaultSiteUrl(url: string): void {
    if (url && !this.defaultSiteUrl) {
      this.defaultSiteUrl = url.replace(/\/+$/, "");
    }
  }

  get securityPolicy(): WebhookSecurityPolicy {
    if (this.getAllowPrivateNet) {
      return { ...this.policy, allowPrivateNet: this.getAllowPrivateNet() };
    }
    return this.policy;
  }

  validateUrl(rawUrl: string): string {
    return validateWebhookUrl(rawUrl, this.securityPolicy);
  }

  start(): void {
    this.stopped = false;
    this.scheduleCheck(0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    for (const ctrl of this.activeControllers) {
      try { ctrl.abort(); } catch { /* ignore */ }
    }
    this.activeControllers.clear();
    for (const subs of [...this.sseSubscribers.values()]) {
      for (const sub of [...subs]) {
        try { sub.close(); } catch { /* ignore */ }
      }
    }
    this.sseSubscribers.clear();
    this.resolveIdleWaiters();
  }

  private hasMentionEventForMessage(tokenId: string, messageId: string): boolean {
    return Boolean(this.store.one(
      "SELECT 1 FROM agent_events WHERE event_type='chat.mention' AND target_token_id=? AND resource_id=? LIMIT 1",
      tokenId,
      messageId,
    ));
  }

  private materializeEventPayload(
    seq: number,
    base: StoredEventPayload,
    tokenId: string,
    agentName: string,
    ownerUserId: string,
  ): string {
    return JSON.stringify({
      event: base.event,
      eventId: seq,
      deliveryId: base.deliveryId || `evt_${seq}`,
      occurredAt: base.occurredAt,
      siteUrl: base.siteUrl,
      agent: {
        tokenId,
        name: agentName,
        ownerUserId,
      },
      data: base.data,
    });
  }

  private insertAgentEvent(params: {
    eventType: WebhookEventType;
    scope: string;
    actorUserId: string;
    actorTokenId: string | null;
    targetTokenId: string | null;
    resourceId: string;
    payload: StoredEventPayload;
    createdAt: string;
  }): number {
    const res = this.store.db.prepare(
      `INSERT INTO agent_events(
        event_type, scope, actor_user_id, actor_token_id, target_token_id, resource_id, payload_json, created_at
      ) VALUES(?,?,?,?,?,?,?,?)`,
    ).run(
      params.eventType,
      params.scope,
      params.actorUserId,
      params.actorTokenId,
      params.targetTokenId,
      params.resourceId,
      JSON.stringify(params.payload),
      params.createdAt,
    );
    return Number(res.lastInsertRowid);
  }

  subscribeStream(
    subscriber: SseSubscriber,
    lastEventId = 0,
  ): { unsubscribe: () => void; closedImmediately: boolean } {
    let totalStreams = 0;
    for (const group of this.sseSubscribers.values()) totalStreams += group.size;
    if (totalStreams >= MAX_GLOBAL_SSE_STREAMS) {
      fail(503, "当前站点实时事件流连接数已达上限，请稍后再试。", "too_many_streams");
    }
    let set = this.sseSubscribers.get(subscriber.tokenId);
    if (!set) {
      set = new Set();
      this.sseSubscribers.set(subscriber.tokenId, set);
    }
    if (set.size >= MAX_SSE_STREAMS_PER_TOKEN) {
      fail(429, `单个令牌最多同时建立 ${MAX_SSE_STREAMS_PER_TOKEN} 条实时事件流连接。`, "too_many_streams");
    }
    set.add(subscriber);
    const unsubscribe = () => {
      const current = this.sseSubscribers.get(subscriber.tokenId);
      if (!current) return;
      current.delete(subscriber);
      if (current.size === 0) this.sseSubscribers.delete(subscriber.tokenId);
    };

    let closedImmediately = false;
    if (lastEventId > 0 && this.store.db.isOpen) {
      const rows = this.store.all(
        `SELECT seq, event_type, scope, actor_user_id, actor_token_id, target_token_id, resource_id, payload_json, created_at
         FROM agent_events
         WHERE seq > ?
           AND (target_token_id IS NULL OR target_token_id = ?)
         ORDER BY seq ASC`,
        lastEventId,
        subscriber.tokenId,
      ) as AgentEventRow[];

      const matched: Array<{ seq: number; eventType: WebhookEventType; payloadJson: string }> = [];
      const replayedMentionMsgIds = new Set<string>();
      const wantsMention = subscriber.events.includes("chat.mention");

      const subscriberTokenRow = this.store.one("SELECT allowed_scopes FROM tokens WHERE id=?", subscriber.tokenId);
      const subscriberAllowedScopes = parseAllowedScopes(subscriberTokenRow?.allowed_scopes);

      for (const row of rows) {
        const eventType = String(row.event_type) as WebhookEventType;
        if (!subscriber.events.includes(eventType)) continue;
        // Anti-self-loop: a token never receives events for its own actions.
        if (row.actor_token_id && String(row.actor_token_id) === subscriber.tokenId) continue;
        // Shared-space trigger guard.
        if (String(row.actor_user_id) !== subscriber.userId && !subscriber.sharedTrigger) continue;
        // Live permission re-verification: revoked space membership or scope whitelist must not replay past space events.
        if (!this.hasScopeReadPermission(subscriber.userId, String(row.scope), subscriberAllowedScopes)) continue;

        const resourceId = String(row.resource_id);
        if (eventType === "chat.mention") {
          replayedMentionMsgIds.add(resourceId);
        } else if (eventType === "chat.message" && wantsMention) {
          if (replayedMentionMsgIds.has(resourceId) || this.hasMentionEventForMessage(subscriber.tokenId, resourceId)) {
            continue;
          }
        }

        let parsed: StoredEventPayload;
        try {
          parsed = JSON.parse(String(row.payload_json)) as StoredEventPayload;
        } catch {
          continue;
        }
        if (!matchesEventFilter(eventType, String(row.scope), subscriber.userId, parsed.data, subscriber.filter)) {
          continue;
        }

        const seq = Number(row.seq);
        const payloadJson = this.materializeEventPayload(
          seq,
          parsed,
          subscriber.tokenId,
          subscriber.agentName,
          subscriber.userId,
        );
        matched.push({ seq, eventType, payloadJson });
        if (subscriber.once) break;
      }

      if (matched.length > 0) {
        let toSend = matched;
        if (!subscriber.once && matched.length > MAX_SSE_REPLAY_EVENTS) {
          const dropped = matched.length - MAX_SSE_REPLAY_EVENTS;
          toSend = matched.slice(dropped);
          subscriber.writeTruncated?.({
            reason: "replay_limit",
            dropped,
            kept: toSend.length,
            firstSeq: toSend[0].seq,
            latestSeq: toSend[toSend.length - 1].seq,
          });
        }
        for (const rec of toSend) {
          subscriber.writeEvent(rec.seq, rec.eventType, rec.payloadJson);
          if (subscriber.once) {
            unsubscribe();
            subscriber.close();
            closedImmediately = true;
            break;
          }
        }
      }
    }
    return { unsubscribe, closedImmediately };
  }

  disconnectTokenStreams(tokenId: string): void {
    const subs = this.sseSubscribers.get(tokenId);
    if (!subs) return;
    this.sseSubscribers.delete(tokenId);
    for (const sub of [...subs]) {
      try { sub.close(); } catch { /* ignore */ }
    }
  }

  activeStreamCount(tokenId?: string): number {
    if (tokenId) return this.sseSubscribers.get(tokenId)?.size ?? 0;
    let total = 0;
    for (const set of this.sseSubscribers.values()) total += set.size;
    return total;
  }

  private resolveIdleWaiters(): void {
    if (this.processing) return;
    for (const resolve of [...this.idleWaiters]) {
      this.idleWaiters.delete(resolve);
      resolve();
    }
  }

  /** Test helper: resolves once no deliveries are pending/delivering (up to timeoutMs). */
  async waitForIdle(timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.stopped || !this.store.db.isOpen) return;
      const active = this.store.one(
        "SELECT COUNT(*) AS n FROM webhook_deliveries WHERE status IN ('pending','delivering')",
      );
      if (!this.processing && Number(active?.n ?? 0) === 0) return;
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          this.idleWaiters.delete(done);
          resolve();
        }, Math.min(40, Math.max(5, deadline - Date.now())));
        const done = () => {
          clearTimeout(t);
          resolve();
        };
        this.idleWaiters.add(done);
      });
    }
  }

  private hasScopeReadPermission(userId: string, canonicalScope: string, allowedScopes?: string[] | null): boolean {
    if (!canonicalScope) return true;
    if (allowedScopes != null) {
      const external = canonicalScope === `user:${userId}` ? "personal" : canonicalScope;
      if (!allowedScopes.includes(external)) return false;
    }
    if (canonicalScope === `user:${userId}`) return true;
    if (canonicalScope.startsWith("user:")) return false;
    return Boolean(this.store.one("SELECT 1 FROM members WHERE space_id=? AND user_id=?", canonicalScope, userId));
  }

  private resolveSpaceName(canonicalScope: string): string {
    if (canonicalScope.startsWith("user:")) return "个人空间";
    const row = this.store.one("SELECT name FROM spaces WHERE id=?", canonicalScope);
    return row ? String(row.name) : canonicalScope;
  }

  private consumeRateSlot(tokenId: string): boolean {
    const now = Date.now();
    const recent = (this.rateLog.get(tokenId) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS);
    if (recent.length >= this.rateLimitPerMinute) {
      this.rateLog.set(tokenId, recent);
      this.rateLimitDrops += 1;
      return false;
    }
    recent.push(now);
    this.rateLog.set(tokenId, recent);
    return true;
  }

  private pruneDeliveriesForToken(tokenId: string): void {
    this.store.db.prepare(
      `DELETE FROM webhook_deliveries
       WHERE token_id = ?
         AND id NOT IN (
           SELECT id FROM webhook_deliveries WHERE token_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
         )`,
    ).run(tokenId, tokenId, MAX_DELIVERIES_PER_TOKEN);
  }

  private buildRecentChatSnippet(canonicalScope: string, pageId: string, excludeMessageId: string) {
    const totalMessages = Number(
      this.store.one(
        "SELECT COUNT(*) AS n FROM page_messages WHERE scope=? AND page_id=?",
        canonicalScope,
        pageId,
      )?.n ?? 0,
    );
    const rows = this.store.all(
      `SELECT id, author_name, author_token_id, body, created_at
       FROM page_messages
       WHERE scope=? AND page_id=? AND id!=?
       ORDER BY created_at DESC, id DESC
       LIMIT 10`,
      canonicalScope,
      pageId,
      excludeMessageId,
    ) as Row[];
    const list: Array<{ id: string; author: string; isAgent: boolean; text: string; createdAt: string }> = [];
    let used = 0;
    for (const r of rows) {
      const text = formatChatPlainText(
        String(r.body || ""),
        () => null,
        (_uid, fb) => fb || "用户",
        (_tid, fb) => fb || "Agent",
      ).slice(0, 500);
      if (list.length > 0 && used + text.length > 4000) break;
      used += text.length;
      list.push({
        id: String(r.id),
        author: String(r.author_name || "用户"),
        isAgent: Boolean(r.author_token_id),
        text,
        createdAt: String(r.created_at || ""),
      });
    }
    list.reverse();
    return { totalMessages, recentMessages: list };
  }

  private buildChatEventData(params: {
    input: ChatWebhookEventInput;
    trigger: "mention" | "reply" | "message";
    externalScope: string;
    spaceName: string;
    pageUrl: string;
  }): Record<string, unknown> {
    const { input, trigger, externalScope, spaceName, pageUrl } = params;
    const chatContext = trigger === "mention" || trigger === "reply"
      ? this.buildRecentChatSnippet(input.canonicalScope, input.pageId, input.message.id)
      : null;
    return {
      trigger,
      senderIsAgent: Boolean(input.senderTokenId),
      agentHop: input.agentHop ?? 0,
      scope: externalScope,
      spaceName,
      page: {
        id: input.pageId,
        title: input.pageTitle || "Untitled",
        kind: input.pageKind,
        url: pageUrl,
      },
      message: {
        id: input.message.id,
        body: input.message.body,
        plainText: input.message.plainText,
        createdAt: input.message.createdAt,
        author: {
          userId: input.message.author.userId,
          name: input.message.author.name,
          isAgent: input.message.author.isAgent,
          tokenId: input.message.author.tokenId ?? null,
        },
        replyTo: input.message.replyTo,
        quote: input.message.quoteBlockId
          ? {
            blockId: input.message.quoteBlockId,
            preview: input.message.quotePreview,
            snapshot: input.message.quoteSnapshot ?? null,
          }
          : null,
        attachments: input.message.attachments.map((att) => ({
          name: att.name,
          type: att.type,
          size: att.size,
          path: att.path,
        })),
      },
      ...(chatContext ? {
        chatContext: {
          totalMessages: chatContext.totalMessages,
          recentMessages: chatContext.recentMessages,
        },
      } : {}),
      contextHints: {
        messagesEndpoint: `/api/v1/pages/${encodeURIComponent(input.pageId)}/messages?around=${encodeURIComponent(input.message.id)}`,
        markdownEndpoint: `/api/v1/pages/${encodeURIComponent(input.pageId)}/markdown`,
        replyEndpoint: `/api/v1/pages/${encodeURIComponent(input.pageId)}/messages`,
      },
    };
  }

  private buildChatEventPayload(params: {
    input: ChatWebhookEventInput;
    eventType: WebhookEventType;
    trigger: "mention" | "reply" | "message";
    deliveryId: string;
    createdAt: string;
    siteUrl: string;
    externalScope: string;
    spaceName: string;
    pageUrl: string;
    tokenId: string;
    agentName: string;
    ownerUserId: string;
  }) {
    const { input, eventType, trigger, deliveryId, createdAt, siteUrl, externalScope, spaceName, pageUrl, tokenId, agentName, ownerUserId } = params;
    return {
      event: eventType,
      deliveryId,
      occurredAt: input.message.createdAt || createdAt,
      siteUrl,
      agent: {
        tokenId,
        name: agentName,
        ownerUserId,
      },
      data: this.buildChatEventData({ input, trigger, externalScope, spaceName, pageUrl }),
    };
  }

  private dispatchStoredEventToStreams(params: {
    seq: number;
    eventType: WebhookEventType;
    canonicalScope: string;
    actorUserId: string;
    actorTokenId: string | null;
    targetTokenId: string | null;
    payload: StoredEventPayload;
    skipSubscribers?: ReadonlySet<SseSubscriber>;
    notifiedSubscribers?: Set<SseSubscriber>;
  }): void {
    if (this.sseSubscribers.size === 0) return;
    const { seq, eventType, canonicalScope, actorUserId, actorTokenId, targetTokenId, payload, skipSubscribers, notifiedSubscribers } = params;

    const entries: Array<[string, Set<SseSubscriber>]> = targetTokenId
      ? (() => {
        const subs = this.sseSubscribers.get(targetTokenId);
        return subs ? [[targetTokenId, subs]] : [];
      })()
      : [...this.sseSubscribers.entries()];

    for (const [tokenId, subs] of entries) {
      if (subs.size === 0) continue;
      if (actorTokenId && actorTokenId === tokenId) continue;

      const tokenRow = this.store.one(
        "SELECT id, user_id, name, display_name, allowed_scopes FROM tokens WHERE id=?",
        tokenId,
      );
      if (!tokenRow) {
        this.disconnectTokenStreams(tokenId);
        continue;
      }
      const ownerUserId = String(tokenRow.user_id);
      if (!this.hasScopeReadPermission(ownerUserId, canonicalScope, parseAllowedScopes(tokenRow.allowed_scopes))) continue;

      const triggeredByOther = actorUserId !== ownerUserId;
      const agentName = String(tokenRow.display_name || tokenRow.name);
      let payloadJson: string | null = null;

      for (const sub of [...subs]) {
        if (skipSubscribers?.has(sub)) continue;
        if (triggeredByOther && !sub.sharedTrigger) continue;
        if (!sub.events.includes(eventType)) continue;
        if (!matchesEventFilter(eventType, canonicalScope, ownerUserId, payload.data, sub.filter)) continue;

        if (!payloadJson) {
          payloadJson = this.materializeEventPayload(seq, payload, tokenId, agentName, ownerUserId);
        }
        try {
          sub.writeEvent(seq, eventType, payloadJson);
          notifiedSubscribers?.add(sub);
          if (sub.once) {
            subs.delete(sub);
            sub.close();
          }
        } catch {
          subs.delete(sub);
          try { sub.close(); } catch { /* ignore */ }
        }
      }
      if (subs.size === 0) this.sseSubscribers.delete(tokenId);
    }
  }

  private queryWebhookCandidates(canonicalScope: string): TokenWebhookRow[] {
    if (canonicalScope.startsWith("user:")) {
      const ownerId = canonicalScope.slice("user:".length);
      return this.store.all(
        `SELECT id, user_id, name, display_name, allowed_scopes, webhook_url, webhook_secret, webhook_events,
                webhook_enabled, webhook_shared_trigger, webhook_fail_count, webhook_paused_reason,
                webhook_last_status, webhook_last_at
         FROM tokens
         WHERE user_id = ?
           AND webhook_enabled = 1
           AND webhook_url IS NOT NULL AND webhook_url != ''
           AND webhook_secret IS NOT NULL AND webhook_secret != ''`,
        ownerId,
      ) as TokenWebhookRow[];
    }
    return this.store.all(
      `SELECT t.id, t.user_id, t.name, t.display_name, t.allowed_scopes, t.webhook_url, t.webhook_secret, t.webhook_events,
              t.webhook_enabled, t.webhook_shared_trigger, t.webhook_fail_count, t.webhook_paused_reason,
              t.webhook_last_status, t.webhook_last_at
       FROM tokens t
       JOIN members m ON m.user_id = t.user_id AND m.space_id = ?
       WHERE t.webhook_enabled = 1
         AND t.webhook_url IS NOT NULL AND t.webhook_url != ''
         AND t.webhook_secret IS NOT NULL AND t.webhook_secret != ''`,
      canonicalScope,
    ) as TokenWebhookRow[];
  }

  private enqueueGenericWebhookDeliveries(params: {
    eventType: WebhookEventType;
    canonicalScope: string;
    pageId: string;
    actorUserId: string;
    actorTokenId: string | null;
    occurredAt: string;
    createdAt: string;
    siteUrl: string;
    data: Record<string, unknown>;
  }): string[] {
    const candidates = this.queryWebhookCandidates(params.canonicalScope);
    if (!candidates.length) return [];

    const enqueuedIds: string[] = [];
    const nowMs = Date.now();
    for (const token of candidates) {
      const tokenId = String(token.id);
      const ownerUserId = String(token.user_id);
      if (params.actorTokenId && params.actorTokenId === tokenId) continue;
      if (!this.hasScopeReadPermission(ownerUserId, params.canonicalScope, parseAllowedScopes(token.allowed_scopes))) continue;
      if (params.actorUserId !== ownerUserId && Number(token.webhook_shared_trigger ?? 1) === 0) continue;

      const events = parseWebhookEvents(token.webhook_events);
      if (!events.includes(params.eventType)) continue;
      if (!this.consumeRateSlot(tokenId)) continue;

      const deliveryId = `dlv_${id().replace(/-/g, "")}`;
      const payload = {
        event: params.eventType,
        deliveryId,
        occurredAt: params.occurredAt,
        siteUrl: params.siteUrl,
        agent: {
          tokenId,
          name: String(token.display_name || token.name),
          ownerUserId,
        },
        data: params.data,
      };
      this.store.db.prepare(
        `INSERT INTO webhook_deliveries(
          id, token_id, event_type, scope, page_id, message_id, target_url, payload_json,
          status, attempts, next_attempt_at, created_at
        ) VALUES(?,?,?,?,?,NULL,?,?,'pending',0,?,?)`,
      ).run(
        deliveryId,
        tokenId,
        params.eventType,
        params.canonicalScope,
        params.pageId,
        String(token.webhook_url),
        JSON.stringify(payload),
        nowMs,
        params.createdAt,
      );
      this.pruneDeliveriesForToken(tokenId);
      enqueuedIds.push(deliveryId);
    }

    if (enqueuedIds.length) {
      this.scheduleCheck(0);
    }
    return enqueuedIds;
  }

  /** Layer 1 + 2: Normalize a workspace chat message event, persist to
   *  `agent_events`, fan out to live SSE streams and enqueue asynchronous
   *  Webhook deliveries. */
  enqueueChatMessageEvent(input: ChatWebhookEventInput): string[] {
    if (this.stopped || !this.store.db.isOpen) return [];
    // Public external messages never trigger internal Agent webhooks or streams.
    if (input.source === "public") return [];
    // ITEM-86: Anti-cross-agent ping-pong circuit breaker. The message is already
    // stored and shown in the UI, but wakeup dispatch stops once consecutive
    // agent hops reach `maxAgentHop`.
    const hop = input.agentHop ?? 0;
    if (input.senderTokenId && hop >= this.maxAgentHop) {
      this.agentHopSuppressed += 1;
      return [];
    }

    const mentionedSet = new Set(input.mentionedAgentTokenIds);
    const externalScope = input.canonicalScope.startsWith("user:") ? "personal" : input.canonicalScope;
    const spaceName = this.resolveSpaceName(input.canonicalScope);
    const siteUrl = (input.siteUrlOverride ?? this.defaultSiteUrl).replace(/\/+$/, "");
    const pagePath = `/?page=${encodeURIComponent(input.pageId)}&chat=${encodeURIComponent(input.message.id)}`;
    const pageUrl = siteUrl ? `${siteUrl}${pagePath}` : pagePath;
    const createdAt = nowIso();
    const occurredAt = input.message.createdAt || createdAt;

    // Persist mention/reply targeted events first so replay order prioritizes `chat.mention`.
    const mentionTargets = new Map<string, "mention" | "reply">();
    for (const tokenId of mentionedSet) {
      if (input.senderTokenId && input.senderTokenId === tokenId) continue;
      mentionTargets.set(tokenId, "mention");
    }
    if (input.replyToTokenId && !mentionTargets.has(input.replyToTokenId) && input.senderTokenId !== input.replyToTokenId) {
      mentionTargets.set(input.replyToTokenId, "reply");
    }

    const notifiedSubscribers = new Set<SseSubscriber>();
    for (const [targetTokenId, trigger] of mentionTargets.entries()) {
      const storedPayload: StoredEventPayload = {
        event: "chat.mention",
        deliveryId: `evt_${id().replace(/-/g, "")}`,
        occurredAt,
        siteUrl,
        data: this.buildChatEventData({ input, trigger, externalScope, spaceName, pageUrl }),
      };
      const seq = this.insertAgentEvent({
        eventType: "chat.mention",
        scope: input.canonicalScope,
        actorUserId: input.senderUserId,
        actorTokenId: input.senderTokenId,
        targetTokenId,
        resourceId: input.message.id,
        payload: storedPayload,
        createdAt,
      });
      this.dispatchStoredEventToStreams({
        seq,
        eventType: "chat.mention",
        canonicalScope: input.canonicalScope,
        actorUserId: input.senderUserId,
        actorTokenId: input.senderTokenId,
        targetTokenId,
        payload: storedPayload,
        notifiedSubscribers,
      });
    }

    const broadcastPayload: StoredEventPayload = {
      event: "chat.message",
      deliveryId: `evt_${id().replace(/-/g, "")}`,
      occurredAt,
      siteUrl,
      data: this.buildChatEventData({ input, trigger: "message", externalScope, spaceName, pageUrl }),
    };
    const broadcastSeq = this.insertAgentEvent({
      eventType: "chat.message",
      scope: input.canonicalScope,
      actorUserId: input.senderUserId,
      actorTokenId: input.senderTokenId,
      targetTokenId: null,
      resourceId: input.message.id,
      payload: broadcastPayload,
      createdAt,
    });
    this.dispatchStoredEventToStreams({
      seq: broadcastSeq,
      eventType: "chat.message",
      canonicalScope: input.canonicalScope,
      actorUserId: input.senderUserId,
      actorTokenId: input.senderTokenId,
      targetTokenId: null,
      payload: broadcastPayload,
      skipSubscribers: notifiedSubscribers,
    });

    const candidates = this.queryWebhookCandidates(input.canonicalScope);
    if (!candidates.length) return [];

    const enqueuedIds: string[] = [];
    const nowMs = Date.now();

    for (const token of candidates) {
      const tokenId = String(token.id);
      const ownerUserId = String(token.user_id);

      // Anti-self-loop: a token never receives webhooks for its own messages.
      if (input.senderTokenId && input.senderTokenId === tokenId) continue;
      if (!this.hasScopeReadPermission(ownerUserId, input.canonicalScope, parseAllowedScopes(token.allowed_scopes))) continue;

      // Shared-space trigger guard: if triggered by another user, require sharedTrigger=1.
      if (input.senderUserId !== ownerUserId && Number(token.webhook_shared_trigger ?? 1) === 0) {
        continue;
      }

      const events = parseWebhookEvents(token.webhook_events);
      const isMention = mentionedSet.has(tokenId);
      const isReply = Boolean(input.replyToTokenId && input.replyToTokenId === tokenId);

      let eventType: WebhookEventType | null = null;
      let trigger: "mention" | "reply" | "message" | null = null;

      if ((isMention || isReply) && events.includes("chat.mention")) {
        eventType = "chat.mention";
        trigger = isMention ? "mention" : "reply";
      } else if (events.includes("chat.message")) {
        eventType = "chat.message";
        trigger = "message";
      }

      if (!eventType || !trigger) continue;

      if (!this.consumeRateSlot(tokenId)) {
        continue;
      }

      const deliveryId = `dlv_${id().replace(/-/g, "")}`;
      const payload = this.buildChatEventPayload({
        input,
        eventType,
        trigger,
        deliveryId,
        createdAt,
        siteUrl,
        externalScope,
        spaceName,
        pageUrl,
        tokenId,
        agentName: String(token.display_name || token.name),
        ownerUserId,
      });

      this.store.db.prepare(
        `INSERT INTO webhook_deliveries(
          id, token_id, event_type, scope, page_id, message_id, target_url, payload_json,
          status, attempts, next_attempt_at, created_at
        ) VALUES(?,?,?,?,?,?,?,?,'pending',0,?,?)`,
      ).run(
        deliveryId,
        tokenId,
        eventType,
        input.canonicalScope,
        input.pageId,
        input.message.id,
        String(token.webhook_url),
        JSON.stringify(payload),
        nowMs,
        createdAt,
      );
      this.pruneDeliveriesForToken(tokenId);
      enqueuedIds.push(deliveryId);
    }

    if (enqueuedIds.length) {
      this.scheduleCheck(0);
    }
    return enqueuedIds;
  }

  /** Unified page-mutation trigger for database rows, memos, and todos across
   *  browser edits, REST API writes, and MCP tool mutations. */
  enqueuePageMutationEvent(change: PageMutationEvent): void {
    if (this.stopped || !this.store.db.isOpen || this.isImportActive?.()) return;
    const { scope, pageId, previous, next, actor } = change;
    if (!next || next.archived || next.purging) return;

    const externalScope = scope.startsWith("user:") ? "personal" : scope;
    const spaceName = this.resolveSpaceName(scope);
    const siteUrl = this.defaultSiteUrl;
    const createdAt = nowIso();
    const actorUserId = actor.user.id;
    const actorTokenId = actor.tokenId ?? null;
    const actorDto = {
      userId: actor.user.id,
      name: actor.displayName ?? actor.user.displayName,
      isAgent: Boolean(actor.tokenId),
      tokenId: actorTokenId,
    };
    const pageUrlOf = (idVal: string) => {
      const p = `/?page=${encodeURIComponent(idVal)}`;
      return siteUrl ? `${siteUrl}${p}` : p;
    };

    const emit = (eventType: WebhookEventType, data: Record<string, unknown>, occurredAt = createdAt) => {
      const storedPayload: StoredEventPayload = {
        event: eventType,
        deliveryId: `evt_${id().replace(/-/g, "")}`,
        occurredAt,
        siteUrl,
        data,
      };
      const seq = this.insertAgentEvent({
        eventType,
        scope,
        actorUserId,
        actorTokenId,
        targetTokenId: null,
        resourceId: pageId,
        payload: storedPayload,
        createdAt,
      });
      this.dispatchStoredEventToStreams({
        seq,
        eventType,
        canonicalScope: scope,
        actorUserId,
        actorTokenId,
        targetTokenId: null,
        payload: storedPayload,
      });
      this.enqueueGenericWebhookDeliveries({
        eventType,
        canonicalScope: scope,
        pageId,
        actorUserId,
        actorTokenId,
        occurredAt,
        createdAt,
        siteUrl,
        data,
      });
    };

    if (next.kind === "memo") {
      if (!previous) {
        const { text, tags } = extractMemoPlainTextAndTags(this.store, scope, pageId, next);
        emit(
          "memo.created",
          {
            scope: externalScope,
            spaceName,
            memo: {
              id: pageId,
              parentId: typeof next.parent_id === "string" && next.parent_id ? next.parent_id : null,
              text,
              tags,
              url: pageUrlOf(pageId),
            },
            actor: actorDto,
            contextHints: {
              memoEndpoint: `/api/v1/memos/${encodeURIComponent(pageId)}`,
            },
          },
          typeof next.created_at === "string" ? next.created_at : createdAt,
        );
      }
      return;
    }

    if (next.kind === "todo") {
      const title = extractPageTitle(next) || "Untitled";
      const completedAt = typeof next.completed_at === "string" && next.completed_at ? next.completed_at : null;
      const linkedPageIds = Array.isArray(next.linked_page_ids)
        ? next.linked_page_ids.filter((v): v is string => typeof v === "string")
        : [];
      const todoDto = {
        id: pageId,
        title,
        completed: Boolean(completedAt),
        completedAt,
        pinned: Boolean(next.pinned),
        color: typeof next.color === "string" && next.color ? next.color : null,
        linkedPageIds,
        url: pageUrlOf(pageId),
      };
      if (!previous) {
        emit(
          "todo.created",
          {
            scope: externalScope,
            spaceName,
            todo: todoDto,
            actor: actorDto,
            contextHints: {
              todoEndpoint: `/api/v1/todos/${encodeURIComponent(pageId)}`,
            },
          },
          typeof next.created_at === "string" ? next.created_at : createdAt,
        );
      } else if (!previous.completed_at && completedAt) {
        emit(
          "todo.completed",
          {
            scope: externalScope,
            spaceName,
            todo: todoDto,
            actor: actorDto,
            contextHints: {
              todoEndpoint: `/api/v1/todos/${encodeURIComponent(pageId)}`,
            },
          },
          completedAt,
        );
      }
      return;
    }

    if (typeof next.parent_id === "string" && next.parent_id) {
      const parent = this.store.record(scope, "pages", next.parent_id);
      if (parent?.kind !== "database") return;

      const dbConfig = (parent.database && typeof parent.database === "object")
        ? (parent.database as { properties?: Row[] })
        : {};
      const propDefs = Array.isArray(dbConfig.properties) ? dbConfig.properties : [];
      const propById = new Map<string, Row>();
      for (const def of propDefs) {
        if (typeof def.id === "string") propById.set(def.id, def);
      }

      const prevProps = (previous?.properties && typeof previous.properties === "object")
        ? (previous.properties as Record<string, unknown>)
        : {};
      const nextProps = (next.properties && typeof next.properties === "object")
        ? (next.properties as Record<string, unknown>)
        : {};

      const propKeys = new Set([...Object.keys(prevProps), ...Object.keys(nextProps)]);
      const changedProperties: ChangedProperty[] = [];
      const properties: Record<string, string> = {};
      const namedProperties: Record<string, string> = {};

      for (const [key, rawVal] of Object.entries(nextProps)) {
        const strVal = rawVal == null ? "" : String(rawVal);
        properties[key] = strVal;
        const def = propById.get(key);
        const name = def && typeof def.name === "string" && def.name.trim() ? def.name : key;
        namedProperties[name] = strVal;
      }

      for (const key of propKeys) {
        const before = prevProps[key] == null ? "" : String(prevProps[key]);
        const after = nextProps[key] == null ? "" : String(nextProps[key]);
        if (!previous) {
          if (!after) continue;
        } else if (before === after) {
          continue;
        }
        const def = propById.get(key);
        const name = def && typeof def.name === "string" && def.name.trim() ? def.name : key;
        const type = def && typeof def.type === "string" ? def.type : "text";
        const beforeLabel = statusOptionLabel(def, before);
        const afterLabel = statusOptionLabel(def, after);
        changedProperties.push({
          id: key,
          name,
          type,
          before: previous ? before : "",
          after,
          ...(beforeLabel ? { beforeLabel } : {}),
          ...(afterLabel ? { afterLabel } : {}),
        });
      }

      const prevTitle = extractPageTitle(previous);
      const nextTitle = extractPageTitle(next);
      const titleChanged = Boolean(previous) && prevTitle !== nextTitle;
      if (previous && !titleChanged && changedProperties.length === 0) {
        return;
      }

      const eventType: WebhookEventType = previous ? "database.row.updated" : "database.row.created";
      const dbTitle = extractPageTitle(parent) || "Untitled";
      emit(
        eventType,
        {
          scope: externalScope,
          spaceName,
          database: {
            id: next.parent_id,
            title: dbTitle,
            url: pageUrlOf(next.parent_id),
          },
          row: {
            id: pageId,
            title: nextTitle || "Untitled",
            url: pageUrlOf(pageId),
            properties,
            namedProperties,
          },
          changedProperties,
          titleChanged,
          actor: actorDto,
          contextHints: {
            rowEndpoint: `/api/v1/pages/${encodeURIComponent(pageId)}`,
            databaseEndpoint: `/api/v1/databases/${encodeURIComponent(next.parent_id)}`,
          },
        },
        typeof next.updated_at === "string" ? next.updated_at : createdAt,
      );
    }
  }

  /** Synchronously send a `ping` test delivery and record the outcome in `webhook_deliveries`. */
  async sendTestPing(tokenId: string, siteUrlOverride?: string): Promise<WebhookPingResult> {
    const token = this.store.one(
      `SELECT id, user_id, name, display_name, webhook_url, webhook_secret, webhook_events,
              webhook_enabled, webhook_shared_trigger, webhook_fail_count, webhook_paused_reason,
              webhook_last_status, webhook_last_at
       FROM tokens WHERE id=?`,
      tokenId,
    ) as TokenWebhookRow | undefined;
    if (!token) fail(404, "令牌不存在。", "not_found");
    if (!token.webhook_url || !token.webhook_secret) {
      fail(400, "该令牌尚未配置 Webhook 地址。", "webhook_not_configured");
    }

    const deliveryId = `dlv_${id().replace(/-/g, "")}`;
    const createdAt = nowIso();
    const siteUrl = (siteUrlOverride ?? this.defaultSiteUrl).replace(/\/+$/, "");
    const payload = {
      event: "ping",
      deliveryId,
      occurredAt: createdAt,
      siteUrl,
      agent: {
        tokenId,
        name: String(token.display_name || token.name),
        ownerUserId: String(token.user_id),
      },
      data: {
        message: "ok",
      },
    };
    const rawBody = JSON.stringify(payload);
    this.store.db.prepare(
      `INSERT INTO webhook_deliveries(
        id, token_id, event_type, scope, page_id, message_id, target_url, payload_json,
        status, attempts, next_attempt_at, created_at
      ) VALUES(?,?,'ping','','',NULL,?,?,'delivering',1,?,?)`,
    ).run(deliveryId, tokenId, String(token.webhook_url), rawBody, Date.now(), createdAt);
    this.pruneDeliveriesForToken(tokenId);

    const outcome = await this.performHttpPost(
      String(token.webhook_url),
      String(token.webhook_secret),
      "ping",
      deliveryId,
      tokenId,
      rawBody,
    );

    const completedAt = nowIso();
    if (this.store.db.isOpen) {
      this.store.db.prepare(
        `UPDATE webhook_deliveries
         SET status=?, http_status=?, duration_ms=?, error_message=?, response_excerpt=?, completed_at=?
         WHERE id=?`,
      ).run(
        outcome.ok ? "delivered" : "failed",
        outcome.httpStatus,
        outcome.durationMs,
        outcome.error,
        outcome.responseExcerpt,
        completedAt,
        deliveryId,
      );
      this.store.db.prepare(
        "UPDATE tokens SET webhook_last_status=?, webhook_last_at=? WHERE id=?",
      ).run(outcome.httpStatus, completedAt, tokenId);
    }

    return {
      ok: outcome.ok,
      deliveryId,
      httpStatus: outcome.httpStatus,
      durationMs: outcome.durationMs,
      error: outcome.error,
      responseExcerpt: outcome.responseExcerpt,
    };
  }

  listDeliveries(tokenId: string, limit = 20): WebhookDeliveryDto[] {
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), MAX_DELIVERIES_PER_TOKEN);
    const rows = this.store.all(
      "SELECT * FROM webhook_deliveries WHERE token_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?",
      tokenId,
      safeLimit,
    ) as DeliveryRow[];
    return rows.map(deliveryDto);
  }

  retryDelivery(tokenId: string, deliveryId: string): WebhookDeliveryDto {
    const row = this.store.one(
      "SELECT * FROM webhook_deliveries WHERE id=? AND token_id=?",
      deliveryId,
      tokenId,
    ) as DeliveryRow | undefined;
    if (!row) fail(404, "投递记录不存在。", "not_found");
    const token = this.store.one("SELECT webhook_url, webhook_secret FROM tokens WHERE id=?", tokenId);
    if (!token?.webhook_url || !token?.webhook_secret) {
      fail(400, "令牌未配置有效的 Webhook。", "webhook_not_configured");
    }
    this.store.db.prepare(
      `UPDATE webhook_deliveries
       SET status='pending', attempts=0, next_attempt_at=?, target_url=?, error_message=NULL, completed_at=NULL
       WHERE id=? AND token_id=?`,
    ).run(Date.now(), String(token.webhook_url), deliveryId, tokenId);
    this.scheduleCheck(0);
    const updated = this.store.one("SELECT * FROM webhook_deliveries WHERE id=?", deliveryId) as DeliveryRow;
    return deliveryDto(updated);
  }

  cancelDeliveriesForToken(tokenId: string): void {
    if (!this.store.db.isOpen) return;
    this.store.db.prepare("DELETE FROM webhook_deliveries WHERE token_id=?").run(tokenId);
  }

  private scheduleCheck(delayMs: number): void {
    if (this.stopped || !this.store.db.isOpen) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const clamped = Math.max(0, Math.min(delayMs, 60_000));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.drainDue();
    }, clamped);
    this.timer.unref();
  }

  private async drainDue(): Promise<void> {
    if (this.stopped || this.processing || !this.store.db.isOpen) return;
    this.processing = true;
    try {
      while (!this.stopped && this.store.db.isOpen) {
        const due = this.store.one(
          "SELECT * FROM webhook_deliveries WHERE status='pending' AND next_attempt_at <= ? ORDER BY next_attempt_at ASC, rowid ASC LIMIT 1",
          Date.now(),
        ) as DeliveryRow | undefined;
        if (!due) break;
        await this.deliverOne(due);
      }
      if (!this.stopped && this.store.db.isOpen) {
        const nextRow = this.store.one(
          "SELECT MIN(next_attempt_at) AS next_at FROM webhook_deliveries WHERE status='pending'",
        );
        if (nextRow?.next_at != null) {
          const wait = Math.max(10, Number(nextRow.next_at) - Date.now());
          this.scheduleCheck(wait);
        }
      }
    } catch (err) {
      if (!this.stopped && this.store.db.isOpen) {
        console.error("webhooks: 投递循环异常", err);
      }
    } finally {
      this.processing = false;
      this.resolveIdleWaiters();
    }
  }

  private async deliverOne(row: DeliveryRow): Promise<void> {
    const deliveryId = String(row.id);
    const tokenId = String(row.token_id);
    const nextAttempt = Number(row.attempts ?? 0) + 1;

    // Atomically claim the row for delivery.
    const claimed = this.store.db.prepare(
      "UPDATE webhook_deliveries SET status='delivering', attempts=? WHERE id=? AND status='pending'",
    ).run(nextAttempt, deliveryId);
    if (Number(claimed.changes) === 0) return;

    // Pre-send live check: token still alive, enabled, and still authorized for scope.
    const token = this.store.one(
      `SELECT id, user_id, webhook_url, webhook_secret, webhook_enabled, webhook_fail_count
       FROM tokens WHERE id=?`,
      tokenId,
    ) as TokenWebhookRow | undefined;

    if (!token || !token.webhook_url || !token.webhook_secret || Number(token.webhook_enabled ?? 0) !== 1) {
      this.markCancelled(deliveryId, "令牌已撤销、暂停或已清空 Webhook");
      return;
    }

    const canonicalScope = String(row.scope ?? "");
    if (row.event_type !== "ping" && canonicalScope && !this.hasScopeReadPermission(String(token.user_id), canonicalScope)) {
      this.markCancelled(deliveryId, "令牌所属账号已失去该空间访问权限");
      return;
    }

    const targetUrl = String(token.webhook_url);
    const outcome = await this.performHttpPost(
      targetUrl,
      String(token.webhook_secret),
      String(row.event_type) as WebhookDispatchEvent,
      deliveryId,
      tokenId,
      String(row.payload_json),
    );

    if (!this.store.db.isOpen) return;

    // Re-check token still exists before writing final status (may have been revoked mid-flight).
    const stillExists = this.store.one("SELECT id, webhook_fail_count FROM tokens WHERE id=?", tokenId);
    if (!stillExists) return;

    const doneAt = nowIso();
    if (outcome.ok) {
      this.store.db.prepare(
        `UPDATE webhook_deliveries
         SET status='delivered', target_url=?, http_status=?, duration_ms=?, error_message=NULL,
             response_excerpt=?, completed_at=?
         WHERE id=?`,
      ).run(targetUrl, outcome.httpStatus, outcome.durationMs, outcome.responseExcerpt, doneAt, deliveryId);
      this.store.db.prepare(
        `UPDATE tokens
         SET webhook_fail_count=0, webhook_paused_reason=NULL, webhook_last_status=?, webhook_last_at=?
         WHERE id=?`,
      ).run(outcome.httpStatus, doneAt, tokenId);
      return;
    }

    const shouldRetry = !outcome.ssrfBlocked
      && outcome.httpStatus !== 410
      && nextAttempt <= this.retryDelaysMs.length;

    if (shouldRetry) {
      const delayMs = this.retryDelaysMs[nextAttempt - 1] ?? 120_000;
      this.store.db.prepare(
        `UPDATE webhook_deliveries
         SET status='pending', target_url=?, next_attempt_at=?, http_status=?, duration_ms=?,
             error_message=?, response_excerpt=?
         WHERE id=?`,
      ).run(
        targetUrl,
        Date.now() + delayMs,
        outcome.httpStatus,
        outcome.durationMs,
        outcome.error,
        outcome.responseExcerpt,
        deliveryId,
      );
      return;
    }

    // Terminal failure: mark failed and increment consecutive failure counter.
    this.store.db.prepare(
      `UPDATE webhook_deliveries
       SET status='failed', target_url=?, http_status=?, duration_ms=?,
           error_message=?, response_excerpt=?, completed_at=?
       WHERE id=?`,
    ).run(targetUrl, outcome.httpStatus, outcome.durationMs, outcome.error, outcome.responseExcerpt, doneAt, deliveryId);

    const nextFailCount = Number(stillExists.webhook_fail_count ?? 0) + 1;
    if (nextFailCount >= this.maxConsecutiveFailures) {
      this.store.db.prepare(
        `UPDATE tokens
         SET webhook_fail_count=?, webhook_enabled=0, webhook_paused_reason=?,
             webhook_last_status=?, webhook_last_at=?
         WHERE id=?`,
      ).run(
        nextFailCount,
        `连续投递失败 ${nextFailCount} 次，已自动暂停`,
        outcome.httpStatus,
        doneAt,
        tokenId,
      );
    } else {
      this.store.db.prepare(
        `UPDATE tokens
         SET webhook_fail_count=?, webhook_last_status=?, webhook_last_at=?
         WHERE id=?`,
      ).run(nextFailCount, outcome.httpStatus, doneAt, tokenId);
    }
  }

  private markCancelled(deliveryId: string, reason: string): void {
    if (!this.store.db.isOpen) return;
    this.store.db.prepare(
      "UPDATE webhook_deliveries SET status='cancelled', error_message=?, completed_at=? WHERE id=?",
    ).run(reason, nowIso(), deliveryId);
  }

  private async performHttpPost(
    targetUrl: string,
    webhookSecret: string,
    eventType: WebhookDispatchEvent,
    deliveryId: string,
    tokenId: string,
    rawBody: string,
  ): Promise<{
    ok: boolean;
    httpStatus: number | null;
    durationMs: number;
    error: string | null;
    responseExcerpt: string | null;
    ssrfBlocked?: boolean;
  }> {
    const started = Date.now();
    try {
      await verifyTargetHostBeforeSend(targetUrl, this.securityPolicy, this.lookupImpl);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      return {
        ok: false,
        httpStatus: null,
        durationMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
        responseExcerpt: null,
        ssrfBlocked: code === "webhook_ssrf_blocked" || code === "invalid_webhook_url",
      };
    }

    const timestamp = Math.floor(Date.now() / 1000);
    const signature = signWebhookPayload(webhookSecret, timestamp, rawBody);
    const controller = new AbortController();
    this.activeControllers.add(controller);
    const timer = setTimeout(() => controller.abort(new Error("timeout")), this.timeoutMs);

    try {
      const response = await this.fetchImpl(targetUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "User-Agent": "HeiNote-Webhook/1.0",
          "X-HeiNote-Event": eventType,
          "X-HeiNote-Delivery": deliveryId,
          "X-HeiNote-Timestamp": String(timestamp),
          "X-HeiNote-Signature": signature,
          "X-HeiNote-Token-Id": tokenId,
        },
        body: rawBody,
        redirect: "error",
        signal: controller.signal,
      });

      const durationMs = Date.now() - started;
      let excerpt: string | null = null;
      try {
        const text = await readTextWithLimit(response, MAX_WEBHOOK_RESPONSE_READ_BYTES);
        excerpt = text ? text.slice(0, MAX_RESPONSE_EXCERPT) : null;
      } catch {
        excerpt = null;
      }

      if (response.status >= 200 && response.status < 300) {
        return { ok: true, httpStatus: response.status, durationMs, error: null, responseExcerpt: excerpt };
      }
      if (response.status >= 300 && response.status < 400) {
        return {
          ok: false,
          httpStatus: response.status,
          durationMs,
          error: `目标返回重定向（HTTP ${response.status}），安全策略禁止跟随重定向`,
          responseExcerpt: excerpt,
        };
      }
      return {
        ok: false,
        httpStatus: response.status,
        durationMs,
        error: `目标返回 HTTP ${response.status}`,
        responseExcerpt: excerpt,
      };
    } catch (err) {
      const durationMs = Date.now() - started;
      const isAbort = controller.signal.aborted;
      const rawMsg = err instanceof Error ? err.message : String(err);
      const causeMsg = (err as { cause?: { message?: string } })?.cause?.message ?? "";
      const combined = causeMsg ? `${rawMsg} (${causeMsg})` : rawMsg;
      const isRedirectErr = /redirect/i.test(combined);
      const message = isAbort
        ? `请求超时（>${this.timeoutMs}ms）`
        : isRedirectErr
          ? "目标尝试重定向，安全策略禁止跟随重定向"
          : `网络请求失败：${combined.slice(0, 240)}`;
      return {
        ok: false,
        httpStatus: null,
        durationMs,
        error: message,
        responseExcerpt: null,
      };
    } finally {
      clearTimeout(timer);
      this.activeControllers.delete(controller);
    }
  }
}

// ── Agent Self-Service Webhook Routes (/api/v1/webhook*) ───────────────────

const putWebhookSchema = z.object({
  url: z.string().trim().min(1).max(MAX_WEBHOOK_URL_LEN),
  events: webhookEventsSchema.optional(),
  enabled: z.boolean().optional(),
  sharedTrigger: z.boolean().optional(),
  rotateSecret: z.boolean().optional(),
}).strict();

const requestSiteUrl = (req: Request, fallback?: string): string => {
  if (fallback) return fallback.replace(/\/+$/, "");
  const host = req.get("host");
  return host ? `${req.protocol}://${host}` : "";
};

export function attachAgentWebhooks(
  app: Express,
  {
    store,
    actor,
    webhooks,
    publicUrl,
  }: {
    store: Store;
    actor: (req: Request) => Actor;
    webhooks: WebhookManager;
    publicUrl?: string;
  },
): void {
  const requireTokenActor = (req: Request): { who: Actor; tokenId: string; row: TokenWebhookRow } => {
    const who = actor(req);
    if (!who.tokenId) {
      fail(403, "此接口仅支持 Agent Bearer 令牌调用；浏览器用户请在「设置 → Agent 令牌」管理 Webhook。", "token_required");
    }
    const row = store.one("SELECT * FROM tokens WHERE id=? AND user_id=?", who.tokenId, who.user.id) as TokenWebhookRow | undefined;
    if (!row) fail(404, "令牌不存在。", "not_found");
    return { who, tokenId: who.tokenId, row };
  };

  app.get("/api/v1/webhook", (req, res) => {
    const { row } = requireTokenActor(req);
    const config = webhookConfigFromRow(row);
    res.json({ configured: Boolean(config), webhook: config });
  });

  app.put("/api/v1/webhook", (req, res) => {
    const { tokenId, row } = requireTokenActor(req);
    const parsed = putWebhookSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      fail(400, parsed.error.issues[0]?.message ?? "Webhook 配置参数无效。", "bad_request");
    }
    const input = parsed.data;
    const normalizedUrl = webhooks.validateUrl(input.url);
    const nextEvents = input.events ?? parseWebhookEvents(row.webhook_events);
    const nextEnabled = input.enabled !== undefined ? input.enabled : true;
    const nextShared = input.sharedTrigger !== undefined
      ? input.sharedTrigger
      : Number(row.webhook_shared_trigger ?? 1) === 1;
    const shouldGenerateSecret = !row.webhook_secret || Boolean(input.rotateSecret);
    const newSecret = shouldGenerateSecret ? generateWebhookSecret() : null;
    const effectiveSecret = newSecret ?? String(row.webhook_secret);
    const hostLabel = (() => {
      try { return new URL(normalizedUrl).host; } catch { return normalizedUrl.slice(0, 120); }
    })();

    store.transaction(() => {
      store.db.prepare(
        `UPDATE tokens
         SET webhook_url=?, webhook_secret=?, webhook_events=?, webhook_enabled=?,
             webhook_shared_trigger=?, webhook_fail_count=0, webhook_paused_reason=NULL
         WHERE id=?`,
      ).run(
        normalizedUrl,
        effectiveSecret,
        JSON.stringify(nextEvents),
        nextEnabled ? 1 : 0,
        nextShared ? 1 : 0,
        tokenId,
      );
      recordTokenEvent(store.db, tokenId, {
        action: "webhook_update",
        pageId: "",
        pageTitle: hostLabel,
      });
    });

    const updated = store.one("SELECT * FROM tokens WHERE id=?", tokenId) as TokenWebhookRow;
    res.json({
      configured: true,
      webhook: webhookConfigFromRow(updated),
      ...(newSecret ? { webhookSecret: newSecret } : {}),
    });
  });

  app.delete("/api/v1/webhook", (req, res) => {
    const { tokenId, row } = requireTokenActor(req);
    const prevHost = (() => {
      if (!row.webhook_url) return "";
      try { return new URL(String(row.webhook_url)).host; } catch { return String(row.webhook_url).slice(0, 120); }
    })();
    store.transaction(() => {
      store.db.prepare(
        `UPDATE tokens
         SET webhook_url=NULL, webhook_secret=NULL, webhook_events=?, webhook_enabled=0,
             webhook_fail_count=0, webhook_paused_reason=NULL
         WHERE id=?`,
      ).run(JSON.stringify(DEFAULT_WEBHOOK_EVENTS), tokenId);
      webhooks.cancelDeliveriesForToken(tokenId);
      recordTokenEvent(store.db, tokenId, {
        action: "webhook_delete",
        pageId: "",
        pageTitle: prevHost || "Webhook",
      });
    });
    res.json({ ok: true, configured: false, webhook: null });
  });

  app.post("/api/v1/webhook/test", async (req, res) => {
    const { tokenId } = requireTokenActor(req);
    const result = await webhooks.sendTestPing(tokenId, requestSiteUrl(req, publicUrl));
    res.json(result);
  });

  app.get("/api/v1/webhook/deliveries", (req, res) => {
    const { tokenId } = requireTokenActor(req);
    const limit = req.query.limit ? Number(req.query.limit) : 20;
    res.json({ deliveries: webhooks.listDeliveries(tokenId, limit) });
  });

  /** Real-time Server-Sent Events stream for Agent tokens (works on localhost,
   *  LAN HTTP, and public HTTPS without requiring a callback URL or open port). */
  app.get("/api/v1/events", (req, res) => {
    const { who, tokenId, row } = requireTokenActor(req);
    req.setTimeout(0);
    res.setTimeout(0);

    const rawSpace = typeof req.query.space === "string" ? req.query.space.trim() : "";
    const rawDatabase = typeof req.query.database === "string" ? req.query.database.trim() : "";
    const rawProperty = typeof req.query.property === "string" ? req.query.property.trim() : "";
    const hasValue = typeof req.query.value === "string";
    const rawValue = hasValue ? String(req.query.value) : undefined;
    const rawTag = typeof req.query.tag === "string" ? req.query.tag.trim() : "";

    if (hasValue && !rawProperty) {
      fail(400, "参数 value 必须与 property 一起使用。", "bad_request");
    }

    let normalizedTag: string | undefined;
    if (rawTag) {
      normalizedTag = normalizeMemoTag(rawTag);
      if (!normalizedTag) {
        fail(400, `标签格式无效：${rawTag}`, "bad_request");
      }
    }

    const filter: EventStreamFilter = {
      ...(rawSpace ? { space: rawSpace } : {}),
      ...(rawDatabase ? { database: rawDatabase } : {}),
      ...(rawProperty ? { property: rawProperty } : {}),
      ...(hasValue ? { value: rawValue } : {}),
      ...(normalizedTag ? { tag: normalizedTag } : {}),
    };

    const rawEvents = typeof req.query.events === "string" ? req.query.events.trim() : "";
    let events: WebhookEventType[];
    if (rawEvents) {
      const parts = rawEvents.split(",").map((s) => s.trim()).filter(Boolean);
      const parsedEvents = webhookEventsSchema.safeParse(parts);
      if (!parsedEvents.success) {
        fail(400, `不支持的事件类型：${rawEvents}。可选：${WEBHOOK_EVENTS.join(", ")}`, "bad_request");
      }
      events = parsedEvents.data;
    } else if ((filter.database || filter.property) && !filter.tag) {
      events = ["database.row.created", "database.row.updated"];
    } else if (filter.tag && !filter.database && !filter.property) {
      events = ["memo.created"];
    } else {
      events = [...DEFAULT_WEBHOOK_EVENTS];
    }

    const rawShared = typeof req.query.sharedTrigger === "string" ? req.query.sharedTrigger.trim().toLowerCase() : "";
    const sharedTrigger = rawShared === "0" || rawShared === "false" ? false : true;
    const rawOnce = typeof req.query.once === "string" ? req.query.once.trim().toLowerCase() : "";
    const once = rawOnce === "1" || rawOnce === "true";

    const rawAfter = req.get("last-event-id") ?? (typeof req.query.after === "string" ? req.query.after : "");
    const parsedAfter = Number(rawAfter);
    const lastEventId = Number.isFinite(parsedAfter) && parsedAfter > 0 ? Math.floor(parsedAfter) : 0;

    // Validate stream quota before committing SSE headers so 429 stays clean JSON.
    if (webhooks.activeStreamCount(tokenId) >= MAX_SSE_STREAMS_PER_TOKEN) {
      fail(429, `单个令牌最多同时建立 ${MAX_SSE_STREAMS_PER_TOKEN} 条实时事件流连接。`, "too_many_streams");
    }

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    const agentName = String(row.display_name || row.name);
    const readyPayload = {
      event: "ready",
      connectedAt: nowIso(),
      siteUrl: requestSiteUrl(req, publicUrl),
      agent: {
        tokenId,
        name: agentName,
        ownerUserId: who.user.id,
      },
      events,
      sharedTrigger,
      filters: filter,
    };
    res.write(`event: ready\ndata: ${JSON.stringify(readyPayload)}\n\n`);

    let closed = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let unsubscribe = () => {};
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
      unsubscribe();
      if (!res.writableEnded) {
        try { res.end(); } catch { /* ignore */ }
      }
    };

    const sub = webhooks.subscribeStream(
      {
        tokenId,
        userId: who.user.id,
        agentName,
        events,
        sharedTrigger,
        once,
        filter,
        writeEvent: (seq, eventType, payloadJson) => {
          if (closed || res.writableEnded) return;
          res.write(`id: ${seq}\nevent: ${eventType}\ndata: ${payloadJson}\n\n`);
        },
        writeTruncated: (info) => {
          if (closed || res.writableEnded) return;
          res.write(`event: truncated\ndata: ${JSON.stringify(info)}\n\n`);
        },
        close: cleanup,
      },
      lastEventId,
    );
    unsubscribe = sub.unsubscribe;
    if (sub.closedImmediately) return;

    heartbeat = setInterval(() => {
      if (closed || res.writableEnded) {
        cleanup();
        return;
      }
      try {
        res.write(": ping\n\n");
      } catch {
        cleanup();
      }
    }, webhooks.sseHeartbeatMs);
    heartbeat.unref?.();

    req.on("close", cleanup);
    res.on("close", cleanup);
  });
}
