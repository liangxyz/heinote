import { ApiError } from "../platform/http";
import { requestForScope, wireScopeOf } from "../platform/remote-mounts";
import { blockRecordId, parseBlockRecordId } from "../platform/record-ids";
import { applyPageOp, clonePageState, pageStateFromRecords } from "./ot/page";
import {
  documentKey,
  type CommitEvent,
  type DocumentAddress,
  type DocumentSnapshot,
  type ExpectedPage,
  type JsonRecord,
  type OpsSinceResponse,
  type OrphanedText,
  type PageOp,
} from "./protocol";
import {
  collabState,
  deleteSession,
  isOffline,
  newSession,
  normalizeIncomingSnapshot,
  notify,
  sessionFor,
  sessionForPage,
  setSession,
  snapshotFromSession,
  subscribePageOnSocket,
  wsSend,
  type PageSession,
} from "./client-state";
import {
  bumpDivergedFields,
  bumpFieldTick,
  computeOptimisticRevision,
  dispatchRemoteCaretShift,
  publishOrphans,
  queueCaretSteps,
  rebaseFallbackFields,
  rebuildOptimistic,
  recordRecentCommit,
  rememberRequestId,
  touchedFieldsOfOp,
  transformHistoryStack,
  transformPendingEntries,
} from "./client-session-ops";

type CommitPayload = {
  epoch: string;
  seq: number;
  revision?: string;
  requestId?: string;
  ops: PageOp[];
  orphaned?: OrphanedText[];
};

function applyOwnCommitAck(session: PageSession, commit: CommitPayload): void {
  const oldOptimistic = session.optimistic;
  const confirmedAfter = clonePageState(session.confirmed);
  for (const op of commit.ops) applyPageOp(confirmedAfter, op, "replay");
  session.confirmed = confirmedAfter;
  session.ackSeq = commit.seq;
  if (commit.revision) session.revision = commit.revision;
  recordRecentCommit(session, commit.seq, commit.ops);

  for (const entry of session.pending) {
    if (entry.requestId === commit.requestId) entry.settled = true;
  }
  session.pending = session.pending.filter((entry) => entry.requestId !== commit.requestId);
  const nextOptimistic = rebuildOptimistic(session);
  const diverged = bumpDivergedFields(session, oldOptimistic, nextOptimistic);
  session.optimistic = nextOptimistic;
  session.localVersion += 1;
  collabState.consumeSnapshot(snapshotFromSession(session));
  if (commit.orphaned?.length) publishOrphans(session.scope, session.pageId, session.epoch, commit.orphaned);
  if (diverged) notify(session.scope, session.pageId);
  else {
    // Even when optimistic text/structure is identical, refresh presence projection listeners cleanly.
    collabState.collabVersion += 1;
  }
}

function applyRemoteCommit(session: PageSession, commit: CommitPayload): void {
  const oldOptimistic = session.optimistic;
  const confirmedAfter = clonePageState(session.confirmed);
  for (const op of commit.ops) applyPageOp(confirmedAfter, op, "replay");

  const remoteForSelection = transformPendingEntries(session.pending, commit.ops);
  session.confirmed = confirmedAfter;
  session.ackSeq = commit.seq;
  if (commit.revision) session.revision = commit.revision;
  recordRecentCommit(session, commit.seq, commit.ops);

  session.optimistic = rebuildOptimistic(session);
  session.localVersion += 1;
  collabState.consumeSnapshot(snapshotFromSession(session));

  // Keep personal selective undo/redo aligned across remote edits.
  transformHistoryStack(session.undoStack, remoteForSelection);
  transformHistoryStack(session.redoStack, remoteForSelection);

  for (const op of remoteForSelection) {
    if (op.type === "text") {
      queueCaretSteps(session, op.field, op.ops);
      bumpFieldTick(session, op.field);
    } else {
      for (const fieldKey of touchedFieldsOfOp(session.pageId, op)) {
        bumpFieldTick(session, fieldKey);
      }
    }
  }
  // Ensure any field whose value changed due to structural side effects also bumps.
  bumpDivergedFields(session, oldOptimistic, session.optimistic);
  dispatchRemoteCaretShift(session, remoteForSelection);
  notify(session.scope, session.pageId);
}

/**
 * Unified idempotent commit ingestion used by BOTH WebSocket `commit` frames
 * AND HTTP `/api/records/batch` `pageResults` ACKs (whichever arrives first).
 * Returns `"gap"` when `seq > ackSeq + 1` and caller should run `syncPageGap`.
 */
