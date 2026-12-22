import {
  ChevronLeft,
  ChevronRight,
  FileText,
  Grid2x2,
  Image as ImageIcon,
  LayoutTemplate,
  Link2,
  Play,
  Square,
  Table2,
  Type,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from "react";
import { useUi } from "../../../app/ui-context";
import { useWorkspace } from "../../../app/workspace-context";
import { usePages } from "../../../app/workspace-store";
import { createBlock, descendantsOf } from "../../../core/block-tree";
import { createId } from "../../../core/ids";
import { inlineFromText } from "../../../core/inline-content";
import { spaceOfPage } from "../../../core/page-tree";
import { newSimpleTable } from "../../../core/simple-table";
import {
  buildSlideBlocksFromSpec,
  computeRelayoutPatches,
  findSlideOfBlock,
  normalizeSlideMeta,
  orderedSlides,
  SLIDE_ORDER_STEP,
  slideTitleText,
  slideVisualElements,
} from "../../../core/slides";
import { renderSlideSvg } from "../../../core/slides-agent";
import type {
  Block,
  BlockMutation,
  CanvasFrame,
  ContentColor,
  LoadedNotePage,
  SlideLayout,
  SlideTheme,
  SlideTransition,
  StoredFile,
} from "../../../core/types";
import { LAND_EVENT, takeLanding } from "../landing";
import { ImageViewer } from "../ImageViewer";
import { isImageType, notShown, refuseFiles, showFile, stageFile } from "../file-store";
import type { MediaActions } from "../MediaBlocks";
import { SlidePresentOverlay } from "./SlidePresentOverlay";
import { SlidesFilmstrip } from "./SlidesFilmstrip";
import { SlideStage } from "./SlideStage";
import "./slides.css";

const LAYOUT_OPTIONS: ReadonlyArray<{ id: SlideLayout; label: string }> = [
  { id: "cover", label: "封面标题" },
  { id: "title-body", label: "标题 + 正文" },
  { id: "split-left", label: "左图右文" },
  { id: "split-right", label: "右图左文" },
  { id: "big-media", label: "大图 + 底部说明" },
  { id: "two-col", label: "双栏对比" },
  { id: "table", label: "数据表格" },
  { id: "blank", label: "空白画板" },
];

export interface SlidesPageProps {
  page: LoadedNotePage;
  readOnly?: boolean;
  shareToken?: string;
}

export function SlidesPage({ page: pageProp, readOnly = false, shareToken }: SlidesPageProps) {
  const { platform, applyBlockMutations, updatePage } = useWorkspace();
  const { toast } = useUi();
  const pages = usePages();
  const page = (pages[pageProp.id] as LoadedNotePage | undefined) ?? pageProp;

  const slides = useMemo(() => orderedSlides(page.block_tree), [page.block_tree]);
  const [activeSlideId, setActiveSlideId] = useState<string>(() => slides[0]?.id ?? "");
  const [selectedElId, setSelectedElId] = useState<string | null>(null);
  const [editingElId, setEditingElId] = useState<string | null>(null);
  const [flashingElId, setFlashingElId] = useState<string | null>(null);
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [gridOpen, setGridOpen] = useState(false);
  const [presentOpen, setPresentOpen] = useState(false);
  const [layoutMenu, setLayoutMenu] = useState<{ mode: "add" | "relayout"; x: number; y: number } | null>(null);
  const [previewImage, setPreviewImage] = useState<StoredFile | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const currentSlide = slides.find((s) => s.id === activeSlideId) ?? slides[0];
  const currentIdx = currentSlide ? slides.findIndex((s) => s.id === currentSlide.id) : 0;

  useEffect(() => {
    if (!currentSlide && slides[0]) setActiveSlideId(slides[0].id);
  }, [currentSlide, slides]);

  // Listen to comment / search LAND_EVENT to jump straight to the referenced slide & flash element
  useEffect(() => {
    const applyLanding = () => {
      const target = takeLanding(page.id);
      if (!target) return;
      const ownerSlide = findSlideOfBlock(page.block_tree, target.blockId);
      if (!ownerSlide) return;
      setActiveSlideId(ownerSlide.id);
      setGridOpen(false);
      if (target.blockId !== ownerSlide.id) {
        setFlashingElId(target.blockId);
        window.setTimeout(() => setFlashingElId(null), 1500);
      }
    };
    applyLanding();
    window.addEventListener(LAND_EVENT, applyLanding);
    return () => window.removeEventListener(LAND_EVENT, applyLanding);
  }, [page.block_tree, page.id]);

  const mediaActions = useMemo<MediaActions>(() => ({
    showFile: (file, which) => (platform ? showFile(platform.files, file, which) : notShown()),
    pickFile: () => {},
    downloadFile: () => {},
    retryUpload: () => {},
  }), [platform]);

  const deckTheme: SlideTheme = page.slides?.theme ?? "paper";
  const deckTransition: SlideTransition = page.slides?.transition ?? "fade";
  const showPublicNotes = Boolean(page.slides?.show_public_notes);

  const updateDeckConfig = useCallback((patch: Partial<NonNullable<LoadedNotePage["slides"]>>) => {
    if (readOnly) return;
    updatePage(page.id, {
      slides: { theme: deckTheme, ratio: "16:9", transition: deckTransition, show_public_notes: showPublicNotes, ...patch },
    });
  }, [deckTheme, deckTransition, page.id, readOnly, showPublicNotes, updatePage]);

  const handleAddSlide = useCallback((layout: SlideLayout) => {
    if (readOnly) return;
    const lastOrder = slides[slides.length - 1]?.order ?? 0;
    const { slideId, blocks } = buildSlideBlocksFromSpec({ title: `第 ${slides.length + 1} 页`, layout }, lastOrder + SLIDE_ORDER_STEP);
    applyBlockMutations(page.id, blocks.map((block) => ({ action: "put" as const, block })));
    setActiveSlideId(slideId);
    setSelectedElId(null);
    setLayoutMenu(null);
  }, [applyBlockMutations, page.id, readOnly, slides]);

  const handleRelayoutSlide = useCallback((layout: SlideLayout) => {
    if (readOnly || !currentSlide) return;
    const { framePatches, edgePatches } = computeRelayoutPatches(page.block_tree, currentSlide.id, layout);
    const muts: BlockMutation[] = [
      { action: "put", block: { ...currentSlide, slide: normalizeSlideMeta({ ...currentSlide.slide, layout }) } },
    ];
    for (const fp of framePatches) {
      const target = page.block_tree.by_id[fp.blockId];
      if (target) muts.push({ action: "put", block: { ...target, frame: fp.frame } });
    }
    for (const ep of edgePatches) {
      const target = page.block_tree.by_id[ep.blockId];
      if (target) muts.push({ action: "put", block: { ...target, edge: ep.edge } });
    }
    applyBlockMutations(page.id, muts);
    setLayoutMenu(null);
    toast("已按版式自动重排");
  }, [applyBlockMutations, currentSlide, page.block_tree, page.id, readOnly, toast]);

  const handleDuplicateSlide = useCallback((slideId: string) => {
    if (readOnly) return;
    const src = page.block_tree.by_id[slideId];
    if (!src) return;
    const idx = slides.findIndex((s) => s.id === slideId);
    const next = slides[idx + 1];
    const order = next ? (src.order + next.order) / 2 : src.order + SLIDE_ORDER_STEP;
    const subtree = [src, ...descendantsOf(page.block_tree, slideId)];
    const map = new Map<string, string>();
    for (const blk of subtree) map.set(blk.id, createId(blk.kind === "slide" ? "sld" : "blk"));
    const muts = subtree.map((blk) => {
      const cloned: Block = structuredClone(blk);
      cloned.id = map.get(blk.id)!;
      cloned.parent_id = blk.parent_id ? (map.get(blk.parent_id) ?? null) : null;
      if (blk.id === src.id) cloned.order = order;
      if (cloned.edge) {
        cloned.edge = { ...cloned.edge, from: map.get(cloned.edge.from) ?? cloned.edge.from, to: map.get(cloned.edge.to) ?? cloned.edge.to };
      }
      return { action: "put" as const, block: cloned };
    });
    applyBlockMutations(page.id, muts);
    setActiveSlideId(map.get(src.id)!);
  }, [applyBlockMutations, page.block_tree, page.id, readOnly, slides]);

  const handleDeleteSlide = useCallback((slideId: string) => {
    if (readOnly || slides.length <= 1) return;
    const doomed = [slideId, ...descendantsOf(page.block_tree, slideId).map((b) => b.id)];
    const idx = slides.findIndex((s) => s.id === slideId);
    const fallback = slides[idx > 0 ? idx - 1 : 1];
    applyBlockMutations(page.id, doomed.map((blockId) => ({ action: "delete" as const, blockId })));
    if (fallback) setActiveSlideId(fallback.id);
    setSelectedElId(null);
  }, [applyBlockMutations, page.block_tree, page.id, readOnly, slides]);

  const handleInsertElement = useCallback((kind: "card" | "table" | "shape" | "arrow") => {
    if (readOnly || !currentSlide) return;
    const visuals = slideVisualElements(page.block_tree, currentSlide.id);
    const maxZ = visuals.reduce((m, b) => Math.max(m, b.frame?.z ?? 2), 2);
    const order = (visuals.length + 1) * SLIDE_ORDER_STEP;

    if (kind === "arrow") {
      if (visuals.length < 2) {
        toast("请先在当前页放置至少两个元素再连线");
        return;
      }
      const fromEl = visuals.find((v) => v.id === selectedElId) ?? visuals[visuals.length - 1];
      const toEl = visuals.find((v) => v.id !== fromEl.id && v.kind === "file") ?? visuals.find((v) => v.id !== fromEl.id)!;
      const edgeBlk = createBlock(createId("blk"), "canvas_edge", {
        parent_id: currentSlide.id,
        order,
        edge: { from: fromEl.id, to: toEl.id, to_point: [0.5, 0.5], arrow: "end", style: "solid" },
      });
      applyBlockMutations(page.id, [{ action: "put", block: edgeBlk }]);
      toast("已添加锚定指图箭头");
      return;
    }

    const elId = createId("blk");
    if (kind === "card") {
      const card = createBlock(elId, "canvas_card", {
        parent_id: currentSlide.id,
        order,
        color: "gray_background",
        frame: { x: 460, y: 260, w: 560, h: 240, z: maxZ + 1 },
      });
      const child = createBlock(createId("blk"), "text", {
        parent_id: elId,
        order: SLIDE_ORDER_STEP,
        content: inlineFromText("双击编辑卡片内容"),
      });
      applyBlockMutations(page.id, [{ action: "put", block: card }, { action: "put", block: child }]);
    } else if (kind === "table") {
      const tbl = newSimpleTable(3, 3, (part) => createId(part === "column" ? "col" : "row"));
      tbl.header_row = true;
      const block = createBlock(elId, "table", {
        parent_id: currentSlide.id,
        order,
        frame: { x: 260, y: 240, w: 1080, h: 360, z: maxZ + 1 },
        table: tbl,
      });
      applyBlockMutations(page.id, [{ action: "put", block }]);
    } else {
      const block = createBlock(elId, "canvas_shape", {
        parent_id: currentSlide.id,
        order,
        content: inlineFromText("重点标注说明"),
        color: "yellow_background",
        shape: { kind: "rect" },
        frame: { x: 460, y: 660, w: 680, h: 104, z: maxZ + 1 },
      });
      applyBlockMutations(page.id, [{ action: "put", block }]);
    }
    setSelectedElId(elId);
  }, [applyBlockMutations, currentSlide, page.block_tree, page.id, readOnly, selectedElId, toast]);

  const handleUploadImageFiles = useCallback(async (files: FileList | File[]) => {
    if (readOnly || !platform || !currentSlide) return;
    const list = Array.from(files).filter((f) => isImageType(f.type));
    if (!list.length) return;
    const refused = refuseFiles(list);
    if (refused) { toast(refused); return; }
    const space = spaceOfPage(pages, page.id);
    const place = { pageId: page.id, owner: platform.bootstrap.user.id, space };
    for (const file of list) {
      const staged = await stageFile(platform.files, file, place);
      const block = createBlock(createId("blk"), "file", {
        parent_id: currentSlide.id,
        order: (slideVisualElements(page.block_tree, currentSlide.id).length + 1) * SLIDE_ORDER_STEP,
        content: inlineFromText(file.name.replace(/\.[^.]+$/, "")),
        file: staged.file,
        frame: { x: 180, y: 200, w: 760, h: 480, z: 6 },
      });
      applyBlockMutations(page.id, [{ action: "put", block }]);
      setSelectedElId(block.id);
      void staged.transfer();
    }
  }, [applyBlockMutations, currentSlide, page.block_tree, page.id, pages, platform, readOnly, toast]);

  const handleMoveFrame = useCallback((blockId: string, frame: CanvasFrame) => {
    if (readOnly) return;
    const existing = page.block_tree.by_id[blockId];
    if (!existing) return;
    applyBlockMutations(page.id, [{ action: "put", block: { ...existing, frame } }]);
  }, [applyBlockMutations, page.block_tree.by_id, page.id, readOnly]);

  const handleUpdateTableCell = useCallback((blockId: string, rowId: string, colId: string, text: string) => {
    if (readOnly) return;
    const existing = page.block_tree.by_id[blockId];
    if (!existing?.table?.rows[rowId]) return;
    const nextTable = structuredClone(existing.table);
    nextTable.rows[rowId].cells[colId] = inlineFromText(text);
    applyBlockMutations(page.id, [{ action: "put", block: { ...existing, table: nextTable } }]);
  }, [applyBlockMutations, page.block_tree.by_id, page.id, readOnly]);

  const handleUpdateShapeText = useCallback((blockId: string, text: string) => {
    if (readOnly) return;
    const existing = page.block_tree.by_id[blockId];
    if (!existing) return;
    applyBlockMutations(page.id, [{ action: "put", block: { ...existing, content: inlineFromText(text) } }]);
  }, [applyBlockMutations, page.block_tree.by_id, page.id, readOnly]);

  const handleCycleCardColor = useCallback((blockId: string) => {
    if (readOnly) return;
    const existing = page.block_tree.by_id[blockId];
    if (!existing) return;
    const palette: Array<ContentColor | undefined> = [undefined, "gray_background", "blue_background", "yellow_background"];
    const nextColor = palette[(palette.indexOf(existing.color) + 1) % palette.length];
    const nextBlock: Block = { ...existing };
    if (nextColor) nextBlock.color = nextColor;
    else delete nextBlock.color;
    applyBlockMutations(page.id, [{ action: "put", block: nextBlock }]);
  }, [applyBlockMutations, page.block_tree.by_id, page.id, readOnly]);

  const handleBringFront = useCallback((blockId: string) => {
    if (readOnly || !currentSlide) return;
    const existing = page.block_tree.by_id[blockId];
    if (!existing?.frame) return;
    const maxZ = slideVisualElements(page.block_tree, currentSlide.id).reduce((m, b) => Math.max(m, b.frame?.z ?? 2), 2);
    applyBlockMutations(page.id, [{ action: "put", block: { ...existing, frame: { ...existing.frame, z: maxZ + 1 } } }]);
  }, [applyBlockMutations, currentSlide, page.block_tree, page.id, readOnly]);

  const handleDuplicateEl = useCallback((blockId: string) => {
    if (readOnly) return;
    const src = page.block_tree.by_id[blockId];
    if (!src?.frame) return;
    const subtree = [src, ...descendantsOf(page.block_tree, blockId)];
    const map = new Map<string, string>();
    for (const b of subtree) map.set(b.id, createId("blk"));
    const muts = subtree.map((b) => {
      const cloned: Block = structuredClone(b);
      cloned.id = map.get(b.id)!;
      cloned.parent_id = b.id === src.id ? src.parent_id : (b.parent_id ? map.get(b.parent_id) ?? null : null);
      if (b.id === src.id && cloned.frame) {
        cloned.frame = { ...cloned.frame, x: cloned.frame.x + 36, y: cloned.frame.y + 36 };
      }
      return { action: "put" as const, block: cloned };
    });
    applyBlockMutations(page.id, muts);
    setSelectedElId(map.get(src.id)!);
  }, [applyBlockMutations, page.block_tree, page.id, readOnly]);

  const handleDeleteEl = useCallback((blockId: string) => {
    if (readOnly) return;
    const doomed = new Set<string>([blockId, ...descendantsOf(page.block_tree, blockId).map((b) => b.id)]);
    for (const blk of Object.values(page.block_tree.by_id)) {
      if (blk.kind === "canvas_edge" && blk.edge && (doomed.has(blk.edge.from) || doomed.has(blk.edge.to))) {
        doomed.add(blk.id);
      }
    }
    applyBlockMutations(page.id, Array.from(doomed).map((blockId) => ({ action: "delete" as const, blockId })));
    setSelectedElId(null);
    setEditingElId(null);
  }, [applyBlockMutations, page.block_tree, page.id, readOnly]);

  const handleNotesChange = useCallback((notes: string) => {
    if (readOnly || !currentSlide) return;
    applyBlockMutations(page.id, [{
      action: "put",
      block: { ...currentSlide, slide: normalizeSlideMeta({ ...currentSlide.slide, notes }) },
    }]);
  }, [applyBlockMutations, currentSlide, page.id, readOnly]);

  const handleDrop = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (readOnly || !e.dataTransfer.files?.length) return;
    e.preventDefault();
    void handleUploadImageFiles(e.dataTransfer.files);
  }, [handleUploadImageFiles, readOnly]);

  if (!currentSlide) return null;

  return (
    <div
      className="slides-root"
      onDragOver={(e) => { if (!readOnly && e.dataTransfer.types.includes("Files")) e.preventDefault(); }}
      onDrop={handleDrop}
      onClick={() => { if (layoutMenu) setLayoutMenu(null); }}
    >
      {!readOnly ? (
        <div className="slides-topbar">
          <div className="slides-topbar__group">
            <button type="button" className={`slides-btn ${gridOpen ? "is-active" : ""}`} onClick={() => setGridOpen((v) => !v)}>
              <Grid2x2 size={14} />
              <span>{gridOpen ? "返回单页" : "网格总览"}</span>
            </button>
            <span className="slides-sep" />
            <span style={{ fontSize: 12, color: "var(--ink-3)" }}>主题</span>
            {(["paper", "sand", "ink"] as const).map((t) => (
              <button
                key={t}
                type="button"
                className={`slides-theme-dot ${deckTheme === t ? "is-active" : ""}`}
                style={{ background: t === "paper" ? "#ffffff" : t === "sand" ? "#f4ecdc" : "#1a1a18" }}
                title={t === "paper" ? "纯白极简" : t === "sand" ? "暖纸" : "深炭黑"}
                aria-label={`切换主题 ${t}`}
                onClick={() => updateDeckConfig({ theme: t })}
              />
            ))}
            <span className="slides-sep" />
            <select
              className="slides-select"
              aria-label="翻页动画"
              value={deckTransition}
              onChange={(e) => updateDeckConfig({ transition: e.target.value as SlideTransition })}
            >
              <option value="fade">淡入淡出</option>
              <option value="slide">轻推入</option>
              <option value="zoom">柔和缩放</option>
              <option value="none">无动效</option>
            </select>
            <button
              type="button"
              className={`slides-btn ${showPublicNotes ? "is-active" : ""}`}
              onClick={() => updateDeckConfig({ show_public_notes: !showPublicNotes })}
              title="控制公开分享链接中观众是否可展开演讲者备注"
            >
              <span>公开讲稿：{showPublicNotes ? "开" : "关"}</span>
            </button>
          </div>
          <div className="slides-topbar__group">
            <button type="button" className="slides-btn slides-btn--primary" onClick={() => setPresentOpen(true)}>
              <Play size={13} />
              <span>全屏放映</span>
            </button>
          </div>
        </div>
      ) : null}

      <div className="slides-body">
        {gridOpen ? (
          <div className="slides-grid-overview">
            {slides.map((s, idx) => (
              <div
                key={s.id}
                className={`slides-grid-card ${s.id === currentSlide.id ? "is-active" : ""}`}
                role="button"
                tabIndex={0}
                onClick={() => { setActiveSlideId(s.id); setGridOpen(false); }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setActiveSlideId(s.id);
                    setGridOpen(false);
                  }
                }}
              >
                <div className="slides-thumb__box" dangerouslySetInnerHTML={{ __html: renderSlideSvg(page, idx + 1) ?? "" }} />
                <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--ink-strong)" }}>
                  {idx + 1}. {slideTitleText(s, idx)}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <>
            {!readOnly ? (
              <SlidesFilmstrip
                page={page}
                slides={slides}
                activeSlideId={currentSlide.id}
                collapsed={railCollapsed}
                readOnly={readOnly}
                onToggleCollapse={() => setRailCollapsed((v) => !v)}
                onSelectSlide={(id) => { setActiveSlideId(id); setSelectedElId(null); setEditingElId(null); }}
                onOpenAddMenu={(anchor) => setLayoutMenu({ mode: "add", ...anchor })}
                onDuplicateSlide={handleDuplicateSlide}
                onDeleteSlide={handleDeleteSlide}
              />
            ) : null}

            <SlideStage
              page={page}
              slide={currentSlide}
              slideIndex={currentIdx}
              slideCount={slides.length}
              readOnly={readOnly}
              shareToken={shareToken}
              mediaActions={mediaActions}
              selectedElId={selectedElId}
              editingElId={editingElId}
              flashingElId={flashingElId}
              railCollapsed={railCollapsed}
              onSelectEl={setSelectedElId}
              onStartEditEl={setEditingElId}
              onStopEditEl={() => setEditingElId(null)}
              onMoveFrame={handleMoveFrame}
              onUpdateTableCell={handleUpdateTableCell}
              onUpdateShapeText={handleUpdateShapeText}
              onCycleCardColor={handleCycleCardColor}
              onBringFront={handleBringFront}
              onDuplicateEl={handleDuplicateEl}
              onDeleteEl={handleDeleteEl}
              onPreviewImage={setPreviewImage}
            />

            {notesOpen ? (
              <div className="slides-notes-pop">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12, fontWeight: 600, color: "var(--ink-2)" }}>
                  <span>第 {currentIdx + 1} 页 · 演讲者备注</span>
                  <button type="button" className="slides-btn" style={{ height: 22 }} onClick={() => setNotesOpen(false)} aria-label="收起备注">
                    <X size={13} />
                  </button>
                </div>
                {readOnly ? (
                  <div style={{ fontSize: 13, lineHeight: 1.65, whiteSpace: "pre-wrap" }}>
                    {currentSlide.slide?.notes?.trim() || "本页暂无讲稿备注"}
                  </div>
                ) : (
                  <textarea
                    className="slides-notes-textarea"
                    value={currentSlide.slide?.notes ?? ""}
                    placeholder="写下这一页的讲演要点（支持轻 Markdown，放映时在演讲者视图中可见）…"
                    onChange={(e) => handleNotesChange(e.target.value)}
                  />
                )}
              </div>
            ) : null}

            {!readOnly ? (
              <div className="slides-dock">
                <button type="button" className="slides-btn" onClick={() => handleInsertElement("card")}>
                  <Type size={14} /><span>文字</span>
                </button>
                <button type="button" className="slides-btn" onClick={() => fileInputRef.current?.click()}>
                  <ImageIcon size={14} /><span>图片</span>
                </button>
                <button type="button" className="slides-btn" onClick={() => handleInsertElement("table")}>
                  <Table2 size={14} /><span>表格</span>
                </button>
                <button type="button" className="slides-btn" onClick={() => handleInsertElement("shape")}>
                  <Square size={14} /><span>标注框</span>
                </button>
                <button type="button" className="slides-btn" onClick={() => handleInsertElement("arrow")}>
                  <Link2 size={14} /><span>指图箭头</span>
                </button>
                <span className="slides-sep" />
                <button
                  type="button"
                  className="slides-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    const r = e.currentTarget.getBoundingClientRect();
                    setLayoutMenu({ mode: "relayout", x: Math.max(12, r.left - 80), y: Math.max(12, r.top - 196) });
                  }}
                >
                  <LayoutTemplate size={14} /><span>换版式</span>
                </button>
                <button type="button" className={`slides-btn ${notesOpen ? "is-active" : ""}`} onClick={() => setNotesOpen((v) => !v)}>
                  <FileText size={14} /><span>备注</span>
                </button>
              </div>
            ) : (
              <div className="slides-dock">
                <button
                  type="button"
                  className="slides-btn"
                  disabled={currentIdx <= 0}
                  onClick={() => currentIdx > 0 && setActiveSlideId(slides[currentIdx - 1].id)}
                  aria-label="上一页"
                >
                  <ChevronLeft size={15} />
                </button>
                <span style={{ fontFamily: "var(--heinote-font-code)", fontSize: 12, padding: "0 6px" }}>
                  {currentIdx + 1} / {slides.length}
                </span>
                <button
                  type="button"
                  className="slides-btn"
                  disabled={currentIdx >= slides.length - 1}
                  onClick={() => currentIdx < slides.length - 1 && setActiveSlideId(slides[currentIdx + 1].id)}
                  aria-label="下一页"
                >
                  <ChevronRight size={15} />
                </button>
                {showPublicNotes ? (
                  <>
                    <span className="slides-sep" />
                    <button type="button" className={`slides-btn ${notesOpen ? "is-active" : ""}`} onClick={() => setNotesOpen((v) => !v)}>
                      <FileText size={14} /><span>讲稿</span>
                    </button>
                  </>
                ) : null}
                <span className="slides-sep" />
                <button type="button" className="slides-btn slides-btn--primary" onClick={() => setPresentOpen(true)}>
                  <Play size={13} /><span>全屏放映</span>
                </button>
              </div>
            )}
          </>
        )}
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files?.length) void handleUploadImageFiles(e.target.files);
          e.target.value = "";
        }}
      />

      {layoutMenu ? (
        <div
          className="slides-layout-pop"
          style={{ left: layoutMenu.x, top: layoutMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          {LAYOUT_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className="slides-layout-opt"
              onClick={() => (layoutMenu.mode === "add" ? handleAddSlide(opt.id) : handleRelayoutSlide(opt.id))}
            >
              {opt.label}
            </button>
          ))}
        </div>
      ) : null}

      {presentOpen ? (
        <SlidePresentOverlay
          page={page}
          slides={slides}
          activeSlideId={currentSlide.id}
          shareToken={shareToken}
          mediaActions={mediaActions}
          allowPresenterView={!readOnly || showPublicNotes}
          onSelectSlide={setActiveSlideId}
          onExit={() => setPresentOpen(false)}
          onPreviewImage={setPreviewImage}
        />
      ) : null}

      {previewImage ? (
        <ImageViewer file={previewImage} actions={mediaActions} onClose={() => setPreviewImage(null)} />
      ) : null}
    </div>
  );
}
