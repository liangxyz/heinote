/** Caret and selection helpers.
 *
 * Every block is its own `contenteditable`, so the editor constantly has to
 * translate between DOM ranges and plain-text offsets into a block's inline
 * content. Native browser dragging stops at an editing-host boundary — and
 * Apple WebKit (`WKWebView` / Safari) enforces `VisibleSelection::validate()`,
 * clamping any DOM selection whose anchor and focus live in separate editing
 * hosts back to the anchor's host. Temporarily suspending independent editing
 * hosts on a `.blocks` surface during cross-block selection gives both WebKit
 * and Chromium a continuous native DOM selection, full `Selection.toString()`,
 * and seamless highlight while keeping each block's DOM ownership isolated. */

import type { TextPoint } from "../../core/types";

const SUSPENDED_EDITABLE_ATTR = "data-cross-block-suspended";
const SUSPENDED_TABINDEX_ATTR = "data-cross-block-tabindex";
const WANT_EDITABLE_ATTR = "data-want-editable";

export interface BlockTextRange {
  blockId: string;
  start: number;
  end: number;
}

/** Text to select again once a change is drawn — across blocks, as it was.
 *  `forceIds` are the blocks to redraw even though they hold the caret. */
export type PendingTextSelection = { ranges: BlockTextRange[]; forceIds: string[] };

export interface DomCaretPoint {
  node: Node;
  offset: number;
  blockId: string;
  /** Plain-text offset within `blockId`, used to re-anchor if React redraws
   *  the block's DOM mid-drag. */
  textOffset?: number;
}

/** Whether an editable belongs to this surface, and not to one shown in it —
 *  a block drawn in place has an editor, and its own `.blocks`, of its own.
 *  `.db` and `.dbv` are a database's own surfaces: its name, rows' names and
 *  cells. */
function ownedBy(root: HTMLElement, editable: Element): boolean {
  return editable.closest(".doc, .blocks, .db, .dbv, .dbv-inline") === root;
}

function blocksRootOf(element: Element | null): HTMLElement | null {
  return element?.closest<HTMLElement>(".blocks") ?? null;
}

export function isEditingHostsSuspended(root: HTMLElement | null): boolean {
  return Boolean(root?.dataset.crossBlockSelecting === "true");
}

/** Temporarily suspends `contenteditable="true"` on `root`'s own
 *  `.block__editable` elements so cross-block selections are not clamped by
 *  WebKit's editing-host boundary check or truncated in `Selection.toString()`. */
export function suspendEditingHosts(root: HTMLElement | null, options?: { force?: boolean }): boolean {
  if (!root) return false;
  if (root.dataset.crossBlockSelecting === "true" && !options?.force) return true;
  let suspendedAny = root.dataset.crossBlockSelecting === "true";
  const active = document.activeElement;
  for (const editable of root.querySelectorAll<HTMLElement>('.block__editable[contenteditable="true"]')) {
    if (!ownedBy(root, editable)) continue;
    if (active === editable) editable.blur();
    editable.setAttribute(SUSPENDED_EDITABLE_ATTR, "true");
    editable.setAttribute("contenteditable", "false");
    suspendedAny = true;
  }
  if (suspendedAny) {
    root.dataset.crossBlockSelecting = "true";
    if (!root.hasAttribute("tabindex")) {
      root.setAttribute(SUSPENDED_TABINDEX_ATTR, "true");
      root.setAttribute("tabindex", "-1");
    }
  }
  return suspendedAny;
}

/** Restores `contenteditable` on `.block__editable` elements owned by `root`
 *  that were suspended for cross-block selection, honoring each element's
 *  latest React-controlled `data-want-editable` state. */
export function restoreEditingHosts(root: HTMLElement | null): void {
  if (!root) return;
  const hadFlag = root.dataset.crossBlockSelecting === "true";
  if (hadFlag) delete root.dataset.crossBlockSelecting;
  if (root.hasAttribute(SUSPENDED_TABINDEX_ATTR)) {
    root.removeAttribute(SUSPENDED_TABINDEX_ATTR);
    root.removeAttribute("tabindex");
  }
  const suspended = root.querySelectorAll<HTMLElement>(`[${SUSPENDED_EDITABLE_ATTR}]`);
  if (!suspended.length) return;
  for (const editable of suspended) {
    if (!ownedBy(root, editable)) continue;
    editable.removeAttribute(SUSPENDED_EDITABLE_ATTR);
    const want = editable.getAttribute(WANT_EDITABLE_ATTR);
    editable.setAttribute("contenteditable", want === "false" ? "false" : "true");
  }
}

