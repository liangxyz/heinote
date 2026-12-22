import { describe, expect, it } from "vitest";
import { invalidateEditableHtml, writeEditableHtml } from "./editable-dom";

interface MockNode {
  firstChild: object | null;
  parentElement: MockNode | null;
  scrollTop: number;
  scrollLeft: number;
  innerHTML: string;
  writes: number;
  scrollReads: number;
}

function makeMockElement(options: {
  hasChild?: boolean;
  parent?: MockNode | null;
  scrollTop?: number;
  scrollLeft?: number;
  clampOnWrite?: boolean;
} = {}): MockNode {
  let html = options.hasChild ? "<span>old</span>" : "";
  let top = options.scrollTop ?? 0;
  let left = options.scrollLeft ?? 0;
  const node: MockNode = {
    firstChild: options.hasChild ? {} : null,
    parentElement: options.parent ?? null,
    writes: 0,
    scrollReads: 0,
    get scrollTop() {
      node.scrollReads += 1;
      return top;
    },
    set scrollTop(value: number) {
      top = value;
    },
    get scrollLeft() {
      return left;
    },
    set scrollLeft(value: number) {
      left = value;
    },
    get innerHTML() {
      return html;
    },
    set innerHTML(value: string) {
      node.writes += 1;
      html = value;
      node.firstChild = value ? {} : null;
      if (options.clampOnWrite) {
        // Simulate WebKit clamping ancestor & self scroll offsets mid-innerHTML.
        top = 0;
        left = 0;
        let cur = node.parentElement;
        while (cur) {
          cur.scrollTop = 0;
          cur.scrollLeft = 0;
          cur = cur.parentElement;
        }
      }
    },
  };
  return node;
}

describe("writeEditableHtml", () => {
  it("deduplicates identical writes until content changes, force is set, or invalidated", () => {
    const el = makeMockElement({ hasChild: false });

    expect(writeEditableHtml(el as unknown as HTMLElement, "<span>SELECT</span>")).toBe(true);
    expect(el.writes).toBe(1);
    expect(el.innerHTML).toBe("<span>SELECT</span>");

    // Second identical write (e.g. parent useDocumentFocusSync after InlineEditor) is skipped.
    expect(writeEditableHtml(el as unknown as HTMLElement, "<span>SELECT</span>")).toBe(false);
    expect(el.writes).toBe(1);

    // Changing HTML writes again.
    expect(writeEditableHtml(el as unknown as HTMLElement, "<span>SELECT 1</span>")).toBe(true);
    expect(el.writes).toBe(2);

    // Native input invalidation clears the cache so the same HTML can be rewritten.
    invalidateEditableHtml(el as unknown as HTMLElement);
    expect(writeEditableHtml(el as unknown as HTMLElement, "<span>SELECT 1</span>")).toBe(true);
    expect(el.writes).toBe(3);

    // Explicit force bypasses the cache.
    expect(writeEditableHtml(el as unknown as HTMLElement, "<span>SELECT 1</span>", { force: true })).toBe(true);
    expect(el.writes).toBe(4);

    // Null/undefined invalidation is a safe no-op.
    invalidateEditableHtml(null);
    invalidateEditableHtml(undefined);
  });

  it("preserves and restores ancestor scrollTop and self scrollLeft if innerHTML clamps them", () => {
    const scroller = makeMockElement({ scrollTop: 17045, scrollLeft: 0 });
    const wrapper = makeMockElement({ parent: scroller });
    const code = makeMockElement({
      hasChild: true,
      parent: wrapper,
      scrollLeft: 180,
      clampOnWrite: true,
    });

    expect(writeEditableHtml(code as unknown as HTMLElement, "<span>SELECT</span>\n\n")).toBe(true);
    expect(code.writes).toBe(1);
    expect(scroller.scrollTop).toBe(17045);
    expect(code.scrollLeft).toBe(180);
  });

  it("skips reading scroll offsets on initial empty mount to avoid layout thrashing", () => {
    const scroller = makeMockElement({ scrollTop: 500 });
    const emptyBlock = makeMockElement({ hasChild: false, parent: scroller });

    expect(writeEditableHtml(emptyBlock as unknown as HTMLElement, "hello")).toBe(true);
    expect(scroller.scrollReads).toBe(0);
    expect(emptyBlock.scrollReads).toBe(0);
  });
});
