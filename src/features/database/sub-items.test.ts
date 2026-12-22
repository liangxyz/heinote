import { describe, expect, it } from "vitest";
import type { DatabaseConfig, NotePage } from "../../core/types";
import {
  buildSubItemRows,
  disableSubItems,
  enableSubItems,
  resolveSubItems,
  subItemDescendants,
} from "./sub-items";

function makeRow(id: string, parentPropId?: string, parentId?: string): NotePage {
  return {
    id,
    kind: "document",
    title: id,
    parent_id: "db_1",
    properties: parentPropId && parentId ? { [parentPropId]: JSON.stringify([parentId]) } : {},
  } as unknown as NotePage;
}

describe("sub-items", () => {
  it("enables paired self-relation columns, disables cleanly, and reuses them on re-enable", () => {
    let seq = 0;
    const base: DatabaseConfig = {
      properties: [{ id: "prop_status", name: "状态", type: "status" }],
      views: [{ id: "v1", name: "Table", kind: "table" }],
    };

    const enabled = enableSubItems(base, "db_1", () => `prop_${++seq}`);
    expect(enabled.parentPropertyId).toBe("prop_1");
    expect(enabled.config.sub_items_parent).toBe("prop_1");
    expect(enabled.config.properties).toHaveLength(3);

    const resolved = resolveSubItems(enabled.config, "db_1");
    expect(resolved?.parentProp.id).toBe("prop_1");
    expect(resolved?.parentProp.relation_database).toBe("db_1");
    expect(resolved?.parentProp.relation_limit).toBe("1");
    expect(resolved?.parentProp.relation_two_way).toBe(true);
    expect(resolved?.subProp?.relation_origin).toBe("prop_1");

    const disabled = disableSubItems(enabled.config);
    expect(disabled.sub_items_parent).toBeUndefined();
    expect(resolveSubItems(disabled, "db_1")).toBeNull();
    expect(disabled.properties).toHaveLength(3);

    const reenabled = enableSubItems(disabled, "db_1", () => `prop_${++seq}`);
    expect(reenabled.parentPropertyId).toBe("prop_1");
    expect(reenabled.config.properties).toHaveLength(3);
  });

  it("builds depth-first tree rows, hides collapsed subtrees, and promotes filtered orphans", () => {
    const rows = [
      makeRow("a"),
      makeRow("a1", "p", "a"),
      makeRow("a1_1", "p", "a1"),
      makeRow("a2", "p", "a"),
      makeRow("orphan", "p", "missing_parent"),
    ];

    const expanded = buildSubItemRows(rows, "p", new Set());
    expect(expanded.map((entry) => [entry.row.id, entry.depth, entry.childCount])).toEqual([
      ["a", 0, 2],
      ["a1", 1, 1],
      ["a1_1", 2, 0],
      ["a2", 1, 0],
      ["orphan", 0, 0],
    ]);

    const collapsed = buildSubItemRows(rows, "p", new Set(["a1"]));
    expect(collapsed.map((entry) => [entry.row.id, entry.depth, entry.collapsed])).toEqual([
      ["a", 0, false],
      ["a1", 1, true],
      ["a2", 1, false],
      ["orphan", 0, false],
    ]);
  });

  it("breaks cycles safely without looping or dropping rows", () => {
    const rows = [
      makeRow("x", "p", "y"),
      makeRow("y", "p", "x"),
      makeRow("self", "p", "self"),
    ];
    const tree = buildSubItemRows(rows, "p", new Set());
    expect(tree.map((entry) => entry.row.id).sort()).toEqual(["self", "x", "y"]);
    expect(tree).toHaveLength(3);
  });

  it("computes self + descendants set for cycle prevention in pickers", () => {
    const rows = [
      makeRow("a"),
      makeRow("b", "p", "a"),
      makeRow("c", "p", "b"),
      makeRow("d"),
    ];
    const blocked = subItemDescendants(rows, "a", "p");
    expect([...blocked].sort()).toEqual(["a", "b", "c"]);
    expect(blocked.has("d")).toBe(false);
  });
});
