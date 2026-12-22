import type { Express, Request, Response } from "express";
import { createReadStream, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { fail } from "./store.ts";

/* Transparent local-cache proxy for Typst browser WASM engine assets, system
   fonts, and immutable `@preview/*` Typst Universe packages.

   HeiNote's main install bundle stays +0 MB: assets live under
   `DATA_DIR/typst-cache/` (or an offline pre-seeded directory via
   `HEINOTE_TYPST_ASSETS_DIR`). System fonts on macOS/Windows/Linux are served
   directly from disk with zero internet download; minimal container runtimes
   fall back to cached open-source fonts on demand. */

export const TYPST_ENGINE_VERSION = "0.7.0";
const MAX_DOWNLOAD_BYTES = 48 * 1024 * 1024;
const PACKAGE_ARCHIVE_RE = /^[a-zA-Z0-9_-]{1,80}-[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]{1,40})?\.tar\.gz$/;
const CUSTOM_FONT_ID_RE = /^custom:[a-zA-Z0-9._-]{1,120}$/;

interface AssetSpec {
  contentType: string;
  pkg: string;
  subpath: string;
}

const TYPST_ASSETS: Record<string, AssetSpec> = {
  "typst_ts_web_compiler_bg.wasm": {
    contentType: "application/wasm",
    pkg: "@myriaddreamin/typst-ts-web-compiler",
    subpath: "pkg/typst_ts_web_compiler_bg.wasm",
  },
  "typst_ts_web_compiler.mjs": {
    contentType: "application/javascript; charset=utf-8",
    pkg: "@myriaddreamin/typst-ts-web-compiler",
    subpath: "pkg/typst_ts_web_compiler.mjs",
  },
  "typst_ts_renderer_bg.wasm": {
    contentType: "application/wasm",
    pkg: "@myriaddreamin/typst-ts-renderer",
    subpath: "pkg/typst_ts_renderer_bg.wasm",
  },
  "typst_ts_renderer.mjs": {
    contentType: "application/javascript; charset=utf-8",
    pkg: "@myriaddreamin/typst-ts-renderer",
    subpath: "pkg/typst_ts_renderer.mjs",
  },
};

export interface TypstFontEntry {
  id: string;
  role: "cjk" | "math" | "mono" | "custom";
  family: string;
  url: string;
  source: "system" | "cache" | "remote";
  size?: number;
}

interface FontCandidate {
  id: string;
  role: "cjk" | "math" | "mono";
  family: string;
  paths: readonly string[];
  remoteFallback?: {
    cacheFile: string;
    urls: readonly string[];
  };
}

const SYSTEM_FONT_CANDIDATES: readonly FontCandidate[] = [
  {
    id: "cjk",
    role: "cjk",
    family: "Hiragino Sans GB",
    paths: [
      "/System/Library/Fonts/Hiragino Sans GB.ttc",
      "/System/Library/Fonts/STHeiti Light.ttc",
      "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
      "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
      "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
      "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
      "C:\\Windows\\Fonts\\simhei.ttf",
      "C:\\Windows\\Fonts\\simsun.ttc",
    ],
    remoteFallback: {
      cacheFile: "NotoSerifCJKsc-Regular.otf",
      urls: [
        "https://cdn.jsdelivr.net/gh/Myriad-Dreamin/typst@assets-fonts/NotoSerifCJKsc-Regular.otf",
        "https://fastly.jsdelivr.net/gh/Myriad-Dreamin/typst@assets-fonts/NotoSerifCJKsc-Regular.otf",
      ],
    },
  },
  {
    id: "math",
    role: "math",
    family: "STIX Two Math",
    paths: [
      "/System/Library/Fonts/Supplemental/STIXTwoMath.otf",
      "/usr/share/fonts/opentype/stix/STIXTwoMath-Regular.otf",
      "/usr/share/fonts/truetype/stix/STIXTwoMath-Regular.otf",
      "C:\\Windows\\Fonts\\cambria.ttc",
    ],
    remoteFallback: {
      cacheFile: "NewCMMath-Regular.otf",
      urls: [
        "https://cdn.jsdelivr.net/gh/Myriad-Dreamin/typst@assets-fonts/NewCMMath-Regular.otf",
        "https://fastly.jsdelivr.net/gh/Myriad-Dreamin/typst@assets-fonts/NewCMMath-Regular.otf",
      ],
    },
  },
  {
    id: "mono",
    role: "mono",
    family: "Courier New",
    paths: [
      "/System/Library/Fonts/Supplemental/Courier New.ttf",
      "/System/Library/Fonts/Menlo.ttc",
      "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
      "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
      "C:\\Windows\\Fonts\\consola.ttf",
    ],
    remoteFallback: {
      cacheFile: "DejaVuSansMono.ttf",
      urls: [
        "https://cdn.jsdelivr.net/gh/Myriad-Dreamin/typst@assets-fonts/DejaVuSansMono.ttf",
        "https://fastly.jsdelivr.net/gh/Myriad-Dreamin/typst@assets-fonts/DejaVuSansMono.ttf",
      ],
    },
  },
];

