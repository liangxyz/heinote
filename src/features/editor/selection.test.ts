import { afterEach, describe, expect, it } from "vitest";
import { isEditingHostsSuspended, restoreEditingHosts, suspendEditingHosts } from "./selection";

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

afterEach(() => {
  if (originalDocument === undefined) {
    delete (globalThis as { document?: unknown }).document;
  } else {
    (globalThis as { document?: unknown }).document = originalDocument;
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
