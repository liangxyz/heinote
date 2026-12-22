import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { randomUUID } from "node:crypto";
import { networkInterfaces } from "node:os";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import { documentKey, type DocumentSnapshot } from "../src/collaboration/protocol.ts";
import type { PermissionChangeFilter } from "./collaboration.ts";
import type { Actor, Store } from "./store.ts";

export interface SocketCredentials {
  sessionHash?: string;
  embedHash?: string;
  userId: string;
  tokenId?: string;
  mountGrantId?: string;
  mountSpaceId?: string;
  mountPeerOrigin?: string;
}

export interface PresenceRecord {
  userId: string;
  clientId: string;
  state: Record<string, unknown>;
  time: number;
  socketId?: string;
}

const MAX_PRESENCE_STATE_BYTES = 4096;
const MAX_PRESENCE_CLIENTS_PER_USER_SPACE = 10;
const MAX_PRESENCE_ENTRIES = 5000;
const MAX_WS_CONNECTIONS_PER_USER = 25;
const MAX_WS_CONNECTIONS_GLOBAL = 500;
const MAX_WS_SUBSCRIPTIONS_PER_SOCKET = 100;
const MAX_WS_SPACES_PER_SOCKET = 100;
const WS_MSG_WINDOW_MS = 2_000;
const WS_MSG_LIMIT = 60;

/** Shared presence store bridging WebSocket real-time presence and HTTP compatibility routes. */
export class PresenceHub {
  private readonly entries = new Map<string, PresenceRecord>();
  private readonly listeners = new Set<(spaceId: string) => void>();

  onSpaceChange(listener: (spaceId: string) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(spaceId: string): void {
    for (const listener of this.listeners) {
      try { listener(spaceId); }
      catch (error) { console.error("Presence broadcast failed", error); }
    }
  }

  private pruneExpired(now = Date.now()): void {
    const cutoff = now - 45_000;
    for (const [key, item] of this.entries) {
      if (item.time < cutoff) this.entries.delete(key);
    }
  }

  set(spaceId: string, userId: string, clientId: string, state: Record<string, unknown> | null, socketId?: string): void {
    const key = `${spaceId}:${userId}:${clientId}`;
    if (!state) {
      if (this.entries.delete(key)) this.emit(spaceId);
      return;
    }
    const serialized = JSON.stringify(state);
    if (serialized.length > MAX_PRESENCE_STATE_BYTES) {
      throw new Error("在线状态数据过大。");
    }
    const now = Date.now();
    if (this.entries.size >= MAX_PRESENCE_ENTRIES) {
      this.pruneExpired(now);
      while (this.entries.size >= MAX_PRESENCE_ENTRIES) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    }
    if (!this.entries.has(key)) {
      const prefix = `${spaceId}:${userId}:`;
      let oldestKey: string | undefined;
      let oldestTime = Infinity;
      let count = 0;
      for (const [entryKey, entry] of this.entries) {
        if (!entryKey.startsWith(prefix)) continue;
        count += 1;
        if (entry.time < oldestTime) {
          oldestTime = entry.time;
          oldestKey = entryKey;
        }
      }
      if (count >= MAX_PRESENCE_CLIENTS_PER_USER_SPACE && oldestKey) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, { userId, clientId, state, time: now, socketId });
    this.emit(spaceId);
  }

  removeBySocket(socketId: string): void {
    const touched = new Set<string>();
    for (const [key, entry] of this.entries) {
      if (entry.socketId === socketId) {
        this.entries.delete(key);
        touched.add(key.slice(0, key.indexOf(":")));
      }
    }
    for (const spaceId of touched) this.emit(spaceId);
  }

  removeUserFromSpace(spaceId: string, userId: string): void {
    const prefix = `${spaceId}:${userId}:`;
    let removed = false;
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
        removed = true;
      }
    }
    if (removed) this.emit(spaceId);
  }

  list(store: Store, spaceId: string): Array<{ userId: string; state: Record<string, unknown>; online: true }> {
    const cutoff = Date.now() - 45_000;
    for (const [key, item] of this.entries) {
      if (item.time < cutoff) this.entries.delete(key);
    }
    const prefix = `${spaceId}:`;
    const byUser = new Map<string, { userId: string; state: Record<string, unknown>; online: true; time: number }>();
    for (const [key, item] of this.entries) {
      if (!key.startsWith(prefix)) continue;
      if (!store.one("SELECT role FROM members WHERE space_id=? AND user_id=?", spaceId, item.userId)) {
        this.entries.delete(key);
        continue;
      }
      const existing = byUser.get(item.userId);
      if (!existing || item.time >= existing.time) {
        byUser.set(item.userId, { userId: item.userId, state: item.state, online: true, time: item.time });
      }
    }
    return [...byUser.values()].map(({ userId, state, online }) => ({ userId, state, online }));
  }
}

