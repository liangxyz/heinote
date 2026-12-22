import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { blockFieldKey } from "../../../collaboration/ot/page";
import type { SemanticLocalOpInput } from "../../../collaboration/client";
import type { JsonRecord } from "../../../collaboration/protocol";
import { pageName } from "../../../core/block-tree";
import { createId } from "../../../core/ids";
import { inlinePlainText } from "../../../core/inline-content";
import { spaceOfPage } from "../../../core/page-tree";
import { storedRuns } from "../../../core/stored-runs";
import {
  createTypstSourceBlock,
  DEFAULT_TYPST_MAIN_FILE,
  normalizeTypstSourceName,
  typstAttachmentBlocks,
  typstAttachmentSnippet,
  typstAttachmentVirtualPath,
  typstSourceBlocks,
  typstSourceName,
  uniqueTypstPath,
} from "../../../core/typst";
import type { Block, LoadedNotePage, NotePage, StoredFile } from "../../../core/types";
import { storedBlock } from "../../../platform/records";
import { useUi } from "../../../app/ui-context";
import { useWorkspace } from "../../../app/workspace-context";
import { usePages } from "../../../app/workspace-store";
import { refuseFiles, stageFile } from "../file-store";
import { TypstAttachmentsPopover } from "./TypstAttachmentsPopover";
import { TypstEditorPane } from "./TypstEditorPane";
import { TypstPreviewPane, TypstStatusStrip, type TypstViewMode } from "./TypstPreviewPane";
import type { TypstDiagnostic } from "./typst-highlight";
import { typstRuntime, type TypstProgress } from "./typst-runtime";
import "./typst.css";

const EMPTY_TREE: LoadedNotePage["block_tree"] = { by_id: {} };
const MIN_SPLIT_PCT = 26;
const MAX_SPLIT_PCT = 72;
const DEFAULT_SPLIT_PCT = 48;
const COMPILE_DEBOUNCE_MS = 140;

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function fetchAttachmentBytes(
  file: StoredFile,
  platform: ReturnType<typeof useWorkspace>["platform"],
  shareToken?: string,
): Promise<Uint8Array | null> {
  try {
    if (shareToken) {
      const resp = await fetch(`/api/public/shares/${encodeURIComponent(shareToken)}/files?path=${encodeURIComponent(file.path)}`);
      return resp.ok ? new Uint8Array(await resp.arrayBuffer()) : null;
    }
    if (!platform) return null;
    const ref = platform.files.url(file.path, file.space ? { spaceId: file.space } : {});
    if (!ref.url) return null;
    const resp = await fetch(ref.url);
    return resp.ok ? new Uint8Array(await resp.arrayBuffer()) : null;
  } catch {
    return null;
  }
}

