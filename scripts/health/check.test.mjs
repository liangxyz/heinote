import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DUP_MAX_IDIOM_FILES,
  DuplicationTracker,
  analyzeCouplingGraph,
  analyzeSourceBuffer,
  countDebtMarkers,
  extractDupShingles,
  isHealthyStructuralEdge,
} from "./analyzer.mjs";
import { evaluateBundleBudget, measureEntryBundle } from "./bundle_budget.mjs";
import { loadNormalizedBenchHistory } from "./collect.mjs";
import { mergeBenchRecord } from "../bench/record.mjs";
import {
  DEFAULT_LIMITS,
  buildHotspotReport,
  buildInitialRatchet,
  computeRatcheted,
  evaluateRatchet,
  scanWorkspace,
} from "./check.mjs";

function makeTempRepo(fileMap) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "heinote-health-test-"));
  const files = [];
  for (const [rel, content] of Object.entries(fileMap)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
    files.push(rel);
  }
  return { dir, files, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function goFile(pkg, funcs) {
  const body = funcs
    .map(({ name, lines, branches = 0 }) => {
      const b = [];
      for (let i = 0; i < branches; i++) b.push("\tif x > 0 { x++ }");
      while (b.length < Math.max(0, lines - 2)) b.push("\tx++");
      return `func ${name}(x int) int {\n${b.join("\n")}\n\treturn x\n}`;
    })
    .join("\n\n");
  return `package ${pkg}\n\n${body}\n`;
}

function tsFile(funcs, imports = []) {
  const imp = imports.map((i, idx) => `import { v${idx} } from "${i}";`).join("\n");
  const body = funcs
    .map(({ name, lines, branches = 0, withOptionsObj = false }) => {
      const b = [];
      for (let i = 0; i < branches; i++) b.push("  if (x > 0) { x++; }");
      while (b.length < Math.max(0, lines - 2)) b.push("  x++;");
      const sig = withOptionsObj
        ? `export async function ${name}(opts: { a?: number; b?: string } = {}) {`
        : `export function ${name}(x: number) {`;
      return `${sig}\n  let x = 0;\n${b.join("\n")}\n  return x;\n}`;
    })
    .join("\n\n");
  return `${imp}\n\n${body}\n`;
}

function tsxComponent(states, effects = 0, extraLines = 0) {
  const lines = ['import { useState, useEffect } from "react";', "export function Comp() {"];
  for (let i = 0; i < states; i++) lines.push(`  const [s${i}, setS${i}] = useState(0);`);
  for (let i = 0; i < effects; i++) lines.push(`  useEffect(() => {}, []);`);
  for (let i = 0; i < extraLines; i++) lines.push(`  const v${i} = ${i};`);
  lines.push("  return null;", "}");
  return lines.join("\n") + "\n";
}

test("debt marker detector catches real debt comments & skips without false positives on TODO domain identifiers", () => {
  const cleanDomainCode = `
    export const TODO_COLORS = ["red", "blue"];
    const label = TODO_COLOR_DEFAULT_NAMES.red;
    function listTodos() { return TODO_COLORS; }
  `;
  assert.equal(countDebtMarkers(cleanDomainCode), 0);

  const realDebt = `
    // TODO: clean up legacy path
    /* FIXME: race condition */
    // @ts-ignore
    // eslint-disable-next-line react-hooks/exhaustive-deps
    test.skip("flaky", () => {});
    t.Skip("skip on win")
  `;
  assert.equal(countDebtMarkers(realDebt), 6);
});

test("ratchet gate passes clean baseline and blocks new monoliths, long funcs, state overload, edges, AGENTS bloat, and debt", () => {
  const repo = makeTempRepo({
    "AGENTS.md": "# Rules\n" + "a".repeat(2000),
    "server/a.ts": tsFile([{ name: "legacyBig", lines: 180, branches: 12, withOptionsObj: true }], ["../schema.ts"]),
    "schema.ts": "export const VERSION = 1;\n",
    "cli/cmd.go": goFile("main", [{ name: "LegacyGo", lines: 170, branches: 6 }]),
    "src/features/editor/Legacy.tsx": tsxComponent(30, 5, 900),
    // Generated file should be ignored by file-size & complexity checks
    "src/features/editor/emoji-data.ts": "export const EMOJI = [\n" + '  "a",\n'.repeat(1200) + "];\n",
  });
  try {
    const baseScan = scanWorkspace(repo.dir, { files: repo.files });
    assert.equal(baseScan.bizFiles.has("src/features/editor/emoji-data.ts"), false, "generated file must be excluded");
    assert.ok(baseScan.funcs.has("server/a.ts::legacyBig"), "TS func with options object signature must be detected");
    assert.ok(baseScan.funcs.has("cli/cmd.go::LegacyGo"), "Go func must be detected");

    const ratchet = buildInitialRatchet(baseScan, DEFAULT_LIMITS);

    // 1. Baseline itself passes
    const r0 = evaluateRatchet(baseScan, ratchet);
    assert.equal(r0.passed, true, `expected pass, got: ${JSON.stringify(r0.violations)}`);

    // 2. Legacy file growing within +50 buffer still passes
    fs.writeFileSync(path.join(repo.dir, "src/features/editor/Legacy.tsx"), tsxComponent(30, 5, 930));
    const rBuf = evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files }), ratchet);
    assert.equal(rBuf.passed, true);

    // 3. Legacy file growing past +50 buffer fails
    fs.writeFileSync(path.join(repo.dir, "src/features/editor/Legacy.tsx"), tsxComponent(30, 5, 970));
    const rGrow = evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files }), ratchet);
    assert.equal(rGrow.passed, false);
    assert.ok(rGrow.violations.some((v) => v.rule === "legacy-file-growth"));

    // Restore Legacy.tsx and test new-file, new-long-func, new-web-state, coupling, AGENTS.md, debt
    fs.writeFileSync(path.join(repo.dir, "src/features/editor/Legacy.tsx"), tsxComponent(30, 5, 900));
    const newFiles = [...repo.files];

    // New >800 line TS file + >=150 line TS func + new cross-module edge + debt marker
    const badTs = "src/features/todos/big.ts";
    fs.mkdirSync(path.join(repo.dir, "src/features/todos"), { recursive: true });
    fs.writeFileSync(
      path.join(repo.dir, badTs),
      "// TODO: quick hack\n" +
        tsFile(
          [
            { name: "tooLong", lines: 160, branches: 10 },
            { name: "pad1", lines: 120 },
            { name: "pad2", lines: 120 },
            { name: "pad3", lines: 120 },
            { name: "pad4", lines: 120 },
            { name: "pad5", lines: 120 },
            { name: "pad6", lines: 120 },
          ],
          ["../editor/Legacy.tsx"]
        )
    );
    newFiles.push(badTs);

    // New high-state React component
    const badTsx = "src/features/todos/BadComp.tsx";
    fs.writeFileSync(path.join(repo.dir, badTsx), tsxComponent(26, 2));
    newFiles.push(badTsx);

    // Bloated AGENTS.md (>24KB)
    fs.writeFileSync(path.join(repo.dir, "AGENTS.md"), "x".repeat(26 * 1024));

    const rAll = evaluateRatchet(scanWorkspace(repo.dir, { files: newFiles }), ratchet);
    const rules = new Set(rAll.violations.map((v) => v.rule));
    assert.equal(rAll.passed, false);
    assert.ok(rules.has("new-file-size"), "should catch new-file-size");
    assert.ok(rules.has("new-long-func"), "should catch new-long-func");
    assert.ok(rules.has("new-web-state-overload"), "should catch new-web-state-overload");
    assert.ok(rules.has("coupling-edges"), "should catch coupling-edges");
    assert.ok(rules.has("agents-md-size"), "should catch agents-md-size");
    assert.ok(rules.has("debt-markers"), "should catch debt-markers");
  } finally {
    repo.cleanup();
  }
});

