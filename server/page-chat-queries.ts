import {
  extractMentionedUserIds,
  formatChatPlainText,
  normalizeChatMode,
  redactPrivatePagesInBody,
  supportsPageChat,
  type ChatAgentCandidate,
  type ChatUnreadItem,
  type ChatUnreadSummary,
} from "../src/core/page-chat.ts";
import { pageName } from "../src/core/block-tree.ts";
import type { NotePage, StoredFile } from "../src/core/types.ts";
import { fail, type Actor, type Row, type Store } from "./store.ts";
import {
  chatActorTokenId,
  externalScope,
  extractTitleFromRecord,
  fold,
  resolveAuthorName,
  safeJsonParse,
  tokenMatchesScope,
  type ChatAgentRuntimeDeps,
  type ChatSearchMatch,
  type DiscoverableAgentDto,
  type MessageRow,
} from "./page-chat-types.ts";

export function searchWorkspaceChatMessages(
  store: Store,
  who: Actor,
  query: string,
  wantedScope?: string,
): ChatSearchMatch[] {
  const q = fold(query.trim());
  if (!q) return [];
  const scopes: string[] = [];
  if (wantedScope) {
    if (store.scopeAllowed(who, wantedScope)) scopes.push(wantedScope);
  } else {
    if (store.scopeAllowed(who, "personal")) scopes.push(`user:${who.user.id}`);
    for (const row of store.all("SELECT space_id FROM members WHERE user_id=?", who.user.id)) {
      const sid = String(row.space_id);
      if (store.scopeAllowed(who, sid)) scopes.push(sid);
    }
  }
  if (!scopes.length) return [];

  // Use the derived chat search index to narrow candidates to only matching
  // messages (newest first), avoiding a full scan of `page_messages`.
  const candidates = store.searchIndex.findChatCandidates(scopes, q);
  if (!candidates.length) return [];

  // Deduplicate to newest candidate per (scope, page_id) first; if a message
  // fails exact post-check (e.g. a renamed user display name), keep candidates
  // in order so the next newest match for that page can still win.
  const rowsById = new Map<string, MessageRow>();
  const candidateIds = candidates.map((c) => c.message_id);
  for (let i = 0; i < candidateIds.length; i += 400) {
    const chunk = candidateIds.slice(i, i + 400);
    const marks = chunk.map(() => "?").join(",");
    const fetched = store.all(
      `SELECT id, scope, page_id, author_user_id, author_token_id, author_name, body, quote_preview, created_at
       FROM page_messages
       WHERE id IN (${marks})`,
      ...chunk,
    ) as MessageRow[];
    for (const row of fetched) rowsById.set(String(row.id), row);
  }

  const pageTitleCache = new Map<string, string | null>();
  const resolveTitle = (scope: string, pid: string): string | null => {
    const key = `${scope}\0${pid}`;
    if (pageTitleCache.has(key)) return pageTitleCache.get(key) ?? null;
    const rec = store.record(scope, "pages", pid);
    const title = rec ? extractTitleFromRecord(rec) : null;
    pageTitleCache.set(key, title);
    return title;
  };
  const userNameCache = new Map<string, string>();
  const resolveUser = (uid: string, fb?: string): string => {
    let cached = userNameCache.get(uid);
    if (cached === undefined) {
      cached = store.userById(uid)?.displayName ?? "";
      userNameCache.set(uid, cached);
    }
    return cached || fb || "用户";
  };

  const matches: ChatSearchMatch[] = [];
  const bestByPage = new Set<string>();
  for (const cand of candidates) {
    const key = `${cand.scope}\0${cand.page_id}`;
    if (bestByPage.has(key)) continue;
    const row = rowsById.get(cand.message_id);
    if (!row) continue;
    const bodyText = String(row.body ?? "");
    const quoteText = String(row.quote_preview ?? "");
    const searchable = formatChatPlainText(
      bodyText,
      (pid) => resolveTitle(String(row.scope), pid),
      resolveUser,
    );
    const hitSource = fold(searchable).includes(q)
      ? searchable
      : (quoteText && fold(quoteText).includes(q) ? quoteText : "");
    if (!hitSource) continue;
    bestByPage.add(key);
    matches.push({
      pageId: String(row.page_id),
      scope: String(row.scope),
      messageId: String(row.id),
      authorName: resolveAuthorName(store, row),
      excerpt: hitSource.slice(0, 100),
      createdAt: String(row.created_at),
    });
  }
  return matches;
}

