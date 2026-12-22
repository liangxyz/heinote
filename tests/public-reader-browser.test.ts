import { test, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../server/index.ts";

/* ISS-14 / ISS-23 / ISS-24: the public reader uses the same rendering engine
 *  as the workspace in read-only mode — highlighting code blocks, rendering
 *  databases across all views, embedding interactive apps/databases inline,
 *  allowing local fold/unfold, and opening rows in SidePeek. */

const password = "public-reader-password-2026";

test("the public reader highlights a code block by its language", async ({ page, browser }) => {
  const directory = await mkdtemp(join(tmpdir(), "public-reader-"));
  const server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
  try {
    const r = await page.request.post(`${server.url}/api/auth/register`, {
      data: { handle: "readerowner", displayName: "readerowner", password },
    });
    expect(r.status()).toBe(201);
    const login = await page.request.post(`${server.url}/api/auth/login`, {
      data: { handle: "readerowner", password },
    });
    expect(login.status()).toBe(200);

    const created = await page.request.post(`${server.url}/api/v1/pages`, {
      data: {
        title: "代码页",
        markdown: "正文一行。\n\n```ts\nconst message: string = \"hi\";\n```\n\n```\nplain words <not-coloured>\n```",
      },
    });
    expect(created.status()).toBe(201);
    const pageId = (await created.json()).id;
    const share = await page.request.post(`${server.url}/api/shares`, { data: { pageId } });
    expect(share.status()).toBe(201);
    const token = String((await share.json()).url).replace("/s/", "");

    const guest = await browser.newContext();
    const reader = await guest.newPage();
    await reader.goto(`${server.url}/s/${token}`);

    const blocks = reader.locator(".doc .block--code pre.block__editable");
    await expect(blocks).toHaveCount(2);

    // The TypeScript block carries hljs-coloured tokens.
    const typed = blocks.first();
    await expect(typed.locator("span.hljs-keyword")).toContainText("const", { timeout: 8000 });
    await expect(typed).toContainText("const message: string = \"hi\";");

    // A block with no language stays uncoloured — readable text, no hljs tokens.
    const plain = blocks.nth(1);
    await expect(plain.locator("span[class^='hljs-']")).toHaveCount(0);
    await expect(plain).toContainText("plain words <not-coloured>");

    await reader.screenshot({ path: "test-results/public-reader-code.png" });
    await guest.close();
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

/* ISS-23: a shared database page must render as its read-only database
 *  view — columns and rows — not an empty document above a flat list of
 *  row pages. */

test("the public reader renders a shared database as its table view", async ({ page, browser }) => {
  const directory = await mkdtemp(join(tmpdir(), "public-reader-db-"));
  const server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
  try {
    const r = await page.request.post(`${server.url}/api/auth/register`, {
      data: { handle: "dbowner", displayName: "dbowner", password },
    });
    expect(r.status()).toBe(201);
    const login = await page.request.post(`${server.url}/api/auth/login`, {
      data: { handle: "dbowner", password },
    });
    expect(login.status()).toBe(200);

    const tokenRes = await page.request.post(`${server.url}/api/tokens`, {
      data: { name: "seeder", access: "write" },
    });
    expect(tokenRes.status()).toBe(201);
    const agentToken = (await tokenRes.json()).token;
    const agent = (method: string, path: string, body?: unknown) =>
      page.request.fetch(`${server.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { data: body }),
      });

    // A database with a sorted table view and real property types.
    const created = await agent("POST", "/api/v1/databases", {
      requestId: "iss23-db",
      title: "发布清单",
      database: {
        properties: [
          { id: "score", name: "评分", type: "number" },
          { id: "status", name: "状态", type: "status" },
        ],
        views: [{ id: "table", name: "全部", kind: "table", sorts: [{ property_id: "score", direction: "desc" }] }],
      },
    });
    expect(created.status()).toBe(201);
    const db = await created.json();
    const dbId = db.id as string;

    const addRow = async (requestId: string, title: string, score: string) => {
      const current = await agent("GET", `/api/v1/databases/${dbId}`);
      expect(current.status()).toBe(200);
      const revision = (await current.json()).revision;
      const response = await agent("POST", `/api/v1/databases/${dbId}/rows`, {
        requestId,
        baseRevision: revision,
        title,
        text: `${title} 的正文`,
        properties: { score, status: "In progress" },
      });
      expect(response.status()).toBe(201);
      return (await response.json()).id as string;
    };
    const low = await addRow("iss23-row-low", "低分行", "1");
    const high = await addRow("iss23-row-high", "高分行", "9");

    const share = await page.request.post(`${server.url}/api/shares`, { data: { pageId: dbId } });
    expect(share.status()).toBe(201);
    const token = String((await share.json()).url).replace("/s/", "");

    const guest = await browser.newContext();
    const reader = await guest.newPage();
    await reader.goto(`${server.url}/s/${token}`);

    const table = reader.locator(".db--page table.db__table");
    await expect(table).toBeVisible();
    await expect(table.locator("thead .db__th").first()).toContainText("Name");
    await expect(table.locator("thead .db__th")).toContainText(["评分", "状态"]);

    // Rows arrive in the view's sort order (score desc), not as a document.
    const rowTitles = table.locator("tbody tr[data-page-id] .db__row-title");
    await expect(rowTitles).toHaveText(["高分行", "低分行"]);
    await expect(table.locator(`tbody tr[data-page-id="${high}"] .db__cell--number`)).toHaveText("9");
    await expect(table.locator(`tbody tr[data-page-id="${low}"] .db__cell--number`)).toHaveText("1");
    await expect(table.locator('.db__cell-select button[role="combobox"] .tag--status')).toHaveCount(2);

    await reader.screenshot({ path: "test-results/public-reader-db.png" });

    // Row marks open in SidePeek first, with row properties & body, and can expand to full page.
    await expect(reader.locator(".public-reader__children")).toHaveCount(0);
    await table.locator(`tbody tr[data-page-id="${high}"] .db__row-mark`).click();
    const peek = reader.locator(".side-peek");
    await expect(peek).toBeVisible();
    await expect(peek.locator(".doc__title")).toHaveText("高分行");
    await expect(peek.locator(".page-props")).toBeVisible();
    await expect(peek.locator(".blocks")).toContainText("高分行 的正文");

    await peek.getByRole("button", { name: "Open as full page", exact: true }).click();
    await expect(peek).toBeHidden();
    await expect(reader.locator(".doc__title")).toHaveText("高分行");
    await expect(reader.locator(".page-props")).toBeVisible();
    await expect(reader.locator(".blocks")).toContainText("高分行 的正文");

    await reader.screenshot({ path: "test-results/public-reader-db-row.png" });
    await guest.close();
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("shared database matches edit width, scrolls wide tables, and switches across all views", async ({ page, browser }) => {
  const directory = await mkdtemp(join(tmpdir(), "public-reader-db-views-"));
  const server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
  try {
    expect((await page.request.post(`${server.url}/api/auth/register`, {
      data: { handle: "dbviewsowner", displayName: "dbviewsowner", password },
    })).status()).toBe(201);
    expect((await page.request.post(`${server.url}/api/auth/login`, {
      data: { handle: "dbviewsowner", password },
    })).status()).toBe(200);
    const tokenRes = await page.request.post(`${server.url}/api/tokens`, {
      data: { name: "seeder", access: "write" },
    });
    expect(tokenRes.status()).toBe(201);
    const agentToken = (await tokenRes.json()).token;
    const agent = (method: string, path: string, body?: unknown) =>
      page.request.fetch(`${server.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { data: body }),
      });

    const today = new Date().toISOString().slice(0, 10);
    const created = await agent("POST", "/api/v1/databases", {
      requestId: "db-views-create",
      title: "产品路线图",
      database: {
        properties: [
          { id: "status", name: "状态", type: "status" },
          { id: "score", name: "估点", type: "number" },
          { id: "due", name: "排期", type: "date" },
          { id: "owner", name: "负责人", type: "person" },
          { id: "note", name: "备注", type: "text" },
          { id: "tag", name: "类别", type: "select", options: ["核心", "体验"] },
          { id: "link", name: "文档", type: "url" },
        ],
        views: [
          { id: "v_table", name: "全部表格", kind: "table", sorts: [{ property_id: "score", direction: "desc" }], calcs: { score: "sum" }, wrap: { note: false } },
          { id: "v_board", name: "状态看板", kind: "board", group_by: "status" },
          { id: "v_list", name: "简洁列表", kind: "list" },
          { id: "v_gallery", name: "卡片画廊", kind: "gallery" },
          { id: "v_cal", name: "排期日历", kind: "calendar", date_by: "due" },
        ],
      },
    });
    expect(created.status()).toBe(201);
    const db = await created.json();
    const dbId = db.id as string;

    const addRow = async (requestId: string, title: string, properties: Record<string, string>, text: string) => {
      const current = await agent("GET", `/api/v1/databases/${dbId}`);
      const revision = (await current.json()).revision;
      const res = await agent("POST", `/api/v1/databases/${dbId}/rows`, {
        requestId, baseRevision: revision, title, text, properties,
      });
      expect(res.status()).toBe(201);
      return (await res.json()).id as string;
    };
    await addRow("r1", "统一数据库分享样式", {
      status: "In progress", score: "8", due: today, owner: "Alice",
      note: "这是一段比较长的备注文本用来验证单行截断和横向滚动是否正常", tag: "体验", link: "https://example.com/spec",
    }, "把编辑态和分享态的宽度与多视图统一。");
    await addRow("r2", "补齐跨空间权限边界", {
      status: "Done", score: "5", due: today, owner: "Bob",
      note: "已上线 v0.1.41", tag: "核心", link: "https://example.com/v0141",
    }, "跨空间移动只允许所有者操作。");

    const share = await page.request.post(`${server.url}/api/shares`, { data: { pageId: dbId } });
    expect(share.status()).toBe(201);
    const token = String((await share.json()).url).replace("/s/", "");

    const guest = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    const reader = await guest.newPage();
    await reader.goto(`${server.url}/s/${token}`);

    const dbWrap = reader.locator(".db--page");
    await expect(dbWrap.locator("table.db__table")).toBeVisible();

    // 1. Full width: not clamped to the 780px document column, no underline leak on row names.
    const metrics = await reader.evaluate(() => {
      const dbEl = document.querySelector(".db--page") as HTMLElement;
      const tableWrap = document.querySelector(".db--page .db__table-wrap") as HTMLElement;
      const table = document.querySelector(".db--page table.db__table") as HTMLElement;
      const rowTitle = document.querySelector(".db--page .db__row-title") as HTMLElement;
      return {
        dbWidth: dbEl.getBoundingClientRect().width,
        wrapClientWidth: tableWrap.clientWidth,
        tableScrollWidth: table.getBoundingClientRect().width,
        textDecoration: getComputedStyle(rowTitle).textDecorationLine,
      };
    });
    expect(metrics.dbWidth).toBeGreaterThan(950);
    expect(metrics.tableScrollWidth).toBeGreaterThan(metrics.wrapClientWidth);
    expect(metrics.textDecoration).toBe("none");

    // Summary calculation footer renders Sum = 13, and wrap: { note: false } applies .is-one-line.
    await expect(reader.locator(".db--page tfoot .db__calc-val")).toContainText("13");
    await expect(reader.locator(".db--page .db__text.is-one-line")).toHaveCount(2);
    // Clicking a read-only text cell opens the full-text floating viewer and Escape closes it.
    await reader.locator(".db--page .db__text.is-one-line .db__cell--text-preview").first().click();
    await expect(reader.locator(".pop--cell-text.is-readonly .db__cell-pop-read")).toBeVisible();
    await reader.keyboard.press("Escape");
    await expect(reader.locator(".pop--cell-text")).toHaveCount(0);
    await reader.screenshot({ path: "test-results/public-reader-db-table-wide.png" });

    // 2. View switcher tabs (click & keyboard) render Board, List, Gallery, and Calendar.
    const tablist = reader.locator(".db--page [role='tablist']");
    await expect(tablist.getByRole("tab")).toHaveCount(5);

    await tablist.getByRole("tab", { name: "状态看板" }).click();
    await expect(reader.locator(".db--page .board__card")).toHaveCount(2);
    await reader.screenshot({ path: "test-results/public-reader-db-board.png" });

    await tablist.getByRole("tab", { name: "简洁列表" }).click();
    await expect(tablist.getByRole("tab", { name: "简洁列表" })).toHaveAttribute("aria-selected", "true");
    await expect(reader.locator(".db--page .db-list__row")).toHaveCount(2);

    await tablist.getByRole("tab", { name: "卡片画廊" }).click();
    await expect(reader.locator(".db--page .db-card")).toHaveCount(2);
    await reader.screenshot({ path: "test-results/public-reader-db-gallery.png" });

    await tablist.getByRole("tab", { name: "排期日历" }).click();
    await expect(reader.locator(".db--page .db-cal__grid")).toBeVisible();
    await expect(reader.locator(".db--page .db-cal__item")).toHaveCount(2);

    // 3. Live search filters rows in read-only share mode.
    await tablist.getByRole("tab", { name: "全部表格" }).click();
    await reader.getByRole("button", { name: "Search this database", exact: true }).click();
    await reader.getByRole("textbox", { name: "Search this database", exact: true }).fill("权限");
    await expect(reader.locator(".db--page tbody tr[data-page-id]")).toHaveCount(1);
    await expect(reader.locator(".db--page tbody tr[data-page-id] .db__row-title")).toHaveText("补齐跨空间权限边界");

    await guest.close();
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

/* ISS-24: embedded interactive HTML demos & expanded blocks render inline on
 *  public share pages, support local session expand/collapse without network
 *  writes, and stay consistent with workspace read-only behavior. */

test("ISS-24: public share renders embedded interactive demo inline with local fold/unfold and zero auth or write requests", async ({ page, browser }) => {
  const directory = await mkdtemp(join(tmpdir(), "iss24-embedded-app-"));
  const server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
  try {
    expect((await page.request.post(`${server.url}/api/auth/register`, {
      data: { handle: "appdemoowner", displayName: "appdemoowner", password },
    })).status()).toBe(201);
    expect((await page.request.post(`${server.url}/api/auth/login`, {
      data: { handle: "appdemoowner", password },
    })).status()).toBe(200);

    const tokenRes = await page.request.post(`${server.url}/api/tokens`, {
      data: { name: "iss24-seeder", access: "write" },
    });
    expect(tokenRes.status()).toBe(201);
    const agentToken = (await tokenRes.json()).token;
    const agent = (method: string, path: string, body?: unknown) =>
      page.request.fetch(`${server.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { data: body }),
      });

    const DEMO_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
      body { font-family: system-ui, sans-serif; margin: 0; padding: 20px; background: #fbfbfa; color: #37352f; }
      .card { border: 1px solid #e5e5e3; border-radius: 10px; padding: 16px; background: #fff; }
      button { padding: 6px 12px; border-radius: 6px; border: 1px solid #2383e2; background: #2383e2; color: #fff; cursor: pointer; }
    </style></head><body><div class="card"><h2>交互演示：Engram 查表</h2><p id="step-val">Step 0</p><button id="next-btn" type="button">下一步</button></div>
    <script>let n=0;document.getElementById("next-btn").addEventListener("click",()=>{n+=1;document.getElementById("step-val").textContent="Step "+n;});</script></body></html>`;

    const docRes = await agent("POST", "/api/v1/pages", {
      title: "DeepSeek Engram 原理拆解",
      markdown: "下面嵌入一个可交互演示：",
    });
    expect(docRes.status()).toBe(201);
    const docId = (await docRes.json()).id as string;

    // Creating an app with parentId attaches a collapsed link block by default;
    // expand it in place so the author's persisted document embeds the app inline.
    const appRes = await agent("POST", "/api/v1/pages", {
      kind: "app",
      title: "交互演示：Engram 一次查表的全过程",
      parentId: docId,
    });
    expect(appRes.status()).toBe(201);
    const appBody = await appRes.json();
    const appId = appBody.id as string;

    const hostSnap = await (await agent("GET", `/api/v1/pages/${docId}`)).json();
    const linkBlock = Object.values(hostSnap.page.block_tree.by_id as Record<string, { id: string; content?: Array<{ mention?: { kind: string; page_id?: string } }> }>)
      .find((b) => (b.content ?? []).some((r) => r.mention?.kind === "page" && r.mention.page_id === appId));
    expect(linkBlock).toBeTruthy();
    const embedRes = await agent("POST", `/api/v1/pages/${docId}/operations`, {
      requestId: "iss24-embed-app",
      generation: hostSnap.collaboration.generation,
      baseRevision: hostSnap.collaboration.revision,
      mode: "apply",
      operations: [
        { type: "delete_block", blockId: linkBlock!.id },
        { type: "insert_block", id: "iss24_app_embed_block", text: "" },
        { type: "insert_page_link", blockId: "iss24_app_embed_block", index: "start", pageId: appId, expanded: true },
      ],
    });
    expect(embedRes.status()).toBe(200);

    const draftRes = await agent("PATCH", `/api/v1/pages/${appId}`, {
      baseRevision: appBody.revision,
      app: { draft: DEMO_HTML },
    });
    expect(draftRes.status()).toBe(200);
    const enableRes = await agent("POST", `/api/v1/pages/${appId}/enable`, {
      requestId: "iss24-enable",
      baseRevision: (await draftRes.json()).revision,
    });
    expect(enableRes.status()).toBe(200);

    const share = await page.request.post(`${server.url}/api/shares`, { data: { pageId: docId } });
    expect(share.status()).toBe(201);
    const shareToken = String((await share.json()).url).replace("/s/", "");

    const guest = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const reader = await guest.newPage();
    const forbiddenRequests: string[] = [];
    const writeRequests: string[] = [];
    const wsUrls: string[] = [];
    reader.on("websocket", (ws) => wsUrls.push(ws.url()));
    reader.on("request", (req) => {
      const pathname = new URL(req.url()).pathname;
      if (pathname.startsWith("/api/session") || pathname.startsWith("/api/records") || pathname.startsWith("/api/spaces")) {
        forbiddenRequests.push(`${req.method()} ${pathname}`);
      }
      if (req.method() !== "GET" && !pathname.startsWith(`/api/public/${shareToken}/apps/`)) {
        writeRequests.push(`${req.method()} ${pathname}`);
      }
    });

    await reader.goto(`${server.url}/s/${shareToken}`);
    await expect(reader.locator(".doc__title")).toHaveText("DeepSeek Engram 原理拆解");

    // 1. Embedded app renders inline inside PageFrame and is genuinely interactive.
    const frameBox = reader.locator(".page-frame .app-surface");
    await expect(frameBox).toBeVisible();
    const iframe = reader.frameLocator(".page-frame iframe.app-surface__frame");
    await expect(iframe.locator("#step-val")).toHaveText("Step 0");
    await iframe.locator("#next-btn").click();
    await expect(iframe.locator("#step-val")).toHaveText("Step 1");

    await reader.screenshot({ path: "test-results/iss24-public-embedded-app.png" });

    // 2. AppSurface's own 折叠/展开 works locally.
    await frameBox.getByRole("button", { name: "折叠", exact: true }).click();
    await expect(frameBox.locator(".app-surface__empty")).toContainText("已收起");
    await frameBox.getByRole("button", { name: "展开", exact: true }).click();
    await expect(reader.frameLocator(".page-frame iframe.app-surface__frame").locator("#step-val")).toHaveText("Step 0");

    // 3. PageFrame fold mark folds the block into a link line; RowMark re-expands it locally.
    await reader.locator(".page-frame__mark").first().click();
    await expect(reader.locator(".page-frame .app-surface")).toHaveCount(0);
    const foldedRow = reader.locator(".block.is-link-line");
    await expect(foldedRow).toBeVisible();
    await expect(foldedRow.locator('.mention[data-mention="page"]')).toHaveAttribute("data-label", "交互演示：Engram 一次查表的全过程");
    await reader.screenshot({ path: "test-results/iss24-public-embedded-app-folded.png" });

    await foldedRow.locator(".block__page-toggle").click();
    await expect(reader.locator(".page-frame .app-surface")).toBeVisible();
    await expect(reader.frameLocator(".page-frame iframe.app-surface__frame").locator("#step-val")).toHaveText("Step 0");

    // 4. Reload restores the author's persisted expanded: true state, with zero auth/write leaks.
    await reader.locator(".page-frame__mark").first().click();
    await expect(reader.locator(".block.is-link-line")).toBeVisible();
    await reader.reload();
    await expect(reader.locator(".page-frame .app-surface")).toBeVisible();

    expect(wsUrls).toEqual([]);
    expect(forbiddenRequests).toEqual([]);
    expect(writeRequests).toEqual([]);
    await guest.close();
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("ISS-24: public share embeds inline database with SidePeek and hides unshared sibling titles", async ({ page, browser }) => {
  const directory = await mkdtemp(join(tmpdir(), "iss24-inline-db-peek-"));
  const server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
  try {
    expect((await page.request.post(`${server.url}/api/auth/register`, {
      data: { handle: "inlinedbowner", displayName: "inlinedbowner", password },
    })).status()).toBe(201);
    expect((await page.request.post(`${server.url}/api/auth/login`, {
      data: { handle: "inlinedbowner", password },
    })).status()).toBe(200);

    const tokenRes = await page.request.post(`${server.url}/api/tokens`, {
      data: { name: "iss24-db-seeder", access: "write" },
    });
    expect(tokenRes.status()).toBe(201);
    const agentToken = (await tokenRes.json()).token;
    const agent = (method: string, path: string, body?: unknown) =>
      page.request.fetch(`${server.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { data: body }),
      });

    const privateSibling = await agent("POST", "/api/v1/pages", {
      title: "机密私有页面标题",
      markdown: "绝不公开的正文",
    });
    expect(privateSibling.status()).toBe(201);
    const secretId = (await privateSibling.json()).id as string;

    const rootDoc = await agent("POST", "/api/v1/pages", {
      title: "方案总览",
      markdown: "内嵌数据库如下：",
    });
    expect(rootDoc.status()).toBe(201);
    const rootBody = await rootDoc.json();
    const rootId = rootBody.id as string;

    const childDb = await agent("POST", "/api/v1/databases", {
      requestId: "iss24-inline-db",
      parentId: rootId,
      title: "核心任务表",
      database: {
        properties: [{ id: "stage", name: "阶段", type: "status" }],
        views: [{ id: "v1", name: "表格", kind: "table" }],
      },
    });
    expect(childDb.status()).toBe(201);
    const dbBody = await childDb.json();
    const dbId = dbBody.id as string;

    const rowRes = await agent("POST", `/api/v1/databases/${dbId}/rows`, {
      requestId: "iss24-inline-row",
      baseRevision: dbBody.revision,
      title: "子任务 A",
      text: "子任务 A 的详细说明。",
      properties: { stage: "In progress" },
    });
    expect(rowRes.status()).toBe(201);
    const rowId = (await rowRes.json()).id as string;

    // Add a link to the unshared private sibling page + expanded link to child database.
    const rootDetail = await (await agent("GET", `/api/v1/pages/${rootId}`)).json();
    const rootBlocks = Object.values(rootDetail.page.block_tree.by_id as Record<string, { id: string; order: number }>).sort((a, b) => a.order - b.order);
    const lastBlockId = rootBlocks[rootBlocks.length - 1].id;
    const opsRes = await agent("POST", `/api/v1/pages/${rootId}/operations`, {
      requestId: "iss24-ops",
      epoch: rootDetail.collaboration.epoch,
      baseSeq: rootDetail.collaboration.seq,
      baseRevision: rootDetail.revision,
      operations: [
        { type: "insert_page_link", blockId: lastBlockId, index: "end", pageId: secretId },
        { type: "insert_block", afterId: lastBlockId, text: "" },
      ],
    });
    expect(opsRes.status()).toBe(200);
    const updatedDetail = await (await agent("GET", `/api/v1/pages/${rootId}`)).json();
    const updatedBlocks = Object.values(updatedDetail.page.block_tree.by_id as Record<string, { id: string; order: number }>).sort((a, b) => a.order - b.order);
    const emptyBlockId = updatedBlocks[updatedBlocks.length - 1].id;
    const expandDbOp = await agent("POST", `/api/v1/pages/${rootId}/operations`, {
      requestId: "iss24-ops-db",
      epoch: updatedDetail.collaboration.epoch,
      baseSeq: updatedDetail.collaboration.seq,
      baseRevision: updatedDetail.revision,
      operations: [
        { type: "insert_page_link", blockId: emptyBlockId, index: "start", pageId: dbId, expanded: true },
      ],
    });
    expect(expandDbOp.status()).toBe(200);

    const share = await page.request.post(`${server.url}/api/shares`, { data: { pageId: rootId } });
    expect(share.status()).toBe(201);
    const shareToken = String((await share.json()).url).replace("/s/", "");

    const guest = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const reader = await guest.newPage();
    await reader.goto(`${server.url}/s/${shareToken}`);

    // Unshared sibling must not leak its title.
    await expect(reader.locator(`.doc .mention[data-page="${secretId}"]`)).toHaveAttribute("data-label", "未公开页面");
    await expect(reader.locator(".doc")).not.toContainText("机密私有页面标题");

    // Inline database renders inside the document and opens rows in read-only SidePeek.
    const inlineDb = reader.locator(".dbv-inline");
    await expect(inlineDb).toBeVisible();
    await inlineDb.locator(`tr[data-page-id="${rowId}"] .db__row-mark`).click();

    const peek = reader.locator(".side-peek");
    await expect(peek).toBeVisible();
    await expect(peek.locator(".doc__title")).toHaveText("子任务 A");
    await expect(peek.locator(".page-props")).toBeVisible();
    await expect(peek.locator(".blocks")).toContainText("子任务 A 的详细说明。");
    await expect(peek.locator(".side-peek__bar").getByRole("button", { name: "Share" })).toHaveCount(0);
    await expect(peek.locator(".side-peek__bar").getByRole("button", { name: "Copy link", exact: true })).toBeVisible();

    await reader.screenshot({ path: "test-results/iss24-public-side-peek.png" });

    // Full page switch keeps row properties visible.
    await peek.getByRole("button", { name: "Open as full page", exact: true }).click();
    await expect(peek).toBeHidden();
    await expect(reader.locator(".public-reader__surface .doc__title")).toHaveText("子任务 A");
    await expect(reader.locator(".public-reader__surface .page-props")).toBeVisible();
    await guest.close();
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("ISS-24: workspace space viewer can fold and unfold embedded blocks locally without view-only errors", async ({ browser }) => {
  const directory = await mkdtemp(join(tmpdir(), "iss24-viewer-fold-"));
  const server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
  const ownerCtx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const viewerCtx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  try {
    const ownerPage = await ownerCtx.newPage();
    const viewerPage = await viewerCtx.newPage();

    expect((await ownerPage.request.post(`${server.url}/api/auth/register`, {
      data: { handle: "spaceowner", displayName: "spaceowner", password },
    })).status()).toBe(201);
    expect((await ownerPage.request.post(`${server.url}/api/auth/login`, {
      data: { handle: "spaceowner", password },
    })).status()).toBe(200);

    expect((await viewerPage.request.post(`${server.url}/api/auth/register`, {
      data: { handle: "spaceviewer", displayName: "spaceviewer", password },
    })).status()).toBe(201);
    expect((await viewerPage.request.post(`${server.url}/api/auth/login`, {
      data: { handle: "spaceviewer", password },
    })).status()).toBe(200);

    const tokenRes = await ownerPage.request.post(`${server.url}/api/tokens`, {
      data: { name: "viewer-test-seeder", access: "write" },
    });
    expect(tokenRes.status()).toBe(201);
    const agentToken = (await tokenRes.json()).token;
    const agent = (method: string, path: string, body?: unknown) =>
      ownerPage.request.fetch(`${server.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { data: body }),
      });

    const spaceRes = await ownerPage.request.post(`${server.url}/api/spaces`, {
      data: { name: "只读演示空间" },
    });
    expect(spaceRes.status()).toBe(201);
    const spaceId = (await spaceRes.json()).spaceId as string;

    const docRes = await agent("POST", "/api/v1/pages", {
      spaceId,
      title: "只读成员测试页",
      markdown: "说明段落。",
    });
    expect(docRes.status()).toBe(201);
    const docId = (await docRes.json()).id as string;

    const appRes = await agent("POST", "/api/v1/pages", {
      spaceId,
      kind: "app",
      title: "空间内嵌小应用",
      parentId: docId,
    });
    expect(appRes.status()).toBe(201);
    const appBody = await appRes.json();
    const viewerHostSnap = await (await agent("GET", `/api/v1/pages/${docId}`)).json();
    const viewerLinkBlock = Object.values(viewerHostSnap.page.block_tree.by_id as Record<string, { id: string; content?: Array<{ mention?: { kind: string; page_id?: string } }> }>)
      .find((b) => (b.content ?? []).some((r) => r.mention?.kind === "page" && r.mention.page_id === appBody.id));
    expect(viewerLinkBlock).toBeTruthy();
    const viewerEmbedRes = await agent("POST", `/api/v1/pages/${docId}/operations`, {
      requestId: "iss24-viewer-embed",
      generation: viewerHostSnap.collaboration.generation,
      baseRevision: viewerHostSnap.collaboration.revision,
      mode: "apply",
      operations: [
        { type: "delete_block", blockId: viewerLinkBlock!.id },
        { type: "insert_block", id: "iss24_viewer_embed_block", text: "" },
        { type: "insert_page_link", blockId: "iss24_viewer_embed_block", index: "start", pageId: appBody.id, expanded: true },
      ],
    });
    expect(viewerEmbedRes.status()).toBe(200);
    const draftRes = await agent("PATCH", `/api/v1/pages/${appBody.id}`, {
      baseRevision: appBody.revision,
      app: { draft: "<!doctype html><html><body><p id='ok'>Viewer Embedded App</p></body></html>" },
    });
    expect(draftRes.status()).toBe(200);
    const enableRes = await agent("POST", `/api/v1/pages/${appBody.id}/enable`, {
      requestId: "iss24-viewer-enable",
      baseRevision: (await draftRes.json()).revision,
    });
    expect(enableRes.status()).toBe(200);

    expect((await ownerPage.request.post(`${server.url}/api/spaces/${spaceId}/invitations`, {
      data: { handle: "spaceviewer", role: "viewer" },
    })).status()).toBe(200);
    const invitations = await (await viewerPage.request.get(`${server.url}/api/invitations`)).json();
    expect(invitations.length).toBe(1);
    expect((await viewerPage.request.post(`${server.url}/api/invitations/${invitations[0].id}`, {
      data: { accept: true },
    })).status()).toBe(200);

    await viewerPage.goto(`${server.url}/?page=${docId}`);
    await expect(viewerPage.locator(".history-banner")).toContainText("You can only view this page.");
    await expect(viewerPage.locator(".page-frame .app-surface")).toBeVisible();
    await expect(viewerPage.frameLocator(".page-frame iframe.app-surface__frame").locator("#ok")).toHaveText("Viewer Embedded App");

    // Viewer can fold and re-expand locally without getting a "view only" error toast.
    await viewerPage.locator(".page-frame__mark").first().click();
    await expect(viewerPage.locator(".page-frame .app-surface")).toHaveCount(0);
    await expect(viewerPage.locator('.block.is-link-line .mention[data-mention="page"]')).toHaveAttribute("data-label", "空间内嵌小应用");
    await expect(viewerPage.locator(".toast")).toHaveCount(0);

    await viewerPage.locator(".block.is-link-line .block__page-toggle").click();
    await expect(viewerPage.locator(".page-frame .app-surface")).toBeVisible();

    // Reload keeps author's expanded: true state.
    await viewerPage.locator(".page-frame__mark").first().click();
    await expect(viewerPage.locator(".block.is-link-line")).toBeVisible();
    await viewerPage.reload();
    await expect(viewerPage.locator(".page-frame .app-surface")).toBeVisible();
  } finally {
    await ownerCtx.close();
    await viewerCtx.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
