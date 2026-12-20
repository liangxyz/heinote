import { createHmac } from "node:crypto";
import { z } from "zod";
import type { ChatMessageDto, ChatMessageSource } from "../src/core/page-chat.ts";
import { secret, type Row } from "./store.ts";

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

export const DEFAULT_RETRY_DELAYS_MS = [5_000, 30_000, 120_000];
export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 10;
export const DEFAULT_RATE_LIMIT_PER_MIN = 20;
export const RATE_WINDOW_MS = 60_000;
export const MAX_DELIVERIES_PER_TOKEN = 50;
export const MAX_RESPONSE_EXCERPT = 500;
export const MAX_WEBHOOK_URL_LEN = 2048;
export const MAX_SSE_STREAMS_PER_TOKEN = 8;
export const MAX_GLOBAL_SSE_STREAMS = 200;
export const MAX_WEBHOOK_RESPONSE_READ_BYTES = 8192;
export const MAX_SSE_REPLAY_EVENTS = 200;
export const DEFAULT_SSE_HEARTBEAT_MS = 25_000;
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

export interface TokenWebhookRow extends Row {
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

export interface DeliveryRow extends Row {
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

export interface EventStreamFilter {
  space?: string;
  database?: string;
  property?: string;
  value?: string;
  tag?: string;
}

export interface ChangedProperty {
  id: string;
  name: string;
  type: string;
  before: string;
  after: string;
  beforeLabel?: string;
  afterLabel?: string;
}

export interface StoredEventPayload {
  event: WebhookEventType;
  deliveryId?: string;
  occurredAt: string;
  siteUrl: string;
  data: Record<string, unknown>;
}

export interface AgentEventRow extends Row {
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

export interface SseSubscriber {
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

export interface HttpPostOutcome {
  ok: boolean;
  httpStatus: number | null;
  durationMs: number;
  error: string | null;
  responseExcerpt: string | null;
  ssrfBlocked?: boolean;
}

export const nowIso = () => new Date().toISOString();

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
