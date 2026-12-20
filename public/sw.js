/* HeiNote Service Worker (UC-72).
 * Only caches the public application shell and static assets.
 * Never caches /api/*, /oauth/*, /mcp, /llms.txt, /s/*, or private attachments. */

const SHELL_PREFIX = "heinote-shell-";
const RAW_CACHE_NAME = "__HEINOTE_CACHE_NAME__";
const CACHE_NAME = RAW_CACHE_NAME.startsWith("__") ? "heinote-shell-dev" : RAW_CACHE_NAME;
const RAW_PRECACHE = ["__HEINOTE_PRECACHE_URLS__"];
const PRECACHE_URLS = RAW_PRECACHE.filter((item) => typeof item === "string" && !item.startsWith("__"));

const SHARE_DB_NAME = "heinote-share-target";
const SHARE_STORE_NAME = "pending";
const SHARE_KEY = "latest";
const MAX_SHARE_FILES = 6;
const MAX_SHARE_FILE_BYTES = 8 * 1024 * 1024;

function isForbiddenCachePath(pathname) {
  return (
    pathname.startsWith("/api/")
    || pathname.startsWith("/oauth/")
    || pathname === "/mcp"
    || pathname === "/llms.txt"
    || pathname.startsWith("/s/")
    || pathname === "/login"
    || pathname === "/sw.js"
    || pathname === "/manifest.webmanifest"
    || pathname === "/share-target"
  );
}

function isHtmlResponse(response) {
  if (!response || !response.ok) return false;
  if (response.headers.get("x-heinote-public-share") === "1") return false;
  const cacheControl = (response.headers.get("cache-control") || "").toLowerCase();
  if (cacheControl.includes("no-store")) return false;
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  return contentType.includes("text/html");
}

function openShareDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SHARE_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(SHARE_STORE_NAME)) {
        db.createObjectStore(SHARE_STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function writePendingShare(payload) {
  const db = await openShareDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(SHARE_STORE_NAME, "readwrite");
    tx.objectStore(SHARE_STORE_NAME).put(payload, SHARE_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  db.close();
}

async function clearPendingShareDb() {
  const db = await openShareDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(SHARE_STORE_NAME, "readwrite");
    tx.objectStore(SHARE_STORE_NAME).delete(SHARE_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  db.close();
}

async function handleShareTarget(request) {
  try {
    const formData = await request.formData();
    const title = String(formData.get("title") || "").slice(0, 500);
    const text = String(formData.get("text") || "").slice(0, 10000);
    const url = String(formData.get("url") || "").slice(0, 2000);
    const rawFiles = formData.getAll("files");
    const files = [];
    for (const entry of rawFiles) {
      if (files.length >= MAX_SHARE_FILES) break;
      if (typeof File !== "undefined" && entry instanceof File && entry.size > 0 && entry.size <= MAX_SHARE_FILE_BYTES) {
        if (entry.type.startsWith("image/")) {
          files.push({
            name: entry.name || "shared-image",
            type: entry.type,
            blob: entry,
          });
        }
      }
    }
    if (title.trim() || text.trim() || url.trim() || files.length > 0) {
      await writePendingShare({
        title,
        text,
        url,
        files,
        receivedAt: Date.now(),
      });
    }
  } catch {
    // Ignore malformed share payloads and still return to the workspace.
  }
  return Response.redirect("/?action=share", 303);
}

const PRECACHE_CONCURRENCY = 4;

async function findReusableAsset(oldCaches, url) {
  // Content-hashed files under /assets/ are immutable; copy unchanged chunks
  // locally from previous shell caches instead of re-fetching them on upgrade.
  if (!url.startsWith("/assets/")) return null;
  for (const oldCache of oldCaches) {
    try {
      const hit = await oldCache.match(url);
      if (hit && hit.ok) return hit;
    } catch {
      // Ignore transient cache read errors and fall back to network.
    }
  }
  return null;
}

async function runWithConcurrency(items, concurrency, worker) {
  let cursor = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const workers = Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      try {
        await worker(items[index]);
      } catch {
        // Best-effort precache: a single failed asset must not block install.
      }
    }
  });
  await Promise.all(workers);
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    const oldCacheNames = (await caches.keys())
      .filter((name) => name.startsWith(SHELL_PREFIX) && name !== CACHE_NAME);
    const oldCaches = await Promise.all(oldCacheNames.map((name) => caches.open(name)));

    try {
      // UC-52: GET / negotiates on Accept; always request text/html so we never cache /llms.txt.
      const shellResponse = await fetch(new Request("/", { headers: { Accept: "text/html" }, cache: "reload" }));
      if (isHtmlResponse(shellResponse)) {
        await cache.put("/", shellResponse);
      }
    } catch {
      // Allow install even if transient fetch fails; navigation will retry later.
    }

    await runWithConcurrency(PRECACHE_URLS, PRECACHE_CONCURRENCY, async (url) => {
      const reused = await findReusableAsset(oldCaches, url);
      if (reused) {
        await cache.put(url, reused.clone());
        return;
      }
      // Immutable hashed assets honor HTTP cache; unhashed brand assets revalidate via no-cache.
      const req = url.startsWith("/assets/")
        ? new Request(url)
        : new Request(url, { cache: "no-cache" });
      const res = await fetch(req);
      if (res.ok) {
        await cache.put(url, res);
      }
    });
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(
      names
        .filter((name) => name.startsWith(SHELL_PREFIX) && name !== CACHE_NAME)
        .map((name) => caches.delete(name)),
    );
    await self.clients.claim();
  })());
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "SKIP_WAITING") {
    void self.skipWaiting();
  } else if (data.type === "CLEAR_SHARE_CACHE") {
    void clearPendingShareDb().catch(() => undefined);
  }
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && typeof event.notification.data.url === "string")
    ? event.notification.data.url
    : "/";
  event.waitUntil((async () => {
    const resolved = new URL(targetUrl, self.location.origin).href;
    const clientList = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of clientList) {
      if (new URL(client.url).origin !== self.location.origin) continue;
      if ("focus" in client) await client.focus();
      if ("navigate" in client) {
        try {
          await client.navigate(resolved);
        } catch {
          // Focus succeeded even if browser blocks programmatic navigate.
        }
      }
      return;
    }
    if (self.clients.openWindow) {
      await self.clients.openWindow(resolved);
    }
  })());
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.method === "POST" && url.pathname === "/share-target") {
    event.respondWith(handleShareTarget(request));
    return;
  }

  if (request.method !== "GET") return;
  if (isForbiddenCachePath(url.pathname)) return;

  if (request.mode === "navigate") {
    // Only intercept top-level document navigations so cross-site embed iframes (UC-58)
    // keep their server-issued frame-ancestors CSP and partitioned cookies intact.
    if (request.destination !== "document") return;
    event.respondWith((async () => {
      try {
        const networkResponse = await fetch(request);
        if (isHtmlResponse(networkResponse)) {
          const cache = await caches.open(CACHE_NAME);
          await cache.put("/", networkResponse.clone());
        }
        return networkResponse;
      } catch {
        const cache = await caches.open(CACHE_NAME);
        const cached = await cache.match("/");
        if (cached) return cached;
        return new Response("Offline", { status: 503, statusText: "Offline" });
      }
    })());
    return;
  }

  if (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/brand/")) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(request);
      if (cached) return cached;
      const networkResponse = await fetch(request);
      if (networkResponse.ok && networkResponse.type === "basic") {
        await cache.put(request, networkResponse.clone());
      }
      return networkResponse;
    })());
  }
});
