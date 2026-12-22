import type { Express, Request } from "express";
import { z } from "zod";
import { BLOCK_ORDER_STEP, lineLink, newPage } from "../src/core/block-tree.ts";
import { inlinePlainText } from "../src/core/inline-content.ts";
import {
  descendantPageIds,
  inTrash,
  isPurging,
  normalizeMovedPageIds,
  pageAncestry,
  shelvedRoot,
} from "../src/core/page-tree.ts";
import type { Block, BlockTree, LoadedNotePage, NotePage } from "../src/core/types.ts";
import { databaseRows, newDatabaseConfig } from "../src/features/database/database-model.ts";
import { activePage, externalScope, mutation, type Reply } from "./mutation.ts";
import { asAuthor, fail, id, type Actor, type Row, type Store, type Write } from "./store.ts";
import { recordTokenEvent } from "./token-identity.ts";
import { transferPageTree } from "./tree-transfer.ts";

const SIDEBAR_ORDER_STEP = 1000;
const pageIdParam = z.string().min(1).max(256);

const moveSchema = z.object({
  requestId: z.string().min(1).max(256),
  parentId: z.string().min(1).max(256).nullable(),
  sidebarOrder: z.number().finite().optional(),
}).strict();

const convertSchema = z.object({
  requestId: z.string().min(1).max(256),
  targetKind: z.enum(["database", "document"]),
}).strict();

const fromPagesSchema = z.object({
  requestId: z.string().min(1).max(256),
  pageIds: z.array(z.string().min(1).max(256)).min(1).max(200),
  title: z.string().max(500).optional(),
  parentId: z.string().min(1).max(256).nullable().optional(),
}).strict();

const lifecycleSchema = z.object({
  requestId: z.string().min(1).max(256),
  pageIds: z.array(z.string().min(1).max(256)).min(1).max(200),
}).strict();

const archiveSchema = z.object({
  requestId: z.string().min(1).max(256),
  pageIds: z.array(z.string().min(1).max(256)).min(1).max(200),
  shelved: z.boolean().default(true),
}).strict();

function bad(message: string): never {
  fail(400, message, "bad_request");
}

function listScopePages(store: Store, scope: string): Record<string, NotePage> {
  const rows = store.all("SELECT id, value FROM records WHERE scope=? AND collection='pages'", scope);
  const pages: Record<string, NotePage> = {};
  for (const row of rows) {
    const pid = String(row.id);
    const raw = JSON.parse(String(row.value)) as Row & Partial<NotePage>;
    const titleContent = Array.isArray(raw.title_content) ? raw.title_content : undefined;
    const title = typeof raw.title === "string"
      ? raw.title
      : (titleContent ? inlinePlainText(titleContent) : "");
    pages[pid] = {
      ...(raw as NotePage),
      id: pid,
      title,
      parent_id: typeof raw.parent_id === "string" && raw.parent_id ? raw.parent_id : null,
    };
  }
  return pages;
}

function compareManualOrder(left: NotePage, right: NotePage): number {
  const aFinite = Number.isFinite(left.sidebar_order);
  const bFinite = Number.isFinite(right.sidebar_order);
  if (aFinite && bFinite && left.sidebar_order !== right.sidebar_order) {
    return (left.sidebar_order as number) - (right.sidebar_order as number);
  }
  if (aFinite !== bFinite) return aFinite ? -1 : 1;
  if (left.created_at !== right.created_at) return left.created_at.localeCompare(right.created_at);
  return left.id.localeCompare(right.id);
}

function reidentifyTree(tree: BlockTree): BlockTree {
  const oldToNew = new Map<string, string>();
  for (const block of Object.values(tree.by_id)) {
    oldToNew.set(block.id, id());
  }
  const by_id: Record<string, Block> = {};
  for (const block of Object.values(tree.by_id)) {
    const nextId = oldToNew.get(block.id)!;
    const nextParent = block.parent_id ? (oldToNew.get(block.parent_id) ?? null) : null;
    by_id[nextId] = {
      ...structuredClone(block),
      id: nextId,
      parent_id: nextParent,
    };
  }
  return { by_id };
}

