import type { Express, Request, Response } from "express";
import { z } from "zod";
import { normalizeMemoTag } from "../src/core/memos.ts";
import { fail, type Actor, type Store } from "./store.ts";
import { recordTokenEvent } from "./token-identity.ts";
import type { WebhookManager } from "./webhooks.ts";
import {
  DEFAULT_WEBHOOK_EVENTS,
  generateWebhookSecret,
  MAX_SSE_STREAMS_PER_TOKEN,
  MAX_WEBHOOK_URL_LEN,
  nowIso,
  parseWebhookEvents,
  WEBHOOK_EVENTS,
  webhookConfigFromRow,
  webhookEventsSchema,
  type EventStreamFilter,
  type TokenWebhookRow,
  type WebhookEventType,
} from "./webhooks-types.ts";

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

function requireTokenActor(
  store: Store,
  actor: (req: Request) => Actor,
  req: Request,
): { who: Actor; tokenId: string; row: TokenWebhookRow } {
  const who = actor(req);
  if (!who.tokenId) {
    fail(403, "此接口仅支持 Agent Bearer 令牌调用；浏览器用户请在「设置 → Agent 令牌」管理 Webhook。", "token_required");
  }
  const row = store.one("SELECT * FROM tokens WHERE id=? AND user_id=?", who.tokenId, who.user.id) as TokenWebhookRow | undefined;
  if (!row) fail(404, "令牌不存在。", "not_found");
  return { who, tokenId: who.tokenId, row };
}

function handlePutWebhook(
  store: Store,
  webhooks: WebhookManager,
  tokenId: string,
  row: TokenWebhookRow,
  body: unknown,
  res: Response,
): void {
  const parsed = putWebhookSchema.safeParse(body ?? {});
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
}

function handleDeleteWebhook(
  store: Store,
  webhooks: WebhookManager,
  tokenId: string,
  row: TokenWebhookRow,
  res: Response,
): void {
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
}

function parseEventStreamParams(req: Request): {
  filter: EventStreamFilter;
  events: WebhookEventType[];
  sharedTrigger: boolean;
  once: boolean;
  lastEventId: number;
} {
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
    if (!normalizedTag) fail(400, `标签格式无效：${rawTag}`, "bad_request");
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

  return { filter, events, sharedTrigger, once, lastEventId };
}

function handleEventStream(
  webhooks: WebhookManager,
  publicUrl: string | undefined,
  who: Actor,
  tokenId: string,
  row: TokenWebhookRow,
  req: Request,
  res: Response,
): void {
  req.setTimeout(0);
  res.setTimeout(0);

  const { filter, events, sharedTrigger, once, lastEventId } = parseEventStreamParams(req);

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
    agent: { tokenId, name: agentName, ownerUserId: who.user.id },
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
}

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
  app.get("/api/v1/webhook", (req, res) => {
    const { row } = requireTokenActor(store, actor, req);
    const config = webhookConfigFromRow(row);
    res.json({ configured: Boolean(config), webhook: config });
  });

  app.put("/api/v1/webhook", (req, res) => {
    const { tokenId, row } = requireTokenActor(store, actor, req);
    handlePutWebhook(store, webhooks, tokenId, row, req.body, res);
  });

  app.delete("/api/v1/webhook", (req, res) => {
    const { tokenId, row } = requireTokenActor(store, actor, req);
    handleDeleteWebhook(store, webhooks, tokenId, row, res);
  });

  app.post("/api/v1/webhook/test", async (req, res) => {
    const { tokenId } = requireTokenActor(store, actor, req);
    const result = await webhooks.sendTestPing(tokenId, requestSiteUrl(req, publicUrl));
    res.json(result);
  });

  app.get("/api/v1/webhook/deliveries", (req, res) => {
    const { tokenId } = requireTokenActor(store, actor, req);
    const limit = req.query.limit ? Number(req.query.limit) : 20;
    res.json({ deliveries: webhooks.listDeliveries(tokenId, limit) });
  });

  /** Real-time Server-Sent Events stream for Agent tokens (works on localhost,
   *  LAN HTTP, and public HTTPS without requiring a callback URL or open port). */
  app.get("/api/v1/events", (req, res) => {
    const { who, tokenId, row } = requireTokenActor(store, actor, req);
    handleEventStream(webhooks, publicUrl, who, tokenId, row, req, res);
  });
}
