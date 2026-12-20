import { createId } from "../core/ids";
import { isLoadedPage, linesFor, orderedBlocks, withLineLink } from "../core/block-tree";
import { inlineFromText } from "../core/inline-content";
import { descendantPageIds, inTrash, isPurging } from "../core/page-tree";
import { versionList } from "../core/versions";
import type { DatabaseView } from "../core/types";
import { databaseRows, newDatabaseConfig, viewRows } from "../features/database/database-model";
import { blockTreeToMarkdown } from "../features/editor/adapters";
import { composeTree } from "../features/editor/composite";
import { backlinksTo } from "../features/editor/mentions";
import { quickFind } from "../features/quickfind/QuickFind";
import type { WorkspaceMutation } from "../platform/workspace-document";
import type { PagePatch } from "./workspace-context";
import {
  change,
  databasePage,
  describe,
  pageOf,
  pagesOf,
  refuse,
  rowSummary,
  summary,
  viewIn,
  writablePage,
  type HeiNoteCommands,
  type OpenedHost,
} from "./commands-shared";

type PageCommandKeys =
  | "findPages"
  | "exportMarkdown"
  | "getBacklinks"
  | "listRows"
  | "listVersions"
  | "createPage"
  | "updatePage"
  | "movePage"
  | "duplicatePage"
  | "archivePage"
  | "restorePage"
  | "deletePage"
  | "setFavorite"
  | "checkpointPage"
  | "restoreVersion"
  | "setPreferences";

type PageCommands = Pick<HeiNoteCommands, PageCommandKeys>;

async function handleFindPages(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["findPages"]>>[0]) {
  const h = await opened();
  const pages = pagesOf(h);
  return {
    pages: quickFind(pages, input.query ?? "").map((hit) => ({
      ...summary(pages, hit.page),
      place: hit.crumb,
      ...(hit.excerpt ? { excerpt: hit.excerpt } : {}),
    })),
  };
}

async function handleExportMarkdown(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["exportMarkdown"]>>[0]) {
  const h = await opened();
  const page = pageOf(h, input.page_id, { trash: true });
  let drawn = page;
  if (input.version_id !== undefined) {
    const version = versionList(h.document.state.versions[page.id]).find((candidate) => candidate.id === input.version_id);
    if (!version) refuse("not_found", `${describe(page)} keeps no version ${input.version_id}: list_versions lists the ones it keeps.`);
    drawn = version.snapshot;
  }
  // Read, a page shows every block in it, as a reader sees it.
  const tree = composeTree(pagesOf(h), drawn, () => true).tree;
  return {
    page: summary(pagesOf(h), page),
    ...(input.version_id !== undefined ? { version_id: input.version_id } : {}),
    markdown: blockTreeToMarkdown(tree, (pageId) => pagesOf(h)[pageId]?.title ?? ""),
  };
}

async function handleGetBacklinks(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["getBacklinks"]>>[0]) {
  const h = await opened();
  const pages = pagesOf(h);
  const page = pageOf(h, input.page_id, { trash: true });
  return { page_id: page.id, pages: backlinksTo(pages, page).map((linking) => summary(pages, linking)) };
}

async function handleListRows(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["listRows"]>>[0]) {
  const h = await opened();
  const pages = pagesOf(h);
  const { page, config } = databasePage(h, input.page_id, false);
  const view = viewIn(config, input.view_id);
  // filters passed here ride over the view's own — saved or not.
  const actual: DatabaseView = input.filters === undefined ? view : { ...view, filter: undefined, filters: input.filters };
  // A relation sorts by the first linked page's title.
  const rows = viewRows(databaseRows(pages, page.id), actual, config.properties, input.search ?? "", (pageId) => pages[pageId]?.title);
  const at = input.after === undefined ? -1 : rows.findIndex((row) => row.id === input.after);
  if (input.after !== undefined && at < 0) refuse("not_found", "That cursor is no longer a row of this view: list again from the start.");
  const shown = rows.slice(at + 1, at + 1 + input.limit);
  return {
    database_id: page.id,
    view: { id: view.id, name: view.name, kind: view.kind },
    rows: shown.map((row) => rowSummary(pages, row)),
    next_cursor: at + 1 + shown.length < rows.length ? shown.at(-1)?.id ?? null : null,
  };
}

async function handleListVersions(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["listVersions"]>>[0]) {
  const h = await opened();
  const page = pageOf(h, input.page_id, { trash: true });
  return {
    page_id: page.id,
    versions: versionList(h.document.state.versions[page.id]).map((version) => ({
      id: version.id,
      summary: version.summary,
      author: version.author_name,
      created_at: version.created_at,
    })),
  };
}

