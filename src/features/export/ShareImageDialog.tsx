import { Check, Copy, Download, Package, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Modal } from "../../components/Modal";
import { copyImageBlob } from "../../core/clipboard";
import { pageName } from "../../core/block-tree";
import { inTrash } from "../../core/page-tree";
import type { NotePage } from "../../core/types";
import { useUi } from "../../app/ui-context";
import { useWorkspace } from "../../app/workspace-context";
import { usePage } from "../../app/workspace-store";
import { downloadBlob } from "./download";
import { ShareImageCard } from "./ShareImageCard";
import {
  buildShareFlowItems,
  getShareModeSpec,
  getShareThemeSpec,
  hasWideShareTable,
  packItemsIntoPages,
  SHARE_IMAGE_MODES,
  SHARE_IMAGE_THEMES,
  shareCardContentWidth,
  shareImageFilename,
  shareImageScale,
  type ShareImageMode,
  type ShareImageTheme,
  type ShareTableLayout,
} from "./share-image-layout";
import {
  buildPngZip,
  captureElementToPng,
  prepareShareAssets,
  SHARE_CARD_EXPORT_CSS,
} from "./share-image-render";
import "./share-image.css";

const COPY_FEEDBACK_MS = 2000;

export function ShareImageDialog({ page, onClose }: { page: NotePage; onClose(): void }) {
  const { document, platform } = useWorkspace();
  const { toast } = useUi();
  const livePage = usePage(page.id) ?? page;

  const [mode, setMode] = useState<ShareImageMode>("mobile-long");
  const [theme, setTheme] = useState<ShareImageTheme>("white");
  const [tableLayout, setTableLayout] = useState<ShareTableLayout>("auto");
  const [singleImage, setSingleImage] = useState(false);
  const [framed, setFramed] = useState(true);
  const [showFooter, setShowFooter] = useState(true);

  const [bodyLoaded, setBodyLoaded] = useState(false);
  const [assets, setAssets] = useState<Map<string, string>>(() => new Map());
  const [missingAssets, setMissingAssets] = useState(0);
  const [assetsReady, setAssetsReady] = useState(false);
  const [mediaTick, setMediaTick] = useState(0);

  const [autoSlices, setAutoSlices] = useState<number[][]>([[]]);
  const [renderedHeights, setRenderedHeights] = useState<number[]>([]);
  const [stageWidth, setStageWidth] = useState(600);

  const [busyMode, setBusyMode] = useState<"download" | "zip" | number | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<{ target: "main" | number; ok: boolean; text: string } | null>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const lastAnnouncementRef = useRef("");

  const stageRef = useRef<HTMLDivElement | null>(null);
  const measureRef = useRef<HTMLDivElement | null>(null);
  const cardEls = useRef(new Map<number, HTMLDivElement>());

  const modeSpec = getShareModeSpec(mode);
  const themeSpec = getShareThemeSpec(theme);

  const reachablePages = useMemo(() => {
    const map = new Map<string, NotePage>();
    const all = document?.state.pages ?? {};
    for (const candidate of Object.values(all)) {
      if (!inTrash(all, candidate.id)) map.set(candidate.id, candidate);
    }
    map.set(livePage.id, livePage);
    return map;
  }, [document?.state.pages, livePage]);

  useEffect(() => {
    let cancelled = false;
    setBodyLoaded(false);
    const load = document ? document.loadPages([page.id]) : Promise.resolve();
    void load.finally(() => {
      if (!cancelled) setBodyLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [document, page.id]);

  useEffect(() => {
    if (!bodyLoaded || !platform) return;
    let cancelled = false;
    setAssetsReady(false);
    void prepareShareAssets(livePage, platform.files).then((res) => {
      if (cancelled) return;
      setAssets(res.assets);
      setMissingAssets(res.missing);
      setAssetsReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, [bodyLoaded, livePage, platform]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const updateWidth = () => {
      const next = el.clientWidth;
      if (next > 0) setStageWidth(next);
    };
    updateWidth();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateWidth);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => () => {
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
  }, []);

  const hasWideTables = useMemo(
    () => hasWideShareTable(livePage.block_tree, mode, framed),
    [framed, livePage.block_tree, mode],
  );
  const contentWidth = shareCardContentWidth(mode, framed);
  const flowItems = useMemo(
    () => buildShareFlowItems(livePage.block_tree, {
      splitLongBlocks: mode === "xhs-cards",
      availableWidth: contentWidth,
      tableLayout,
    }),
    [contentWidth, livePage.block_tree, mode, tableLayout],
  );

  const singleLong = singleImage && modeSpec.fixedHeight === null;
  const pageItems = useMemo(
    () => singleLong ? [flowItems] : autoSlices.map((indices) => indices.map((idx) => flowItems[idx]).filter(Boolean)),
    [autoSlices, flowItems, singleLong],
  );

  const handleMediaReady = useCallback(() => {
    setMediaTick((n) => n + 1);
  }, []);

  useLayoutEffect(() => {
    if (!bodyLoaded || singleLong) return;
    let cancelled = false;
    const raf = window.requestAnimationFrame(() => {
      if (cancelled) return;
      const el = measureRef.current;
      if (!el) return;

      const canvasStyle = window.getComputedStyle(el);
      const canvasPadV = (parseFloat(canvasStyle.paddingTop) || 0) + (parseFloat(canvasStyle.paddingBottom) || 0);
      const inner = el.querySelector<HTMLElement>(".share-card__inner");
      const innerStyle = inner ? window.getComputedStyle(inner) : null;
      const innerPadV = innerStyle ? ((parseFloat(innerStyle.paddingTop) || 0) + (parseFloat(innerStyle.paddingBottom) || 0)) : 0;
      const cover = el.querySelector<HTMLElement>(".share-card__cover");
      const header = el.querySelector<HTMLElement>(".share-card__header");
      const footer = el.querySelector<HTMLElement>(".share-card__footer");

      const coverH = cover ? Math.ceil(cover.getBoundingClientRect().height) : 0;
      const headerH = header ? Math.ceil(header.getBoundingClientRect().height) + 18 : 0;
      const footerH = footer ? Math.ceil(footer.getBoundingClientRect().height) + 20 : 0;
      const totalBudget = modeSpec.maxHeight - canvasPadV - innerPadV;

      const nodes = [...el.querySelectorAll<HTMLElement>("[data-flow-index]")];
      const measured = nodes.map((node, index) => ({
        height: Math.ceil(node.getBoundingClientRect().height || node.offsetHeight || 24),
        isHeading: flowItems[index]?.isHeading ?? false,
      }));

      let slices = packItemsIntoPages(
        measured,
        showFooter ? totalBudget - coverH - headerH - footerH : totalBudget - coverH - headerH,
        showFooter ? totalBudget - footerH : totalBudget,
        10,
      );
      if (!showFooter && slices.length > 1) {
        const pageNumReserve = 42;
        slices = packItemsIntoPages(
          measured,
          totalBudget - coverH - headerH - pageNumReserve,
          totalBudget - pageNumReserve,
          10,
        );
      }

      setAutoSlices((prev) => (JSON.stringify(prev) === JSON.stringify(slices) ? prev : slices));
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(raf);
    };
  }, [assetsReady, bodyLoaded, flowItems, framed, mediaTick, modeSpec.maxHeight, showFooter, singleLong, tableLayout, theme]);

  useLayoutEffect(() => {
    if (modeSpec.fixedHeight !== null) {
      setRenderedHeights(pageItems.map(() => modeSpec.fixedHeight!));
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      const next = pageItems.map((_, index) => {
        const el = cardEls.current.get(index);
        return el ? Math.max(200, Math.ceil(el.offsetHeight)) : 400;
      });
      setRenderedHeights((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    });
    return () => window.cancelAnimationFrame(raf);
  }, [assetsReady, framed, mediaTick, modeSpec.fixedHeight, pageItems, showFooter, tableLayout, theme]);

  const setCardRef = useCallback((index: number, el: HTMLDivElement | null) => {
    if (el) cardEls.current.set(index, el);
    else cardEls.current.delete(index);
  }, []);

  const renderPageBlob = useCallback(async (pageIndex: number): Promise<Blob> => {
    let el = cardEls.current.get(pageIndex);
    if (!el) {
      await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));
      el = cardEls.current.get(pageIndex);
    }
    if (!el) throw new Error("预览卡片尚未准备好，请稍候重试");
    const height = modeSpec.fixedHeight ?? Math.max(200, Math.ceil(el.offsetHeight));
    return captureElementToPng(el, {
      width: modeSpec.width,
      height,
      scale: shareImageScale(modeSpec, height),
      backgroundColor: framed ? themeSpec.canvasBg : themeSpec.cardBg,
    });
  }, [framed, modeSpec, themeSpec.canvasBg, themeSpec.cardBg]);

  const announceCopy = useCallback((target: "main" | number, ok: boolean, label: string) => {
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
    let text = label;
    if (text === lastAnnouncementRef.current) text += "\u00A0";
    lastAnnouncementRef.current = text;
    setCopyFeedback({ target, ok, text });
    copyTimerRef.current = window.setTimeout(() => {
      setCopyFeedback(null);
      copyTimerRef.current = undefined;
    }, COPY_FEEDBACK_MS);
  }, []);

  const handleCopy = useCallback(async (pageIndex: number, target: "main" | number) => {
    try {
      await copyImageBlob(() => renderPageBlob(pageIndex));
      announceCopy(target, true, pageItems.length > 1 ? `已复制第 ${pageIndex + 1} 页图片` : "已复制图片到剪贴板");
    } catch (reason) {
      const msg = reason instanceof Error ? reason.message : "复制失败，请下载图片";
      announceCopy(target, false, msg);
    }
  }, [announceCopy, pageItems.length, renderPageBlob]);

  const handleDownloadSingle = useCallback(async (pageIndex: number) => {
    if (busyMode !== null) return;
    const title = pageName(livePage) || "无标题";
    setBusyMode(pageItems.length === 1 ? "download" : pageIndex);
    try {
      const blob = await renderPageBlob(pageIndex);
      const name = shareImageFilename(title, mode, { pageIndex, totalPages: pageItems.length });
      downloadBlob(blob, name);
      toast(`已导出 ${name}`, "success");
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "导出失败，请重试", "error");
    } finally {
      setBusyMode(null);
    }
  }, [busyMode, livePage, mode, pageItems.length, renderPageBlob, toast]);

  const handleDownloadZip = useCallback(async () => {
    if (busyMode !== null) return;
    const title = pageName(livePage) || "无标题";
    setBusyMode("zip");
    try {
      const items: Array<{ name: string; blob: Blob }> = [];
      for (let i = 0; i < pageItems.length; i += 1) {
        const blob = await renderPageBlob(i);
        items.push({
          name: shareImageFilename(title, mode, { pageIndex: i, totalPages: pageItems.length }),
          blob,
        });
      }
      const archive = await buildPngZip(items);
      const name = shareImageFilename(title, mode, { archive: true });
      downloadBlob(archive, name);
      toast(`已打包导出 ${pageItems.length} 张图片`, "success");
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "打包导出失败，请重试", "error");
    } finally {
      setBusyMode(null);
    }
  }, [busyMode, livePage, mode, pageItems.length, renderPageBlob, toast]);

  const availablePreviewWidth = Math.max(200, stageWidth - 32);
  const previewScale = Math.min(1, availablePreviewWidth / modeSpec.width);
  const totalPages = pageItems.length;
  const pageTitle = pageName(livePage) || "无标题";
  const firstHeight = modeSpec.fixedHeight ?? renderedHeights[0] ?? 400;
  const scale = shareImageScale(modeSpec, firstHeight);
  const summaryText = mode === "xhs-cards"
    ? `共 ${totalPages} 张 3:4 卡片 · ${modeSpec.width * modeSpec.scale} × ${(modeSpec.fixedHeight ?? 720) * modeSpec.scale} px`
    : totalPages > 1
      ? `内容较长，已自动拆分为 ${totalPages} 张长图 · 宽 ${modeSpec.width * modeSpec.scale} px`
      : `1 张长图 · ${Math.round(modeSpec.width * scale)} × ${Math.round(firstHeight * scale)} px`;

  const mainCopied = copyFeedback?.target === "main" && copyFeedback.ok;

  return (
    <Modal open label={`生成分享图：${pageTitle}`} className="share-image-dialog" mobilePresentation="fullscreen" onClose={onClose}>
      <style>{SHARE_CARD_EXPORT_CSS}</style>

      <header className="share-studio__head">
        <div className="share-studio__title-wrap">
          <h2 className="share-studio__title">生成分享图</h2>
          <span className="share-studio__subtitle">{pageTitle}</span>
        </div>
        <button type="button" className="share-studio__close" aria-label="关闭分享图预览" onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>

      <div className="share-studio__workspace">
        <div ref={stageRef} className="share-preview" aria-label="分享图预览区">
          {!bodyLoaded ? (
            <div className="share-preview__loading" role="status">正在加载页面内容…</div>
          ) : (
            pageItems.map((items, pageIndex) => {
              const cardCssHeight = modeSpec.fixedHeight ?? renderedHeights[pageIndex] ?? 400;
              const isCardCopied = copyFeedback?.target === pageIndex && copyFeedback.ok;
              return (
                <div key={`${mode}:${tableLayout}:${pageIndex}`} className="share-preview__slot">
                  {totalPages > 1 ? (
                    <div className="share-card-bar" style={{ maxWidth: `${Math.round(modeSpec.width * previewScale)}px` }}>
                      <span className="share-card-bar__label">第 {pageIndex + 1} / {totalPages} 页</span>
                      <span className="share-card-bar__actions">
                        <button
                          type="button"
                          className="share-card-bar__btn"
                          data-copied={isCardCopied ? "true" : undefined}
                          aria-label={`复制第 ${pageIndex + 1} 页图片`}
                          onClick={() => void handleCopy(pageIndex, pageIndex)}
                        >
                          {isCardCopied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                          {isCardCopied ? "已复制" : "复制"}
                        </button>
                        <button
                          type="button"
                          className="share-card-bar__btn"
                          disabled={busyMode !== null}
                          aria-label={`保存第 ${pageIndex + 1} 页 PNG`}
                          onClick={() => void handleDownloadSingle(pageIndex)}
                        >
                          <Download size={12} aria-hidden="true" />
                          {busyMode === pageIndex ? "保存中…" : "保存"}
                        </button>
                      </span>
                    </div>
                  ) : null}

                  <div
                    className="share-preview__frame"
                    style={{
                      width: `${Math.round(modeSpec.width * previewScale)}px`,
                      height: `${Math.round(cardCssHeight * previewScale)}px`,
                    }}
                  >
                    <div
                      className="share-preview__scaler"
                      style={{
                        width: `${modeSpec.width}px`,
                        transform: previewScale < 1 ? `scale(${previewScale})` : undefined,
                      }}
                    >
                      <ShareImageCard
                        page={livePage}
                        pages={reachablePages}
                        assets={assets}
                        items={items}
                        mode={mode}
                        theme={theme}
                        framed={framed}
                        showFooter={showFooter}
                        pageIndex={pageIndex}
                        totalPages={totalPages}
                        onMediaReady={singleLong ? handleMediaReady : undefined}
                        cardRef={(el) => setCardRef(pageIndex, el)}
                      />
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <aside className="share-studio__controls" aria-label="分享图样式设置">
          <div className="share-studio__group">
            <span className="share-studio__label">排版模式</span>
            <div className="share-studio__modes" role="radiogroup" aria-label="排版模式">
              {SHARE_IMAGE_MODES.map((spec) => {
                const selected = mode === spec.id;
                return (
                  <button
                    key={spec.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={`share-studio__mode${selected ? " is-on" : ""}`}
                    onClick={() => setMode(spec.id)}
                  >
                    <span className="share-studio__mode-text">
                      <span className="share-studio__mode-name">{spec.label}</span>
                      <span className="share-studio__mode-hint">{spec.hint}</span>
                    </span>
                    <span className="share-studio__radio-dot" aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          </div>

          <div className="share-studio__group">
            <span className="share-studio__label">外观风格</span>
            <div className="share-studio__themes" role="radiogroup" aria-label="外观风格">
              {SHARE_IMAGE_THEMES.map((spec) => {
                const selected = theme === spec.id;
                return (
                  <button
                    key={spec.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={`share-studio__theme${selected ? " is-on" : ""}`}
                    onClick={() => setTheme(spec.id)}
                  >
                    <span className="share-studio__swatch" style={{ background: spec.swatchBg }} aria-hidden="true">
                      <span className="share-studio__swatch-dot" style={{ background: spec.swatchDot }} />
                    </span>
                    <span>{spec.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {hasWideTables ? (
            <div className="share-studio__group">
              <span className="share-studio__label">宽表排版</span>
              <div className="share-studio__segments" role="radiogroup" aria-label="宽表排版">
                {(
                  [
                    { id: "auto", label: "卡片展开" },
                    { id: "table", label: "紧凑横表" },
                  ] as const
                ).map((option) => {
                  const selected = tableLayout === option.id;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`share-studio__segment${selected ? " is-on" : ""}`}
                      onClick={() => setTableLayout(option.id)}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div className="share-studio__group">
            <span className="share-studio__label">版式细节</span>
            <div className="share-studio__toggles">
              {modeSpec.fixedHeight === null ? (
                <label className="share-studio__toggle">
                  <span>单张长图</span>
                  <input type="checkbox" checked={singleImage} onChange={(event) => setSingleImage(event.target.checked)} />
                </label>
              ) : null}
              <label className="share-studio__toggle">
                <span>外框留白</span>
                <input type="checkbox" checked={framed} onChange={(event) => setFramed(event.target.checked)} />
              </label>
              <label className="share-studio__toggle">
                <span>底部署名</span>
                <input type="checkbox" checked={showFooter} onChange={(event) => setShowFooter(event.target.checked)} />
              </label>
            </div>
          </div>

          <div className="share-studio__foot">
            <p className="share-studio__summary">{summaryText}</p>
            {scale < modeSpec.scale && totalPages === 1 ? (
              <p className="share-studio__notice">内容较长，已降低分辨率以保留完整内容。</p>
            ) : null}
            {missingAssets > 0 ? (
              <p className="share-studio__notice">{missingAssets} 张附件图片未能读取，已自动跳过。</p>
            ) : null}
            <div className="share-studio__status" role="status" aria-live="polite" data-tone={copyFeedback ? (copyFeedback.ok ? "success" : "error") : undefined}>
              {copyFeedback?.text ?? ""}
            </div>
            <div className="share-studio__actions">
              <button
                type="button"
                className="btn btn--outline"
                disabled={!bodyLoaded}
                onClick={() => void handleCopy(0, "main")}
              >
                {mainCopied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
                {mainCopied ? "已复制" : totalPages > 1 ? "复制第 1 页" : "复制图片"}
              </button>
              {totalPages > 1 ? (
                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={!bodyLoaded || busyMode !== null}
                  onClick={() => void handleDownloadZip()}
                >
                  <Package size={15} aria-hidden="true" />
                  {busyMode === "zip" ? "打包中…" : `打包下载（${totalPages} 张）`}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={!bodyLoaded || busyMode !== null}
                  onClick={() => void handleDownloadSingle(0)}
                >
                  <Download size={15} aria-hidden="true" />
                  {busyMode === "download" ? "导出中…" : "下载 PNG"}
                </button>
              )}
            </div>
          </div>
        </aside>
      </div>

      {bodyLoaded && !singleLong ? (
        <div className="share-measure" aria-hidden="true">
          <ShareImageCard
            page={livePage}
            pages={reachablePages}
            assets={assets}
            items={flowItems}
            mode={mode}
            theme={theme}
            framed={framed}
            showFooter={showFooter}
            pageIndex={0}
            totalPages={1}
            measureMode
            onMediaReady={handleMediaReady}
            cardRef={(el) => { measureRef.current = el; }}
          />
        </div>
      ) : null}
    </Modal>
  );
}