test("computeRatcheted strictly tightens downward, graduates slimmed files, and never raises limits", () => {
  const repo = makeTempRepo({
    "AGENTS.md": "# ok\n",
    "server/a.ts": tsFile([{ name: "giant", lines: 220 }], []),
    "src/features/todos/a.ts": tsFile([], ["../editor/Big.tsx"]),
    "src/features/editor/Big.tsx": tsxComponent(32, 4, 1100),
  });
  try {
    const baseScan = scanWorkspace(repo.dir, { files: repo.files });
    const ratchet = buildInitialRatchet(baseScan, DEFAULT_LIMITS);
    const initialGiantLoc = baseScan.funcs.get("server/a.ts::giant").loc;
    assert.ok(ratchet.files["src/features/editor/Big.tsx"] > 1100);
    assert.equal(ratchet.funcs["server/a.ts::giant"], initialGiantLoc);
    assert.equal(ratchet.limits.maxCouplingEdges, 1);

    // Slim down Big.tsx below 800 lines & 25 states, slim giant from 220 -> 170, remove net coupling edge
    fs.writeFileSync(path.join(repo.dir, "src/features/editor/Big.tsx"), tsxComponent(10, 2, 200));
    fs.writeFileSync(path.join(repo.dir, "src/features/todos/a.ts"), tsFile([], []));
    fs.writeFileSync(path.join(repo.dir, "server/a.ts"), tsFile([{ name: "giant", lines: 170 }], []));

    const slimScan = scanWorkspace(repo.dir, { files: repo.files });
    const slimGiantLoc = slimScan.funcs.get("server/a.ts::giant").loc;
    assert.ok(slimGiantLoc < initialGiantLoc);
    const { next, tightened } = computeRatcheted(slimScan, ratchet);
    assert.ok(tightened >= 4, `expected >=4 tightened items, got ${tightened}`);
    assert.equal(next.files["src/features/editor/Big.tsx"], undefined, "Big.tsx should graduate out of exemptions");
    assert.equal(next.webStates["src/features/editor/Big.tsx"], undefined, "Big.tsx state exemption should graduate");
    assert.equal(next.funcs["server/a.ts::giant"], slimGiantLoc, "giant should tighten downward");
    assert.equal(next.limits.maxCouplingEdges, 0, "coupling edges should tighten to 0");

    // Now grow giant back to 210 -> computeRatcheted MUST NOT raise slimGiantLoc back up
    fs.writeFileSync(path.join(repo.dir, "server/a.ts"), tsFile([{ name: "giant", lines: 210 }], []));
    const worseScan = scanWorkspace(repo.dir, { files: repo.files });
    const { next: afterWorse, tightened: t2 } = computeRatcheted(worseScan, next);
    assert.equal(t2, 0);
    assert.equal(afterWorse.funcs["server/a.ts::giant"], slimGiantLoc);
  } finally {
    repo.cleanup();
  }
});

