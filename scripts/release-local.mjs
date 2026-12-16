#!/usr/bin/env node
/**
 * One-command local release pipeline for HeiNote (designed for Apple Silicon macOS
 * with `go`, `node` 24, `makensis` (NSIS), and `gh` CLI).
 *
 * Produces every release asset locally (runtime, desktop hot-update bundle,
 * 6-platform CLI binaries, macOS arm64 & x64 DMGs, Windows portable ZIP + NSIS
 * Setup EXE), publishes the GitHub Release + `cli-assets`, and directly uploads
 * the runtime archive to the production server via `/api/admin/update-upload`.
 *
 * Usage:
 *   npm run release -- [vX.Y.Z] [--skip-tests] [--skip-github] [--skip-deploy] [--allow-dirty] [--dry-run]
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RELEASE_DIR = join(ROOT, "release");

function parseArgs(argv) {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  let tag = "";
  let skipTests = false;
  let skipGithub = false;
  let skipDeploy = false;
  let allowDirty = false;
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--skip-tests") skipTests = true;
    else if (arg === "--skip-github") skipGithub = true;
    else if (arg === "--skip-deploy") skipDeploy = true;
    else if (arg === "--allow-dirty") allowDirty = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: npm run release -- [vX.Y.Z] [--skip-tests] [--skip-github] [--skip-deploy] [--allow-dirty] [--dry-run]");
      process.exit(0);
    } else if (!arg.startsWith("--") && !tag) {
      tag = arg;
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }

  const expectedTag = `v${pkg.version}`;
  if (!tag) tag = expectedTag;
  if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag)) {
    console.error(`Invalid tag "${tag}" (expected e.g. v0.1.126).`);
    process.exit(2);
  }
  if (tag !== expectedTag) {
    console.error(`Tag ${tag} does not match package.json version (${expectedTag}). Bump package.json first.`);
    process.exit(2);
  }
  return { tag, version: pkg.version, skipTests, skipGithub, skipDeploy, allowDirty, dryRun };
}

function loadEnvFile(filePath) {
  const out = {};
  if (!existsSync(filePath)) return out;
  for (const rawLine of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function readMacKeychain(service) {
  if (process.platform !== "darwin") return "";
  const res = spawnSync("security", ["find-generic-password", "-w", "-s", service], { encoding: "utf8" });
  return res.status === 0 ? res.stdout.trim() : "";
}

function resolveDeployEnv() {
  const fileEnv = loadEnvFile(join(ROOT, ".env.release"));
  const resolveKey = (key) => process.env[key] || fileEnv[key] || readMacKeychain(key) || "";
  return {
    HEINOTE_DEPLOY_URL: resolveKey("HEINOTE_DEPLOY_URL"),
    HEINOTE_DEPLOY_SSH: resolveKey("HEINOTE_DEPLOY_SSH"),
    HEINOTE_DEPLOY_CONTAINER: resolveKey("HEINOTE_DEPLOY_CONTAINER"),
    HEINOTE_DEPLOY_HANDLE: resolveKey("HEINOTE_DEPLOY_HANDLE"),
    HEINOTE_DEPLOY_PASSWORD: resolveKey("HEINOTE_DEPLOY_PASSWORD"),
  };
}

function runSync(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit", ...opts });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (exit ${res.status ?? 1})`);
}

function runCapture(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", ...opts });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed: ${(res.stderr || res.stdout || "").trim()}`);
  return res.stdout.trim();
}

function runAsync(label, cmd, args, opts = {}) {
  const started = Date.now();
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(cmd, args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], ...opts });
    let output = "";
    child.stdout?.on("data", (chunk) => { output += chunk.toString(); });
    child.stderr?.on("data", (chunk) => { output += chunk.toString(); });
    child.on("error", rejectRun);
    child.on("close", (code) => {
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      if (code !== 0) {
        console.error(`\n[FAIL] ${label} (${secs}s):\n${output.trim()}`);
        rejectRun(new Error(`${label} failed (exit ${code ?? 1})`));
        return;
      }
      console.log(`  ✓ ${label} (${secs}s)`);
      resolveRun({ label, secs, output });
    });
  });
}

function repoSlug() {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const repo = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url ?? "";
  const match = /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(repo);
  if (!match) throw new Error(`Cannot parse GitHub owner/repo from package.json repository: ${repo}`);
  return match[1];
}

function ensureCleanWorktree(allowDirty) {
  if (allowDirty) return;
  const status = runCapture("git", ["status", "--porcelain"]);
  if (status) {
    throw new Error(`Working tree is not clean. Commit or stash changes first (or pass --allow-dirty):\n${status}`);
  }
}

function ensureTagAtHead(tag) {
  const head = runCapture("git", ["rev-parse", "HEAD"]);
  const existing = spawnSync("git", ["rev-parse", "-q", "--verify", `refs/tags/${tag}`], { cwd: ROOT, encoding: "utf8" });
  if (existing.status === 0) {
    const taggedCommit = runCapture("git", ["rev-list", "-n", "1", tag]);
    if (taggedCommit !== head) {
      throw new Error(`Tag ${tag} already exists at ${taggedCommit.slice(0, 7)}, not HEAD (${head.slice(0, 7)}).`);
    }
    return;
  }
  runSync("git", ["tag", "-a", tag, "-m", `Release ${tag}`]);
}

async function main() {
  const startedAll = Date.now();
  const opts = parseArgs(process.argv.slice(2));
  const { tag } = opts;
  const slug = repoSlug();

  console.log(`\n==> HeiNote local release ${tag}${opts.dryRun ? " (dry-run)" : ""}`);
  ensureCleanWorktree(opts.allowDirty);

  // 1. Parallel test & lint gate
  if (!opts.skipTests) {
    console.log("\n[1/4] Running checks & tests in parallel...");
    await Promise.all([
      runAsync("onboarding & changelog sync", "node", ["-e", 'import("node:child_process").then(({execFileSync})=>{execFileSync("node",["scripts/gen-agent-onboarding.mjs","--check"],{stdio:"inherit"});execFileSync("node",["scripts/gen-changelog.mjs","--check"],{stdio:"inherit"});})']),
      runAsync("typecheck", "npm", ["run", "typecheck"]),
      runAsync("vitest (client)", "npx", ["vitest", "run", "src"]),
      runAsync("server tests", "node", ["scripts/run-server-tests.mjs"]),
      runAsync("go test (cli)", "go", ["test", "./..."], { cwd: join(ROOT, "cli") }),
      runAsync("go test (desktop)", "go", ["test", "./..."], { cwd: join(ROOT, "desktop") }),
    ]);
  } else {
    console.log("\n[1/4] Skipping tests (--skip-tests)");
  }

  // 2. Build once & package all platforms in parallel
  console.log("\n[2/4] Building web, runtime, CLI (6 targets), and desktop installers (3 targets)...");
  const tBuild = Date.now();
  await runAsync("npm run build", "npm", ["run", "build"]);

  const desktopAppArchive = join(RELEASE_DIR, `heinote-desktop-app-${tag}.tar.gz`);
  await Promise.all([
    runAsync("package runtime archive", "node", ["scripts/package-runtime.mjs", tag, "--skip-build"]),
    runAsync("package desktop-app bundle", "node", [
      "scripts/build-server-bundle.mjs",
      "--skip-client-build",
      "--tag", tag,
      "--archive", desktopAppArchive,
    ]),
    runAsync("cross-compile CLI (6 targets)", "node", ["scripts/build-cli.mjs", tag]),
  ]);

  const desktopTargets = [
    { target: "darwin-arm64", cliAsset: `heinote-cli-${tag}-darwin-arm64`, extra: ["--use-local-node"] },
    { target: "darwin-x64", cliAsset: `heinote-cli-${tag}-darwin-amd64`, extra: [] },
    { target: "win-x64", cliAsset: `heinote-cli-${tag}-windows-amd64.exe`, extra: [] },
  ];
  await Promise.all(
    desktopTargets.map(({ target, cliAsset, extra }) =>
      runAsync(`desktop installer (${target})`, "node", [
        "scripts/build-desktop.mjs",
        "--target", target,
        "--tag", tag,
        "--app-bundle", desktopAppArchive,
        "--cli-bin", join(RELEASE_DIR, cliAsset),
        ...extra,
      ]),
    ),
  );
  console.log(`  Build & packaging finished in ${((Date.now() - tBuild) / 1000).toFixed(1)}s`);

  const releaseAssets = [
    `heinote-runtime-${tag}.tar.gz`,
    `heinote-runtime-${tag}.tar.gz.sha256`,
    `heinote-desktop-app-${tag}.tar.gz`,
    `heinote-desktop-app-${tag}.tar.gz.sha256`,
    `HeiNote-${tag}-macos-arm64.dmg`,
    `HeiNote-${tag}-macos-arm64.dmg.sha256`,
    `HeiNote-${tag}-macos-x64.dmg`,
    `HeiNote-${tag}-macos-x64.dmg.sha256`,
    `HeiNote-${tag}-win-x64.zip`,
    `HeiNote-${tag}-win-x64.zip.sha256`,
    `HeiNote-Setup-${tag}-win-x64.exe`,
    `HeiNote-Setup-${tag}-win-x64.exe.sha256`,
  ].map((name) => join(RELEASE_DIR, name));

  const missing = releaseAssets.filter((p) => !existsSync(p));
  if (missing.length) {
    throw new Error(`Missing expected release artifacts:\n${missing.join("\n")}`);
  }

  const cliAssets = readdirSync(RELEASE_DIR)
    .filter((name) => name.startsWith(`heinote-cli-${tag}-`))
    .map((name) => join(RELEASE_DIR, name));
  if (cliAssets.length < 12) {
    throw new Error(`Expected 12 CLI files (6 binaries + 6 sha256), found ${cliAssets.length}`);
  }

  if (opts.dryRun) {
    console.log("\n[dry-run] All artifacts verified locally:");
    for (const file of releaseAssets) console.log(`  - ${file}`);
    console.log(`  + ${cliAssets.length} CLI files in ${RELEASE_DIR}`);
    console.log(`\nTotal elapsed: ${((Date.now() - startedAll) / 1000).toFixed(1)}s`);
    return;
  }

  // 3. Push git + publish GitHub Release & cli-assets
  if (!opts.skipGithub) {
    console.log("\n[3/4] Pushing git tag & publishing GitHub Release...");
    ensureTagAtHead(tag);
    runSync("git", ["push", "origin", "HEAD"]);
    runSync("git", ["push", "origin", tag]);

    const tmpNotesDir = mkdtempSync(join(tmpdir(), "heinote-notes-"));
    const notesFile = join(tmpNotesDir, "notes.md");
    try {
      const notes = runCapture("node", ["scripts/gen-changelog.mjs", "--release-notes", tag, "--repo", `https://github.com/${slug}`]);
      writeFileSync(notesFile, notes, "utf8");
      const view = spawnSync("gh", ["release", "view", tag, "--repo", slug], { cwd: ROOT, stdio: "ignore" });
      if (view.status === 0) {
        runSync("gh", ["release", "upload", tag, ...releaseAssets, "--clobber", "--repo", slug]);
        const editArgs = ["release", "edit", tag, "--draft=false", "--latest", "--repo", slug];
        if (notes.trim()) editArgs.push("--notes-file", notesFile);
        runSync("gh", editArgs);
      } else {
        const createArgs = ["release", "create", tag, ...releaseAssets, "--title", tag, "--latest", "--repo", slug];
        if (notes.trim()) createArgs.push("--notes-file", notesFile);
        else createArgs.push("--generate-notes");
        runSync("gh", createArgs);
      }
    } finally {
      rmSync(tmpNotesDir, { recursive: true, force: true });
    }

    const cliView = spawnSync("gh", ["release", "view", "cli-assets", "--repo", slug], { cwd: ROOT, stdio: "ignore" });
    if (cliView.status === 0) {
      runSync("gh", ["release", "upload", "cli-assets", ...cliAssets, "--clobber", "--repo", slug]);
    } else {
      runSync("gh", [
        "release", "create", "cli-assets", ...cliAssets,
        "--title", "CLI Binary Assets (Internal)",
        "--notes", "仅供 HeiNote 服务端 /api/v1/cli/* 按需拉取的内部 CLI 二进制托管发布。",
        "--prerelease", "--latest=false", "--repo", slug,
      ]);
    }
    spawnSync("node", ["scripts/prune-cli-release-assets.mjs", "--repo", slug, "--release-tag", "cli-assets", "--keep", "40", "--keep-tag", tag], {
      cwd: ROOT,
      stdio: "inherit",
    });
  } else {
    console.log("\n[3/4] Skipping GitHub Release (--skip-github)");
  }

  // 4. Direct production deploy
  if (!opts.skipDeploy) {
    console.log("\n[4/4] Deploying runtime directly to production server...");
    const deployEnv = resolveDeployEnv();
    const hasSsh = Boolean(deployEnv.HEINOTE_DEPLOY_URL && deployEnv.HEINOTE_DEPLOY_SSH);
    const hasHttp = Boolean(deployEnv.HEINOTE_DEPLOY_URL && deployEnv.HEINOTE_DEPLOY_HANDLE && deployEnv.HEINOTE_DEPLOY_PASSWORD);
    if (!hasSsh && !hasHttp) {
      console.warn(
        "  ⚠ Skipping production deploy: set HEINOTE_DEPLOY_URL + HEINOTE_DEPLOY_SSH (or HANDLE/PASSWORD) in env, .env.release, or macOS Keychain.",
      );
    } else {
      runSync("node", ["scripts/deploy-update.mjs"], {
        env: {
          ...process.env,
          ...deployEnv,
          HEINOTE_EXPECTED_TAG: tag,
          HEINOTE_DEPLOY_ARCHIVE: join(RELEASE_DIR, `heinote-runtime-${tag}.tar.gz`),
        },
      });
    }
  } else {
    console.log("\n[4/4] Skipping production deploy (--skip-deploy)");
  }

  console.log(`\nDone! Released ${tag} in ${((Date.now() - startedAll) / 1000).toFixed(1)}s.`);
}

main().catch((error) => {
  console.error(`\nrelease-local failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
