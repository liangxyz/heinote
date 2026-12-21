#!/usr/bin/env node
/**
 * HeiNote Anti-Rot Ratchet Guard & Agent Complexity Hotspot Scanner.
 * Zero third-party dependencies. Shares analysis primitives with `collect.mjs` via `analyzer.mjs`.
 *
 * Usage:
 *   node scripts/health/check.mjs                     # Run hard ratchet gate against current workspace
 *   node scripts/health/check.mjs --hotspots [N]      # Print Top N complexity hotspots for Agent/human refactoring
 *   node scripts/health/check.mjs --hotspots --dir server --json
 *   node scripts/health/check.mjs --ratchet           # One-way tighten ratchet.json downward after refactoring
 *   node scripts/health/check.mjs --github-summary    # Run gate and append Markdown summary to $GITHUB_STEP_SUMMARY
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BOOT_DOCS,
  DuplicationTracker,
  analyzeCouplingGraph,
  analyzeSourceBuffer,
  computeComplexityIndex,
  countDebtMarkers,
  fileKindLabel,
  isBizNonCss,
  isDebtTracked,
} from "./analyzer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, "../..");
const DEFAULT_RATCHET_PATH = path.join(__dirname, "ratchet.json");

export const DEFAULT_LIMITS = {
  newFileMaxLoc: 800,
  fileBuffer: 50,
  newFuncMaxLoc: 150,
  funcBuffer: 20,
  newComponentMaxStates: 25,
  stateBuffer: 3,
  agentsMdMaxKB: 24,
};

function listWorkspaceFiles(rootDir) {
  const out = execFileSync(
    "git",
    ["-c", "core.quotepath=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: rootDir, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }
  );
  return out
    .split("\0")
    .filter((s) => s && fs.existsSync(path.join(rootDir, s)));
}

/**
 * Scan current on-disk workspace (including unstaged edits and newly created files).
 */