/** Where a `data-block-id`'s caret lands: a block's own words inside its
 *  row, a named field that carries the id itself — a page's title, a row's
 *  name being typed, an inline database's own name — or, at rest, the name
 *  as it's drawn (`data-block-name`), so another's caret has somewhere to
 *  be when nobody is typing in it. */
const editablesOf = (blockId: string) => {
  const id = CSS.escape(blockId);
  return `[data-block-id="${id}"] .block__editable, :is(.title-field, input, textarea)[data-block-id="${id}"], [data-block-name="${id}"]`;
};

/** A block's editable within one editor. The same block can be on screen
 *  twice — on its page and shown in place in another — so an editor only
 *  ever looks among its own. */
export function editableWithin(root: HTMLElement | null, blockId: string): HTMLElement | null {
  if (!root) return null;
  for (const editable of root.querySelectorAll<HTMLElement>(editablesOf(blockId))) {
    if (ownedBy(root, editable)) return editable;
  }
  return null;
}

/** Selects text in blocks again — a caret, or a selection across blocks —
 *  among `root`'s own blocks, or anywhere on the page when the place's editor
 *  is not known (`null`). Answers the first block's editable, or null when a
 *  block is not on screen. */
export function selectRanges(root: HTMLElement | null, ranges: readonly BlockTextRange[]): HTMLElement | null {
  const scopedRoot = root ?? document.querySelector<HTMLElement>(".workspace-pane.is-focused");
  const editable = (blockId: string) => (scopedRoot
    ? (editableWithin(scopedRoot, blockId) ?? document.querySelector<HTMLElement>(editablesOf(blockId)))
    : document.querySelector<HTMLElement>(editablesOf(blockId)));
  const first = ranges[0];
  const last = ranges.at(-1);
  const start = first ? editable(first.blockId) : null;
  const end = last ? editable(last.blockId) : null;
  if (!first || !last || !start || !end) return null;
  if (start === end) focusRange(start, first.start, last.end);
  else focusBlockRange(start, first.start, end, last.end);
  return start;
}

/** An editor's own rows, in reading order. */
export function rowsWithin(root: HTMLElement | null): HTMLElement[] {
  if (!root) return [];
  return [...root.querySelectorAll<HTMLElement>(".block[data-block-id]")].filter((row) => ownedBy(root, row));
}

/** The line of `root`'s own under a height on screen: the one drawn there,
 *  or the nearest above or below it — leaving out any `skip` says to (lines
 *  being carried). */
export function rowNear(root: HTMLElement, y: number, skip?: (row: HTMLElement) => boolean): HTMLElement | null {
  let nearest: HTMLElement | null = null;
  let distance = Infinity;
  for (const row of rowsWithin(root)) {
    if (skip?.(row)) continue;
    const box = row.querySelector(":scope > :is(.block__content, .mount, .db-frame)")?.getBoundingClientRect();
    if (!box) continue;
    const gap = y < box.top ? box.top - y : y > box.bottom ? y - box.bottom : 0;
    if (gap < distance) {
      nearest = row;
      distance = gap;
      if (!gap) break;
    }
  }
  return nearest;
}

function textLength(element: HTMLElement): number {
  return element.textContent?.length ?? 0;
}

/** The mention a text node is the one character of, if it is one. A caret is
 *  never put inside one: the token is stepped over whole. */
function mentionOf(node: Node): HTMLElement | null {
  return node.parentElement?.closest<HTMLElement>(".mention") ?? null;
}

function rangeToOffset(element: HTMLElement, container: Node, offset: number): number {
  const range = document.createRange();
  range.selectNodeContents(element);
  range.setEnd(container, offset);
  return range.toString().length;
}

function editableFromNode(node: Node | null): HTMLElement | null {
  const element = node instanceof Element ? node : node?.parentElement;
  /* `.block__editable` is a block's words; a named `data-block-id` field —
     a title, a row's name — is the place that id's caret lands. */
  return element?.closest<HTMLElement>(".block__editable, :is(.title-field, input, textarea)[data-block-id]") ?? null;
}

