/**
 * Shared static anti-rot & AI system-complexity analyzer (single source of truth).
 * Used by both `collect.mjs` (historical monitor page) and `check.mjs` (ratchet guard + Agent hotspot CLI).
 */
import path from "node:path";

export const BOOT_DOCS = new Set(["AGENTS.md", "DESIGN.md", "CONTRIBUTING.md"]);

export const GENERATED_FILES = new Set([
  "src/features/editor/emoji-data.ts",
  "server/changelog-content.ts",
  "server/agent-onboarding-content.ts",
]);

export const COMPLEXITY_BASE = {
  wFileLoc: 600,
  longFuncs: 80,
  coupling: 60,
  bootKB: 4,
};

// Composition roots that legitimately wire features/modules together.
export const ASSEMBLY_MODS = new Set(["src", "src/app", "server", "src/previews"]);

// Pure leaf foundations with no business-domain knowledge.
export const LEAF_FOUNDATION_MODS = new Set(["schema", "src/shared", "src/styles"]);

// Shared foundation modules intentionally imported by business features.
export const FOUNDATION_MODS = new Set([
  ...LEAF_FOUNDATION_MODS,
  "src/core",
  "src/platform",
  "src/components",
  "src/hooks",
  "src/collaboration",
]);

export function isHealthyStructuralEdge(edge) {
  const [src, dst] = String(edge).split("->");
  if (!src || !dst) return false;
  if (ASSEMBLY_MODS.has(src)) return true;
  if (!FOUNDATION_MODS.has(src) && FOUNDATION_MODS.has(dst)) return true;
  if (FOUNDATION_MODS.has(src) && LEAF_FOUNDATION_MODS.has(dst)) return true;
  return false;
}

/**
 * Analyze deduplicated module import edges using deterministic Tarjan SCC
 * to measure total edges, net cross-module coupling edges (excluding composition
 * roots and shared foundation fan-in), cyclic module components, mutual pairs,
 * and longest chain depth on the condensed DAG.
 */
export function analyzeCouplingGraph(edgeSet) {
  const allEdges = [...edgeSet].sort((a, b) => a.localeCompare(b));
  const netEdges = allEdges.filter((e) => !isHealthyStructuralEdge(e));

  const adj = new Map();
  const nodes = new Set();
  for (const e of allEdges) {
    const [src, dst] = e.split("->");
    if (!src || !dst) continue;
    nodes.add(src);
    nodes.add(dst);
    if (!adj.has(src)) adj.set(src, []);
    adj.get(src).push(dst);
  }

  let nextIdx = 0;
  const stack = [];
  const onStack = new Set();
  const indices = new Map();
  const lowlink = new Map();
  const sccs = [];
  const nodeToScc = new Map();

  function strongconnect(v) {
    indices.set(v, nextIdx);
    lowlink.set(v, nextIdx);
    nextIdx++;
    stack.push(v);
    onStack.add(v);
    for (const w of adj.get(v) || []) {
      if (!indices.has(w)) {
        strongconnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }
    if (lowlink.get(v) === indices.get(v)) {
      const comp = [];
      const sccId = sccs.length;
      while (true) {
        const w = stack.pop();
        onStack.delete(w);
        nodeToScc.set(w, sccId);
        comp.push(w);
        if (w === v) break;
      }
      comp.sort((a, b) => a.localeCompare(b));
      sccs.push(comp);
    }
  }

  for (const n of [...nodes].sort((a, b) => a.localeCompare(b))) {
    if (!indices.has(n)) strongconnect(n);
  }

  const cycles = sccs.filter((c) => c.length > 1);
  const cycleNodes = cycles.reduce((sum, c) => sum + c.length, 0);

  const mutualPairs = [];
  for (const e of allEdges) {
    const [a, b] = e.split("->");
    if (a < b && edgeSet.has(`${b}->${a}`)) mutualPairs.push(`${a} <-> ${b}`);
  }

  const dagAdj = Array.from({ length: sccs.length }, () => new Set());
  for (const e of allEdges) {
    const [src, dst] = e.split("->");
    const u = nodeToScc.get(src);
    const v = nodeToScc.get(dst);
    if (u !== undefined && v !== undefined && u !== v) dagAdj[u].add(v);
  }
  const depthMemo = new Int32Array(sccs.length);
  function dagDepth(u) {
    if (depthMemo[u]) return depthMemo[u];
    let best = 1;
    for (const v of dagAdj[u]) {
      const cand = 1 + dagDepth(v);
      if (cand > best) best = cand;
    }
    depthMemo[u] = best;
    return best;
  }
  let maxDepth = 0;
  for (let u = 0; u < sccs.length; u++) {
    const d = dagDepth(u);
    if (d > maxDepth) maxDepth = d;
  }

  return {
    totalEdges: allEdges.length,
    netEdges,
    coupling: netEdges.length,
    cycles,
    cycleNodes,
    mutualPairs,
    maxDepth,
  };
}

// Matches real debt/suppression markers without false-positives on domain identifiers like TODO_COLORS.
export const DEBT_MARKER_RE = /(?:\/\/|\/\*)\s*(?:TODO|FIXME|HACK)\b|@ts-ignore|@ts-expect-error|eslint-disable|\bt\.Skip\b|\b(?:it|test|describe)\.skip\b/g;

export const DUP_WINDOW = 12;
export const DUP_MIN_WINDOW_CHARS = 220;
export const DUP_MAX_IDIOM_FILES = 8;

const TRIVIAL_NORM_LINE_RE = /^(?:[{}[\](),;:]+|(?:package|import|export\s+type)\b.*|\}\s*else\s*\{|if\s+err\s*!=\s*nil\s*\{|return(?:\s+(?:nil|err|null|undefined|false|true))?;?)$/;

export function normalizeCodeLine(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*") || trimmed.startsWith("*/")) {
    return "";
  }
  const s = trimmed
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, "STR")
    .replace(/\/\/.*$/, "")
    .replace(/\b\d+(?:\.\d+)?\b/g, "NUM")
    .replace(/\s+/g, " ")
    .trim();
  if (!s || TRIVIAL_NORM_LINE_RE.test(s)) return "";
  return s;
}