export function scanWorkspace(rootDir = DEFAULT_ROOT, opts = {}) {
  const files = opts.files || listWorkspaceFiles(rootDir);
  const bizFiles = new Map(); // path -> { path, loc, bytes, kind }
  const longFuncsMap = new Map(); // key -> { key, path, lang, name, displayName, line, endLine, loc, branches }
  const webComponents = new Map(); // path -> { path, states, effects, loc }
  const dupTracker = new DuplicationTracker();
  const edgeSet = new Set();
  const modFanIn = new Map();
  const modFanOut = new Map();
  let bootBytes = 0;
  let agentsBytes = 0;
  let debtMarkers = 0;
  const debtByFile = new Map();

  for (const rel of files) {
    const abs = path.join(rootDir, rel);
    let stat;
    try {
      stat = fs.statSync(abs);
      if (!stat.isFile()) continue;
    } catch {
      continue;
    }

    if (BOOT_DOCS.has(rel)) {
      bootBytes += stat.size;
      if (rel === "AGENTS.md") agentsBytes = stat.size;
      continue;
    }

    const biz = isBizNonCss(rel);
    const debtTracked = isDebtTracked(rel) && /\.(go|ts|tsx|js|jsx)$/.test(rel);
    if (!biz && !debtTracked) continue;

    const buf = fs.readFileSync(abs);
    if (debtTracked && !biz) {
      const dm = countDebtMarkers(buf.toString("utf8"));
      if (dm > 0) {
        debtMarkers += dm;
        debtByFile.set(rel, dm);
      }
      continue;
    }

    const info = analyzeSourceBuffer(rel, buf);
    if (!info) continue;
    if (info.debtCount > 0) {
      debtMarkers += info.debtCount;
      debtByFile.set(rel, info.debtCount);
    }

    bizFiles.set(rel, {
      path: rel,
      loc: info.loc,
      bytes: info.bytes,
      kind: fileKindLabel(rel),
    });
    if (info.dup) dupTracker.updateFile(rel, info.dup);

    for (const fn of info.funcDetails) {
      longFuncsMap.set(fn.key, { ...fn, path: rel });
    }
    if (info.states > 0 || info.effects > 0) {
      webComponents.set(rel, {
        path: rel,
        states: info.states,
        effects: info.effects,
        loc: info.loc,
      });
    }
    for (const e of info.edges) {
      edgeSet.add(e);
    }
  }

  for (const edge of edgeSet) {
    const [src, dst] = edge.split("->");
    modFanOut.set(src, (modFanOut.get(src) || 0) + 1);
    modFanIn.set(dst, (modFanIn.get(dst) || 0) + 1);
  }

  let locSum = 0;
  let locSqSum = 0;
  let bigFilesCount = 0;
  for (const f of bizFiles.values()) {
    locSum += f.loc;
    locSqSum += f.loc * f.loc;
    if (f.loc >= 1000) bigFilesCount++;
  }
  const wFileLoc = locSum > 0 ? Math.round(locSqSum / locSum) : 0;
  const longFuncsCount = longFuncsMap.size;
  const couplingGraph = analyzeCouplingGraph(edgeSet);
  const couplingEdges = couplingGraph.coupling;
  const totalCouplingEdges = couplingGraph.totalEdges;
  const maxChainDepth = couplingGraph.maxDepth;
  const cycleNodes = couplingGraph.cycleNodes;
  const bootKB = Number((bootBytes / 1024).toFixed(1));
  const agentsKB = Number((agentsBytes / 1024).toFixed(1));
  const complexity = computeComplexityIndex({
    wFileLoc,
    longFuncs: longFuncsCount,
    coupling: couplingEdges,
    bootKB,
  });

  const pkgHubs = [...new Set([...modFanIn.keys(), ...modFanOut.keys()])]
    .map((pkg) => ({
      pkg,
      fanIn: modFanIn.get(pkg) || 0,
      fanOut: modFanOut.get(pkg) || 0,
      total: (modFanIn.get(pkg) || 0) + (modFanOut.get(pkg) || 0),
    }))
    .sort((a, b) => b.fanIn - a.fanIn || b.total - a.total);

  const dupSummary = dupTracker.getSummary();

  return {
    summary: {
      complexity,
      wFileLoc,
      longFuncs: longFuncsCount,
      bigFiles: bigFilesCount,
      couplingEdges,
      totalCouplingEdges,
      maxChainDepth,
      cycleNodes,
      bootKB,
      agentsKB,
      debtMarkers,
      bizFileCount: bizFiles.size,
      bizLoc: locSum,
      dupRate: dupSummary.dupRate,
      dupLines: dupSummary.dupLines,
    },
    bizFiles,
    funcs: longFuncsMap,
    webComponents,
    edgeSet,
    netCouplingEdges: couplingGraph.netEdges,
    cycles: couplingGraph.cycles,
    mutualPairs: couplingGraph.mutualPairs,
    pkgHubs,
    debtByFile,
    dupTracker,
  };
}

/**
 * Create an initial ratchet baseline snapshot from a scan.
 */
export function buildInitialRatchet(scan, limits = DEFAULT_LIMITS) {
  const files = {};
  for (const f of [...scan.bizFiles.values()].sort((a, b) => a.path.localeCompare(b.path))) {
    if (f.loc > limits.newFileMaxLoc) files[f.path] = f.loc;
  }

  const funcs = {};
  for (const fn of [...scan.funcs.values()].sort((a, b) => a.key.localeCompare(b.key))) {
    if (fn.loc >= limits.newFuncMaxLoc) funcs[fn.key] = fn.loc;
  }

  const webStates = {};
  for (const c of [...scan.webComponents.values()].sort((a, b) => a.path.localeCompare(b.path))) {
    if (c.states >= limits.newComponentMaxStates) webStates[c.path] = c.states;
  }

  return {
    version: 1,
    limits: {
      ...limits,
      maxCouplingEdges: scan.summary.couplingEdges,
      maxChainDepth: scan.summary.maxChainDepth,
      maxCycleNodes: scan.summary.cycleNodes,
      maxDebtMarkers: scan.summary.debtMarkers,
    },
    files,
    funcs,
    webStates,
  };
}

/**
 * Evaluate workspace scan against ratchet baseline.
 * Returns { passed, violations, improvements }.
 */