function blockIdForEditable(element: HTMLElement | null): string | null {
  return element?.closest<HTMLElement>("[data-block-id]")?.dataset.blockId ?? null;
}

export function caretOffset(element: HTMLElement): number {
  const selection = window.getSelection();
  if (!selection?.rangeCount || !element.contains(selection.anchorNode)) return textLength(element);
  const range = selection.getRangeAt(0);
  return rangeToOffset(element, range.endContainer, range.endOffset);
}

export function selectionOffsets(element: HTMLElement): { start: number; end: number } | null {
  const selection = window.getSelection();
  if (!selection?.rangeCount) return null;
  const range = selection.getRangeAt(0);
  if (!element.contains(range.startContainer) || !element.contains(range.endContainer)) return null;
  return {
    start: rangeToOffset(element, range.startContainer, range.startOffset),
    end: rangeToOffset(element, range.endContainer, range.endOffset),
  };
}

/** Returns every editable block touched by the current DOM selection, in
 * document order. This is the model-facing equivalent of Notion's continuous
 * blue selection across paragraphs and list items. */
export function selectedBlockRanges(root: HTMLElement): BlockTextRange[] {
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return [];
  const range = selection.getRangeAt(0);
  const surface = root.closest<HTMLElement>(".doc") ?? root;
  if (!surface.contains(range.startContainer) || !surface.contains(range.endContainer)) return [];
  const startEditable = editableFromNode(range.startContainer);
  const endEditable = editableFromNode(range.endContainer);
  const crossBlock = !(startEditable && startEditable === endEditable);
  const ranges: BlockTextRange[] = [];
  for (const editable of root.querySelectorAll<HTMLElement>(".block__editable")) {
    if (!ownedBy(root, editable)) continue;
    let intersects = false;
    try {
      intersects = range.intersectsNode(editable);
    } catch {
      intersects = false;
    }
    if (!intersects) continue;
    const blockId = blockIdForEditable(editable);
    if (!blockId) continue;
    const start = editable.contains(range.startContainer)
      ? rangeToOffset(editable, range.startContainer, range.startOffset)
      : 0;
    const end = editable.contains(range.endContainer)
      ? rangeToOffset(editable, range.endContainer, range.endOffset)
      : textLength(editable);
    if (crossBlock || start !== end) {
      ranges.push({ blockId, start: Math.min(start, end), end: Math.max(start, end) });
    }
  }
  return ranges;
}

function nearestCaretInEditable(element: HTMLElement, x: number, y: number): { node: Node; offset: number } {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let node = walker.nextNode();
  let best: { node: Node; offset: number; distance: number } | null = null;
  while (node) {
    if (mentionOf(node)) {
      node = walker.nextNode();
      continue;
    }
    const length = node.textContent?.length ?? 0;
    for (let offset = 0; offset < length; offset += 1) {
      range.setStart(node, offset);
      range.setEnd(node, offset + 1);
      const rect = range.getBoundingClientRect();
      if (!rect.width && !rect.height) continue;
      const caretOffset = x < rect.left + rect.width / 2 ? offset : offset + 1;
      const horizontal = x < rect.left ? rect.left - x : x > rect.right ? x - rect.right : 0;
      const vertical = y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0;
      const distance = horizontal * horizontal + vertical * vertical;
      if (!best || distance < best.distance) best = { node, offset: caretOffset, distance };
      if (!distance) return { node, offset: caretOffset };
    }
    node = walker.nextNode();
  }
  return best ? { node: best.node, offset: best.offset } : { node: element, offset: 0 };
}

