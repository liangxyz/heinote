import { afterEach, describe, expect, it } from "vitest";
import { isEditingHostsSuspended, restoreEditingHosts, scrollCaretIntoView, suspendEditingHosts } from "./selection";

type FakeElement = {
  attrs: Map<string, string>;
  dataset: Record<string, string | undefined>;
  ownerRoot: FakeElement;
  blurred: number;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
  closest(selector: string): FakeElement | null;
  blur(): void;
  querySelectorAll(selector: string): FakeElement[];
};

function makeFakeRoot(children: FakeElement[] = []): FakeElement {
  const attrs = new Map<string, string>();
  const root: FakeElement = {
    attrs,
    dataset: {},
    ownerRoot: null as unknown as FakeElement,
    blurred: 0,
    getAttribute: (name) => attrs.get(name) ?? null,
    setAttribute: (name, value) => { attrs.set(name, value); },
    removeAttribute: (name) => { attrs.delete(name); },
    hasAttribute: (name) => attrs.has(name),
    closest: () => root,
    blur: () => { root.blurred += 1; },
    querySelectorAll: (selector) => {
      if (selector === '.block__editable[contenteditable="true"]') {
        return children.filter((child) => child.getAttribute("contenteditable") === "true");
      }
      if (selector === "[data-cross-block-suspended]") {
        return children.filter((child) => child.hasAttribute("data-cross-block-suspended"));
      }
      return children;
    },
  };
  root.ownerRoot = root;
  return root;
}

function makeEditable(
  ownerRoot: FakeElement,
  initial: { contenteditable: "true" | "false"; wantEditable?: "true" | "false" },
): FakeElement {
  const attrs = new Map<string, string>([["contenteditable", initial.contenteditable]]);
  if (initial.wantEditable) attrs.set("data-want-editable", initial.wantEditable);
  const el: FakeElement = {
    attrs,
    dataset: {},
    ownerRoot,
    blurred: 0,
    getAttribute: (name) => attrs.get(name) ?? null,
    setAttribute: (name, value) => { attrs.set(name, value); },
    removeAttribute: (name) => { attrs.delete(name); },
    hasAttribute: (name) => attrs.has(name),
    closest: () => ownerRoot,
    blur: () => { el.blurred += 1; },
    querySelectorAll: () => [],
  };
  return el;
}

const originalDocument = globalThis.document;
const originalWindow = globalThis.window;

