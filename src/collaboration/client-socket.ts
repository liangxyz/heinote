import type { CollaboratorPresence, PresenceState } from "../core/types";
import type { ChatRealtimeEvent } from "../core/page-chat";
import {
  ensureFreshMountTickets,
  getRemoteMount,
  isMountScope,
  markRemoteMountStatus,
  wireScopeOf,
} from "../platform/remote-mounts";
import { reportServerVersion } from "../platform/app-update";
import { recordsFromPageState } from "./ot/page";
import {
  documentKey,
  fieldsInPage,
  type CommitEvent,
  type DocumentSnapshot,
} from "./protocol";
import { publishRecovery } from "./recovery";
import {
  collabState,
  deleteSession,
  hasAnySocketInterest,
  hasRemoteSocketInterest,
  normalizeIncomingSnapshot,
  notify,
  setConnectScopeHook,
  setSocketConnected,
  subscribePageOnSocket,
  wsSend,
  type JoinRequestEvent,
  type JoinResolvedDetail,
} from "./client-state";
import { receiveCommit, receiveSnapshot, syncPageGap } from "./client-sync";

interface RemoteSocketMessage {
  type: string;
  requestId?: string;
  snapshot?: DocumentSnapshot;
  documents?: CommitEvent[];
  scopes?: string[];
  scope?: string;
  pageId?: string;
  spaceId?: string;
  list?: CollaboratorPresence[];
}

interface LocalSocketMessage extends RemoteSocketMessage {
  pending?: unknown[];
  event?: JoinRequestEvent;
  detail?: JoinResolvedDetail;
  version?: string;
  buildId?: string;
  path?: string;
}

function handleRevokedPage(scope: string, pageId: string, recoveryMessage: string): void {
  const key = documentKey({ scope, pageId });
  const session = collabState.sessions.get(key);
  collabState.pageLifecycles.set(key, (collabState.pageLifecycles.get(key) ?? 0) + 1);
  if (session) {
    if (session.pending.length) {
      const recs = recordsFromPageState(session.optimistic);
      publishRecovery(collabState.accountId, {
        message: recoveryMessage,
        writes: [],
        documents: [{
          scope: session.scope,
          pageId: session.pageId,
          generation: session.epoch,
          fields: fieldsInPage(session.pageId, recs.page, recs.blocks),
        }],
      });
    }
    deleteSession(key);
    notify(scope, pageId);
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("notes:collaboration-revoked", { detail: { scope, pageId } }));
  }
}

function handleRemoteSocketMessage(scope: string, rawData: unknown): void {
  let message: RemoteSocketMessage;
  try {
    message = JSON.parse(String(rawData));
  } catch {
    return;
  }

  const wireScope = wireScopeOf(scope);
  if (message.type === "commit") {
    for (const item of message.documents ?? []) {
      if (item.scope !== wireScope) continue;
      receiveCommit({ ...item, scope }, message.requestId);
    }
    const hadReset = (message.documents ?? []).some((d) => d.type === "reset");
    if (hadReset) collabState.refreshScopeRecords(scope);
    return;
  }

  if (message.type === "space_delta") {
    if ((message.scopes ?? []).includes(wireScope)) {
      for (const listener of [...(collabState.spaceDeltaListeners.get(scope) ?? [])]) listener();
      collabState.refreshScopeRecords(scope);
    }
    return;
  }

  if (message.type === "presence" && message.spaceId === wireScope && Array.isArray(message.list)) {
    collabState.latestSpacePresence.set(scope, message.list);
    for (const listener of [...(collabState.spacePresenceListeners.get(scope) ?? [])]) {
      listener(message.list);
    }
    return;
  }

  if (message.type === "spaces_changed") {
    for (const listener of [...collabState.spacesChangeListeners]) listener(scope);
    return;
  }

  if (message.type === "chat_event") {
    const chatEvent = message as unknown as ChatRealtimeEvent;
    for (const listener of [...collabState.chatEventListeners]) listener(chatEvent);
    return;
  }

  if (message.snapshot) {
    receiveSnapshot(normalizeIncomingSnapshot(scope, message.snapshot), message.type === "reset");
    return;
  }

  if (message.type === "revoked" && message.pageId) {
    handleRevokedPage(scope, message.pageId, "远程挂载访问权限已撤销。未保存的文字已保留为本地草稿。");
  }
}

