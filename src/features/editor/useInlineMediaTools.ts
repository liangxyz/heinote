import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import type { ToastTone } from "../../components/Toast";
import type { Rendered } from "../../core/block-layout";
import { orderedBlocks } from "../../core/block-tree";
import { filePreviewKind } from "../../core/files";
import { createId } from "../../core/ids";
import {
  inlinePlainText,
  insertToken,
  mentionAt,
  mentionFromAttributes,
  replaceRange,
  tokenSpan,
  updateMentionAt,
} from "../../core/inline-content";
import type { Block, BlockTree, Mention, NotePage, StoredFile } from "../../core/types";
import { pointRect, rectOf } from "../../hooks/useAnchoredPosition";
import type { PlatformClient } from "../../platform/client";
import type { FileMenuState, PictureMenuState, SelectedToken } from "./document-types";
import { deleteBlocks, insertBlockAfter, insertBlockBefore, insertFirstChild, updateBlockContent, type EditorTransaction } from "./editor-commands";
import type { EquationEditState, PendingFocus, ShownRef } from "./editor-state";
import { copyStoredImage, downloadFile, notShown, showFile } from "./file-store";
import { linkedPageId } from "./mentions";
import { usePictures } from "./pictures";
import { followHref } from "./RichField";
import { useInlineEquations } from "./useInlineEquations";

interface InlineMediaToolsParams {
  tree: BlockTree;
  rows: readonly Rendered[];
  pagesRef: RefObject<Record<string, NotePage>>;
  blocksRef: RefObject<HTMLDivElement | null>;
  lastPointerTypeRef: RefObject<string>;
  readOnly: boolean;
  historical: boolean;
  mobile: boolean;
  platform: PlatformClient | null;
  pictureUploads: Record<string, "uploading" | "failed">;
  uploadProgress: Record<string, number>;
  retries: RefObject<Map<string, () => void>>;
  selectedToken: SelectedToken | null;
  setSelectedToken: Dispatch<SetStateAction<SelectedToken | null>>;
  setEquationEdit: Dispatch<SetStateAction<EquationEditState | null>>;
  followLink(pageId: string, full?: boolean | "split-right"): void;
  setShown(ref: ShownRef, shown: boolean): void;
  execute(change: EditorTransaction | null, focus?: PendingFocus, options?: { cut?: readonly string[]; fold?: boolean }): void;
  toast(message: string, tone?: ToastTone): void;
}

function moveInlinePictureToken(
  tree: BlockTree,
  from: { block: Block; offset: number },
  picture: Mention,
  to:
    | { kind: "words"; blockId: string; offset: number }
    | { kind: "line"; blockId: string; edge: "before" | "after"; inside?: boolean },
  execute: (change: EditorTransaction | null, focus?: PendingFocus) => void,
) {
  const target = tree.by_id[to.blockId];
  if (!target) return;
  const span = tokenSpan(from.block.content, from.offset);
  const without = replaceRange(from.block.content, from.offset, from.offset + span, "");
  const emptied = !inlinePlainText(without).trim() && !orderedBlocks(tree, from.block.id).length;
  const leave = () => (emptied && from.block.id !== target.id
    ? deleteBlocks(tree, [from.block.id], createId("block"))
    : updateBlockContent(tree, from.block.id, without));
  if (to.kind === "words") {
    if (target.kind === "code" || target.kind === "file") return;
    if (from.block.id === target.id) {
      if (to.offset >= from.offset && to.offset <= from.offset + span) return;
      const at = to.offset > from.offset ? to.offset - span : to.offset;
      const placed = insertToken(without, at, at, picture);
      execute(updateBlockContent(tree, target.id, placed.content), { id: target.id, start: placed.caret, force: true });
      return;
    }
    const placed = insertToken(target.content, to.offset, to.offset, picture);
    const removed = leave();
    const added = updateBlockContent(tree, target.id, placed.content);
    if (removed && added) execute({ mutations: [...removed.mutations, ...added.mutations] }, { id: target.id, start: placed.caret, force: true });
    return;
  }
  if (emptied && from.block.id === target.id) return;
  const id = createId("block");
  const inserted = to.inside
    ? insertFirstChild(tree, target.id, id)
    : (to.edge === "before" ? insertBlockBefore : insertBlockAfter)(tree, target.id, id);
  const removed = leave();
  if (!inserted || !removed) return;
  const line = insertToken([], 0, 0, picture).content;
  const mutations = inserted.mutations.map((mutation) => (
    mutation.action === "put" && mutation.block.id === id ? { ...mutation, block: { ...mutation.block, content: line } } : mutation
  ));
  execute({ mutations: [...removed.mutations, ...mutations] }, { id, start: 1, force: true });
}