export function ingestCommittedSeq(
  session: PageSession,
  commit: CommitPayload,
): "applied" | "duplicate" | "gap" | "epoch_mismatch" {
  if (commit.epoch !== session.epoch) return "epoch_mismatch";
  const alreadyApplied = Boolean(commit.requestId && session.appliedRequestIds.has(commit.requestId))
    || commit.seq <= session.ackSeq;
  if (alreadyApplied) {
    if (commit.orphaned?.length) publishOrphans(session.scope, session.pageId, session.epoch, commit.orphaned);
    // Even if a snapshot or WS frame already advanced `ackSeq` past `commit.seq` (e.g. offline journal
    // replay racing with initial snapshot), evict the committed `requestId` from `session.pending` so
    // its optimistic ops are never double-applied on top of `confirmed`.
    if (commit.requestId) {
      rememberRequestId(session, commit.requestId);
      const beforePending = session.pending.length;
      session.pending = session.pending.filter((entry) => entry.requestId !== commit.requestId);
      if (session.pending.length !== beforePending) {
        const oldOptimistic = session.optimistic;
        const nextOptimistic = rebuildOptimistic(session);
        bumpDivergedFields(session, oldOptimistic, nextOptimistic);
        session.optimistic = nextOptimistic;
        session.localVersion += 1;
        notify(session.scope, session.pageId);
      }
    }
    return "duplicate";
  }
  if (commit.seq > session.ackSeq + 1) {
    if (commit.orphaned?.length) publishOrphans(session.scope, session.pageId, session.epoch, commit.orphaned);
    return "gap";
  }

  // Exact next sequential commit: `commit.seq === session.ackSeq + 1`.
  const isOwnAck = Boolean(
    commit.requestId && session.pending.some((entry) => entry.requestId === commit.requestId),
  );
  if (commit.requestId) rememberRequestId(session, commit.requestId);

  if (isOwnAck) applyOwnCommitAck(session, commit);
  else applyRemoteCommit(session, commit);
  return "applied";
}

function rebasePendingEntriesOnSnapshot(session: PageSession, orphaned: OrphanedText[]): void {
  const sim = clonePageState(session.confirmed);
  for (const entry of session.pending) {
    const hasNonText = entry.ops.some((op) => op.type !== "text");
    if (!hasNonText && Object.keys(entry.fallbackFields).length > 0) {
      const rebased = rebaseFallbackFields(sim, entry.fallbackFields, orphaned);
      entry.ops = rebased.ops;
      entry.fallbackFields = rebased.fallbackFields;
    } else {
      for (const op of entry.ops) {
        const res = applyPageOp(sim, op, "materialize");
        if (res.orphaned.length) orphaned.push(...res.orphaned);
      }
    }
  }
  session.pending = session.pending.filter((entry) => entry.ops.length > 0);
}

/**
 * Re-apply a server snapshot onto an existing (or new) PageSession.
 * Handles same-epoch catch-up and cross-epoch reset (3-way merging pending text
 * fields via `fallbackFields` and preserving deleted-block text as recovery drafts).
 */
