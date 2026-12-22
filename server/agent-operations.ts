import type { Express, Request } from "express";
import { z } from "zod";
import { BLOCK_KINDS, CONTENT_COLORS } from "../schema.ts";
import {
  applyPageOp,
  blockFieldKey,
  clonePageState,
  pageStateFromRecords,
  parentOf,
  readField,
  wouldCreateCycle,
} from "../src/collaboration/ot/page.ts";
import { isValidTextBoundary, normalizeRichText, richTextLength } from "../src/collaboration/ot/text.ts";
import type { PageOp, TextStep } from "../src/collaboration/protocol.ts";
import { CANVAS_INK_MAX_BYTES, CANVAS_INK_MAX_POINTS_PER_STROKE, CANVAS_INK_MAX_STROKES_PER_BLOCK } from "../src/core/canvas.ts";
import { normalizeEmbed } from "../src/core/embeds.ts";
import { markdownInlineToContent } from "../src/core/inline-markdown.ts";
import { isKeptLink } from "../src/core/inline-content.ts";
import { storedRuns } from "../src/core/stored-runs.ts";
import type { RichText } from "../src/platform/schema.ts";
import { checkedStoredFile, storedFileSchema } from "./agent-files.ts";
import { agentMarkdownToBlockTree } from "./agent-markdown.ts";
import { fail, hash, id, type Actor, type Store } from "./store.ts";
import { recordTokenEvent } from "./token-identity.ts";