test("analyzeCouplingGraph separates net cross-module edges from healthy foundation/assembly edges and detects SCC cycles & chain depth", () => {
  assert.equal(isHealthyStructuralEdge("src/app->src/features/editor"), true);
  assert.equal(isHealthyStructuralEdge("src/features/editor->src/core"), true);
  assert.equal(isHealthyStructuralEdge("src/features/editor->src/features/todos"), false);
  assert.equal(isHealthyStructuralEdge("src/features/editor->src/app"), false);

  const g = analyzeCouplingGraph(
    new Set([
      "src/app->src/features/editor", // healthy assembly
      "src/features/editor->src/core", // healthy foundation
      "src/features/editor->src/features/todos", // net
      "src/features/todos->src/features/editor", // net + cycle
      "src/features/memos->src/features/todos", // net
    ]),
  );
  assert.equal(g.totalEdges, 5);
  assert.equal(g.coupling, 3);
  assert.equal(g.cycleNodes, 2);
  assert.deepEqual(g.cycles, [["src/features/editor", "src/features/todos"]]);
  assert.deepEqual(g.mutualPairs, ["src/features/editor <-> src/features/todos"]);
  assert.equal(g.maxDepth, 3); // src/app -> {editor,todos} -> src/core (or memos -> {editor,todos} -> core)
});