function hashWindow64(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c + i) & 0xffff;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  h1 ^= h1 >>> 16;
  h2 ^= h2 >>> 13;
  return `${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}`;
}

export function extractDupShingles(lines) {
  const norm = [];
  for (let i = 0; i < lines.length; i++) {
    const n = normalizeCodeLine(lines[i]);
    if (n) norm.push({ n, ln: i + 1 });
  }
  const normCount = norm.length;
  const winCount = Math.max(0, normCount - DUP_WINDOW + 1);
  const hashes = Array.from({ length: winCount });
  const starts = new Int32Array(winCount);
  const ends = new Int32Array(winCount);

  for (let i = 0; i < winCount; i++) {
    let joined = norm[i].n;
    for (let j = 1; j < DUP_WINDOW; j++) {
      joined += "\n" + norm[i + j].n;
    }
    starts[i] = norm[i].ln;
    ends[i] = norm[i + DUP_WINDOW - 1].ln;
    hashes[i] = joined.length >= DUP_MIN_WINDOW_CHARS ? hashWindow64(joined) : null;
  }

  return { normCount, hashes, starts, ends };
}

function mergeLineIntervals(intervals) {
  if (!intervals.length) return [];
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [intervals[0].slice()];
  for (let i = 1; i < intervals.length; i++) {
    const cur = intervals[i];
    const last = merged[merged.length - 1];
    if (cur[0] <= last[1] + 2) {
      if (cur[1] > last[1]) last[1] = cur[1];
    } else {
      merged.push(cur.slice());
    }
  }
  return merged;
}

export function fileKindLabel(filePath) {
  const { cat } = classifyFile(filePath);
  if (cat === "go_biz" || cat === "go_test") return "Go";
  if (cat === "server_biz") return "Server";
  return "Web";
}

/**
 * Incremental cross-file normalized-shingle duplication tracker.
 * O(changed files) per update, exact non-overlapping duplicated normalized line count.
 */
export class DuplicationTracker {
  constructor() {
    this.files = new Map(); // path -> { normCount, hashes, starts, ends, uniqueHashes: Set<string> }
    this.hashIndex = new Map(); // hash -> Set<filePath>
    this.fileDupCount = new Map(); // path -> number of duplicated normalized lines
    this.totalNormLines = 0;
    this.totalDupLines = 0;
  }

