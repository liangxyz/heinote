import type { MemoQuickFilter } from "../../app/ui-context";
import { BLOCK_ORDER_STEP, blocksInOrder, createBlock, orderedBlocks, pageName } from "../../core/block-tree";
import { isImageType } from "../../core/files";
import { createId } from "../../core/ids";
import { MENTION_CHAR } from "../../core/inline-content";
import { extractTagsFromBlockTree, memoMatchesTag, memoSummaryTitle, type MemoTagNode } from "../../core/memos";
import type { Block, BlockTree, InlineContent, LoadedNotePage, NotePage, StoredFile } from "../../core/types";
import type { MemoCommentDto, MemoCounts, MemoDto } from "./memo-api";

export const EMPTY_COUNTS: MemoCounts = { all: 0, pinned: 0, commented: 0, untagged: 0, trashed: 0 };

export type ActiveRecorderTarget =
  | { kind: "composer" }
  | { kind: "edit-memo"; memoId: string }
  | { kind: "comment"; memoId: string }
  | { kind: "edit-comment"; commentId: string };

export interface EditingMemoState {
  sessionKey: string;
  memo: MemoDto;
  tree: BlockTree;
  baseSig: string;
}

export interface EditingCommentState {
  sessionKey: string;
  memoId: string;
  comment: MemoCommentDto;
  tree: BlockTree;
  baseSig: string;
}

export function fullTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16).replace("T", " ");
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16).replace("T", " ");
  const pad = (value: number) => String(value).padStart(2, "0");
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfDate = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const dayDiff = Math.round((startOfToday - startOfDate) / 86_400_000);
  if (dayDiff === 0) return `今天 ${hm}`;
  if (dayDiff === 1) return `昨天 ${hm}`;
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日 ${hm}`;
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${hm}`;
}

export function flattenTagPaths(nodes: MemoTagNode[], out: string[] = []): string[] {
  for (const node of nodes) {
    out.push(node.path);
    if (node.children.length) flattenTagPaths(node.children, out);
  }
  return out;
}

export function freshBlankTree(): BlockTree {
  const id = createId("block");
  return { by_id: { [id]: createBlock(id) } };
}

