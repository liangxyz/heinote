import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { codeLanguage, codeHtml } from "./code-highlight";
import { markdownShortcut } from "./adapters";
import { blockTreeToMarkdown } from "../../core/export-markdown";
import { markdownToBlockTree } from "../../core/markdown-blocks";
import { ReaderBlocks, type ReaderContext } from "../share/reader";

/* Mermaid blocks are code blocks: the language round-trips through fences
   and imports, and the source itself stays escaped plain text — the
   diagram is a rendering of it, never stored markup. */

const readerContext: ReaderContext = {
  pages: new Map(),
  pageHref: (id) => `#${id}`,
  fileHref: (file) => `#file:${file.path}`,
  unresolvedPageLabel: "未找到页面",
};

describe("mermaid code blocks", () => {
  it("names mermaid its own language", () => {
    expect(codeLanguage("mermaid").id).toBe("mermaid");
    expect(codeLanguage("mermaid").grammar).toBeUndefined();
  });

  it("turns a ```mermaid fence into a mermaid code block", () => {
    expect(markdownShortcut("```mermaid")).toEqual({ kind: "code", language: "mermaid" });
    expect(markdownShortcut("```unknownlang")).toEqual({ kind: "code", language: "plain text" });
  });

  it("escapes diagram source as code text", () => {
    const html = codeHtml('flowchart LR\n  A["<img>"] --> B', "mermaid");
    expect(html).toContain("&lt;img&gt;");
    expect(html).not.toContain("<img>");
  });

  it("round-trips through Markdown export and import", () => {
    let next = 0;
    const imported = markdownToBlockTree("```mermaid\nflowchart LR\n  A --> B\n```\n", () => `b${next++}`);
    const code = Object.values(imported.by_id).find((block) => block.kind === "code")!;
    expect(code.language).toBe("mermaid");
    const markdown = blockTreeToMarkdown({ by_id: { [code.id]: code } }, () => "");
    expect(markdown).toContain("```mermaid");
    expect(markdown).toContain("flowchart LR");
  });

  it("folds Mermaid and PlantUML source into collapsed <details> in read-only ReaderBlocks", () => {
    let next = 0;
    const tree = markdownToBlockTree(
      [
        "```mermaid",
        "flowchart LR",
        "  Start --> End",
        "```",
        "",
        "```plantuml",
        "@startuml",
        "Alice -> Bob: Hi",
        "@enduml",
        "```",
        "",
        "```ts",
        "const answer = 42;",
        "```",
      ].join("\n"),
      () => `b${next++}`,
    );

    const html = renderToStaticMarkup(ReaderBlocks({ tree, parentId: null, context: readerContext }));
    expect(html).toContain('<details class="mermaid__source"><summary>Mermaid 源码</summary><pre>');
    expect(html).toContain('<details class="plantuml__source"><summary>PlantUML 源码</summary><pre>');
    expect(html).not.toMatch(/<details class="(?:mermaid|plantuml)__source"[^>]*\bopen\b/);
    // Regular code blocks still render directly without a <details> wrapper.
    expect(html).toContain("const answer = 42;");
  });
});
