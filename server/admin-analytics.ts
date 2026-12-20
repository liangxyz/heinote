import type { Express, Request, Response } from "express";
import type { Store } from "./store.ts";
import {
  buildRecentDays,
  classifyMime,
  FILE_CATEGORY_LABELS,
  formatDayInTimezone,
  githubLoginsByUser,
  hasTable,
  loadPageMetas,
  scopeOwnerMap,
  type AdminContext,
  type FileCategory,
} from "./admin.ts";

interface DailySeriesPoint {
  day: string;
  dauWeb: number;
  dauAgent: number;
  dauTotal: number;
  newUsers: number;
  pagesCreated: number;
  memosCreated: number;
  todosCreated: number;
  chatMessages: number;
}

function buildAdminOverview(ctx: AdminContext) {
  const { store, getOnlineStats, isRegistrationOpen } = ctx;
  const tz = store.quotas.timezone;
  const today = store.quotas.today();
  const userRows = store.all("SELECT id, created_at, disabled FROM users");
  const users = userRows.length;
  const disabledUsers = userRows.filter((row) => Number(row.disabled ?? 0) !== 0).length;
  const newToday = userRows.filter((row) => row.created_at != null && formatDayInTimezone(String(row.created_at), tz) === today).length;

  const active = Number(store.one("SELECT count(*) AS n FROM knowledge_bases WHERE archived=0")?.n ?? 0);
  const archived = Number(store.one("SELECT count(*) AS n FROM knowledge_bases WHERE archived=1")?.n ?? 0);
  const rows = store.quotas.usageRows();
  const personal = rows.filter((row) => row.kind === "user").reduce((sum, row) => sum + row.used, 0);
  const teams = rows.filter((row) => row.kind === "kb").reduce((sum, row) => sum + row.used, 0);
  const disk = store.quotas.diskUsage();
  const over = rows.filter((row) => row.over > 0).map((row) => ({ ...row, label: store.quotas.describe(`${row.kind}:${row.id}`) }));

  const days7 = buildRecentDays(7, tz);
  const days30 = buildRecentDays(30, tz);
  const day7Start = days7[0] ?? today;
  const day30Start = days30[0] ?? today;
  const dau = Number(store.one("SELECT count(DISTINCT user_id) AS n FROM user_daily_activity WHERE day=?", today)?.n ?? 0);
  const wau = Number(store.one("SELECT count(DISTINCT user_id) AS n FROM user_daily_activity WHERE day>=?", day7Start)?.n ?? 0);
  const mau = Number(store.one("SELECT count(DISTINCT user_id) AS n FROM user_daily_activity WHERE day>=?", day30Start)?.n ?? 0);
  const online = getOnlineStats();

  const pageMetas = loadPageMetas(store);
  let docCount = 0;
  let dbCount = 0;
  let appCount = 0;
  let memoCount = 0;
  let todoCount = 0;
  for (const p of pageMetas) {
    if (p.archived || p.purging) continue;
    if (p.kind === "database") dbCount++;
    else if (p.kind === "app") appCount++;
    else if (p.kind === "memo") memoCount++;
    else if (p.kind === "todo") todoCount++;
    else docCount++;
  }
  const shareCount = Number(store.one("SELECT count(*) AS n FROM shares")?.n ?? 0);
  const chatCount = hasTable(store, "page_messages")
    ? Number(store.one("SELECT count(*) AS n FROM page_messages")?.n ?? 0)
    : 0;

  const cutoff7dIso = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const tokenTotal = Number(store.one("SELECT count(*) AS n FROM tokens")?.n ?? 0);
  const tokenActive7d = Number(store.one("SELECT count(*) AS n FROM tokens WHERE last_used_at IS NOT NULL AND last_used_at>=?", cutoff7dIso)?.n ?? 0);
  const mcpGrants = hasTable(store, "oauth_grants")
    ? Number(store.one("SELECT count(*) AS n FROM oauth_grants")?.n ?? 0)
    : 0;
  const webhooksEnabled = Number(store.one("SELECT count(*) AS n FROM tokens WHERE webhook_enabled=1")?.n ?? 0);
  const webhooksPaused = Number(store.one("SELECT count(*) AS n FROM tokens WHERE webhook_paused_reason IS NOT NULL AND webhook_paused_reason != ''")?.n ?? 0);

  const nowMs = Date.now();
  const pendingAgentAuth = Number(store.one("SELECT count(*) AS n FROM agent_auth_requests WHERE status='pending' AND expires>?", nowMs)?.n ?? 0);
  const pendingShareJoin = hasTable(store, "share_join_requests")
    ? Number(store.one("SELECT count(*) AS n FROM share_join_requests WHERE status='pending' AND expires>?", nowMs)?.n ?? 0)
    : 0;

  return {
    timezone: tz,
    users,
    newToday,
    teams: { active, archived },
    quotaBytes: { personal, teams, total: personal + teams },
    disk,
    over,
    activeUsers: { dau, wau, mau, onlineNow: online.onlineUsers, connections: online.connections, disabled: disabledUsers },
    content: { pages: docCount, databases: dbCount, apps: appCount, memos: memoCount, todos: todoCount, shares: shareCount, chatMessages: chatCount },
    agents: { tokens: tokenTotal, active7d: tokenActive7d, mcpGrants, webhooksEnabled, webhooksPaused },
    registrationOpen: isRegistrationOpen(),
    pendingApprovals: { agentAuth: pendingAgentAuth, shareJoin: pendingShareJoin },
  };
}

