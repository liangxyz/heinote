import { Maximize2, Minimize2, X } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useMountTransition } from "../hooks/useMountTransition";
import {
  computeDragFrame,
  computeReleaseVelocity,
  decideDragOutcome,
  SHEET_DRAG_THRESHOLD_PX,
  SHEET_EXPAND_GAP_MIN_PX,
  type DragFrame,
  type DragSample,
} from "./bottom-sheet-drag";
import { useLayer, type LayerPhase } from "./layer-stack";
import "./BottomSheet.css";

export type BottomSheetSize = "auto" | "tall" | "staged" | "peek";

const SHEET_EXIT_MS = 200;
const INTERACTIVE_DRAG_IGNORE = 'button, a, input, textarea, select, [role="button"], [contenteditable="true"], [data-sheet-no-drag]';

const FALLBACK_REST_FRACTION: Record<BottomSheetSize, number> = {
  auto: 0.55,
  peek: 0.45,
  staged: 0.68,
  tall: 0.78,
};

function viewportHeight(): number {
  return window.visualViewport?.height ?? window.innerHeight;
}

function computeMaxHeight(): number {
  const vh = viewportHeight();
  return Math.min(Math.round(vh * 0.92), Math.max(240, Math.round(vh - 24)));
}

function prefersReducedMotion(): boolean {
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
}

function firstFocusable(root: HTMLElement): HTMLElement | null {
  return [...root.querySelectorAll<HTMLElement>(
    'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])',
  )].find((element) => element.tabIndex >= 0 && element.getClientRects().length > 0 && !element.closest("[inert]")) ?? null;
}

export interface BottomSheetHeaderControls {
  expanded: boolean;
  toggleExpanded(): void;
}

interface ActiveDrag {
  pointerId: number;
  startY: number;
  startHeight: number;
  restHeight: number;
  maxHeight: number;
  startedExpanded: boolean;
  canExpand: boolean;
  startedOnHandle: boolean;
  moved: boolean;
  samples: DragSample[];
  lastFrame: DragFrame;
  cleanupListeners: () => void;
}

/** Unified bottom sheet container for mobile (<560px) drawers, menus, dialogs,
 *  history preview and row details. Self-contained with zero context coupling
 *  so public and auth routes can mount it too. */
