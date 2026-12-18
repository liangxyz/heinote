import type { Express, Request } from "express";
import { z } from "zod";
import { COLOR_NAMES } from "../schema.ts";
import { linkifyContent } from "../src/core/autolink.ts";
import { blocksInOrder, createBlock, newPage, normalizeBlockTree, normalizePage } from "../src/core/block-tree.ts";
import { blockTreeToMarkdown, readableDescriber } from "../src/core/export-markdown.ts";
import { isImageType } from "../src/core/files.ts";
import { inlineFromText, inlinePlainText, MENTION_CHAR, sliceInlineContent } from "../src/core/inline-content.ts";
import { contentOfRuns } from "../src/core/stored-runs.ts";
import { titleRuns } from "../src/core/title.ts";
import {
  isTodoColor,
  localDateKey,
  normalizeLinkedPageIds,
  normalizeTodoColor,
  normalizeTodoColorLabels,
  TODO_COLOR_LABEL_MAX_LENGTH,
} from "../src/core/todos.ts";
import type { Block, BlockTree, ColorName, InlineContent, LoadedNotePage, StoredFile } from "../src/core/types.ts";
import { checkedStoredFile, storedFileSchema } from "./agent-files.ts";
import { agentMarkdownToBlockTree } from "./agent-markdown.ts";
import { asAuthor, fail, id, type Actor, type Row, type Store } from "./store.ts";
import { recordTokenEvent } from "./token-identity.ts";

export interface TodoLinkedPageDto {
  pageId: string;
  title: string;
  icon: string;
  status: "active" | "trashed" | "deleted";
}

export interface TodoDto {
  id: string;
  title: string;
  titleContent: InlineContent;
  note: string;
  noteMarkdown: string;
  blockTree: BlockTree;
  attachments: StoredFile[];
  pinned: boolean;
  order: number;
  color: ColorName | null;
  linkedPageIds: string[];
  linkedPages: TodoLinkedPageDto[];
  completed: boolean;
  completedAt: string | null;
  archived: boolean;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TodoDaySummary {
  date: string;
  count: number;
}

export interface TodoCounts {
  active: number;
  completed: number;
  trashed: number;
}

export interface TodoListResponse {
  todos: TodoDto[];
  counts: TodoCounts;
  days: TodoDaySummary[];
  colorLabels: Partial<Record<ColorName, string>>;
}

export interface ListPersonalTodosOptions {
  space?: string;
  status?: "active" | "completed" | "all" | "trashed";
  date?: string;
  from?: string;
  to?: string;
  pageId?: string;
  color?: ColorName | "none";
  q?: string;
  tzOffset?: number;
  limit?: number;
}

const currentTime = () => new Date().toISOString();
const fold = (text: string) => text.normalize("NFKC").toLowerCase();
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function requirePersonalScope(store: Store, who: Actor, write: boolean, requestedSpace?: string): string {
  if (requestedSpace !== undefined && requestedSpace !== "personal") {
    fail(400, "待办仅支持个人空间。", "bad_request");
  }
  return store.scope(who, "personal", write);
}

function parseIsoTimestamp(raw: string): string {
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) fail(400, "时间格式无效，请提供合法的 ISO 时间。", "bad_request");
  return new Date(ms).toISOString();
}

const todoFileHref = (file: StoredFile) => `/api/v1/files/personal?path=${encodeURIComponent(file.path)}`;

function trimTitleContent(content: InlineContent): InlineContent {
  const normalized = titleRuns(content);
  const plain = inlinePlainText(normalized);
  const start = plain.length - plain.trimStart().length;
  const end = plain.trimEnd().length;
  if (start >= end) return [];
  return titleRuns(sliceInlineContent(normalized, start, end));
}

function titleContentOfRow(row: Row): InlineContent {
  const fromRuns = titleRuns(contentOfRuns(row.title_content));
  if (fromRuns.length) return fromRuns;
  if (typeof row.title === "string" && row.title) return titleRuns(inlineFromText(row.title));
  return [];
}

function titleOfRow(row: Row): string {
  const runs = titleContentOfRow(row);
  return inlinePlainText(runs) || (typeof row.title === "string" ? row.title : "");
}

function pageTitleResolver(store: Store, who: Actor): (pageId: string) => string {
  const cache = new Map<string, string>();
  return (pageId: string) => {
    if (cache.has(pageId)) return cache.get(pageId)!;
    const record = store.pageRecord(who, pageId);
    const runs = Array.isArray(record?.title_content) ? (record.title_content as Array<{ text?: string }>) : [];
    const title = runs.map((run) => run.text ?? "").join("");
    cache.set(pageId, title);
    return title;
  };
}

function findAccessiblePage(store: Store, who: Actor, pageId: string): { scope: string; record: Row } | undefined {
  const personalScope = `user:${who.user.id}`;
  if (store.scopeAllowed(who, "personal")) {
    const own = store.record(personalScope, "pages", pageId);
    if (own) return { scope: personalScope, record: own };
  }
  for (const member of store.all("SELECT space_id FROM members WHERE user_id=?", who.user.id)) {
    const scope = String(member.space_id);
    if (!store.scopeAllowed(who, scope)) continue;
    const found = store.record(scope, "pages", pageId);
    if (found) return { scope, record: found };
  }
  return undefined;
}

