import { describe, expect, it } from "vitest";
import { normalizeHandleInput, validateHandleInput } from "./handle";

describe("account handle input normalization and validation", () => {
  it("normalizes whitespace, leading @ prefixes, and uppercase letters", () => {
    expect(normalizeHandleInput("  @Alice  ")).toBe("alice");
    expect(normalizeHandleInput("@@User_01.test-x")).toBe("user_01.test-x");
    expect(normalizeHandleInput("bob")).toBe("bob");
  });

  it("accepts valid handles including pasted @handle at max length (40)", () => {
    const maxHandle = `a${"b".repeat(39)}`;
    expect(validateHandleInput(`  @${maxHandle} `, false)).toEqual({ handle: maxHandle });
    expect(validateHandleInput("@Alice_1", true)).toEqual({ handle: "alice_1" });
  });

  it("returns readable errors for invalid handles instead of relying on browser pattern tooltips", () => {
    expect(validateHandleInput("", false).error).toBeTruthy();
    expect(validateHandleInput("@a", false).error).toBeTruthy();
    expect(validateHandleInput("张三", false).error).toContain("不是显示名称");
    expect(validateHandleInput("-alice", true).error).toContain("字母或数字开头");
    expect(validateHandleInput(`a${"b".repeat(40)}`, false).error).toBeTruthy();
  });
});
