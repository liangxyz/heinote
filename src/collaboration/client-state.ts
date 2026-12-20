import type { CollaboratorPresence } from "../core/types";
import type { ChatRealtimeEvent } from "../core/page-chat";
import { isMountScope, translateIncomingPageRecord, wireScopeOf } from "../platform/remote-mounts";
import type { RichText } from "../platform/schema";
import { clonePageState, pageStateFromRecords, recordsFromPageState } from "./ot/page";
import {
  documentKey,
  type DocumentAddress,
  type DocumentSnapshot,
  type JsonRecord,
  type PageOp,
  type TextStep,
} from "./protocol";

export const MAX_SESSIONS = 24;
export const MAX_RECENT_COMMITTED = 128;
export const MAX_APPLIED_REQUEST_IDS = 256;

export interface LocalPageChange {
  token: symbol;
  scope: string;
  pageId: string;
  epoch: string;
  baseSeq: number;
  ops: PageOp[];
  fallbackFields: Record<string, { base: RichText; next: RichText }>;
  external?: boolean;
  /** True when any op is non-text (split, merge, move, create, delete, block/page fields). */
  hasStructural: boolean;
}

export interface SemanticLocalOpInput {
  /** Either a ready PageOp, or a high-level text target to diff against live/observed field. */
  op?: PageOp;
  textTarget?: { field: string; content: RichText };
}

export interface PendingOpEntry {
  token: symbol;
  requestId?: string;
  ops: PageOp[];
  fallbackFields: Record<string, { base: RichText; next: RichText }>;
  external?: boolean;
  settled: boolean;
}

export interface HistoryEntry {
  ops: PageOp[];
  time: number;
  view: string;
  foldField?: string;
  foldKind?: "typing" | "format";
  stepAt: number;
}

export interface RecentCommit {
  seq: number;
  ops: PageOp[];
}

export interface PageSession {
  scope: string;
  pageId: string;
  epoch: string;
  ackSeq: number;
  prunedBefore: number;
  canEdit: boolean;
  revision: string;
  serial: number;

  confirmed: ReturnType<typeof pageStateFromRecords>;
  pending: PendingOpEntry[];
  optimistic: ReturnType<typeof pageStateFromRecords>;

  recentCommitted: RecentCommit[];
  externalFieldTick: Map<string, number>;
  pendingCaretOps: Map<string, TextStep[]>;
  sessionTick: number;

  undoStack: HistoryEntry[];
  redoStack: HistoryEntry[];
  foldStop: boolean;

  localVersion: number;
  basisCache: { version: number; revision: string } | null;
  appliedRequestIds: Set<string>;
  syncTail: Promise<void> | null;
  lastUsedAt: number;
}

export interface RemoteSocketEntry {
  scope: string;
  socket: WebSocket | null;
  connected: boolean;
  connecting: boolean;
  reconnect?: ReturnType<typeof setTimeout>;
  reconnectDelay: number;
}

export type JoinRequestEvent = { kind: "created" | "updated"; request?: unknown };
export type JoinResolvedDetail = {
  requestId: string;
  decision: "approve" | "reject";
  pageId: string;
  pageTitle: string;
  spaceId?: string;
  role?: string;
};

export type RecordReader = (scope: string, collection: string) => Array<{ id: string; value: JsonRecord }>;
export type PendingRawWriteChecker = (scope: string, pageId: string) => boolean;
export type UndoSubmitter = (change: LocalPageChange) => Promise<unknown>;
export type SnapshotConsumer = (snapshot: DocumentSnapshot) => void;
export type ScopeRecordRefresher = (scope: string) => void;

export const collabState = {
  sessions: new Map<string, PageSession>(),
  sessionsByPage: new Map<string, PageSession>(),
  opening: new Map<string, Promise<void>>(),
  pageLifecycles: new Map<string, number>(),
  scopeListeners: new Map<string, Set<() => void>>(),
  versionListeners: new Set<() => void>(),
  pageListeners: new Map<string, Set<() => void>>(),

  // Single-channel WebSocket subscriptions for spaces (delta + presence) and UC-41 auth requests.
  spaceDeltaListeners: new Map<string, Set<() => void>>(),
  spacePresenceListeners: new Map<string, Set<(list: CollaboratorPresence[]) => void>>(),
  latestSpacePresence: new Map<string, CollaboratorPresence[]>(),
  subscribedSpaces: new Set<string>(),
  authRequestListeners: new Set<(pending: unknown[]) => void>(),
  joinRequestListeners: new Set<(pending: unknown[], event?: JoinRequestEvent) => void>(),
  joinResolvedListeners: new Set<(detail: JoinResolvedDetail) => void>(),
  importUpdateListeners: new Set<(scope?: string) => void>(),
  spacesChangeListeners: new Set<(spaceId?: string) => void>(),
  chatEventListeners: new Set<(event: ChatRealtimeEvent) => void>(),
  desktopNavigateListeners: new Set<(path: string) => void>(),
  socketStateListeners: new Set<(connected: boolean) => void>(),

  remoteSockets: new Map<string, RemoteSocketEntry>(),
  changedScopes: new Set<string>(),

  readRecords: (() => []) as RecordReader,
  pendingRawWriteChecker: (() => false) as PendingRawWriteChecker,
  submitUndo: (async () => {
    throw new Error("Page op transport is not installed");
  }) as UndoSubmitter,
  consumeSnapshot: (() => {}) as SnapshotConsumer,
  refreshScopeRecords: (() => {}) as ScopeRecordRefresher,
  connectScopeHook: (() => {}) as (scope: string) => void,

  socket: null as WebSocket | null,
  socketConnected: false,
  hasConnectedOnce: false,
  reconnect: undefined as ReturnType<typeof setTimeout> | undefined,
  reconnectDelay: 250,
  accountId: "",
  lifecycle: 0,
  suspended: false,
  notifying: false,
  collabVersion: 0,
  sessionSerial: 0,
};