  updateFile(filePath, dupInfo) {
    const dirty = new Set();
    const prev = this.files.get(filePath);
    if (prev) {
      this.totalNormLines -= prev.normCount;
      this.totalDupLines -= this.fileDupCount.get(filePath) || 0;
      this.fileDupCount.delete(filePath);
      this.files.delete(filePath);
      for (const h of prev.uniqueHashes) {
        const set = this.hashIndex.get(h);
        if (!set) continue;
        const wasTracked = set.size <= DUP_MAX_IDIOM_FILES + 1;
        set.delete(filePath);
        if (set.size === 0) {
          this.hashIndex.delete(h);
        } else if (wasTracked || set.size <= DUP_MAX_IDIOM_FILES) {
          for (const other of set) dirty.add(other);
        }
      }
    }

    if (dupInfo && dupInfo.normCount > 0) {
      const uniqueHashes = new Set();
      for (let i = 0; i < dupInfo.hashes.length; i++) {
        const h = dupInfo.hashes[i];
        if (h) uniqueHashes.add(h);
      }
      this.files.set(filePath, { ...dupInfo, uniqueHashes });
      this.totalNormLines += dupInfo.normCount;
      dirty.add(filePath);

      for (const h of uniqueHashes) {
        let set = this.hashIndex.get(h);
        if (!set) {
          set = new Set();
          this.hashIndex.set(h, set);
        }
        set.add(filePath);
        if (set.size >= 2 && set.size <= DUP_MAX_IDIOM_FILES + 1) {
          for (const other of set) dirty.add(other);
        }
      }
    }

    for (const p of dirty) {
      this._recalcFile(p);
    }
  }

  _recalcFile(filePath) {
    const info = this.files.get(filePath);
    if (!info) return;
    const oldDup = this.fileDupCount.get(filePath) || 0;
    const { normCount, hashes } = info;
    if (hashes.length === 0) {
      if (oldDup !== 0) {
        this.totalDupLines -= oldDup;
        this.fileDupCount.set(filePath, 0);
      }
      return;
    }

    let newDup = 0;
    let covered = null;
    for (let i = 0; i < hashes.length; i++) {
      const h = hashes[i];
      if (!h) continue;
      const set = this.hashIndex.get(h);
      if (set && set.size >= 2 && set.size <= DUP_MAX_IDIOM_FILES) {
        if (!covered) covered = new Uint8Array(normCount);
        for (let j = i; j < i + DUP_WINDOW; j++) {
          if (covered[j] === 0) {
            covered[j] = 1;
            newDup++;
          }
        }
      }
    }

    if (newDup !== oldDup) {
      this.totalDupLines += newDup - oldDup;
      this.fileDupCount.set(filePath, newDup);
    }
  }

  getSummary() {
    const dupRate = this.totalNormLines > 0
      ? Number(((this.totalDupLines / this.totalNormLines) * 100).toFixed(2))
      : 0;
    return {
      dupLines: this.totalDupLines,
      normLines: this.totalNormLines,
      dupRate,
    };
  }