/** Search public-visible chat messages across all pages in a public share tree. */
export function searchPublicChatMessages(
  store: Store,
  token: string,
  query: string,
): Array<{ pageId: string; messageId: string; authorName: string; excerpt: string; createdAt: string }> {
  const q = fold(query.trim());
  if (!q) return [];
  const share = store.shareByKey(token);
  if (!share) fail(404, "分享链接已失效。", "not_found");
  const chatMode = normalizeChatMode(share.chat_mode);
  if (chatMode === "hidden") return [];

  const published = store.published(token);
  const allowedPages = new Map<string, NotePage>(published.pages.map((p) => [p.id, p]));
  const allowedIds = new Set(allowedPages.keys());
  const pageIdList = [...allowedIds];
  if (!pageIdList.length) return [];

  const rows: MessageRow[] = [];
  // Redacted private page mentions turn into literal "[私密页面]" on public read;
  // only fall back to scanning share messages when the query could match that placeholder.
  const mayMatchRedactedLabel = "私密页面".includes(q);
  if (!mayMatchRedactedLabel) {
    const candidateIds = store.searchIndex
      .findChatCandidates([published.scope], q)
      .filter((c) => allowedIds.has(c.page_id))
      .map((c) => c.message_id);
    for (let i = 0; i < candidateIds.length; i += 400) {
      const chunk = candidateIds.slice(i, i + 400);
      const marks = chunk.map(() => "?").join(",");
      rows.push(
        ...(store.all(
          `SELECT id, scope, page_id, author_user_id, author_token_id, author_name, body, quote_preview, created_at
           FROM page_messages
           WHERE id IN (${marks})`,
          ...chunk,
        ) as MessageRow[]),
      );
    }
  } else {
    for (let i = 0; i < pageIdList.length; i += 400) {
      const chunk = pageIdList.slice(i, i + 400);
      const marks = chunk.map(() => "?").join(",");
      rows.push(
        ...(store.all(
          `SELECT id, scope, page_id, author_user_id, author_token_id, author_name, body, quote_preview, created_at
           FROM page_messages
           WHERE scope=? AND page_id IN (${marks})
           ORDER BY created_at DESC`,
          published.scope,
          ...chunk,
        ) as MessageRow[]),
      );
    }
  }
  rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));

  const userNameCache = new Map<string, string>();
  const resolveUser = (uid: string, fb?: string): string => {
    let cached = userNameCache.get(uid);
    if (cached === undefined) {
      cached = store.userById(uid)?.displayName ?? "";
      userNameCache.set(uid, cached);
    }
    return cached || fb || "用户";
  };

  const results: Array<{ pageId: string; messageId: string; authorName: string; excerpt: string; createdAt: string }> = [];
  const seenPages = new Set<string>();
  for (const row of rows) {
    const pid = String(row.page_id);
    if (seenPages.has(pid)) continue;
    const redacted = redactPrivatePagesInBody(String(row.body ?? ""), allowedIds);
    const plain = formatChatPlainText(
      redacted,
      (refId) => {
        const p = allowedPages.get(refId);
        return p ? (pageName(p) || "Untitled") : null;
      },
      resolveUser,
    );
    const quoteText = String(row.quote_preview ?? "");
    const hitText = fold(plain).includes(q) ? plain : (quoteText && fold(quoteText).includes(q) ? quoteText : "");
    if (!hitText) continue;
    seenPages.add(pid);
    results.push({
      pageId: pid,
      messageId: String(row.id),
      authorName: resolveAuthorName(store, row),
      excerpt: hitText.slice(0, 100),
      createdAt: String(row.created_at),
    });
  }
  return results;
}