function handleLocalSocketMessage(rawData: unknown): void {
  let message: LocalSocketMessage;
  try {
    message = JSON.parse(String(rawData));
  } catch {
    return;
  }

  if (message.type === "server_version") {
    reportServerVersion({ version: message.version, buildId: message.buildId });
    return;
  }

  if (message.type === "commit") {
    for (const item of message.documents ?? []) receiveCommit(item, message.requestId);
    // Wake non-active views only when commit included non-op resets or scopes without active sessions.
    const hadReset = (message.documents ?? []).some((d) => d.type === "reset");
    if (hadReset) {
      for (const s of message.scopes ?? []) collabState.refreshScopeRecords(s);
    }
    return;
  }

  if (message.type === "space_delta") {
    for (const s of message.scopes ?? []) {
      for (const listener of [...(collabState.spaceDeltaListeners.get(s) ?? [])]) listener();
      collabState.refreshScopeRecords(s);
    }
    return;
  }

  if (message.type === "presence" && message.spaceId && Array.isArray(message.list)) {
    collabState.latestSpacePresence.set(message.spaceId, message.list);
    for (const listener of [...(collabState.spacePresenceListeners.get(message.spaceId) ?? [])]) {
      listener(message.list);
    }
    return;
  }

  if (message.type === "auth_requests" && Array.isArray(message.pending)) {
    for (const listener of [...collabState.authRequestListeners]) listener(message.pending);
    return;
  }

  if (message.type === "join_requests" && Array.isArray(message.pending)) {
    for (const listener of [...collabState.joinRequestListeners]) listener(message.pending, message.event);
    return;
  }

  if (message.type === "join_request_resolved" && message.detail) {
    for (const listener of [...collabState.joinResolvedListeners]) listener(message.detail);
    return;
  }

  if (message.type === "import_update") {
    for (const listener of [...collabState.importUpdateListeners]) listener(message.scope);
    return;
  }

  if (message.type === "spaces_changed") {
    for (const listener of [...collabState.spacesChangeListeners]) listener(message.spaceId);
    return;
  }

  if (message.type === "chat_event") {
    for (const listener of [...collabState.chatEventListeners]) listener(message as unknown as ChatRealtimeEvent);
    return;
  }

  if (message.type === "desktop_navigate" && typeof message.path === "string") {
    for (const listener of [...collabState.desktopNavigateListeners]) listener(message.path);
    return;
  }

  if (message.snapshot) {
    receiveSnapshot(message.snapshot, message.type === "reset");
    return;
  }

  if (message.type === "revoked" && message.scope && message.pageId) {
    handleRevokedPage(message.scope, message.pageId, "访问权限已撤销。未保存的文字已保留为草稿。");
  }
}

export function disconnectRemoteCollaboration(scope: string): void {
  const entry = collabState.remoteSockets.get(scope);
  if (!entry) return;
  clearTimeout(entry.reconnect);
  entry.socket?.close();
  entry.socket = null;
  entry.connected = false;
  entry.connecting = false;
  collabState.remoteSockets.delete(scope);
}

