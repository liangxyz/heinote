import type { Dispatch, DragEvent, RefObject, SetStateAction } from "react";
import type { ToastTone } from "../../components/Toast";
import { copyText } from "../../core/clipboard";
import { normalizeEmbed } from "../../core/embeds";
import { normalizeStoredFile } from "../../core/files";
import { createId } from "../../core/ids";
import { inlineFromText, inlinePlainText, soleLink } from "../../core/inline-content";
import { tryFormatJson } from "../../core/json-format";
import type { TableWrite } from "../../core/simple-table";
import type { Block, BlockTree, InlineContent, NotePage, StoredFile } from "../../core/types";
import { rectOf, type AnchorRect } from "../../hooks/useAnchoredPosition";
import type { PlatformClient } from "../../platform/client";
import type { WorkspaceDocument } from "../../platform/workspace-document";
import type { ChatBlockQuoteItem } from "../../core/page-chat";
import { setHoveredQuoteAnchor } from "../chat/usePageQuotes";
import type { BlockActions } from "./BlockRow";
import { rememberCodeLanguage } from "./code-highlight";
import { composeTree, type ShowInPlace } from "./composite";
import { soleLinkOffset, type PageMenuOpen, type PickerOpen, type QuotePopoverState } from "./document-types";
import { deleteBlocks, insertBlockAfter, insertBlockBefore, updateBlockContent, updateBlockFields, type EditorTransaction } from "./editor-commands";
import type { EmbedOptions, EquationEditState, PendingFocus, ShownRef, SlashState } from "./editor-state";
import { readEmbedDetails } from "./embed-details";
import { downloadFile, fileStreamHref, notShown, showFile } from "./file-store";
import { editableWithin, placeCaretNear } from "./selection";

export interface RowHandlersContext {
  page: NotePage;
  tree: BlockTree;
  embed: EmbedOptions | undefined;
  subtreeRootId: string | undefined;
  readOnly: boolean;
  effectiveChatOpen: boolean;
  platform: PlatformClient | null;
  workspace: WorkspaceDocument | null;
  blocksRef: RefObject<HTMLDivElement | null>;
  caretX: RefObject<number>;
  retries: RefObject<Map<string, () => void>>;
  selectedIds: readonly string[];
  selectedSet: ReadonlySet<string>;
  quotesByBlock: ReadonlyMap<string, ChatBlockQuoteItem[]>;
  showInPlace: ShowInPlace;
  onDragOver(target: Block, event: DragEvent<HTMLDivElement>): void;
  onDrop(event: DragEvent<HTMLDivElement>): void;
  startRowDrag(block: Block, event: DragEvent<HTMLButtonElement>): void;
  endDrag(): void;
  onBlockChange: BlockActions["change"];
  onBlockKeyDown: BlockActions["keyDown"];
  onBlockBeforeInput: BlockActions["beforeInput"];
  onBlockCompositionCommit: BlockActions["compositionCommit"];
  onBlockPaste: BlockActions["paste"];
  pickFile(block: Block): void;
  cancelUpload(blockId: string): void;
  writeTable(block: Block, writes: readonly TableWrite[]): boolean;
  nextEditable(blockId: string, direction: -1 | 1): HTMLElement | null;
  openFilePreview(file: StoredFile): void;
  followLink(pageId: string, full?: boolean | "split-right"): void;
  setShown(ref: ShownRef, shown: boolean): void;
  selectBlocks(anchor: string, focus?: string): void;
  openChatFromQuote(messageId: string): void;
  write(change: EditorTransaction, options?: { cut?: readonly string[]; record?: boolean; fold?: boolean }): EditorTransaction | null;
  execute(change: EditorTransaction | null, focus?: PendingFocus, options?: { cut?: readonly string[]; fold?: boolean }): void;
  setSlash: Dispatch<SetStateAction<SlashState | null>>;
  setSlashIndex: Dispatch<SetStateAction<number>>;
  setBacklinksFor: Dispatch<SetStateAction<{ id: string; anchor: AnchorRect } | null>>;
  setPageMenu: Dispatch<SetStateAction<PageMenuOpen | null>>;
  setBlockMenu: Dispatch<SetStateAction<{ ids: string[]; anchor: AnchorRect } | null>>;
  setQuotePopover: Dispatch<SetStateAction<QuotePopoverState | null>>;
  setEquationEdit: Dispatch<SetStateAction<EquationEditState | null>>;
  setPicker: Dispatch<SetStateAction<PickerOpen | null>>;
  toast(message: string, tone?: ToastTone): void;
}

