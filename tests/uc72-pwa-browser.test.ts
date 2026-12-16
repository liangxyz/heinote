import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "Uc72-pwa-password-2026";

test.use({ colorScheme: "light", deviceScaleFactor: 2 });

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-uc72-pwa-"));
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
});

test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-uc72-pwa-/);
    await rm(target, { recursive: true, force: true });
  }
});

async function register(page: Page, handle: string) {
  await page.goto(server.url);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="displayName"]').fill(handle);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  const identity = page.getByRole("button", { name: "切换空间", exact: true });
  await expect(identity).toBeVisible();
}

async function login(page: Page, handle: string) {
  await page.goto(server.url);
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();
}

async function waitForMirrorPersisted(page: Page, minPages = 1, expectedBlockText?: string) {
  await expect.poll(async () => {
    return page.evaluate(async ({ expectedPages, expectedText }) => {
      return new Promise<boolean>((resolvePromise) => {
        const req = indexedDB.open("heinote-mirror", 1);
        req.onerror = () => resolvePromise(false);
        req.onsuccess = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains("collections")) {
            db.close();
            resolvePromise(false);
            return;
          }
          const tx = db.transaction("collections", "readonly");
          const getAll = tx.objectStore("collections").getAll();
          getAll.onsuccess = () => {
            const entries = getAll.result as Array<{
              collection: string;
              kind: string;
              rows?: unknown[];
              pages?: Record<string, Array<[string, { content?: Array<{ text: string }> }]>>;
            }>;
            const pagesEntry = entries.find((e) => e.collection === "pages" && e.kind === "full");
            const blocksEntry = entries.find((e) => e.collection === "blocks" && e.kind === "blocks");
            db.close();
            const hasPages = Boolean(pagesEntry && (pagesEntry.rows?.length ?? 0) >= expectedPages);
            if (!blocksEntry) {
              resolvePromise(false);
              return;
            }
            const pageBlocks = Object.values(blocksEntry.pages ?? {});
            const hasBlocks = pageBlocks.length >= 1;
            const hasText = !expectedText || pageBlocks.some((rows) =>
              rows.some(([, val]) => (val?.content ?? []).map((run) => run.text).join("").includes(expectedText)),
            );
            resolvePromise(hasPages && hasBlocks && hasText);
          };
          getAll.onerror = () => { db.close(); resolvePromise(false); };
        };
      });
    }, { expectedPages: minPages, expectedText: expectedBlockText });
  }, { timeout: 10_000 }).toBe(true);
}

