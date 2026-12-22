import { createHash } from "node:crypto";
import { createWriteStream, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Express, Request, Response } from "express";
import type { ActivityTracker } from "./admin.ts";
import type { Backups } from "./backups.ts";
import type { createDesktopStorageBridge } from "./desktop-storage.ts";
import type { createDesktopUpdateBridge } from "./desktop-update.ts";
import { importActive } from "./import.ts";
import { fail, HttpError, type Actor } from "./store.ts";
import { applyUpdate, applyUploadedUpdate, checkUpdate, updateStatus, validateUploadHeaders, type UpdateConfig } from "./update.ts";
import { versionsDir } from "./update-core.ts";

const text = (value: unknown) => (typeof value === "string" ? value : "");

export interface UpdateRoutesDeps {
  admin: (req: Request) => Actor;
  tracker: ActivityTracker;
  appVersion: string;
  dataDir: string;
  updateConfig: UpdateConfig;
  desktopUpdate: ReturnType<typeof createDesktopUpdateBridge>;
  desktopStorage: ReturnType<typeof createDesktopStorageBridge>;
  backups: Backups;
  getServerPort: () => number;
}

async function streamUpdateUpload(req: Request, archivePath: string, maxBytes: number): Promise<{ total: number; sha256: string }> {
  let total = 0;
  const sha = createHash("sha256");
  const out = createWriteStream(archivePath, { mode: 0o600 });
  await new Promise<void>((resolveWrite, rejectWrite) => {
    let settled = false;
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      out.destroy();
      rejectWrite(err);
    };
    out.on("error", finishErr);
    req.on("error", finishErr);
    req.on("aborted", () => finishErr(new HttpError(400, "上传连接已中断。", "bad_request")));
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        finishErr(new HttpError(413, "更新包超过 64 MiB 上限。", "payload_too_large"));
        return;
      }
      sha.update(chunk);
      if (!out.write(chunk)) {
        req.pause();
        out.once("drain", () => { if (!settled) req.resume(); });
      }
    });
    req.on("end", () => {
      if (settled) return;
      out.end(() => {
        if (!settled) {
          settled = true;
          resolveWrite();
        }
      });
    });
  });
  return { total, sha256: sha.digest("hex") };
}

async function handleUpdateUpload(deps: UpdateRoutesDeps, req: Request, res: Response): Promise<void> {
  const { admin, tracker, dataDir, updateConfig, desktopUpdate, getServerPort } = deps;
  let uploadDir = "";
  try {
    const who = admin(req);
    if (desktopUpdate.enabled) {
      fail(409, "桌面版请点击系统托盘或菜单栏中的「检查更新」完成升级。", "desktop_managed_update");
    }
    const { tag, sha256: expectedSha } = validateUploadHeaders(
      updateConfig,
      String(req.get("x-heinote-update-tag") ?? ""),
      String(req.get("x-heinote-update-sha256") ?? ""),
    );
    const vDir = versionsDir(dataDir);
    mkdirSync(vDir, { recursive: true });
    uploadDir = mkdtempSync(join(vDir, ".upload-"));
    const archivePath = join(uploadDir, "runtime.tar.gz");
    const { total, sha256: actualSha } = await streamUpdateUpload(req, archivePath, 64 * 1024 * 1024);
    if (total === 0) fail(400, "上传的更新包为空。", "bad_request");
    if (actualSha !== expectedSha) {
      fail(400, `更新包 SHA-256 校验失败：期望 ${expectedSha}，实际 ${actualSha}。`, "bad_request");
    }
    const result = await applyUploadedUpdate(updateConfig, getServerPort(), { tag, archivePath, sha256: actualSha });
    uploadDir = ""; // Ownership transferred to detached update-runner.
    tracker.audit(who, "site.update", "site", "update", "直传版本更新", `直传并更新到 ${tag}`);
    res.status(202).json(result);
  } catch (error) {
    if (uploadDir) rmSync(uploadDir, { recursive: true, force: true });
    throw error;
  }
}

