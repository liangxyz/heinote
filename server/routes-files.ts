import express, { type Express, type Request, type Response } from "express";
import { z } from "zod";
import { MAX_AVATAR_BYTES, prepareAvatarAsset } from "./avatars.ts";
import { writeExport } from "./export.ts";
import {
  abortFileUploadSession,
  cloneStoredFile,
  completeFileUploadSession,
  createFileUploadSession,
  getFileUploadSession,
  listScopeFiles,
  serveStoredFile,
  streamDirectFileUpload,
  uploadFilePart,
} from "./file-uploads.ts";
import { cancelImport, importJob, startImport, toImportDto } from "./import.ts";
import { fail, type Actor, type Store } from "./store.ts";

const text = (value: unknown) => (typeof value === "string" ? value : "");
const parse = <T extends z.ZodType>(schema: T, input: unknown): z.infer<T> => schema.parse(input);

const exportQuerySchema = z.object({
  space: z.string().trim().min(1).max(256).optional(),
}).strict();

export function createExportHandler(store: Store, actor: (req: Request) => Actor) {
  const activeExportsByUser = new Map<string, number>();
  let activeExportsGlobal = 0;

  return async (req: Request, res: Response) => {
    const who = actor(req);
    const query = exportQuerySchema.parse(req.query ?? {});
    const onlyScope = query.space !== undefined
      ? store.scope(who, query.space === "personal" ? "personal" : query.space)
      : undefined;
    const userExports = activeExportsByUser.get(who.user.id) ?? 0;
    if (userExports >= 1) fail(429, "你已有一个导出任务正在进行，请等待完成后重试。", "export_busy");
    if (activeExportsGlobal >= 2) fail(503, "当前站点导出任务较忙，请稍后再试。", "export_busy");
    req.setTimeout(0);
    res.setTimeout(0);
    activeExportsByUser.set(who.user.id, userExports + 1);
    activeExportsGlobal += 1;
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="notes-export-${new Date().toISOString().slice(0, 10)}.zip"`);
    try {
      await writeExport(res, store, who, { onlyScope });
      res.end();
    } catch (error) {
      res.destroy(error instanceof Error ? error : new Error(String(error)));
    } finally {
      activeExportsGlobal = Math.max(0, activeExportsGlobal - 1);
      const remaining = (activeExportsByUser.get(who.user.id) ?? 1) - 1;
      if (remaining <= 0) activeExportsByUser.delete(who.user.id);
      else activeExportsByUser.set(who.user.id, remaining);
    }
  };
}

export function attachFileRoutes(
  app: Express,
  deps: { store: Store; actor: (req: Request) => Actor },
): { handleExport: (req: Request, res: Response) => Promise<void> } {
  const { store, actor } = deps;
  const fileJson = express.json({ limit: "64kb" });
  const handleExport = createExportHandler(store, actor);

  const fileInput = (req: Request, write = false) => {
    const who = actor(req);
    const scope = store.scope(who, text(req.params.scope), write);
    const path = parse(z.string().min(1).max(2048), req.query.path);
    return { who, scope, path };
  };

  app.put("/api/account/avatar", (req, _res, next) => { actor(req); next(); }, express.raw({ type: () => true, limit: MAX_AVATAR_BYTES }), async (req, res) => {
    const who = actor(req);
    if (!Buffer.isBuffer(req.body)) fail(400, "需要照片内容。", "bad_request");
    const prepared = await prepareAvatarAsset(req.body, req.get("content-type") ?? "");
    store.transaction(() => {
      const current = actor(req);
      if (current.user.id !== who.user.id) fail(401, "账号已变化，请重新登录。", "unauthorized");
      store.avatars.put(current.user.id, prepared.bytes, prepared);
    });
    res.json({ user: store.userById(who.user.id) });
  });

  app.delete("/api/account/avatar", (req, res) => {
    const who = actor(req);
    store.transaction(() => store.avatars.remove(who.user.id));
    res.json({ user: store.userById(who.user.id) });
  });

  app.get("/api/account/avatars/:userId/:revision", (req, res) => {
    actor(req);
    const location = store.avatars.current(text(req.params.userId), text(req.params.revision));
    if (!location) fail(404, "头像不存在。", "not_found");
    serveStoredFile(req, res, store, location.scope, location.path, { immutable: false });
  });

  app.post("/api/files/uploads", fileJson, (req, res) => {
    res.status(201).json(createFileUploadSession(store, actor(req), req.body ?? {}, "uploads"));
  });

  app.get("/api/files/uploads/:id", (req, res) => {
    res.json(getFileUploadSession(store, actor(req), text(req.params.id)));
  });

  app.put("/api/files/uploads/:id/parts/:index", async (req, res) => {
    const who = actor(req);
    const rawIndex = text(req.params.index);
    if (!/^\d+$/.test(rawIndex)) fail(400, "分片序号无效。", "bad_request");
    res.json(await uploadFilePart(store, who, text(req.params.id), Number(rawIndex), req));
  });

  app.post("/api/files/uploads/:id/complete", fileJson, async (req, res) => {
    res.status(201).json(await completeFileUploadSession(store, actor(req), text(req.params.id)));
  });

  app.delete("/api/files/uploads/:id", (req, res) => {
    if (!abortFileUploadSession(store, actor(req), text(req.params.id))) fail(404, "上传会话不存在。", "not_found");
    res.json({ ok: true });
  });

  app.post("/api/files/clone", fileJson, (req, res) => {
    res.json(cloneStoredFile(store, actor(req), req.body ?? {}));
  });

  app.get("/api/files/:scope/list", (req, res) => {
    res.json(listScopeFiles(store, actor(req), text(req.params.scope), req.query));
  });

  app.put("/api/files/:scope", async (req, res) => {
    const { who, scope, path } = fileInput(req, true);
    const type = (req.get("content-type") ?? "application/octet-stream").toLowerCase();
    await streamDirectFileUpload(req, store, who, scope, path, type, { allowEmpty: true });
    res.json({ ok: true });
  });

  app.get("/api/files/:scope", (req, res) => {
    const { scope, path } = fileInput(req);
    serveStoredFile(req, res, store, scope, path);
  });

  app.get("/api/account/export", handleExport);

  app.post(
    "/api/account/import/:source",
    (req, _res, next) => { actor(req); req.setTimeout(0); next(); },
    express.raw({ type: () => true, limit: "256mb" }),
    (req, res) => {
      const who = actor(req);
      const source = req.params.source === "notion"
        ? "notion"
        : req.params.source === "obsidian"
          ? "obsidian"
          : req.params.source === "onenote"
            ? "onenote"
            : req.params.source === "folder"
              ? "folder"
              : null;
      if (!source) fail(404, "不支持的导入来源。", "not_found");
      if (!Buffer.isBuffer(req.body) || !req.body.length) fail(400, "需要导入内容。");
      const job = startImport(store, who, source, req.body);
      res.status(202).json({ id: job.id, status: job.status });
    },
  );

  app.get("/api/account/import/:id", (req, res) => {
    const who = actor(req);
    const job = importJob(who.user.id, req.params.id);
    if (!job) fail(404, "导入任务不存在。", "not_found");
    res.json(toImportDto(job));
  });

  app.delete("/api/account/import/:id", (req, res) => {
    const who = actor(req);
    if (!cancelImport(who.user.id, req.params.id, who)) fail(404, "没有进行中的导入任务。", "not_found");
    res.json({ ok: true });
  });

  return { handleExport };
}