test("AC-01/AC-02/AC-04: manifest、SW 壳层缓存边界与动态 theme-color", async ({ page }) => {
  await register(page, "pwa_shell");

  // AC-01: manifest and all icons load cleanly
  const manifestRes = await page.request.get(`${server.url}/manifest.webmanifest`);
  expect(manifestRes.status()).toBe(200);
  const manifest = await manifestRes.json() as { icons: Array<{ src: string }> };
  for (const icon of manifest.icons) {
    const iconRes = await page.request.get(`${server.url}${icon.src}`);
    expect(iconRes.status()).toBe(200);
  }

  // AC-02: Service Worker registers, activates, caches "/" as HTML (not llms.txt), never caches /api/*
  const swReady = await page.evaluate(async () => {
    if (!("serviceWorker" in navigator)) return false;
    const reg = await navigator.serviceWorker.ready;
    return Boolean(reg.active);
  });
  expect(swReady).toBe(true);

  const cacheInspection = await page.evaluate(async () => {
    const names = await caches.keys();
    const shellName = names.find((n) => n.startsWith("heinote-shell-"));
    if (!shellName) return { found: false, keys: [] as string[], rootType: "", rootSnippet: "" };
    const cache = await caches.open(shellName);
    const reqs = await cache.keys();
    const keys = reqs.map((r) => new URL(r.url).pathname);
    const rootRes = await cache.match("/");
    const rootType = rootRes?.headers.get("content-type") ?? "";
    const rootSnippet = rootRes ? (await rootRes.text()).slice(0, 80) : "";
    return { found: true, keys, rootType, rootSnippet };
  });

  expect(cacheInspection.found).toBe(true);
  expect(cacheInspection.keys).toContain("/");
  expect(cacheInspection.rootType.toLowerCase()).toContain("text/html");
  expect(cacheInspection.rootSnippet.toLowerCase()).toContain("<!doctype html");
  expect(cacheInspection.keys.some((k) => k.startsWith("/api/"))).toBe(false);

  // AC-04: theme-color meta tracks light/dark preference changes
  await expect.poll(() => page.locator('meta[name="theme-color"]').getAttribute("content")).toBe("#ffffff");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("tab", { name: "偏好" }).click();
  await page.getByRole("combobox", { name: "外观" }).click();
  await page.getByRole("option", { name: "深色" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect.poll(() => page.locator('meta[name="theme-color"]').getAttribute("content")).toBe("#191919");
});

test("AC-05: 断网冷启动进入离线工作区读写并联网同步，登出后断网不泄旧账号", async ({ page, context }) => {
  await register(page, "pwa_offline");

  await page.getByRole("button", { name: "新建笔记", exact: true }).click();
  const titleInput = page.getByLabel("Page title", { exact: true });
  await titleInput.fill("离线测试笔记");
  const editable = page.locator('.block__editable[contenteditable="true"]').first();
  await editable.click();
  await page.keyboard.type("第一段本地正文");

  await expect.poll(async () => {
    const res = await page.request.get(`${server.url}/api/records/personal/pages`);
    const rows = await res.json() as Array<{ value: { title_content?: Array<{ text: string }> } }>;
    return rows.some((r) => (r.value.title_content ?? []).map((run) => run.text).join("") === "离线测试笔记");
  }).toBe(true);

  await expect.poll(async () => {
    const res = await page.request.get(`${server.url}/api/records/personal/blocks`);
    const rows = await res.json() as Array<{ value: { content?: Array<{ text: string }> } }>;
    return rows.some((r) => (r.value.content ?? []).map((run) => run.text).join("").includes("第一段本地正文"));
  }).toBe(true);

  await waitForMirrorPersisted(page, 1, "第一段本地正文");

  // Ensure SW controls the page before going offline
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise<void>((resolvePromise) => {
        navigator.serviceWorker.addEventListener("controllerchange", () => resolvePromise(), { once: true });
      });
    }
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByLabel("Page title", { exact: true })).toHaveText("离线测试笔记");

  // Verify offline snapshot has no credentials
  const snapshotKeys = await page.evaluate(() => {
    const raw = JSON.parse(localStorage.getItem("heinote:offline-session") ?? "{}") as Record<string, unknown>;
    return Object.keys(raw).sort();
  });
  expect(snapshotKeys).toEqual(["avatarUrl", "displayName", "handle", "id", "siteRole"]);

  // Cold-start while completely offline
  await context.setOffline(true);
  await page.reload({ waitUntil: "domcontentloaded" });

  await expect(page.locator(".pwa-pill--offline")).toContainText("离线模式");
  await expect(page.getByLabel("Page title", { exact: true })).toHaveText("离线测试笔记");
  await expect(page.locator(".block__editable").first()).toContainText("第一段本地正文");

  // Edit while offline
  const offlineEditable = page.locator('.block__editable[contenteditable="true"]').first();
  await offlineEditable.click();
  await page.keyboard.press("End");
  await page.keyboard.type("，离线追加");

  // Reconnect and verify sync lands on server
  await context.setOffline(false);
  await expect(page.locator(".pwa-pill--offline")).toHaveCount(0, { timeout: 10_000 });
  await expect.poll(async () => {
    const res = await page.request.get(`${server.url}/api/records/personal/blocks`);
    const rows = await res.json() as Array<{ value: { content?: Array<{ text: string }> } }>;
    return rows.some((r) => (r.value.content ?? []).map((run) => run.text).join("").includes("第一段本地正文，离线追加"));
  }, { timeout: 15_000 }).toBe(true);

  // Logout clears offline snapshot & mirror so offline reload cannot reopen old workspace
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "退出登录" }).click();
  await expect(page.getByRole("heading", { name: "登录" })).toBeVisible();

  await context.setOffline(true);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator(".account-error")).toContainText("当前处于离线状态");
  await context.setOffline(false);
});

