import type { Express, Request } from "express";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { randomBytes, randomUUID } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import {
  extractMentionedPageIds,
  formatChatPlainText,
  type ChatAgentCandidate,
  type ChatAgentRunPhase,
  type ChatAgentRunStatus,
  type ChatMessageDto,
  type ChatRealtimeEvent,
  type ChatResolvedAgent,
} from "../src/core/page-chat.ts";
import { queryDatabaseRows } from "./agent-databases.ts";
import { exportPageMarkdown } from "./agent-pages.ts";
import { externalScope } from "./mutation.ts";
import { fail, hash, type Actor, type Row, type Store } from "./store.ts";
import { parseAllowedScopes, presetForName } from "./token-identity.ts";

const MAX_CONNECTIONS_GLOBAL = 200;
const MAX_CONNECTIONS_PER_USER = 10;
const MAX_AGENTS_PER_DEVICE = 32;
const MAX_PROFILES_PER_DEVICE = 64;
const MAX_PROFILES_PER_USER = 256;
const HEARTBEAT_MS = 30_000;
const DELEGATED_TOKEN_TTL_MS = 15 * 60_000;
const MAX_ACTIVE_RUNS_PER_USER = 16;
const MAX_PAGE_EXCERPT_CHARS = 16_000;
const MAX_RECENT_MESSAGES = 30;
const MAX_RECENT_CHAT_CHARS = 16_000;
const MAX_SINGLE_MESSAGE_CHARS = 2_500;
const MAX_PINNED_MESSAGES = 5;
const MAX_PINNED_MESSAGE_CHARS = 600;
const MAX_MENTIONED_PAGES = 3;
const MAX_MENTIONED_PAGE_CHARS = 3_000;
const MAX_REPLY_TARGET_CHARS = 2_000;
const MAX_STREAMING_TEXT_CHARS = 32_000;
const DEFAULT_MAX_AGENT_HOP = 6;

const nowIso = () => new Date().toISOString();

const reportedAgentSchema = z.object({
  key: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9._-]+$/),
  adapter: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(80),
  avatar: z.string().trim().max(64).optional(),
  protocol: z.string().trim().min(1).max(64).default("acp"),
  supportsSteer: z.boolean().optional().default(false),
  version: z.string().trim().max(64).optional(),
  binaryPath: z.string().trim().max(300).optional(),
});

const clientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    deviceId: z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9._-]+$/),
    deviceName: z.string().trim().min(1).max(100),
    platform: z.string().trim().max(64).optional().default(""),
    cliVersion: z.string().trim().max(64).optional().default(""),
    agents: z.array(reportedAgentSchema).max(MAX_AGENTS_PER_DEVICE),
  }),
  z.object({
    type: z.literal("agents_update"),
    agents: z.array(reportedAgentSchema).max(MAX_AGENTS_PER_DEVICE),
  }),
  z.object({
    type: z.literal("run_status"),
    runId: z.string().trim().min(1).max(120),
    phase: z.enum(["starting", "thinking", "tool", "streaming"]),
    detail: z.string().max(400).optional(),
    toolName: z.string().max(120).optional(),
    textDelta: z.string().max(16_000).optional(),
    text: z.string().max(MAX_STREAMING_TEXT_CHARS).optional(),
  }),
  z.object({
    type: z.literal("run_done"),
    runId: z.string().trim().min(1).max(120),
    finalText: z.string().max(100_000).optional(),
    selfReplied: z.boolean().optional(),
    sessionId: z.string().max(256).optional(),
    error: z.string().max(2000).optional(),
    cancelled: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("pong"),
  }),
]);

export type ReportedAgentInput = z.infer<typeof reportedAgentSchema>;

interface OnlineAgent {
  id: string;
  userId: string;
  deviceId: string;
  deviceName: string;
  key: string;
  adapter: string;
  displayName: string;
  avatar: string;
  protocol: string;
  supportsSteer: boolean;
  sharedTrigger: boolean;
  version?: string;
}

interface RunnerConnection {
  id: string;
  socket: WebSocket;
  userId: string;
  ownerName: string;
  tokenId: string;
  tokenDeviceId: string | null;
  tokenAccess: "read" | "write";
  allowedScopes: string[] | null;
  deviceId: string;
  deviceName: string;
  platform: string;
  cliVersion: string;
  connectedAt: string;
  alive: boolean;
  agents: Map<string, OnlineAgent>; // key -> OnlineAgent
}

interface DelegatedRunToken {
  rawToken: string;
  runId: string;
  userId: string;
  agentId: string;
  displayName: string;
  avatar: string;
  canonicalScope: string;
  externalScope: string;
  pageId: string;
  access: "read" | "write";
  expiresAt: number;
  repliedInChat: boolean;
}

interface ActiveRun {
  runId: string;
  connId: string;
  userId: string;
  triggeredByUserId: string;
  agentId: string;
  agentKey: string;
  agentName: string;
  agentAvatar: string;
  deviceName: string;
  supportsSteer: boolean;
  canonicalScope: string;
  externalScope: string;
  pageId: string;
  triggerMessageId: string;
  delegatedToken: string;
  status: ChatAgentRunStatus;
  repliedInChat: boolean;
  expiresAt: number;
}

export interface RunnerChatDispatchInput {
  canonicalScope: string;
  pageId: string;
  pageTitle: string;
  pageKind: string;
  message: ChatMessageDto;
  source: "workspace" | "public";
  senderUserId: string;
  senderTokenId: string | null;
  mentionedAgentTokenIds: string[];
  replyToTokenId: string | null;
  agentHop?: number;
  siteUrlOverride?: string;
}

export interface RunnerHubOptions {
  store: Store;
  notifyChat?: (canonicalScope: string, event: ChatRealtimeEvent, ownerUserId?: string) => void;
  notifyUser?: (userId: string, event: ChatRealtimeEvent) => void;
  postFallbackReply?: (params: {
    actor: Actor;
    pageId: string;
    body: string;
    replyToId: string;
  }) => void;
  defaultSiteUrl?: string;
  maxAgentHop?: number;
}

function stableRunnerAgentId(userId: string, deviceId: string, agentKey: string): string {
  return `ra_${hash(`${userId}\0${deviceId}\0${agentKey}`).slice(0, 16)}`;
}

function normalizeRunnerAvatar(adapter: string, name: string, requested?: string): string {
  const raw = (requested ?? "").trim();
  if (raw === "initial" || /^preset:(claude|codex|gpt|gemini|cursor|deepseek)$/.test(raw)) {
    return raw;
  }
  const byAdapter = presetForName(adapter) ?? presetForName(name);
  return byAdapter ? `preset:${byAdapter}` : "initial";
}

function scopeMatchesAllowed(ownerUserId: string, canonicalScope: string, allowedScopes: string[] | null): boolean {
  if (allowedScopes === null) return true;
  if (canonicalScope === `user:${ownerUserId}`) return allowedScopes.includes("personal");
  return allowedScopes.includes(canonicalScope);
}

export class AgentRunnerHub {
  private readonly store: Store;
  private readonly notifyChat?: RunnerHubOptions["notifyChat"];
  private readonly notifyUser?: RunnerHubOptions["notifyUser"];
  private readonly postFallbackReply?: RunnerHubOptions["postFallbackReply"];
  private defaultSiteUrl: string;
  private readonly maxAgentHop: number;

  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
  private readonly connections = new Map<string, RunnerConnection>();
  private readonly agentToConn = new Map<string, string>(); // agentId -> connId
  private readonly activeRuns = new Map<string, ActiveRun>(); // runId -> ActiveRun
  private readonly delegatedTokens = new Map<string, DelegatedRunToken>(); // tokenHash -> DelegatedRunToken
  private readonly heartbeatTimer: ReturnType<typeof setInterval>;

