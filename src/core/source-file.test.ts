import { describe, expect, it } from "vitest";
import { z } from "zod";
import appSchema from "../../schema";
import { normalizePageFields } from "./block-tree";
import { Namer } from "./export-names";
import { prepareImportedFilePage } from "./folder-import";
import { extractSourceFileContent, resolveSourceFileExport } from "./source-file";
import { createTypstSourceBlock } from "./typst";
import type { Block, NotePage } from "./types";

let seq = 0;
const nextId = () => `sf_b_${++seq}`;

function makePage(partial: Partial<NotePage> & { id: string }): NotePage {
  return {
    kind: "document",
    title: "",
    icon: "",
    parent_id: null,
    created_at: "2026-12-22T00:00:00Z",
    updated_at: "2026-12-22T00:00:00Z",
    created_by: "u",
    updated_by: "u",
    ...partial,
  } as NotePage;
}

function makeBlock(kind: Block["kind"], text: string, order = 1024, extra: Partial<Block> = {}): Block {
  return {
    id: nextId(),
    kind,
    parent_id: null,
    order,
    content: text ? [{ text }] : [],
    ...extra,
  } as Block;
}

describe("source_file schema and normalization", () => {
  const pageValidator = z.object(appSchema.definition.collections.pages.fields).strict();
  const baseRecord = {
    id: "p1",
    title_content: [{ text: "stevedb.sql" }],
    icon: "",
    kind: "document" as const,
    created_at: "2026-12-22T00:00:00Z",
    updated_at: "2026-12-22T00:00:00Z",
    created_by: "u",
    updated_by: "u",
  };

  it("accepts valid source_file metadata and rejects invalid shapes", () => {
    expect(pageValidator.parse({ ...baseRecord, source_file: { name: "stevedb.sql", kind: "code" } }).source_file).toEqual({
      name: "stevedb.sql",
      kind: "code",
    });
    expect(pageValidator.parse({ ...baseRecord, source_file: { name: "readme.txt", kind: "text" } }).source_file).toEqual({
      name: "readme.txt",
      kind: "text",
    });
    expect(() => pageValidator.parse({ ...baseRecord, source_file: { name: "a.sql", kind: "binary" } })).toThrow();
    expect(() => pageValidator.parse({ ...baseRecord, source_file: { name: "x".repeat(501), kind: "code" } })).toThrow();
  });

  it("normalizes valid source_file fields and strips malformed ones", () => {
    const valid = normalizePageFields({ ...baseRecord, source_file: { name: " config.json ", kind: "code" } }, "p1");
    expect(valid?.source_file).toEqual({ name: "config.json", kind: "code" });

    const invalid = normalizePageFields({ ...baseRecord, source_file: { name: "   ", kind: "code" } }, "p1");
    expect(invalid?.source_file).toBeUndefined();
  });
});

describe("Namer.claimFile", () => {
  it("deduplicates filenames while keeping extensions and preventing case collisions", () => {
    const namer = new Namer();
    expect(namer.claimFile("stevedb.sql")).toBe("stevedb.sql");
    expect(namer.claimFile("stevedb.sql")).toBe("stevedb (2).sql");
    expect(namer.claimFile("STEVEDB.SQL")).toBe("STEVEDB (3).SQL");
    expect(namer.claimFile("docker-compose.prod.yml")).toBe("docker-compose.prod.yml");
    expect(namer.claimFile("docker-compose.prod.yml")).toBe("docker-compose.prod (2).yml");
    expect(namer.claimFile("Makefile")).toBe("Makefile");
    expect(namer.claimFile("Makefile")).toBe("Makefile (2)");
    expect(namer.claimFile("a/b:c*.sql")).toBe("a-b-c-.sql");
  });
});

