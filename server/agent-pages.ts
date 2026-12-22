import { z } from "zod";
import { COVER_IDS } from "../schema.ts";
import { APP_SOURCE_BUDGET_BYTES, normalizeBindings } from "../src/core/artifact.ts";
import { newPage } from "../src/core/block-tree.ts";
import { normalizeCanvasConfig } from "../src/core/canvas.ts";
import { blockTreeToMarkdown, canvasTreeToMarkdown, readableDescriber } from "../src/core/export-markdown.ts";
import { createDefaultDeckBlocks, normalizeSlidesConfig } from "../src/core/slides.ts";
import { slidesPageToMarkdown } from "../src/core/slides-agent.ts";
import { extractSourceFileContent, resolveSourceFileExport } from "../src/core/source-file.ts";
import { createTypstSourceBlock, DEFAULT_TYPST_STARTER, typstPageToMarkdown, typstSourceBlocks } from "../src/core/typst.ts";
import { buildDeckBlocksFromSpecs, slidesConfigSchema, slideSpecSchema } from "./agent-slides.ts";
import { inTrash, isPurging, isShelved } from "../src/core/page-tree.ts";
import type { NotePage, StoredFile } from "../src/core/types.ts";
import { checkedStoredFile, storedFileSchema } from "./agent-files.ts";
import { agentMarkdownToBlockTree } from "./agent-markdown.ts";
import { externalScope } from "./mutation.ts";
import { asAuthor, fail, id, type Actor, type Store } from "./store.ts";
import { recordTokenEvent } from "./token-identity.ts";

const currentTime = () => new Date().toISOString();

const canvasConfigSchema = z.object({
  background: z.enum(["dot", "grid", "blank"]).optional(),
  locked: z.boolean().optional(),
}).strict();

const pageAppearanceFields = {
  icon: z.string().max(100).nullable().optional(),
  iconImage: storedFileSchema.nullable().optional(),
  cover: z.union([z.enum(COVER_IDS), z.literal("")]).nullable().optional(),
  coverImage: storedFileSchema.nullable().optional(),
};

type PageAppearanceInput = {
  icon?: string | null;
  iconImage?: z.infer<typeof storedFileSchema> | null;
  cover?: (typeof COVER_IDS)[number] | "" | null;
  coverImage?: z.infer<typeof storedFileSchema> | null;
};

function applyPageAppearance(
  store: Store,
  who: Actor,
  scope: string,
  page: NotePage,
  input: PageAppearanceInput,
): void {
  const settingIconText = typeof input.icon === "string" && input.icon.length > 0;
  const settingIconImage = input.iconImage !== undefined && input.iconImage !== null;
  if (settingIconText && settingIconImage) {
    fail(400, "icon 与 iconImage 不能同时设置。", "bad_request");
  }
  const settingCoverPreset = typeof input.cover === "string" && input.cover.length > 0;
  const settingCoverImage = input.coverImage !== undefined && input.coverImage !== null;
  if (settingCoverPreset && settingCoverImage) {
    fail(400, "cover 与 coverImage 不能同时设置。", "bad_request");
  }

  if (settingIconImage) {
    page.icon_image = checkedStoredFile(store, who, scope, input.iconImage, true);
    page.icon = "";
  } else if (input.icon !== undefined) {
    page.icon = input.icon ?? "";
    delete page.icon_image;
  } else if (input.iconImage === null) {
    delete page.icon_image;
  }

  if (settingCoverImage) {
    page.cover_image = checkedStoredFile(store, who, scope, input.coverImage, true);
    delete page.cover;
  } else if (input.cover !== undefined) {
    if (input.cover) page.cover = input.cover;
    else delete page.cover;
    delete page.cover_image;
  } else if (input.coverImage === null) {
    delete page.cover_image;
  }
}

export const createPageInputSchema = z.object({
  requestId: z.string().min(1).max(256).optional(),
  title: z.string().max(500).default(""),
  text: z.string().max(100000).optional(),
  markdown: z.string().max(100000).optional(),
  kind: z.enum(["document", "app", "canvas", "typst", "slides"]).default("document"),
  canvas: canvasConfigSchema.optional(),
  slides: slidesConfigSchema.optional(),
  deck: z.array(slideSpecSchema).min(1).max(100).optional(),
  ...pageAppearanceFields,
  parentId: z.string().min(1).max(256).optional(),
  spaceId: z.string().min(1).max(256).optional(),
  scope: z.string().min(1).max(256).optional(),
}).strict();

