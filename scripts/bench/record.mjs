#!/usr/bin/env node
/**
 * Appends or merges Server/Web benchmark snapshots into a lightweight commit-keyed
 * `bench-history.json` consumed by `scripts/health/collect.mjs`.
 *
 * Usage:
 *   node scripts/bench/record.mjs --history dist/health/bench-history.json --run-server [--count 3] [--benchms 250]
 *   node scripts/bench/record.mjs --history bench-history.json --server-file srv.json --web-file web.json
 *   node scripts/bench/record.mjs --history bench-history.json --run-server --skip-if-present
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

export function loadBenchHistory(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { version: 1, records: [] };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (raw && Array.isArray(raw.records)) {
      return { version: raw.version || 1, records: raw.records };
    }
  } catch {
    // ignore corrupt cache and start fresh
  }
  return { version: 1, records: [] };
}

export function mergeBenchRecord(history, entry) {
  const records = Array.isArray(history?.records) ? [...history.records] : [];
  const idx = records.findIndex(
    (r) => (entry.fullHash && r.fullHash === entry.fullHash) || r.hash === entry.hash,
  );
  if (idx >= 0) {
    const prev = records[idx];
    records[idx] = {
      ...prev,
      ...entry,
      server: { ...(prev.server || {}), ...(entry.server || {}) },
      web: { ...(prev.web || {}), ...(entry.web || {}) },
    };
  } else {
    records.push({
      hash: entry.hash,
      fullHash: entry.fullHash || entry.hash,
      tag: entry.tag || "",
      ts: entry.ts || Math.floor(Date.now() / 1000),
      msg: entry.msg || "",
      env: entry.env || "",
      server: entry.server || {},
      web: entry.web || {},
    });
  }
  records.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  return { version: 1, records };
}

function readGitCommitMeta(ref = "HEAD") {
  const raw = execFileSync("git", ["show", "-s", "--format=%H%n%h%n%ct%n%s", ref], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).trim();
  const [fullHash = "", hash = "", ct = "0", msg = ""] = raw.split(/\r?\n/);
  let tag = "";
  try {
    tag = execFileSync("git", ["describe", "--tags", "--exact-match", ref], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    tag = "";
  }
  return { fullHash, hash, ts: Number(ct) || Math.floor(Date.now() / 1000), msg, tag };
}

function detectEnvLabel() {
  const cpu = os.cpus()?.[0]?.model?.trim() || "";
  const host = process.env.GITHUB_ACTIONS === "true" ? "CI" : cpu.replace(/\s+/g, " ").slice(0, 24);
  return host ? `${process.platform}/${process.arch} · ${host}` : `${process.platform}/${process.arch}`;
}

function parseArgs(argv) {
  const opts = {
    history: path.join(REPO_ROOT, "dist/health/bench-history.json"),
    serverFile: "",
    webFile: "",
    runServer: false,
    runWeb: false,
    count: 3,
    benchMs: 250,
    skipIfPresent: false,
    ref: "HEAD",
    env: "",
    tag: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--history" && argv[i + 1]) opts.history = path.resolve(argv[++i]);
    else if (a === "--server-file" && argv[i + 1]) opts.serverFile = path.resolve(argv[++i]);
    else if (a === "--web-file" && argv[i + 1]) opts.webFile = path.resolve(argv[++i]);
    else if (a === "--run-server") opts.runServer = true;
    else if (a === "--run-web") opts.runWeb = true;
    else if (a === "--count" && argv[i + 1]) opts.count = Math.max(1, Number(argv[++i]) || 3);
    else if (a === "--benchms" && argv[i + 1]) opts.benchMs = Math.max(50, Number(argv[++i]) || 250);
    else if (a === "--skip-if-present") opts.skipIfPresent = true;
    else if (a === "--ref" && argv[i + 1]) opts.ref = argv[++i];
    else if (a === "--env" && argv[i + 1]) opts.env = argv[++i];
    else if (a === "--tag" && argv[i + 1]) opts.tag = argv[++i];
  }
  return opts;
}

function runServerBenchToTemp(count, benchMs) {
  const tmpFile = path.join(os.tmpdir(), `heinote-srv-rec-${Date.now()}.json`);
  const res = spawnSync(
    process.execPath,
    [path.join(__dirname, "run.mjs"), "--count", String(count), "--benchms", String(benchMs), "--save", tmpFile],
    { cwd: REPO_ROOT, stdio: "inherit" },
  );
  if (res.status !== 0) {
    try { fs.rmSync(tmpFile, { force: true }); } catch {}
    process.exit(res.status ?? 1);
  }
  const parsed = JSON.parse(fs.readFileSync(tmpFile, "utf8"));
  try { fs.rmSync(tmpFile, { force: true }); } catch {}
  return parsed.metrics || {};
}

function runWebBenchToTemp() {
  const tmpFile = path.join(os.tmpdir(), `heinote-web-rec-${Date.now()}.json`);
  const res = spawnSync(
    process.execPath,
    [path.join(__dirname, "web_perf.mjs"), "--save", tmpFile],
    { cwd: REPO_ROOT, stdio: "inherit" },
  );
  if (res.status !== 0) {
    try { fs.rmSync(tmpFile, { force: true }); } catch {}
    process.exit(res.status ?? 1);
  }
  const parsed = JSON.parse(fs.readFileSync(tmpFile, "utf8"));
  try { fs.rmSync(tmpFile, { force: true }); } catch {}
  return parsed.metrics || {};
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const meta = readGitCommitMeta(opts.ref);
  const history = loadBenchHistory(opts.history);

  if (opts.skipIfPresent) {
    const existing = history.records.find(
      (r) => r.fullHash === meta.fullHash || r.hash === meta.hash,
    );
    const hasServer = existing && existing.server && Object.keys(existing.server).length > 0;
    const hasWeb = existing && existing.web && Object.keys(existing.web).length > 0;
    if ((!opts.runServer || hasServer) && (!opts.runWeb || hasWeb)) {
      console.log(`[bench-record] Commit ${meta.hash} already recorded in ${opts.history}; skipping.`);
      return;
    }
  }

  let serverMetrics = {};
  if (opts.serverFile) {
    const raw = JSON.parse(fs.readFileSync(opts.serverFile, "utf8"));
    serverMetrics = raw.metrics || raw || {};
  } else if (opts.runServer) {
    serverMetrics = runServerBenchToTemp(opts.count, opts.benchMs);
  }

  let webMetrics = {};
  if (opts.webFile) {
    const raw = JSON.parse(fs.readFileSync(opts.webFile, "utf8"));
    webMetrics = raw.metrics || raw || {};
  } else if (opts.runWeb) {
    webMetrics = runWebBenchToTemp();
  }

  if (Object.keys(serverMetrics).length === 0 && Object.keys(webMetrics).length === 0) {
    console.error("[bench-record] Nothing to record. Pass --run-server/--run-web or --server-file/--web-file.");
    process.exit(1);
  }

  const next = mergeBenchRecord(history, {
    ...meta,
    tag: opts.tag || meta.tag,
    env: opts.env || detectEnvLabel(),
    server: serverMetrics,
    web: webMetrics,
  });

  fs.mkdirSync(path.dirname(opts.history), { recursive: true });
  fs.writeFileSync(opts.history, JSON.stringify(next, null, 2) + "\n", "utf8");
  console.log(
    `[bench-record] Recorded ${meta.hash} (${Object.keys(serverMetrics).length} Server, ${Object.keys(webMetrics).length} Web metrics; total ${next.records.length} snapshots) -> ${opts.history}`,
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