test("bundle budget measures index.html entry JS/CSS gzip sizes and enforces limits without penalizing lazy chunks", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "heinote-bundle-test-"));
  try {
    fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "index.html"),
      `<!doctype html><html><head>
        <link rel="stylesheet" href="/assets/app.css" />
        <link rel="modulepreload" href="/assets/vendor.js" />
        <script type="module" src="/assets/app.js"></script>
      </head><body></body></html>`,
    );
    fs.writeFileSync(path.join(dir, "assets/app.js"), "console.log('hello');\n".repeat(120));
    fs.writeFileSync(path.join(dir, "assets/vendor.js"), "export const v = 1;\n".repeat(120));
    fs.writeFileSync(path.join(dir, "assets/app.css"), "body{margin:0;color:#111}\n".repeat(80));
    // Huge lazy chunk NOT referenced by index.html must be ignored
    fs.writeFileSync(path.join(dir, "assets/lazy-mermaid.js"), "x".repeat(400_000));

    const m = measureEntryBundle(dir);
    assert.equal(m.entryFiles.length, 3);
    assert.ok(m.entryJsGzipKB > 0 && m.entryJsGzipKB < 5);
    assert.ok(m.entryCssGzipKB > 0 && m.entryCssGzipKB < 5);

    const pass = evaluateBundleBudget(m, { maxEntryJsGzipKB: 10, maxEntryCssGzipKB: 5 });
    assert.equal(pass.passed, true);

    const fail = evaluateBundleBudget(m, { maxEntryJsGzipKB: 0.01, maxEntryCssGzipKB: 0.01 });
    assert.equal(fail.passed, false);
    assert.equal(fail.violations.length, 2);

    const noJs = evaluateBundleBudget({ entryFiles: [], entryJsGzipKB: 0, entryCssGzipKB: 0 }, {});
    assert.equal(noJs.passed, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildHotspotReport filters accurately by directory and returns line ranges", () => {
  const repo = makeTempRepo({
    "AGENTS.md": "# ok\n",
    "server/admin.ts": tsFile([{ name: "attachAdmin", lines: 140, branches: 20 }]),
    "cli/cmd.go": goFile("main", [{ name: "RunCmd", lines: 130, branches: 10 }]),
    "src/features/editor/App.tsx": tsxComponent(20, 8),
  });
  try {
    const scan = scanWorkspace(repo.dir, { files: repo.files });
    const srvReport = buildHotspotReport(scan, { top: 10, dir: "server" });
    assert.equal(srvReport.hotspots.length, 1);
    assert.equal(srvReport.hotspots[0].symbol, "attachAdmin()");
    assert.equal(srvReport.hotspots[0].branches, 20);
    assert.match(srvReport.hotspots[0].location, /^server\/admin\.ts:\d+-\d+$/);
  } finally {
    repo.cleanup();
  }
});

function loadAuthorRunPinHelpers() {
  const tplPath = path.join(path.dirname(new URL(import.meta.url).pathname), "template.html");
  const html = fs.readFileSync(tplPath, "utf8");
  const startMarker = "// --- author-run-pins:start ---";
  const endMarker = "// --- author-run-pins:end ---";
  const s = html.indexOf(startMarker);
  const e = html.indexOf(endMarker);
  assert.ok(s >= 0 && e > s, "template.html must contain author-run-pins marker block");
  const code = html.slice(s, e) + "\nreturn { buildAuthorRunPins, pinLabelForRun, layoutAvatarPins };";
  // oxlint-disable-next-line typescript/no-implied-eval -- test extracts pure helper snippet from static template.html
  return new Function(code)();
}

