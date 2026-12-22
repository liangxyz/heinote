import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { createId, uuid } from "../core/ids";
import { BLOCK_ORDER_STEP, isLoadedPage, linesFor, newPage, orderedBlocks, pageLine, pageName, relinkContent } from "../core/block-tree";
import { databaseRows, newDatabaseConfig, rowKey, rowOrderAfter } from "../features/database/database-model";
import { markFresh } from "../features/database/fresh";
import { reidentify } from "../features/editor/editor-commands";
import type { BlockMutation, BlockTree, DatabaseConfig, NotePage, SourceFileMeta, SpaceSummary } from "../core/types";
import {
  canMovePage as canMovePageIn,
  canOrderPage as canOrderPageIn,
  descendantPageIds,
  inTrash,
  isOwnedOrdinarySharedRoot,
  normalizeMovedPageIds,
  spaceOfPage,
} from "../core/page-tree";
import { comparePages, nextSidebarOrder, planSidebarReorder, SIDEBAR_ORDER_STEP } from "../features/sidebar/tree";
import { renamedTitle } from "../core/title";
import { publishRecovery } from "../collaboration/recovery";
import type { PlatformClient } from "../platform/client";
import { isMountScope, requestForScope, wireScopeOf } from "../platform/remote-mounts";
import type { WorkspaceDocument, WorkspaceMutation } from "../platform/workspace-document";
import type { OpenPageMode, PaneId } from "../core/tab-layout";
import { bodyPath, linkIntoParent } from "./page-rows";

/** The fields of a page a caller may change directly; its body is the
 *  editor's, written block by block. */
export type PagePatch = Partial<Omit<NotePage, "id" | "block_tree" | "created_at" | "created_by" | "updated_at" | "updated_by">>;

export interface CreatePageOptions {
  /** Open the page once it exists. On by default: creating a page is usually
   *  the start of writing in it. An inline database is the exception — it is
   *  made to be drawn where you already are, not to take you somewhere else. */
  select?: boolean;
  /** A database's starting shape, in place of the blank one-table default. */
  database?: DatabaseConfig;
  /** Leave the page's block at the end of its parent's body, as Notion does
   *  for a page made from the sidebar. The editor, which leaves its own block
   *  where the caret is, does not ask. */
  block?: boolean;
  /** Its name from the start — a page made from a mention is named by what
   *  was typed after the `@`. */
  title?: string;
  /** Pre-parsed body blocks (e.g. from importing a single Markdown file). */
  blockTree?: BlockTree;
  /** Original source file metadata when imported from a code/config/text file. */
  sourceFile?: SourceFileMeta;
  pane?: PaneId;
  openMode?: OpenPageMode;
}

export interface MovePageOptions {
  /** Target manual sidebar order for the moved/reordered page. */
  sidebarOrder?: number;
  /** Optional sibling re-spacing map produced by `planSidebarReorder`. */
  rewriteOrders?: Record<string, number>;
}

export interface MovePagesOptions {
  /** Target manual sidebar order per moved/reordered page. */
  sidebarOrders?: Record<string, number>;
  /** Optional sibling re-spacing map produced by `planSidebarBatchReorder`. */
  rewriteOrders?: Record<string, number>;
}

export interface PageOpsDeps {
  document: WorkspaceDocument | null;
  platform: PlatformClient | null;
  activeSpaceId: string;
  selectedPageId: string;
  selectedRef: MutableRefObject<string>;
  spaces: Record<string, SpaceSummary>;
  spacesRef: MutableRefObject<Record<string, SpaceSummary>>;
  commit(mutations: WorkspaceMutation[], record?: boolean): void;
  selectPage(pageId: string, options?: { pane?: PaneId; mode?: OpenPageMode }): void;
  setSelectedPageId: Dispatch<SetStateAction<string>>;
  setEmptySpaceId: Dispatch<SetStateAction<string>>;
}

/** Active siblings under `parentId` (null: top level of personal navigation). */
export function siblingsUnder(pages: Record<string, NotePage>, parentId: string | null): NotePage[] {
  return Object.values(pages).filter((page) => page?.id && !inTrash(pages, page.id) && (page.parent_id ?? null) === parentId);
}