export function receiveSnapshot(snapshot: DocumentSnapshot, isReset = false): void {
  const key = documentKey(snapshot);
  const current = collabState.sessions.get(key);
  const nextEpoch = snapshot.epoch || snapshot.generation;

  if (!current) {
    const created = newSession(snapshot);
    setSession(key, created);
    collabState.consumeSnapshot(snapshot);
    notify(snapshot.scope, snapshot.pageId);
    return;
  }

  current.canEdit = snapshot.canEdit;
  current.prunedBefore = snapshot.prunedBefore ?? current.prunedBefore;

  if (current.epoch === nextEpoch) {
    if ((snapshot.seq ?? 0) < current.ackSeq) {
      // Stale snapshot (older than what we already applied over WS): keep newer state, only adopt canEdit.
      notify(snapshot.scope, snapshot.pageId);
      return;
    }
    if ((snapshot.seq ?? 0) === current.ackSeq) {
      // Already at this exact seq; ensure permission/revision updated without disturbing pending ops.
      current.revision = snapshot.revision;
      collabState.consumeSnapshot(snapshot);
      if (isReset) current.foldStop = true;
      notify(snapshot.scope, snapshot.pageId);
      return;
    }
    // Snapshot is ahead of our ackSeq in the same epoch: replace confirmed and rebase pending ops via 3-way fallback where needed.
    const oldOptimistic = current.optimistic;
    const nextConfirmed = pageStateFromRecords(snapshot.pageId, snapshot.records.page, snapshot.records.blocks);
    current.confirmed = nextConfirmed;
    current.ackSeq = snapshot.seq ?? 0;
    current.revision = snapshot.revision;
    current.recentCommitted = [];

    const orphaned: OrphanedText[] = [];
    rebasePendingEntriesOnSnapshot(current, orphaned);
    current.optimistic = rebuildOptimistic(current);
    current.localVersion += 1;
    current.sessionTick += 1;
    bumpDivergedFields(current, oldOptimistic, current.optimistic);
    if (orphaned.length) publishOrphans(current.scope, current.pageId, current.epoch, orphaned);
    if (isReset) current.foldStop = true;
    collabState.consumeSnapshot(snapshot);
    notify(snapshot.scope, snapshot.pageId);
    return;
  }

  // Epoch changed (version restore, raw batch reset, etc.): rebuild session and migrate pending text intents.
  const next = newSession(snapshot);
  const orphaned: OrphanedText[] = [];
  next.pending = current.pending.map((entry) => ({
    ...entry,
    ops: entry.ops.map((op) => structuredClone(op)),
    fallbackFields: structuredClone(entry.fallbackFields),
  }));
  rebasePendingEntriesOnSnapshot(next, orphaned);
  next.optimistic = rebuildOptimistic(next);
  next.localVersion += 1;
  next.sessionTick += 1;
  bumpDivergedFields(next, current.optimistic, next.optimistic);
  setSession(key, next);
  if (orphaned.length) publishOrphans(snapshot.scope, snapshot.pageId, nextEpoch, orphaned);
  collabState.consumeSnapshot(snapshot);
  notify(snapshot.scope, snapshot.pageId);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("notes:collaboration-reset", { detail: { scope: snapshot.scope, pageId: snapshot.pageId } }));
  }
}

/**
 * Fill any sequence gap (`seq > ackSeq + 1` or post-reconnect catchup) via
 * `GET /api/collaboration/:scope/:pageId/ops`, falling back to full snapshot on reset/pruned.
 */
export function syncPageGap(scope: string, pageId: string): Promise<void> {
  const key = documentKey({ scope, pageId });
  const session = collabState.sessions.get(key);
  if (!session) return openCollaborativePage(scope, pageId);
  if (session.syncTail) return session.syncTail;
  const runEpoch = collabState.lifecycle;
  const pageEpoch = collabState.pageLifecycles.get(key);

  const task = (async () => {
    const current = collabState.sessions.get(key);
    if (!current || runEpoch !== collabState.lifecycle || pageEpoch !== collabState.pageLifecycles.get(key)) return;
    try {
      const url = `/api/collaboration/${encodeURIComponent(wireScopeOf(scope))}/${encodeURIComponent(pageId)}/ops?after=${current.ackSeq}&epoch=${encodeURIComponent(current.epoch)}`;
      const res = await requestForScope<OpsSinceResponse>(scope, url);
      if (runEpoch !== collabState.lifecycle || pageEpoch !== collabState.pageLifecycles.get(key)) return;
      const live = collabState.sessions.get(key);
      if (!live) return;
      if (res.reset || res.epoch !== live.epoch) {
        await refreshCollaborativePage(scope, pageId);
        return;
      }
      live.prunedBefore = res.prunedBefore;
      for (const item of res.ops) {
        const outcome = ingestCommittedSeq(live, {
          epoch: item.epoch,
          seq: item.seq,
          requestId: item.requestId,
          ops: item.ops,
        });
        if (outcome === "epoch_mismatch" || outcome === "gap") {
          await refreshCollaborativePage(scope, pageId);
          return;
        }
      }
    } catch (error) {
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        const live = collabState.sessions.get(key);
        if (live) live.canEdit = false;
        return;
      }
      await refreshCollaborativePage(scope, pageId).catch(() => undefined);
    }
  })().finally(() => {
    const live = collabState.sessions.get(key);
    if (live && live.syncTail === task) live.syncTail = null;
  });

  session.syncTail = task;
  return task;
}

export function receiveCommit(item: CommitEvent, requestId?: string): void {
  const key = documentKey(item);
  const current = collabState.sessions.get(key);
  if (!current) {
    void openCollaborativePage(item.scope, item.pageId).catch(() => undefined);
    return;
  }
  if (item.type === "reset") {
    void refreshCollaborativePage(item.scope, item.pageId).catch(() => undefined);
    collabState.refreshScopeRecords(item.scope);
    return;
  }
  const outcome = ingestCommittedSeq(current, {
    epoch: item.epoch || item.generation,
    seq: item.seq,
    revision: item.revision,
    requestId,
    ops: item.ops ?? [],
  });
  if (outcome === "gap") {
    void syncPageGap(item.scope, item.pageId);
  } else if (outcome === "epoch_mismatch") {
    void refreshCollaborativePage(item.scope, item.pageId).catch(() => undefined);
  }
}

