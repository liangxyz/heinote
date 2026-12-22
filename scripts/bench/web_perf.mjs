#!/usr/bin/env node
/**
 * Real-browser frontend feel & rendering benchmark via native Chrome DevTools Protocol (CDP).
 * Zero third-party dependencies (uses Node 24 native WebSocket + local Chrome/Chromium/Edge).
 *
 * Launches an isolated HeiNote server serving the real built `dist/` with seeded pages
 * (40 docs + 2 heavy 120-block pages) and measures:
 *   1. Cold Boot -> Interactive (TTI, DOM nodes, JS Heap MB)
 *   2. Heavy Page Switch x5 median (double-rAF painted)
 *   3. Long Document Scroll Jank (FPS, frame P95/Max, LongTasks)
 *   4. Post-Activity Idle 5s (idle ScriptDuration, LongTasks)
 *
 * Usage:
 *   node scripts/bench/web_perf.mjs [--chrome /path/to/chrome] [--save web-before.json]
 *   node scripts/bench/web_perf.mjs --compare web-before.json web-after.json
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

function parseArgs(argv) {
  const opts = { chrome: process.env.HEINOTE_BENCH_CHROME || "", save: "", compare: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--chrome" && argv[i + 1]) opts.chrome = argv[++i];
    else if (a === "--save" && argv[i + 1]) opts.save = path.resolve(argv[++i]);
    else if (a === "--compare" && argv[i + 1] && argv[i + 2]) {
      opts.compare = [path.resolve(argv[++i]), path.resolve(argv[++i])];
    }
  }
  return opts;
}

function findChromeBinary(explicit) {
  if (explicit && fs.existsSync(explicit)) return explicit;
  const candidates =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
      : process.platform === "win32"
        ? [
            "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
            "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          ]
        : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("No local Chrome/Chromium/Edge binary found. Pass --chrome <path> or set HEINOTE_BENCH_CHROME.");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (vals) => {
  const s = [...vals].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
};

class CDPClient {
  constructor(wsURL) {
    this.ws = new WebSocket(wsURL);
    this.seq = 1;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", reject, { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evalJS(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Page eval error: ${res.exceptionDetails.text || JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  }
  async getMetrics() {
    const { metrics } = await this.send("Performance.getMetrics");
    const map = {};
    for (const m of metrics) map[m.name] = m.value;
    return map;
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

async function launchChrome(chromeBin, profileDir) {
  const proc = spawn(
    chromeBin,
    [
      "--headless=new",
      "--disable-gpu-sandbox",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      "--window-size=1440,900",
      "--enable-precise-memory-info",
      "--js-flags=--expose-gc",
      `--user-data-dir=${profileDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  const wsURL = await new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`Chrome DevTools startup timeout:\n${stderr}`)), 15_000);
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      const m = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}):\n${stderr}`));
    });
  });

  const port = new URL(wsURL).port;
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === "page") || targets[0];
  if (!pageTarget?.webSocketDebuggerUrl) {
    proc.kill();
    throw new Error("Could not find Chrome page target WebSocket URL");
  }
  return { proc, pageWsUrl: pageTarget.webSocketDebuggerUrl };
}

async function startFixtureServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "heinote-webperf-srv-"));
  const tsxBin = process.platform === "win32" ? "npx.cmd" : "npx";
  const proc = spawn(tsxBin, ["tsx", path.join(__dirname, "web_fixture_server.ts")], {
    cwd: ROOT,
    env: { ...process.env, HEINOTE_BENCH_DATA_DIR: dataDir },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const info = await new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`Fixture server timeout:\n${stderr}`)), 25_000);
    proc.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      const m = stdout.match(/READY:(\{.*\})\n/);
      if (m) {
        clearTimeout(timer);
        resolve(JSON.parse(m[1]));
      }
    });
    proc.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Fixture server exited (${code}):\n${stderr}`));
    });
  });

  return {
    ...info,
    close() {
      try { proc.kill("SIGTERM"); } catch {}
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
    },
  };
}

function compareWeb(beforeFile, afterFile) {
  const b = JSON.parse(fs.readFileSync(beforeFile, "utf8")).metrics || {};
  const a = JSON.parse(fs.readFileSync(afterFile, "utf8")).metrics || {};
  const keys = [...new Set([...Object.keys(b), ...Object.keys(a)])].sort();
  console.log("Metric".padEnd(24) + "Before".padStart(12) + "After".padStart(12) + "Delta".padStart(10));
  console.log("-".repeat(58));
  for (const k of keys) {
    const bv = b[k];
    const av = a[k];
    const pct = bv && av ? `${av - bv > 0 ? "+" : ""}${(((av - bv) / bv) * 100).toFixed(1)}%` : "n/a";
    console.log(k.padEnd(24) + String(bv ?? "-").padStart(12) + String(av ?? "-").padStart(12) + pct.padStart(10));
  }
}

async function runBenchmark(opts) {
  if (!fs.existsSync(path.join(ROOT, "dist", "index.html"))) {
    throw new Error("Missing built dist/index.html. Run `npm run build` first.");
  }
  const chromeBin = findChromeBinary(opts.chrome);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "heinote-chrome-prof-"));
  const srv = await startFixtureServer();
  let chromeProc = null;
  let cdp = null;

  try {
    const launched = await launchChrome(chromeBin, profileDir);
    chromeProc = launched.proc;
    cdp = new CDPClient(launched.pageWsUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Performance.enable");
    await cdp.send("Network.enable");

    const [cookieName, cookieVal] = srv.cookie.split("=");
    await cdp.send("Network.setCookie", {
      name: cookieName,
      value: cookieVal,
      url: srv.url,
    });

    // Install LongTask observer before navigation
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        window.__ltCount = 0;
        window.__ltTotalMs = 0;
        try {
          new PerformanceObserver((list) => {
            for (const e of list.getEntries()) {
              window.__ltCount++;
              window.__ltTotalMs += e.duration;
            }
          }).observe({ entryTypes: ["longtask"] });
        } catch {}
      `,
    });

    // 1. Cold Boot -> Interactive
    const bootT0 = performance.now();
    await cdp.send("Page.navigate", { url: `${srv.url}/?page=${srv.heavyIds[0]}` });
    await cdp.evalJS(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 20000;
      const check = () => {
        const title = document.querySelector('.page-title [contenteditable="true"], [contenteditable="true"][aria-label="Page title"]');
        const readyTitle = title && (title.textContent || "").includes("Heavy Alpha Spec");
        const sidebarItem = document.querySelector('.tree-row[data-page-id="heavy-page-b"] .tree-row__main');
        if (readyTitle && sidebarItem) return resolve(true);
        if (Date.now() > deadline) return reject(new Error("Boot interactive timeout"));
        requestAnimationFrame(check);
      };
      check();
    })`);
    const bootTtiMs = Number((performance.now() - bootT0).toFixed(1));
    const bootM = await cdp.getMetrics();
    const bootDomNodes = Math.round(bootM.Nodes || 0);
    const bootHeapMB = Number(((bootM.JSHeapUsedSize || 0) / (1024 * 1024)).toFixed(2));

    // 2. Heavy Page Switch x5 median (click sidebar tree item, measure to double-rAF paint)
    const switchTimes = [];
    for (let i = 0; i < 5; i++) {
      const targetId = srv.heavyIds[(i + 1) % 2];
      const expectedTitle = targetId === "heavy-page-a" ? "Heavy Alpha Spec" : "Heavy Beta Spec";
      const elapsed = await cdp.evalJS(`new Promise((resolve, reject) => {
        const btn = document.querySelector('.tree-row[data-page-id="${targetId}"] .tree-row__main');
        if (!btn) return reject(new Error("Missing sidebar row for ${targetId}"));
        const t0 = performance.now();
        btn.click();
        const deadline = Date.now() + 10000;
        const poll = () => {
          const el = document.querySelector('.page-title [contenteditable="true"], [contenteditable="true"][aria-label="Page title"]');
          if (el && (el.textContent || "").includes(${JSON.stringify(expectedTitle)})) {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - t0)));
            return;
          }
          if (Date.now() > deadline) return reject(new Error("Page switch timeout"));
          requestAnimationFrame(poll);
        };
        poll();
      })`);
      switchTimes.push(Number(elapsed));
      await sleep(80);
    }
    const switchMedianMs = Number(median(switchTimes).toFixed(1));

    // 3. Scroll Jank on heavy 120-block document
    const scrollStats = await cdp.evalJS(`new Promise((resolve) => {
      const scroller = document.querySelector('.page-scroll, .editor-scroll, main') || document.scrollingElement;
      const startLT = window.__ltCount || 0;
      const deltas = [];
      let last = performance.now();
      let step = 0;
      const totalSteps = 45;
      const tick = (now) => {
        deltas.push(now - last);
        last = now;
        step++;
        if (scroller) scroller.scrollTop = (step / totalSteps) * Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        if (step < totalSteps) {
          requestAnimationFrame(tick);
        } else {
          const sorted = deltas.slice(1).sort((a, b) => a - b);
          const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] || 16.7;
          const max = sorted[sorted.length - 1] || 16.7;
          const avg = sorted.reduce((a, b) => a + b, 0) / Math.max(1, sorted.length);
          resolve({
            fps: Number((1000 / Math.max(1, avg)).toFixed(1)),
            p95: Number(p95.toFixed(1)),
            max: Number(max.toFixed(1)),
            longTasks: (window.__ltCount || 0) - startLT,
          });
        }
      };
      requestAnimationFrame(tick);
    })`);

    // 4. Idle 5s residual script duration
    const mIdleBefore = await cdp.getMetrics();
    const ltIdleBefore = await cdp.evalJS("window.__ltCount || 0");
    await sleep(5000);
    const mIdleAfter = await cdp.getMetrics();
    const ltIdleAfter = await cdp.evalJS("window.__ltCount || 0");
    const idleScriptMs = Number((((mIdleAfter.ScriptDuration || 0) - (mIdleBefore.ScriptDuration || 0)) * 1000).toFixed(1));
    const idleLongTasks = Math.max(0, (ltIdleAfter || 0) - (ltIdleBefore || 0));

    const metrics = {
      bootTtiMs,
      bootDomNodes,
      bootHeapMB,
      switchMedianMs,
      scrollFps: scrollStats.fps,
      scrollFrameP95Ms: scrollStats.p95,
      scrollFrameMaxMs: scrollStats.max,
      scrollLongTasks: scrollStats.longTasks,
      idleScriptMs,
      idleLongTasks,
    };

    const payload = { version: 1, ts: Math.floor(Date.now() / 1000), metrics };
    if (opts.save) {
      fs.mkdirSync(path.dirname(opts.save), { recursive: true });
      fs.writeFileSync(opts.save, JSON.stringify(payload, null, 2) + "\n", "utf8");
    }

    console.log("\nHeiNote Web Feel Benchmarks (Real Chrome CDP)");
    console.log("-".repeat(48));
    for (const [k, v] of Object.entries(metrics)) {
      console.log(`  ${k.padEnd(22)} ${v}`);
    }
    if (opts.save) console.log(`\nSaved web snapshot -> ${opts.save}`);
  } finally {
    if (cdp) cdp.close();
    if (chromeProc) try { chromeProc.kill("SIGTERM"); } catch {}
    srv.close();
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.compare) {
    compareWeb(opts.compare[0], opts.compare[1]);
  } else {
    runBenchmark(opts).catch((err) => {
      console.error("[web-perf] FAIL:", err.message || err);
      process.exit(1);
    });
  }
}