async function connectRemote(scope: string): Promise<void> {
  if (collabState.suspended || !collabState.accountId) return;
  const mount = getRemoteMount(scope);
  if (!mount || mount.status === "revoked") return;
  let entry = collabState.remoteSockets.get(scope);
  if (!entry) {
    entry = { scope, socket: null, connected: false, connecting: false, reconnectDelay: 250 };
    collabState.remoteSockets.set(scope, entry);
  }
  if (entry.connecting || (entry.socket && (entry.socket.readyState === WebSocket.OPEN || entry.socket.readyState === WebSocket.CONNECTING))) {
    return;
  }
  clearTimeout(entry.reconnect);
  entry.connecting = true;
  const runEpoch = collabState.lifecycle;
  const tickets = await ensureFreshMountTickets(scope, { forceWs: true });
  entry.connecting = false;
  if (collabState.suspended || runEpoch !== collabState.lifecycle || !collabState.remoteSockets.has(scope) || !hasRemoteSocketInterest(scope)) return;
  if (!tickets) {
    const currentMount = getRemoteMount(scope);
    if (currentMount && currentMount.status !== "revoked") {
      entry.reconnect = setTimeout(() => void connectRemote(scope), entry.reconnectDelay);
      entry.reconnectDelay = Math.min(10_000, entry.reconnectDelay * 2);
    }
    return;
  }

  const wsOrigin = mount.origin.replace(/^http/i, "ws");
  const wsUrl = `${wsOrigin}/api/collaboration?mount_ticket=${encodeURIComponent(tickets.wsTicket)}`;
  const wasDisconnected = !entry.connected;
  const link = entry.socket = new WebSocket(wsUrl);
  link.onopen = () => {
    if (entry.socket !== link) return;
    entry.reconnectDelay = 250;
    entry.connected = true;
    markRemoteMountStatus(scope, "online");
    for (const session of collabState.sessions.values()) {
      if (session.scope !== scope) continue;
      subscribePageOnSocket(session);
      if (wasDisconnected && session.ackSeq > 0) void syncPageGap(session.scope, session.pageId);
    }
    if (collabState.subscribedSpaces.has(scope)) {
      wsSend({ type: "subscribe_space", scope }, scope);
    }
    for (const listener of [...collabState.socketStateListeners]) listener(true);
  };
  link.onmessage = (event) => {
    if (entry.socket !== link) return;
    handleRemoteSocketMessage(scope, event.data);
  };
  link.onclose = (closeEvent) => {
    if (entry.socket !== link) return;
    entry.socket = null;
    entry.connected = false;
    if (closeEvent.code === 1008) {
      markRemoteMountStatus(scope, "revoked");
      return;
    }
    if (collabState.suspended || !hasRemoteSocketInterest(scope)) return;
    const currentMount = getRemoteMount(scope);
    if (!currentMount || currentMount.status === "revoked") return;
    entry.reconnect = setTimeout(() => void connectRemote(scope), entry.reconnectDelay);
    entry.reconnectDelay = Math.min(10_000, entry.reconnectDelay * 2);
  };
  link.onerror = () => link.close();
}

export function connect(): void {
  if (collabState.suspended || !collabState.accountId) return;
  if (collabState.socket && (collabState.socket.readyState === WebSocket.OPEN || collabState.socket.readyState === WebSocket.CONNECTING)) return;
  clearTimeout(collabState.reconnect);
  const wasDisconnected = !collabState.socketConnected;
  const link = collabState.socket = new WebSocket(`${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/api/collaboration`);
  collabState.socket.onopen = () => {
    if (collabState.socket !== link) return;
    collabState.reconnectDelay = 250;
    const isReconnect = collabState.hasConnectedOnce;
    collabState.hasConnectedOnce = true;
    setSocketConnected(true);
    for (const session of collabState.sessions.values()) {
      if (isMountScope(session.scope)) continue;
      subscribePageOnSocket(session);
      if (wasDisconnected && session.ackSeq > 0) void syncPageGap(session.scope, session.pageId);
    }
    for (const scope of collabState.subscribedSpaces) {
      if (isMountScope(scope)) continue;
      wsSend({ type: "subscribe_space", scope });
    }
    if (collabState.authRequestListeners.size > 0) {
      wsSend({ type: "subscribe_auth_requests" });
    }
    for (const listener of [...collabState.importUpdateListeners]) listener();
    if (isReconnect) {
      for (const listener of [...collabState.spacesChangeListeners]) listener();
    }
  };
  collabState.socket.onmessage = (event) => {
    if (collabState.socket !== link) return;
    handleLocalSocketMessage(event.data);
  };
  collabState.socket.onclose = () => {
    if (collabState.socket !== link) return;
    collabState.socket = null;
    setSocketConnected(false);
    if (collabState.suspended || !hasAnySocketInterest()) return;
    collabState.reconnect = setTimeout(connect, collabState.reconnectDelay);
    collabState.reconnectDelay = Math.min(10_000, collabState.reconnectDelay * 2);
  };
  collabState.socket.onerror = () => link.close();
}

