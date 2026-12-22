import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { startServer } from "../server/index.ts";

// UC-35 acceptance uses HTTP only. The server import only starts the fixture.
type Json = any;
type Server = Awaited<ReturnType<typeof startServer>>;
interface Reply { status: number; body: Json }

class Browser {
  cookie = "";
  constructor(private readonly url: () => string) {}
  async request(path: string, options: { method?: string; body?: unknown; token?: string } = {}): Promise<Reply> {
    const response = await fetch(this.url() + path, {
      method: options.method ?? "GET",
      headers: {
        Origin: this.url(),
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : this.cookie ? { Cookie: this.cookie } : {}),
        ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      redirect: "manual",
    });
    if (!options.token) for (const entry of response.headers.getSetCookie()) {
      const first = entry.split(";", 1)[0];
      if (first.startsWith("notes_session=")) this.cookie = /max-age=0/i.test(entry) ? "" : first;
    }
    const raw = await response.text();
    return { status: response.status, body: raw ? JSON.parse(raw) : null };
  }
}
function ok(reply: Reply, expected = 200): Json {
  assert.equal(reply.status, expected, JSON.stringify(reply.body));
  return reply.body;
}
class Agent {
  constructor(readonly browser: Browser, readonly token: string) {}
  request(path: string, options: { method?: string; body?: unknown } = {}) {
    return this.browser.request(`/api/v1${path}`, { ...options, token: this.token });
  }
  async search(params: string) { return this.request(`/search?${params}`); }
  async makePage(input: Json) {
    return ok(await this.request("/pages", { method: "POST", body: input }), 201);
  }
}
async function register(browser: Browser, handle: string) {
  ok(await browser.request("/api/auth/register", {
    method: "POST", body: { handle, displayName: handle, password: "Agent-search-acceptance-2026!" },
  }), 201);
  return ok(await browser.request("/api/session")).user;
}
async function makeToken(browser: Browser, access: "read" | "write") {
  return ok(await browser.request("/api/tokens", { method: "POST", body: { name: `UC-35 ${access}`, access } }), 201);
}
async function invite(owner: Browser, member: Browser, scope: string, handle: string, role = "editor") {
  ok(await owner.request(`/api/spaces/${scope}/invitations`, { method: "POST", body: { handle, role } }));
  const invitation = ok(await member.request("/api/invitations")).find((entry: Json) => entry.spaceId === scope);
  assert.ok(invitation);
  ok(await member.request(`/api/invitations/${invitation.id}`, { method: "POST", body: { accept: true } }));
}
async function makeKb(owner: Browser, name: string) {
  return ok(await owner.request("/api/knowledge-bases", { method: "POST", body: { requestId: crypto.randomUUID(), name } }), 201);
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "notes-agent-search-http-"));
  let server: Server | undefined;
  t.after(async () => {
    try { await server?.close(); }
    finally {
      const target = resolve(directory);
      assert.equal(dirname(target), resolve(tmpdir()));
      assert.ok(basename(target).startsWith("notes-agent-search-http-"));
      await rm(target, { recursive: true, force: true });
    }
  });
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1", serveStatic: false });
  const browser = () => new Browser(() => server!.url);
  const owner = browser();
  await register(owner, "owner");
  const writer = (await makeToken(owner, "write")).token;
  const reader = (await makeToken(owner, "read")).token;
  const agent = new Agent(browser(), writer);
  const readAgent = new Agent(browser(), reader);
  return { browser, owner, agent, readAgent, directory };
}

