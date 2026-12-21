import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseSync } from "vite";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_ROOT = path.join(ROOT, "src");
const SERVER_ROOT = path.join(ROOT, "server");

// Explicit allowlist for sub-second (<1000ms) setInterval timers in src/.
// Each entry must be bounded in lifetime (cleared on unmount/finish).
const SUB_SECOND_INTERVAL_ALLOWLIST = new Set([
  "features/account/DataImport.tsx", // 700ms import job progress poll, cleared when idle/unmounted
  "features/account/useImports.ts", // 700ms import job progress poll, cleared when idle/unmounted
  "features/memos/useVoiceRecorder.ts", // 200ms timer / 90ms audio waveform meter during active recording
]);

// Explicit allowlist for components that render <iframe>.
const IFRAME_COMPONENT_ALLOWLIST = new Set([
  "features/artifact/AppSurface.tsx", // active sandboxed App artifact surface
  "features/editor/EmbedBlock.tsx", // explicit embedded webpage/iframe block
  "features/editor/FilePreviewModal.tsx", // active modal PDF/HTML file preview
  "features/export/export-html.tsx", // HTML export template markup
]);

// Explicit allowlist for CSS files using backdrop-filter (expensive compositor blur layer).
const BACKDROP_FILTER_CSS_ALLOWLIST = new Set([
  "components/desktop-chrome.css",
  "components/page-outline.css",
  "features/canvas/canvas.css",
  "features/editor/file-preview.css",
  "styles/index.css",
]);

// Legacy baseline for `db.prepare(...)` inside loops in server/ (ratchet-only: never add new files or raise counts).
// Prefer hoisting statements outside loops or batching IN queries.
const SERVER_LOOP_SQL_BASELINE: Record<string, number> = {
  "agent-runners.ts": 2,
  "collaboration.ts": 9,
  "files.ts": 2,
  "import.ts": 1,
  "maintenance.ts": 6,
  "migrations/003-quota-columns.ts": 1,
  "purge.ts": 10,
  "quotas.ts": 1,
  "search-index.ts": 1,
  "tree-transfer.ts": 13,
  "webhooks.ts": 2,
};

type AstNode = Record<string, unknown> & { type: string; start?: number; end?: number };

function normalizeRelPath(file: string): string {
  return file.replaceAll("\\", "/");
}

function lineAtOffset(src: string, offset: number): number {
  let ln = 1;
  for (let i = 0; i < offset && i < src.length; i++) {
    if (src.charCodeAt(i) === 10) ln++;
  }
  return ln;
}

function unwrapExpr(node: unknown): AstNode | null {
  let cur = node as AstNode | null;
  while (
    cur &&
    (cur.type === "ParenthesizedExpression" ||
      cur.type === "TSAsExpression" ||
      cur.type === "TSTypeAssertion" ||
      cur.type === "TSSatisfiesExpression" ||
      cur.type === "TSNonNullExpression")
  ) {
    cur = (cur.expression as AstNode | null) ?? null;
  }
  return cur;
}

function calleeName(node: unknown): string {
  const u = unwrapExpr(node);
  if (!u) return "";
  if (u.type === "Identifier" && typeof u.name === "string") return u.name;
  if (
    u.type === "MemberExpression" &&
    !u.computed &&
    u.property &&
    typeof u.property === "object" &&
    (u.property as AstNode).type === "Identifier"
  ) {
    return String((u.property as AstNode).name || "");
  }
  return "";
}

function isCleanupReturnExpr(raw: unknown): boolean {
  const expr = unwrapExpr(raw);
  if (!expr) return false;
  if (expr.type === "Identifier" && expr.name === "undefined") return false;
  if (expr.type === "Literal" && expr.value === null) return false;
  if (expr.type === "UnaryExpression" && expr.operator === "void") return false;
  return true;
}

function walkAst(node: unknown, visit: (n: AstNode) => boolean | void): void {
  if (!node || typeof node !== "object" || typeof (node as AstNode).type !== "string") return;
  const astNode = node as AstNode;
  if (visit(astNode) === false) return;
  for (const key of Object.keys(astNode)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
    const val = astNode[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === "object" && typeof (item as AstNode).type === "string") {
          walkAst(item, visit);
        }
      }
    } else if (val && typeof val === "object" && typeof (val as AstNode).type === "string") {
      walkAst(val, visit);
    }
  }
}

function collectPerfAllowLines(src: string): Set<number> {
  const allowed = new Set<number>();
  const lines = src.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /\/\/\s*perf:allow\s+\S|\/\*\s*perf:allow\s+\S/.exec(lines[i]);
    if (m) {
      allowed.add(i + 1);
      allowed.add(i + 2);
    }
  }
  return allowed;
}