function updatePersonalRoots(
  store: Store,
  personalScope: string,
  addIds: readonly string[],
  removeIds: readonly string[],
): void {
  const rootsRecord = store.record(personalScope, "workspace_settings", "roots");
  const current = Array.isArray(rootsRecord?.roots) ? (rootsRecord.roots as string[]) : [];
  const removeSet = new Set(removeIds);
  const next = current.filter((entry) => !removeSet.has(entry));
  for (const addId of addIds) {
    if (!next.includes(addId)) next.push(addId);
  }
  store.put(personalScope, "workspace_settings", "roots", { ...rootsRecord, roots: next });
}

function setPageOrderField(store: Store, scope: string, pageId: string, field: "row_order" | "sidebar_order", value: number): void {
  const record = store.record(scope, "pages", pageId);
  if (!record) fail(404, "页面不存在。", "not_found");
  store.put(scope, "pages", pageId, { ...record, [field]: value });
}

function resolveLifecycleTargets(store: Store, who: Actor, pageIds: readonly string[]) {
  const uniqueIds = [...new Set(pageIds)];
  const loaded = new Map<string, { page: LoadedNotePage; scope: string }>();
  for (const pid of uniqueIds) {
    const entry = store.page(who, pid);
    if (entry.page.kind === "memo" || entry.page.kind === "todo" || store.pageTrashState(entry.scope, pid).purging) {
      fail(404, "页面不存在。", "not_found");
    }
    store.scope(who, externalScope(entry.scope), true);
    loaded.set(pid, entry);
  }
  return { uniqueIds, loaded, allPages: store.pagesState(who) };
}

function verifyLifecycleReplay(store: Store, who: Actor, cached: Reply): void {
  for (const pid of cached.pageIds) {
    const current = store.page(who, pid);
    store.scope(who, externalScope(current.scope), true);
    if (store.pageTrashState(current.scope, pid).purging) {
      fail(404, "页面不存在。", "not_found");
    }
  }
}

function assertLifecycleWritable(
  store: Store,
  who: Actor,
  entry: { page: LoadedNotePage; scope: string },
  options: { allowKbHome: boolean; forbidSharedRootError?: string },
): void {
  const kb = store.knowledgeBases.get(entry.scope);
  if (!options.allowKbHome && kb?.homePageId === entry.page.id) {
    bad("团队知识库首页不能移入回收站或单独归档。");
  }
  if (
    !entry.scope.startsWith("user:")
    && !kb
    && entry.page.share_space_id === entry.scope
    && !store.ownsScope(who, entry.scope)
  ) {
    fail(403, options.forbidSharedRootError ?? "只有所有者可以移入、归档或恢复共享根页面。", "owner_required");
  }
}

/** Agent-facing endpoints for page lifecycle, organization & type conversion:
 *  - `POST /api/v1/pages/trash`
 *  - `POST /api/v1/pages/untrash`
 *  - `POST /api/v1/pages/archive`
 *  - `POST /api/v1/pages/:id/move`
 *  - `POST /api/v1/pages/:id/convert`
 *  - `POST /api/v1/databases/from-pages` */
