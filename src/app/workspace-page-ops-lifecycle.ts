import { createId } from "../core/ids";
import { planDatabaseToDocument, planDocumentToDatabase, planGroupIntoDatabase } from "../features/database/page-convert";
import type { PageVersion } from "../core/types";
import {
  canDeletePage as canDeletePageIn,
  canShelvePage as canShelvePageIn,
  canTrashPage as canTrashPageIn,
  descendantPageIds,
  inTrash,
  isPurging,
  normalizeMovedPageIds,
  pageAncestry,
  shelvedRoot,
  spaceOfPage,
} from "../core/page-tree";
import { firstPageInSpace, navigationSpaceOf } from "../core/space-navigation";
import { pageBasis } from "../collaboration/client";
import { publishRecovery } from "../collaboration/recovery";
import { ApiError } from "../platform/http";
import { isMountScope, requestForScope, wireScopeOf } from "../platform/remote-mounts";
import type { WorkspaceMutation } from "../platform/workspace-document";
import { trashWrites } from "./page-rows";
import type { PageOpsDeps } from "./workspace-page-ops-tree";

export function runCheckpointPage(
  deps: Pick<PageOpsDeps, "document" | "platform" | "spaces">,
  pageId: string,
  summary: string,
): boolean {
  const { document, platform, spaces } = deps;
  if (!document || !platform) return true;
  const page = document.state.pages[pageId];
  if (!page) return true;
  if (globalThis.navigator?.onLine === false) return true;
  // A page this member may only read keeps the history its editors write:
  // a viewer's checkpoint would be turned away by the space.
  const spaceId = spaceOfPage(document.state.pages, pageId);
  if (spaceId && (!spaces[spaceId] || spaces[spaceId].role === "viewer" || spaces[spaceId].knowledgeBase?.archived)) return true;
  void document.afterWrites(
    () => requestForScope(spaceId, `/api/v1/pages/${encodeURIComponent(pageId)}/checkpoint`, { method: "POST", body: JSON.stringify({ summary }) }),
    { trackRefusal: false },
  ).catch((error) => {
    if (!(error instanceof ApiError)) return;
    if (error.status >= 500 || error.status === 404 || error.status === 409) return;
    publishRecovery(platform.bootstrap.user.id, { message: error.message || "版本未保存。", writes: [], dedupe: `checkpoint:${pageId}` });
  });
  return true;
}

export function runSetPagesShelved(
  deps: Pick<PageOpsDeps, "document" | "platform" | "spacesRef" | "commit">,
  pageIds: readonly string[],
  shelved: boolean,
): { roots: string[]; totalAffected: number; skipped: number } {
  const { document, platform, spacesRef, commit } = deps;
  if (!document || !platform || !pageIds.length) return { roots: [], totalAffected: 0, skipped: 0 };
  const state = document.state;
  const rawCandidates = shelved
    ? [...new Set(pageIds)].filter((id) => Boolean(state.pages[id]))
    : [...new Set(pageIds.map((id) => shelvedRoot(state.pages, id)?.id ?? id))].filter((id) => Boolean(state.pages[id]));
  const allowedRaw: string[] = [];
  const skippedRaw: string[] = [];
  for (const id of rawCandidates) {
    if (canShelvePageIn(state.pages, spacesRef.current, id)) allowedRaw.push(id);
    else skippedRaw.push(id);
  }
  const normalizedAllowed = shelved ? normalizeMovedPageIds(state.pages, allowedRaw) : allowedRaw;
  const skipped = normalizeMovedPageIds(state.pages, skippedRaw).length;
  const eligible = normalizedAllowed.filter((id) => Boolean(state.pages[id]?.shelved) !== shelved);
  if (!eligible.length) return { roots: [], totalAffected: 0, skipped };
  const now = new Date().toISOString();
  const mutations: WorkspaceMutation[] = eligible.flatMap<WorkspaceMutation>((id) => (
    shelved
      ? [
          { type: "set" as const, path: ["pages", id, "shelved"], value: true },
          { type: "set" as const, path: ["pages", id, "shelved_at"], value: now },
        ]
      : [
          { type: "delete" as const, path: ["pages", id, "shelved"] },
          { type: "delete" as const, path: ["pages", id, "shelved_at"] },
        ]
  ));
  commit(mutations);
  const affected = new Set<string>();
  for (const id of eligible) {
    affected.add(id);
    for (const descId of descendantPageIds(state.pages, id)) {
      if (!inTrash(state.pages, descId)) affected.add(descId);
    }
  }
  return { roots: eligible, totalAffected: affected.size, skipped };
}

