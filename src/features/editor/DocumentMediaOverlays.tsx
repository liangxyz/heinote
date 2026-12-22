import { MoreHorizontal } from "lucide-react";
import type { ChangeEvent, Dispatch, RefObject, SetStateAction } from "react";
import { flushSync } from "react-dom";
import type { ToastTone } from "../../components/Toast";
import { copyText } from "../../core/clipboard";
import { embedFromUrl, embedVerb } from "../../core/embeds";
import { filePreviewKind } from "../../core/files";
import { createId } from "../../core/ids";
import { mentionAt, mentionFromAttributes } from "../../core/inline-content";
import type { Block, BlockTree, Mention, NotePage, StoredFile } from "../../core/types";
import { rectOf } from "../../hooks/useAnchoredPosition";
import type { PlatformClient } from "../../platform/client";
import type { BlockActions } from "./BlockRow";
import { FilePreviewModal } from "./FilePreviewModal";
import { FileMenu, FileTools } from "./FileTools";
import { ImageViewer } from "./ImageViewer";
import { TouchTokenTools } from "./LinkHoverCard";
import { PictureMenu, PictureTools } from "./PictureTools";
import { followHref } from "./RichField";
import type { FileMenuState, PageMenuOpen, PictureMenuState, SelectedToken } from "./document-types";
import { embedLink, lineIsOnlyLink, updateBlockFields, type EditorTransaction } from "./editor-commands";
import type { PendingFocus } from "./editor-state";
import { fileStreamHref, readFileBlob } from "./file-store";
import { linkedPageId } from "./mentions";
import { editableWithin } from "./selection";

export interface DocumentMediaOverlaysProps {
  tree: BlockTree;
  pagesRef: RefObject<Record<string, NotePage>>;
  blocksRef: RefObject<HTMLDivElement | null>;
  fileInput: RefObject<HTMLInputElement | null>;
  onFileInputChange(event: ChangeEvent<HTMLInputElement>): void;
  readOnly: boolean;
  historical: boolean;
  mobileBrowseEnabled: boolean;
  editingMode: "block" | "title" | null;
  platform: PlatformClient | null;
  actions: BlockActions;
  selectedToken: SelectedToken | null;
  setSelectedToken: Dispatch<SetStateAction<SelectedToken | null>>;
  pictureHover: HTMLElement | null;
  setPictureHover: Dispatch<SetStateAction<HTMLElement | null>>;
  holdPicture(token: HTMLElement | null): void;
  fileHover: HTMLElement | null;
  setFileHover: Dispatch<SetStateAction<HTMLElement | null>>;
  holdFile(token: HTMLElement | null): void;
  pictureMenu: PictureMenuState | null;
  setPictureMenu: Dispatch<SetStateAction<PictureMenuState | null>>;
  fileMenu: FileMenuState | null;
  setFileMenu: Dispatch<SetStateAction<FileMenuState | null>>;
  previewingFile: StoredFile | null;
  setPreviewingFile: Dispatch<SetStateAction<StoredFile | null>>;
  pageImages: Array<{ blockId: string; offset: number; mention: Extract<Mention, { kind: "image" }>; file: StoredFile }>;
  viewingIndex: number;
  viewingEntry: { blockId: string; offset: number; mention: Extract<Mention, { kind: "image" }>; file: StoredFile } | null;
  setViewingTarget: Dispatch<SetStateAction<{ blockId: string; offset: number } | null>>;
  setPageMenu: Dispatch<SetStateAction<PageMenuOpen | null>>;
  setFocusedBlockId: Dispatch<SetStateAction<string | null>>;
  setEditingMode: Dispatch<SetStateAction<"block" | "title" | null>>;
  linkAt(token: HTMLElement): { block: Block; offset: number } | null;
  copyPicture(file: StoredFile): Promise<boolean>;
  downloadPicture(file: StoredFile): void;
  openFilePreview(file: StoredFile): void;
  toggleInlineFileDisplay(blockId: string, offset: number, currentlyCard: boolean): void;
  pickPictureReplacement(blockId: string, offset: number): void;
  pickFileReplacement(blockId: string, offset: number): void;
  resetPictureWidth(blockId: string, offset: number): void;
  deletePicture(blockId: string, offset: number): void;
  followLink(pageId: string, full?: boolean | "split-right"): void;
  toggleShownAt(token: HTMLElement): boolean;
  execute(change: EditorTransaction | null, focus?: PendingFocus, options?: { cut?: readonly string[]; fold?: boolean }): void;
  toast(message: string, tone?: ToastTone): void;
}