function useTypstCompilerState(
  sourcesMap: Record<string, string>,
  attachmentBlocks: readonly Block[],
  platform: ReturnType<typeof useWorkspace>["platform"],
  shareToken: string | undefined,
  zoom: number,
  previewScrollRef: RefObject<HTMLDivElement | null>,
) {
  const [progress, setProgress] = useState<TypstProgress>({ stage: "engine", detail: "正在准备 Typst 引擎…" });
  const [svgHtml, setSvgHtml] = useState("");
  const [pageCount, setPageCount] = useState(1);
  const [docSize, setDocSize] = useState({ width: 595, height: 842 });
  const [compileMs, setCompileMs] = useState<number | null>(null);
  const [diagnostics, setDiagnostics] = useState<TypstDiagnostic[]>([]);
  const bytesCache = useRef(new Map<string, Uint8Array>());
  const compileSeq = useRef(0);

  useEffect(() => {
    const release = typstRuntime.acquire();
    const unsub = typstRuntime.onProgress(setProgress);
    return () => {
      unsub();
      release();
    };
  }, []);

  const resolveAttachments = useCallback(async () => {
    const results: Array<{ path: string; bytes: Uint8Array }> = [];
    for (const block of attachmentBlocks) {
      if (!block.file) continue;
      const key = `${block.file.space ?? ""}:${block.file.path}`;
      let bytes = bytesCache.current.get(key) ?? null;
      if (!bytes) {
        bytes = await fetchAttachmentBytes(block.file, platform, shareToken);
        if (bytes) bytesCache.current.set(key, bytes);
      }
      if (bytes) results.push({ path: typstAttachmentVirtualPath(block), bytes });
    }
    return results;
  }, [attachmentBlocks, platform, shareToken]);

  const currentViewportRect = useCallback(() => {
    const scroller = previewScrollRef.current;
    if (!scroller || pageCount <= 2) return undefined;
    const scale = Math.max(0.4, zoom / 100);
    const topPt = Math.max(0, (scroller.scrollTop - 300) / scale);
    const heightPt = Math.max(900, (scroller.clientHeight + 600) / scale);
    return { x: 0, y: topPt, w: Math.max(700, docSize.width + 64), h: heightPt };
  }, [docSize.width, pageCount, previewScrollRef, zoom]);

  const triggerCompile = useCallback(async () => {
    const seq = ++compileSeq.current;
    const attachments = await resolveAttachments();
    if (seq !== compileSeq.current) return;
    const res = await typstRuntime.compilePreview({ sources: sourcesMap, attachments, viewport: currentViewportRect() });
    if (seq !== compileSeq.current) return;
    setDiagnostics(res.diagnostics);
    if (res.ok && res.svg !== undefined) {
      setSvgHtml(res.svg);
      setCompileMs(res.compileMs);
      if (typeof res.pageCount === "number") setPageCount(Math.max(1, res.pageCount));
      if (res.docWidth && res.docHeight) setDocSize({ width: res.docWidth, height: res.docHeight });
    }
  }, [currentViewportRect, resolveAttachments, sourcesMap]);

  useEffect(() => {
    const timer = setTimeout(() => { void triggerCompile(); }, COMPILE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [triggerCompile]);

  useEffect(() => {
    const scroller = previewScrollRef.current;
    if (!scroller || pageCount <= 2) return;
    let rafId = 0;
    const onScroll = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        const vp = currentViewportRect();
        if (!vp) return;
        void typstRuntime.renderWindow(vp).then((svg) => { if (svg) setSvgHtml(svg); }).catch(() => undefined);
      });
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [currentViewportRect, pageCount, previewScrollRef]);

  return { progress, svgHtml, pageCount, compileMs, diagnostics, setDiagnostics, bytesCache, resolveAttachments, triggerCompile };
}

function useTypstPageOps(
  page: LoadedNotePage,
  pages: Record<string, NotePage>,
  readOnly: boolean,
  sourceBlocks: readonly Block[],
  attachmentBlocks: readonly Block[],
  activeBlock: Block | null,
  activeText: string,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  bytesCache: RefObject<Map<string, Uint8Array>>,
  setActiveBlockId: (id: string) => void,
) {
  const { platform, commitPageOps, commitWrites } = useWorkspace();
  const { toast } = useUi();
  const tree = page.block_tree ?? EMPTY_TREE;

  const applyOps = useCallback((ops: readonly SemanticLocalOpInput[], record = true) => {
    if (!ops.length || readOnly) return;
    if (commitPageOps(page.id, ops, { record })) return;
    const nextById = { ...tree.by_id };
    for (const item of ops) {
      if (item.textTarget) {
        const prefix = `block:${page.id}:`;
        const targetId = item.textTarget.field.startsWith(prefix) ? item.textTarget.field.slice(prefix.length) : "";
        const cur = nextById[targetId];
        if (cur) nextById[targetId] = { ...cur, content: item.textTarget.content as Block["content"] };
      } else if (item.op?.type === "create_block") {
        const b = item.op.block as unknown as Block;
        nextById[b.id] = b;
      } else if (item.op?.type === "delete_blocks") {
        for (const id of item.op.blockIds) delete nextById[id];
      }
    }
    commitWrites([{ type: "set", path: ["pages", page.id, "block_tree", "by_id"], value: nextById }], record);
  }, [commitPageOps, commitWrites, page.id, readOnly, tree.by_id]);

  const updateActiveText = useCallback((nextText: string) => {
    if (readOnly) return;
    if (!activeBlock) {
      const id = createId("block");
      const created = createTypstSourceBlock(id, nextText);
      applyOps([{ op: { type: "create_block", block: storedBlock(created) as unknown as JsonRecord, parentId: null } }]);
      setActiveBlockId(id);
      return;
    }
    applyOps([{ textTarget: { field: blockFieldKey(page.id, activeBlock.id), content: storedRuns(nextText ? [{ text: nextText }] : []) } }]);
  }, [activeBlock, applyOps, page.id, readOnly, setActiveBlockId]);

  const insertAtCursor = useCallback((snippet: string) => {
    if (readOnly) return;
    const el = textareaRef.current;
    const start = el?.selectionStart ?? activeText.length;
    const end = el?.selectionEnd ?? start;
    updateActiveText(activeText.slice(0, start) + snippet + activeText.slice(end));
    requestAnimationFrame(() => {
      if (!textareaRef.current) return;
      textareaRef.current.focus();
      const pos = start + snippet.length;
      textareaRef.current.setSelectionRange(pos, pos);
    });
  }, [activeText, readOnly, textareaRef, updateActiveText]);

  const uploadAttachments = useCallback(async (files: File[]) => {
    if (readOnly || !platform || !files.length) return;
    const refusal = refuseFiles(files);
    if (refusal) { toast(refusal, "error"); return; }
    const existingNames = [...sourceBlocks.map((b, i) => typstSourceName(b, i)), ...attachmentBlocks.map((b) => typstAttachmentVirtualPath(b))];
    const space = spaceOfPage(pages, page.id);
    const owner = platform.bootstrap.user.id;
    let maxOrder = Object.values(tree.by_id).reduce((m, b) => Math.max(m, b.order), 1024);
    for (const file of files) {
      try {
        const staged = await stageFile(platform.files, file, { pageId: page.id, owner, space });
        const stored = await staged.transfer();
        const vpath = uniqueTypstPath(file.name || stored.name, existingNames);
        existingNames.push(vpath);
        bytesCache.current.set(`${stored.space ?? ""}:${stored.path}`, new Uint8Array(await file.arrayBuffer()));
        maxOrder += 1024;
        const block: Block = { id: createId("block"), kind: "file", parent_id: null, order: maxOrder, name: vpath, file: stored, content: [] };
        applyOps([{ op: { type: "create_block", block: storedBlock(block) as unknown as JsonRecord, parentId: null } }]);
        insertAtCursor(typstAttachmentSnippet(vpath, file.type));
        toast(`已上传并插入 ${vpath}`, "success");
      } catch (error) {
        toast(error instanceof Error ? error.message : `上传 ${file.name} 失败`, "error");
      }
    }
  }, [applyOps, attachmentBlocks, bytesCache, insertAtCursor, page.id, pages, platform, readOnly, sourceBlocks, toast, tree.by_id]);

  const createSource = useCallback((rawName: string) => {
    if (readOnly) return;
    const uniqueName = uniqueTypstPath(normalizeTypstSourceName(rawName), sourceBlocks.map((b, i) => typstSourceName(b, i)));
    const maxOrder = Object.values(tree.by_id).reduce((m, b) => Math.max(m, b.order), 1024);
    const blockId = createId("block");
    const block = createTypstSourceBlock(blockId, `// ${uniqueName}\n`, uniqueName, maxOrder + 1024);
    applyOps([{ op: { type: "create_block", block: storedBlock(block) as unknown as JsonRecord, parentId: null } }]);
    setActiveBlockId(blockId);
    toast(`已新建模块 ${uniqueName}`, "success");
  }, [applyOps, readOnly, setActiveBlockId, sourceBlocks, toast, tree.by_id]);

  const deleteBlock = useCallback((blockId: string) => {
    if (!readOnly) applyOps([{ op: { type: "delete_blocks", blockIds: [blockId] } }]);
  }, [applyOps, readOnly]);

  return { updateActiveText, insertAtCursor, uploadAttachments, createSource, deleteBlock };
}

export function TypstPage({ page: pageProp, readOnly = false, shareToken }: { page: LoadedNotePage; readOnly?: boolean; shareToken?: string }) {
  const { platform, saveNow } = useWorkspace();
  const { toast } = useUi();
  const pages = usePages();
  const page = (pages[pageProp.id] as LoadedNotePage | undefined) ?? pageProp;
  const tree = page.block_tree ?? EMPTY_TREE;

  const sourceBlocks = useMemo(() => typstSourceBlocks(tree), [tree]);
  const attachmentBlocks = useMemo(() => typstAttachmentBlocks(tree), [tree]);
  const [activeBlockId, setActiveBlockId] = useState<string>(() => sourceBlocks[0]?.id ?? "");
  const [viewMode, setViewMode] = useState<TypstViewMode>(() => (readOnly ? "preview" : "split"));
  const [splitPct, setSplitPct] = useState(DEFAULT_SPLIT_PCT);
  const [zoom, setZoom] = useState(100);
  const [cursorPos, setCursorPos] = useState({ line: 1, col: 1 });
  const [flashLine, setFlashLine] = useState(0);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [attOpen, setAttOpen] = useState(false);
  const [attRect, setAttRect] = useState<DOMRect | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const editorScrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const previewScrollRef = useRef<HTMLDivElement>(null);
  const attBtnRef = useRef<HTMLButtonElement>(null);
  const draggingSplit = useRef(false);

  useEffect(() => {
    if (sourceBlocks.length && !sourceBlocks.some((b) => b.id === activeBlockId)) {
      setActiveBlockId(sourceBlocks[0].id);
    }
  }, [activeBlockId, sourceBlocks]);

  useEffect(() => {
    const onMove = (event: MouseEvent) => {
      if (!draggingSplit.current || !stageRef.current) return;
      const rect = stageRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      setSplitPct(Math.max(MIN_SPLIT_PCT, Math.min(MAX_SPLIT_PCT, Math.round(((event.clientX - rect.left) / rect.width) * 100))));
    };
    const onUp = () => { draggingSplit.current = false; document.body.style.cursor = ""; };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => { window.removeEventListener("mousemove", onMove); window.removeEventListener("mouseup", onUp); };
  }, []);

  const activeBlock = useMemo(() => sourceBlocks.find((b) => b.id === activeBlockId) ?? sourceBlocks[0] ?? null, [activeBlockId, sourceBlocks]);
  const activeText = useMemo(() => (activeBlock ? inlinePlainText(activeBlock.content) : ""), [activeBlock]);
  const activeFileName = useMemo(() => {
    if (!activeBlock) return DEFAULT_TYPST_MAIN_FILE;
    return typstSourceName(activeBlock, Math.max(0, sourceBlocks.findIndex((b) => b.id === activeBlock.id)));
  }, [activeBlock, sourceBlocks]);

  const sourcesMap = useMemo(() => {
    const out: Record<string, string> = {};
    sourceBlocks.forEach((b, i) => { out[typstSourceName(b, i)] = inlinePlainText(b.content); });
    if (!Object.keys(out).length) out[DEFAULT_TYPST_MAIN_FILE] = "";
    return out;
  }, [sourceBlocks]);

  const compiler = useTypstCompilerState(sourcesMap, attachmentBlocks, platform, shareToken, zoom, previewScrollRef);
  const ops = useTypstPageOps(page, pages, readOnly, sourceBlocks, attachmentBlocks, activeBlock, activeText, textareaRef, compiler.bytesCache, setActiveBlockId);

  const jumpToDiagnostic = (diag: TypstDiagnostic) => {
    const target = sourceBlocks.find((b, i) => typstSourceName(b, i) === diag.file);
    if (target) setActiveBlockId(target.id);
    if (viewMode === "preview") setViewMode("split");
    setFlashLine(diag.line);
    requestAnimationFrame(() => {
      if (editorScrollRef.current) editorScrollRef.current.scrollTop = Math.max(0, (diag.line - 4) * 22);
      textareaRef.current?.focus();
    });
    setTimeout(() => setFlashLine(0), 1400);
  };

  const handleExportPdf = async () => {
    if (exportingPdf) return;
    setExportingPdf(true);
    try {
      const res = await typstRuntime.compilePdf({ sources: sourcesMap, attachments: await compiler.resolveAttachments() });
      if (!res.ok || !res.pdfBytes) {
        compiler.setDiagnostics(res.diagnostics);
        toast(res.diagnostics[0]?.message || "导出 PDF 失败，请先修复源码错误。", "error");
        return;
      }
      const copy = new Uint8Array(res.pdfBytes.byteLength);
      copy.set(res.pdfBytes);
      const safeTitle = (pageName(page) || "typst-document").replace(/[\\/:*?"<>|]+/g, "-").trim() || "typst-document";
      downloadBlob(new Blob([copy], { type: "application/pdf" }), `${safeTitle}.pdf`);
      toast(`已导出 ${safeTitle}.pdf（${Math.max(1, Math.round(res.pdfBytes.byteLength / 1024))} KB · ${res.pdfMs}ms）`, "success");
    } finally {
      setExportingPdf(false);
    }
  };

  const handleExportSource = () => {
    const safeTitle = (pageName(page) || "main").replace(/[\\/:*?"<>|]+/g, "-").trim() || "main";
    downloadBlob(new Blob([sourcesMap[DEFAULT_TYPST_MAIN_FILE] ?? activeText], { type: "text/plain;charset=utf-8" }), `${safeTitle}.typ`);
    toast(`已导出 ${safeTitle}.typ`, "success");
  };

  const primaryError = compiler.diagnostics.find((d) => d.severity === "error") ?? null;

  return (
    <div className="typst-page" data-testid="typst-page">
      <div className="typst-stage" ref={stageRef}>
        {viewMode !== "preview" ? (
          <TypstEditorPane
            width={viewMode === "code" ? "100%" : `${splitPct}%`}
            sourceBlocks={sourceBlocks}
            activeBlock={activeBlock}
            activeFileName={activeFileName}
            activeText={activeText}
            readOnly={readOnly}
            flashLine={flashLine}
            primaryError={primaryError}
            editorScrollRef={editorScrollRef}
            textareaRef={textareaRef}
            onSelectSource={setActiveBlockId}
            onOpenAttachments={() => { if (attBtnRef.current) setAttRect(attBtnRef.current.getBoundingClientRect()); setAttOpen(true); }}
            onChangeText={ops.updateActiveText}
            onCursorChange={(line, col) => setCursorPos({ line, col })}
            onInsertAtCursor={ops.insertAtCursor}
            onUploadFiles={(files) => void ops.uploadAttachments(files)}
            onSaveNow={() => void saveNow()}
            onJumpDiagnostic={jumpToDiagnostic}
          />
        ) : null}

        {viewMode === "split" ? (
          <div
            className="typst-splitter"
            role="separator"
            aria-orientation="vertical"
            title="拖动调节宽度，双击复位"
            onMouseDown={(event) => { draggingSplit.current = true; document.body.style.cursor = "col-resize"; event.preventDefault(); }}
            onDoubleClick={() => setSplitPct(DEFAULT_SPLIT_PCT)}
          />
        ) : null}

        {viewMode !== "code" ? (
          <TypstPreviewPane
            previewScrollRef={previewScrollRef}
            primaryError={primaryError}
            svgHtml={compiler.svgHtml}
            isLoadingEngine={compiler.progress.stage !== "ready" && !compiler.svgHtml}
            progress={compiler.progress}
            zoom={zoom}
            onRetry={() => void compiler.triggerCompile()}
          />
        ) : null}
      </div>

      <TypstStatusStrip
        attBtnRef={attBtnRef}
        attOpen={attOpen}
        primaryError={primaryError}
        diagnosticsCount={compiler.diagnostics.length}
        progress={compiler.progress}
        svgHtml={compiler.svgHtml}
        compileMs={compiler.compileMs}
        totalAttachments={attachmentBlocks.length}
        viewMode={viewMode}
        cursorPos={cursorPos}
        pageCount={compiler.pageCount}
        zoom={zoom}
        exportingPdf={exportingPdf}
        onStatusClick={() => (primaryError ? jumpToDiagnostic(primaryError) : void compiler.triggerCompile())}
        onToggleAttachments={() => { if (attBtnRef.current) setAttRect(attBtnRef.current.getBoundingClientRect()); setAttOpen((p) => !p); }}
        onChangeViewMode={setViewMode}
        onZoomOut={() => setZoom((z) => Math.max(60, z - 10))}
        onZoomIn={() => setZoom((z) => Math.min(180, z + 10))}
        onExportSource={handleExportSource}
        onExportPdf={() => void handleExportPdf()}
      />

      <TypstAttachmentsPopover
        open={attOpen}
        anchorRect={attRect}
        sourceBlocks={sourceBlocks}
        attachmentBlocks={attachmentBlocks}
        readOnly={readOnly}
        onClose={() => setAttOpen(false)}
        onSelectSource={(id) => { setActiveBlockId(id); if (viewMode === "preview") setViewMode("split"); }}
        onCreateSource={ops.createSource}
        onDeleteSource={ops.deleteBlock}
        onUploadFiles={(files) => void ops.uploadAttachments(files)}
        onInsertSnippet={ops.insertAtCursor}
        onDeleteAttachment={ops.deleteBlock}
      />
    </div>
  );
}