function buildUserBreakdown(
  store: Store,
  tz: string,
  nowMs: number,
  startDay: string,
  dayIndex: Map<string, number>,
  series: DailySeriesPoint[],
) {
  for (const row of store.all(
    `SELECT day,
            COUNT(DISTINCT user_id) AS dau_total,
            COUNT(DISTINCT CASE WHEN web_hits > 0 THEN user_id END) AS dau_web,
            COUNT(DISTINCT CASE WHEN agent_hits > 0 THEN user_id END) AS dau_agent
     FROM user_daily_activity
     WHERE day >= ?
     GROUP BY day`,
    startDay,
  )) {
    const idx = dayIndex.get(String(row.day));
    if (idx === undefined) continue;
    series[idx]!.dauTotal = Number(row.dau_total ?? 0);
    series[idx]!.dauWeb = Number(row.dau_web ?? 0);
    series[idx]!.dauAgent = Number(row.dau_agent ?? 0);
  }

  const githubUsers = githubLoginsByUser(store);
  const userRows = store.all("SELECT id, site_role, password, created_at, disabled, last_active_at FROM users");
  const cut7 = new Date(nowMs - 7 * 86_400_000).toISOString();
  const cut30 = new Date(nowMs - 30 * 86_400_000).toISOString();
  let active7d = 0;
  let active30d = 0;
  let dormant30d = 0;
  let disabled = 0;
  let admins = 0;
  let githubBound = 0;
  let passwordOnly = 0;
  for (const u of userRows) {
    const uid = String(u.id);
    const isDisabled = Number(u.disabled ?? 0) !== 0;
    if (isDisabled) disabled++;
    if (String(u.site_role) === "admin") admins++;
    if (githubUsers.has(uid)) githubBound++;
    else if (u.password) passwordOnly++;
    const lastAct = u.last_active_at == null ? null : String(u.last_active_at);
    if (lastAct && lastAct >= cut7) active7d++;
    if (lastAct && lastAct >= cut30) active30d++;
    else if (!isDisabled) dormant30d++;
    if (u.created_at != null) {
      const d = formatDayInTimezone(String(u.created_at), tz);
      const idx = d ? dayIndex.get(d) : undefined;
      if (idx !== undefined) series[idx]!.newUsers++;
    }
  }
  return { total: userRows.length, active7d, active30d, dormant30d, disabled, admins, githubBound, passwordOnly };
}

function buildContentBreakdown(
  store: Store,
  days: number,
  tz: string,
  nowMs: number,
  dayIndex: Map<string, number>,
  series: DailySeriesPoint[],
) {
  const pageMetas = loadPageMetas(store);
  const contentBreakdown = {
    documents: 0,
    databases: 0,
    apps: 0,
    memos: 0,
    todosActive: 0,
    todosCompleted: 0,
    shelved: 0,
    trashed: 0,
    shares: Number(store.one("SELECT count(*) AS n FROM shares")?.n ?? 0),
    chatMessages: 0,
  };
  for (const p of pageMetas) {
    if (p.purging) continue;
    if (p.archived) { contentBreakdown.trashed++; continue; }
    if (p.shelved) contentBreakdown.shelved++;
    if (p.kind === "database") contentBreakdown.databases++;
    else if (p.kind === "app") contentBreakdown.apps++;
    else if (p.kind === "memo") contentBreakdown.memos++;
    else if (p.kind === "todo") {
      if (p.completedAt) contentBreakdown.todosCompleted++;
      else contentBreakdown.todosActive++;
    } else {
      contentBreakdown.documents++;
    }
    if (p.createdAt) {
      const d = formatDayInTimezone(p.createdAt, tz);
      const idx = d ? dayIndex.get(d) : undefined;
      if (idx !== undefined) {
        if (p.kind === "memo") series[idx]!.memosCreated++;
        else if (p.kind === "todo") series[idx]!.todosCreated++;
        else series[idx]!.pagesCreated++;
      }
    }
  }

  if (hasTable(store, "page_messages")) {
    contentBreakdown.chatMessages = Number(store.one("SELECT count(*) AS n FROM page_messages")?.n ?? 0);
    const windowStartIso = new Date(nowMs - (days + 1) * 86_400_000).toISOString();
    for (const m of store.all("SELECT created_at FROM page_messages WHERE created_at>=?", windowStartIso)) {
      const d = formatDayInTimezone(String(m.created_at), tz);
      const idx = d ? dayIndex.get(d) : undefined;
      if (idx !== undefined) series[idx]!.chatMessages++;
    }
  }
  return contentBreakdown;
}