const identifier = z.string().min(1).max(256);
const position = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const toggle = z.boolean().nullable().optional();
const marks = z.object({
  bold: toggle, italic: toggle, underline: toggle, strike: toggle, code: toggle,
  link: z.string().max(4096).refine(isKeptLink, "链接必须使用 http、https、mailto 或页面引用。").nullable().optional(),
  color: z.enum(CONTENT_COLORS).nullable().optional(),
}).strict();
const inlineFormat = z.enum(["markdown"]).optional();
const canvasFrameSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  w: z.number().finite().min(1).max(100000),
  h: z.number().finite().min(1).max(100000),
  z: z.number().finite().optional(),
}).strict();
const canvasShapeSchema = z.object({
  kind: z.enum(["rect", "ellipse", "diamond", "sticky"]),
}).strict();
const canvasEdgeSideSchema = z.enum(["auto", "top", "right", "bottom", "left"]);
const canvasEdgeSchema = z.object({
  from: identifier,
  to: identifier,
  from_side: canvasEdgeSideSchema.optional(),
  to_side: canvasEdgeSideSchema.optional(),
  from_point: z.tuple([z.number().finite().min(0).max(1), z.number().finite().min(0).max(1)]).optional(),
  to_point: z.tuple([z.number().finite().min(0).max(1), z.number().finite().min(0).max(1)]).optional(),
  arrow: z.enum(["end", "both", "none"]).optional(),
  style: z.enum(["solid", "dashed"]).optional(),
}).strict();
const canvasInkStrokeSchema = z.object({
  id: identifier,
  points: z.array(z.tuple([z.number().finite().min(0).max(1), z.number().finite().min(0).max(1)])).min(1).max(CANVAS_INK_MAX_POINTS_PER_STROKE),
  width: z.number().finite().min(0.5).max(64),
  color: z.string().min(1).max(64),
  opacity: z.number().finite().min(0.05).max(1).optional(),
}).strict();
const canvasInkSchema = z.object({
  strokes: z.array(canvasInkStrokeSchema).max(CANVAS_INK_MAX_STROKES_PER_BLOCK),
}).strict().refine(
  (value) => Buffer.byteLength(JSON.stringify(value), "utf8") <= CANVAS_INK_MAX_BYTES,
  "手写墨迹单块字节大小超出 64KB 上限。",
);
const operationSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("insert_text"), blockId: identifier, index: z.union([z.literal("start"), z.literal("end"), position]), text: z.string().max(100000), format: inlineFormat }).strict(),
  z.object({ type: z.literal("delete_text"), blockId: identifier, index: position, length: position }).strict(),
  z.object({ type: z.literal("format_text"), blockId: identifier, index: position, length: position, marks }).strict(),
  z.object({
    type: z.literal("insert_block"),
    id: identifier.optional(),
    parentId: identifier.nullable().optional(),
    afterId: identifier.optional(),
    text: z.string().max(100000).default(""),
    kind: z.enum(BLOCK_KINDS).optional(),
    color: z.enum(CONTENT_COLORS).optional(),
    file: storedFileSchema.optional(),
    embed: z.record(z.string(), z.unknown()).optional(),
    frame: canvasFrameSchema.optional(),
    shape: canvasShapeSchema.optional(),
    edge: canvasEdgeSchema.optional(),
    ink: canvasInkSchema.optional(),
    format: inlineFormat,
  }).strict(),
  z.object({
    type: z.literal("update_block"),
    blockId: identifier,
    kind: z.enum(BLOCK_KINDS).optional(),
    color: z.enum(CONTENT_COLORS).nullable().optional(),
    embed: z.record(z.string(), z.unknown()).nullable().optional(),
    frame: canvasFrameSchema.partial().nullable().optional(),
    shape: canvasShapeSchema.nullable().optional(),
    edge: canvasEdgeSchema.nullable().optional(),
    ink: canvasInkSchema.nullable().optional(),
  }).strict(),
  z.object({ type: z.literal("insert_image"), blockId: identifier, index: z.union([z.literal("start"), z.literal("end"), position]), file: storedFileSchema, width: z.number().int().min(16).max(10000).optional() }).strict(),
  z.object({ type: z.literal("insert_page_link"), blockId: identifier, index: z.union([z.literal("start"), z.literal("end"), position]), pageId: identifier, expanded: z.boolean().optional(), locked: z.boolean().optional() }).strict(),
  z.object({ type: z.literal("insert_blocks"), parentId: identifier.optional(), afterId: identifier.optional(), markdown: z.string().max(100000) }).strict(),
  z.object({ type: z.literal("delete_block"), blockId: identifier }).strict(),
  z.object({ type: z.literal("move_block"), blockId: identifier, parentId: identifier.nullable().optional(), order: z.number().finite() }).strict(),
]);
const commandSchema = z.object({
  requestId: z.string().min(1).max(256),
  generation: z.string().min(1).max(100).optional(),
  epoch: z.string().min(1).max(100).optional(),
  baseRevision: z.string().min(1).max(100).optional(),
  baseSeq: z.number().int().min(0).optional(),
  mode: z.literal("apply").default("apply"),
  operations: z.array(operationSchema).min(1).max(100),
}).strict().superRefine((val, ctx) => {
  if (!val.generation && !val.epoch) {
    ctx.addIssue({ code: "custom", path: ["epoch"], message: "必须提供 epoch 或 generation。" });
  } else if (val.generation && val.epoch && val.generation !== val.epoch) {
    ctx.addIssue({ code: "custom", path: ["epoch"], message: "epoch 与 generation 必须一致。" });
  }
});
type Operation = z.infer<typeof operationSchema>;
type Command = z.infer<typeof commandSchema>;
type Reply = { status: number; body: object };

const externalScope = (actual: string) => actual.startsWith("user:") ? "personal" : actual;
const structural = (operation: Operation) =>
  operation.type === "insert_block" ||
  operation.type === "update_block" ||
  operation.type === "insert_blocks" ||
  operation.type === "delete_block" ||
  operation.type === "move_block";
const needsRevision = (operations: Operation[]) =>
  operations.some((operation) => structural(operation) || operation.type !== "insert_text" || typeof operation.index === "number");

function authorizedPage(store: Store, who: Actor, pageId: string, write: boolean, requestedScope?: string) {
  const found = store.page(who, pageId);
  const scopeName = externalScope(found.scope);
  const actual = store.scope(who, scopeName, write);
  if (requestedScope !== undefined && store.scope(who, requestedScope, write) !== actual) fail(404, "页面不属于指定空间。", "not_found");
  return { ...found, scopeName };
}

function assertBoundary(runs: RichText, index: number): void {
  if (index > richTextLength(runs)) fail(400, "文字范围超出段落。", "bad_request");
  if (!isValidTextBoundary(runs, index)) fail(400, "文字范围不能切开 emoji 字符。", "bad_request");
}

