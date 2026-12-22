import { useMemo } from "react";
import { BLOCK_ORDER_STEP, createBlock, orderedBlocks, pageName } from "../../core/block-tree";
import { isImageType } from "../../core/files";
import { createId } from "../../core/ids";
import { inlineFromText, MENTION_CHAR } from "../../core/inline-content";
import { inTrash } from "../../core/page-tree";
import { navigationSpaceOf } from "../../core/space-navigation";
import { titleRuns } from "../../core/title";
import type { Block, BlockTree, InlineContent, LoadedNotePage, NotePage, SpaceSummary, StoredFile } from "../../core/types";
import { foldSearchText } from "../editor/landing";
import type { TodoDto } from "./todo-api";

export interface PageOption {
  id: string;
  title: string;
  spaceId: string;
  spaceLabel: string;
  updatedAt: string;
}

export type InlineMentionEntry =
  | { kind: "page"; option: PageOption }
  | { kind: "create"; title: string };

export const INLINE_MENTION_LIMIT = 8;

export function hasTodoTreeContent(tree: BlockTree): boolean {
  return Object.values(tree.by_id).some((block) => (
    block.kind === "divider"
    || (block.kind === "file" && Boolean(block.file))
    || (block.kind === "embed" && Boolean(block.embed))
    || block.kind === "table"
    || block.content.some((run) => Boolean(run.mention) || Boolean(run.text.trim()))
  ));
}

export function ensureEditableTree(tree: BlockTree | undefined): BlockTree {
  if (tree && Object.keys(tree.by_id).length > 0) return structuredClone(tree);
  const id = createId("block");
  return { by_id: { [id]: createBlock(id) } };
}

export function makeTodoStandalonePage(id: string, tree: BlockTree): LoadedNotePage {
  const now = new Date().toISOString();
  return {
    id,
    kind: "document",
    icon: "",
    title: "",
    title_content: [],
    parent_id: null,
    created_at: now,
    updated_at: now,
    created_by: "",
    updated_by: "",
    block_tree: tree,
  };
}

export function treeSignature(tree: BlockTree): string {
  return JSON.stringify(orderedBlocks(tree));
}

export function todoTitleRuns(todo: Pick<TodoDto, "title" | "titleContent">): InlineContent {
  if (todo.titleContent?.length) return titleRuns(todo.titleContent);
  return todo.title ? titleRuns(inlineFromText(todo.title)) : [];
}

export function titleContentSignature(content: InlineContent): string {
  return JSON.stringify(titleRuns(content));
}

export function appendFilesToTodoTree(tree: BlockTree, files: readonly StoredFile[]): BlockTree {
  if (!files.length) return tree;
  const byId: Record<string, Block> = { ...tree.by_id };
  const roots = orderedBlocks(tree, null);
  // If the tree has only one blank text block, reuse its slot for the first attachment.
  let order = (roots.at(-1)?.order ?? 0) + BLOCK_ORDER_STEP;
  let reusableBlank = roots.length === 1
    && roots[0].kind === "text"
    && roots[0].content.length === 0
    ? roots[0]
    : null;
  for (const file of files) {
    const isImg = isImageType(file.type);
    if (reusableBlank) {
      const id = reusableBlank.id;
      byId[id] = isImg
        ? { ...reusableBlank, kind: "text", content: [{ text: MENTION_CHAR, mention: { kind: "image", file } }] }
        : { ...reusableBlank, kind: "file", file, content: [] };
      reusableBlank = null;
      continue;
    }
    const id = createId("block");
    byId[id] = isImg
      ? createBlock(id, "text", { order, content: [{ text: MENTION_CHAR, mention: { kind: "image", file } }] })
      : createBlock(id, "file", { order, file, content: [] });
    order += BLOCK_ORDER_STEP;
  }
  return { by_id: byId };
}

export function hasDataTransferFiles(data: DataTransfer | null | undefined): boolean {
  if (!data) return false;
  if (data.files && data.files.length > 0) return true;
  return Array.from(data.types ?? []).includes("Files");
}

function rankPageMatch(title: string, needle: string): number {
  if (!needle) return 0;
  const folded = foldSearchText(title);
  if (folded.startsWith(needle)) return 0;
  if (folded.split(/[\s\-_/]+/).some((word) => word.startsWith(needle))) return 1;
  return folded.includes(needle) ? 2 : -1;
}

export function useTodoPageOptions(
  pages: Record<string, NotePage>,
  spaces: Record<string, SpaceSummary>,
  activeSpaceId: string,
): PageOption[] {
  return useMemo(() => {
    const out: PageOption[] = [];
    for (const page of Object.values(pages)) {
      if (page.kind === "memo" || page.kind === "todo" || inTrash(pages, page.id)) continue;
      const spaceId = navigationSpaceOf(pages, spaces, page.id);
      const space = spaces[spaceId];
      out.push({
        id: page.id,
        title: pageName(page) || "Untitled",
        spaceId,
        spaceLabel: space?.knowledgeBase ? space.name : "个人空间",
        updatedAt: page.updated_at || page.created_at || "",
      });
    }
    out.sort((left, right) => {
      const leftPersonal = left.spaceId === activeSpaceId ? 0 : 1;
      const rightPersonal = right.spaceId === activeSpaceId ? 0 : 1;
      if (leftPersonal !== rightPersonal) return leftPersonal - rightPersonal;
      return right.updatedAt.localeCompare(left.updatedAt) || left.title.localeCompare(right.title);
    });
    return out;
  }, [activeSpaceId, pages, spaces]);
}

export function buildInlineMentionItems(
  options: readonly PageOption[],
  query: string,
): InlineMentionEntry[] {
  const trimmed = query.trim();
  const needle = foldSearchText(trimmed);
  const ranked: Array<{ option: PageOption; score: number; index: number }> = [];
  for (let i = 0; i < options.length; i += 1) {
    const opt = options[i];
    if (!needle) {
      ranked.push({ option: opt, score: 0, index: i });
      continue;
    }
    const titleScore = rankPageMatch(opt.title, needle);
    const spaceScore = titleScore >= 0 ? titleScore : foldSearchText(opt.spaceLabel).includes(needle) ? 3 : -1;
    if (spaceScore >= 0) ranked.push({ option: opt, score: spaceScore, index: i });
  }
  ranked.sort((a, b) => a.score - b.score || a.index - b.index);
  const items: InlineMentionEntry[] = ranked
    .slice(0, INLINE_MENTION_LIMIT)
    .map((entry) => ({ kind: "page", option: entry.option }));
  if (trimmed) {
    items.push({ kind: "create", title: trimmed });
  }
  return items;
}

export function shiftDateKey(dateKey: string, deltaDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return dateKey;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  const y = dt.getUTCFullYear();
  const mo = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${mo}-${d}`;
}
