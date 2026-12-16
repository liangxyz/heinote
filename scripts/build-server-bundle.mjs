#!/usr/bin/env node
/**
 * Bundles the HeiNote Node 24 server into a self-contained app directory that
 * runs directly with plain `node server/index.mjs` (no `tsx`, no `node_modules`,
 * and no native `sharp` binary required).
 *
 * Optionally archives the bundle as a cross-platform hot-update `.tar.gz` plus
 * `.sha256` for desktop launcher self-updates.
 *
 * Usage:
 *   node scripts/build-server-bundle.mjs [--out <dir>] [--archive <path.tar.gz>] [--tag <vX.Y.Z>] [--skip-client-build]
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { rolldown } from "rolldown";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_MIN_LAUNCHER_VERSION = "0.1.126";

function parseArgs(argv) {
  let outDir = join(ROOT, "release", "desktop-app-bundle");
  let archivePath = null;
  let tag = null;
  let skipClientBuild = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out" && argv[i + 1]) {
      outDir = resolve(argv[++i]);
    } else if (arg === "--archive" && argv[i + 1]) {
      archivePath = resolve(argv[++i]);
    } else if (arg === "--tag" && argv[i + 1]) {
      tag = argv[++i];
    } else if (arg === "--skip-client-build") {
      skipClientBuild = true;
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return { outDir, archivePath, tag, skipClientBuild };
}

export async function buildServerBundle({ outDir, tag = null, skipClientBuild = false }) {
  if (!skipClientBuild || !existsSync(join(ROOT, "dist", "index.html"))) {
    const build = spawnSync("npm", ["run", "build"], {
      cwd: ROOT,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    if (build.status !== 0) {
      throw new Error(`npm run build failed with exit code ${build.status ?? 1}`);
    }
  }

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(join(outDir, "server"), { recursive: true });
  mkdirSync(join(outDir, "scripts"), { recursive: true });

  const cjsRequireShim = [
    'import { createRequire as __heinoteCreateRequire } from "node:module";',
    "const require = __heinoteCreateRequire(import.meta.url);",
  ].join("\n");

  const entries = [
    { input: join(ROOT, "server", "index.ts"), output: join(outDir, "server", "index.mjs") },
    { input: join(ROOT, "server", "import-worker.ts"), output: join(outDir, "server", "import-worker.mjs") },
  ];

  for (const entry of entries) {
    const bundle = await rolldown({
      input: entry.input,
      platform: "node",
      external: [
        /^node:/,
        "sharp",
        "vite",
        "tsx",
        // Optional native/dev helpers referenced by ws/express/etc.
        "bufferutil",
        "utf-8-validate",
        "fsevents",
      ],
    });
    try {
      await bundle.write({
        file: entry.output,
        format: "esm",
        banner: cjsRequireShim,
        codeSplitting: false,
      });
    } finally {
      await bundle.close();
    }
  }

  cpSync(join(ROOT, "dist"), join(outDir, "dist"), { recursive: true });
  if (existsSync(join(ROOT, "server", "assets"))) {
    cpSync(join(ROOT, "server", "assets"), join(outDir, "server", "assets"), { recursive: true });
  }
  if (existsSync(join(ROOT, "public"))) {
    cpSync(join(ROOT, "public"), join(outDir, "public"), { recursive: true });
  }
  if (existsSync(join(ROOT, "scripts", "update-runner.mjs"))) {
    cpSync(join(ROOT, "scripts", "update-runner.mjs"), join(outDir, "scripts", "update-runner.mjs"));
  }
  if (existsSync(join(ROOT, "changelog.json"))) {
    cpSync(join(ROOT, "changelog.json"), join(outDir, "changelog.json"));
  }

  const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const version = (tag ? tag.replace(/^v/i, "") : rootPkg.version) || "0.0.0";
  const minimalPkg = {
    name: rootPkg.name,
    version,
    private: true,
    type: "module",
    repository: rootPkg.repository,
  };
  writeFileSync(join(outDir, "package.json"), `${JSON.stringify(minimalPkg, null, 2)}\n`, "utf8");

  const manifest = {
    name: "heinote-desktop-app",
    version,
    minLauncherVersion: process.env.HEINOTE_MIN_LAUNCHER_VERSION || DEFAULT_MIN_LAUNCHER_VERSION,
    minNodeMajor: 24,
  };
  writeFileSync(join(outDir, "desktop-app-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return outDir;
}

export function archiveServerBundle(bundleDir, archivePath) {
  mkdirSync(dirname(archivePath), { recursive: true });
  rmSync(archivePath, { force: true });
  const tar = spawnSync("tar", ["-czf", archivePath, "-C", bundleDir, "."], {
    stdio: "inherit",
  });
  if (tar.error) throw tar.error;
  if (tar.status !== 0) {
    throw new Error(`tar failed with exit code ${tar.status}`);
  }
  const digest = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
  writeFileSync(`${archivePath}.sha256`, `${digest}  ${basename(archivePath)}\n`, "utf8");
  return { archivePath, sha256: digest };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = parseArgs(process.argv.slice(2));
  if (args.archivePath) {
    const tmpOut = mkdtempSync(join(tmpdir(), "heinote-desktop-app-"));
    try {
      await buildServerBundle({ outDir: tmpOut, tag: args.tag, skipClientBuild: args.skipClientBuild });
      const { archivePath, sha256 } = archiveServerBundle(tmpOut, args.archivePath);
      console.log(`Desktop app archive ready: ${archivePath}`);
      console.log(`SHA-256: ${sha256}`);
    } finally {
      rmSync(tmpOut, { recursive: true, force: true });
    }
  } else {
    const out = await buildServerBundle(args);
    console.log(`Server bundle ready: ${out}`);
  }
}
