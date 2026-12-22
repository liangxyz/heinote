import type app from "../../schema";
import { createId } from "../core/ids";
import { loadedBodies, pageName } from "../core/block-tree";
import { embedFromUrl, normalizeEmbed } from "../core/embeds";
import { inlineFromText, isKeptLink, MENTION_CHAR, normalizeInlineContent, normalizeMention } from "../core/inline-content";
import { inTrash, isPurging } from "../core/page-tree";
import type { Block, DatabaseConfig, DatabaseView, InlineContent, NotePage, StoredFile } from "../core/types";
import { OPTION_COLOR_SET, TITLE_COLUMN } from "../features/database/database-model";
import { composeTree, routeTransaction, type Composite, type ShowInPlace } from "../features/editor/composite";
import { withoutEmptyPages, type EditorTransaction } from "../features/editor/editor-commands";
import type { WorkspaceDocument, WorkspaceMutation } from "../platform/workspace-document";
import type { PagePatch, WorkspaceContextValue } from "./workspace-context";
import { pagePatchMutations } from "./page-mutations";

/** A refusal in the command's own words: the SDK answers its `code`, which
 *  agents branch on, and its message. */
export function refuse(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

/** The window, once HeiNote has opened in it. */
export interface CommandHost {
  /** Its workspace's actions, as the provider has them now. */
  workspace: WorkspaceContextValue;
  document: WorkspaceDocument;
  /** Who is signed in: the name pages are stamped with. */
  author: string;
  /** The page open in the window, or "". */
  selectedPageId: string;
}

/** The window's operations as schema.ts declares them, each handed its
 *  input typed and checked by the SDK. */
export type HeiNoteCommands = Parameters<typeof app.commands>[0];

export type OpenedHost = () => Promise<CommandHost>;

/** What createBlock and updateBlock both take: a paragraph's words and
 *  fields (schema.ts `paragraph`). */
export type ParagraphInput = Omit<Parameters<NonNullable<HeiNoteCommands["createBlock"]>>[0], "page_id" | "before_id" | "after_id" | "parent_block_id">;

/** How long a command waits for HeiNote to open in a window just started. */
export const OPEN_WAIT_MS = 15_000;

export const pause = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });

/* ── Reading the workspace ─────────────────────────────────────────────── */

export const pagesOf = (host: CommandHost) => host.document.state.pages;

export const describe = (page: NotePage) => `“${pageName(page) || "Untitled"}”`;

/** A page by id — the open page when none is given. */
export function pageOf(host: CommandHost, id: string | undefined, options: { trash?: boolean } = {}): NotePage {
  const pageId = id ?? host.selectedPageId;
  if (!pageId) refuse("not_found", "No page is open in the window: name one with page_id (find_pages finds it).");
  const page = pagesOf(host)[pageId];
  if (!page || isPurging(pagesOf(host), page.id)) refuse("not_found", `There is no page ${pageId} in this person's HeiNote.`);
  if (!options.trash && inTrash(pagesOf(host), page.id)) {
    refuse("in_trash", `${describe(page)} is in the trash: restore_page brings it back first.`);
  }
  return page;
}

/** A page this person may change — not one of a space where they can only
 *  view. */
export function writablePage(host: CommandHost, id: string | undefined, options: { trash?: boolean } = {}): NotePage {
  const page = pageOf(host, id, options);
  if (!host.workspace.canEdit(page.id)) refuse("read_only", `${describe(page)} is in a space where this person can only view.`);
  return page;
}

export function documentPage(host: CommandHost, id: string | undefined): NotePage {
  const page = writablePage(host, id);
  if (page.kind !== "document") refuse("bad_request", `${describe(page)} is a database: its rows are pages of their own, and its properties and views are changed with the database commands.`);
  return page;
}

export function databasePage(host: CommandHost, id: string | undefined, write = true): { page: NotePage; config: DatabaseConfig } {
  const page = write ? writablePage(host, id) : pageOf(host, id);
  if (page.kind !== "database" || !page.database) refuse("bad_request", `${describe(page)} is not a database.`);
  return { page, config: page.database };
}

/** What a page is, in a few words agents can act on. */
export function summary(pages: Record<string, NotePage>, page: NotePage) {
  return {
    id: page.id,
    name: pageName(page),
    kind: page.kind,
    parent_id: page.parent_id,
    ...(page.icon ? { icon: page.icon } : {}),
    ...(page.icon_image ? { icon_image: true } : {}),
    ...(inTrash(pages, page.id) ? { in_trash: true } : {}),
    updated_at: page.updated_at,
  };
}

/* ── Changing it ───────────────────────────────────────────────────────── */

/** One change of an agent's: a step of the window's undo of its own, then
 *  saved — the answer says it is stored, or that it is not yet. */
export async function change<T>(host: CommandHost, run: () => T): Promise<T> {
  host.workspace.checkpointHistory();
  let result: T;
  try {
    result = run();
  } finally {
    host.workspace.checkpointHistory();
  }
  try {
    await host.document.flush();
  } catch {
    refuse("not_saved", "HeiNote made the change in the window but could not save it yet: it stays queued there and is saved once the server takes it.");
  }
  return result;
}

