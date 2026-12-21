#!/usr/bin/env node
/**
 * HeiNote Anti-Rot & System Complexity Collector (zero third-party dependencies).
 *
 * Scans first-parent commits on HEAD, tracks:
 * - Size & Test shield: LOC (Server/Web/Go biz & test), test count, real CI test durations
 * - System Complexity (AI Cognitive Load):
 *     1) Weighted mean file LOC = sum(L^2)/sum(L) (baseline 600 LOC)
 *     2) Long functions >= 100 LOC across Server TS, Web TS/TSX, and Go CLI/Desktop (baseline 80)
 *     3) Cross-module relative import edges across server/* & src/* (baseline 100)
 *     4) Boot context docs AGENTS.md (+ DESIGN.md / CONTRIBUTING.md) KB (baseline 4 KB)
 *   Combined via geometric mean -> dimensionless multiplier (1.00x baseline),
 *   plus rolling 20-commit working-set + boot-doc estimated cognitive load (k tokens).
 * - Architecture guards: monolith files (>= 1,000 LOC), SQLite tables, dependencies, rework rate, debt markers, cross-file duplication
 *
 * Usage:
 *   node scripts/health/collect.mjs [--out dist/health] [--ci-cache ~/.cache/heinote-health/ci-cache.json] [--skip-ci] [--ci-limit 100]
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BOOT_DOCS,
  COMPLEXITY_BASE,
  DuplicationTracker,
  analyzeCouplingGraph,
  analyzeSourceBuffer,
  classifyFile,
  computeComplexityIndex,
  fileKindLabel,
  isComplexityTracked,
  topModule,
} from "./analyzer.mjs";
import { measureEntryBundle } from "./bundle_budget.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function parseArgs(argv) {
  const args = {
    outDir: path.join(REPO_ROOT, "dist/health"),
    ciCache: path.join(REPO_ROOT, "dist/health/ci-cache.json"),
    benchHistory: "",
    skipCI: false,
    ciLimit: 100,
    repoSlug: "liu-zhengdong/heinote",
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--out" && argv[i + 1]) args.outDir = path.resolve(argv[++i]);
    else if (k === "--ci-cache" && argv[i + 1]) args.ciCache = path.resolve(argv[++i]);
    else if (k === "--bench-history" && argv[i + 1]) args.benchHistory = path.resolve(argv[++i]);
    else if (k === "--skip-ci") args.skipCI = true;
    else if (k === "--ci-limit" && argv[i + 1]) args.ciLimit = parseInt(argv[++i], 10) || 100;
    else if (k === "--repo" && argv[i + 1]) args.repoSlug = argv[++i];
  }
  if (!args.benchHistory) {
    args.benchHistory = path.join(args.outDir, "bench-history.json");
  }
  return args;
}

const CORE_BENCH_CPU_KEYS = [
  "SQLiteListPages300",
  "SQLiteLoadPageBlocks200",
  "FTS5Search300Pages",
  "CollabSnapshot200Blocks",
  "OTTransformBatch100",
  "HTTPListPages300",
];
const CORE_BENCH_MEM_KEYS = [
  "SQLiteListPages300",
  "SQLiteLoadPageBlocks200",
  "FTS5Search300Pages",
];

export function loadNormalizedBenchHistory(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return [];
  }
  const list = Array.isArray(raw?.records) ? raw.records : [];
  if (list.length === 0) return [];

  const baseSrv = list.find((r) => r?.server && CORE_BENCH_CPU_KEYS.some((k) => r.server[k]?.ns > 0))?.server || null;
  const baseWeb = list.find((r) => r?.web && (r.web.bootTtiMs > 0 || r.web.switchMedianMs > 0))?.web || null;

  let carriedSrv = null;
  let carriedWeb = null;

  return list.map((rec) => {
    const server = rec.server && typeof rec.server === "object" ? rec.server : {};
    const web = rec.web && typeof rec.web === "object" ? rec.web : {};
    if (CORE_BENCH_CPU_KEYS.some((k) => server[k]?.ns > 0)) carriedSrv = server;
    if (web.bootTtiMs > 0 || web.switchMedianMs > 0) carriedWeb = web;
    const effSrv = carriedSrv || server;
    const effWeb = carriedWeb || web;

    const perfRatios = [];
    if (baseSrv) {
      for (const k of CORE_BENCH_CPU_KEYS) {
        if (effSrv[k]?.ns > 0 && baseSrv[k]?.ns > 0) perfRatios.push(effSrv[k].ns / baseSrv[k].ns);
      }
    }
    if (baseWeb) {
      if (effWeb.bootTtiMs > 0 && baseWeb.bootTtiMs > 0) perfRatios.push(effWeb.bootTtiMs / baseWeb.bootTtiMs);
      if (effWeb.switchMedianMs > 0 && baseWeb.switchMedianMs > 0) perfRatios.push(effWeb.switchMedianMs / baseWeb.switchMedianMs);
    }
    const perfIdx = perfRatios.length > 0
      ? Number(Math.pow(perfRatios.reduce((a, b) => a * b, 1), 1 / perfRatios.length).toFixed(2))
      : null;

    const memRatios = [];
    if (baseSrv) {
      for (const k of CORE_BENCH_MEM_KEYS) {
        if (effSrv[k]?.bytes > 0 && baseSrv[k]?.bytes > 0) memRatios.push(effSrv[k].bytes / baseSrv[k].bytes);
      }
    }
    if (baseWeb && effWeb.bootHeapMB > 0 && baseWeb.bootHeapMB > 0) {
      memRatios.push(effWeb.bootHeapMB / baseWeb.bootHeapMB);
    }
    const memIdx = memRatios.length > 0
      ? Number(Math.pow(memRatios.reduce((a, b) => a * b, 1), 1 / memRatios.length).toFixed(2))
      : null;

    return {
      hash: rec.hash || "",
      fullHash: rec.fullHash || rec.hash || "",
      tag: rec.tag || "",
      ts: Number(rec.ts) || 0,
      msg: rec.msg || "",
      env: rec.env || "",
      perfIdx,
      memIdx,
      server,
      web,
    };
  });
}

function execText(bin, args, cwd = REPO_ROOT) {
  return execFileSync(bin, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function tryExecText(bin, args, cwd = REPO_ROOT) {
  try {
    return execText(bin, args, cwd);
  } catch {
    return "";
  }
}

const KNOWN_AUTHORS = {
  zhengdong: {
    id: "zhengdong",
    name: "政东",
    handle: "@liu-zhengdong",
    avatar: "https://github.com/liu-zhengdong.png?size=80",
    color: "#2383e2",
    initials: "政",
  },
};

function normAuthor(name, email) {
  const e = (email || "").toLowerCase();
  const n = (name || "").toLowerCase();
  if (e.includes("liuzhengdong") || e.includes("liu-zhengdong") || n.includes("l00937164") || n.includes("liuzhengdong")) {
    return "zhengdong";
  }
  return (name || "unknown").trim().toLowerCase().replace(/\s+/g, "-") || "unknown";
}

function parseRename(rawPath) {
  if (!rawPath.includes(" => ")) return [null, rawPath];
  const m = rawPath.match(/^(.*)\{(.*) => (.*)\}(.*)$/);
  if (m) {
    const oldP = (m[1] + m[2] + m[4]).replace(/\/+/g, "/");
    const newP = (m[1] + m[3] + m[4]).replace(/\/+/g, "/");
    return [oldP, newP];
  }
  const [oldP, newP] = rawPath.split(" => ", 2);
  return [oldP, newP];
}

/**
 * Batch-read git blobs via a single `git cat-file --batch` invocation.
 * Returns Map<spec, Buffer | null> where spec is `${commitHash}:${filePath}`.
 */
