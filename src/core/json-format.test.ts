import { describe, expect, it } from "vitest";
import { isFormattableJson, MAX_JSON_FORMAT_LENGTH, tryFormatJson } from "./json-format";

const SAMPLE_HTML_AND_URL =
  '{"query":[],"body":{"title":"测试版本1","content":"<div>测试测试</div><div>测试测试</div><div><font color=\\"#ff3849\\">测试测试测试测试</font></div><div><b>测试测试</b></div><div><i>测试测试</i></div><div><u>测试测试</u></div>","version":"1.0.1","channel":1,"enabled":1,"force_update":0,"download_url":"https://evcharge.hainancce.com:8100/hncce_supervise_front/#/orgInfo/orgAccess?userId=a7dff3bc4b6b4753b51f221247cd94d6","id":1}}';

const SAMPLE_UNICODE_ZH =
  '{"msg":"\\u6d4b\\u8bd5\\u4e2d\\u6587","nested":{"arr":["\\u5c0f\\u9ed1\\u7b14\\u8bb0",1,true]}}';

describe("json-format", () => {
  it("formats nested JSON with embedded HTML, escaped quotes, and URL intact", () => {
    const formatted = tryFormatJson(SAMPLE_HTML_AND_URL);
    expect(formatted).not.toBeNull();
    expect(JSON.parse(formatted!)).toEqual(JSON.parse(SAMPLE_HTML_AND_URL));
    expect(formatted).toContain('  "body": {');
    expect(formatted).toContain('color=\\"#ff3849\\"');
    expect(formatted).toContain("https://evcharge.hainancce.com:8100/hncce_supervise_front/#/orgInfo/orgAccess?userId=a7dff3bc4b6b4753b51f221247cd94d6");
  });

  it("decodes \\uXXXX escaped Chinese into readable UTF-8 text", () => {
    const formatted = tryFormatJson(SAMPLE_UNICODE_ZH);
    expect(formatted).toBe(
      JSON.stringify(
        {
          msg: "测试中文",
          nested: { arr: ["小黑笔记", 1, true] },
        },
        null,
        2,
      ),
    );
    expect(formatted).toContain('"msg": "测试中文"');
    expect(formatted).toContain('"小黑笔记"');
  });

  it("preserves URL percent-encoding and formats JSON arrays with surrounding whitespace", () => {
    const input = '  [{"url":"https://example.com/search?q=%E4%B8%AD%E6%96%87&a=1","label":"\\u6807\\u7b7e"}]  ';
    const formatted = tryFormatJson(input);
    expect(formatted).toBe(
      JSON.stringify(
        [{ url: "https://example.com/search?q=%E4%B8%AD%E6%96%87&a=1", label: "标签" }],
        null,
        2,
      ),
    );
  });

  it("rejects primitives, plain text, malformed JSON, and oversized inputs", () => {
    const rejected = [
      "",
      "   \n\t  ",
      "hello world",
      "12345",
      "-3.14",
      "true",
      "false",
      "null",
      '"just a quoted string"',
      "{not valid json}",
      '{"unclosed": 1',
      "[1, 2,]",
      "{a: 1}",
      `{"big":"${"a".repeat(MAX_JSON_FORMAT_LENGTH)}"}`,
    ];
    for (const sample of rejected) {
      expect(tryFormatJson(sample), sample.slice(0, 40)).toBeNull();
      expect(isFormattableJson(sample), sample.slice(0, 40)).toBe(false);
    }
  });
});