export function runArchivePages(
  deps: Pick<PageOpsDeps, "document" | "selectedRef" | "spacesRef" | "commit" | "setEmptySpaceId" | "setSelectedPageId">,
  pageIds: readonly string[],
): { roots: string[]; totalAffected: number; skipped: number } {
  const { document, selectedRef, spacesRef, commit, setEmptySpaceId, setSelectedPageId } = deps;
  if (!document || !pageIds.length) return { roots: [], totalAffected: 0, skipped: 0 };
  const state = document.state;
  const allowedRaw: string[] = [];
  const skippedRaw: string[] = [];
  for (const id of new Set(pageIds)) {
    if (!state.pages[id]) continue;
    if (canTrashPageIn(state.pages, spacesRef.current, id)) allowedRaw.push(id);
    else skippedRaw.push(id);
  }
  const eligible = normalizeMovedPageIds(state.pages, allowedRaw);
  const skipped = normalizeMovedPageIds(state.pages, skippedRaw).length;
  if (!eligible.length) return { roots: [], totalAffected: 0, skipped };

  const affected = new Set<string>();
  for (const id of eligible) {
    affected.add(id);
    for (const descId of descendantPageIds(state.pages, id)) {
      if (!inTrash(state.pages, descId)) affected.add(descId);
    }
  }
  const currentSelected = selectedRef.current;
  const spaceId = affected.has(currentSelected)
    ? navigationSpaceOf(state.pages, spacesRef.current, currentSelected)
    : navigationSpaceOf(state.pages, spacesRef.current, eligible[0]);
  const fallbackAncestor = affected.has(currentSelected)
    ? pageAncestry(state.pages, currentSelected)
        .slice(0, -1)
        .findLast((ancestor) => !affected.has(ancestor.id) && !inTrash(state.pages, ancestor.id))
        ?.id
    : undefined;

  // Links stay in place and identify the pages as being in the trash.
  commit(eligible.flatMap((id) => trashWrites(id)));
  if (affected.has(currentSelected)) {
    setEmptySpaceId(spaceId);
    setSelectedPageId(fallbackAncestor ?? firstPageInSpace(document.state, spacesRef.current, spaceId));
  }
  return { roots: eligible, totalAffected: affected.size, skipped };
}