function batchReadGitBlobs(specs) {
  const result = new Map();
  if (specs.length === 0) return result;
  const uniqueSpecs = [...new Set(specs)];
  const input = uniqueSpecs.join("\n") + "\n";
  const proc = spawnSync("git", ["cat-file", "--batch"], {
    cwd: REPO_ROOT,
    input,
    maxBuffer: 512 * 1024 * 1024,
  });
  if (proc.error) throw proc.error;
  const buf = proc.stdout;
  let offset = 0;
  let idx = 0;
  while (offset < buf.length && idx < uniqueSpecs.length) {
    const nl = buf.indexOf(10, offset);
    if (nl === -1) break;
    const header = buf.subarray(offset, nl).toString("utf8");
    offset = nl + 1;
    const spec = uniqueSpecs[idx++];
    if (header.endsWith(" missing")) {
      result.set(spec, null);
      continue;
    }
    const parts = header.split(" ");
    const size = parseInt(parts[2], 10);
    if (Number.isNaN(size) || size < 0) {
      result.set(spec, null);
      continue;
    }
    const body = buf.subarray(offset, offset + size);
    result.set(spec, body);
    offset += size + 1; // skip trailing \n
  }
  return result;
}

function countGoModDeps(hash, relPath) {
  const txt = tryExecText("git", ["show", `${hash}:${relPath}`]);
  if (!txt) return 0;
  let n = 0;
  for (const ln of txt.split("\n")) {
    if (/^\t\S+\s+v/.test(ln)) n++;
  }
  return n;
}

