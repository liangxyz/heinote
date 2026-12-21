import { describe, expect, it } from "vitest";
import type { NotePage } from "../../core/types";
import {
  canCreateOption,
  createOptionWithValue,
  MAX_SELECT_OPTIONS,
  matchingOption,
  pickOptionColor,
} from "./option-create";

function makePages(type: "select" | "multi_select", options: string[] = [], optionColors?: Record<string, string>) {
  const db = {
    id: "db_1",
    kind: "database",
    title: "Tasks",
    parent_id: "root",
    database: {
      properties: [
        {
          id: "prop_tag",
          name: "标签",
          type,
          options,
          ...(optionColors ? { option_colors: optionColors } : {}),
        },
      ],
      views: [{ id: "view_1", name: "Table", kind: "table" }],
    },
  } as unknown as NotePage;
  const row = {
    id: "row_1",
    kind: "document",
    title: "Item 1",
    parent_id: "db_1",
    properties: type === "multi_select" ? { prop_tag: JSON.stringify(["已有"]) } : {},
  } as unknown as NotePage;
  return { pages: { db_1: db, row_1: row }, db, row };
}

describe("option-create", () => {
  it("cycles palette and avoids duplicating the previous option color", () => {
    expect(pickOptionColor({ options: [] })).toBe("blue");
    expect(pickOptionColor({ options: ["A"], option_colors: { A: "green" } })).toBe("orange");
    expect(pickOptionColor({ options: ["A"], option_colors: { A: "blue" } })).toBe("green");
  });

  it("enforces case-insensitive uniqueness and max cap", () => {
    expect(matchingOption({ options: ["Urgent", "Docs"] }, "  urgent ")).toBe("Urgent");
    expect(matchingOption({ options: ["Urgent"] }, "Backend")).toBeNull();
    expect(canCreateOption({ options: ["Urgent"] }, "urgent")).toBe(false);
    expect(canCreateOption({ options: ["Urgent"] }, "  ")).toBe(false);
    expect(canCreateOption({ options: ["Urgent"] }, "Backend")).toBe(true);

    const full = Array.from({ length: MAX_SELECT_OPTIONS }, (_, i) => `Opt ${i}`);
    expect(canCreateOption({ options: full }, "One more")).toBe(false);
  });

  it("atomically adds option with color and assigns select value", () => {
    const { pages, row } = makePages("select", ["P0"], { P0: "red" });
    const created = createOptionWithValue(pages, "Alice", "db_1", row, "prop_tag", "  P1 ", "");
    expect(created).not.toBeNull();
    expect(created!.option).toBe("P1");
    expect(created!.nextValue).toBe("P1");
    const prop = created!.config.properties[0];
    expect(prop.options).toEqual(["P0", "P1"]);
    expect(prop.option_colors?.P1).toBe(created!.color);
    expect(created!.mutations.some((m) => m.type === "set" && m.path.join(".") === "pages.db_1.database")).toBe(true);
    expect(created!.mutations.some((m) => m.type === "set" && m.path.join(".") === "pages.row_1.properties")).toBe(true);
  });

  it("appends newly created option to multi_select value", () => {
    const { pages, row } = makePages("multi_select", ["已有"], { 已有: "blue" });
    const created = createOptionWithValue(pages, "Alice", "db_1", row, "prop_tag", "急件", row.properties?.prop_tag ?? "");
    expect(created).not.toBeNull();
    expect(created!.option).toBe("急件");
    expect(JSON.parse(created!.nextValue)).toEqual(["已有", "急件"]);
    expect(created!.config.properties[0].options).toContain("急件");
    expect(created!.mutations.some((m) => m.type === "set" && m.path.join(".") === "pages.db_1.database")).toBe(true);
    expect(created!.mutations.some((m) => m.type === "set" && m.path.join(".") === "pages.row_1.properties")).toBe(true);
  });

  it("rejects duplicate names regardless of case", () => {
    const { pages, row } = makePages("select", ["Frontend"]);
    expect(createOptionWithValue(pages, "Alice", "db_1", row, "prop_tag", "frontend", "")).toBeNull();
  });
});