test("author run pins anchor at each run tail with cumulative batch delta and degrade overlapping pills to avatar dots", () => {
  const { buildAuthorRunPins, pinLabelForRun, layoutAvatarPins } = loadAuthorRunPinHelpers();
  const allCommits = [
    { i: 1, a: "zd", total: 1000, complexity: 1.0, testSec: null },
    { i: 2, a: "zd", total: 1500, complexity: 1.1, testSec: 60 },
    { i: 3, a: "zd", total: 2200, complexity: 1.2, testSec: null },
    { i: 4, a: "zf", total: 2500, complexity: 1.15, testSec: 50 },
    { i: 5, a: "zf", total: 2000, complexity: 1.05, testSec: null },
    { i: 6, a: "zd", total: 3500, complexity: 1.3, testSec: null },
    { i: 7, a: "zd", total: 3500, complexity: 1.3, testSec: 70 },
  ];
  const totalMetric = {
    key: "total",
    higherIsWorse: false,
    fmtShort: (v) => `${Math.round(v)}`,
    fmtDelta: (d) => `${d > 0 ? "+" : ""}${d}`,
  };
  const authorMap = {
    zd: { name: "政东", color: "#2383e2", initials: "政" },
    zf: { name: "协作者", color: "#0f7b6c", initials: "协" },
  };

  const list = allCommits.slice(1);
  const xAt = (_c, idx) => 60 + idx * 140;
  const pins = buildAuthorRunPins(list, allCommits, totalMetric, xAt, 2500, null);
  assert.equal(pins.length, 3);
  assert.deepEqual(
    pins.map((p) => ({ author: p.authorId, end: p.c.i, count: p.count, delta: p.delta })),
    [
      { author: "zd", end: 3, count: 2, delta: 1200 },
      { author: "zf", end: 5, count: 2, delta: -200 },
      { author: "zd", end: 7, count: 2, delta: 1500 },
    ]
  );

  const l0 = pinLabelForRun(totalMetric, pins[0], authorMap.zd);
  const l1 = pinLabelForRun(totalMetric, pins[1], authorMap.zf);
  assert.equal(l0.text, "政东 +1.2k");
  assert.equal(l0.isGood, false);
  assert.equal(l1.text, "协作者 -200");
  assert.equal(l1.isGood, true);

  const tightXAt = (_c, idx) => 60 + idx * 12;
  const tightPins = buildAuthorRunPins(list, allCommits, totalMetric, tightXAt, 2500, null);
  const ptByLocal = list.map((c, idx) => ({ x: tightXAt(c, idx), y: 120, c }));
  const laidOut = layoutAvatarPins(tightPins, ptByLocal, totalMetric, authorMap, 58, 220, 24, () => 88);
  assert.equal(laidOut.length, 3);
  assert.equal(laidOut.filter((x) => x.mode === "pill").length, 1);
  assert.equal(laidOut.filter((x) => x.mode === "dot").length, 2);
});

