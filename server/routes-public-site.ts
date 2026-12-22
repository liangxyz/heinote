import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildPublicShareRenderData,
  buildRobotsTxt,
  buildSitemapXml,
  escapeJsonForHtmlScript,
  injectPublicShareHead,
  prefersMarkdownExplicitly,
} from "./public-meta.ts";
import { buildPublicDocumentResponse } from "./routes-shares.ts";
import type { EmbedService } from "./server-middleware.ts";
import type { Store, User } from "./store.ts";

const text = (value: unknown) => (typeof value === "string" ? value : "");
const MAX_INLINE_PUBLIC_BOOTSTRAP_BYTES = 512 * 1024;
const WORKSPACE_ROOT_QUERY_KEYS = [
  "auth_request",
  "oauth_request",
  "peer_handoff",
  "peer_callback",
  "mount_callback",
  "mount_complete",
  "github",
  "github_signup",
  "action",
  "protocol",
];

const hasWorkspaceRootQuery = (query: Request["query"]): boolean =>
  WORKSPACE_ROOT_QUERY_KEYS.some((key) => query[key] !== undefined);

export interface PublicSiteDeps {
  store: Store;
  embed: EmbedService;
  sessionUser: (req: Request) => User | undefined;
  registrationAllowed: () => boolean;
  githubEnabled: boolean;
  shareOriginForRequest: (req: Request) => { shareOrigin: string | null; lanOrigins: string[] };
  getListenPort: () => number;
  serverDir: string;
  publicDir: string;
  dev?: boolean;
  serveStatic?: boolean;
  htmlTemplate?: string;
}

function attachShareTargetRoutes(app: Express): void {
  const redirectShareTarget = (source: Record<string, unknown>, res: Response) => {
    const params = new URLSearchParams({ action: "share" });
    const limits: Record<string, number> = { title: 300, text: 4000, url: 1500 };
    for (const [key, max] of Object.entries(limits)) {
      const value = typeof source[key] === "string" ? source[key].trim().slice(0, max) : "";
      if (value) params.set(key, value);
    }
    res.redirect(303, `/?${params.toString()}`);
  };
  app.get("/share-target", (req, res) => redirectShareTarget(req.query as Record<string, unknown>, res));
  app.post("/share-target", express.urlencoded({ extended: false, limit: "64kb" }), (req, res) => {
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    redirectShareTarget(body, res);
  });
}

function attachPwaMetadataRoutes(app: Express, primaryDir: string, publicDir: string): void {
  const resolveAsset = (file: string) => {
    const primary = resolve(primaryDir, file);
    return existsSync(primary) ? primary : resolve(publicDir, file);
  };
  app.get("/sw.js", (_req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Service-Worker-Allowed", "/");
    res.sendFile(resolveAsset("sw.js"));
  });
  app.get("/manifest.webmanifest", (_req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
    res.sendFile(resolveAsset("manifest.webmanifest"));
  });
}

async function sendPublicSharePage(
  deps: PublicSiteDeps,
  loadTemplate: (req: Request) => Promise<string | null> | string | null,
  originOf: (req: Request) => string,
  req: Request,
  res: Response,
  next: NextFunction,
  shareKey: string,
  canonicalPath: string,
  bootShareKey?: string,
): Promise<void> {
  try {
    const pageId = typeof req.query.page === "string" ? req.query.page.trim() : "";
    const renderData = buildPublicShareRenderData(deps.store, shareKey, {
      pageId: pageId || undefined,
      origin: originOf(req),
      canonicalPath,
      siteRoot: Boolean(bootShareKey),
    });
    if (!renderData) return next();

    const wantsMarkdown = req.query.format === "md"
      || (!bootShareKey && prefersMarkdownExplicitly(req.headers.accept));
    if (wantsMarkdown) {
      res.setHeader("Content-Type", "text/markdown; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache");
      res.vary("Accept");
      res.send(renderData.markdown);
      return;
    }

    const template = await loadTemplate(req);
    if (!template) return next();

    let bootstrapJson: string | undefined;
    if (!deps.sessionUser(req)) {
      try {
        const payload = buildPublicDocumentResponse(deps, shareKey, undefined, renderData.published);
        const serialized = escapeJsonForHtmlScript(payload);
        if (Buffer.byteLength(serialized, "utf8") <= MAX_INLINE_PUBLIC_BOOTSTRAP_BYTES) {
          bootstrapJson = serialized;
        }
      } catch {
        // Fall back cleanly to client-side fetch if bootstrap serialization fails.
      }
    }

    const html = injectPublicShareHead(template, renderData.meta, {
      bootShareKey,
      preloadImageUrl: renderData.preloadImageUrl,
      alternateMarkdownUrl: renderData.alternateMarkdownUrl,
      jsonLd: renderData.jsonLd,
      ssrHtml: renderData.ssrHtml,
      bootstrapJson,
    });
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.vary("Accept");
    res.vary("Cookie");
    if (bootShareKey) {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-HeiNote-Public-Share", "1");
    } else {
      res.setHeader("Cache-Control", "no-cache");
    }
    res.send(html);
  } catch (err) {
    next(err);
  }
}