/** Returns true if `remoteAddress` belongs to loopback or a local network interface on this machine. */
export function isLocalMachineAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  const normalize = (addr: string): string => {
    let clean = addr.trim().toLowerCase().replace(/%[^%]*$/, "");
    if (clean.startsWith("::ffff:")) clean = clean.slice("::ffff:".length);
    return clean;
  };
  const addr = normalize(remoteAddress);
  if (!addr) return false;
  if (addr === "127.0.0.1" || addr === "::1" || addr.startsWith("127.")) {
    return true;
  }
  const ifaces = networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const entry of entries ?? []) {
      if (normalize(entry.address) === addr) return true;
    }
  }
  return false;
}

interface Subscription {
  scope: string;
  pageId: string;
  canEdit: boolean;
}

interface Client {
  id: string;
  socket: WebSocket;
  creds: SocketCredentials;
  isLocalHost: boolean;
  alive: boolean;
  subscriptions: Map<string, Subscription>;
  spaces: Set<string>;
  authRequestsUser?: string;
  msgWindowStart: number;
  msgCount: number;
}

const messageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("subscribe"), scope: z.string().min(1).max(256), pageId: z.string().min(1).max(256) }).strict(),
  z.object({ type: z.literal("unsubscribe"), scope: z.string().min(1).max(256), pageId: z.string().min(1).max(256) }).strict(),
  z.object({ type: z.literal("subscribe_space"), scope: z.string().min(1).max(256) }).strict(),
  z.object({ type: z.literal("unsubscribe_space"), scope: z.string().min(1).max(256) }).strict(),
  z.object({
    type: z.literal("presence"),
    spaceId: z.string().min(1).max(256),
    clientId: z.string().min(1).max(100).optional(),
    state: z.record(z.string(), z.unknown()).nullable(),
  }).strict(),
  z.object({ type: z.literal("subscribe_auth_requests") }).strict(),
]);

const HEARTBEAT_MS = 30_000;
const SAFETY_RECHECK_MS = 30_000;

/**
 * Returns watched space names whose commit contains changes NOT already covered
 * by `op` deliveries in `documents` (e.g. a sibling/child page created in the
 * same transaction as an op on a subscribed parent, or any reset/non-page write).
 */
function computeUncoveredDeltaSpaces(
  notifiedSpaces: readonly string[],
  rawScopeSet: ReadonlySet<string>,
  events: ReadonlyArray<{ type: string; scope: string; pageId: string }>,
  documents: ReadonlyArray<{ type: string; scope: string; pageId: string }>,
  resolve: (spaceName: string) => string | null,
): string[] {
  if (!notifiedSpaces.length) return [];
  const coveredOpPages = new Set<string>();
  for (const doc of documents) {
    if (doc.type !== "op") continue;
    const canonical = resolve(doc.scope);
    if (canonical) coveredOpPages.add(`${canonical}:${doc.pageId}`);
  }
  return notifiedSpaces.filter((spaceName) => {
    const canonical = resolve(spaceName);
    if (!canonical) return false;
    if (rawScopeSet.has(canonical)) return true;
    const scopeEvents = events.filter((ev) => ev.scope === canonical);
    if (!scopeEvents.length) return true;
    return scopeEvents.some((ev) => ev.type !== "op" || !coveredOpPages.has(`${ev.scope}:${ev.pageId}`));
  });
}