/** A copied page's body: every paragraph under a fresh id — so the copy and
 *  the original can be drawn side by side, a block beside its copy — and its
 *  links to the pages copied with it pointing at their copies. */
function remapPageBlocks(tree: BlockTree, copies: ReadonlyMap<string, string>): BlockTree {
  const fresh = reidentify(tree, () => createId("block"));
  return {
    by_id: Object.fromEntries(Object.values(fresh.by_id).map((block) => [block.id, { ...block, content: relinkContent(block.content, copies) }])),
  };
}

function blankPage(id: string, kind: NotePage["kind"], parentId: string | null, author: string): NotePage {
  return {
    ...newPage(id, kind, parentId, { now: new Date().toISOString(), author }, createId("block")),
    // A database starts as Notion's blank one: a table, and every row's name.
    ...(kind === "database" ? { database: newDatabaseConfig("table", createId("view"), () => createId("property")) } : {}),
    // An app starts unconfigured: no source, no bindings.
    ...(kind === "app" ? { app: {} } : {}),
    // A canvas starts with dotted background preference.
    ...(kind === "canvas" ? { canvas: { background: "dot" as const } } : {}),
  };
}

export function runCreatePage(
  deps: Pick<PageOpsDeps, "document" | "platform" | "activeSpaceId" | "spacesRef" | "commit" | "selectPage">,
  parentId: string | null = null,
  kind: NotePage["kind"] = "document",
  options: CreatePageOptions = {},
): string | null {
  const { document, platform, activeSpaceId, spacesRef, commit, selectPage } = deps;
  if (!document || !platform) return null;
  parentId ??= spacesRef.current[activeSpaceId]?.knowledgeBase?.homePageId ?? null;
  if (parentId && (!document.state.pages[parentId] || inTrash(document.state.pages, parentId))) return null;
  const scope = parentId ? spaceOfPage(document.state.pages, parentId) : undefined;
  const targetSpace = scope ? spacesRef.current[scope] : undefined;
  if (scope && (!targetSpace || targetSpace.knowledgeBase?.archived || !["owner", "admin", "editor"].includes(targetSpace.role))) return null;
  const id = createId(kind === "database" ? "database" : "page");
  const blank = blankPage(id, kind, parentId, platform.bootstrap.user.displayName);
  const siblings = siblingsUnder(document.state.pages, parentId);
  const ordered: NotePage = { ...blank, sidebar_order: nextSidebarOrder(siblings, Date.now()) };
  const named = options.title ? { ...ordered, title: options.title } : ordered;
  const withBody = kind === "document" && options.blockTree ? { ...named, block_tree: options.blockTree } : named;
  const withSource = kind === "document" && options.sourceFile ? { ...withBody, source_file: options.sourceFile } : withBody;
  const page = kind === "database" && options.database ? { ...withSource, database: options.database } : withSource;
  const mutations: WorkspaceMutation[] = [{ type: "set", path: ["pages", id], value: page }];
  const parent = parentId ? document.state.pages[parentId] : null;
  if (!parentId) mutations.push({ type: "set", path: ["roots"], value: [...document.state.roots, id] });
  if (options.block) {
    const link = linkIntoParent(parent, pageLine(createId("block"), id));
    if (link.length) mutations.push(...link);
    /* A parent whose body is not pulled in (UC-48) gets its link late:
       the body is pulled, then the line lands among its rows — the page
       is never left out of where it was made. */
    else if (parent && !isLoadedPage(parent)) {
      void document.loadPages([parent.id]).then(() => {
        const fresh = document.state.pages[parent.id];
        if (fresh?.kind === "document") commit(linkIntoParent(fresh, pageLine(createId("block"), id)));
      }).catch(() => undefined);
    }
  }
  commit(mutations);
  if (options.select !== false) {
    markFresh(id);
    selectPage(id, options.pane || options.openMode ? { pane: options.pane, mode: options.openMode } : undefined);
  }
  return id;
}

