import { requestForScope, wireScopeOf } from "../platform/remote-mounts";
import { parseBlockRecordId } from "../platform/record-ids";
import type { RichText } from "../platform/schema";
import { observedText, preserveTextDraft, setObservedShown } from "./binding";
import { applyPageOp, clonePageState, invertPageOp, readField } from "./ot/page";
import {
  composeTextOps,
  deepEqual,
  diffRichText,
  isNoopTextOps,
  normalizeRichText,
  richTextPlain,
  transformTextPair,
} from "./ot/text";
import {
  documentKey,
  fieldAddress,
  fieldsInPage,
  valueAt,
  type DocumentSnapshot,
  type JsonRecord,
  type OpsSinceResponse,
  type OrphanedText,
  type PageOp,
  type PageOpCommitResult,
  type PageOpSubmission,
  type TextStep,
} from "./protocol";
import {
  collabState,
  normalizeIncomingSnapshot,
  notify,
  sessionFor,
  type LocalPageChange,
  type PageSession,
  type PendingOpEntry,
  type SemanticLocalOpInput,
} from "./client-state";
import {
  bumpDivergedFields,
  bumpFieldTick,
  publishOrphans,
  queueCaretSteps,
  rebaseFallbackFields,
  rebuildOptimistic,
  registeredField,
  rememberRequestId,
  touchedFieldsOfOp,
  transformPendingEntries,
} from "./client-session-ops";
import { ingestCommittedSeq, receiveSnapshot, refreshCollaborativePage, syncPageGap } from "./client-sync";
import { pushHistoryEntry } from "./client-history";

export function recordTextManaged(
  scope: string,
  collection: string,
  id: string,
  before: JsonRecord | undefined,
  after: JsonRecord | undefined,
): boolean {
  if (collection !== "pages" && collection !== "blocks") return true;
  if (!before || !after) return false;
  const pageId = collection === "pages" ? id : parseBlockRecordId(id)?.pageId;
  const session = pageId ? sessionFor(scope, pageId) : undefined;
  if (!session?.canEdit || !pageId) return false;
  const fields = collection === "pages" ? fieldsInPage(pageId, after, []) : fieldsInPage(pageId, {}, [{ id, value: after }]);
  return Object.keys(fields).every((key) => {
    const address = fieldAddress(key);
    if (address?.collection !== collection || address.id !== id) return true;
    const old = valueAt(before, address.path);
    const next = valueAt(after, address.path);
    const changed = !deepEqual(Array.isArray(old) ? old : [], Array.isArray(next) ? next : []);
    return !changed || readField(session.optimistic, key) !== null;
  });
}

function applyObservedTextTarget(
  session: PageSession,
  observed: ReturnType<typeof observedText>,
  fieldKey: string,
  desired: RichText,
  options: { oldVal?: RichText; external?: boolean },
): {
  applied: PageOp;
  fallback: { base: RichText; next: RichText };
  inverse: PageOp[];
  kind: "typing" | "format";
} | null {
  const live = readField(session.optimistic, fieldKey);
  if (live === null) return null;

  const sameObserved = observed?.field.pageId === session.pageId && observed.field.key === fieldKey;
  if (sameObserved && observed.field.epoch !== session.epoch) {
    preserveTextDraft(observed, desired, "页面结构或版本已变化。输入中的文字已保留为草稿。");
    throw new Error("The rendered text belongs to an earlier document generation");
  }

  let steps: TextStep[];
  let unseenSteps: TextStep[] | null = null;
  if (sameObserved && !deepEqual(observed.shown, live)) {
    // DOM showed an earlier state (e.g. remote edit arrived during IME composition).
    // Diff DOM change against `observed.shown`, then OT-transform across unseen remote edits!
    const domDiff = diffRichText(observed.shown, desired);
    if (isNoopTextOps(domDiff)) return null;
    unseenSteps = diffRichText(observed.shown, live);
    [, steps] = transformTextPair(unseenSteps, domDiff);
  } else {
    const unchanged = options.oldVal !== undefined
      ? deepEqual(live, desired) && deepEqual(options.oldVal, desired)
      : deepEqual(live, desired);
    if (unchanged) return null;
    steps = diffRichText(live, desired);
  }
  if (isNoopTextOps(steps)) return null;

  const beforeState = clonePageState(session.optimistic);
  const res = applyPageOp(session.optimistic, { type: "text", field: fieldKey, ops: steps }, "materialize");
  if (!res.applied) return null;
  const afterField = readField(session.optimistic, fieldKey) ?? live;

  if (sameObserved) {
    const updatedField = registeredField(session, fieldKey);
    if (updatedField) setObservedShown(updatedField, afterField);
  }
  if (unseenSteps && !isNoopTextOps(unseenSteps)) {
    queueCaretSteps(session, fieldKey, unseenSteps);
    bumpFieldTick(session, fieldKey);
  } else if (options.external) {
    queueCaretSteps(session, fieldKey, steps);
    bumpFieldTick(session, fieldKey);
  }

  return {
    applied: res.applied,
    fallback: { base: live, next: afterField },
    inverse: invertPageOp(beforeState, res.applied),
    kind: richTextPlain(live) !== richTextPlain(afterField) ? "typing" : "format",
  };
}