  constructor(options: RunnerHubOptions) {
    this.store = options.store;
    this.notifyChat = options.notifyChat;
    this.notifyUser = options.notifyUser;
    this.postFallbackReply = options.postFallbackReply;
    this.defaultSiteUrl = (options.defaultSiteUrl ?? "").replace(/\/+$/, "");
    this.maxAgentHop = options.maxAgentHop ?? DEFAULT_MAX_AGENT_HOP;

    this.heartbeatTimer = setInterval(() => this.tick(), HEARTBEAT_MS);
    this.heartbeatTimer.unref();
  }

  setDefaultSiteUrl(url: string): void {
    this.defaultSiteUrl = url.replace(/\/+$/, "");
  }

  /** Handles HTTP Upgrade requests targeting `/api/v1/runner/ws`. */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const pathname = (request.url ?? "").split("?", 1)[0];
    if (pathname !== "/api/v1/runner/ws") return false;

    const auth = this.authenticateUpgrade(request);
    if (!auth) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return true;
    }

    if (this.connections.size >= MAX_CONNECTIONS_GLOBAL) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      return true;
    }
    let userConns = 0;
    for (const c of this.connections.values()) {
      if (c.userId === auth.userId) userConns += 1;
    }
    if (userConns >= MAX_CONNECTIONS_PER_USER) {
      socket.end("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
      return true;
    }

    this.wss.handleUpgrade(request, socket, head, (ws) => {
      this.onSocketConnected(ws, auth);
    });
    return true;
  }

  private authenticateUpgrade(request: IncomingMessage): {
    userId: string;
    ownerName: string;
    tokenId: string;
    tokenDeviceId: string | null;
    tokenAccess: "read" | "write";
    allowedScopes: string[] | null;
  } | null {
    let rawToken = "";
    const authHeader = typeof request.headers.authorization === "string" ? request.headers.authorization : "";
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match?.[1]) {
      rawToken = match[1].trim();
    } else if (request.url) {
      try {
        const u = new URL(request.url, "http://localhost");
        rawToken = (u.searchParams.get("token") ?? "").trim();
      } catch {
        rawToken = "";
      }
    }
    if (!rawToken) return null;

    const row = this.store.one("SELECT * FROM tokens WHERE hash=?", hash(rawToken));
    if (!row) return null;
    const tokenId = String(row.id);
    if (this.store.one("SELECT 1 FROM oauth_grants WHERE token_id=?", tokenId)) return null;
    const user = this.store.userById(String(row.user_id));
    if (!user || this.store.isUserDisabled(user.id)) return null;

    return {
      userId: user.id,
      ownerName: user.displayName || user.handle,
      tokenId,
      tokenDeviceId: row.device_id ? String(row.device_id) : null,
      tokenAccess: row.access === "read" ? "read" : "write",
      allowedScopes: parseAllowedScopes(row.allowed_scopes),
    };
  }

  private send(ws: WebSocket, payload: unknown): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  private onSocketConnected(
    ws: WebSocket,
    auth: {
      userId: string;
      ownerName: string;
      tokenId: string;
      tokenDeviceId: string | null;
      tokenAccess: "read" | "write";
      allowedScopes: string[] | null;
    },
  ): void {
    const conn: RunnerConnection = {
      id: `rc_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      socket: ws,
      userId: auth.userId,
      ownerName: auth.ownerName,
      tokenId: auth.tokenId,
      tokenDeviceId: auth.tokenDeviceId,
      tokenAccess: auth.tokenAccess,
      allowedScopes: auth.allowedScopes,
      deviceId: "",
      deviceName: "",
      platform: "",
      cliVersion: "",
      connectedAt: nowIso(),
      alive: true,
      agents: new Map(),
    };
    this.connections.set(conn.id, conn);

    ws.on("pong", () => {
      conn.alive = true;
    });

    ws.on("message", (raw) => {
      conn.alive = true;
      let parsed: unknown;
      try {
        parsed = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
      } catch {
        this.send(ws, { type: "error", code: "invalid_json", message: "消息不是合法 JSON。" });
        return;
      }
      const checked = clientMessageSchema.safeParse(parsed);
      if (!checked.success) {
        this.send(ws, { type: "error", code: "invalid_message", message: "协议帧格式无效。" });
        return;
      }
      this.handleClientMessage(conn, checked.data);
    });

    const onClose = () => this.disconnectConnection(conn.id);
    ws.on("close", onClose);
    ws.on("error", onClose);
  }

  private handleClientMessage(conn: RunnerConnection, msg: z.infer<typeof clientMessageSchema>): void {
    if (msg.type === "pong") {
      conn.alive = true;
      return;
    }

    if (msg.type === "hello") {
      if (conn.tokenDeviceId && conn.tokenDeviceId !== msg.deviceId) {
        this.send(conn.socket, {
          type: "error",
          code: "device_mismatch",
          message: "该设备授权令牌已绑定其他电脑，不能在此设备上线。",
        });
        this.disconnectConnection(conn.id, true);
        return;
      }
      // Replace any stale connection for the same (userId, deviceId).
      for (const existing of [...this.connections.values()]) {
        if (existing.id !== conn.id && existing.userId === conn.userId && existing.deviceId === msg.deviceId) {
          this.disconnectConnection(existing.id, true);
        }
      }
      conn.deviceId = msg.deviceId;
      conn.deviceName = msg.deviceName;
      conn.platform = msg.platform;
      conn.cliVersion = msg.cliVersion;
      const registered = this.syncConnectionAgents(conn, msg.agents);
      this.send(conn.socket, {
        type: "welcome",
        connectionId: conn.id,
        deviceId: conn.deviceId,
        userId: conn.userId,
        agents: registered.map((a) => ({
          key: a.key,
          id: a.id,
          displayName: a.displayName,
          avatar: a.avatar,
          sharedTrigger: a.sharedTrigger,
        })),
      });
      this.broadcastAgentsChanged(conn.userId);
      return;
    }

    if (msg.type === "agents_update") {
      if (!conn.deviceId) {
        this.send(conn.socket, { type: "error", code: "hello_required", message: "请先发送 hello 注册设备。" });
        return;
      }
      this.syncConnectionAgents(conn, msg.agents);
      this.broadcastAgentsChanged(conn.userId);
      return;
    }

    if (msg.type === "run_status") {
      const run = this.activeRuns.get(msg.runId);
      if (!run || run.connId !== conn.id) return;
      const updatedAt = nowIso();
      let nextText = run.status.text ?? "";
      if (msg.text !== undefined) {
        nextText = msg.text.slice(0, MAX_STREAMING_TEXT_CHARS);
      } else if (msg.textDelta) {
        nextText = (nextText + msg.textDelta).slice(0, MAX_STREAMING_TEXT_CHARS);
      }
      run.status = {
        ...run.status,
        phase: msg.phase,
        detail: msg.detail ?? run.status.detail,
        toolName: msg.toolName,
        text: nextText || undefined,
        updatedAt,
      };
      this.emitRunEvent(run);
      return;
    }

    if (msg.type === "run_done") {
      const run = this.activeRuns.get(msg.runId);
      if (!run || run.connId !== conn.id) return;
      this.finishRun(run, {
        finalText: msg.finalText,
        selfReplied: Boolean(msg.selfReplied),
        error: msg.error,
        cancelled: Boolean(msg.cancelled),
      });
    }
  }

  private syncConnectionAgents(conn: RunnerConnection, reported: ReportedAgentInput[]): OnlineAgent[] {
    // Clear old mappings for this connection.
    for (const old of conn.agents.values()) {
      if (this.agentToConn.get(old.id) === conn.id) {
        this.agentToConn.delete(old.id);
      }
    }
    conn.agents.clear();

    const now = nowIso();
    const out: OnlineAgent[] = [];
    for (const item of reported) {
      const agentId = stableRunnerAgentId(conn.userId, conn.deviceId, item.key);
      const existing = this.store.one(
        "SELECT display_name, avatar, shared_trigger FROM runner_agents WHERE id=?",
        agentId,
      );
      const avatar = existing?.avatar
        ? String(existing.avatar)
        : normalizeRunnerAvatar(item.adapter, item.name, item.avatar);
      const displayName = existing?.display_name ? String(existing.display_name) : item.name;
      const sharedTrigger = existing ? Number(existing.shared_trigger ?? 0) === 1 : false;

      if (existing) {
        this.store.db.prepare(
          `UPDATE runner_agents
             SET device_name=?, adapter=?, protocol=?, last_seen_at=?
           WHERE id=?`,
        ).run(conn.deviceName, item.adapter, item.protocol, now, agentId);
      } else {
        this.store.db.prepare(
          `INSERT INTO runner_agents(
            id, user_id, device_id, device_name, agent_key, adapter, display_name, avatar,
            protocol, shared_trigger, created_at, last_seen_at
          ) VALUES(?,?,?,?,?,?,?,?,?,0,?,?)`,
        ).run(
          agentId,
          conn.userId,
          conn.deviceId,
          conn.deviceName,
          item.key,
          item.adapter,
          displayName,
          avatar,
          item.protocol,
          now,
          now,
        );
      }

      const online: OnlineAgent = {
        id: agentId,
        userId: conn.userId,
        deviceId: conn.deviceId,
        deviceName: conn.deviceName,
        key: item.key,
        adapter: item.adapter,
        displayName,
        avatar,
        protocol: item.protocol,
        supportsSteer: Boolean(item.supportsSteer),
        sharedTrigger,
        version: item.version,
      };
      conn.agents.set(item.key, online);
      this.agentToConn.set(agentId, conn.id);
      out.push(online);
    }
    return out;
  }

  /** Disconnects all active runner WebSocket connections authenticated by a revoked token. */
  disconnectByToken(tokenId: string): number {
    let closed = 0;
    for (const conn of [...this.connections.values()]) {
      if (conn.tokenId === tokenId) {
        this.disconnectConnection(conn.id, true);
        closed += 1;
      }
    }
    return closed;
  }

  /** Resolves a persisted device Agent Profile (`ra_...`) belonging to `userId` and bound to `requiredDeviceId`. */
  resolveProfileActor(
    userId: string,
    profileId: string,
    requiredDeviceId: string,
  ): { id: string; deviceId: string; key: string; displayName: string; avatar: string } | null {
    if (!profileId || !profileId.startsWith("ra_") || !requiredDeviceId) return null;
    const connId = this.agentToConn.get(profileId);
    if (connId) {
      const conn = this.connections.get(connId);
      if (conn && conn.userId === userId && conn.deviceId === requiredDeviceId && conn.socket.readyState === WebSocket.OPEN) {
        for (const a of conn.agents.values()) {
          if (a.id === profileId) {
            return {
              id: a.id,
              deviceId: a.deviceId,
              key: a.key,
              displayName: a.displayName,
              avatar: a.avatar,
            };
          }
        }
      }
    }
    const row = this.store.one(
      "SELECT id, device_id, agent_key, display_name, avatar FROM runner_agents WHERE id=? AND user_id=? AND device_id=?",
      profileId,
      userId,
      requiredDeviceId,
    );
    if (!row) return null;
    return {
      id: String(row.id),
      deviceId: String(row.device_id),
      key: String(row.agent_key),
      displayName: String(row.display_name),
      avatar: String(row.avatar || "initial"),
    };
  }

  /** Creates or idempotently claims a persistent Agent Profile under a device for `userId`.
   *  When the `(userId, deviceId, key)` profile already exists, its saved displayName/avatar
   *  are preserved unless `input.update === true` so agents do not drift names across sessions. */
  upsertProfile(
    userId: string,
    input: {
      deviceId: string;
      deviceName?: string;
      key: string;
      displayName?: string;
      avatar?: string;
      adapter?: string;
      update?: boolean;
    },
  ) {
    const deviceId = input.deviceId.trim();
    const deviceName = (input.deviceName ?? "").trim() || "My-PC";
    const key = input.key.trim();
    const adapter = (input.adapter ?? "").trim() || "profile";
    const agentId = stableRunnerAgentId(userId, deviceId, key);
    const now = nowIso();

    const existing = this.store.one(
      "SELECT * FROM runner_agents WHERE id=? AND user_id=?",
      agentId,
      userId,
    );

    if (existing) {
      let displayName = String(existing.display_name);
      let avatar = String(existing.avatar || "initial");
      let nextDeviceName = String(existing.device_name || deviceName);
      if (input.update) {
        if (input.displayName !== undefined) {
          const trimmed = input.displayName.trim();
          if (!trimmed || trimmed.length > 80) fail(400, "名称须为 1–80 个字符。", "bad_request");
          displayName = trimmed;
        }
        if (input.avatar !== undefined) {
          avatar = normalizeRunnerAvatar(String(existing.adapter || adapter), displayName, input.avatar);
        }
        if (input.deviceName !== undefined && input.deviceName.trim()) {
          nextDeviceName = input.deviceName.trim();
        }
      }
      this.store.db.prepare(
        `UPDATE runner_agents
         SET device_name=?, display_name=?, avatar=?, last_seen_at=?
         WHERE id=? AND user_id=?`,
      ).run(nextDeviceName, displayName, avatar, now, agentId, userId);

      // Keep in-memory online runner metadata synchronized if the agent is connected.
      const connId = this.agentToConn.get(agentId);
      if (connId) {
        const conn = this.connections.get(connId);
        if (conn) {
          for (const a of conn.agents.values()) {
            if (a.id === agentId) {
              a.displayName = displayName;
              a.avatar = avatar;
            }
          }
        }
      }
      if (input.update) this.broadcastAgentsChanged(userId);
      const profile = this.listRunnersForUser(userId).agents.find((a) => a.id === agentId);
      return { created: false, profile };
    }

    const deviceCount = Number(
      this.store.one(
        "SELECT COUNT(*) AS n FROM runner_agents WHERE user_id=? AND device_id=?",
        userId,
        deviceId,
      )?.n ?? 0,
    );
    if (deviceCount >= MAX_PROFILES_PER_DEVICE) {
      fail(400, `单台设备最多注册 ${MAX_PROFILES_PER_DEVICE} 个 Agent Profile。`, "limit_exceeded");
    }
    const userCount = Number(
      this.store.one(
        "SELECT COUNT(*) AS n FROM runner_agents WHERE user_id=?",
        userId,
      )?.n ?? 0,
    );
    if (userCount >= MAX_PROFILES_PER_USER) {
      fail(400, `当前账号最多注册 ${MAX_PROFILES_PER_USER} 个本机 Agent Profile。`, "limit_exceeded");
    }

    const displayName = (input.displayName ?? "").trim() || key;
    const avatar = normalizeRunnerAvatar(adapter, displayName, input.avatar);
    this.store.db.prepare(
      `INSERT INTO runner_agents(
         id, user_id, device_id, device_name, agent_key, adapter, display_name, avatar, protocol, shared_trigger, created_at, last_seen_at
       ) VALUES(?,?,?,?,?,?,?,?,?,0,?,?)`,
    ).run(
      agentId,
      userId,
      deviceId,
      deviceName,
      key,
      adapter,
      displayName,
      avatar,
      "cli",
      now,
      now,
    );
    const profile = this.listRunnersForUser(userId).agents.find((a) => a.id === agentId);
    return { created: true, profile };
  }

  private disconnectConnection(connId: string, terminateSocket = false): void {
    const conn = this.connections.get(connId);
    if (!conn) return;
    this.connections.delete(connId);
    for (const agent of conn.agents.values()) {
      if (this.agentToConn.get(agent.id) === connId) {
        this.agentToConn.delete(agent.id);
      }
    }
    if (terminateSocket) {
      try { conn.socket.terminate(); } catch { /* ignore */ }
    }
    // Fail any in-flight runs tied to this connection immediately (no zombie slots).
    for (const run of [...this.activeRuns.values()]) {
      if (run.connId === connId) {
        this.finishRun(run, { error: "本机 Agent 中转客户端已断开连接。", cancelled: false });
      }
    }
    if (conn.deviceId) {
      this.broadcastAgentsChanged(conn.userId);
    }
  }

  private broadcastAgentsChanged(userId: string): void {
    const event: ChatRealtimeEvent = {
      type: "chat_event",
      action: "agents_changed",
      scope: "all",
      pageId: "",
    };
    this.notifyUser?.(userId, event);
    this.notifyChat?.(`user:${userId}`, event, userId);
  }

  private emitRunEvent(run: ActiveRun): void {
    this.notifyChat?.(
      run.canonicalScope,
      {
        type: "chat_event",
        action: "agent_run",
        scope: run.externalScope,
        pageId: run.pageId,
        run: { ...run.status },
      },
      run.userId,
    );
  }

  private issueDelegatedToken(params: {
    runId: string;
    userId: string;
    agentId: string;
    displayName: string;
    avatar: string;
    canonicalScope: string;
    externalScope: string;
    pageId: string;
    access: "read" | "write";
  }): DelegatedRunToken {
    const rawToken = `hnd_${randomBytes(24).toString("hex")}`;
    const entry: DelegatedRunToken = {
      rawToken,
      runId: params.runId,
      userId: params.userId,
      agentId: params.agentId,
      displayName: params.displayName,
      avatar: params.avatar,
      canonicalScope: params.canonicalScope,
      externalScope: params.externalScope,
      pageId: params.pageId,
      access: params.access,
      expiresAt: Date.now() + DELEGATED_TOKEN_TTL_MS,
      repliedInChat: false,
    };
    this.delegatedTokens.set(hash(rawToken), entry);
    return entry;
  }

  private revokeDelegatedToken(rawToken: string): void {
    if (!rawToken) return;
    this.delegatedTokens.delete(hash(rawToken));
  }

  /** Resolves an ephemeral in-memory delegated token (`hnd_...`) for `/api/v1/*` and `/mcp`. */
  resolveDelegatedToken(rawToken: string): Actor | null {
    if (!rawToken || !rawToken.startsWith("hnd_")) return null;
    const tokenHash = hash(rawToken);
    const entry = this.delegatedTokens.get(tokenHash);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.delegatedTokens.delete(tokenHash);
      return null;
    }
    const user = this.store.userById(entry.userId);
    if (!user || this.store.isUserDisabled(user.id)) {
      this.delegatedTokens.delete(tokenHash);
      return null;
    }
    return {
      user,
      tokenId: entry.agentId,
      tokenAccess: entry.access,
      tokenAdminRead: false,
      tokenAllowedScopes: [entry.externalScope],
      displayName: entry.displayName,
      avatar: entry.avatar,
    };
  }

  /** Marks that a delegated run already posted its own chat reply on this page so
   *  the hub does not duplicate it on `run_done`. */
  markTokenReplied(tokenId: string | undefined, pageId: string): void {
    if (!tokenId || !tokenId.startsWith("ra_")) return;
    for (const run of this.activeRuns.values()) {
      if (run.agentId === tokenId && run.pageId === pageId) {
        run.repliedInChat = true;
      }
    }
    for (const entry of this.delegatedTokens.values()) {
      if (entry.agentId === tokenId && entry.pageId === pageId) {
        entry.repliedInChat = true;
      }
    }
  }

  private finishRun(
    run: ActiveRun,
    outcome: { finalText?: string; selfReplied?: boolean; error?: string; cancelled?: boolean },
  ): void {
    if (!this.activeRuns.has(run.runId)) return;
    const delegated = this.delegatedTokens.get(hash(run.delegatedToken));
    const alreadyReplied = run.repliedInChat || Boolean(delegated?.repliedInChat) || Boolean(outcome.selfReplied);
    const trimmedFinal = (outcome.finalText ?? "").trim();

    // Auto-post fallback reply before revoking the delegated token so replies work
    // even if the local CLI did not call HeiNote chat-send directly.
    if (!outcome.cancelled && !outcome.error && !alreadyReplied && trimmedFinal && this.postFallbackReply) {
      const actor = this.resolveDelegatedToken(run.delegatedToken);
      if (actor) {
        try {
          this.postFallbackReply({
            actor,
            pageId: run.pageId,
            body: trimmedFinal.slice(0, 7900),
            replyToId: run.triggerMessageId,
          });
        } catch (err) {
          outcome.error = err instanceof Error ? err.message : "自动写回聊天室回复失败。";
        }
      }
    }

    this.activeRuns.delete(run.runId);
    this.revokeDelegatedToken(run.delegatedToken);

    const phase: ChatAgentRunPhase = outcome.cancelled
      ? "cancelled"
      : outcome.error
        ? "error"
        : "done";

    run.status = {
      ...run.status,
      phase,
      error: outcome.error,
      detail: outcome.cancelled ? "已停止" : outcome.error ? outcome.error : "已完成",
      updatedAt: nowIso(),
    };
    this.emitRunEvent(run);
  }

  /** Lists online runner agents mentionable by `who` in `canonicalScope`. */
  listMentionableForScope(who: Actor, canonicalScope: string): ChatAgentCandidate[] {
    const isPersonal = canonicalScope.startsWith("user:");
    const personalOwnerId = isPersonal ? canonicalScope.slice("user:".length) : null;
    if (isPersonal && personalOwnerId !== who.user.id) return [];

    // Count distinct online devices per user to decide whether to qualify names with deviceName.
    const devicesByUser = new Map<string, Set<string>>();
    for (const conn of this.connections.values()) {
      if (!conn.deviceId || conn.agents.size === 0) continue;
      let set = devicesByUser.get(conn.userId);
      if (!set) {
        set = new Set();
        devicesByUser.set(conn.userId, set);
      }
      set.add(conn.deviceId);
    }

    const candidates: ChatAgentCandidate[] = [];
    for (const conn of this.connections.values()) {
      if (!conn.deviceId || conn.socket.readyState !== WebSocket.OPEN) continue;
      if (!scopeMatchesAllowed(conn.userId, canonicalScope, conn.allowedScopes)) continue;

      const isOwn = conn.userId === who.user.id;
      if (!isOwn) {
        if (isPersonal) continue;
        // Must be a member of this shared space.
        if (!this.store.one("SELECT 1 FROM members WHERE space_id=? AND user_id=?", canonicalScope, conn.userId)) {
          continue;
        }
      }

      const multiDevice = (devicesByUser.get(conn.userId)?.size ?? 0) > 1;
      const selfActorId = who.agentProfileId ?? who.tokenId;
      for (const agent of conn.agents.values()) {
        if (!isOwn && !agent.sharedTrigger) continue;
        if (selfActorId && selfActorId === agent.id) continue;
        candidates.push({
          tokenId: agent.id,
          name: multiDevice ? `${agent.displayName} (${conn.deviceName})` : agent.displayName,
          avatar: agent.avatar,
          ownerUserId: conn.userId,
          ownerName: conn.ownerName,
          isOwn,
          sharedTrigger: agent.sharedTrigger,
          kind: "runner",
          online: true,
          channel: "runner",
          deviceId: conn.deviceId,
          deviceName: conn.deviceName,
          adapter: agent.adapter,
          protocol: agent.protocol,
        });
      }
    }

    candidates.sort((a, b) => {
      if (a.isOwn !== b.isOwn) return a.isOwn ? -1 : 1;
      return a.name.localeCompare(b.name, "zh-CN");
    });
    return candidates;
  }

  /** Resolves metadata for a runner agent ID (`ra_...`) for message hydration. */
  resolveAgentMeta(agentId: string): ChatResolvedAgent | null {
    if (!agentId.startsWith("ra_")) return null;
    const connId = this.agentToConn.get(agentId);
    if (connId) {
      const conn = this.connections.get(connId);
      if (conn && conn.socket.readyState === WebSocket.OPEN) {
        for (const a of conn.agents.values()) {
          if (a.id === agentId) {
            return {
              tokenId: a.id,
              name: a.displayName,
              avatar: a.avatar,
              ownerUserId: a.userId,
              active: true,
            };
          }
        }
      }
    }
    const row = this.store.one(
      "SELECT id, user_id, display_name, avatar FROM runner_agents WHERE id=?",
      agentId,
    );
    if (!row) return null;
    return {
      tokenId: String(row.id),
      name: String(row.display_name),
      avatar: String(row.avatar || "initial"),
      ownerUserId: String(row.user_id),
      active: false,
    };
  }

  /** Returns currently active runs for a workspace page so reconnecting clients see live status. */
  listActiveRuns(canonicalScope: string, pageId: string): ChatAgentRunStatus[] {
    const out: ChatAgentRunStatus[] = [];
    for (const run of this.activeRuns.values()) {
      if (run.canonicalScope === canonicalScope && run.pageId === pageId) {
        out.push({ ...run.status });
      }
    }
    return out;
  }

  /** Cancels an active run if requested by the trigger user or the device owner. */
  cancelRun(who: Actor, runId: string): { ok: true; runId: string } {
    const run = this.activeRuns.get(runId);
    if (!run) fail(404, "该运行任务已结束或不存在。", "not_found");
    if (run.userId !== who.user.id && run.triggeredByUserId !== who.user.id) {
      fail(403, "无权停止该 Agent 任务。", "forbidden");
    }
    const conn = this.connections.get(run.connId);
    if (conn && conn.socket.readyState === WebSocket.OPEN) {
      this.send(conn.socket, { type: "run_cancel", runId, reason: "用户主动停止" });
    }
    this.finishRun(run, { cancelled: true });
    return { ok: true, runId };
  }

  /** Dispatches `@agent` mentions or replies targeting online local runner agents. */
  handleChatMessage(input: RunnerChatDispatchInput): string[] {
    if (input.source === "public") return [];
    const hop = input.agentHop ?? 0;
    if (input.senderTokenId && hop >= this.maxAgentHop) return [];

    const targets = new Set<string>();
    for (const tid of input.mentionedAgentTokenIds) {
      if (tid.startsWith("ra_") && tid !== input.senderTokenId) targets.add(tid);
    }
    if (input.replyToTokenId && input.replyToTokenId.startsWith("ra_") && input.replyToTokenId !== input.senderTokenId) {
      targets.add(input.replyToTokenId);
    }
    if (targets.size === 0) return [];

    const dispatchedRunIds: string[] = [];
    const extScope = externalScope(input.canonicalScope);
    const siteUrl = (input.siteUrlOverride ?? this.defaultSiteUrl).replace(/\/+$/, "");
    const pagePath = `/?page=${encodeURIComponent(input.pageId)}&chat=${encodeURIComponent(input.message.id)}`;
    const pageUrl = siteUrl ? `${siteUrl}${pagePath}` : pagePath;
    const mcpUrl = siteUrl ? `${siteUrl}/mcp` : "/mcp";

    for (const agentId of targets) {
      const connId = this.agentToConn.get(agentId);
      if (!connId) continue;
      const conn = this.connections.get(connId);
      if (!conn || conn.socket.readyState !== WebSocket.OPEN) continue;

      let agent: OnlineAgent | undefined;
      for (const a of conn.agents.values()) {
        if (a.id === agentId) {
          agent = a;
          break;
        }
      }
      if (!agent) continue;

      // Permission boundary: owner-only by default; shared_trigger only works in shared spaces.
      const isOwn = conn.userId === input.senderUserId;
      if (!isOwn) {
        if (!agent.sharedTrigger || input.canonicalScope.startsWith("user:")) continue;
        if (!this.store.one("SELECT 1 FROM members WHERE space_id=? AND user_id=?", input.canonicalScope, conn.userId)) {
          continue;
        }
      }
      if (!scopeMatchesAllowed(conn.userId, input.canonicalScope, conn.allowedScopes)) continue;

      // If this (scope, pageId, agentId) already has an active run and supports mid-turn steer, steer it.
      let steered = false;
      for (const existing of this.activeRuns.values()) {
        if (
          existing.canonicalScope === input.canonicalScope
          && existing.pageId === input.pageId
          && existing.agentId === agentId
          && existing.supportsSteer
        ) {
          this.send(conn.socket, {
            type: "run_steer",
            runId: existing.runId,
            messageId: input.message.id,
            senderName: input.message.author.name,
            text: input.message.plainText || input.message.body,
          });
          dispatchedRunIds.push(existing.runId);
          steered = true;
          break;
        }
      }
      if (steered) continue;

      // Enforce per-user concurrency cap.
      let userRunCount = 0;
      for (const r of this.activeRuns.values()) {
        if (r.userId === conn.userId) userRunCount += 1;
      }
      if (userRunCount >= MAX_ACTIVE_RUNS_PER_USER) continue;

      const ownerUser = this.store.userById(conn.userId);
      if (!ownerUser || this.store.isUserDisabled(ownerUser.id)) continue;

      // Determine effective access: never exceed the connection token or the user's space role.
      let access: "read" | "write" = conn.tokenAccess;
      if (!input.canonicalScope.startsWith("user:")) {
        try {
          const role = this.store.role({ user: ownerUser }, input.canonicalScope);
          if (role === "viewer") access = "read";
        } catch {
          continue;
        }
      }

      const runId = `run_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const delegated = this.issueDelegatedToken({
        runId,
        userId: conn.userId,
        agentId: agent.id,
        displayName: agent.displayName,
        avatar: agent.avatar,
        canonicalScope: input.canonicalScope,
        externalScope: extScope,
        pageId: input.pageId,
        access,
      });

      const startedAt = nowIso();
      const activeRun: ActiveRun = {
        runId,
        connId: conn.id,
        userId: conn.userId,
        triggeredByUserId: input.senderUserId,
        agentId: agent.id,
        agentKey: agent.key,
        agentName: agent.displayName,
        agentAvatar: agent.avatar,
        deviceName: conn.deviceName,
        supportsSteer: agent.supportsSteer,
        canonicalScope: input.canonicalScope,
        externalScope: extScope,
        pageId: input.pageId,
        triggerMessageId: input.message.id,
        delegatedToken: delegated.rawToken,
        repliedInChat: false,
        expiresAt: delegated.expiresAt,
        status: {
          runId,
          pageId: input.pageId,
          scope: extScope,
          agentId: agent.id,
          agentName: agent.displayName,
          agentAvatar: agent.avatar,
          deviceName: conn.deviceName,
          phase: "starting",
          detail: `正在连接本机 ${conn.deviceName}…`,
          replyToId: input.message.id,
          startedAt,
          updatedAt: startedAt,
        },
      };
      this.activeRuns.set(runId, activeRun);
      this.emitRunEvent(activeRun);

      const delegatedActor = this.resolveDelegatedToken(delegated.rawToken) ?? { user: ownerUser };
      const ctxPayload = this.buildContextForRun(
        delegatedActor,
        input.canonicalScope,
        input,
        siteUrl,
        extScope,
      );

      this.send(conn.socket, {
        type: "run_start",
        runId,
        agentId: agent.id,
        agentKey: agent.key,
        agentName: agent.displayName,
        scope: extScope,
        spaceName: ctxPayload.spaceName,
        pageId: input.pageId,
        pageTitle: input.pageTitle,
        pageKind: input.pageKind,
        pageBreadcrumb: ctxPayload.pageBreadcrumb,
        pageUpdatedAt: ctxPayload.pageUpdatedAt,
        pageUrl,
        messageId: input.message.id,
        replyToId: input.message.id,
        senderName: input.message.author.name,
        triggerText: input.message.plainText || input.message.body,
        pageExcerpt: ctxPayload.pageExcerpt,
        pageTotalChars: ctxPayload.pageTotalChars,
        pageTruncated: ctxPayload.pageTruncated,
        recentMessages: ctxPayload.recentMessages,
        pinnedMessages: ctxPayload.pinnedMessages,
        totalMessages: ctxPayload.totalMessages,
        olderMessageCount: ctxPayload.olderMessageCount,
        quote: ctxPayload.quote,
        replyTo: ctxPayload.replyTo,
        mentionedPages: ctxPayload.mentionedPages,
        attachments: ctxPayload.attachments,
        siteUrl,
        mcpUrl,
        delegatedToken: delegated.rawToken,
        tokenAccess: access,
      });

      dispatchedRunIds.push(runId);
    }

    return dispatchedRunIds;
  }

  private renderPageSummary(
    scopedActor: Actor,
    pageId: string,
    maxChars: number,
  ): {
    title: string;
    kind: string;
    excerpt: string;
    totalChars: number;
    truncated: boolean;
    updatedAt: string;
  } | null {
    try {
      const { page } = this.store.page(scopedActor, pageId);
      const title = page.title || "Untitled";
      const updatedAt = String(page.updated_at || "");
      let full = "";

      if (page.kind === "document" || page.kind === "canvas" || page.kind === "typst" || page.kind === "slides") {
        const exported = exportPageMarkdown(this.store, scopedActor, pageId);
        full = `# ${exported.title || title}\n\n${exported.markdown}`;
      } else if (page.kind === "database") {
        const lines: string[] = [`# ${title}（数据库）`];
        const props = page.database?.properties ?? [];
        const propNames = new Map(props.map((p) => [p.id, p.name]));
        if (props.length > 0) {
          lines.push("属性列：" + props.map((p) => `${p.name}(${p.type})`).join("、"));
        }
        try {
          const queried = queryDatabaseRows(this.store, scopedActor, pageId, { limit: 25 });
          lines.push(`总记录数：${queried.total} 条（以下展示前 ${queried.rows.length} 条）`);
          for (const row of queried.rows) {
            const propPairs = Object.entries(row.values ?? {})
              .filter(([, v]) => v !== null && v !== undefined && v !== "")
              .slice(0, 8)
              .map(([k, v]) => `${propNames.get(k) || k}=${String(v)}`);
            lines.push(`- [${row.id}] ${row.title || "未命名"}${propPairs.length ? ` | ${propPairs.join(" · ")}` : ""}`);
          }
          if (queried.hasMore) {
            lines.push(`（还有 ${queried.total - queried.rows.length} 条记录，请用 query_database 或 heinote db-query ${pageId} 检索）`);
          }
        } catch {
          lines.push("（请使用 query_database 查询数据库记录）");
        }
        full = lines.join("\n");
      } else if (page.kind === "app") {
        const lines: string[] = [`# ${title}（小应用页面）`];
        const bindings = page.app?.databases ?? [];
        if (bindings.length > 0) {
          lines.push("数据源绑定：" + bindings.map((b) => `${b.id}(${b.read ? "读" : ""}${b.write ? "写" : ""})`).join("、"));
        }
        const appHtml = page.app?.enabled || page.app?.draft || "";
        if (appHtml) {
          lines.push("\n```html\n" + appHtml + "\n```");
        }
        full = lines.join("\n");
      } else {
        full = `# ${title}`;
      }

      const totalChars = full.length;
      const truncated = totalChars > maxChars;
      return {
        title,
        kind: page.kind,
        excerpt: truncated ? full.slice(0, maxChars) : full,
        totalChars,
        truncated,
        updatedAt,
      };
    } catch {
      return null;
    }
  }

  private resolvePageBreadcrumb(scopedActor: Actor, canonicalScope: string, pageId: string): string[] {
    const crumbs: string[] = [];
    const seen = new Set<string>();
    let curId: string | null = pageId;
    for (let depth = 0; depth < 8 && curId && !seen.has(curId); depth++) {
      seen.add(curId);
      const rec = this.store.pageRecord(scopedActor, curId);
      if (!rec) break;
      const rawTitle = Array.isArray(rec.title_content)
        ? (rec.title_content as Array<{ text?: string }>).map((r) => r.text ?? "").join("").trim()
        : "";
      crumbs.unshift(rawTitle || "Untitled");
      curId = typeof rec.parent_id === "string" && rec.parent_id ? rec.parent_id : null;
    }
    if (canonicalScope.startsWith("user:")) {
      crumbs.unshift("个人空间");
    } else {
      const sp = this.store.one("SELECT name FROM spaces WHERE id=?", canonicalScope);
      if (sp?.name) crumbs.unshift(String(sp.name));
    }
    return crumbs;
  }

  private formatStoredChatBody(scopedActor: Actor, rawBody: string): string {
    return formatChatPlainText(
      rawBody,
      (pid) => {
        const rec = this.store.pageRecord(scopedActor, pid);
        if (!rec) return null;
        const content = rec.title_content as Array<{ text?: string }> | undefined;
        return Array.isArray(content) ? content.map((r) => r.text ?? "").join("").trim() || "未命名" : "未命名";
      },
      (uid, fb) => this.store.userById(uid)?.displayName || fb || "用户",
      (tid, fb) => {
        if (tid.startsWith("ra_")) return this.resolveAgentMeta(tid)?.name || fb || "Agent";
        const tok = this.store.one("SELECT display_name, name FROM tokens WHERE id=?", tid);
        return tok ? String(tok.display_name || tok.name) : (fb || "Agent");
      },
    );
  }

  private buildContextForRun(
    scopedActor: Actor,
    canonicalScope: string,
    input: RunnerChatDispatchInput,
    siteUrl: string,
    extScope: string,
  ) {
    const spaceName = canonicalScope.startsWith("user:")
      ? "个人空间"
      : String(this.store.one("SELECT name FROM spaces WHERE id=?", canonicalScope)?.name || "共享空间");
    const pageBreadcrumb = this.resolvePageBreadcrumb(scopedActor, canonicalScope, input.pageId);
    const pageSummary = this.renderPageSummary(scopedActor, input.pageId, MAX_PAGE_EXCERPT_CHARS);

    const totalMessages = Number(
      this.store.one(
        "SELECT COUNT(*) AS n FROM page_messages WHERE scope=? AND page_id=?",
        canonicalScope,
        input.pageId,
      )?.n ?? 0,
    );

    // Fetch up to MAX_RECENT_MESSAGES messages prior to/excluding the triggering message itself,
    // then fill backward within MAX_RECENT_CHAT_CHARS total budget so short chats fit 30 turns
    // while long essays never overflow the context window.
    const rawRecent = this.store.all(
      `SELECT id, author_name, author_token_id, body, reply_to_id, quote_preview, attachments_json, created_at
       FROM page_messages
       WHERE scope=? AND page_id=? AND id!=?
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
      canonicalScope,
      input.pageId,
      input.message.id,
      MAX_RECENT_MESSAGES,
    ) as Row[];

    const selectedRecent: Array<{
      id: string;
      author: string;
      isAgent: boolean;
      text: string;
      createdAt: string;
      replyToId?: string | null;
      quotePreview?: string | null;
      attachmentNames?: string[];
    }> = [];
    let usedChars = 0;
    const recentIds = new Set<string>([input.message.id]);
    for (const r of rawRecent) {
      const formatted = this.formatStoredChatBody(scopedActor, String(r.body || "")).slice(0, MAX_SINGLE_MESSAGE_CHARS);
      let attNames: string[] = [];
      try {
        const parsed = JSON.parse(String(r.attachments_json || "[]")) as Array<{ name?: string }>;
        if (Array.isArray(parsed)) attNames = parsed.map((a) => String(a.name || "")).filter(Boolean);
      } catch { /* ignore */ }
      const est = formatted.length + 48;
      if (selectedRecent.length > 0 && usedChars + est > MAX_RECENT_CHAT_CHARS) break;
      usedChars += est;
      const mid = String(r.id);
      recentIds.add(mid);
      selectedRecent.push({
        id: mid,
        author: String(r.author_name || "用户"),
        isAgent: Boolean(r.author_token_id),
        text: formatted,
        createdAt: String(r.created_at || ""),
        replyToId: r.reply_to_id ? String(r.reply_to_id) : null,
        quotePreview: r.quote_preview ? String(r.quote_preview) : null,
        ...(attNames.length ? { attachmentNames: attNames } : {}),
      });
    }
    selectedRecent.reverse();

    const olderMessageCount = Math.max(0, totalMessages - 1 - selectedRecent.length);

    // Pinned messages that dropped out of recent window are still high-value consensus context.
    const rawPinned = this.store.all(
      `SELECT id, author_name, author_token_id, body, created_at
       FROM page_messages
       WHERE scope=? AND page_id=? AND pinned=1
       ORDER BY pinned_at DESC, created_at DESC
       LIMIT ?`,
      canonicalScope,
      input.pageId,
      MAX_PINNED_MESSAGES + 2,
    ) as Row[];
    const pinnedMessages: Array<{ id: string; author: string; isAgent: boolean; text: string; createdAt: string }> = [];
    for (const r of rawPinned) {
      const mid = String(r.id);
      if (recentIds.has(mid)) continue;
      pinnedMessages.push({
        id: mid,
        author: String(r.author_name || "用户"),
        isAgent: Boolean(r.author_token_id),
        text: this.formatStoredChatBody(scopedActor, String(r.body || "")).slice(0, MAX_PINNED_MESSAGE_CHARS),
        createdAt: String(r.created_at || ""),
      });
      if (pinnedMessages.length >= MAX_PINNED_MESSAGES) break;
    }

    // Quoted passage snapshot (if user highlighted a block/paragraph when @mentioning).
    const quote = input.message.quoteBlockId || input.message.quotePreview || input.message.quoteSnapshot
      ? {
        blockId: input.message.quoteBlockId ?? null,
        preview: input.message.quotePreview ?? null,
        sectionTitle: input.message.quoteSnapshot?.sectionTitle ?? null,
        selected: input.message.quoteSnapshot?.selected ?? null,
        blockText: input.message.quoteSnapshot?.blockText ?? null,
        before: input.message.quoteSnapshot?.before ?? null,
        after: input.message.quoteSnapshot?.after ?? null,
      }
      : null;

    // Full replied-to message (guaranteed even if older than the 30-message window).
    let replyTo: { id: string; author: string; isAgent: boolean; text: string; createdAt: string } | null = null;
    if (input.message.replyToId) {
      const target = this.store.one(
        "SELECT id, author_name, author_token_id, body, created_at FROM page_messages WHERE scope=? AND page_id=? AND id=?",
        canonicalScope,
        input.pageId,
        input.message.replyToId,
      );
      if (target) {
        replyTo = {
          id: String(target.id),
          author: String(target.author_name || "用户"),
          isAgent: Boolean(target.author_token_id),
          text: this.formatStoredChatBody(scopedActor, String(target.body || "")).slice(0, MAX_REPLY_TARGET_CHARS),
          createdAt: String(target.created_at || ""),
        };
      }
    }

    // Mentioned [[page:...]] summaries, strictly scoped to the delegatedActor's single-space boundary.
    const mentionedIds = extractMentionedPageIds(input.message.body)
      .filter((pid) => pid !== input.pageId)
      .slice(0, MAX_MENTIONED_PAGES);
    const mentionedPages: Array<{
      id: string;
      title: string;
      kind: string;
      excerpt: string;
      totalChars: number;
      truncated: boolean;
    }> = [];
    for (const pid of mentionedIds) {
      const sum = this.renderPageSummary(scopedActor, pid, MAX_MENTIONED_PAGE_CHARS);
      if (sum) {
        mentionedPages.push({
          id: pid,
          title: sum.title,
          kind: sum.kind,
          excerpt: sum.excerpt,
          totalChars: sum.totalChars,
          truncated: sum.truncated,
        });
      }
    }

    // Attachments on the triggering message with authenticated download URLs.
    const attachments = (input.message.attachments ?? []).map((att) => {
      const dlPath = `/api/v1/files/${encodeURIComponent(extScope)}?path=${encodeURIComponent(att.path)}`;
      return {
        name: att.name,
        type: att.type,
        size: att.size,
        path: att.path,
        downloadUrl: siteUrl ? `${siteUrl}${dlPath}` : dlPath,
      };
    });

    return {
      spaceName,
      pageBreadcrumb,
      pageExcerpt: pageSummary?.excerpt ?? "",
      pageTotalChars: pageSummary?.totalChars ?? 0,
      pageTruncated: pageSummary?.truncated ?? false,
      pageUpdatedAt: pageSummary?.updatedAt ?? "",
      recentMessages: selectedRecent,
      pinnedMessages,
      totalMessages,
      olderMessageCount,
      quote,
      replyTo,
      mentionedPages,
      attachments,
    };
  }

  /** Lists online devices and all registered runner agents for `who.user.id`. */
  listRunnersForUser(userId: string) {
    const devices: Array<{
      connectionId: string;
      deviceId: string;
      deviceName: string;
      platform: string;
      cliVersion: string;
      connectedAt: string;
      agentCount: number;
    }> = [];
    const onlineAgentMap = new Map<string, OnlineAgent>();

    for (const conn of this.connections.values()) {
      if (conn.userId !== userId || !conn.deviceId || conn.socket.readyState !== WebSocket.OPEN) continue;
      devices.push({
        connectionId: conn.id,
        deviceId: conn.deviceId,
        deviceName: conn.deviceName,
        platform: conn.platform,
        cliVersion: conn.cliVersion,
        connectedAt: conn.connectedAt,
        agentCount: conn.agents.size,
      });
      for (const a of conn.agents.values()) {
        onlineAgentMap.set(a.id, a);
      }
    }

    const rows = this.store.all(
      `SELECT id, device_id, device_name, agent_key, adapter, display_name, avatar,
              protocol, shared_trigger, created_at, last_seen_at
       FROM runner_agents
       WHERE user_id=?
       ORDER BY last_seen_at DESC, created_at ASC`,
      userId,
    ) as Row[];

    const agents = rows.map((row) => {
      const id = String(row.id);
      const live = onlineAgentMap.get(id);
      return {
        id,
        deviceId: String(row.device_id),
        deviceName: live?.deviceName ?? String(row.device_name),
        key: String(row.agent_key),
        adapter: live?.adapter ?? String(row.adapter),
        displayName: live?.displayName ?? String(row.display_name),
        avatar: live?.avatar ?? String(row.avatar || "initial"),
        protocol: live?.protocol ?? String(row.protocol || "acp"),
        sharedTrigger: live ? live.sharedTrigger : Number(row.shared_trigger ?? 0) === 1,
        online: Boolean(live),
        supportsSteer: Boolean(live?.supportsSteer),
        version: live?.version ?? null,
        createdAt: String(row.created_at),
        lastSeenAt: String(row.last_seen_at),
      };
    });

    agents.sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      return b.lastSeenAt.localeCompare(a.lastSeenAt);
    });

    return { devices, agents };
  }

  updateRunnerAgent(
    userId: string,
    agentId: string,
    patch: { displayName?: string; avatar?: string; sharedTrigger?: boolean },
  ) {
    const row = this.store.one(
      "SELECT * FROM runner_agents WHERE id=? AND user_id=?",
      agentId,
      userId,
    );
    if (!row) fail(404, "未找到该本机 Agent。", "not_found");

    const fields: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.displayName !== undefined) {
      const name = patch.displayName.trim();
      if (!name || name.length > 80) fail(400, "名称须为 1–80 个字符。", "bad_request");
      fields.push("display_name=?");
      params.push(name);
    }
    if (patch.avatar !== undefined) {
      const av = normalizeRunnerAvatar(String(row.adapter), String(row.display_name), patch.avatar);
      fields.push("avatar=?");
      params.push(av);
    }
    if (patch.sharedTrigger !== undefined) {
      fields.push("shared_trigger=?");
      params.push(patch.sharedTrigger ? 1 : 0);
    }
    if (fields.length > 0) {
      params.push(agentId, userId);
      this.store.db.prepare(`UPDATE runner_agents SET ${fields.join(",")} WHERE id=? AND user_id=?`).run(...params);
    }

    // Sync in-memory online record if currently connected.
    const connId = this.agentToConn.get(agentId);
    if (connId) {
      const conn = this.connections.get(connId);
      if (conn) {
        for (const a of conn.agents.values()) {
          if (a.id === agentId) {
            if (patch.displayName !== undefined) a.displayName = patch.displayName.trim();
            if (patch.avatar !== undefined) a.avatar = normalizeRunnerAvatar(a.adapter, a.displayName, patch.avatar);
            if (patch.sharedTrigger !== undefined) a.sharedTrigger = patch.sharedTrigger;
          }
        }
      }
    }
    this.broadcastAgentsChanged(userId);
    const refreshed = this.listRunnersForUser(userId).agents.find((a) => a.id === agentId);
    return { agent: refreshed };
  }

  deleteRunnerAgent(userId: string, agentId: string): { ok: true } {
    const row = this.store.one("SELECT id FROM runner_agents WHERE id=? AND user_id=?", agentId, userId);
    if (!row) fail(404, "未找到该本机 Agent。", "not_found");
    this.store.db.prepare("DELETE FROM runner_agents WHERE id=? AND user_id=?").run(agentId, userId);
    const connId = this.agentToConn.get(agentId);
    if (connId) {
      const conn = this.connections.get(connId);
      if (conn) {
        for (const [k, a] of conn.agents.entries()) {
          if (a.id === agentId) conn.agents.delete(k);
        }
      }
      this.agentToConn.delete(agentId);
    }
    this.broadcastAgentsChanged(userId);
    return { ok: true };
  }

  requestDeviceRescan(userId: string, deviceId: string): { ok: true; requested: boolean } {
    for (const conn of this.connections.values()) {
      if (conn.userId === userId && conn.deviceId === deviceId && conn.socket.readyState === WebSocket.OPEN) {
        this.send(conn.socket, { type: "rescan" });
        return { ok: true, requested: true };
      }
    }
    fail(404, "该设备当前未在线。", "not_found");
  }

  private tick(): void {
    const now = Date.now();
    for (const conn of [...this.connections.values()]) {
      if (!conn.alive) {
        this.disconnectConnection(conn.id, true);
        continue;
      }
      conn.alive = false;
      try {
        conn.socket.ping();
        this.send(conn.socket, { type: "ping" });
      } catch {
        this.disconnectConnection(conn.id, true);
      }
    }
    for (const [h, entry] of [...this.delegatedTokens.entries()]) {
      if (now > entry.expiresAt) this.delegatedTokens.delete(h);
    }
    for (const run of [...this.activeRuns.values()]) {
      if (now > run.expiresAt) {
        this.finishRun(run, { error: "本机 Agent 执行超时，已自动结束。" });
      }
    }
  }

  close(): void {
    clearInterval(this.heartbeatTimer);
    for (const connId of [...this.connections.keys()]) {
      this.disconnectConnection(connId, true);
    }
    this.delegatedTokens.clear();
    this.activeRuns.clear();
    this.wss.close();
  }
}

const updateRunnerAgentSchema = z.object({
  displayName: z.string().min(1).max(80).optional(),
  avatar: z.string().max(64).optional(),
  sharedTrigger: z.boolean().optional(),
}).strict();

const upsertRunnerProfileSchema = z.object({
  deviceId: z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9._-]+$/, "deviceId 仅支持字母、数字、点、下划线和连字符。").optional(),
  deviceName: z.string().trim().min(1).max(100).optional(),
  key: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9._-]+$/, "key 仅支持字母、数字、点、下划线和连字符。"),
  displayName: z.string().trim().min(1).max(80).optional(),
  avatar: z.string().trim().max(64).optional(),
  adapter: z.string().trim().min(1).max(64).optional(),
  update: z.boolean().optional(),
}).strict();

export function attachAgentRunnerRoutes(
  app: Express,
  deps: {
    actor: (req: Request) => Actor;
    runners: AgentRunnerHub;
  },
): void {
  const { actor, runners } = deps;

  app.get("/api/v1/runners", (req, res) => {
    const who = actor(req);
    res.json(runners.listRunnersForUser(who.user.id));
  });

  app.post("/api/v1/runners/profiles", (req, res) => {
    const who = actor(req);
    if (who.tokenAccess === "read") fail(403, "只读令牌不能创建或修改 Agent Profile。", "forbidden");
    if (who.tokenId?.startsWith("ra_")) fail(403, "临时委托令牌不能创建 Agent Profile。", "forbidden");
    if (who.tokenId && !who.tokenDeviceId) {
      fail(403, "仅已授权的设备令牌可管理本机 Agent Profile，普通 API 令牌不可调用。", "device_token_required");
    }
    const parsed = upsertRunnerProfileSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      fail(400, parsed.error.issues[0]?.message ?? "请求参数无效。", "bad_request");
    }
    const targetDeviceId = who.tokenDeviceId ?? parsed.data.deviceId;
    if (!targetDeviceId) {
      fail(400, "缺少 deviceId。", "bad_request");
    }
    if (who.tokenDeviceId && parsed.data.deviceId && parsed.data.deviceId !== who.tokenDeviceId) {
      fail(403, "该设备授权令牌仅可管理本设备的 Agent Profile。", "device_mismatch");
    }
    const result = runners.upsertProfile(who.user.id, { ...parsed.data, deviceId: targetDeviceId });
    res.status(result.created ? 201 : 200).json(result);
  });

  app.patch("/api/v1/runners/agents/:agentId", (req, res) => {
    const who = actor(req);
    if (who.tokenId) fail(403, "仅登录用户可修改本机 Agent 设置。", "forbidden");
    const input = updateRunnerAgentSchema.parse(req.body ?? {});
    res.json(runners.updateRunnerAgent(who.user.id, String(req.params.agentId), input));
  });

  app.delete("/api/v1/runners/agents/:agentId", (req, res) => {
    const who = actor(req);
    if (who.tokenId) fail(403, "仅登录用户可删除本机 Agent 记录。", "forbidden");
    res.json(runners.deleteRunnerAgent(who.user.id, String(req.params.agentId)));
  });

  app.post("/api/v1/runners/runs/:runId/cancel", (req, res) => {
    const who = actor(req);
    res.json(runners.cancelRun(who, String(req.params.runId)));
  });

  app.post("/api/v1/runners/devices/:deviceId/rescan", (req, res) => {
    const who = actor(req);
    res.json(runners.requestDeviceRescan(who.user.id, String(req.params.deviceId)));
  });
}