function validateLinkedPageIds(
  store: Store,
  who: Actor,
  rawIds: readonly string[],
  allowedExistingIds?: ReadonlySet<string>,
): string[] {
  const uniqueIds = normalizeLinkedPageIds(rawIds);
  if (uniqueIds.length > 30) fail(400, "单条待办最多关联 30 篇页面。", "bad_request");
  for (const pageId of uniqueIds) {
    if (allowedExistingIds?.has(pageId)) continue;
    const found = findAccessiblePage(store, who, pageId);
    if (!found || found.record.kind === "memo" || found.record.kind === "todo" || found.record.purging) {
      fail(400, "关联页面不存在或不可引用。", "bad_request");
    }
    const trash = store.pageTrashState(found.scope, pageId);
    if (trash.purging) fail(400, "关联页面正在清理，无法引用。", "bad_request");
  }
  return uniqueIds;
}

function createLinkedPageResolver(store: Store, who: Actor): (pageIds: readonly string[]) => TodoLinkedPageDto[] {
  const cache = new Map<string, TodoLinkedPageDto>();
  const resolveOne = (pageId: string): TodoLinkedPageDto => {
    const cached = cache.get(pageId);
    if (cached) return cached;
    const found = findAccessiblePage(store, who, pageId);
    let dto: TodoLinkedPageDto;
    if (!found || found.record.kind === "memo" || found.record.kind === "todo" || found.record.purging) {
      dto = { pageId, title: "已删除页面", icon: "", status: "deleted" };
    } else {
      const trash = store.pageTrashState(found.scope, pageId);
      if (trash.purging) {
        dto = { pageId, title: "已删除页面", icon: "", status: "deleted" };
      } else {
        dto = {
          pageId,
          title: titleOfRow(found.record) || "Untitled",
          icon: typeof found.record.icon === "string" ? found.record.icon : "",
          status: trash.archived ? "trashed" : "active",
        };
      }
    }
    cache.set(pageId, dto);
    return dto;
  };
  return (pageIds) => normalizeLinkedPageIds(pageIds).map(resolveOne);
}

function hasTodoTreeContent(tree: BlockTree): boolean {
  return Object.values(tree.by_id).some((block) => (
    block.kind === "divider"
    || (block.kind === "file" && Boolean(block.file))
    || (block.kind === "embed" && Boolean(block.embed))
    || block.kind === "table"
    || block.content.some((run) => Boolean(run.mention) || Boolean(run.text.trim()))
  ));
}

function parseTodoBlockTree(rows: Array<{ id: string; value: Row }>): BlockTree {
  if (!rows.length) return { by_id: {} };
  const byId: Record<string, unknown> = {};
  for (const row of rows) {
    const { page: _page, ...rest } = row.value;
    const rawId = typeof rest.id === "string" && rest.id ? rest.id : row.id;
    byId[rawId] = { ...rest, id: rawId, content: contentOfRuns(rest.content) };
  }
  const tree = normalizeBlockTree({ by_id: byId });
  return hasTodoTreeContent(tree) ? tree : { by_id: {} };
}

function loadBlockTreesByTodoIds(store: Store, scope: string, todoIds: readonly string[]): Map<string, BlockTree> {
  const grouped = new Map<string, Array<{ id: string; value: Row }>>();
  for (const todoId of todoIds) grouped.set(todoId, []);
  const chunkSize = 400;
  for (let offset = 0; offset < todoIds.length; offset += chunkSize) {
    const slice = todoIds.slice(offset, offset + chunkSize);
    if (!slice.length) continue;
    const marks = slice.map(() => "?").join(",");
    const rows = store.all(
      `SELECT id,value FROM records WHERE scope=? AND collection='blocks' AND json_extract(value,'$.page') IN (${marks})`,
      scope,
      ...slice,
    );
    for (const row of rows) {
      const value = JSON.parse(String(row.value)) as Row;
      const pageId = typeof value.page === "string" ? value.page : "";
      if (!pageId) continue;
      grouped.get(pageId)?.push({ id: String(row.id), value });
    }
  }
  const trees = new Map<string, BlockTree>();
  for (const [todoId, rows] of grouped) {
    trees.set(todoId, parseTodoBlockTree(rows));
  }
  return trees;
}

function attachmentsFromTree(tree: BlockTree): StoredFile[] {
  const files: StoredFile[] = [];
  const seen = new Set<string>();
  for (const block of blocksInOrder(tree)) {
    if (block.kind === "file" && block.file && !seen.has(block.file.path)) {
      seen.add(block.file.path);
      files.push(block.file);
    }
    for (const run of block.content) {
      if ((run.mention?.kind === "image" || run.mention?.kind === "file") && !seen.has(run.mention.file.path)) {
        seen.add(run.mention.file.path);
        files.push(run.mention.file);
      }
    }
  }
  return files;
}