  getTopPairs({ top = 15, filterFn = null } = {}) {
    const pairHashes = new Map(); // "fileA\0fileB" -> Set<hash>
    for (const [h, fileSet] of this.hashIndex.entries()) {
      if (fileSet.size < 2 || fileSet.size > DUP_MAX_IDIOM_FILES) continue;
      const arr = [...fileSet].sort((a, b) => a.localeCompare(b));
      for (let i = 0; i < arr.length; i++) {
        for (let j = i + 1; j < arr.length; j++) {
          const a = arr[i];
          const b = arr[j];
          if (filterFn && !filterFn(a) && !filterFn(b)) continue;
          const key = `${a}\0${b}`;
          let hs = pairHashes.get(key);
          if (!hs) {
            hs = new Set();
            pairHashes.set(key, hs);
          }
          hs.add(h);
        }
      }
    }

    const pairs = [];
    for (const [key, sharedHashes] of pairHashes.entries()) {
      const [fileA, fileB] = key.split("\0");
      const infoA = this.files.get(fileA);
      const infoB = this.files.get(fileB);
      if (!infoA || !infoB) continue;

      const covA = new Uint8Array(infoA.normCount);
      const covB = new Uint8Array(infoB.normCount);
      const spansA = [];
      const spansB = [];
      let countA = 0;
      let countB = 0;

      for (let i = 0; i < infoA.hashes.length; i++) {
        const h = infoA.hashes[i];
        if (!h || !sharedHashes.has(h)) continue;
        spansA.push([infoA.starts[i], infoA.ends[i]]);
        for (let j = i; j < i + DUP_WINDOW; j++) {
          if (covA[j] === 0) { covA[j] = 1; countA++; }
        }
      }
      for (let i = 0; i < infoB.hashes.length; i++) {
        const h = infoB.hashes[i];
        if (!h || !sharedHashes.has(h)) continue;
        spansB.push([infoB.starts[i], infoB.ends[i]]);
        for (let j = i; j < i + DUP_WINDOW; j++) {
          if (covB[j] === 0) { covB[j] = 1; countB++; }
        }
      }

      const dupLines = Math.min(countA, countB);
      if (dupLines < DUP_WINDOW) continue;

      const mergedA = mergeLineIntervals(spansA);
      const mergedB = mergeLineIntervals(spansB);
      const bestA = mergedA.reduce((best, cur) => (cur[1] - cur[0] > best[1] - best[0] ? cur : best), mergedA[0]);
      const bestB = mergedB.reduce((best, cur) => (cur[1] - cur[0] > best[1] - best[0] ? cur : best), mergedB[0]);
      const minNorm = Math.max(1, Math.min(infoA.normCount, infoB.normCount));
      const similarity = Math.min(100, Math.round((dupLines / minNorm) * 100));
      const kindA = fileKindLabel(fileA);
      const kindB = fileKindLabel(fileB);
      const kind = kindA === kindB ? kindA : "Cross";

      pairs.push({
        fileA,
        fileB,
        kind,
        dupLines,
        windows: sharedHashes.size,
        blocks: Math.min(mergedA.length, mergedB.length),
        similarity,
        sampleLineA: bestA[0],
        sampleEndA: bestA[1],
        sampleLineB: bestB[0],
        sampleEndB: bestB[1],
      });
    }

    pairs.sort((a, b) => b.dupLines - a.dupLines || b.similarity - a.similarity || a.fileA.localeCompare(b.fileA));
    return pairs.slice(0, top);
  }
}

export function classifyFile(filePath) {
  if (GENERATED_FILES.has(filePath)) return { cat: "other", isCode: false };

  if ((filePath.startsWith("cli/") || filePath.startsWith("desktop/")) && filePath.endsWith(".go")) {
    if (filePath.endsWith("_test.go")) return { cat: "go_test", isCode: true };
    return { cat: "go_biz", isCode: true };
  }

  if (filePath.startsWith("tests/") && /\.(ts|tsx|js|mjs)$/.test(filePath)) {
    return { cat: "server_test", isCode: true };
  }

  if (filePath === "schema.ts") {
    return { cat: "server_biz", isCode: true };
  }

  if (filePath.startsWith("server/") && /\.(ts|tsx)$/.test(filePath)) {
    if (/(\.test\.|\.spec\.)/.test(filePath)) return { cat: "server_test", isCode: true };
    return { cat: "server_biz", isCode: true };
  }

  if (filePath.startsWith("src/")) {
    if (/(\.test\.|\.spec\.)/.test(filePath) && /\.(ts|tsx|js|jsx)$/.test(filePath)) {
      return { cat: "web_test", isCode: true };
    }
    if (/\.(ts|tsx|css)$/.test(filePath)) {
      return { cat: "web_biz", isCode: true };
    }
  }

  return { cat: "other", isCode: false };
}

export function isBizNonCss(filePath) {
  const { cat } = classifyFile(filePath);
  return cat === "server_biz" || cat === "go_biz" || (cat === "web_biz" && !filePath.endsWith(".css"));
}

export function isComplexityTracked(filePath) {
  return BOOT_DOCS.has(filePath) || isBizNonCss(filePath);
}

export function isDebtTracked(filePath) {
  if (GENERATED_FILES.has(filePath)) return false;
  return (
    filePath === "schema.ts" ||
    filePath.startsWith("server/") ||
    filePath.startsWith("src/") ||
    filePath.startsWith("cli/") ||
    filePath.startsWith("desktop/")
  );
}