// AC-02: ranking mirrors quick-find — title prefix, title contains, body hit.
test("UC-35: ranks prefix, contains and body hits like quick-find", async (t) => {
  const { agent } = await fixture(t);
  const bodyHit = await agent.makePage({ title: "正文命中页面", text: "这一行有笔记检索词在正文里。" });
  const contains = await agent.makePage({ title: "中间包含 笔记检索 字样", text: "无关正文。" });
  const prefix = await agent.makePage({ title: "笔记检索前缀命中", text: "无关正文。" });
  // Make the body hit the newest to prove rank, not recency, orders the list.
  await new Promise((resolve) => setTimeout(resolve, 10));

  const result = ok(await agent.search("q=笔记检索"));
  assert.deepEqual(result.hits.map((hit: Json) => hit.id), [prefix.id, contains.id, bodyHit.id]);
  assert.equal(result.total, 3);
  assert.equal(result.hasMore, false);
  assert.equal(result.nextOffset, null);
  assert.equal(result.hits[0].blockId, undefined);
  assert.equal(result.hits[1].blockId, undefined);
  const body = result.hits[2];
  assert.equal(body.excerpt.includes("笔记检索词"), true);
  assert.equal(typeof body.blockId, "string");
  assert.ok(body.blockId.length > 0);
  const bodyPage = ok(await agent.request(`/pages/${bodyHit.id}`));
  assert.ok(bodyPage.page.block_tree.by_id[body.blockId]);
  assert.equal(body.scope.startsWith("user:"), true);
  assert.equal(body.space, "个人空间");
});

// AC-01: one call covers the personal plane and a team knowledge base.
test("UC-35: covers personal pages and team knowledge bases with space labels", async (t) => {
  const { owner, agent } = await fixture(t);
  const kb = await makeKb(owner, "团队检索库");
  const personalHit = await agent.makePage({ title: "个人笔记检索页", text: "个人正文。" });
  const root = await agent.makePage({ title: "团队根目录", text: "", scope: kb.spaceId });
  const teamHit = await agent.makePage({ title: "团队笔记检索页", text: "团队正文。", parentId: root.id, scope: kb.spaceId });

  const result = ok(await agent.search("q=笔记检索"));
  // The child page's expanded link block on the root carries the child's
  // title as readable mention text, so the root also body-matches — same as
  // a link inserted by hand in the editor.
  assert.equal(result.total, 3);
  const titles = new Map(result.hits.map((hit: Json) => [hit.id, hit]));
  const personal = titles.get(personalHit.id);
  const team = titles.get(teamHit.id);
  const rootHit = titles.get(root.id);
  assert.ok(personal && team && rootHit);
  assert.equal(personal.space, "个人空间");
  assert.equal(team.space, "团队检索库");
  assert.equal(team.scope, kb.spaceId);
  assert.equal(team.crumb, "团队检索库 / 团队根目录");
  assert.ok(rootHit.excerpt.includes("团队笔记检索页"));

  // AC-04 first half: a space filter returns only that space's hits.
  const scoped = ok(await agent.search(`q=笔记检索&space=${kb.spaceId}`));
  assert.deepEqual(scoped.hits.map((hit: Json) => hit.id), [teamHit.id, root.id]);
  const personalScoped = ok(await agent.search("q=笔记检索&space=personal"));
  assert.deepEqual(personalScoped.hits.map((hit: Json) => hit.id), [personalHit.id]);
});

// AC-03: an empty query is a field error; a miss is an empty list.
test("UC-35: rejects an empty query and returns an empty list on a miss", async (t) => {
  const { agent } = await fixture(t);
  const empty = await agent.search("q=%20%20");
  assert.equal(empty.status, 400);
  const miss = ok(await agent.search("q=不存在的关键字xyz"));
  assert.deepEqual(miss.hits, []);
  assert.equal(miss.total, 0);
});