function plainTextOfTodoTree(tree: BlockTree, titleOf: (pageId: string) => string): string {
  if (!hasTodoTreeContent(tree)) return "";
  const describe = readableDescriber(titleOf);
  const lines: string[] = [];
  for (const block of blocksInOrder(tree)) {
    const words = block.content.map((run) => (run.mention ? describe(run.mention).label : run.text)).join("");
    if (block.kind === "todo") {
      lines.push(`- [${block.checked ? "x" : " "}] ${words}`);
    } else if (block.kind === "file" && block.file) {
      lines.push(words ? `${words} (${block.file.name})` : block.file.name);
    } else if (words) {
      lines.push(words);
    }
  }
  return lines.join("\n");
}

function nextRootOrder(byId: Readonly<Record<string, Block>>): number {
  let maxOrder = 0;
  for (const block of Object.values(byId)) {
    if (block.parent_id === null && block.order > maxOrder) maxOrder = block.order;
  }
  return maxOrder + 1024;
}

function appendAttachmentsToTree(
  store: Store,
  who: Actor,
  scope: string,
  tree: BlockTree,
  attachments: readonly unknown[] | undefined,
): BlockTree {
  if (!attachments?.length) return tree;
  const byId: Record<string, Block> = { ...tree.by_id };
  let order = nextRootOrder(byId);
  for (const rawFile of attachments) {
    const file = checkedStoredFile(store, who, scope, rawFile, false);
    const blockId = id();
    if (isImageType(file.type)) {
      byId[blockId] = createBlock(blockId, "text", {
        order,
        content: [{ text: MENTION_CHAR, mention: { kind: "image", file } }],
      });
    } else {
      byId[blockId] = createBlock(blockId, "file", {
        order,
        file,
        content: [],
      });
    }
    order += 1024;
  }
  return { by_id: byId };
}

function buildTodoDetailTree(
  store: Store,
  who: Actor,
  scope: string,
  noteMarkdown: string,
  attachments: readonly unknown[] | undefined,
): BlockTree {
  const base: BlockTree = noteMarkdown.trim()
    ? agentMarkdownToBlockTree(store, who, scope, noteMarkdown, id)
    : { by_id: {} };
  const withFiles = appendAttachmentsToTree(store, who, scope, base, attachments);
  return hasTodoTreeContent(withFiles) ? withFiles : { by_id: {} };
}

function validateTodoBlockTree(
  store: Store,
  who: Actor,
  scope: string,
  rawTree: { by_id: Record<string, unknown> },
): BlockTree {
  const normalized = normalizeBlockTree(rawTree);
  const nextById: Record<string, Block> = {};
  for (const [blockId, block] of Object.entries(normalized.by_id)) {
    const file = block.kind === "file" && block.file
      ? checkedStoredFile(store, who, scope, block.file, false)
      : block.file;
    const content = block.content.map((run) => {
      if (run.mention?.kind !== "image" && run.mention?.kind !== "file") return run;
      const verified = checkedStoredFile(store, who, scope, run.mention.file, run.mention.kind === "image");
      return { ...run, mention: { ...run.mention, file: verified } };
    });
    nextById[blockId] = {
      ...block,
      content,
      ...(file ? { file } : {}),
    };
  }
  const tree: BlockTree = { by_id: nextById };
  return hasTodoTreeContent(tree) ? tree : { by_id: {} };
}

function stripStandaloneAttachmentBlocks(tree: BlockTree): BlockTree {
  const nextById: Record<string, Block> = {};
  for (const [blockId, block] of Object.entries(tree.by_id)) {
    if (block.kind === "file") continue;
    const onlyImages = block.content.length > 0 && block.content.every(
      (run) => run.mention?.kind === "image" || run.mention?.kind === "file" || (!run.mention && !run.text.trim()),
    );
    if (onlyImages) continue;
    nextById[blockId] = block;
  }
  return { by_id: nextById };
}

function normalizeTodoTitleInput(input: { title?: string; titleContent?: unknown }): InlineContent {
  if (input.titleContent !== undefined) {
    const runs = trimTitleContent(contentOfRuns(input.titleContent));
    if (inlinePlainText(runs).length > 500) fail(400, "待办标题不能超过 500 个字符。", "bad_request");
    return runs;
  }
  if (input.title !== undefined) {
    const trimmed = input.title.trim();
    if (!trimmed) return [];
    const linked = linkifyContent(inlineFromText(trimmed), 0, trimmed.length);
    return trimTitleContent(linked);
  }
  return [];
}

function fallbackTitleForTodo(tree: BlockTree, attachments: readonly StoredFile[], titleOf: (pageId: string) => string): InlineContent {
  if (attachments.length > 0) {
    const first = attachments[0];
    const cleanName = first.name.trim();
    const isGeneric = !cleanName || /^(?:image|pasted[-_ ]?image|blob|file)(?:\.[a-z0-9]{1,8})?$/i.test(cleanName);
    const label = !isGeneric ? cleanName.slice(0, 120) : isImageType(first.type) ? "图片待办" : "附件待办";
    return titleRuns(inlineFromText(label));
  }
  const text = plainTextOfTodoTree(tree, titleOf).split(/\r?\n/).find((line) => line.trim())?.trim() ?? "";
  if (text) return titleRuns(inlineFromText(text.slice(0, 120)));
  return titleRuns(inlineFromText("待办"));
}