function inferSystemFamily(filePath: string, fallback: string): string {
  const lower = filePath.toLowerCase();
  if (lower.includes("hiragino sans gb")) return "Hiragino Sans GB";
  if (lower.includes("stheiti")) return "Heiti SC";
  if (lower.includes("notosanscjk")) return "Noto Sans CJK SC";
  if (lower.includes("notoserifcjk")) return "Noto Serif CJK SC";
  if (lower.includes("wqy-zenhei")) return "WenQuanYi Zen Hei";
  if (lower.includes("simhei")) return "SimHei";
  if (lower.includes("simsun")) return "SimSun";
  if (lower.includes("stixtwomath")) return "STIX Two Math";
  if (lower.includes("newcmmath")) return "New Computer Modern Math";
  if (lower.includes("cambria")) return "Cambria Math";
  if (lower.includes("courier new")) return "Courier New";
  if (lower.includes("menlo")) return "Menlo";
  if (lower.includes("dejavusansmono")) return "DejaVu Sans Mono";
  if (lower.includes("liberationmono")) return "Liberation Mono";
  if (lower.includes("consola")) return "Consolas";
  return fallback;
}

function fontMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".otf") return "font/otf";
  if (ext === ".ttc") return "font/collection";
  return "font/ttf";
}

function writeAtomic(targetPath: string, bytes: Uint8Array): void {
  mkdirSync(resolve(targetPath, ".."), { recursive: true });
  const tempPath = `${targetPath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  try {
    writeFileSync(tempPath, bytes);
    renameSync(tempPath, targetPath);
  } catch (error) {
    try { unlinkSync(tempPath); } catch { /* ignore cleanup error */ }
    throw error;
  }
}

async function fetchFromMirrors(urls: readonly string[], fetcher: typeof fetch): Promise<Uint8Array> {
  let lastError: unknown;
  for (const url of urls) {
    try {
      const response = await fetcher(url, { redirect: "follow", signal: AbortSignal.timeout(45_000) });
      if (!response.ok) {
        lastError = new Error(`HTTP ${response.status} from ${url}`);
        continue;
      }
      const len = Number(response.headers.get("content-length") ?? 0);
      if (len > MAX_DOWNLOAD_BYTES) {
        throw new Error(`资源超出最大允许体积（${MAX_DOWNLOAD_BYTES} bytes）`);
      }
      const buf = new Uint8Array(await response.arrayBuffer());
      if (!buf.byteLength) {
        lastError = new Error(`Empty response from ${url}`);
        continue;
      }
      if (buf.byteLength > MAX_DOWNLOAD_BYTES) {
        throw new Error(`资源超出最大允许体积（${MAX_DOWNLOAD_BYTES} bytes）`);
      }
      return buf;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("拉取 Typst 资源失败");
}

function assetMirrorUrls(spec: AssetSpec): string[] {
  const custom = process.env.HEINOTE_TYPST_CDN_BASE?.trim().replace(/\/+$/, "");
  const npmPath = `${spec.pkg}@${TYPST_ENGINE_VERSION}/${spec.subpath}`;
  const list: string[] = [];
  if (custom) list.push(`${custom}/${npmPath}`);
  list.push(
    `https://cdn.jsdelivr.net/npm/${npmPath}`,
    `https://fastly.jsdelivr.net/npm/${npmPath}`,
    `https://unpkg.com/${npmPath}`,
  );
  return list;
}

