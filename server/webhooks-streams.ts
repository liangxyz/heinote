import { fail, type Store } from "./store.ts";
import { parseAllowedScopes } from "./token-identity.ts";
import {
  hasScopeReadPermission,
  matchesEventFilter,
  materializeEventPayload,
} from "./webhooks-events.ts";
import {
  MAX_GLOBAL_SSE_STREAMS,
  MAX_SSE_REPLAY_EVENTS,
  MAX_SSE_STREAMS_PER_TOKEN,
  type AgentEventRow,
  type SseSubscriber,
  type StoredEventPayload,
  type WebhookEventType,
} from "./webhooks-types.ts";

export class WebhookStreamHub {
  private readonly store: Store;
  private readonly subscribers = new Map<string, Set<SseSubscriber>>();

  constructor(store: Store) {
    this.store = store;
  }

  closeAll(): void {
    for (const subs of [...this.subscribers.values()]) {
      for (const sub of [...subs]) {
        try { sub.close(); } catch { /* ignore */ }
      }
    }
    this.subscribers.clear();
  }

  disconnectTokenStreams(tokenId: string): void {
    const subs = this.subscribers.get(tokenId);
    if (!subs) return;
    this.subscribers.delete(tokenId);
    for (const sub of [...subs]) {
      try { sub.close(); } catch { /* ignore */ }
    }
  }

  activeStreamCount(tokenId?: string): number {
    if (tokenId) return this.subscribers.get(tokenId)?.size ?? 0;
    let total = 0;
    for (const set of this.subscribers.values()) total += set.size;
    return total;
  }

  private hasMentionEventForMessage(tokenId: string, messageId: string): boolean {
    return Boolean(this.store.one(
      "SELECT 1 FROM agent_events WHERE event_type='chat.mention' AND target_token_id=? AND resource_id=? LIMIT 1",
      tokenId,
      messageId,
    ));
  }

  private replayMissedStreamEvents(
    subscriber: SseSubscriber,
    lastEventId: number,
    unsubscribe: () => void,
  ): boolean {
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
      if (row.actor_token_id && String(row.actor_token_id) === subscriber.tokenId) continue;
      if (String(row.actor_user_id) !== subscriber.userId && !subscriber.sharedTrigger) continue;
      if (!hasScopeReadPermission(this.store, subscriber.userId, String(row.scope), subscriberAllowedScopes)) continue;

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
      if (!matchesEventFilter(eventType, String(row.scope), subscriber.userId, parsed.data, subscriber.filter)) continue;

      const seq = Number(row.seq);
      const payloadJson = materializeEventPayload(seq, parsed, subscriber.tokenId, subscriber.agentName, subscriber.userId);
      matched.push({ seq, eventType, payloadJson });
      if (subscriber.once) break;
    }

    if (!matched.length) return false;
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
        return true;
      }
    }
    return false;
  }

  subscribeStream(
    subscriber: SseSubscriber,
    lastEventId = 0,
  ): { unsubscribe: () => void; closedImmediately: boolean } {
    if (this.activeStreamCount() >= MAX_GLOBAL_SSE_STREAMS) {
      fail(503, "当前站点实时事件流连接数已达上限，请稍后再试。", "too_many_streams");
    }
    let set = this.subscribers.get(subscriber.tokenId);
    if (!set) {
      set = new Set();
      this.subscribers.set(subscriber.tokenId, set);
    }
    if (set.size >= MAX_SSE_STREAMS_PER_TOKEN) {
      fail(429, `单个令牌最多同时建立 ${MAX_SSE_STREAMS_PER_TOKEN} 条实时事件流连接。`, "too_many_streams");
    }
    set.add(subscriber);
    const unsubscribe = () => {
      const current = this.subscribers.get(subscriber.tokenId);
      if (!current) return;
      current.delete(subscriber);
      if (current.size === 0) this.subscribers.delete(subscriber.tokenId);
    };

    const closedImmediately = lastEventId > 0 && this.store.db.isOpen
      ? this.replayMissedStreamEvents(subscriber, lastEventId, unsubscribe)
      : false;
    return { unsubscribe, closedImmediately };
  }

  dispatchStoredEvent(params: {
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
    if (this.subscribers.size === 0) return;
    const { seq, eventType, canonicalScope, actorUserId, actorTokenId, targetTokenId, payload, skipSubscribers, notifiedSubscribers } = params;

    const entries: Array<[string, Set<SseSubscriber>]> = targetTokenId
      ? (() => {
        const subs = this.subscribers.get(targetTokenId);
        return subs ? [[targetTokenId, subs]] : [];
      })()
      : [...this.subscribers.entries()];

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
      if (!hasScopeReadPermission(this.store, ownerUserId, canonicalScope, parseAllowedScopes(tokenRow.allowed_scopes))) continue;

      const triggeredByOther = actorUserId !== ownerUserId;
      const agentName = String(tokenRow.display_name || tokenRow.name);
      let payloadJson: string | null = null;

      for (const sub of [...subs]) {
        if (skipSubscribers?.has(sub)) continue;
        if (triggeredByOther && !sub.sharedTrigger) continue;
        if (!sub.events.includes(eventType)) continue;
        if (!matchesEventFilter(eventType, canonicalScope, ownerUserId, payload.data, sub.filter)) continue;

        if (!payloadJson) {
          payloadJson = materializeEventPayload(seq, payload, tokenId, agentName, ownerUserId);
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
      if (subs.size === 0) this.subscribers.delete(tokenId);
    }
  }
}
