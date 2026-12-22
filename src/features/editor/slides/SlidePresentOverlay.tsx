import { ChevronLeft, ChevronRight, Columns2, Crosshair, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { effectiveSlideTransition } from "../../../core/slides";
import { renderSlideSvg } from "../../../core/slides-agent";
import type { Block, LoadedNotePage, StoredFile } from "../../../core/types";
import type { MediaActions } from "../MediaBlocks";
import { SlideStage } from "./SlideStage";

export interface SlidePresentOverlayProps {
  page: LoadedNotePage;
  slides: Block[];
  activeSlideId: string;
  shareToken?: string;
  mediaActions: MediaActions;
  allowPresenterView: boolean;
  onSelectSlide(slideId: string): void;
  onExit(): void;
  onPreviewImage?(file: StoredFile): void;
}

interface LaserPoint {
  x: number;
  y: number;
  t: number;
}

export function SlidePresentOverlay({
  page,
  slides,
  activeSlideId,
  shareToken,
  mediaActions,
  allowPresenterView,
  onSelectSlide,
  onExit,
  onPreviewImage,
}: SlidePresentOverlayProps) {
  const [laserActive, setLaserActive] = useState(false);
  const [presenterSplit, setPresenterSplit] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const laserCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const trailRef = useRef<LaserPoint[]>([]);

  const activeIdx = Math.max(0, slides.findIndex((s) => s.id === activeSlideId));
  const activeSlide = slides[activeIdx] ?? slides[0];
  const nextSlide = slides[activeIdx + 1];

  const nextPreviewSvg = useMemo(
    () => (presenterSplit && nextSlide ? renderSlideSvg(page, activeIdx + 2) ?? "" : ""),
    [activeIdx, nextSlide, page, presenterSplit],
  );

  // Cross-window presenter sync via native BroadcastChannel
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(`heinote-slides-sync:${page.id}`);
    channel.postMessage({ type: "slide", slideId: activeSlideId });
    channel.onmessage = (event) => {
      const msg = event.data as { type?: string; slideId?: string } | null;
      if (msg?.type === "slide" && msg.slideId && msg.slideId !== activeSlideId) {
        if (slides.some((s) => s.id === msg.slideId)) onSelectSlide(msg.slideId);
      }
    };
    return () => channel.close();
  }, [activeSlideId, onSelectSlide, page.id, slides]);

  // Presenter timer
  useEffect(() => {
    if (!presenterSplit) return;
    const timer = window.setInterval(() => setElapsedSec((s) => s + 1), 1000);
    return () => window.clearInterval(timer);
  }, [presenterSplit]);

  // Keyboard navigation + shortcuts (L = laser, P = presenter split, Esc = exit)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onExit();
      } else if (e.key === "ArrowRight" || e.key === " " || e.key === "PageDown") {
        e.preventDefault();
        if (activeIdx < slides.length - 1) onSelectSlide(slides[activeIdx + 1].id);
      } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
        e.preventDefault();
        if (activeIdx > 0) onSelectSlide(slides[activeIdx - 1].id);
      } else if (e.key.toLowerCase() === "l") {
        setLaserActive((v) => !v);
        trailRef.current = [];
      } else if (e.key.toLowerCase() === "p" && allowPresenterView) {
        setPresenterSplit((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeIdx, allowPresenterView, onExit, onSelectSlide, slides]);

  // 60fps canvas laser trail
  useEffect(() => {
    const canvas = laserCanvasRef.current;
    if (!canvas) return;
    const resize = () => {
      canvas.width = window.innerWidth * window.devicePixelRatio;
      canvas.height = window.innerHeight * window.devicePixelRatio;
    };
    resize();
    window.addEventListener("resize", resize);
    const onMove = (e: PointerEvent) => {
      if (!laserActive) return;
      trailRef.current.push({ x: e.clientX, y: e.clientY, t: performance.now() });
    };
    window.addEventListener("pointermove", onMove);

    let raf = 0;
    const draw = () => {
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.setTransform(window.devicePixelRatio, 0, 0, window.devicePixelRatio, 0, 0);
        ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
        const now = performance.now();
        trailRef.current = trailRef.current.filter((p) => now - p.t < 420);
        const pts = trailRef.current;
        if (laserActive && pts.length > 0) {
          for (let i = 1; i < pts.length; i++) {
            const alpha = Math.max(0, 1 - (now - pts[i].t) / 420);
            ctx.beginPath();
            ctx.moveTo(pts[i - 1].x, pts[i - 1].y);
            ctx.lineTo(pts[i].x, pts[i].y);
            ctx.strokeStyle = `rgba(235, 64, 52, ${alpha * 0.72})`;
            ctx.lineWidth = 4 * alpha + 1.5;
            ctx.lineCap = "round";
            ctx.stroke();
          }
          const head = pts[pts.length - 1];
          ctx.beginPath();
          ctx.arc(head.x, head.y, 11, 0, Math.PI * 2);
          ctx.fillStyle = "rgba(235, 64, 52, 0.28)";
          ctx.fill();
          ctx.beginPath();
          ctx.arc(head.x, head.y, 5, 0, Math.PI * 2);
          ctx.fillStyle = "#ff3b30";
          ctx.fill();
        }
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", resize);
      window.removeEventListener("pointermove", onMove);
    };
  }, [laserActive]);

  if (!activeSlide) return null;
  const transition = presenterSplit ? "none" : effectiveSlideTransition(page.slides, activeSlide.slide);
  const mins = String(Math.floor(elapsedSec / 60)).padStart(2, "0");
  const secs = String(elapsedSec % 60).padStart(2, "0");

  return createPortal(
    <div className={`slides-present ${laserActive ? "is-laser" : ""}`} role="dialog" aria-label="全屏放映">
      {presenterSplit ? (
        <div className="slides-present__split">
          <div className="slides-present__main">
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5, color: "#a6a39b" }}>
              <span>正在放映 · 第 {activeIdx + 1} / {slides.length} 页</span>
              <span style={{ fontFamily: "var(--heinote-font-code)", color: "#fff", fontSize: 15 }}>{mins}:{secs}</span>
            </div>
            <SlideStage
              page={page}
              slide={activeSlide}
              slideIndex={activeIdx}
              slideCount={slides.length}
              readOnly
              presentMode
              transition="none"
              shareToken={shareToken}
              mediaActions={mediaActions}
              selectedElId={null}
              editingElId={null}
              flashingElId={null}
              railCollapsed
              onSelectEl={() => {}}
              onStartEditEl={() => {}}
              onStopEditEl={() => {}}
              onMoveFrame={() => {}}
              onUpdateTableCell={() => {}}
              onUpdateShapeText={() => {}}
              onCycleCardColor={() => {}}
              onBringFront={() => {}}
              onDuplicateEl={() => {}}
              onDeleteEl={() => {}}
              onPreviewImage={onPreviewImage}
            />
          </div>
          <div className="slides-present__side">
            <div className="slides-present__panel">
              <div style={{ fontSize: 12, color: "#a6a39b", fontWeight: 600 }}>下一页预览</div>
              {nextPreviewSvg ? (
                <div className="slides-present__next-preview" dangerouslySetInnerHTML={{ __html: nextPreviewSvg }} />
              ) : (
                <div style={{ aspectRatio: "16 / 9", borderRadius: 7, background: "#121211", display: "grid", placeItems: "center", color: "#75726b", fontSize: 13 }}>
                  已是最后一页
                </div>
              )}
            </div>
            <div className="slides-present__panel" style={{ flex: 1, minHeight: 0 }}>
              <div style={{ fontSize: 12, color: "#a6a39b", fontWeight: 600 }}>演讲者备注</div>
              <div className="slides-present__notes">{activeSlide.slide?.notes?.trim() || "（本页暂无备注）"}</div>
            </div>
          </div>
        </div>
      ) : (
        <SlideStage
          page={page}
          slide={activeSlide}
          slideIndex={activeIdx}
          slideCount={slides.length}
          readOnly
          presentMode
          transition={transition}
          shareToken={shareToken}
          mediaActions={mediaActions}
          selectedElId={null}
          editingElId={null}
          flashingElId={null}
          railCollapsed
          onSelectEl={() => {}}
          onStartEditEl={() => {}}
          onStopEditEl={() => {}}
          onMoveFrame={() => {}}
          onUpdateTableCell={() => {}}
          onUpdateShapeText={() => {}}
          onCycleCardColor={() => {}}
          onBringFront={() => {}}
          onDuplicateEl={() => {}}
          onDeleteEl={() => {}}
          onPreviewImage={onPreviewImage}
        />
      )}

      <canvas ref={laserCanvasRef} className="slides-laser-canvas" />

      <div className="slides-present__hud">
        <button
          type="button"
          className="slides-hud-btn"
          disabled={activeIdx <= 0}
          onClick={() => activeIdx > 0 && onSelectSlide(slides[activeIdx - 1].id)}
          title="上一页 (←)"
          aria-label="上一页"
        >
          <ChevronLeft size={15} />
        </button>
        <span style={{ fontFamily: "var(--heinote-font-code)", fontSize: 12, padding: "0 6px" }}>
          {activeIdx + 1} / {slides.length}
        </span>
        <button
          type="button"
          className="slides-hud-btn"
          disabled={activeIdx >= slides.length - 1}
          onClick={() => activeIdx < slides.length - 1 && onSelectSlide(slides[activeIdx + 1].id)}
          title="下一页 (→)"
          aria-label="下一页"
        >
          <ChevronRight size={15} />
        </button>
        <span style={{ width: 1, height: 16, background: "rgba(255,255,255,0.16)", margin: "0 3px" }} />
        <button
          type="button"
          className={`slides-hud-btn ${laserActive ? "is-laser" : ""}`}
          onClick={() => {
            setLaserActive((v) => !v);
            trailRef.current = [];
          }}
          title="激光笔 (L)"
        >
          <Crosshair size={14} />
          <span>激光笔{laserActive ? " · 开" : ""}</span>
        </button>
        {allowPresenterView ? (
          <button
            type="button"
            className={`slides-hud-btn ${presenterSplit ? "is-blue" : ""}`}
            onClick={() => setPresenterSplit((v) => !v)}
            title="演讲者视图 (P)"
          >
            <Columns2 size={14} />
            <span>演讲者视图</span>
          </button>
        ) : null}
        <span style={{ width: 1, height: 16, background: "rgba(255,255,255,0.16)", margin: "0 3px" }} />
        <button type="button" className="slides-hud-btn" onClick={onExit} title="退出 (Esc)">
          <X size={14} />
          <span>退出</span>
        </button>
      </div>
    </div>,
    document.body,
  );
}
