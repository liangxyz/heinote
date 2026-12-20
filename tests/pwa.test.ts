import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import vm from "node:vm";
import { startServer } from "../server/index.ts";

type RunningServer = Awaited<ReturnType<typeof startServer>>;

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "heinote-pwa-"));
  const server: RunningServer = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
  t.after(async () => {
    await server.close();
    const target = resolve(directory);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(basename(target).startsWith("heinote-pwa-"));
    await rm(target, { recursive: true, force: true });
  });
  return server;
}

test("UC-72: manifest.webmanifest 与 sw.js 带 no-cache 响应头与正确类型", async (t) => {
  const server = await fixture(t);

  const manifestRes = await fetch(`${server.url}/manifest.webmanifest`);
  assert.equal(manifestRes.status, 200);
  assert.equal(manifestRes.headers.get("cache-control"), "no-cache");
  assert.match(manifestRes.headers.get("content-type") ?? "", /application\/manifest\+json/);

  const manifest = await manifestRes.json() as {
    id: string;
    start_url: string;
    display: string;
    launch_handler?: { client_mode?: string[] };
    protocol_handlers?: Array<{ protocol: string; url: string }>;
    icons: Array<{ src: string; sizes: string; purpose?: string }>;
    shortcuts: Array<{ url: string }>;
    share_target: { action: string; method: string; enctype: string };
  };
  assert.equal(manifest.id, "/");
  assert.equal(manifest.start_url, "/");
  assert.equal(manifest.display, "standalone");
  assert.ok(manifest.launch_handler?.client_mode?.includes("focus-existing"));
  assert.ok(manifest.protocol_handlers?.some((item) => item.protocol === "web+heinote" && item.url === "/?protocol=%s"));
  assert.ok(manifest.icons.some((icon) => icon.sizes === "192x192" && icon.purpose === "any"));
  assert.ok(manifest.icons.some((icon) => icon.sizes === "512x512" && icon.purpose === "any"));
  assert.ok(manifest.icons.some((icon) => icon.sizes === "192x192" && icon.purpose === "maskable"));
  assert.ok(manifest.icons.some((icon) => icon.sizes === "512x512" && icon.purpose === "maskable"));
  assert.ok(manifest.shortcuts.some((item) => item.url === "/?action=memo"));
  assert.ok(manifest.shortcuts.some((item) => item.url === "/?action=new"));
  assert.equal(manifest.share_target.action, "/share-target");
  assert.equal(manifest.share_target.method, "POST");

  const swRes = await fetch(`${server.url}/sw.js`);
  assert.equal(swRes.status, 200);
  assert.equal(swRes.headers.get("cache-control"), "no-cache");
  assert.equal(swRes.headers.get("service-worker-allowed"), "/");
  assert.match(swRes.headers.get("content-type") ?? "", /javascript/);
  const swText = await swRes.text();
  assert.match(swText, /Accept:\s*"text\/html"/);
  assert.match(swText, /\/api\//);
});

test("UC-72: GET / 保持内容协商且 HTML 包含 manifest 与移动元标签", async (t) => {
  const distIndex = resolve(process.cwd(), "dist/index.html");
  if (!existsSync(distIndex)) {
    t.skip("dist/index.html not built yet");
    return;
  }
  const server = await fixture(t);

  const htmlRes = await fetch(`${server.url}/`, { headers: { Accept: "text/html" } });
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get("content-type") ?? "", /text\/html/);
  const html = await htmlRes.text();
  assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest"/);
  assert.match(html, /apple-mobile-web-app-capable/);

  const mdRes = await fetch(`${server.url}/`, { headers: { Accept: "*/*" } });
  assert.equal(mdRes.status, 200);
  assert.match(mdRes.headers.get("content-type") ?? "", /text\/markdown/);
});

test("UC-72: /share-target 服务端兜底允许跨站表单并 303 重定向至 /?action=share", async (t) => {
  const server = await fixture(t);

  const body = new URLSearchParams({
    title: "分享标题",
    text: "分享正文",
    url: "https://example.com/article",
  });
  const postRes = await fetch(`${server.url}/share-target`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Sec-Fetch-Site": "cross-site",
      Origin: "https://external-app.example",
    },
    body,
  });
  assert.equal(postRes.status, 303);
  const location = postRes.headers.get("location") ?? "";
  const target = new URL(location, server.url);
  assert.equal(target.pathname, "/");
  assert.equal(target.searchParams.get("action"), "share");
  assert.equal(target.searchParams.get("title"), "分享标题");
  assert.equal(target.searchParams.get("text"), "分享正文");
  assert.equal(target.searchParams.get("url"), "https://example.com/article");
});

