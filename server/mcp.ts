import type { Express, Request, Response } from "express";
import { z } from "zod";
import { COLOR_NAMES, COVER_IDS } from "../schema.ts";
import { pageName } from "../src/core/block-tree.ts";
import { inTrash, isShelved } from "../src/core/page-tree.ts";
import type { NotePage } from "../src/core/types.ts";
import { createDatabaseRow, getDatabaseSummary, queryDatabaseRows, updateDatabaseRow } from "./agent-databases.ts";
import { submitPageOperations } from "./agent-operations.ts";
import { createDocumentPage, exportPageMarkdown, patchDocumentPage } from "./agent-pages.ts";
import { mutateAgentSlides } from "./agent-slides.ts";
import { serializeSlidesForAgent } from "../src/core/slides-agent.ts";
import { searchPages } from "./agent-search.ts";
import { importCommitting } from "./import.ts";
import { createPersonalMemo, getPersonalMemoTags, listPersonalMemos, readPersonalMemo, updatePersonalMemo } from "./memos.ts";
import { storedFileSchema } from "./agent-files.ts";
import { createPersonalTodo, listPersonalTodos, readPersonalTodo, updatePersonalTodo } from "./todos.ts";
import {
  deleteWorkspaceMessage,
  getChatUnreadSummary,
  listDiscoverableAgents,
  listPageMessages,
  listPageQuotes,
  markPageChatRead,
  postWorkspaceMessage,
  toggleWorkspaceReaction,
  updateWorkspaceMessage,
} from "./page-chat.ts";
import type { ChatRealtimeEvent } from "../src/core/page-chat.ts";
import type { ChatWebhookEventInput } from "./webhooks.ts";
import { activePage, externalScope } from "./mutation.ts";
import { HttpError, fail, id, type Actor, type Store } from "./store.ts";

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

type JsonRpcId = string | number | null;
type JsonRpcRequest = {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
};

const jsonRpcItemSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
});

const rpcError = (reqId: JsonRpcId, code: number, message: string, data?: unknown) => ({
  jsonrpc: "2.0" as const,
  id: reqId,
  error: { code, message, ...(data !== undefined ? { data } : {}) },
});

const rpcResult = (reqId: JsonRpcId, result: unknown) => ({
  jsonrpc: "2.0" as const,
  id: reqId,
  result,
});

const toolTextResult = (payload: unknown, isError = false) => ({
  content: [{ type: "text" as const, text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

type ToolDefinition = {
  name: string;
  description: string;
  readOnly: boolean;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
  inputSchema: Record<string, unknown>;
  execute: (store: Store, who: Actor, args: Record<string, unknown>, context?: McpToolContext) => unknown;
};

type McpToolContext = {
  notifyChat?: (canonicalScope: string, event: ChatRealtimeEvent, ownerUserId?: string) => void;
  onWebhookEvent?: (event: ChatWebhookEventInput) => void;
};

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const searchArgsSchema = z.object({
  query: z.string().trim().min(1, "请提供搜索关键词 query。").max(500),
  space: z.string().min(1).max(256).optional(),
  includeArchived: z.union([z.boolean(), z.enum(["true", "false", "only"])]).optional(),
  limit: z.number().int().min(1).max(100).default(12),
  offset: z.number().int().min(0).default(0),
}).strict();

const listPagesArgsSchema = z.object({
  space: z.string().min(1).max(256).optional(),
  parentId: z.string().min(1).max(256).optional(),
  includeArchived: z.boolean().default(false),
  limit: z.number().int().min(1).max(200).default(50),
}).strict();

const readPageArgsSchema = z.object({
  pageId: z.string().min(1).max(256),
}).strict();

const queryDatabaseArgsSchema = z.object({
  databaseId: z.string().min(1).max(256),
  viewId: z.string().min(1).max(256).optional(),
  filters: z.array(z.unknown()).optional(),
  sorts: z.array(z.object({ property_id: z.string().min(1), direction: z.enum(["asc", "desc"]) }).strict()).optional(),
  query: z.string().max(500).optional(),
  limit: z.number().int().min(1).max(100).default(30),
  offset: z.number().int().min(0).default(0),
}).strict();

const listMemosArgsSchema = z.object({
  filter: z.enum(["all", "pinned", "commented", "untagged", "trashed"]).default("all"),
  tag: z.string().max(100).optional(),
  query: z.string().max(500).optional(),
  limit: z.number().int().min(1).max(50).default(20),
  cursor: z.string().max(256).optional(),
  includeTags: z.boolean().default(false),
}).strict();

const pageAppearanceArgs = {
  icon: z.string().max(100).nullable().optional(),
  iconImage: storedFileSchema.nullable().optional(),
  cover: z.union([z.enum(COVER_IDS), z.literal("")]).nullable().optional(),
  coverImage: storedFileSchema.nullable().optional(),
};

const createPageArgsSchema = z.object({
  title: z.string().max(500),
  kind: z.enum(["document", "canvas", "typst", "slides"]).optional(),
  markdown: z.string().max(100000).optional(),
  text: z.string().max(100000).optional(),
  deck: z.array(z.unknown()).max(100).optional(),
  ...pageAppearanceArgs,
  parentId: z.string().min(1).max(256).optional(),
  spaceId: z.string().min(1).max(256).optional(),
}).strict();

const editPageArgsSchema = z.object({
  pageId: z.string().min(1).max(256),
  action: z.enum(["append", "replace", "rename", "decorate", "slides"]),
  markdown: z.string().max(100000).optional(),
  text: z.string().max(100000).optional(),
  title: z.string().max(500).optional(),
  operations: z.array(z.unknown()).max(50).optional(),
  ...pageAppearanceArgs,
  baseRevision: z.string().min(1).max(100).optional(),
}).strict();

const listPageChatArgsSchema = z.object({
  pageId: z.string().min(1).max(256).optional(),
  unreadOnly: z.boolean().optional(),
  quotesOnly: z.boolean().optional(),
  query: z.string().max(500).optional(),
  pinnedOnly: z.boolean().optional(),
  before: z.string().min(1).max(128).optional(),
  around: z.string().min(1).max(128).optional(),
  limit: z.number().int().min(1).max(100).default(50),
}).strict();

const postPageChatArgsSchema = z.object({
  pageId: z.string().min(1).max(256),
  action: z.enum(["send", "delete", "pin", "react", "read"]).default("send"),
  messageId: z.string().min(1).max(128).optional(),
  body: z.string().max(8000).optional(),
  replyToId: z.string().min(1).max(128).optional(),
  quoteBlockId: z.string().min(1).max(128).optional(),
  quotePreview: z.string().max(400).optional(),
  pinned: z.boolean().optional(),
  emoji: z.string().trim().min(1).max(32).optional(),
}).strict();

const listTodosArgsSchema = z.object({
  space: z.string().min(1).max(256).optional(),
  status: z.enum(["active", "completed", "all", "trashed"]).optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  pageId: z.string().min(1).max(256).optional(),
  color: z.union([z.literal("none"), z.enum(COLOR_NAMES)]).optional(),
  q: z.string().max(200).optional(),
  tzOffset: z.number().int().min(-840).max(840).optional(),
  limit: z.number().int().min(1).max(200).optional(),
}).strict();

const saveTodoArgsSchema = z.object({
  todoId: z.string().min(1).max(256).optional(),
  title: z.string().max(500).optional(),
  note: z.string().max(50000).optional(),
  attachments: z.array(storedFileSchema).max(30).optional(),
  pinned: z.boolean().optional(),
  order: z.number().finite().optional(),
  color: z.union([z.enum(COLOR_NAMES), z.literal("")]).nullable().optional(),
  linkedPageIds: z.array(z.string().min(1).max(256)).max(30).optional(),
  completed: z.boolean().optional(),
  completedAt: z.string().min(10).max(64).nullable().optional(),
}).strict();

const saveMemoArgsSchema = z.object({
  memoId: z.string().min(1).max(256).optional(),
  parentId: z.string().min(1).max(256).optional(),
  markdown: z.string().max(100000).optional(),
  pinned: z.boolean().optional(),
}).strict();

const saveDatabaseRowArgsSchema = z.object({
  databaseId: z.string().min(1).max(256),
  rowId: z.string().min(1).max(256).optional(),
  title: z.string().max(500).optional(),
  properties: z.record(z.string().min(1), z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number(), z.boolean()])), z.null()])).optional(),
  markdown: z.string().max(100000).optional(),
  baseRevision: z.string().min(1).max(100).optional(),
}).strict();