/** Finds a text caret under the pointer, restricted to this editor. */
export function caretPointFromViewport(root: HTMLElement, x: number, y: number): DomCaretPoint | null {
  let node: Node | null = null;
  let offset = 0;
  const position = document.caretPositionFromPoint?.(x, y);
  if (position) {
    node = position.offsetNode;
    offset = position.offset;
  } else {
    const legacy = (document as Document & {
      caretRangeFromPoint?(left: number, top: number): Range | null;
    }).caretRangeFromPoint?.(x, y);
    if (legacy) {
      node = legacy.startContainer;
      offset = legacy.startOffset;
    }
  }
  let editable = editableFromNode(node);
  // Chromium-based embedded browsers do not consistently expose either caret
  // hit-test API. Element hit-testing plus character rects gives the same
  // result without depending on those optional APIs.
  if (!editable) {
    editable = document.elementFromPoint(x, y)?.closest<HTMLElement>(".block__editable") ?? null;
    if (editable) {
      const nearest = nearestCaretInEditable(editable, x, y);
      node = nearest.node;
      offset = nearest.offset;
    }
  }
  const blockId = blockIdForEditable(editable);
  if (!node || !editable || !blockId || !ownedBy(root, editable)) return null;
  const mention = mentionOf(node);
  if (mention?.parentNode) {
    const index = [...mention.parentNode.childNodes].indexOf(mention);
    const rect = mention.getBoundingClientRect();
    node = mention.parentNode;
    offset = x < rect.left + rect.width / 2 ? index : index + 1;
  }
  return { node, offset, blockId, textOffset: rangeToOffset(editable, node, offset) };
}

/** The caret a drag-selection should reach for, wherever the pointer is. Over
 *  text it is the text under it; between blocks, beside a short line, above
 *  the first block or below the last, it is the nearest block's line at the
 *  pointer's height — so the selection keeps up with the pointer instead of
 *  freezing whenever it crosses a gap. */
export function caretPointNear(root: HTMLElement, x: number, y: number): DomCaretPoint | null {
  const direct = caretPointFromViewport(root, x, y);
  if (direct) return direct;
  const editables = [...root.querySelectorAll<HTMLElement>(".block__editable")].filter((el) => ownedBy(root, el));
  if (!editables.length) return null;

  let nearest: HTMLElement | null = null;
  let distance = Infinity;
  for (const editable of editables) {
    const bounds = editable.getBoundingClientRect();
    const gap = y < bounds.top ? bounds.top - y : y > bounds.bottom ? y - bounds.bottom : 0;
    if (gap < distance) {
      nearest = editable;
      distance = gap;
      if (!gap) break;
    }
  }
  const blockId = blockIdForEditable(nearest);
  if (!nearest || !blockId) return null;
  const bounds = nearest.getBoundingClientRect();
  if (y < bounds.top) {
    const edge = positionAt(nearest, 0);
    return { node: edge.node, offset: edge.offset, blockId, textOffset: 0 };
  }
  if (y > bounds.bottom) {
    const len = textLength(nearest);
    const edge = positionAt(nearest, len);
    return { node: edge.node, offset: edge.offset, blockId, textOffset: len };
  }
  const inside = caretPointFromViewport(
    root,
    Math.min(Math.max(x, bounds.left + 1), bounds.right - 1),
    Math.min(Math.max(y, bounds.top + 2), bounds.bottom - 2),
  );
  if (inside) return inside;
  const fallbackOffset = x <= bounds.left ? 0 : textLength(nearest);
  const edge = positionAt(nearest, fallbackOffset);
  return { node: edge.node, offset: edge.offset, blockId, textOffset: fallbackOffset };
}

function resolveLivePoint(point: DomCaretPoint, root?: HTMLElement | null): { node: Node; offset: number } | null {
  if (point.node.isConnected) return { node: point.node, offset: point.offset };
  if (!root || point.textOffset === undefined) return null;
  const editable = editableWithin(root, point.blockId);
  if (!editable) return null;
  return positionAt(editable, Math.min(point.textOffset, textLength(editable)));
}

/** Whether the current DOM selection already has the exact anchor and focus
 *  endpoints computed for a cross-block drag. */
export function selectionMatchesPoints(start: DomCaretPoint, end: DomCaretPoint, root?: HTMLElement | null): boolean {
  const selection = window.getSelection();
  if (!selection?.rangeCount) return false;
  const liveStart = resolveLivePoint(start, root);
  const liveEnd = resolveLivePoint(end, root);
  if (!liveStart || !liveEnd) return false;
  return (
    selection.anchorNode === liveStart.node
    && selection.anchorOffset === liveStart.offset
    && selection.focusNode === liveEnd.node
    && selection.focusOffset === liveEnd.offset
  );
}

