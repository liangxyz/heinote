import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  appendStrokeToInkBlock,
  CANVAS_DEFAULT_FRAME,
  canvasNodeBounds,
  defaultZForKind,
  hitTestInkStrokes,
  isCanvasRootNode,
  nodesInsideGroup,
  removeStrokesFromInkBlock,
  sortCanvasNodes,
  strokeToNormalizedInk,
  type CanvasPoint,
} from "../../core/canvas";
import { createBlock, descendantsOf, orderedBlocks } from "../../core/block-tree";
import { embedFromUrl } from "../../core/embeds";
import { downloadFileName, fileCategory, normalizeStoredFile } from "../../core/files";
import { createId } from "../../core/ids";
import { spaceOfPage } from "../../core/page-tree";
import { storedRuns } from "../../core/stored-runs";
import type {
  Block,
  CanvasBackground,
  CanvasEdgeSide,
  CanvasFrame,
  CanvasShapeKind,
  InlineContent,
  LoadedNotePage,
  NotePage,
  StoredFile,
} from "../../core/types";
import { blockFieldKey } from "../../collaboration/ot/page";
import type { SemanticLocalOpInput } from "../../collaboration/client";
import type { JsonRecord } from "../../collaboration/protocol";
import { storedBlock } from "../../platform/records";
import { useUi } from "../../app/ui-context";
import { useWorkspace } from "../../app/workspace-context";
import { usePages } from "../../app/workspace-store";
import { readEmbedDetails } from "../editor/embed-details";
import { FilePreviewModal } from "../editor/FilePreviewModal";
import { homeFile, notShown, refuseFiles, showFile, stageFile } from "../editor/file-store";
import { ImageViewer } from "../editor/ImageViewer";
import type { MediaActions, UploadState } from "../editor/MediaBlocks";
import { isImageType } from "../editor/file-store";
import type { ReaderContext } from "../share/reader";
import { CanvasDock, CanvasContextBar, CanvasEditBar, CanvasHud, type CanvasTool } from "./CanvasChrome";
import { CanvasEdgeLayer, type EdgeDraftPreview } from "./CanvasEdgeLayer";
import { CanvasInkNodes, CanvasLiveInkOverlay } from "./CanvasInkLayer";
import { CanvasNode, type ResizeCorner } from "./CanvasNodes";
import "./canvas.css";

const MIN_ZOOM = 0.15;
const MAX_ZOOM = 3;
const VIEWPORT_CULL_THRESHOLD = 40;
const VIEWPORT_CULL_MARGIN = 320;
const INK_GROUP_PROXIMITY = 160;

interface ViewportState {
  panX: number;
  panY: number;
  zoom: number;
}

const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

const EMPTY_BLOCK_TREE: LoadedNotePage["block_tree"] = { by_id: {} };

