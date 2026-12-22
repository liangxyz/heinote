import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent,
  type CompositionEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { inlineFromText, inlinePlainText, inlineSignature, sameInlineContent, type DescribeMention } from "../../core/inline-content";
import { imeComposing } from "../../core/keyboard";
import type { Block, InlineContent } from "../../core/types";
import { contentOfRuns, storedRuns } from "../../core/stored-runs";
import { collaborationFieldTick, consumePendingCaretOps, hasPendingRawPageWrites, subscribeCollaboration } from "../../collaboration/client";
import { preserveTextDraft, refreshTextBinding, renderedText, withTextBasis, type BoundText } from "../../collaboration/binding";
import { transformTextOffset } from "../../collaboration/ot/text";
import { editableHtml } from "./block-html";
import { invalidateEditableHtml, writeEditableHtml } from "./editable-dom";
import { blockDefinition } from "./block-registry";
import { highlighterReady, whenHighlighterReady } from "./code-highlight";
import { BLOCK_EDITABLE_TAGS, hasCleanEditableDom, inlineFromNodes, keptOffset } from "./rich-text";
import { focusRange, selectionOffsets } from "./selection";

/** One `contenteditable` per block.
 *
 * A block without the caret is simply drawn from the model. A block WITH the
 * caret is left alone while its words and the model's agree — typing there is
 * what the model came from, and rewriting under a live caret would collapse
 * the selection on every keystroke. Words that differ came from elsewhere
 * (another person, another window) and are written in at once, the caret kept
 * where it was among the words around it; left out, the next keystroke would
 * have written the old words back over theirs. Nothing is rewritten while an
 * input method is mid-composition; once it lets go, marks the editor changed
 * meanwhile are drawn too (typing on after inline Markdown). When the editor
 * itself changes a focused block — applying a mark, collapsing inline
 * Markdown — it also re-writes the DOM and places the caret itself, after this.
 *
 * A code block is the exception to leaving a focused block alone: its colours
 * depend on the words around each one, so it is redrawn after every change
 * (and once an input method lets go), the caret put back at the same offset. */
