import { blocksInOrder, normalizeBlockTree } from "../src/core/block-tree.ts";
import { extractTagsFromBlockTree, memoMatchesTag } from "../src/core/memos.ts";
import { formatChatPlainText } from "../src/core/page-chat.ts";
import { contentOfRuns } from "../src/core/stored-runs.ts";
import type { PageMutationEvent, Row, Store } from "./store.ts";
import type {
  ChangedProperty,
  ChatWebhookEventInput,
  EventStreamFilter,
  StoredEventPayload,
  TokenWebhookRow,
  WebhookEventType,
} from "./webhooks-types.ts";

export function extractPageTitle(row: Row | null | undefined): string {
  if (!row) return "";
  const runs = contentOfRuns(row.title_content);
  if (runs.length) {
    const joined = runs.map((run) => run.text).join("");
    if (joined) return joined;
  }
  return typeof row.title === "string" ? row.title : "";
}

export function extractMemoPlainTextAndTags(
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

export function matchesEventFilter(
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

export function hasScopeReadPermission(
  store: Store,
  userId: string,
  canonicalScope: string,
  allowedScopes?: string[] | null,
): boolean {
  if (!canonicalScope) return true;
  if (allowedScopes != null) {
    const external = canonicalScope === `user:${userId}` ? "personal" : canonicalScope;
    if (!allowedScopes.includes(external)) return false;
  }
  if (canonicalScope === `user:${userId}`) return true;
  if (canonicalScope.startsWith("user:")) return false;
  return Boolean(store.one("SELECT 1 FROM members WHERE space_id=? AND user_id=?", canonicalScope, userId));
}

export function resolveSpaceName(store: Store, canonicalScope: string): string {
  if (canonicalScope.startsWith("user:")) return "个人空间";
  const row = store.one("SELECT name FROM spaces WHERE id=?", canonicalScope);
  return row ? String(row.name) : canonicalScope;
}

export function queryWebhookCandidates(store: Store, canonicalScope: string): TokenWebhookRow[] {
  if (canonicalScope.startsWith("user:")) {
    const ownerId = canonicalScope.slice("user:".length);
    return store.all(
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
  return store.all(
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

export function materializeEventPayload(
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

export function insertAgentEvent(
  store: Store,
  params: {
    eventType: WebhookEventType;
    scope: string;
    actorUserId: string;
    actorTokenId: string | null;
    targetTokenId: string | null;
    resourceId: string;
    payload: StoredEventPayload;
    createdAt: string;
  },
): number {
  const res = store.db.prepare(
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

export function buildRecentChatSnippet(store: Store, canonicalScope: string, pageId: string, excludeMessageId: string) {
  const totalMessages = Number(
    store.one(
      "SELECT COUNT(*) AS n FROM page_messages WHERE scope=? AND page_id=?",
      canonicalScope,
      pageId,
    )?.n ?? 0,
  );
  const rows = store.all(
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

export function buildChatEventData(
  store: Store,
  params: {
    input: ChatWebhookEventInput;
    trigger: "mention" | "reply" | "message";
    externalScope: string;
    spaceName: string;
    pageUrl: string;
  },
): Record<string, unknown> {
  const { input, trigger, externalScope, spaceName, pageUrl } = params;
  const chatContext = trigger === "mention" || trigger === "reply"
    ? buildRecentChatSnippet(store, input.canonicalScope, input.pageId, input.message.id)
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

export function buildChatEventPayload(
  store: Store,
  params: {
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
  },
) {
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
    data: buildChatEventData(store, { input, trigger, externalScope, spaceName, pageUrl }),
  };
}

export interface ResolvedPageMutation {
  eventType: WebhookEventType;
  data: Record<string, unknown>;
  occurredAt: string;
}

interface MutationEnvelope {
  scope: string;
  externalScope: string;
  spaceName: string;
  pageId: string;
  createdAt: string;
  actorDto: { userId: string; name: string; isAgent: boolean; tokenId: string | null };
  pageUrlOf: (idVal: string) => string;
}

function resolveMemoMutation(store: Store, env: MutationEnvelope, previous: Row | null, next: Row): ResolvedPageMutation | null {
  if (previous) return null;
  const { text, tags } = extractMemoPlainTextAndTags(store, env.scope, env.pageId, next);
  return {
    eventType: "memo.created",
    occurredAt: typeof next.created_at === "string" ? next.created_at : env.createdAt,
    data: {
      scope: env.externalScope,
      spaceName: env.spaceName,
      memo: {
        id: env.pageId,
        parentId: typeof next.parent_id === "string" && next.parent_id ? next.parent_id : null,
        text,
        tags,
        url: env.pageUrlOf(env.pageId),
      },
      actor: env.actorDto,
      contextHints: { memoEndpoint: `/api/v1/memos/${encodeURIComponent(env.pageId)}` },
    },
  };
}

function resolveTodoMutation(env: MutationEnvelope, previous: Row | null, next: Row): ResolvedPageMutation | null {
  const title = extractPageTitle(next) || "Untitled";
  const completedAt = typeof next.completed_at === "string" && next.completed_at ? next.completed_at : null;
  const linkedPageIds = Array.isArray(next.linked_page_ids)
    ? next.linked_page_ids.filter((v): v is string => typeof v === "string")
    : [];
  const todoDto = {
    id: env.pageId,
    title,
    completed: Boolean(completedAt),
    completedAt,
    pinned: Boolean(next.pinned),
    color: typeof next.color === "string" && next.color ? next.color : null,
    linkedPageIds,
    url: env.pageUrlOf(env.pageId),
  };
  const baseData = {
    scope: env.externalScope,
    spaceName: env.spaceName,
    todo: todoDto,
    actor: env.actorDto,
    contextHints: { todoEndpoint: `/api/v1/todos/${encodeURIComponent(env.pageId)}` },
  };
  if (!previous) {
    return {
      eventType: "todo.created",
      occurredAt: typeof next.created_at === "string" ? next.created_at : env.createdAt,
      data: baseData,
    };
  }
  if (!previous.completed_at && completedAt) {
    return { eventType: "todo.completed", occurredAt: completedAt, data: baseData };
  }
  return null;
}

function resolveDatabaseRowMutation(
  store: Store,
  env: MutationEnvelope,
  previous: Row | null,
  next: Row,
): ResolvedPageMutation | null {
  if (typeof next.parent_id !== "string" || !next.parent_id) return null;
  const parent = store.record(env.scope, "pages", next.parent_id);
  if (parent?.kind !== "database") return null;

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
  if (previous && !titleChanged && changedProperties.length === 0) return null;

  return {
    eventType: previous ? "database.row.updated" : "database.row.created",
    occurredAt: typeof next.updated_at === "string" ? next.updated_at : env.createdAt,
    data: {
      scope: env.externalScope,
      spaceName: env.spaceName,
      database: {
        id: next.parent_id,
        title: extractPageTitle(parent) || "Untitled",
        url: env.pageUrlOf(next.parent_id),
      },
      row: {
        id: env.pageId,
        title: nextTitle || "Untitled",
        url: env.pageUrlOf(env.pageId),
        properties,
        namedProperties,
      },
      changedProperties,
      titleChanged,
      actor: env.actorDto,
      contextHints: {
        rowEndpoint: `/api/v1/pages/${encodeURIComponent(env.pageId)}`,
        databaseEndpoint: `/api/v1/databases/${encodeURIComponent(next.parent_id)}`,
      },
    },
  };
}

export function resolvePageMutationEvent(
  store: Store,
  change: PageMutationEvent,
  siteUrl: string,
  createdAt: string,
): ResolvedPageMutation | null {
  const { scope, pageId, previous, next, actor } = change;
  if (!next || next.archived || next.purging) return null;

  const env: MutationEnvelope = {
    scope,
    externalScope: scope.startsWith("user:") ? "personal" : scope,
    spaceName: resolveSpaceName(store, scope),
    pageId,
    createdAt,
    actorDto: {
      userId: actor.user.id,
      name: actor.displayName ?? actor.user.displayName,
      isAgent: Boolean(actor.tokenId),
      tokenId: actor.tokenId ?? null,
    },
    pageUrlOf: (idVal: string) => {
      const p = `/?page=${encodeURIComponent(idVal)}`;
      return siteUrl ? `${siteUrl}${p}` : p;
    },
  };

  if (next.kind === "memo") return resolveMemoMutation(store, env, previous, next);
  if (next.kind === "todo") return resolveTodoMutation(env, previous, next);
  return resolveDatabaseRowMutation(store, env, previous, next);
}