function attachPublicHtmlRoutes(
  app: Express,
  deps: PublicSiteDeps,
  loadTemplate: (req: Request) => Promise<string | null> | string | null,
): void {
  const { store, embed, sessionUser, shareOriginForRequest, getListenPort } = deps;
  const originOf = (req: Request) => {
    const shareNetwork = shareOriginForRequest(req);
    return shareNetwork.shareOrigin || `${req.protocol}://${req.get("host") || `127.0.0.1:${getListenPort()}`}`;
  };

  app.get("/robots.txt", (req, res) => {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.send(buildRobotsTxt(originOf(req)));
  });

  app.get("/sitemap.xml", (req, res) => {
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.send(buildSitemapXml(store, originOf(req)));
  });

  app.get("/s/:key", (req, res, next) => {
    const key = text(req.params.key);
    const share = store.shareByKey(key);
    if (!share) return next();
    const effectiveKey = share.slug ? String(share.slug) : String(share.token);
    const pageId = typeof req.query.page === "string" ? req.query.page.trim() : "";
    const canonicalPath = `/s/${encodeURIComponent(effectiveKey)}${pageId ? `?page=${encodeURIComponent(pageId)}` : ""}`;
    void sendPublicSharePage(deps, loadTemplate, originOf, req, res, next, key, canonicalPath);
  });

  app.get("/", (req, res, next) => {
    if (hasWorkspaceRootQuery(req.query)) return next();
    if (embed.resolve(req) || sessionUser(req)) return next();
    const homeShare = store.siteHomeShare();
    if (!homeShare) return next();
    const homeKey = homeShare.slug ? String(homeShare.slug) : String(homeShare.token);
    const pageId = typeof req.query.page === "string" ? req.query.page.trim() : "";
    const canonicalPath = pageId ? `/?page=${encodeURIComponent(pageId)}` : "/";
    void sendPublicSharePage(deps, loadTemplate, originOf, req, res, next, homeKey, canonicalPath, homeKey);
  });
}

export async function attachPublicSiteRoutes(
  app: Express,
  deps: PublicSiteDeps,
): Promise<{ vite?: { close(): Promise<void> } }> {
  attachShareTargetRoutes(app);

  if (deps.dev) {
    attachPwaMetadataRoutes(app, deps.publicDir, deps.publicDir);
    const { createServer } = await import("vite");
    const viteServer = await createServer({ server: { middlewareMode: true }, appType: "spa" });
    const devIndexPath = resolve(deps.serverDir, "../index.html");
    attachPublicHtmlRoutes(app, deps, async (req) => {
      try {
        const raw = readFileSync(devIndexPath, "utf8");
        return await viteServer.transformIndexHtml(req.originalUrl, raw);
      } catch {
        return null;
      }
    });
    app.use(viteServer.middlewares);
    return { vite: viteServer };
  }

  if (deps.serveStatic !== false) {
    const root = resolve(deps.serverDir, "../dist");
    const indexPath = resolve(root, "index.html");
    let cachedIndexHtml: { mtimeMs: number; html: string } | null = null;
    const readDistIndex = (): string | null => {
      if (deps.htmlTemplate !== undefined) return deps.htmlTemplate;
      try {
        const mtimeMs = statSync(indexPath).mtimeMs;
        if (cachedIndexHtml && cachedIndexHtml.mtimeMs === mtimeMs) return cachedIndexHtml.html;
        const html = readFileSync(indexPath, "utf8");
        cachedIndexHtml = { mtimeMs, html };
        return html;
      } catch {
        return null;
      }
    };
    attachPwaMetadataRoutes(app, root, deps.publicDir);
    attachPublicHtmlRoutes(app, deps, () => readDistIndex());
    app.use("/assets", express.static(resolve(root, "assets"), { index: false, maxAge: "1y", immutable: true }));
    app.use(express.static(root, { index: false, maxAge: "1d" }));
    app.get("/{*path}", (_req, res) => {
      res.setHeader("Cache-Control", "no-cache");
      if (deps.htmlTemplate !== undefined) {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.send(deps.htmlTemplate);
        return;
      }
      res.sendFile(indexPath);
    });
    return {};
  }

  if (deps.htmlTemplate !== undefined) {
    attachPublicHtmlRoutes(app, deps, () => deps.htmlTemplate!);
    app.get(["/", "/login", "/s/:key", "/m/:token"], (_req, res) => {
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.send(deps.htmlTemplate);
    });
  }
  return {};
}