function buildStorageBreakdown(store: Store) {
  let recordsBytes = 0;
  let versionsBytes = 0;
  for (const r of store.all("SELECT collection, COALESCE(SUM(length(CAST(value AS BLOB))),0) AS bytes FROM records GROUP BY collection")) {
    const col = String(r.collection);
    const b = Number(r.bytes ?? 0);
    if (col === "versions") versionsBytes += b;
    else recordsBytes += b;
  }

  const categoryAgg = new Map<FileCategory, { count: number; bytes: number }>();
  const allCats: FileCategory[] = ["image", "video", "audio", "document", "archive", "other"];
  for (const cat of allCats) categoryAgg.set(cat, { count: 0, bytes: 0 });

  let deduplicatedFileBytes = 0;
  for (const f of store.all("SELECT hash, MIN(type) AS type, MIN(path) AS path, MIN(size) AS size FROM files GROUP BY hash")) {
    const size = Number(f.size ?? 0);
    deduplicatedFileBytes += size;
    const cat = classifyMime(String(f.type ?? ""), String(f.path ?? ""));
    const bucket = categoryAgg.get(cat)!;
    bucket.count++;
    bucket.bytes += size;
  }
  const fileTypes = allCats
    .map((category) => ({
      category,
      label: FILE_CATEGORY_LABELS[category],
      count: categoryAgg.get(category)!.count,
      bytes: categoryAgg.get(category)!.bytes,
    }))
    .sort((a, b) => b.bytes - a.bytes);

  const quotaRows = store.quotas.usageRows();
  const { scopeToUser, kbIds, kbNames, userLabels } = scopeOwnerMap(store);
  const topUsers = quotaRows
    .filter((r) => r.kind === "user")
    .sort((a, b) => b.used - a.used)
    .slice(0, 10)
    .map((r) => ({ id: r.id, label: userLabels.get(r.id) ?? store.quotas.describe(`user:${r.id}`), used: r.used, limit: r.limit, over: r.over }));
  const topTeams = quotaRows
    .filter((r) => r.kind === "kb")
    .sort((a, b) => b.used - a.used)
    .slice(0, 10)
    .map((r) => ({ id: r.id, label: kbNames.get(r.id) ?? store.quotas.describe(`kb:${r.id}`), used: r.used, limit: r.limit, over: r.over }));

  const largestFiles = store.all(
    `SELECT scope, path, type, size, created_at
     FROM files
     WHERE scope NOT LIKE 'avatar:%'
     ORDER BY size DESC
     LIMIT 20`,
  ).map((f) => {
    const scope = String(f.scope);
    const isKb = kbIds.has(scope);
    const ownerId = isKb ? scope : (scopeToUser.get(scope) ?? scope);
    const ownerLabel = isKb ? (kbNames.get(scope) ?? scope) : (userLabels.get(ownerId) ?? scope);
    const rawPath = String(f.path ?? "");
    const fileName = rawPath.split("/").pop() || rawPath;
    return {
      scope,
      ownerKind: isKb ? ("kb" as const) : ("user" as const),
      ownerId,
      ownerLabel,
      fileName,
      category: classifyMime(String(f.type ?? ""), rawPath),
      type: String(f.type ?? "application/octet-stream"),
      size: Number(f.size ?? 0),
      createdAt: f.created_at == null ? null : String(f.created_at),
    };
  });

  const disk = store.quotas.diskUsage();
  return {
    recordsBytes,
    versionsBytes,
    filesBytes: deduplicatedFileBytes,
    databaseBytes: disk.databaseBytes,
    attachmentsBytes: disk.attachmentsBytes,
    freeBytes: disk.freeBytes,
    fileTypes,
    topUsers,
    topTeams,
    largestFiles,
  };
}

