const writtenEditableHtml = new WeakMap<HTMLElement, string>();

/** Marks an editable element's DOM as natively mutated (typing, IME, mention
 *  repaint) so the next `writeEditableHtml` call will not assume the element
 *  still matches the previously written markup. */
export function invalidateEditableHtml(element: HTMLElement | null | undefined): void {
  if (element) writtenEditableHtml.delete(element);
}

/** Writes `html` into an editable host while preserving ancestor and self
 *  scroll offsets.
 *
 *  In WebKit / WKWebView, replacing `innerHTML` on a tall focused
 *  `contenteditable` (such as a multi-hundred-line code block) while a style
 *  invalidation is pending elsewhere in the document causes WebKit to flush
 *  layout mid-replacement after removing children and before inserting the new
 *  ones, temporarily collapsing the scroll container and clamping `scrollTop`
 *  (and `scrollLeft`) back to `0`. Reading scroll offsets beforehand flushes
 *  any pending layout cleanly, and restoring them afterwards guarantees no
 *  scroll jump. Redundant identical writes in the same clean DOM state (e.g.
 *  child `InlineEditor` followed by parent `useDocumentFocusSync`) are skipped. */
export function writeEditableHtml(
  element: HTMLElement,
  html: string,
  options?: { force?: boolean },
): boolean {
  if (!options?.force && writtenEditableHtml.get(element) === html) return false;
  const savedScrolls: Array<{ node: HTMLElement; top: number; left: number }> = [];
  if (element.firstChild !== null) {
    for (let cur: HTMLElement | null = element; cur; cur = cur.parentElement) {
      const top = cur.scrollTop;
      const left = cur.scrollLeft;
      if (top !== 0 || left !== 0) savedScrolls.push({ node: cur, top, left });
    }
  }
  element.innerHTML = html;
  writtenEditableHtml.set(element, html);
  for (const { node, top, left } of savedScrolls) {
    if (node.scrollTop !== top) node.scrollTop = top;
    if (node.scrollLeft !== left) node.scrollLeft = left;
  }
  return true;
}