async function handleCreatePage(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["createPage"]>>[0]) {
  const h = await opened();
  const parent = input.parent_id === undefined ? null : writablePage(h, input.parent_id);
  const { kind } = input;
  if (input.view !== undefined && kind !== "database") refuse("bad_request", "view is a database's first view: give kind database.");
  if ((input.expanded !== undefined || input.locked !== undefined) && parent?.kind !== "document") refuse("bad_request", "expanded and locked are a page's link's in the page that holds it: give parent_id, a document.");
  if (input.text && kind === "app") refuse("bad_request", "An app has no body: set its source with the app commands, not text.");
  const firstViewId = kind === "database" ? createId("view") : "";
  return change(h, () => {
    const id = h.workspace.createPage(parent?.id ?? null, kind, {
      select: false,
      block: parent?.kind === "document",
      title: input.title,
      ...(kind === "database"
        ? { database: newDatabaseConfig(input.view ?? "table", firstViewId, () => createId("property")) }
        : {}),
    });
    if (!id) refuse("not_ready", "HeiNote is still opening in this window: try again in a moment.");
    if (input.icon) h.workspace.updatePage(id, { icon: input.icon });
    const made = pagesOf(h)[id];
    if (input.text && isLoadedPage(made)) {
      const first = orderedBlocks(made.block_tree)[0];
      if (first) h.workspace.applyBlockMutations(id, [{ action: "put", block: { ...first, content: inlineFromText(input.text) } }]);
    }
    if ((input.expanded || input.locked) && parent) {
      const row = linesFor(pagesOf(h)[parent.id]?.block_tree, id)[0];
      if (row) h.workspace.applyBlockMutations(parent.id, [{ action: "put", block: withLineLink(row, (link) => ({
        ...link,
        ...(input.expanded ? { expanded: true } : {}),
        ...(input.locked ? { locked: true } : {}),
        /* An expanded, locked database link is the linked view a person
           makes: it pins the view it was made with. */
        ...(input.expanded && input.locked && kind === "database" ? { view: firstViewId } : {}),
      })) }]);
    }
    return { page: summary(pagesOf(h), pagesOf(h)[id]) };
  });
}

async function handleUpdatePage(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["updatePage"]>>[0]) {
  const h = await opened();
  const page = writablePage(h, input.page_id);
  const patch: PagePatch = {};
  if (input.title !== undefined) patch.title = input.title;
  if (input.icon !== undefined) patch.icon = input.icon;
  if (input.cover !== undefined) {
    patch.cover = input.cover || undefined;
    // A cover chosen replaces a picture uploaded as the cover, which
    // would otherwise still be drawn over it — as the cover picker does.
    if (page.cover_image !== undefined) patch.cover_image = undefined;
  }
  if (input.full_width !== undefined) patch.full_width = input.full_width || undefined;
  if (input.font !== undefined) patch.font = input.font === "default" ? undefined : input.font;
  if (!Object.keys(patch).length) refuse("bad_request", "Say what to change: title, icon, cover, full_width or font.");
  return change(h, () => {
    h.workspace.updatePage(page.id, patch);
    return { page: summary(pagesOf(h), pagesOf(h)[page.id]) };
  });
}

async function handleMovePage(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["movePage"]>>[0]) {
  const h = await opened();
  const page = writablePage(h, input.page_id);
  if ((input.parent_id !== undefined) === (input.top_level === true)) refuse("bad_request", "Give parent_id, or top_level: true — one of them.");
  const target = input.parent_id === undefined ? null : pageOf(h, input.parent_id).id;
  if ((page.parent_id ?? null) === target) return { page: summary(pagesOf(h), page) };
  if (!h.workspace.canMovePage(page.id, target)) {
    refuse("bad_request", "It cannot go there: never into itself or a page inside it, a database or the trash; a shared page stays where it is shared, and cross-space moves are only allowed between spaces you own.");
  }
  return change(h, () => {
    h.workspace.movePage(page.id, target);
    return { page: summary(pagesOf(h), pagesOf(h)[page.id]) };
  });
}

async function handleDuplicatePage(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["duplicatePage"]>>[0]) {
  const h = await opened();
  const page = writablePage(h, input.page_id);
  return change(h, () => {
    const copy = h.workspace.duplicatePage(page.id);
    if (!copy) refuse("not_ready", "HeiNote is still opening in this window: try again in a moment.");
    return { page: summary(pagesOf(h), pagesOf(h)[copy]) };
  });
}

async function handleArchivePage(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["archivePage"]>>[0]) {
  const h = await opened();
  const page = writablePage(h, input.page_id);
  if (!h.workspace.canTrashPage(page.id)) refuse("read_only", `${describe(page)} is shared: only its owner moves it to the trash.`);
  return change(h, () => {
    h.workspace.archivePage(page.id);
    return { page_id: page.id, in_trash: true };
  });
}

async function handleRestorePage(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["restorePage"]>>[0]) {
  const h = await opened();
  const page = writablePage(h, input.page_id, { trash: true });
  if (!page.archived) {
    refuse("bad_request", inTrash(pagesOf(h), page.id)
      ? `${describe(page)} is in the trash with a page above it: restore that page.`
      : `${describe(page)} is not in the trash.`);
  }
  if (!h.workspace.canRestorePage(page.id)) refuse("read_only", `${describe(page)} is shared: only its owner restores it from the trash.`);
  return change(h, () => {
    h.workspace.restorePage(page.id, { select: false });
    return { page: summary(pagesOf(h), pagesOf(h)[page.id]) };
  });
}