export function runUpdatePage(
  deps: Pick<PageOpsDeps, "document" | "platform" | "commit">,
  pageId: string,
  patch: PagePatch,
): void {
  const { document, platform, commit } = deps;
  if (!document || !platform) return;
  const current = document.state.pages[pageId];
  if (!current) return;
  // A name renamed as plain words — the page list, "Name…", a database's
  // title — keeps its links on the words the rename did not touch.
  const fields: PagePatch = patch.title !== undefined && !("title_content" in patch)
    ? { ...patch, ...renamedTitle(current, patch.title) }
    : patch;
  /* An emoji icon and a picture icon set one another out. Setting `icon`
   *  to anything — emoji or nothing — drops `icon_image`; setting
   *  `icon_image` empties `icon` (a page record keeps it always: "" is its
   *  empty). */
  if ("icon" in fields && !("icon_image" in fields)) fields.icon_image = undefined;
  else if ("icon_image" in fields && !("icon" in fields)) fields.icon = "";
  const mutations: WorkspaceMutation[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (JSON.stringify(current[key as keyof NotePage]) === JSON.stringify(value)) continue;
    if (value === undefined) mutations.push({ type: "delete", path: ["pages", pageId, key] });
    else mutations.push({ type: "set", path: ["pages", pageId, key], value });
  }
  if (!mutations.length) return;
  commit([
    ...mutations,
    { type: "set", path: ["pages", pageId, "updated_at"], value: new Date().toISOString() },
    { type: "set", path: ["pages", pageId, "updated_by"], value: platform.bootstrap.user.displayName },
  ]);
}

function buildDuplicateTreeWrites(
  pages: Record<string, NotePage>,
  pageId: string,
  idByOriginal: ReadonlyMap<string, string>,
  options: { sameTitle?: boolean; toPersonal?: boolean },
  now: string,
  author: string,
): WorkspaceMutation[] {
  const mutations: WorkspaceMutation[] = [];
  for (const [originalId, copyId] of idByOriginal) {
    const original = pages[originalId];
    if (!original) continue;
    const title = originalId === pageId && !options.sameTitle ? `${pageName(original)} (copy)` : original.title;
    const copy: NotePage = {
      ...structuredClone(original),
      ...(original.block_tree ? { block_tree: remapPageBlocks(structuredClone(original.block_tree), idByOriginal) } : {}),
      id: copyId,
      // The copy's name keeps the original's links.
      ...renamedTitle(original, title),
      // To the personal space: the copy's root detaches, so its records
      // land in the member's own plane — a fresh private page that can be
      // shared or published like any other.
      parent_id: options.toPersonal && originalId === pageId ? null
        : original.parent_id && idByOriginal.has(original.parent_id)
          ? idByOriginal.get(original.parent_id)!
          : original.parent_id,
      created_at: now,
      updated_at: now,
      created_by: author,
      updated_by: author,
    };
    delete copy.share_space_id;
    if (originalId === pageId) {
      delete copy.shelved;
      delete copy.shelved_at;
    }
    // A row copied with its database keeps its place among the rows; the
    // row copied by itself goes right after the original.
    const database = original.parent_id ? pages[original.parent_id] : undefined;
    if (database?.kind === "database") {
      copy.row_order = originalId === pageId
        ? rowOrderAfter(databaseRows(pages, database.id), pageId, Date.now())
        : rowKey(original);
    }
    mutations.push({ type: "set", path: ["pages", copyId], value: copy });
  }
  return mutations;
}