export function BottomSheet({
  open,
  label,
  title,
  header,
  headerActions,
  size = "auto",
  className = "",
  scrimLabel,
  escapePhase = "capture",
  initialFocus = "auto",
  restoreFocusTo,
  onClose,
  children,
}: {
  open: boolean;
  label: string;
  title?: ReactNode;
  /** Replaces the default title row when a surface supplies its own bar (e.g. SidePeek). */
  header?: ReactNode | ((controls: BottomSheetHeaderControls) => ReactNode);
  headerActions?: ReactNode;
  size?: BottomSheetSize;
  className?: string;
  scrimLabel?: string;
  escapePhase?: LayerPhase;
  initialFocus?: "auto" | "panel" | "none";
  restoreFocusTo?: () => HTMLElement | null;
  onClose(): void;
  children: ReactNode;
}) {
  const { mounted, shown } = useMountTransition(open, SHEET_EXIT_MS);
  const [expanded, setExpanded] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const scrimRef = useRef<HTMLButtonElement | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const restHeightRef = useRef<number | null>(null);
  const dragRef = useRef<ActiveDrag | null>(null);
  const cleanupTimerRef = useRef<number | null>(null);
  const cleanupTransitionRef = useRef<(() => void) | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const restoreFocusRef = useRef(restoreFocusTo);
  restoreFocusRef.current = restoreFocusTo;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useLayer(open, onClose, { phase: escapePhase });

  const cancelPendingCleanup = () => {
    if (cleanupTimerRef.current !== null) {
      window.clearTimeout(cleanupTimerRef.current);
      cleanupTimerRef.current = null;
    }
    if (cleanupTransitionRef.current) {
      cleanupTransitionRef.current();
      cleanupTransitionRef.current = null;
    }
  };

  const clearInlineStyles = () => {
    wrapRef.current?.classList.remove("is-dragging");
    const sheet = sheetRef.current;
    if (sheet) {
      sheet.style.height = "";
      sheet.style.maxHeight = "";
      sheet.style.transform = "";
    }
    if (scrimRef.current) {
      scrimRef.current.style.opacity = "";
    }
  };

  const measureRestHeight = (sheet: HTMLElement): number => {
    if (!expanded) return sheet.getBoundingClientRect().height;
    const prevScrollTop = bodyRef.current?.scrollTop ?? 0;
    const prevTransition = sheet.style.transition;
    const prevHeight = sheet.style.height;
    const prevMaxHeight = sheet.style.maxHeight;
    const hadExpanded = sheet.classList.contains("bottom-sheet--expanded");
    const hadMid = sheet.classList.contains("bottom-sheet--mid");

    sheet.style.transition = "none";
    if (hadExpanded) sheet.classList.remove("bottom-sheet--expanded");
    if (size === "staged" && !hadMid) sheet.classList.add("bottom-sheet--mid");
    sheet.style.height = "";
    sheet.style.maxHeight = "";

    const natural = sheet.getBoundingClientRect().height;

    if (hadExpanded) sheet.classList.add("bottom-sheet--expanded");
    if (size === "staged" && !hadMid) sheet.classList.remove("bottom-sheet--mid");
    sheet.style.height = prevHeight;
    sheet.style.maxHeight = prevMaxHeight;
    void sheet.offsetHeight;
    sheet.style.transition = prevTransition;
    if (bodyRef.current) bodyRef.current.scrollTop = prevScrollTop;

    return natural > 0 ? natural : (restHeightRef.current ?? Math.round(viewportHeight() * FALLBACK_REST_FRACTION[size]));
  };

  const animateSnap = (nextExpanded: boolean, targetHeight: number, fromHeight: number) => {
    const sheet = sheetRef.current;
    const wrap = wrapRef.current;
    cancelPendingCleanup();
    wrap?.classList.remove("is-dragging");
    if (!sheet || prefersReducedMotion()) {
      clearInlineStyles();
      setExpanded(nextExpanded);
      return;
    }

    const heightChanged = Math.abs(targetHeight - fromHeight) >= 1;
    if (heightChanged) {
      sheet.style.height = `${fromHeight}px`;
      sheet.style.maxHeight = `${Math.max(fromHeight, targetHeight, computeMaxHeight())}px`;
    } else {
      sheet.style.height = "";
      sheet.style.maxHeight = "";
    }
    void sheet.offsetHeight;
    if (heightChanged) {
      sheet.style.height = `${targetHeight}px`;
    }
    sheet.style.transform = "";
    if (scrimRef.current) scrimRef.current.style.opacity = "";
    setExpanded(nextExpanded);

    if (!heightChanged) return;

    const finishCleanup = () => {
      cancelPendingCleanup();
      if (!sheetRef.current) return;
      sheetRef.current.style.height = "";
      sheetRef.current.style.maxHeight = "";
      sheetRef.current.style.transform = "";
      if (scrimRef.current) scrimRef.current.style.opacity = "";
    };

    const onTransitionEnd = (event: TransitionEvent) => {
      if (event.target === sheet && event.propertyName === "height") {
        finishCleanup();
      }
    };
    sheet.addEventListener("transitionend", onTransitionEnd);
    cleanupTransitionRef.current = () => sheet.removeEventListener("transitionend", onTransitionEnd);
    cleanupTimerRef.current = window.setTimeout(finishCleanup, SHEET_EXIT_MS + 80);
  };

  const toggleExpandedSmooth = () => {
    const sheet = sheetRef.current;
    if (!sheet || !open) return;
    const startHeight = sheet.getBoundingClientRect().height;
    if (!expanded) {
      restHeightRef.current = startHeight;
      const maxHeight = computeMaxHeight();
      animateSnap(true, Math.max(startHeight, maxHeight), startHeight);
    } else {
      const restHeight = measureRestHeight(sheet);
      animateSnap(false, restHeight, startHeight);
    }
  };

  const startDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!open || dragRef.current) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest(INTERACTIVE_DRAG_IGNORE)) return;

    const sheet = sheetRef.current;
    const wrap = wrapRef.current;
    if (!sheet || !wrap) return;

    cancelPendingCleanup();
    const startHeight = sheet.getBoundingClientRect().height;
    const maxHeight = computeMaxHeight();
    const restHeight = measureRestHeight(sheet);
    if (!expanded) restHeightRef.current = restHeight;
    const canExpand = size === "staged" || maxHeight - restHeight >= SHEET_EXPAND_GAP_MIN_PX;
    const startedOnHandle = Boolean(event.target instanceof Element && event.target.closest(".bottom-sheet__handle"));
    const zone = event.currentTarget;
    const pointerId = event.pointerId;

    try {
      zone.setPointerCapture(pointerId);
    } catch {
      // Synthetic or headless touch drivers may reject capture; window listeners still finish the gesture.
    }

    const cleanupListeners = () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      try {
        if (zone.hasPointerCapture?.(pointerId)) zone.releasePointerCapture(pointerId);
      } catch {
        // Ignore if capture was already released or element detached.
      }
    };

    const drag: ActiveDrag = {
      pointerId,
      startY: event.clientY,
      startHeight,
      restHeight,
      maxHeight,
      startedExpanded: expanded,
      canExpand,
      startedOnHandle,
      moved: false,
      samples: [{ y: event.clientY, t: event.timeStamp }],
      lastFrame: { height: startHeight, translateY: 0, scrimOpacity: 1 },
      cleanupListeners,
    };
    dragRef.current = drag;

    const onPointerMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId || dragRef.current !== drag) return;
      const dy = moveEvent.clientY - drag.startY;
      if (!drag.moved) {
        if (Math.abs(dy) < SHEET_DRAG_THRESHOLD_PX) return;
        drag.moved = true;
        wrap.classList.add("is-dragging");
      }

      drag.samples = [
        ...drag.samples.filter((sample) => moveEvent.timeStamp - sample.t <= 120),
        { y: moveEvent.clientY, t: moveEvent.timeStamp },
      ];
      const frame = computeDragFrame({
        startHeight: drag.startHeight,
        restHeight: drag.restHeight,
        maxHeight: drag.maxHeight,
        dy,
      });
      drag.lastFrame = frame;

      sheet.style.height = `${frame.height}px`;
      sheet.style.maxHeight = `${Math.max(frame.height, drag.maxHeight)}px`;
      sheet.style.transform = frame.translateY > 0 ? `translateY(${frame.translateY}px)` : "";
      if (scrimRef.current) {
        scrimRef.current.style.opacity = frame.scrimOpacity < 1 ? String(frame.scrimOpacity) : "";
      }
    };

    const finishDrag = (endEvent: PointerEvent, cancelled: boolean) => {
      if (endEvent.pointerId !== pointerId || dragRef.current !== drag) return;
      drag.cleanupListeners();
      dragRef.current = null;

      if (!drag.moved) {
        if (!cancelled && drag.startedOnHandle && drag.canExpand) {
          toggleExpandedSmooth();
        }
        return;
      }

      if (cancelled) {
        if (drag.startedExpanded) {
          animateSnap(true, drag.maxHeight, drag.lastFrame.height);
        } else {
          animateSnap(false, drag.restHeight, drag.lastFrame.height);
        }
        return;
      }

      const dy = endEvent.clientY - drag.startY;
      const velocityY = computeReleaseVelocity(drag.samples, endEvent.timeStamp);
      const outcome = decideDragOutcome({
        startedExpanded: drag.startedExpanded,
        canExpand: drag.canExpand,
        restHeight: drag.restHeight,
        maxHeight: drag.maxHeight,
        dy,
        frame: drag.lastFrame,
        velocityY,
        reducedMotion: prefersReducedMotion(),
      });

      if (outcome === "dismiss") {
        wrap.classList.remove("is-dragging");
        void sheet.offsetHeight;
        sheet.style.transform = `translateY(${Math.ceil(sheet.offsetHeight + 24)}px)`;
        if (scrimRef.current) scrimRef.current.style.opacity = "0";
        onCloseRef.current();
      } else if (outcome === "expand") {
        animateSnap(true, drag.maxHeight, drag.lastFrame.height);
      } else if (drag.lastFrame.translateY > 0 && !drag.startedExpanded) {
        wrap.classList.remove("is-dragging");
        void sheet.offsetHeight;
        sheet.style.height = "";
        sheet.style.maxHeight = "";
        sheet.style.transform = "";
        if (scrimRef.current) scrimRef.current.style.opacity = "";
        setExpanded(false);
      } else {
        animateSnap(false, drag.restHeight, drag.lastFrame.height);
      }
    };

    const onPointerUp = (upEvent: PointerEvent) => finishDrag(upEvent, false);
    const onPointerCancel = (cancelEvent: PointerEvent) => finishDrag(cancelEvent, true);

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
  };

  useEffect(() => {
    if (open) {
      cancelPendingCleanup();
      clearInlineStyles();
      return;
    }
    dragRef.current?.cleanupListeners();
    dragRef.current = null;
    setExpanded(false);
    restHeightRef.current = null;
  }, [open]);

  useEffect(() => () => {
    dragRef.current?.cleanupListeners();
    dragRef.current = null;
    cancelPendingCleanup();
  }, []);

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const wrap = wrapRef.current;
    return () => {
      const fallback = previousFocusRef.current;
      requestAnimationFrame(() => {
        const active = document.activeElement;
        const focusWasInside = Boolean(wrap && active && wrap.contains(active));
        const focusDropped = !active || active === document.body || active === document.documentElement;
        if (!focusWasInside && !focusDropped) return;
        const target = restoreFocusRef.current?.() ?? fallback;
        if (target && target.isConnected && !target.closest("[inert]")) {
          target.focus({ preventScroll: true });
        }
      });
    };
  }, [open]);

  useEffect(() => {
    if (!open || !mounted) return;
    const frame = requestAnimationFrame(() => {
      const sheet = sheetRef.current;
      if (!sheet || initialFocus === "none") return;
      if (sheet.contains(document.activeElement)) return;
      if (initialFocus === "panel") {
        sheet.focus({ preventScroll: true });
        return;
      }
      (firstFocusable(sheet) ?? sheet).focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [initialFocus, mounted, open]);

  if (!mounted) return null;

  const stageClass = expanded ? "bottom-sheet--expanded" : size === "staged" ? "bottom-sheet--mid" : "";
  const isShown = open && shown;

  return createPortal(
    <div ref={wrapRef} className={`bottom-sheet-wrap bottom-sheet-wrap--${size} ${isShown ? "is-shown" : ""}`}>
      <button
        ref={scrimRef}
        type="button"
        tabIndex={-1}
        className="bottom-sheet__scrim"
        aria-label={scrimLabel ?? `关闭 ${label} 浮层`}
        onClick={onClose}
      />
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal={size === "peek" ? undefined : true}
        aria-label={label}
        tabIndex={-1}
        className={`bottom-sheet bottom-sheet--${size} ${stageClass} ${isShown ? "is-shown" : ""} ${className}`.trim()}
      >
        <div className="bottom-sheet__drag-zone" onPointerDown={startDrag}>
          <div className="bottom-sheet__handle" aria-hidden="true">
            <span className="bottom-sheet__pill" />
          </div>
          {header !== undefined ? (typeof header === "function" ? header({ expanded, toggleExpanded: toggleExpandedSmooth }) : header) : (title || headerActions || size === "staged") ? (
            <header className="bottom-sheet__head">
              <span className="bottom-sheet__title">{title}</span>
              <div className="bottom-sheet__head-actions">
                {headerActions}
                {size === "staged" ? (
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={expanded ? "恢复半屏" : "展开全屏"}
                    onClick={toggleExpandedSmooth}
                  >
                    {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
                  </button>
                ) : null}
                <button type="button" className="icon-btn" aria-label={`关闭 ${label}`} onClick={onClose}>
                  <X size={17} />
                </button>
              </div>
            </header>
          ) : null}
        </div>
        <div ref={bodyRef} className="bottom-sheet__body scroller">
          {children}
        </div>
      </div>
    </div>,
    document.body,
  );
}
