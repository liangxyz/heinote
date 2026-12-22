import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream";
import type { Express, Request } from "express";
import { readBufferWithLimit } from "./rate-limit.ts";
import { fail } from "./store.ts";

const MAX_CLI_BINARY_BYTES = 50 * 1024 * 1024;
const SAFE_HOST_RE = /^[a-z0-9.-]+(?::\d{1,5})?$|^\[[0-9a-f:]+\](?::\d{1,5})?$/i;

export const CLI_PLATFORMS = [
  "darwin-arm64",
  "darwin-amd64",
  "linux-amd64",
  "linux-arm64",
  "windows-amd64",
  "windows-arm64",
] as const;

export type CliPlatform = (typeof CLI_PLATFORMS)[number];
const CLI_PLATFORM_SET = new Set<string>(CLI_PLATFORMS);

export interface CliDistributionOptions {
  dataDir: string;
  appVersion: string;
  repository?: string;
  publicUrl?: string;
  releaseBaseUrl?: string;
  localBinDir?: string;
  fetchImpl?: typeof fetch;
}

export function cliAssetName(tag: string, os: string, arch: string): string {
  const ext = os === "windows" ? ".exe" : "";
  return `heinote-cli-${tag}-${os}-${arch}${ext}`;
}

function normalizeTag(version: string): string {
  const clean = version.trim().replace(/^v/i, "");
  return clean ? `v${clean}` : "v0.0.0";
}

function normalizeVersion(version: string): string {
  return version.trim().replace(/^v/i, "") || "0.0.0";
}

function parseSha256Text(raw: string): string {
  const match = /\b([0-9a-fA-F]{64})\b/.exec(raw.trim());
  if (!match) throw new Error("SHA-256 校验文件内容无效。");
  return match[1].toLowerCase();
}

function sha256OfBuffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function validatePlatform(osRaw: unknown, archRaw: unknown): { os: string; arch: string; key: CliPlatform } {
  const os = typeof osRaw === "string" ? osRaw.trim().toLowerCase() : "";
  const arch = typeof archRaw === "string" ? archRaw.trim().toLowerCase() : "";
  const key = `${os}-${arch}`;
  if (!CLI_PLATFORM_SET.has(key)) {
    fail(400, `不支持的目标平台：${os || "?"}/${arch || "?"}（支持：${CLI_PLATFORMS.join(", ")}）。`, "unsupported_platform");
  }
  return { os, arch, key: key as CliPlatform };
}

function requestOrigin(req: Request, publicUrl?: string): string {
  if (publicUrl) return publicUrl.replace(/\/+$/, "");
  const host = (req.get("host") ?? "").trim();
  const proto = req.protocol === "https" ? "https" : "http";
  if (host && SAFE_HOST_RE.test(host)) {
    return `${proto}://${host}`;
  }
  return "http://localhost:3000";
}

function renderInstallSh(siteOrigin: string): string {
  return `#!/bin/sh
set -eu

SITE="\${HEINOTE_URL:-${siteOrigin}}"
SITE="\${SITE%/}"
BIN_DIR="\${HEINOTE_BIN_DIR:-$HOME/.local/bin}"

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
case "$OS" in
  darwin|linux) ;;
  *) echo "heinote: 不支持的操作系统: $OS" >&2; exit 1 ;;
esac

RAW_ARCH="$(uname -m)"
case "$RAW_ARCH" in
  x86_64|amd64) ARCH="amd64" ;;
  arm64|aarch64) ARCH="arm64" ;;
  *) echo "heinote: 不支持的 CPU 架构: $RAW_ARCH" >&2; exit 1 ;;
esac

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

MANIFEST_JSON="$(curl -fsSL "$SITE/api/v1/cli/manifest?os=$OS&arch=$ARCH")"
EXPECTED_SHA="$(printf '%s' "$MANIFEST_JSON" | sed -n 's/.*"sha256"[[:space:]]*:[[:space:]]*"\\([0-9a-fA-F]\\{64\\}\\)".*/\\1/p' | head -n 1)"
VERSION="$(printf '%s' "$MANIFEST_JSON" | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' | head -n 1)"

if [ -z "$EXPECTED_SHA" ]; then
  echo "heinote: 无法从 $SITE 获取校验信息（$OS/$ARCH）。" >&2
  exit 1
fi

echo "正在从 $SITE 下载 heinote v\${VERSION:-latest} ($OS/$ARCH)..." >&2
TMP_BIN="$TMP_DIR/heinote"
curl -fsSL "$SITE/api/v1/cli/download?os=$OS&arch=$ARCH" -o "$TMP_BIN"

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SHA="$(sha256sum "$TMP_BIN" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL_SHA="$(shasum -a 256 "$TMP_BIN" | awk '{print $1}')"
else
  echo "heinote: 未找到 sha256sum 或 shasum，跳过本地哈希校验。" >&2
  ACTUAL_SHA="$EXPECTED_SHA"
fi

if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  echo "heinote: SHA-256 校验失败（期望 $EXPECTED_SHA，实际 $ACTUAL_SHA）。" >&2
  exit 1
fi

mkdir -p "$BIN_DIR"
chmod +x "$TMP_BIN"
mv -f "$TMP_BIN" "$BIN_DIR/heinote"

"$BIN_DIR/heinote" config --url "$SITE" >/dev/null 2>&1 || true

echo "已安装 heinote 到 $BIN_DIR/heinote" >&2
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) echo "提示：请将 $BIN_DIR 加入 PATH，例如：export PATH=\\"$BIN_DIR:$PATH\\"" >&2 ;;
esac
echo "下一步：运行 heinote auth-request --name \\"MyAgent\\" 申请访问令牌。" >&2
`;
}

