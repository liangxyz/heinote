import {
  MAX_FOLDER_IMPORT_FILES,
  planFolderImport,
  prepareImportedFilePage,
} from "../src/core/folder-import.ts";
import { createId } from "../src/core/ids.ts";
import type { Block, SourceFileMeta } from "../src/core/types.ts";
import { compareNaturalText } from "../src/features/database/database-model.ts";
import type { Store } from "./store.ts";

export interface FolderZipEntry {
  path: string;
  size: number;
  mtime: number;
  read(): Buffer;
}

export interface FolderPageBuild {
  id: string;
  title: string;
  blocks: Block[];
  parentId?: string;
  shareSpaceId?: string;
  sourceFile?: SourceFileMeta;
}

export interface FolderServerImportResult {
  pages: FolderPageBuild[];
  rootPageId: string;
  topLevelPageIds: string[];
  reportTitle: string;
  skippedFiles: number;
  warnings: string[];
}

export interface FolderImportJobLike {
  parentId?: string;
  title: string;
  status: string;
  phase: string;
  done: number;
  total: number;
  options?: { keepRootFolder?: boolean };
}

function compareSegmentsNatural(a: string, b: string): number {
  const segA = a.split("/");
  const segB = b.split("/");
  const len = Math.min(segA.length, segB.length);
  for (let i = 0; i < len; i += 1) {
    const diff = compareNaturalText(segA[i], segB[i]);
    if (diff !== 0) return diff;
  }
  return segA.length - segB.length;
}

function formatSkipWarning(skippedCount: number, exts: readonly string[]): string {
  const extHint = exts.length ? `（如 ${exts.join("、")}）` : "";
  return `已跳过 ${skippedCount} 个非文本或二进制文件${extHint}，未导入为空页面。`;
}

interface FolderMountSetup {
  pages: FolderPageBuild[];
  rootPageId: string;
  containerParentId: string;
  reportTitle: string;
  keepRoot: boolean;
}

function initFolderMount(params: {
  directMountId?: string;
  keepRoot: boolean;
  isSharedTop: boolean;
  scope: string;
  planRootName: string;
  job: FolderImportJobLike;
}): FolderMountSetup {
  const { directMountId, keepRoot, isSharedTop, scope, planRootName, job } = params;
  const pages: FolderPageBuild[] = [];
  if (directMountId && !keepRoot) {
    const reportTitle = !job.title || job.title === "本地文件夹导入"
      ? (planRootName || "本地文件夹导入")
      : job.title;
    job.title = reportTitle;
    return { pages, rootPageId: directMountId, containerParentId: directMountId, reportTitle, keepRoot };
  }
  if (directMountId && keepRoot) {
    const folderId = createId("page");
    const reportTitle = planRootName || job.title || "本地文件夹导入";
    job.title = reportTitle;
    pages.push({ id: folderId, title: reportTitle, blocks: [], parentId: directMountId });
    return { pages, rootPageId: folderId, containerParentId: folderId, reportTitle, keepRoot };
  }
  const rootPageId = createId("page");
  const reportTitle = planRootName
    || (job.title && job.title !== "本地文件夹导入" ? job.title : "本地文件夹导入");
  job.title = reportTitle;
  pages.push({
    id: rootPageId,
    title: reportTitle,
    blocks: [],
    ...(isSharedTop ? { shareSpaceId: scope } : {}),
  });
  return { pages, rootPageId, containerParentId: rootPageId, reportTitle, keepRoot };
}