export function DocumentMediaOverlays({
  tree,
  pagesRef,
  blocksRef,
  fileInput,
  onFileInputChange,
  readOnly,
  historical,
  mobileBrowseEnabled,
  editingMode,
  platform,
  actions,
  selectedToken,
  setSelectedToken,
  pictureHover,
  setPictureHover,
  holdPicture,
  fileHover,
  setFileHover,
  holdFile,
  pictureMenu,
  setPictureMenu,
  fileMenu,
  setFileMenu,
  previewingFile,
  setPreviewingFile,
  pageImages,
  viewingIndex,
  viewingEntry,
  setViewingTarget,
  setPageMenu,
  setFocusedBlockId,
  setEditingMode,
  linkAt,
  copyPicture,
  downloadPicture,
  openFilePreview,
  toggleInlineFileDisplay,
  pickPictureReplacement,
  pickFileReplacement,
  resetPictureWidth,
  deletePicture,
  followLink,
  toggleShownAt,
  execute,
  toast,
}: DocumentMediaOverlaysProps) {
  return (
    <>
      <input ref={fileInput} type="file" hidden onChange={onFileInputChange} />

      {(() => {
        const touchPicture = selectedToken?.kind === "image" && selectedToken.token.isConnected ? selectedToken.token : null;
        const activePicture = touchPicture ?? (pictureHover?.isConnected ? pictureHover : null);
        if (!activePicture) return null;
        const mention = mentionFromAttributes((name) => activePicture.getAttribute(`data-${name}`) ?? undefined);
        const link = linkAt(activePicture);
        if (mention?.kind !== "image" || !link) return null;
        const menuOpen = Boolean(pictureMenu && !pictureMenu.inViewer && pictureMenu.blockId === link.block.id && pictureMenu.offset === link.offset);
        return (
          <PictureTools
            rect={activePicture.getBoundingClientRect()}
            token={activePicture}
            touchSelected={Boolean(touchPicture)}
            align={link.block.align}
            readOnly={readOnly}
            menuOpen={menuOpen}
            onAlign={(align) => execute(updateBlockFields(tree, link.block.id, { align }))}
            onCopy={() => copyPicture(mention.file)}
            onDownload={() => downloadPicture(mention.file)}
            onView={() => {
              setPictureHover(null);
              setSelectedToken(null);
              setViewingTarget({ blockId: link.block.id, offset: link.offset });
            }}
            onMore={(anchor) => setPictureMenu({ blockId: link.block.id, offset: link.offset, anchor })}
            onEnter={() => holdPicture(activePicture)}
            onLeave={() => holdPicture(null)}
          />
        );
      })()}

      {pictureMenu ? (() => {
        const block = tree.by_id[pictureMenu.blockId];
        const mention = block ? mentionAt(block.content, pictureMenu.offset) : undefined;
        if (!block || mention?.kind !== "image") return null;
        return (
          <PictureMenu
            anchor={pictureMenu.anchor}
            align={block.align}
            resized={mention.width !== undefined}
            readOnly={readOnly}
            onClose={() => setPictureMenu(null)}
            onCopy={pictureMenu.inViewer ? undefined : () => { void copyPicture(mention.file); }}
            onView={pictureMenu.inViewer ? undefined : () => setViewingTarget({ blockId: block.id, offset: pictureMenu.offset })}
            onDownload={pictureMenu.inViewer ? undefined : () => downloadPicture(mention.file)}
            onAlign={(align) => execute(updateBlockFields(tree, block.id, { align }))}
            onReplace={() => pickPictureReplacement(block.id, pictureMenu.offset)}
            onResetSize={() => resetPictureWidth(block.id, pictureMenu.offset)}
            onDelete={() => {
              if (pictureMenu.inViewer) setViewingTarget(null);
              deletePicture(block.id, pictureMenu.offset);
            }}
          />
        );
      })() : null}

      {(() => {
        const touchFile = selectedToken?.kind === "file" && selectedToken.token.isConnected ? selectedToken.token : null;
        const activeFile = touchFile ?? (fileHover?.isConnected ? fileHover : null);
        if (!activeFile) return null;
        const mention = mentionFromAttributes((name) => activeFile.getAttribute(`data-${name}`) ?? undefined);
        const link = linkAt(activeFile);
        if (mention?.kind !== "file" || !link || activeFile.dataset.upload) return null;
        const canPreview = Boolean(filePreviewKind(mention.file));
        const isCard = mention.display === "card" || (mention.display !== "inline" && activeFile.hasAttribute("data-alone"));
        return (
          <FileTools
            token={activeFile}
            touchSelected={Boolean(touchFile)}
            canPreview={canPreview}
            isCard={isCard}
            readOnly={readOnly}
            onPreview={canPreview ? () => { setFileHover(null); setSelectedToken(null); openFilePreview(mention.file); } : undefined}
            onDownload={() => downloadPicture(mention.file)}
            onToggleDisplay={readOnly ? undefined : () => toggleInlineFileDisplay(link.block.id, link.offset, isCard)}
            onMore={(anchor) => setFileMenu({ blockId: link.block.id, offset: link.offset, anchor })}
            onEnter={() => holdFile(activeFile)}
            onLeave={() => holdFile(null)}
          />
        );
      })()}

      {selectedToken?.kind === "link" && selectedToken.anchor.isConnected ? (() => {
        const block = tree.by_id[selectedToken.blockId];
        const parsedEmbed = !readOnly && block && lineIsOnlyLink(block, selectedToken.href) ? embedFromUrl(selectedToken.href) : null;
        return (
          <TouchTokenTools
            target={selectedToken.anchor}
            label="链接操作"
            onOpen={() => {
              const href = selectedToken.href;
              setSelectedToken(null);
              followHref(href, false, (nextHref, full) => {
                const target = linkedPageId(nextHref, pagesRef.current);
                if (target) followLink(target, full);
              });
            }}
            onCopy={() => {
              const href = selectedToken.href;
              setSelectedToken(null);
              void copyText(href)
                .then(() => toast("Link copied", "success"))
                .catch(() => toast("Could not copy that link", "error"));
            }}
            onEdit={!readOnly ? () => {
              const { blockId, anchor } = selectedToken;
              setSelectedToken(null);
              if (mobileBrowseEnabled && editingMode !== "block") {
                flushSync(() => {
                  setFocusedBlockId(blockId);
                  setEditingMode("block");
                });
              }
              const editable = editableWithin(blocksRef.current, blockId);
              if (editable && anchor.isConnected) {
                editable.focus({ preventScroll: true });
                const range = document.createRange();
                range.selectNodeContents(anchor);
                const sel = window.getSelection();
                sel?.removeAllRanges();
                sel?.addRange(range);
              }
            } : undefined}
            onEmbed={parsedEmbed ? () => {
              const { blockId, href } = selectedToken;
              setSelectedToken(null);
              execute(embedLink(tree, blockId, href, parsedEmbed, createId("block")));
            } : undefined}
            embedLabel={parsedEmbed ? embedVerb(parsedEmbed) : undefined}
          />
        );
      })() : null}

      {selectedToken?.kind === "page" && selectedToken.token.isConnected ? (() => {
        const block = tree.by_id[selectedToken.blockId];
        const mention = block ? mentionAt(block.content, selectedToken.offset) : undefined;
        const expanded = Boolean(mention?.kind === "page" && mention.expanded);
        const canExpand = !historical && !selectedToken.token.dataset.state && !selectedToken.token.closest(".is-link-line");
        return (
          <TouchTokenTools
            target={selectedToken.token}
            label="页面链接操作"
            onOpen={() => {
              const targetPageId = selectedToken.pageId;
              setSelectedToken(null);
              followLink(targetPageId, false);
            }}
            onToggleExpand={canExpand ? () => {
              const tok = selectedToken.token;
              setSelectedToken(null);
              toggleShownAt(tok);
            } : undefined}
            expanded={expanded}
            onMore={(anchor) => {
              const blockId = selectedToken.blockId;
              setSelectedToken(null);
              setPageMenu({ from: "link", blockId, anchor });
            }}
          />
        );
      })() : null}

      {fileMenu ? (() => {
        const block = tree.by_id[fileMenu.blockId];
        const mention = block ? mentionAt(block.content, fileMenu.offset) : undefined;
        if (!block || mention?.kind !== "file") return null;
        const canPreview = Boolean(filePreviewKind(mention.file));
        const alone = block.content.filter((r) => r.mention).length === 1 && !block.content.filter((r) => !r.mention).map((r) => r.text).join("").trim();
        const isCard = mention.display === "card" || (mention.display !== "inline" && alone);
        return (
          <FileMenu
            anchor={fileMenu.anchor}
            canPreview={canPreview}
            isCard={isCard}
            readOnly={readOnly}
            onClose={() => setFileMenu(null)}
            onPreview={canPreview ? () => openFilePreview(mention.file) : undefined}
            onDownload={() => downloadPicture(mention.file)}
            onToggleDisplay={readOnly ? undefined : () => toggleInlineFileDisplay(block.id, fileMenu.offset, isCard)}
            onReplace={readOnly ? undefined : () => pickFileReplacement(block.id, fileMenu.offset)}
            onDelete={readOnly ? undefined : () => deletePicture(block.id, fileMenu.offset)}
          />
        );
      })() : null}

      {previewingFile && platform ? (() => {
        const streamUrl = fileStreamHref(platform.files, previewingFile) ?? "";
        const downloadUrl = fileStreamHref(platform.files, previewingFile, { download: true }) ?? undefined;
        return (
          <FilePreviewModal
            file={previewingFile}
            streamUrl={streamUrl}
            downloadUrl={downloadUrl}
            readBlob={() => readFileBlob(platform.files, previewingFile)}
            onDownload={() => downloadPicture(previewingFile)}
            onClose={() => setPreviewingFile(null)}
          />
        );
      })() : null}

      {viewingEntry ? (
        <ImageViewer
          file={viewingEntry.file}
          actions={actions}
          browse={pageImages.length > 1 ? {
            index: viewingIndex,
            count: pageImages.length,
            onStep: (delta) => {
              const target = pageImages[viewingIndex + delta];
              if (target) setViewingTarget({ blockId: target.blockId, offset: target.offset });
            },
          } : undefined}
          onDownload={() => downloadPicture(viewingEntry.file)}
          onCopyResult={(ok, message) => toast(message, ok ? "success" : "error")}
          extraActions={!readOnly ? (
            <button
              type="button"
              className="icon-btn"
              aria-label="More image actions"
              aria-haspopup="menu"
              aria-expanded={Boolean(pictureMenu?.inViewer)}
              title="More image actions"
              onClick={(event) => {
                setPictureMenu({
                  blockId: viewingEntry.blockId,
                  offset: viewingEntry.offset,
                  anchor: rectOf(event.currentTarget),
                  inViewer: true,
                });
              }}
            >
              <MoreHorizontal size={15} aria-hidden="true" />
            </button>
          ) : undefined}
          onClose={() => {
            setPictureMenu((current) => (current?.inViewer ? null : current));
            setViewingTarget(null);
          }}
        />
      ) : null}
    </>
  );
}