function countNpmDeps(hash) {
  const txt = tryExecText("git", ["show", `${hash}:package.json`]);
  if (!txt) return 0;
  try {
    const pkg = JSON.parse(txt);
    return Object.keys(pkg.dependencies || {}).length + Object.keys(pkg.devDependencies || {}).length;
  } catch {
    return 0;
  }
}

function countSqliteTables(hash) {
  const out = tryExecText("git", ["grep", "-i", "CREATE TABLE", hash, "--", "server/"]);
  const names = new Set();
  for (const ln of out.split("\n")) {
    const m = ln.match(/CREATE TABLE(?:\s+IF NOT EXISTS)?\s+["`']?([a-zA-Z_][a-zA-Z0-9_]*)["`']?/i);
    if (m) names.add(m[1].toLowerCase());
  }
  return names.size;
}

function sumGrepCounts(out, filterFn = null) {
  let sum = 0;
  for (const ln of out.split("\n")) {
    if (!ln) continue;
    const idx = ln.lastIndexOf(":");
    if (idx <= 0) continue;
    if (filterFn && !filterFn(ln.slice(0, idx))) continue;
    const n = parseInt(ln.slice(idx + 1), 10);
    if (!Number.isNaN(n)) sum += n;
  }
  return sum;
}

function countTestsAndDebt(hash) {
  const goOut = tryExecText("git", ["grep", "-c", "-E", "^func Test", hash, "--", "cli/", "desktop/"]);
  const webOut = tryExecText("git", [
    "grep", "-c", "-E", "(^|[^a-zA-Z0-9_])(it|test)\\(", hash, "--", "src/",
  ]);
  const serverOut = tryExecText("git", [
    "grep", "-c", "-E", "(^|[^a-zA-Z0-9_])(it|test)\\(", hash, "--", "tests/",
  ]);
  const debtOut = tryExecText("git", [
    "grep", "-c", "-E", "(//|/\\*)[[:space:]]*(TODO|FIXME|HACK)\\b|@ts-ignore|@ts-expect-error|eslint-disable|t\\.Skip|(it|test|describe)\\.skip",
    hash, "--", "server/", "src/", "cli/", "desktop/", "schema.ts",
  ]);
  const goTests = sumGrepCounts(goOut, (f) => f.endsWith("_test.go"));
  const webTests = sumGrepCounts(webOut, (f) => f.includes(".test.") || f.includes(".spec."));
  const serverTests = sumGrepCounts(serverOut, (f) => f.includes(".test.") || f.includes(".spec."));
  const debt = sumGrepCounts(debtOut);
  return { goTests, webTests, serverTests, debt };
}

async function fetchGithubJSON(urlPath) {
  const ghOut = tryExecText("gh", ["api", urlPath]);
  if (ghOut) {
    try {
      return JSON.parse(ghOut);
    } catch {
      return null;
    }
  }
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "heinote-health-collector/1.0",
  };
  const tok = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (tok) headers.Authorization = `Bearer ${tok}`;
  try {
    const res = await fetch(`https://api.github.com/${urlPath}`, {
      headers,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function fetchRealCIDurations(repoSlug, cachePath, limit) {
  let cache = {};
  if (fs.existsSync(cachePath)) {
    try {
      cache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    } catch {
      cache = {};
    }
  }

  const runsData = await fetchGithubJSON(
    `repos/${repoSlug}/actions/workflows/ci.yml/runs?branch=main&status=completed&per_page=${Math.min(100, limit)}`
  );
  if (!runsData || !Array.isArray(runsData.workflow_runs)) {
    console.error("[health] GitHub Actions CI API unavailable; using cached CI durations only.");
    return cache;
  }

  const runs = runsData.workflow_runs;
  let fetched = 0;
  for (const r of runs) {
    if (r.conclusion !== "success") continue;
    const sha = r.head_sha;
    if (!sha || cache[sha]) continue;
    const jobsData = await fetchGithubJSON(`repos/${repoSlug}/actions/runs/${r.id}/jobs`);
    if (!jobsData || !Array.isArray(jobsData.jobs)) continue;
    let serverSec = null;
    let webSec = null;
    let goSec = null;
    for (const j of jobsData.jobs) {
      if (!Array.isArray(j.steps)) continue;
      if (/^test-web/i.test(j.name || "")) {
        const st = j.steps.find((s) => /vitest|unit test/i.test(s.name || ""));
        if (st?.started_at && st?.completed_at) {
          webSec = Math.max(1, Math.round((Date.parse(st.completed_at) - Date.parse(st.started_at)) / 1000));
        }
      }
      if (/^test-server/i.test(j.name || "")) {
        const st = j.steps.find((s) => /server test/i.test(s.name || ""));
        if (st?.started_at && st?.completed_at) {
          const d = Math.max(1, Math.round((Date.parse(st.completed_at) - Date.parse(st.started_at)) / 1000));
          serverSec = serverSec === null ? d : Math.max(serverSec, d);
        }
      }
      if (/^test-go/i.test(j.name || "")) {
        const st = j.steps.find((s) => /go test/i.test(s.name || ""));
        if (st?.started_at && st?.completed_at) {
          goSec = Math.max(1, Math.round((Date.parse(st.completed_at) - Date.parse(st.started_at)) / 1000));
        }
      }
    }
    if (serverSec !== null || webSec !== null || goSec !== null) {
      cache[sha] = {
        runId: r.id,
        serverSec: serverSec ?? 0,
        webSec: webSec ?? 0,
        goSec: goSec ?? 0,
        totalSec: (serverSec ?? 0) + (webSec ?? 0) + (goSec ?? 0),
        at: r.updated_at || r.created_at,
      };
      fetched++;
    }
  }

  if (fetched > 0) {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(cache, null, 2), "utf8");
    console.error(`[health] Fetched ${fetched} new CI duration records (total cached: ${Object.keys(cache).length}).`);
  }
  return cache;
}

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

async function main() {
  const t0 = Date.now();
  const args = parseArgs(process.argv);

  const rawLog = execText("git", [
    "-c", "core.quotepath=false",
    "log", "--first-parent", "--reverse",
    "--format=@@@%H|%h|%at|%an|%ae|%s",
    "--numstat",
  ]);

  const commitsRaw = [];
  let cur = null;
  for (const line of rawLog.split("\n")) {
    if (line.startsWith("@@@")) {
      if (cur) commitsRaw.push(cur);
      const parts = line.slice(3).split("|");
      cur = {
        hash: parts[0],
        short: parts[1],
        ts: parseInt(parts[2], 10),
        authorRaw: parts[3] || "",
        emailRaw: parts[4] || "",
        subject: parts.slice(5).join("|"),
        files: [],
      };
    } else if (cur && line.includes("\t")) {
      const segs = line.split("\t");
      if (segs.length >= 3) {
        const a = segs[0] === "-" ? 0 : parseInt(segs[0], 10) || 0;
        const d = segs[1] === "-" ? 0 : parseInt(segs[1], 10) || 0;
        cur.files.push([a, d, segs.slice(2).join("\t")]);
      }
    }
  }
  if (cur) commitsRaw.push(cur);

  // Collect all (commit:path) specs needed for incremental complexity analysis in ONE batch git call
  const blobSpecs = [];
  for (const c of commitsRaw) {
    for (const [, , rawP] of c.files) {
      const [, newP] = parseRename(rawP);
      if (isComplexityTracked(newP)) {
        blobSpecs.push(`${c.hash}:${newP}`);
      }
    }
  }
  const tBatch = Date.now();
  const blobs = batchReadGitBlobs(blobSpecs);
  console.error(`[health] Batch-read ${blobs.size} tracked blobs in ${((Date.now() - tBatch) / 1000).toFixed(2)}s`);

  const ciMap = args.skipCI ? {} : await fetchRealCIDurations(args.repoSlug, args.ciCache, args.ciLimit);

  const authors = { ...KNOWN_AUTHORS };
  const fileLines = new Map();
  const fileAnalysis = new Map();
  const dupTracker = new DuplicationTracker();

  let curNpmDeps = 0;
  let curGoDeps = 0;
  let curTables = 0;
  let curServerTests = 0;
  let curWebTests = 0;
  let curGoTests = 0;
  let curDebt = 0;

  const n = commitsRaw.length;
  const sampleIndices = new Set();
  for (let i = 0; i < n; i += 10) sampleIndices.add(i);
  for (let i = Math.max(0, n - 25); i < n; i++) sampleIndices.add(i);
  sampleIndices.add(n - 1);

  const fixWindow = [];
  const wsBytesWindow = [];
  const records = [];

  for (let idx = 0; idx < n; idx++) {
    const c = commitsRaw[idx];
    let addedCode = 0;
    let deletedCode = 0;
    let commitWorksetBytes = 0;
    const modules = new Set();
    let touchedPkg = false;
    let touchedGoMod = false;
    let touchedSchema = false;

    for (const [a, d, rawP] of c.files) {
      const [oldP, newP] = parseRename(rawP);
      let nextVal;
      if (oldP !== null && fileLines.has(oldP)) {
        nextVal = Math.max(0, fileLines.get(oldP) + a - d);
        fileLines.delete(oldP);
        fileAnalysis.delete(oldP);
        dupTracker.updateFile(oldP, null);
      } else {
        nextVal = Math.max(0, (fileLines.get(newP) || 0) + a - d);
      }
      if (nextVal === 0) {
        fileLines.delete(newP);
      } else {
        fileLines.set(newP, nextVal);
      }

      if (isComplexityTracked(newP)) {
        const buf = blobs.get(`${c.hash}:${newP}`) ?? null;
        if (!buf) {
          fileAnalysis.delete(newP);
          dupTracker.updateFile(newP, null);
        } else {
          const info = analyzeSourceBuffer(newP, buf);
          fileAnalysis.set(newP, info);
          if (!BOOT_DOCS.has(newP)) {
            commitWorksetBytes += info.bytes;
            dupTracker.updateFile(newP, info.dup);
          }
        }
      }

      const { isCode } = classifyFile(newP);
      if (isCode) {
        addedCode += a;
        deletedCode += d;
        modules.add(topModule(newP));
      }
      if (newP === "package.json") touchedPkg = true;
      if (newP === "cli/go.mod" || newP === "desktop/go.mod") touchedGoMod = true;
      if (newP.startsWith("server/") && newP.endsWith(".ts")) touchedSchema = true;
    }

    if (idx === 0 || touchedPkg) curNpmDeps = countNpmDeps(c.hash);
    if (idx === 0 || touchedGoMod) {
      curGoDeps = countGoModDeps(c.hash, "cli/go.mod") + countGoModDeps(c.hash, "desktop/go.mod");
    }
    if (idx === 0 || touchedSchema) curTables = countSqliteTables(c.hash);
    if (sampleIndices.has(idx)) {
      const snap = countTestsAndDebt(c.hash);
      curServerTests = snap.serverTests;
      curWebTests = snap.webTests;
      curGoTests = snap.goTests;
      curDebt = snap.debt;
    }

    // Aggregate file line metrics + weighted file LOC
    let serverBiz = 0, serverTest = 0, webBiz = 0, webTest = 0, goBiz = 0, goTest = 0;
    let bigFiles = 0, maxLoc = 0, maxFile = "";
    let bizNonCssSum = 0, bizNonCssSqSum = 0;

    for (const [p, ln] of fileLines.entries()) {
      const { cat } = classifyFile(p);
      if (cat === "server_biz") {
        serverBiz += ln;
        bizNonCssSum += ln;
        bizNonCssSqSum += ln * ln;
        if (ln >= 1000) bigFiles++;
        if (ln > maxLoc) { maxLoc = ln; maxFile = p; }
      } else if (cat === "server_test") {
        serverTest += ln;
      } else if (cat === "go_biz") {
        goBiz += ln;
        bizNonCssSum += ln;
        bizNonCssSqSum += ln * ln;
        if (ln >= 1000) bigFiles++;
        if (ln > maxLoc) { maxLoc = ln; maxFile = p; }
      } else if (cat === "go_test") {
        goTest += ln;
      } else if (cat === "web_biz") {
        webBiz += ln;
        if (!p.endsWith(".css")) {
          bizNonCssSum += ln;
          bizNonCssSqSum += ln * ln;
          if (ln >= 1000) bigFiles++;
          if (ln > maxLoc) { maxLoc = ln; maxFile = p; }
        }
      } else if (cat === "web_test") {
        webTest += ln;
      }
    }

    // Aggregate structural complexity factors from live fileAnalysis map
    let totalLongFuncs = 0;
    let bootBytes = 0;
    const edgeSet = new Set();
    for (const [p, info] of fileAnalysis.entries()) {
      if (BOOT_DOCS.has(p)) {
        bootBytes += info.bytes;
      } else {
        totalLongFuncs += info.longFuncs;
        for (const e of info.edges) edgeSet.add(e);
      }
    }

    const wFileLoc = bizNonCssSum > 0 ? Math.round(bizNonCssSqSum / bizNonCssSum) : 0;
    const couplingGraph = analyzeCouplingGraph(edgeSet);
    const coupling = couplingGraph.coupling;
    const totalCoupling = couplingGraph.totalEdges;
    const chainDepth = couplingGraph.maxDepth;
    const cycleNodes = couplingGraph.cycleNodes;
    const bootKB = Number((bootBytes / 1024).toFixed(1));

    const complexity = computeComplexityIndex({ wFileLoc, longFuncs: totalLongFuncs, coupling, bootKB });
    const dupSummary = dupTracker.getSummary();

    // Rolling 20-commit working set cognitive load estimate (k tokens)
    if (commitWorksetBytes > 0) {
      wsBytesWindow.push(commitWorksetBytes);
      if (wsBytesWindow.length > 20) wsBytesWindow.shift();
    }
    const medWsBytes = median(wsBytesWindow);
    const bootTok = bootBytes / 2.4;
    const wsTok = medWsBytes / 3.5;
    const cogTokK = Number(((bootTok + wsTok) / 1000).toFixed(1));
    const wsKB = Number((commitWorksetBytes / 1024).toFixed(1));

    const bizLoc = serverBiz + webBiz + goBiz;
    const testLoc = serverTest + webTest + goTest;
    const totalLoc = bizLoc + testLoc;
    const testRatio = bizLoc > 0 ? Number(((testLoc / bizLoc) * 100).toFixed(1)) : 0;

    const subj = c.subject || "";
    const isFix = /^(fix|hotfix|bugfix)(\(|:|\s)/i.test(subj) || subj.includes("修复");
    const isRefactor = /^(refactor|chore|cleanup|simplify)(\(|:|\s)/i.test(subj) || (addedCode - deletedCode < -80);
    fixWindow.push(isFix ? 1 : 0);
    if (fixWindow.length > 20) fixWindow.shift();
    const fixRate = Number(((fixWindow.reduce((s, v) => s + v, 0) / fixWindow.length) * 100).toFixed(1));

    const aid = normAuthor(c.authorRaw, c.emailRaw);
    if (!authors[aid]) {
      authors[aid] = {
        id: aid,
        name: c.authorRaw || aid,
        handle: "",
        avatar: "",
        color: "#0f7b6c",
        initials: (c.authorRaw || aid).slice(0, 1).toUpperCase(),
      };
    }

    const ci = ciMap[c.hash] || null;
    records.push({
      i: idx + 1,
      hash: c.hash,
      h: c.short,
      ts: c.ts,
      a: aid,
      s: subj,
      add: addedCode,
      del: deletedCode,
      net: addedCode - deletedCode,
      files: c.files.length,
      mods: modules.size,
      serverBiz,
      serverTest,
      webBiz,
      webTest,
      goBiz,
      goTest,
      total: totalLoc,
      testRatio,
      bigFiles,
      maxLoc,
      maxFile,
      tables: curTables,
      deps: curNpmDeps + curGoDeps,
      npmDeps: curNpmDeps,
      goDeps: curGoDeps,
      tests: curServerTests + curWebTests + curGoTests,
      serverTests: curServerTests,
      webTests: curWebTests,
      goTests: curGoTests,
      debt: curDebt,
      fixRate,
      isFix,
      isRefactor,
      // System complexity & cognitive load fields
      complexity,
      wFileLoc,
      longFuncs: totalLongFuncs,
      coupling,
      totalCoupling,
      chainDepth,
      cycleNodes,
      bootKB,
      wsKB,
      cogTokK,
      dupRate: dupSummary.dupRate,
      dupLines: dupSummary.dupLines,
      // Real CI timings
      testSec: ci ? ci.totalSec : null,
      serverTestSec: ci ? ci.serverSec : null,
      webTestSec: ci ? ci.webSec : null,
      goTestSec: ci ? ci.goSec : null,
      ciRunId: ci ? ci.runId : null,
    });
  }

  // Final HEAD top monolith files
  const topBigFiles = [];
  for (const [p, ln] of fileLines.entries()) {
    const { cat } = classifyFile(p);
    if ((cat === "server_biz" || cat === "go_biz" || (cat === "web_biz" && !p.endsWith(".css"))) && ln >= 1000) {
      topBigFiles.push({ path: p, loc: ln, kind: fileKindLabel(p) });
    }
  }
  topBigFiles.sort((a, b) => b.loc - a.loc);

  // Final HEAD complexity hotspots (longest functions + heaviest React state components)
  const funcHotspots = [];
  const webStateHotspots = [];
  for (const [p, info] of fileAnalysis.entries()) {
    if (info.funcDetails && info.funcDetails.length > 0) {
      for (const fn of info.funcDetails) {
        const kindLabel = fn.lang === "Go" ? "Go 函数" : fn.lang === "Server" ? "服务端函数" : "前端函数";
        funcHotspots.push({
          kind: kindLabel,
          path: p,
          line: fn.line,
          label: `${fn.displayName}()`,
          metric: `${fn.loc.toLocaleString("zh-CN")} 行`,
          score: fn.loc + fn.branches * 2,
          severity: fn.loc >= 350 ? "high" : "med",
        });
      }
    }
    if ((info.states + info.effects) >= 15) {
      webStateHotspots.push({
        kind: "Web 状态",
        path: p,
        line: 1,
        label: p.split("/").pop(),
        metric: `${info.states} state · ${info.effects} effect`,
        score: (info.states + info.effects) * 14,
        severity: info.states >= 30 ? "high" : "med",
      });
    }
  }
  funcHotspots.sort((a, b) => b.score - a.score);
  webStateHotspots.sort((a, b) => b.score - a.score);
  const complexityHotspots = [...funcHotspots.slice(0, 8), ...webStateHotspots.slice(0, 6)]
    .sort((a, b) => b.score - a.score)
    .slice(0, 12);

  const topDuplicates = dupTracker.getTopPairs({ top: 15 });

  const benchHistory = loadNormalizedBenchHistory(args.benchHistory);
  let bundle = null;
  try {
    const b = measureEntryBundle(path.join(REPO_ROOT, "dist"));
    bundle = {
      entryJsGzipKB: Number(b.entryJsGzipKB.toFixed(1)),
      entryCssGzipKB: Number(b.entryCssGzipKB.toFixed(1)),
      jsChunks: b.entryFiles.filter((f) => f.kind === "js").length,
      cssChunks: b.entryFiles.filter((f) => f.kind === "css").length,
    };
  } catch {
    bundle = null;
  }

  const ciMeasuredCount = records.filter((r) => r.testSec !== null).length;
  const payload = {
    repo: args.repoSlug,
    branch: "main",
    generatedAt: Math.floor(Date.now() / 1000),
    ciMeasuredCount,
    benchCount: benchHistory.length,
    bundle,
    complexityBaseline: COMPLEXITY_BASE,
    authors: Object.values(authors),
    topBigFiles: topBigFiles.slice(0, 15),
    complexityHotspots,
    topDuplicates,
    benchHistory,
    commits: records,
  };

  fs.mkdirSync(args.outDir, { recursive: true });
  const metricsPath = path.join(args.outDir, "metrics.json");
  fs.writeFileSync(metricsPath, JSON.stringify(payload), "utf8");

  const tplPath = path.join(__dirname, "template.html");
  const tpl = fs.readFileSync(tplPath, "utf8");
  const safeJson = JSON.stringify(payload).replace(/<\//g, "<\\/");
  const rendered = tpl.replace("__INLINE_METRICS__", () => safeJson);
  fs.writeFileSync(path.join(args.outDir, "index.html"), rendered, "utf8");

  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  const last = records[records.length - 1];
  console.log(
    `[health] Built ${records.length} commits (${ciMeasuredCount} CI timings, ${benchHistory.length} bench snapshots) in ${elapsed}s -> ${args.outDir}\n` +
    `         LOC=${last.total} | Complexity=${last.complexity}x (wFile=${last.wFileLoc}, funcs=${last.longFuncs}, netEdges=${last.coupling}/${last.totalCoupling}, depth=${last.chainDepth}, cycles=${last.cycleNodes}, boot=${last.bootKB}KB, dup=${last.dupRate}%, cog~${last.cogTokK}k tok)\n` +
    `         Tests=${last.tests} (Srv ${last.serverTests} / Web ${last.webTests} / Go ${last.goTests}) | BigFiles=${last.bigFiles} | Tables=${last.tables} | FixRate20=${last.fixRate}%`
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error("[health] Fatal:", err);
    process.exit(1);
  });
}