function runsToInsertSteps(runs: RichText): TextStep[] {
  const steps: TextStep[] = [];
  for (const run of normalizeRichText(runs)) {
    if (run.embed !== undefined) {
      steps.push(run.marks ? { insert: { embed: structuredClone(run.embed) }, marks: structuredClone(run.marks) } : { insert: { embed: structuredClone(run.embed) } });
    } else if (typeof run.text === "string" && run.text.length) {
      steps.push(run.marks ? { insert: run.text, marks: structuredClone(run.marks) } : { insert: run.text });
    }
  }
  return steps;
}

/** Translate Agent HTTP operations into semantic `PageOp[]` verified against the live page state. */
function translateOperations(
  store: Store,
  who: Actor,
  actualScope: string,
  pageId: string,
  operations: Operation[],
): PageOp[] {
  const bundle = store.pageBundle(actualScope, pageId);
  if (!bundle.page) fail(404, "页面不存在。", "not_found");
  const working = clonePageState(pageStateFromRecords(pageId, bundle.page, bundle.blocks));
  const planned: PageOp[] = [];

  const emit = (op: PageOp) => {
    applyPageOp(working, op, "materialize");
    planned.push(op);
  };

  const requireBlock = (blockId: string) => {
    const block = working.blocks.get(blockId);
    if (!block) fail(404, "段落不存在或不属于当前页面。", "not_found");
    return block;
  };
  const requireContainerParent = (parentId: string) => {
    const parent = requireBlock(parentId);
    if (["canvas_group", "canvas_shape", "canvas_edge", "canvas_ink", "divider", "table", "file", "embed"].includes(String(parent.kind))) {
      fail(400, `${String(parent.kind)} 不能包含子段落。`, "bad_request");
    }
    return parent;
  };

  const readBlockText = (blockId: string): RichText => {
    requireBlock(blockId);
    return readField(working, blockFieldKey(pageId, blockId)) ?? [];
  };

  for (const operation of operations) {
    if (operation.type === "insert_block") {
      const after = operation.afterId ? requireBlock(operation.afterId) : undefined;
      const parentId = operation.parentId !== undefined ? operation.parentId : (after ? parentOf(after) : null);
      if (parentId !== null) requireContainerParent(parentId);
      const kind = operation.file !== undefined ? "file" : operation.kind ?? "text";
      if (kind === "canvas_edge" && !operation.edge) fail(400, "canvas_edge 必须提供 edge 字段。", "bad_request");
      if ((kind === "canvas_card" || kind === "canvas_group" || kind === "canvas_shape" || kind === "canvas_ink") && !operation.frame) {
        fail(400, `${kind} 必须提供 frame 坐标框。`, "bad_request");
      }
      if (kind === "canvas_ink" && !operation.ink) fail(400, "canvas_ink 必须提供 ink 笔画数据。", "bad_request");
      if (operation.id !== undefined && working.blocks.has(operation.id)) {
        fail(409, "指定段落 ID 已存在。", "conflict");
      }
      const file = operation.file === undefined ? undefined : checkedStoredFile(store, who, actualScope, operation.file);
      const normalizedEmbed = operation.embed !== undefined ? normalizeEmbed(operation.embed) : undefined;
      if (operation.embed !== undefined && !normalizedEmbed) {
        fail(400, "embed 仅支持受支持的 YouTube 或 X 链接格式。", "bad_request");
      }
      const blockId = operation.id ?? id();
      const content: RichText = operation.format === "markdown"
        ? normalizeRichText(storedRuns(markdownInlineToContent(operation.text)) as RichText)
        : operation.text ? [{ text: operation.text }] : [];
      emit({
        type: "create_block",
        block: {
          id: blockId,
          page: pageId,
          kind,
          ...(file ? { file } : {}),
          ...(normalizedEmbed ? { embed: normalizedEmbed } : {}),
          ...(operation.color ? { color: operation.color } : {}),
          ...(operation.frame ? { frame: operation.frame } : {}),
          ...(operation.shape ? { shape: operation.shape } : {}),
          ...(operation.edge ? { edge: operation.edge } : {}),
          ...(operation.ink ? { ink: operation.ink } : {}),
          ...(parentId ? { parent_id: parentId } : {}),
          content,
        },
        parentId,
        ...(after && parentOf(after) === parentId ? { afterId: String(after.id) } : {}),
      });
      continue;
    }

    if (operation.type === "update_block") {
      const existing = requireBlock(operation.blockId);
      const patch: Record<string, unknown> = {};
      if (operation.kind !== undefined) patch.kind = operation.kind;
      if (operation.color !== undefined) patch.color = operation.color;
      if (operation.embed !== undefined) {
        if (operation.embed === null) {
          patch.embed = null;
        } else {
          const normalizedEmbed = normalizeEmbed(operation.embed);
          if (!normalizedEmbed) fail(400, "embed 仅支持受支持的 YouTube 或 X 链接格式。", "bad_request");
          patch.embed = normalizedEmbed;
        }
      }
      if (operation.frame !== undefined) {
        if (operation.frame === null) {
          patch.frame = null;
        } else if (!existing.frame && (
          operation.frame.x === undefined ||
          operation.frame.y === undefined ||
          operation.frame.w === undefined ||
          operation.frame.h === undefined
        )) {
          fail(400, "首次设置 frame 必须提供完整的 x、y、w、h。", "bad_request");
        } else {
          patch.frame = operation.frame;
        }
      }
      if (operation.shape !== undefined) patch.shape = operation.shape;
      if (operation.edge !== undefined) patch.edge = operation.edge;
      if (operation.ink !== undefined) patch.ink = operation.ink;
      if (Object.keys(patch).length) {
        emit({ type: "set_block_fields", blockId: operation.blockId, patch });
      }
      continue;
    }

    if (operation.type === "insert_blocks") {
      const after = operation.afterId ? requireBlock(operation.afterId) : undefined;
      const rootParent = operation.parentId !== undefined
        ? (requireContainerParent(operation.parentId), operation.parentId)
        : (after ? parentOf(after) : null);
      if (bundle.page.kind === "canvas" && rootParent === null) {
        fail(400, "画布顶层不能直接批量插入 Markdown 段落，请指定目标 canvas_card 的 parentId。", "bad_request");
      }
      if (rootParent !== null) requireContainerParent(rootParent);
      const tree = agentMarkdownToBlockTree(store, who, actualScope, operation.markdown, id);
      const ordered = Object.values(tree.by_id).sort((a, b) => {
        const depth = (block: typeof a): number => block.parent_id ? depth(tree.by_id[block.parent_id]) + 1 : 0;
        return depth(a) - depth(b) || a.order - b.order;
      });
      let cursorAfterId = after ? String(after.id) : undefined;
      for (const block of ordered) {
        const isRoot = !block.parent_id;
        const targetParent = isRoot ? rootParent : block.parent_id!;
        const { parent_id: _p, ...rest } = block;
        const content = normalizeRichText(storedRuns(block.content) as RichText);
        emit({
          type: "create_block",
          block: {
            ...rest,
            page: pageId,
            ...(targetParent ? { parent_id: targetParent } : {}),
            content,
          },
          parentId: targetParent,
          ...(isRoot && cursorAfterId ? { afterId: cursorAfterId } : {}),
        });
        if (isRoot) cursorAfterId = block.id;
      }
      continue;
    }

    if (operation.type === "insert_page_link") {
      requireBlock(operation.blockId);
      if (operation.pageId === pageId) fail(400, "页面不能嵌入自身。", "bad_request");
      const target = store.page(who, operation.pageId);
      const targetTrash = store.pageTrashState(target.scope, target.page.id);
      if (targetTrash.archived || targetTrash.purging) fail(404, "目标页面不存在。", "not_found");
      const current = readBlockText(operation.blockId);
      const index = operation.index === "start" ? 0 : operation.index === "end" ? richTextLength(current) : operation.index;
      assertBoundary(current, index);
      const mention = { mention: { kind: "page", page_id: operation.pageId, ...(operation.expanded ? { expanded: true } : {}), ...(operation.locked ? { locked: true } : {}) } };
      const steps: TextStep[] = [...(index > 0 ? [{ retain: index }] : []), { insert: { embed: mention } }];
      emit({ type: "text", field: blockFieldKey(pageId, operation.blockId), ops: steps });
      continue;
    }

    if (operation.type === "insert_image") {
      const row = requireBlock(operation.blockId);
      if (["file", "table", "divider", "embed", "canvas_card", "canvas_group", "canvas_shape", "canvas_edge", "canvas_ink"].includes(String(row.kind))) {
        fail(400, "图片只能放进文字段落。", "bad_request");
      }
      const file = checkedStoredFile(store, who, actualScope, operation.file, true);
      const current = readBlockText(operation.blockId);
      const index = operation.index === "start" ? 0 : operation.index === "end" ? richTextLength(current) : operation.index;
      assertBoundary(current, index);
      const mention = { mention: { kind: "image", file, ...(operation.width ? { width: operation.width } : {}) } };
      const steps: TextStep[] = [...(index > 0 ? [{ retain: index }] : []), { insert: { embed: mention } }];
      emit({ type: "text", field: blockFieldKey(pageId, operation.blockId), ops: steps });
      continue;
    }

    if (operation.type === "delete_block") {
      requireBlock(operation.blockId);
      const remove = new Set([operation.blockId]);
      for (let changed = true; changed;) {
        changed = false;
        for (const [blockId, row] of working.blocks) {
          if (!remove.has(blockId) && remove.has(parentOf(row) ?? "")) {
            remove.add(blockId);
            changed = true;
          }
          if (!remove.has(blockId) && row.kind === "canvas_edge" && row.edge && typeof row.edge === "object") {
            const edge = row.edge as { from?: unknown; to?: unknown };
            if ((typeof edge.from === "string" && remove.has(edge.from)) || (typeof edge.to === "string" && remove.has(edge.to))) {
              remove.add(blockId);
              changed = true;
            }
          }
        }
      }
      emit({ type: "delete_blocks", blockIds: [...remove] });
      continue;
    }

    if (operation.type === "move_block") {
      const row = requireBlock(operation.blockId);
      const parent = operation.parentId === undefined ? parentOf(row) : operation.parentId;
      if (parent !== null) requireContainerParent(parent);
      if (parent === operation.blockId) fail(400, "段落不能成为自身的父段落。", "bad_request");
      if (wouldCreateCycle(working, operation.blockId, parent)) fail(400, "段落不能形成循环。", "bad_request");
      // Explicit numeric order: resolve nearest sibling anchors so semantic move lands at requested order.
      const siblings = [...working.blocks.values()]
        .filter((b) => String(b.id) !== operation.blockId && parentOf(b) === parent)
        .sort((a, b) => Number(a.order ?? 0) - Number(b.order ?? 0) || String(a.id).localeCompare(String(b.id)));
      const after = [...siblings].reverse().find((b) => Number(b.order ?? 0) < operation.order);
      const before = siblings.find((b) => Number(b.order ?? 0) >= operation.order);
      emit({
        type: "move_blocks",
        blockIds: [operation.blockId],
        parentId: parent,
        ...(after ? { afterId: String(after.id) } : {}),
        ...(before ? { beforeId: String(before.id) } : {}),
        assignedOrders: { [operation.blockId]: operation.order },
      });
      // Ensure explicit requested numeric order is preserved when unambiguous.
      const placed = working.blocks.get(operation.blockId);
      if (placed) placed.order = operation.order;
      continue;
    }

    const current = readBlockText(operation.blockId);
    const index = operation.index === "start" ? 0 : operation.index === "end" ? richTextLength(current) : operation.index;
    assertBoundary(current, index);

    if (operation.type === "insert_text") {
      const insertSteps: TextStep[] = operation.format === "markdown"
        ? runsToInsertSteps(storedRuns(markdownInlineToContent(operation.text)) as RichText)
        : operation.text ? [{ insert: operation.text }] : [];
      if (insertSteps.length) {
        const steps: TextStep[] = [...(index > 0 ? [{ retain: index }] : []), ...insertSteps];
        emit({ type: "text", field: blockFieldKey(pageId, operation.blockId), ops: steps });
      }
    } else if (operation.type === "delete_text") {
      const end = index + operation.length;
      if (!Number.isSafeInteger(end)) fail(400, "文字范围无效。", "bad_request");
      assertBoundary(current, end);
      if (operation.length > 0) {
        const steps: TextStep[] = [...(index > 0 ? [{ retain: index }] : []), { delete: operation.length }];
        emit({ type: "text", field: blockFieldKey(pageId, operation.blockId), ops: steps });
      }
    } else if (operation.type === "format_text") {
      const end = index + operation.length;
      if (!Number.isSafeInteger(end)) fail(400, "文字范围无效。", "bad_request");
      assertBoundary(current, end);
      const cleanMarks = Object.fromEntries(Object.entries(operation.marks).filter(([, value]) => value !== undefined));
      if (operation.length > 0 && Object.keys(cleanMarks).length) {
        const steps: TextStep[] = [...(index > 0 ? [{ retain: index }] : []), { retain: operation.length, marks: cleanMarks }];
        emit({ type: "text", field: blockFieldKey(pageId, operation.blockId), ops: steps });
      }
    }
  }

  return planned;
}