function useHoverTokenState() {
  const [hovered, setHovered] = useState<HTMLElement | null>(null);
  const timer = useRef(0);
  const hold = useCallback((token: HTMLElement | null) => {
    window.clearTimeout(timer.current);
    if (token) setHovered(token);
    else timer.current = window.setTimeout(() => setHovered(null), 160);
  }, []);
  useEffect(() => {
    if (!hovered) return;
    const away = () => setHovered(null);
    window.addEventListener("scroll", away, true);
    return () => window.removeEventListener("scroll", away, true);
  }, [hovered]);
  return [hovered, setHovered, hold] as const;
}

function useSelectedTokenDismiss(
  selectedToken: SelectedToken | null,
  setSelectedToken: Dispatch<SetStateAction<SelectedToken | null>>,
) {
  useEffect(() => {
    if (!selectedToken) return;
    const el = selectedToken.kind === "link" ? selectedToken.anchor : selectedToken.token;
    if (!el.isConnected) {
      setSelectedToken(null);
      return;
    }
    el.classList.add("is-selected");
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target) return;
      if (el.contains(target)) return;
      if (target.closest('.picture-tools, .bottom-sheet, [data-pop-group="picture-menu"], [data-pop-group="file-menu"], [data-pop-group="page-menu"]')) return;
      setSelectedToken(null);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setSelectedToken(null);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      el.classList.remove("is-selected");
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [selectedToken, setSelectedToken]);
}

function handleMediaTokenClick(
  event: ReactMouseEvent<HTMLDivElement>,
  token: HTMLElement,
  kind: "image" | "file",
  selectFirst: boolean,
  ctx: MentionClickCtx,
) {
  const mention = mentionFromAttributes((name) => token.getAttribute(`data-${name}`) ?? undefined);
  if (kind === "image") {
    if (mention?.kind !== "image") return;
    if (token.dataset.upload === "failed") { ctx.retries.current.get(mention.file.path)?.(); return; }
    const link = ctx.linkAt(token);
    if (!link) return;
    ctx.setPictureHover(null);
    if (selectFirst) {
      event.preventDefault();
      event.stopPropagation();
      if (ctx.selectedToken?.kind === "image" && ctx.selectedToken.blockId === link.block.id && ctx.selectedToken.offset === link.offset) {
        ctx.setSelectedToken(null);
        ctx.setViewingTarget({ blockId: link.block.id, offset: link.offset });
      } else {
        ctx.setSelectedToken({ kind: "image", blockId: link.block.id, offset: link.offset, token });
      }
      return;
    }
    ctx.setViewingTarget({ blockId: link.block.id, offset: link.offset });
    return;
  }
  if (mention?.kind !== "file") return;
  event.preventDefault();
  if (token.dataset.upload === "failed") { ctx.retries.current.get(mention.file.path)?.(); return; }
  if (token.dataset.upload === "uploading") return;
  ctx.setFileHover(null);
  const link = ctx.linkAt(token);
  if (selectFirst && link) {
    event.stopPropagation();
    if (ctx.selectedToken?.kind === "file" && ctx.selectedToken.blockId === link.block.id && ctx.selectedToken.offset === link.offset) {
      ctx.setSelectedToken(null);
      ctx.openFilePreview(mention.file);
    } else {
      ctx.setSelectedToken({ kind: "file", blockId: link.block.id, offset: link.offset, token });
    }
    return;
  }
  ctx.openFilePreview(mention.file);
}

interface MentionClickCtx {
  readOnly: boolean;
  historical: boolean;
  pagesRef: RefObject<Record<string, NotePage>>;
  retries: RefObject<Map<string, () => void>>;
  selectedToken: SelectedToken | null;
  setSelectedToken: Dispatch<SetStateAction<SelectedToken | null>>;
  setEquationEdit: Dispatch<SetStateAction<EquationEditState | null>>;
  setPictureHover: Dispatch<SetStateAction<HTMLElement | null>>;
  setFileHover: Dispatch<SetStateAction<HTMLElement | null>>;
  setViewingTarget: Dispatch<SetStateAction<{ blockId: string; offset: number } | null>>;
  linkAt(token: HTMLElement): { block: Block; offset: number } | null;
  openFilePreview(file: StoredFile): void;
  toggleShownAt(token: HTMLElement): boolean;
  followLink(pageId: string, full?: boolean | "split-right"): void;
}