function packageMirrorUrls(archive: string): string[] {
  const custom = process.env.HEINOTE_TYPST_PACKAGE_MIRROR?.trim().replace(/\/+$/, "");
  const list: string[] = [];
  if (custom) list.push(`${custom}/${archive}`);
  list.push(`https://packages.typst.org/preview/${archive}`);
  return list;
}

function streamCachedFile(res: Response, filePath: string, contentType: string): void {
  const stat = statSync(filePath);
  res.setHeader("Content-Type", contentType);
  res.setHeader("Content-Length", String(stat.size));
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  createReadStream(filePath).pipe(res);
}

function resolveFontCatalog(fontsCacheDir: string): {
  fonts: TypstFontEntry[];
  defaults: { cjkFamily: string; mathFamily: string; monoFamily: string };
} {
  const fonts: TypstFontEntry[] = [];
  const defaults = { cjkFamily: "Noto Serif CJK SC", mathFamily: "New Computer Modern Math", monoFamily: "DejaVu Sans Mono" };

  for (const candidate of SYSTEM_FONT_CANDIDATES) {
    const systemPath = candidate.paths.find((p) => existsSync(p));
    if (systemPath) {
      const family = inferSystemFamily(systemPath, candidate.family);
      if (candidate.role === "cjk") defaults.cjkFamily = family;
      if (candidate.role === "math") defaults.mathFamily = family;
      if (candidate.role === "mono") defaults.monoFamily = family;
      fonts.push({
        id: candidate.id,
        role: candidate.role,
        family,
        url: `/api/typst/fonts/${encodeURIComponent(candidate.id)}`,
        source: "system",
        size: statSync(systemPath).size,
      });
    } else if (candidate.remoteFallback) {
      const cachedPath = join(fontsCacheDir, candidate.remoteFallback.cacheFile);
      const cached = existsSync(cachedPath);
      const family = inferSystemFamily(candidate.remoteFallback.cacheFile, candidate.family);
      if (candidate.role === "cjk") defaults.cjkFamily = family;
      if (candidate.role === "math") defaults.mathFamily = family;
      if (candidate.role === "mono") defaults.monoFamily = family;
      fonts.push({
        id: candidate.id,
        role: candidate.role,
        family,
        url: `/api/typst/fonts/${encodeURIComponent(candidate.id)}`,
        source: cached ? "cache" : "remote",
        ...(cached ? { size: statSync(cachedPath).size } : {}),
      });
    }
  }

  if (existsSync(fontsCacheDir)) {
    const fallbackNames = new Set(
      SYSTEM_FONT_CANDIDATES.map((c) => c.remoteFallback?.cacheFile).filter((x): x is string => Boolean(x)),
    );
    for (const name of readdirSync(fontsCacheDir)) {
      if (fallbackNames.has(name) || !/\.(ttf|otf|ttc)$/i.test(name)) continue;
      const fullPath = join(fontsCacheDir, name);
      if (!statSync(fullPath).isFile()) continue;
      const id = `custom:${name}`;
      fonts.push({
        id,
        role: "custom",
        family: name.replace(/\.(ttf|otf|ttc)$/i, ""),
        url: `/api/typst/fonts/${encodeURIComponent(id)}`,
        source: "cache",
        size: statSync(fullPath).size,
      });
    }
  }
  return { fonts, defaults };
}

export interface TypstAssetsOptions {
  dataDir: string;
  assetsDir?: string;
  fetcher?: typeof fetch;
}

