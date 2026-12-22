import { Copy, PanelLeft, Plus, Trash2 } from "lucide-react";
import { useMemo, type MouseEvent } from "react";
import { lintSlideGeometry, renderSlideSvg } from "../../../core/slides-agent";
import type { Block, LoadedNotePage } from "../../../core/types";

export interface SlidesFilmstripProps {
  page: LoadedNotePage;
  slides: Block[];
  activeSlideId: string;
  collapsed: boolean;
  readOnly: boolean;
  onToggleCollapse(): void;
  onSelectSlide(slideId: string): void;
  onOpenAddMenu(anchor: { x: number; y: number }): void;
  onDuplicateSlide(slideId: string): void;
  onDeleteSlide(slideId: string): void;
}

export function SlidesFilmstrip({
  page,
  slides,
  activeSlideId,
  collapsed,
  readOnly,
  onToggleCollapse,
  onSelectSlide,
  onOpenAddMenu,
  onDuplicateSlide,
  onDeleteSlide,
}: SlidesFilmstripProps) {
  const activeIdx = Math.max(0, slides.findIndex((s) => s.id === activeSlideId));

  const thumbs = useMemo(
    () => slides.map((slide, idx) => ({
      slide,
      svg: renderSlideSvg(page, idx + 1) ?? "",
      warnings: lintSlideGeometry(page.block_tree, slide.id).length,
    })),
    [page, slides],
  );

  if (collapsed) {
    return (
      <div className="slides-rail is-collapsed">
        <button
          type="button"
          className="slides-rail__pill"
          onClick={onToggleCollapse}
          aria-label="展开幻灯片胶片条"
        >
          <PanelLeft size={15} />
          <span>{activeIdx + 1} / {slides.length}</span>
        </button>
      </div>
    );
  }

  return (
    <aside className="slides-rail" aria-label="幻灯片列表">
      <div className="slides-rail__card">
        <div className="slides-rail__head">
          <span>幻灯片 ({slides.length})</span>
          <button
            type="button"
            className="slides-btn"
            style={{ height: 22, padding: "0 4px" }}
            onClick={onToggleCollapse}
            title="收起缩略图轨道"
            aria-label="收起缩略图轨道"
          >
            <PanelLeft size={14} />
          </button>
        </div>
        {thumbs.map(({ slide, svg, warnings }, idx) => {
          const active = slide.id === activeSlideId;
          return (
            <div
              key={slide.id}
              className={`slides-thumb ${active ? "is-active" : ""}`}
              role="button"
              tabIndex={0}
              onClick={() => onSelectSlide(slide.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelectSlide(slide.id);
                }
              }}
            >
              <span className="slides-thumb__num">{idx + 1}</span>
              <div className="slides-thumb__box">
                <div dangerouslySetInnerHTML={{ __html: svg }} />
                {!readOnly && warnings > 0 ? (
                  <span className="slides-thumb__warn" title={`排版告警 ${warnings} 处`}>!{warnings}</span>
                ) : null}
                {!readOnly ? (
                  <div className="slides-thumb__actions">
                    <button
                      type="button"
                      className="slides-thumb__mini-btn"
                      title="复制此页"
                      aria-label="复制此页"
                      onClick={(e: MouseEvent) => {
                        e.stopPropagation();
                        onDuplicateSlide(slide.id);
                      }}
                    >
                      <Copy size={11} />
                    </button>
                    {slides.length > 1 ? (
                      <button
                        type="button"
                        className="slides-thumb__mini-btn"
                        title="删除此页"
                        aria-label="删除此页"
                        onClick={(e: MouseEvent) => {
                          e.stopPropagation();
                          onDeleteSlide(slide.id);
                        }}
                      >
                        <Trash2 size={11} />
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
          );
        })}
        {!readOnly ? (
          <button
            type="button"
            className="slides-add-btn"
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              onOpenAddMenu({ x: rect.left, y: Math.min(window.innerHeight - 190, rect.bottom + 6) });
            }}
          >
            <Plus size={14} />
            <span>新建一页</span>
          </button>
        ) : null}
      </div>
    </aside>
  );
}