function resolveScopeOf(pages: Record<string, NotePage>, page: NotePage, userId: string): string {
  let current = page;
  const seen = new Set<string>();
  while (!current.share_space_id && current.parent_id && !seen.has(current.id)) {
    seen.add(current.id);
    const parent = pages[current.parent_id];
    if (!parent) break;
    current = parent;
  }
  return current.share_space_id ?? `user:${userId}`;
}

const TOOLS: ToolDefinition[] = [
  {
    name: "search",
    description: "在个人空间与可见团队知识库中按关键词搜索页面、数据库和闪念，返回标题、空间、路径面包屑和命中摘要。",
    readOnly: true,
    annotations: readOnlyAnnotations,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索关键词（支持标题、正文与 #标签）" },
        space: { type: "string", description: "可选：限定空间（'personal' 或团队空间 ID）" },
        includeArchived: {
          oneOf: [{ type: "boolean" }, { type: "string", enum: ["true", "false", "only"] }],
          description: "是否包含已归档页面/知识库（默认 false）",
        },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 12 },
        offset: { type: "integer", minimum: 0, default: 0 },
      },
      required: ["query"],
    },
    execute(store, who, rawArgs) {
      const input = searchArgsSchema.parse(rawArgs);
      return searchPages(store, who, {
        q: input.query,
        space: input.space,
        includeArchived: input.includeArchived,
        limit: input.limit,
        offset: input.offset,
      });
    },
  },
  {
    name: "list_pages",
    description: "列出可见空间列表及页面目录树摘要（支持按空间或父页面展开，默认排除回收站和已归档内容）。",
    readOnly: true,
    annotations: readOnlyAnnotations,
    inputSchema: {
      type: "object",
      properties: {
        space: { type: "string", description: "可选：'personal' 或空间 ID" },
        parentId: { type: "string", description: "可选：仅列出指定父页面的直接子页面" },
        includeArchived: { type: "boolean", default: false },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
      },
    },
    execute(store, who, rawArgs) {
      const input = listPagesArgsSchema.parse(rawArgs);
      const wanted = input.space !== undefined
        ? store.scope(who, input.space === "personal" ? "personal" : input.space)
        : undefined;
      if (input.parentId) store.page(who, input.parentId);

      const spaceRows = store.all(
        "SELECT s.id, s.name FROM spaces s JOIN members m ON s.id=m.space_id WHERE m.user_id=? ORDER BY s.name",
        who.user.id,
      );
      const spaceNames = new Map<string, string>();
      const spaces: Array<{ id: string; name: string; kind: "personal" | "shared" | "knowledge_base"; archived?: boolean }> = [
        { id: "personal", name: "个人空间", kind: "personal" },
      ];
      for (const row of spaceRows) {
        const sid = String(row.id);
        const sname = String(row.name);
        spaceNames.set(sid, sname);
        const kb = store.knowledgeBases.get(sid);
        spaces.push({
          id: sid,
          name: sname,
          kind: kb ? "knowledge_base" : "shared",
          ...(kb?.archived ? { archived: true } : {}),
        });
      }

      const pages = store.projectScopes(who, ["pages"], wanted).pages;
      const childCounts = new Map<string, number>();
      for (const page of Object.values(pages)) {
        if (page.kind === "memo" || page.kind === "todo" || inTrash(pages, page.id)) continue;
        if (page.parent_id) childCounts.set(page.parent_id, (childCounts.get(page.parent_id) ?? 0) + 1);
      }

      const matched: Array<{
        id: string;
        title: string;
        kind: NotePage["kind"];
        parentId: string | null;
        spaceId: string;
        space: string;
        updatedAt: string;
        archived?: boolean;
        childCount: number;
      }> = [];

      for (const page of Object.values(pages)) {
        if (page.kind === "memo" || page.kind === "todo" || inTrash(pages, page.id)) continue;
        const scope = resolveScopeOf(pages, page, who.user.id);
        if (wanted && scope !== wanted) continue;
        if (input.parentId !== undefined && page.parent_id !== input.parentId) continue;
        const library = store.knowledgeBases.get(scope);
        const archived = isShelved(pages, page.id) || Boolean(library?.archived);
        if (!input.includeArchived && archived) continue;

        const spaceId = scope.startsWith("user:") ? "personal" : scope;
        matched.push({
          id: page.id,
          title: pageName(page),
          kind: page.kind,
          parentId: page.parent_id ?? null,
          spaceId,
          space: spaceId === "personal" ? "个人空间" : (spaceNames.get(spaceId) ?? spaceId),
          updatedAt: page.updated_at,
          ...(archived ? { archived: true } : {}),
          childCount: childCounts.get(page.id) ?? 0,
        });
      }

      matched.sort((a, b) => {
        const rootDiff = (a.parentId === null ? 0 : 1) - (b.parentId === null ? 0 : 1);
        return rootDiff || b.updatedAt.localeCompare(a.updatedAt);
      });

      const items = matched.slice(0, input.limit);
      return {
        spaces,
        pages: items,
        total: matched.length,
        truncated: matched.length > items.length,
      };
    },
  },
  {
    name: "read_page",
    description: "读取指定页面内容：文档页返回 Markdown 正文、修订号与直接子页面；画布页返回 canvas 配置、块列表与线性化 Markdown；数据库页返回字段定义与视图结构；闪念返回正文与批注。",
    readOnly: true,
    annotations: readOnlyAnnotations,
    inputSchema: {
      type: "object",
      properties: {
        pageId: { type: "string", description: "页面 ID" },
      },
      required: ["pageId"],
    },
    execute(store, who, rawArgs) {
      const { pageId } = readPageArgsSchema.parse(rawArgs);
      const { page, scope } = store.page(who, pageId);
      if (page.kind === "database") {
        return getDatabaseSummary(store, who, pageId);
      }
      if (page.kind === "memo") {
        return { kind: "memo", ...readPersonalMemo(store, who, pageId) };
      }
      if (page.kind === "todo") {
        return { kind: "todo", ...readPersonalTodo(store, who, pageId) };
      }
      if (page.kind === "app") {
        return {
          id: page.id,
          title: page.title,
          kind: "app",
          scope,
          spaceId: externalScope(scope),
          parentId: page.parent_id ?? null,
          revision: store.revision(scope, pageId),
          hasEnabled: Boolean(page.app?.enabled),
          hasDraft: Boolean(page.app?.draft),
          databases: page.app?.databases ?? [],
        };
      }
      const md = exportPageMarkdown(store, who, pageId);
      const childRows = store.all(
        "SELECT id, value FROM records WHERE scope=? AND collection='pages' AND json_extract(value,'$.parent_id')=?",
        scope,
        pageId,
      );
      const children: Array<{ id: string; title: string; kind: string }> = [];
      for (const row of childRows) {
        const val = JSON.parse(String(row.value)) as NotePage;
        if (val.archived || val.purging || val.kind === "memo" || val.kind === "todo") continue;
        children.push({ id: String(row.id), title: pageName(val), kind: val.kind });
      }
      return {
        ...md,
        kind: page.kind,
        ...(page.kind === "canvas" ? { canvas: page.canvas ?? { background: "dot" }, blocks: Object.values(page.block_tree.by_id) } : {}),
        ...(page.kind === "slides" ? { deck: serializeSlidesForAgent(page) } : {}),
        spaceId: externalScope(scope),
        parentId: page.parent_id ?? null,
        children,
      };
    },
  },
  {
    name: "query_database",
    description: "按视图、筛选条件、排序与标题关键词查询数据库条目，返回精简的条目标题与属性值映射。",
    readOnly: true,
    annotations: readOnlyAnnotations,
    inputSchema: {
      type: "object",
      properties: {
        databaseId: { type: "string", description: "数据库页面 ID" },
        viewId: { type: "string", description: "可选：视图 ID，默认第一个视图" },
        filters: { type: "array", description: "可选：筛选条件列表，结构同 HTTP API" },
        sorts: {
          type: "array",
          items: {
            type: "object",
            properties: {
              property_id: { type: "string" },
              direction: { type: "string", enum: ["asc", "desc"] },
            },
            required: ["property_id", "direction"],
          },
        },
        query: { type: "string", description: "可选：按条目标题搜索" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 30 },
        offset: { type: "integer", minimum: 0, default: 0 },
      },
      required: ["databaseId"],
    },
    execute(store, who, rawArgs) {
      const input = queryDatabaseArgsSchema.parse(rawArgs);
      const result = queryDatabaseRows(store, who, input.databaseId, {
        ...(input.viewId !== undefined ? { viewId: input.viewId } : {}),
        ...(input.filters !== undefined ? { filters: input.filters } : {}),
        ...(input.sorts !== undefined ? { sorts: input.sorts } : {}),
        ...(input.query !== undefined ? { query: input.query } : {}),
        limit: input.limit,
        offset: input.offset,
      });
      return {
        databaseId: result.databaseId,
        revision: result.revision,
        rows: result.rows.map((row) => ({
          id: row.id,
          title: row.title,
          revision: row.revision,
          values: row.values,
          updatedAt: row.page.updated_at,
        })),
        total: result.total,
        hasMore: result.hasMore,
        nextOffset: result.nextOffset,
      };
    },
  },
  {
    name: "list_memos",
    description: "列出或按标签/关键词查询个人空间的闪念流（Memos）及批注。",
    readOnly: true,
    annotations: readOnlyAnnotations,
    inputSchema: {
      type: "object",
      properties: {
        filter: { type: "string", enum: ["all", "pinned", "commented", "untagged", "trashed"], default: "all" },
        tag: { type: "string", description: "可选：按 #标签 过滤（含子标签）" },
        query: { type: "string", description: "可选：按正文或标签关键词搜索" },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
        cursor: { type: "string", description: "可选：分页游标 nextCursor" },
        includeTags: { type: "boolean", default: false, description: "是否附带分级标签树" },
      },
    },
    execute(store, who, rawArgs) {
      const input = listMemosArgsSchema.parse(rawArgs);
      const list = listPersonalMemos(store, who, {
        filter: input.filter,
        tag: input.tag,
        q: input.query,
        limit: input.limit,
        cursor: input.cursor,
      });
      return {
        memos: list.memos.map((memo) => ({
          id: memo.id,
          markdown: memo.markdown,
          summary: memo.summary,
          tags: memo.tags,
          pinned: memo.pinned,
          comments: memo.comments.map((c) => ({
            id: c.id,
            markdown: c.markdown,
            createdAt: c.createdAt,
          })),
          createdAt: memo.createdAt,
          updatedAt: memo.updatedAt,
        })),
        counts: list.counts,
        hasMore: list.hasMore,
        nextCursor: list.nextCursor,
        ...(input.includeTags ? { tags: getPersonalMemoTags(store, who) } : {}),
      };
    },
  },
  {
    name: "create_page",
    description: "在个人空间、指定父页面或团队知识库中创建文档页面（默认）、画布页面（kind: \"canvas\"）或 Typst 排版页面（kind: \"typst\"）。",
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "页面标题" },
        kind: { type: "string", enum: ["document", "canvas", "typst", "slides"], description: "可选：页面类型（默认 document；canvas 为无限画布；typst 为 Typst 排版文档；slides 为演示文稿）" },
        deck: { type: "array", description: "可选：演示文稿页面（kind: \"slides\"）的初始幻灯片声明数组" },
        markdown: { type: "string", description: "可选：Markdown 格式正文（仅 document）" },
        text: { type: "string", description: "可选：纯文本正文或 Typst 源码（用于 document 或 typst）" },
        icon: { type: ["string", "null"], description: "可选：页面 emoji 图标（与 iconImage 互斥）" },
        iconImage: { type: ["object", "null"], description: "可选：已上传至目标空间的图片 StoredFile，作为页面图标" },
        cover: { type: ["string", "null"], enum: [...COVER_IDS, "", null], description: "可选：页面预设渐变封面（slate/dawn/moss/tide/orchid/clay/ink/paper，与 coverImage 互斥）" },
        coverImage: { type: ["object", "null"], description: "可选：已上传至目标空间的图片 StoredFile，作为页面封面" },
        parentId: { type: "string", description: "可选：父文档页面 ID（新页面将挂在其下并在末尾插入链接块）" },
        spaceId: { type: "string", description: "可选：目标团队知识库或空间 ID" },
      },
      required: ["title"],
    },
    execute(store, who, rawArgs) {
      const input = createPageArgsSchema.parse(rawArgs);
      const dto = createDocumentPage(store, who, {
        title: input.title,
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(input.markdown !== undefined ? { markdown: input.markdown } : {}),
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(input.deck !== undefined ? { deck: input.deck } : {}),
        ...(input.icon !== undefined ? { icon: input.icon } : {}),
        ...(input.iconImage !== undefined ? { iconImage: input.iconImage } : {}),
        ...(input.cover !== undefined ? { cover: input.cover } : {}),
        ...(input.coverImage !== undefined ? { coverImage: input.coverImage } : {}),
        ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
        ...(input.spaceId !== undefined ? { spaceId: input.spaceId } : {}),
      });
      return {
        id: dto.id,
        title: dto.title,
        kind: dto.page.kind,
        scope: dto.collaboration?.scope ?? "personal",
        parentId: dto.page.parent_id ?? null,
        revision: dto.revision,
      };
    },
  },
  {
    name: "edit_page",
    description: "编辑已有页面：向末尾追加 Markdown、整页替换（自动保存历史检查点）、重命名标题或设置图标/封面。",
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        pageId: { type: "string", description: "目标页面 ID" },
        action: { type: "string", enum: ["append", "replace", "rename", "decorate", "slides"], description: "编辑方式（decorate 修改图标封面；slides 对演示文稿执行语义增删改重排）" },
        operations: { type: "array", description: "action=slides 时提供的幻灯片语义操作数组" },
        markdown: { type: "string", description: "append 或 replace 时提供的 Markdown 正文（document）" },
        text: { type: "string", description: "replace 时提供的 Typst 源码或纯文本（typst / document）" },
        title: { type: "string", description: "rename、replace 或 decorate 时的新标题" },
        icon: { type: ["string", "null"], description: "可选：页面 emoji 图标，传空串或 null 清空图标" },
        iconImage: { type: ["object", "null"], description: "可选：图片 StoredFile 作为图标，传 null 清空图片图标" },
        cover: { type: ["string", "null"], enum: [...COVER_IDS, "", null], description: "可选：预设渐变封面，传空串或 null 清空封面" },
        coverImage: { type: ["object", "null"], description: "可选：图片 StoredFile 作为封面，传 null 清空图片封面" },
        baseRevision: { type: "string", description: "可选：若提供则用于并发冲突检查" },
      },
      required: ["pageId", "action"],
    },
    execute(store, who, rawArgs) {
      const input = editPageArgsSchema.parse(rawArgs);
      const appearancePatch = {
        ...(input.icon !== undefined ? { icon: input.icon } : {}),
        ...(input.iconImage !== undefined ? { iconImage: input.iconImage } : {}),
        ...(input.cover !== undefined ? { cover: input.cover } : {}),
        ...(input.coverImage !== undefined ? { coverImage: input.coverImage } : {}),
      };
      if (input.action === "append") {
        if (!input.markdown || !input.markdown.trim()) {
          fail(400, "append 操作必须提供非空 markdown。", "bad_request");
        }
        const found = store.page(who, input.pageId);
        if (found.page.kind !== "document") fail(400, "只有文档页面支持正文编辑。", "bad_request");
        const snapshot = store.collaboration.snapshot(who, externalScope(found.scope), input.pageId);
        const reply = submitPageOperations(store, who, input.pageId, {
          requestId: `mcp_${id()}`,
          epoch: snapshot.epoch,
          baseRevision: input.baseRevision ?? snapshot.revision,
          operations: [{ type: "insert_blocks", markdown: input.markdown }],
        });
        const body = reply.body as Record<string, unknown>;
        const collab = body.collaboration as { revision?: string } | undefined;
        return {
          id: body.id,
          title: body.title,
          revision: collab?.revision ?? body.revision,
        };
      }

      const found = store.page(who, input.pageId);
      const currentRev = store.revision(found.scope, input.pageId);
      const baseRevision = input.baseRevision ?? currentRev;

      if (input.action === "slides") {
        if (!input.operations?.length) fail(400, "slides 操作必须提供非空 operations 数组。", "bad_request");
        return mutateAgentSlides(store, who, input.pageId, { baseRevision, operations: input.operations });
      }

      if (input.action === "replace") {
        if (found.page.kind === "typst") {
          const source = input.text ?? input.markdown;
          if (source === undefined) fail(400, "replace 操作必须提供 text（Typst 源码）。", "bad_request");
          const dto = patchDocumentPage(store, who, input.pageId, {
            baseRevision,
            text: source,
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...appearancePatch,
          });
          return { id: dto.id, title: dto.title, revision: dto.revision };
        }
        if (found.page.kind !== "document") fail(400, "只有文档或 Typst 页面支持整页替换。", "bad_request");
        if (input.markdown === undefined) fail(400, "replace 操作必须提供 markdown。", "bad_request");
        const dto = patchDocumentPage(store, who, input.pageId, {
          baseRevision,
          markdown: input.markdown,
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...appearancePatch,
        });
        return { id: dto.id, title: dto.title, revision: dto.revision };
      }

      if (input.action === "decorate") {
        if (input.title === undefined && Object.keys(appearancePatch).length === 0) {
          fail(400, "decorate 操作至少需要提供 icon、iconImage、cover、coverImage 或 title 之一。", "bad_request");
        }
        const dto = patchDocumentPage(store, who, input.pageId, {
          baseRevision,
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...appearancePatch,
        });
        return {
          id: dto.id,
          title: dto.title,
          icon: dto.page.icon ?? "",
          iconImage: dto.page.icon_image ?? null,
          cover: dto.page.cover ?? null,
          coverImage: dto.page.cover_image ?? null,
          revision: dto.revision,
        };
      }

      // rename
      if (input.title === undefined) fail(400, "rename 操作必须提供 title。", "bad_request");
      const dto = patchDocumentPage(store, who, input.pageId, {
        baseRevision,
        title: input.title,
        ...appearancePatch,
      });
      return { id: dto.id, title: dto.title, revision: dto.revision };
    },
  },
  {
    name: "save_memo",
    description: "保存个人空间闪念：创建新闪念、为已有闪念追加批注（传 parentId），或更新已有闪念（传 memoId）。支持 #标签。",
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        memoId: { type: "string", description: "可选：传入则更新已有闪念或批注" },
        parentId: { type: "string", description: "可选：新建批注时传入父闪念 ID" },
        markdown: { type: "string", description: "闪念 Markdown 正文（可包含 #标签）" },
        pinned: { type: "boolean", description: "可选：是否置顶（仅顶层闪念支持）" },
      },
    },
    execute(store, who, rawArgs) {
      const input = saveMemoArgsSchema.parse(rawArgs);
      if (input.memoId) {
        const updated = updatePersonalMemo(store, who, input.memoId, {
          ...(input.markdown !== undefined ? { markdown: input.markdown } : {}),
          ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
        });
        return {
          id: updated.id,
          parentId: updated.parentId,
          markdown: updated.markdown,
          tags: updated.tags,
          ...("pinned" in updated ? { pinned: updated.pinned } : {}),
          updatedAt: updated.updatedAt,
        };
      }
      const created = createPersonalMemo(store, who, {
        ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
        ...(input.markdown !== undefined ? { markdown: input.markdown } : {}),
        ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
      });
      return {
        id: created.id,
        parentId: created.parentId,
        markdown: created.markdown,
        tags: created.tags,
        ...("pinned" in created ? { pinned: created.pinned } : {}),
        createdAt: created.createdAt,
      };
    },
  },
  {
    name: "save_database_row",
    description: "在指定数据库中新增一条条目（省略 rowId）或更新已有条目的标题与属性值（传入 rowId）。",
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        databaseId: { type: "string", description: "目标数据库页面 ID" },
        rowId: { type: "string", description: "可选：传入则更新已有条目，否则新建条目" },
        title: { type: "string", description: "条目标题" },
        properties: { type: "object", description: "属性值映射（按属性 ID）" },
        markdown: { type: "string", description: "可选：仅新建条目时可附带 Markdown 正文" },
        baseRevision: { type: "string", description: "可选：更新条目时可指定期望的行 revision" },
      },
      required: ["databaseId"],
    },
    execute(store, who, rawArgs) {
      const input = saveDatabaseRowArgsSchema.parse(rawArgs);
      const dbSummary = getDatabaseSummary(store, who, input.databaseId);
      if (!input.rowId) {
        const dto = createDatabaseRow(store, who, input.databaseId, {
          requestId: `mcp_${id()}`,
          baseRevision: dbSummary.revision,
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.properties !== undefined ? { properties: input.properties } : {}),
          ...(input.markdown !== undefined ? { markdown: input.markdown } : {}),
        });
        return { id: dto.id, title: dto.title, revision: dto.revision, values: dto.values };
      }

      if (input.markdown !== undefined) {
        fail(400, "更新已有数据库条目的正文请使用 edit_page；save_database_row 更新条目时仅支持 title 与 properties。", "bad_request");
      }
      const currentRow = activePage(store, who, input.rowId, true);
      const rowRev = input.baseRevision ?? store.revision(currentRow.scope, input.rowId);
      const dto = updateDatabaseRow(store, who, input.databaseId, input.rowId, {
        requestId: `mcp_${id()}`,
        databaseRevision: dbSummary.revision,
        baseRevision: rowRev,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.properties !== undefined ? { properties: input.properties } : {}),
      });
      return { id: dto.id, title: dto.title, revision: dto.revision, values: dto.values };
    },
  },
  {
    name: "list_todos",
    description: "列出或搜索个人空间极简待办与完成日志日期树。仅支持个人空间。",
    readOnly: true,
    annotations: readOnlyAnnotations,
    inputSchema: {
      type: "object",
      properties: {
        space: { type: "string", description: "可选：仅支持 \"personal\"" },
        status: { type: "string", enum: ["active", "completed", "all", "trashed"], description: "按状态筛选（默认 all）" },
        date: { type: "string", description: "按完成日期 YYYY-MM-DD 筛选（基于 tzOffset）" },
        from: { type: "string", description: "按完成日期起 YYYY-MM-DD 筛选" },
        to: { type: "string", description: "按完成日期止 YYYY-MM-DD 筛选" },
        pageId: { type: "string", description: "仅返回关联了指定页面 ID 的待办" },
        color: { type: "string", enum: ["none", ...COLOR_NAMES], description: "可选：按背景色筛选（9 色或 none 表示无色）" },
        q: { type: "string", description: "按标题、备注或关联页标题搜索" },
        tzOffset: { type: "integer", description: "时区偏移分钟，同 JS getTimezoneOffset（如东八区 -480）" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "最多返回条数（1-200）" },
      },
    },
    execute(store, who, rawArgs) {
      const input = listTodosArgsSchema.parse(rawArgs);
      return listPersonalTodos(store, who, input);
    },
  },
  {
    name: "save_todo",
    description: "新建个人空间极简待办（不传 todoId 时需提供 title、note 或 attachments），或更新已有待办（传 todoId）的标题、富文本/Markdown 备注、附件、关联页面、置顶、排序与完成状态/补录时间。",
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        todoId: { type: "string", description: "可选：传入则更新已有待办" },
        title: { type: "string", description: "待办标题（支持 URL 自动成链；新建时若提供 attachments 或 note 可省略）" },
        note: { type: "string", description: "可选备注（支持 Markdown 链接、格式、清单与已上传附件引用）" },
        attachments: {
          type: "array",
          items: { type: "object" },
          description: "可选：已通过 /api/v1/files/personal 上传的图片或文件附件对象列表",
        },
        pinned: { type: "boolean", description: "可选：是否置顶" },
        order: { type: "number", description: "可选：排序数值" },
        color: {
          type: ["string", "null"],
          description: "可选：条目背景色（gray|brown|orange|yellow|green|blue|purple|pink|red；传 null 或空字符串清除）",
        },
        linkedPageIds: {
          type: "array",
          items: { type: "string" },
          description: "可选：关联页面 ID 列表（全量覆盖，支持多条）",
        },
        completed: { type: "boolean", description: "可选：true 标记完成，false 撤回未完成" },
        completedAt: {
          type: ["string", "null"],
          description: "可选：ISO 完成时间（用于补录历史完成时刻）；传 null 可撤回完成状态",
        },
      },
    },
    execute(store, who, rawArgs) {
      const input = saveTodoArgsSchema.parse(rawArgs);
      if (input.todoId) {
        const { todoId, ...patch } = input;
        return updatePersonalTodo(store, who, todoId, patch);
      }
      if ((!input.title || !input.title.trim()) && (!input.note || !input.note.trim()) && !input.attachments?.length) {
        fail(400, "新建待办必须提供 title、note 或 attachments。", "bad_request");
      }
      return createPersonalTodo(store, who, {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
        ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
        ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
        ...(input.order !== undefined ? { order: input.order } : {}),
        ...(input.color !== undefined ? { color: input.color } : {}),
        ...(input.linkedPageIds !== undefined ? { linkedPageIds: input.linkedPageIds } : {}),
        ...(input.completed !== undefined ? { completed: input.completed } : {}),
        ...(input.completedAt !== undefined ? { completedAt: input.completedAt } : {}),
      });
    },
  },
  {
    name: "list_page_chat",
    description: "读取指定页面的聊天室历史消息（支持分页、around 定位上下文、quotesOnly 获取正文引用锚点清单、搜索与置顶筛选），或在 unreadOnly=true / 不传 pageId 时返回全局未读讨论汇总。",
    readOnly: true,
    annotations: readOnlyAnnotations,
    inputSchema: {
      type: "object",
      properties: {
        pageId: { type: "string", description: "目标页面 ID；省略或传 unreadOnly=true 时返回未读讨论汇总" },
        unreadOnly: { type: "boolean", description: "true 时返回当前账号的未读聊天室汇总" },
        quotesOnly: { type: "boolean", description: "可选：true 时仅返回本页被讨论引用的段落锚点摘要列表（不标记已读）" },
        query: { type: "string", description: "可选：在本页聊天记录中搜索关键词" },
        pinnedOnly: { type: "boolean", description: "可选：仅返回置顶消息" },
        before: { type: "string", description: "可选：向前翻页的消息 ID 游标" },
        around: { type: "string", description: "可选：目标消息 ID，返回该消息及其前后讨论上下文窗口" },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "返回条数（1-100，默认 50）" },
      },
    },
    execute(store, who, rawArgs) {
      const input = listPageChatArgsSchema.parse(rawArgs);
      if (input.unreadOnly || !input.pageId) {
        return getChatUnreadSummary(store, who);
      }
      if (input.quotesOnly) {
        return listPageQuotes(store, who, input.pageId);
      }
      return listPageMessages(store, who, input.pageId, {
        limit: input.limit,
        before: input.before,
        around: input.around,
        q: input.query,
        pinnedOnly: input.pinnedOnly,
      });
    },
  },
  {
    name: "post_page_chat",
    description: "在页面聊天室发言（支持 [[page:<id>]] 提及页面、@[user:<id>] 提及成员、回复与引用段落），或删除、置顶、添加表情回应与标记已读（已发送消息内容不可修改）。",
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["pageId"],
      properties: {
        pageId: { type: "string", description: "目标页面 ID" },
        action: { type: "string", enum: ["send", "delete", "pin", "react", "read"], description: "操作类型，默认 send" },
        messageId: { type: "string", description: "delete / pin / react 时必填；read 时可选" },
        body: { type: "string", description: "send 时的消息文本（可用 [[page:<id>]] 提及页面）" },
        replyToId: { type: "string", description: "可选：回复指定消息 ID" },
        quoteBlockId: { type: "string", description: "可选：引用正文的段落 ID" },
        quotePreview: { type: "string", description: "可选：引用段落的摘要文本" },
        pinned: { type: "boolean", description: "pin 操作时必填：true 置顶，false 取消置顶" },
        emoji: { type: "string", description: "react 操作时必填：切换的表情符号" },
      },
    },
    execute(store, who, rawArgs, context) {
      const input = postPageChatArgsSchema.parse(rawArgs);
      if (input.action === "send") {
        return postWorkspaceMessage(store, who, input.pageId, {
          body: input.body ?? "",
          replyToId: input.replyToId,
          quoteBlockId: input.quoteBlockId,
          quotePreview: input.quotePreview,
        }, context?.notifyChat, context?.onWebhookEvent);
      }
      if (input.action === "read") {
        return markPageChatRead(store, who, input.pageId, input.messageId ? { messageId: input.messageId } : {});
      }
      if (!input.messageId) fail(400, `${input.action} 操作必须提供 messageId。`, "bad_request");
      if (input.action === "pin") {
        return updateWorkspaceMessage(store, who, input.pageId, input.messageId, { pinned: Boolean(input.pinned) }, context?.notifyChat);
      }
      if (input.action === "delete") {
        return deleteWorkspaceMessage(store, who, input.pageId, input.messageId, context?.notifyChat);
      }
      if (!input.emoji) fail(400, "react 操作必须提供 emoji。", "bad_request");
      return toggleWorkspaceReaction(store, who, input.pageId, input.messageId, { emoji: input.emoji }, context?.notifyChat);
    },
  },
  {
    name: "list_agents",
    description: "发现当前实例或指定空间内可 @ 协作的 Agent 列表（含显示名、头像、归属人、是否允许共享触发与可见空间）。",
    readOnly: true,
    annotations: readOnlyAnnotations,
    inputSchema: {
      type: "object",
      properties: {
        space: { type: "string", description: "可选：限定空间（personal 或空间 ID）；省略时列出全部可见空间内的 Agent" },
      },
    },
    execute(store, who, rawArgs) {
      const input = z.object({ space: z.string().trim().min(1).max(128).optional() }).strict().parse(rawArgs ?? {});
      return listDiscoverableAgents(store, who, input.space);
    },
  },
];