export function runRestorePages(
  deps: Pick<PageOpsDeps, "document" | "spacesRef" | "commit" | "selectPage">,
  pageIds: readonly string[],
  options: { select?: boolean } = {},
): { restored: string[]; skipped: number } {
  const { document, spacesRef, commit, selectPage } = deps;
  if (!document || !pageIds.length) return { restored: [], skipped: 0 };
  const state = document.state;
  const unique = [...new Set(pageIds)].filter((id) => Boolean(state.pages[id]));
  const selectedSet = new Set(unique);
  const canRestoreIgnoringTrashedParent = (id: string): boolean => {
    const page = state.pages[id];
    if (!page || !page.archived || isPurging(state.pages, id)) return false;
    const scope = spaceOfPage(state.pages, id);
    if (!scope) return true;
    const space = spacesRef.current[scope];
    if (!space || space.role === "viewer" || space.knowledgeBase?.archived) return false;
    if (!space.knowledgeBase && page.share_space_id) return space.role === "owner";
    return true;
  };
  const restored: string[] = [];
  let skipped = 0;
  for (const id of unique) {
    if (!canRestoreIgnoringTrashedParent(id)) {
      skipped += 1;
      continue;
    }
    const trashedAncestors = pageAncestry(state.pages, state.pages[id]?.parent_id).filter((ancestor) => inTrash(state.pages, ancestor.id));
    const allAncestorsRestorable = trashedAncestors.every((ancestor) => selectedSet.has(ancestor.id) && canRestoreIgnoringTrashedParent(ancestor.id));
    if (!allAncestorsRestorable) {
      skipped += 1;
      continue;
    }
    restored.push(id);
  }
  if (!restored.length) return { restored: [], skipped };

  const mutations: WorkspaceMutation[] = [];
  let roots = [...state.roots];
  let rootsChanged = false;
  for (const id of restored) {
    const page = state.pages[id];
    if (!page) continue;
    const scope = spaceOfPage(state.pages, id);
    const space = scope ? spacesRef.current[scope] : undefined;
    mutations.push(
      { type: "delete", path: ["pages", id, "archived"] },
      { type: "delete", path: ["pages", id, "archived_at"] },
    );
    const parent = page.parent_id ? state.pages[page.parent_id] : undefined;
    if (page.parent_id && !parent) {
      const home = space?.knowledgeBase?.homePageId ?? null;
      mutations.push({ type: "set", path: ["pages", id, "parent_id"], value: home });
      if (!home) {
        roots = [...roots.filter((rootId) => rootId !== id), id];
        rootsChanged = true;
      }
    }
  }
  if (rootsChanged) mutations.push({ type: "set", path: ["roots"], value: roots });
  commit(mutations);
  if (options.select) selectPage(restored[0]);
  return { restored, skipped };
}

/** Permanent removal of one or more trashed subtrees: normalizes parent+child
 *  selections, purges each root sequentially, and refreshes scopes once. */
export async function runDeletePages(
  deps: Pick<PageOpsDeps, "document" | "selectedRef" | "spacesRef" | "setEmptySpaceId" | "setSelectedPageId">,
  pageIds: readonly string[],
): Promise<{ deletedRoots: string[]; totalAffected: number; failed: number; skipped: number }> {
  const { document, selectedRef, spacesRef, setEmptySpaceId, setSelectedPageId } = deps;
  if (!document || !pageIds.length) return { deletedRoots: [], totalAffected: 0, failed: 0, skipped: 0 };
  const state = document.state;
  const allowedRaw: string[] = [];
  const skippedRaw: string[] = [];
  for (const id of new Set(pageIds)) {
    if (!state.pages[id]) continue;
    if (canDeletePageIn(state.pages, spacesRef.current, id)) allowedRaw.push(id);
    else skippedRaw.push(id);
  }
  const eligible = normalizeMovedPageIds(state.pages, allowedRaw);
  const skipped = normalizeMovedPageIds(state.pages, skippedRaw).length;
  if (!eligible.length) return { deletedRoots: [], totalAffected: 0, failed: 0, skipped };

  const scopes = new Set<string>();
  const removedIds = new Set<string>();
  const deletedRoots: string[] = [];
  let failed = 0;
  const navSpace = selectedRef.current
    ? navigationSpaceOf(state.pages, spacesRef.current, selectedRef.current)
    : navigationSpaceOf(state.pages, spacesRef.current, eligible[0]);

  await document.flush();
  for (const id of eligible) {
    const scopeName = spaceOfPage(state.pages, id) ?? "personal";
    try {
      await requestForScope(scopeName, `/api/pages/${encodeURIComponent(id)}/purge`, {
        method: "POST",
        body: JSON.stringify({ scope: wireScopeOf(scopeName) }),
      });
      deletedRoots.push(id);
      scopes.add(scopeName);
      removedIds.add(id);
      for (const descId of descendantPageIds(state.pages, id)) {
        if (!isPurging(state.pages, descId)) removedIds.add(descId);
      }
    } catch {
      failed += 1;
    }
  }
  if (scopes.size) {
    if (scopes.size > 0 && ![...scopes].includes("personal") && [...scopes].some((scope) => scope !== "personal")) {
      scopes.add("personal");
    }
    for (const scope of scopes) {
      await document.refreshScope(scope);
    }
  }
  if (removedIds.has(selectedRef.current)) setEmptySpaceId(navSpace);
  setSelectedPageId((current) => (removedIds.has(current) ? "" : current));
  return { deletedRoots, totalAffected: removedIds.size, failed, skipped };
}