function handleMentionTokenClick(
  event: ReactMouseEvent<HTMLDivElement>,
  token: HTMLElement,
  selectFirst: boolean,
  ctx: MentionClickCtx,
) {
  const pageId = token.dataset.page;
  const kind = token.dataset.mention;
  if (kind === "equation") {
    if (ctx.readOnly) return;
    const mention = mentionFromAttributes((name) => token.getAttribute(`data-${name}`) ?? undefined);
    const link = ctx.linkAt(token);
    if (mention?.kind === "equation" && link) {
      event.preventDefault();
      event.stopPropagation();
      ctx.setSelectedToken(null);
      ctx.setEquationEdit({ mode: "inline", blockId: link.block.id, offset: link.offset, expression: mention.expression, anchor: rectOf(token) });
    }
    return;
  }
  if (kind === "image" || kind === "file") {
    handleMediaTokenClick(event, token, kind, selectFirst, ctx);
    return;
  }
  if (kind === "page") {
    const link = ctx.linkAt(token);
    if (selectFirst && link && pageId && ctx.pagesRef.current[pageId]) {
      event.preventDefault();
      event.stopPropagation();
      if (ctx.selectedToken?.kind === "page" && ctx.selectedToken.blockId === link.block.id && ctx.selectedToken.offset === link.offset) {
        ctx.setSelectedToken(null);
        ctx.followLink(pageId, event.altKey ? "split-right" : (event.metaKey || event.ctrlKey));
      } else {
        ctx.setSelectedToken({ kind: "page", blockId: link.block.id, offset: link.offset, pageId, token });
      }
      return;
    }
    const bounds = token.getBoundingClientRect();
    const triangle = parseFloat(getComputedStyle(token).fontSize) * 1.15;
    if (!ctx.historical && !token.dataset.state && !token.closest(".is-link-line") && event.clientX - bounds.left <= triangle) {
      event.preventDefault();
      if (ctx.toggleShownAt(token)) return;
    }
  }
  if (!pageId || !ctx.pagesRef.current[pageId]) return;
  event.preventDefault();
  ctx.followLink(pageId, event.altKey ? "split-right" : (event.metaKey || event.ctrlKey));
}

function useInlineMediaActions(
  tree: BlockTree,
  platform: PlatformClient | null,
  execute: (change: EditorTransaction | null, focus?: PendingFocus) => void,
  toast: (message: string, tone?: ToastTone) => void,
  setPreviewingFile: Dispatch<SetStateAction<StoredFile | null>>,
) {
  const copyPicture = useCallback(async (file: StoredFile): Promise<boolean> => {
    if (!platform) return false;
    try {
      await copyStoredImage(platform.files, file);
      toast("图片已复制", "success");
      return true;
    } catch (error) {
      toast(error instanceof Error && error.message ? error.message : "复制图片失败，请尝试下载", "error");
      return false;
    }
  }, [platform, toast]);

  const downloadPicture = useCallback((file: StoredFile) => {
    if (!platform) return;
    void downloadFile(platform.files, file).catch(() => toast("无法下载该文件", "error"));
  }, [platform, toast]);

  const openFilePreview = useCallback((file: StoredFile) => {
    if (filePreviewKind(file)) setPreviewingFile(file);
    else downloadPicture(file);
  }, [downloadPicture, setPreviewingFile]);

  const toggleInlineFileDisplay = useCallback((blockId: string, offset: number, currentlyCard: boolean) => {
    const block = tree.by_id[blockId];
    if (!block) return;
    execute(updateBlockContent(tree, block.id, updateMentionAt(block.content, offset, (mention) => (
      mention.kind === "file" ? { ...mention, display: currentlyCard ? "inline" : "card" } : mention
    ))));
  }, [execute, tree]);

  const resetPictureWidth = useCallback((blockId: string, offset: number) => {
    const block = tree.by_id[blockId];
    if (!block) return;
    execute(updateBlockContent(tree, block.id, updateMentionAt(block.content, offset, (mention) => (
      mention.kind === "image" ? { kind: "image", file: mention.file } : mention
    ))));
  }, [execute, tree]);

  const deletePicture = useCallback((blockId: string, offset: number) => {
    const block = tree.by_id[blockId];
    if (!block) return;
    const span = tokenSpan(block.content, offset);
    const without = replaceRange(block.content, offset, offset + span, "");
    const emptied = !inlinePlainText(without).trim() && !orderedBlocks(tree, block.id).length;
    if (emptied) execute(deleteBlocks(tree, [block.id], createId("block")));
    else execute(updateBlockContent(tree, block.id, without));
  }, [execute, tree]);

  return { copyPicture, downloadPicture, openFilePreview, toggleInlineFileDisplay, resetPictureWidth, deletePicture };
}