export function evaluateRatchet(scan, ratchet) {
  const lim = { ...DEFAULT_LIMITS, ...(ratchet.limits || {}) };
  const baseFiles = ratchet.files || {};
  const baseFuncs = ratchet.funcs || {};
  const baseStates = ratchet.webStates || {};

  const violations = [];
  const improvements = [];

  // 1. File size ratchet (new files <= newFileMaxLoc; legacy files <= baseline + fileBuffer)
  for (const f of scan.bizFiles.values()) {
    if (Object.prototype.hasOwnProperty.call(baseFiles, f.path)) {
      const base = baseFiles[f.path];
      const maxAllowed = base + lim.fileBuffer;
      if (f.loc > maxAllowed) {
        violations.push({
          rule: "legacy-file-growth",
          target: f.path,
          actual: f.loc,
          limit: maxAllowed,
          baseline: base,
          message: `${f.path} 膨胀至 ${f.loc} 行，超过存量水位 ${base}（+${lim.fileBuffer} 缓冲 = ${maxAllowed}）；请拆分后再合入`,
        });
      } else if (f.loc <= lim.newFileMaxLoc) {
        improvements.push(`文件 ${f.path} 已瘦身至 ${f.loc} 行（可从存量豁免移除）`);
      } else if (f.loc <= base - 50) {
        improvements.push(`文件 ${f.path} 已瘦身 ${base} -> ${f.loc} 行`);
      }
    } else if (f.loc > lim.newFileMaxLoc) {
      violations.push({
        rule: "new-file-size",
        target: f.path,
        actual: f.loc,
        limit: lim.newFileMaxLoc,
        message: `新增业务文件 ${f.path} 达 ${f.loc} 行，超过新文件上限 ${lim.newFileMaxLoc} 行；请按职责拆模块`,
      });
    }
  }
  for (const oldPath of Object.keys(baseFiles)) {
    if (!scan.bizFiles.has(oldPath)) {
      improvements.push(`存量巨石 ${oldPath} 已删除或拆分（可移除水位）`);
    }
  }

  // 2. Long function ratchet (TS + Go: new func < newFuncMaxLoc; legacy func <= baseline + funcBuffer)
  for (const fn of scan.funcs.values()) {
    if (Object.prototype.hasOwnProperty.call(baseFuncs, fn.key)) {
      const base = baseFuncs[fn.key];
      const maxAllowed = base + lim.funcBuffer;
      if (fn.loc > maxAllowed) {
        violations.push({
          rule: "legacy-func-growth",
          target: `${fn.path}:${fn.line}`,
          actual: fn.loc,
          limit: maxAllowed,
          baseline: base,
          message: `${fn.path}:${fn.line} ${fn.displayName}() 膨胀至 ${fn.loc} 行，超过水位 ${base}（+${lim.funcBuffer} 缓冲 = ${maxAllowed}）`,
        });
      } else if (fn.loc < lim.newFuncMaxLoc) {
        improvements.push(`函数 ${fn.displayName}() 已拆至 ${fn.loc} 行（可移除豁免）`);
      } else if (fn.loc <= base - 30) {
        improvements.push(`函数 ${fn.displayName}() 已瘦身 ${base} -> ${fn.loc} 行`);
      }
    } else if (fn.loc >= lim.newFuncMaxLoc) {
      violations.push({
        rule: "new-long-func",
        target: `${fn.path}:${fn.line}`,
        actual: fn.loc,
        limit: lim.newFuncMaxLoc - 1,
        message: `新增超长 ${fn.lang} 函数 ${fn.path}:${fn.line} ${fn.displayName}() 达 ${fn.loc} 行（上限 < ${lim.newFuncMaxLoc} 行）`,
      });
    }
  }
  for (const oldKey of Object.keys(baseFuncs)) {
    if (!scan.funcs.has(oldKey)) {
      improvements.push(`存量长函数 ${oldKey} 已拆解或移除（可收紧水位）`);
    }
  }

  // 3. Web component useState ratchet
  for (const c of scan.webComponents.values()) {
    if (Object.prototype.hasOwnProperty.call(baseStates, c.path)) {
      const base = baseStates[c.path];
      const maxAllowed = base + lim.stateBuffer;
      if (c.states > maxAllowed) {
        violations.push({
          rule: "legacy-web-state-growth",
          target: c.path,
          actual: c.states,
          limit: maxAllowed,
          baseline: base,
          message: `${c.path} 状态数增至 ${c.states} 个 useState，超过水位 ${base}（+${lim.stateBuffer} 缓冲 = ${maxAllowed}）；请抽自定义 hook 或子组件`,
        });
      } else if (c.states < lim.newComponentMaxStates) {
        improvements.push(`组件 ${c.path} 状态已降至 ${c.states} 个（可移除豁免）`);
      } else if (c.states <= base - 4) {
        improvements.push(`组件 ${c.path} 状态已缩减 ${base} -> ${c.states}`);
      }
    } else if (c.states >= lim.newComponentMaxStates) {
      violations.push({
        rule: "new-web-state-overload",
        target: c.path,
        actual: c.states,
        limit: lim.newComponentMaxStates - 1,
        message: `新增高状态组件 ${c.path} 含 ${c.states} 个 useState（上限 < ${lim.newComponentMaxStates} 个）`,
      });
    }
  }
  for (const oldPath of Object.keys(baseStates)) {
    if (!scan.webComponents.has(oldPath)) {
      improvements.push(`高状态组件 ${oldPath} 已拆解或移除（可收紧水位）`);
    }
  }

  // 4. Global structural limits
  if (typeof lim.maxCouplingEdges === "number" && scan.summary.couplingEdges > lim.maxCouplingEdges) {
    violations.push({
      rule: "coupling-edges",
      target: "src/* & server/*",
      actual: scan.summary.couplingEdges,
      limit: lim.maxCouplingEdges,
      message: `净跨模块耦合边增至 ${scan.summary.couplingEdges} 条（水位上限 ${lim.maxCouplingEdges} 条，总边 ${scan.summary.totalCouplingEdges}），请勿引入新的横向或反向耦合`,
    });
  } else if (typeof lim.maxCouplingEdges === "number" && scan.summary.couplingEdges < lim.maxCouplingEdges) {
    improvements.push(`净跨模块耦合边减少 ${lim.maxCouplingEdges} -> ${scan.summary.couplingEdges}（总边 ${scan.summary.totalCouplingEdges}）`);
  }

  if (typeof lim.maxChainDepth === "number" && scan.summary.maxChainDepth > lim.maxChainDepth) {
    violations.push({
      rule: "chain-depth",
      target: "src/* & server/*",
      actual: scan.summary.maxChainDepth,
      limit: lim.maxChainDepth,
      message: `跨模块最长依赖链深度增至 ${scan.summary.maxChainDepth} 层（水位上限 ${lim.maxChainDepth} 层），请避免继续拉深模块调用链`,
    });
  } else if (typeof lim.maxChainDepth === "number" && scan.summary.maxChainDepth < lim.maxChainDepth) {
    improvements.push(`跨模块依赖链深度缩减 ${lim.maxChainDepth} -> ${scan.summary.maxChainDepth} 层`);
  }

  if (typeof lim.maxCycleNodes === "number" && scan.summary.cycleNodes > lim.maxCycleNodes) {
    violations.push({
      rule: "cycle-nodes",
      target: "src/* & server/*",
      actual: scan.summary.cycleNodes,
      limit: lim.maxCycleNodes,
      message: `循环依赖节点数增至 ${scan.summary.cycleNodes} 个（水位上限 ${lim.maxCycleNodes} 个），请勿将新模块拉入循环依赖环`,
    });
  } else if (typeof lim.maxCycleNodes === "number" && scan.summary.cycleNodes < lim.maxCycleNodes) {
    improvements.push(`循环依赖节点数减少 ${lim.maxCycleNodes} -> ${scan.summary.cycleNodes} 个`);
  }

  if (typeof lim.agentsMdMaxKB === "number" && scan.summary.agentsKB > lim.agentsMdMaxKB) {
    violations.push({
      rule: "agents-md-size",
      target: "AGENTS.md",
      actual: scan.summary.agentsKB,
      limit: lim.agentsMdMaxKB,
      message: `AGENTS.md 膨胀至 ${scan.summary.agentsKB} KB（上限 ${lim.agentsMdMaxKB} KB）；请删旧写新控制开机规则税`,
    });
  }

  if (typeof lim.maxDebtMarkers === "number" && scan.summary.debtMarkers > lim.maxDebtMarkers) {
    violations.push({
      rule: "debt-markers",
      target: "src/, server/, cli/, desktop/",
      actual: scan.summary.debtMarkers,
      limit: lim.maxDebtMarkers,
      message: `放水/债务标记（TODO/FIXME/HACK/@ts-ignore/eslint-disable/skip）增至 ${scan.summary.debtMarkers} 处（水位上限 ${lim.maxDebtMarkers} 处）`,
    });
  } else if (typeof lim.maxDebtMarkers === "number" && scan.summary.debtMarkers < lim.maxDebtMarkers) {
    improvements.push(`放水/债务标记减少 ${lim.maxDebtMarkers} -> ${scan.summary.debtMarkers}`);
  }

  return {
    passed: violations.length === 0,
    violations,
    improvements,
  };
}