export async function openCollaborativePage(scope: string, pageId: string): Promise<void> {
  const key = documentKey({ scope, pageId });
  const existing = collabState.sessions.get(key);
  if (existing) {
    existing.lastUsedAt = Date.now();
    return;
  }
  let pending = collabState.opening.get(key);
  if (!pending) {
    const runEpoch = collabState.lifecycle;
    const pageEpoch = collabState.pageLifecycles.get(key);
    pending = requestForScope<DocumentSnapshot>(scope, `/api/collaboration/${encodeURIComponent(wireScopeOf(scope))}/${encodeURIComponent(pageId)}`)
      .then((rawSnapshot) => {
        if (runEpoch !== collabState.lifecycle || pageEpoch !== collabState.pageLifecycles.get(key)) return;
        const snapshot = normalizeIncomingSnapshot(scope, rawSnapshot);
        if (!collabState.sessions.has(key)) {
          // Do not open a brand-new session from a server snapshot that lags uncommitted local pre-session writes.
          if (collabState.pendingRawWriteChecker(scope, pageId)) return;
          receiveSnapshot(snapshot);
        }
        subscribePageOnSocket(snapshot);
        collabState.connectScopeHook(scope);
      })
      .finally(() => {
        if (collabState.opening.get(key) === pending) collabState.opening.delete(key);
      });
    collabState.opening.set(key, pending);
  }
  return pending;
}

export async function refreshCollaborativePage(scope: string, pageId: string): Promise<void> {
  const runEpoch = collabState.lifecycle;
  const key = documentKey({ scope, pageId });
  const pageEpoch = collabState.pageLifecycles.get(key);
  try {
    const rawSnapshot = await requestForScope<DocumentSnapshot>(scope, `/api/collaboration/${encodeURIComponent(wireScopeOf(scope))}/${encodeURIComponent(pageId)}`);
    if (runEpoch === collabState.lifecycle && pageEpoch === collabState.pageLifecycles.get(key)) receiveSnapshot(normalizeIncomingSnapshot(scope, rawSnapshot));
  } catch (error) {
    if (runEpoch !== collabState.lifecycle || pageEpoch !== collabState.pageLifecycles.get(key)) return;
    const session = sessionFor(scope, pageId);
    if (session && error instanceof ApiError && [401, 403, 404].includes(error.status)) {
      session.canEdit = false;
      notify(scope, pageId);
    }
    throw error;
  }
}

export function closeCollaborativePage(scope: string, pageId: string, options: { consume?: boolean } = {}): void {
  const key = documentKey({ scope, pageId });
  const session = collabState.sessions.get(key);
  if (!session) return;
  if (options.consume !== false) collabState.consumeSnapshot(snapshotFromSession(session));
  wsSend({ type: "unsubscribe", scope, pageId }, scope);
  deleteSession(key);
  notify(scope, pageId);
}

export async function openWhenDocument(scope: string, pageId: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let delay = 150;
  while (Date.now() < deadline) {
    if (sessionFor(scope, pageId)) return;
    if (collabState.pendingRawWriteChecker(scope, pageId)) {
      if (isOffline()) return;
      await new Promise((resolve) => setTimeout(resolve, 60));
      continue;
    }
    const error = await openCollaborativePage(scope, pageId).then(() => undefined, (reason: unknown) => reason);
    if (sessionFor(scope, pageId)) return;
    if (error instanceof ApiError && error.status === 404 && !collabState.readRecords(scope, "pages").some((row) => row.id === pageId)) return;
    if (isOffline()) return;
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(500, delay * 1.5);
  }
}

export async function awaitCollaborativeBasis(scope: string, pageId: string): Promise<void> {
  if (sessionFor(scope, pageId)) return;
  if (isOffline()) return;
  const deadline = Date.now() + 3000;
  let delay = 100;
  while (Date.now() < deadline) {
    const error = await openCollaborativePage(scope, pageId).then(() => undefined, (reason: unknown) => reason);
    if (sessionFor(scope, pageId)) return;
    if (error instanceof ApiError && error.status === 404 && !collabState.readRecords(scope, "pages").some((row) => row.id === pageId)) return;
    if (isOffline()) return;
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(delay * 2, 800);
  }
}

