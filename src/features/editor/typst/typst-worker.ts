/* Dedicated Web Worker running `typst-ts-web-compiler` + `typst-ts-renderer`.
   All WASM modules, fonts, and `@preview/*` packages are fetched on demand from
   same-origin `/api/typst/*` (backed by DATA_DIR disk cache) and persisted in
   browser Cache Storage so subsequent opens require zero network traffic. */

const CACHE_NAME = "heinote-typst-v1";
const ENTRY_PATH = "/__heinote_entry__.typ";

interface WasmCompiler {
  add_source(path: string, content: string): boolean;
  map_shadow(path: string, content: Uint8Array): boolean;
  unmap_shadow(path: string): boolean;
  reset_shadow(): void;
  compile(mainFilePath: string, inputs: null, fmt: string, diagnosticsFormat: number): unknown;
  create_incr_server(): WasmIncrServer;
  incr_compile(mainFilePath: string, inputs: null, state: WasmIncrServer, diagnosticsFormat: number): unknown;
}

interface WasmIncrServer {
  free(): void;
  reset(): void;
}

interface WasmRenderSession {
  free(): void;
  render_in_window(x0: number, y0: number, x1: number, y1: number): string;
  readonly doc_width: number;
  readonly doc_height: number;
  readonly pages_info: {
    readonly page_count: number;
    page(index: number): { readonly width_pt: number; readonly height_pt: number; free(): void };
  };
}

interface WasmRenderer {
  create_session(): WasmRenderSession;
  manipulate_data(session: WasmRenderSession, action: string, data: Uint8Array): void;
  svg_data(session: WasmRenderSession): string;
}

interface FontCatalogResponse {
  version: string;
  fonts: Array<{ id: string; role: string; family: string; url: string }>;
  defaults: { cjkFamily: string; mathFamily: string; monoFamily: string };
}

interface CompilePayload {
  sources: Record<string, string>;
  attachments: Array<{ path: string; bytes: Uint8Array }>;
  viewport?: { x: number; y: number; w: number; h: number };
}

let compiler: WasmCompiler | null = null;
let renderer: WasmRenderer | null = null;
let incrServer: WasmIncrServer | null = null;
let incrSession: WasmRenderSession | null = null;
let incrInitialized = false;
let fontDefaults = {
  cjkFamily: "Hiragino Sans GB",
  mathFamily: "STIX Two Math",
  monoFamily: "Courier New",
};
const packageCache = new Map<string, string>();
const shadowFiles = new Map<string, Uint8Array>();

async function cachedFetchBytes(url: string): Promise<Uint8Array> {
  const fullUrl = new URL(url, self.location.origin).href;
  if (typeof caches !== "undefined") {
    try {
      const cache = await caches.open(CACHE_NAME);
      const hit = await cache.match(fullUrl);
      if (hit && hit.ok) {
        return new Uint8Array(await hit.arrayBuffer());
      }
      const resp = await fetch(fullUrl);
      if (!resp.ok) throw new Error(`加载资源失败 (${resp.status}): ${url}`);
      const copy = resp.clone();
      void cache.put(fullUrl, copy).catch(() => undefined);
      return new Uint8Array(await resp.arrayBuffer());
    } catch {
      // Fallback when Cache Storage is restricted (e.g. private browsing).
    }
  }
  const resp = await fetch(fullUrl);
  if (!resp.ok) throw new Error(`加载资源失败 (${resp.status}): ${url}`);
  return new Uint8Array(await resp.arrayBuffer());
}

async function importRuntimeModule(url: string): Promise<Record<string, unknown>> {
  const fullUrl = new URL(url, self.location.origin).href;
  return (await import(/* @vite-ignore */ fullUrl)) as Record<string, unknown>;
}

function notifyProgress(stage: string, detail?: string): void {
  self.postMessage({ type: "progress", stage, detail });
}