function loadAllPersonalTodoRows(store: Store, scope: string): Row[] {
  const rows = store.all(
    "SELECT value FROM records WHERE scope=? AND collection='pages' AND json_extract(value,'$.kind')='todo'",
    scope,
  );
  const out: Row[] = [];
  for (const row of rows) {
    const value = JSON.parse(String(row.value)) as Row;
    if (value.purging) continue;
    out.push(value);
  }
  return out;
}

function todoOrderOf(row: Row): number {
  return typeof row.todo_order === "number" && Number.isFinite(row.todo_order) ? row.todo_order : 0;
}

function compareActiveTodos(left: Row, right: Row): number {
  const leftPin = left.pinned ? 1 : 0;
  const rightPin = right.pinned ? 1 : 0;
  if (leftPin !== rightPin) return rightPin - leftPin;
  const orderDiff = todoOrderOf(left) - todoOrderOf(right);
  if (orderDiff !== 0) return orderDiff;
  return String(right.created_at).localeCompare(String(left.created_at))
    || String(left.id).localeCompare(String(right.id));
}

function compareCompletedTodos(left: Row, right: Row): number {
  return String(right.completed_at ?? "").localeCompare(String(left.completed_at ?? ""))
    || String(right.created_at).localeCompare(String(left.created_at))
    || String(right.id).localeCompare(String(left.id));
}