function execute(
  store: Store,
  who: Actor,
  pageId: string,
  scopeName: string,
  actualScope: string,
  input: Pick<Command, "generation" | "epoch" | "baseRevision" | "baseSeq" | "operations">,
): object {
  const current = store.collaboration.snapshot(who, scopeName, pageId);
  if (!current.canEdit) fail(403, "此页面仅可查看。", "read_only");
  const expectedEpoch = input.epoch ?? input.generation;
  if (current.epoch !== expectedEpoch) fail(409, "页面结构或版本已变化。请重新读取。", "generation_conflict");
  if (input.baseSeq === undefined && needsRevision(input.operations) && !input.baseRevision) {
    fail(400, "数值范围与结构操作必须携带页面基础修订。", "bad_request");
  }
  if (input.baseRevision !== undefined && input.baseRevision !== current.revision) {
    fail(409, "页面已有新修改。请重新读取。", "conflict");
  }
  const ops = translateOperations(store, who, actualScope, pageId, input.operations);
  if (ops.length) {
    const baseSeq = input.baseSeq !== undefined ? input.baseSeq : current.seq;
    store.applyBatch(who, [], undefined, [{
      scope: scopeName,
      pageId,
      epoch: current.epoch,
      baseSeq,
      ops,
    }]);
  }
  const dto = store.pageDto(who, pageId);
  recordTokenEvent(store.db, who.tokenId, { action: "edit", pageId, pageTitle: dto.title ?? "" });
  const snapshot = store.collaboration.snapshot(who, scopeName, pageId);
  return { ...dto, collaboration: { scope: snapshot.scope, pageId, generation: snapshot.generation, epoch: snapshot.epoch, seq: snapshot.seq, revision: snapshot.revision } };
}