/** What is drawn in place in a page — the blocks this person may write in,
 *  as the editor composes them for them. */
export function showInPlaceFor(host: CommandHost): ShowInPlace {
  return (_row, target) => host.workspace.canEdit(target.id);
}

/** A page's tree as the editor draws and edits it: its paragraphs, with the
 *  blocks shown in place among them (composite.ts). */
export function composed(host: CommandHost, page: NotePage, showInPlace = showInPlaceFor(host)): Composite {
  const pages = pagesOf(host);
  return composeTree(pages, pages[page.id] ?? page, showInPlace);
}

/** The mutations updatePage would make for `patch` on `pageId` — for
 *  several pages written in one commit, as a relation's two sides are. */
export const pageMutations = (host: CommandHost, pageId: string, patch: PagePatch): WorkspaceMutation[] =>
  pagePatchMutations(pagesOf(host), host.author, pageId, patch);

/** The database a relation property links rows to. */
export function relationTargetPage(host: CommandHost, property: { relation_database?: string }): NotePage {
  const target = property.relation_database ? pagesOf(host)[property.relation_database] : undefined;
  if (!target) refuse("not_found", "The relation's target database is gone or out of reach.");
  if (target.kind !== "database" || !target.database) refuse("bad_request", "A relation's target is a database page.");
  if (inTrash(pagesOf(host), target.id)) refuse("in_trash", "The relation's target database is in the trash.");
  return target;
}

/** What the editor did to a page's tree, written to the pages holding each
 *  node — the editor's own write (DocumentEditor `write`). */
export function writeTree(host: CommandHost, page: NotePage, edit: EditorTransaction | null, options: { extra?: WorkspaceMutation[] } = {}): EditorTransaction {
  if (!edit) refuse("bad_request", "That change cannot be made to those paragraphs.");
  const pages = pagesOf(host);
  const current = composed(host, page);
  const transaction = withoutEmptyPages(current.tree, edit, () => createId("block"));
  host.workspace.commitWrites([...(options.extra ?? []), ...routeTransaction(current, pages, transaction, {
    author: host.author,
    now: new Date().toISOString(),
    newId: () => createId("block"),
  })]);
  return transaction;
}

export function blockIn(tree: Composite["tree"], id: string): Block {
  const block = Object.hasOwn(tree.by_id, id) ? tree.by_id[id] : undefined;
  if (!block) refuse("not_found", `There is no paragraph ${id} in this page (or a block shown in it).`);
  return block;
}

export function blockIds(tree: Composite["tree"], ids: string[]): string[] {
  if (!ids.length || new Set(ids).size !== ids.length) refuse("bad_request", "block_ids lists distinct paragraphs, at least one.");
  ids.forEach((id) => blockIn(tree, id));
  return ids;
}

/* ── Paragraphs as agents write them ───────────────────────────────────── */

/** Rich words from `text` or `content`: links only to the web or a page,
 *  mentions only of pages this person has. */
function richContent(host: CommandHost, input: ParagraphInput): InlineContent | undefined {
  if (input.text !== undefined && input.content !== undefined) refuse("bad_request", "Give text or content, not both.");
  if (input.text !== undefined) return inlineFromText(input.text);
  if (input.content === undefined) return undefined;
  for (const run of input.content) {
    if (run.mention && !normalizeMention(run.mention)) refuse("bad_request", "A mention is a page's (kind page, page_id) or a day's (kind date, date YYYY-MM-DD).");
    if (run.marks?.link && !isKeptLink(run.marks.link)) refuse("bad_request", "A link goes to an http(s) address, mailto: address, or a page (#<page id>).");
    if (run.mention?.kind === "page") pageOf(host, run.mention.page_id, { trash: true });
  }
  return normalizeInlineContent(input.content);
}

/** The bytes of a file paragraph this person has, or of the first picture
 *  among a paragraph's words, to use again. */
export function fileOf(host: CommandHost, blockId: string): StoredFile {
  for (const page of loadedBodies(pagesOf(host))) {
    const block = page.block_tree.by_id[blockId];
    const picture = block?.content.find((run) => run.mention?.kind === "image")?.mention;
    const file = block?.file ?? (picture?.kind === "image" ? picture.file : undefined);
    if (file) return structuredClone(file);
  }
  return refuse("not_found", "source_file_block_id names no file paragraph, nor a paragraph holding a picture, in this person's HeiNote: new bytes are added in HeiNote itself.");
}

/** A paragraph with what an agent asked of it, held to what the editor can
 *  make: a page row needs its page, media its bytes, a card its address. */