export interface WebPerfScanResult {
  effectLeaks: string[];
  subSecondIntervals: string[];
  iframeComponents: string[];
}

export function scanWebPerfSource(relPath: string, sourceText: string): WebPerfScanResult {
  const rel = normalizeRelPath(relPath);
  const { program, errors } = parseSync(rel, sourceText, {
    lang: rel.endsWith(".tsx") ? "tsx" : "ts",
  });
  assert.equal(errors.length, 0, `AST parse error in src/${rel}: ${errors[0]?.message ?? ""}`);

  const constNumbers = new Map<string, number>();
  walkAst(program, (node) => {
    if (node.type === "VariableDeclarator" && node.id && (node.id as AstNode).type === "Identifier" && node.init) {
      const init = unwrapExpr(node.init);
      if (init?.type === "Literal" && typeof init.value === "number" && Number.isFinite(init.value)) {
        constNumbers.set(String((node.id as AstNode).name), init.value);
      }
    }
  });

  const effectLeaks: string[] = [];
  const subSecondIntervals: string[] = [];
  let hasIframe = false;

  walkAst(program, (node) => {
    if (
      node.type === "JSXOpeningElement" &&
      node.name &&
      (node.name as AstNode).type === "JSXIdentifier" &&
      (node.name as AstNode).name === "iframe"
    ) {
      hasIframe = true;
    }

    if (node.type === "CallExpression") {
      const name = calleeName(node.callee);
      const args = Array.isArray(node.arguments) ? node.arguments : [];

      if ((name === "useEffect" || name === "useLayoutEffect") && args.length >= 1) {
        const cb = unwrapExpr(args[0]);
        if (
          cb &&
          (cb.type === "ArrowFunctionExpression" || cb.type === "FunctionExpression") &&
          cb.body &&
          (cb.body as AstNode).type === "BlockStatement"
        ) {
          const subs = new Set<string>();
          let hasCleanupReturn = false;
          walkAst(cb.body, (cur) => {
            if (
              cur.type === "ArrowFunctionExpression" ||
              cur.type === "FunctionExpression" ||
              cur.type === "FunctionDeclaration"
            ) {
              return false;
            }
            if (cur.type === "CallExpression") {
              const cn = calleeName(cur.callee);
              if (cn === "setInterval" || cn === "addEventListener") subs.add(cn);
            }
            if (cur.type === "NewExpression") {
              const cn = calleeName(cur.callee);
              if (cn === "ResizeObserver" || cn === "MutationObserver") subs.add(cn);
            }
            if (cur.type === "ReturnStatement" && cur.argument && isCleanupReturnExpr(cur.argument)) {
              hasCleanupReturn = true;
            }
          });
          if (subs.size > 0 && !hasCleanupReturn) {
            effectLeaks.push(
              `${rel}:${lineAtOffset(sourceText, node.start ?? 0)} ${name} registers ${[...subs].join("/")} without returning cleanup`,
            );
          }
        }
      }

      if (name === "setInterval" && args.length >= 2) {
        const arg = unwrapExpr(args[1]);
        const ms =
          arg?.type === "Literal" && typeof arg.value === "number"
            ? arg.value
            : arg?.type === "Identifier" && typeof arg.name === "string"
              ? (constNumbers.get(arg.name) ?? null)
              : null;
        if (ms !== null && ms < 1000) {
          subSecondIntervals.push(`${rel}:${lineAtOffset(sourceText, node.start ?? 0)} setInterval(${ms}ms)`);
        }
      }
    }
  });

  return {
    effectLeaks,
    subSecondIntervals,
    iframeComponents: hasIframe ? [rel] : [],
  };
}

export interface ServerPerfScanResult {
  loopRegexp: string[];
  loopSubprocess: string[];
  loopSqlPrepare: string[];
}