/**
 * Record rich-text edits originating from a record patch (title, paragraph, table cell)
 * directly as OT `text` `PageOp`s on the active `PageSession`.
 */
export function recordLocalTextEdit(
  scope: string,
  collection: string,
  id: string,
  before: JsonRecord,
  after: JsonRecord,
  options: { fold?: boolean; record?: boolean } = {},
): LocalPageChange | null {
  const pageId = collection === "pages" ? id : collection === "blocks" ? parseBlockRecordId(id)?.pageId : undefined;
  const session = pageId ? sessionFor(scope, pageId) : undefined;
  if (!session || !session.canEdit || (collection !== "pages" && collection !== "blocks")) return null;
  session.lastUsedAt = Date.now();

  const observed = observedText();
  const fieldMap = collection === "pages"
    ? fieldsInPage(pageId!, after, [])
    : fieldsInPage(pageId!, {}, [{ id, value: after }]);

  const ops: PageOp[] = [];
  const fallbackFields: Record<string, { base: RichText; next: RichText }> = {};
  const inverseOps: PageOp[] = [];
  let singleKind: "typing" | "format" = "typing";

  for (const key of Object.keys(fieldMap)) {
    const address = fieldAddress(key);
    if (!address || address.collection !== collection || address.id !== id) continue;
    const desired = normalizeRichText(Array.isArray(valueAt(after, address.path)) ? (valueAt(after, address.path) as RichText) : []);
    const oldVal = normalizeRichText(Array.isArray(valueAt(before, address.path)) ? (valueAt(before, address.path) as RichText) : []);
    const result = applyObservedTextTarget(session, observed, key, desired, { oldVal });
    if (!result) continue;
    ops.push(result.applied);
    fallbackFields[key] = result.fallback;
    inverseOps.unshift(...result.inverse);
    singleKind = result.kind;
  }

  if (!ops.length) return null;
  session.localVersion += 1;

  const entry: PendingOpEntry = {
    token: Symbol("page-op"),
    ops: ops.map((op) => structuredClone(op)),
    fallbackFields: structuredClone(fallbackFields),
    settled: false,
  };
  session.pending.push(entry);

  pushHistoryEntry(session, inverseOps, {
    fold: options.fold ?? true,
    foldField: ops.length === 1 && ops[0].type === "text" ? ops[0].field : undefined,
    foldKind: singleKind,
    record: options.record,
  });

  collabState.collabVersion += 1;
  return {
    token: entry.token,
    scope,
    pageId: session.pageId,
    epoch: session.epoch,
    baseSeq: session.ackSeq,
    ops,
    fallbackFields,
    hasStructural: false,
  };
}

/**
 * Record semantic page operations (split, merge, move, create, delete, block/page fields, text)
 * directly on the active `PageSession` with immediate optimistic application & selective undo.
 */