/**
 * Strictly one-way downward ratchet: never raises any limit or adds new exemptions.
 */
export function computeRatcheted(scan, ratchet) {
  const lim = { ...DEFAULT_LIMITS, ...(ratchet.limits || {}) };
  const next = {
    version: ratchet.version || 1,
    limits: {
      ...lim,
      maxCouplingEdges:
        typeof lim.maxCouplingEdges === "number"
          ? Math.min(lim.maxCouplingEdges, scan.summary.couplingEdges)
          : scan.summary.couplingEdges,
      maxChainDepth:
        typeof lim.maxChainDepth === "number"
          ? Math.min(lim.maxChainDepth, scan.summary.maxChainDepth)
          : scan.summary.maxChainDepth,
      maxCycleNodes:
        typeof lim.maxCycleNodes === "number"
          ? Math.min(lim.maxCycleNodes, scan.summary.cycleNodes)
          : scan.summary.cycleNodes,
      maxDebtMarkers:
        typeof lim.maxDebtMarkers === "number"
          ? Math.min(lim.maxDebtMarkers, scan.summary.debtMarkers)
          : scan.summary.debtMarkers,
    },
    files: {},
    funcs: {},
    webStates: {},
  };

  let tightened = 0;

  if (next.limits.maxCouplingEdges < lim.maxCouplingEdges) tightened++;
  if (next.limits.maxChainDepth < lim.maxChainDepth) tightened++;
  if (next.limits.maxCycleNodes < lim.maxCycleNodes) tightened++;
  if (next.limits.maxDebtMarkers < lim.maxDebtMarkers) tightened++;

  for (const [p, base] of Object.entries(ratchet.files || {}).sort((a, b) => a[0].localeCompare(b[0]))) {
    const cur = scan.bizFiles.get(p);
    if (!cur || cur.loc <= lim.newFileMaxLoc) {
      tightened++;
      continue; // graduated!
    }
    const nv = Math.min(base, cur.loc);
    if (nv < base) tightened++;
    next.files[p] = nv;
  }

  for (const [k, base] of Object.entries(ratchet.funcs || {}).sort((a, b) => a[0].localeCompare(b[0]))) {
    const cur = scan.funcs.get(k);
    if (!cur || cur.loc < lim.newFuncMaxLoc) {
      tightened++;
      continue;
    }
    const nv = Math.min(base, cur.loc);
    if (nv < base) tightened++;
    next.funcs[k] = nv;
  }

  for (const [p, base] of Object.entries(ratchet.webStates || {}).sort((a, b) => a[0].localeCompare(b[0]))) {
    const cur = scan.webComponents.get(p);
    if (!cur || cur.states < lim.newComponentMaxStates) {
      tightened++;
      continue;
    }
    const nv = Math.min(base, cur.states);
    if (nv < base) tightened++;
    next.webStates[p] = nv;
  }

  return { next, tightened };
}