describe("resolveSourceFileExport and extractSourceFileContent", () => {
  it("resolves and extracts imported .sql, .json, .txt, and extensionless code files losslessly", () => {
    const sqlText = "CREATE TABLE users (id INT PRIMARY KEY);\nSELECT * FROM users;";
    const sqlPrepared = prepareImportedFilePage("db/stevedb.sql", new TextEncoder().encode(`${sqlText}\n`), nextId)!;
    const sqlPage = makePage({
      id: "p_sql",
      title: sqlPrepared.title,
      source_file: sqlPrepared.sourceFile,
      block_tree: sqlPrepared.blockTree,
    });
    expect(resolveSourceFileExport(sqlPage)).toMatchObject({
      fileName: "stevedb.sql",
      ext: ".sql",
      labelSuffix: ".sql",
      mode: "code",
    });
    expect(extractSourceFileContent(sqlPage)).toBe(sqlText);

    const jsonText = '{\n  "name": "heinote",\n  "items": [1, 2, 3]\n}';
    const jsonPrepared = prepareImportedFilePage("config.json", new TextEncoder().encode(`${jsonText}\n`), nextId)!;
    const jsonPage = makePage({
      id: "p_json",
      title: jsonPrepared.title,
      source_file: jsonPrepared.sourceFile,
      block_tree: jsonPrepared.blockTree,
    });
    expect(resolveSourceFileExport(jsonPage)).toMatchObject({
      fileName: "config.json",
      ext: ".json",
      mimeType: "application/json;charset=utf-8",
    });
    expect(JSON.parse(extractSourceFileContent(jsonPage))).toEqual({ name: "heinote", items: [1, 2, 3] });

    const txtRaw = "# 非标题\n\n- *保留星号*\n[raw](url)";
    const txtPrepared = prepareImportedFilePage("notes/readme.txt", new TextEncoder().encode(`${txtRaw}\n`), nextId)!;
    const txtPage = makePage({
      id: "p_txt",
      title: txtPrepared.title,
      source_file: txtPrepared.sourceFile,
      block_tree: txtPrepared.blockTree,
    });
    expect(resolveSourceFileExport(txtPage)).toMatchObject({
      fileName: "readme.txt",
      ext: ".txt",
      labelSuffix: ".txt",
      mode: "text",
    });
    expect(extractSourceFileContent(txtPage)).toBe(txtRaw);
  });

  it("joins chunked >200k-char code blocks seamlessly back into exact original text", () => {
    const lines = Array.from({ length: 4500 }, (_, i) => `INSERT INTO logs VALUES (${i}, '${"x".repeat(45)}');`);
    const bigSql = lines.join("\n");
    expect(bigSql.length).toBeGreaterThan(200_000);
    const prepared = prepareImportedFilePage("dump.sql", new TextEncoder().encode(bigSql), nextId)!;
    expect(Object.keys(prepared.blockTree.by_id).length).toBeGreaterThan(1);
    const page = makePage({
      id: "p_big",
      title: prepared.title,
      source_file: prepared.sourceFile,
      block_tree: prepared.blockTree,
    });
    expect(extractSourceFileContent(page)).toBe(bigSql);
  });

  it("handles renamed titles and mixed non-code blocks safely without losing content", () => {
    const code1 = makeBlock("code", "SELECT 1;", 1024, { language: "sql" });
    const emptyTrailing = makeBlock("text", "", 2048);
    const extraNote = makeBlock("text", "-- 补充查询", 3072);
    const renamed = makePage({
      id: "p_renamed",
      title: "生产库备份",
      source_file: { name: "stevedb.sql", kind: "code" },
      block_tree: { by_id: { [code1.id]: code1, [emptyTrailing.id]: emptyTrailing, [extraNote.id]: extraNote } },
    });
    expect(resolveSourceFileExport(renamed)?.fileName).toBe("生产库备份.sql");
    expect(extractSourceFileContent(renamed)).toBe("SELECT 1;\n-- 补充查询");

    // Trailing empty placeholder alone is skipped so clean code isn't polluted by a blank line.
    const cleanWithEmpty = makePage({
      id: "p_clean",
      title: "prod.sql",
      source_file: { name: "stevedb.sql", kind: "code" },
      block_tree: { by_id: { [code1.id]: code1, [emptyTrailing.id]: emptyTrailing } },
    });
    expect(resolveSourceFileExport(cleanWithEmpty)?.fileName).toBe("prod.sql");
    expect(extractSourceFileContent(cleanWithEmpty)).toBe("SELECT 1;");

    // Renamed .txt page never duplicates .txt.
    const txtRenamed = makePage({
      id: "p_txt_r",
      title: "说明.txt",
      source_file: { name: "readme.txt", kind: "text" },
      block_tree: { by_id: { [extraNote.id]: extraNote } },
    });
    expect(resolveSourceFileExport(txtRenamed)?.fileName).toBe("说明.txt");
  });

  it("auto-recognizes legacy pure-code pages without source_file metadata and typst pages, while ignoring normal notes", () => {
    const sqlBlock = makeBlock("code", "SELECT now();", 1024, { language: "sql" });
    const legacySql = makePage({
      id: "p_legacy",
      title: "stevedb.sql",
      block_tree: { by_id: { [sqlBlock.id]: sqlBlock } },
    });
    expect(resolveSourceFileExport(legacySql)).toMatchObject({
      fileName: "stevedb.sql",
      ext: ".sql",
      mode: "code",
    });
    expect(extractSourceFileContent(legacySql)).toBe("SELECT now();");

    // Legacy page with mixed prose text + code is treated as a regular note (not misclassified).
    const prose = makeBlock("text", "这是一篇关于 SQL 的笔记", 512);
    const mixedLegacy = makePage({
      id: "p_mixed",
      title: "stevedb.sql",
      block_tree: { by_id: { [prose.id]: prose, [sqlBlock.id]: sqlBlock } },
    });
    expect(resolveSourceFileExport(mixedLegacy)).toBeNull();

    // Ordinary document & database pages return null.
    const normalNote = makePage({
      id: "p_normal",
      title: "周会纪要",
      block_tree: { by_id: { [prose.id]: prose } },
    });
    expect(resolveSourceFileExport(normalNote)).toBeNull();
    expect(resolveSourceFileExport(makePage({ id: "p_db", kind: "database", title: "清单.sql" }))).toBeNull();

    // Typst pages export as `.typ`.
    const typBlock = createTypstSourceBlock("b_typ", "= 标题\n\n正文", "main.typ");
    const typstPage = makePage({
      id: "p_typ",
      kind: "typst",
      title: "论文草稿",
      block_tree: { by_id: { [typBlock.id]: typBlock } },
    });
    expect(resolveSourceFileExport(typstPage)).toMatchObject({
      fileName: "论文草稿.typ",
      ext: ".typ",
      mode: "typst",
    });
    expect(extractSourceFileContent(typstPage)).toBe("= 标题\n\n正文");
  });
});