function useBlockTokenClickHandlers(params: MentionClickCtx & {
  mobile: boolean;
  lastPointerTypeRef: RefObject<string>;
  setPictureMenu: Dispatch<SetStateAction<PictureMenuState | null>>;
  setFileMenu: Dispatch<SetStateAction<FileMenuState | null>>;
}) {
  const {
    readOnly, historical, mobile, pagesRef, lastPointerTypeRef, retries, selectedToken,
    setSelectedToken, setEquationEdit, setPictureHover, setFileHover, setViewingTarget,
    setPictureMenu, setFileMenu, linkAt, openFilePreview, toggleShownAt, followLink,
  } = params;

  const openMentionedPage = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || event.shiftKey) return;
    const selectFirst = !readOnly && (mobile || lastPointerTypeRef.current === "touch");
    const anchor = (event.target as Element | null)?.closest<HTMLAnchorElement>(".block__editable a[href]");
    if (anchor && anchor.closest(".blocks") === event.currentTarget) {
      if (window.getSelection()?.isCollapsed === false) return;
      event.preventDefault();
      const href = anchor.getAttribute("href") ?? "";
      if (selectFirst) {
        if (selectedToken?.kind === "link" && selectedToken.anchor === anchor) {
          setSelectedToken(null);
        } else {
          const blockId = anchor.closest<HTMLElement>("[data-block-id]")?.dataset.blockId;
          if (blockId) {
            event.stopPropagation();
            setSelectedToken({ kind: "link", blockId, href, anchor });
            return;
          }
        }
      }
      followHref(href, event.metaKey || event.ctrlKey, (nextHref, full) => {
        const target = linkedPageId(nextHref, pagesRef.current);
        if (target) followLink(target, event.altKey ? "split-right" : full);
      });
      return;
    }
    const token = (event.target as Element | null)?.closest<HTMLElement>(".mention[data-mention]");
    if (!token || token.closest(".blocks") !== event.currentTarget) return;
    handleMentionTokenClick(event, token, selectFirst, {
      readOnly, historical, pagesRef, retries, selectedToken, setSelectedToken, setEquationEdit,
      setPictureHover, setFileHover, setViewingTarget, linkAt, openFilePreview, toggleShownAt, followLink,
    });
  }, [followLink, historical, lastPointerTypeRef, linkAt, mobile, openFilePreview, pagesRef, readOnly, retries, selectedToken, setEquationEdit, setFileHover, setPictureHover, setSelectedToken, setViewingTarget, toggleShownAt]);

  const openMentionedPageMiddle = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 1) return;
    const anchor = (event.target as Element | null)?.closest<HTMLAnchorElement>(".block__editable a[href]");
    if (anchor && anchor.closest(".blocks") === event.currentTarget) {
      const target = linkedPageId(anchor.getAttribute("href") ?? "", pagesRef.current);
      if (target) { event.preventDefault(); followLink(target, true); }
      return;
    }
    const token = (event.target as Element | null)?.closest<HTMLElement>(".mention[data-mention='page']");
    if (!token || token.closest(".blocks") !== event.currentTarget) return;
    const pageId = token.dataset.page;
    if (!pageId || !pagesRef.current[pageId]) return;
    event.preventDefault();
    followLink(pageId, true);
  }, [followLink, pagesRef]);

  const onBlocksContextMenu = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    const token = (event.target as Element | null)?.closest<HTMLElement>('.mention[data-mention="image"], .mention[data-mention="file"]');
    if (!token || token.closest(".blocks") !== event.currentTarget) return;
    const link = linkAt(token);
    if (!link) return;
    event.preventDefault();
    event.stopPropagation();
    if (token.dataset.mention === "file") {
      setFileHover(null);
      setFileMenu({ blockId: link.block.id, offset: link.offset, anchor: pointRect(event.clientX, event.clientY) });
      return;
    }
    setPictureHover(null);
    setPictureMenu({ blockId: link.block.id, offset: link.offset, anchor: pointRect(event.clientX, event.clientY) });
  }, [linkAt, setFileHover, setFileMenu, setPictureHover, setPictureMenu]);

  return { openMentionedPage, openMentionedPageMiddle, onBlocksContextMenu };
}