function addBlockWithSlash(ctx: RowHandlersContext, block: Block, anchor: AnchorRect, above?: boolean) {
  const opened: InlineContent = [{ text: "/" }];
  let id = block.id;
  if (block.kind === "text" && !inlinePlainText(block.content)) {
    ctx.execute(updateBlockContent(ctx.tree, block.id, opened), { id, start: 1, force: true });
  } else {
    id = createId("block");
    const inserted = (above ? insertBlockBefore : insertBlockAfter)(ctx.tree, block.id, id);
    if (!inserted) return;
    ctx.execute({
      ...inserted,
      mutations: inserted.mutations.map((mutation) => (
        mutation.action === "put" && mutation.block.id === id ? { ...mutation, block: { ...mutation.block, content: opened } } : mutation
      )),
    }, { id, start: 1, force: true });
  }
  ctx.setSlash({ blockId: id, from: 0, query: "", anchor });
  ctx.setSlashIndex(0);
  requestAnimationFrame(() => {
    const line = editableWithin(ctx.blocksRef.current, id);
    if (line) ctx.setSlash((current) => (current?.blockId === id ? { ...current, anchor: rectOf(line) } : current));
  });
}

function readEmbedIntoBlock(ctx: RowHandlersContext, block: Block) {
  const embed = normalizeEmbed(block.embed);
  if (!embed || embed.read || ctx.readOnly) return;
  void readEmbedDetails(embed).then((found) => {
    const live = ctx.workspace?.state.pages;
    if (!found || !live) return;
    const current = composeTree(live, live[ctx.page.id] ?? ctx.page, ctx.showInPlace, ctx.subtreeRootId).tree.by_id[block.id];
    const now = normalizeEmbed(current?.embed);
    if (!current || current.kind !== "embed" || now?.url !== embed.url || now.read) return;
    ctx.write({ mutations: [{ action: "put", block: { ...current, embed: found } }] }, { record: false });
  });
}