const listPagesQuerySchema = z.object({
  summary: z.enum(["1", "true", "0", "false"]).optional(),
  space: z.string().min(1).max(256).optional(),
  parentId: z.string().min(1).max(256).optional(),
  includeTrashed: z.enum(["1", "true", "0", "false"]).optional(),
  includeArchived: z.enum(["1", "true", "0", "false"]).optional(),
}).strict();

export const patchPageInputSchema = z.object({
  title: z.string().max(500).optional(),
  text: z.string().max(100000).optional(),
  markdown: z.string().max(100000).optional(),
  baseRevision: z.string(),
  app: z.object({
    draft: z.string().max(APP_SOURCE_BUDGET_BYTES).optional(),
    databases: z.array(z.object({ id: z.string().min(1).max(256), read: z.boolean(), write: z.boolean() }).strict()).max(50).optional(),
  }).strict().optional(),
  canvas: canvasConfigSchema.optional(),
  slides: slidesConfigSchema.optional(),
  ...pageAppearanceFields,
}).strict();

export function resolveTargetScopeForCreate(
  store: Store,
  who: Actor,
  input: Pick<z.infer<typeof createPageInputSchema>, "parentId" | "spaceId" | "scope">,
): string {
  const parent = input.parentId ? store.page(who, input.parentId) : undefined;
  const requested = input.scope ?? input.spaceId;
  const explicitScope = requested ? store.scope(who, requested, true) : undefined;
  if (input.scope && input.spaceId && store.scope(who, input.spaceId, true) !== explicitScope) {
    fail(400, "指定空间不一致。", "bad_request");
  }
  if (parent && explicitScope && parent.scope !== explicitScope) {
    fail(400, "父页面与指定空间不一致。", "bad_request");
  }
  const scope = parent?.scope ?? explicitScope ?? store.scope(who, "personal", true);
  store.scope(who, scope.startsWith("user:") ? "personal" : scope, true);
  return scope;
}

export function createDocumentPageWithScope(
  store: Store,
  who: Actor,
  rawInput: unknown,
): { dto: ReturnType<Store["pageDto"]>; scope: string; pageId: string } {
  const input = createPageInputSchema.parse(rawInput);
  if (input.kind === "app" && (input.text || input.markdown)) fail(400, "应用页面没有正文。", "bad_request");
  if (input.kind === "canvas" && (input.text || input.markdown)) fail(400, "画布页面请通过 operations 写入元素，不支持 text 或 markdown。", "bad_request");
  if (input.kind === "typst" && input.markdown !== undefined) fail(400, "Typst 页面请通过 text 写入 Typst 源码，不支持 markdown。", "bad_request");
  if (input.kind === "slides" && (input.text || input.markdown)) fail(400, "演示文稿页面请通过 deck 或 /slides 接口写入幻灯片，不支持 text 或 markdown。", "bad_request");
  if (input.kind !== "canvas" && input.canvas) fail(400, "只有画布页面接受 canvas 配置。", "bad_request");
  if (input.kind !== "slides" && (input.slides || input.deck)) fail(400, "只有演示文稿页面接受 slides 或 deck 字段。", "bad_request");
  if (input.text !== undefined && input.markdown !== undefined) fail(400, "text 与 markdown 只能提供一个。", "bad_request");
  const created = store.transaction(() => {
    const parent = input.parentId ? store.page(who, input.parentId) : undefined;
    const scope = resolveTargetScopeForCreate(store, who, input);
    if (parent) {
      const parentTrash = store.pageTrashState(parent.scope, parent.page.id);
      if (parentTrash.purging) fail(404, "父页面不存在。", "not_found");
      if (parentTrash.archived) fail(409, "父页面在回收站中。", "archived");
      if (parent.page.kind === "database") fail(400, "数据库行请通过数据库接口创建。", "bad_request");
    }
    const knowledgeBase = store.knowledgeBases.get(scope);
    if (!parent && !scope.startsWith("user:") && !knowledgeBase && !store.ownsScope(who, scope)) {
      fail(403, "只有所有者可以在共享空间顶层创建页面。", "owner_required");
    }
    const page = newPage(id(), input.kind, input.parentId ?? knowledgeBase?.homePageId ?? null, { author: who.user.id, now: currentTime() }, id());
    page.title = input.title;
    applyPageAppearance(store, who, scope, page, input);
    if (input.kind === "canvas") {
      page.block_tree = { by_id: {} };
      page.canvas = normalizeCanvasConfig(input.canvas) ?? { background: "dot" };
    } else if (input.kind === "typst") {
      const blockId = id();
      page.block_tree = { by_id: { [blockId]: createTypstSourceBlock(blockId, input.text ?? DEFAULT_TYPST_STARTER) } };
    } else if (input.kind === "slides") {
      page.slides = normalizeSlidesConfig(input.slides) ?? { theme: "paper", ratio: "16:9", transition: "fade" };
      page.block_tree = {
        by_id: input.deck?.length
          ? buildDeckBlocksFromSpecs(input.deck)
          : createDefaultDeckBlocks(id(), input.title),
      };
    } else if (input.markdown !== undefined) {
      page.block_tree = agentMarkdownToBlockTree(store, who, scope, input.markdown, id);
      if (!Object.keys(page.block_tree.by_id).length) {
        const blockId = id(); page.block_tree = { by_id: { [blockId]: { id: blockId, kind: "text", parent_id: null, order: 1024, content: [] } } };
      }
    } else {
      const block = Object.values(page.block_tree.by_id)[0]; block.content = [{ text: input.text ?? "" }];
    }
    if (!parent && !scope.startsWith("user:") && !knowledgeBase) page.share_space_id = scope;
    store.savePage(scope, page, who, "创建了页面");
    // Mirrors the window's create_page: a child page also appears as a
    // collapsed page link at the end of its parent's words, when the parent
    // has a body to carry it (documents do; apps and databases don't).
    if (parent && parent.page.kind === "document") {
      const blockId = id();
      store.collaboration.appendServerOps(who, externalScope(scope), parent.page.id, [{
        type: "create_block",
        block: {
          id: blockId,
          page: parent.page.id,
          kind: "text",
          content: [{ embed: { mention: { kind: "page", page_id: page.id } } }],
        },
        parentId: null,
      }]);
    }
    recordTokenEvent(store.db, who.tokenId, { action: "create", pageId: page.id, pageTitle: page.title });
    return { scope, pageId: page.id };
  });
  return { dto: store.pageDto(who, created.pageId), scope: created.scope, pageId: created.pageId };
}