export function setConnectScopeHook(hook: (scope: string) => void): void {
  collabState.connectScopeHook = hook;
}

export function isOffline(): boolean {
  return globalThis.navigator?.onLine === false;
}

export function isCollaborationConnected(scope?: string): boolean {
  if (scope && isMountScope(scope)) {
    return Boolean(collabState.remoteSockets.get(scope)?.connected);
  }
  return collabState.socketConnected;
}

export function onCollaborationConnection(listener: (connected: boolean) => void): () => void {
  collabState.socketStateListeners.add(listener);
  return () => { collabState.socketStateListeners.delete(listener); };
}

export function setSocketConnected(connected: boolean): void {
  if (collabState.socketConnected === connected) return;
  collabState.socketConnected = connected;
  for (const listener of [...collabState.socketStateListeners]) listener(connected);
}

export function normalizeIncomingSnapshot(scope: string, snapshot: DocumentSnapshot): DocumentSnapshot {
  if (!isMountScope(scope)) return snapshot;
  return {
    ...snapshot,
    scope,
    records: {
      page: translateIncomingPageRecord(scope, snapshot.records.page),
      blocks: snapshot.records.blocks,
    },
  };
}

export function wsSend(payload: unknown, targetScope?: string): boolean {
  if (targetScope && isMountScope(targetScope)) {
    const entry = collabState.remoteSockets.get(targetScope);
    if (entry?.socket?.readyState !== WebSocket.OPEN) return false;
    try {
      const wire = wireScopeOf(targetScope);
      const record = payload as Record<string, unknown>;
      const translated: Record<string, unknown> = { ...record };
      if (translated.scope === targetScope) translated.scope = wire;
      if (translated.spaceId === targetScope) translated.spaceId = wire;
      entry.socket.send(JSON.stringify(translated));
      return true;
    } catch {
      return false;
    }
  }
  if (collabState.socket?.readyState !== WebSocket.OPEN) return false;
  try {
    collabState.socket.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

export function subscribePageOnSocket(address: DocumentAddress): void {
  wsSend({ type: "subscribe", scope: address.scope, pageId: address.pageId }, address.scope);
}

export function hasRemoteSocketInterest(scope: string): boolean {
  if (collabState.subscribedSpaces.has(scope)) return true;
  for (const session of collabState.sessions.values()) {
    if (session.scope === scope) return true;
  }
  return false;
}

export function hasAnySocketInterest(): boolean {
  return (
    [...collabState.sessions.values()].some((s) => !isMountScope(s.scope))
    || [...collabState.subscribedSpaces].some((s) => !isMountScope(s))
    || collabState.authRequestListeners.size > 0
    || collabState.joinRequestListeners.size > 0
    || collabState.joinResolvedListeners.size > 0
    || collabState.importUpdateListeners.size > 0
    || collabState.spacesChangeListeners.size > 0
    || collabState.chatEventListeners.size > 0
  );
}

export function snapshotFromSession(session: PageSession): DocumentSnapshot {
  return {
    scope: session.scope,
    pageId: session.pageId,
    epoch: session.epoch,
    generation: session.epoch,
    seq: session.ackSeq,
    prunedBefore: session.prunedBefore,
    revision: session.revision,
    canEdit: session.canEdit,
    records: recordsFromPageState(session.confirmed),
  };
}

export function deleteSession(key: string): void {
  const existing = collabState.sessions.get(key);
  collabState.sessions.delete(key);
  if (existing && collabState.sessionsByPage.get(existing.pageId) === existing) {
    collabState.sessionsByPage.delete(existing.pageId);
    for (const other of collabState.sessions.values()) {
      if (other.pageId === existing.pageId) {
        collabState.sessionsByPage.set(other.pageId, other);
        break;
      }
    }
  }
  collabState.collabVersion += 1;
}

function evictIdleSessions(keepKey: string): void {
  if (collabState.sessions.size <= MAX_SESSIONS) return;
  const candidates = [...collabState.sessions.entries()]
    .filter(([key, session]) => key !== keepKey && session.pending.length === 0)
    .sort(([, a], [, b]) => a.lastUsedAt - b.lastUsedAt);
  while (collabState.sessions.size > MAX_SESSIONS && candidates.length) {
    const [key, victim] = candidates.shift()!;
    // Seed confirmed state into LiveCollection before evicting so closing never flashes stale data.
    collabState.consumeSnapshot(snapshotFromSession(victim));
    wsSend({ type: "unsubscribe", scope: victim.scope, pageId: victim.pageId }, victim.scope);
    deleteSession(key);
  }
}

export function setSession(key: string, session: PageSession): void {
  collabState.sessions.set(key, session);
  collabState.sessionsByPage.set(session.pageId, session);
  session.lastUsedAt = Date.now();
  collabState.collabVersion += 1;
  evictIdleSessions(key);
}

/** Monotonic version incremented synchronously on any collaboration state change. */
export function collaborationVersion(): number {
  return collabState.collabVersion;
}

export function notify(scope: string, pageId?: string): void {
  collabState.collabVersion += 1;
  collabState.changedScopes.add(scope);
  for (const listener of [...collabState.versionListeners]) listener();
  if (pageId) {
    for (const listener of [...(collabState.pageListeners.get(pageId) ?? [])]) listener();
  } else {
    for (const session of collabState.sessions.values()) {
      if (session.scope !== scope) continue;
      for (const listener of [...(collabState.pageListeners.get(session.pageId) ?? [])]) listener();
    }
  }
  if (collabState.notifying) return;
  collabState.notifying = true;
  queueMicrotask(() => {
    collabState.notifying = false;
    const changed = [...collabState.changedScopes];
    collabState.changedScopes.clear();
    for (const item of changed) {
      for (const listener of [...(collabState.scopeListeners.get(item) ?? [])]) listener();
    }
  });
}

export function subscribeCollaboration(listener: () => void, pageId?: string): () => void {
  if (!pageId) {
    collabState.versionListeners.add(listener);
    return () => { collabState.versionListeners.delete(listener); };
  }
  let group = collabState.pageListeners.get(pageId);
  if (!group) collabState.pageListeners.set(pageId, group = new Set());
  group.add(listener);
  return () => {
    group.delete(listener);
    if (!group.size) collabState.pageListeners.delete(pageId);
  };
}

export function sessionFor(scope: string, pageId: string): PageSession | undefined {
  return collabState.sessions.get(documentKey({ scope, pageId }));
}

export function sessionForPage(pageId: string): PageSession | undefined {
  return collabState.sessionsByPage.get(pageId);
}

export function newSession(snapshot: DocumentSnapshot): PageSession {
  const confirmed = pageStateFromRecords(snapshot.pageId, snapshot.records.page, snapshot.records.blocks);
  const epoch = snapshot.epoch || snapshot.generation;
  return {
    scope: snapshot.scope,
    pageId: snapshot.pageId,
    epoch,
    ackSeq: snapshot.seq ?? 0,
    prunedBefore: snapshot.prunedBefore ?? 0,
    canEdit: snapshot.canEdit,
    revision: snapshot.revision,
    serial: ++collabState.sessionSerial,
    confirmed,
    pending: [],
    optimistic: clonePageState(confirmed),
    recentCommitted: [],
    externalFieldTick: new Map(),
    pendingCaretOps: new Map(),
    sessionTick: 0,
    undoStack: [],
    redoStack: [],
    foldStop: false,
    localVersion: 1,
    basisCache: null,
    appliedRequestIds: new Set(),
    syncTail: null,
    lastUsedAt: Date.now(),
  };
}

export function collaborationAccount(): string {
  return collabState.accountId;
}

export function installRecordReader(reader: RecordReader): void {
  collabState.readRecords = reader;
}

export function installPendingWriteChecker(checker: PendingRawWriteChecker): void {
  collabState.pendingRawWriteChecker = checker;
}

export function hasPendingRawPageWrites(pageId: string): boolean {
  const session = collabState.sessionsByPage.get(pageId);
  return session ? collabState.pendingRawWriteChecker(session.scope, pageId) : false;
}

export function installUndoSubmitter(submitter: UndoSubmitter): void {
  collabState.submitUndo = submitter;
}

export function installSnapshotConsumer(consumer: SnapshotConsumer): void {
  collabState.consumeSnapshot = consumer;
}

export function installRecordRefresh(refresh: ScopeRecordRefresher): void {
  collabState.refreshScopeRecords = refresh;
}