/** Compute unread chat summary for `who` across personal and all joined spaces. */
export function getChatUnreadSummary(store: Store, who: Actor): ChatUnreadSummary {
  const userId = who.user.id;
  const scopes: string[] = [];
  const spaceNames = new Map<string, string>();
  if (store.scopeAllowed(who, "personal")) {
    scopes.push(`user:${userId}`);
    spaceNames.set(`user:${userId}`, "个人空间");
  }
  for (const row of store.all(
    "SELECT s.id, s.name FROM spaces s JOIN members m ON s.id=m.space_id WHERE m.user_id=?",
    userId,
  )) {
    const sid = String(row.id);
    if (!store.scopeAllowed(who, sid)) continue;
    scopes.push(sid);
    spaceNames.set(sid, String(row.name));
  }
  if (!scopes.length) return { totalUnread: 0, totalMentions: 0, pages: [] };

  const marks = scopes.map(() => "?").join(",");
  const rows = store.all(
    `SELECT m.id, m.scope, m.page_id, m.author_user_id, m.author_token_id, m.author_name,
            m.source, m.body, m.mentions_json, m.attachments_json, m.reply_to_id, m.created_at
     FROM page_messages m
     LEFT JOIN page_chat_reads r
       ON r.user_id=? AND r.scope=m.scope AND r.page_id=m.page_id
     WHERE m.scope IN (${marks})
       AND (r.last_read_at IS NULL OR m.created_at > r.last_read_at)
       AND NOT (m.author_user_id=? AND m.author_token_id IS NULL)
     ORDER BY m.created_at DESC`,
    userId,
    ...scopes,
    userId,
  ) as MessageRow[];

  if (!rows.length) return { totalUnread: 0, totalMentions: 0, pages: [] };

  const replyIds = [...new Set(rows.map((r) => r.reply_to_id).filter((v): v is string => Boolean(v)))];
  const replyAuthors = new Map<string, string>();
  for (let i = 0; i < replyIds.length; i += 400) {
    const chunk = replyIds.slice(i, i + 400);
    const rMarks = chunk.map(() => "?").join(",");
    for (const r of store.all(`SELECT id, author_user_id FROM page_messages WHERE id IN (${rMarks})`, ...chunk)) {
      replyAuthors.set(String(r.id), String(r.author_user_id));
    }
  }

  const getPageMeta = (scope: string, pageId: string): { title: string; icon: string; spaceId: string } | null => {
    const rec = store.record(scope, "pages", pageId);
    if (!rec || rec.purging || !supportsPageChat(String(rec.kind ?? ""))) return null;
    const trash = store.pageTrashState(scope, pageId);
    if (trash.archived || trash.purging) return null;
    const library = store.knowledgeBases.get(scope);
    const spaceId = scope.startsWith("user:") ? "personal" : (library ? scope : "personal");
    return {
      title: extractTitleFromRecord(rec),
      icon: typeof rec.icon === "string" ? rec.icon : "",
      spaceId,
    };
  };

  const grouped = new Map<string, ChatUnreadItem>();
  for (const row of rows) {
    const scope = String(row.scope);
    const pageId = String(row.page_id);
    const key = `${scope}\0${pageId}`;
    const meta = getPageMeta(scope, pageId);
    if (!meta) continue;

    const mentions = safeJsonParse<Array<{ kind?: string; userId?: string }>>(row.mentions_json, []);
    const isMention = mentions.some((m) => m.kind === "user" && m.userId === userId)
      || extractMentionedUserIds(String(row.body ?? "")).includes(userId);
    const isReply = Boolean(row.reply_to_id && replyAuthors.get(String(row.reply_to_id)) === userId);
    const isPublic = row.source === "public";

    const existing = grouped.get(key);
    if (!existing) {
      const files = safeJsonParse<StoredFile[]>(row.attachments_json, []);
      const plain = formatChatPlainText(
        String(row.body ?? ""),
        (pid) => {
          const rec = store.record(scope, "pages", pid);
          return rec ? extractTitleFromRecord(rec) : null;
        },
        (uid, fb) => store.userById(uid)?.displayName || fb || "用户",
      );
      const excerpt = (plain || (files.length ? `[附件] ${files[0].name}` : "")).slice(0, 90);
      grouped.set(key, {
        pageId,
        scope: externalScope(scope),
        spaceId: meta.spaceId,
        spaceName: spaceNames.get(scope) ?? scope,
        pageTitle: meta.title,
        pageIcon: meta.icon,
        unreadCount: 1,
        mentionCount: isMention ? 1 : 0,
        replyCount: isReply ? 1 : 0,
        publicCount: isPublic ? 1 : 0,
        latestMessageId: String(row.id),
        latestAuthorName: resolveAuthorName(store, row),
        latestExcerpt: excerpt,
        latestSource: isPublic ? "public" : "workspace",
        latestAt: String(row.created_at),
      });
    } else {
      existing.unreadCount += 1;
      if (isMention) existing.mentionCount += 1;
      if (isReply) existing.replyCount += 1;
      if (isPublic) existing.publicCount += 1;
    }
  }

  const pages = [...grouped.values()].sort((a, b) => b.latestAt.localeCompare(a.latestAt));
  let totalUnread = 0;
  let totalMentions = 0;
  for (const item of pages) {
    totalUnread += item.unreadCount;
    totalMentions += item.mentionCount;
  }
  return { totalUnread, totalMentions, pages };
}

