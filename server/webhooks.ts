import { fail, id, type PageMutationEvent, type Store } from "./store.ts";
import { parseAllowedScopes } from "./token-identity.ts";
import {
  DEFAULT_MAX_AGENT_HOP,
  DEFAULT_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_RATE_LIMIT_PER_MIN,
  DEFAULT_RETRY_DELAYS_MS,
  DEFAULT_SSE_HEARTBEAT_MS,
  DEFAULT_TIMEOUT_MS,
  deliveryDto,
  MAX_DELIVERIES_PER_TOKEN,
  nowIso,
  parseWebhookEvents,
  RATE_WINDOW_MS,
  type ChatWebhookEventInput,
  type DeliveryRow,
  type SseSubscriber,
  type StoredEventPayload,
  type WebhookDeliveryDto,
  type WebhookEventType,
  type WebhookManagerOptions,
  type WebhookPingResult,
  type WebhookSecurityPolicy,
} from "./webhooks-types.ts";
import { validateWebhookUrl } from "./webhooks-security.ts";
import {
  buildChatEventData,
  buildChatEventPayload,
  hasScopeReadPermission,
  insertAgentEvent,
  queryWebhookCandidates,
  resolvePageMutationEvent,
  resolveSpaceName,
} from "./webhooks-events.ts";
import {
  deliverOneWebhook,
  executeWebhookTestPing,
  pruneDeliveriesForToken,
  type WebhookHttpRuntime,
} from "./webhooks-delivery.ts";
import { WebhookStreamHub } from "./webhooks-streams.ts";

export {
  DEFAULT_MAX_AGENT_HOP,
  DEFAULT_WEBHOOK_EVENTS,
  deliveryDto,
  generateWebhookSecret,
  parseWebhookEvents,
  signWebhookPayload,
  WEBHOOK_EVENTS,
  webhookConfigFromRow,
  webhookEventsSchema,
  type ChatWebhookEventInput,
  type EventStreamFilter,
  type WebhookConfigDto,
  type WebhookDeliveryDto,
  type WebhookDispatchEvent,
  type WebhookEventType,
  type WebhookManagerOptions,
  type WebhookPingResult,
  type WebhookSecurityPolicy,
} from "./webhooks-types.ts";

export {
  classifyIpAddress,
  securityPolicyFromEnv,
  validateWebhookUrl,
  verifyTargetHostBeforeSend,
  type IpClass,
} from "./webhooks-security.ts";

