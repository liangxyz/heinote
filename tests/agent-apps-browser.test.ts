import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

/* UC-15: an agent builds an app over the same HTTP boundary members use;
   the browser runs it sandboxed, in its own page and embedded in a
   document, and it reaches a bound database only through the bridge. */
let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "Agent-apps-browser-password-2026!";
const evidence = resolve(".evidence/agent-apps");

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-agent-apps-browser-"));
  server = await startServer({ dataDir: directory, host: "127.0.0.1", port: 0 });
});
test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-agent-apps-browser-/);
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
  await expect(page.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();
}

async function createToken(page: Page, name: string, access: "read" | "write") {
  await page.getByRole("tab", { name: "Agent 令牌", exact: true }).click();
  await page.getByRole("button", { name: "新建令牌", exact: true }).click();
  await page.locator('input[name="tokenName"]').fill(name);
  await page.getByRole("radio", { name: access === "write" ? "读写" : "只读", exact: true }).click();
  await page.getByRole("button", { name: "创建", exact: true }).click();
  const value = await page.getByLabel("令牌", { exact: true }).inputValue();
  await page.getByRole("button", { name: "已保存", exact: true }).click();
  return value;
}

async function agent(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`${server.url}${path}`, {
    method,
    headers: { "authorization": `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

const SCRIPTED_APP = `<!doctype html><html><body>
<h2 id="title">计数器</h2>
<div id="rows"></div>
<button id="load">读取条目</button>
<script>
  window.notes.ready().then(function(init) {
    document.getElementById("rows").textContent = "databases:" + window.notes.databases.length;
    document.getElementById("load").addEventListener("click", function() {
      window.notes.databases[0].rows.list({ limit: 10 }).then(function(result) {
        document.getElementById("rows").textContent = "rows:" + result.total;
      });
    });
  });
<\/script></body></html>`;

const PLAIN_APP = `<!doctype html><html><body><h2>静态卡片</h2><p>纯 HTML 自动运行。</p></body></html>`;

test("UC-15: agent builds an app; member enables it; it runs sandboxed and reaches bound data only through the bridge", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await register(page, "appmaker");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const token = await createToken(page, "验收 Agent", "write");
  await page.getByRole("button", { name: "关闭设置", exact: true }).click();

  // A bound database with one row, built by the agent.
  const db = await agent(token, "POST", "/api/v1/databases", {
    requestId: "b-db",
    title: "计数条目",
    database: { title_name: "名称", properties: [{ id: "note", name: "备注", type: "text" }] },
  });
  expect(db.status).toBe(201);
  const row = await agent(token, "POST", `/api/v1/databases/${db.body.id}/rows`, {
    requestId: "b-row", baseRevision: db.body.revision, title: "第一条",
  });
  expect(row.status).toBe(201);

  // The app's page, draft and binding arrive over the Agent boundary.
  const app = await agent(token, "POST", "/api/v1/pages", { kind: "app", title: "计数器" });
  expect(app.status).toBe(201);
  const drafted = await agent(token, "PATCH", `/api/v1/pages/${app.body.id}`, {
    baseRevision: app.body.revision,
    app: { draft: SCRIPTED_APP, databases: [{ id: db.body.id, read: true, write: true }] },
  });
  expect(drafted.status).toBe(200);

  // Open the app page in the UI: it draws its surface, not a page of words.
  await page.goto(`${server.url}/?page=${app.body.id}`);
  await expect(page.locator(".app-surface")).toBeVisible();
  // Nothing enabled yet: the surface sits collapsed, not pretending to run.
  await expect(page.locator(".app-surface__empty")).toContainText("未配置源码");

  // Preview the draft (read-only), then enable it — through the manage
  //  sheet: the strip is the closed page's only chrome, source lives in it.
  await page.getByRole("button", { name: "管理", exact: true }).click();
  await page.getByRole("tab", { name: "源码", exact: true }).click();
  await page.getByRole("button", { name: "启用", exact: true }).click();
  await expect.poll(async () => {
    const dto = await agent(token, "GET", `/api/v1/pages/${app.body.id}`);
    return dto.body.page.app?.enabled ? "enabled" : "draft";
  }).toBe("enabled");

  // The bridge answers its calls with the bound database's rows.
  const frame = page.frameLocator("iframe.app-surface__frame");
  await expect(frame.locator("#rows")).toContainText("databases:1");
  await frame.locator("#load").click();
  await expect(frame.locator("#rows")).toContainText("rows:1");

  // The bound database reads as an object in the sheet: name, direction,
  //  fields, recent rows.
  await page.getByRole("tab", { name: "数据源", exact: true }).click();
  await expect(page.locator(".app-ds-list__item")).toContainText("计数条目");
  await expect(page.locator(".app-inspect")).toContainText("备注");
  await expect(page.locator(".app-inspect")).toContainText("第一条");
  await page.screenshot({ path: join(evidence, "app-page-sheet.png"), fullPage: false });

  // Collapsed again, the stage is the app and the strip its summary.
  await page.getByRole("button", { name: "收起", exact: true }).click();
  await expect(page.locator(".app-strip")).toContainText("数据源 1");
  await page.screenshot({ path: join(evidence, "app-page.png"), fullPage: false });

  // The sandbox has no storage or ambient identity of its own.
  const storage = await frame.locator("body").evaluate(() => {
    try { return `localStorage:${typeof localStorage}`; } catch { return "localStorage:blocked"; }
  });
  expect(storage).toMatch(/localStorage:(blocked|undefined)/);

  // A public share carries the enabled source AND its bindings: a guest
  //  sees the bound database and reads its rows through the share bridge.
  const share = await page.request.post(`${server.url}/api/shares`, { data: { pageId: app.body.id } });
  expect(share.status()).toBe(201);
  const shareUrl = (await share.json()).url as string;
  await page.goto(new URL(shareUrl, server.url).toString());
  const guestFrame = page.frameLocator("iframe.app-surface__frame");
  await expect(guestFrame.locator("#rows")).toContainText("databases:1");
  await guestFrame.locator("#load").click();
  await expect(guestFrame.locator("#rows")).toContainText("rows:1");

  // Single-app public share: the title lives in the thin header and the
  //  iframe fills the entire remaining viewport with no outer scrollbar.
  await expect(page.locator(".public-reader--app .public-reader__head-title")).toContainText("计数器");
  await expect(page.locator(".public-reader__content")).toHaveCount(0);
  const geometry = await page.evaluate(() => {
    const reader = document.querySelector(".public-reader")!;
    const head = document.querySelector(".public-reader__head")!.getBoundingClientRect();
    const frame = document.querySelector("iframe.app-surface__frame")!.getBoundingClientRect();
    return {
      readerScrollHeight: reader.scrollHeight,
      readerClientHeight: reader.clientHeight,
      readerScrollWidth: reader.scrollWidth,
      readerClientWidth: reader.clientWidth,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      headBottom: head.bottom,
      frame,
    };
  });
  expect(geometry.readerScrollHeight).toBeLessThanOrEqual(geometry.readerClientHeight);
  expect(geometry.readerScrollWidth).toBeLessThanOrEqual(geometry.readerClientWidth);
  expect(Math.abs(geometry.frame.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(geometry.frame.width - geometry.viewportWidth)).toBeLessThanOrEqual(1);
  expect(Math.abs(geometry.frame.top - geometry.headBottom)).toBeLessThanOrEqual(1);
  expect(Math.abs(geometry.frame.bottom - geometry.viewportHeight)).toBeLessThanOrEqual(1);

  // The public reader follows the desk theme — chrome matches the app's
  //  resolved iframe theme under prefers-color-scheme: dark.
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.screenshot({ path: join(evidence, "app-shared.png"), fullPage: false });

  expect(errors).toEqual([]);
});

test("UC-15: apps embedded in a page are their surfaces; plain and scripted both run on sight", async ({ page }) => {
  await register(page, "embedder");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const token = await createToken(page, "嵌入 Agent", "write");
  await page.getByRole("button", { name: "关闭设置", exact: true }).click();

  // A plain-HTML app, enabled by the agent.
  const plain = await agent(token, "POST", "/api/v1/pages", { kind: "app", title: "静态卡片" });
  const drafted = await agent(token, "PATCH", `/api/v1/pages/${plain.body.id}`, {
    baseRevision: plain.body.revision, app: { draft: PLAIN_APP },
  });
  const enabled = await agent(token, "POST", `/api/v1/pages/${plain.body.id}/enable`, {
    requestId: "b-enable", baseRevision: drafted.body.revision,
  });
  expect(enabled.status).toBe(200);

  // A scripted app beside it.
  const scripted = await agent(token, "POST", "/api/v1/pages", { kind: "app", title: "脚本应用" });
  const drafted2 = await agent(token, "PATCH", `/api/v1/pages/${scripted.body.id}`, {
    baseRevision: scripted.body.revision, app: { draft: SCRIPTED_APP },
  });
  await agent(token, "POST", `/api/v1/pages/${scripted.body.id}/enable`, {
    requestId: "b-enable2", baseRevision: drafted2.body.revision,
  });

  // A document that embeds both as expanded links — written as the member,
  // the same request the editor would send.
  const doc = await agent(token, "POST", "/api/v1/pages", { title: "宿主文档" });
  for (const target of [plain.body.id, scripted.body.id]) {
    const blockId = `blk-${target.slice(0, 8)}`;
    const put = await page.request.post(`${server.url}/api/records/batch`, {
      data: {
        writes: [{
          scope: "personal", collection: "blocks", id: `${doc.body.id.length}_${doc.body.id}_${blockId}`, action: "put", base: null,
          value: {
            id: blockId, kind: "text", page: doc.body.id, order: 2048 + Math.floor(Math.random() * 1000),
            content: [{ embed: { mention: { kind: "page", page_id: target, expanded: true } } }],
          },
        }],
      },
    });
    expect(put.status()).toBe(200);
  }

  await page.goto(`${server.url}/?page=${doc.body.id}`);
  const frames = page.locator("iframe.app-surface__frame");
  // Both enabled apps run on sight — the scripted one too.
  await expect(frames).toHaveCount(2);
  await expect(page.frameLocator('iframe[title="静态卡片"]').locator("h2")).toHaveText("静态卡片");
  await expect(page.frameLocator('iframe[title="脚本应用"]').locator("#title")).toHaveText("计数器");

  await page.screenshot({ path: join(evidence, "app-embedded.png"), fullPage: false });
});

test("UC-15: tall public app and multi-page app share stay single-scroll on desktop and mobile", async ({ page, browser }) => {
  const tokenRes = await page.request.post(`${server.url}/api/tokens`, {
    data: { name: "布局验收 Agent", access: "write" },
  });
  // Register a fresh owner if no session exists in this test context.
  if (tokenRes.status() === 401) {
    await register(page, "layoutmaker");
  }
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const token = await createToken(page, "布局 Agent", "write");
  await page.getByRole("button", { name: "关闭设置", exact: true }).click();

  const TALL_APP = `<!doctype html><html><head><style>
    body { margin: 0; padding: 24px; font-family: system-ui, sans-serif; }
    .card { height: 2200px; border-radius: 12px; padding: 20px; border: 1px solid rgba(128,128,128,0.25); }
  </style></head><body><div class="card"><h2 id="tall-title">长页面应用</h2><p>用于验证单滚动条布局。</p></div></body></html>`;

  const parentDoc = await agent(token, "POST", "/api/v1/pages", { title: "文档合集", markdown: "说明文档。" });
  expect(parentDoc.status).toBe(201);
  const tallApp = await agent(token, "POST", "/api/v1/pages", { kind: "app", title: "HTML 能力展示", parentId: parentDoc.body.id });
  expect(tallApp.status).toBe(201);
  const drafted = await agent(token, "PATCH", `/api/v1/pages/${tallApp.body.id}`, {
    baseRevision: tallApp.body.revision,
    app: { draft: TALL_APP },
  });
  expect(drafted.status).toBe(200);
  const enabled = await agent(token, "POST", `/api/v1/pages/${tallApp.body.id}/enable`, {
    requestId: "b-tall-enable",
    baseRevision: drafted.body.revision,
  });
  expect(enabled.status).toBe(200);

  // 1. Standalone single-app share (desktop dark + mobile).
  const singleShare = await page.request.post(`${server.url}/api/shares`, { data: { pageId: tallApp.body.id } });
  expect(singleShare.status()).toBe(201);
  const singleUrl = new URL((await singleShare.json()).url as string, server.url).toString();

  const guest = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
  const reader = await guest.newPage();
  await reader.goto(singleUrl);
  await expect(reader.frameLocator("iframe.app-surface__frame").locator("#tall-title")).toHaveText("长页面应用");

  const desktopSingle = await reader.evaluate(() => {
    const outer = document.querySelector(".public-reader")!;
    const head = document.querySelector(".public-reader__head")!.getBoundingClientRect();
    const frame = document.querySelector("iframe.app-surface__frame")!.getBoundingClientRect();
    return {
      outerOverflowY: outer.scrollHeight - outer.clientHeight,
      outerOverflowX: outer.scrollWidth - outer.clientWidth,
      frameLeft: frame.left,
      frameRightGap: window.innerWidth - frame.right,
      frameTopGap: frame.top - head.bottom,
      frameBottomGap: window.innerHeight - frame.bottom,
    };
  });
  expect(desktopSingle.outerOverflowY).toBeLessThanOrEqual(0);
  expect(desktopSingle.outerOverflowX).toBeLessThanOrEqual(0);
  expect(Math.abs(desktopSingle.frameLeft)).toBeLessThanOrEqual(1);
  expect(Math.abs(desktopSingle.frameRightGap)).toBeLessThanOrEqual(1);
  expect(Math.abs(desktopSingle.frameTopGap)).toBeLessThanOrEqual(1);
  expect(Math.abs(desktopSingle.frameBottomGap)).toBeLessThanOrEqual(1);

  // Inner iframe itself IS scrollable (the single scrollbar at the right edge).
  const innerScrollable = await reader.frameLocator("iframe.app-surface__frame").locator("body").evaluate(
    () => document.documentElement.scrollHeight > window.innerHeight,
  );
  expect(innerScrollable).toBe(true);
  await reader.screenshot({ path: join(evidence, "app-shared-tall-dark.png"), fullPage: false });

  // 2. Multi-page share navigated to the child app (desktop with nav + mobile with pill).
  const treeShare = await page.request.post(`${server.url}/api/shares`, { data: { pageId: parentDoc.body.id } });
  expect(treeShare.status()).toBe(201);
  const treeUrl = new URL((await treeShare.json()).url as string, server.url).toString();
  await reader.goto(treeUrl);
  await reader.locator(".public-reader__nav a", { hasText: "HTML 能力展示" }).click();
  await expect(reader.locator(".public-reader--app")).toBeVisible();
  await expect(reader.frameLocator("iframe.app-surface__frame").locator("#tall-title")).toHaveText("长页面应用");

  const desktopWithNav = await reader.evaluate(() => {
    const outer = document.querySelector(".public-reader")!;
    const nav = document.querySelector(".public-reader__nav")!.getBoundingClientRect();
    const frame = document.querySelector("iframe.app-surface__frame")!.getBoundingClientRect();
    return {
      outerOverflowY: outer.scrollHeight - outer.clientHeight,
      navRight: nav.right,
      frameLeft: frame.left,
      frameRightGap: window.innerWidth - frame.right,
      frameBottomGap: window.innerHeight - frame.bottom,
    };
  });
  expect(desktopWithNav.outerOverflowY).toBeLessThanOrEqual(0);
  expect(Math.abs(desktopWithNav.frameLeft - desktopWithNav.navRight)).toBeLessThanOrEqual(1);
  expect(Math.abs(desktopWithNav.frameRightGap)).toBeLessThanOrEqual(1);
  expect(Math.abs(desktopWithNav.frameBottomGap)).toBeLessThanOrEqual(1);
  await reader.screenshot({ path: join(evidence, "app-shared-with-nav.png"), fullPage: false });

  // Mobile viewport with floating TOC pill.
  await reader.setViewportSize({ width: 390, height: 844 });
  await expect(reader.locator(".public-mobile-pill")).toBeVisible();
  const mobileWithPill = await reader.evaluate(() => {
    const outer = document.querySelector(".public-reader")!;
    const frame = document.querySelector("iframe.app-surface__frame")!.getBoundingClientRect();
    const pill = document.querySelector(".public-mobile-pill")!.getBoundingClientRect();
    return {
      outerOverflowY: outer.scrollHeight - outer.clientHeight,
      outerOverflowX: outer.scrollWidth - outer.clientWidth,
      frameWidth: frame.width,
      frameBottom: frame.bottom,
      pillTop: pill.top,
    };
  });
  expect(mobileWithPill.outerOverflowY).toBeLessThanOrEqual(0);
  expect(mobileWithPill.outerOverflowX).toBeLessThanOrEqual(0);
  expect(Math.abs(mobileWithPill.frameWidth - 390)).toBeLessThanOrEqual(1);
  expect(mobileWithPill.frameBottom).toBeLessThanOrEqual(mobileWithPill.pillTop + 1);
  await reader.screenshot({ path: join(evidence, "app-shared-mobile.png"), fullPage: false });

  await guest.close();
});

test("window.notes.onChange pushes live database updates in member workspace and public share without polling", async ({ page, browser }) => {
  const LIVE_APP = `<!doctype html><html><body>
  <div id="count">init</div>
  <div id="events">0</div>
  <script>
    let evCount = 0;
    async function refresh(db) {
      const res = await db.rows.list({ limit: 50 });
      document.getElementById("count").textContent = "rows:" + res.total + ":" + res.rows.map((r) => r.title).sort().join(",");
    }
    window.notes.ready().then(async () => {
      const db = window.notes.databases[0];
      await refresh(db);
      db.onChange(() => {
        evCount += 1;
        document.getElementById("events").textContent = String(evCount);
        refresh(db);
      });
    });
  </script></body></html>`;

  await register(page, "liveappmaker");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const token = await createToken(page, "实时同步 Agent", "write");
  await page.getByRole("button", { name: "关闭设置", exact: true }).click();

  const db = await agent(token, "POST", "/api/v1/databases", {
    requestId: "live-db-1",
    title: "实时看板库",
    database: { title_name: "名称", properties: [{ id: "note", name: "备注", type: "text" }] },
  });
  expect(db.status).toBe(201);
  const firstRow = await agent(token, "POST", `/api/v1/databases/${db.body.id}/rows`, {
    requestId: "live-row-1",
    baseRevision: db.body.revision,
    title: "条目A",
  });
  expect(firstRow.status).toBe(201);

  const app = await agent(token, "POST", "/api/v1/pages", { kind: "app", title: "实时小应用" });
  expect(app.status).toBe(201);
  const drafted = await agent(token, "PATCH", `/api/v1/pages/${app.body.id}`, {
    baseRevision: app.body.revision,
    app: { draft: LIVE_APP, databases: [{ id: db.body.id, read: true, write: false }] },
  });
  expect(drafted.status).toBe(200);
  const enabled = await agent(token, "POST", `/api/v1/pages/${app.body.id}/enable`, {
    requestId: "live-enable-1",
    baseRevision: drafted.body.revision,
  });
  expect(enabled.status).toBe(200);

  // 1. Member workspace: open app and verify external Agent write pushes via WS -> onChange.
  await page.goto(`${server.url}/?page=${app.body.id}`);
  const memberFrame = page.frameLocator("iframe.app-surface__frame");
  await expect(memberFrame.locator("#count")).toHaveText("rows:1:条目A");

  const secondRow = await agent(token, "POST", `/api/v1/databases/${db.body.id}/rows`, {
    requestId: "live-row-2",
    baseRevision: db.body.revision,
    title: "条目B",
  });
  expect(secondRow.status).toBe(201);
  await expect(memberFrame.locator("#count")).toHaveText("rows:2:条目A,条目B", { timeout: 10000 });
  await expect(memberFrame.locator("#events")).not.toHaveText("0");

  // 2. Public share: guest opens share URL (no login) and receives external write via SSE -> onChange.
  const share = await page.request.post(`${server.url}/api/shares`, { data: { pageId: app.body.id } });
  expect(share.status()).toBe(201);
  const shareUrl = new URL((await share.json()).url as string, server.url).toString();
  const guest = await browser.newContext();
  const guestPage = await guest.newPage();
  await guestPage.goto(shareUrl);
  const guestFrame = guestPage.frameLocator("iframe.app-surface__frame");
  await expect(guestFrame.locator("#count")).toHaveText("rows:2:条目A,条目B");

  const thirdRow = await agent(token, "POST", `/api/v1/databases/${db.body.id}/rows`, {
    requestId: "live-row-3",
    baseRevision: db.body.revision,
    title: "条目C",
  });
  expect(thirdRow.status).toBe(201);
  await expect(guestFrame.locator("#count")).toHaveText("rows:3:条目A,条目B,条目C", { timeout: 10000 });
  await expect(guestFrame.locator("#events")).not.toHaveText("0");
  // Member view also receives the third row live without reload.
  await expect(memberFrame.locator("#count")).toHaveText("rows:3:条目A,条目B,条目C", { timeout: 10000 });

  await guest.close();
});

test("window.notes.fetch proxies external HTTP requests with server secrets and sync jobs push live onChange updates", async ({ page, browser }) => {
  const { createServer } = await import("node:http");
  let upstreamCount = 1;
  const upstream = createServer((req, res) => {
    if (req.url?.startsWith("/v1/ping")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, secretSeen: req.headers["x-svc-token"] === "top-secret", method: req.method }));
      return;
    }
    if (req.url?.startsWith("/v1/feed")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        items: Array.from({ length: upstreamCount }, (_, idx) => ({ id: `k-${idx + 1}`, name: `外部项${idx + 1}` })),
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
  const addr = upstream.address();
  const upstreamUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

  const MICROSERVICE_APP = `<!doctype html><html><body>
  <div id="fetch-out">pending</div>
  <div id="sync-out">init</div>
  <button id="call-btn">调用外部接口</button>
  <script>
    async function loadRows(db) {
      const res = await db.rows.list({ limit: 50 });
      document.getElementById("sync-out").textContent = "synced:" + res.total + ":" + res.rows.map((r) => r.title).sort().join(",");
    }
    window.notes.ready().then(async () => {
      const db = window.notes.databases[0];
      await loadRows(db);
      db.onChange(() => loadRows(db));
      document.getElementById("call-btn").addEventListener("click", async () => {
        const r = await window.notes.fetch("svc", { path: "ping", method: "GET" });
        document.getElementById("fetch-out").textContent = "ok:" + r.json.ok + ":secret:" + r.json.secretSeen;
      });
    });
  </script></body></html>`;

  try {
    // Enable private-net outbound for loopback upstream test via site admin (`appmaker` from test 1, or register if running solo).
    const adminLogin = await fetch(`${server.url}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ handle: "appmaker", password }),
    });
    let adminCookie = adminLogin.headers.get("set-cookie")?.split(";")[0] ?? "";
    if (!adminCookie) {
      await register(page, "microappuser");
      const enablePriv = await page.request.patch(`${server.url}/api/admin/settings`, {
        data: { webhookAllowPrivateNet: true },
      });
      expect(enablePriv.status()).toBe(200);
    } else {
      const enablePriv = await fetch(`${server.url}/api/admin/settings`, {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie: adminCookie },
        body: JSON.stringify({ webhookAllowPrivateNet: true }),
      });
      expect(enablePriv.status).toBe(200);
      await register(page, "microappuser");
    }

    await page.getByRole("button", { name: "设置", exact: true }).click();
    const token = await createToken(page, "微服务 Agent", "write");
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();

    const db = await agent(token, "POST", "/api/v1/databases", {
      requestId: "ms-db-1",
      title: "外部同步库",
      database: { title_name: "名称", properties: [{ id: "ext_id", name: "外部ID", type: "text" }] },
    });
    expect(db.status).toBe(201);

    const app = await agent(token, "POST", "/api/v1/pages", { kind: "app", title: "微服务小应用" });
    expect(app.status).toBe(201);
    const drafted = await agent(token, "PATCH", `/api/v1/pages/${app.body.id}`, {
      baseRevision: app.body.revision,
      app: { draft: MICROSERVICE_APP, databases: [{ id: db.body.id, read: true, write: false }] },
    });
    expect(drafted.status).toBe(200);
    const enabled = await agent(token, "POST", `/api/v1/pages/${app.body.id}/enable`, {
      requestId: "ms-enable-1",
      baseRevision: drafted.body.revision,
    });
    expect(enabled.status).toBe(200);

    const conn = await agent(token, "PUT", `/api/v1/pages/${app.body.id}/connections/svc`, {
      baseUrl: `${upstreamUrl}/v1/`,
      methods: ["GET"],
      headers: { "X-Svc-Token": "top-secret" },
      allowPublic: true,
      cacheSeconds: 30,
    });
    expect(conn.status).toBe(201);

    const job = await agent(token, "POST", `/api/v1/pages/${app.body.id}/sync-jobs`, {
      name: "拉取 Feed",
      connectionName: "svc",
      path: "feed",
      method: "GET",
      databaseId: db.body.id,
      intervalMinutes: 5,
      mapping: {
        itemsPath: "items",
        keyPath: "id",
        keyProp: "ext_id",
        titlePath: "name",
        fields: {},
        pruneMissing: true,
      },
    });
    expect(job.status).toBe(201);

    // 1. Member workspace: click button -> window.notes.fetch hits upstream with server secret.
    await page.goto(`${server.url}/?page=${app.body.id}`);
    const frame = page.frameLocator("iframe.app-surface__frame");
    await expect(frame.locator("#sync-out")).toHaveText("synced:0:");
    await frame.locator("#call-btn").click();
    await expect(frame.locator("#fetch-out")).toHaveText("ok:true:secret:true");

    // 2. Trigger server-side sync job -> member iframe receives onChange live without reload.
    const run1 = await agent(token, "POST", `/api/v1/pages/${app.body.id}/sync-jobs/${job.body.job.id}/run`);
    expect(run1.status).toBe(200);
    await expect(frame.locator("#sync-out")).toHaveText("synced:1:外部项1", { timeout: 10000 });

    // 3. Public share: guest calls allowPublic connection AND receives live SSE update on next sync.
    const share = await page.request.post(`${server.url}/api/shares`, { data: { pageId: app.body.id } });
    expect(share.status()).toBe(201);
    const shareUrl = new URL((await share.json()).url as string, server.url).toString();
    const guest = await browser.newContext();
    const guestPage = await guest.newPage();
    await guestPage.goto(shareUrl);
    const guestFrame = guestPage.frameLocator("iframe.app-surface__frame");
    await expect(guestFrame.locator("#sync-out")).toHaveText("synced:1:外部项1");
    await guestFrame.locator("#call-btn").click();
    await expect(guestFrame.locator("#fetch-out")).toHaveText("ok:true:secret:true");

    upstreamCount = 2;
    const run2 = await agent(token, "POST", `/api/v1/pages/${app.body.id}/sync-jobs/${job.body.job.id}/run`);
    expect(run2.status).toBe(200);
    await expect(guestFrame.locator("#sync-out")).toHaveText("synced:2:外部项1,外部项2", { timeout: 10000 });

    await guest.close();
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});