export function createDocumentPage(store: Store, who: Actor, rawInput: unknown) {
  return createDocumentPageWithScope(store, who, rawInput).dto;
}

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

export function listAgentSpaces(store: Store, who: Actor) {
  const spaces: Array<{
    id: string;
    name: string;
    kind: "personal" | "shared" | "knowledge_base";
    role: string;
    homePageId?: string;
    archived?: boolean;
  }> = [];
  if (store.scopeAllowed(who, "personal")) {
    spaces.push({ id: "personal", name: "个人空间", kind: "personal", role: "owner" });
  }
  const rows = store.all(
    "SELECT s.id, s.name, m.role FROM spaces s JOIN members m ON s.id=m.space_id WHERE m.user_id=? ORDER BY s.name",
    who.user.id,
  );
  for (const row of rows) {
    const sid = String(row.id);
    if (!store.scopeAllowed(who, sid)) continue;
    const kb = store.knowledgeBases.get(sid);
    spaces.push({
      id: sid,
      name: String(row.name),
      kind: kb ? "knowledge_base" : "shared",
      role: String(row.role),
      ...(kb ? { homePageId: kb.homePageId, archived: Boolean(kb.archived) } : {}),
    });
  }
  return spaces;
}

export function listAgentPages(store: Store, who: Actor, rawQuery: unknown) {
  const input = listPagesQuerySchema.parse(rawQuery ?? {});
  const summary = input.summary === "1" || input.summary === "true";
  const includeTrashed = input.includeTrashed === "1" || input.includeTrashed === "true";
  const excludeArchived = input.includeArchived === "0" || input.includeArchived === "false";
  const hasFilter = summary || input.space !== undefined || input.parentId !== undefined || includeTrashed || excludeArchived;
  if (!hasFilter) {
    const pages = store.pagesState(who);
    return Object.values(pages)
      .filter((page) => page.kind !== "memo" && page.kind !== "todo" && !inTrash(pages, page.id))
      .map((page) => store.pageDto(who, page.id));
  }

  const wantedScope = input.space !== undefined
    ? store.scope(who, input.space === "personal" ? "personal" : input.space)
    : undefined;
  if (input.parentId !== undefined && input.parentId !== "top") {
    store.page(who, input.parentId);
  }
  const pages = store.projectScopes(who, ["pages"], wantedScope).pages;
  const childCounts = new Map<string, number>();
  for (const page of Object.values(pages)) {
    if (page.kind === "memo" || page.kind === "todo" || isPurging(pages, page.id)) continue;
    if (!includeTrashed && inTrash(pages, page.id)) continue;
    if (page.parent_id) childCounts.set(page.parent_id, (childCounts.get(page.parent_id) ?? 0) + 1);
  }

  const matched: NotePage[] = [];
  for (const page of Object.values(pages)) {
    if (page.kind === "memo" || page.kind === "todo" || isPurging(pages, page.id)) continue;
    if (!includeTrashed && inTrash(pages, page.id)) continue;
    const pageScope = resolveScopeOf(pages, page, who.user.id);
    if (wantedScope && pageScope !== wantedScope) continue;
    if (excludeArchived) {
      const kb = store.knowledgeBases.get(pageScope);
      if (isShelved(pages, page.id) || Boolean(kb?.archived)) continue;
    }
    if (input.parentId === "top") {
      if ((page.parent_id ?? null) !== null) continue;
    } else if (input.parentId !== undefined && page.parent_id !== input.parentId) {
      continue;
    }
    matched.push(page);
  }

  if (!summary) {
    return matched.map((page) => store.pageDto(who, page.id));
  }
  return matched.map((page) => {
    const pageScope = resolveScopeOf(pages, page, who.user.id);
    return {
      id: page.id,
      title: page.title,
      kind: page.kind,
      parent_id: page.parent_id ?? null,
      scope: pageScope,
      spaceId: externalScope(pageScope),
      updated_at: page.updated_at,
      shelved: isShelved(pages, page.id),
      trashed: inTrash(pages, page.id),
      childCount: childCounts.get(page.id) ?? 0,
    };
  });
}

