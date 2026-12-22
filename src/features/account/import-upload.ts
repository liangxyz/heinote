import { readBlobBytes } from "../../core/file-read";
import { ZIP_LIMIT_BYTES, ZIP_LIMIT_ENTRIES, ZipStream } from "../../core/zip";
import { api } from "./api";
import type { ImportJobDto, ImportSource, OneNotePageMode } from "./useImports";

export const IMPORT_CHUNK_BYTES = 8 * 1024 * 1024;
const UPLOAD_CONCURRENCY = 4;
export const SCAN_CANCELLED = "SCAN_CANCELLED";
const SCAN_PROGRESS_INTERVAL_MS = 80;
const textEncoder = new TextEncoder();

export function formatImportSize(bytes: number): string {
  if (bytes >= 1_073_741_824) return `${(bytes / 1_073_741_824).toFixed(1)} GB`;
  if (bytes >= 102_400) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export interface PackEntriesOptions {
  source: ImportSource;
  isCancelled?: () => boolean;
  onProgress?: (detail: string, pct: number) => void;
}

/** Packs selected/dropped files into a STORE zip in memory with upfront size/count guards. */
export async function packEntriesToZipBlob(
  entries: ReadonlyArray<{ name: string; file: File }>,
  options: PackEntriesOptions,
): Promise<Blob> {
  if (!entries.length) throw new Error("这个文件夹里没有可导入的文件。");
  if (entries.length > ZIP_LIMIT_ENTRIES) {
    throw new Error(`文件夹里有 ${entries.length} 个文件，超过浏览器打包上限 ${ZIP_LIMIT_ENTRIES} 个。请只选择笔记所在的子文件夹，或改用 heinote CLI 导入（heinote import ${options.source} <路径>）。`);
  }
  let totalBytes = 0;
  let estimatedZipBytes = 0;
  for (const entry of entries) {
    totalBytes += entry.file.size;
    estimatedZipBytes += entry.file.size + 46 + textEncoder.encode(entry.name).length;
  }
  if (totalBytes > ZIP_LIMIT_BYTES || estimatedZipBytes > ZIP_LIMIT_BYTES) {
    throw new Error(`要打包 ${formatImportSize(totalBytes)}，超过浏览器内存打包上限 4 GB。请只选择笔记所在的子文件夹，或改用 heinote CLI 导入（heinote import ${options.source} <路径>，支持断点续传）。`);
  }

  const chunks: Uint8Array[] = [];
  const zip = new ZipStream({ write: (chunk) => chunks.push(chunk) });
  let read = 0;
  let lastReport = 0;

  for (let index = 0; index < entries.length; index += 1) {
    if (options.isCancelled?.()) throw new Error(SCAN_CANCELLED);
    const { name, file } = entries[index];
    const now = performance.now();
    if (index === 0 || now - lastReport >= SCAN_PROGRESS_INTERVAL_MS) {
      lastReport = now;
      options.onProgress?.(
        `读取 ${index + 1}/${entries.length} · ${formatImportSize(read)}/${formatImportSize(totalBytes)}`,
        read / Math.max(1, totalBytes),
      );
    }
    const bytes = await readBlobBytes(file, { label: name });
    if (options.isCancelled?.()) throw new Error(SCAN_CANCELLED);
    read += bytes.byteLength;
    await zip.add(name, bytes);
  }
  if (options.isCancelled?.()) throw new Error(SCAN_CANCELLED);
  zip.finish();
  return new Blob(chunks.map((chunk) => chunk.buffer as ArrayBuffer), { type: "application/zip" });
}

export interface UploadImportArchiveOptions {
  source: ImportSource;
  payload: File | Blob;
  title?: string;
  parentId?: string;
  spaceId?: string;
  mode?: OneNotePageMode;
  keepRootFolder?: boolean;
  onSessionCreated?: () => void;
  onProgress?: (pct: number) => void;
}

/** Uploads an import archive through `/api/v1/imports` chunked resumable pipeline and starts it. */
export async function uploadImportArchive(options: UploadImportArchiveOptions): Promise<ImportJobDto> {
  const { source, payload, title, parentId, spaceId, mode, keepRootFolder, onSessionCreated, onProgress } = options;
  const session = await api<ImportJobDto>("/api/v1/imports", {
    method: "POST",
    body: JSON.stringify({
      source,
      totalBytes: payload.size,
      partSize: IMPORT_CHUNK_BYTES,
      ...(title ? { title } : {}),
      ...(parentId ? { parentId } : {}),
      ...(spaceId ? { spaceId } : {}),
      ...(source === "onenote" && mode ? { mode } : {}),
      ...(source === "folder" && keepRootFolder !== undefined ? { keepRootFolder } : {}),
    }),
  });
  onSessionCreated?.();

  const totalParts = session.partCount;
  let nextPart = 0;
  let uploaded = 0;

  const uploadWorker = async () => {
    while (nextPart < totalParts) {
      const index = nextPart;
      nextPart += 1;
      const start = index * session.partSize;
      const end = Math.min(payload.size, start + session.partSize);
      const slice = payload.slice(start, end);
      const res = await fetch(`/api/v1/imports/${encodeURIComponent(session.id)}/parts/${index}`, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: slice,
        credentials: "same-origin",
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error || `上传分片 ${index} 失败（${res.status}）`);
      }
      uploaded += end - start;
      onProgress?.(Math.min(99, Math.round((uploaded / Math.max(1, payload.size)) * 100)));
    }
  };

  const workers = Array.from({ length: Math.min(UPLOAD_CONCURRENCY, totalParts) }, () => uploadWorker());
  await Promise.all(workers);

  return api<ImportJobDto>(`/api/v1/imports/${encodeURIComponent(session.id)}/complete`, { method: "POST" });
}