export function scanServerPerfSource(relPath: string, sourceText: string): ServerPerfScanResult {
  const rel = normalizeRelPath(relPath);
  const { program, errors } = parseSync(rel, sourceText, { lang: "ts" });
  assert.equal(errors.length, 0, `AST parse error in server/${rel}: ${errors[0]?.message ?? ""}`);

  const allowedLines = collectPerfAllowLines(sourceText);
  const loopRegexp: string[] = [];
  const loopSubprocess: string[] = [];
  const loopSqlPrepare: string[] = [];

  const walkLoop = (node: unknown, loopDepth: number): void => {
    if (!node || typeof node !== "object" || typeof (node as AstNode).type !== "string") return;
    const n = node as AstNode;

    if (
      n.type === "ForStatement" ||
      n.type === "ForInStatement" ||
      n.type === "ForOfStatement" ||
      n.type === "WhileStatement" ||
      n.type === "DoWhileStatement"
    ) {
      for (const k of Object.keys(n)) {
        if (k === "type" || k === "start" || k === "end" || k === "loc") continue;
        const v = n[k];
        if (Array.isArray(v)) {
          for (const item of v) walkLoop(item, loopDepth + 1);
        } else {
          walkLoop(v, loopDepth + 1);
        }
      }
      return;
    }

    if (n.type === "ArrowFunctionExpression" || n.type === "FunctionExpression" || n.type === "FunctionDeclaration") {
      walkLoop(n.body, 0);
      return;
    }

    if (loopDepth > 0) {
      const ln = lineAtOffset(sourceText, n.start ?? 0);
      if (!allowedLines.has(ln)) {
        if (n.type === "NewExpression" && calleeName(n.callee) === "RegExp") {
          loopRegexp.push(`server/${rel}:${ln} new RegExp() inside loop (hoist or annotate // perf:allow <reason>)`);
        }
        if (n.type === "CallExpression") {
          const cn = calleeName(n.callee);
          if (cn === "execFileSync" || cn === "execSync" || cn === "spawnSync") {
            loopSubprocess.push(`server/${rel}:${ln} ${cn}() inside loop (batch or annotate // perf:allow <reason>)`);
          }
          if (cn === "prepare" && n.callee && (n.callee as AstNode).type === "MemberExpression") {
            const objNode = (n.callee as AstNode).object as AstNode | undefined;
            const objText =
              objNode && typeof objNode.start === "number" && typeof objNode.end === "number"
                ? sourceText.slice(objNode.start, objNode.end)
                : "";
            if (/(?:^|\.)db$|database/i.test(objText)) {
              loopSqlPrepare.push(`server/${rel}:${ln} ${objText}.prepare() inside loop`);
            }
          }
        }
      }
    }

    for (const k of Object.keys(n)) {
      if (k === "type" || k === "start" || k === "end" || k === "loc") continue;
      const v = n[k];
      if (Array.isArray(v)) {
        for (const item of v) walkLoop(item, loopDepth);
      } else {
        walkLoop(v, loopDepth);
      }
    }
  };

  walkLoop(program, 0);
  return { loopRegexp, loopSubprocess, loopSqlPrepare };
}

function listFiles(rootDir: string, extRe: RegExp): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(rootDir, { recursive: true })) {
    if (typeof entry !== "string") continue;
    const rel = normalizeRelPath(entry);
    if (extRe.test(rel) && !/(\.test\.|\.spec\.)/.test(rel)) out.push(rel);
  }
  return out.sort();
}

test("perf guard AST scanner catches web & server anti-patterns and honors cleanup / perf:allow", () => {
  const webBad = scanWebPerfSource(
    "components/Demo.tsx",
    `
      const FAST_MS = 250 as const;
      function Demo() {
        useEffect(() => {
          window.addEventListener("resize", () => {});
          window.setInterval(() => {}, FAST_MS);
        }, []);
        useEffect(() => {
          if (!ready) return undefined;
          const ro = new ResizeObserver(() => {});
          ro.observe(document.body);
        }, []);
        useLayoutEffect(() => {
          const id = setInterval(() => {}, 1500);
          return () => clearInterval(id);
        }, []);
        return <iframe src="/x" />;
      }
    `,
  );
  assert.equal(webBad.effectLeaks.length, 2);
  assert.equal(webBad.subSecondIntervals.length, 1);
  assert.deepEqual(webBad.iframeComponents, ["components/Demo.tsx"]);

  const srvBad = scanServerPerfSource(
    "demo.ts",
    `
      function work(items: string[], db: any) {
        for (const item of items) {
          const re = new RegExp(item);
          execFileSync("echo", [item]);
          db.prepare("SELECT ?").get(item);
          // perf:allow intentional migration DDL
          db.prepare("SELECT 1").get();
        }
      }
    `,
  );
  assert.equal(srvBad.loopRegexp.length, 1);
  assert.equal(srvBad.loopSubprocess.length, 1);
  assert.equal(srvBad.loopSqlPrepare.length, 1);
});

test("src/ effects registering setInterval, addEventListener, ResizeObserver, or MutationObserver return cleanup", () => {
  const leaks: string[] = [];
  for (const rel of listFiles(SRC_ROOT, /\.(ts|tsx)$/)) {
    const text = readFileSync(path.join(SRC_ROOT, rel), "utf8");
    leaks.push(...scanWebPerfSource(rel, text).effectLeaks);
  }
  assert.deepEqual(leaks, [], `Found React effect listener/observer/interval leaks:\n${leaks.join("\n")}`);
});

