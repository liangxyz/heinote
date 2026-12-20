/// <reference types="vitest/config" />
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

function browserSchema(): Plugin {
  const root = dirname(fileURLToPath(import.meta.url));
  const realSchema = resolve(root, "src/platform/schema.ts");
  const browserShim = resolve(root, "src/platform/schema.browser.ts");
  return {
    name: "heinote-browser-schema",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (process.env.VITEST || !importer) return null;
      if (importer === browserShim) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (resolved?.id === realSchema) return browserShim;
      return null;
    },
  };
}

function heinotePwaSw(): Plugin {
  const root = dirname(fileURLToPath(import.meta.url));
  const escapeAttr = (value: string) =>
    value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  return {
    name: "heinote-pwa-sw",
    apply: "build",
    closeBundle() {
      const distDir = resolve(root, "dist");
      const swPath = resolve(distDir, "sw.js");
      const indexHtmlPath = resolve(distDir, "index.html");
      const hasIndexHtml = existsSync(indexHtmlPath);
      const rawIndexHtml = hasIndexHtml ? readFileSync(indexHtmlPath, "utf8") : "";
      const baseIndexHtml = rawIndexHtml.replace(
        /\n?[ \t]*<meta\s+name="heinote-(?:version|build)"\s+content="[^"]*"\s*\/?>/gi,
        "",
      );

      const assetsDir = resolve(distDir, "assets");
      const allAssetNames = existsSync(assetsDir)
        ? readdirSync(assetsDir).filter((name) => name.endsWith(".js") || name.endsWith(".css")).sort()
        : [];

      const pkgPath = resolve(root, "package.json");
      const pkgVersion = existsSync(pkgPath)
        ? (JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string }).version ?? ""
        : "";
      const buildId = createHash("sha256")
        .update(pkgVersion)
        .update("\0")
        .update(baseIndexHtml)
        .update("\0")
        .update(JSON.stringify(allAssetNames))
        .digest("hex")
        .slice(0, 12);

      if (hasIndexHtml && /<\/head>/i.test(baseIndexHtml)) {
        const metaTags = `    <meta name="heinote-version" content="${escapeAttr(pkgVersion)}" />\n    <meta name="heinote-build" content="${escapeAttr(buildId)}" />\n  </head>`;
        writeFileSync(indexHtmlPath, baseIndexHtml.replace(/<\/head>/i, metaTags), "utf8");
      }

      if (!existsSync(swPath)) return;

      // Collect entry assets from index.html plus core workspace/auth/memo/settings
      // chunks and their static ES imports so offline cold-start has the full shell
      // without precaching ~80 lazy highlight.js language grammar chunks.
      const corePrefixes = [
        "app-",
        "AuthGate-",
        "WorkspaceShell-",
        "MemoStream-",
        "AccountSettings-",
        "DatabasePage-",
        "DatabaseView-",
        "SidePeek-",
        "database-",
        "properties-",
        "select-",
        "code-highlight-",
        "standalone-",
        "ui-context-",
        "live-",
        "mirror-",
        "pwa-",
      ];
      const seedAssets = new Set<string>();
      for (const match of baseIndexHtml.matchAll(/\/assets\/([^"'\s>]+)/g)) {
        if (match[1]) seedAssets.add(match[1]);
      }
      for (const name of allAssetNames) {
        if (corePrefixes.some((prefix) => name.startsWith(prefix))) {
          seedAssets.add(name);
        }
      }
      const precacheAssets = new Set<string>(seedAssets);
      const queue = [...seedAssets].filter((name) => name.endsWith(".js"));
      while (queue.length > 0) {
        const current = queue.pop()!;
        const filePath = resolve(assetsDir, current);
        if (!existsSync(filePath)) continue;
        const code = readFileSync(filePath, "utf8");
        // Static imports in Vite/Rolldown output use `from"./..."` or `import"./..."` (without `(`).
        for (const match of code.matchAll(/(?:from|import)\s*["']\.\/([^"']+\.(?:js|css))["']/g)) {
          const dep = match[1];
          if (dep && !precacheAssets.has(dep)) {
            precacheAssets.add(dep);
            if (dep.endsWith(".js")) queue.push(dep);
          }
        }
      }

      const brandFiles = [
        "/brand/heinote-icon-64.png",
        "/brand/heinote-icon-192.png",
        "/brand/favicon.ico",
      ];
      const precacheUrls = [
        ...[...precacheAssets].sort().map((name) => `/assets/${name}`),
        ...brandFiles,
      ];

      const cacheName = `heinote-shell-${buildId}`;

      const swSource = readFileSync(swPath, "utf8")
        .replace(`"__HEINOTE_CACHE_NAME__"`, JSON.stringify(cacheName))
        .replace(`["__HEINOTE_PRECACHE_URLS__"]`, JSON.stringify(precacheUrls));
      writeFileSync(swPath, swSource, "utf8");
    },
  };
}

export default defineConfig({
  base: "/",
  plugins: [browserSchema(), react(), heinotePwaSw()],
  test: {
    css: {
      include: [/(?:content-tokens|content-rich|export-reader)\.css/],
    },
  },
  build: {
    rolldownOptions: {
      input: { app: "index.html", select: "components/select.html" },
      output: {
        codeSplitting: {
          groups: [
            {
              // Merge dozens of tiny (~120 B–2 KB) Lucide icon chunks into a single
              // cacheable bundle so PWA precaching & page loads avoid HTTP/2 request storms.
              name: "lucide-icons",
              test: /[\\/]node_modules[\\/]lucide-react[\\/]/,
              priority: 20,
            },
          ],
        },
      },
    },
  },
});