export function recordLocalSemanticOps(
  scope: string,
  pageId: string,
  inputs: readonly SemanticLocalOpInput[],
  options: { fold?: boolean; record?: boolean; external?: boolean } = {},
): LocalPageChange | null {
  const session = sessionFor(scope, pageId);
  if (!session || !session.canEdit || !inputs.length) return null;
  session.lastUsedAt = Date.now();

  const observed = observedText();
  const appliedOps: PageOp[] = [];
  const inverseOps: PageOp[] = [];
  const fallbackFields: Record<string, { base: RichText; next: RichText }> = {};
  let singleKind: "typing" | "format" = "typing";

  for (const item of inputs) {
    if (item.textTarget) {
      const { field, content } = item.textTarget;
      const result = applyObservedTextTarget(session, observed, field, normalizeRichText(content), { external: options.external });
      if (!result) continue;
      appliedOps.push(result.applied);
      fallbackFields[field] = result.fallback;
      inverseOps.unshift(...result.inverse);
      singleKind = result.kind;
      continue;
    }

    if (item.op) {
      const beforeState = clonePageState(session.optimistic);
      const res = applyPageOp(session.optimistic, item.op, "materialize");
      const appliedOp = res.applied;
      if (!appliedOp) continue;
      appliedOps.push(appliedOp);
      inverseOps.unshift(...invertPageOp(beforeState, appliedOp));

      if (appliedOp.type === "text") {
        const afterField = readField(session.optimistic, appliedOp.field);
        const beforeField = readField(beforeState, appliedOp.field);
        if (beforeField !== null && afterField !== null) {
          fallbackFields[appliedOp.field] = { base: beforeField, next: afterField };
        }
        if (options.external) {
          queueCaretSteps(session, appliedOp.field, appliedOp.ops);
          bumpFieldTick(session, appliedOp.field);
        }
      } else {
        // Structural ops (split/merge/set_block_fields) modify block DOM content outside native typing.
        for (const fieldKey of touchedFieldsOfOp(pageId, appliedOp)) {
          bumpFieldTick(session, fieldKey);
        }
      }
    }
  }

  if (!appliedOps.length) return null;
  session.localVersion += 1;

  const hasStructural = appliedOps.some((op) => op.type !== "text");
  const entry: PendingOpEntry = {
    token: Symbol("page-op"),
    ops: appliedOps.map((op) => structuredClone(op)),
    fallbackFields: structuredClone(fallbackFields),
    external: options.external,
    settled: false,
  };
  session.pending.push(entry);

  pushHistoryEntry(session, inverseOps, {
    fold: Boolean(options.fold && !hasStructural),
    foldField: !hasStructural && appliedOps.length === 1 && appliedOps[0].type === "text" ? appliedOps[0].field : undefined,
    foldKind: singleKind,
    record: options.record,
  });

  notify(scope, pageId);
  return {
    token: entry.token,
    scope,
    pageId,
    epoch: session.epoch,
    baseSeq: session.ackSeq,
    ops: appliedOps,
    fallbackFields,
    external: options.external,
    hasStructural,
  };
}

/** Coalesce consecutive `text` ops on the same field to keep batches compact. */
export function coalescePageOps(ops: readonly PageOp[]): PageOp[] {
  const out: PageOp[] = [];
  for (const op of ops) {
    const prev = out.at(-1);
    if (prev && prev.type === "text" && op.type === "text" && prev.field === op.field) {
      try {
        const merged = composeTextOps(prev.ops, op.ops);
        if (isNoopTextOps(merged)) out.pop();
        else out[out.length - 1] = { type: "text", field: prev.field, ops: merged };
        continue;
      } catch {
        // Keep separate if composition fails for any reason.
      }
    }
    out.push(structuredClone(op));
  }
  return out;
}

/**
 * Snapshot the live transformed ops and current `(epoch, ackSeq)` for a batch's
 * pending changes right before transmission (after earlier batches on the same
 * scope have settled), so sequential dependent batches (e.g. typing in a newly
 * split block before the split ACKs) always transmit against the updated `ackSeq`.
 */
export function preparePendingSubmissions(changes: readonly LocalPageChange[]): PageOpSubmission[] | null {
  if (!changes.length) return [];
  const tokens = new Set(changes.map((c) => c.token));
  const grouped = new Map<string, {
    scope: string;
    pageId: string;
    epoch: string;
    baseSeq: number;
    ops: PageOp[];
    fallbackFields: Record<string, { base: RichText; next: RichText }>;
  }>();

  for (const change of changes) {
    const key = documentKey(change);
    const session = collabState.sessions.get(key);
    if (!session) return null;
    const entry = session.pending.find((item) => item.token === change.token);
    if (!entry) continue;
    let bucket = grouped.get(key);
    if (!bucket) {
      bucket = {
        scope: session.scope,
        pageId: session.pageId,
        epoch: session.epoch,
        baseSeq: session.ackSeq,
        ops: [],
        fallbackFields: {},
      };
      grouped.set(key, bucket);
    }
    bucket.ops.push(...entry.ops);
    for (const [fieldKey, intent] of Object.entries(entry.fallbackFields)) {
      const existing = bucket.fallbackFields[fieldKey];
      bucket.fallbackFields[fieldKey] = existing
        ? { base: existing.base, next: intent.next }
        : { base: intent.base, next: intent.next };
    }
  }

  // Keep order of tokens as they appear in each session's pending queue.
  const result: PageOpSubmission[] = [];
  for (const bucket of grouped.values()) {
    const ops = coalescePageOps(bucket.ops);
    if (!ops.length) continue;
    result.push({
      scope: bucket.scope,
      pageId: bucket.pageId,
      epoch: bucket.epoch,
      baseSeq: bucket.baseSeq,
      ops,
      ...(Object.keys(bucket.fallbackFields).length ? { fallbackFields: bucket.fallbackFields } : {}),
    });
  }
  void tokens;
  return result;
}