export function listDiscoverableAgents(
  store: Store,
  who: Actor,
  requestedSpace?: string,
  runtime?: ChatAgentRuntimeDeps,
): { scope: string; agents: DiscoverableAgentDto[] } {
  const targetScopes: string[] = [];
  if (requestedSpace !== undefined && requestedSpace.trim() !== "") {
    const reqScope = requestedSpace.trim();
    const canonical = store.scope(who, reqScope === "personal" ? "personal" : reqScope);
    targetScopes.push(canonical);
  } else {
    if (store.scopeAllowed(who, "personal")) targetScopes.push(`user:${who.user.id}`);
    for (const row of store.all("SELECT space_id FROM members WHERE user_id=?", who.user.id)) {
      const sid = String(row.space_id);
      if (store.scopeAllowed(who, sid)) targetScopes.push(sid);
    }
  }

  const byToken = new Map<string, DiscoverableAgentDto>();
  for (const canonicalScope of targetScopes) {
    const extScope = externalScope(canonicalScope);
    let rows: Row[];
    if (canonicalScope.startsWith("user:")) {
      const ownerId = canonicalScope.slice("user:".length);
      if (ownerId !== who.user.id) continue;
      rows = store.all(
        `SELECT t.id, t.user_id, t.name, t.display_name, t.avatar, t.allowed_scopes,
                t.webhook_enabled, t.webhook_url, t.webhook_secret, t.webhook_shared_trigger,
                u.display_name AS owner_name
         FROM tokens t
         JOIN users u ON u.id = t.user_id
         WHERE t.user_id = ?
           AND t.device_id IS NULL
         ORDER BY t.created_at ASC`,
        ownerId,
      );
    } else {
      rows = store.all(
        `SELECT t.id, t.user_id, t.name, t.display_name, t.avatar, t.allowed_scopes,
                t.webhook_enabled, t.webhook_url, t.webhook_secret, t.webhook_shared_trigger,
                u.display_name AS owner_name
         FROM tokens t
         JOIN members m ON m.user_id = t.user_id AND m.space_id = ?
         JOIN users u ON u.id = t.user_id
         WHERE t.device_id IS NULL
           AND (t.user_id = ? OR t.webhook_shared_trigger = 1)
         ORDER BY CASE WHEN t.user_id = ? THEN 0 ELSE 1 END, t.created_at ASC`,
        canonicalScope,
        who.user.id,
        who.user.id,
      );
    }

    for (const row of rows) {
      const ownerUserId = String(row.user_id);
      if (!tokenMatchesScope(ownerUserId, canonicalScope, row.allowed_scopes)) continue;
      const tokenId = String(row.id);
      const isOwn = ownerUserId === who.user.id;
      const selfTokenId = chatActorTokenId(who);
      const isSelf = Boolean(selfTokenId && selfTokenId === tokenId);
      const sharedTrigger = Number(row.webhook_shared_trigger ?? 1) === 1;
      const webhookEnabled = Number(row.webhook_enabled ?? 0) === 1
        && Boolean(row.webhook_url)
        && Boolean(row.webhook_secret);
      const sseOnline = Boolean(runtime?.isTokenSseOnline?.(tokenId));
      const channel = sseOnline ? "sse" : webhookEnabled ? "webhook" : "offline";
      const canMention = !isSelf && (isOwn || sharedTrigger);

      const existing = byToken.get(tokenId);
      if (existing) {
        if (!existing.scopes.includes(extScope)) existing.scopes.push(extScope);
      } else {
        byToken.set(tokenId, {
          tokenId,
          name: String(row.name),
          displayName: String(row.display_name || row.name),
          avatar: row.avatar == null ? "initial" : String(row.avatar),
          ownerUserId,
          ownerName: String(row.owner_name || ""),
          isOwn,
          isSelf,
          sharedTrigger,
          webhookEnabled,
          canMention,
          scopes: [extScope],
          kind: "token",
          online: sseOnline || webhookEnabled,
          channel,
        });
      }
    }

    if (runtime?.runners) {
      for (const candidate of runtime.runners.listMentionableForScope(who, canonicalScope)) {
        const existing = byToken.get(candidate.tokenId);
        if (existing) {
          if (!existing.scopes.includes(extScope)) existing.scopes.push(extScope);
        } else {
          byToken.set(candidate.tokenId, {
            tokenId: candidate.tokenId,
            name: candidate.name,
            displayName: candidate.name,
            avatar: candidate.avatar,
            ownerUserId: candidate.ownerUserId,
            ownerName: candidate.ownerName,
            isOwn: candidate.isOwn,
            isSelf: Boolean(chatActorTokenId(who) && chatActorTokenId(who) === candidate.tokenId),
            sharedTrigger: candidate.sharedTrigger,
            webhookEnabled: false,
            canMention: !chatActorTokenId(who) || chatActorTokenId(who) !== candidate.tokenId,
            scopes: [extScope],
            kind: "runner",
            online: true,
            channel: "runner",
            deviceName: candidate.deviceName,
            adapter: candidate.adapter,
          });
        }
      }
    }
  }

  return {
    scope: requestedSpace?.trim() ? (requestedSpace.trim() === "personal" ? "personal" : requestedSpace.trim()) : "all",
    agents: [...byToken.values()],
  };
}