export function attachCollaborationSocket(
  server: Server,
  store: Store,
  extractCredentials: (request: IncomingMessage) => SocketCredentials,
  resolveActor: (creds: SocketCredentials) => Actor,
  presenceHub: PresenceHub,
  getServerVersion?: () => { version: string; buildId: string },
  publicUrl?: string,
  onUpgradeFallback?: (request: IncomingMessage, socket: Duplex, head: Buffer) => boolean,
) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 32_768 });
  const clients = new Set<Client>();

  const send = (client: Client, value: unknown) => {
    if (client.socket.readyState === WebSocket.OPEN) client.socket.send(JSON.stringify(value));
  };

  const resolveScope = (who: Actor, scopeName: string): string | null => {
    try { return store.scope(who, scopeName); }
    catch { return null; }
  };

  const matchesFilter = (client: Client, filter: PermissionChangeFilter): boolean => {
    if (filter.sessionHash && client.creds.sessionHash !== filter.sessionHash && client.creds.embedHash !== filter.sessionHash) return false;
    if (filter.tokenId && client.creds.tokenId !== filter.tokenId) return false;
    if (filter.userId && client.creds.userId !== filter.userId) return false;
    if (filter.scope) {
      const target = filter.scope;
      const inPage = [...client.subscriptions.values()].some((sub) =>
        sub.scope === target || (target.startsWith("user:") && sub.scope === "personal" && target === `user:${client.creds.userId}`),
      );
      const inSpace = client.spaces.has(target) || (target.startsWith("user:") && client.spaces.has("personal") && target === `user:${client.creds.userId}`);
      if (!inPage && !inSpace) return false;
    }
    return true;
  };

  const refreshClient = (client: Client): Actor | null => {
    let who: Actor;
    try {
      who = resolveActor(client.creds);
    } catch {
      presenceHub.removeBySocket(client.id);
      client.socket.close(1008, "Session expired");
      return null;
    }

    for (const [key, subscription] of client.subscriptions) {
      try {
        const current = store.collaboration.permission(who, subscription.scope, subscription.pageId);
        if (!current) throw new Error("page gone");
        if (current.canEdit !== subscription.canEdit) {
          subscription.canEdit = current.canEdit;
          const snap: DocumentSnapshot = store.collaboration.snapshot(who, subscription.scope, subscription.pageId);
          send(client, { type: "document", snapshot: snap });
        }
      } catch {
        client.subscriptions.delete(key);
        send(client, { type: "revoked", scope: subscription.scope, pageId: subscription.pageId });
      }
    }

    for (const spaceName of [...client.spaces]) {
      if (resolveScope(who, spaceName) === null) {
        client.spaces.delete(spaceName);
        if (spaceName !== "personal") presenceHub.removeUserFromSpace(spaceName, who.user.id);
      }
    }
    return who;
  };

  const revalidate = (filter: PermissionChangeFilter = {}) => {
    if (filter.scope && filter.userId && !filter.scope.startsWith("user:")) {
      presenceHub.removeUserFromSpace(filter.scope, filter.userId);
    }
    const targetSpace = filter.scope && !filter.scope.startsWith("user:") ? filter.scope : undefined;
    const notifySpaceChange = Boolean((targetSpace || filter.userId) && !filter.sessionHash && !filter.tokenId);
    for (const client of [...clients]) {
      if (!Object.keys(filter).length || matchesFilter(client, filter)) {
        refreshClient(client);
      }
      if (!notifySpaceChange) continue;
      if (
        (filter.userId && client.creds.userId === filter.userId)
        || (targetSpace && (
          client.spaces.has(targetSpace)
          || [...client.subscriptions.values()].some((sub) => sub.scope === targetSpace)
          || Boolean(store.one("SELECT 1 FROM members WHERE space_id=? AND user_id=?", targetSpace, client.creds.userId))
        ))
      ) {
        send(client, targetSpace ? { type: "spaces_changed", spaceId: targetSpace } : { type: "spaces_changed" });
      }
    }
  };

  const stopPerm = store.collaboration.onPermissionChange((filter) => revalidate(filter));

  const stopPresence = presenceHub.onSpaceChange((spaceId) => {
    const list = presenceHub.list(store, spaceId);
    for (const client of clients) {
      if (!client.spaces.has(spaceId)) continue;
      let who: Actor;
      try { who = resolveActor(client.creds); }
      catch { continue; }
      if (resolveScope(who, spaceId) === null) {
        client.spaces.delete(spaceId);
        continue;
      }
      send(client, { type: "presence", spaceId, list });
    }
  });

  const stopCommit = store.collaboration.onCommit(({ events, scopes, rawScopes, requestId }) => {
    const scopeSet = new Set(scopes);
    const rawScopeSet = new Set(rawScopes ?? []);
    for (const client of [...clients]) {
      // Only check clients whose subscriptions or watched spaces overlap this commit.
      const affected = [...client.subscriptions.values()].some((sub) => {
        const canonical = sub.scope === "personal" ? `user:${client.creds.userId}` : sub.scope;
        return scopeSet.has(canonical);
      }) || [...client.spaces].some((s) => {
        const canonical = s === "personal" ? `user:${client.creds.userId}` : s;
        return scopeSet.has(canonical);
      });
      if (!affected) continue;

      const who = refreshClient(client);
      if (!who) continue;

      const documents: Array<{
        type: "op" | "reset";
        scope: string;
        pageId: string;
        epoch?: string;
        generation?: string;
        seq?: number;
        revision?: string;
        ops?: unknown[];
      }> = [];

      for (const [subKey, subscription] of [...client.subscriptions]) {
        const canonical = resolveScope(who, subscription.scope);
        if (!canonical) continue;
        const event = events.find((item) => item.scope === canonical && item.pageId === subscription.pageId);
        if (!event) continue;
        if (event.type === "removed") {
          client.subscriptions.delete(subKey);
          send(client, { type: "revoked", scope: subscription.scope, pageId: event.pageId });
          continue;
        }
        documents.push({
          type: event.type,
          scope: subscription.scope,
          pageId: event.pageId,
          epoch: event.epoch,
          generation: event.generation ?? event.epoch,
          seq: event.seq,
          revision: event.revision,
          ...(event.type === "op" && event.ops ? { ops: event.ops } : {}),
        });
      }

      const notifiedSpaces: string[] = [];
      for (const spaceName of client.spaces) {
        const canonical = resolveScope(who, spaceName);
        if (canonical && scopeSet.has(canonical)) notifiedSpaces.push(spaceName);
      }

      const deltaSpaces = computeUncoveredDeltaSpaces(
        notifiedSpaces,
        rawScopeSet,
        events,
        documents,
        (spaceName) => resolveScope(who, spaceName),
      );
      if (documents.length) {
        send(client, { type: "commit", requestId, documents, ...(notifiedSpaces.length ? { scopes: notifiedSpaces } : {}) });
      }
      if (deltaSpaces.length) {
        send(client, { type: "space_delta", scopes: deltaSpaces });
      }
    }
  });

  // 30s WebSocket ping/pong liveness + low-frequency session expiry safety net.
  const heartbeat = setInterval(() => {
    for (const client of [...clients]) {
      if (!client.alive) {
        presenceHub.removeBySocket(client.id);
        client.socket.terminate();
        clients.delete(client);
        continue;
      }
      client.alive = false;
      try { client.socket.ping(); } catch { /* closed */ }
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  const safetyTimer = setInterval(() => {
    for (const client of [...clients]) refreshClient(client);
  }, SAFETY_RECHECK_MS);
  safetyTimer.unref();

  server.on("upgrade", (request, socket, head) => {
    if (request.url?.split("?", 1)[0] !== "/api/collaboration") {
      if (onUpgradeFallback?.(request, socket, head)) return;
      socket.destroy();
      return;
    }
    let creds: SocketCredentials;
    try {
      creds = extractCredentials(request);
      if (creds.mountGrantId) {
        if (request.headers.origin && creds.mountPeerOrigin && request.headers.origin !== creds.mountPeerOrigin) {
          throw new Error("Mount origin rejected");
        }
      } else {
        const configuredPublicUrl = publicUrl ?? process.env.PUBLIC_URL;
        const expected = configuredPublicUrl ? new URL(configuredPublicUrl).origin : `http://${request.headers.host}`;
        if (request.headers.origin && request.headers.origin !== expected) throw new Error("Origin rejected");
      }
      resolveActor(creds);
    } catch {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    if (clients.size >= MAX_WS_CONNECTIONS_GLOBAL) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      return;
    }
    let userConnections = 0;
    for (const existing of clients) {
      if (existing.creds.userId === creds.userId) userConnections += 1;
    }
    if (userConnections >= MAX_WS_CONNECTIONS_PER_USER) {
      socket.end("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
      return;
    }
    const isLocalHost = isLocalMachineAddress(request.socket.remoteAddress);
    sockets.handleUpgrade(request, socket, head, (websocket) => sockets.emit("connection", websocket, creds, isLocalHost));
  });

  sockets.on("connection", (socket: WebSocket, creds: SocketCredentials, isLocalHost = false) => {
    const client: Client = {
      id: randomUUID(),
      socket,
      creds,
      isLocalHost,
      alive: true,
      subscriptions: new Map(),
      spaces: new Set(),
      msgWindowStart: Date.now(),
      msgCount: 0,
    };
    clients.add(client);
    const versionInfo = !creds.mountGrantId ? getServerVersion?.() : undefined;
    if (versionInfo) {
      send(client, { type: "server_version", version: versionInfo.version, buildId: versionInfo.buildId });
    }

    socket.on("pong", () => { client.alive = true; });

    socket.on("message", (raw) => {
      client.alive = true;
      const nowMs = Date.now();
      if (nowMs - client.msgWindowStart >= WS_MSG_WINDOW_MS) {
        client.msgWindowStart = nowMs;
        client.msgCount = 0;
      }
      client.msgCount += 1;
      if (client.msgCount > WS_MSG_LIMIT) {
        send(client, { type: "error", error: "消息过于频繁，请稍后再试。" });
        return;
      }
      try {
        const input = messageSchema.parse(JSON.parse(raw.toString()));
        const who = resolveActor(client.creds);

        if (input.type === "subscribe_auth_requests") {
          if (client.creds.mountGrantId) throw new Error("挂载连接不可订阅账号授权事件。");
          // UC-41: opt in to auth-request pushes bound to this logged-in user.
          client.authRequestsUser = who.user.id;
          send(client, { type: "auth_requests_subscribed" });
          return;
        }

        if (input.type === "subscribe") {
          const key = documentKey(input);
          if (!client.subscriptions.has(key) && client.subscriptions.size >= MAX_WS_SUBSCRIPTIONS_PER_SOCKET) {
            throw new Error(`单连接最多同时订阅 ${MAX_WS_SUBSCRIPTIONS_PER_SOCKET} 个页面。`);
          }
          const current = store.collaboration.snapshot(who, input.scope, input.pageId);
          client.subscriptions.set(key, { scope: input.scope, pageId: input.pageId, canEdit: current.canEdit });
          send(client, { type: "document", snapshot: current });
          return;
        }

        if (input.type === "unsubscribe") {
          client.subscriptions.delete(documentKey(input));
          return;
        }

        if (input.type === "subscribe_space") {
          if (!client.spaces.has(input.scope) && client.spaces.size >= MAX_WS_SPACES_PER_SOCKET) {
            throw new Error(`单连接最多同时订阅 ${MAX_WS_SPACES_PER_SOCKET} 个空间。`);
          }
          store.scope(who, input.scope, false);
          client.spaces.add(input.scope);
          if (input.scope !== "personal") {
            send(client, { type: "presence", spaceId: input.scope, list: presenceHub.list(store, input.scope) });
          }
          return;
        }

        if (input.type === "unsubscribe_space") {
          client.spaces.delete(input.scope);
          return;
        }

        if (input.type === "presence") {
          store.role(who, input.spaceId);
          const clientId = input.clientId ?? client.id;
          presenceHub.set(input.spaceId, who.user.id, clientId, input.state, client.id);
          return;
        }
      } catch (error) {
        send(client, { type: "error", error: error instanceof Error ? error.message : "Subscription rejected" });
      }
    });

    const cleanup = () => {
      clients.delete(client);
      presenceHub.removeBySocket(client.id);
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  });

  return {
    revalidate,
    notifyAuthRequests(userId: string, pending: unknown[]) {
      for (const client of clients) {
        if (client.authRequestsUser === userId) send(client, { type: "auth_requests", pending });
      }
    },
    notifyUser(userId: string, event: unknown) {
      for (const client of clients) {
        if (!client.creds.embedHash && !client.creds.mountGrantId && client.creds.userId === userId) {
          send(client, event);
        }
      }
    },
    notifyDesktopNavigate(userId: string, path: string): number {
      let delivered = 0;
      for (const client of clients) {
        if (
          client.socket.readyState === WebSocket.OPEN
          && !client.creds.embedHash
          && !client.creds.mountGrantId
          && client.creds.userId === userId
          && client.isLocalHost
        ) {
          send(client, { type: "desktop_navigate", path });
          delivered += 1;
        }
      }
      return delivered;
    },
    notifyJoinRequests(userId: string, pending: unknown[], event?: { kind: "created" | "updated"; request?: unknown }) {
      for (const client of clients) {
        if (!client.creds.embedHash && !client.creds.mountGrantId && client.creds.userId === userId) {
          send(client, { type: "join_requests", pending, ...(event ? { event } : {}) });
        }
      }
    },
    notifyJoinResolved(
      userId: string,
      detail: { requestId: string; decision: "approve" | "reject"; pageId: string; pageTitle: string; spaceId?: string; role?: string },
    ) {
      for (const client of clients) {
        if (!client.creds.embedHash && !client.creds.mountGrantId && client.creds.userId === userId) {
          send(client, { type: "join_request_resolved", detail });
        }
      }
    },
    notifyImportUpdate(targetScope: string, userId: string) {
      const external = targetScope.startsWith("user:") ? "personal" : targetScope;
      for (const client of clients) {
        if (client.creds.mountSpaceId && client.creds.mountSpaceId !== targetScope) continue;
        if (client.creds.userId === userId) {
          send(client, { type: "import_update", scope: external });
          continue;
        }
        if (!targetScope.startsWith("user:") && client.spaces.has(targetScope)) {
          try {
            const who = resolveActor(client.creds);
            if (store.role(who, targetScope) !== "viewer") {
              send(client, { type: "import_update", scope: external });
            }
          } catch { /* ignore stale client */ }
        }
      }
    },
    notifyChat(canonicalScope: string, event: unknown, ownerUserId?: string) {
      const isPersonal = canonicalScope.startsWith("user:");
      const personalOwnerId = isPersonal ? canonicalScope.slice("user:".length) : ownerUserId;
      for (const client of clients) {
        if (client.creds.mountSpaceId) {
          if (canonicalScope === client.creds.mountSpaceId) send(client, event);
          continue;
        }
        if (isPersonal) {
          if (client.creds.userId === personalOwnerId) send(client, event);
          continue;
        }
        if (ownerUserId && client.creds.userId === ownerUserId) {
          send(client, event);
          continue;
        }
        const watchingScope = client.spaces.has(canonicalScope)
          || [...client.subscriptions.values()].some((sub) => sub.scope === canonicalScope);
        if (watchingScope) {
          send(client, event);
          continue;
        }
        if (store.one("SELECT 1 FROM members WHERE space_id=? AND user_id=?", canonicalScope, client.creds.userId)) {
          send(client, event);
        }
      }
    },
    stats() {
      const users = new Set<string>();
      for (const client of clients) {
        if (client.socket.readyState === WebSocket.OPEN) users.add(client.creds.userId);
      }
      return { connections: clients.size, onlineUsers: users.size };
    },
    close() {
      clearInterval(heartbeat);
      clearInterval(safetyTimer);
      stopPerm();
      stopPresence();
      stopCommit();
      for (const client of clients) {
        presenceHub.removeBySocket(client.id);
        client.socket.terminate();
      }
      sockets.close();
      clients.clear();
    },
  };
}