function renderInstallPs1(siteOrigin: string): string {
  return `$ErrorActionPreference = "Stop"
$Site = if ($env:HEINOTE_URL) { $env:HEINOTE_URL.TrimEnd("/") } else { "${siteOrigin}" }
$BinDir = if ($env:HEINOTE_BIN_DIR) { $env:HEINOTE_BIN_DIR } else { Join-Path $env:LOCALAPPDATA "heinote" }

$Arch = switch ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture) {
  "X64"   { "amd64" }
  "Arm64" { "arm64" }
  default { throw "Unsupported architecture" }
}

$Manifest = Invoke-RestMethod -Uri "$Site/api/v1/cli/manifest?os=windows&arch=$Arch"
if (-not $Manifest.sha256) { throw "Missing sha256 in CLI manifest" }

New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
$TmpBin = Join-Path $BinDir ("heinote-" + [System.Guid]::NewGuid().ToString("N") + ".exe.tmp")
$Target = Join-Path $BinDir "heinote.exe"

Write-Host "正在从 $Site 下载 heinote v$($Manifest.version) (windows/$Arch)..."
Invoke-WebRequest -Uri "$Site/api/v1/cli/download?os=windows&arch=$Arch" -OutFile $TmpBin

$Actual = (Get-FileHash -Path $TmpBin -Algorithm SHA256).Hash.ToLowerInvariant()
if ($Actual -ne $Manifest.sha256.ToLowerInvariant()) {
  Remove-Item -Force $TmpBin -ErrorAction SilentlyContinue
  throw "SHA-256 mismatch: expected $($Manifest.sha256), got $Actual"
}

if (Test-Path $Target) {
  Move-Item -Force $Target "$Target.old" -ErrorAction SilentlyContinue
}
Move-Item -Force $TmpBin $Target
& $Target config --url $Site | Out-Null

$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not $UserPath -or ($UserPath -split ";") -notcontains $BinDir) {
  $NextPath = if ($UserPath) { "$UserPath;$BinDir" } else { $BinDir }
  [Environment]::SetEnvironmentVariable("Path", $NextPath, "User")
  Write-Host "已将 $BinDir 加入用户 PATH（重开终端后生效）。"
}
Write-Host "已安装 heinote.exe 到 $Target"
`;
}

export function pruneOldCliCache(dataDir: string, currentVersion: string): number {
  const cacheRoot = join(resolve(dataDir), "cli-cache");
  if (!existsSync(cacheRoot)) return 0;
  const keepTag = normalizeTag(currentVersion);
  let removed = 0;
  for (const entry of readdirSync(cacheRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name === keepTag) continue;
    try {
      rmSync(join(cacheRoot, entry.name), { recursive: true, force: true });
      removed += 1;
    } catch {
      /* best-effort cleanup */
    }
  }
  return removed;
}

export const CLI_ASSETS_RELEASE_TAG = "cli-assets";

export function resolveCliUpstreamBases(
  options: Pick<CliDistributionOptions, "releaseBaseUrl" | "repository">,
  tag: string,
  envBaseUrl = process.env.CLI_RELEASE_BASE_URL,
): string[] {
  const rawExplicit = options.releaseBaseUrl !== undefined ? options.releaseBaseUrl : (envBaseUrl ?? "");
  const explicit = rawExplicit.trim().replace(/\/+$/, "");
  if (explicit) return [explicit];
  const repo = options.repository?.trim().replace(/\/+$/, "") ?? "";
  if (!repo) return [];
  return [
    `${repo}/releases/download/${CLI_ASSETS_RELEASE_TAG}`,
    `${repo}/releases/download/${tag}`,
  ];
}