export function exportPageMarkdown(store: Store, who: Actor, pageId: string) {
  const { page, scope } = store.page(who, pageId);
  if (page.kind !== "document" && page.kind !== "canvas" && page.kind !== "typst" && page.kind !== "slides") {
    fail(400, "只有文档、画布、Typst 或演示文稿页面支持导出文本。", "bad_request");
  }
  if (page.kind === "typst") {
    return { id: page.id, title: page.title, revision: store.revision(scope, pageId), scope, markdown: typstPageToMarkdown(page) };
  }
  // Page mentions read as their titles; look each referenced page up by
  // record (the projection only holds this page's ancestors).
  const titles = new Map<string, string>([[page.id, page.title]]);
  for (const block of Object.values(page.block_tree.by_id)) {
    for (const run of block.content) {
      const pageRef = run.mention?.kind === "page" ? run.mention.page_id : undefined;
      if (!pageRef || titles.has(pageRef)) continue;
      const record = store.pageRecord(who, pageRef);
      const content = record?.title_content as Array<{ text?: string }> | undefined;
      titles.set(pageRef, Array.isArray(content) ? content.map((run) => run.text ?? "").join("") : "");
    }
  }
  const titleOf = (id: string) => titles.get(id) ?? "";
  const fileScope = scope.startsWith("user:") ? "personal" : scope;
  const href = (file: StoredFile) => `/api/v1/files/${fileScope}?path=${encodeURIComponent(file.path)}`;
  const markdown = page.kind === "canvas"
    ? canvasTreeToMarkdown(page.block_tree, titleOf, href, readableDescriber(titleOf))
    : page.kind === "slides"
      ? slidesPageToMarkdown(page, titleOf, href, readableDescriber(titleOf))
      : blockTreeToMarkdown(page.block_tree, titleOf, href, readableDescriber(titleOf));
  return { id: page.id, title: page.title, revision: store.revision(scope, pageId), scope, markdown };
}

export function exportPageRaw(store: Store, who: Actor, pageId: string) {
  const { page, scope } = store.page(who, pageId);
  const spec = resolveSourceFileExport(page);
  if (!spec) {
    fail(400, "该页面不支持原文件导出（仅适用于导入的源码/配置/纯文本文件及 Typst 页面）。", "not_source_file");
  }
  const mentioned = new Map<string, NotePage>([[page.id, page]]);
  for (const block of Object.values(page.block_tree.by_id)) {
    for (const run of block.content) {
      const pageRef = run.mention?.kind === "page" ? run.mention.page_id : undefined;
      if (!pageRef || mentioned.has(pageRef)) continue;
      const record = store.pageRecord(who, pageRef);
      const content = record?.title_content as Array<{ text?: string }> | undefined;
      const title = Array.isArray(content) ? content.map((item) => item.text ?? "").join("") : "";
      mentioned.set(pageRef, { id: pageRef, title } as NotePage);
    }
  }
  const content = extractSourceFileContent(page, mentioned);
  return {
    id: page.id,
    title: page.title,
    revision: store.revision(scope, pageId),
    scope,
    fileName: spec.fileName,
    ext: spec.ext,
    mimeType: spec.mimeType,
    mode: spec.mode,
    content,
  };
}

