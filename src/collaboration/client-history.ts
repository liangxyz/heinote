import type { CollaboratorPresence } from "../core/types";
import { nextHistoryOrder } from "../core/history-clock";
import type { RichText } from "../platform/schema";
import {
  applyPageOp,
  clonePageState,
  invertPageOp,
  pageStateFromRecords,
  readField,
  transformSelection,
} from "./ot/page";
import { composeTextOps } from "./ot/text";
import type { PageOp, SelectionRange } from "./protocol";
import {
  collabState,
  notify,
  sessionFor,
  sessionForPage,
  type LocalPageChange,
  type PageSession,
  type PendingOpEntry,
} from "./client-state";
import { bumpFieldTick, queueCaretSteps, touchedFieldsOfOp } from "./client-session-ops";

let structureDepth = 0;
let historyView = "";

export function withStructureText(action: () => void): void {
  stopTextHistory();
  structureDepth += 1;
  try {
    action();
  } finally {
    structureDepth -= 1;
    stopTextHistory();
  }
}

export function setTextHistoryView(view: string): void {
  historyView = view;
}

export function pushHistoryEntry(
  session: PageSession,
  inverseOps: PageOp[],
  options: { fold?: boolean; foldField?: string; foldKind?: "typing" | "format"; record?: boolean },
): void {
  if (options.record === false || structureDepth > 0 || !inverseOps.length) return;
  const now = Date.now();
  const top = session.undoStack.at(-1);
  const canFold = Boolean(
    options.fold
    && !session.foldStop
    && options.foldField
    && options.foldKind
    && inverseOps.length === 1
    && inverseOps[0].type === "text"
    && inverseOps[0].field === options.foldField
    && top
    && now - top.stepAt <= 1000
    && top.foldField === options.foldField
    && top.foldKind === options.foldKind
    && top.ops.length === 1
    && top.ops[0].type === "text"
    && top.ops[0].field === options.foldField,
  );
  if (canFold && top && top.ops[0].type === "text" && inverseOps[0].type === "text") {
    try {
      top.ops = [{
        type: "text",
        field: options.foldField!,
        ops: composeTextOps(inverseOps[0].ops, top.ops[0].ops),
      }];
      top.stepAt = now;
      top.time = nextHistoryOrder();
      session.redoStack = [];
      session.foldStop = false;
      return;
    } catch {
      // Fall through to pushing a separate step if composition fails.
    }
  }
  session.undoStack.push({
    ops: inverseOps,
    time: nextHistoryOrder(),
    view: historyView,
    ...(options.fold && options.foldField ? { foldField: options.foldField, foldKind: options.foldKind } : {}),
    stepAt: now,
  });
  session.redoStack = [];
  session.foldStop = !options.fold;
}

/* ── Presence Coordinate Anchoring & Projection ───────────────────────────── */

/**
 * Anchor a local DOM selection into the server-confirmed `(epoch, seq)` coordinate
 * space (M1), preventing double-shifting when uncommitted local ops later commit.
 */
export function pagePresenceAnchor(
  scope: string,
  pageId: string,
  selection: SelectionRange | undefined,
): { epoch?: string; seq?: number; selection?: SelectionRange } {
  const session = sessionFor(scope, pageId);
  if (!session) return { selection };
  if (!selection || session.pending.length === 0) {
    return { epoch: session.epoch, seq: session.ackSeq, selection };
  }
  // Invert local pending ops back to `confirmed` coordinate space.
  const sim = clonePageState(session.confirmed);
  const appliedChain: Array<{ before: ReturnType<typeof pageStateFromRecords>; op: PageOp }> = [];
  for (const entry of session.pending) {
    for (const op of entry.ops) {
      const before = clonePageState(sim);
      const res = applyPageOp(sim, op, "materialize");
      if (res.applied) appliedChain.push({ before, op: res.applied });
    }
  }
  let anchored = selection;
  for (let i = appliedChain.length - 1; i >= 0; i -= 1) {
    const { before, op } = appliedChain[i];
    if (op.type === "split_block") {
      anchored = transformSelection(anchored, [{
        type: "merge_block",
        intoBlockId: op.blockId,
        fromBlockId: op.newBlockId,
        joinOffset: op.offset,
      }]);
    } else {
      const inv = invertPageOp(before, op);
      if (inv.length) anchored = transformSelection(anchored, inv);
    }
  }
  return { epoch: session.epoch, seq: session.ackSeq, selection: anchored };
}

/**
 * Project remote collaborators' presence selections from their anchored `(epoch, seq)`
 * onto this client's current optimistic page state (M1: zero double-shift).
 */