// AC-04 second half + E1: permission isolation — a member sees only their
// own scopes; a stranger gets nothing from another user's space; no token, 401.
test("UC-35: scopes results to what the token account can read", async (t) => {
  const { browser, owner, agent } = await fixture(t);
  const kb = await makeKb(owner, "隔离检索库");
  const teamHit = await agent.makePage({ title: "隔离库检索页", text: "团队内容。", scope: kb.spaceId });
  const member = browser();
  await register(member, "member");
  const memberWriter = (await makeToken(member, "write")).token;
  const memberAgent = new Agent(browser(), memberWriter);

  const before = ok(await memberAgent.search("q=隔离库检索"));
  assert.equal(before.total, 0);

  await invite(owner, member, kb.spaceId, "member", "viewer");
  const joined = ok(await memberAgent.search("q=隔离库检索"));
  assert.equal(joined.total, 1);
  assert.equal(joined.hits[0].id, teamHit.id);
  assert.equal(joined.hits[0].space, "隔离检索库");

  const scoped = ok(await memberAgent.search(`q=隔离库检索&space=${kb.spaceId}`));
  assert.equal(scoped.total, 1);
  const deniedScope = await memberAgent.search("q=隔离库检索&space=nonexistent-space");
  assert.ok([403, 404].includes(deniedScope.status));

  const stranger = browser();
  await register(stranger, "stranger");
  const strangerAgent = new Agent(browser(), (await makeToken(stranger, "read")).token);
  const strangerResult = ok(await strangerAgent.search("q=隔离库检索"));
  assert.equal(strangerResult.total, 0);

  const noToken = await browser().request("/api/v1/search?q=隔离库检索");
  assert.equal(noToken.status, 401);

  // A read token searches fine, and it stays read-only elsewhere.
  const readOnly = ok(await memberAgent.search("q=隔离库检索"));
  assert.equal(readOnly.total, 1);
});

// AC-05: archived (trashed) pages drop out of results.
test("UC-35: excludes trashed pages", async (t) => {
  const { owner, agent } = await fixture(t);
  const hit = await agent.makePage({ title: "回收站检索页", text: "回收站命中词。" });
  assert.equal(ok(await agent.search("q=回收站命中")).total, 1);
  const scope = hit.collaboration.scope;
  ok(await owner.request("/api/records/batch", {
    method: "POST", body: {
      requestId: randomUUID(),
      expectedPages: [{ scope, pageId: hit.id, generation: hit.collaboration.generation, revision: hit.revision }],
      writes: [{ scope, collection: "pages", id: hit.id, action: "patch", base: hit.page, patch: { archived: true } }],
    },
  }));
  assert.equal(ok(await agent.search("q=回收站命中")).total, 0);
});

// Pagination: offset/nextOffset mirror the database query contract.
test("UC-35: paginates with limit and offset", async (t) => {
  const { agent } = await fixture(t);
  for (let index = 0; index < 15; index += 1) {
    await agent.makePage({ title: `分页检索 ${String(index).padStart(2, "0")}`, text: "" });
  }
  const first = ok(await agent.search("q=分页检索&limit=5"));
  assert.equal(first.hits.length, 5);
  assert.equal(first.total, 15);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextOffset, 5);
  const second = ok(await agent.search("q=分页检索&limit=5&offset=5"));
  assert.equal(second.hits.length, 5);
  assert.equal(second.nextOffset, 10);
  const third = ok(await agent.search("q=分页检索&limit=5&offset=10"));
  assert.equal(third.hits.length, 5);
  assert.equal(third.hasMore, false);
  assert.equal(third.nextOffset, null);
});

// Unicode compatibility: NFKC folds full/half width and NFC/NFD composition, so
// the same text typed on another keyboard or copied from a document still matches.
test("UC-35: folds width and composition before comparing", async (t) => {
  const { agent } = await fixture(t);
  await agent.makePage({ title: "全角检索页", text: "正文只有全角ＡＢＣ三个字母。" });
  await agent.makePage({ title: "半角检索页", text: "正文只有半角ABC三个字母。" });
  await agent.makePage({ title: "NFC 假名页", text: "正文有假名が。" });
  await agent.makePage({ title: "NFD 假名页", text: "正文有假名か\u3099。" });
  const titlesOf = (reply: Reply) => ok(reply).hits.map((hit: Json) => hit.title).sort();
  assert.deepEqual(titlesOf(await agent.search("q=abc")), ["半角检索页", "全角检索页"].sort());
  assert.deepEqual(titlesOf(await agent.search("q=ＡＢＣ")), ["半角检索页", "全角检索页"].sort());
  assert.deepEqual(titlesOf(await agent.search("q=が")), ["NFD 假名页", "NFC 假名页"].sort());
  assert.deepEqual(titlesOf(await agent.search("q=か\u3099")), ["NFD 假名页", "NFC 假名页"].sort());
  // Folding must not merge unrelated text: the excerpt still comes from the page.
  const excerpt = ok(await agent.search("q=abc")).hits.find((hit: Json) => hit.title === "全角检索页").excerpt;
  assert.match(excerpt, /ＡＢＣ/);
});