/** Permanent removal from the trash: queues background bottom-up purge on
 *  the server and syncs the immediate `purging` marker back to this window. */
export async function runDeletePage(
  deps: Pick<PageOpsDeps, "document" | "selectedRef" | "spacesRef" | "setEmptySpaceId" | "setSelectedPageId">,
  pageId: string,
): Promise<void> {
  const { document, selectedRef, spacesRef, setEmptySpaceId, setSelectedPageId } = deps;
  if (!document) return;
  const page = document.state.pages[pageId];
  if (!page) return;
  if (!canDeletePageIn(document.state.pages, spacesRef.current, pageId)) throw new ApiError("当前角色不能永久删除此页面。", 403, "forbidden");
  const scopeName = spaceOfPage(document.state.pages, pageId) ?? "personal";
  const navigationSpace = navigationSpaceOf(document.state.pages, spacesRef.current, pageId);
  const removed = new Set([pageId, ...descendantPageIds(document.state.pages, pageId)]);
  await document.flush();
  await requestForScope(scopeName, `/api/pages/${encodeURIComponent(pageId)}/purge`, {
    method: "POST",
    body: JSON.stringify({ scope: wireScopeOf(scopeName) }),
  });
  await document.refreshScope(scopeName);
  if (scopeName !== "personal" && !isMountScope(scopeName)) await document.refreshScope("personal");
  if (removed.has(selectedRef.current)) setEmptySpaceId(navigationSpace);
  setSelectedPageId((current) => (removed.has(current) ? "" : current));
}

export function runRestoreVersion(
  deps: Pick<PageOpsDeps, "document" | "platform">,
  pageId: string,
  version: PageVersion,
): void {
  const { document, platform } = deps;
  if (!document || !platform) return;
  void document.afterWrites(async () => {
    const scope = spaceOfPage(document.state.pages, pageId) ?? "personal";
    const basis = pageBasis(scope, pageId);
    await requestForScope(scope, `/api/v1/pages/${encodeURIComponent(pageId)}/restore`, { method: "POST", body: JSON.stringify({ versionId: version.id, baseRevision: basis?.revision }) });
  }).catch((error) => publishRecovery(platform.bootstrap.user.id, { message: error instanceof Error ? error.message : "版本未恢复。", writes: [] }));
}

export async function runSavePinnedVersion(
  deps: Pick<PageOpsDeps, "document" | "platform">,
  pageId: string,
  summary?: string,
): Promise<PageVersion> {
  const { document, platform } = deps;
  if (!document || !platform) throw new Error("工作区尚未就绪");
  const spaceId = spaceOfPage(document.state.pages, pageId);
  const created = await document.afterWrites(
    () => requestForScope<PageVersion>(spaceId, `/api/v1/pages/${encodeURIComponent(pageId)}/checkpoint`, {
      method: "POST",
      body: JSON.stringify({ summary: summary?.trim() ?? "", pinned: true }),
    }),
    { trackRefusal: false },
  );
  await document.refreshHistory([pageId]);
  return created;
}