test("DuplicationTracker detects normalized cross-file clones, stays exact across incremental edits/deletes, and filters boilerplate", () => {
  const mkBlock = (label, offset) =>
    [
      `// comment ${label}`,
      `export function render${label}(cfg: Config, items: string[]): string {`,
      `  const out: string[] = [];`,
      `  out.push("Header ${label} section title");`,
      `  for (let idx = 0; idx < items.length; idx++) {`,
      `    const item = items[idx].trim();`,
      `    if (!item) continue;`,
      `    const weight = idx * ${offset + 3} + ${offset + 11};`,
      `    out.push(\`- [\${idx + 1}] \${item} (w=\${weight})\`);`,
      `    if (weight > ${offset + 100}) {`,
      `      out.push("overflow marker line for ${label}");`,
      `    }`,
      `  }`,
      `  const footer = \`Total rendered entries: \${items.length}\`;`,
      `  out.push(footer);`,
      `  return out.join("\\n");`,
      `}`,
    ].join("\n");

  const dupA = extractDupShingles(mkBlock("Zh", 1).split("\n"));
  const dupB = extractDupShingles(mkBlock("En", 9).split("\n"));
  const uniqC = extractDupShingles(
    [
      "export function uniqueCalc(values: number[]): number {",
      "  let acc = 1.0;",
      "  for (const v of values) {",
      "    acc = acc * 0.5 + Math.sqrt(Math.abs(v) + 1.0);",
      "  }",
      "  return acc;",
      "}",
    ].join("\n").split("\n")
  );

  const tracker = new DuplicationTracker();
  tracker.updateFile("server/zh.ts", dupA);
  tracker.updateFile("server/en.ts", dupB);
  tracker.updateFile("server/uniq.ts", uniqC);

  const s1 = tracker.getSummary();
  assert.ok(s1.dupLines >= 24, `expected >=24 dupLines across both files, got ${s1.dupLines}`);
  assert.ok(s1.dupRate > 50, `expected >50% dupRate, got ${s1.dupRate}`);

  const pairs = tracker.getTopPairs({ top: 5 });
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].fileA, "server/en.ts");
  assert.equal(pairs[0].fileB, "server/zh.ts");
  assert.equal(pairs[0].kind, "Server");
  assert.ok(pairs[0].dupLines >= 12);

  tracker.updateFile("server/en.ts", null);
  assert.equal(tracker.getSummary().dupLines, 0);
  assert.equal(tracker.getTopPairs({ top: 5 }).length, 0);

  const idiomTracker = new DuplicationTracker();
  for (let i = 0; i < DUP_MAX_IDIOM_FILES + 2; i++) {
    idiomTracker.updateFile(`server/p${i}.ts`, extractDupShingles(mkBlock("Same", i).split("\n")));
  }
  assert.equal(idiomTracker.getSummary().dupLines, 0, "idiom across >max files should be excluded");
});

