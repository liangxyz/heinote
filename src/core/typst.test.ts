import { describe, expect, it } from "vitest";
import {
  createTypstSourceBlock,
  DEFAULT_TYPST_MAIN_FILE,
  DEFAULT_TYPST_STARTER,
  extractTypstTitle,
  normalizeTypstPath,
  normalizeTypstSourceName,
  typstAttachmentBlocks,
  typstAttachmentSnippet,
  typstAttachmentVirtualPath,
  typstMainSourceText,
  typstPageToMarkdown,
  typstSourceBlocks,
  typstSourceName,
  uniqueTypstPath,
} from "./typst";
import { highlightTypstLine, parseTypstDiagnostics, parseTypstError } from "../features/editor/typst/typst-highlight";
import type { BlockTree } from "./types";

describe("core/typst helpers", () => {
  it("sanitizes virtual paths and blocks path traversal segments", () => {
    expect(normalizeTypstPath("/assets/../img/./arch.png")).toBe("assets/img/arch.png");
    expect(normalizeTypstPath("..\\..\\etc\\passwd")).toBe("etc/passwd");
    expect(normalizeTypstPath("   ", "fallback.typ")).toBe("fallback.typ");
    expect(normalizeTypstSourceName("template")).toBe("template.typ");
    expect(normalizeTypstSourceName("sub/chapter.TYP")).toBe("sub/chapter.TYP");
  });

  it("orders main.typ first and exposes attachments cleanly", () => {
    const main = createTypstSourceBlock("b2", "= 标题\n正文", DEFAULT_TYPST_MAIN_FILE, 2048);
    const mod = createTypstSourceBlock("b1", "#let x = 1", "template.typ", 1024);
    const img = {
      id: "b3",
      kind: "file" as const,
      parent_id: null,
      order: 3072,
      name: "assets/arch.png",
      file: { path: "files/p/arch.png", owner: "u1", name: "arch.png", size: 120, type: "image/png" },
      content: [],
    };
    const tree: BlockTree = { by_id: { b1: mod, b2: main, b3: img } };

    const sources = typstSourceBlocks(tree);
    expect(sources.map((b) => b.id)).toEqual(["b2", "b1"]);
    expect(typstSourceName(sources[0], 0)).toBe("main.typ");
    expect(typstSourceName(sources[1], 1)).toBe("template.typ");
    expect(typstMainSourceText({ block_tree: tree })).toBe("= 标题\n正文");

    const atts = typstAttachmentBlocks(tree);
    expect(atts).toHaveLength(1);
    expect(typstAttachmentVirtualPath(atts[0])).toBe("assets/arch.png");

    const md = typstPageToMarkdown({ block_tree: tree });
    expect(md).toContain("<!-- main.typ -->");
    expect(md).toContain("<!-- template.typ -->");
    expect(md).toContain("```typst");
  });

  it("generates appropriate insertion snippets and deduplicates paths", () => {
    expect(typstAttachmentSnippet("assets/a.png", "image/png")).toContain('#image("assets/a.png"');
    expect(typstAttachmentSnippet("data/m.csv")).toContain('csv("data/m.csv")');
    expect(typstAttachmentSnippet("data/m.json")).toContain('json("data/m.json")');
    expect(typstAttachmentSnippet("refs.bib")).toContain('#bibliography("refs.bib")');
    expect(typstAttachmentSnippet("template.typ")).toContain('#import "template.typ": *');
    expect(uniqueTypstPath("arch.png", ["arch.png", "arch-2.png"])).toBe("arch-3.png");
  });

  it("highlights Typst lines safely and parses compiler diagnostics", () => {
    const html = highlightTypstLine('#set text(size: 10pt) // <script>alert(1)</script>');
    expect(html).not.toContain("<script>");
    expect(html).toContain("typst-tok-keyword");

    const parsed = parseTypstDiagnostics(["/main.typ:14:28-14:30: error: unclosed delimiter"]);
    expect(parsed).toEqual([{ file: "main.typ", line: 14, column: 28, severity: "error", message: "unclosed delimiter" }]);

    const err = parseTypstError(new Error('SourceDiagnostic { severity: Error, message: "no font could be found" }'));
    expect(err.message).toBe("no font could be found");
  });

  it("extracts human-readable title from Typst source instead of #set preamble", () => {
    expect(extractTypstTitle(DEFAULT_TYPST_STARTER)).toBe("未命名 Typst 文档");
    expect(extractTypstTitle('#set page(paper: "a4")\n= 性能验收报告\n正文')).toBe("性能验收报告");
    expect(extractTypstTitle('#let title = "Q4 技术简报"\n= 引言')).toBe("Q4 技术简报");
  });
});