function buildAgentEcosystem(store: Store, days: number, nowMs: number) {
  const cut7 = new Date(nowMs - 7 * 86_400_000).toISOString();
  const mcpTokenIds = new Set(
    hasTable(store, "oauth_grants")
      ? store.all("SELECT token_id FROM oauth_grants").map((r) => String(r.token_id))
      : [],
  );
  const tokenRows = store.all(
    `SELECT t.id, t.user_id, t.name, t.display_name, t.access, t.last_used_at,
            t.webhook_enabled, t.webhook_paused_reason, t.webhook_fail_count, t.webhook_last_status,
            u.handle AS user_handle, u.display_name AS user_name
     FROM tokens t
     JOIN users u ON u.id = t.user_id
     ORDER BY COALESCE(t.last_used_at, t.created_at) DESC`,
  );
  let active7dTokens = 0;
  let webhooksEnabled = 0;
  let webhooksPaused = 0;
  for (const t of tokenRows) {
    if (t.last_used_at != null && String(t.last_used_at) >= cut7) active7dTokens++;
    if (Number(t.webhook_enabled ?? 0) !== 0) webhooksEnabled++;
    if (t.webhook_paused_reason != null && String(t.webhook_paused_reason) !== "") webhooksPaused++;
  }
  const mcpClients = hasTable(store, "oauth_clients")
    ? Number(store.one("SELECT count(*) AS n FROM oauth_clients")?.n ?? 0)
    : 0;

  const deliveriesWindow = { total: 0, delivered: 0, failed: 0, pending: 0 };
  if (hasTable(store, "webhook_deliveries")) {
    const winIso = new Date(nowMs - days * 86_400_000).toISOString();
    for (const row of store.all(
      "SELECT status, count(*) AS n FROM webhook_deliveries WHERE created_at>=? GROUP BY status",
      winIso,
    )) {
      const st = String(row.status);
      const n = Number(row.n ?? 0);
      deliveriesWindow.total += n;
      if (st === "delivered") deliveriesWindow.delivered += n;
      else if (st === "failed" || st === "cancelled") deliveriesWindow.failed += n;
      else deliveriesWindow.pending += n;
    }
  }

  const topTokens = tokenRows.slice(0, 10).map((t) => ({
    id: String(t.id),
    name: String(t.display_name || t.name),
    userId: String(t.user_id),
    userLabel: `${String(t.user_name || t.user_handle)} (@${String(t.user_handle)})`,
    access: String(t.access) as "read" | "write",
    isMcp: mcpTokenIds.has(String(t.id)),
    lastUsedAt: t.last_used_at == null ? null : String(t.last_used_at),
    webhookEnabled: Number(t.webhook_enabled ?? 0) !== 0,
    webhookPausedReason: t.webhook_paused_reason == null ? null : String(t.webhook_paused_reason),
    webhookFailCount: Number(t.webhook_fail_count ?? 0),
  }));

  return {
    totalTokens: tokenRows.length,
    active7dTokens,
    mcpClients,
    mcpGrants: mcpTokenIds.size,
    webhooksEnabled,
    webhooksPaused,
    deliveriesWindow,
    topTokens,
  };
}

function buildAdminAnalytics(store: Store, rawDays: number) {
  const days = rawDays === 7 || rawDays === 90 ? rawDays : 30;
  const tz = store.quotas.timezone;
  const nowMs = Date.now();
  const dayList = buildRecentDays(days, tz);
  const dayIndex = new Map<string, number>();
  const series: DailySeriesPoint[] = dayList.map((day, idx) => {
    dayIndex.set(day, idx);
    return {
      day,
      dauWeb: 0,
      dauAgent: 0,
      dauTotal: 0,
      newUsers: 0,
      pagesCreated: 0,
      memosCreated: 0,
      todosCreated: 0,
      chatMessages: 0,
    };
  });
  const startDay = dayList[0] ?? store.quotas.today();
  const userBreakdown = buildUserBreakdown(store, tz, nowMs, startDay, dayIndex, series);
  const contentBreakdown = buildContentBreakdown(store, days, tz, nowMs, dayIndex, series);
  const storageBreakdown = buildStorageBreakdown(store);
  const agentEcosystem = buildAgentEcosystem(store, days, nowMs);

  return {
    days,
    timezone: tz,
    activitySeries: series,
    userBreakdown,
    contentBreakdown,
    storageBreakdown,
    agentEcosystem,
  };
}

export function attachAdminOverviewRoutes(app: Express, ctx: AdminContext): void {
  const { admin, adminRead } = ctx;
  app.get("/api/admin/overview", (req, res) => { admin(req); res.json(buildAdminOverview(ctx)); });
  app.get("/api/v1/admin/overview", (req, res) => { adminRead(req); res.json(buildAdminOverview(ctx)); });
}

export function attachAdminAnalyticsRoutes(app: Express, ctx: AdminContext): void {
  const { store, admin, adminRead } = ctx;
  const sendAnalytics = (req: Request, res: Response) => {
    res.json(buildAdminAnalytics(store, Number(req.query.days ?? 30)));
  };
  app.get("/api/admin/analytics", (req, res) => { admin(req); sendAnalytics(req, res); });
  app.get("/api/v1/admin/analytics", (req, res) => { adminRead(req); sendAnalytics(req, res); });
}