export function patchDocumentPage(store: Store, who: Actor, pageId: string, rawInput: unknown) {
  store.page(who, pageId);
  const input = patchPageInputSchema.parse(rawInput);
  store.transaction(() => {
    const { page, scope } = store.page(who, pageId); store.scope(who, scope.startsWith("user:") ? "personal" : scope, true);
    if (input.baseRevision !== store.revision(scope, pageId)) fail(409, "页面已被修改。请重新读取。", "conflict");
    if (input.text !== undefined && input.markdown !== undefined) fail(400, "text 与 markdown 只能提供一个。", "bad_request");
    if (input.markdown !== undefined && page.kind !== "document") {
      fail(400, "只有文档页面支持直接覆盖 markdown。", "bad_request");
    }
    if (input.text !== undefined && page.kind !== "document" && page.kind !== "typst") {
      fail(400, "只有文档或 Typst 页面支持直接覆盖 text。", "bad_request");
    }
    if (input.app && page.kind !== "app") fail(400, "只有应用页面接受 app 字段。", "bad_request");
    if (input.canvas && page.kind !== "canvas") fail(400, "只有画布页面接受 canvas 配置。", "bad_request");
    if (input.slides && page.kind !== "slides") fail(400, "只有演示文稿页面接受 slides 配置。", "bad_request");
    if (input.app?.draft !== undefined && Buffer.byteLength(input.app.draft, "utf8") > APP_SOURCE_BUDGET_BYTES) fail(400, "源码超过 2MB 上限。", "bad_request");
    const bindings = input.app?.databases ? normalizeBindings(input.app.databases) : undefined;
    if (bindings) {
      if (bindings.length !== input.app!.databases!.length) fail(400, "数据源绑定重复或无效。", "bad_request");
      for (const binding of bindings) {
        let target;
        try { target = store.page(who, binding.id); } catch { fail(400, "数据源不存在或不可访问。", "bad_request"); }
        if (target!.page.kind !== "database") fail(400, "数据源必须是 Database 页面。", "bad_request");
        if (target!.scope !== scope) fail(400, "数据源必须与应用处于同一权限范围。", "bad_request");
      }
    }
    const next = { ...page, updated_at: currentTime(), updated_by: asAuthor(who) };
    applyPageAppearance(store, who, scope, next, input);
    store.checkpoint(who, pageId, "Agent 修改前");
    if (input.title !== undefined) { next.title = input.title; delete next.title_content; }
    if (input.text !== undefined) {
      if (page.kind === "typst") {
        const existingSources = typstSourceBlocks(page.block_tree);
        const mainBlock = existingSources[0];
        if (mainBlock) {
          next.block_tree = {
            by_id: {
              ...page.block_tree.by_id,
              [mainBlock.id]: { ...mainBlock, content: input.text ? [{ text: input.text }] : [] },
            },
          };
        } else {
          const blockId = id();
          next.block_tree = {
            by_id: { ...page.block_tree.by_id, [blockId]: createTypstSourceBlock(blockId, input.text) },
          };
        }
      } else {
        const blockId = id();
        next.block_tree = { by_id: { [blockId]: { id: blockId, kind: "text", parent_id: null, order: 1024, content: [{ text: input.text }] } } };
      }
    }
    if (input.markdown !== undefined) {
      next.block_tree = agentMarkdownToBlockTree(store, who, scope, input.markdown, id);
      if (!Object.keys(next.block_tree.by_id).length) {
        const blockId = id(); next.block_tree = { by_id: { [blockId]: { id: blockId, kind: "text", parent_id: null, order: 1024, content: [] } } };
      }
    }
    if (input.app) {
      next.app = {
        ...next.app,
        ...(input.app.draft !== undefined ? (input.app.draft ? { draft: input.app.draft } : {}) : {}),
        ...(bindings !== undefined ? { databases: bindings } : {}),
      };
      if (input.app.draft === "") delete next.app.draft;
    }
    if (input.canvas) {
      next.canvas = normalizeCanvasConfig({
        ...next.canvas,
        ...input.canvas,
      });
    }
    if (input.slides) {
      next.slides = normalizeSlidesConfig({
        ...next.slides,
        ...input.slides,
      });
    }
    store.savePage(scope, next, who, input.title !== undefined ? "修改了标题" : "修改了页面属性");
    recordTokenEvent(store.db, who.tokenId, { action: "edit", pageId, pageTitle: next.title });
  });
  return store.pageDto(who, pageId);
}