test("UC-72: sw.js 安装预缓存复用旧版本不可变哈希资源，且并发受控不形成请求风暴", async () => {
  const swTemplate = readFileSync(resolve(process.cwd(), "public/sw.js"), "utf8");
  const precacheUrls = [
    "/assets/unchanged-1.js",
    "/assets/unchanged-2.js",
    ...Array.from({ length: 14 }, (_, i) => `/assets/fresh-${i}.js`),
    "/brand/heinote-icon-64.png",
  ];
  const swCode = swTemplate
    .replace(`"__HEINOTE_CACHE_NAME__"`, JSON.stringify("heinote-shell-newbuild"))
    .replace(`["__HEINOTE_PRECACHE_URLS__"]`, JSON.stringify(precacheUrls));

  // Simulated CacheStorage with an older shell cache containing two unchanged hashed chunks.
  const store = new Map<string, Map<string, { ok: boolean; body: string; clone: () => unknown; headers: Headers }>>();
  const makeResponse = (body: string, headers: Record<string, string> = {}) => {
    const h = new Headers(headers);
    const resp = {
      ok: true,
      body,
      headers: h,
      clone() { return makeResponse(body, headers); },
    };
    return resp;
  };
  const oldMap = new Map();
  oldMap.set("/assets/unchanged-1.js", makeResponse("old-js-1"));
  oldMap.set("/assets/unchanged-2.js", makeResponse("old-js-2"));
  store.set("heinote-shell-oldbuild", oldMap);

  const openCache = (name: string) => {
    let map = store.get(name);
    if (!map) {
      map = new Map();
      store.set(name, map);
    }
    return {
      match: async (key: string | { url: string }) => map.get(typeof key === "string" ? key : key.url),
      put: async (key: string | { url: string }, value: ReturnType<typeof makeResponse>) => {
        map.set(typeof key === "string" ? key : key.url, value);
      },
    };
  };

  let inFlight = 0;
  let maxInFlight = 0;
  const fetchedUrls: Array<{ url: string; cache?: string }> = [];

  class FakeRequest {
    url: string;
    cache?: string;
    headers?: Record<string, string>;
    constructor(url: string, init?: { cache?: string; headers?: Record<string, string> }) {
      this.url = url;
      this.cache = init?.cache;
      this.headers = init?.headers;
    }
  }

  const listeners = new Map<string, (event: { waitUntil: (p: Promise<unknown>) => void }) => void>();
  const sandbox = {
    self: {
      location: { origin: "https://notes.example.com" },
      addEventListener: (type: string, fn: (event: { waitUntil: (p: Promise<unknown>) => void }) => void) => {
        listeners.set(type, fn);
      },
      skipWaiting: async () => undefined,
      clients: { claim: async () => undefined, matchAll: async () => [] },
    },
    caches: {
      keys: async () => [...store.keys()],
      open: async (name: string) => openCache(name),
      delete: async (name: string) => store.delete(name),
    },
    Request: FakeRequest,
    Response,
    URL,
    fetch: async (req: FakeRequest) => {
      fetchedUrls.push({ url: req.url, cache: req.cache });
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 8));
      inFlight -= 1;
      if (req.url === "/") {
        return makeResponse("<html></html>", { "content-type": "text/html; charset=utf-8" });
      }
      return makeResponse(`body:${req.url}`);
    },
  };

  vm.runInNewContext(swCode, sandbox);
  const onInstall = listeners.get("install");
  assert.ok(onInstall, "install listener must be registered");

  let installPromise: Promise<unknown> | undefined;
  onInstall({ waitUntil: (p) => { installPromise = p; } });
  await installPromise;

  const newCache = store.get("heinote-shell-newbuild");
  assert.ok(newCache, "new shell cache must be created");
  assert.equal(newCache.get("/assets/unchanged-1.js")?.body, "old-js-1", "unchanged asset 1 must be copied from old cache");
  assert.equal(newCache.get("/assets/unchanged-2.js")?.body, "old-js-2", "unchanged asset 2 must be copied from old cache");
  assert.ok(newCache.has("/assets/fresh-13.js"), "new asset must be fetched and cached");
  assert.ok(newCache.has("/brand/heinote-icon-64.png"), "brand asset must be fetched and cached");

  // Must NOT re-fetch unchanged hashed assets over the network.
  assert.ok(!fetchedUrls.some((f) => f.url === "/assets/unchanged-1.js" || f.url === "/assets/unchanged-2.js"),
    "unchanged hashed assets must not trigger network fetches");
  // Must NOT force cache: "reload" on immutable /assets/* chunks.
  assert.ok(fetchedUrls.filter((f) => f.url.startsWith("/assets/")).every((f) => f.cache !== "reload"),
    "immutable /assets/* chunks must not bypass HTTP cache with cache: reload");
  // Concurrency must stay strictly bounded (<= 4).
  assert.ok(maxInFlight <= 4, `expected bounded precache concurrency <= 4, saw ${maxInFlight}`);
});

test("UC-72: 构建产物 sw.js 预缓存不再包含大量碎小图标 chunk", (t) => {
  const distSw = resolve(process.cwd(), "dist/sw.js");
  if (!existsSync(distSw)) {
    t.skip("dist/sw.js not built yet");
    return;
  }
  const swText = readFileSync(distSw, "utf8");
  const match = /const RAW_PRECACHE = (\[.*?\]);/.exec(swText);
  assert.ok(match, "dist/sw.js must embed RAW_PRECACHE");
  const urls = JSON.parse(match[1]!) as string[];
  const assetUrls = urls.filter((u) => u.startsWith("/assets/"));
  const tinyCount = assetUrls.filter((u) => {
    const fp = resolve(process.cwd(), "dist", u.replace(/^\//, ""));
    return existsSync(fp) && statSync(fp).size < 2048;
  }).length;
  assert.ok(tinyCount <= 8, `expected <= 8 tiny (<2KB) precache chunks after Lucide bundling, got ${tinyCount}`);
});