async function handleDeletePage(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["deletePage"]>>[0]) {
  const h = await opened();
  const page = writablePage(h, input.page_id, { trash: true });
  if (!page.archived || isPurging(pagesOf(h), page.id)) refuse("bad_request", `${describe(page)} is not in the trash: only a page in the trash is deleted for good (archive_page first).`);
  if (!h.workspace.canDeletePage(page.id)) refuse("read_only", "Only a knowledge base owner or administrator can permanently delete its pages.");
  const pages = pagesOf(h);
  const gone = [page.id, ...descendantPageIds(pages, page.id)];
  return change(h, async () => {
    await h.workspace.deletePage(page.id);
    return { deleted_page_ids: gone };
  });
}

async function handleSetFavorite(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["setFavorite"]>>[0]) {
  const h = await opened();
  const page = pageOf(h, input.page_id);
  const { favorite } = input;
  if (h.workspace.isFavorite(page.id) === favorite) return { page_id: page.id, favorite };
  return change(h, () => {
    h.workspace.toggleFavorite(page.id);
    return { page_id: page.id, favorite };
  });
}

async function handleCheckpointPage(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["checkpointPage"]>>[0]) {
  const h = await opened();
  const page = writablePage(h, input.page_id);
  const summaryText = input.summary?.trim() || (input.pinned ? "手动保存" : "Checkpoint");
  if (input.pinned) {
    try {
      const saved = await h.workspace.savePinnedVersion(page.id, summaryText);
      return { page_id: page.id, version_id: saved.id };
    } catch (error) {
      refuse("pinned_limit_reached", error instanceof Error ? error.message : "无法保存固定版本。");
    }
  }
  return change(h, () => {
    if (!h.workspace.checkpointPage(page.id, summaryText)) refuse("too_large", `${describe(page)} is too large for a checkpoint: its history keeps at most 10 MiB.`);
    const newest = versionList(h.document.state.versions[page.id]).at(-1);
    return { page_id: page.id, version_id: newest?.id ?? null };
  });
}

async function handleRestoreVersion(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["restoreVersion"]>>[0]) {
  const h = await opened();
  const page = writablePage(h, input.page_id);
  const version = versionList(h.document.state.versions[page.id]).find((candidate) => candidate.id === input.version_id);
  if (!version) refuse("not_found", `${describe(page)} keeps no version ${input.version_id}: list_versions lists the ones it keeps.`);
  return change(h, () => {
    h.workspace.restoreVersion(page.id, version);
    return { page: summary(pagesOf(h), pagesOf(h)[page.id]), restored_version_id: version.id };
  });
}

async function handleSetPreferences(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["setPreferences"]>>[0]) {
  const h = await opened();
  const writes: WorkspaceMutation[] = (["theme", "sidebar_view", "sidebar_sort", "sidebar_collapsed"] as const)
    .filter((field) => input[field] !== undefined)
    .map((field) => ({ type: "set", path: ["preferences", field], value: input[field] }));
  if ((input.database_id !== undefined) !== (input.view_id !== undefined)) refuse("bad_request", "A database's view is database_id with view_id.");
  if (input.database_id !== undefined) {
    const { page, config } = databasePage(h, input.database_id, false);
    const view = viewIn(config, input.view_id);
    writes.push({ type: "set", path: ["preferences", "database_views"], value: { ...h.document.state.preferences.database_views, [page.id]: view.id } });
  }
  if (!writes.length) refuse("bad_request", "Say what to change.");
  return change(h, () => {
    h.workspace.commitWrites(writes);
    const { preferences } = h.document.state;
    return {
      theme: preferences.theme,
      sidebar_view: preferences.sidebar_view,
      sidebar_sort: preferences.sidebar_sort,
      sidebar_collapsed: preferences.sidebar_collapsed,
      ...(input.database_id !== undefined ? { database_views: preferences.database_views } : {}),
    };
  });
}

export function pageCommands(opened: OpenedHost): PageCommands {
  return {
    findPages: (input) => handleFindPages(opened, input),
    exportMarkdown: (input) => handleExportMarkdown(opened, input),
    getBacklinks: (input) => handleGetBacklinks(opened, input),
    listRows: (input) => handleListRows(opened, input),
    listVersions: (input) => handleListVersions(opened, input),
    createPage: (input) => handleCreatePage(opened, input),
    updatePage: (input) => handleUpdatePage(opened, input),
    movePage: (input) => handleMovePage(opened, input),
    duplicatePage: (input) => handleDuplicatePage(opened, input),
    archivePage: (input) => handleArchivePage(opened, input),
    restorePage: (input) => handleRestorePage(opened, input),
    deletePage: (input) => handleDeletePage(opened, input),
    setFavorite: (input) => handleSetFavorite(opened, input),
    checkpointPage: (input) => handleCheckpointPage(opened, input),
    restoreVersion: (input) => handleRestoreVersion(opened, input),
    setPreferences: (input) => handleSetPreferences(opened, input),
  };
}