test("AC-06/AC-07: 快捷方式、设置页安装引导与 Web Share Target 预填闪念", async ({ page }) => {
  await register(page, "pwa_p3");

  // Ensure SW controls page for share-target interception
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();

  // AC-06a: ?action=memo opens MemoStream and cleans query
  await page.goto(`${server.url}/?action=memo`);
  await expect(page.getByRole("heading", { name: "闪念" })).toBeVisible();
  await expect(page.locator(".memo-composer")).toBeVisible();
  await expect.poll(() => new URL(page.url()).searchParams.has("action")).toBe(false);
  await expect.poll(async () => {
    const res = await page.request.get(`${server.url}/api/records/personal/workspace_settings`);
    if (res.status() !== 200) return "";
    const rows = await res.json() as Array<{ id: string; value: { sidebar_view?: string } }>;
    return rows.find((r) => r.id === "preferences")?.value.sidebar_view ?? "";
  }).toBe("memos");

  // AC-06b: ?action=new creates a new page and cleans query
  const beforeCount = await page.evaluate(async () => {
    const res = await fetch("/api/records/personal/pages");
    return ((await res.json()) as unknown[]).length;
  });
  await page.goto(`${server.url}/?action=new`);
  await expect(page.getByLabel("Page title", { exact: true })).toBeVisible();
  await expect.poll(() => new URL(page.url()).searchParams.has("action")).toBe(false);
  await expect.poll(async () => {
    const res = await page.request.get(`${server.url}/api/records/personal/pages`);
    return ((await res.json()) as unknown[]).length;
  }).toBeGreaterThan(beforeCount);

  // AC-06c: In-app install guide handles beforeinstallprompt
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("tab", { name: "偏好" }).click();
  const installSection = page.locator('[data-setting="pwa-install"]');
  await expect(installSection).toBeVisible();

  await page.evaluate(() => {
    const evt = new Event("beforeinstallprompt", { cancelable: true }) as Event & {
      prompt: () => Promise<void>;
      userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
    };
    evt.prompt = async () => {};
    evt.userChoice = Promise.resolve({ outcome: "accepted" });
    window.dispatchEvent(evt);
  });

  const installBtn = installSection.getByRole("button", { name: "安装小黑笔记" });
  await expect(installBtn).toBeVisible();
  await installBtn.click();
  await expect(installSection).toContainText("已安装到你的设备。");
  await expect(installBtn).toHaveCount(0);

  await page.getByRole("button", { name: "关闭设置" }).click().catch(async () => {
    await page.keyboard.press("Escape");
  });

  // AC-07: Web Share Target POST /share-target via SW redirects and prefills MemoStream
  await page.evaluate(() => {
    const form = document.createElement("form");
    form.method = "POST";
    form.action = "/share-target";
    form.enctype = "multipart/form-data";
    for (const [name, value] of [
      ["title", "分享标题"],
      ["text", "这是一条分享内容"],
      ["url", "https://example.com/shared"],
    ]) {
      const input = document.createElement("input");
      input.type = "hidden";
      input.name = name;
      input.value = value;
      form.appendChild(input);
    }
    document.body.appendChild(form);
    form.submit();
  });

  await expect(page.locator(".memo-composer")).toBeVisible({ timeout: 10_000 });
  await expect(page.locator(".memo-composer")).toContainText("分享标题");
  await expect(page.locator(".memo-composer")).toContainText("这是一条分享内容");
  await expect(page.locator(".memo-composer")).toContainText("https://example.com/shared");

  await page.locator(".memo-composer").getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.locator(".memo-feed article").first()).toContainText("分享标题");

  // Reload to confirm the shared memo persisted to the server
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator(".memo-feed article").first()).toContainText("分享标题");
});