export function logicalModule(filePath) {
  const norm = filePath.replace(/\/+$/, "");
  if (norm === "schema" || norm === "schema.ts" || norm === "schema.js") return "schema";
  if (norm.startsWith("server/")) {
    const parts = norm.split("/");
    return parts.length >= 3 ? `server/${parts[1]}` : "server";
  }
  if (norm === "server") return "server";
  if (norm.startsWith("src/features/")) {
    const parts = norm.split("/");
    if (parts.length >= 4) return `src/features/${parts[2]}`;
    if (parts.length === 3 && !/\.[a-z0-9]+$/i.test(parts[2])) return `src/features/${parts[2]}`;
    return "src/features";
  }
  if (norm.startsWith("src/")) {
    const parts = norm.split("/");
    if (parts.length >= 3) return `src/${parts[1]}`;
    if (parts.length === 2 && !/\.[a-z0-9]+$/i.test(parts[1])) return `src/${parts[1]}`;
    return "src";
  }
  if (norm.startsWith("cli/")) return "cli";
  if (norm.startsWith("desktop/")) return "desktop";
  return null;
}

export function topModule(filePath) {
  const mod = logicalModule(filePath);
  if (mod) return mod;
  const parts = filePath.split("/");
  return parts[0];
}

export function countLines(text) {
  if (!text) return 0;
  let n = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) n++;
  }
  if (text.charCodeAt(text.length - 1) === 10) n--;
  return n;
}

export function countDebtMarkers(text) {
  if (!text) return 0;
  const m = text.match(DEBT_MARKER_RE);
  return m ? m.length : 0;
}

function extractGoLongFuncs(filePath, lines) {
  const details = [];
  const seenFuncKeys = new Map();
  let braceDepth = 0;
  let inBlockComment = false;
  let inRawString = false;
  let activeFn = null; // { startLine, sigLine, opened, branches }

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];

    if (!activeFn && !inBlockComment && !inRawString && braceDepth === 0 && /^func\s+/.test(raw)) {
      activeFn = { startLine: i, sigLine: raw, opened: false, branches: 0 };
    }

    if (activeFn && !inBlockComment && !inRawString && /\b(if|for|case|switch)\b/.test(raw)) {
      activeFn.branches++;
    }

    let inStr = null;
    for (let j = 0; j < raw.length; j++) {
      const ch = raw[j];
      const next = raw[j + 1];
      if (inBlockComment) {
        if (ch === "*" && next === "/") { inBlockComment = false; j++; }
        continue;
      }
      if (inRawString) {
        if (ch === "`") inRawString = false;
        continue;
      }
      if (inStr) {
        if (ch === "\\") { j++; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") { inBlockComment = true; j++; continue; }
      if (ch === "`") { inRawString = true; continue; }
      if (ch === '"' || ch === "'") { inStr = ch; continue; }

      if (ch === "{") {
        braceDepth++;
        if (activeFn && !activeFn.opened && braceDepth === 1) {
          activeFn.opened = true;
        }
      } else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        if (activeFn && activeFn.opened && braceDepth === 0) {
          const flen = i - activeFn.startLine + 1;
          if (flen >= 100) {
            const sig = activeFn.sigLine.replace(/^func\s+/, "").replace(/\{.*$/, "").trim();
            const recvMatch = sig.match(/^\(([^)]+)\)\s*([A-Za-z_][A-Za-z0-9_]*)/);
            let name = "";
            let keyName = "";
            if (recvMatch) {
              const recvTokens = recvMatch[1].trim().split(/\s+/);
              const recvType = recvTokens[recvTokens.length - 1].replace(/^\*/, "");
              name = recvMatch[2];
              keyName = `${recvType}.${name}`;
            } else {
              const fnMatch = sig.match(/^([A-Za-z_][A-Za-z0-9_]*)/);
              name = fnMatch ? fnMatch[1] : sig.slice(0, 32);
              keyName = name;
            }
            const dup = seenFuncKeys.get(keyName) || 0;
            seenFuncKeys.set(keyName, dup + 1);
            const uniqueKey = dup > 0 ? `${keyName}#${dup + 1}` : keyName;

            details.push({
              key: `${filePath}::${uniqueKey}`,
              lang: "Go",
              name,
              displayName: keyName,
              line: activeFn.startLine + 1,
              endLine: i + 1,
              loc: flen,
              branches: activeFn.branches,
            });
          }
          activeFn = null;
        }
      }
    }

    // Cancel body-less Go function declarations (e.g. assembly stubs)
    if (activeFn && !activeFn.opened && !inBlockComment && !inRawString && i - activeFn.startLine > 10) {
      activeFn = null;
    }
  }
  return details;
}