/** Tag pending entries belonging to an outgoing HTTP `/api/records/batch` request. */
export function bindPendingRequest(changes: readonly LocalPageChange[], requestId: string): void {
  const byToken = new Set(changes.map((c) => c.token));
  for (const session of collabState.sessions.values()) {
    for (const entry of session.pending) {
      if (byToken.has(entry.token)) entry.requestId = requestId;
    }
  }
}

/**
 * Consume the HTTP 200 `pageResults` from `/api/records/batch`.
 * Idempotent with WebSocket `commit` frames; awaits `syncPageGap` when a concurrent
 * remote commit arrived at an earlier seq than our HTTP response.
 */
export async function acknowledgePageBatch(
  requestId: string,
  pageResults: readonly PageOpCommitResult[],
): Promise<void> {
  const gapSyncs: Promise<void>[] = [];
  for (const res of pageResults) {
    const session = sessionFor(res.scope, res.pageId);
    if (!session) {
      if (res.orphaned?.length) publishOrphans(res.scope, res.pageId, res.epoch, res.orphaned);
      continue;
    }
    const outcome = ingestCommittedSeq(session, {
      epoch: res.epoch,
      seq: res.seq,
      revision: res.revision,
      requestId,
      ops: res.ops,
      orphaned: res.orphaned,
    });
    if (outcome === "gap") {
      gapSyncs.push(syncPageGap(res.scope, res.pageId));
    } else if (outcome === "epoch_mismatch") {
      gapSyncs.push(refreshCollaborativePage(res.scope, res.pageId).catch(() => undefined));
    }
  }
  if (gapSyncs.length) await Promise.all(gapSyncs);
}

/** Drop permanently refused pending entries (after their content has been saved as recovery drafts). */
export function failPageBatch(changes: readonly LocalPageChange[]): void {
  const tokens = new Set(changes.map((c) => c.token));
  for (const session of collabState.sessions.values()) {
    const beforeLen = session.pending.length;
    if (!beforeLen) continue;
    session.pending = session.pending.filter((entry) => !tokens.has(entry.token));
    if (session.pending.length !== beforeLen) {
      const oldOptimistic = session.optimistic;
      session.optimistic = rebuildOptimistic(session);
      session.localVersion += 1;
      bumpDivergedFields(session, oldOptimistic, session.optimistic);
      notify(session.scope, session.pageId);
    }
  }
}

/**
 * Fetch the latest server snapshot on a 409 (`epoch_conflict` / `seq_pruned` / `seq_conflict`)
 * and produce a rebased `PageOpSubmission`, or `null` if non-text structural ops cannot safely
 * cross an epoch reset (in which case the caller preserves the batch as a recovery draft).
 */
