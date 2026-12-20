import type { RichText } from "../platform/schema";
import type { RegisteredField } from "./binding";
import {
  advanceCommittedAcrossIncoming,
  applyPageOp,
  blockFieldKey,
  clonePageState,
  pageStateFromRecords,
  readField,
  recordsFromPageState,
  transformPageOps,
} from "./ot/page";
import {
  composeTextOps,
  deepEqual,
  diffRichText,
  isNoopTextOps,
  transformTextPair,
} from "./ot/text";
import {
  fieldsInPage,
  pageRevision,
  type OrphanedText,
  type PageOp,
  type TextStep,
} from "./protocol";
import { publishRecovery } from "./recovery";
import {
  collabState,
  MAX_APPLIED_REQUEST_IDS,
  MAX_RECENT_COMMITTED,
  type HistoryEntry,
  type PageSession,
  type PendingOpEntry,
} from "./client-state";

/**
 * Per-field tick bumped ONLY when the field changes from outside the focused DOM's
 * own typing (remote op, undo/redo, reset, diverged ACK, IME merge).
 */
export function collaborationFieldTick(pageId: string, key: string): string {
  const session = collabState.sessionsByPage.get(pageId);
  if (!session) return "none";
  return `${session.serial}:${session.sessionTick}:${session.externalFieldTick.get(key) ?? 0}`;
}

export function consumePendingCaretOps(pageId: string, key: string): TextStep[] {
  const session = collabState.sessionsByPage.get(pageId);
  if (!session) return [];
  const ops = session.pendingCaretOps.get(key);
  if (!ops?.length) return [];
  session.pendingCaretOps.delete(key);
  return ops;
}

export function readSessionField(pageId: string, key: string): RichText | null {
  const session = collabState.sessionsByPage.get(pageId);
  if (!session) return null;
  return readField(session.optimistic, key);
}

export function bumpFieldTick(session: PageSession, fieldKey: string): void {
  session.externalFieldTick.set(fieldKey, (session.externalFieldTick.get(fieldKey) ?? 0) + 1);
}

export function queueCaretSteps(session: PageSession, fieldKey: string, steps: readonly TextStep[]): void {
  if (!steps.length || isNoopTextOps(steps)) return;
  const existing = session.pendingCaretOps.get(fieldKey);
  if (existing) {
    try {
      session.pendingCaretOps.set(fieldKey, composeTextOps(existing, steps));
    } catch {
      session.pendingCaretOps.set(fieldKey, [...existing, ...steps]);
    }
  } else {
    session.pendingCaretOps.set(fieldKey, steps.map((s) => structuredClone(s)));
  }
}

export function touchedFieldsOfOp(pageId: string, op: PageOp): string[] {
  if (op.type === "text") return [op.field];
  if (op.type === "split_block") return [blockFieldKey(pageId, op.blockId), blockFieldKey(pageId, op.newBlockId)];
  if (op.type === "merge_block") return [blockFieldKey(pageId, op.intoBlockId), blockFieldKey(pageId, op.fromBlockId)];
  if (op.type === "set_block_fields") return [blockFieldKey(pageId, op.blockId)];
  if (op.type === "set_page_fields") return [`pages/${encodeURIComponent(pageId)}/title_content`];
  return [];
}

export function computeOptimisticRevision(session: PageSession): string {
  if (session.basisCache && session.basisCache.version === session.localVersion) {
    return session.basisCache.revision;
  }
  const { page, blocks } = recordsFromPageState(session.optimistic);
  const revision = pageRevision(page, blocks);
  session.basisCache = { version: session.localVersion, revision };
  return revision;
}

export function rebuildOptimistic(session: PageSession): ReturnType<typeof pageStateFromRecords> {
  const next = clonePageState(session.confirmed);
  for (const entry of session.pending) {
    for (const op of entry.ops) {
      applyPageOp(next, op, "materialize");
    }
  }
  return next;
}

export function bumpDivergedFields(
  session: PageSession,
  before: ReturnType<typeof pageStateFromRecords>,
  after: ReturnType<typeof pageStateFromRecords>,
): boolean {
  let changed = false;
  const beforeRecs = recordsFromPageState(before);
  const afterRecs = recordsFromPageState(after);
  const beforeFields = fieldsInPage(session.pageId, beforeRecs.page, beforeRecs.blocks);
  const afterFields = fieldsInPage(session.pageId, afterRecs.page, afterRecs.blocks);
  const allKeys = new Set([...Object.keys(beforeFields), ...Object.keys(afterFields)]);
  for (const key of allKeys) {
    if (!deepEqual(beforeFields[key], afterFields[key])) {
      bumpFieldTick(session, key);
      changed = true;
    }
  }
  if (!changed && !deepEqual(beforeRecs, afterRecs)) changed = true;
  return changed;
}