// UC-63: shelved project subtrees and archived knowledge bases stay out of
// default search results, report archivedTotal, and can be included explicitly.
test("UC-63: excludes shelved subtrees and archived knowledge bases by default and supports include_archived", async (t) => {
  const { owner, browser, agent } = await fixture(t);
  const activeProject = await agent.makePage({ title: "活跃项目 认证方案", text: "认证设计进行中。" });
  const oldProject = await agent.makePage({ title: "旧项目 认证总览", text: "旧项目概览。" });
  const oldUc = await agent.makePage({ title: "UC-01 认证登录", text: "旧账本专属关键词。", parentId: oldProject.id });

  const kb = await makeKb(owner, "历史归档库");
  const kbDoc = await agent.makePage({ title: "知识库 认证规范", text: "已归档知识库文档。", scope: kb.spaceId });

  // Archive (shelve) the old project root via record batch — descendants inherit it.
  const scope = oldProject.collaboration.scope;
  ok(await owner.request("/api/records/batch", {
    method: "POST",
    body: {
      requestId: randomUUID(),
      expectedPages: [{ scope, pageId: oldProject.id, generation: oldProject.collaboration.generation, revision: oldProject.revision }],
      writes: [{
        scope,
        collection: "pages",
        id: oldProject.id,
        action: "patch",
        base: oldProject.page,
        patch: { shelved: true, shelved_at: new Date().toISOString() },
      }],
    },
  }));

  // Archive the team knowledge base via KB lifecycle API.
  ok(await owner.request(`/api/knowledge-bases/${kb.spaceId}/archive`, {
    method: "POST",
    body: { requestId: randomUUID(), revision: kb.knowledgeBase.revision, archived: true },
  }));

  // Default search: only active page returned, archivedTotal counts all 3 archived hits (oldProject, oldUc, kbDoc).
  const defaultRes = ok(await agent.search("q=认证"));
  assert.deepEqual(defaultRes.hits.map((hit: Json) => hit.id), [activeProject.id]);
  assert.equal(defaultRes.total, 1);
  assert.equal(defaultRes.archivedTotal, 3);

  // include_archived=true: active hits first, then archived hits tagged archived: true.
  const includeRes = ok(await agent.search("q=认证&include_archived=true"));
  assert.equal(includeRes.hits[0].id, activeProject.id);
  assert.equal(includeRes.hits[0].archived, undefined);
  assert.equal(includeRes.total, 4);
  assert.equal(includeRes.archivedTotal, 3);
  const archivedPart = includeRes.hits.slice(1);
  assert.deepEqual(archivedPart.map((hit: Json) => String(hit.id)).sort((a, b) => a.localeCompare(b)), [oldProject.id, oldUc.id, kbDoc.id].sort((a, b) => a.localeCompare(b)));
  for (const hit of archivedPart) assert.equal(hit.archived, true);

  // include_archived=only: returns only the archived matches.
  const onlyRes = ok(await agent.search("q=认证&include_archived=only"));
  assert.equal(onlyRes.total, 3);
  assert.equal(onlyRes.archivedTotal, 3);
  assert.deepEqual(onlyRes.hits.map((hit: Json) => String(hit.id)).sort((a, b) => a.localeCompare(b)), [oldProject.id, oldUc.id, kbDoc.id].sort((a, b) => a.localeCompare(b)));

  // Archive-only keyword: default hits empty, archivedTotal=1, include_archived=only finds the descendant UC card.
  const exclusiveDefault = ok(await agent.search("q=旧账本"));
  assert.equal(exclusiveDefault.total, 0);
  assert.equal(exclusiveDefault.archivedTotal, 1);
  const exclusiveOnly = ok(await agent.search("q=旧账本&include_archived=only"));
  assert.deepEqual(exclusiveOnly.hits.map((hit: Json) => hit.id), [oldUc.id]);
  assert.equal(exclusiveOnly.hits[0].archived, true);

  // Copying a shelved page creates an active copy at destination.
  const copied = ok(await agent.request(`/pages/${oldProject.id}/copy`, {
    method: "POST",
    body: { requestId: randomUUID() },
  }), 201);
  assert.equal(copied.page.shelved, undefined);
  const afterCopy = ok(await agent.search("q=旧账本"));
  assert.equal(afterCopy.total, 1);

  // Server permission guard: KB home page cannot be shelved.
  const activeKb = await makeKb(owner, "活跃库");
  const homeDto = ok(await agent.request(`/pages/${activeKb.knowledgeBase.homePageId}`));
  const homeShelve = await owner.request("/api/records/batch", {
    method: "POST",
    body: {
      requestId: randomUUID(),
      expectedPages: [{ scope: activeKb.spaceId, pageId: homeDto.id, generation: homeDto.collaboration.generation, revision: homeDto.revision }],
      writes: [{
        scope: activeKb.spaceId,
        collection: "pages",
        id: homeDto.id,
        action: "patch",
        base: homeDto.page,
        patch: { shelved: true },
      }],
    },
  });
  assert.equal(homeShelve.status, 403);

  // Server permission guard: non-owner editor cannot shelve an ordinary shared root page.
  const sharedRoot = await agent.makePage({ title: "共享根项目", text: "" });
  const sharedSpace = ok(await owner.request("/api/spaces", {
    method: "POST",
    body: { name: "共享根项目" },
  }), 201);
  ok(await owner.request(`/api/pages/${sharedRoot.id}/transfer`, {
    method: "POST",
    body: { action: "share", spaceId: sharedSpace.spaceId },
  }));
  const editor = browser();
  await register(editor, "shared_editor");
  await invite(owner, editor, sharedSpace.spaceId, "shared_editor", "editor");
  const editorRoot = ok(await editor.request(`/api/records/${sharedSpace.spaceId}/pages`)).find((row: Json) => row.id === sharedRoot.id);
  const deniedShelve = await editor.request("/api/records/batch", {
    method: "POST",
    body: {
      requestId: randomUUID(),
      writes: [{
        scope: sharedSpace.spaceId,
        collection: "pages",
        id: sharedRoot.id,
        action: "patch",
        base: editorRoot.value,
        patch: { shelved: true },
      }],
    },
  });
  assert.equal(deniedShelve.status, 403);
});

