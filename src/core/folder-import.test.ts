import { describe, expect, it } from "vitest";
import { orderedBlocks } from "./block-tree";
import { inlinePlainText } from "./inline-content";
import {
  classifyImportFile,
  decodeTextBytes,
  htmlToBlockTree,
  isIgnoredImportPath,
  MAX_IMPORT_TEXT_BYTES,
  plainTextToBlockTree,
  planFolderImport,
  prepareImportedFilePage,
} from "./folder-import";

// "远古中文笔记" in GBK / GB18030
const GBK_OLD_NOTES = new Uint8Array([
  0xd4, 0xb6, 0xb9, 0xc5, 0xd6, 0xd0, 0xce, 0xc4, 0xb1, 0xca, 0xbc, 0xc7,
]);

describe("folder-import", () => {
  it("filters hidden, OS junk, VCS, dependency, and lock paths", () => {
    expect(isIgnoredImportPath(".DS_Store")).toBe(true);
    expect(isIgnoredImportPath("notes/.DS_Store")).toBe(true);
    expect(isIgnoredImportPath("__MACOSX/notes/a.txt")).toBe(true);
    expect(isIgnoredImportPath("notes/Thumbs.db")).toBe(true);
    expect(isIgnoredImportPath("notes/.git/HEAD")).toBe(true);
    expect(isIgnoredImportPath("proj/node_modules/pkg/index.js")).toBe(true);
    expect(isIgnoredImportPath("notes/~$report.docx")).toBe(true);
    expect(isIgnoredImportPath("notes/draft.swp")).toBe(true);
    expect(isIgnoredImportPath("notes/2015/日记.txt")).toBe(false);
    expect(isIgnoredImportPath("notes/Makefile")).toBe(false);
  });

  it("classifies markdown, plain text, html, code/config, extensionless, and binary files", () => {
    expect(classifyImportFile("a.md").kind).toBe("markdown");
    expect(classifyImportFile("a.MARKDOWN").kind).toBe("markdown");
    expect(classifyImportFile("old.txt").kind).toBe("text");
    expect(classifyImportFile("page.htm").kind).toBe("html");
    expect(classifyImportFile("schema.sql")).toMatchObject({ kind: "code", language: "sql" });
    expect(classifyImportFile("index.php")).toMatchObject({ kind: "code", language: "php" });
    expect(classifyImportFile("config.json")).toMatchObject({ kind: "code", language: "json" });
    expect(classifyImportFile("docker.yml")).toMatchObject({ kind: "code", language: "yaml" });
    expect(classifyImportFile("app.ini")).toMatchObject({ kind: "code", language: "plain text" });
    expect(classifyImportFile("server.log")).toMatchObject({ kind: "code", language: "plain text" });
    expect(classifyImportFile("Makefile")).toMatchObject({ kind: "code", language: "bash" });
    expect(classifyImportFile("日记", 1024).kind).toBe("extensionless");
    expect(classifyImportFile("huge_noext", 5 * 1024 * 1024).kind).toBe("binary");
    expect(classifyImportFile("photo.png").kind).toBe("binary");
    expect(classifyImportFile("book.pdf").kind).toBe("binary");
  });

  it("decodes UTF-8, UTF-8 BOM, UTF-16LE BOM, and GBK/GB18030 while rejecting binary payloads", () => {
    const utf8 = decodeTextBytes(new TextEncoder().encode("你好世界\r\n第二行"));
    expect(utf8).toEqual({ ok: true, text: "你好世界\n第二行", encoding: "utf-8" });

    const utf8BomBytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("BOM文本")]);
    expect(decodeTextBytes(utf8BomBytes)).toEqual({ ok: true, text: "BOM文本", encoding: "utf-8" });

    // UTF-16LE BOM + "Hi"
    const utf16le = new Uint8Array([0xff, 0xfe, 0x48, 0x00, 0x69, 0x00]);
    expect(decodeTextBytes(utf16le)).toEqual({ ok: true, text: "Hi", encoding: "utf-16le" });

    const gbk = decodeTextBytes(GBK_OLD_NOTES);
    expect(gbk).toEqual({ ok: true, text: "远古中文笔记", encoding: "gb18030" });

    // PNG signature / NUL byte binary payload must be rejected
    const pngHead = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    expect(decodeTextBytes(pngHead)).toEqual({ ok: false, reason: "binary" });

    const txtWithNul = new Uint8Array([0x41, 0x42, 0x00, 0x43]);
    expect(decodeTextBytes(txtWithNul)).toEqual({ ok: false, reason: "binary" });
  });

  it("imports .txt verbatim preserving newlines, blank lines, and literal Markdown characters", () => {
    let seq = 0;
    const raw = "# 不是标题\r\n\r\n- 不是列表 *不是斜体*\r\n[不是链接](https://example.com)\r\n";
    const tree = plainTextToBlockTree(raw, () => `b${++seq}`);
    const blocks = orderedBlocks(tree, null);
    expect(blocks.map((b) => [b.kind, inlinePlainText(b.content)])).toEqual([
      ["text", "# 不是标题"],
      ["text", ""],
      ["text", "- 不是列表 *不是斜体*"],
      ["text", "[不是链接](https://example.com)"],
    ]);
  });

  it("imports code files as language-tagged code blocks and preserves filename as title", () => {
    let seq = 0;
    const sqlBytes = new TextEncoder().encode("SELECT * FROM notes WHERE id = 1;\n");
    const page = prepareImportedFilePage("db/init.sql", sqlBytes, () => `b${++seq}`);
    expect(page).not.toBeNull();
    expect(page!.title).toBe("init.sql");
    expect(page!.kind).toBe("code");
    expect(page!.sourceFile).toEqual({ name: "init.sql", kind: "code" });
    const blocks = orderedBlocks(page!.blockTree, null);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].kind).toBe("code");
    expect(blocks[0].language).toBe("sql");
    expect(inlinePlainText(blocks[0].content)).toBe("SELECT * FROM notes WHERE id = 1;");

    const txtPage = prepareImportedFilePage("docs/readme.txt", new TextEncoder().encode("第一行\n\n第三行\n"), () => `b${++seq}`);
    expect(txtPage?.title).toBe("readme");
    expect(txtPage?.sourceFile).toEqual({ name: "readme.txt", kind: "text" });

    const mdPage = prepareImportedFilePage("docs/note.md", new TextEncoder().encode("# 标题\n\n正文"), () => `b${++seq}`);
    expect(mdPage?.sourceFile).toBeUndefined();

    const makePage = prepareImportedFilePage("project/Makefile", new TextEncoder().encode("all:\n\techo hi\n"), () => `b${++seq}`);
    expect(makePage?.sourceFile).toEqual({ name: "Makefile", kind: "code" });
  });

  it("imports readable HTML into structured blocks and falls back losslessly for script-only HTML", () => {
    let seq = 0;
    const html = `<!doctype html><html><head><title>Ignored</title><style>body{color:red}</style></head>
      <body>
        <h1>老文章标题</h1>
        <p>第一段含 <strong>加粗</strong> 与 <a href="https://example.com">外链</a> &amp; 实体。</p>
        <ul><li>要点一</li><li>要点二</li></ul>
        <pre><code class="language-php">&lt;?php echo 1; ?&gt;</code></pre>
        <table><tr><th>列A</th><th>列B</th></tr><tr><td>值1</td><td>值2</td></tr></table>
      </body></html>`;
    const tree = htmlToBlockTree(html, () => `b${++seq}`);
    const blocks = orderedBlocks(tree, null);
    expect(blocks.map((b) => b.kind)).toEqual(["heading1", "text", "bullet", "bullet", "code", "table"]);
    expect(inlinePlainText(blocks[0].content)).toBe("老文章标题");
    expect(inlinePlainText(blocks[1].content)).toBe("第一段含 加粗 与 外链 & 实体。");
    expect(blocks[1].content.some((r) => r.marks?.bold && r.text === "加粗")).toBe(true);
    expect(blocks[1].content.some((r) => r.marks?.link === "https://example.com")).toBe(true);
    expect(blocks[4].language).toBe("php");
    expect(inlinePlainText(blocks[4].content)).toBe("<?php echo 1; ?>");

    // Script-only HTML falls back to html code block so nothing is lost.
    const emptyBodyHtml = "<html><head><script>console.log('hi')</script></head><body></body></html>";
    const fallback = htmlToBlockTree(emptyBodyHtml, () => `b${++seq}`);
    const fbBlocks = orderedBlocks(fallback, null);
    expect(fbBlocks).toHaveLength(1);
    expect(fbBlocks[0].kind).toBe("code");
    expect(fbBlocks[0].language).toBe("html");
    expect(inlinePlainText(fbBlocks[0].content)).toContain("console.log('hi')");
  });

  it("plans folder imports with common root detection, noise exclusion, and skip reporting", () => {
    const plan = planFolderImport([
      { path: "远古笔记/.DS_Store", size: 6148 },
      { path: "远古笔记/.git/HEAD", size: 23 },
      { path: "远古笔记/node_modules/a/index.js", size: 100 },
      { path: "远古笔记/2015/日记.txt", size: 200 },
      { path: "远古笔记/2015/说明.md", size: 300 },
      { path: "远古笔记/代码/app.php", size: 400 },
      { path: "远古笔记/网页/存档.html", size: 500 },
      { path: "远古笔记/截图.png", size: 10240 },
      { path: "远古笔记/文档.pdf", size: 20480 },
      { path: "远古笔记/超大日志.log", size: MAX_IMPORT_TEXT_BYTES + 1 },
    ]);

    expect(plan.hasSingleRoot).toBe(true);
    expect(plan.rootName).toBe("远古笔记");
    expect(plan.ignoredCount).toBe(3);
    expect(plan.skippedBinaryCount).toBe(2);
    expect(plan.skippedBinaryExts).toEqual([".pdf", ".png"]);
    expect(plan.skippedTooLarge).toEqual(["远古笔记/超大日志.log"]);
    expect(plan.counts).toEqual({ markdown: 1, text: 1, code: 1, html: 1, total: 4 });
    expect(plan.entries.map((e) => e.relativePath)).toEqual([
      "2015/日记.txt",
      "2015/说明.md",
      "代码/app.php",
      "网页/存档.html",
    ]);
  });

  it("rejects binary payloads masquerading as .txt or extensionless files", () => {
    let seq = 0;
    const badTxt = new Uint8Array([0x00, 0x01, 0x02, 0x03]);
    expect(prepareImportedFilePage("fake.txt", badTxt, () => `b${++seq}`)).toBeNull();
    expect(prepareImportedFilePage("binary_noext", badTxt, () => `b${++seq}`)).toBeNull();

    const okNoExt = prepareImportedFilePage("我的备忘", GBK_OLD_NOTES, () => `b${++seq}`);
    expect(okNoExt).not.toBeNull();
    expect(okNoExt!.title).toBe("我的备忘");
    expect(okNoExt!.encoding).toBe("gb18030");
    expect(inlinePlainText(orderedBlocks(okNoExt!.blockTree, null)[0].content)).toBe("远古中文笔记");
  });
});