export async function runDeleteVersion(
  deps: Pick<PageOpsDeps, "document" | "platform">,
  pageId: string,
  versionId: string,
): Promise<void> {
  const { document, platform } = deps;
  if (!document || !platform) throw new Error("工作区尚未就绪");
  const spaceId = spaceOfPage(document.state.pages, pageId);
  await requestForScope(spaceId, `/api/v1/pages/${encodeURIComponent(pageId)}/versions/${encodeURIComponent(versionId)}`, {
    method: "DELETE",
  });
  await document.refreshHistory([pageId]);
}

export function checkCanDeleteVersion(
  deps: Pick<PageOpsDeps, "document" | "platform" | "spaces">,
  pageId: string,
  version: PageVersion,
): boolean {
  const { document, platform, spaces } = deps;
  if (!document || !platform || !version.pinned) return false;
  const spaceId = spaceOfPage(document.state.pages, pageId);
  if (!spaceId) return true;
  const space = spaces[spaceId];
  if (!space || space.knowledgeBase?.archived) return false;
  if (space.role === "owner" || space.role === "admin") return true;
  if (space.role === "editor") return version.author_id === platform.bootstrap.user.id;
  return false;
}

export async function runGroupPagesIntoDatabase(
  deps: Pick<PageOpsDeps, "document" | "platform" | "spacesRef" | "commit" | "selectPage">,
  pageIds: readonly string[],
) {
  const { document, platform, spacesRef, commit, selectPage } = deps;
  if (!document || !platform) return { refusal: "工作区尚未就绪" };
  const now = new Date().toISOString();
  const nowMs = Date.now();
  const author = platform.bootstrap.user.displayName;
  const plan = planGroupIntoDatabase(
    document.state.pages,
    spacesRef.current,
    document.state.roots,
    pageIds,
    {
      database: () => createId("database"),
      page: () => createId("page"),
      block: () => createId("block"),
      view: () => createId("view"),
      property: () => createId("property"),
    },
    { now, author },
    nowMs,
  );
  if ("refusal" in plan) return plan;

  commit(plan.mutations);
  let transferred = 0;
  let skipped = plan.skipped;
  for (const id of plan.crossingIds) {
    try {
      await document.transferPage(id, plan.databaseId);
      transferred += 1;
    } catch {
      skipped += 1;
    }
  }
  selectPage(plan.databaseId);
  return {
    databaseId: plan.databaseId,
    movedCount: plan.localCount + transferred,
    skipped,
    atomic: plan.crossingIds.length === 0,
  };
}

export async function runConvertDocumentToDatabase(
  deps: Pick<PageOpsDeps, "document" | "platform" | "spacesRef" | "commit">,
  pageId: string,
) {
  const { document, platform, spacesRef, commit } = deps;
  if (!document || !platform) return { refusal: "工作区尚未就绪" };
  if (document.state.pages[pageId]?.block_tree === undefined) {
    await document.loadPages([pageId]);
  }
  const plan = planDocumentToDatabase(
    document.state.pages,
    spacesRef.current,
    pageId,
    {
      page: () => createId("page"),
      block: () => createId("block"),
      view: () => createId("view"),
      property: () => createId("property"),
    },
    { now: new Date().toISOString(), author: platform.bootstrap.user.displayName },
    Date.now(),
  );
  if ("refusal" in plan) return plan;
  commit(plan.mutations);
  return { rowCount: plan.rowCount, preservedBodyRowId: plan.preservedBodyRowId };
}

export function runConvertDatabaseToDocument(
  deps: Pick<PageOpsDeps, "document" | "platform" | "spacesRef" | "commit">,
  databaseId: string,
) {
  const { document, platform, spacesRef, commit } = deps;
  if (!document || !platform) return { refusal: "工作区尚未就绪" };
  const plan = planDatabaseToDocument(
    document.state.pages,
    spacesRef.current,
    databaseId,
    { block: () => createId("block") },
    { now: new Date().toISOString(), author: platform.bootstrap.user.displayName },
    Date.now(),
  );
  if ("refusal" in plan) return plan;
  commit(plan.mutations);
  return { rowCount: plan.rowCount };
}