test("analyzer accurately handles TS object return types, dynamic/extensionless imports, Go trailing globals, React import lines, and non-ASCII git paths", () => {
  // 1. TS function with object return type annotation >= 150 lines must NOT be missed
  const objRetBody = Array.from({ length: 155 }, (_, i) => `  const v${i} = ${i};`).join("\n");
  const objRetSrc = `export function buildStatus(x: number): { ok: boolean; nested: { id: string } } {\n${objRetBody}\n  return { ok: x > 0, nested: { id: "a" } };\n}\n`;
  const objInfo = analyzeSourceBuffer("server/obj-ret.ts", Buffer.from(objRetSrc));
  assert.equal(objInfo.funcDetails.length, 1, "object-return-typed TS function must be detected");
  assert.equal(objInfo.funcDetails[0].name, "buildStatus");
  assert.ok(objInfo.funcDetails[0].loc >= 155);

  // 2. Dynamic import() and extensionless root schema import must be counted; .css/?raw must NOT
  const impSrc = [
    `import { x } from "../../schema";`,
    `import "../../styles/theme.css";`,
    `import rawCss from "../../styles/export.css?raw";`,
    `export const load = () => import("../features/editor/Editor");`,
  ].join("\n");
  const impInfo = analyzeSourceBuffer("src/app/loader.ts", Buffer.from(impSrc));
  assert.deepEqual(
    [...impInfo.edges].sort(),
    ["src/app->schema", "src/app->src/features/editor"]
  );

  // 3. React import { useState } must NOT inflate useState call count
  const reactSrc = [
    `import { useState, useEffect } from "react";`,
    `export function Mini() {`,
    `  const [a] = useState<string>("x");`,
    `  const [b] = useState(0);`,
    `  useEffect(() => {}, []);`,
    `  return a + b;`,
    `}`,
  ].join("\n");
  const reactInfo = analyzeSourceBuffer("src/features/demo/Mini.tsx", Buffer.from(reactSrc));
  assert.equal(reactInfo.states, 2);
  assert.equal(reactInfo.effects, 1);

  // 4. Go function length must stop at closing `}`, not swallow trailing package-level globals
  const goWithGlobals = [
    "package main",
    "func shortFn() int {",
    ...Array.from({ length: 20 }, (_, i) => `\tx := ${i}; _ = x`),
    "\treturn 0",
    "}",
    "var hugeTable = []string{",
    ...Array.from({ length: 140 }, (_, i) => `\t"row_${i}",`),
    "}",
  ].join("\n");
  const goInfo = analyzeSourceBuffer("cli/table.go", Buffer.from(goWithGlobals));
  assert.equal(goInfo.funcDetails.length, 0, "short Go func followed by large var block must not be flagged as long");

  // 5. Non-ASCII filename in a real git repo must NOT be skipped due to core.quotePath
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "heinote-health-utf8-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "# ok\n", "utf8");
    fs.mkdirSync(path.join(dir, "server"), { recursive: true });
    const hugeUtf8 = Array.from({ length: 805 }, (_, i) => `export const c${i} = ${i};`).join("\n") + "\n";
    fs.writeFileSync(path.join(dir, "server/新文件.ts"), hugeUtf8, "utf8");

    const scan = scanWorkspace(dir);
    assert.ok(scan.bizFiles.has("server/新文件.ts"), "non-ASCII untracked file must be scanned");
    const base = { version: 1, limits: { ...DEFAULT_LIMITS, maxCouplingEdges: 0, maxDebtMarkers: 0 }, files: {}, funcs: {}, webStates: {} };
    const evalRes = evaluateRatchet(scan, base);
    assert.equal(evalRes.passed, false);
    assert.ok(evalRes.violations.some((v) => v.rule === "new-file-size" && v.target === "server/新文件.ts"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bench record merge and dual-cabin history normalization compute 1.00x baseline and carry-forward indices", () => {
  let hist = { version: 1, records: [] };
  hist = mergeBenchRecord(hist, {
    hash: "aaa1111",
    fullHash: "aaa11110000",
    ts: 1000,
    msg: "baseline",
    server: {
      SQLiteListPages300: { ns: 1000, bytes: 200 },
      SQLiteLoadPageBlocks200: { ns: 500, bytes: 100 },
    },
  });
  // Merge web metrics onto the same commit without clobbering server metrics
  hist = mergeBenchRecord(hist, {
    hash: "aaa1111",
    fullHash: "aaa11110000",
    ts: 1000,
    msg: "baseline",
    web: { bootTtiMs: 800, switchMedianMs: 40, bootHeapMB: 10 },
  });
  assert.equal(hist.records.length, 1);
  assert.equal(hist.records[0].server.SQLiteListPages300.ns, 1000);
  assert.equal(hist.records[0].web.switchMedianMs, 40);

  // Next commit only records faster server benchmarks (web carries forward)
  hist = mergeBenchRecord(hist, {
    hash: "bbb2222",
    fullHash: "bbb22220000",
    ts: 2000,
    msg: "optimize sql",
    server: {
      SQLiteListPages300: { ns: 500, bytes: 100 },
      SQLiteLoadPageBlocks200: { ns: 250, bytes: 50 },
    },
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "heinote-bench-hist-"));
  try {
    const p = path.join(dir, "bench-history.json");
    fs.writeFileSync(p, JSON.stringify(hist), "utf8");
    const norm = loadNormalizedBenchHistory(p);
    assert.equal(norm.length, 2);
    assert.equal(norm[0].perfIdx, 1);
    assert.equal(norm[0].memIdx, 1);
    assert.ok(norm[1].perfIdx < 1, `expected improved perfIdx < 1, got ${norm[1].perfIdx}`);
    assert.ok(norm[1].memIdx < 1, `expected improved memIdx < 1, got ${norm[1].memIdx}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