export function connectScope(scope: string): void {
  if (isMountScope(scope)) {
    void connectRemote(scope);
  } else {
    connect();
  }
}

setConnectScopeHook(connectScope);

function syncSpaceSubscriptions(): void {
  const desired = new Set<string>([
    ...collabState.spaceDeltaListeners.keys(),
    ...collabState.spacePresenceListeners.keys(),
  ]);
  for (const scope of desired) {
    if (!collabState.subscribedSpaces.has(scope)) {
      collabState.subscribedSpaces.add(scope);
      wsSend({ type: "subscribe_space", scope }, scope);
    }
  }
  for (const scope of [...collabState.subscribedSpaces]) {
    if (!desired.has(scope)) {
      collabState.subscribedSpaces.delete(scope);
      collabState.latestSpacePresence.delete(scope);
      wsSend({ type: "unsubscribe_space", scope }, scope);
      if (isMountScope(scope) && !hasRemoteSocketInterest(scope)) {
        disconnectRemoteCollaboration(scope);
      }
    }
  }
  if (desired.size > 0 && collabState.accountId && !collabState.suspended) {
    for (const scope of desired) {
      connectScope(scope);
    }
  }
}

export function configureCollaboration(userId: string): void {
  if (collabState.accountId && collabState.accountId !== userId) closeCollaboration();
  collabState.accountId = userId;
  collabState.suspended = false;
  connect();
}

export function onScopeChange(scope: string, listener: () => void): () => void {
  const listeners = collabState.scopeListeners.get(scope) ?? new Set();
  collabState.scopeListeners.set(scope, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) collabState.scopeListeners.delete(scope);
  };
}

/** Subscribe to server-pushed `space_delta` events for an active (non-paused) scope. */
export function subscribeSpaceDelta(scope: string, listener: () => void): () => void {
  let set = collabState.spaceDeltaListeners.get(scope);
  if (!set) collabState.spaceDeltaListeners.set(scope, set = new Set());
  set.add(listener);
  syncSpaceSubscriptions();
  return () => {
    set?.delete(listener);
    if (set && !set.size) collabState.spaceDeltaListeners.delete(scope);
    syncSpaceSubscriptions();
  };
}

/** Subscribe to real-time WebSocket presence updates for a shared space. */
export function subscribeSpacePresence(
  spaceId: string,
  listener: (list: CollaboratorPresence[]) => void,
): () => void {
  let set = collabState.spacePresenceListeners.get(spaceId);
  if (!set) collabState.spacePresenceListeners.set(spaceId, set = new Set());
  set.add(listener);
  syncSpaceSubscriptions();
  const cached = collabState.latestSpacePresence.get(spaceId);
  if (cached) listener(cached);
  return () => {
    set?.delete(listener);
    if (set && !set.size) collabState.spacePresenceListeners.delete(spaceId);
    syncSpaceSubscriptions();
  };
}

/** Push presence state over the open WebSocket; returns false when WS is unavailable. */
export function sendSpacePresence(
  spaceId: string,
  clientId: string,
  state: PresenceState | null,
): boolean {
  return wsSend({ type: "presence", spaceId, clientId, state }, spaceId);
}