/** Extends a DOM selection across independent editing hosts. */
export function selectBetweenPoints(start: DomCaretPoint, end: DomCaretPoint, root?: HTMLElement | null): void {
  const liveStart = resolveLivePoint(start, root);
  const liveEnd = resolveLivePoint(end, root);
  if (!liveStart || !liveEnd) return;
  const startEditable = editableFromNode(liveStart.node);
  const endEditable = editableFromNode(liveEnd.node);
  const crossBlock = Boolean(startEditable && endEditable && startEditable !== endEditable);
  const blocksRoot = root ?? blocksRootOf(startEditable ?? endEditable);
  if (crossBlock) {
    const needsSuspend = !isEditingHostsSuspended(blocksRoot)
      || startEditable?.getAttribute("contenteditable") === "true"
      || endEditable?.getAttribute("contenteditable") === "true";
    if (needsSuspend) suspendEditingHosts(blocksRoot, { force: true });
    if (blocksRoot && document.activeElement !== blocksRoot) {
      blocksRoot.focus({ preventScroll: true });
    }
  } else if (startEditable && !isEditingHostsSuspended(blocksRoot) && document.activeElement !== startEditable) {
    startEditable.focus({ preventScroll: true });
  }
  const selection = window.getSelection();
  if (!selection) return;
  selection.removeAllRanges();
  selection.collapse(liveStart.node, liveStart.offset);
  selection.extend(liveEnd.node, liveEnd.offset);
}

/** Walks the text nodes to find the DOM position for a plain-text offset. */
function positionAt(element: HTMLElement, offset: number): { node: Node; offset: number } {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let remaining = Math.max(0, offset);
  let node = walker.nextNode();
  let last: Node | null = null;
  while (node) {
    const length = node.textContent?.length ?? 0;
    if (remaining <= length) {
      const mention = mentionOf(node);
      if (!mention?.parentNode) return { node, offset: remaining };
      // Before the token when nothing comes before it, after it otherwise.
      const index = [...mention.parentNode.childNodes].indexOf(mention);
      return { node: mention.parentNode, offset: remaining === 0 ? index : index + 1 };
    }
    remaining -= length;
    last = node;
    node = walker.nextNode();
  }
  if (last) {
    const mention = mentionOf(last);
    if (mention?.parentNode) return { node: mention.parentNode, offset: [...mention.parentNode.childNodes].indexOf(mention) + 1 };
    return { node: last, offset: last.textContent?.length ?? 0 };
  }
  return { node: element, offset: 0 };
}

export function focusRange(element: HTMLElement, start: number, end = start): void {
  const blocksRoot = blocksRootOf(element);
  if (isEditingHostsSuspended(blocksRoot)) restoreEditingHosts(blocksRoot);
  if (document.activeElement !== element) element.focus({ preventScroll: true });
  const selection = window.getSelection();
  if (!selection) return;
  const from = positionAt(element, start);
  const to = positionAt(element, end);
  const range = document.createRange();
  range.setStart(from.node, from.offset);
  range.setEnd(to.node, to.offset);
  selection.removeAllRanges();
  selection.addRange(range);
}

/** Restores a model range after React has rendered formatting changes in more
 * than one block. */
export function focusBlockRange(
  startElement: HTMLElement,
  start: number,
  endElement: HTMLElement,
  end: number,
): void {
  if (startElement === endElement) {
    focusRange(startElement, start, end);
    return;
  }
  const blocksRoot = blocksRootOf(startElement);
  suspendEditingHosts(blocksRoot, { force: true });
  if (blocksRoot && document.activeElement !== blocksRoot) {
    blocksRoot.focus({ preventScroll: true });
  }
  const selection = window.getSelection();
  if (!selection) return;
  const from = positionAt(startElement, start);
  const to = positionAt(endElement, end);
  selection.removeAllRanges();
  selection.collapse(from.node, from.offset);
  selection.extend(to.node, to.offset);
}

export function focusAtEnd(element: HTMLElement): void {
  focusRange(element, textLength(element));
}

function collapsedRect(element: HTMLElement, offset: number): DOMRect | null {
  const position = positionAt(element, offset);
  const range = document.createRange();
  range.setStart(position.node, position.offset);
  range.collapse(true);
  const rect = range.getBoundingClientRect();
  if (rect.width || rect.height || rect.top) return rect;
  // A collapsed range inside an empty element reports nothing useful.
  return element.getBoundingClientRect();
}