export function hasActiveSession(scope: string, pageId: string): boolean {
  return Boolean(sessionFor(scope, pageId));
}

export function hasEditableSession(scope: string, pageId: string): boolean {
  return Boolean(sessionFor(scope, pageId)?.canEdit);
}

export function activeSessionPageIds(scope: string): string[] {
  const ids: string[] = [];
  for (const session of collabState.sessions.values()) {
    if (session.scope === scope) ids.push(session.pageId);
  }
  return ids;
}

/**
 * Unified projection sovereignty (H1): for every page with an active PageSession
 * in `scope`, `LiveCollection` reads its page/block records directly from
 * `session.optimistic` so stale background polls can never overwrite live edits.
 */
export function activeSessionRecords(
  scope: string,
  collection: "pages" | "blocks",
): { pageIds: Set<string>; records: Map<string, JsonRecord> } | null {
  const pageIds = new Set<string>();
  const records = new Map<string, JsonRecord>();
  for (const session of collabState.sessions.values()) {
    if (session.scope !== scope) continue;
    pageIds.add(session.pageId);
    if (collection === "pages") {
      records.set(session.pageId, session.optimistic.page);
    } else {
      for (const [blockId, value] of session.optimistic.blocks) {
        records.set(blockRecordId(session.pageId, blockId), value);
      }
    }
  }
  return pageIds.size ? { pageIds, records } : null;
}

/**
 * Reflect an accepted raw HTTP record write (`put`/`patch`/`delete`) directly
 * into any active `PageSession`'s confirmed state so `LiveCollection.values()`
 * never snaps backwards to pre-write fields while waiting for the async WS
 * `reset` snapshot.
 */
export function applyAcceptedRawRecord(
  scope: string,
  collection: string,
  id: string,
  value: JsonRecord | null,
  patchKeys?: readonly string[],
): void {
  if (collection !== "pages" && collection !== "blocks") return;
  const pageId = collection === "pages" ? id : parseBlockRecordId(id)?.pageId;
  if (!pageId) return;
  const session = sessionFor(scope, pageId);
  if (!session) return;

  if (collection === "pages") {
    if (!value) {
      deleteSession(documentKey({ scope, pageId }));
      return;
    }
    const nextPage = structuredClone(value);
    if (patchKeys && !patchKeys.includes("title_content") && session.pending.length > 0 && "title_content" in session.confirmed.page) {
      nextPage.title_content = structuredClone(session.confirmed.page.title_content);
    }
    session.confirmed = { ...session.confirmed, page: nextPage };
  } else {
    const blockId = parseBlockRecordId(id)?.blockId;
    if (!blockId) return;
    const nextBlocks = new Map(session.confirmed.blocks);
    if (!value) {
      nextBlocks.delete(blockId);
    } else {
      const nextBlock = structuredClone(value);
      const prevBlock = session.confirmed.blocks.get(blockId);
      if (patchKeys && session.pending.length > 0 && prevBlock) {
        if (!patchKeys.includes("content") && "content" in prevBlock) {
          nextBlock.content = structuredClone(prevBlock.content);
        }
        if (!patchKeys.includes("table") && "table" in prevBlock) {
          nextBlock.table = structuredClone(prevBlock.table);
        }
      }
      nextBlocks.set(blockId, nextBlock);
    }
    session.confirmed = { ...session.confirmed, blocks: nextBlocks };
  }

  session.optimistic = rebuildOptimistic(session);
  session.localVersion += 1;
  collabState.collabVersion += 1;
}

export function pageBasis(scope: string, pageId: string): ExpectedPage | null {
  const session = sessionFor(scope, pageId);
  if (!session) return null;
  return {
    scope,
    pageId,
    generation: session.epoch,
    revision: computeOptimisticRevision(session),
  };
}

export async function resetRefusedPage(address: DocumentAddress): Promise<void> {
  const key = documentKey(address);
  collabState.pageLifecycles.set(key, (collabState.pageLifecycles.get(key) ?? 0) + 1);
  if (collabState.sessions.has(key)) deleteSession(key);
  await openCollaborativePage(address.scope, address.pageId).catch(() => undefined);
}

export function connectedPage(pageId: string): boolean {
  return Boolean(sessionForPage(pageId));
}

export function collaborativePageOpening(scope: string, pageId: string): boolean {
  return Boolean(sessionFor(scope, pageId)) || collabState.opening.has(documentKey({ scope, pageId }));
}
