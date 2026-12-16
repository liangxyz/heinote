#!/usr/bin/env node
/**
 * Cross-compiles the zero-dependency Go `heinote` CLI binary for all supported
 * platforms and writes each binary + `.sha256` file into `release/`.
 *
 * Usage:
 *   node scripts/build-cli.mjs <tag>                # builds all 6 targets
 *   node scripts/build-cli.mjs <tag> --current-only # builds host OS/arch only
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";

const ALL_TARGETS = [
  { os: "darwin", arch: "arm64" },
  { os: "darwin", arch: "amd64" },
  { os: "linux", arch: "amd64" },
  { os: "linux", arch: "arm64" },
  { os: "windows", arch: "amd64" },
  { os: "windows", arch: "arm64" },
];

const args = process.argv.slice(2);
const tag = args.find((a) => !a.startsWith("--"));
const currentOnly = args.includes("--current-only");
const outDirFlagIdx = args.indexOf("--out-dir");

if (!tag) {
  console.error("usage: node scripts/build-cli.mjs <tag> [--current-only] [--out-dir <dir>]");
  process.exit(2);
}

const normalizedTag = tag.startsWith("v") ? tag : `v${tag}`;
const version = normalizedTag.replace(/^v/i, "");
const root = resolve(process.cwd());
const cliDir = join(root, "cli");
const outDir = outDirFlagIdx >= 0 && args[outDirFlagIdx + 1]
  ? resolve(args[outDirFlagIdx + 1])
  : join(root, "release");

mkdirSync(outDir, { recursive: true });

const hostOsMap = { darwin: "darwin", linux: "linux", win32: "windows" };
const hostArchMap = { arm64: "arm64", x64: "amd64" };
const targets = currentOnly
  ? [{ os: hostOsMap[process.platform] ?? process.platform, arch: hostArchMap[process.arch] ?? process.arch }]
  : ALL_TARGETS;

function buildTarget(target) {
  return new Promise((resolveBuild, rejectBuild) => {
    const ext = target.os === "windows" ? ".exe" : "";
    const assetName = `heinote-cli-${normalizedTag}-${target.os}-${target.arch}${ext}`;
    const outPath = join(outDir, assetName);
    const child = spawn(
      "go",
      ["build", "-trimpath", "-ldflags", `-s -w -X main.Version=${version}`, "-o", outPath, "."],
      {
        cwd: cliDir,
        stdio: "inherit",
        env: {
          ...process.env,
          CGO_ENABLED: "0",
          GOOS: target.os,
          GOARCH: target.arch,
        },
      },
    );
    child.on("error", rejectBuild);
    child.on("close", (code) => {
      if (code !== 0) {
        rejectBuild(new Error(`Failed to build ${assetName} (exit ${code ?? 1})`));
        return;
      }
      const digest = createHash("sha256").update(readFileSync(outPath)).digest("hex");
      writeFileSync(`${outPath}.sha256`, `${digest}  ${assetName}\n`, "utf8");
      console.log(`built ${assetName} (${digest.slice(0, 12)}...)`);
      resolveBuild();
    });
  });
}

const concurrency = Math.max(1, Math.min(targets.length, availableParallelism()));
const queue = [...targets];
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    while (queue.length > 0) {
      const target = queue.shift();
      if (target) await buildTarget(target);
    }
  }),
);