export function attachTypstAssetRoutes(app: Express, options: TypstAssetsOptions): void {
  const cacheRoot = resolve(options.dataDir, "typst-cache");
  const assetsCacheDir = join(cacheRoot, "assets", TYPST_ENGINE_VERSION);
  const fontsCacheDir = join(cacheRoot, "fonts");
  const packagesCacheDir = join(cacheRoot, "packages", "preview");
  const fetcher = options.fetcher ?? globalThis.fetch;
  const inflight = new Map<string, Promise<string>>();

  const customAssetsDir = (): string | null => {
    const raw = options.assetsDir ?? process.env.HEINOTE_TYPST_ASSETS_DIR?.trim();
    return raw ? resolve(raw) : null;
  };

  const ensureCached = (key: string, targetPath: string, urls: readonly string[]): Promise<string> => {
    if (existsSync(targetPath)) return Promise.resolve(targetPath);
    const existing = inflight.get(key);
    if (existing) return existing;
    const task = (async () => {
      const bytes = await fetchFromMirrors(urls, fetcher);
      writeAtomic(targetPath, bytes);
      return targetPath;
    })().finally(() => {
      inflight.delete(key);
    });
    inflight.set(key, task);
    return task;
  };

  // Engine WASM & JS glue (whitelisted files only)
  app.get("/api/typst/assets/:file", async (req: Request, res: Response, next) => {
    try {
      const file = String(req.params.file ?? "");
      const spec = TYPST_ASSETS[file];
      if (!spec) fail(404, "未找到对应的 Typst 引擎资产。", "not_found");

      const preseeded = customAssetsDir();
      if (preseeded) {
        const preseededFile = join(preseeded, file);
        if (existsSync(preseededFile)) {
          streamCachedFile(res, preseededFile, spec.contentType);
          return;
        }
      }
      const cachedPath = await ensureCached(`asset:${file}`, join(assetsCacheDir, file), assetMirrorUrls(spec));
      streamCachedFile(res, cachedPath, spec.contentType);
    } catch (error) {
      next(error);
    }
  });

  // Available fonts manifest (zero network on macOS/Win/Linux with system fonts)
  app.get("/api/typst/fonts", (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-cache");
    res.json({ version: TYPST_ENGINE_VERSION, ...resolveFontCatalog(fontsCacheDir) });
  });

  // Serve one font binary from system disk or cached open-source fallback
  app.get("/api/typst/fonts/:id", async (req: Request, res: Response, next) => {
    try {
      const id = String(req.params.id ?? "");
      if (CUSTOM_FONT_ID_RE.test(id)) {
        const fileName = id.slice("custom:".length);
        const fullPath = resolve(fontsCacheDir, fileName);
        if (!fullPath.startsWith(fontsCacheDir) || !existsSync(fullPath)) {
          fail(404, "自定义字体不存在。", "not_found");
        }
        streamCachedFile(res, fullPath, fontMimeType(fullPath));
        return;
      }
      const candidate = SYSTEM_FONT_CANDIDATES.find((c) => c.id === id);
      if (!candidate) fail(404, "未找到对应字体。", "not_found");
      const systemPath = candidate.paths.find((p) => existsSync(p));
      if (systemPath) {
        streamCachedFile(res, systemPath, fontMimeType(systemPath));
        return;
      }
      if (!candidate.remoteFallback) fail(404, "当前系统缺少该字体。", "not_found");
      const target = join(fontsCacheDir, candidate.remoteFallback.cacheFile);
      const cachedPath = await ensureCached(`font:${id}`, target, candidate.remoteFallback.urls);
      streamCachedFile(res, cachedPath, fontMimeType(cachedPath));
    } catch (error) {
      next(error);
    }
  });

  // Immutable `@preview/<name>:<version>` Typst Universe package proxy + disk cache
  app.get("/api/typst/packages/:namespace/:archive", async (req: Request, res: Response, next) => {
    try {
      const namespace = String(req.params.namespace ?? "");
      const archive = String(req.params.archive ?? "");
      if (namespace !== "preview" || !PACKAGE_ARCHIVE_RE.test(archive)) {
        fail(400, "非法的 Typst 包路径。", "bad_request");
      }
      const target = join(packagesCacheDir, archive);
      const cachedPath = await ensureCached(`pkg:${archive}`, target, packageMirrorUrls(archive));
      streamCachedFile(res, cachedPath, "application/gzip");
    } catch (error) {
      next(error);
    }
  });
}