export async function rebasePendingPageBatch(
  submission: PageOpSubmission,
  changes: readonly LocalPageChange[],
): Promise<PageOpSubmission | null> {
  const rawSnapshot = await requestForScope<DocumentSnapshot>(
    submission.scope,
    `/api/collaboration/${encodeURIComponent(wireScopeOf(submission.scope))}/${encodeURIComponent(submission.pageId)}`,
  );
  receiveSnapshot(normalizeIncomingSnapshot(submission.scope, rawSnapshot));
  const session = sessionFor(submission.scope, submission.pageId);
  if (!session || !session.canEdit) return null;

  const sameEpoch = submission.epoch === session.epoch;
  const pruned = submission.baseSeq < session.prunedBefore;
  const hasNonText = submission.ops.some((op) => op.type !== "text");

  if (sameEpoch && !pruned) {
    // Re-collect the batch's transformed ops from session.pending (if tracked) or replay submission ops directly.
    const tokens = new Set(changes.map((c) => c.token));
    const tracked = session.pending.filter((entry) => tokens.has(entry.token));
    if (tracked.length) {
      const ops = tracked.flatMap((entry) => entry.ops);
      if (!ops.length) return null;
      const fallbackFields: Record<string, { base: RichText; next: RichText }> = {};
      for (const entry of tracked) Object.assign(fallbackFields, entry.fallbackFields);
      return {
        scope: submission.scope,
        pageId: submission.pageId,
        epoch: session.epoch,
        baseSeq: session.ackSeq,
        ops,
        ...(Object.keys(fallbackFields).length ? { fallbackFields } : {}),
      };
    }
    return {
      ...submission,
      epoch: session.epoch,
      baseSeq: session.ackSeq,
    };
  }

  // Epoch reset or pruned seq: pure text batches 3-way merge cleanly via `fallbackFields`.
  if (hasNonText) return null;
  const fallback = submission.fallbackFields;
  if (!fallback || !Object.keys(fallback).length) return null;

  const orphaned: OrphanedText[] = [];
  const sim = clonePageState(session.confirmed);
  const { ops: mergedOps, fallbackFields: nextFallback } = rebaseFallbackFields(sim, fallback, orphaned);

  if (orphaned.length) publishOrphans(submission.scope, submission.pageId, session.epoch, orphaned);
  if (!mergedOps.length) return { scope: submission.scope, pageId: submission.pageId, epoch: session.epoch, baseSeq: session.ackSeq, ops: [] };

  // Synchronize any tracked pending entries with the newly 3-way-merged ops.
  const tokens = new Set(changes.map((c) => c.token));
  let replaced = false;
  session.pending = session.pending.flatMap((entry) => {
    if (!tokens.has(entry.token)) return [entry];
    if (replaced) return [];
    replaced = true;
    return [{ ...entry, ops: mergedOps.map((op) => structuredClone(op)), fallbackFields: structuredClone(nextFallback) }];
  });
  session.optimistic = rebuildOptimistic(session);
  session.localVersion += 1;
  notify(session.scope, session.pageId);

  return {
    scope: submission.scope,
    pageId: submission.pageId,
    epoch: session.epoch,
    baseSeq: session.ackSeq,
    ops: mergedOps,
    fallbackFields: nextFallback,
  };
}

/**
 * Optimistically restore a journaled `PageOpSubmission` into an open `PageSession`
 * after reload (UC-37), returning a `LocalPageChange` token bound to `session.pending`.
 */
export function restoreJournalPageOps(submission: PageOpSubmission, requestId?: string): LocalPageChange | null {
  const session = sessionFor(submission.scope, submission.pageId);
  if (!session || !session.canEdit || session.epoch !== submission.epoch || submission.baseSeq < session.prunedBefore) {
    return null;
  }
  const entry: PendingOpEntry = {
    token: Symbol("restored-page-op"),
    ...(requestId ? { requestId } : {}),
    ops: submission.ops.map((op) => structuredClone(op)),
    fallbackFields: structuredClone(submission.fallbackFields ?? {}),
    external: true,
    settled: false,
  };
  session.pending.push(entry);
  const oldOptimistic = session.optimistic;
  session.optimistic = rebuildOptimistic(session);
  session.localVersion += 1;
  bumpDivergedFields(session, oldOptimistic, session.optimistic);
  notify(session.scope, session.pageId);
  return {
    token: entry.token,
    scope: submission.scope,
    pageId: submission.pageId,
    epoch: submission.epoch,
    baseSeq: submission.baseSeq,
    ops: submission.ops,
    fallbackFields: submission.fallbackFields ?? {},
    external: true,
    hasStructural: submission.ops.some((op) => op.type !== "text"),
  };
}