const TS_DECL_RE = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*[<(]/;
const TS_ARROW_RE = /^(?:export\s+)?(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:[^=]+)?\s*=\s*(?:async\s+)?(?:\(|[A-Za-z_$][A-Za-z0-9_$]*\s*=>)/;
const TS_METHOD_RE = /^\s{2}(?:(?:public|private|protected|readonly|static|override|async)\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\(/;
const TS_KW_IGNORE = new Set(["if", "for", "while", "switch", "catch", "constructor", "return", "else", "try", "do", "new", "typeof", "delete", "throw"]);
const TYPE_BRACE_PREFIX_RE = /[:|&<,(=[?;]/;

function extractTsLongFuncs(filePath, lines) {
  const isTsx = filePath.endsWith(".tsx");
  const results = [];
  const seenKeys = new Map();
  let braceDepth = 0;
  let inBlockComment = false;
  let inTemplate = false;
  const tplExprDepthStack = [];
  let activeFn = null;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();

    if (!activeFn && !inBlockComment && !inTemplate) {
      let fnName = null;
      let isComponent = false;
      let isArrow = false;
      if (braceDepth === 0) {
        const m1 = TS_DECL_RE.exec(trimmed);
        if (m1) {
          fnName = m1[1];
          isComponent = isTsx && /^[A-Z]/.test(fnName);
        } else {
          const m2 = TS_ARROW_RE.exec(trimmed);
          if (m2) {
            fnName = m2[1];
            isArrow = true;
            isComponent = isTsx && /^[A-Z]/.test(fnName);
          }
        }
      } else if (braceDepth === 1 && !isTsx) {
        const m3 = TS_METHOD_RE.exec(raw);
        if (m3 && !TS_KW_IGNORE.has(m3[1]) && !trimmed.includes("=>")) {
          fnName = m3[1];
        }
      }
      if (fnName && !isComponent) {
        activeFn = {
          name: fnName,
          startLine: i,
          startDepth: braceDepth,
          isArrow,
          opened: false,
          sawParams: false,
          sawArrow: false,
          sigParenDepth: 0,
          sigAngleDepth: 0,
          typeBraceDepth: 0,
          lastSigChar: "",
          branches: 0,
        };
      }
    }

    if (activeFn && activeFn.opened && !inTemplate && !inBlockComment && /\b(if|for|while|case|switch|catch)\b/.test(trimmed)) {
      activeFn.branches++;
    }

    let inStr = null;
    let inRegex = false;
    let inRegexClass = false;
    let prevNonWs = "";
    for (let j = 0; j < raw.length; j++) {
      const ch = raw[j];
      const next = raw[j + 1];
      if (inBlockComment) {
        if (ch === "*" && next === "/") { inBlockComment = false; j++; }
        continue;
      }
      if (inTemplate) {
        if (ch === "\\") { j++; continue; }
        if (ch === "`") { inTemplate = false; prevNonWs = "`"; continue; }
        if (ch === "$" && next === "{") {
          tplExprDepthStack.push(braceDepth);
          braceDepth++;
          inTemplate = false;
          prevNonWs = "{";
          j++;
        }
        continue;
      }
      if (inRegex) {
        if (ch === "\\") { j++; continue; }
        if (inRegexClass) {
          if (ch === "]") inRegexClass = false;
          continue;
        }
        if (ch === "[") { inRegexClass = true; continue; }
        if (ch === "/") { inRegex = false; prevNonWs = "/"; }
        continue;
      }
      if (inStr) {
        if (ch === "\\") { j++; continue; }
        if (ch === inStr) {
          inStr = null;
          prevNonWs = ch;
          if (activeFn && !activeFn.opened) activeFn.lastSigChar = '"';
        }
        continue;
      }
      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") { inBlockComment = true; j++; continue; }
      if (ch === "/" && (prevNonWs === "" || "([{:;,=!&|?~+-*^".includes(prevNonWs))) {
        inRegex = true;
        inRegexClass = false;
        continue;
      }
      if (ch === '"' || ch === "'") {
        if (activeFn && !activeFn.opened && activeFn.isArrow && activeFn.sawArrow) activeFn = null;
        inStr = ch;
        continue;
      }
      if (ch === "`") {
        if (activeFn && !activeFn.opened && activeFn.isArrow && activeFn.sawArrow) activeFn = null;
        inTemplate = true;
        continue;
      }

      // Concise expression arrow `const f = (...) => expr` (next non-ws after `=>` is not `{`) -> not a block function
      if (activeFn && !activeFn.opened && activeFn.isArrow && activeFn.sawArrow && !/\s/.test(ch) && ch !== "{") {
        activeFn = null;
      }

      if (activeFn && !activeFn.opened) {
        if (ch === "=" && next === ">") {
          if (activeFn.isArrow && activeFn.sigParenDepth === 0 && activeFn.typeBraceDepth === 0) {
            activeFn.sawArrow = true;
          }
          activeFn.lastSigChar = ">";
          prevNonWs = ">";
          j++;
          continue;
        }
        if (ch === "(") {
          activeFn.sigParenDepth++;
          activeFn.lastSigChar = "(";
          prevNonWs = "(";
          continue;
        }
        if (ch === ")") {
          if (activeFn.sigParenDepth > 0) {
            activeFn.sigParenDepth--;
            if (activeFn.sigParenDepth === 0) activeFn.sawParams = true;
          }
          activeFn.lastSigChar = ")";
          prevNonWs = ")";
          continue;
        }
        if (activeFn.sigParenDepth === 0 && activeFn.typeBraceDepth === 0) {
          if (ch === "<") {
            activeFn.sigAngleDepth++;
            activeFn.lastSigChar = "<";
            prevNonWs = "<";
            continue;
          }
          if (ch === ">" && activeFn.sigAngleDepth > 0) {
            activeFn.sigAngleDepth--;
            activeFn.lastSigChar = ">";
            prevNonWs = ">";
            continue;
          }
        }
        if (ch === "{") {
          braceDepth++;
          const inArrowPreBody = activeFn.isArrow && !activeFn.sawArrow;
          const isTypeLiteralBrace =
            activeFn.sigParenDepth > 0 ||
            activeFn.sigAngleDepth > 0 ||
            activeFn.typeBraceDepth > 0 ||
            inArrowPreBody ||
            (!activeFn.sawArrow && TYPE_BRACE_PREFIX_RE.test(activeFn.lastSigChar));
          if (isTypeLiteralBrace) {
            activeFn.typeBraceDepth++;
            activeFn.lastSigChar = "{";
          } else if (braceDepth === activeFn.startDepth + 1) {
            activeFn.opened = true;
          }
          prevNonWs = "{";
          continue;
        }
        if (ch === "}") {
          braceDepth = Math.max(0, braceDepth - 1);
          if (activeFn.typeBraceDepth > 0) activeFn.typeBraceDepth--;
          activeFn.lastSigChar = "}";
          prevNonWs = "}";
          continue;
        }
        if (!/\s/.test(ch)) {
          activeFn.lastSigChar = ch;
          prevNonWs = ch;
        }
        continue;
      }

      if (ch === "{") {
        braceDepth++;
      } else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        if (tplExprDepthStack.length > 0 && braceDepth === tplExprDepthStack[tplExprDepthStack.length - 1]) {
          tplExprDepthStack.pop();
          inTemplate = true;
          prevNonWs = "}";
          continue;
        }
        if (activeFn && activeFn.opened && braceDepth <= activeFn.startDepth) {
          const flen = i - activeFn.startLine + 1;
          if (flen >= 100) {
            const dup = seenKeys.get(activeFn.name) || 0;
            seenKeys.set(activeFn.name, dup + 1);
            const uniqueKey = dup > 0 ? `${activeFn.name}#${dup + 1}` : activeFn.name;
            results.push({
              key: `${filePath}::${uniqueKey}`,
              lang: fileKindLabel(filePath),
              name: activeFn.name,
              displayName: activeFn.name,
              line: activeFn.startLine + 1,
              endLine: i + 1,
              loc: flen,
              branches: activeFn.branches,
            });
          }
          activeFn = null;
        }
      }
      if (!/\s/.test(ch)) prevNonWs = ch;
    }

    // Cancel pending signature if a declaration/overload ended without opening a block body
    if (
      activeFn &&
      !activeFn.opened &&
      !inTemplate &&
      activeFn.sigParenDepth === 0 &&
      activeFn.typeBraceDepth === 0 &&
      (trimmed.endsWith(";") || i - activeFn.startLine > 25)
    ) {
      activeFn = null;
    }
  }
  return results;
}

function stripTsComments(text) {
  let out = "";
  let inBlock = false;
  let inLine = false;
  let inStr = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inLine) {
      if (ch === "\n") { inLine = false; out += "\n"; }
      continue;
    }
    if (inBlock) {
      if (ch === "*" && next === "/") { inBlock = false; i++; }
      else if (ch === "\n") out += "\n";
      continue;
    }
    if (inStr) {
      out += ch;
      if (ch === "\\") { if (next !== undefined) { out += next; i++; } continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === "/" && next === "/") { inLine = true; i++; continue; }
    if (ch === "/" && next === "*") { inBlock = true; i++; continue; }
    if (ch === '"' || ch === "'" || ch === "`") { inStr = ch; out += ch; continue; }
    out += ch;
  }
  return out;
}

/**
 * Analyze a single file buffer for AI complexity, hotspots, cross-module imports, and debt markers.
 */
export function analyzeSourceBuffer(filePath, buf) {
  if (!buf) return null;
  const bytes = buf.length;
  if (BOOT_DOCS.has(filePath)) {
    return {
      bytes,
      loc: 0,
      longFuncs: 0,
      edges: [],
      states: 0,
      effects: 0,
      debtCount: 0,
      funcDetails: [],
      dup: null,
    };
  }

  const text = buf.toString("utf8");
  const lines = text.split("\n");
  const loc = text.endsWith("\n") ? lines.length - 1 : lines.length;
  const edges = [];
  let funcDetails = [];
  let states = 0;
  let effects = 0;
  const debtCount = isDebtTracked(filePath) ? countDebtMarkers(text) : 0;

  if (filePath.endsWith(".go") && !filePath.endsWith("_test.go")) {
    funcDetails = extractGoLongFuncs(filePath, lines);
  } else if (filePath.endsWith(".ts") || filePath.endsWith(".tsx")) {
    funcDetails = extractTsLongFuncs(filePath, lines);
    const codeNoComments = stripTsComments(text);
    if (filePath.startsWith("src/")) {
      const mState = codeNoComments.match(/\buseState\s*(?:<[^()]*>)?\s*\(/g);
      const mEff = codeNoComments.match(/\buseEffect\s*\(/g);
      states = mState ? mState.length : 0;
      effects = mEff ? mEff.length : 0;
    }

    const srcMod = logicalModule(filePath);
    if (srcMod) {
      const reImp = /(?:(?:from|import)\s+["'](\.[^"']+)["']|\bimport\s*\(\s*["'](\.[^"']+)["']\s*\))/g;
      let m;
      const seen = new Set();
      while ((m = reImp.exec(codeNoComments)) !== null) {
        const spec = m[1] || m[2];
        if (/\.css(?:\?|$)/.test(spec)) continue;
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(filePath), spec));
        const dstMod = logicalModule(resolved);
        if (dstMod && dstMod !== srcMod) {
          const key = `${srcMod}->${dstMod}`;
          if (!seen.has(key)) {
            seen.add(key);
            edges.push(key);
          }
        }
      }
    }
  }

  const dup = extractDupShingles(lines);
  return {
    bytes,
    loc,
    longFuncs: funcDetails.length,
    edges,
    states,
    effects,
    debtCount,
    funcDetails,
    dup,
  };
}

export function computeComplexityIndex({ wFileLoc, longFuncs, coupling, bootKB }) {
  const rWFile = Math.max(0.2, wFileLoc / COMPLEXITY_BASE.wFileLoc);
  const rFuncs = Math.max(0.2, Math.max(1, longFuncs) / COMPLEXITY_BASE.longFuncs);
  const rEdges = Math.max(0.2, Math.max(1, coupling) / COMPLEXITY_BASE.coupling);
  const rBoot = Math.max(0.2, Math.max(1, bootKB) / COMPLEXITY_BASE.bootKB);
  return Number(Math.pow(rWFile * rFuncs * rEdges * rBoot, 0.25).toFixed(2));
}