export function transformHistoryStack(stack: HistoryEntry[], remoteOps: readonly PageOp[]): void {
  if (!stack.length || !remoteOps.length) return;
  let advancing = remoteOps.map((op) => structuredClone(op));
  // Walk from top of stack down so each entry's ops stay aligned with the state
  // that will exist when all entries above it have been undone/redone.
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const entry = stack[i];
    const transformed = transformPageOps(entry.ops, advancing);
    let nextAdvancing = advancing;
    for (const op of entry.ops) {
      nextAdvancing = nextAdvancing.flatMap((r) => advanceCommittedAcrossIncoming(r, op));
    }
    entry.ops = transformed;
    advancing = nextAdvancing;
  }
}

export function publishOrphans(scope: string, pageId: string, epoch: string, orphaned: readonly OrphanedText[]): void {
  if (!orphaned.length) return;
  const fields: Record<string, RichText> = {};
  for (const item of orphaned) fields[item.field] = item.content;
  publishRecovery(collabState.accountId, {
    message: "页面结构已变化。被移除段落或单元格中的未保存文字已保留为草稿。",
    writes: [],
    documents: [{ scope, pageId, generation: epoch, fields }],
  });
}

export function recordRecentCommit(session: PageSession, seq: number, ops: readonly PageOp[]): void {
  session.recentCommitted.push({ seq, ops: ops.map((op) => structuredClone(op)) });
  if (session.recentCommitted.length > MAX_RECENT_COMMITTED) {
    session.recentCommitted.splice(0, session.recentCommitted.length - MAX_RECENT_COMMITTED);
  }
}

export function rememberRequestId(session: PageSession, requestId: string): void {
  session.appliedRequestIds.add(requestId);
  if (session.appliedRequestIds.size > MAX_APPLIED_REQUEST_IDS) {
    const first = session.appliedRequestIds.values().next().value;
    if (first !== undefined) session.appliedRequestIds.delete(first);
  }
}

export function dispatchRemoteCaretShift(session: PageSession, ops: readonly PageOp[]): void {
  if (typeof window === "undefined") return;
  if (!ops.some((op) => op.type === "split_block" || op.type === "merge_block")) return;
  window.dispatchEvent(new CustomEvent("notes:collaboration-caret-shift", {
    detail: { scope: session.scope, pageId: session.pageId, ops },
  }));
}

export function transformPendingEntries(
  entries: ReadonlyArray<PendingOpEntry>,
  remoteOps: readonly PageOp[],
  predicate?: (entry: PendingOpEntry) => boolean,
): PageOp[] {
  let advancingRemote = remoteOps.map((op) => structuredClone(op));
  for (const entry of entries) {
    if (predicate && !predicate(entry)) continue;
    const transformed = transformPageOps(entry.ops, advancingRemote);
    let nextRemote = advancingRemote;
    for (const localOp of entry.ops) {
      nextRemote = nextRemote.flatMap((r) => advanceCommittedAcrossIncoming(r, localOp));
    }
    entry.ops = transformed;
    advancingRemote = nextRemote;
  }
  return advancingRemote;
}

export function rebaseFallbackFields(
  sim: ReturnType<typeof pageStateFromRecords>,
  fallbackFields: Record<string, { base: RichText; next: RichText }>,
  orphaned: OrphanedText[],
): { ops: PageOp[]; fallbackFields: Record<string, { base: RichText; next: RichText }> } {
  const ops: PageOp[] = [];
  const nextFallback: Record<string, { base: RichText; next: RichText }> = {};
  for (const [fieldKey, intent] of Object.entries(fallbackFields)) {
    const live = readField(sim, fieldKey);
    if (live === null) {
      orphaned.push({ field: fieldKey, content: intent.next });
      continue;
    }
    const localSteps = diffRichText(intent.base, intent.next);
    const remoteSteps = diffRichText(intent.base, live);
    const [, rebased] = transformTextPair(remoteSteps, localSteps);
    if (!isNoopTextOps(rebased)) {
      const op: PageOp = { type: "text", field: fieldKey, ops: rebased };
      applyPageOp(sim, op, "materialize");
      ops.push(op);
      nextFallback[fieldKey] = { base: live, next: readField(sim, fieldKey) ?? live };
    }
  }
  return { ops, fallbackFields: nextFallback };
}

export function registeredField(session: PageSession, key: string): RegisteredField | null {
  const runs = readField(session.optimistic, key);
  if (runs === null) return null;
  return {
    userId: collabState.accountId,
    scope: session.scope,
    pageId: session.pageId,
    key,
    epoch: session.epoch,
    generation: session.epoch,
    canEdit: session.canEdit,
    revision: computeOptimisticRevision(session),
    runs,
  };
}
