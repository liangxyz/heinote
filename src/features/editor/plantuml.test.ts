import { describe, expect, it } from "vitest";
import { codeHtml, codeLanguage, isDiagramLanguage } from "./code-highlight";
import { markdownShortcut } from "./adapters";
import { blockTreeToMarkdown } from "../../core/export-markdown";
import { markdownToBlockTree } from "../../core/markdown-blocks";

/* PlantUML blocks are code blocks: plantuml/puml/uml resolve to the
   plantuml diagram language, round-trip through fences and imports, and
   keep source text escaped as plain text. */

describe("plantuml code blocks", () => {
  it("names plantuml its own language and maps puml/uml aliases", () => {
    expect(codeLanguage("plantuml").id).toBe("plantuml");
    expect(codeLanguage("plantuml").grammar).toBeUndefined();
    expect(codeLanguage("puml").id).toBe("plantuml");
    expect(codeLanguage("uml").id).toBe("plantuml");
    expect(isDiagramLanguage("plantuml")).toBe(true);
    expect(isDiagramLanguage("puml")).toBe(true);
    expect(isDiagramLanguage("uml")).toBe(true);
    expect(isDiagramLanguage("mermaid")).toBe(true);
    expect(isDiagramLanguage("typescript")).toBe(false);
  });

  it("turns ```plantuml, ```puml, and ```uml fences into plantuml code blocks", () => {
    expect(markdownShortcut("```plantuml")).toEqual({ kind: "code", language: "plantuml" });
    expect(markdownShortcut("```puml")).toEqual({ kind: "code", language: "plantuml" });
    expect(markdownShortcut("```uml")).toEqual({ kind: "code", language: "plantuml" });
  });

  it("escapes diagram source as code text", () => {
    const html = codeHtml('@startuml\nA -> B : "<script>"\n@enduml', "plantuml");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
  });

  it("round-trips through Markdown export and import", () => {
    let next = 0;
    const imported = markdownToBlockTree("```plantuml\n@startuml\nAlice -> Bob : Hi\n@enduml\n```\n", () => `b${next++}`);
    const code = Object.values(imported.by_id).find((block) => block.kind === "code")!;
    expect(code.language).toBe("plantuml");
    const markdown = blockTreeToMarkdown({ by_id: { [code.id]: code } }, () => "");
    expect(markdown).toContain("```plantuml");
    expect(markdown).toContain("Alice -> Bob : Hi");
  });
});