test("src/ restricts sub-second (<1000ms) setInterval timers to explicit allowlist without stale entries", () => {
  const violations: string[] = [];
  const seenFiles = new Set<string>();
  for (const rel of listFiles(SRC_ROOT, /\.(ts|tsx)$/)) {
    const text = readFileSync(path.join(SRC_ROOT, rel), "utf8");
    const hits = scanWebPerfSource(rel, text).subSecondIntervals;
    if (hits.length > 0) {
      seenFiles.add(rel);
      if (!SUB_SECOND_INTERVAL_ALLOWLIST.has(rel)) violations.push(...hits);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Unapproved <1000ms setInterval (prefer push/WS or >=1000ms interval):\n${violations.join("\n")}`,
  );
  for (const allowed of SUB_SECOND_INTERVAL_ALLOWLIST) {
    assert.ok(seenFiles.has(allowed), `Stale SUB_SECOND_INTERVAL_ALLOWLIST entry: ${allowed}`);
  }
});

test("src/ restricts <iframe> rendering to explicit allowlisted components without stale entries", () => {
  const violations: string[] = [];
  const seenFiles = new Set<string>();
  for (const rel of listFiles(SRC_ROOT, /\.tsx$/)) {
    const text = readFileSync(path.join(SRC_ROOT, rel), "utf8");
    const hits = scanWebPerfSource(rel, text).iframeComponents;
    if (hits.length > 0) {
      seenFiles.add(rel);
      if (!IFRAME_COMPONENT_ALLOWLIST.has(rel)) violations.push(rel);
    }
  }
  assert.deepEqual(violations, [], `Unapproved <iframe> component:\n${violations.join("\n")}`);
  for (const allowed of IFRAME_COMPONENT_ALLOWLIST) {
    assert.ok(seenFiles.has(allowed), `Stale IFRAME_COMPONENT_ALLOWLIST entry: ${allowed}`);
  }
});

test("src/ restricts backdrop-filter CSS usage to explicit allowlist without stale entries", () => {
  const violations: string[] = [];
  const seenFiles = new Set<string>();
  for (const rel of listFiles(SRC_ROOT, /\.css$/)) {
    const cssText = readFileSync(path.join(SRC_ROOT, rel), "utf8").replace(/\/\*[^]*?\*\//g, "");
    if (!/(?:^|[;\s{])(?:-webkit-)?backdrop-filter\s*:/m.test(cssText)) continue;
    seenFiles.add(rel);
    if (!BACKDROP_FILTER_CSS_ALLOWLIST.has(rel)) {
      violations.push(`src/${rel}: unapproved backdrop-filter (avoid compositor blur in frequently repainted UI)`);
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
  for (const allowed of BACKDROP_FILTER_CSS_ALLOWLIST) {
    assert.ok(seenFiles.has(allowed), `Stale BACKDROP_FILTER_CSS_ALLOWLIST entry: ${allowed}`);
  }
});

test("server/ forbids loop-level RegExp/subprocess compilation and ratchets loop db.prepare() calls", () => {
  const hardViolations: string[] = [];
  const sqlViolations: string[] = [];
  const seenSqlCounts = new Map<string, number>();

  for (const rel of listFiles(SERVER_ROOT, /\.ts$/)) {
    const text = readFileSync(path.join(SERVER_ROOT, rel), "utf8");
    const res = scanServerPerfSource(rel, text);
    hardViolations.push(...res.loopRegexp, ...res.loopSubprocess);
    if (res.loopSqlPrepare.length > 0) {
      seenSqlCounts.set(rel, res.loopSqlPrepare.length);
      const limit = SERVER_LOOP_SQL_BASELINE[rel] ?? 0;
      if (res.loopSqlPrepare.length > limit) {
        sqlViolations.push(
          `server/${rel}: ${res.loopSqlPrepare.length} loop db.prepare() calls (limit ${limit}):\n  ${res.loopSqlPrepare.join("\n  ")}`,
        );
      }
    }
  }

  assert.deepEqual(hardViolations, [], `Server loop perf violations:\n${hardViolations.join("\n")}`);
  assert.deepEqual(
    sqlViolations,
    [],
    `New or increased loop db.prepare() calls (hoist prepared statements outside loops):\n${sqlViolations.join("\n")}`,
  );
  for (const [rel, base] of Object.entries(SERVER_LOOP_SQL_BASELINE)) {
    const cur = seenSqlCounts.get(rel) ?? 0;
    assert.ok(cur > 0, `Stale SERVER_LOOP_SQL_BASELINE entry (now 0, please remove): ${rel} (was ${base})`);
  }
});
