import { describe, expect, it } from "vitest";
import type { DatabaseProperty, NotePage } from "../../core/types";
import { evaluateFormula, previewFormula, validateFormula } from "./formula";

const props: DatabaseProperty[] = [
  { id: "p_price", name: "单价", type: "number" },
  { id: "p_qty", name: "数量", type: "number" },
  { id: "p_done", name: "完成", type: "checkbox" },
  { id: "p_due", name: "截止", type: "date" },
  { id: "p_tags", name: "标签", type: "multi_select", options: ["急", "研发"] },
  { id: "p_total", name: "小计", type: "formula", formula: 'prop("单价") * prop("数量")' },
  { id: "p_label", name: "展示", type: "formula", formula: 'concat(prop("Name"), ": ¥", round(prop("小计"), 2))' },
];

const sampleRow = {
  id: "row_1",
  kind: "document",
  title: "GPU 租用",
  parent_id: "db_1",
  created_at: "2026-12-01T08:00:00.000Z",
  updated_at: "2026-12-20T08:00:00.000Z",
  created_by: "Alice",
  updated_by: "Bob",
  properties: {
    p_price: "19.9",
    p_qty: "3",
    p_done: "true",
    p_due: "2026-12-25",
    p_tags: JSON.stringify(["急", "研发"]),
  },
} as unknown as NotePage;

describe("formula engine", () => {
  it("evaluates arithmetic, floating-point normalization, and chained formula references", () => {
    const total = evaluateFormula(sampleRow, props[5], props);
    expect(total.error).toBeUndefined();
    expect(total.value).toBeCloseTo(59.7);
    expect(total.text).toBe("59.7");

    const label = evaluateFormula(sampleRow, props[6], props);
    expect(label.error).toBeUndefined();
    expect(label.text).toBe("GPU 租用: ¥59.7");

    const fp = previewFormula("0.1 + 0.2", sampleRow, props);
    expect(fp.text).toBe("0.3");
  });

  it("supports conditionals, ternary, boolean logic, and text helpers", () => {
    const res1 = previewFormula('if(prop("完成") and prop("数量") >= 3, "达标", "未达标")', sampleRow, props);
    expect(res1.text).toBe("达标");

    const res2 = previewFormula('contains(prop("标签"), "急") ? "优先" : "普通"', sampleRow, props);
    expect(res2.text).toBe("优先");

    const res3 = previewFormula('empty(prop("不存在"))', sampleRow, props);
    expect(res3.value).toBe(true);
    expect(res3.text).toBe("true");
  });

  it("supports dateBetween, dateAdd, and formatDate deterministically", () => {
    const fixedNow = new Date("2026-12-22T00:00:00.000Z");
    const daysLeft = previewFormula('dateBetween(prop("截止"), today(), "days")', sampleRow, props, undefined, fixedNow);
    expect(daysLeft.value).toBe(3);
    expect(daysLeft.text).toBe("3");

    const added = previewFormula('dateAdd(prop("截止"), 7, "days")', sampleRow, props, undefined, fixedNow);
    expect(added.text).toBe("2027-01-01");

    const formatted = previewFormula('formatDate(prop("截止"), "YYYY/MM/DD")', sampleRow, props, undefined, fixedNow);
    expect(formatted.text).toBe("2026/12/25");
  });

  it("guards against division by zero, syntax errors, and cyclic references", () => {
    const divZero = previewFormula("10 / 0", sampleRow, props);
    expect(divZero.error).toBeUndefined();
    expect(divZero.value).toBeNull();
    expect(divZero.text).toBe("");

    expect(validateFormula("1 + (2 * 3").ok).toBe(false);
    expect(validateFormula('prop("单价") * 2').ok).toBe(true);

    const cyclic: DatabaseProperty[] = [
      { id: "f1", name: "A", type: "formula", formula: 'prop("B") + 1' },
      { id: "f2", name: "B", type: "formula", formula: 'prop("A") + 1' },
    ];
    const res = evaluateFormula(sampleRow, cyclic[0], cyclic);
    expect(res.error).toContain("循环引用");
  });
});