/** Parses a local-folder zip archive into a hierarchical HeiNote page tree. */
export function runFolderServerImport(params: {
  store: Store;
  scope: string;
  job: FolderImportJobLike;
  entries: FolderZipEntry[];
}): FolderServerImportResult {
  const { store, scope, job, entries } = params;
  const plan = planFolderImport(entries.map((entry) => ({ path: entry.path, size: entry.size })));
  const entryByPath = new Map<string, FolderZipEntry>();
  for (const entry of entries) {
    const normalized = entry.path.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
    entryByPath.set(normalized, entry);
  }

  const warnings: string[] = [];
  let skippedFiles = plan.skippedBinaryCount + plan.skippedTooLarge.length;

  if (plan.entries.length > MAX_FOLDER_IMPORT_FILES) {
    throw new Error(`可导入文件数（${plan.entries.length}）超过单次导入上限 ${MAX_FOLDER_IMPORT_FILES}，请拆分目录后分批导入。`);
  }
  if (!plan.entries.length) {
    if (skippedFiles > 0) {
      throw new Error(`未找到可导入的文本或笔记文件（已跳过 ${skippedFiles} 个非文本或超大文件）。`);
    }
    throw new Error("文件夹中没有可导入的文本或笔记文件。");
  }

  if (plan.skippedTooLarge.length > 0) {
    const sample = plan.skippedTooLarge.slice(0, 3).join("、");
    const suffix = plan.skippedTooLarge.length > 3 ? "等" : "";
    warnings.push(`已跳过 ${plan.skippedTooLarge.length} 个超过 10 MB 的超大文本文件（${sample}${suffix}）。`);
  }

  const sortedEntries = [...plan.entries].sort((a, b) => compareSegmentsNatural(a.relativePath, b.relativePath));
  const directMountId = job.parentId;
  const isSharedTop = !directMountId && !scope.startsWith("user:") && !store.knowledgeBases.get(scope);
  const keepRoot = Boolean(directMountId && job.options?.keepRootFolder && plan.hasSingleRoot);
  const { pages, rootPageId, containerParentId, reportTitle } = initFolderMount({
    directMountId,
    keepRoot,
    isSharedTop,
    scope,
    planRootName: plan.rootName,
    job,
  });

  const folderIds = new Map<string, string>();
  const ensureFolder = (dir: string): string => {
    if (!dir) return containerParentId;
    const known = folderIds.get(dir);
    if (known) return known;
    const slash = dir.lastIndexOf("/");
    const parentDir = slash > 0 ? dir.slice(0, slash) : "";
    const parentId = parentDir ? ensureFolder(parentDir) : containerParentId;
    const id = createId("page");
    folderIds.set(dir, id);
    pages.push({
      id,
      title: slash >= 0 ? dir.slice(slash + 1) : dir,
      blocks: [],
      parentId,
      ...(isSharedTop && !parentDir && !directMountId ? { shareSpaceId: scope } : {}),
    });
    return id;
  };

  job.status = "importing";
  job.total = sortedEntries.length;
  job.done = 0;

  let importedNoteCount = 0;
  let detectedBinaryCount = 0;

  for (const item of sortedEntries) {
    job.phase = `导入 ${item.relativePath}…`;
    job.done += 1;
    const entry = entryByPath.get(item.originalPath);
    if (!entry) continue;

    const bytes = entry.read();
    const prepared = prepareImportedFilePage(item.relativePath, bytes, () => createId("block"));
    if (!prepared) {
      detectedBinaryCount += 1;
      skippedFiles += 1;
      continue;
    }

    const slash = item.relativePath.lastIndexOf("/");
    const dir = slash > 0 ? item.relativePath.slice(0, slash) : "";
    const parentId = ensureFolder(dir);
    const blocks = Object.values(prepared.blockTree.by_id).sort((a, b) => a.order - b.order);
    pages.push({
      id: createId("page"),
      title: prepared.title,
      blocks,
      parentId,
      ...(prepared.sourceFile ? { sourceFile: prepared.sourceFile } : {}),
      ...(isSharedTop && !dir && !directMountId ? { shareSpaceId: scope } : {}),
    });
    importedNoteCount += 1;
  }

  if (importedNoteCount === 0) {
    throw new Error(`未找到可导入的文本或笔记文件（已跳过 ${skippedFiles} 个非文本或二进制文件）。`);
  }

  const totalBinarySkipped = plan.skippedBinaryCount + detectedBinaryCount;
  if (totalBinarySkipped > 0) {
    warnings.push(formatSkipWarning(totalBinarySkipped, plan.skippedBinaryExts));
  }

  const topLevelPageIds = directMountId
    ? (keepRoot ? [rootPageId] : pages.filter((p) => p.parentId === directMountId).map((p) => p.id))
    : [rootPageId];

  return {
    pages,
    rootPageId,
    topLevelPageIds,
    reportTitle,
    skippedFiles,
    warnings,
  };
}