export function makeStandalonePage(id: string, tree: BlockTree): LoadedNotePage {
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

export function hasTreeContent(tree: BlockTree): boolean {
  return Object.values(tree.by_id).some((block) => (
    block.kind === "divider"
    || (block.kind === "file" && Boolean(block.file))
    || (block.kind === "embed" && Boolean(block.embed))
    || block.kind === "table"
    || block.content.some((run) => Boolean(run.mention) || Boolean(run.text.trim()))
  ));
}

export function treeSignature(tree: BlockTree): string {
  return JSON.stringify(orderedBlocks(tree));
}

export function plainTextOfMemoTree(tree: BlockTree, pages: Readonly<Record<string, NotePage>>): string {
  return [...blocksInOrder(tree)].map((block) => {
    const words = block.content.map((run) => {
      if (!run.mention) return run.text;
      if (run.mention.kind === "page") {
        const target = pages[run.mention.page_id];
        return target ? (pageName(target) || "Untitled") : "Untitled";
      }
      if (run.mention.kind === "date") return `@${run.mention.date}`;
      if (run.mention.kind === "equation") return run.mention.expression;
      if (run.mention.kind === "image" || run.mention.kind === "file") return run.mention.file.name;
      return run.text;
    }).join("");
    if (block.kind === "todo") return `- [${block.checked ? "x" : " "}] ${words}`;
    return words;
  }).join("\n");
}

export function attachmentsOfMemoTree(tree: BlockTree): StoredFile[] {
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

export function mentionsOfMemoTree(tree: BlockTree, pages: Readonly<Record<string, NotePage>>): Array<{ pageId: string; title: string }> {
  const out: Array<{ pageId: string; title: string }> = [];
  const seen = new Set<string>();
  for (const block of blocksInOrder(tree)) {
    for (const run of block.content) {
      if (run.mention?.kind !== "page" || seen.has(run.mention.page_id)) continue;
      seen.add(run.mention.page_id);
      const target = pages[run.mention.page_id];
      out.push({ pageId: run.mention.page_id, title: target ? (pageName(target) || "Untitled") : "Untitled" });
    }
  }
  return out;
}

export function buildOptimisticMemo(
  tempId: string,
  tree: BlockTree,
  pages: Readonly<Record<string, NotePage>>,
  nowIso: string,
): MemoDto {
  const cloned = structuredClone(tree);
  const text = plainTextOfMemoTree(cloned, pages);
  const tags = extractTagsFromBlockTree(cloned);
  return {
    id: tempId,
    parentId: null,
    text,
    markdown: text,
    blockTree: cloned,
    summary: memoSummaryTitle(text),
    tags,
    pinned: false,
    archived: false,
    archivedAt: null,
    attachments: attachmentsOfMemoTree(cloned),
    mentions: mentionsOfMemoTree(cloned, pages),
    comments: [],
    commentCount: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

export function buildOptimisticComment(
  tempId: string,
  parentId: string,
  draft: string,
  attachments: readonly StoredFile[],
  nowIso: string,
): MemoCommentDto {
  const byId: Record<string, Block> = {};
  let order = BLOCK_ORDER_STEP;
  if (draft) {
    for (const line of draft.split("\n")) {
      const bid = createId("block");
      byId[bid] = createBlock(bid, "text", { order, content: line ? [{ text: line }] : [] });
      order += BLOCK_ORDER_STEP;
    }
  }
  for (const file of attachments) {
    const bid = createId("block");
    if (isImageType(file.type)) {
      byId[bid] = createBlock(bid, "text", {
        order,
        content: [{ text: MENTION_CHAR, mention: { kind: "image", file } }],
      });
    } else {
      byId[bid] = createBlock(bid, "file", { order, file, content: [] });
    }
    order += BLOCK_ORDER_STEP;
  }
  if (!Object.keys(byId).length) {
    const bid = createId("block");
    byId[bid] = createBlock(bid);
  }
  const tree: BlockTree = { by_id: byId };
  return {
    id: tempId,
    parentId,
    text: draft,
    markdown: draft,
    blockTree: tree,
    tags: extractTagsFromBlockTree(tree),
    attachments: [...attachments],
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

export function compareMemoDtoDesc(left: MemoDto, right: MemoDto): number {
  const leftPin = left.pinned ? 1 : 0;
  const rightPin = right.pinned ? 1 : 0;
  if (leftPin !== rightPin) return rightPin - leftPin;
  return right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id);
}

export function insertMemoInOrder(list: readonly MemoDto[], item: MemoDto): MemoDto[] {
  const without = list.filter((existing) => existing.id !== item.id);
  const next = [...without, item];
  next.sort(compareMemoDtoDesc);
  return next;
}

export function memoMatchesActiveView(
  memo: MemoDto,
  filter: MemoQuickFilter,
  tagFilter: string | null,
  query: string,
): boolean {
  if (filter === "pinned" && !memo.pinned) return false;
  if (filter === "commented" && memo.commentCount <= 0) return false;
  if (filter === "untagged" && memo.tags.length > 0) return false;
  if (tagFilter && !memoMatchesTag(memo.tags, tagFilter)) return false;
  const q = query.trim().normalize("NFKC").toLowerCase();
  if (q) {
    const tagNeedle = q.startsWith("#") ? q.slice(1) : q;
    const hitTag = memo.tags.some((t) => t.normalize("NFKC").toLowerCase().includes(tagNeedle));
    const hitText = memo.text.normalize("NFKC").toLowerCase().includes(q);
    const hitComment = memo.comments.some((c) => c.text.normalize("NFKC").toLowerCase().includes(q));
    if (!hitTag && !hitText && !hitComment) return false;
  }
  return true;
}

export function mergeTagPaths(existing: readonly string[], tags: readonly string[]): string[] {
  if (!tags.length) return existing as string[];
  const set = new Set(existing);
  let added = false;
  for (const tag of tags) {
    const parts = tag.split("/");
    let acc = "";
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      if (!set.has(acc)) {
        set.add(acc);
        added = true;
      }
    }
  }
  return added ? [...set].sort((a, b) => a.localeCompare(b, "zh-CN")) : (existing as string[]);
}

export function isPendingMemoId(id: string): boolean {
  return id.startsWith("__pending_memo_") || id.startsWith("__pending_comment_");
}

export function appendInlineToLastBlock(tree: BlockTree, runs: InlineContent): { tree: BlockTree; focusId: string } {
  const roots = orderedBlocks(tree, null);
  const last = roots.at(-1);
  if (last && last.kind !== "code" && last.kind !== "divider" && last.kind !== "file" && last.kind !== "table" && last.kind !== "embed") {
    const nextBlock: Block = { ...last, content: [...last.content, ...runs] };
    return { tree: { by_id: { ...tree.by_id, [last.id]: nextBlock } }, focusId: last.id };
  }
  const blockId = createId("block");
  const order = (last?.order ?? 0) + BLOCK_ORDER_STEP;
  return {
    tree: { by_id: { ...tree.by_id, [blockId]: createBlock(blockId, "text", { order, content: runs }) } },
    focusId: blockId,
  };
}

export function appendBlockKindToTree(tree: BlockTree, kind: "todo", extra?: Partial<Block>): { tree: BlockTree; focusId: string } {
  const roots = orderedBlocks(tree, null);
  const last = roots.at(-1);
  if (last && last.kind === "text" && last.content.length === 0) {
    const converted: Block = { ...last, kind, checked: false, ...extra };
    return { tree: { by_id: { ...tree.by_id, [last.id]: converted } }, focusId: last.id };
  }
  const blockId = createId("block");
  const order = (last?.order ?? 0) + BLOCK_ORDER_STEP;
  return {
    tree: { by_id: { ...tree.by_id, [blockId]: createBlock(blockId, kind, { order, checked: false, ...extra }) } },
    focusId: blockId,
  };
}

export function appendAudioBlockToTree(
  tree: BlockTree,
  file: StoredFile,
  options: { ensureTrailingText?: boolean } = {},
): { tree: BlockTree; focusId: string } {
  const roots = orderedBlocks(tree, null);
  const onlyBlankText = roots.length === 1 && roots[0].kind === "text" && roots[0].content.length === 0;
  if (onlyBlankText) {
    const audioId = createId("block");
    const audioBlock = createBlock(audioId, "file", { order: BLOCK_ORDER_STEP, file, content: [] });
    if (options.ensureTrailingText) {
      const blank = roots[0];
      return {
        tree: { by_id: { [audioId]: audioBlock, [blank.id]: { ...blank, order: BLOCK_ORDER_STEP * 2 } } },
        focusId: blank.id,
      };
    }
    return { tree: { by_id: { [audioId]: audioBlock } }, focusId: audioId };
  }
  const last = roots.at(-1);
  const audioId = createId("block");
  const order = (last?.order ?? 0) + BLOCK_ORDER_STEP;
  const audioBlock = createBlock(audioId, "file", { order, file, content: [] });
  return { tree: { by_id: { ...tree.by_id, [audioId]: audioBlock } }, focusId: audioId };
}