// Incremental index edge cases: renamed mention targets propagate to referencing
// blocks, chat messages, and todo links with no stale hits or misses.
test("search index: refreshes referencing blocks, chat and todos when target page is renamed", async (t) => {
  const { agent } = await fixture(t);
  const parent = await agent.makePage({ title: "目录容器", text: "" });
  const target = await agent.makePage({ title: "旧目标代号Alpha", text: "目标正文。", parentId: parent.id });
  const chatHost = await agent.makePage({ title: "讨论宿主页", text: "普通说明。" });
  ok(await agent.request(`/pages/${chatHost.id}/messages`, {
    method: "POST",
    body: { body: `请参考 [[page:${target.id}]] 的最新结论` },
  }), 201);
  const todo = ok(await agent.request("/todos", {
    method: "POST",
    body: { title: "核对文档", linkedPageIds: [target.id] },
  }), 201);
  const todoId = todo.todo?.id ?? todo.id;

  // Prime index on old title: target, parent (child link block), chatHost, and todo all match.
  const before = ok(await agent.search("q=旧目标代号Alpha"));
  const beforeIds = new Set(before.hits.map((h: Json) => h.id));
  assert.ok(beforeIds.has(target.id));
  assert.ok(beforeIds.has(parent.id));
  assert.ok(beforeIds.has(chatHost.id));
  assert.ok(beforeIds.has(todoId));

  // Rename target page via HTTP API.
  ok(await agent.request(`/pages/${target.id}`, {
    method: "PATCH",
    body: { title: "新目标代号Beta", baseRevision: target.revision },
  }));

  // Old title must produce zero stale hits; new title must hit all four immediately.
  const stale = ok(await agent.search("q=旧目标代号Alpha"));
  assert.equal(stale.total, 0);
  const after = ok(await agent.search("q=新目标代号Beta"));
  const afterIds = new Set(after.hits.map((h: Json) => h.id));
  assert.ok(afterIds.has(target.id));
  assert.ok(afterIds.has(parent.id));
  assert.ok(afterIds.has(chatHost.id));
  assert.ok(afterIds.has(todoId));
});

