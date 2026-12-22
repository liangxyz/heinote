import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { SQLInputValue } from "node:sqlite";
import { Store, type Actor } from "../server/store.ts";

interface ExecutedQuery {
  sql: string;
  params: SQLInputValue[];
}

interface QueryCounter {
  reset(): void;
  snapshot(): ExecutedQuery[];
  explain(sql: string, params?: SQLInputValue[]): string;
}

function attachQueryCounter(store: Store): QueryCounter {
  const db = store.db;
  const rawPrepare = db.prepare.bind(db);
  const queries: ExecutedQuery[] = [];

  // Clear cached prepared statements on store & searchIndex so subsequent calls go through our proxy.
  const storePrepared = (store as unknown as { prepared?: Map<string, unknown> }).prepared;
  if (storePrepared instanceof Map) storePrepared.clear();
  const searchPrepared = (store.searchIndex as unknown as { prepared?: Map<string, unknown> }).prepared;
  if (searchPrepared instanceof Map) searchPrepared.clear();

  const wrapStmt = (sql: string, stmt: ReturnType<typeof rawPrepare>) => {
    const rawAll = stmt.all.bind(stmt);
    const rawGet = stmt.get.bind(stmt);
    const rawRun = stmt.run.bind(stmt);
    stmt.all = ((...params: SQLInputValue[]) => {
      queries.push({ sql, params });
      return rawAll(...params);
    }) as typeof stmt.all;
    stmt.get = ((...params: SQLInputValue[]) => {
      queries.push({ sql, params });
      return rawGet(...params);
    }) as typeof stmt.get;
    stmt.run = ((...params: SQLInputValue[]) => {
      queries.push({ sql, params });
      return rawRun(...params);
    }) as typeof stmt.run;
    return stmt;
  };

  db.prepare = ((sql: string) => wrapStmt(sql, rawPrepare(sql))) as typeof db.prepare;

  return {
    reset() {
      queries.length = 0;
    },
    snapshot() {
      return queries.slice();
    },
    explain(sql: string, params: SQLInputValue[] = []) {
      const stmt = rawPrepare(`EXPLAIN QUERY PLAN ${sql}`);
      const rows = stmt.all(...params) as Array<{ detail?: string }>;
      return rows.map((r) => String(r.detail ?? "")).join("\n");
    },
  };
}

interface ScaleFixture {
  store: Store;
  actor: Actor;
  scope: string;
  hotPageId: string;
  parentPageId: string;
  samplePageIds: string[];
  qlog: QueryCounter;
}