export { attachAgentWebhooks } from "./webhooks-routes.ts";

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
  private readonly streams: WebhookStreamHub;
  rateLimitDrops = 0;
  agentHopSuppressed = 0;

  constructor(store: Store, options: WebhookManagerOptions = {}) {
    this.store = store;
    this.streams = new WebhookStreamHub(store);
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

  private get httpRuntime(): WebhookHttpRuntime {
    return {
      store: this.store,
      securityPolicy: this.securityPolicy,
      timeoutMs: this.timeoutMs,
      retryDelaysMs: this.retryDelaysMs,
      maxConsecutiveFailures: this.maxConsecutiveFailures,
      activeControllers: this.activeControllers,
      fetchImpl: this.fetchImpl,
      lookupImpl: this.lookupImpl,
    };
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
    this.streams.closeAll();
    this.resolveIdleWaiters();
  }

  subscribeStream(
    subscriber: SseSubscriber,
    lastEventId = 0,
  ): { unsubscribe: () => void; closedImmediately: boolean } {
    return this.streams.subscribeStream(subscriber, lastEventId);
  }

  disconnectTokenStreams(tokenId: string): void {
    this.streams.disconnectTokenStreams(tokenId);
  }

  activeStreamCount(tokenId?: string): number {
    return this.streams.activeStreamCount(tokenId);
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
    const candidates = queryWebhookCandidates(this.store, params.canonicalScope);
    if (!candidates.length) return [];

    const enqueuedIds: string[] = [];
    const nowMs = Date.now();
    for (const token of candidates) {
      const tokenId = String(token.id);
      const ownerUserId = String(token.user_id);
      if (params.actorTokenId && params.actorTokenId === tokenId) continue;
      if (!hasScopeReadPermission(this.store, ownerUserId, params.canonicalScope, parseAllowedScopes(token.allowed_scopes))) continue;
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
        agent: { tokenId, name: String(token.display_name || token.name), ownerUserId },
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
      pruneDeliveriesForToken(this.store, tokenId);
      enqueuedIds.push(deliveryId);
    }

    if (enqueuedIds.length) this.scheduleCheck(0);
    return enqueuedIds;
  }

  private persistAndStreamChatEvents(
    input: ChatWebhookEventInput,
    mentionedSet: ReadonlySet<string>,
    ctx: { externalScope: string; spaceName: string; siteUrl: string; pageUrl: string; createdAt: string; occurredAt: string },
  ): void {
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
        occurredAt: ctx.occurredAt,
        siteUrl: ctx.siteUrl,
        data: buildChatEventData(this.store, {
          input,
          trigger,
          externalScope: ctx.externalScope,
          spaceName: ctx.spaceName,
          pageUrl: ctx.pageUrl,
        }),
      };
      const seq = insertAgentEvent(this.store, {
        eventType: "chat.mention",
        scope: input.canonicalScope,
        actorUserId: input.senderUserId,
        actorTokenId: input.senderTokenId,
        targetTokenId,
        resourceId: input.message.id,
        payload: storedPayload,
        createdAt: ctx.createdAt,
      });
      this.streams.dispatchStoredEvent({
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
      occurredAt: ctx.occurredAt,
      siteUrl: ctx.siteUrl,
      data: buildChatEventData(this.store, {
        input,
        trigger: "message",
        externalScope: ctx.externalScope,
        spaceName: ctx.spaceName,
        pageUrl: ctx.pageUrl,
      }),
    };
    const broadcastSeq = insertAgentEvent(this.store, {
      eventType: "chat.message",
      scope: input.canonicalScope,
      actorUserId: input.senderUserId,
      actorTokenId: input.senderTokenId,
      targetTokenId: null,
      resourceId: input.message.id,
      payload: broadcastPayload,
      createdAt: ctx.createdAt,
    });
    this.streams.dispatchStoredEvent({
      seq: broadcastSeq,
      eventType: "chat.message",
      canonicalScope: input.canonicalScope,
      actorUserId: input.senderUserId,
      actorTokenId: input.senderTokenId,
      targetTokenId: null,
      payload: broadcastPayload,
      skipSubscribers: notifiedSubscribers,
    });
  }

  /** Layer 1 + 2: Normalize a workspace chat message event, persist to
   *  `agent_events`, fan out to live SSE streams and enqueue asynchronous
   *  Webhook deliveries. */
  enqueueChatMessageEvent(input: ChatWebhookEventInput): string[] {
    if (this.stopped || !this.store.db.isOpen) return [];
    if (input.source === "public") return [];
    const hop = input.agentHop ?? 0;
    if (input.senderTokenId && hop >= this.maxAgentHop) {
      this.agentHopSuppressed += 1;
      return [];
    }

    const mentionedSet = new Set(input.mentionedAgentTokenIds);
    const externalScope = input.canonicalScope.startsWith("user:") ? "personal" : input.canonicalScope;
    const spaceName = resolveSpaceName(this.store, input.canonicalScope);
    const siteUrl = (input.siteUrlOverride ?? this.defaultSiteUrl).replace(/\/+$/, "");
    const pagePath = `/?page=${encodeURIComponent(input.pageId)}&chat=${encodeURIComponent(input.message.id)}`;
    const pageUrl = siteUrl ? `${siteUrl}${pagePath}` : pagePath;
    const createdAt = nowIso();
    const occurredAt = input.message.createdAt || createdAt;

    this.persistAndStreamChatEvents(input, mentionedSet, {
      externalScope,
      spaceName,
      siteUrl,
      pageUrl,
      createdAt,
      occurredAt,
    });

    const candidates = queryWebhookCandidates(this.store, input.canonicalScope);
    if (!candidates.length) return [];

    const enqueuedIds: string[] = [];
    const nowMs = Date.now();
    for (const token of candidates) {
      const tokenId = String(token.id);
      const ownerUserId = String(token.user_id);
      if (input.senderTokenId && input.senderTokenId === tokenId) continue;
      if (!hasScopeReadPermission(this.store, ownerUserId, input.canonicalScope, parseAllowedScopes(token.allowed_scopes))) continue;
      if (input.senderUserId !== ownerUserId && Number(token.webhook_shared_trigger ?? 1) === 0) continue;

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
      if (!eventType || !trigger || !this.consumeRateSlot(tokenId)) continue;

      const deliveryId = `dlv_${id().replace(/-/g, "")}`;
      const payload = buildChatEventPayload(this.store, {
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
      pruneDeliveriesForToken(this.store, tokenId);
      enqueuedIds.push(deliveryId);
    }

    if (enqueuedIds.length) this.scheduleCheck(0);
    return enqueuedIds;
  }

  /** Unified page-mutation trigger for database rows, memos, and todos across
   *  browser edits, REST API writes, and MCP tool mutations. */
  enqueuePageMutationEvent(change: PageMutationEvent): void {
    if (this.stopped || !this.store.db.isOpen || this.isImportActive?.()) return;
    const createdAt = nowIso();
    const siteUrl = this.defaultSiteUrl;
    const resolved = resolvePageMutationEvent(this.store, change, siteUrl, createdAt);
    if (!resolved) return;

    const { scope, pageId, actor } = change;
    const actorUserId = actor.user.id;
    const actorTokenId = actor.tokenId ?? null;
    const storedPayload: StoredEventPayload = {
      event: resolved.eventType,
      deliveryId: `evt_${id().replace(/-/g, "")}`,
      occurredAt: resolved.occurredAt,
      siteUrl,
      data: resolved.data,
    };
    const seq = insertAgentEvent(this.store, {
      eventType: resolved.eventType,
      scope,
      actorUserId,
      actorTokenId,
      targetTokenId: null,
      resourceId: pageId,
      payload: storedPayload,
      createdAt,
    });
    this.streams.dispatchStoredEvent({
      seq,
      eventType: resolved.eventType,
      canonicalScope: scope,
      actorUserId,
      actorTokenId,
      targetTokenId: null,
      payload: storedPayload,
    });
    this.enqueueGenericWebhookDeliveries({
      eventType: resolved.eventType,
      canonicalScope: scope,
      pageId,
      actorUserId,
      actorTokenId,
      occurredAt: resolved.occurredAt,
      createdAt,
      siteUrl,
      data: resolved.data,
    });
  }

  /** Synchronously send a `ping` test delivery and record the outcome in `webhook_deliveries`. */
  async sendTestPing(tokenId: string, siteUrlOverride?: string): Promise<WebhookPingResult> {
    const siteUrl = (siteUrlOverride ?? this.defaultSiteUrl).replace(/\/+$/, "");
    return executeWebhookTestPing(this.httpRuntime, tokenId, siteUrl);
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
        await deliverOneWebhook(this.httpRuntime, due);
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
}