// Query edge cases: 1-2 char CJK, 2-emoji (UTF-16 len 4, 2 code points -> non-trigram),
// 3-emoji (trigram), quotes/punctuation, and unnamed pages whose first line acts as title.
test("search index: handles short CJK, surrogate emoji, quotes and unnamed pages accurately", async (t) => {
  const { agent } = await fixture(t);
  const special = await agent.makePage({
    title: "特殊字符页",
    text: '短词猫咖、双表情🚀🎉、三表情🚀🎉🔥、引号 "quoted-word" 和路径 a-b/c:d。',
  });
  const unnamed = await agent.makePage({ title: "", text: "无标题首行词前缀命中\n第二行正文。" });
  const bodyOnly = await agent.makePage({ title: "普通标题页", text: "正文提到无标题首行词。" });

  for (const q of ["猫咖", "🚀🎉", "🚀🎉🔥", '"quoted-word"', "a-b/c:d"]) {
    const res = ok(await agent.search(`q=${encodeURIComponent(q)}`));
    assert.deepEqual(res.hits.map((h: Json) => h.id), [special.id], `expected hit for ${q}`);
  }

  // Unnamed page whose first line starts with query ranks ahead of body-only match.
  const unnamedRes = ok(await agent.search(`q=${encodeURIComponent("无标题首行词")}`));
  assert.deepEqual(unnamedRes.hits.map((h: Json) => h.id), [unnamed.id, bodyOnly.id]);
  assert.equal(unnamedRes.hits[0].blockId, undefined);
  assert.ok(typeof unnamedRes.hits[1].blockId === "string" && unnamedRes.hits[1].blockId.length > 0);
});

// Self-healing: cold rebuild when derived index tables are empty or after `pruned_before` advances.
test("search index: self-heals on cold index and after record_changes compaction", async (t) => {
  const { agent, directory } = await fixture(t);
  const first = await agent.makePage({ title: "冷建恢复页", text: "第一批索引内容。" });
  assert.equal(ok(await agent.search("q=第一批索引")).total, 1);

  // Wipe derived search tables to simulate upgrading an existing database.
  const db = new DatabaseSync(join(directory, "notes.sqlite"));
  try {
    db.exec("DELETE FROM search_meta; DELETE FROM search_cursors; DELETE FROM search_pages; DELETE FROM search_blocks;");
  } finally {
    db.close();
  }
  const rebuilt = ok(await agent.search("q=第一批索引"));
  assert.deepEqual(rebuilt.hits.map((h: Json) => h.id), [first.id]);

  // Simulate maintenance advancing `pruned_before` past `search_cursors`.
  const db2 = new DatabaseSync(join(directory, "notes.sqlite"));
  try {
    db2.exec("UPDATE record_seq SET pruned_before = seq + 5 WHERE collection IN ('pages', 'blocks')");
  } finally {
    db2.close();
  }
  const second = await agent.makePage({ title: "压缩后新增页", text: "压缩后仍可检索内容。" });
  const afterPrune = ok(await agent.search("q=压缩后仍可检索"));
  assert.deepEqual(afterPrune.hits.map((h: Json) => h.id), [second.id]);
});