export function buildRowHandlers(ctx: RowHandlersContext): Omit<BlockActions, "describeMention"> {
  return {
    add: (block, anchor, above) => addBlockWithSlash(ctx, block, anchor, above),
    dragOver: ctx.onDragOver,
    drop: ctx.onDrop,
    toggleCheck: (block) => ctx.execute(updateBlockFields(ctx.tree, block.id, { checked: !block.checked })),
    openBacklinks: (pageId, anchor) => ctx.setBacklinksFor({ id: pageId, anchor }),
    toggleLink: (block) => ctx.setShown({ line: block.id, at: soleLinkOffset(block.content) }, !soleLink(block.content)?.expanded),
    openLinkMenu: (block, anchor) => ctx.setPageMenu({ from: "link", blockId: block.id, anchor }),
    rowDragStart: ctx.startRowDrag,
    rowDragEnd: ctx.endDrag,
    openBlockMenu: (block, anchor) => {
      if (ctx.selectedSet.has(block.id) && ctx.selectedIds.length > 1) {
        ctx.setBlockMenu({ ids: [...ctx.selectedIds], anchor });
        return;
      }
      ctx.selectBlocks(block.id);
      ctx.setBlockMenu({ ids: [block.id], anchor });
    },
    openLinkedPage: (pageId, full) => ctx.followLink(pageId, full),
    openQuoteBadge: (block, anchor) => {
      const list = ctx.quotesByBlock.get(block.id);
      if (!list?.length) return;
      if (ctx.effectiveChatOpen && list.length === 1) {
        ctx.setQuotePopover(null);
        setHoveredQuoteAnchor(null);
        ctx.openChatFromQuote(list[0].messageId);
        return;
      }
      ctx.setQuotePopover((prev) => (prev?.blockId === block.id ? null : { blockId: block.id, anchor }));
    },
    hoverQuoteBadge: (block) => {
      if (!block) setHoveredQuoteAnchor(null);
      else setHoveredQuoteAnchor({ pageId: ctx.page.id, blockId: block.id });
    },
    setLanguage: (block, language) => {
      rememberCodeLanguage(language);
      ctx.execute(updateBlockFields(ctx.tree, block.id, { language }));
    },
    formatCodeJson: (block) => {
      if (ctx.readOnly) return;
      const source = inlinePlainText(block.content);
      const formatted = tryFormatJson(source);
      if (formatted === null) {
        ctx.toast("当前内容不是合法 JSON", "error");
        return;
      }
      if (formatted === source) {
        ctx.toast("JSON 已是标准格式", "success");
        return;
      }
      ctx.execute(updateBlockContent(ctx.tree, block.id, inlineFromText(formatted)));
      ctx.toast("已格式化 JSON", "success");
    },
    copyCode: (block) => {
      void copyText(inlinePlainText(block.content))
        .then(() => ctx.toast("Code copied", "success"))
        .catch(() => ctx.toast("Could not copy that code", "error"));
    },
    editEquation: (block, anchor) => {
      if (ctx.readOnly) return;
      ctx.setEquationEdit({ mode: "block", blockId: block.id, expression: inlinePlainText(block.content), anchor });
    },
    change: ctx.onBlockChange,
    keyDown: ctx.onBlockKeyDown,
    beforeInput: ctx.onBlockBeforeInput,
    compositionCommit: ctx.onBlockCompositionCommit,
    paste: ctx.onBlockPaste,
    pickIcon: (block, anchor) => ctx.setPicker({ kind: "callout", blockId: block.id, anchor }),
    showFile: (file, which) => (ctx.platform ? showFile(ctx.platform.files, file, which) : notShown()),
    fileStreamUrl: (file, options) => (ctx.platform ? fileStreamHref(ctx.platform.files, file, options) : null),
    pickFile: ctx.pickFile,
    downloadFile: (block) => {
      const file = normalizeStoredFile(block.file);
      if (!file || !ctx.platform) return;
      void downloadFile(ctx.platform.files, file).catch(() => ctx.toast("无法下载该文件", "error"));
    },
    previewFile: (file) => ctx.openFilePreview(file),
    deleteFileBlock: (block) => {
      if (ctx.readOnly) return;
      ctx.execute(deleteBlocks(ctx.tree, [block.id], createId("block")));
    },
    resizeCard: (block, width) => ctx.execute(updateBlockFields(ctx.tree, block.id, { width })),
    retryUpload: (block) => ctx.retries.current.get(block.id)?.(),
    cancelUpload: (block) => ctx.cancelUpload(block.id),
    writeTable: ctx.writeTable,
    leaveTable: (block, direction, x) => {
      ctx.caretX.current = x;
      const next = ctx.nextEditable(block.id, direction);
      if (next) {
        placeCaretNear(next, x, direction === 1 ? "top" : "bottom");
        return;
      }
      if (direction === 1 && !ctx.readOnly) {
        const id = createId("block");
        ctx.execute(insertBlockAfter(ctx.tree, block.id, id), { id, start: 0, force: true });
        return;
      }
      ctx.embed?.mount?.caretOut(direction, x);
    },
    selectTable: (block) => ctx.selectBlocks(block.id),
    readEmbed: (block) => readEmbedIntoBlock(ctx, block),
  };
}
