import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

/* Long documents mount the first ~2 screens immediately so switching pages
   paints without blocking, then append remaining top-level items in chunks. */
export const PROGRESSIVE_INITIAL = 60;
export const PROGRESSIVE_BATCH = 60;

export function useProgressiveRender(pageId: string, itemCount: number, disabled: boolean) {
  const [renderWindow, setRenderWindow] = useState<{ pageId: string; count: number }>(() => ({
    pageId,
    count: !disabled && itemCount > PROGRESSIVE_INITIAL ? PROGRESSIVE_INITIAL : Number.POSITIVE_INFINITY,
  }));
  const effectiveLimit = renderWindow.pageId === pageId
    ? renderWindow.count
    : (!disabled && itemCount > PROGRESSIVE_INITIAL ? PROGRESSIVE_INITIAL : Number.POSITIVE_INFINITY);
  const visibleCount = disabled ? itemCount : Math.min(itemCount, effectiveLimit);
  const hasMoreItems = visibleCount < itemCount;
  const tailSentinelRef = useRef<HTMLDivElement | null>(null);
  const progressiveRef = useRef({ pageId, hasMore: hasMoreItems });
  progressiveRef.current = { pageId, hasMore: hasMoreItems };

  const ensureAllRendered = useCallback(() => {
    if (!progressiveRef.current.hasMore) return;
    const targetPageId = progressiveRef.current.pageId;
    flushSync(() => {
      setRenderWindow({ pageId: targetPageId, count: Number.POSITIVE_INFINITY });
    });
  }, []);

  const showAll = useCallback((targetPageId: string = progressiveRef.current.pageId) => {
    setRenderWindow({ pageId: targetPageId, count: Number.POSITIVE_INFINITY });
  }, []);

  useEffect(() => {
    if (!hasMoreItems) return;
    let frame = 0;
    let timer = 0;
    frame = window.requestAnimationFrame(() => {
      timer = window.setTimeout(() => {
        setRenderWindow((current) => {
          const base = current.pageId === pageId ? current.count : PROGRESSIVE_INITIAL;
          const next = base + PROGRESSIVE_BATCH;
          return { pageId, count: next >= itemCount ? Number.POSITIVE_INFINITY : next };
        });
      }, 0);
    });
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      if (timer) window.clearTimeout(timer);
    };
  }, [hasMoreItems, itemCount, pageId, visibleCount]);

  useEffect(() => {
    if (!hasMoreItems || typeof IntersectionObserver === "undefined") return;
    const sentinel = tailSentinelRef.current;
    if (!sentinel) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        setRenderWindow((current) => {
          const base = current.pageId === pageId ? current.count : PROGRESSIVE_INITIAL;
          const next = base + PROGRESSIVE_BATCH * 2;
          return { pageId, count: next >= itemCount ? Number.POSITIVE_INFINITY : next };
        });
      },
      { rootMargin: "800px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMoreItems, itemCount, pageId, visibleCount]);

  return {
    visibleCount,
    hasMoreItems,
    tailSentinelRef,
    progressiveRef,
    ensureAllRendered,
    showAll,
  };
}
