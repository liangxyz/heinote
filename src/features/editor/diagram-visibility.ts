import { useEffect, useState, type RefObject } from "react";

/** Observes whether an off-screen diagram container has approached the viewport
 *  (or become visible inside a content-visibility chunk) so heavy diagram
 *  engines are only loaded and laid out once needed. */
export function useDiagramVisibility(region: RefObject<HTMLElement | null>, eager: boolean): boolean {
  const [visible, setVisible] = useState(() => eager || typeof IntersectionObserver === "undefined");

  useEffect(() => {
    if (visible) return;
    const target = region.current;
    if (!target || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const reveal = () => setVisible(true);
    const scrollRoot = target.closest<HTMLElement>(".page-surface, .public-reader");
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          reveal();
          observer.disconnect();
        }
      },
      { root: scrollRoot, rootMargin: "400px 0px" },
    );
    observer.observe(target);
    const chunk = target.closest<HTMLElement>(".blocks__chunk");
    const onVisibilityState = (event: Event) => {
      if (!(event as Event & { skipped?: boolean }).skipped) reveal();
    };
    chunk?.addEventListener("contentvisibilityautostatechange", onVisibilityState);
    return () => {
      observer.disconnect();
      chunk?.removeEventListener("contentvisibilityautostatechange", onVisibilityState);
    };
  }, [region, visible]);

  return visible;
}