/** The page's selection as places in blocks' text, in whichever editor it
 *  is, or null when either end is outside a block's text. */
export function selectionPoints(): { anchor: TextPoint; focus: TextPoint } | null {
  const selection = window.getSelection();
  if (!selection?.rangeCount || !selection.anchorNode || !selection.focusNode) return null;
  const point = (node: Node, offset: number): TextPoint | null => {
    const editable = editableFromNode(node);
    const blockId = blockIdForEditable(editable);
    return editable && blockId ? { blockId, offset: rangeToOffset(editable, node, offset) } : null;
  };
  const anchor = point(selection.anchorNode, selection.anchorOffset);
  const focus = point(selection.focusNode, selection.focusOffset);
  return anchor && focus ? { anchor, focus } : null;
}

/** Where a place in `root`'s own blocks is drawn, as a caret's rect, or null
 *  when its block is not drawn there. */
export function pointRect(root: HTMLElement, point: TextPoint): DOMRect | null {
  const editable = editableWithin(root, point.blockId);
  return editable ? collapsedRect(editable, point.offset) : null;
}

/** The rects of the text between two places in `root`'s own blocks, whichever
 *  comes first: none when either block is not drawn there. */
export function rangeRects(root: HTMLElement, a: TextPoint, b: TextPoint): DOMRect[] {
  const from = editableWithin(root, a.blockId);
  const to = editableWithin(root, b.blockId);
  if (!from || !to) return [];
  const start = positionAt(from, a.offset);
  const end = positionAt(to, b.offset);
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  // An end before the start collapses the range onto it: the other way round.
  if (range.collapsed) {
    range.setStart(end.node, end.offset);
    range.setEnd(start.node, start.offset);
  }
  return [...range.getClientRects()];
}

export function caretRect(element: HTMLElement): DOMRect | null {
  const selection = window.getSelection();
  if (!selection?.rangeCount || !element.contains(selection.anchorNode)) return null;
  const range = selection.getRangeAt(0).cloneRange();
  range.collapse(false);
  const rect = range.getBoundingClientRect();
  if (rect.width || rect.height || rect.top) return rect;
  return collapsedRect(element, caretOffset(element));
}

const CARET_SCROLL_MARGIN = 16;

function isScrollableOverflow(value: string): boolean {
  return value === "auto" || value === "scroll" || value === "overlay";
}

/** Accurate viewport rect of the live caret inside `element` without falling
 *  back to the whole element's box (which for tall blocks such as long code
 *  blocks would point at the block's top far above the caret). */
export function caretViewportRect(element: HTMLElement): DOMRect | null {
  if (typeof window === "undefined" || typeof document === "undefined") return null;
  const selection = window.getSelection();
  if (!selection?.rangeCount || !element.contains(selection.focusNode)) return null;
  const range = selection.getRangeAt(0).cloneRange();
  range.collapse(false);
  const direct = range.getClientRects()[0] ?? range.getBoundingClientRect();
  if (direct.height > 0) return direct;

  // In Chromium, a collapsed range on a blank line (`\n\n`) or right before a
  // trailing `<br>` reports an empty rect. Measure the character at the caret
  // or the following sibling element so blank-line carets still resolve cleanly.
  const { startContainer, startOffset } = range;
  if (startContainer.nodeType === Node.TEXT_NODE) {
    const length = startContainer.textContent?.length ?? 0;
    if (startOffset < length) {
      const next = document.createRange();
      next.setStart(startContainer, startOffset);
      next.setEnd(startContainer, startOffset + 1);
      const nextRect = next.getClientRects()[0] ?? next.getBoundingClientRect();
      if (nextRect.height > 0) return nextRect;
    }
    if (startOffset === length && startContainer.nextSibling instanceof Element) {
      const siblingRect = startContainer.nextSibling.getClientRects()[0]
        ?? startContainer.nextSibling.getBoundingClientRect();
      if (siblingRect.height > 0) return siblingRect;
    }
    if (startOffset > 0) {
      const prev = document.createRange();
      prev.setStart(startContainer, startOffset - 1);
      prev.setEnd(startContainer, startOffset);
      const prevRect = prev.getClientRects()[0] ?? prev.getBoundingClientRect();
      if (prevRect.height > 0) return prevRect;
    }
  } else if (startContainer instanceof Element) {
    const child = startContainer.childNodes[startOffset] ?? startContainer.childNodes[startOffset - 1];
    if (child instanceof Element) {
      const childRect = child.getClientRects()[0] ?? child.getBoundingClientRect();
      if (childRect.height > 0) return childRect;
    }
  }
  return null;
}