afterEach(() => {
  if (originalDocument === undefined) {
    delete (globalThis as { document?: unknown }).document;
  } else {
    (globalThis as { document?: unknown }).document = originalDocument;
  }
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

describe("cross-block editing host suspension", () => {
  it("suspends only owned editable hosts, blurs active host, sets temporary tabindex, and restores cleanly", () => {
    const nestedRoot = makeFakeRoot();
    const rootChildren: FakeElement[] = [];
    const root = makeFakeRoot(rootChildren);
    const ownedA = makeEditable(root, { contenteditable: "true", wantEditable: "true" });
    const ownedB = makeEditable(root, { contenteditable: "true", wantEditable: "true" });
    const ownedReadOnly = makeEditable(root, { contenteditable: "false", wantEditable: "false" });
    const nestedEditable = makeEditable(nestedRoot, { contenteditable: "true", wantEditable: "true" });
    rootChildren.push(ownedA, ownedB, ownedReadOnly, nestedEditable);

    (globalThis as { document?: unknown }).document = { activeElement: ownedA };

    expect(isEditingHostsSuspended(root as unknown as HTMLElement)).toBe(false);
    expect(suspendEditingHosts(root as unknown as HTMLElement)).toBe(true);
    expect(isEditingHostsSuspended(root as unknown as HTMLElement)).toBe(true);

    expect(ownedA.blurred).toBe(1);
    expect(ownedA.getAttribute("contenteditable")).toBe("false");
    expect(ownedB.getAttribute("contenteditable")).toBe("false");
    expect(ownedA.getAttribute("data-cross-block-suspended")).toBe("true");
    expect(ownedB.getAttribute("data-cross-block-suspended")).toBe("true");
    // Read-only / browse-mode blocks and nested mount editors remain untouched.
    expect(ownedReadOnly.hasAttribute("data-cross-block-suspended")).toBe(false);
    expect(nestedEditable.getAttribute("contenteditable")).toBe("true");
    expect(nestedEditable.hasAttribute("data-cross-block-suspended")).toBe(false);
    // Temporary tabindex is added only while suspended.
    expect(root.getAttribute("tabindex")).toBe("-1");

    restoreEditingHosts(root as unknown as HTMLElement);
    expect(isEditingHostsSuspended(root as unknown as HTMLElement)).toBe(false);
    expect(ownedA.getAttribute("contenteditable")).toBe("true");
    expect(ownedB.getAttribute("contenteditable")).toBe("true");
    expect(ownedA.hasAttribute("data-cross-block-suspended")).toBe(false);
    expect(ownedB.hasAttribute("data-cross-block-suspended")).toBe(false);
    expect(ownedReadOnly.getAttribute("contenteditable")).toBe("false");
    expect(root.hasAttribute("tabindex")).toBe(false);
  });

  it("honors React data-want-editable changes that occur while hosts are suspended", () => {
    const rootChildren: FakeElement[] = [];
    const root = makeFakeRoot(rootChildren);
    const blockA = makeEditable(root, { contenteditable: "true", wantEditable: "true" });
    const blockB = makeEditable(root, { contenteditable: "true", wantEditable: "true" });
    rootChildren.push(blockA, blockB);
    (globalThis as { document?: unknown }).document = { activeElement: null };

    expect(suspendEditingHosts(root as unknown as HTMLElement)).toBe(true);
    // Simulate React switching the surface to readOnly / mobile browse mode mid-selection.
    blockA.setAttribute("data-want-editable", "false");
    blockB.setAttribute("data-want-editable", "false");

    restoreEditingHosts(root as unknown as HTMLElement);
    expect(blockA.getAttribute("contenteditable")).toBe("false");
    expect(blockB.getAttribute("contenteditable")).toBe("false");
  });

  it("is a no-op on surfaces with no editable hosts (read-only / mobile browse mode)", () => {
    const rootChildren: FakeElement[] = [];
    const root = makeFakeRoot(rootChildren);
    const browseA = makeEditable(root, { contenteditable: "false", wantEditable: "false" });
    rootChildren.push(browseA);
    (globalThis as { document?: unknown }).document = { activeElement: null };

    expect(suspendEditingHosts(root as unknown as HTMLElement)).toBe(false);
    expect(isEditingHostsSuspended(root as unknown as HTMLElement)).toBe(false);
    expect(root.hasAttribute("tabindex")).toBe(false);
  });

  it("force-suspends newly mounted blocks while already in cross-block selection", () => {
    const rootChildren: FakeElement[] = [];
    const root = makeFakeRoot(rootChildren);
    const first = makeEditable(root, { contenteditable: "true", wantEditable: "true" });
    rootChildren.push(first);
    (globalThis as { document?: unknown }).document = { activeElement: null };

    expect(suspendEditingHosts(root as unknown as HTMLElement)).toBe(true);
    const newlyMounted = makeEditable(root, { contenteditable: "true", wantEditable: "true" });
    rootChildren.push(newlyMounted);

    // Without force, already-suspended surfaces fast-path in O(1).
    expect(suspendEditingHosts(root as unknown as HTMLElement)).toBe(true);
    expect(newlyMounted.getAttribute("contenteditable")).toBe("true");

    // With force, newly mounted blocks are suspended too.
    expect(suspendEditingHosts(root as unknown as HTMLElement, { force: true })).toBe(true);
    expect(newlyMounted.getAttribute("contenteditable")).toBe("false");

    restoreEditingHosts(root as unknown as HTMLElement);
    expect(first.getAttribute("contenteditable")).toBe("true");
    expect(newlyMounted.getAttribute("contenteditable")).toBe("true");
  });
});

describe("scrollCaretIntoView", () => {
  function setupCaretEnv(options: {
    caretRect: { top: number; bottom: number; left: number; right: number; height: number; width: number };
    scrollerRect: { top: number; bottom: number; left: number; right: number };
    scrollTop: number;
    scrollHeight?: number;
    clientHeight?: number;
    codeScrollLeft?: number;
    codeScrollWidth?: number;
    codeClientWidth?: number;
  }) {
    const body = { parentElement: null };
    const scroller = {
      parentElement: body,
      scrollTop: options.scrollTop,
      scrollLeft: 0,
      scrollHeight: options.scrollHeight ?? 18000,
      clientHeight: options.clientHeight ?? 800,
      scrollWidth: 800,
      clientWidth: 800,
      style: { overflowY: "auto", overflowX: "hidden" },
      getBoundingClientRect: () => options.scrollerRect,
    };
    const code = {
      parentElement: scroller,
      scrollTop: 0,
      scrollLeft: options.codeScrollLeft ?? 0,
      scrollHeight: 17500,
      clientHeight: 17500,
      scrollWidth: options.codeScrollWidth ?? 800,
      clientWidth: options.codeClientWidth ?? 800,
      style: { overflowY: "visible", overflowX: "auto" },
      getBoundingClientRect: () => ({ top: -16000, bottom: 1500, left: 100, right: 900, height: 17500, width: 800 }),
      contains: (node: unknown) => node === textNode,
    };
    const textNode = { nodeType: 3, textContent: "SELECT 1;\n\n" };
    const range = {
      startContainer: textNode,
      startOffset: 10,
      cloneRange: () => range,
      collapse: () => undefined,
      getClientRects: () => (options.caretRect.height > 0 ? [options.caretRect] : []),
      getBoundingClientRect: () => options.caretRect,
    };
    (globalThis as { document?: unknown }).document = { body, documentElement: {} };
    (globalThis as { window?: unknown }).window = {
      getSelection: () => ({ rangeCount: 1, focusNode: textNode, getRangeAt: () => range }),
      getComputedStyle: (el: { style?: { overflowY?: string; overflowX?: string } }) => el.style ?? { overflowY: "visible", overflowX: "visible" },
    };
    return { scroller, code };
  }

  it("keeps scrollTop untouched when the caret inside a tall block is already visible", () => {
    const { scroller, code } = setupCaretEnv({
      caretRect: { top: 420, bottom: 440, left: 140, right: 142, height: 20, width: 2 },
      scrollerRect: { top: 44, bottom: 844, left: 0, right: 1280 },
      scrollTop: 17045,
    });

    expect(scrollCaretIntoView(code as unknown as HTMLElement)).toBe(true);
    expect(scroller.scrollTop).toBe(17045);
  });

  it("scrolls minimally down when the caret moves below the scrollport bottom", () => {
    const { scroller, code } = setupCaretEnv({
      caretRect: { top: 836, bottom: 858, left: 140, right: 142, height: 22, width: 2 },
      scrollerRect: { top: 44, bottom: 844, left: 0, right: 1280 },
      scrollTop: 17045,
    });

    expect(scrollCaretIntoView(code as unknown as HTMLElement)).toBe(true);
    expect(scroller.scrollTop).toBe(17045 + (858 - (844 - 16)));
  });

  it("scrolls minimally up when the caret is above the scrollport top (e.g. Undo/Redo)", () => {
    const { scroller, code } = setupCaretEnv({
      caretRect: { top: -120, bottom: -100, left: 140, right: 142, height: 20, width: 2 },
      scrollerRect: { top: 44, bottom: 844, left: 0, right: 1280 },
      scrollTop: 8000,
    });

    expect(scrollCaretIntoView(code as unknown as HTMLElement)).toBe(true);
    expect(scroller.scrollTop).toBe(8000 - ((44 + 16) - (-120)));
  });

  it("returns false when no live selection rect exists so callers can fall back safely", () => {
    (globalThis as { document?: unknown }).document = { body: {}, documentElement: {} };
    (globalThis as { window?: unknown }).window = {
      getSelection: () => ({ rangeCount: 0 }),
      getComputedStyle: () => ({ overflowY: "visible", overflowX: "visible" }),
    };
    const empty = { contains: () => false };
    expect(scrollCaretIntoView(empty as unknown as HTMLElement)).toBe(false);
  });
});