/**
 * Build structured hotspot report tailored for Agent & human refactoring discovery.
 */
export function buildHotspotReport(scan, { top = 15, dir = "" } = {}) {
  const prefix = dir ? dir.replace(/^\.\/+/, "").replace(/\/+$/, "") : "";
  const matchDir = (p) => !prefix || p === prefix || p.startsWith(prefix + "/");

  const hotspots = [];
  for (const fn of scan.funcs.values()) {
    if (!matchDir(fn.path)) continue;
    hotspots.push({
      kind: fn.lang === "Go" ? "go-func" : fn.lang === "Server" ? "srv-func" : "web-func",
      location: `${fn.path}:${fn.line}-${fn.endLine}`,
      path: fn.path,
      line: fn.line,
      endLine: fn.endLine,
      symbol: `${fn.displayName}()`,
      loc: fn.loc,
      branches: fn.branches,
      metric: `${fn.loc} 行 · ${fn.branches} 分支`,
      score: fn.loc + fn.branches * 4,
    });
  }
  for (const c of scan.webComponents.values()) {
    if (!matchDir(c.path)) continue;
    if (c.states + c.effects < 12) continue;
    hotspots.push({
      kind: "web-state",
      location: `${c.path}:1`,
      path: c.path,
      line: 1,
      symbol: path.basename(c.path),
      states: c.states,
      effects: c.effects,
      loc: c.loc,
      metric: `${c.states} state · ${c.effects} effect (${c.loc} 行)`,
      score: (c.states * 14) + (c.effects * 10),
    });
  }
  hotspots.sort((a, b) => b.score - a.score);

  const monoliths = [...scan.bizFiles.values()]
    .filter((f) => matchDir(f.path))
    .sort((a, b) => b.loc - a.loc)
    .slice(0, top);

  const pkgHubs = scan.pkgHubs
    .filter((h) => matchDir(h.pkg))
    .slice(0, Math.min(top, 10));

  const duplicates = scan.dupTracker
    ? scan.dupTracker.getTopPairs({ top: Math.min(top, 15), filterFn: matchDir })
    : [];

  return {
    summary: scan.summary,
    filterDir: prefix || null,
    hotspots: hotspots.slice(0, top),
    monoliths,
    pkgHubs,
    cycles: scan.cycles || [],
    mutualPairs: (scan.mutualPairs || []).filter((pair) => {
      if (!prefix) return true;
      const [a, b] = pair.split(" <-> ");
      return matchDir(a) || matchDir(b);
    }),
    duplicates,
  };
}