export function attachAgentOrganize(
  app: Express,
  deps: { store: Store; actor: (req: Request) => Actor },
): void {
  const { store, actor } = deps;

  app.post("/api/v1/pages/trash", (req, res) => {
    const input = lifecycleSchema.parse(req.body);
    mutation(
      store,
      actor,
      req,
      res,
      input,
      (who) => resolveLifecycleTargets(store, who, input.pageIds),
      (who, { uniqueIds, loaded, allPages }) => {
        const allowedRaw: string[] = [];
        const skippedRaw: string[] = [];
        for (const pid of uniqueIds) {
          const entry = loaded.get(pid)!;
          assertLifecycleWritable(store, who, entry, { allowKbHome: false });
          if (inTrash(allPages, pid)) skippedRaw.push(pid);
          else allowedRaw.push(pid);
        }
        const eligible = normalizeMovedPageIds(allPages, allowedRaw);
        const skipped = normalizeMovedPageIds(allPages, skippedRaw).length;
        const now = new Date().toISOString();
        const author = asAuthor(who);
        const writes: Write[] = [];
        const affected = new Set<string>();
        for (const pid of eligible) {
          const entry = loaded.get(pid)!;
          const base = store.record(entry.scope, "pages", pid);
          if (!base) fail(404, "页面不存在。", "not_found");
          writes.push({
            scope: externalScope(entry.scope),
            collection: "pages",
            id: pid,
            action: "patch",
            base,
            patch: { archived: true, archived_at: now, updated_at: now, updated_by: author },
          });
          affected.add(pid);
          for (const descId of descendantPageIds(allPages, pid)) {
            if (!inTrash(allPages, descId)) affected.add(descId);
          }
        }
        if (writes.length) store.apply(who, writes);
        for (const pid of eligible) {
          recordTokenEvent(store.db, who.tokenId, {
            action: "trash",
            pageId: pid,
            pageTitle: loaded.get(pid)!.page.title ?? "",
          });
        }
        const firstScope = loaded.get(eligible[0] ?? uniqueIds[0])!.scope;
        return {
          status: 200,
          body: { ok: true, trashedIds: eligible, totalAffected: affected.size, skipped },
          scope: firstScope,
          pageIds: eligible,
        };
      },
      { verifyReplay: (who, cached) => verifyLifecycleReplay(store, who, cached) },
    );
  });

  app.post("/api/v1/pages/untrash", (req, res) => {
    const input = lifecycleSchema.parse(req.body);
    mutation(
      store,
      actor,
      req,
      res,
      input,
      (who) => resolveLifecycleTargets(store, who, input.pageIds),
      (who, { uniqueIds, loaded, allPages }) => {
        const selectedSet = new Set(uniqueIds);
        const personalScope = `user:${who.user.id}`;
        const restoredIds: string[] = [];
        const affected = new Set<string>();
        const writes: Write[] = [];
        const rootAdds: string[] = [];
        const now = new Date().toISOString();
        const author = asAuthor(who);

        for (const pid of uniqueIds) {
          const entry = loaded.get(pid)!;
          assertLifecycleWritable(store, who, entry, { allowKbHome: true });
          if (!entry.page.archived) {
            if (!inTrash(allPages, pid)) fail(409, "页面不在回收站中。", "conflict");
            const trashedAncestors = pageAncestry(allPages, entry.page.parent_id).filter((anc) => inTrash(allPages, anc.id));
            if (trashedAncestors.some((anc) => !selectedSet.has(anc.id))) {
              fail(409, "父页面仍在回收站中，请先恢复父页面或一并恢复。", "conflict");
            }
            continue;
          }
          const trashedAncestors = pageAncestry(allPages, entry.page.parent_id).filter((anc) => inTrash(allPages, anc.id));
          if (trashedAncestors.some((anc) => !selectedSet.has(anc.id))) {
            fail(409, "父页面仍在回收站中，请先恢复父页面或一并恢复。", "conflict");
          }
          const base = store.record(entry.scope, "pages", pid);
          if (!base) fail(404, "页面不存在。", "not_found");
          const patch: Row = { archived: null, archived_at: null, updated_at: now, updated_by: author };
          if (entry.page.parent_id && !store.record(entry.scope, "pages", entry.page.parent_id)) {
            const kb = store.knowledgeBases.get(entry.scope);
            const home = kb?.homePageId ?? null;
            patch.parent_id = home;
            if (!home && entry.scope === personalScope) rootAdds.push(pid);
          }
          writes.push({
            scope: externalScope(entry.scope),
            collection: "pages",
            id: pid,
            action: "patch",
            base,
            patch,
          });
          restoredIds.push(pid);
        }

        if (writes.length) store.apply(who, writes);
        if (rootAdds.length) updatePersonalRoots(store, personalScope, rootAdds, []);

        for (const pid of restoredIds) {
          affected.add(pid);
          for (const descId of descendantPageIds(allPages, pid)) {
            if (inTrash(allPages, descId) && !allPages[descId]?.archived) affected.add(descId);
          }
          recordTokenEvent(store.db, who.tokenId, {
            action: "untrash",
            pageId: pid,
            pageTitle: loaded.get(pid)!.page.title ?? "",
          });
        }
        const firstScope = loaded.get(restoredIds[0] ?? uniqueIds[0])!.scope;
        return {
          status: 200,
          body: { ok: true, restoredIds, totalAffected: affected.size },
          scope: firstScope,
          pageIds: restoredIds,
        };
      },
      { verifyReplay: (who, cached) => verifyLifecycleReplay(store, who, cached) },
    );
  });

  app.post("/api/v1/pages/archive", (req, res) => {
    const input = archiveSchema.parse(req.body);
    mutation(
      store,
      actor,
      req,
      res,
      input,
      (who) => resolveLifecycleTargets(store, who, input.pageIds),
      (who, { uniqueIds, loaded, allPages }) => {
        for (const pid of uniqueIds) {
          const entry = loaded.get(pid)!;
          if (inTrash(allPages, pid)) fail(409, "回收站中的页面无法调整归档状态。", "conflict");
          assertLifecycleWritable(store, who, entry, { allowKbHome: false });
        }
        const rawCandidates = input.shelved
          ? uniqueIds
          : [...new Set(uniqueIds.map((pid) => shelvedRoot(allPages, pid)?.id ?? pid))];
        for (const pid of rawCandidates) {
          if (!loaded.has(pid)) {
            const entry = store.page(who, pid);
            if (entry.page.kind === "memo" || entry.page.kind === "todo" || store.pageTrashState(entry.scope, pid).purging) {
              fail(404, "页面不存在。", "not_found");
            }
            store.scope(who, externalScope(entry.scope), true);
            assertLifecycleWritable(store, who, entry, { allowKbHome: false });
            loaded.set(pid, entry);
          }
        }
        const normalized = input.shelved ? normalizeMovedPageIds(allPages, rawCandidates) : rawCandidates;
        const eligible = normalized.filter((pid) => Boolean(allPages[pid]?.shelved) !== input.shelved);
        const skipped = normalized.length - eligible.length;
        const now = new Date().toISOString();
        const author = asAuthor(who);
        const writes: Write[] = [];
        const affected = new Set<string>();

        for (const pid of eligible) {
          const entry = loaded.get(pid)!;
          const base = store.record(entry.scope, "pages", pid);
          if (!base) fail(404, "页面不存在。", "not_found");
          writes.push({
            scope: externalScope(entry.scope),
            collection: "pages",
            id: pid,
            action: "patch",
            base,
            patch: input.shelved
              ? { shelved: true, shelved_at: now, updated_at: now, updated_by: author }
              : { shelved: null, shelved_at: null, updated_at: now, updated_by: author },
          });
          affected.add(pid);
          for (const descId of descendantPageIds(allPages, pid)) {
            if (!inTrash(allPages, descId)) affected.add(descId);
          }
        }
        if (writes.length) store.apply(who, writes);
        for (const pid of eligible) {
          recordTokenEvent(store.db, who.tokenId, {
            action: input.shelved ? "archive" : "unarchive",
            pageId: pid,
            pageTitle: loaded.get(pid)!.page.title ?? "",
          });
        }
        const firstScope = loaded.get(eligible[0] ?? uniqueIds[0])!.scope;
        return {
          status: 200,
          body: { ok: true, shelved: input.shelved, pageIds: eligible, totalAffected: affected.size, skipped },
          scope: firstScope,
          pageIds: eligible,
        };
      },
      { verifyReplay: (who, cached) => verifyLifecycleReplay(store, who, cached) },
    );
  });

  app.post("/api/v1/pages/:id/move", (req, res) => {
    const pageId = pageIdParam.parse(req.params.id);
    const input = moveSchema.parse(req.body);
    mutation(
      store,
      actor,
      req,
      res,
      input,
      (who) => {
        activePage(store, who, pageId, true);
        if (input.parentId !== null) activePage(store, who, input.parentId, true);
        return { pageId };
      },
      (who) => {
        const result = transferPageTree(store, who, pageId, {
          action: "move",
          targetParentId: input.parentId,
          ...(input.sidebarOrder !== undefined ? { sidebarOrder: input.sidebarOrder } : {}),
        });
        const moved = store.page(who, pageId);
        recordTokenEvent(store.db, who.tokenId, {
          action: "move",
          pageId,
          pageTitle: moved.page.title,
        });
        return {
          status: 200,
          body: {
            ok: true,
            id: pageId,
            parentId: moved.page.parent_id ?? null,
            sourceScope: result.sourceScope,
            targetScope: result.targetScope,
            movedPages: result.movedPages,
            page: store.pageDto(who, pageId),
          },
          // Idempotent replay verifies `pageIds` against this post-move internal scope.
          scope: moved.scope,
          pageIds: [pageId],
        };
      },
    );
  });

  app.post("/api/v1/pages/:id/convert", (req, res) => {
    const pageId = pageIdParam.parse(req.params.id);
    const input = convertSchema.parse(req.body);
    mutation(
      store,
      actor,
      req,
      res,
      input,
      (who) => activePage(store, who, pageId, true),
      (who, found) => {
        const { page, scope } = found;
        const scopePages = listScopePages(store, scope);
        const kb = store.knowledgeBases.get(scope);
        const now = new Date().toISOString();
        const nowMs = Date.now();
        const author = who.user.id;

        if (input.targetKind === "database") {
          if (page.kind !== "document") bad("只有普通页面可以转为数据库。");
          if (kb?.homePageId === pageId) bad("团队知识库首页不能转为数据库。");
          if (page.parent_id && scopePages[page.parent_id]?.kind === "database") {
            bad("数据库行页面不能直接转为数据库，请先移出数据库。");
          }

          const activeDirectChildren = Object.values(scopePages).filter(
            (child) => child.parent_id === pageId && !inTrash(scopePages, child.id) && !isPurging(scopePages, child.id),
          );
          if (activeDirectChildren.some((child) => child.kind !== "document")) {
            bad("请先将子数据库、应用或画布页面移出后再转为数据库。");
          }

          const directChildren = activeDirectChildren
            .filter((child) => child.kind === "document")
            .sort(compareManualOrder);
          const directChildIds = new Set(directChildren.map((child) => child.id));

          const parentBlocks = new Set<string>();
          for (const block of Object.values(page.block_tree.by_id)) {
            if (block.parent_id) parentBlocks.add(block.parent_id);
          }
          const strippedIds = new Set<string>();
          for (const block of Object.values(page.block_tree.by_id)) {
            if (block.parent_id !== null || parentBlocks.has(block.id)) continue;
            const link = lineLink(block);
            if (link && directChildIds.has(link.page_id)) strippedIds.add(block.id);
          }

          const keptBlocks = Object.values(page.block_tree.by_id).filter((block) => !strippedIds.has(block.id));
          const hasMeaningfulBody = keptBlocks.some(
            (block) => block.kind !== "text" || Boolean(inlinePlainText(block.content)),
          );

          let bodyRow: LoadedNotePage | undefined;
          if (hasMeaningfulBody) {
            const freshTree = reidentifyTree({
              by_id: Object.fromEntries(keptBlocks.map((block) => [block.id, structuredClone(block)])),
            });
            const bodyTitle = directChildren.length > 0
              ? (page.title ? `${page.title}（原正文）` : "原正文")
              : page.title;
            bodyRow = {
              ...newPage(id(), "document", pageId, { now, author }, id()),
              title: bodyTitle,
              block_tree: freshTree,
              row_order: nowMs,
              sidebar_order: nowMs,
            };
            store.savePage(scope, bodyRow, who, "将原正文保留为数据库行");
          }

          directChildren.forEach((child, index) => {
            setPageOrderField(store, scope, child.id, "row_order", nowMs + (bodyRow ? index + 1 : index));
          });

          const blankBlock: Block = {
            id: id(),
            kind: "text",
            parent_id: null,
            order: BLOCK_ORDER_STEP,
            content: [],
          };
          const converted: LoadedNotePage = {
            ...page,
            kind: "database",
            database: newDatabaseConfig("table", id(), () => id()),
            block_tree: { by_id: { [blankBlock.id]: blankBlock } },
            updated_at: now,
            updated_by: author,
          };
          store.savePage(scope, converted, who, "将页面转为数据库");
          recordTokenEvent(store.db, who.tokenId, {
            action: "convert",
            pageId,
            pageTitle: converted.title,
          });
          const rowCount = directChildren.length + (bodyRow ? 1 : 0);
          return {
            status: 200,
            body: {
              ok: true,
              id: pageId,
              kind: "database",
              rowCount,
              ...(bodyRow ? { preservedBodyRowId: bodyRow.id } : {}),
              page: store.pageDto(who, pageId),
            },
            scope,
            pageIds: [pageId, ...(bodyRow ? [bodyRow.id] : [])],
          };
        }

        // input.targetKind === "document"
        if (page.kind !== "database") bad("只有数据库可以转为普通页面。");
        const rows = databaseRows(scopePages, pageId);
        rows.forEach((row, index) => {
          setPageOrderField(store, scope, row.id, "sidebar_order", nowMs + index * SIDEBAR_ORDER_STEP);
        });

        const nextBlocks = Object.keys(page.block_tree.by_id).length > 0
          ? page.block_tree
          : {
              by_id: (() => {
                const blankId = id();
                const blank: Block = { id: blankId, kind: "text", parent_id: null, order: BLOCK_ORDER_STEP, content: [] };
                return { [blankId]: blank };
              })(),
            };
        const converted: LoadedNotePage = {
          ...page,
          kind: "document",
          block_tree: nextBlocks,
          updated_at: now,
          updated_by: author,
        };
        delete converted.database;
        store.savePage(scope, converted, who, "将数据库转为普通页面");
        recordTokenEvent(store.db, who.tokenId, {
          action: "convert",
          pageId,
          pageTitle: converted.title,
        });
        return {
          status: 200,
          body: {
            ok: true,
            id: pageId,
            kind: "document",
            rowCount: rows.length,
            page: store.pageDto(who, pageId),
          },
          scope,
          pageIds: [pageId],
        };
      },
    );
  });

  app.post("/api/v1/databases/from-pages", (req, res) => {
    const input = fromPagesSchema.parse(req.body);
    mutation(
      store,
      actor,
      req,
      res,
      input,
      (who) => {
        const uniqueIds: string[] = [];
        const seen = new Set<string>();
        for (const pid of input.pageIds) {
          if (seen.has(pid)) continue;
          seen.add(pid);
          activePage(store, who, pid, true);
          uniqueIds.push(pid);
        }
        if (input.parentId !== undefined && input.parentId !== null) {
          activePage(store, who, input.parentId, true);
        }
        return { uniqueIds };
      },
      (who, { uniqueIds }) => {
        const personalScope = `user:${who.user.id}`;
        const loaded = new Map<string, { page: LoadedNotePage; scope: string }>();
        const combinedPages: Record<string, NotePage> = {};
        const scopeMaps = new Map<string, Record<string, NotePage>>();

        for (const pid of uniqueIds) {
          const entry = store.page(who, pid);
          loaded.set(pid, entry);
          if (!scopeMaps.has(entry.scope)) {
            const map = listScopePages(store, entry.scope);
            scopeMaps.set(entry.scope, map);
            Object.assign(combinedPages, map);
          }
        }

        const normalizedIds = normalizeMovedPageIds(combinedPages, uniqueIds);
        if (!normalizedIds.length) bad("请至少选择一个普通页面。");

        for (const pid of normalizedIds) {
          const entry = loaded.get(pid) ?? store.page(who, pid);
          const kb = store.knowledgeBases.get(entry.scope);
          if (entry.page.kind !== "document") bad("仅支持将普通页面聚合为数据库。");
          if (entry.page.share_space_id) bad("已单独分享的根页面不能直接聚合为数据库。");
          if (kb?.homePageId === pid) bad("团队知识库首页不能聚合为数据库。");
          if (entry.page.shelved) bad("已收纳的页面不能直接聚合为数据库。");
        }

        let destParentId: string | null = null;
        let destScope = personalScope;
        let destParentPage: LoadedNotePage | undefined;

        if (input.parentId !== undefined) {
          if (input.parentId === null) {
            destParentId = null;
            destScope = personalScope;
          } else {
            const destFound = activePage(store, who, input.parentId, true);
            if (destFound.page.kind !== "document") bad("新数据库只能创建在普通页面或顶层下。");
            destParentId = destFound.page.id;
            destScope = destFound.scope;
            destParentPage = destFound.page;
          }
        } else {
          const first = loaded.get(normalizedIds[0]) ?? store.page(who, normalizedIds[0]);
          const firstScopePages = scopeMaps.get(first.scope) ?? listScopePages(store, first.scope);
          let candidate: string | null = first.page.parent_id ?? null;
          while (candidate && firstScopePages[candidate]?.kind === "database") {
            candidate = firstScopePages[candidate].parent_id ?? null;
          }
          destParentId = candidate;
          destScope = first.scope;
          if (!destScope.startsWith("user:") && destParentId === null) {
            bad("在共享空间或团队知识库中创建数据库时，请指定 parentId。");
          }
          if (destParentId !== null) {
            destParentPage = activePage(store, who, destParentId, true).page;
          }
        }

        store.scope(who, externalScope(destScope), true);
        if (store.knowledgeBases.get(destScope)?.archived) {
          fail(403, "知识库已归档，仅可查看。", "archived");
        }

        const now = new Date().toISOString();
        const nowMs = Date.now();
        const author = who.user.id;
        const dbId = id();
        const title = (input.title ?? "").trim();
        const dbPage: LoadedNotePage = {
          ...newPage(dbId, "database", destParentId, { now, author }, id()),
          title,
          sidebar_order: nowMs,
          database: newDatabaseConfig("table", id(), () => id()),
        };
        store.savePage(destScope, dbPage, who, "从已有页面创建了数据库");

        if (destScope === personalScope && destParentId === null) {
          updatePersonalRoots(store, personalScope, [dbId], []);
        }
        if (destParentPage && destParentPage.kind === "document") {
          const blockId = id();
          store.collaboration.appendServerOps(who, externalScope(destScope), destParentPage.id, [{
            type: "create_block",
            block: {
              id: blockId,
              page: destParentPage.id,
              kind: "text",
              content: [{ embed: { mention: { kind: "page", page_id: dbId } } }],
            },
            parentId: null,
          }]);
        }

        normalizedIds.forEach((pid, index) => {
          transferPageTree(store, who, pid, { action: "move", targetParentId: dbId });
          setPageOrderField(store, destScope, pid, "row_order", nowMs + index);
        });

        recordTokenEvent(store.db, who.tokenId, {
          action: "create_database_from_pages",
          pageId: dbId,
          pageTitle: title,
        });
        return {
          status: 201,
          body: {
            id: dbId,
            title,
            movedPageIds: normalizedIds,
            rowCount: normalizedIds.length,
            page: store.pageDto(who, dbId),
          },
          scope: destScope,
          pageIds: [dbId, ...normalizedIds],
        };
      },
    );
  });
}
