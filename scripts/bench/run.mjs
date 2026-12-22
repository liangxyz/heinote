#!/usr/bin/env node
/**
 * HeiNote Server Hot-Path Benchmark Runner & Comparator.
 * Zero third-party dependencies.
 *
 * Usage:
 *   node scripts/bench/run.mjs [--count 3] [--benchms 250] [--bench regex] [--save before.json]
 *   node scripts/bench/run.mjs --compare before.json after.json
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

export function fmtNs(ns) {
  if (!Number.isFinite(ns)) return "-";
  if (ns >= 1e6) return `${(ns / 1e6).toFixed(2)} ms`;
  if (ns >= 1e3) return `${(ns / 1e3).toFixed(1)} us`;
  return `${Math.round(ns)} ns`;
}

export function fmtBytes(bytes) {
  if (!Number.isFinite(bytes)) return "-";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

function fmtDelta(before, after) {
  if (!before || !Number.isFinite(before) || !Number.isFinite(after)) return "n/a";
  const pct = ((after - before) / before) * 100;
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

export function compareServerBench(beforeObj, afterObj) {
  const bMap = beforeObj?.metrics || beforeObj || {};
  const aMap = afterObj?.metrics || afterObj || {};
  const keys = [...new Set([...Object.keys(bMap), ...Object.keys(aMap)])].sort();
  return keys.map((key) => {
    const b = bMap[key];
    const a = aMap[key];
    return {
      name: key,
      beforeNs: b?.ns ?? null,
      afterNs: a?.ns ?? null,
      deltaNs: b?.ns && a?.ns ? fmtDelta(b.ns, a.ns) : "n/a",
      beforeBytes: b?.bytes ?? null,
      afterBytes: a?.bytes ?? null,
    };
  });
}

function parseArgs(argv) {
  const opts = { count: 3, benchMs: 250, filter: "", save: "", compare: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--count" && argv[i + 1]) opts.count = Math.max(1, Number(argv[++i]) || 3);
    else if (a === "--benchms" && argv[i + 1]) opts.benchMs = Math.max(50, Number(argv[++i]) || 250);
    else if (a === "--bench" && argv[i + 1]) opts.filter = argv[++i];
    else if (a === "--save" && argv[i + 1]) opts.save = path.resolve(argv[++i]);
    else if (a === "--compare" && argv[i + 1] && argv[i + 2]) {
      opts.compare = [path.resolve(argv[++i]), path.resolve(argv[++i])];
    }
  }
  return opts;
}

function runCli() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.compare) {
    const before = JSON.parse(fs.readFileSync(opts.compare[0], "utf8"));
    const after = JSON.parse(fs.readFileSync(opts.compare[1], "utf8"));
    const rows = compareServerBench(before, after);
    console.log("Benchmark".padEnd(28) + "Before".padStart(12) + "After".padStart(12) + "Delta".padStart(10));
    console.log("-".repeat(62));
    for (const r of rows) {
      console.log(
        r.name.padEnd(28) +
          fmtNs(r.beforeNs).padStart(12) +
          fmtNs(r.afterNs).padStart(12) +
          r.deltaNs.padStart(10),
      );
    }
    return;
  }

  const outFile = opts.save || path.join(os.tmpdir(), `heinote-srv-bench-${Date.now()}.json`);
  const tsxBin = process.platform === "win32" ? "npx.cmd" : "npx";
  const args = [
    "tsx",
    path.join(__dirname, "server_bench.ts"),
    "--count",
    String(opts.count),
    "--benchms",
    String(opts.benchMs),
    "--out",
    outFile,
  ];
  if (opts.filter) args.push("--bench", opts.filter);

  const res = spawnSync(tsxBin, args, { cwd: ROOT, stdio: "inherit" });
  if (res.status !== 0) {
    if (!opts.save) try { fs.rmSync(outFile, { force: true }); } catch {}
    process.exit(res.status ?? 1);
  }

  const data = JSON.parse(fs.readFileSync(outFile, "utf8"));
  if (!opts.save) try { fs.rmSync(outFile, { force: true }); } catch {}

  console.log(`\nHeiNote Server Benchmarks (${data.platform} · Node ${data.node})`);
  console.log("Benchmark".padEnd(28) + "Median/op".padStart(14) + "Heap/op".padStart(14));
  console.log("-".repeat(56));
  for (const [name, m] of Object.entries(data.metrics || {})) {
    console.log(name.padEnd(28) + fmtNs(m.ns).padStart(14) + fmtBytes(m.bytes).padStart(14));
  }
  if (opts.save) console.log(`\nSaved snapshot -> ${opts.save}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli();
}