test("AC-08: ?protocol= 路由解析与 launchQueue targetURL 复用现有窗口且冷启动不重复创建", async ({ page }) => {
  await register(page, "pwa_protocol");

  // Create two pages via API token for deterministic target IDs.
  const created = await page.evaluate(async () => {
    const tokenRes = await fetch("/api/tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "pwa-e2e-token", access: "write" }),
    });
    const { token } = await tokenRes.json() as { token: string };
    const postPage = async (title: string) => {
      const res = await fetch("/api/v1/pages", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ title, text: `${title} body` }),
      });
      return (await res.json() as { id: string }).id;
    };
    return { pageA: await postPage("协议页面甲"), pageB: await postPage("协议页面乙") };
  });

  // 1. Cold navigation with ?protocol=web+heinote://... opens target page and strips ?protocol=
  await page.goto(`${server.url}/?protocol=${encodeURIComponent(`web+heinote://open?page=${created.pageA}`)}`);
  await expect(page.getByLabel("Page title", { exact: true })).toHaveText("协议页面甲");
  await expect.poll(() => new URL(page.url()).searchParams.has("protocol")).toBe(false);
  expect(new URL(page.url()).searchParams.get("page")).toBe(created.pageA);

  // 2. Simulate PWA launchQueue on cold start with ?action=new (must create only 1 page)
  //    and subsequent targetURL deliveries reusing the same window without reload.
  await page.addInitScript(() => {
    const initialHref = window.location.href;
    let registered: ((params: { targetURL?: string }) => void) | null = null;
    let initialDispatched = false;
    const mockLaunchQueue = {
      setConsumer(cb: (params: { targetURL?: string }) => void) {
        registered = cb;
        if (!initialDispatched) {
          initialDispatched = true;
          cb({ targetURL: initialHref });
        }
      },
    };
    Object.defineProperty(window, "launchQueue", {
      value: mockLaunchQueue,
      configurable: true,
      writable: true,
    });
    (window as unknown as { __fireLaunchURL?: (url: string) => void }).__fireLaunchURL = (url: string) => {
      registered?.({ targetURL: url });
    };
  });

  const beforeColdNew = await page.evaluate(async () => {
    const res = await fetch("/api/records/personal/pages");
    return ((await res.json()) as unknown[]).length;
  });

  await page.goto(`${server.url}/?action=new`);
  await expect(page.getByLabel("Page title", { exact: true })).toBeVisible();
  await expect.poll(() => new URL(page.url()).searchParams.has("action")).toBe(false);
  await expect.poll(async () => {
    const res = await fetch(`${server.url}/api/records/personal/pages`, {
      headers: { cookie: (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; ") },
    });
    return ((await res.json()) as unknown[]).length;
  }).toBe(beforeColdNew + 1);

  await page.evaluate(() => {
    (window as unknown as { __pwaReuseMarker?: string }).__pwaReuseMarker = "alive";
  });

  // Subsequent HTTPS link capture reuses existing window without reload.
  await page.evaluate((targetUrl) => {
    (window as unknown as { __fireLaunchURL?: (url: string) => void }).__fireLaunchURL?.(targetUrl);
  }, `${server.url}/?page=${encodeURIComponent(created.pageA)}`);
  await expect(page.getByLabel("Page title", { exact: true })).toHaveText("协议页面甲");
  expect(await page.evaluate(() => (window as unknown as { __pwaReuseMarker?: string }).__pwaReuseMarker)).toBe("alive");

  // Subsequent web+heinote:// protocol launch reuses existing window without reload.
  await page.evaluate((targetUrl) => {
    (window as unknown as { __fireLaunchURL?: (url: string) => void }).__fireLaunchURL?.(targetUrl);
  }, `${server.url}/?protocol=${encodeURIComponent(`web+heinote://open?page=${created.pageB}`)}`);
  await expect(page.getByLabel("Page title", { exact: true })).toHaveText("协议页面乙");
  expect(new URL(page.url()).searchParams.has("protocol")).toBe(false);
  expect(await page.evaluate(() => (window as unknown as { __pwaReuseMarker?: string }).__pwaReuseMarker)).toBe("alive");

  // Repeat ?action=new via launchQueue AFTER cold start creates another page without reload.
  await page.evaluate((targetUrl) => {
    (window as unknown as { __fireLaunchURL?: (url: string) => void }).__fireLaunchURL?.(targetUrl);
  }, `${server.url}/?action=new`);
  await expect.poll(async () => {
    const res = await fetch(`${server.url}/api/records/personal/pages`, {
      headers: { cookie: (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; ") },
    });
    return ((await res.json()) as unknown[]).length;
  }).toBe(beforeColdNew + 2);
  expect(await page.evaluate(() => (window as unknown as { __pwaReuseMarker?: string }).__pwaReuseMarker)).toBe("alive");
});