export function submitPageOperations(store: Store, who: Actor, rawPageId: string, rawInput: unknown): Reply {
  const pageId = identifier.parse(rawPageId);
  return store.transaction<Reply>(() => {
    const { scope, scopeName } = authorizedPage(store, who, pageId, true);
    const input = commandSchema.parse(rawInput);
    const requestId = `agent-ops:${input.requestId}`;
    const digest = hash(JSON.stringify({ pageId, ...input }));
    const cached = store.one("SELECT digest,result FROM requests WHERE user_id=? AND request_id=?", who.user.id, requestId);
    if (cached) {
      if (cached.digest !== digest) fail(409, "请求 ID 已用于其他操作。", "conflict");
      return JSON.parse(String(cached.result)) as Reply;
    }
    store.collaboration.markRequest(input.requestId);
    const reply: Reply = { status: 200, body: execute(store, who, pageId, scopeName, scope, input) };
    store.saveRequest(who.user.id, requestId, digest, reply);
    return reply;
  });
}

/** Register the Agent page operations route before the API catchall. */
export function attachAgentOperations(app: Express, store: Store, actor: (req: Request) => Actor): void {
  app.post("/api/v1/pages/:id/operations", (req, res) => {
    const who = actor(req);
    const result = submitPageOperations(store, who, String(req.params.id), req.body);
    res.status(result.status).json(result.body);
  });
}
