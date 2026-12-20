import { useCallback, useEffect, useLayoutEffect, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { pageAncestry } from "../../core/page-tree";
import type { NotePage, SidebarView } from "../../core/types";
import { SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH, SIDEBAR_RAIL_WIDTH } from "../../core/workspace-state";
import type { ImportJobDto } from "../account/useImports";
import { TREE_STEP, type TreeMetrics } from "./TreeRow";

export function useSidebarResize(
  asideRef: RefObject<HTMLElement | null>,
  setResizing: (val: boolean) => void,
  commitWidth: (width: number) => void,
) {
  return useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const aside = asideRef.current;
    const shell = aside?.closest<HTMLElement>(".app-shell");
    if (!aside || !shell) return;
    const startX = event.clientX;
    const startWidth = aside.getBoundingClientRect().width;
    const ceiling = Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, window.innerWidth - SIDEBAR_RAIL_WIDTH - 280));
    let width = startWidth;
    setResizing(true);
    shell.classList.add("is-resizing");
    const onMove = (move: PointerEvent) => {
      width = Math.min(ceiling, Math.max(SIDEBAR_MIN_WIDTH, startWidth + move.clientX - startX));
      shell.style.setProperty("--sidebar-w", `${width}px`);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      shell.classList.remove("is-resizing");
      setResizing(false);
      commitWidth(Math.round(width));
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }, [asideRef, commitWidth, setResizing]);
}

export function useMobileTabStripEffects(params: {
  mobile: boolean;
  drawerOpen: boolean;
  view: SidebarView;
  visibleCount: number;
  viewsRef: RefObject<HTMLDivElement | null>;
}) {
  const { mobile, drawerOpen, view, visibleCount, viewsRef } = params;
  useEffect(() => {
    if (!mobile || !drawerOpen) return;
    const strip = viewsRef.current;
    if (!strip || strip.scrollWidth <= strip.clientWidth) return;
    strip.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest", inline: "nearest", container: "nearest" } as ScrollIntoViewOptions);
  }, [mobile, drawerOpen, view, visibleCount, viewsRef]);

  useEffect(() => {
    if (!mobile || !drawerOpen) return;
    const strip = viewsRef.current;
    if (!strip || (typeof CSS !== "undefined" && CSS.supports("animation-timeline", "scroll()"))) return;
    const [first, last] = [strip.firstElementChild, strip.lastElementChild];
    if (!first || !last || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const { target, intersectionRatio } of entries) {
          if (target === first) strip.classList.toggle("more-start", intersectionRatio < 1);
          if (target === last) strip.classList.toggle("more-end", intersectionRatio < 1);
        }
      },
      { root: strip, threshold: 1, rootMargin: "1px" },
    );
    observer.observe(first);
    observer.observe(last);
    return () => {
      observer.disconnect();
      strip.classList.remove("more-start", "more-end");
    };
  }, [mobile, drawerOpen, visibleCount, viewsRef]);
}

export function useSidebarAutoExpand(params: {
  pages: Readonly<Record<string, NotePage>>;
  selectedPageId: string | null;
  importsByParent: ReadonlyMap<string, ImportJobDto[]>;
  updateExpanded(updater: (cur: ReadonlySet<string>) => ReadonlySet<string>): void;
}) {
  const { pages, selectedPageId, importsByParent, updateExpanded } = params;
  const revealedImportsRef = useRef(new Set<string>());

  useEffect(() => {
    const toReveal: string[] = [];
    for (const [parentId, list] of importsByParent) {
      if (!list.some((job) => !revealedImportsRef.current.has(job.id))) continue;
      for (const job of list) revealedImportsRef.current.add(job.id);
      for (const ancestor of pageAncestry(pages, parentId)) toReveal.push(ancestor.id);
    }
    if (!toReveal.length) return;
    updateExpanded((current) => (toReveal.every((id) => current.has(id)) ? current : new Set([...current, ...toReveal])));
  }, [importsByParent, pages, updateExpanded]);

  useEffect(() => {
    if (!selectedPageId) return;
    const above = pageAncestry(pages, selectedPageId).slice(0, -1).map((page) => page.id);
    if (!above.length) return;
    updateExpanded((current) => (above.every((id) => current.has(id)) ? current : new Set([...current, ...above])));
  }, [pages, selectedPageId, updateExpanded]);
}

export function useSidebarScrollSync(params: {
  scrollRef: RefObject<HTMLDivElement | null>;
  activeSpaceId: string;
  view: SidebarView;
  railed: boolean;
  selectedPageId: string | null;
  treeMetrics: TreeMetrics;
  rowHeight: number;
  viewportHeight: number;
  setViewportHeight(h: number): void;
  setScrollBucket(updater: number | ((cur: number) => number)): void;
}) {
  const { scrollRef, activeSpaceId, view, railed, selectedPageId, treeMetrics, rowHeight, viewportHeight, setViewportHeight, setScrollBucket } = params;
  const prevScopeViewRef = useRef(`${activeSpaceId}:${view}`);
  const lastScrolledRef = useRef("");

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [railed, scrollRef, setViewportHeight, view]);

  useLayoutEffect(() => {
    const scopeKey = `${activeSpaceId}:${view}`;
    if (prevScopeViewRef.current !== scopeKey) {
      prevScopeViewRef.current = scopeKey;
      setScrollBucket(0);
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
    }
    if (!selectedPageId) return;
    const key = `${activeSpaceId}:${view}:${selectedPageId}`;
    if (lastScrolledRef.current === key) return;
    if (view === "files") {
      const idx = treeMetrics.rowIndex.get(selectedPageId);
      if (idx === undefined) return;
      lastScrolledRef.current = key;
      const el = scrollRef.current;
      if (!el) return;
      const h = el.clientHeight || viewportHeight;
      const rowTop = idx * rowHeight;
      if (rowTop < el.scrollTop || rowTop + rowHeight > el.scrollTop + h) {
        const target = Math.max(0, Math.round(rowTop - h / 2 + rowHeight / 2));
        el.scrollTop = target;
        const nextBucket = Math.floor(target / (rowHeight * TREE_STEP)) * TREE_STEP;
        setScrollBucket((current) => (current === nextBucket ? current : nextBucket));
      }
      return;
    }
    lastScrolledRef.current = key;
    scrollRef.current?.querySelector(`[data-page-id="${CSS.escape(selectedPageId)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [activeSpaceId, rowHeight, scrollRef, selectedPageId, setScrollBucket, treeMetrics, view, viewportHeight]);
}