function seedScaleFixture(t: TestContext, count: number): ScaleFixture {
  const dir = mkdtempSync(join(tmpdir(), `heinote-sql-scale-${count}-`));
  const store = new Store(dir);
  t.after(() => {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const now = new Date().toISOString();
  const userId = `u-${count}`;
  const displayName = `User ${count}`;
  store.db
    .prepare("INSERT INTO users(id,handle,display_name,password,site_role,created_at) VALUES(?,?,?,?,?,?)")
    .run(userId, `user_${count}`, displayName, "not-used", "admin", now);
  const actor: Actor = {
    user: { id: userId, handle: `user_${count}`, displayName, avatarUrl: null, siteRole: "admin", createdAt: now },
  };
  const scope = `user:${userId}`;

  const parentPageId = `parent-${count}`;
  const hotPageId = `hot-${count}`;
  const samplePageIds: string[] = [];

  store.bulkTransaction(() => {
    store.put(scope, "pages", parentPageId, {
      id: parentPageId,
      title_content: [{ text: "Parent Root" }],
      icon: "",
      kind: "document",
      created_at: now,
      updated_at: now,
      created_by: displayName,
      updated_by: displayName,
    });

    for (let i = 0; i < count; i++) {
      const pageId = i === 0 ? hotPageId : `page-${count}-${String(i).padStart(4, "0")}`;
      if (i < 5) samplePageIds.push(pageId);
      const isMemo = i % 5 === 0;
      const isTodo = i % 7 === 0;
      store.put(scope, "pages", pageId, {
        id: pageId,
        title_content: [{ text: `Scale Note ${i} needle_token` }],
        icon: "",
        kind: isMemo ? "memo" : isTodo ? "todo" : "document",
        parent_id: i % 2 === 0 ? parentPageId : null,
        completed_at: isTodo && i % 14 === 0 ? now : null,
        created_at: now,
        updated_at: now,
        created_by: displayName,
        updated_by: displayName,
      });

      const blockId = `${pageId.length}_${pageId}_b0`;
      store.put(scope, "blocks", blockId, {
        id: blockId,
        page: pageId,
        kind: "text",
        order: 1024,
        content: [{ text: `Body paragraph ${i} with unique_scale_marker and shared_fts_keyword` }],
      });
    }

    // Add `count` blocks to hotPageId so single-page block loading scales with page size too.
    for (let b = 1; b <= count; b++) {
      const bid = `${hotPageId.length}_${hotPageId}_b${String(b).padStart(4, "0")}`;
      store.put(scope, "blocks", bid, {
        id: bid,
        page: hotPageId,
        kind: "text",
        order: (b + 1) * 1024,
        content: [{ text: `Hot page block ${b} containing shared_fts_keyword` }],
      });
    }
  });

  // Sync incremental FTS5 search index so search queries run against populated tables.
  store.searchIndex.sync([scope]);

  const qlog = attachQueryCounter(store);
  return { store, actor, scope, hotPageId, parentPageId, samplePageIds, qlog };
}

test("core SQLite read paths preserve O(1) query count at 20x vs 200x scale and use indexed EXPLAIN plans", (t) => {
  const small = seedScaleFixture(t, 20);
  const large = seedScaleFixture(t, 200);

  interface Probe {
    name: string;
    maxQueries: number;
    expectRowGrowth: boolean;
    mustContainPlan?: string[];
    forbidPlan?: string[];
    run: (f: ScaleFixture) => number;
  }

  const probes: Probe[] = [
    {
      name: "blocksOf (single page via records_page expression index)",
      maxQueries: 1,
      expectRowGrowth: true,
      mustContainPlan: ["records_page"],
      forbidPlan: ["SCAN records"],
      run: (f) => f.store.blocksOf(f.scope, f.hotPageId).length,
    },
    {
      name: "pageBundle (cold load via PK + records_page index)",
      maxQueries: 4,
      expectRowGrowth: true,
      mustContainPlan: ["records_page"],
      forbidPlan: ["SCAN records"],
      run: (f) => f.store.pageBundle(f.scope, f.hotPageId).blocks.length,
    },
    {
      name: "recordsByIds (batched IN lookup via PK)",
      maxQueries: 1,
      expectRowGrowth: false,
      forbidPlan: ["SCAN records"],
      run: (f) => f.store.recordsByIds(f.scope, "pages", f.samplePageIds).length,
    },
    {
      name: "pagesState (all page metadata without scanning blocks)",
      maxQueries: 3,
      expectRowGrowth: true,
      forbidPlan: ["SCAN records"],
      run: (f) => Object.keys(f.store.pagesState(f.actor)).length,
    },
    {
      name: "searchIndex.pagesInScopes (indexed scope scan)",
      maxQueries: 1,
      expectRowGrowth: true,
      mustContainPlan: ["search_pages"],
      forbidPlan: ["SCAN search_pages"],
      run: (f) => f.store.searchIndex.pagesInScopes([f.scope]).length,
    },
    {
      name: "searchIndex.findBlockMatches (FTS5 trigram index)",
      maxQueries: 1,
      expectRowGrowth: true,
      mustContainPlan: ["search_blocks_fts"],
      forbidPlan: ["SCAN search_blocks"],
      run: (f) => f.store.searchIndex.findBlockMatches([f.scope], "shared_fts_keyword").textKeys.size,
    },
    {
      name: "collaboration.snapshot (page snapshot via bounded ops window)",
      maxQueries: 10,
      expectRowGrowth: true,
      forbidPlan: ["SCAN records", "USE TEMP B-TREE FOR ORDER BY"],
      run: (f) => f.store.collaboration.snapshot(f.actor, "personal", f.hotPageId).records.blocks.length,
    },
  ];

  for (const probe of probes) {
    small.qlog.reset();
    const smallRows = probe.run(small);
    const smallQueries = small.qlog.snapshot();

    large.qlog.reset();
    const largeRows = probe.run(large);
    const largeQueries = large.qlog.snapshot();

    assert.ok(smallRows > 0, `[${probe.name}] small fixture returned 0 rows (empty fixture cannot guard N+1)`);
    assert.ok(largeRows > 0, `[${probe.name}] large fixture returned 0 rows`);
    if (probe.expectRowGrowth) {
      assert.ok(
        largeRows > smallRows,
        `[${probe.name}] expected largeRows (${largeRows}) > smallRows (${smallRows})`,
      );
    }

    assert.equal(
      largeQueries.length,
      smallQueries.length,
      `[${probe.name}] N+1 scale regression: 20x ran ${smallQueries.length} queries, 200x ran ${largeQueries.length} queries`,
    );
    assert.ok(
      largeQueries.length >= 1 && largeQueries.length <= probe.maxQueries,
      `[${probe.name}] query count ${largeQueries.length} exceeded budget ${probe.maxQueries}`,
    );

    const combinedPlans: string[] = [];
    for (const q of largeQueries) {
      if (!/^\s*SELECT\b/i.test(q.sql)) continue;
      const plan = large.qlog.explain(q.sql, q.params);
      combinedPlans.push(`SQL: ${q.sql.trim()}\nPLAN:\n${plan}`);
      for (const bad of probe.forbidPlan ?? []) {
        assert.equal(
          plan.toUpperCase().includes(bad.toUpperCase()),
          false,
          `[${probe.name}] forbidden query plan "${bad}":\nSQL: ${q.sql}\nPLAN:\n${plan}`,
        );
      }
    }

    const allPlanText = combinedPlans.join("\n---\n");
    for (const expected of probe.mustContainPlan ?? []) {
      assert.ok(
        allPlanText.includes(expected),
        `[${probe.name}] expected query plan to reference "${expected}", got:\n${allPlanText}`,
      );
    }
  }
});

test("expression indexes for children, memos, and todos stay active in EXPLAIN QUERY PLAN", (t) => {
  const f = seedScaleFixture(t, 40);

  const checks: Array<{ label: string; sql: string; params: SQLInputValue[]; index: string }> = [
    {
      label: "children by parent_id",
      sql: "SELECT id,value FROM records WHERE scope=? AND collection='pages' AND json_extract(value,'$.parent_id')=?",
      params: [f.scope, f.parentPageId],
      index: "records_parent",
    },
    {
      label: "memos ordered by created_at",
      sql: "SELECT id,value FROM records WHERE scope=? AND collection='pages' AND json_extract(value,'$.kind')='memo' ORDER BY json_extract(value,'$.created_at') DESC LIMIT 20",
      params: [f.scope],
      index: "records_memo_kind",
    },
    {
      label: "todos filtered by completed_at",
      sql: "SELECT id,value FROM records WHERE scope=? AND collection='pages' AND json_extract(value,'$.kind')='todo' AND json_extract(value,'$.completed_at') IS NULL",
      params: [f.scope],
      index: "records_todo_completed",
    },
  ];

  for (const c of checks) {
    const plan = f.qlog.explain(c.sql, c.params);
    assert.ok(
      plan.includes(c.index),
      `[${c.label}] expected index "${c.index}", got:\n${plan}`,
    );
    assert.equal(
      plan.toUpperCase().includes("USE TEMP B-TREE FOR ORDER BY"),
      false,
      `[${c.label}] unexpected temp B-tree sort:\n${plan}`,
    );
  }
});