export function useInlineMediaTools(params: InlineMediaToolsParams) {
  const {
    tree, rows, pagesRef, blocksRef, lastPointerTypeRef, readOnly, historical, mobile,
    platform, pictureUploads, uploadProgress, retries, selectedToken, setSelectedToken,
    setEquationEdit, followLink, setShown, execute, toast,
  } = params;

  const linkAt = useCallback((token: HTMLElement): { block: Block; offset: number } | null => {
    const editable = token.closest<HTMLElement>(".block__editable");
    const blockId = editable?.closest<HTMLElement>("[data-block-id]")?.dataset.blockId;
    const block = blockId ? tree.by_id[blockId] : undefined;
    if (!editable || !block) return null;
    const range = document.createRange();
    range.selectNodeContents(editable);
    range.setEndBefore(token);
    return { block, offset: range.toString().length };
  }, [tree]);

  const pageImages = useMemo(() => {
    const list: Array<{ blockId: string; offset: number; mention: Extract<Mention, { kind: "image" }>; file: StoredFile }> = [];
    for (const { block } of rows) {
      if (block.kind === "code" || block.kind === "file") continue;
      let offset = 0;
      for (const run of block.content) {
        if (run.mention?.kind === "image") list.push({ blockId: block.id, offset, mention: run.mention, file: run.mention.file });
        offset += run.text.length;
      }
    }
    return list;
  }, [rows]);

  const [viewingTarget, setViewingTarget] = useState<{ blockId: string; offset: number } | null>(null);
  const [pictureMenu, setPictureMenu] = useState<PictureMenuState | null>(null);
  const [previewingFile, setPreviewingFile] = useState<StoredFile | null>(null);
  const [fileMenu, setFileMenu] = useState<FileMenuState | null>(null);
  const [pictureHover, setPictureHover, holdPicture] = useHoverTokenState();
  const [fileHover, setFileHover, holdFile] = useHoverTokenState();

  const viewingIndex = useMemo(
    () => (viewingTarget ? pageImages.findIndex((item) => item.blockId === viewingTarget.blockId && item.offset === viewingTarget.offset) : -1),
    [pageImages, viewingTarget],
  );
  const viewingEntry = viewingIndex >= 0 ? pageImages[viewingIndex] : null;
  const mediaActions = useInlineMediaActions(tree, platform, execute, toast, setPreviewingFile);

  useInlineEquations(blocksRef);
  usePictures({
    hover: holdPicture, hoverFile: holdFile, root: blocksRef, readOnly, uploads: pictureUploads, progress: uploadProgress,
    show: (file) => (platform ? showFile(platform.files, file, "page") : notShown()),
    resize: (token, picture, width) => {
      const link = linkAt(token);
      if (link) execute(updateBlockContent(tree, link.block.id, updateMentionAt(link.block.content, link.offset, () => ({ ...picture, width }))));
    },
    resetWidth: (token) => { const link = linkAt(token); if (link) mediaActions.resetPictureWidth(link.block.id, link.offset); },
    move: (token, picture, to) => { const from = linkAt(token); if (from) moveInlinePictureToken(tree, from, picture, to, execute); },
  });

  const toggleShownAt = useCallback((token: HTMLElement): boolean => {
    const link = linkAt(token);
    if (!link) return false;
    const mention = mentionAt(link.block.content, link.offset);
    setShown({ line: link.block.id, at: link.offset }, !(mention?.kind === "page" && mention.expanded));
    return true;
  }, [linkAt, setShown]);

  useSelectedTokenDismiss(selectedToken, setSelectedToken);
  const clicks = useBlockTokenClickHandlers({
    readOnly, historical, mobile, pagesRef, lastPointerTypeRef, retries, selectedToken,
    setSelectedToken, setEquationEdit, setPictureHover, setFileHover, setViewingTarget,
    setPictureMenu, setFileMenu, linkAt, openFilePreview: mediaActions.openFilePreview,
    toggleShownAt, followLink,
  });

  return {
    linkAt, pageImages, viewingTarget, setViewingTarget, viewingIndex, viewingEntry,
    pictureMenu, setPictureMenu, previewingFile, setPreviewingFile, fileMenu, setFileMenu,
    pictureHover, setPictureHover, holdPicture, fileHover, setFileHover, holdFile,
    toggleShownAt, ...clicks, ...mediaActions,
  };
}