/** Subscribe to UC-41 Agent auth-request pushes over the shared WebSocket. */
export function subscribeAuthRequests(listener: (pending: unknown[]) => void): () => void {
  collabState.authRequestListeners.add(listener);
  wsSend({ type: "subscribe_auth_requests" });
  if (collabState.accountId && !collabState.suspended) connect();
  return () => { collabState.authRequestListeners.delete(listener); };
}

/** Subscribe to ITEM-78 owner join-request list updates over the shared WebSocket. */
export function subscribeJoinRequests(
  listener: (pending: unknown[], event?: JoinRequestEvent) => void,
): () => void {
  collabState.joinRequestListeners.add(listener);
  if (collabState.accountId && !collabState.suspended) connect();
  return () => { collabState.joinRequestListeners.delete(listener); };
}

/** Subscribe to ITEM-78 requester join-resolution pushes over the shared WebSocket. */
export function subscribeJoinResolved(listener: (detail: JoinResolvedDetail) => void): () => void {
  collabState.joinResolvedListeners.add(listener);
  if (collabState.accountId && !collabState.suspended) connect();
  return () => { collabState.joinResolvedListeners.delete(listener); };
}

/** Subscribe to UC-66 background import status updates over the shared WebSocket. */
export function subscribeImportUpdates(listener: (scope?: string) => void): () => void {
  collabState.importUpdateListeners.add(listener);
  if (collabState.accountId && !collabState.suspended) connect();
  return () => { collabState.importUpdateListeners.delete(listener); };
}

/** Subscribe to space membership, invitation, and metadata change pushes over the shared WebSocket. */
export function subscribeSpacesChanged(listener: (spaceId?: string) => void): () => void {
  collabState.spacesChangeListeners.add(listener);
  if (collabState.accountId && !collabState.suspended) connect();
  return () => { collabState.spacesChangeListeners.delete(listener); };
}

/** Subscribe to ITEM-80 per-page chat room realtime pushes over the shared WebSocket. */
export function subscribeChatEvents(listener: (event: ChatRealtimeEvent) => void): () => void {
  collabState.chatEventListeners.add(listener);
  if (collabState.accountId && !collabState.suspended) connect();
  return () => { collabState.chatEventListeners.delete(listener); };
}

/** Subscribe to desktop launcher in-place window navigation pushes over the shared WebSocket. */
export function subscribeDesktopNavigate(listener: (path: string) => void): () => void {
  collabState.desktopNavigateListeners.add(listener);
  if (collabState.accountId && !collabState.suspended) connect();
  return () => { collabState.desktopNavigateListeners.delete(listener); };
}

export function closeCollaboration(): void {
  collabState.lifecycle += 1;
  collabState.suspended = true;
  clearTimeout(collabState.reconnect);
  collabState.socket?.close();
  collabState.socket = null;
  for (const scope of [...collabState.remoteSockets.keys()]) disconnectRemoteCollaboration(scope);
  collabState.hasConnectedOnce = false;
  setSocketConnected(false);
  collabState.sessions.clear();
  collabState.sessionsByPage.clear();
  collabState.opening.clear();
  collabState.pageLifecycles.clear();
  collabState.scopeListeners.clear();
  collabState.pageListeners.clear();
  collabState.spaceDeltaListeners.clear();
  collabState.spacePresenceListeners.clear();
  collabState.latestSpacePresence.clear();
  collabState.subscribedSpaces.clear();
  collabState.authRequestListeners.clear();
  collabState.joinRequestListeners.clear();
  collabState.joinResolvedListeners.clear();
  collabState.spacesChangeListeners.clear();
  collabState.chatEventListeners.clear();
  collabState.desktopNavigateListeners.clear();
  collabState.collabVersion += 1;
}
