import { memo, useEffect, useRef, useState } from "react";
import { useDiagramVisibility } from "./diagram-visibility";

/* A code block whose language is PlantUML gets its diagram drawn here.

   `@plantuml/core` (the official TeaVM-compiled PlantUML engine + Viz.js
   Graphviz layout) is fetched lazily the first time a page draws a PlantUML
   block. No Java runtime or external server is required. Source text remains
   the block's truth; syntax errors render as a compact error bar while keeping
   the last valid diagram (dimmed) and the editable code intact. */

interface PlantUmlModule {
  renderToString(
    lines: readonly string[],
    onSuccess: (svg: string) => void,
    onError: (message: string) => void,
    options?: { dark?: boolean; maxSvgSize?: number },
  ): void;
}

type VizHost = { instance?: unknown };

let plantuml: PlantUmlModule | null = null;
let loading: Promise<PlantUmlModule | null> | null = null;

function resolveViz(mod: unknown): unknown {
  const rec = mod as { default?: VizHost } & VizHost;
  if (rec?.default && typeof rec.default.instance === "function") return rec.default;
  if (rec && typeof rec.instance === "function") return rec;
  return (globalThis as { Viz?: unknown }).Viz;
}

function plantumlModule(): Promise<PlantUmlModule | null> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return Promise.resolve(null);
  }
  if (plantuml) return Promise.resolve(plantuml);
  loading ??= (async () => {
    const vizMod = await import("@plantuml/core/viz-global.js");
    const viz = resolveViz(vizMod);
    if (viz && !(globalThis as { PLANTUML_VIZ?: unknown }).PLANTUML_VIZ) {
      (globalThis as { PLANTUML_VIZ?: unknown }).PLANTUML_VIZ = viz;
    }
    const mod = await import("@plantuml/core");
    plantuml = mod;
    return mod;
  })().catch(() => {
    loading = null;
    return null;
  });
  return loading;
}

const EMPTY_SVG_RE = /^<svg\b[^>]*\bviewBox="0 0 10 10"[^>]*>\s*<defs\s*\/>\s*<g>(?:<\?plantuml-src [^>]*\?>)?<\/g>\s*<\/svg>\s*$/i;
const SYNTAX_ERROR_SVG_RE = /fill="#33FF02"[^>]*>PlantUML version/i;

type ParsedOutput =
  | { kind: "svg"; svg: string }
  | { kind: "empty" }
  | { kind: "error"; message: string };

function extractErrorMessage(svg: string): string {
  if (typeof DOMParser !== "undefined") {
    try {
      const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
      const texts = [...doc.querySelectorAll("text")]
        .map((node) => node.textContent?.trim() ?? "")
        .filter((line) => line && !line.startsWith("PlantUML version"));
      const highlight = texts.find((line) => /syntax error|cannot|error/i.test(line)) ?? texts[texts.length - 1];
      if (highlight) return highlight;
    } catch {
      // Fallback to generic message below.
    }
  }
  return "PlantUML syntax error";
}

function parsePlantUmlSvg(svg: string): ParsedOutput {
  const trimmed = svg.trim();
  if (!trimmed || EMPTY_SVG_RE.test(trimmed)) return { kind: "empty" };
  if (SYNTAX_ERROR_SVG_RE.test(trimmed) || /Syntax Error\?/i.test(trimmed)) {
    return { kind: "error", message: extractErrorMessage(trimmed) };
  }
  return { kind: "svg", svg: trimmed };
}

function renderWithEngine(
  module: PlantUmlModule,
  text: string,
  dark: boolean,
): Promise<ParsedOutput> {
  return new Promise((resolve) => {
    const lines = text.split(/\r\n|\r|\n/);
    try {
      module.renderToString(
        lines,
        (svg) => resolve(parsePlantUmlSvg(svg)),
        (message) => resolve({ kind: "error", message: String(message || "PlantUML render error") }),
        { dark },
      );
    } catch (error) {
      resolve({ kind: "error", message: error instanceof Error ? error.message : String(error) });
    }
  });
}

function isDarkContainer(element: HTMLElement | null): boolean {
  if (typeof document === "undefined") return false;
  const themed = element?.closest<HTMLElement>("[data-theme]");
  const theme = themed?.getAttribute("data-theme") ?? document.documentElement.dataset.theme;
  return theme === "dark";
}

/** Render a PlantUML diagram to standalone SVG for static exports where client
 *  effects never run. Returns null on empty, unsupported, or invalid input. */
export async function renderPlantUmlSvg(text: string, dark = false): Promise<string | null> {
  if (!text.trim()) return null;
  const module = await plantumlModule();
  if (!module) return null;
  const parsed = await renderWithEngine(module, text, dark);
  return parsed.kind === "svg" ? parsed.svg : null;
}

export const PlantUmlDiagram = memo(function PlantUmlDiagram({
  text,
  eager = false,
  onRendered,
}: {
  text: string;
  eager?: boolean;
  onRendered?: () => void;
}) {
  const region = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const hasSvg = useRef(false);
  const requestSeq = useRef(0);
  const onRenderedRef = useRef(onRendered);
  onRenderedRef.current = onRendered;
  const [down, setDown] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [dark, setDark] = useState(() => isDarkContainer(null));
  const visible = useDiagramVisibility(region, eager);

  useEffect(() => {
    const syncTheme = () => setDark(isDarkContainer(region.current));
    syncTheme();
    if (typeof MutationObserver === "undefined" || typeof document === "undefined") return;
    const observer = new MutationObserver(syncTheme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible) return;
    const seq = ++requestSeq.current;
    if (!text.trim()) {
      if (host.current) host.current.innerHTML = "";
      hasSvg.current = false;
      setError(null);
      setStale(false);
      onRenderedRef.current?.();
      return;
    }

    let cancelled = false;
    const delay = hasSvg.current ? 100 : 0;
    const timer = window.setTimeout(() => {
      void plantumlModule().then(async (module) => {
        if (cancelled || seq !== requestSeq.current) return;
        if (!module) {
          setDown(true);
          onRenderedRef.current?.();
          return;
        }
        setDown(false);
        const result = await renderWithEngine(module, text, dark);
        if (cancelled || seq !== requestSeq.current) return;
        if (result.kind === "svg") {
          if (host.current) host.current.innerHTML = result.svg;
          hasSvg.current = true;
          setError(null);
          setStale(false);
        } else if (result.kind === "empty") {
          if (host.current) host.current.innerHTML = "";
          hasSvg.current = false;
          setError(null);
          setStale(false);
        } else {
          setError(result.message);
          setStale(hasSvg.current);
        }
        onRenderedRef.current?.();
      });
    }, delay);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [visible, text, dark]);

  return (
    <div ref={region} className="plantuml" role="region" tabIndex={0} aria-label="PlantUML diagram" contentEditable={false}>
      <div ref={host} className={`plantuml__host${stale ? " is-stale" : ""}`} />
      {error ? <div className="plantuml__error" role="status">{error}</div> : null}
      {down ? <p className="plantuml__hint">Diagram engine unavailable — showing source only.</p> : null}
    </div>
  );
});