const TOOL_MAP = new Map<string, ToolDefinition>(TOOLS.map((tool) => [tool.name, tool]));

export interface AttachMcpOptions {
  store: Store;
  authenticateMcp: (req: Request, res: Response) => Actor | null;
  packageMeta: { name: string; version: string };
  notifyChat?: (canonicalScope: string, event: ChatRealtimeEvent, ownerUserId?: string) => void;
  onWebhookEvent?: (event: ChatWebhookEventInput) => void;
}

export function attachMcp(app: Express, options: AttachMcpOptions): void {
  const { store, authenticateMcp, packageMeta } = options;

  app.get("/mcp", (req, res) => {
    const who = authenticateMcp(req, res);
    if (!who) return;
    res.status(405).setHeader("Allow", "POST, DELETE, OPTIONS").json({
      error: "请使用 POST /mcp 发送 JSON-RPC 请求。",
      code: "method_not_allowed",
    });
  });

  app.delete("/mcp", (req, res) => {
    const who = authenticateMcp(req, res);
    if (!who) return;
    res.status(204).end();
  });

  const handleRequest = (who: Actor, item: unknown): Record<string, unknown> | null => {
    const parsed = jsonRpcItemSchema.safeParse(item);
    const rawId = item && typeof item === "object" && "id" in item && (typeof item.id === "string" || typeof item.id === "number" || item.id === null)
      ? item.id
      : null;

    if (!parsed.success) {
      return rpcError(rawId, -32600, "Invalid Request");
    }

    const req: JsonRpcRequest = parsed.data;
    const isNotification = req.id === undefined;

    if (req.method === "notifications/initialized" || req.method === "notifications/cancelled" || isNotification) {
      return null;
    }

    const reqId = req.id!;
    const params = req.params ?? {};

    if (req.method === "initialize") {
      const requestedVersion = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
        ? requestedVersion
        : DEFAULT_PROTOCOL_VERSION;
      return rpcResult(reqId, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: {
          name: packageMeta.name || "heinote",
          version: packageMeta.version || "0.0.0",
        },
        instructions: "小黑笔记 (HeiNote) 远程 MCP 服务。先用 search 或 list_pages 查找页面，用 read_page 读取正文或数据库结构，再按需创建或编辑。",
      });
    }

    if (req.method === "ping") {
      return rpcResult(reqId, {});
    }

    if (req.method === "tools/list") {
      const canWrite = who.tokenAccess !== "read";
      const visible = TOOLS.filter((tool) => canWrite || tool.readOnly).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      }));
      return rpcResult(reqId, { tools: visible });
    }

    if (req.method === "tools/call") {
      const name = typeof params.name === "string" ? params.name : "";
      const tool = TOOL_MAP.get(name);
      if (!tool) {
        return rpcError(reqId, -32602, `未知工具: ${name}`);
      }
      const args = params.arguments === undefined
        ? {}
        : (params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments))
          ? (params.arguments as Record<string, unknown>)
          : null;
      if (!args) {
        return rpcError(reqId, -32602, "tools/call 的 arguments 必须是对象。");
      }

      if (!tool.readOnly && who.tokenAccess === "read") {
        return rpcResult(reqId, toolTextResult("当前连接为只读权限，无法执行写入操作。", true));
      }
      if (!tool.readOnly && importCommitting()) {
        return rpcResult(reqId, toolTextResult("导入提交中，请稍后重试。", true));
      }

      try {
        const output = tool.execute(store, who, args, { notifyChat: options.notifyChat, onWebhookEvent: options.onWebhookEvent });
        return rpcResult(reqId, toolTextResult(output, false));
      } catch (error) {
        if (error instanceof z.ZodError) {
          const [first] = error.issues;
          const where = first?.path?.join(".") ?? "";
          const msg = where ? `${where}: ${first?.message}` : (first?.message ?? "输入参数无效。");
          return rpcResult(reqId, toolTextResult(msg, true));
        }
        if (error instanceof HttpError) {
          return rpcResult(reqId, toolTextResult(error.message, true));
        }
        const message = error instanceof Error ? error.message : "工具执行失败。";
        return rpcResult(reqId, toolTextResult(message, true));
      }
    }

    return rpcError(reqId, -32601, `Method not found: ${req.method}`);
  };

  app.post("/mcp", (req, res) => {
    const who = authenticateMcp(req, res);
    if (!who) return;

    const payload = req.body as unknown;
    if (Array.isArray(payload)) {
      if (!payload.length) {
        res.status(400).json(rpcError(null, -32600, "Batch cannot be empty"));
        return;
      }
      if (payload.length > 20) {
        res.status(400).json(rpcError(null, -32600, "Batch size exceeds maximum of 20"));
        return;
      }
      const replies = payload.map((item) => handleRequest(who, item)).filter((reply): reply is Record<string, unknown> => reply !== null);
      if (!replies.length) {
        res.status(202).end();
        return;
      }
      res.json(replies);
      return;
    }

    if (!payload || typeof payload !== "object") {
      res.status(400).json(rpcError(null, -32600, "Invalid Request"));
      return;
    }

    const reply = handleRequest(who, payload);
    if (reply === null) {
      res.status(202).end();
      return;
    }
    res.json(reply);
  });
}