export const InlineEditor = memo(function InlineEditor({
  block,
  readOnly,
  editable,
  describe,
  collaboration,
  onChange,
  onKeyDown,
  onBeforeInput,
  onCompositionCommit,
  onPaste,
}: {
  block: Block;
  readOnly: boolean;
  /** Overrides whether `contentEditable` is active (e.g. mobile browse mode
   *  keeps `readOnly=false` for interactive controls while disabling editing
   *  hosts so native touch selection can cross block boundaries). */
  editable?: boolean;
  collaboration?: { pageId: string; key: string };
  /** How a mention reads now. Stable for the editor's life; a title that
   *  changes later is redrawn by the editor, attribute by attribute. */
  describe?: DescribeMention;
  /** `composing` while an input method has the text: the DOM is not drawn
   *  again until it lets go. */
  onChange(content: InlineContent, text: string, element: HTMLElement, composing: boolean): void;
  onKeyDown(event: KeyboardEvent<HTMLElement>): void;
  /** A character about to be typed — an input method's commit reaches here
   *  without a printable keydown. Answers whether the editor took it. */
  onBeforeInput(element: HTMLElement, data: string | null, inputType?: string): boolean;
  onCompositionCommit?(element: HTMLElement, prevContent: InlineContent, start: number, end: number, inserted: string): boolean;
  onPaste(event: ClipboardEvent<HTMLElement>): void;
}) {
  const ref = useRef<HTMLElement | null>(null);
  const composing = useRef(false);
  const bound = useRef<BoundText | null>(null);
  const lastInput = useRef<InlineContent | null>(null);
  const compositionTimer = useRef<number | null>(null);
  const compositionFrame = useRef<number | null>(null);
  /* A collaborative change that never moves this block's record still has
   *  to resync: the bound Y.Text lives outside the record prop, so without
   *  a per-field subscription a remote delta under an unchanged record
   *  leaves the DOM frozen at whatever the last render decided. */
  const collaborationPageId = collaboration?.pageId;
  const subscribe = useCallback(
    (listener: () => void) => (collaborationPageId ? subscribeCollaboration(listener, collaborationPageId) : () => {}),
    [collaborationPageId],
  );
  const collaborationSnapshot = () => collaboration ? collaborationFieldTick(collaboration.pageId, collaboration.key) : "none";
  const collaborationTick = useSyncExternalStore(
    subscribe,
    collaborationSnapshot,
    /* read-only HTML is rendered off the DOM by react-dom/server, which
       requires a server snapshot even though no store subscription is
       ever useful there. */
    collaborationSnapshot,
  );
  const commit = useRef<(element: HTMLElement) => void>(() => {});
  const compositionDraft = useRef<{ bound: BoundText | null; content: InlineContent; address?: { pageId: string; key: string } } | null>(null);
  /** The HTML last written into this element and what produced it, so an
   *  unchanged unfocused block skips both `editableHtml` and DOM reads. */
  const drawn = useRef("");
  const drawnMeta = useRef<{
    element: HTMLElement;
    content: InlineContent;
    kind: Block["kind"];
    language: string | undefined;
    coloured: boolean;
    describe: DescribeMention | undefined;
  } | null>(null);
  const sync = useRef<(marks?: boolean) => void>(() => {});
  /** The once-registered `beforeinput` listener calls through these so it
   *  always reaches this render's `run` and `onBeforeInput`. */
  const runRef = useRef<(action: () => void) => boolean>(() => true);
  const beforeInputRef = useRef(onBeforeInput);
  const compositionCommitRef = useRef(onCompositionCommit);
  const compositionSelection = useRef<{ content: InlineContent; start: number; end: number } | null>(null);
  const definition = blockDefinition(block.kind);
  const Tag = definition.tag ?? "div";
  const code = block.kind === "code";
  const [coloured, setColoured] = useState(highlighterReady);

  useEffect(() => {
    if (!code || coloured) return;
    return whenHighlighterReady(() => setColoured(true));
  }, [code, coloured]);

  const saveDraft = (draft: NonNullable<typeof compositionDraft.current>) => {
    if (draft.bound) preserveTextDraft(draft.bound, storedRuns(draft.content));
    else if (draft.address) window.dispatchEvent(new CustomEvent("notes:save-refused", { detail: {
      message: "编辑位置已变化。输入中的文字已保留为草稿。", writes: [],
      documents: [{ pageId: draft.address.pageId, fields: { [draft.address.key]: storedRuns(draft.content) } }],
    } }));
  };
  const readDom = (element: HTMLElement) => code ? inlineFromText(element.textContent ?? "") : inlineFromNodes(element);
  /* A field can draw before its collaborative session exists, and nothing
     re-runs sync when the session arrives — the first commit then has no
     shown basis at all. Adopt one only while the shared words still equal
     what the DOM drew; when they do not, the DOM is stale and a naive diff
     would bury words it never showed. */
  const adoptBound = (): BoundText | null => {
    if (bound.current || !collaboration) return bound.current;
    const live = renderedText(collaboration.pageId, collaboration.key);
    if (live && lastInput.current && sameInlineContent(contentOfRuns(live.shown), lastInput.current)) bound.current = live;
    return bound.current;
  };
  const run = (action: () => void): boolean => {
    let previous = bound.current;
    if (previous) {
      const current = refreshTextBinding(previous);
      if (!current) {
        /* A dead binding (stale session, generation swap) must not swallow
           the action: the event still has to reach onKeyDown/onPaste so the
           record write lands. The binding itself stays dead — its DOM was
           never drawn from the new document's atoms, so a commit authored
           from it is refused into a draft instead of laundered into a
           fresh-generation write over text it predates. */
        if (ref.current) saveDraft({ bound: previous, content: readDom(ref.current) });
      } else {
        previous = current; bound.current = current;
      }
    }
    const updated = withTextBasis(previous, action);
    // A synchronous render may already have drawn and captured newer runs.
    if (bound.current === previous) bound.current = updated;
    return true;
  };

  /* `beforeinput` natively, not through React: an input method's committed
     character (a Chinese keyboard's `·`, `＊`, `【`) reaches it with the
     selection still standing, and React's synthetic `onBeforeInput` does not
     carry it. */
  useLayoutEffect(() => {
    runRef.current = run;
    beforeInputRef.current = onBeforeInput;
    compositionCommitRef.current = onCompositionCommit;
  });
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const beforeInput = (event: InputEvent) => {
      if (composing.current) return;
      const isInsert = event.inputType === "insertText" || event.inputType === "insertReplacementText";
      const isDelete = event.inputType.startsWith("delete");
      if (!isInsert && !isDelete) return;
      let taken = false;
      const allowed = runRef.current(() => { taken = beforeInputRef.current(element, event.data, event.inputType); });
      if (!allowed || taken) event.preventDefault();
    };
    element.addEventListener("beforeinput", beforeInput);
    return () => element.removeEventListener("beforeinput", beforeInput);
  }, []);

  useLayoutEffect(() => {
    commit.current = (element) => {
      if (composing.current) return;
      if (readOnly) {
        if (compositionDraft.current) saveDraft({ ...compositionDraft.current, content: readDom(element) });
        return;
      }
      const text = element.textContent ?? "";
      const content = code ? inlineFromText(text) : inlineFromNodes(element);
      if (!code && !hasCleanEditableDom(element, BLOCK_EDITABLE_TAGS, { mentions: true })) {
        const selection = selectionOffsets(element);
        const html = editableHtml({ ...block, content }, describe);
        writeEditableHtml(element, html, { force: true });
        drawn.current = html;
        if (selection) focusRange(element, selection.start, selection.end);
      }
      if (lastInput.current && sameInlineContent(lastInput.current, content)) return;
      if (!adoptBound() && collaboration) {
        const live = renderedText(collaboration.pageId, collaboration.key);
        if (live && !sameInlineContent(content, contentOfRuns(live.shown))) {
          saveDraft({ bound: live, content, address: collaboration });
          lastInput.current = content;
          sync.current(true);
          return;
        }
      }
      lastInput.current = content;
      run(() => onChange(content, text, element, false));
    };
  });

  useEffect(() => () => {
    if (compositionTimer.current !== null) window.clearTimeout(compositionTimer.current);
    if (compositionFrame.current !== null) window.cancelAnimationFrame(compositionFrame.current);
    if (compositionDraft.current) saveDraft(compositionDraft.current);
  }, []);

  useLayoutEffect(() => {
    sync.current = (marks = false) => {
      const element = ref.current;
      if (!element || composing.current) return;
      const nextBound = collaboration ? renderedText(collaboration.pageId, collaboration.key) : null;
      const useBound = Boolean(nextBound && collaboration && !hasPendingRawPageWrites(collaboration.pageId));
      const content = useBound && nextBound ? contentOfRuns(nextBound.shown) : block.content;
      const clean = code || hasCleanEditableDom(element, BLOCK_EDITABLE_TAGS, { mentions: true });
      if (document.activeElement !== element) {
        const prev = drawnMeta.current;
        if (
          clean
          && prev
          && prev.element === element
          && prev.kind === block.kind
          && prev.language === block.language
          && prev.coloured === coloured
          && prev.describe === describe
          && (prev.content === content || sameInlineContent(prev.content, content))
        ) {
          bound.current = nextBound;
          lastInput.current = content;
          return;
        }
        const html = editableHtml({ ...block, content }, describe);
        element.toggleAttribute("data-blank", !inlinePlainText(content));
        if (!clean || !prev || prev.element !== element) {
          if (!clean || html || element.innerHTML) writeEditableHtml(element, html, { force: !clean });
        } else if (drawn.current !== html) {
          writeEditableHtml(element, html);
        }
        drawn.current = html;
        drawnMeta.current = { element, content, kind: block.kind, language: block.language, coloured, describe };
        bound.current = nextBound;
        lastInput.current = content;
        return;
      }
      const showing = readDom(element);
      const html = editableHtml({ ...block, content }, describe);
      element.toggleAttribute("data-blank", !inlinePlainText(content));
      const shown = inlinePlainText(showing);
      const wanted = inlinePlainText(content);
      const agree = clean
        && (!code || html === drawn.current)
        && (marks || nextBound ? sameInlineContent(showing, content) : inlineSignature(showing) === inlineSignature(content));
      if (!agree) {
        const selection = selectionOffsets(element);
        const caretOps = collaboration ? consumePendingCaretOps(collaboration.pageId, collaboration.key) : [];
        writeEditableHtml(element, html, { force: !clean });
        drawn.current = html;
        drawnMeta.current = { element, content, kind: block.kind, language: block.language, coloured, describe };
        if (selection) {
          focusRange(
            element,
            caretOps.length ? transformTextOffset(selection.start, caretOps, "right") : keptOffset(shown, wanted, selection.start),
            caretOps.length ? transformTextOffset(selection.end, caretOps, "right") : keptOffset(shown, wanted, selection.end),
          );
        }
      } else {
        if (collaboration) consumePendingCaretOps(collaboration.pageId, collaboration.key);
        drawnMeta.current = { element, content, kind: block.kind, language: block.language, coloured, describe };
      }
      bound.current = nextBound;
      lastInput.current = content;
    };
    sync.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [block, code, coloured, describe, collaboration?.pageId, collaboration?.key, collaborationTick]);

  const finishComposition = (element: HTMLElement, scheduleSync: boolean) => {
    if (compositionTimer.current !== null) {
      window.clearTimeout(compositionTimer.current);
      compositionTimer.current = null;
    }
    composing.current = false;
    if (!element.isConnected) return;
    const sel = compositionSelection.current;
    compositionSelection.current = null;
    if (sel && !readOnly && compositionCommitRef.current) {
      const prevText = inlinePlainText(sel.content);
      const nextText = element.textContent ?? "";
      const prefix = prevText.slice(0, sel.start);
      const suffix = prevText.slice(sel.end);
      if (nextText.startsWith(prefix) && nextText.endsWith(suffix) && nextText.length >= prefix.length + suffix.length) {
        const inserted = nextText.slice(prefix.length, nextText.length - suffix.length);
        let handled = false;
        runRef.current(() => {
          handled = compositionCommitRef.current!(element, sel.content, sel.start, sel.end, inserted);
        });
        if (handled) {
          lastInput.current = null;
          compositionDraft.current = null;
          return;
        }
      }
    }
    commit.current(element);
    compositionDraft.current = null;
    if (scheduleSync) {
      compositionFrame.current = window.requestAnimationFrame(() => {
        compositionFrame.current = null;
        sync.current(true);
      });
    }
  };

  const isEditable = (editable ?? !readOnly) && definition.editable;

  return (
    <Tag
      ref={(node: HTMLElement | null) => { ref.current = node; }}
      className="block__editable"
      contentEditable={isEditable}
      data-want-editable={isEditable ? "true" : "false"}
      suppressContentEditableWarning
      dir="ltr"
      role="textbox"
      aria-multiline="true"
      aria-label={definition.label}
      data-placeholder={definition.placeholder}
      spellCheck={!code}
      data-collaboration-page={collaboration?.pageId}
      data-collaboration-field={collaboration?.key}
      onInput={(event: FormEvent<HTMLElement>) => {
        invalidateEditableHtml(event.currentTarget);
        event.currentTarget.toggleAttribute("data-blank", !event.currentTarget.textContent);
        if (composing.current) {
          compositionDraft.current = { bound: bound.current, content: readDom(event.currentTarget), address: collaboration };
          return;
        }
        commit.current(event.currentTarget);
      }}
      onKeyDown={(event: KeyboardEvent<HTMLElement>) => {
        if (compositionTimer.current !== null && !imeComposing(event)) {
          finishComposition(event.currentTarget, false);
        }
        if (!composing.current && !run(() => onKeyDown(event))) event.preventDefault();
      }}
      onPaste={(event: ClipboardEvent<HTMLElement>) => { if (!composing.current && !run(() => onPaste(event))) event.preventDefault(); }}
      onCompositionStart={(event: CompositionEvent<HTMLElement>) => {
        invalidateEditableHtml(event.currentTarget);
        if (compositionTimer.current !== null) {
          finishComposition(event.currentTarget, false);
        }
        composing.current = true;
        if (!code && !readOnly) {
          const offsets = selectionOffsets(event.currentTarget);
          compositionSelection.current = offsets && offsets.start !== offsets.end
            ? {
                content: readDom(event.currentTarget),
                start: Math.min(offsets.start, offsets.end),
                end: Math.max(offsets.start, offsets.end),
              }
            : null;
        } else {
          compositionSelection.current = null;
        }
        compositionDraft.current = { bound: bound.current ?? adoptBound(), content: readDom(event.currentTarget), address: collaboration };
      }}
      onCompositionEnd={(event: CompositionEvent<HTMLElement>) => {
        const element = event.currentTarget;
        compositionDraft.current = { bound: bound.current, content: readDom(element), address: collaboration };
        // Safari may update the DOM and emit input after compositionend.
        // Keep the basis fixed until that final native input has completed.
        if (compositionTimer.current !== null) window.clearTimeout(compositionTimer.current);
        compositionTimer.current = window.setTimeout(() => {
          finishComposition(element, true);
        }, 0);
      }}
    />
  );
});
