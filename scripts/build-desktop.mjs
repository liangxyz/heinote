#!/usr/bin/env node
/**
 * Builds HeiNote desktop installer bundles for Windows (x64) and macOS (arm64 / x64).
 *
 * Output under release/:
 *   - darwin-arm64 / darwin-x64:
 *       HeiNote-<tag>-macos-<arch>.dmg (+ .sha256)
 *   - win-x64:
 *       HeiNote-<tag>-win-x64.zip (+ .sha256)
 *       HeiNote-Setup-<tag>-win-x64.exe (+ .sha256)   [via NSIS makensis (cross-platform) or Inno Setup ISCC]
 *
 * Usage:
 *   node scripts/build-desktop.mjs --target darwin-arm64 [--tag v0.1.85] [--use-local-node] [--skip-client-build]
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DESKTOP_DIR = join(ROOT, "desktop");
const CLI_DIR = join(ROOT, "cli");
const RELEASE_DIR = join(ROOT, "release");
const CACHE_DIR = join(ROOT, ".cache", "node-runtime");

const TARGETS = {
  "darwin-arm64": { goos: "darwin", goarch: "arm64", nodeDist: "darwin-arm64", archiveExt: "tar.gz", nodeBinName: "node" },
  "darwin-x64": { goos: "darwin", goarch: "amd64", nodeDist: "darwin-x64", archiveExt: "tar.gz", nodeBinName: "node" },
  "win-x64": { goos: "windows", goarch: "amd64", nodeDist: "win-x64", archiveExt: "zip", nodeBinName: "node.exe" },
};

function defaultTargetForHost() {
  if (process.platform === "darwin") return process.arch === "arm64" ? "darwin-arm64" : "darwin-x64";
  if (process.platform === "win32") return "win-x64";
  return "win-x64";
}

function parseArgs(argv) {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  let target = defaultTargetForHost();
  let tag = `v${pkg.version}`;
  let useLocalNode = false;
  let skipClientBuild = false;
  let appBundlePath = null;
  let cliBinPath = null;
  let nodeVersion = process.env.HEINOTE_NODE_VERSION || process.version;
  let outDir = RELEASE_DIR;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target" && argv[i + 1]) target = argv[++i];
    else if (arg === "--tag" && argv[i + 1]) tag = argv[++i];
    else if (arg === "--node-version" && argv[i + 1]) nodeVersion = argv[++i];
    else if (arg === "--out" && argv[i + 1]) outDir = resolve(argv[++i]);
    else if (arg === "--app-bundle" && argv[i + 1]) appBundlePath = resolve(argv[++i]);
    else if (arg === "--cli-bin" && argv[i + 1]) cliBinPath = resolve(argv[++i]);
    else if (arg === "--use-local-node") useLocalNode = true;
    else if (arg === "--skip-client-build") skipClientBuild = true;
    else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  if (!TARGETS[target]) {
    console.error(`Unsupported --target "${target}". Supported: ${Object.keys(TARGETS).join(", ")}`);
    process.exit(2);
  }
  if (!nodeVersion.startsWith("v")) nodeVersion = `v${nodeVersion}`;
  return { target, tag, version: tag.replace(/^v/i, ""), useLocalNode, skipClientBuild, appBundlePath, cliBinPath, nodeVersion, outDir };
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: "inherit", ...opts });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed with exit code ${res.status}`);
  }
}

function writeSha256(filePath) {
  const digest = createHash("sha256").update(readFileSync(filePath)).digest("hex");
  const name = filePath.split(/[\\/]/).pop();
  writeFileSync(`${filePath}.sha256`, `${digest}  ${name}\n`, "utf8");
  return digest;
}

function hostMatchesTarget(target) {
  return (
    (target === "darwin-arm64" && process.platform === "darwin" && process.arch === "arm64")
    || (target === "darwin-x64" && process.platform === "darwin" && process.arch === "x64")
    || (target === "win-x64" && process.platform === "win32" && process.arch === "x64")
  );
}

async function resolveNodeBinary({ target, nodeVersion, useLocalNode }) {
  const spec = TARGETS[target];
  if (useLocalNode && hostMatchesTarget(target)) {
    console.log(`Using host Node binary: ${process.execPath}`);
    return process.execPath;
  }

  mkdirSync(CACHE_DIR, { recursive: true });
  const cachedBin = join(CACHE_DIR, `${nodeVersion}-${spec.nodeDist}-${spec.nodeBinName}`);
  if (existsSync(cachedBin)) {
    console.log(`Using cached Node runtime: ${cachedBin}`);
    return cachedBin;
  }

  const baseName = `node-${nodeVersion}-${spec.nodeDist}`;
  const archiveName = `${baseName}.${spec.archiveExt}`;
  const baseUrl = (process.env.HEINOTE_NODE_MIRROR || "https://nodejs.org/dist").replace(/\/+$/, "");
  const shasumsUrl = `${baseUrl}/${nodeVersion}/SHASUMS256.txt`;
  const archiveUrl = `${baseUrl}/${nodeVersion}/${archiveName}`;

  console.log(`Fetching ${archiveUrl} ...`);
  const shasumsResp = await fetch(shasumsUrl);
  if (!shasumsResp.ok) {
    throw new Error(`Failed to fetch ${shasumsUrl}: HTTP ${shasumsResp.status}`);
  }
  const shasumsText = await shasumsResp.text();
  const expectedLine = shasumsText
    .split(/\r?\n/)
    .find((line) => line.trim().endsWith(` ${archiveName}`) || line.trim().endsWith(`  ${archiveName}`));
  if (!expectedLine) {
    throw new Error(`Checksum for ${archiveName} not found in SHASUMS256.txt`);
  }
  const expectedSha = expectedLine.trim().split(/\s+/)[0].toLowerCase();

  const resp = await fetch(archiveUrl);
  if (!resp.ok) {
    throw new Error(`Failed to download ${archiveUrl}: HTTP ${resp.status}`);
  }
  const archiveBuf = Buffer.from(await resp.arrayBuffer());
  const actualSha = createHash("sha256").update(archiveBuf).digest("hex").toLowerCase();
  if (actualSha !== expectedSha) {
    throw new Error(`SHA-256 mismatch for ${archiveName}: expected ${expectedSha}, got ${actualSha}`);
  }

  const tmp = mkdtempSync(join(tmpdir(), "heinote-node-extract-"));
  try {
    const archivePath = join(tmp, archiveName);
    writeFileSync(archivePath, archiveBuf);
    if (spec.archiveExt === "tar.gz") {
      run("tar", ["-xzf", archivePath, "-C", tmp, `${baseName}/bin/node`]);
      cpSync(join(tmp, baseName, "bin", "node"), cachedBin);
      chmodSync(cachedBin, 0o755);
    } else {
      if (process.platform === "win32") {
        run("powershell", [
          "-NoProfile",
          "-Command",
          `Expand-Archive -Path '${archivePath}' -DestinationPath '${tmp}' -Force`,
        ]);
      } else {
        run("unzip", ["-q", archivePath, `${baseName}/node.exe`, "-d", tmp]);
      }
      cpSync(join(tmp, baseName, "node.exe"), cachedBin);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return cachedBin;
}

function buildGoLauncher({ target, version, outBinary }) {
  const spec = TARGETS[target];
  const ldflags = spec.goos === "windows"
    ? `-H=windowsgui -s -w -X main.Version=${version}`
    : `-s -w -X main.Version=${version}`;
  const env = {
    ...process.env,
    GOOS: spec.goos,
    GOARCH: spec.goarch,
  };
  if (spec.goos === "windows") {
    env.CGO_ENABLED = "0";
  } else if (spec.goos === "darwin") {
    env.CGO_ENABLED = "1";
    const clangArch = spec.goarch === "amd64" ? "x86_64" : "arm64";
    env.CGO_CFLAGS = `${env.CGO_CFLAGS ? `${env.CGO_CFLAGS} ` : ""}-arch ${clangArch}`;
    env.CGO_LDFLAGS = `${env.CGO_LDFLAGS ? `${env.CGO_LDFLAGS} ` : ""}-arch ${clangArch}`;
  }
  run("go", ["build", "-tags", "production", "-trimpath", "-ldflags", ldflags, "-o", outBinary, "."], {
    cwd: DESKTOP_DIR,
    env,
  });
}

function buildGoCli({ target, tag, version, outDir }) {
  const spec = TARGETS[target];
  const ext = spec.goos === "windows" ? ".exe" : "";
  const assetName = `heinote-cli-${tag}-${spec.goos}-${spec.goarch}${ext}`;
  mkdirSync(outDir, { recursive: true });
  const outBinary = join(outDir, assetName);
  run(
    "go",
    ["build", "-trimpath", "-ldflags", `-s -w -X main.Version=${version}`, "-o", outBinary, "."],
    {
      cwd: CLI_DIR,
      env: {
        ...process.env,
        CGO_ENABLED: "0",
        GOOS: spec.goos,
        GOARCH: spec.goarch,
      },
    },
  );
  if (spec.goos !== "windows") {
    chmodSync(outBinary, 0o755);
  }
  // Intentionally omit a static .sha256 file here: macOS ad-hoc `codesign --deep`
  // mutates Mach-O binaries inside Contents/Resources/, and server/cli-distribution.ts
  // hashes the exact on-disk binary bytes directly (cached by size + mtime).
  console.log(`Bundled host CLI binary: ${assetName}`);
  return outBinary;
}

function generateMacIcns(outIcnsPath) {
  const iconset = mkdtempSync(join(tmpdir(), "heinote-iconset-"));
  const dir = join(iconset, "AppIcon.iconset");
  mkdirSync(dir, { recursive: true });
  // Use the Apple HIG padded icon (80.5% body + transparent safe margin) so
  // Finder, Applications, and the macOS Dock match native app icon sizing.
  const sourceIcon = join(DESKTOP_DIR, "assets", "appicon_macos.png");
  try {
    const entries = [
      [16, "icon_16x16.png"],
      [32, "icon_16x16@2x.png"],
      [32, "icon_32x32.png"],
      [64, "icon_32x32@2x.png"],
      [128, "icon_128x128.png"],
      [256, "icon_128x128@2x.png"],
      [256, "icon_256x256.png"],
      [512, "icon_256x256@2x.png"],
      [512, "icon_512x512.png"],
      [1024, "icon_512x512@2x.png"],
    ];
    for (const [size, dst] of entries) {
      run("sips", ["-z", String(size), String(size), sourceIcon, "--out", join(dir, dst)], {
        stdio: "ignore",
      });
    }
    run("iconutil", ["-c", "icns", dir, "-o", outIcnsPath]);
  } finally {
    rmSync(iconset, { recursive: true, force: true });
  }
}

function findMakensis() {
  const candidates = [
    process.env.MAKENSIS_PATH,
    process.platform === "win32" ? "makensis.exe" : "makensis",
    "/opt/homebrew/bin/makensis",
    "/usr/local/bin/makensis",
    "/usr/bin/makensis",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate === "makensis" || candidate === "makensis.exe") {
      const check = spawnSync(process.platform === "win32" ? "where" : "which", [candidate], { encoding: "utf8" });
      if (check.status === 0 && check.stdout.trim()) return check.stdout.trim().split(/\r?\n/)[0];
    } else if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function findISCC() {
  const candidates = [
    process.env.ISCC_PATH,
    "ISCC.exe",
    "C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe",
    "C:\\Program Files\\Inno Setup 6\\ISCC.exe",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate === "ISCC.exe") {
      const check = spawnSync("where", ["ISCC.exe"], { encoding: "utf8" });
      if (check.status === 0 && check.stdout.trim()) return check.stdout.trim().split(/\r?\n/)[0];
    } else if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function buildMacInstaller({ target, tag, version, nodeBin, appBundleDir, outDir }) {
  if (process.platform !== "darwin") {
    throw new Error(`Building ${target} (.app + .dmg) requires macOS.`);
  }
  const archLabel = target === "darwin-arm64" ? "arm64" : "x64";
  const stage = mkdtempSync(join(tmpdir(), `heinote-mac-${archLabel}-`));
  try {
    const appPath = join(stage, "HeiNote.app");
    const macosDir = join(appPath, "Contents", "MacOS");
    const resourcesDir = join(appPath, "Contents", "Resources");
    mkdirSync(macosDir, { recursive: true });
    mkdirSync(join(resourcesDir, "runtime"), { recursive: true });

    const launcherBin = join(macosDir, "HeiNote");
    buildGoLauncher({ target, version, outBinary: launcherBin });
    chmodSync(launcherBin, 0o755);

    cpSync(nodeBin, join(resourcesDir, "runtime", "node"));
    chmodSync(join(resourcesDir, "runtime", "node"), 0o755);
    cpSync(appBundleDir, join(resourcesDir, "app"), { recursive: true });

    generateMacIcns(join(resourcesDir, "AppIcon.icns"));
    const plistTmpl = readFileSync(join(DESKTOP_DIR, "packaging", "Info.plist.tmpl"), "utf8");
    writeFileSync(
      join(appPath, "Contents", "Info.plist"),
      plistTmpl.replaceAll("__VERSION__", version),
      "utf8",
    );

    // Ad-hoc sign locally so Apple Silicon macOS accepts the assembled bundle without corrupt-signature errors.
    run("codesign", ["--force", "--deep", "--sign", "-", appPath]);

    // Stage DMG layout with Applications symlink.
    const dmgStage = join(stage, "dmg-root");
    mkdirSync(dmgStage, { recursive: true });
    cpSync(appPath, join(dmgStage, "HeiNote.app"), { recursive: true });
    symlinkSync("/Applications", join(dmgStage, "Applications"));

    mkdirSync(outDir, { recursive: true });
    const dmgPath = join(outDir, `HeiNote-${tag}-macos-${archLabel}.dmg`);
    rmSync(dmgPath, { force: true });
    run("hdiutil", [
      "create",
      "-volname", "HeiNote",
      "-srcfolder", dmgStage,
      "-ov",
      "-format", "UDZO",
      dmgPath,
    ]);
    const sha = writeSha256(dmgPath);
    console.log(`\nBuilt macOS DMG: ${dmgPath}`);
    console.log(`SHA-256: ${sha}`);
    return [dmgPath, `${dmgPath}.sha256`];
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function buildWindowsInstaller({ target, tag, version, nodeBin, appBundleDir, outDir }) {
  const stage = mkdtempSync(join(tmpdir(), "heinote-win-x64-"));
  try {
    const payloadDir = join(stage, "HeiNote");
    mkdirSync(join(payloadDir, "runtime"), { recursive: true });

    buildGoLauncher({ target, version, outBinary: join(payloadDir, "HeiNote.exe") });
    cpSync(nodeBin, join(payloadDir, "runtime", "node.exe"));
    cpSync(appBundleDir, join(payloadDir, "app"), { recursive: true });
    cpSync(join(DESKTOP_DIR, "assets", "tray.ico"), join(payloadDir, "heinote.ico"));

    mkdirSync(outDir, { recursive: true });
    const outputs = [];

    // 1. Always produce a portable zip archive (works without admin rights).
    const zipPath = join(outDir, `HeiNote-${tag}-win-x64.zip`);
    rmSync(zipPath, { force: true });
    if (process.platform === "win32") {
      run("powershell", [
        "-NoProfile",
        "-Command",
        `Compress-Archive -Path '${payloadDir}' -DestinationPath '${zipPath}' -Force`,
      ]);
    } else {
      run("zip", ["-rq", zipPath, "HeiNote"], { cwd: stage });
    }
    const zipSha = writeSha256(zipPath);
    console.log(`\nBuilt Windows portable ZIP: ${zipPath}`);
    console.log(`SHA-256: ${zipSha}`);
    outputs.push(zipPath, `${zipPath}.sha256`);

    // 2. Produce Windows Setup .exe installer: prefer cross-platform NSIS (`makensis`,
    //    works natively on macOS/Linux/Windows), falling back to Inno Setup (`ISCC.exe`) on Windows.
    const setupBase = `HeiNote-Setup-${tag}-win-x64`;
    const setupPath = join(outDir, `${setupBase}.exe`);
    const makensis = findMakensis();
    const iscc = !makensis && process.platform === "win32" ? findISCC() : null;
    if (makensis) {
      rmSync(setupPath, { force: true });
      const flagPrefix = process.platform === "win32" ? "/" : "-";
      const defFlag = `${flagPrefix}D`;
      const hasUtf8Locale = /utf-?8/i.test(process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || "");
      const nsisEnv = process.platform !== "win32" && !hasUtf8Locale
        ? { ...process.env, LC_CTYPE: "en_US.UTF-8" }
        : process.env;
      run(makensis, [
        `${flagPrefix}INPUTCHARSET`, "UTF8",
        `${defFlag}APP_VERSION=${version}`,
        `${defFlag}STAGE_DIR=${payloadDir}`,
        `${defFlag}OUT_FILE=${setupPath}`,
        `${defFlag}ICON_FILE=${join(DESKTOP_DIR, "assets", "tray.ico")}`,
        join(DESKTOP_DIR, "packaging", "heinote.nsi"),
      ], { env: nsisEnv });
      const exeSha = writeSha256(setupPath);
      console.log(`Built Windows Setup EXE (NSIS): ${setupPath}`);
      console.log(`SHA-256: ${exeSha}`);
      outputs.push(setupPath, `${setupPath}.sha256`);
    } else if (iscc) {
      rmSync(setupPath, { force: true });
      run(iscc, [
        `/DAppVersion=${version}`,
        `/DStageDir=${payloadDir}`,
        `/DOutDir=${outDir}`,
        `/DOutBase=${setupBase}`,
        `/DIconFile=${join(DESKTOP_DIR, "assets", "tray.ico")}`,
        join(DESKTOP_DIR, "packaging", "heinote.iss"),
      ]);
      const exeSha = writeSha256(setupPath);
      console.log(`Built Windows Setup EXE (Inno Setup): ${setupPath}`);
      console.log(`SHA-256: ${exeSha}`);
      outputs.push(setupPath, `${setupPath}.sha256`);
    } else {
      console.log("Neither makensis (NSIS) nor ISCC.exe (Inno Setup) found; skipped .exe installer (portable .zip built).");
    }
    return outputs;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function prepareAppBundle({ appBundlePath, outDir, tag, skipClientBuild }) {
  if (!appBundlePath) {
    const { buildServerBundle } = await import("./build-server-bundle.mjs");
    return buildServerBundle({ outDir, tag, skipClientBuild });
  }
  if (!existsSync(appBundlePath)) {
    throw new Error(`Prebuilt --app-bundle not found: ${appBundlePath}`);
  }
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  if (statSync(appBundlePath).isDirectory()) {
    cpSync(appBundlePath, outDir, { recursive: true });
  } else {
    // Stream the tarball via stdin into `cwd: outDir` so neither `-f` nor `-C`
    // ever passes a Windows drive path ("C:\..." / "D:\...") to Git Bash GNU tar.
    const fd = openSync(appBundlePath, "r");
    try {
      const res = spawnSync("tar", ["-xz"], {
        cwd: outDir,
        stdio: [fd, "inherit", "inherit"],
      });
      if (res.error) throw res.error;
      if (res.status !== 0) {
        throw new Error(`tar -xz < ${appBundlePath} failed with exit code ${res.status}`);
      }
    } finally {
      closeSync(fd);
    }
  }
  console.log(`Using prebuilt app bundle: ${appBundlePath}`);
  return outDir;
}

function stagePrebuiltCli({ target, tag, cliBinPath, outDir }) {
  if (!existsSync(cliBinPath)) {
    throw new Error(`Prebuilt --cli-bin not found: ${cliBinPath}`);
  }
  const spec = TARGETS[target];
  const ext = spec.goos === "windows" ? ".exe" : "";
  const assetName = `heinote-cli-${tag}-${spec.goos}-${spec.goarch}${ext}`;
  mkdirSync(outDir, { recursive: true });
  const outBinary = join(outDir, assetName);
  cpSync(cliBinPath, outBinary);
  if (spec.goos !== "windows") chmodSync(outBinary, 0o755);
  console.log(`Bundled prebuilt CLI binary: ${assetName}`);
  return outBinary;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const workDir = mkdtempSync(join(tmpdir(), "heinote-desktop-build-"));
  try {
    const appBundleDir = join(workDir, "app");
    await prepareAppBundle({
      appBundlePath: args.appBundlePath,
      outDir: appBundleDir,
      tag: args.tag,
      skipClientBuild: args.skipClientBuild,
    });
    if (args.cliBinPath) {
      stagePrebuiltCli({ target: args.target, tag: args.tag, cliBinPath: args.cliBinPath, outDir: join(appBundleDir, "cli") });
    } else {
      buildGoCli({ target: args.target, tag: args.tag, version: args.version, outDir: join(appBundleDir, "cli") });
    }
    const nodeBin = await resolveNodeBinary(args);

    if (args.target.startsWith("darwin-")) {
      await buildMacInstaller({ ...args, nodeBin, appBundleDir });
    } else {
      await buildWindowsInstaller({ ...args, nodeBin, appBundleDir });
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