async function restoreSessionJournalGroup(
  group: ReadonlyArray<{ requestId: string; submission: PageOpSubmission }>,
  result: Map<PageOpSubmission, LocalPageChange>,
): Promise<void> {
  const { scope, pageId } = group[0].submission;
  const session = sessionFor(scope, pageId);
  if (!session || !session.canEdit) return;

  type RestoredEntry = { requestId: string; submission: PageOpSubmission; baseSeq: number; entry: PendingOpEntry };
  const restoredEntries: RestoredEntry[] = [];
  const baseSeqByEntry = new WeakMap<PendingOpEntry, number>();
  for (const { requestId, submission } of group) {
    if (
      submission.epoch !== session.epoch
      || submission.baseSeq < session.prunedBefore
      || submission.baseSeq > session.ackSeq
      || session.appliedRequestIds.has(requestId)
      || session.pending.some((item) => item.requestId === requestId)
    ) {
      continue;
    }
    const entry: PendingOpEntry = {
      token: Symbol("restored-page-op"),
      requestId,
      ops: submission.ops.map((op) => structuredClone(op)),
      fallbackFields: structuredClone(submission.fallbackFields ?? {}),
      external: true,
      settled: false,
    };
    baseSeqByEntry.set(entry, submission.baseSeq);
    restoredEntries.push({ requestId, submission, baseSeq: submission.baseSeq, entry });
  }
  if (!restoredEntries.length) return;

  const minBaseSeq = Math.min(...restoredEntries.map((item) => item.baseSeq));
  const trailingOps: OpsSinceResponse["ops"] = [];

  if (minBaseSeq < session.ackSeq) {
    let history: OpsSinceResponse;
    try {
      history = await requestForScope<OpsSinceResponse>(
        scope,
        `/api/collaboration/${encodeURIComponent(wireScopeOf(scope))}/${encodeURIComponent(pageId)}/ops?after=${minBaseSeq}&epoch=${encodeURIComponent(session.epoch)}`,
      );
    } catch {
      return;
    }
    const live = sessionFor(scope, pageId);
    if (!live || !live.canEdit || history.reset || history.epoch !== live.epoch) return;
    live.prunedBefore = history.prunedBefore;

    for (const item of history.ops) {
      if (item.seq > live.ackSeq) {
        trailingOps.push(item);
        continue;
      }
      if (item.requestId) rememberRequestId(live, item.requestId);
      const ownIdx = item.requestId
        ? restoredEntries.findIndex((candidate) => candidate.requestId === item.requestId)
        : -1;
      if (ownIdx !== -1) {
        restoredEntries.splice(ownIdx, 1);
        continue;
      }
      transformPendingEntries(
        restoredEntries.map((candidate) => candidate.entry),
        item.ops,
        (entry) => (baseSeqByEntry.get(entry) ?? 0) < item.seq,
      );
    }
  }

  const active = sessionFor(scope, pageId);
  if (!active || !active.canEdit) return;

  if (restoredEntries.length) {
    for (const item of restoredEntries) {
      active.pending.push(item.entry);
      result.set(item.submission, {
        token: item.entry.token,
        scope: item.submission.scope,
        pageId: item.submission.pageId,
        epoch: item.submission.epoch,
        baseSeq: active.ackSeq,
        ops: item.entry.ops,
        fallbackFields: item.submission.fallbackFields ?? {},
        external: true,
        hasStructural: item.submission.ops.some((op) => op.type !== "text")
          || item.entry.ops.some((op) => op.type !== "text"),
      });
    }
    const oldOptimistic = active.optimistic;
    active.optimistic = rebuildOptimistic(active);
    active.localVersion += 1;
    bumpDivergedFields(active, oldOptimistic, active.optimistic);
    notify(active.scope, active.pageId);
  }

  for (const item of trailingOps) {
    const outcome = ingestCommittedSeq(active, {
      epoch: item.epoch,
      seq: item.seq,
      requestId: item.requestId,
      ops: item.ops,
    });
    if (outcome === "gap") {
      await syncPageGap(scope, pageId).catch(() => undefined);
      break;
    }
    if (outcome === "epoch_mismatch") {
      await refreshCollaborativePage(scope, pageId).catch(() => undefined);
      break;
    }
  }
}

/**
 * Restore journaled `pageOps` across one or more batches in order: reconcile
 * batches whose `baseSeq` trails `session.ackSeq` against server history (evicting
 * already-committed batches without double-applying or transforming follow-ups that
 * were authored on top of them, while OT-transforming across concurrent peer commits).
 */
export async function restoreJournalPageBatches(
  batches: ReadonlyArray<{ requestId: string; pageOps: readonly PageOpSubmission[] }>,
): Promise<Map<PageOpSubmission, LocalPageChange>> {
  const result = new Map<PageOpSubmission, LocalPageChange>();
  if (!batches.length) return result;

  const groups = new Map<string, Array<{ requestId: string; submission: PageOpSubmission }>>();
  for (const batch of batches) {
    for (const submission of batch.pageOps) {
      const key = documentKey(submission);
      const list = groups.get(key) ?? groups.set(key, []).get(key)!;
      list.push({ requestId: batch.requestId, submission });
    }
  }

  for (const group of groups.values()) {
    await restoreSessionJournalGroup(group, result);
  }

  return result;
}