export function listMentionableAgentsForScope(
  store: Store,
  who: Actor,
  scope: string,
  canMentionMembers: boolean,
  runtime?: ChatAgentRuntimeDeps,
): ChatAgentCandidate[] {
  if (!canMentionMembers) return [];
  let rows: Row[];
  if (scope.startsWith("user:")) {
    const ownerId = scope.slice("user:".length);
    if (ownerId !== who.user.id) return [];
    rows = store.all(
      `SELECT t.id, t.user_id, t.name, t.display_name, t.avatar, t.allowed_scopes,
              t.webhook_enabled, t.webhook_url, t.webhook_secret, t.webhook_shared_trigger,
              u.display_name AS owner_name
       FROM tokens t
       JOIN users u ON u.id = t.user_id
       WHERE t.user_id = ?
         AND t.device_id IS NULL
         AND COALESCE(t.embed, 0) = 0
         AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.token_id = t.id)
       ORDER BY t.created_at ASC`,
      ownerId,
    );
  } else {
    rows = store.all(
      `SELECT t.id, t.user_id, t.name, t.display_name, t.avatar, t.allowed_scopes,
              t.webhook_enabled, t.webhook_url, t.webhook_secret, t.webhook_shared_trigger,
              u.display_name AS owner_name
       FROM tokens t
       JOIN members m ON m.user_id = t.user_id AND m.space_id = ?
       JOIN users u ON u.id = t.user_id
       WHERE t.device_id IS NULL
         AND COALESCE(t.embed, 0) = 0
         AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.token_id = t.id)
         AND (t.user_id = ? OR t.webhook_shared_trigger = 1)
       ORDER BY CASE WHEN t.user_id = ? THEN 0 ELSE 1 END, t.created_at ASC`,
      scope,
      who.user.id,
      who.user.id,
    );
  }

  const selfChatTokenId = chatActorTokenId(who);
  const tokenCandidates: ChatAgentCandidate[] = rows
    .filter((row) => tokenMatchesScope(String(row.user_id), scope, row.allowed_scopes))
    .filter((row) => !(selfChatTokenId && selfChatTokenId === String(row.id)))
    .map((row) => {
      const tokenId = String(row.id);
      const webhookReady = Number(row.webhook_enabled ?? 0) === 1
        && Boolean(row.webhook_url)
        && Boolean(row.webhook_secret);
      const sseOnline = Boolean(runtime?.isTokenSseOnline?.(tokenId));
      const channel: ChatAgentCandidate["channel"] = sseOnline ? "sse" : webhookReady ? "webhook" : "offline";
      return {
        tokenId,
        name: String(row.display_name || row.name),
        avatar: row.avatar == null ? "initial" : String(row.avatar),
        ownerUserId: String(row.user_id),
        ownerName: String(row.owner_name || ""),
        isOwn: String(row.user_id) === who.user.id,
        sharedTrigger: Number(row.webhook_shared_trigger ?? 1) === 1,
        kind: "token" as const,
        online: sseOnline || webhookReady,
        channel,
      };
    });

  const runnerCandidates = runtime?.runners
    ? runtime.runners.listMentionableForScope(who, scope)
    : [];

  const rank = (c: ChatAgentCandidate): number => {
    if (c.channel === "runner") return 0;
    if (c.channel === "sse") return 1;
    if (c.channel === "webhook") return 2;
    return 3;
  };

  return [...runnerCandidates, ...tokenCandidates].sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r !== 0) return r;
    if (a.isOwn !== b.isOwn) return a.isOwn ? -1 : 1;
    return a.name.localeCompare(b.name, "zh-CN");
  });
}