function formatGithubSummary(scan, result, ratchet) {
  const s = scan.summary;
  const lim = ratchet.limits || DEFAULT_LIMITS;
  const lines = [
    "## Anti-Rot & AI Complexity Gate",
    "",
    `- Gate status: **${result.passed ? "PASS" : "FAIL"}**`,
    `- System complexity: \`${s.complexity.toFixed(2)}x\` (weighted file \`${s.wFileLoc} LOC\`, ≥100-line funcs \`${s.longFuncs}\`, net coupling \`${s.couplingEdges}/${lim.maxCouplingEdges}\` [total \`${s.totalCouplingEdges}\`], chain depth \`${s.maxChainDepth}/${lim.maxChainDepth ?? "-"}\`, cycle nodes \`${s.cycleNodes}/${lim.maxCycleNodes ?? "-"}\`, \`AGENTS.md\` \`${s.agentsKB}/${lim.agentsMdMaxKB} KB\`)`,
    `- Monolith files (≥1,000 LOC): \`${s.bigFiles}\` · Cross-file duplication: \`${(s.dupRate ?? 0).toFixed(1)}%\` (\`${s.dupLines ?? 0}\` norm lines) · Debt markers: \`${s.debtMarkers}/${lim.maxDebtMarkers}\``,
  ];
  if (result.violations.length > 0) {
    lines.push("", "### Violations", "");
    for (const v of result.violations) {
      lines.push(`- [${v.rule}] ${v.message}`);
    }
  }
  if (result.improvements.length > 0) {
    lines.push("", "### Improvements (run `npm run health:ratchet` to lock lower baseline)", "");
    for (const imp of result.improvements.slice(0, 10)) {
      lines.push(`- ${imp}`);
    }
  }
  return lines.join("\n") + "\n";
}