export function projectRemotePresence(
  scope: string | undefined,
  pageId: string,
  list: readonly CollaboratorPresence[],
): CollaboratorPresence[] {
  if (!scope || !pageId || !list.length) return [...list];
  const session = sessionFor(scope, pageId);
  if (!session) return [...list];
  const pendingOps = session.pending.flatMap((entry) => entry.ops);

  return list.map((item) => {
    const state = item.state;
    if (!state?.selection || state.pageId !== pageId) return item;
    let sel: SelectionRange = state.selection;
    if (state.epoch === session.epoch && typeof state.seq === "number") {
      for (const committed of session.recentCommitted) {
        if (committed.seq > state.seq) {
          sel = transformSelection(sel, committed.ops);
        }
      }
    }
    if (pendingOps.length) {
      sel = transformSelection(sel, pendingOps);
    }
    if (sel === state.selection) return item;
    return { ...item, state: { ...state, selection: sel } };
  });
}

/* ── Unified Personal Selective Undo / Redo ───────────────────────────────── */

export function textHistoryTime(pageId: string, direction: "undo" | "redo"): number {
  const session = sessionForPage(pageId);
  const stack = direction === "undo" ? session?.undoStack : session?.redoStack;
  return stack?.at(-1)?.time ?? 0;
}

export function canTextHistory(pageId: string, direction: "undo" | "redo"): boolean {
  const session = sessionForPage(pageId);
  return Boolean(session?.canEdit && (direction === "undo" ? session.undoStack.length : session.redoStack.length));
}

export function replayTextHistory(pageId: string, direction: "undo" | "redo"): Promise<unknown> | null {
  const session = sessionForPage(pageId);
  if (!session || !canTextHistory(pageId, direction)) return null;
  const undoing = direction === "undo";
  const sourceStack = undoing ? session.undoStack : session.redoStack;
  const targetStack = undoing ? session.redoStack : session.undoStack;

  while (sourceStack.length) {
    const step = sourceStack.pop()!;
    if (!step.ops.length) continue;

    const appliedOps: PageOp[] = [];
    const counterOps: PageOp[] = [];
    const fallbackFields: Record<string, { base: RichText; next: RichText }> = {};

    for (const op of step.ops) {
      if (op.type === "text" && readField(session.optimistic, op.field) === null) continue;
      if (op.type === "merge_block" && (!session.optimistic.blocks.has(op.intoBlockId) || !session.optimistic.blocks.has(op.fromBlockId))) continue;
      if (op.type === "split_block" && !session.optimistic.blocks.has(op.blockId)) continue;
      const beforeState = clonePageState(session.optimistic);
      const res = applyPageOp(session.optimistic, op, "materialize");
      const appliedOp = res.applied;
      if (!appliedOp) continue;
      appliedOps.push(appliedOp);
      counterOps.unshift(...invertPageOp(beforeState, appliedOp));
      if (appliedOp.type === "text") {
        const prevField = readField(beforeState, appliedOp.field);
        const nextField = readField(session.optimistic, appliedOp.field);
        if (prevField !== null && nextField !== null) {
          fallbackFields[appliedOp.field] = { base: prevField, next: nextField };
        }
        queueCaretSteps(session, appliedOp.field, appliedOp.ops);
        bumpFieldTick(session, appliedOp.field);
      } else {
        for (const fieldKey of touchedFieldsOfOp(session.pageId, appliedOp)) {
          bumpFieldTick(session, fieldKey);
        }
      }
    }

    if (!appliedOps.length) continue;

    if (counterOps.length) {
      targetStack.push({
        ops: counterOps,
        time: nextHistoryOrder(),
        view: step.view,
        stepAt: Date.now(),
      });
    }

    session.localVersion += 1;
    session.foldStop = true;
    const entry: PendingOpEntry = {
      token: Symbol("history-page-op"),
      ops: appliedOps.map((op) => structuredClone(op)),
      fallbackFields: structuredClone(fallbackFields),
      external: true,
      settled: false,
    };
    session.pending.push(entry);
    notify(session.scope, session.pageId);

    const change: LocalPageChange = {
      token: entry.token,
      scope: session.scope,
      pageId: session.pageId,
      epoch: session.epoch,
      baseSeq: session.ackSeq,
      ops: appliedOps,
      fallbackFields,
      external: true,
      hasStructural: appliedOps.some((op) => op.type !== "text"),
    };
    return collabState.submitUndo(change);
  }
  return null;
}

export function latestTextHistory(direction: "undo" | "redo"): { pageId: string; order: number; view: string } | null {
  let latest: { pageId: string; order: number; view: string } | null = null;
  for (const session of collabState.sessions.values()) {
    if (!session.canEdit) continue;
    const stack = direction === "undo" ? session.undoStack : session.redoStack;
    const step = stack.at(-1);
    if (step && (!latest || step.time > latest.order)) {
      latest = { pageId: session.pageId, order: step.time, view: step.view };
    }
  }
  return latest;
}

export function discardTextRedo(): void {
  for (const session of collabState.sessions.values()) session.redoStack = [];
}

export function stopTextHistory(pageId?: string): void {
  for (const session of collabState.sessions.values()) {
    if (!pageId || session.pageId === pageId) session.foldStop = true;
  }
}