export function CanvasPage({
  page: pageProp,
  readOnly = false,
  shareToken,
}: {
  page: LoadedNotePage;
  readOnly?: boolean;
  shareToken?: string;
}) {
  const {
    platform,
    commitPageOps,
    commitWrites,
    updatePage,
    undo,
    redo,
    canUndo,
    canRedo,
    selectPage,
  } = useWorkspace();
  const { toast, openPeek } = useUi();
  const pages = usePages();
  const page = (pages[pageProp.id] as LoadedNotePage | undefined) ?? pageProp;
  const tree = page.block_tree ?? EMPTY_BLOCK_TREE;
  const background: CanvasBackground = page.canvas?.background ?? "dot";

  const stageRef = useRef<HTMLDivElement | null>(null);
  const suppressStageMouseFocusRef = useRef(false);
  const filePickerRef = useRef<HTMLInputElement | null>(null);
  const filePickerAcceptRef = useRef<"image" | "file">("image");
  const lastInkBlockIdRef = useRef<string | null>(null);

  const [viewport, setViewport] = useState<ViewportState>({ panX: 120, panY: 80, zoom: 1 });
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const fittedPageIdRef = useRef<string | null>(null);

  const [tool, setTool] = useState<CanvasTool>(readOnly ? "hand" : "select");
  const [shapeKind, setShapeKind] = useState<CanvasShapeKind>("rect");
  const [penColor, setPenColor] = useState("#111110");
  const [penWidth, setPenWidth] = useState(3.5);
  const [spacePressed, setSpacePressed] = useState(false);
  const [panning, setPanning] = useState(false);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [editingCardId, setEditingCardId] = useState<string | null>(null);
  const [editingLabelId, setEditingLabelId] = useState<string | null>(null);

  const [frameOverrides, setFrameOverrides] = useState<ReadonlyMap<string, CanvasFrame>>(() => new Map());
  const [hiddenStrokes, setHiddenStrokes] = useState<ReadonlyMap<string, ReadonlySet<string>>>(() => new Map());
  const [edgeDraft, setEdgeDraft] = useState<EdgeDraftPreview | null>(null);
  const [marqueeRect, setMarqueeRect] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const [embedDialogOpen, setEmbedDialogOpen] = useState(false);
  const [embedUrlInput, setEmbedUrlInput] = useState("");
  const [previewImage, setPreviewImage] = useState<StoredFile | null>(null);
  const [previewFile, setPreviewFile] = useState<StoredFile | null>(null);
  const [uploads, setUploads] = useState<Record<string, UploadState>>({});
  const [uploadProgress, setUploadProgress] = useState<Record<string, number>>({});
  const uploadControllers = useRef(new Map<string, AbortController>());
  const uploadRetries = useRef(new Map<string, () => void>());

  const rootNodes = useMemo(() => {
    const raw = Object.values(tree.by_id).filter(
      (b) => b.kind !== "canvas_edge" && b.kind !== "canvas_ink" && isCanvasRootNode(b),
    );
    return sortCanvasNodes(raw);
  }, [tree]);

  const inkBlocks = useMemo(
    () => sortCanvasNodes(Object.values(tree.by_id).filter((b) => b.parent_id === null && b.kind === "canvas_ink" && b.frame && b.ink)),
    [tree],
  );

  const edgeBlocks = useMemo(
    () => Object.values(tree.by_id).filter((b) => b.parent_id === null && b.kind === "canvas_edge" && b.edge),
    [tree],
  );

  const allNodeFrames = useMemo(() => {
    const map = new Map<string, CanvasFrame>();
    for (const block of rootNodes) {
      const f = frameOverrides.get(block.id) ?? block.frame;
      if (f) map.set(block.id, f);
    }
    for (const block of inkBlocks) {
      const f = frameOverrides.get(block.id) ?? block.frame;
      if (f) map.set(block.id, f);
    }
    return map;
  }, [frameOverrides, inkBlocks, rootNodes]);

  // Clear selection/edit targets if deleted remotely.
  useEffect(() => {
    if (editingCardId && !tree.by_id[editingCardId]) setEditingCardId(null);
    if (editingLabelId && !tree.by_id[editingLabelId]) setEditingLabelId(null);
    setSelectedIds((prev) => {
      if (!prev.size) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (tree.by_id[id]) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [editingCardId, editingLabelId, tree]);

  useEffect(() => {
    if (readOnly) {
      setTool("hand");
      setEditingCardId(null);
      setEditingLabelId(null);
    } else if (tool === "hand" && !readOnly) {
      setTool("select");
    }
    // Only reset when readOnly mode transitions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readOnly]);

  const screenToWorld = useCallback((clientX: number, clientY: number): CanvasPoint => {
    const rect = stageRef.current?.getBoundingClientRect();
    const { panX, panY, zoom } = viewportRef.current;
    const localX = clientX - (rect?.left ?? 0);
    const localY = clientY - (rect?.top ?? 0);
    return {
      x: (localX - panX) / zoom,
      y: (localY - panY) / zoom,
    };
  }, []);

  const fitToView = useCallback(() => {
    const el = stageRef.current;
    const rect = el?.getBoundingClientRect();
    const viewW = rect?.width || 1000;
    const viewH = rect?.height || 700;
    const bounds = canvasNodeBounds([...rootNodes, ...inkBlocks]);
    if (!bounds) {
      setViewport({ panX: viewW / 2 - 360, panY: viewH / 2 - 240, zoom: 1 });
      return;
    }
    const pad = 72;
    const scale = clampZoom(Math.min(1, (viewW - pad * 2) / bounds.width, (viewH - pad * 2) / bounds.height));
    const cx = bounds.minX + bounds.width / 2;
    const cy = bounds.minY + bounds.height / 2;
    setViewport({
      zoom: scale,
      panX: Math.round(viewW / 2 - cx * scale),
      panY: Math.round(viewH / 2 - cy * scale),
    });
  }, [inkBlocks, rootNodes]);

  useEffect(() => {
    if (fittedPageIdRef.current === page.id) return;
    fittedPageIdRef.current = page.id;
    setSelectedIds(new Set());
    setEditingCardId(null);
    setEditingLabelId(null);
    requestAnimationFrame(() => fitToView());
  }, [fitToView, page.id]);

  // Helper to commit OT ops cleanly or fall back when collaborative session is absent.
  const applyOps = useCallback((ops: readonly SemanticLocalOpInput[], record = true) => {
    if (!ops.length || readOnly) return;
    if (commitPageOps(page.id, ops, { record })) return;
    // Fallback for test/offline environments without live PageSession.
    const nextTree = { ...tree.by_id };
    for (const item of ops) {
      if (!("op" in item) || !item.op) continue;
      const op = item.op;
      if (op.type === "create_block") {
        const b = op.block as unknown as Block;
        nextTree[b.id] = createBlock(b.id, b.kind, { ...b, parent_id: op.parentId ?? null });
      } else if (op.type === "set_block_fields") {
        const cur = nextTree[op.blockId];
        if (cur) {
          const patch = op.patch as Partial<Block> & Record<string, unknown>;
          const mergedFrame = patch.frame && typeof patch.frame === "object"
            ? { ...cur.frame, ...(patch.frame as Record<string, unknown>) }
            : patch.frame === null ? undefined : cur.frame;
          nextTree[op.blockId] = { ...cur, ...patch, ...(mergedFrame !== undefined ? { frame: mergedFrame as CanvasFrame } : {}) };
        }
      } else if (op.type === "delete_blocks") {
        for (const id of op.blockIds) delete nextTree[id];
      }
    }
    commitWrites([{ type: "set", path: ["pages", page.id, "block_tree", "by_id"], value: nextTree }], record);
  }, [commitPageOps, commitWrites, page.id, readOnly, tree.by_id]);

  const enterCardEdit = useCallback((card: Block) => {
    if (readOnly) return;
    setSelectedIds(new Set([card.id]));
    setEditingLabelId(null);
    const hasChild = orderedBlocks(tree, card.id).length > 0;
    if (!hasChild) {
      const childId = createId("block");
      const child = createBlock(childId, "text", { parent_id: card.id, order: 1024 });
      applyOps([{
        op: {
          type: "create_block",
          block: { ...storedBlock(child), page: page.id } as JsonRecord,
          parentId: card.id,
        },
      }]);
    }
    setEditingCardId(card.id);
  }, [applyOps, page.id, readOnly, tree]);

  const createCanvasNodeAt = useCallback((
    kind: "canvas_card" | "canvas_shape" | "canvas_group",
    worldCenter: CanvasPoint,
    customShapeKind?: CanvasShapeKind,
  ) => {
    if (readOnly) return;
    const def = CANVAS_DEFAULT_FRAME[kind];
    const shapeToUse = kind === "canvas_shape" ? (customShapeKind ?? shapeKind) : undefined;
    const w = shapeToUse === "sticky" ? 210 : def.w;
    const h = shapeToUse === "sticky" ? 170 : def.h;
    const frame: CanvasFrame = {
      x: Math.round(worldCenter.x - w / 2),
      y: Math.round(worldCenter.y - h / 2),
      w,
      h,
      z: defaultZForKind(kind),
    };
    const nodeId = createId("block");
    const nodeBlock = createBlock(nodeId, kind, {
      parent_id: null,
      order: Date.now(),
      frame,
      ...(shapeToUse ? { shape: { kind: shapeToUse } } : {}),
      ...(kind === "canvas_group" ? { content: [{ text: "新分组" }] } : {}),
    });
    const ops: SemanticLocalOpInput[] = [{
      op: {
        type: "create_block",
        block: { ...storedBlock(nodeBlock), page: page.id } as JsonRecord,
        parentId: null,
      },
    }];
    if (kind === "canvas_card") {
      const childId = createId("block");
      const child = createBlock(childId, "text", { parent_id: nodeId, order: 1024 });
      ops.push({
        op: {
          type: "create_block",
          block: { ...storedBlock(child), page: page.id } as JsonRecord,
          parentId: nodeId,
        },
      });
    }
    applyOps(ops);
    setSelectedIds(new Set([nodeId]));
    setTool("select");
    if (kind === "canvas_card") setEditingCardId(nodeId);
    else setEditingLabelId(nodeId);
  }, [applyOps, page.id, readOnly, shapeKind]);

  const deleteSelected = useCallback(() => {
    if (readOnly || !selectedIds.size) return;
    const remove = new Set<string>(selectedIds);
    for (const id of [...selectedIds]) {
      for (const desc of descendantsOf(tree, id)) remove.add(desc.id);
    }
    for (const edgeBlock of edgeBlocks) {
      if (edgeBlock.edge && (remove.has(edgeBlock.edge.from) || remove.has(edgeBlock.edge.to))) {
        remove.add(edgeBlock.id);
      }
    }
    applyOps([{ op: { type: "delete_blocks", blockIds: [...remove] } }]);
    setSelectedIds(new Set());
    if (editingCardId && remove.has(editingCardId)) setEditingCardId(null);
    if (editingLabelId && remove.has(editingLabelId)) setEditingLabelId(null);
  }, [applyOps, edgeBlocks, editingCardId, editingLabelId, readOnly, selectedIds, tree]);

  const duplicateSelected = useCallback(() => {
    if (readOnly || !selectedIds.size) return;
    const idMap = new Map<string, string>();
    const toCopyBlocks: Block[] = [];
    const offset = 36;

    for (const rootId of selectedIds) {
      const block = tree.by_id[rootId];
      if (!block || block.kind === "canvas_edge") continue;
      idMap.set(block.id, createId("block"));
      toCopyBlocks.push(block);
      for (const desc of descendantsOf(tree, rootId)) {
        idMap.set(desc.id, createId("block"));
        toCopyBlocks.push(desc);
      }
    }
    if (!toCopyBlocks.length) return;

    const ops: SemanticLocalOpInput[] = [];
    const newRoots: string[] = [];
    for (const orig of toCopyBlocks) {
      const copyId = idMap.get(orig.id)!;
      const parentId = orig.parent_id ? idMap.get(orig.parent_id) ?? null : null;
      if (parentId === null) newRoots.push(copyId);
      const nextFrame = orig.frame
        ? { ...orig.frame, x: orig.frame.x + offset, y: orig.frame.y + offset }
        : undefined;
      const clone = createBlock(copyId, orig.kind, {
        ...orig,
        parent_id: parentId,
        ...(nextFrame ? { frame: nextFrame } : {}),
      });
      ops.push({
        op: {
          type: "create_block",
          block: { ...storedBlock(clone), page: page.id } as JsonRecord,
          parentId,
        },
      });
    }

    for (const edgeBlock of edgeBlocks) {
      if (!edgeBlock.edge) continue;
      const mappedFrom = idMap.get(edgeBlock.edge.from);
      const mappedTo = idMap.get(edgeBlock.edge.to);
      if (mappedFrom && mappedTo) {
        const edgeId = createId("block");
        const clone = createBlock(edgeId, "canvas_edge", {
          ...edgeBlock,
          edge: { ...edgeBlock.edge, from: mappedFrom, to: mappedTo },
        });
        ops.push({
          op: {
            type: "create_block",
            block: { ...storedBlock(clone), page: page.id } as JsonRecord,
            parentId: null,
          },
        });
      }
    }

    applyOps(ops);
    setSelectedIds(new Set(newRoots));
  }, [applyOps, edgeBlocks, page.id, readOnly, selectedIds, tree]);

  // Upload dropped / pasted / picked media onto canvas coordinates.
  const placeCanvasFiles = useCallback(async (filesList: File[], worldCenter?: CanvasPoint) => {
    if (readOnly || !platform) return;
    const refusal = refuseFiles(filesList);
    if (refusal) {
      toast(refusal, "error");
      return;
    }
    const basePt = worldCenter ?? screenToWorld(
      (stageRef.current?.getBoundingClientRect().left ?? 0) + (stageRef.current?.clientWidth ?? 800) / 2,
      (stageRef.current?.getBoundingClientRect().top ?? 0) + (stageRef.current?.clientHeight ?? 600) / 2,
    );
    const space = spaceOfPage(pages, page.id);
    const place = { pageId: page.id, owner: platform.bootstrap.user.id, space };

    for (let i = 0; i < filesList.length; i++) {
      const file = filesList[i];
      let staged;
      try {
        staged = await stageFile(platform.files, file, place);
      } catch {
        toast("无法读取该文件", "error");
        continue;
      }
      const blockId = createId("block");
      const isImg = isImageType(staged.file.type);
      const ratio = isImg && staged.file.width && staged.file.height ? staged.file.height / staged.file.width : 0.75;
      const w = isImg ? Math.min(440, Math.max(180, staged.file.width ?? 320)) : 300;
      const h = isImg ? Math.max(100, Math.round(w * ratio)) : (fileCategory(staged.file) === "audio" ? 110 : 76);
      const frame: CanvasFrame = {
        x: Math.round(basePt.x - w / 2 + i * 28),
        y: Math.round(basePt.y - h / 2 + i * 28),
        w,
        h,
        z: 10,
      };
      const block = isImg
        ? createBlock(blockId, "text", {
            parent_id: null,
            order: Date.now() + i,
            frame,
            content: [{ text: "\u2063", mention: { kind: "image", file: staged.file } }],
          })
        : createBlock(blockId, "file", {
            parent_id: null,
            order: Date.now() + i,
            frame,
            file: staged.file,
          });
      applyOps([{
        op: {
          type: "create_block",
          block: { ...storedBlock(block), page: page.id } as JsonRecord,
          parentId: null,
        },
      }]);
      setSelectedIds(new Set([blockId]));

      const controller = new AbortController();
      uploadControllers.current.set(blockId, controller);
      setUploads((prev) => ({ ...prev, [blockId]: "uploading" }));
      setUploadProgress((prev) => ({ ...prev, [blockId]: 0 }));

      const runUpload = () => {
        void staged.transfer({
          signal: controller.signal,
          onProgress: (loaded, total) => {
            const pct = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
            setUploadProgress((prev) => (prev[blockId] === pct ? prev : { ...prev, [blockId]: pct }));
          },
        }).then((stored) => {
          uploadControllers.current.delete(blockId);
          uploadRetries.current.delete(blockId);
          setUploads(({ [blockId]: _done, ...rest }) => rest);
          setUploadProgress(({ [blockId]: _done, ...rest }) => rest);
          if (stored.preview) {
            if (isImg) {
              commitPageOps(page.id, [{
                textTarget: {
                  field: blockFieldKey(page.id, blockId),
                  content: storedRuns([{ text: "\u2063", mention: { kind: "image", file: stored } }]),
                },
              }], { record: false });
            } else {
              commitPageOps(page.id, [{
                op: { type: "set_block_fields", blockId, patch: { file: stored as unknown as JsonRecord } },
              }], { record: false });
            }
          }
        }).catch(() => {
          uploadControllers.current.delete(blockId);
          if (controller.signal.aborted) return;
          uploadRetries.current.set(blockId, runUpload);
          setUploads((prev) => ({ ...prev, [blockId]: "failed" }));
        });
      };
      runUpload();
    }
  }, [applyOps, commitPageOps, page.id, pages, platform, readOnly, screenToWorld, toast]);

  const addEmbedNode = useCallback((rawUrl: string) => {
    if (readOnly) return;
    const parsed = embedFromUrl(rawUrl.trim());
    if (!parsed) {
      toast("仅支持 YouTube 或 X (Twitter) 链接", "error");
      return;
    }
    const center = screenToWorld(
      (stageRef.current?.getBoundingClientRect().left ?? 0) + (stageRef.current?.clientWidth ?? 800) / 2,
      (stageRef.current?.getBoundingClientRect().top ?? 0) + (stageRef.current?.clientHeight ?? 600) / 2,
    );
    const blockId = createId("block");
    const w = 320;
    const h = 230;
    const block = createBlock(blockId, "embed", {
      parent_id: null,
      order: Date.now(),
      embed: parsed,
      frame: { x: Math.round(center.x - w / 2), y: Math.round(center.y - h / 2), w, h, z: 10 },
    });
    applyOps([{
      op: {
        type: "create_block",
        block: { ...storedBlock(block), page: page.id } as JsonRecord,
        parentId: null,
      },
    }]);
    setSelectedIds(new Set([blockId]));
    setEmbedDialogOpen(false);
    setEmbedUrlInput("");
    if (!parsed.read) {
      void readEmbedDetails(parsed).then((resolved) => {
        if (!resolved) return;
        commitPageOps(page.id, [{
          op: { type: "set_block_fields", blockId, patch: { embed: resolved as unknown as JsonRecord } },
        }], { record: false });
      });
    }
  }, [applyOps, commitPageOps, page.id, readOnly, screenToWorld, toast]);

  // Ensure files placed before a page was shared home cleanly.
  const space = spaceOfPage(pages, page.id);
  const myId = platform?.bootstrap.user.id;
  const mediaActions = useMemo<MediaActions>(() => {
    const fileHref = (file: StoredFile) => {
      if (shareToken) return `/api/public/${encodeURIComponent(shareToken)}/files?path=${encodeURIComponent(file.path)}`;
      const clean = normalizeStoredFile(file);
      if (!clean) return "";
      const scope = clean.space ?? "personal";
      return platform?.files.href?.(clean.path, { spaceId: clean.space }) ?? `/api/files/${encodeURIComponent(scope)}/${encodeURIComponent(clean.path)}`;
    };
    return {
      showFile: (file, which) => {
        if (shareToken) {
          const path = which === "page" && file.preview ? file.preview : file.path;
          const url = `/api/public/${encodeURIComponent(shareToken)}/files?path=${encodeURIComponent(path)}`;
          return { url, ready: Promise.resolve(url), release() {} };
        }
        return platform ? showFile(platform.files, file, which) : notShown();
      },
      fileStreamUrl: (file, options) => {
        const base = fileHref(file);
        if (!options?.download) return base;
        const sep = base.includes("?") ? "&" : "?";
        return `${base}${sep}download=1&name=${encodeURIComponent(downloadFileName(file))}`;
      },
      pickFile: () => {
        filePickerAcceptRef.current = "file";
        filePickerRef.current?.click();
      },
      downloadFile: (block) => {
        const file = normalizeStoredFile(block.file);
        if (!file) return;
        const href = mediaActions.fileStreamUrl?.(file, { download: true });
        if (!href) return;
        const a = document.createElement("a");
        a.href = href;
        a.download = downloadFileName(file);
        a.click();
      },
      previewFile: (file) => setPreviewFile(file),
      retryUpload: (block) => uploadRetries.current.get(block.id)?.(),
      cancelUpload: (block) => {
        uploadControllers.current.get(block.id)?.abort();
        uploadControllers.current.delete(block.id);
        setUploads(({ [block.id]: _u, ...rest }) => rest);
      },
    };
  }, [platform, shareToken]);

  const readerContext = useMemo<ReaderContext>(() => {
    const map = new Map<string, NotePage>(Object.entries(pages));
    return {
      pages: map,
      fileHref: (file) => {
        if (shareToken) return `/api/public/${encodeURIComponent(shareToken)}/files?path=${encodeURIComponent(file.path)}`;
        return platform?.files.href?.(file.path, { spaceId: file.space }) ?? file.name;
      },
      pageHref: (id) => (shareToken ? `#page=${encodeURIComponent(id)}` : `#page=${encodeURIComponent(id)}`),
      unresolvedPageLabel: shareToken ? "未公开页面" : "No access",
      onImageClick: (file) => setPreviewImage(file),
      onFileClick: (file) => setPreviewFile(file),
    };
  }, [pages, platform, shareToken]);

  // Background homing for un-homed media on editable canvases.
  useEffect(() => {
    if (readOnly || shareToken || !platform || !myId) return;
    for (const block of rootNodes) {
      if (block.kind === "file" && block.file) {
        const f = normalizeStoredFile(block.file);
        if (f && (f.space ?? "") !== (space ?? "")) {
          homeFile(platform.files, myId, f, space, `${page.id}:${block.id}`, (copied) => {
            commitPageOps(page.id, [{ op: { type: "set_block_fields", blockId: block.id, patch: { file: copied as unknown as JsonRecord } } }], { record: false });
          });
        }
      }
      if (block.kind === "text") {
        const img = block.content.find((r) => r.mention?.kind === "image")?.mention;
        if (img?.kind === "image" && (img.file.space ?? "") !== (space ?? "")) {
          homeFile(platform.files, myId, img.file, space, `${page.id}:${block.id}`, (copied) => {
            commitPageOps(page.id, [{
              textTarget: {
                field: blockFieldKey(page.id, block.id),
                content: storedRuns(block.content.map((r) => (r.mention?.kind === "image" ? { ...r, mention: { ...r.mention, file: copied } } : r))),
              },
            }], { record: false });
          });
        }
      }
    }
  }, [commitPageOps, myId, page.id, platform, readOnly, rootNodes, shareToken, space]);

  /* ── Stage Pointer Interactions (Pan, Node Drag, Resize, Marquee, Connect, Erase) ── */

  const startPan = useCallback((event: ReactPointerEvent<HTMLElement> | PointerEvent) => {
    const startX = event.clientX;
    const startY = event.clientY;
    const origPanX = viewportRef.current.panX;
    const origPanY = viewportRef.current.panY;
    setPanning(true);
    const onMove = (moveEvent: PointerEvent) => {
      if (pinchStateRef.current || touchPointersRef.current.size >= 2) {
        onEnd();
        return;
      }
      setViewport((prev) => ({
        ...prev,
        panX: origPanX + (moveEvent.clientX - startX),
        panY: origPanY + (moveEvent.clientY - startY),
      }));
    };
    const onEnd = () => {
      setPanning(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
  }, []);

  const touchPointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchStateRef = useRef<{ dist: number; zoom: number; panX: number; panY: number; midX: number; midY: number } | null>(null);

  const handleStagePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch" && (touchPointersRef.current.size >= 2 || pinchStateRef.current)) return;
    if (event.button === 1 || (event.button === 0 && (tool === "hand" || spacePressed || readOnly || (event.pointerType === "touch" && tool === "select")))) {
      if (editingCardId) setEditingCardId(null);
      if (editingLabelId) setEditingLabelId(null);
      startPan(event);
      return;
    }
    if (readOnly || event.button !== 0) return;

    // Clicking empty stage exits active card or label edit mode cleanly.
    if (editingCardId) {
      setEditingCardId(null);
      return;
    }
    if (editingLabelId) {
      setEditingLabelId(null);
      return;
    }

    const pt = screenToWorld(event.clientX, event.clientY);
    if (tool === "card" || tool === "shape" || tool === "group") {
      event.preventDefault();
      suppressStageMouseFocusRef.current = true;
      requestAnimationFrame(() => {
        suppressStageMouseFocusRef.current = false;
      });
      const targetKind = tool === "card" ? "canvas_card" : tool === "group" ? "canvas_group" : "canvas_shape";
      createCanvasNodeAt(targetKind, pt);
      return;
    }

    if (tool === "eraser") {
      const erasedMap = new Map<string, Set<string>>();
      const markHits = (clientX: number, clientY: number) => {
        const wpt = screenToWorld(clientX, clientY);
        const radius = 14 / viewportRef.current.zoom;
        let touched = false;
        for (const blk of inkBlocks) {
          if (!blk.frame || !blk.ink) continue;
          const hits = hitTestInkStrokes(blk.frame, blk.ink, [wpt.x, wpt.y], radius);
          if (hits.length) {
            let set = erasedMap.get(blk.id);
            if (!set) {
              set = new Set();
              erasedMap.set(blk.id, set);
            }
            for (const sid of hits) {
              if (!set.has(sid)) {
                set.add(sid);
                touched = true;
              }
            }
          }
        }
        if (touched) setHiddenStrokes(new Map(erasedMap));
      };
      markHits(event.clientX, event.clientY);
      const onMove = (m: PointerEvent) => markHits(m.clientX, m.clientY);
      const onEnd = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
        if (erasedMap.size) {
          const ops: SemanticLocalOpInput[] = [];
          const deleteIds: string[] = [];
          for (const [blockId, removeSet] of erasedMap) {
            const blk = tree.by_id[blockId];
            if (!blk?.frame || !blk.ink) continue;
            const res = removeStrokesFromInkBlock(blk.frame, blk.ink, removeSet);
            if (!res) deleteIds.push(blockId);
            else {
              ops.push({
                op: {
                  type: "set_block_fields",
                  blockId,
                  patch: {
                    frame: res.frame as unknown as JsonRecord,
                    ink: res.ink as unknown as JsonRecord,
                  },
                },
              });
            }
          }
          if (deleteIds.length) ops.push({ op: { type: "delete_blocks", blockIds: deleteIds } });
          applyOps(ops);
        }
        setHiddenStrokes(new Map());
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
      return;
    }

    // Marquee selection in Select tool (defer capture until >= 4px drag).
    if (tool === "select") {
      if (!event.shiftKey) setSelectedIds(new Set());
      const startClientX = event.clientX;
      const startClientY = event.clientY;
      const startWorld = pt;
      let started = false;
      const priorSelection = new Set(event.shiftKey ? selectedIds : []);
      const onMove = (m: PointerEvent) => {
        if (!started && Math.hypot(m.clientX - startClientX, m.clientY - startClientY) < 4) return;
        started = true;
        const left = Math.min(startClientX, m.clientX);
        const top = Math.min(startClientY, m.clientY);
        const width = Math.abs(m.clientX - startClientX);
        const height = Math.abs(m.clientY - startClientY);
        setMarqueeRect({ left, top, width, height });

        const curWorld = screenToWorld(m.clientX, m.clientY);
        const wx1 = Math.min(startWorld.x, curWorld.x);
        const wy1 = Math.min(startWorld.y, curWorld.y);
        const wx2 = Math.max(startWorld.x, curWorld.x);
        const wy2 = Math.max(startWorld.y, curWorld.y);
        const hit = new Set(priorSelection);
        for (const [id, f] of allNodeFrames) {
          if (f.x <= wx2 && f.x + f.w >= wx1 && f.y <= wy2 && f.y + f.h >= wy1) hit.add(id);
        }
        setSelectedIds(hit);
      };
      const onEnd = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
        setMarqueeRect(null);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
    }
  }, [
    allNodeFrames,
    applyOps,
    createCanvasNodeAt,
    editingCardId,
    editingLabelId,
    inkBlocks,
    readOnly,
    screenToWorld,
    selectedIds,
    spacePressed,
    startPan,
    tool,
    tree.by_id,
  ]);

  const handlePointerDownNode = useCallback((event: ReactPointerEvent<HTMLElement>, block: Block) => {
    if (event.button === 1 || spacePressed || tool === "hand") {
      event.stopPropagation();
      startPan(event);
      return;
    }
    if (readOnly || event.button !== 0) return;
    if (tool === "eraser" || tool === "card" || tool === "shape" || tool === "group") return;
    if (editingCardId === block.id || editingLabelId === block.id) {
      event.stopPropagation();
      return;
    }
    event.stopPropagation();
    setEditingCardId(null);
    setEditingLabelId(null);

    if (tool === "connect") {
      const f = allNodeFrames.get(block.id);
      if (!f) return;
      const origin = { x: f.x + f.w / 2, y: f.y + f.h / 2 };
      setEdgeDraft({ fromPoint: origin, toPoint: origin });
      const onMove = (m: PointerEvent) => {
        const w = screenToWorld(m.clientX, m.clientY);
        setEdgeDraft({ fromPoint: origin, toPoint: w });
      };
      const onEnd = (m: PointerEvent) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
        setEdgeDraft(null);
        const w = screenToWorld(m.clientX, m.clientY);
        const target = rootNodes.slice().reverse().find((cand) => {
          if (cand.id === block.id) return false;
          const cf = allNodeFrames.get(cand.id);
          return cf && w.x >= cf.x && w.x <= cf.x + cf.w && w.y >= cf.y && w.y <= cf.y + cf.h;
        });
        if (target) {
          const edgeId = createId("block");
          const edgeBlock = createBlock(edgeId, "canvas_edge", {
            parent_id: null,
            order: Date.now(),
            edge: { from: block.id, to: target.id, arrow: "end", style: "solid" },
          });
          applyOps([{
            op: { type: "create_block", block: { ...storedBlock(edgeBlock), page: page.id } as JsonRecord, parentId: null },
          }]);
          setSelectedIds(new Set([edgeId]));
          setTool("select");
        }
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
      return;
    }

    const additive = event.shiftKey || event.metaKey || event.ctrlKey;
    let nextSelected: Set<string>;
    if (additive) {
      nextSelected = new Set(selectedIds);
      if (nextSelected.has(block.id)) nextSelected.delete(block.id);
      else nextSelected.add(block.id);
      setSelectedIds(nextSelected);
    } else if (selectedIds.has(block.id)) {
      nextSelected = new Set(selectedIds);
    } else {
      nextSelected = new Set([block.id]);
      setSelectedIds(nextSelected);
    }

    // Collect all nodes to move: selected nodes + nodes geometrically inside any selected group.
    const moveSet = new Set<string>(nextSelected);
    for (const id of nextSelected) {
      const b = tree.by_id[id];
      const f = allNodeFrames.get(id);
      if (b?.kind === "canvas_group" && f) {
        for (const inner of nodesInsideGroup(f, [...rootNodes, ...inkBlocks], id)) {
          moveSet.add(inner.id);
        }
      }
    }
    const startFrames = new Map<string, CanvasFrame>();
    for (const id of moveSet) {
      const f = allNodeFrames.get(id);
      if (f) startFrames.set(id, { ...f });
    }
    if (!startFrames.size) return;

    const startClientX = event.clientX;
    const startClientY = event.clientY;
    let dragged = false;
    let latestDx = 0;
    let latestDy = 0;

    const onMove = (m: PointerEvent) => {
      if (!dragged && Math.hypot(m.clientX - startClientX, m.clientY - startClientY) < 4) return;
      dragged = true;
      latestDx = Math.round((m.clientX - startClientX) / viewportRef.current.zoom);
      latestDy = Math.round((m.clientY - startClientY) / viewportRef.current.zoom);
      const nextMap = new Map<string, CanvasFrame>();
      for (const [id, sf] of startFrames) {
        nextMap.set(id, { ...sf, x: sf.x + latestDx, y: sf.y + latestDy });
      }
      setFrameOverrides(nextMap);
    };
    const onEnd = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
      if (dragged && (Math.abs(latestDx) >= 1 || Math.abs(latestDy) >= 1)) {
        const ops: SemanticLocalOpInput[] = [];
        for (const [id, sf] of startFrames) {
          ops.push({
            op: {
              type: "set_block_fields",
              blockId: id,
              patch: { frame: { x: sf.x + latestDx, y: sf.y + latestDy } },
            },
          });
        }
        applyOps(ops);
      }
      setFrameOverrides(new Map());
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
  }, [
    allNodeFrames,
    applyOps,
    editingCardId,
    editingLabelId,
    inkBlocks,
    page.id,
    readOnly,
    rootNodes,
    screenToWorld,
    selectedIds,
    spacePressed,
    startPan,
    tool,
    tree.by_id,
  ]);

  const handleStartResize = useCallback((
    event: ReactPointerEvent<HTMLElement>,
    block: Block,
    corner: ResizeCorner,
  ) => {
    if (readOnly || !block.frame) return;
    const startFrame = { ...block.frame };
    const startX = event.clientX;
    const startY = event.clientY;
    const minW = block.kind === "canvas_shape" ? 80 : 180;
    const minH = block.kind === "canvas_shape" ? 60 : 90;
    let latestFrame = startFrame;

    const onMove = (m: PointerEvent) => {
      const dx = (m.clientX - startX) / viewportRef.current.zoom;
      const dy = (m.clientY - startY) / viewportRef.current.zoom;
      let { x, y, w, h } = startFrame;
      if (corner.includes("e")) w = Math.max(minW, Math.round(startFrame.w + dx));
      if (corner.includes("s")) h = Math.max(minH, Math.round(startFrame.h + dy));
      if (corner.includes("w")) {
        const nw = Math.max(minW, Math.round(startFrame.w - dx));
        x = Math.round(startFrame.x + (startFrame.w - nw));
        w = nw;
      }
      if (corner.includes("n")) {
        const nh = Math.max(minH, Math.round(startFrame.h - dy));
        y = Math.round(startFrame.y + (startFrame.h - nh));
        h = nh;
      }
      latestFrame = { ...startFrame, x, y, w, h };
      setFrameOverrides(new Map([[block.id, latestFrame]]));
    };
    const onEnd = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
      if (
        latestFrame.x !== startFrame.x ||
        latestFrame.y !== startFrame.y ||
        latestFrame.w !== startFrame.w ||
        latestFrame.h !== startFrame.h
      ) {
        applyOps([{
          op: {
            type: "set_block_fields",
            blockId: block.id,
            patch: { frame: { x: latestFrame.x, y: latestFrame.y, w: latestFrame.w, h: latestFrame.h } },
          },
        }]);
      }
      setFrameOverrides(new Map());
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
  }, [applyOps, readOnly]);

  const handleStartConnect = useCallback((
    event: ReactPointerEvent<HTMLElement>,
    sourceBlock: Block,
    fromSide: Exclude<CanvasEdgeSide, "auto">,
  ) => {
    if (readOnly) return;
    const f = allNodeFrames.get(sourceBlock.id);
    if (!f) return;
    const startPt =
      fromSide === "top" ? { x: f.x + f.w / 2, y: f.y }
        : fromSide === "right" ? { x: f.x + f.w, y: f.y + f.h / 2 }
          : fromSide === "bottom" ? { x: f.x + f.w / 2, y: f.y + f.h }
            : { x: f.x, y: f.y + f.h / 2 };
    setEdgeDraft({ fromPoint: startPt, toPoint: startPt });
    const onMove = (m: PointerEvent) => {
      setEdgeDraft({ fromPoint: startPt, toPoint: screenToWorld(m.clientX, m.clientY) });
    };
    const onEnd = (m: PointerEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
      setEdgeDraft(null);
      const w = screenToWorld(m.clientX, m.clientY);
      const target = rootNodes.slice().reverse().find((cand) => {
        if (cand.id === sourceBlock.id) return false;
        const cf = allNodeFrames.get(cand.id);
        return cf && w.x >= cf.x && w.x <= cf.x + cf.w && w.y >= cf.y && w.y <= cf.y + cf.h;
      });
      if (target) {
        const edgeId = createId("block");
        const edgeBlock = createBlock(edgeId, "canvas_edge", {
          parent_id: null,
          order: Date.now(),
          edge: { from: sourceBlock.id, to: target.id, from_side: fromSide, to_side: "auto", arrow: "end", style: "solid" },
        });
        applyOps([{
          op: { type: "create_block", block: { ...storedBlock(edgeBlock), page: page.id } as JsonRecord, parentId: null },
        }]);
        setSelectedIds(new Set([edgeId]));
      } else {
        void event;
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
  }, [allNodeFrames, applyOps, page.id, readOnly, rootNodes, screenToWorld]);

  const handleCommitInkStroke = useCallback((worldPoints: Array<[number, number]>, width: number, color: string) => {
    if (readOnly) return;
    const strokeId = createId("stroke");
    const lastId = lastInkBlockIdRef.current;
    const prevBlock = lastId ? tree.by_id[lastId] : undefined;
    if (prevBlock?.kind === "canvas_ink" && prevBlock.frame && prevBlock.ink) {
      const pt = worldPoints[0];
      const f = prevBlock.frame;
      const near =
        pt[0] >= f.x - INK_GROUP_PROXIMITY &&
        pt[0] <= f.x + f.w + INK_GROUP_PROXIMITY &&
        pt[1] >= f.y - INK_GROUP_PROXIMITY &&
        pt[1] <= f.y + f.h + INK_GROUP_PROXIMITY;
      if (near) {
        const appended = appendStrokeToInkBlock(f, prevBlock.ink, worldPoints, width, color, strokeId);
        if (appended.ok) {
          applyOps([{
            op: {
              type: "set_block_fields",
              blockId: prevBlock.id,
              patch: {
                frame: appended.frame as unknown as JsonRecord,
                ink: appended.ink as unknown as JsonRecord,
              },
            },
          }]);
          return;
        }
      }
    }
    const fresh = strokeToNormalizedInk(worldPoints, width, color, strokeId);
    const blockId = createId("block");
    const inkBlock = createBlock(blockId, "canvas_ink", {
      parent_id: null,
      order: Date.now(),
      frame: { ...fresh.frame, z: defaultZForKind("canvas_ink") },
      ink: fresh.ink,
    });
    lastInkBlockIdRef.current = blockId;
    applyOps([{
      op: { type: "create_block", block: { ...storedBlock(inkBlock), page: page.id } as JsonRecord, parentId: null },
    }]);
  }, [applyOps, page.id, readOnly, tree.by_id]);

  // Wheel pan / zoom (zooms smoothly toward cursor).
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if ((event.target as Element | null)?.closest(".canvas-node.is-editing")) return;
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      if (event.ctrlKey || event.metaKey || Math.abs(event.deltaX) < 1) {
        const factor = Math.exp(-event.deltaY * 0.0022);
        setViewport((prev) => {
          const nextZoom = clampZoom(prev.zoom * factor);
          const scale = nextZoom / prev.zoom;
          const cx = event.clientX - rect.left;
          const cy = event.clientY - rect.top;
          return {
            zoom: nextZoom,
            panX: cx - (cx - prev.panX) * scale,
            panY: cy - (cy - prev.panY) * scale,
          };
        });
      } else {
        setViewport((prev) => ({
          ...prev,
          panX: prev.panX - event.deltaX,
          panY: prev.panY - event.deltaY,
        }));
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // Two-finger pinch-to-zoom and two-finger pan for touch devices.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType !== "touch") return;
      if ((event.target as Element | null)?.closest(".canvas-node.is-editing")) return;
      touchPointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (touchPointersRef.current.size === 2) {
        const rect = el.getBoundingClientRect();
        const pts = [...touchPointersRef.current.values()];
        const dist = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
        const midX = (pts[0].x + pts[1].x) / 2 - rect.left;
        const midY = (pts[0].y + pts[1].y) / 2 - rect.top;
        pinchStateRef.current = {
          dist,
          zoom: viewportRef.current.zoom,
          panX: viewportRef.current.panX,
          panY: viewportRef.current.panY,
          midX,
          midY,
        };
      }
    };
    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType !== "touch" || !touchPointersRef.current.has(event.pointerId)) return;
      touchPointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      const pinch = pinchStateRef.current;
      if (!pinch || touchPointersRef.current.size !== 2) return;
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      const pts = [...touchPointersRef.current.values()];
      const dist = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      const midX = (pts[0].x + pts[1].x) / 2 - rect.left;
      const midY = (pts[0].y + pts[1].y) / 2 - rect.top;
      const nextZoom = clampZoom(pinch.zoom * (dist / pinch.dist));
      const scale = nextZoom / pinch.zoom;
      setViewport({
        zoom: nextZoom,
        panX: midX - (pinch.midX - pinch.panX) * scale,
        panY: midY - (pinch.midY - pinch.panY) * scale,
      });
    };
    const onPointerEnd = (event: PointerEvent) => {
      if (event.pointerType !== "touch") return;
      touchPointersRef.current.delete(event.pointerId);
      if (touchPointersRef.current.size < 2) pinchStateRef.current = null;
    };
    el.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointermove", onPointerMove, { passive: false });
    window.addEventListener("pointerup", onPointerEnd);
    window.addEventListener("pointercancel", onPointerEnd);
    return () => {
      el.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerEnd);
      window.removeEventListener("pointercancel", onPointerEnd);
    };
  }, []);

  // Global keyboard shortcuts (active ONLY when neither card editor nor label editor holds focus).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code === "Space" && !editingCardId && !editingLabelId) {
        const active = document.activeElement as HTMLElement | null;
        if (!active?.isContentEditable && !["INPUT", "TEXTAREA", "SELECT"].includes(active?.tagName ?? "")) {
          setSpacePressed(true);
        }
      }
      if (editingCardId || editingLabelId) return;
      const active = document.activeElement as HTMLElement | null;
      if (active?.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(active?.tagName ?? "")) return;
      // Only handle stage shortcuts when focus is inside stage or body (avoid stealing sidebar/quickfind keys).
      const stage = stageRef.current;
      if (!stage) return;
      const inStageOrBody = !active || active === document.body || stage.contains(active);
      if (!inStageOrBody) return;

      const meta = event.metaKey || event.ctrlKey;
      const lower = event.key.toLowerCase();
      if (meta && lower === "z" && !readOnly) {
        event.preventDefault();
        if (event.shiftKey) { if (canRedo()) redo(); }
        else if (canUndo()) undo();
        return;
      }
      if (meta && lower === "d" && !readOnly && selectedIds.size) {
        event.preventDefault();
        duplicateSelected();
        return;
      }
      if (meta && lower === "a") {
        event.preventDefault();
        setSelectedIds(new Set([...rootNodes.map((b) => b.id), ...inkBlocks.map((b) => b.id)]));
        return;
      }
      if (!meta && event.key === "Escape") {
        setSelectedIds(new Set());
        if (!readOnly) setTool("select");
        return;
      }
      if (!meta && (event.key === "0")) {
        event.preventDefault();
        fitToView();
        return;
      }
      if (!meta && (event.key === "=" || event.key === "+")) {
        event.preventDefault();
        setViewport((prev) => ({ ...prev, zoom: clampZoom(prev.zoom * 1.2) }));
        return;
      }
      if (!meta && event.key === "-") {
        event.preventDefault();
        setViewport((prev) => ({ ...prev, zoom: clampZoom(prev.zoom / 1.2) }));
        return;
      }
      if (readOnly || meta) return;

      if (lower === "v") setTool("select");
      else if (lower === "h") setTool("hand");
      else if (lower === "c") setTool("card");
      else if (lower === "s") setTool("shape");
      else if (lower === "g") setTool("group");
      else if (lower === "l") setTool("connect");
      else if (lower === "p") setTool("pen");
      else if (lower === "e") setTool("eraser");
      else if (event.key === "Enter" && selectedIds.size === 1) {
        const only = tree.by_id[[...selectedIds][0]];
        if (only?.kind === "canvas_card") {
          event.preventDefault();
          enterCardEdit(only);
        } else if (only && (only.kind === "canvas_group" || only.kind === "canvas_shape" || only.kind === "canvas_edge")) {
          event.preventDefault();
          setEditingLabelId(only.id);
        }
      } else if (event.key === "Backspace" || event.key === "Delete") {
        if (selectedIds.size) {
          event.preventDefault();
          deleteSelected();
        }
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space") setSpacePressed(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [
    canRedo,
    canUndo,
    deleteSelected,
    duplicateSelected,
    editingCardId,
    editingLabelId,
    enterCardEdit,
    fitToView,
    inkBlocks,
    readOnly,
    redo,
    rootNodes,
    selectedIds,
    tree.by_id,
    undo,
  ]);

  // Visible root nodes (viewport culling when count > 40; always keep selected/editing nodes mounted).
  const visibleRootNodes = useMemo(() => {
    if (rootNodes.length <= VIEWPORT_CULL_THRESHOLD) return rootNodes;
    const rect = stageRef.current?.getBoundingClientRect();
    const w = rect?.width || 1440;
    const h = rect?.height || 900;
    const minX = -viewport.panX / viewport.zoom - VIEWPORT_CULL_MARGIN;
    const minY = -viewport.panY / viewport.zoom - VIEWPORT_CULL_MARGIN;
    const maxX = (w - viewport.panX) / viewport.zoom + VIEWPORT_CULL_MARGIN;
    const maxY = (h - viewport.panY) / viewport.zoom + VIEWPORT_CULL_MARGIN;
    return rootNodes.filter((block) => {
      if (selectedIds.has(block.id) || editingCardId === block.id || editingLabelId === block.id) return true;
      const f = allNodeFrames.get(block.id);
      if (!f) return true;
      return f.x + f.w >= minX && f.x <= maxX && f.y + f.h >= minY && f.y <= maxY;
    });
  }, [allNodeFrames, editingCardId, editingLabelId, rootNodes, selectedIds, viewport]);

  const selectedBlocksList = useMemo(
    () => [...selectedIds].map((id) => tree.by_id[id]).filter((b): b is Block => Boolean(b)),
    [selectedIds, tree.by_id],
  );

  // Anchor coordinates for Context Bar.
  const contextAnchor = useMemo(() => {
    if (readOnly || !selectedBlocksList.length || editingCardId || editingLabelId) return null;
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return null;
    const framed = selectedBlocksList.filter((b) => allNodeFrames.has(b.id));
    if (framed.length) {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      for (const b of framed) {
        const f = allNodeFrames.get(b.id)!;
        minX = Math.min(minX, f.x);
        maxX = Math.max(maxX, f.x + f.w);
        minY = Math.min(minY, f.y);
      }
      const cxWorld = (minX + maxX) / 2;
      return {
        x: rect.left + viewport.panX + cxWorld * viewport.zoom,
        y: rect.top + viewport.panY + minY * viewport.zoom - 46,
      };
    }
    // Single edge selected without own frame: place cleanly near stage top-center.
    return { x: rect.left + rect.width / 2, y: rect.top + 64 };
  }, [allNodeFrames, editingCardId, editingLabelId, readOnly, selectedBlocksList, viewport]);

  const backgroundStyle = useMemo(() => {
    const step = 24 * viewport.zoom;
    const pos = `${Math.round(viewport.panX)}px ${Math.round(viewport.panY)}px`;
    if (background === "grid") {
      return {
        backgroundImage: "linear-gradient(to right, var(--canvas-grid) 1px, transparent 1px), linear-gradient(to bottom, var(--canvas-grid) 1px, transparent 1px)",
        backgroundSize: `${step}px ${step}px`,
        backgroundPosition: pos,
      };
    }
    if (background === "dot") {
      return {
        backgroundImage: "radial-gradient(var(--canvas-dot) 1.15px, transparent 1.15px)",
        backgroundSize: `${step}px ${step}px`,
        backgroundPosition: pos,
      };
    }
    return undefined;
  }, [background, viewport.panX, viewport.panY, viewport.zoom]);

  const handleLabelChange = useCallback((blockId: string, next: InlineContent) => {
    if (readOnly) return;
    if (commitPageOps(page.id, [{ textTarget: { field: blockFieldKey(page.id, blockId), content: storedRuns(next) } }])) {
      return;
    }
    const existing = tree.by_id[blockId];
    if (existing) {
      commitWrites([{ type: "set", path: ["pages", page.id, "block_tree", "by_id", blockId], value: { ...existing, content: next } }]);
    }
  }, [commitPageOps, commitWrites, page.id, readOnly, tree.by_id]);

  return (
    <div
      ref={stageRef}
      tabIndex={0}
      role="region"
      aria-label={page.title || "无限画布"}
      data-page-id={page.id}
      className={[
        "canvas-stage",
        `canvas-stage--bg-${background}`,
        `canvas-stage--tool-${spacePressed ? "hand" : tool}`,
        panning ? "canvas-stage--panning" : "",
      ].filter(Boolean).join(" ")}
      style={backgroundStyle}
      onPointerDown={handleStagePointerDown}
      onMouseDown={(event) => {
        if (suppressStageMouseFocusRef.current) {
          event.preventDefault();
          suppressStageMouseFocusRef.current = false;
        }
      }}
      onDragOver={(event: DragEvent<HTMLDivElement>) => {
        if (!readOnly && event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event: DragEvent<HTMLDivElement>) => {
        if (readOnly) return;
        const files = [...event.dataTransfer.files];
        if (files.length) {
          event.preventDefault();
          void placeCanvasFiles(files, screenToWorld(event.clientX, event.clientY));
        }
      }}
      onPaste={(event) => {
        if (readOnly || editingCardId || editingLabelId) return;
        const files = [...event.clipboardData.files];
        if (files.length) {
          event.preventDefault();
          void placeCanvasFiles(files);
          return;
        }
        const text = event.clipboardData.getData("text/plain")?.trim();
        if (text && embedFromUrl(text)) {
          event.preventDefault();
          addEmbedNode(text);
        }
      }}
    >
      <div
        className="canvas-world"
        style={{ transform: `translate3d(${viewport.panX}px, ${viewport.panY}px, 0) scale(${viewport.zoom})` }}
      >
        <CanvasEdgeLayer
          pageId={page.id}
          edges={edgeBlocks}
          nodeFrames={allNodeFrames}
          selectedIds={selectedIds}
          editingLabelId={editingLabelId}
          readOnly={readOnly}
          draft={edgeDraft}
          onSelectEdge={(edgeId, additive) => {
            setEditingCardId(null);
            setEditingLabelId(null);
            setSelectedIds((prev) => {
              if (!additive) return new Set([edgeId]);
              const next = new Set(prev);
              if (next.has(edgeId)) next.delete(edgeId);
              else next.add(edgeId);
              return next;
            });
          }}
          onStartEditLabel={(edgeId) => {
            setSelectedIds(new Set([edgeId]));
            setEditingLabelId(edgeId);
          }}
          onChangeLabel={handleLabelChange}
          onFinishEditLabel={() => setEditingLabelId(null)}
        />

        {visibleRootNodes.map((block) => {
          const frame = allNodeFrames.get(block.id) ?? block.frame!;
          return (
            <CanvasNode
              key={block.id}
              page={page}
              block={block}
              frame={frame}
              isSelected={selectedIds.has(block.id)}
              isEditingCard={!readOnly && editingCardId === block.id}
              isEditingLabel={!readOnly && editingLabelId === block.id}
              readOnly={readOnly}
              shareToken={shareToken}
              readerContext={{
                ...readerContext,
                pageHref: (id) => {
                  void selectPage;
                  void openPeek;
                  return `#page=${encodeURIComponent(id)}`;
                },
              }}
              mediaActions={mediaActions}
              upload={uploads[block.id]}
              progress={uploadProgress[block.id]}
              onPointerDownNode={handlePointerDownNode}
              onDoubleClickNode={(b) => {
                if (readOnly) return;
                if (b.kind === "canvas_card") enterCardEdit(b);
                else if (b.kind === "canvas_group" || b.kind === "canvas_shape") setEditingLabelId(b.id);
              }}
              onStartResize={handleStartResize}
              onStartConnect={handleStartConnect}
              onExitCardEdit={() => setEditingCardId(null)}
              onChangeLabel={handleLabelChange}
              onFinishLabelEdit={() => setEditingLabelId(null)}
              onPreviewImage={(file) => setPreviewImage(file)}
            />
          );
        })}

        <CanvasInkNodes
          inkBlocks={inkBlocks}
          interactive={!readOnly && tool === "select" && !spacePressed}
          selectedIds={selectedIds}
          frameOverrides={frameOverrides}
          hiddenStrokesByBlock={hiddenStrokes}
          onSelectBlock={(id, additive) => {
            setSelectedIds((prev) => {
              if (!additive) return new Set([id]);
              const next = new Set(prev);
              if (next.has(id)) next.delete(id);
              else next.add(id);
              return next;
            });
          }}
        />
      </div>

      <CanvasLiveInkOverlay
        active={!readOnly && tool === "pen" && !editingCardId && !editingLabelId}
        panX={viewport.panX}
        panY={viewport.panY}
        zoom={viewport.zoom}
        penColor={penColor}
        penWidth={penWidth}
        screenToWorld={screenToWorld}
        onCommitStroke={handleCommitInkStroke}
      />

      {!rootNodes.length && !inkBlocks.length && !readOnly ? (
        <div className="canvas-empty-hint" aria-hidden="true">
          <span className="canvas-empty-hint__title">空白画布</span>
          <span className="canvas-empty-hint__tips">
            <kbd>C</kbd> 卡片 · <kbd>S</kbd> 形状 · <kbd>P</kbd> 手写 · 或直接拖入图片
          </span>
        </div>
      ) : null}

      {marqueeRect ? <div className="canvas-marquee" style={marqueeRect} aria-hidden="true" /> : null}

      {editingCardId ? <CanvasEditBar onDone={() => setEditingCardId(null)} /> : null}

      {contextAnchor && selectedBlocksList.length ? (
        <CanvasContextBar
          anchorScreenX={contextAnchor.x}
          anchorScreenY={contextAnchor.y}
          selectedBlocks={selectedBlocksList}
          onEditSelected={() => {
            const first = selectedBlocksList[0];
            if (!first) return;
            if (first.kind === "canvas_card") enterCardEdit(first);
            else if (first.kind === "canvas_group" || first.kind === "canvas_shape" || first.kind === "canvas_edge") {
              setEditingLabelId(first.id);
            }
          }}
          onSetColor={(color) => {
            const ops: SemanticLocalOpInput[] = selectedBlocksList.map((b) => ({
              op: { type: "set_block_fields", blockId: b.id, patch: { color } },
            }));
            applyOps(ops);
          }}
          onSetEdgeProps={(patch) => {
            const edgeBlock = selectedBlocksList[0];
            if (edgeBlock?.kind !== "canvas_edge" || !edgeBlock.edge) return;
            applyOps([{
              op: { type: "set_block_fields", blockId: edgeBlock.id, patch: { edge: { ...edgeBlock.edge, ...patch } as unknown as JsonRecord } },
            }]);
          }}
          onReorderZ={(dir) => {
            const allZ = [...allNodeFrames.values()].map((f) => f.z ?? 10);
            const targetZ = dir === "front" ? Math.max(10, ...allZ) + 1 : Math.min(-10, ...allZ) - 1;
            const ops: SemanticLocalOpInput[] = selectedBlocksList
              .filter((b) => b.frame)
              .map((b) => ({
                op: { type: "set_block_fields", blockId: b.id, patch: { frame: { z: targetZ } } },
              }));
            applyOps(ops);
          }}
          onDuplicate={duplicateSelected}
          onDelete={deleteSelected}
        />
      ) : null}

      <CanvasHud
        zoom={viewport.zoom}
        background={background}
        readOnly={readOnly}
        onZoomStep={(factor) => {
          const rect = stageRef.current?.getBoundingClientRect();
          const cx = (rect?.width ?? 1000) / 2;
          const cy = (rect?.height ?? 700) / 2;
          setViewport((prev) => {
            const nextZoom = clampZoom(prev.zoom * factor);
            const scale = nextZoom / prev.zoom;
            return {
              zoom: nextZoom,
              panX: cx - (cx - prev.panX) * scale,
              panY: cy - (cy - prev.panY) * scale,
            };
          });
        }}
        onResetZoom={() => {
          const rect = stageRef.current?.getBoundingClientRect();
          const cx = (rect?.width ?? 1000) / 2;
          const cy = (rect?.height ?? 700) / 2;
          setViewport((prev) => {
            const scale = 1 / prev.zoom;
            return {
              zoom: 1,
              panX: cx - (cx - prev.panX) * scale,
              panY: cy - (cy - prev.panY) * scale,
            };
          });
        }}
        onFitView={fitToView}
        onChangeBackground={(next) => updatePage(page.id, { canvas: { ...page.canvas, background: next } })}
      />

      {!readOnly ? (
        <CanvasDock
          tool={tool}
          shapeKind={shapeKind}
          penColor={penColor}
          penWidth={penWidth}
          onSelectTool={setTool}
          onSelectShapeKind={setShapeKind}
          onSetPenColor={setPenColor}
          onSetPenWidth={setPenWidth}
          onPickMedia={(accept) => {
            filePickerAcceptRef.current = accept;
            if (filePickerRef.current) {
              filePickerRef.current.accept = accept === "image" ? "image/*" : "";
              filePickerRef.current.click();
            }
          }}
          onOpenEmbedDialog={() => setEmbedDialogOpen(true)}
        />
      ) : null}

      <input
        ref={filePickerRef}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          const files = [...(event.currentTarget.files ?? [])];
          event.currentTarget.value = "";
          if (files.length) void placeCanvasFiles(files);
        }}
      />

      {embedDialogOpen ? (
        <form
          className="canvas-embed-dialog"
          onPointerDown={(e) => e.stopPropagation()}
          onSubmit={(e) => {
            e.preventDefault();
            addEmbedNode(embedUrlInput);
          }}
        >
          <span className="canvas-embed-dialog__title">嵌入 YouTube 视频或 X 帖文</span>
          <input
            type="url"
            className="canvas-embed-dialog__input"
            placeholder="https://www.youtube.com/watch?v=... 或 https://x.com/..."
            value={embedUrlInput}
            onChange={(e) => setEmbedUrlInput(e.currentTarget.value)}
            autoFocus
          />
          <div className="canvas-embed-dialog__actions">
            <button type="button" className="btn" onClick={() => setEmbedDialogOpen(false)}>取消</button>
            <button type="submit" className="btn btn--primary">添加到画布</button>
          </div>
        </form>
      ) : null}

      {previewImage ? (
        <ImageViewer
          file={previewImage}
          actions={mediaActions}
          onDownload={() => {
            const url = mediaActions.fileStreamUrl?.(previewImage, { download: true });
            if (url) {
              const a = document.createElement("a");
              a.href = url;
              a.download = downloadFileName(previewImage);
              a.click();
            }
          }}
          onClose={() => setPreviewImage(null)}
        />
      ) : null}

      {previewFile ? (
        <FilePreviewModal
          file={previewFile}
          streamUrl={mediaActions.fileStreamUrl?.(previewFile) ?? ""}
          downloadUrl={mediaActions.fileStreamUrl?.(previewFile, { download: true }) ?? undefined}
          readBlob={platform ? () => platform.files.read(previewFile.path, { spaceId: previewFile.space }) : undefined}
          onClose={() => setPreviewFile(null)}
        />
      ) : null}
    </div>
  );
}