/** Scrolls only as much as needed to keep the caret inside `element` visible
 *  within its scrollable ancestor(s). Unlike `element.scrollIntoView`, this
 *  never jumps a tall block back to its top when the caret is already visible. */
export function scrollCaretIntoView(element: HTMLElement): boolean {
  const rect = caretViewportRect(element);
  if (!rect) return false;
  for (let current = element.parentElement; current && current !== document.body && current !== document.documentElement; current = current.parentElement) {
    const style = window.getComputedStyle(current);
    if (isScrollableOverflow(style.overflowY) && current.scrollHeight > current.clientHeight + 1) {
      const box = current.getBoundingClientRect();
      const topLimit = box.top + CARET_SCROLL_MARGIN;
      const bottomLimit = box.bottom - CARET_SCROLL_MARGIN;
      if (rect.top < topLimit) {
        current.scrollTop = Math.max(0, current.scrollTop - (topLimit - rect.top));
      } else if (rect.bottom > bottomLimit) {
        current.scrollTop += rect.bottom - bottomLimit;
      }
      break;
    }
  }
  for (let current: HTMLElement | null = element; current && current !== document.body && current !== document.documentElement; current = current.parentElement) {
    const style = window.getComputedStyle(current);
    if (isScrollableOverflow(style.overflowX) && current.scrollWidth > current.clientWidth + 1) {
      const box = current.getBoundingClientRect();
      const leftLimit = box.left + CARET_SCROLL_MARGIN;
      const rightLimit = box.right - CARET_SCROLL_MARGIN;
      if (rect.left < leftLimit) {
        current.scrollLeft = Math.max(0, current.scrollLeft - (leftLimit - rect.left));
      } else if (rect.right > rightLimit) {
        current.scrollLeft += rect.right - rightLimit;
      }
      break;
    }
  }
  return true;
}

const LINE_TOLERANCE = 4;

/** Arrow keys only leave a block from its first or last visual line, so a
 *  wrapped paragraph still navigates line by line inside itself. */
export function caretOnFirstLine(element: HTMLElement): boolean {
  const caret = caretRect(element);
  const first = collapsedRect(element, 0);
  if (!caret || !first) return true;
  return caret.top - first.top < LINE_TOLERANCE;
}

export function caretOnLastLine(element: HTMLElement): boolean {
  const caret = caretRect(element);
  const last = collapsedRect(element, textLength(element));
  if (!caret || !last) return true;
  return last.bottom - caret.bottom < LINE_TOLERANCE;
}

/** Enters a block from above or below at the horizontal position the caret was
 *  already holding, so moving down a column of paragraphs keeps a straight
 *  line instead of snapping to the start of each one. */
export function placeCaretNear(element: HTMLElement, x: number, edge: "top" | "bottom"): void {
  const blocksRoot = blocksRootOf(element);
  if (isEditingHostsSuspended(blocksRoot)) restoreEditingHosts(blocksRoot);
  element.focus({ preventScroll: true });
  const bounds = element.getBoundingClientRect();
  const y = edge === "top" ? bounds.top + 4 : bounds.bottom - 4;
  const clampedX = Math.min(Math.max(x, bounds.left + 1), bounds.right - 1);
  const caret = document.caretPositionFromPoint?.(clampedX, y);
  const selection = window.getSelection();
  if (!selection) return;
  if (caret && element.contains(caret.offsetNode)) {
    const range = document.createRange();
    range.setStart(caret.offsetNode, caret.offset);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
    return;
  }
  focusRange(element, edge === "top" ? 0 : textLength(element));
}

export function selectionRect(): DOMRect | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
  const rect = selection.getRangeAt(0).getBoundingClientRect();
  return rect.width || rect.height ? rect : null;
}
