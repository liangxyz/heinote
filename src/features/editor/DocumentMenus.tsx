import { MessageSquareQuote } from "lucide-react";
import { lazy, Suspense, type ComponentProps, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { CreatePageOptions } from "../../app/workspace-context";
import { Popover } from "../../components/Popover";
import type { ToastTone } from "../../components/Toast";
import { pageFirstLine, pageName } from "../../core/block-tree";
import { createId } from "../../core/ids";
import {
  inlineFromText,
  inlinePlainText,
  insertMention,
  MENTION_CHAR,
  normalizeInlineContent,
  replaceRange,
  sliceInlineContent,
  soleImage,
  soleLink,
  splitInlineContent,
  updateMentionAt,
  type DescribeMention,
  type ToggleableMark,
} from "../../core/inline-content";
import type { ChatBlockQuoteItem } from "../../core/page-chat";
import { fitTableColumns, normalizeSimpleTable, tableGrid, type TableWrite } from "../../core/simple-table";
import type { Block, BlockKind, BlockTree, Embed, Mention, NotePage, StoredFile } from "../../core/types";
import { rectOf, type AnchorRect } from "../../hooks/useAnchoredPosition";
import type { PlatformClient } from "../../platform/client";
import { QuoteAnchorPopover } from "../chat/QuoteAnchorPopover";
import { BlockBacklinks } from "./BlockBacklinks";
import { BlockMenu } from "./BlockMenu";
import type { BlockActions } from "./BlockRow";
import { EquationPopover } from "./EquationPopover";
import { FormatToolbar, type FormatState } from "./FormatToolbar";
import { CardOffer, LinkHoverCard, type CardOfferState, type HoveredLink } from "./LinkHoverCard";
import { LinkViewMenu } from "./LinkViewMenu";
import { MoveToMenu } from "./MoveToMenu";
import { recentsFile } from "./PageIcon";
import { PageMenu, PageNameEditor } from "./PageMenu";
import {
  soleLinkOffset,
  type LinkedPickState,
  type PageMenuOpen,
  type PickerOpen,
  type QuotePopoverState,
  type ReadOnlyQuoteState,
  type StandaloneEditorOptions,
} from "./document-types";
import {
  colorBlocks,
  convertBlocks,
  deleteBlocks,
  embedToLink,
  topLevelBlocks,
  unwrapPage,
  updateBlockContent,
  updateBlockFields,
  type EditorTransaction,
} from "./editor-commands";
import { canFormatBlocksAsJson, formatBlocksAsJsonCode } from "./json-commands";
import type { EmbedOptions, EquationEditState, MountHandle, PendingFocus, ShownRef } from "./editor-state";
import { mentionDescriber, type BlockReference } from "./mentions";
import { coverId, type PageCover } from "./page-decoration";
import { editableWithin, focusRange, selectRanges, type BlockTextRange } from "./selection";
import { quoteBlockPlainText } from "./useDocumentQuotes";

const IconPicker = lazy(() => import("./IconPicker").then((module) => ({ default: module.IconPicker })));
type PageMenuProps = ComponentProps<typeof PageMenu>;

export interface DocumentMenusProps {
  page: NotePage;
  activePage: NotePage;
  pages: Record<string, NotePage>;
  pagesRef: RefObject<Record<string, NotePage>>;
  tree: BlockTree;
  latestTree: RefObject<BlockTree>;
  embed: EmbedOptions | undefined;
  standalone: StandaloneEditorOptions | undefined;
  shownPages: readonly string[];
  shareToken: string | undefined;
  readOnly: boolean;
  historical: boolean;
  mobile: boolean;
  canQuoteChat: boolean;
  showQuotesFeature: boolean;
  showQuoteAnchors: boolean;
  quotesByBlock: ReadonlyMap<string, ChatBlockQuoteItem[]>;
  cover: PageCover | null;
  platform: PlatformClient | null;
  blocksRef: RefObject<HTMLDivElement | null>;
  subOverlayOpenRef: RefObject<boolean>;
  describeMention: DescribeMention;
  actions: BlockActions;
  linkHover: { hovered: HoveredLink | null; keep(): void; release(): void; close(): void };
  copyHoveredLink(link: HoveredLink): void;
  editHoveredLink(link: HoveredLink): void;
  embedHoveredLink(link: HoveredLink, embed: Embed): void;
  cardOffer: CardOfferState | null;
  offerStands: boolean;
  setCardOffer: Dispatch<SetStateAction<CardOfferState | null>>;
  takeCardOffer(offer: CardOfferState): void;
  blockMenu: { ids: string[]; anchor: AnchorRect } | null;
  setBlockMenu: Dispatch<SetStateAction<{ ids: string[]; anchor: AnchorRect } | null>>;
  pageMenu: PageMenuOpen | null;
  setPageMenu: Dispatch<SetStateAction<PageMenuOpen | null>>;
  backlinksFor: { id: string; anchor: AnchorRect } | null;
  setBacklinksFor: Dispatch<SetStateAction<{ id: string; anchor: AnchorRect } | null>>;
  naming: { id: string; anchor: AnchorRect } | null;
  setNaming: Dispatch<SetStateAction<{ id: string; anchor: AnchorRect } | null>>;
  moveTo: { ids: string[]; anchor: AnchorRect } | null;
  setMoveTo: Dispatch<SetStateAction<{ ids: string[]; anchor: AnchorRect } | null>>;
  linkedPick: LinkedPickState | null;
  setLinkedPick: Dispatch<SetStateAction<LinkedPickState | null>>;
  format: FormatState | null;
  setFormat: Dispatch<SetStateAction<FormatState | null>>;
  quotePopover: QuotePopoverState | null;
  setQuotePopover: Dispatch<SetStateAction<QuotePopoverState | null>>;
  readOnlyQuote: ReadOnlyQuoteState | null;
  setReadOnlyQuote: Dispatch<SetStateAction<ReadOnlyQuoteState | null>>;
  equationEdit: EquationEditState | null;
  setEquationEdit: Dispatch<SetStateAction<EquationEditState | null>>;
  picker: PickerOpen | null;
  setPicker: Dispatch<SetStateAction<PickerOpen | null>>;
  setBlockSelection: Dispatch<SetStateAction<{ anchor: string; focus: string } | null>>;
  setSubOverlayOpen(open: boolean): void;
  ownerOf(blockId: string): string;
  canEdit(pageId: string): boolean;
  canTrashPage(pageId: string): boolean;
  requestShare(pageId: string): void;
  archivePage(pageId: string): void;
  updatePage(pageId: string, patch: Partial<NotePage>): void;
  createPage(parentId?: string | null, kind?: NotePage["kind"], options?: CreatePageOptions): string | null;
  deleteSelected(ids: readonly string[], options?: { cut?: boolean }): void;
  duplicateSelected(ids: readonly string[], options?: { select?: boolean }): void;
  databaseReady(blockIds: readonly string[]): boolean;
  convertToDatabase(blockIds: readonly string[]): void;
  openMoveTo(ids: readonly string[]): void;
  moveTargets(ids: readonly string[]): NotePage[];
  moveToPage(ids: readonly string[], targetId: string): void;
  makeBlock(ids: readonly string[], ranges?: BlockTextRange[]): string | null;
  copyPageLink(pageId: string): void;
  openChat(options: { pageId: string; messageId?: string; quoteBlockId?: string; quotePreview?: string }): void;
  onQuoteInChat?: (quote: { blockId: string; preview: string }) => void;
  openChatFromQuote(messageId: string): void;
  copyPicture(file: StoredFile): Promise<boolean>;
  downloadPicture(file: StoredFile): void;
  pickPictureReplacement(blockId: string, offset: number): void;
  pickFile(block: Block): void;
  writeTable(block: Block, writes: readonly TableWrite[]): boolean;
  execute(change: EditorTransaction | null, focus?: PendingFocus, options?: { cut?: readonly string[]; fold?: boolean }): void;
  executeOnBlocks(transaction: EditorTransaction | null, options?: { cut?: readonly string[] }): void;
  applyMark(mark: ToggleableMark | "link" | "color", value: boolean | string | undefined): void;
  formatJson(): void;
  linkAt(token: HTMLElement): { block: Block; offset: number } | null;
  linksOf(id: string): BlockReference[];
  nameOf(id: string): string;
  mountsOf(pageId: string): BlockReference[];
  rehomeBlock(blockId: string): void;
  openParagraph(reference: BlockReference): void;
  followLink(pageId: string, full?: boolean | "split-right"): void;
  setShown(ref: ShownRef, shown: boolean): void;
  removeMount(block: Block, offset: number): void;
  uploadCover(file: File): Promise<void>;
  uploadIcon(file: File, pageId: string): Promise<void>;
  toast(message: string, tone?: ToastTone): void;
}

function buildPageMenuProps(
  open: PageMenuOpen,
  props: DocumentMenusProps,
): (Partial<PageMenuProps> & { pageId: string; name: string }) | null {
  const shownActions = (mount: MountHandle): Partial<PageMenuProps> => ({
    ...(mount.canToggle ? { onFold: mount.showAsLink } : {}),
    ...(mount.canChange ? {
      locked: mount.locked,
      onLock: mount.toggleLock,
      ...(mount.removable ? { onRemoveHere: mount.removeHere } : {}),
    } : {}),
  });

  const blockActions = (pageId: string, blockId: string, anchor: AnchorRect): Partial<PageMenuProps> => ({
    onShare: () => props.requestShare(pageId),
    onRename: () => props.setNaming({ id: pageId, anchor }),
    onIcon: () => props.setPicker({ kind: "icon", pageId, anchor }),
    ...(props.pages[pageId]?.share_space_id ? {} : { onMoveTo: () => props.setMoveTo({ ids: [blockId], anchor }) }),
    onDuplicate: () => props.duplicateSelected([blockId], { select: false }),
    onDelete: () => props.execute(deleteBlocks(props.tree, [blockId], createId("block"))),
  });

  switch (open.from) {
    case "block": {
      const { id, anchor } = open;
      if (!props.tree.by_id[id]) return null;
      return {
        pageId: id,
        name: props.nameOf(id),
        ...(props.historical ? {} : { onFold: () => props.setShown({ row: id }, false) }),
        ...(props.readOnly ? {} : {
          ...blockActions(id, id, anchor),
          onUngroup: () => props.execute(unwrapPage(props.tree, id)),
          ...(props.mountsOf(id).length ? { onRemoveHere: () => props.rehomeBlock(id) } : {}),
        }),
      };
    }
    case "frame": {
      if (!props.embed?.mount) return null;
      const { anchor } = open;
      return {
        pageId: props.page.id,
        name: pageName(props.page, props.describeMention),
        ...(props.readOnly ? {} : {
          onShare: () => props.requestShare(props.page.id),
          onRename: () => props.setNaming({ id: props.page.id, anchor }),
          onIcon: () => props.setPicker({ kind: "icon", pageId: props.page.id, anchor }),
          ...(props.canTrashPage(props.page.id) ? {
            onDelete: () => {
              props.archivePage(props.page.id);
              props.toast("已移入回收站", "success");
            },
          } : {}),
        }),
        ...shownActions(props.embed.mount),
      };
    }
    case "link": {
      const line = props.tree.by_id[open.blockId];
      const link = line ? soleLink(line.content) : null;
      if (!line || link?.kind !== "page") return null;
      const at = soleLinkOffset(line.content);
      const view = mentionDescriber(() => props.pages, undefined, props.shownPages, props.shareToken ? "未公开页面" : "No access")(link);
      return {
        pageId: link.page_id,
        name: view.label,
        ...(view.state === "missing" ? { references: 0, onOpen: undefined } : {}),
        onShow: props.historical || view.state ? undefined : () => props.setShown({ line: line.id, at }, true),
        onRemoveHere: props.readOnly ? undefined : () => props.removeMount(line, at),
        ...(props.readOnly || !props.canEdit(link.page_id) || props.pages[link.page_id]?.parent_id !== props.ownerOf(line.id)
          ? {}
          : blockActions(link.page_id, line.id, open.anchor)),
      };
    }
    case "database":
    case "app": {
      const target = props.pages[open.pageId];
      return target ? { pageId: target.id, name: pageName(target), ...shownActions(open.mount) } : null;
    }
  }
}

function buildPickerProps(
  open: PickerOpen,
  props: DocumentMenusProps,
): Omit<ComponentProps<typeof IconPicker>, "anchor" | "onClose"> | null {
  const close = () => props.setPicker(null);
  if (open.kind === "cover") {
    return {
      tab: "cover",
      current: props.cover?.kind === "gradient" ? props.cover.id : props.cover ? "upload" : undefined,
      onPick: (value) => {
        props.updatePage(props.page.id, { cover: coverId(value), cover_image: undefined });
        close();
      },
      onUpload: (file) => {
        close();
        void props.uploadCover(file);
      },
      onRemove: () => {
        props.updatePage(props.page.id, { cover: undefined, cover_image: undefined });
        close();
      },
    };
  }
  if (open.kind === "callout") {
    const block = props.tree.by_id[open.blockId];
    if (!block) return null;
    return {
      tab: "emoji",
      label: "Callout icon",
      current: block.icon || "💡",
      onPick: (icon) => {
        props.execute(updateBlockFields(props.tree, block.id, { icon }));
        close();
      },
      onRemove: () => {
        props.execute(updateBlockFields(props.tree, block.id, { icon: undefined }));
        close();
      },
    };
  }
  const target = props.pages[open.pageId];
  if (!target) return null;
  return {
    tab: "emoji",
    current: target.icon || (target.icon_image ? "upload" : undefined),
    onPick: (picked) => {
      if (picked.startsWith("file:")) {
        const file = recentsFile(picked.slice(5), props.platform?.bootstrap.user.id);
        if (file) props.updatePage(target.id, { icon_image: file });
        close();
        return;
      }
      props.updatePage(target.id, { icon: picked });
      close();
    },
    onUpload: (file) => {
      close();
      void props.uploadIcon(file, target.id);
    },
    onRemove: () => {
      props.updatePage(target.id, { icon: "" });
      close();
    },
  };
}

export function DocumentMenus(props: DocumentMenusProps) {
  const {
    page, activePage, pages, pagesRef, tree, latestTree, standalone, shareToken, readOnly, mobile,
    canQuoteChat, showQuotesFeature, showQuoteAnchors, quotesByBlock, blocksRef, subOverlayOpenRef,
    describeMention, actions, linkHover, copyHoveredLink, editHoveredLink, embedHoveredLink,
    cardOffer, offerStands, setCardOffer, takeCardOffer, blockMenu, setBlockMenu, pageMenu,
    setPageMenu, backlinksFor, setBacklinksFor, naming, setNaming, moveTo, setMoveTo, linkedPick,
    setLinkedPick, format, setFormat, quotePopover, setQuotePopover, readOnlyQuote,
    setReadOnlyQuote, equationEdit, setEquationEdit, picker, setPicker, setBlockSelection,
    setSubOverlayOpen, ownerOf, updatePage, createPage, deleteSelected, duplicateSelected,
    databaseReady, convertToDatabase, openMoveTo, moveTargets, moveToPage, makeBlock, copyPageLink,
    openChat, onQuoteInChat, openChatFromQuote, copyPicture, downloadPicture,
    pickPictureReplacement, pickFile, writeTable, execute, executeOnBlocks, applyMark, formatJson, linkAt,
    linksOf, nameOf, openParagraph, followLink,
  } = props;

  return (
    <>
      {linkHover.hovered ? (
        <LinkHoverCard
          link={linkHover.hovered}
          readOnly={readOnly}
          onKeep={linkHover.keep}
          onRelease={linkHover.release}
          onClose={linkHover.close}
          onCopy={copyHoveredLink}
          onEdit={editHoveredLink}
          onEmbed={embedHoveredLink}
        />
      ) : null}

      {cardOffer && offerStands ? (
        <CardOffer
          offer={cardOffer}
          onTake={() => { setCardOffer(null); takeCardOffer(cardOffer); }}
          onKeepLink={() => setCardOffer(null)}
          onPoint={(index) => setCardOffer((current) => current && { ...current, index })}
        />
      ) : null}

      {blockMenu ? (
        <BlockMenu
          anchor={blockMenu.anchor}
          blocks={blockMenu.ids.map((blockId) => tree.by_id[blockId]).filter((block): block is Block => Boolean(block))}
          onClose={() => {
            setBlockMenu(null);
            if (subOverlayOpenRef.current) setSubOverlayOpen(false);
          }}
          onDelete={() => deleteSelected(blockMenu.ids)}
          onDuplicate={() => duplicateSelected(blockMenu.ids)}
          onTurnInto={(kind: BlockKind) => executeOnBlocks(convertBlocks(tree, blockMenu.ids, kind))}
          onTurnIntoDatabase={databaseReady(blockMenu.ids) ? () => convertToDatabase(blockMenu.ids) : undefined}
          onFormatJson={canFormatBlocksAsJson(tree, blockMenu.ids) ? () => {
            const transaction = formatBlocksAsJsonCode(tree, blockMenu.ids, () => createId("block"));
            if (!transaction) return;
            setBlockSelection(null);
            setFormat(null);
            execute(
              transaction,
              transaction.focus ? { id: transaction.focus.id, start: transaction.focus.offset, force: true } : undefined,
            );
          } : undefined}
          onTableHeader={(block, which) => {
            const on = !normalizeSimpleTable(block.table)[which];
            writeTable(block, [{ kind: "header", which, on }]);
          }}
          onTableFit={(block) => {
            const write = fitTableColumns(tableGrid(block.table));
            if (write) writeTable(block, [write]);
          }}
          onColor={(color) => executeOnBlocks(colorBlocks(tree, blockMenu.ids, color))}
          onMoveTo={() => openMoveTo(blockMenu.ids)}
          onMakeBlock={() => { makeBlock(blockMenu.ids); setBlockSelection(null); }}
          onCopyBlockLink={() => {
            const made = makeBlock(blockMenu.ids);
            setBlockSelection(null);
            if (made) copyPageLink(made);
          }}
          onDiscussInChat={!shareToken && blockMenu.ids.length === 1 ? () => {
            const block = tree.by_id[blockMenu.ids[0]];
            if (!block) return;
            const preview = inlinePlainText(block.content).trim().slice(0, 140) || "正文段落";
            setBlockSelection(null);
            openChat({ pageId: page.id, quoteBlockId: block.id, quotePreview: preview });
          } : undefined}
          onCopyImage={() => {
            const block = tree.by_id[blockMenu.ids[0]];
            const found = block ? soleImage(block.content) : null;
            if (found) void copyPicture(found.mention.file);
          }}
          onReplace={() => {
            const block = tree.by_id[blockMenu.ids[0]];
            if (!block) return;
            const found = block.kind !== "file" ? soleImage(block.content) : null;
            if (found) pickPictureReplacement(block.id, found.offset);
            else pickFile(block);
          }}
          onDownload={() => {
            const block = tree.by_id[blockMenu.ids[0]];
            if (!block) return;
            const found = block.kind !== "file" ? soleImage(block.content) : null;
            if (found) downloadPicture(found.mention.file);
            else actions.downloadFile(block);
          }}
          onTurnIntoLink={() => {
            const change = embedToLink(tree, blockMenu.ids[0]);
            if (!change) return;
            setBlockSelection(null);
            execute(change, { id: blockMenu.ids[0], start: change.focus?.offset ?? 0, force: true });
          }}
        />
      ) : null}

      {pageMenu ? (() => {
        const menu = buildPageMenuProps(pageMenu, props);
        if (!menu) return null;
        const { pageId, ...shown } = menu;
        return (
          <PageMenu
            anchor={pageMenu.anchor}
            references={linksOf(pageId).length}
            onClose={() => setPageMenu(null)}
            onOpen={() => followLink(pageId)}
            onCopyLink={() => copyPageLink(pageId)}
            onBacklinks={() => setBacklinksFor({ id: pageId, anchor: pageMenu.anchor })}
            {...shown}
          />
        );
      })() : null}

      {backlinksFor && (tree.by_id[backlinksFor.id] || pages[backlinksFor.id]) ? (
        <BlockBacklinks
          anchor={backlinksFor.anchor}
          name={nameOf(backlinksFor.id)}
          references={linksOf(backlinksFor.id)}
          pages={pages}
          describe={describeMention}
          onOpen={openParagraph}
          onClose={() => setBacklinksFor(null)}
        />
      ) : null}

      {naming && pages[naming.id] ? (
        <PageNameEditor
          anchor={naming.anchor}
          name={pages[naming.id].title || undefined}
          firstLine={pageFirstLine(pages[naming.id], describeMention) || "Untitled"}
          onSave={(name) => updatePage(naming.id, { title: name ?? "" })}
          onClose={() => setNaming(null)}
        />
      ) : null}

      {moveTo ? (
        <MoveToMenu
          anchor={moveTo.anchor}
          pages={moveTargets(moveTo.ids)}
          count={topLevelBlocks(tree, moveTo.ids).length}
          onMove={(targetId) => { setMoveTo(null); moveToPage(moveTo.ids, targetId); }}
          onClose={() => setMoveTo(null)}
        />
      ) : null}

      {linkedPick ? (
        <LinkViewMenu
          anchor={linkedPick.anchor}
          onPick={(databaseId, viewId) => {
            const pick = linkedPick.pick;
            setLinkedPick(null);
            pick(databaseId, viewId);
          }}
          onClose={() => setLinkedPick(null)}
        />
      ) : null}

      {format && !readOnly && !mobile ? (
        <FormatToolbar
          state={format}
          pages={pages}
          currentPageId={page.id}
          newPageHint={standalone ? "In workspace" : undefined}
          onToggleMark={(mark) => applyMark(mark, !format.marks[mark])}
          onSetLink={(href) => applyMark("link", href)}
          onColor={(color) => applyMark("color", color)}
          onLinkPage={format.ranges.length === 1 ? (item) => {
            const range = format.ranges[0];
            const currentTree = latestTree.current;
            const block = currentTree.by_id[range.blockId];
            if (!block || block.kind === "code") return;
            let target: Mention;
            if (item.kind === "page") {
              target = { kind: "page", page_id: item.page.id };
            } else if (item.kind === "new") {
              const owner = ownerOf(block.id);
              const parentId = pagesRef.current[owner] ? owner : null;
              const created = createPage(parentId, "document", { select: false, title: item.title });
              if (!created) return;
              target = { kind: "page", page_id: created };
            } else {
              return;
            }
            const inserted = insertMention(block.content, range.start, range.end, target);
            setFormat(null);
            execute(updateBlockContent(currentTree, block.id, inserted.content), { id: block.id, start: inserted.caret, force: true });
          } : undefined}
          onCreateEquation={format.ranges.length === 1 ? () => {
            const range = format.ranges[0];
            const currentTree = latestTree.current;
            const block = currentTree.by_id[range.blockId];
            if (!block || block.kind === "code") return;
            const initial = inlinePlainText(sliceInlineContent(block.content, range.start, range.end));
            const [head, rest] = splitInlineContent(block.content, range.start);
            const [, tail] = splitInlineContent(rest, Math.max(0, range.end - range.start));
            const nextContent = normalizeInlineContent([
              ...head,
              { text: MENTION_CHAR, mention: { kind: "equation", expression: initial } },
              ...tail,
            ]);
            const anchorFallback = format.anchor;
            setFormat(null);
            execute(updateBlockContent(currentTree, block.id, nextContent), { id: block.id, start: range.start + 1, force: true });
            requestAnimationFrame(() => {
              const rowEl = blocksRef.current?.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(block.id)}"]`);
              const tokens = rowEl?.querySelectorAll<HTMLElement>('.mention[data-mention="equation"]');
              let matched: HTMLElement | null = null;
              if (tokens) {
                for (const el of tokens) {
                  const at = linkAt(el);
                  if (at && at.offset === range.start) { matched = el; break; }
                }
              }
              setEquationEdit({
                mode: "inline",
                blockId: block.id,
                offset: range.start,
                expression: initial,
                anchor: matched ? rectOf(matched) : anchorFallback,
                removeIfEmpty: true,
              });
            });
          } : undefined}
          onQuoteInChat={canQuoteChat ? () => {
            const currentTree = latestTree.current;
            const selected = (format.text ?? "").replace(/\s+/g, " ").trim()
              || format.ranges
                .map((r) => {
                  const blk = currentTree.by_id[r.blockId];
                  return blk ? inlinePlainText(sliceInlineContent(blk.content, r.start, r.end)) : "";
                })
                .join(" ")
                .replace(/\s+/g, " ")
                .trim();
            const fallbackBlock = currentTree.by_id[format.blockId];
            const preview = (selected || (fallbackBlock ? inlinePlainText(fallbackBlock.content).trim() : "") || "正文段落").slice(0, 140);
            setFormat(null);
            if (onQuoteInChat) onQuoteInChat({ blockId: format.blockId, preview });
            else openChat({ pageId: page.id, quoteBlockId: format.blockId, quotePreview: preview });
          } : undefined}
          onFormatJson={format.canFormatJson ? formatJson : undefined}
          onClose={() => setFormat(null)}
          onReturn={() => selectRanges(blocksRef.current, format.ranges)}
        />
      ) : null}

      {quotePopover && showQuotesFeature && showQuoteAnchors ? (() => {
        const items = quotesByBlock.get(quotePopover.blockId);
        const block = tree.by_id[quotePopover.blockId];
        if (!items?.length || !block) return null;
        const blockText = quoteBlockPlainText(block);
        const preview = (blockText || "正文段落").slice(0, 140);
        return (
          <QuoteAnchorPopover
            anchor={quotePopover.anchor}
            page={activePage}
            blockText={blockText}
            quotes={items}
            focusedMessageId={quotePopover.focusedMessageId}
            onOpenMessage={(messageId) => openChatFromQuote(messageId)}
            onQuoteBlock={canQuoteChat ? () => {
              if (onQuoteInChat) onQuoteInChat({ blockId: block.id, preview });
              else openChat({ pageId: page.id, quoteBlockId: block.id, quotePreview: preview });
            } : undefined}
            onClose={() => setQuotePopover(null)}
          />
        );
      })() : null}

      {readOnlyQuote && readOnly && canQuoteChat ? (
        <Popover
          open
          anchor={readOnlyQuote.anchor}
          placement="top-start"
          gap={8}
          role="toolbar"
          label="引用到讨论"
          onDismiss={() => setReadOnlyQuote(null)}
        >
          <div className="format-bar">
            <div className="format-bar__group">
              <button
                type="button"
                className="format-bar__turn"
                aria-label="引用到讨论"
                title="引用选中内容到页面讨论"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  const quote = { blockId: readOnlyQuote.blockId, preview: readOnlyQuote.preview };
                  setReadOnlyQuote(null);
                  window.getSelection()?.removeAllRanges();
                  if (onQuoteInChat) onQuoteInChat(quote);
                  else openChat({ pageId: page.id, quoteBlockId: quote.blockId, quotePreview: quote.preview });
                }}
              >
                <MessageSquareQuote size={14} aria-hidden="true" />
                <span>引用到讨论</span>
              </button>
            </div>
          </div>
        </Popover>
      ) : null}

      {equationEdit && !readOnly ? (
        <EquationPopover
          anchor={equationEdit.anchor}
          mode={equationEdit.mode}
          initialExpression={equationEdit.expression}
          onCommit={(nextExpr) => {
            const currentEdit = equationEdit;
            setEquationEdit(null);
            const currentTree = latestTree.current;
            const block = currentTree.by_id[currentEdit.blockId];
            if (!block) return;
            if (currentEdit.mode === "inline") {
              if (!nextExpr.trim()) {
                execute(
                  updateBlockContent(currentTree, block.id, replaceRange(block.content, currentEdit.offset, currentEdit.offset + 1, "")),
                  { id: block.id, start: currentEdit.offset, force: true },
                );
              } else {
                execute(
                  updateBlockContent(
                    currentTree,
                    block.id,
                    updateMentionAt(block.content, currentEdit.offset, () => ({ kind: "equation", expression: nextExpr })),
                  ),
                  { id: block.id, start: currentEdit.offset + 1, force: true },
                );
              }
            } else {
              const keepFocus = !document.activeElement || document.activeElement === document.body
                || Boolean(document.activeElement.closest(".equation-popover"));
              execute(updateBlockContent(currentTree, block.id, inlineFromText(nextExpr)));
              if (keepFocus) {
                requestAnimationFrame(() => {
                  blocksRef.current
                    ?.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(currentEdit.blockId)}"] .block__equation`)
                    ?.focus({ preventScroll: true });
                });
              }
            }
          }}
          onRemove={() => {
            const currentEdit = equationEdit;
            setEquationEdit(null);
            const currentTree = latestTree.current;
            const block = currentTree.by_id[currentEdit.blockId];
            if (!block) return;
            if (currentEdit.mode === "inline") {
              execute(
                updateBlockContent(currentTree, block.id, replaceRange(block.content, currentEdit.offset, currentEdit.offset + 1, "")),
                { id: block.id, start: currentEdit.offset, force: true },
              );
            } else {
              execute(deleteBlocks(currentTree, [block.id], createId("block")));
            }
          }}
          onCancel={() => {
            const currentEdit = equationEdit;
            setEquationEdit(null);
            if (currentEdit.mode === "inline" && currentEdit.removeIfEmpty && !currentEdit.expression.trim()) {
              const currentTree = latestTree.current;
              const block = currentTree.by_id[currentEdit.blockId];
              if (!block) return;
              execute(
                updateBlockContent(currentTree, block.id, replaceRange(block.content, currentEdit.offset, currentEdit.offset + 1, "")),
                { id: block.id, start: currentEdit.offset, force: true },
              );
              return;
            }
            requestAnimationFrame(() => {
              if (currentEdit.mode === "inline") {
                const el = editableWithin(blocksRef.current, currentEdit.blockId);
                if (el) focusRange(el, Math.min(currentEdit.offset + 1, el.textContent?.length ?? 0));
              } else {
                blocksRef.current
                  ?.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(currentEdit.blockId)}"] .block__equation`)
                  ?.focus({ preventScroll: true });
              }
            });
          }}
        />
      ) : null}

      {picker ? (() => {
        const chosen = buildPickerProps(picker, props);
        return chosen ? (
          <Suspense fallback={null}>
            <IconPicker anchor={picker.anchor} onClose={() => setPicker(null)} {...chosen} />
          </Suspense>
        ) : null;
      })() : null}
    </>
  );
}