function attachDesktopStorageRoutes(app: Express, deps: UpdateRoutesDeps): void {
  const { admin, tracker, dataDir, desktopStorage, backups } = deps;

  app.get("/api/admin/desktop-storage/status", async (req, res, next) => {
    try { admin(req); res.set("Cache-Control", "no-store"); res.json(await desktopStorage.getStatus()); }
    catch (error) { next(error); }
  });

  app.post("/api/admin/desktop-storage/inspect", async (req, res, next) => {
    try { admin(req); res.set("Cache-Control", "no-store"); res.json(await desktopStorage.inspect(text(req.body?.targetDir))); }
    catch (error) { next(error); }
  });

  app.post("/api/admin/desktop-storage/pick", async (req, res, next) => {
    try { admin(req); res.set("Cache-Control", "no-store"); res.json(await desktopStorage.pickFolder()); }
    catch (error) { next(error); }
  });

  app.post("/api/admin/desktop-storage/open", async (req, res, next) => {
    try { admin(req); res.set("Cache-Control", "no-store"); await desktopStorage.openCurrentDir(); res.json({ ok: true }); }
    catch (error) { next(error); }
  });

  app.post("/api/admin/desktop-storage/migrate", async (req, res, next) => {
    try {
      const who = admin(req);
      res.set("Cache-Control", "no-store");
      if (importActive()) fail(409, "当前有导入任务正在运行，请等待完成后再更改存储位置。", "import_running");
      if (backups.state().running) fail(409, "当前有云端备份任务正在运行，请等待完成后再更改存储位置。", "backup_running");
      const targetDir = text(req.body?.targetDir);
      const { status, httpStatus } = await desktopStorage.migrate(targetDir);
      tracker.audit(who, "site.storage", "site", "storage", "迁移桌面端数据目录", `${dataDir} -> ${status.targetDir || targetDir}`);
      res.status(httpStatus === 202 ? 202 : 200).json(status);
    } catch (error) { next(error); }
  });
}

export function attachUpdateRoutes(app: Express, deps: UpdateRoutesDeps): void {
  const { admin, tracker, appVersion, updateConfig, desktopUpdate, getServerPort } = deps;

  app.get("/api/admin/update-check", async (req, res, next) => {
    try { admin(req); res.json(await checkUpdate(updateConfig)); }
    catch (error) { next(error); }
  });

  app.get("/api/admin/desktop-update/status", async (req, res, next) => {
    try {
      admin(req);
      res.set("Cache-Control", "no-store");
      if (!desktopUpdate.enabled) {
        res.json({ managed: false, currentVersion: appVersion, launcherVersion: "", state: "idle", available: false, staged: false });
        return;
      }
      const status = await desktopUpdate.getStatus();
      res.json(status ?? {
        managed: true,
        currentVersion: appVersion,
        launcherVersion: "",
        state: "error",
        available: false,
        staged: false,
        error: "无法连接桌面启动器控制服务",
      });
    } catch (error) { next(error); }
  });

  app.post("/api/admin/desktop-update/check", async (req, res, next) => {
    try {
      admin(req);
      res.set("Cache-Control", "no-store");
      res.status(202).json(await desktopUpdate.triggerCheck());
    } catch (error) { next(error); }
  });

  app.post("/api/admin/desktop-update/apply", async (req, res, next) => {
    try {
      const who = admin(req);
      res.set("Cache-Control", "no-store");
      const { status, httpStatus } = await desktopUpdate.triggerApply();
      if (httpStatus === 409) fail(409, "桌面端正在执行更新，请稍候。", "conflict");
      tracker.audit(who, "site.update", "site", "update", "桌面端版本更新", status.latestVersion ? `更新到 v${status.latestVersion}` : "发起桌面端更新");
      res.status(202).json(status);
    } catch (error) { next(error); }
  });

  attachDesktopStorageRoutes(app, deps);

  app.post("/api/admin/update-apply", async (req, res, next) => {
    try {
      const who = admin(req);
      if (desktopUpdate.enabled) {
        const { status, httpStatus } = await desktopUpdate.triggerApply();
        if (httpStatus === 409) fail(409, "已有更新任务进行中。", "conflict");
        tracker.audit(who, "site.update", "site", "update", "桌面端版本更新", status.latestVersion ? `更新到 v${status.latestVersion}` : "发起桌面端更新");
        res.status(202).json({
          status: "running",
          step: status.staged ? "switch" : "download",
          version: status.latestVersion ? `v${status.latestVersion}` : undefined,
          startedAt: new Date().toISOString(),
        });
        return;
      }
      const result = await applyUpdate(updateConfig, getServerPort());
      tracker.audit(who, "site.update", "site", "update", "版本更新", result.version ? `更新到 ${result.version}` : "发起在线更新");
      res.status(202).json(result);
    } catch (error) { next(error); }
  });

  app.post("/api/admin/update-upload", async (req, res, next) => {
    try { await handleUpdateUpload(deps, req, res); }
    catch (error) { next(error); }
  });

  app.get("/api/admin/update-status", (req, res) => {
    admin(req);
    res.json(updateStatus(updateConfig));
  });
}