function buildEntryWrapper(): string {
  const cjk = fontDefaults.cjkFamily.replace(/"/g, '\\"');
  const math = fontDefaults.mathFamily.replace(/"/g, '\\"');
  const mono = fontDefaults.monoFamily.replace(/"/g, '\\"');
  return [
    `#set text(font: ("${cjk}", "${mono}", "${math}"), lang: "zh")`,
    `#show raw: set text(font: ("${mono}", "${cjk}"))`,
    `#show math.equation: set text(font: ("${math}", "${cjk}"))`,
    `#include "/main.typ"`,
  ].join("\n");
}

function resolveTypstPackage(
  spec: { namespace: string; name: string; version: string },
  context: { untar(data: Uint8Array, cb: (path: string, data: Uint8Array, mtime: number) => void): void },
): string | undefined {
  if (spec.namespace !== "preview") return undefined;
  const key = `${spec.namespace}/${spec.name}:${spec.version}`;
  const existing = packageCache.get(key);
  if (existing) return existing;

  const archive = `${spec.name}-${spec.version}.tar.gz`;
  const url = `${self.location.origin}/api/typst/packages/preview/${encodeURIComponent(archive)}`;
  notifyProgress("package", `@preview/${spec.name}:${spec.version}`);

  const xhr = new XMLHttpRequest();
  xhr.open("GET", url, false);
  xhr.responseType = "arraybuffer";
  try {
    xhr.send(null);
  } catch {
    return undefined;
  }
  if (xhr.status !== 200 || !(xhr.response instanceof ArrayBuffer)) {
    return undefined;
  }

  const root = `/__packages__/preview/${spec.name}/${spec.version}`;
  const bytes = new Uint8Array(xhr.response);
  context.untar(bytes, (entryPath: string, entryData: Uint8Array) => {
    const clean = entryPath.replace(/^\.?\//, "");
    if (!clean) return;
    shadowFiles.set(`${root}/${clean}`, new Uint8Array(entryData));
  });
  packageCache.set(key, root);
  return root;
}

async function handleInit(): Promise<{ initMs: number; defaults: typeof fontDefaults; fontCount: number }> {
  if (compiler && renderer) {
    return { initMs: 0, defaults: fontDefaults, fontCount: 0 };
  }
  const t0 = performance.now();

  notifyProgress("engine", "正在加载 Typst 排版引擎…");
  const [compilerMod, rendererMod, compilerWasm, rendererWasm, fontCatalogResp] = await Promise.all([
    importRuntimeModule("/api/typst/assets/typst_ts_web_compiler.mjs"),
    importRuntimeModule("/api/typst/assets/typst_ts_renderer.mjs"),
    cachedFetchBytes("/api/typst/assets/typst_ts_web_compiler_bg.wasm"),
    cachedFetchBytes("/api/typst/assets/typst_ts_renderer_bg.wasm"),
    fetch(`${self.location.origin}/api/typst/fonts`),
  ]);

  const initCompiler = compilerMod.default as (input: { module_or_path: Uint8Array }) => Promise<unknown>;
  const initRenderer = rendererMod.default as (input: { module_or_path: Uint8Array }) => Promise<unknown>;
  await Promise.all([
    initCompiler({ module_or_path: compilerWasm }),
    initRenderer({ module_or_path: rendererWasm }),
  ]);

  const catalog = fontCatalogResp.ok
    ? ((await fontCatalogResp.json()) as FontCatalogResponse)
    : { version: "0.7.0", fonts: [], defaults: fontDefaults };
  if (catalog.defaults) fontDefaults = catalog.defaults;

  notifyProgress("fonts", "正在加载排版字体…");
  const fontBuffers = await Promise.all(
    catalog.fonts.map((entry) => cachedFetchBytes(entry.url).catch(() => null)),
  );
  const validFonts = fontBuffers.filter((buf): buf is Uint8Array => Boolean(buf && buf.byteLength > 0));

  const CompilerBuilderCtor = compilerMod.TypstCompilerBuilder as new () => {
    set_access_model(
      context: unknown,
      mtime: (path: string) => number,
      isFile: (path: string) => boolean,
      realPath: (path: string) => string,
      readAll: (path: string) => Uint8Array | undefined,
    ): Promise<void>;
    set_package_registry(
      context: unknown,
      resolver: (spec: { namespace: string; name: string; version: string }, ctx: { untar(data: Uint8Array, cb: (p: string, d: Uint8Array, m: number) => void): void }) => string | undefined,
    ): Promise<void>;
    add_raw_font(data: Uint8Array): Promise<void>;
    build(): Promise<WasmCompiler>;
  };

  const builder = new CompilerBuilderCtor();
  await builder.set_access_model(
    {},
    () => 0,
    (path: string) => shadowFiles.has(path),
    (path: string) => path,
    (path: string) => shadowFiles.get(path),
  );
  await builder.set_package_registry({}, resolveTypstPackage);
  for (const fontData of validFonts) {
    await builder.add_raw_font(fontData);
  }

  compiler = await builder.build();
  const RendererCtor = rendererMod.TypstRenderer as new () => WasmRenderer;
  renderer = new RendererCtor();
  incrServer = compiler.create_incr_server();
  incrSession = renderer.create_session();
  incrInitialized = false;

  return { initMs: Math.round(performance.now() - t0), defaults: fontDefaults, fontCount: validFonts.length };
}

function syncWorkspaceFiles(sources: Record<string, string>, attachments: Array<{ path: string; bytes: Uint8Array }>): void {
  if (!compiler) throw new Error("Typst 引擎尚未初始化");
  compiler.add_source(ENTRY_PATH, buildEntryWrapper());
  for (const [rawName, content] of Object.entries(sources)) {
    const clean = rawName.startsWith("/") ? rawName : `/${rawName}`;
    compiler.add_source(clean, content);
  }
  for (const att of attachments) {
    const clean = att.path.startsWith("/") ? att.path : `/${att.path}`;
    shadowFiles.set(clean, att.bytes);
    compiler.map_shadow(clean, att.bytes);
  }
}

function readPagesMetrics(session: WasmRenderSession): {
  pageCount: number;
  docWidth: number;
  docHeight: number;
  pages: Array<{ widthPt: number; heightPt: number }>;
} {
  const info = session.pages_info;
  const pageCount = info.page_count;
  const pages: Array<{ widthPt: number; heightPt: number }> = [];
  for (let i = 0; i < pageCount; i++) {
    const p = info.page(i);
    pages.push({ widthPt: p.width_pt, heightPt: p.height_pt });
    p.free();
  }
  return { pageCount, docWidth: session.doc_width, docHeight: session.doc_height, pages };
}

function unwrapOutput(raw: unknown): { result: Uint8Array | null; diagnostics: unknown[] } {
  if (raw instanceof Uint8Array) return { result: raw, diagnostics: [] };
  if (raw && typeof raw === "object") {
    const rec = raw as { result?: Uint8Array | null; diagnostics?: unknown[] };
    return {
      result: rec.result instanceof Uint8Array ? rec.result : null,
      diagnostics: Array.isArray(rec.diagnostics) ? rec.diagnostics : [],
    };
  }
  return { result: null, diagnostics: [] };
}

function renderSessionSvg(session: WasmRenderSession, pageCount: number, viewport?: { x: number; y: number; w: number; h: number }): string {
  if (viewport && pageCount > 2) {
    return session.render_in_window(viewport.x, viewport.y, viewport.x + viewport.w, viewport.y + viewport.h);
  }
  return renderer!.svg_data(session);
}

function handleCompilePreview(payload: CompilePayload) {
  if (!compiler || !renderer || !incrServer || !incrSession) {
    throw new Error("Typst 引擎尚未初始化");
  }
  const t0 = performance.now();
  syncWorkspaceFiles(payload.sources, payload.attachments);

  let raw: unknown;
  try {
    raw = compiler.incr_compile(ENTRY_PATH, null, incrServer, 2);
  } catch (err) {
    return { ok: false, diagnostics: [err instanceof Error ? err.message : String(err)], compileMs: Math.round(performance.now() - t0) };
  }
  const { result: delta, diagnostics } = unwrapOutput(raw);
  if (!delta || delta.byteLength === 0) {
    return { ok: false, diagnostics, compileMs: Math.round(performance.now() - t0) };
  }

  renderer.manipulate_data(incrSession, incrInitialized ? "merge" : "reset", delta);
  incrInitialized = true;
  const metrics = readPagesMetrics(incrSession);
  const svg = renderSessionSvg(incrSession, metrics.pageCount, payload.viewport);
  return {
    ok: true,
    svg,
    diagnostics,
    compileMs: Math.round(performance.now() - t0),
    ...metrics,
  };
}

function handleRenderWindow(viewport: { x: number; y: number; w: number; h: number }) {
  if (!incrSession || !incrInitialized) return { svg: "" };
  const t0 = performance.now();
  const svg = incrSession.render_in_window(viewport.x, viewport.y, viewport.x + viewport.w, viewport.y + viewport.h);
  return { svg, renderMs: Math.round(performance.now() - t0) };
}

function handleCompilePdf(payload: Omit<CompilePayload, "viewport">) {
  if (!compiler) throw new Error("Typst 引擎尚未初始化");
  const t0 = performance.now();
  syncWorkspaceFiles(payload.sources, payload.attachments);
  const raw = compiler.compile(ENTRY_PATH, null, "pdf", 2);
  const { result: pdfBytes, diagnostics } = unwrapOutput(raw);
  if (!pdfBytes || pdfBytes.byteLength === 0) {
    return { ok: false, diagnostics, pdfMs: Math.round(performance.now() - t0) };
  }
  return { ok: true, pdfBytes, diagnostics, pdfMs: Math.round(performance.now() - t0) };
}

self.onmessage = async (event: MessageEvent<{ id: number; op: string; payload?: unknown }>) => {
  const { id, op, payload } = event.data;
  try {
    let result: unknown;
    if (op === "init") result = await handleInit();
    else if (op === "compile_preview") result = handleCompilePreview(payload as CompilePayload);
    else if (op === "render_window") result = handleRenderWindow(payload as { x: number; y: number; w: number; h: number });
    else if (op === "compile_pdf") result = handleCompilePdf(payload as Omit<CompilePayload, "viewport">);
    else throw new Error(`Unknown worker op: ${op}`);

    const pdfBuf = (result as { pdfBytes?: Uint8Array } | null)?.pdfBytes;
    const transfer: Transferable[] = pdfBuf instanceof Uint8Array ? [pdfBuf.buffer] : [];
    (self as unknown as { postMessage(msg: unknown, transfer?: Transferable[]): void }).postMessage({ id, ok: true, result }, transfer);
  } catch (error) {
    self.postMessage({
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
