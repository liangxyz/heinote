import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { startServer } from "../server/index.ts";

class TestClient {
  cookie = "";
  constructor(private readonly baseUrl: () => string) {}

  async json(path: string, opts: { method?: string; body?: unknown; token?: string } = {}) {
    const res = await fetch(this.baseUrl() + path, {
      method: opts.method ?? "GET",
      headers: {
        Origin: this.baseUrl(),
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : this.cookie ? { Cookie: this.cookie } : {}),
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      redirect: "manual",
    });
    if (!opts.token) {
      for (const entry of res.headers.getSetCookie()) {
        const first = entry.split(";", 1)[0];
        if (first.startsWith("notes_session=")) this.cookie = /max-age=0/i.test(entry) ? "" : first;
      }
    }
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null, raw: text, headers: res.headers };
  }

  async text(path: string, token: string) {
    const res = await fetch(this.baseUrl() + path, {
      headers: { Authorization: `Bearer ${token}` },
    });
    return { status: res.status, text: await res.text(), contentType: res.headers.get("content-type") ?? "" };
  }
}

async function setupServer(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), "heinote-slides-test-"));
  const handle = await startServer({ dataDir, port: 0, host: "127.0.0.1", serveStatic: false });
  const baseUrl = `http://127.0.0.1:${handle.port}`;
  const client = new TestClient(() => baseUrl);
  t.after(async () => {
    await handle.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const reg = await client.json("/api/auth/register", {
    method: "POST",
    body: { handle: "presenter", password: "password123", displayName: "Presenter" },
  });
  assert.equal(reg.status, 201);

  const tok = await client.json("/api/tokens", {
    method: "POST",
    body: { name: "slides-agent", access: "write" },
  });
  assert.equal(tok.status, 201);
  return { client, token: String(tok.body!.token) };
}

test("Agent can create multi-slide deck, inspect geometry lint, render SVG, semantically edit, and chat with slide quote", async (t) => {
  const { client, token } = await setupServer(t);

  // 1. Create a 2-slide deck atomically
  const created = await client.json("/api/v1/pages", {
    method: "POST",
    token,
    body: {
      kind: "slides",
      title: "季度技术分享",
      slides: { theme: "sand", transition: "slide", show_public_notes: true },
      deck: [
        { title: "零依赖共编引擎", layout: "cover", subtitle: "2026 Q4 架构分享", notes: "开场 1 分钟介绍背景" },
        {
          title: "性能对比",
          layout: "table",
          columns: ["指标", "旧方案", "新方案"],
          rows: [["体积", "68 KB", "7.9 KB"], ["延迟", "41 ms", "3.8 ms"]],
          notes: "重点讲延迟降低 10 倍",
        },
      ],
    },
  });
  assert.equal(created.status, 201);
  const pageId = String(created.body!.id);

  // 2. Structured GET /slides
  const deckRes = await client.json(`/api/v1/pages/${pageId}/slides`, { token });
  assert.equal(deckRes.status, 200);
  assert.equal(deckRes.body!.theme, "sand");
  assert.equal(deckRes.body!.slideCount, 2);
  const slides = deckRes.body!.slides as Array<Record<string, unknown>>;
  assert.equal(slides.length, 2);
  assert.deepEqual(slides[0].warnings, []);
  assert.equal(slides[1].notes, "重点讲延迟降低 10 倍");

  // 3. Vector SVG visual preview endpoint
  const svgRes = await client.text(`/api/v1/pages/${pageId}/slides/2/svg`, token);
  assert.equal(svgRes.status, 200);
  assert.ok(svgRes.contentType.includes("image/svg+xml"));
  assert.ok(svgRes.text.includes("<svg "));
  assert.ok(svgRes.text.includes("7.9 KB"));

  // 4. Markdown projection includes both slides & speaker notes
  const mdRes = await client.json(`/api/v1/pages/${pageId}/markdown`, { token });
  assert.equal(mdRes.status, 200);
  const md = String(mdRes.body!.markdown);
  assert.ok(md.includes("## 第 1 页"));
  assert.ok(md.includes("## 第 2 页"));
  assert.ok(md.includes("重点讲延迟降低 10 倍"));

  // 5. Semantic mutations: add slide, upsert anchored edge, trigger overlap warning, then relayout to fix
  const editRes = await client.json(`/api/v1/pages/${pageId}/slides`, {
    method: "POST",
    token,
    body: {
      requestId: "slides-req-1",
      operations: [
        { type: "add_slide", slide: { id: "sld_arch", title: "架构图解", layout: "split-left", body: "- 左图右文说明", notes: "拖图试箭头" } },
        {
          type: "upsert_element",
          slide: "sld_arch",
          element: { id: "el_box", kind: "shape", shape: "rect", text: "重点框", frame: { x: 100, y: 200, w: 400, h: 120, z: 5 } },
        },
      ],
    },
  });
  assert.equal(editRes.status, 200);
  assert.equal(editRes.body!.slideCount, 3);
  const s3 = (editRes.body!.slides as Array<Record<string, unknown>>)[2];
  assert.ok((s3.warnings as unknown[]).length >= 1, "expected overlap warning when placing shape on top of media card");

  // Fix via relayout_slide
  const fixedRes = await client.json(`/api/v1/pages/${pageId}/slides`, {
    method: "POST",
    token,
    body: {
      operations: [{ type: "relayout_slide", slide: "sld_arch", layout: "split-right" }],
    },
  });
  assert.equal(fixedRes.status, 200);
  const s3Fixed = (fixedRes.body!.slides as Array<Record<string, unknown>>)[2];
  assert.equal(s3Fixed.layout, "split-right");
  assert.deepEqual(s3Fixed.warnings, []);

  // 6. Reuse page chat room on slides page with quote anchored to slide block
  const msgRes = await client.json(`/api/v1/pages/${pageId}/messages`, {
    method: "POST",
    token,
    body: { body: "第 3 页右图左文很清晰！", quoteBlockId: "sld_arch" },
  });
  assert.equal(msgRes.status, 201);
});