/** ITEM-82: Server-cached proxy distribution for cross-platform Go `heinote` CLI
 *  binaries. Binaries live on the dedicated `cli-assets` GitHub Release (falling
 *  back to versioned `<tag>` releases for older tags) so `heinote-runtime` and
 *  user-facing desktop releases stay uncluttered; assets are fetched on-demand
 *  with single-flight deduplication + strict SHA-256 verification into
 *  `DATA_DIR/cli-cache/<tag>/`. */
export function attachCliDistribution(app: Express, options: CliDistributionOptions): void {
  const version = normalizeVersion(options.appVersion);
  const tag = normalizeTag(version);
  const cacheDir = join(resolve(options.dataDir), "cli-cache", tag);
  const fetchImpl = options.fetchImpl ?? fetch;

  const localBinDir = options.localBinDir ?? process.env.CLI_LOCAL_BIN_DIR?.trim() ?? "";
  const upstreamBases = resolveCliUpstreamBases(options, tag);

  const fetchUpstreamAsset = async (
    filename: string,
    timeoutMs: number,
    kindLabel: string,
  ): Promise<globalThis.Response> => {
    if (upstreamBases.length === 0) {
      fail(503, "服务端未配置 CLI 发布源（CLI_RELEASE_BASE_URL 或 repository）。", "cli_unavailable");
    }
    const missingAsset = filename.replace(/\.sha256$/, "");
    for (const base of upstreamBases) {
      const url = `${base}/${encodeURIComponent(filename)}`;
      let res: globalThis.Response;
      try {
        res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
      } catch (err) {
        fail(502, `无法从上游获取${kindLabel}：${err instanceof Error ? err.message : String(err)}`, "cli_upstream_failed");
      }
      if (res.status === 404) {
        await res.body?.cancel?.().catch(() => {});
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        fail(502, `上游返回 HTTP ${res.status}，无法获取${kindLabel}。`, "cli_upstream_failed");
      }
      return res;
    }
    fail(404, `当前版本 ${tag} 尚未发布该平台的 CLI 二进制（${missingAsset}）。`, "cli_asset_not_found");
  };

  const inFlightSha = new Map<string, Promise<string>>();
  const inFlightBin = new Map<string, Promise<{ binPath: string; sha256: string; size: number }>>();
  const localShaMemo = new Map<string, { size: number; mtimeMs: number; sha256: string }>();

  const localCandidate = (asset: string): { binPath: string; shaPath: string } | null => {
    if (!localBinDir) return null;
    const base = resolve(localBinDir);
    const binPath = join(base, asset);
    const shaPath = join(base, `${asset}.sha256`);
    if (existsSync(binPath)) {
      return { binPath, shaPath };
    }
    return null;
  };

  const resolveLocalBinary = (local: { binPath: string; shaPath: string }): { binPath: string; sha256: string; size: number } => {
    const stat = statSync(local.binPath);
    if (existsSync(local.shaPath)) {
      return {
        binPath: local.binPath,
        sha256: parseSha256Text(readFileSync(local.shaPath, "utf8")),
        size: stat.size,
      };
    }
    const cached = localShaMemo.get(local.binPath);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      return { binPath: local.binPath, sha256: cached.sha256, size: stat.size };
    }
    const sha256 = sha256OfBuffer(readFileSync(local.binPath));
    localShaMemo.set(local.binPath, { size: stat.size, mtimeMs: stat.mtimeMs, sha256 });
    return { binPath: local.binPath, sha256, size: stat.size };
  };

  const resolveSha256 = async (asset: string): Promise<string> => {
    // 1. Explicit local dir override (bundled desktop CLI / dev / airgapped / tests)
    const local = localCandidate(asset);
    if (local) {
      return resolveLocalBinary(local).sha256;
    }

    // 2. Cached .sha256 on disk
    const cachedSha = join(cacheDir, `${asset}.sha256`);
    if (existsSync(cachedSha)) {
      try {
        return parseSha256Text(readFileSync(cachedSha, "utf8"));
      } catch {
        /* refetch if corrupted */
      }
    }

    // 3. Single-flight fetch from upstream release
    let inflight = inFlightSha.get(asset);
    if (!inflight) {
      inflight = (async () => {
        const res = await fetchUpstreamAsset(`${asset}.sha256`, 20_000, "CLI 校验文件");
        const parsed = parseSha256Text(await res.text());
        mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
        const tmp = `${cachedSha}.tmp-${Date.now()}`;
        writeFileSync(tmp, `${parsed}  ${asset}\n`, "utf8");
        renameSync(tmp, cachedSha);
        return parsed;
      })().finally(() => {
        inFlightSha.delete(asset);
      });
      inFlightSha.set(asset, inflight);
    }
    return inflight;
  };

  const ensureBinaryCached = async (asset: string): Promise<{ binPath: string; sha256: string; size: number }> => {
    // 1. Explicit local dir override (bundled desktop CLI / dev / airgapped / tests)
    const local = localCandidate(asset);
    if (local) {
      return resolveLocalBinary(local);
    }

    // 2. Disk cache hit
    const cachedBin = join(cacheDir, asset);
    const cachedSha = join(cacheDir, `${asset}.sha256`);
    if (existsSync(cachedBin) && existsSync(cachedSha)) {
      try {
        const expected = parseSha256Text(readFileSync(cachedSha, "utf8"));
        const stat = statSync(cachedBin);
        if (stat.size > 0) {
          return { binPath: cachedBin, sha256: expected, size: stat.size };
        }
      } catch {
        /* refetch if corrupted */
      }
    }

    // 3. Single-flight download + strict SHA-256 verification + atomic persist
    let inflight = inFlightBin.get(asset);
    if (!inflight) {
      inflight = (async () => {
        const expectedSha = await resolveSha256(asset);
        const res = await fetchUpstreamAsset(asset, 120_000, "CLI 二进制");
        let buf: Buffer;
        try {
          buf = await readBufferWithLimit(res, MAX_CLI_BINARY_BYTES);
        } catch (err) {
          fail(502, `上游 CLI 二进制下载异常：${err instanceof Error ? err.message : String(err)}`, "cli_upstream_failed");
        }
        const actualSha = sha256OfBuffer(buf);
        if (actualSha !== expectedSha) {
          fail(502, `上游 CLI 二进制 SHA-256 校验不匹配（期望 ${expectedSha}，实际 ${actualSha}）。`, "cli_checksum_mismatch");
        }
        mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
        const tmpBin = `${cachedBin}.tmp-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
        writeFileSync(tmpBin, buf, { mode: 0o755 });
        renameSync(tmpBin, cachedBin);
        if (!existsSync(cachedSha)) {
          const tmpSha = `${cachedSha}.tmp-${Date.now()}`;
          writeFileSync(tmpSha, `${expectedSha}  ${asset}\n`, "utf8");
          renameSync(tmpSha, cachedSha);
        }
        return { binPath: cachedBin, sha256: expectedSha, size: buf.length };
      })().finally(() => {
        inFlightBin.delete(asset);
      });
      inFlightBin.set(asset, inflight);
    }
    return inflight;
  };

  app.get("/api/v1/cli/manifest", async (req, res, next) => {
    try {
      const hasTarget = typeof req.query.os === "string" || typeof req.query.arch === "string";
      if (!hasTarget) {
        res.set("Cache-Control", "no-cache");
        res.json({
          name: "heinote",
          version,
          tag,
          platforms: [...CLI_PLATFORMS],
          installShUrl: "/api/v1/cli/install.sh",
          installPs1Url: "/api/v1/cli/install.ps1",
        });
        return;
      }
      const { os, arch } = validatePlatform(req.query.os, req.query.arch);
      const asset = cliAssetName(tag, os, arch);
      const sha256 = await resolveSha256(asset);
      res.set("Cache-Control", "no-cache");
      res.json({
        name: "heinote",
        version,
        tag,
        os,
        arch,
        assetName: asset,
        sha256,
        downloadUrl: `/api/v1/cli/download?os=${encodeURIComponent(os)}&arch=${encodeURIComponent(arch)}`,
        platforms: [...CLI_PLATFORMS],
      });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/cli/download", async (req, res, next) => {
    try {
      const { os, arch } = validatePlatform(req.query.os, req.query.arch);
      const asset = cliAssetName(tag, os, arch);
      const cached = await ensureBinaryCached(asset);
      const etag = `"${cached.sha256}"`;
      res.set({
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${asset}"`,
        "Content-Length": String(cached.size),
        "Cache-Control": "public, max-age=86400",
        "ETag": etag,
        "X-HeiNote-CLI-Version": version,
        "X-HeiNote-CLI-SHA256": cached.sha256,
      });
      if (req.headers["if-none-match"] === etag) {
        res.status(304).end();
        return;
      }
      pipeline(createReadStream(cached.binPath), res, (err) => {
        if (err) res.destroy(err);
      });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/cli/install.sh", (req, res) => {
    const origin = requestOrigin(req, options.publicUrl);
    res.set({
      "Content-Type": "text/x-shellscript; charset=utf-8",
      "Cache-Control": "no-cache",
    });
    res.send(renderInstallSh(origin));
  });

  app.get("/api/v1/cli/install.ps1", (req, res) => {
    const origin = requestOrigin(req, options.publicUrl);
    res.set({
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-cache",
    });
    res.send(renderInstallPs1(origin));
  });
}
