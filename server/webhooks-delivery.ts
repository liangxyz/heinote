import { fail, id, type Store } from "./store.ts";
import { readTextWithLimit } from "./rate-limit.ts";
import { verifyTargetHostBeforeSend } from "./webhooks-security.ts";
import { hasScopeReadPermission } from "./webhooks-events.ts";
import {
  MAX_DELIVERIES_PER_TOKEN,
  MAX_RESPONSE_EXCERPT,
  MAX_WEBHOOK_RESPONSE_READ_BYTES,
  nowIso,
  signWebhookPayload,
  type DeliveryRow,
  type HttpPostOutcome,
  type TokenWebhookRow,
  type WebhookDispatchEvent,
  type WebhookPingResult,
  type WebhookSecurityPolicy,
} from "./webhooks-types.ts";

export interface WebhookHttpRuntime {
  store: Store;
  securityPolicy: WebhookSecurityPolicy;
  timeoutMs: number;
  retryDelaysMs: number[];
  maxConsecutiveFailures: number;
  activeControllers: Set<AbortController>;
  fetchImpl: typeof fetch;
  lookupImpl?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

export function pruneDeliveriesForToken(store: Store, tokenId: string): void {
  store.db.prepare(
    `DELETE FROM webhook_deliveries
     WHERE token_id = ?
       AND id NOT IN (
         SELECT id FROM webhook_deliveries WHERE token_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
       )`,
  ).run(tokenId, tokenId, MAX_DELIVERIES_PER_TOKEN);
}

export async function performWebhookHttpPost(
  runtime: WebhookHttpRuntime,
  targetUrl: string,
  webhookSecret: string,
  eventType: WebhookDispatchEvent,
  deliveryId: string,
  tokenId: string,
  rawBody: string,
): Promise<HttpPostOutcome> {
  const started = Date.now();
  try {
    await verifyTargetHostBeforeSend(targetUrl, runtime.securityPolicy, runtime.lookupImpl);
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
  runtime.activeControllers.add(controller);
  const timer = setTimeout(() => controller.abort(new Error("timeout")), runtime.timeoutMs);

  try {
    const response = await runtime.fetchImpl(targetUrl, {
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
      ? `请求超时（>${runtime.timeoutMs}ms）`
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
    runtime.activeControllers.delete(controller);
  }
}

function markDeliveryCancelled(store: Store, deliveryId: string, reason: string): void {
  if (!store.db.isOpen) return;
  store.db.prepare(
    "UPDATE webhook_deliveries SET status='cancelled', error_message=?, completed_at=? WHERE id=?",
  ).run(reason, nowIso(), deliveryId);
}

function finalizeDeliveryOutcome(
  runtime: WebhookHttpRuntime,
  params: {
    deliveryId: string;
    tokenId: string;
    targetUrl: string;
    nextAttempt: number;
    currentFailCount: number;
    outcome: HttpPostOutcome;
  },
): void {
  const { store, retryDelaysMs, maxConsecutiveFailures } = runtime;
  const { deliveryId, tokenId, targetUrl, nextAttempt, currentFailCount, outcome } = params;
  const doneAt = nowIso();

  if (outcome.ok) {
    store.db.prepare(
      `UPDATE webhook_deliveries
       SET status='delivered', target_url=?, http_status=?, duration_ms=?, error_message=NULL,
           response_excerpt=?, completed_at=?
       WHERE id=?`,
    ).run(targetUrl, outcome.httpStatus, outcome.durationMs, outcome.responseExcerpt, doneAt, deliveryId);
    store.db.prepare(
      `UPDATE tokens
       SET webhook_fail_count=0, webhook_paused_reason=NULL, webhook_last_status=?, webhook_last_at=?
       WHERE id=?`,
    ).run(outcome.httpStatus, doneAt, tokenId);
    return;
  }

  const shouldRetry = !outcome.ssrfBlocked
    && outcome.httpStatus !== 410
    && nextAttempt <= retryDelaysMs.length;

  if (shouldRetry) {
    const delayMs = retryDelaysMs[nextAttempt - 1] ?? 120_000;
    store.db.prepare(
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

  store.db.prepare(
    `UPDATE webhook_deliveries
     SET status='failed', target_url=?, http_status=?, duration_ms=?,
         error_message=?, response_excerpt=?, completed_at=?
     WHERE id=?`,
  ).run(targetUrl, outcome.httpStatus, outcome.durationMs, outcome.error, outcome.responseExcerpt, doneAt, deliveryId);

  const nextFailCount = currentFailCount + 1;
  if (nextFailCount >= maxConsecutiveFailures) {
    store.db.prepare(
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
    store.db.prepare(
      `UPDATE tokens
       SET webhook_fail_count=?, webhook_last_status=?, webhook_last_at=?
       WHERE id=?`,
    ).run(nextFailCount, outcome.httpStatus, doneAt, tokenId);
  }
}

export async function deliverOneWebhook(runtime: WebhookHttpRuntime, row: DeliveryRow): Promise<void> {
  const { store } = runtime;
  const deliveryId = String(row.id);
  const tokenId = String(row.token_id);
  const nextAttempt = Number(row.attempts ?? 0) + 1;

  // Atomically claim the row for delivery.
  const claimed = store.db.prepare(
    "UPDATE webhook_deliveries SET status='delivering', attempts=? WHERE id=? AND status='pending'",
  ).run(nextAttempt, deliveryId);
  if (Number(claimed.changes) === 0) return;

  // Pre-send live check: token still alive, enabled, and still authorized for scope.
  const token = store.one(
    `SELECT id, user_id, webhook_url, webhook_secret, webhook_enabled, webhook_fail_count
     FROM tokens WHERE id=?`,
    tokenId,
  ) as TokenWebhookRow | undefined;

  if (!token || !token.webhook_url || !token.webhook_secret || Number(token.webhook_enabled ?? 0) !== 1) {
    markDeliveryCancelled(store, deliveryId, "令牌已撤销、暂停或已清空 Webhook");
    return;
  }

  const canonicalScope = String(row.scope ?? "");
  if (row.event_type !== "ping" && canonicalScope && !hasScopeReadPermission(store, String(token.user_id), canonicalScope)) {
    markDeliveryCancelled(store, deliveryId, "令牌所属账号已失去该空间访问权限");
    return;
  }

  const targetUrl = String(token.webhook_url);
  const outcome = await performWebhookHttpPost(
    runtime,
    targetUrl,
    String(token.webhook_secret),
    String(row.event_type) as WebhookDispatchEvent,
    deliveryId,
    tokenId,
    String(row.payload_json),
  );

  if (!store.db.isOpen) return;

  // Re-check token still exists before writing final status (may have been revoked mid-flight).
  const stillExists = store.one("SELECT id, webhook_fail_count FROM tokens WHERE id=?", tokenId);
  if (!stillExists) return;

  finalizeDeliveryOutcome(runtime, {
    deliveryId,
    tokenId,
    targetUrl,
    nextAttempt,
    currentFailCount: Number(stillExists.webhook_fail_count ?? 0),
    outcome,
  });
}

export async function executeWebhookTestPing(
  runtime: WebhookHttpRuntime,
  tokenId: string,
  siteUrl: string,
): Promise<WebhookPingResult> {
  const { store } = runtime;
  const token = store.one(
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
    data: { message: "ok" },
  };
  const rawBody = JSON.stringify(payload);
  store.db.prepare(
    `INSERT INTO webhook_deliveries(
      id, token_id, event_type, scope, page_id, message_id, target_url, payload_json,
      status, attempts, next_attempt_at, created_at
    ) VALUES(?,?,'ping','','',NULL,?,?,'delivering',1,?,?)`,
  ).run(deliveryId, tokenId, String(token.webhook_url), rawBody, Date.now(), createdAt);
  pruneDeliveriesForToken(store, tokenId);

  const outcome = await performWebhookHttpPost(
    runtime,
    String(token.webhook_url),
    String(token.webhook_secret),
    "ping",
    deliveryId,
    tokenId,
    rawBody,
  );

  const completedAt = nowIso();
  if (store.db.isOpen) {
    store.db.prepare(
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
    store.db.prepare(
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