function serializeTodo(
  row: Row,
  tree: BlockTree,
  resolveLinked: (pageIds: readonly string[]) => TodoLinkedPageDto[],
  titleOf: (pageId: string) => string,
): TodoDto {
  const linkedPageIds = normalizeLinkedPageIds(row.linked_page_ids);
  const completedAt = typeof row.completed_at === "string" && row.completed_at ? row.completed_at : null;
  const titleContent = titleContentOfRow(row);
  const title = inlinePlainText(titleContent) || titleOfRow(row);
  const effectiveTree: BlockTree = hasTodoTreeContent(tree) ? tree : { by_id: {} };
  const note = plainTextOfTodoTree(effectiveTree, titleOf);
  const noteMarkdown = hasTodoTreeContent(effectiveTree)
    ? blockTreeToMarkdown(effectiveTree, titleOf, todoFileHref)
    : "";
  const attachments = attachmentsFromTree(effectiveTree);
  return {
    id: String(row.id),
    title,
    titleContent,
    note,
    noteMarkdown,
    blockTree: effectiveTree,
    attachments,
    pinned: Boolean(row.pinned),
    order: todoOrderOf(row),
    color: normalizeTodoColor(row.color),
    linkedPageIds,
    linkedPages: resolveLinked(linkedPageIds),
    completed: Boolean(completedAt),
    completedAt,
    archived: Boolean(row.archived),
    archivedAt: typeof row.archived_at === "string" ? row.archived_at : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

const rawBlockTreeSchema = z.object({ by_id: z.record(z.string(), z.unknown()) }).strict();
const titleContentSchema = z.array(z.unknown()).max(200);
const todoColorInputSchema = z.union([z.enum(COLOR_NAMES), z.literal("")]).nullable().optional();

const createTodoSchema = z.object({
  title: z.string().max(500).optional(),
  titleContent: titleContentSchema.optional(),
  note: z.string().max(50000).optional(),
  blockTree: rawBlockTreeSchema.optional(),
  attachments: z.array(storedFileSchema).max(30).optional(),
  pinned: z.boolean().optional(),
  order: z.number().finite().optional(),
  color: todoColorInputSchema,
  linkedPageIds: z.array(z.string().min(1).max(256)).max(30).optional(),
  completed: z.boolean().optional(),
  completedAt: z.string().min(10).max(64).nullable().optional(),
  spaceId: z.string().min(1).max(256).optional(),
  scope: z.string().min(1).max(256).optional(),
}).strict();

const updateTodoSchema = z.object({
  title: z.string().max(500).optional(),
  titleContent: titleContentSchema.optional(),
  note: z.string().max(50000).optional(),
  blockTree: rawBlockTreeSchema.optional(),
  attachments: z.array(storedFileSchema).max(30).optional(),
  pinned: z.boolean().optional(),
  order: z.number().finite().optional(),
  color: todoColorInputSchema,
  linkedPageIds: z.array(z.string().min(1).max(256)).max(30).optional(),
  completed: z.boolean().optional(),
  completedAt: z.string().min(10).max(64).nullable().optional(),
}).strict();

const updateTodoColorLabelsSchema = z.object({
  labels: z.record(z.string(), z.string().nullable()),
}).strict();

function readTodoColorLabels(store: Store, scope: string): Partial<Record<ColorName, string>> {
  const settings = store.record(scope, "workspace_settings", "preferences");
  if (!settings) return {};
  return normalizeTodoColorLabels(settings.todo_color_labels);
}

function writeTodoColorLabels(
  store: Store,
  scope: string,
  labels: Partial<Record<ColorName, string>>,
): Partial<Record<ColorName, string>> {
  const current = store.record(scope, "workspace_settings", "preferences") ?? {};
  const normalized = normalizeTodoColorLabels(labels);
  store.put(scope, "workspace_settings", "preferences", { ...current, todo_color_labels: normalized });
  return normalized;
}

function normalizeTzOffset(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return 0;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < -840 || num > 840) {
    fail(400, "tzOffset 参数无效。", "bad_request");
  }
  return num;
}

function checkDateParam(raw: string | undefined, name: string): string | undefined {
  if (raw === undefined || raw === "") return undefined;
  const trimmed = raw.trim();
  if (!DATE_KEY_RE.test(trimmed)) fail(400, `${name} 格式须为 YYYY-MM-DD。`, "bad_request");
  return trimmed;
}

export function listPersonalTodos(store: Store, who: Actor, options: ListPersonalTodosOptions = {}): TodoListResponse {
  const scope = requirePersonalScope(store, who, false, options.space);
  const status = options.status ?? "all";
  const tzOffset = normalizeTzOffset(options.tzOffset);
  const dateFilter = checkDateParam(options.date, "date");
  const fromFilter = checkDateParam(options.from, "from");
  const toFilter = checkDateParam(options.to, "to");
  const pageIdFilter = options.pageId?.trim() || undefined;
  const rawColorFilter = options.color !== undefined ? String(options.color).trim() : "";
  let colorFilter: ColorName | "none" | undefined;
  if (rawColorFilter) {
    if (rawColorFilter === "none" || isTodoColor(rawColorFilter)) colorFilter = rawColorFilter;
    else fail(400, "color 参数无效。", "bad_request");
  }
  const q = options.q ? fold(options.q.trim()) : "";
  const limit = Math.min(Math.max(Number(options.limit) || 100, 1), 200);

  const allRows = loadAllPersonalTodoRows(store, scope);
  const activeRows: Row[] = [];
  const completedRows: Row[] = [];
  const trashedRows: Row[] = [];
  const dayCounts = new Map<string, number>();

  for (const row of allRows) {
    if (row.archived) {
      trashedRows.push(row);
      continue;
    }
    if (typeof row.completed_at === "string" && row.completed_at) {
      completedRows.push(row);
      const key = localDateKey(row.completed_at, tzOffset);
      if (key) dayCounts.set(key, (dayCounts.get(key) ?? 0) + 1);
    } else {
      activeRows.push(row);
    }
  }

  const counts: TodoCounts = {
    active: activeRows.length,
    completed: completedRows.length,
    trashed: trashedRows.length,
  };

  const days: TodoDaySummary[] = Array.from(dayCounts.entries())
    .sort((left, right) => right[0].localeCompare(left[0]))
    .map(([date, count]) => ({ date, count }));

  let pool: Row[];
  if (status === "trashed") {
    pool = [...trashedRows].sort((left, right) =>
      String(right.archived_at ?? right.created_at).localeCompare(String(left.archived_at ?? left.created_at))
      || String(right.id).localeCompare(String(left.id)));
  } else if (status === "active") {
    pool = [...activeRows].sort(compareActiveTodos);
  } else if (status === "completed" || dateFilter || fromFilter || toFilter) {
    pool = [...completedRows].sort(compareCompletedTodos);
  } else {
    pool = [...activeRows.sort(compareActiveTodos), ...completedRows.sort(compareCompletedTodos)];
  }

  if (dateFilter || fromFilter || toFilter) {
    pool = pool.filter((row) => {
      if (typeof row.completed_at !== "string" || !row.completed_at) return false;
      const key = localDateKey(row.completed_at, tzOffset);
      if (!key) return false;
      if (dateFilter && key !== dateFilter) return false;
      if (fromFilter && key < fromFilter) return false;
      if (toFilter && key > toFilter) return false;
      return true;
    });
  }

  const resolveLinked = createLinkedPageResolver(store, who);
  const titleOf = pageTitleResolver(store, who);

  if (colorFilter) {
    pool = pool.filter((row) => {
      const c = normalizeTodoColor(row.color);
      return colorFilter === "none" ? !c : c === colorFilter;
    });
  }

  if (pageIdFilter) {
    const mentioningIds = store.searchIndex.findPageIdsMentioning(scope, pageIdFilter);
    pool = pool.filter((row) => {
      if (normalizeLinkedPageIds(row.linked_page_ids).includes(pageIdFilter)) return true;
      return mentioningIds.has(String(row.id));
    });
  }

  let preloadedTrees: Map<string, BlockTree> | null = null;
  if (q) {
    if (!q.includes("\n")) {
      const matchedBlockIds = store.searchIndex.findBlockMatchedPageIdsInScope(scope, q, { includeFileNames: true });
      pool = pool.filter((row) => {
        const rowId = String(row.id);
        if (fold(titleOfRow(row)).includes(q)) return true;
        if (matchedBlockIds.has(rowId)) return true;
        const linked = normalizeLinkedPageIds(row.linked_page_ids);
        if (linked.length) {
          const refs = resolveLinked(linked);
          if (refs.some((ref) => fold(ref.title).includes(q))) return true;
        }
        return false;
      });
    } else {
      const poolIds = pool.map((row) => String(row.id));
      preloadedTrees = loadBlockTreesByTodoIds(store, scope, poolIds);
      pool = pool.filter((row) => {
        const rowId = String(row.id);
        if (fold(titleOfRow(row)).includes(q)) return true;
        const tree = preloadedTrees!.get(rowId) ?? { by_id: {} };
        const note = plainTextOfTodoTree(tree, titleOf);
        if (note && fold(note).includes(q)) return true;
        const attachments = attachmentsFromTree(tree);
        if (attachments.some((file) => fold(file.name).includes(q))) return true;
        const refs = resolveLinked(normalizeLinkedPageIds(row.linked_page_ids));
        return refs.some((ref) => fold(ref.title).includes(q));
      });
    }
  }

  const sliced = pool.slice(0, limit);
  const treesMap = preloadedTrees ?? loadBlockTreesByTodoIds(store, scope, sliced.map((row) => String(row.id)));
  const todos = sliced.map((row) =>
    serializeTodo(row, treesMap.get(String(row.id)) ?? { by_id: {} }, resolveLinked, titleOf),
  );
  return { todos, counts, days, colorLabels: readTodoColorLabels(store, scope) };
}

export function readPersonalTodo(store: Store, who: Actor, todoId: string): TodoDto {
  const scope = requirePersonalScope(store, who, false);
  const existing = store.record(scope, "pages", todoId);
  if (!existing || existing.kind !== "todo" || existing.purging) fail(404, "待办不存在。", "not_found");
  const trees = loadBlockTreesByTodoIds(store, scope, [todoId]);
  const resolveLinked = createLinkedPageResolver(store, who);
  const titleOf = pageTitleResolver(store, who);
  return serializeTodo(existing, trees.get(todoId) ?? { by_id: {} }, resolveLinked, titleOf);
}

export function createPersonalTodo(store: Store, who: Actor, rawInput: unknown): TodoDto {
  const input = createTodoSchema.parse(rawInput ?? {});
  if (input.scope && input.spaceId && input.scope !== input.spaceId) {
    fail(400, "指定空间不一致。", "bad_request");
  }
  if (input.note !== undefined && input.blockTree !== undefined) {
    fail(400, "note 与 blockTree 只能提供一个。", "bad_request");
  }
  const scope = requirePersonalScope(store, who, true, input.scope ?? input.spaceId);
  if (input.completed === false && input.completedAt !== undefined && input.completedAt !== null) {
    fail(400, "未完成待办不能同时指定完成时间。", "bad_request");
  }

  const resolveLinked = createLinkedPageResolver(store, who);
  const titleOf = pageTitleResolver(store, who);

  return store.transaction(() => {
    const linkedPageIds = input.linkedPageIds?.length ? validateLinkedPageIds(store, who, input.linkedPageIds) : [];
    const detailTree = input.blockTree !== undefined
      ? appendAttachmentsToTree(store, who, scope, validateTodoBlockTree(store, who, scope, input.blockTree), input.attachments)
      : buildTodoDetailTree(store, who, scope, (input.note ?? "").trimEnd(), input.attachments);
    const parsedTitleRuns = normalizeTodoTitleInput(input);
    const hasDetail = hasTodoTreeContent(detailTree);
    if (!parsedTitleRuns.length && !hasDetail) {
      fail(400, "请输入待办内容。", "bad_request");
    }
    const finalTitleContent = parsedTitleRuns.length
      ? parsedTitleRuns
      : fallbackTitleForTodo(detailTree, attachmentsFromTree(detailTree), titleOf);
    const finalTitle = inlinePlainText(finalTitleContent);

    const nowIso = currentTime();
    let completedAt: string | undefined;
    if (typeof input.completedAt === "string") completedAt = parseIsoTimestamp(input.completedAt);
    else if (input.completed === true) completedAt = nowIso;

    let order = input.order;
    if (order === undefined) {
      const activeOrders = loadAllPersonalTodoRows(store, scope)
        .filter((row) => !row.archived && !row.completed_at)
        .map(todoOrderOf);
      const minOrder = activeOrders.length ? Math.min(...activeOrders) : 1024;
      order = minOrder - 1024;
    }

    const todoId = id();
    const page = newPage(todoId, "todo", null, { author: asAuthor(who), now: nowIso }, id());
    page.title = finalTitle;
    page.title_content = finalTitleContent;
    page.block_tree = detailTree;
    page.todo_order = order;
    const color = normalizeTodoColor(input.color);
    if (color) page.color = color;
    if (input.pinned) page.pinned = true;
    if (linkedPageIds.length) page.linked_page_ids = linkedPageIds;
    if (completedAt) page.completed_at = completedAt;

    store.savePage(scope, page, who, "创建了待办");
    const savedRow = store.record(scope, "pages", todoId)!;
    recordTokenEvent(store.db, who.tokenId, { action: "create", pageId: todoId, pageTitle: finalTitle });
    return serializeTodo(savedRow, detailTree, resolveLinked, titleOf);
  });
}

export function updatePersonalTodo(store: Store, who: Actor, todoId: string, rawInput: unknown): TodoDto {
  const scope = requirePersonalScope(store, who, true);
  const input = updateTodoSchema.parse(rawInput ?? {});
  if (
    input.title === undefined
    && input.titleContent === undefined
    && input.note === undefined
    && input.blockTree === undefined
    && input.attachments === undefined
    && input.pinned === undefined
    && input.order === undefined
    && input.color === undefined
    && input.linkedPageIds === undefined
    && input.completed === undefined
    && input.completedAt === undefined
  ) {
    fail(400, "没有要修改的内容。", "bad_request");
  }
  if (input.note !== undefined && input.blockTree !== undefined) {
    fail(400, "note 与 blockTree 只能提供一个。", "bad_request");
  }
  if (input.completed === false && input.completedAt !== undefined && input.completedAt !== null) {
    fail(400, "未完成待办不能同时指定完成时间。", "bad_request");
  }

  const resolveLinked = createLinkedPageResolver(store, who);
  const titleOf = pageTitleResolver(store, who);
  return store.transaction(() => {
    const existing = store.record(scope, "pages", todoId);
    if (!existing || existing.kind !== "todo" || existing.purging) fail(404, "待办不存在。", "not_found");
    if (existing.archived) fail(409, "回收站中的待办不能修改，请先恢复。", "archived");

    const trees = loadBlockTreesByTodoIds(store, scope, [todoId]);
    const currentTree = trees.get(todoId) ?? { by_id: {} };
    const nextTitleContent = (input.title !== undefined || input.titleContent !== undefined)
      ? normalizeTodoTitleInput(input)
      : titleContentOfRow(existing);
    const nextTitle = inlinePlainText(nextTitleContent);
    if (!nextTitle) fail(400, "待办内容不能为空。", "bad_request");

    let nextTree: BlockTree;
    if (input.blockTree !== undefined) {
      nextTree = appendAttachmentsToTree(
        store,
        who,
        scope,
        validateTodoBlockTree(store, who, scope, input.blockTree),
        input.attachments,
      );
    } else if (input.note !== undefined) {
      nextTree = buildTodoDetailTree(store, who, scope, input.note.trimEnd(), input.attachments);
    } else if (input.attachments !== undefined) {
      const stripped = stripStandaloneAttachmentBlocks(currentTree);
      nextTree = appendAttachmentsToTree(store, who, scope, stripped, input.attachments);
    } else {
      nextTree = currentTree;
    }

    const nextLinked = input.linkedPageIds !== undefined
      ? validateLinkedPageIds(store, who, input.linkedPageIds, new Set(normalizeLinkedPageIds(existing.linked_page_ids)))
      : normalizeLinkedPageIds(existing.linked_page_ids);

    const nowIso = currentTime();
    let nextCompletedAt: string | undefined = typeof existing.completed_at === "string" && existing.completed_at
      ? existing.completed_at
      : undefined;
    if (input.completed === false || input.completedAt === null) {
      nextCompletedAt = undefined;
    } else if (typeof input.completedAt === "string") {
      nextCompletedAt = parseIsoTimestamp(input.completedAt);
    } else if (input.completed === true && !nextCompletedAt) {
      nextCompletedAt = nowIso;
    }

    const page = normalizePage({
      ...existing,
      id: todoId,
      parent_id: null,
      title: nextTitle,
      title_content: nextTitleContent,
      block_tree: nextTree,
    }) as LoadedNotePage;

    page.title = nextTitle;
    page.title_content = nextTitleContent;
    page.block_tree = nextTree;
    page.todo_order = input.order !== undefined ? input.order : todoOrderOf(existing);

    if (input.pinned !== undefined) {
      if (input.pinned) page.pinned = true;
      else delete page.pinned;
    }
    if (input.color !== undefined) {
      const nextColor = normalizeTodoColor(input.color);
      if (nextColor) page.color = nextColor;
      else delete page.color;
    }
    if (nextLinked.length) page.linked_page_ids = nextLinked;
    else delete page.linked_page_ids;

    if (nextCompletedAt) page.completed_at = nextCompletedAt;
    else delete page.completed_at;

    page.updated_at = nowIso;
    page.updated_by = asAuthor(who);

    store.savePage(scope, page, who, "更新了待办");
    const savedRow = store.record(scope, "pages", todoId)!;
    recordTokenEvent(store.db, who.tokenId, { action: "edit", pageId: todoId, pageTitle: nextTitle });
    return serializeTodo(savedRow, nextTree, resolveLinked, titleOf);
  });
}

export function trashPersonalTodo(
  store: Store,
  who: Actor,
  todoId: string,
  permanent = false,
): { ok: true; id: string; archived?: boolean; deleted?: boolean } {
  const scope = requirePersonalScope(store, who, true);
  return store.transaction(() => {
    const existing = store.record(scope, "pages", todoId);
    if (!existing || existing.kind !== "todo" || existing.purging) fail(404, "待办不存在。", "not_found");
    if (permanent) {
      if (!existing.archived) fail(400, "请先移入回收站再彻底删除。", "bad_request");
      store.applyBatch(who, [{
        action: "delete",
        scope: "personal",
        collection: "pages",
        id: todoId,
        base: existing,
      }]);
      return { ok: true, id: todoId, deleted: true };
    }
    if (!existing.archived) {
      store.put(scope, "pages", todoId, { ...existing, archived: true, archived_at: currentTime() });
      recordTokenEvent(store.db, who.tokenId, { action: "edit", pageId: todoId, pageTitle: titleOfRow(existing) || "待办移入回收站" });
    }
    return { ok: true, id: todoId, archived: true };
  });
}

export function restorePersonalTodo(store: Store, who: Actor, todoId: string): TodoDto {
  const scope = requirePersonalScope(store, who, true);
  const resolveLinked = createLinkedPageResolver(store, who);
  const titleOf = pageTitleResolver(store, who);
  return store.transaction(() => {
    const existing = store.record(scope, "pages", todoId);
    if (!existing || existing.kind !== "todo" || existing.purging) fail(404, "待办不存在。", "not_found");
    if (!existing.archived) fail(409, "该待办不在回收站中。", "conflict");

    const nextRow = { ...existing };
    delete nextRow.archived;
    delete nextRow.archived_at;
    store.put(scope, "pages", todoId, nextRow);

    const trees = loadBlockTreesByTodoIds(store, scope, [todoId]);
    recordTokenEvent(store.db, who.tokenId, { action: "restore", pageId: todoId, pageTitle: titleOfRow(nextRow) || "恢复待办" });
    return serializeTodo(nextRow, trees.get(todoId) ?? { by_id: {} }, resolveLinked, titleOf);
  });
}

export function updatePersonalTodoColorLabels(
  store: Store,
  who: Actor,
  rawInput: unknown,
): { colorLabels: Partial<Record<ColorName, string>> } {
  const scope = requirePersonalScope(store, who, true);
  const input = updateTodoColorLabelsSchema.parse(rawInput ?? {});
  for (const [key, val] of Object.entries(input.labels)) {
    if (!isTodoColor(key)) fail(400, `颜色名无效：${key}`, "bad_request");
    if (val !== null && val.trim().length > TODO_COLOR_LABEL_MAX_LENGTH) {
      fail(400, `颜色类型名称不能超过 ${TODO_COLOR_LABEL_MAX_LENGTH} 个字符。`, "bad_request");
    }
  }
  return store.transaction(() => {
    const next = { ...readTodoColorLabels(store, scope) };
    for (const [key, val] of Object.entries(input.labels)) {
      if (!isTodoColor(key)) continue;
      if (val === null || !val.trim()) delete next[key];
      else next[key] = val.trim();
    }
    const saved = writeTodoColorLabels(store, scope, next);
    return { colorLabels: saved };
  });
}

export function attachTodos(app: Express, store: Store, actor: (req: Request) => Actor): void {
  app.get("/api/v1/todos", (req, res) => {
    const who = actor(req);
    const space = typeof req.query.space === "string" ? req.query.space : typeof req.query.scope === "string" ? req.query.scope : undefined;
    const rawStatus = typeof req.query.status === "string" ? req.query.status : "all";
    const status = (["active", "completed", "all", "trashed"].includes(rawStatus) ? rawStatus : "all") as ListPersonalTodosOptions["status"];
    const date = typeof req.query.date === "string" ? req.query.date : undefined;
    const from = typeof req.query.from === "string" ? req.query.from : undefined;
    const to = typeof req.query.to === "string" ? req.query.to : undefined;
    const pageId = typeof req.query.pageId === "string" ? req.query.pageId : undefined;
    const color = typeof req.query.color === "string" ? (req.query.color as ListPersonalTodosOptions["color"]) : undefined;
    const q = typeof req.query.q === "string" ? req.query.q : undefined;
    const tzOffset = req.query.tzOffset !== undefined ? Number(req.query.tzOffset) : undefined;
    const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
    res.json(listPersonalTodos(store, who, { space, status, date, from, to, pageId, color, q, tzOffset, limit }));
  });

  app.put("/api/v1/todos/colors", (req, res) => {
    res.json(updatePersonalTodoColorLabels(store, actor(req), req.body));
  });

  app.post("/api/v1/todos", (req, res) => {
    res.status(201).json(createPersonalTodo(store, actor(req), req.body));
  });

  app.patch("/api/v1/todos/:id", (req, res) => {
    res.json(updatePersonalTodo(store, actor(req), String(req.params.id), req.body));
  });

  app.delete("/api/v1/todos/:id", (req, res) => {
    const permanent = req.query.permanent === "true" || req.query.permanent === "1";
    res.json(trashPersonalTodo(store, actor(req), String(req.params.id), permanent));
  });

  app.post("/api/v1/todos/:id/restore", (req, res) => {
    res.json(restorePersonalTodo(store, actor(req), String(req.params.id)));
  });
}