export function shaped(host: CommandHost, input: ParagraphInput, original: Block): Block {
  if (original.kind === "page") refuse("bad_request", "That is a block shown in place: its name and icon are its page's (update_page), and it folds with expanded.");
  const next: Block = { ...original };
  const rich = richContent(host, input);
  if (rich !== undefined) next.content = rich;
  for (const key of ["kind", "checked", "language", "color", "icon", "width", "align"] as const) {
    if (input[key] !== undefined) Object.assign(next, { [key]: input[key] });
  }
  // A to-do has its tick, ticked or not; nothing else has one (editor-commands
  // `convertBlock`).
  if (next.kind === "todo") next.checked = next.checked ?? false;
  else delete next.checked;
  // A link to a page goes at the end of the words: alone, the line stands
  // for the page.
  if (input.target_page_id !== undefined) {
    next.content = [...next.content, { text: MENTION_CHAR, mention: { kind: "page", page_id: pageOf(host, input.target_page_id).id } }];
  }
  if (input.source_file_block_id !== undefined) {
    const file = fileOf(host, input.source_file_block_id);
    // A file paragraph's bytes are the paragraph; a picture stands at the
    // end of any other's words.
    if (next.kind === "file") next.file = file;
    else if (file.type.startsWith("image/")) next.content = [...next.content, { text: MENTION_CHAR, mention: { kind: "image", file } }];
    else refuse("bad_request", "That is a file, not a picture: it goes in a paragraph of kind file.");
  }
  if (next.kind === "file" && !next.file) refuse("bad_request", "A file paragraph reuses the bytes of one already in HeiNote: source_file_block_id.");
  // A card is its link: a YouTube video or a post on X. Its words are read
  // by the first editor who sees it (EmbedBlock), not here.
  if (input.embed_url !== undefined) {
    if (input.kind !== undefined && input.kind !== "embed") refuse("bad_request", "embed_url makes a card: leave kind out, or make it embed.");
    const embed = embedFromUrl(input.embed_url);
    if (!embed) refuse("bad_request", "embed_url is a YouTube video or a post on X.");
    next.kind = "embed";
    next.embed = embed;
  }
  if (next.kind === "embed") {
    if (!normalizeEmbed(next.embed)) refuse("bad_request", "A card needs embed_url: a YouTube video or a post on X.");
    // As a line the editor turns into its card: the words and a line's
    // settings go (editor-commands `embedLink`).
    next.content = [];
    delete next.checked;
    delete next.language;
    delete next.icon;
    delete next.color;
  } else {
    delete next.embed;
  }
  return next;
}

/* ── Databases ─────────────────────────────────────────────────────────── */

export function propertyIn(config: DatabaseConfig, id: string, options: { title?: boolean } = {}): string {
  if (options.title && id === TITLE_COLUMN) return TITLE_COLUMN;
  if (!config.properties.some((property) => property.id === id)) {
    refuse("not_found", `No property ${id} in this database: its properties are ${JSON.stringify(config.properties.map(({ id: pid, name, type }) => ({ id: pid, name, type })))}.`);
  }
  return id;
}

export function viewIn(config: DatabaseConfig, id: string | undefined): DatabaseView {
  if (id === undefined) return config.views[0];
  const view = config.views.find((candidate) => candidate.id === id);
  if (!view) refuse("not_found", `No view ${id} in this database: its views are ${JSON.stringify(config.views.map(({ id: vid, name, kind }) => ({ id: vid, name, kind })))}.`);
  return view;
}

/** Select and multi-select options as a list of distinct names. */
export function withOptions(config: DatabaseConfig, propertyId: string, options: string[] | undefined): DatabaseConfig {
  if (options === undefined) return config;
  const property = config.properties.find((candidate) => candidate.id === propertyId);
  if (property?.type !== "select" && property?.type !== "multi_select") refuse("bad_request", "Only a Select or Multi-select property takes options here; a Status's options are edited in HeiNote.");
  return { ...config, properties: config.properties.map((candidate) => candidate.id === propertyId ? { ...candidate, options: [...new Set(options)] } : candidate) };
}

/** Option colours by option name — each "default" or one of the nine, an
 *  unknown colour read as "default", a colour for no option refused:
 *  colouring nothing would say the name was typed wrong. */
export function withOptionColors(config: DatabaseConfig, propertyId: string, colors: Record<string, unknown> | undefined): DatabaseConfig {
  if (colors === undefined) return config;
  const property = config.properties.find((candidate) => candidate.id === propertyId);
  if (property?.type !== "select" && property?.type !== "multi_select") refuse("bad_request", "Only a Select or Multi-select property takes option colours.");
  const known = OPTION_COLOR_SET;
  const next: Record<string, string> = {};
  for (const [name, color] of Object.entries(colors)) {
    if (!(property.options ?? []).includes(name)) refuse("bad_request", `No option ${JSON.stringify(name)} to colour: the options are ${JSON.stringify(property.options ?? [])}.`);
    next[name] = typeof color === "string" && known.has(color) ? color : "default";
  }
  return { ...config, properties: config.properties.map((candidate) => candidate.id === propertyId ? { ...candidate, option_colors: next } : candidate) };
}

/** A row's values as agents read them. */
export function rowSummary(pages: Record<string, NotePage>, row: NotePage) {
  const images = Object.fromEntries(Object.entries(row.property_files ?? {}).map(([key, files]) => [key, (files ?? []).map((file) => file.name)]));
  return {
    ...summary(pages, row),
    properties: row.properties ?? {},
    ...(Object.keys(images).length ? { images } : {}),
  };
}
