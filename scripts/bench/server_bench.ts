#!/usr/bin/env npx tsx
/**
 * HeiNote Server / SQLite / FTS5 / OT / HTTP hot-path micro-benchmark runner.
 * Isolated temporary SQLite workspace per run; zero third-party benchmark libraries.
 *
 * Output: JSON payload to stdout (or --out <file>) consumed by `scripts/bench/run.mjs`
 * and `scripts/bench/record.mjs`.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { startServer } from "../../server/index.ts";
import { Store, type Actor } from "../../server/store.ts";
import { applyTextOps, diffRichText, transformTextPair } from "../../src/collaboration/ot/text.ts";
import type { RichText } from "../../src/core/types.ts";

interface BenchSample {
  ns: number;
  bytes: number;
  iters: number;
}

interface BenchResult {
  ns: number;
  bytes: number;
  samples: number;
}

function parseArgs(argv: string[]) {
  const opts = { count: 3, benchMs: 250, filter: "", out: "" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--count" && argv[i + 1]) opts.count = Math.max(1, Number(argv[++i]) || 3);
    else if (a === "--benchms" && argv[i + 1]) opts.benchMs = Math.max(50, Number(argv[++i]) || 250);
    else if (a === "--bench" && argv[i + 1]) opts.filter = argv[++i];
    else if (a === "--out" && argv[i + 1]) opts.out = argv[++i];
  }
  return opts;
}

function median(vals: number[]): number {
  const s = [...vals].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

async function runOne(
  fn: () => void | Promise<void>,
  count: number,
  benchMs: number,
): Promise<BenchResult> {
  // Warmup
  for (let i = 0; i < 3; i++) await fn();

  // Calibrate iterations per sample
  const calStart = performance.now();
  let calIters = 0;
  while (performance.now() - calStart < 40 && calIters < 5000) {
    await fn();
    calIters++;
  }
  const calElapsed = Math.max(1, performance.now() - calStart);
  const targetIters = Math.max(2, Math.min(20000, Math.round((calIters / calElapsed) * benchMs)));

  const samples: BenchSample[] = [];
  for (let s = 0; s < count; s++) {
    if (typeof globalThis.gc === "function") globalThis.gc();
    const memBefore = process.memoryUsage().heapUsed;
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < targetIters; i++) {
      await fn();
    }
    const elapsedNs = Number(process.hrtime.bigint() - t0);
    const memAfter = process.memoryUsage().heapUsed;
    const bytesPerOp = Math.max(0, Math.round((memAfter - memBefore) / targetIters));
    samples.push({ ns: elapsedNs / targetIters, bytes: bytesPerOp, iters: targetIters });
  }

  return {
    ns: Math.round(median(samples.map((s) => s.ns))),
    bytes: Math.round(median(samples.map((s) => s.bytes))),
    samples: samples.length,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const filterRe = opts.filter ? new RegExp(opts.filter, "i") : null;

  const dir = mkdtempSync(join(tmpdir(), "heinote-bench-srv-"));
  const store = new Store(dir);
  const now = new Date().toISOString();
  const userId = "bench-user";
  store.db
    .prepare("INSERT INTO users(id,handle,display_name,password,site_role,created_at) VALUES(?,?,?,?,?,?)")
    .run(userId, "bench", "Bench User", "unused", "admin", now);
  const actor: Actor = {
    user: { id: userId, handle: "bench", displayName: "Bench User", avatarUrl: null, siteRole: "admin", createdAt: now },
  };
  const scope = `user:${userId}`;
  const hotPageId = "bench-hot-page";

  store.bulkTransaction(() => {
    for (let i = 0; i < 300; i++) {
      const pageId = i === 0 ? hotPageId : `bench-page-${String(i).padStart(4, "0")}`;
      store.put(scope, "pages", pageId, {
        id: pageId,
        title_content: [{ text: `Benchmark Note ${i} Architecture Spec` }],
        icon: "",
        kind: i % 10 === 0 ? "memo" : "document",
        created_at: now,
        updated_at: now,
        created_by: "Bench User",
        updated_by: "Bench User",
      });
      store.put(scope, "blocks", `${pageId.length}_${pageId}_b0`, {
        id: `${pageId.length}_${pageId}_b0`,
        page: pageId,
        kind: "text",
        order: 1024,
        content: [{ text: `Paragraph ${i} discussing sqlite_trigram_query and semantic collaboration.` }],
      });
    }
    for (let b = 1; b <= 200; b++) {
      const bid = `${hotPageId.length}_${hotPageId}_b${String(b).padStart(4, "0")}`;
      store.put(scope, "blocks", bid, {
        id: bid,
        page: hotPageId,
        kind: "text",
        order: (b + 1) * 1024,
        content: [{ text: `Hot page block ${b} with rich markdown content and sqlite_trigram_query token.` }],
      });
    }
  });
  store.searchIndex.sync([scope]);

  // Pre-build OT fixtures
  const baseText: RichText = [
    { text: "HeiNote semantic OT engine transforms concurrent edits deterministically across " },
    { text: "rich formatted spans", bold: true },
    { text: " without external CRDT dependencies in single-page transactions." },
  ];
  const editA = diffRichText(baseText, [
    { text: "HeiNote v2 semantic OT engine transforms concurrent edits deterministically across " },
    { text: "rich formatted spans", bold: true },
    { text: " without external CRDT dependencies in single-page transactions!" },
  ]);
  const editB = diffRichText(baseText, [
    { text: "HeiNote semantic OT engine transforms live edits deterministically across " },
    { text: "rich formatted inline spans", bold: true, italic: true },
    { text: " without external CRDT dependencies in single-page transactions." },
  ]);

  // Prepare isolated HTTP server for HTTPListPages300 benchmark
  const httpDir = mkdtempSync(join(tmpdir(), "heinote-bench-http-"));
  let server = await startServer({ dataDir: httpDir, port: 0, host: "127.0.0.1", serveClient: false });
  const regRes = await fetch(`${server.url}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ handle: "httpbench", displayName: "HTTP Bench", password: "Bench-Password-2026!" }),
  });
  const cookie = (regRes.headers.get("set-cookie") ?? "").split(";")[0];
  const regJson = (await regRes.json()) as { user: { id: string } };
  const httpScope = `user:${regJson.user.id}`;
  await server.close();
  const seedStore = new Store(httpDir);
  seedStore.bulkTransaction(() => {
    for (let i = 0; i < 300; i++) {
      const pid = `hp-${String(i).padStart(4, "0")}`;
      seedStore.put(httpScope, "pages", pid, {
        id: pid,
        title_content: [{ text: `HTTP Page ${i}` }],
        icon: "",
        kind: "document",
        created_at: now,
        updated_at: now,
        created_by: "HTTP Bench",
        updated_by: "HTTP Bench",
      });
    }
  });
  seedStore.db.close();
  server = await startServer({ dataDir: httpDir, port: 0, host: "127.0.0.1", serveClient: false });

  const cases: Array<{ name: string; fn: () => void | Promise<void> }> = [
    {
      name: "SQLiteListPages300",
      fn: () => {
        const pages = store.pagesState(actor);
        if (Object.keys(pages).length < 300) throw new Error("unexpected page count");
      },
    },
    {
      name: "SQLiteLoadPageBlocks200",
      fn: () => {
        const blocks = store.blocksOf(scope, hotPageId);
        if (blocks.length < 200) throw new Error("unexpected block count");
      },
    },
    {
      name: "FTS5Search300Pages",
      fn: () => {
        const hits = store.searchIndex.findBlockMatches([scope], "sqlite_trigram_query");
        if (hits.textKeys.size < 200) throw new Error("unexpected fts hits");
      },
    },
    {
      name: "CollabSnapshot200Blocks",
      fn: () => {
        const snap = store.collaboration.snapshot(actor, "personal", hotPageId);
        if (snap.records.blocks.length < 200) throw new Error("unexpected snapshot blocks");
      },
    },
    {
      name: "OTTransformBatch100",
      fn: () => {
        let doc = baseText;
        for (let i = 0; i < 100; i++) {
          const [aPrime, bPrime] = transformTextPair(editA, editB, "left");
          const applied = applyTextOps(applyTextOps(baseText, editA), bPrime);
          doc = applyTextOps(applyTextOps(baseText, editB), aPrime);
          if (applied.length !== doc.length) throw new Error("OT convergence mismatch");
        }
      },
    },
    {
      name: "HTTPListPages300",
      fn: async () => {
        const res = await fetch(`${server.url}/api/records/personal/pages`, {
          headers: { cookie },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await res.text();
      },
    },
  ];

  const metrics: Record<string, BenchResult> = {};
  try {
    for (const c of cases) {
      if (filterRe && !filterRe.test(c.name)) continue;
      metrics[c.name] = await runOne(c.fn, opts.count, opts.benchMs);
    }
  } finally {
    await server.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(httpDir, { recursive: true, force: true });
  }

  const payload = {
    version: 1,
    ts: Math.floor(Date.now() / 1000),
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    metrics,
  };
  const json = JSON.stringify(payload, null, 2) + "\n";
  if (opts.out) {
    writeFileSync(opts.out, json, "utf8");
  } else {
    process.stdout.write(json);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