export function runDuplicateNow(
  deps: Pick<PageOpsDeps, "document" | "platform" | "spacesRef" | "commit">,
  pageId: string,
  options: { block?: boolean; sameTitle?: boolean; toPersonal?: boolean } = {},
): string | null {
  const { document, platform, spacesRef, commit } = deps;
  if (!document || !platform) return null;
  const source = document.state.pages[pageId];
  if (!source) return null;
  const sourceScope = spaceOfPage(document.state.pages, pageId);
  const sourceSpace = sourceScope ? spacesRef.current[sourceScope] : undefined;
  /* Copying out to the member's own space is allowed even for viewers —
     they can already read every word; blocking the copy would be
     ceremonial. The copy is a new page, not a move, so the knowledge-base
     boundary (pages never move in or out) is untouched. */
  if (sourceSpace?.knowledgeBase && !options.toPersonal
      && (sourceSpace.knowledgeBase.homePageId === pageId || sourceSpace.knowledgeBase.archived || sourceSpace.role === "viewer")) return null;
  const now = new Date().toISOString();
  const author = platform.bootstrap.user.displayName;
  const idByOriginal = new Map<string, string>([[pageId, createId(source.kind === "database" ? "database" : "page")]]);
  for (const id of descendantPageIds(document.state.pages, pageId)) idByOriginal.set(id, createId("page"));

  const mutations = buildDuplicateTreeWrites(document.state.pages, pageId, idByOriginal, options, now, author);
  const rootCopyId = idByOriginal.get(pageId)!;
  const copyParentId = options.toPersonal ? null : (source.parent_id ?? null);
  const copySiblings = siblingsUnder(document.state.pages, copyParentId).sort(comparePages("manual"));
  const copyWrite = mutations.find((item) => item.type === "set" && item.path.length === 2 && item.path[0] === "pages" && item.path[1] === rootCopyId);
  if (copyWrite?.type === "set" && copyWrite.value && typeof copyWrite.value === "object") {
    const copyPage = copyWrite.value as NotePage;
    if (options.toPersonal) {
      copyPage.sidebar_order = nextSidebarOrder(copySiblings, Date.now());
    } else {
      const afterIndex = copySiblings.findIndex((item) => item.id === pageId) + 1;
      const plan = planSidebarReorder(copySiblings, copyPage, afterIndex > 0 ? afterIndex : copySiblings.length, {
        currentSort: "manual",
        now: Date.now(),
        canOrder: (candidateId) => canOrderPageIn(document.state.pages, spacesRef.current, candidateId),
      });
      if (plan) {
        copyPage.sidebar_order = plan.sidebar_order;
        if (plan.rewrite) {
          for (const [siblingId, order] of Object.entries(plan.rewrite)) {
            if (siblingId !== rootCopyId) mutations.push({ type: "set", path: ["pages", siblingId, "sidebar_order"], value: order });
          }
        }
      }
    }
  }
  // The copy's line goes right after the original's, in their parent. A
  // copy bound for the personal space has no parent there — skip the
  // back-reference entirely.
  const holder = !options.toPersonal && source.parent_id ? document.state.pages[source.parent_id] : undefined;
  const home = options.block !== false && holder?.kind === "document" && isLoadedPage(holder) ? linesFor(holder.block_tree, pageId)[0] : undefined;
  if (holder && home && isLoadedPage(holder)) {
    const siblings = orderedBlocks(holder.block_tree, home.parent_id);
    const next = siblings[siblings.findIndex((block) => block.id === home.id) + 1];
    const blockId = createId("block");
    mutations.push({
      type: "set",
      path: bodyPath(holder.id, blockId),
      value: { ...home, id: blockId, content: relinkContent(home.content, new Map([[pageId, rootCopyId]])), order: next ? (home.order + next.order) / 2 : home.order + BLOCK_ORDER_STEP },
    });
  }
  if (!source.parent_id || options.toPersonal) {
    const roots = [...document.state.roots];
    roots.splice(options.toPersonal ? roots.length : roots.indexOf(pageId) + 1, 0, rootCopyId);
    mutations.push({ type: "set", path: ["roots"], value: roots });
  }
  commit(mutations);
  return rootCopyId;
}