function parseCliArgs(argv) {
  const opts = {
    mode: "check", // check | hotspots | ratchet | init-ratchet
    top: 15,
    dir: "",
    json: false,
    githubSummary: false,
    ratchetPath: DEFAULT_RATCHET_PATH,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--hotspots") {
      opts.mode = "hotspots";
      if (argv[i + 1] && /^\d+$/.test(argv[i + 1])) opts.top = parseInt(argv[++i], 10);
    } else if (a === "--ratchet") {
      opts.mode = "ratchet";
    } else if (a === "--init-ratchet") {
      opts.mode = "init-ratchet";
    } else if (a === "--dir" && argv[i + 1]) {
      opts.dir = argv[++i];
    } else if (a === "--top" && argv[i + 1]) {
      opts.top = parseInt(argv[++i], 10) || 15;
    } else if (a === "--json") {
      opts.json = true;
    } else if (a === "--github-summary") {
      opts.githubSummary = true;
    } else if (a === "--ratchet-file" && argv[i + 1]) {
      opts.ratchetPath = path.resolve(argv[++i]);
    }
  }
  return opts;
}

function runCli() {
  const t0 = Date.now();
  const opts = parseCliArgs(process.argv);
  const scan = scanWorkspace(DEFAULT_ROOT);

  if (opts.mode === "init-ratchet") {
    const baseline = buildInitialRatchet(scan, DEFAULT_LIMITS);
    fs.writeFileSync(opts.ratchetPath, JSON.stringify(baseline, null, 2) + "\n", "utf8");
    console.log(
      `[health-guard] Initialized ${path.relative(DEFAULT_ROOT, opts.ratchetPath)} ` +
      `(files=${Object.keys(baseline.files).length}, funcs=${Object.keys(baseline.funcs).length}, ` +
      `webStates=${Object.keys(baseline.webStates).length}, edges=${baseline.limits.maxCouplingEdges}, debt=${baseline.limits.maxDebtMarkers})`
    );
    return;
  }

  if (opts.mode === "hotspots") {
    const report = buildHotspotReport(scan, { top: opts.top, dir: opts.dir });
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    const s = report.summary;
    console.log(
      `HeiNote Complexity Radar${report.filterDir ? ` [${report.filterDir}]` : ""} (${Date.now() - t0}ms)\n` +
      `  系统复杂度 ${s.complexity.toFixed(2)}x | 加权文件长 ${s.wFileLoc} 行 | 超长函数 ${s.longFuncs} | 净耦合边 ${s.couplingEdges} (总${s.totalCouplingEdges}) | 链深 ${s.maxChainDepth} | 环节点 ${s.cycleNodes} | 相似重复 ${(s.dupRate ?? 0).toFixed(1)}% (${s.dupLines ?? 0}行) | AGENTS.md ${s.agentsKB} KB | 债务标记 ${s.debtMarkers}\n`
    );
    console.log(`Top ${report.hotspots.length} 复杂度病灶（推荐优先拆分）:`);
    report.hotspots.forEach((h, idx) => {
      console.log(`  ${String(idx + 1).padStart(2, " ")}. [${h.kind.padEnd(9)}] ${h.location}  ${h.symbol}  ->  ${h.metric}`);
    });
    console.log(`\nTop ${Math.min(10, report.monoliths.length)} 巨石文件:`);
    report.monoliths.slice(0, 10).forEach((f, idx) => {
      console.log(`  ${String(idx + 1).padStart(2, " ")}. [${f.kind.padEnd(6)}] ${f.path}  (${f.loc} 行)`);
    });
    if (report.pkgHubs.length > 0) {
      console.log(`\nTop ${report.pkgHubs.length} 跨模块耦合枢纽:`);
      report.pkgHubs.forEach((h, idx) => {
        console.log(`  ${String(idx + 1).padStart(2, " ")}. ${h.pkg.padEnd(28)} 被依赖(fan-in)=${String(h.fanIn).padStart(2)}  依赖外部(fan-out)=${String(h.fanOut).padStart(2)}`);
      });
    }
    if (report.cycles && report.cycles.length > 0) {
      console.log(`\n循环依赖分量 (${report.cycles.length} 组 · 共 ${s.cycleNodes} 节点):`);
      report.cycles.forEach((c, idx) => {
        console.log(`  ${String(idx + 1).padStart(2, " ")}. (${c.length}) ${c.join(", ")}`);
      });
    }
    if (report.mutualPairs && report.mutualPairs.length > 0) {
      console.log(`\n双向互指模块对 (${report.mutualPairs.length} 对):`);
      report.mutualPairs.slice(0, 12).forEach((p, idx) => {
        console.log(`  ${String(idx + 1).padStart(2, " ")}. ${p}`);
      });
    }
    if (report.duplicates && report.duplicates.length > 0) {
      console.log(`\nTop ${report.duplicates.length} 相似结构文件对（归一化 12 行滑窗）:`);
      report.duplicates.forEach((d, idx) => {
        console.log(
          `  ${String(idx + 1).padStart(2, " ")}. [${d.kind.padEnd(6)}] ${d.dupLines} 行 (${d.similarity}% · ${d.blocks} 块)  ` +
          `${d.fileA}:${d.sampleLineA}-${d.sampleEndA}  <->  ${d.fileB}:${d.sampleLineB}-${d.sampleEndB}`
        );
      });
    }
    return;
  }

  if (!fs.existsSync(opts.ratchetPath)) {
    console.error(`[health-guard] Missing ratchet file: ${opts.ratchetPath}`);
    process.exit(1);
  }
  const ratchet = JSON.parse(fs.readFileSync(opts.ratchetPath, "utf8"));

  if (opts.mode === "ratchet") {
    const evalRes = evaluateRatchet(scan, ratchet);
    const { next, tightened } = computeRatcheted(scan, ratchet);
    if (tightened === 0) {
      console.log(`[health-guard] 水位已是最新，无需收紧 (${Date.now() - t0}ms).`);
    } else {
      fs.writeFileSync(opts.ratchetPath, JSON.stringify(next, null, 2) + "\n", "utf8");
      console.log(`[health-guard] 已单向收紧 ${tightened} 项水位并写入 ${path.relative(DEFAULT_ROOT, opts.ratchetPath)} (${Date.now() - t0}ms).`);
    }
    if (!evalRes.passed) {
      console.error(`[health-guard] 注意：当前仍有 ${evalRes.violations.length} 项超标（棘轮绝不自动抬高水位）：`);
      for (const v of evalRes.violations) console.error(`  ✗ ${v.message}`);
      process.exit(1);
    }
    return;
  }

  // Default: hard ratchet check
  const result = evaluateRatchet(scan, ratchet);
  const s = scan.summary;

  if (opts.githubSummary && process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatGithubSummary(scan, result, ratchet), "utf8");
  }

  if (opts.json) {
    console.log(JSON.stringify({ summary: s, ...result }, null, 2));
    if (!result.passed) process.exit(1);
    return;
  }

  const ms = Date.now() - t0;
  if (result.passed) {
    console.log(
      `[health-guard] PASS (${ms}ms) · 复杂度 ${s.complexity.toFixed(2)}x | 加权文件 ${s.wFileLoc} 行 | 巨石 ${s.bigFiles} | 净耦合 ${s.couplingEdges}/${ratchet.limits.maxCouplingEdges} (总${s.totalCouplingEdges}) | 链深 ${s.maxChainDepth}/${ratchet.limits.maxChainDepth ?? "-"} | 环节点 ${s.cycleNodes}/${ratchet.limits.maxCycleNodes ?? "-"} | 重复 ${(s.dupRate ?? 0).toFixed(1)}% | AGENTS.md ${s.agentsKB}/${ratchet.limits.agentsMdMaxKB}KB | 债务标记 ${s.debtMarkers}/${ratchet.limits.maxDebtMarkers}`
    );
    if (result.improvements.length > 0) {
      console.log(`[health-guard] 检测到 ${result.improvements.length} 项瘦身进展，可运行 \`npm run health:ratchet\` 单向锁死新水位：`);
      for (const imp of result.improvements.slice(0, 5)) {
        console.log(`  ↓ ${imp}`);
      }
    }
    return;
  }

  console.error(`[health-guard] FAIL (${ms}ms) · 发现 ${result.violations.length} 项防腐化门禁违例：`);
  for (const v of result.violations) {
    console.error(`  ✗ [${v.rule}] ${v.message}`);
  }
  console.error("提示：运行 `npm run health:hotspots` 或 `node scripts/health/check.mjs --hotspots --dir <模块>` 定位具体拆分点。");
  process.exit(1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli();
}