export async function runCopyPageTo(
  deps: Pick<PageOpsDeps, "document" | "platform">,
  pageId: string,
  parentId: string | null,
): Promise<string | null> {
  const { document, platform } = deps;
  if (!document || !platform) return null;
  const sourceSpace = spaceOfPage(document.state.pages, pageId);
  const targetSpace = parentId ? spaceOfPage(document.state.pages, parentId) : undefined;
  if (isMountScope(sourceSpace) || isMountScope(targetSpace)) {
    if (sourceSpace !== targetSpace) {
      throw new Error("暂不支持跨实例直接复制整棵页面树，请在同一空间内复制。");
    }
  }
  const body: Record<string, string> = { requestId: `copy-${uuid()}` };
  if (parentId) {
    body.parentId = parentId;
    if (targetSpace) body.spaceId = wireScopeOf(targetSpace);
  } else {
    body.spaceId = sourceSpace && isMountScope(sourceSpace) ? wireScopeOf(sourceSpace) : "personal";
  }
  const answer = await requestForScope<{ id: string }>(sourceSpace, `/api/v1/pages/${encodeURIComponent(pageId)}/copy`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  await document.refreshScope(targetSpace ?? sourceSpace ?? "personal");
  void document.loadPages(parentId ? [answer.id, parentId] : [answer.id]).catch(() => undefined);
  return answer.id;
}

function buildLocalMoveMutations(
  state: WorkspaceDocument["state"],
  spaces: Record<string, SpaceSummary>,
  localIds: readonly string[],
  targetSet: ReadonlySet<string>,
  parentId: string | null,
  resolvedOrders: ReadonlyMap<string, number | undefined>,
  options: MovePagesOptions,
  hasCrossing: boolean,
  now: number,
): WorkspaceMutation[] {
  const mutations: WorkspaceMutation[] = [];
  const reparentedLocal = new Set<string>();
  const nextParent = parentId ? state.pages[parentId] : null;
  for (let index = 0; index < localIds.length; index += 1) {
    const id = localIds[index];
    const page = state.pages[id];
    const reparented = (page.parent_id ?? null) !== parentId;
    if (reparented) {
      reparentedLocal.add(id);
      mutations.push({ type: "set", path: ["pages", id, "parent_id"], value: parentId });
      // Into a database, they become the newest rows in selection order.
      if (nextParent?.kind === "database") {
        mutations.push({ type: "set", path: ["pages", id, "row_order"], value: now + index });
      }
    }
    const order = resolvedOrders.get(id);
    if (order !== undefined && page.sidebar_order !== order) {
      mutations.push({ type: "set", path: ["pages", id, "sidebar_order"], value: order });
    }
  }
  if (options.rewriteOrders && !hasCrossing) {
    for (const [id, order] of Object.entries(options.rewriteOrders)) {
      if (targetSet.has(id)) continue;
      if (canOrderPageIn(state.pages, spaces, id) && state.pages[id]?.sidebar_order !== order) {
        mutations.push({ type: "set", path: ["pages", id, "sidebar_order"], value: order });
      }
    }
  }
  if (reparentedLocal.size) {
    const roots = state.roots.filter((id) => !reparentedLocal.has(id));
    const orderedReparented = localIds.filter((id) => reparentedLocal.has(id));
    mutations.push({ type: "set", path: ["roots"], value: parentId ? roots : [...roots, ...orderedReparented] });
  }
  return mutations;
}

/** Re-parents and/or reorders a batch of pages atomically in the sidebar
 *  tree. Normalizes parent+descendant selections so subtrees stay intact, and
 *  validates every target before writing. */
export function runMovePages(
  deps: Pick<PageOpsDeps, "document" | "platform" | "spacesRef" | "commit">,
  pageIds: readonly string[],
  parentId: string | null,
  options: MovePagesOptions = {},
): void {
  const { document, platform, spacesRef, commit } = deps;
  if (!document || !pageIds.length) return;
  const state = document.state;
  const targets = normalizeMovedPageIds(state.pages, pageIds);
  if (!targets.length) return;

  for (const id of targets) {
    const page = state.pages[id];
    if (!page || id === parentId) return;
    const sameParent = (page.parent_id ?? null) === parentId;
    if (sameParent) {
      if (!canOrderPageIn(state.pages, spacesRef.current, id)) return;
    } else {
      if (!canMovePageIn(state.pages, spacesRef.current, id, parentId)) return;
      if (parentId && descendantPageIds(state.pages, id).includes(parentId)) return;
    }
  }

  const allSameParent = targets.every((id) => (state.pages[id].parent_id ?? null) === parentId);
  if (allSameParent && !options.sidebarOrders && !options.rewriteOrders) return;

  const targetSet = new Set(targets);
  const now = Date.now();
  const baseNextOrder = nextSidebarOrder(
    siblingsUnder(state.pages, parentId).filter((item) => !targetSet.has(item.id)),
    now,
  );
  const targetSpace = parentId ? spaceOfPage(state.pages, parentId) : undefined;
  const crossingIds: string[] = [];
  const localIds: string[] = [];
  for (const id of targets) {
    const page = state.pages[id];
    const reparented = (page.parent_id ?? null) !== parentId;
    // Moving an owner's ordinary shared root within their personal tree
    // updates placement on both the personal pointer and shared root via
    // local workspace mutations without transferring the share space.
    const keepSharedRootLocal = isOwnedOrdinarySharedRoot(state.pages, spacesRef.current, id) && targetSpace === undefined;
    const crossing = reparented && !keepSharedRootLocal && spaceOfPage(state.pages, id) !== targetSpace;
    if (crossing) crossingIds.push(id);
    else localIds.push(id);
  }

  let fallbackIndex = 0;
  const resolvedOrders = new Map<string, number | undefined>();
  for (const id of targets) {
    const reparented = (state.pages[id].parent_id ?? null) !== parentId;
    const explicit = options.rewriteOrders?.[id] ?? options.sidebarOrders?.[id];
    if (explicit !== undefined) {
      resolvedOrders.set(id, explicit);
    } else if (reparented) {
      resolvedOrders.set(id, baseNextOrder + fallbackIndex * SIDEBAR_ORDER_STEP);
      fallbackIndex += 1;
    } else {
      resolvedOrders.set(id, undefined);
    }
  }

  if (localIds.length) {
    const mutations = buildLocalMoveMutations(
      state, spacesRef.current, localIds, targetSet, parentId, resolvedOrders, options, crossingIds.length > 0, now,
    );
    if (mutations.length) commit(mutations);
  }

  if (crossingIds.length) {
    const siblingRewrites = options.rewriteOrders
      ? Object.entries(options.rewriteOrders).filter(([id]) => !targetSet.has(id) && canOrderPageIn(state.pages, spacesRef.current, id))
      : [];
    void (async () => {
      for (const id of crossingIds) {
        const order = resolvedOrders.get(id);
        await document.transferPage(id, parentId, order !== undefined ? { sidebarOrder: order } : {});
      }
      if (siblingRewrites.length) {
        const writes: WorkspaceMutation[] = siblingRewrites
          .filter(([id, order]) => document.state.pages[id] && document.state.pages[id].sidebar_order !== order)
          .map(([id, order]) => ({ type: "set", path: ["pages", id, "sidebar_order"], value: order }));
        if (writes.length) commit(writes);
      }
    })().catch((error) => {
      if (platform) publishRecovery(platform.bootstrap.user.id, { message: error instanceof Error ? error.message : "页面移动失败。", writes: [] });
    });
  }
}

export function runApplyBlockMutations(
  deps: Pick<PageOpsDeps, "document" | "platform" | "commit">,
  pageId: string,
  mutations: BlockMutation[],
): void {
  const { document, platform, commit } = deps;
  if (!document || !platform || !mutations.length) return;
  const now = new Date().toISOString();
  commit([
    ...mutations.map((mutation) => mutation.action === "put" ? {
      type: "set" as const,
      path: ["pages", pageId, "block_tree", "by_id", mutation.block.id],
      value: mutation.block,
    } : {
      type: "delete" as const,
      path: ["pages", pageId, "block_tree", "by_id", mutation.blockId],
    }),
    { type: "set", path: ["pages", pageId, "updated_at"], value: now },
    { type: "set", path: ["pages", pageId, "updated_by"], value: platform.bootstrap.user.displayName },
  ]);
}
