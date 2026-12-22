import { BookOpen, Check, ChevronRight, FileText, FolderUp, Loader2, Upload, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useUi } from "../../app/ui-context";
import { captureDropPayload, entriesFromFileList, resolveCapturedDrop, type DroppedFileEntry } from "../../core/browser-drop";
import { readBlobBytes } from "../../core/file-read";
import { planFolderImport, type FolderImportPlan } from "../../core/folder-import";
import { zipEntriesFromBlob } from "../../core/zip";
import { api } from "./api";
import { formatImportSize, packEntriesToZipBlob, SCAN_CANCELLED, uploadImportArchive } from "./import-upload";
import type { ImportJobDto, ImportReportDto, ImportSource, OneNotePageMode } from "./useImports";

/* 导入向导：本地文件/文件夹（支持 .md/.txt/.html/代码/zip 与多级目录）、Obsidian 库、
   Notion 导出 zip、OneNote 笔记本。统一走 /api/v1/imports 分片并发上传、后台隔离解析与单事务原子落库。 */

type Source = ImportSource;
type ImportReport = ImportReportDto;
type Job = ImportJobDto;

const ONENOTE_MODES: ReadonlyArray<{ id: OneNotePageMode; label: string; hint: string }> = [
  { id: "auto", label: "智能判定（推荐）", hint: "含手写墨迹或多容器自由排布转为画布，纯线性笔记转为文档" },
  { id: "canvas", label: "全部按画布导入", hint: "保留原始双栏/自由坐标位置与手写墨迹卡片" },
  { id: "document", label: "全部按文档导入", hint: "按阅读顺序线性排版；含手写墨迹的页面会跳过笔画" },
];

const OBSIDIAN_PATH = "M19.355 18.538a68.967 68.959 0 0 0 1.858-2.954.81.81 0 0 0-.062-.9c-.516-.685-1.504-2.075-2.042-3.362-.553-1.321-.636-3.375-.64-4.377a1.707 1.707 0 0 0-.358-1.05l-3.198-4.064a3.744 3.744 0 0 1-.076.543c-.106.503-.307 1.004-.536 1.5-.134.29-.29.6-.446.914l-.31.626c-.516 1.068-.997 2.227-1.132 3.59-.124 1.26.046 2.73.815 4.481.128.011.257.025.386.044a6.363 6.363 0 0 1 3.326 1.505c.916.79 1.744 1.922 2.415 3.5zM8.199 22.569c.073.012.146.02.22.02.78.024 2.095.092 3.16.29.87.16 2.593.64 4.01 1.055 1.083.316 2.198-.548 2.355-1.664.114-.814.33-1.735.725-2.58l-.01.005c-.67-1.87-1.522-3.078-2.416-3.849a5.295 5.295 0 0 0-2.778-1.257c-1.54-.216-2.952.19-3.84.45.532 2.218.368 4.829-1.425 7.531zM5.533 9.938c-.023.1-.056.197-.098.29L2.82 16.059a1.602 1.602 0 0 0 .313 1.772l4.116 4.24c2.103-3.101 1.796-6.02.836-8.3-.728-1.73-1.832-3.081-2.55-3.831zM9.32 14.01c.615-.183 1.606-.465 2.745-.534-.683-1.725-.848-3.233-.716-4.577.154-1.552.7-2.847 1.235-3.95.113-.235.223-.454.328-.664.149-.297.288-.577.419-.86.217-.47.379-.885.46-1.27.08-.38.08-.72-.014-1.043-.095-.325-.297-.675-.68-1.06a1.6 1.6 0 0 0-1.475.36l-4.95 4.452a1.602 1.602 0 0 0-.513.952l-.427 2.83c.672.59 2.328 2.316 3.335 4.711.09.21.175.43.253.653z";
const NOTION_PATH = "M4.459 4.208c.746.606 1.026.56 2.428.466l13.215-.793c.28 0 .047-.28-.046-.326L17.86 1.968c-.42-.326-.981-.7-2.055-.607L3.01 2.295c-.466.046-.56.28-.374.466zm.793 3.08v13.904c0 .747.373 1.027 1.214.98l14.523-.84c.841-.046.935-.56.935-1.167V6.354c0-.606-.233-.933-.748-.887l-15.177.887c-.56.047-.747.327-.747.933zm14.337.745c.093.42 0 .84-.42.888l-.7.14v10.264c-.608.327-1.168.514-1.635.514-.748 0-.935-.234-1.495-.933l-4.577-7.186v6.952L12.21 19s0 .84-1.168.84l-3.222.186c-.093-.186 0-.653.327-.746l.84-.233V9.854L7.822 9.76c-.094-.42.14-1.026.793-1.073l3.456-.233 4.764 7.279v-6.44l-1.215-.139c-.093-.514.28-.887.747-.933zM1.936 1.035l13.31-.98c1.634-.14 2.055-.047 3.082.7l4.249 2.986c.7.513.934.653.934 1.213v16.378c0 1.026-.373 1.634-1.68 1.726l-15.458.934c-.98.047-1.448-.093-1.962-.747l-3.129-4.06c-.56-.747-.793-1.306-.793-1.96V2.667c0-.839.374-1.54 1.447-1.632z";

const Brand = ({ source }: { source: Source }) => (
  source === "folder"
    ? <span className="settings-row__icon" aria-hidden="true"><FolderUp size={18} /></span>
    : source === "onenote"
      ? <span className="settings-row__icon ico-brand ico-brand--onenote" aria-hidden="true"><BookOpen size={18} /></span>
      : <span className={`settings-row__icon ico-brand ico-brand--${source}`} aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="currentColor"><path d={source === "obsidian" ? OBSIDIAN_PATH : NOTION_PATH} /></svg>
        </span>
);

type Stage =
  | { kind: "pick" }
  | { kind: "scanning"; detail: string; pct: number }
  | { kind: "confirm"; label: string; detail: string; warn: string | null; payload: File | Blob }
  | { kind: "uploading"; detail: string }
  | { kind: "running"; job: Job }
  | { kind: "done"; report: ImportReport }
  | { kind: "failed"; message: string };

const SOURCE_LABEL: Record<Source, string> = {
  folder: "本地文件 / 文件夹",
  obsidian: "Obsidian",
  notion: "Notion",
  onenote: "OneNote",
};

function formatFolderPreview(plan: FolderImportPlan, sizeBytes: number): { detail: string; warn: string | null } {
  const parts: string[] = [];
  const noteCount = plan.counts.markdown + plan.counts.text + plan.counts.html;
  if (noteCount > 0) parts.push(`${noteCount} 篇笔记 / 文本`);
  if (plan.counts.code > 0) parts.push(`${plan.counts.code} 个代码文件`);
  parts.push(formatImportSize(sizeBytes));

  const warns: string[] = [];
  if (plan.skippedBinaryCount > 0) {
    const extHint = plan.skippedBinaryExts.length ? `（如 ${plan.skippedBinaryExts.join("、")}）` : "";
    warns.push(`已跳过 ${plan.skippedBinaryCount} 个非文本文件${extHint}，不会导入为空页面。`);
  }
  if (plan.skippedTooLarge.length > 0) {
    warns.push(`已跳过 ${plan.skippedTooLarge.length} 个超过 10 MB 的超大文本文件。`);
  }
  return { detail: parts.join(" · "), warn: warns.length ? warns.join(" ") : null };
}

function Wizard({ source, onClose, onOpenPage, onBusyChange }: {
  source: Source;
  onClose(): void;
  onOpenPage?(pageId: string): void;
  onBusyChange(busy: boolean): void;
}) {
  const { refreshImports } = useUi();
  const [stage, setStage] = useState<Stage>({ kind: "pick" });
  const [drag, setDrag] = useState(false);
  const [oneNoteMode, setOneNoteMode] = useState<OneNotePageMode>("auto");
  const folderRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const poll = useRef<number>(0);
  /* 单调递增令牌：取消、关闭或开始新一轮扫描时递增，保证旧扫描超时/返回不会覆盖新状态。 */
  const scanSeq = useRef(0);

  useEffect(() => () => {
    scanSeq.current += 1;
    window.clearInterval(poll.current);
  }, []);

  const busy = stage.kind === "uploading" || stage.kind === "running";

  const zipPicked = useCallback(async (
    entries: ReadonlyArray<{ name: string; file: File }>,
    seq: number,
  ): Promise<Blob> => packEntriesToZipBlob(entries, {
    source,
    isCancelled: () => scanSeq.current !== seq,
    onProgress: (detail, pct) => setStage({ kind: "scanning", detail, pct }),
  }), [source]);

  const watch = useCallback((id: string) => {
    window.clearInterval(poll.current);
    poll.current = window.setInterval(async () => {
      try {
        const job = await api<Job>(`/api/v1/imports/${encodeURIComponent(id)}`);
        if (job.status === "done") {
          window.clearInterval(poll.current);
          setStage({ kind: "done", report: job.result! });
          void refreshImports();
          onBusyChange(false);
        } else if (job.status === "failed") {
          window.clearInterval(poll.current);
          setStage({ kind: "failed", message: job.error ?? "导入失败。" });
          void refreshImports();
          onBusyChange(false);
        } else {
          setStage({ kind: "running", job });
        }
      } catch { /* poll again */ }
    }, 700);
  }, [onBusyChange, refreshImports]);

  /** Handles local folder or multi-file import for source === "folder". */
  const inspectFolderEntries = useCallback(async (picked: DroppedFileEntry[]) => {
    const seq = ++scanSeq.current;
    if (!picked.length) return;
    setStage({ kind: "scanning", detail: `扫描 ${picked.length} 个文件…`, pct: 0 });
    try {
      // Single zip file picked/dropped directly → inspect central directory without loading whole file.
      if (picked.length === 1 && !picked[0].fromDirectory && picked[0].file.name.toLowerCase().endsWith(".zip")) {
        const file = picked[0].file;
        const zipEntries = await zipEntriesFromBlob(file, (slice) => readBlobBytes(slice, { label: file.name }));
        if (scanSeq.current !== seq) return;
        const plan = planFolderImport(zipEntries.map((entry) => ({ path: entry.name, size: entry.size })));
        if (!plan.entries.length) {
          const skipped = plan.skippedBinaryCount + plan.skippedTooLarge.length;
          throw new Error(skipped > 0
            ? `zip 里没有可导入的文本或笔记文件（已跳过 ${skipped} 个非文本或超大文件）。`
            : "zip 里没有可导入的文本或笔记文件。");
        }
        const preview = formatFolderPreview(plan, file.size);
        setStage({ kind: "confirm", label: file.name, detail: preview.detail, warn: preview.warn, payload: file });
        return;
      }

      const plan = planFolderImport(picked.map((entry) => ({ path: entry.path, size: entry.file.size })));
      if (!plan.entries.length) {
        const skipped = plan.skippedBinaryCount + plan.skippedTooLarge.length;
        throw new Error(skipped > 0
          ? `未找到可导入的文本或笔记文件（已跳过 ${skipped} 个非文本或超大文件）。`
          : "没有找到可导入的文本或笔记文件。");
      }
      const fileByPath = new Map(picked.map((entry) => [entry.path, entry.file]));
      const toPack = plan.entries
        .map((item) => ({ name: item.originalPath, file: fileByPath.get(item.originalPath)! }))
        .filter((item) => Boolean(item.file));
      const blob = await zipPicked(toPack, seq);
      if (scanSeq.current !== seq) return;
      const preview = formatFolderPreview(plan, blob.size);
      const label = plan.hasSingleRoot
        ? `${plan.rootName}/`
        : plan.entries.length === 1
          ? plan.entries[0].originalPath
          : `${plan.entries.length} 个本地文件`;
      setStage({ kind: "confirm", label, detail: preview.detail, warn: preview.warn, payload: blob });
    } catch (error) {
      if (scanSeq.current !== seq || (error instanceof Error && error.message === SCAN_CANCELLED)) return;
      setStage({ kind: "failed", message: error instanceof Error ? error.message : "无法读取所选文件。" });
    }
  }, [zipPicked]);

  /** Folder picked → bundle relevant files as a STORE zip in memory, then confirm. */
  const bundleFolder = useCallback(async (files: FileList) => {
    if (source === "folder") {
      await inspectFolderEntries(entriesFromFileList(files));
      return;
    }
    const seq = ++scanSeq.current;
    setStage({ kind: "scanning", detail: `枚举 ${files.length} 个文件…`, pct: 0 });
    try {
      if (source === "onenote") {
        const relevant = [...files].filter((file) => {
          const rel = (file.webkitRelativePath || file.name).replace(/\\/g, "/");
          const parts = rel.split("/");
          if (parts.some((p) => p.startsWith(".") || p.toLowerCase() === "onenote_recyclebin")) return false;
          const lower = file.name.toLowerCase();
          return lower.endsWith(".one") || lower.endsWith(".onetoc2");
        });
        const oneFiles = relevant.filter((file) => file.name.toLowerCase().endsWith(".one"));
        if (!oneFiles.length) {
          setStage({ kind: "failed", message: "这个文件夹里没有 .one 分区文件。" });
          return;
        }
        const tocFiles = relevant.filter((file) => file.name.toLowerCase().endsWith(".onetoc2"));
        const root = (relevant[0]?.webkitRelativePath || "").split("/")[0] || "OneNote 笔记本";
        const blob = await zipPicked(relevant.map((file) => ({ name: file.webkitRelativePath || file.name, file })), seq);
        if (scanSeq.current !== seq) return;
        setStage({
          kind: "confirm",
          label: `${root}/`,
          detail: `${oneFiles.length} 个分区 · ${tocFiles.length} 个目录 · ${formatImportSize(blob.size)}`,
          warn: tocFiles.length ? null : "未发现 .onetoc2 目录文件：将按文件名顺序导入所有 .one 分区。",
          payload: blob,
        });
        return;
      }

      const list = [...files].filter((file) => !file.name.startsWith(".") || (file.webkitRelativePath || file.name).includes("/.obsidian/"));
      const notes = list.filter((file) => file.name.toLowerCase().endsWith(".md"));
      if (!notes.length) {
        setStage({ kind: "failed", message: "这个文件夹里没有 Markdown 笔记。" });
        return;
      }
      const vault = list.some((file) => (file.webkitRelativePath || file.name).includes("/.obsidian/"));
      const root = list[0]?.webkitRelativePath.split("/")[0] || "库";
      const blob = await zipPicked(list.map((file) => ({ name: file.webkitRelativePath || file.name, file })), seq);
      if (scanSeq.current !== seq) return;
      setStage({
        kind: "confirm",
        label: `${root}/`,
        detail: `${notes.length} 篇笔记 · ${list.length} 个文件 · ${formatImportSize(blob.size)}`,
        warn: vault ? null : "没找到 .obsidian 目录：将按普通 Markdown 文件夹导入，库名取文件夹名。",
        payload: blob,
      });
    } catch (error) {
      if (scanSeq.current !== seq || (error instanceof Error && error.message === SCAN_CANCELLED)) return;
      setStage({ kind: "failed", message: error instanceof Error ? error.message : "无法读取这个文件夹。" });
    }
  }, [inspectFolderEntries, source, zipPicked]);

  /** Archive/package picked → validate & inspect header before upload. */
  const inspectFile = useCallback(async (file: File) => {
    const seq = ++scanSeq.current;
    setStage({ kind: "scanning", detail: `读取 ${file.name}…`, pct: 0 });
    try {
      const lower = file.name.toLowerCase();
      if (source === "onenote") {
        if (lower.endsWith(".onepkg")) {
          const head = await readBlobBytes(file.slice(0, 4), { label: file.name });
          if (scanSeq.current !== seq) return;
          const isCab = head.length >= 4 && head[0] === 0x4d && head[1] === 0x53 && head[2] === 0x43 && head[3] === 0x46;
          if (!isCab) throw new Error("该文件不是有效的 .onepkg（MS-CAB）压缩包。");
          setStage({ kind: "confirm", label: file.name, detail: `OneNote 笔记本包（.onepkg） · ${formatImportSize(file.size)}`, warn: null, payload: file });
          return;
        }
        if (lower.endsWith(".one")) {
          if (file.size < 64) throw new Error("该 .one 文件为空或已损坏。");
          setStage({ kind: "confirm", label: file.name, detail: `单个 OneNote 分区（.one） · ${formatImportSize(file.size)}`, warn: null, payload: file });
          return;
        }
        if (lower.endsWith(".zip")) {
          const entries = (await zipEntriesFromBlob(file, (slice) => readBlobBytes(slice, { label: file.name }))).filter(
            (e) => !e.name.startsWith("__MACOSX/") && !/(?:^|\/)onenote_recyclebin(?:\/|$)/i.test(e.name),
          );
          if (scanSeq.current !== seq) return;
          const oneCount = entries.filter((e) => e.name.toLowerCase().endsWith(".one")).length;
          const tocCount = entries.filter((e) => e.name.toLowerCase().endsWith(".onetoc2")).length;
          if (!oneCount) throw new Error("zip 里没有 .one 分区文件。");
          setStage({
            kind: "confirm",
            label: file.name,
            detail: `${oneCount} 个分区 · ${tocCount} 个目录 · ${formatImportSize(file.size)}`,
            warn: tocCount ? null : "未发现 .onetoc2 目录文件：将按文件名顺序导入所有 .one 分区。",
            payload: file,
          });
          return;
        }
        throw new Error("请选择 .onepkg、.one 或包含 OneNote 分区的 .zip 文件。");
      }

      const entries = await zipEntriesFromBlob(file, (slice) => readBlobBytes(slice, { label: file.name }));
      if (scanSeq.current !== seq) return;
      const notes = entries.filter((entry) => entry.name.toLowerCase().endsWith(".md")).length;
      if (!notes) throw new Error("zip 里没有 Markdown 笔记。");
      setStage({
        kind: "confirm",
        label: file.name,
        detail: `${notes} 篇笔记 · ${entries.length} 个文件 · ${formatImportSize(file.size)}`,
        warn: source === "obsidian" && !entries.some((entry) => entry.name.includes("/.obsidian/") || entry.name.startsWith(".obsidian/"))
          ? "没找到 .obsidian 目录：将按普通 Markdown 文件夹导入。" : null,
        payload: file,
      });
    } catch (error) {
      if (scanSeq.current !== seq) return;
      setStage({ kind: "failed", message: error instanceof Error ? error.message : "无法读取这个文件。" });
    }
  }, [source]);

  const pickFile = useCallback((files: FileList | null) => {
    if (!files?.length) return;
    if (source === "folder") {
      void inspectFolderEntries(entriesFromFileList(files));
      return;
    }
    const file = files[0];
    const lower = file.name.toLowerCase();
    if (source === "onenote") {
      if (lower.endsWith(".onepkg") || lower.endsWith(".one") || lower.endsWith(".zip")) void inspectFile(file);
      else setStage({ kind: "failed", message: "请选择 .onepkg、.one 或 .zip 文件。" });
      return;
    }
    if (lower.endsWith(".zip")) void inspectFile(file);
    else setStage({ kind: "failed", message: "请选择 .zip 文件。" });
  }, [inspectFile, inspectFolderEntries, source]);

  const handleDrop = useCallback((transfer: DataTransfer) => {
    if (source === "folder") {
      const captured = captureDropPayload(transfer);
      void resolveCapturedDrop(captured).then(
        (entries) => inspectFolderEntries(entries),
        (error) => setStage({ kind: "failed", message: error instanceof Error ? error.message : "读取拖入的文件失败。" }),
      );
      return;
    }
    pickFile(transfer.files);
  }, [inspectFolderEntries, pickFile, source]);

  const upload = useCallback(async (payload: File | Blob, label?: string) => {
    setStage({ kind: "uploading", detail: "准备上传…" });
    onBusyChange(true);
    try {
      const cleanTitle = label?.replace(/(\.onepkg|\.one|\.zip|\/)$/i, "").trim();
      const started = await uploadImportArchive({
        source,
        payload,
        ...(cleanTitle ? { title: cleanTitle } : {}),
        ...(source === "onenote" ? { mode: oneNoteMode } : {}),
        onSessionCreated: () => { void refreshImports(); },
        onProgress: (pct) => setStage({ kind: "uploading", detail: `上传中 ${pct}%…` }),
      });
      void refreshImports();
      setStage({ kind: "running", job: started });
      watch(started.id);
    } catch (error) {
      setStage({ kind: "failed", message: error instanceof Error ? error.message : "上传失败。" });
      onBusyChange(false);
    }
  }, [onBusyChange, oneNoteMode, refreshImports, source, watch]);

  const cancelScan = () => {
    scanSeq.current += 1;
    setStage({ kind: "pick" });
  };

  const close = () => {
    window.clearInterval(poll.current);
    scanSeq.current += 1;
    onBusyChange(false);
    onClose();
  };

  const label = SOURCE_LABEL[source];
  const primaryRef = source === "folder" || source === "obsidian" ? folderRef : fileRef;

  return <div className="import-wizard" role="group" aria-label={source === "folder" ? "导入本地文件 / 文件夹" : `从 ${label} 导入`}>
    <div className="import-wizard__head">
      <Brand source={source} />
      <div>
        <b>{source === "folder" ? "导入本地文件 / 文件夹" : `从 ${label} 导入`}</b>
        <p>
          {source === "folder"
            ? "支持多级文件夹与 .md / .txt（自动兼容 UTF-8 / GBK）/ .html / 常见代码文件或 zip"
            : source === "obsidian"
              ? "选库文件夹 → 确认 → 上传转换"
              : source === "onenote"
                ? "选 .onepkg / .one / 笔记本文件夹 → 确认 → 上传转换"
                : "选导出 zip → 确认 → 上传转换"}
        </p>
      </div>
      <button type="button" className="icon-btn import-wizard__close" aria-label="关闭导入" disabled={busy} onClick={close}><X size={16} /></button>
    </div>

    {stage.kind === "pick" && <>
      <div
        className={`import-drop${drag ? " import-drop--over" : ""}`}
        role="button" tabIndex={0}
        onDragOver={(event) => { event.preventDefault(); setDrag(true); }}
        onDragLeave={() => setDrag(false)}
        onDrop={(event) => { event.preventDefault(); setDrag(false); handleDrop(event.dataTransfer); }}
        onClick={() => primaryRef.current?.click()}
        onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") primaryRef.current?.click(); }}
      >
        <Upload size={20} aria-hidden="true" />
        {source === "folder"
          ? <><b>选择本地文件夹或拖入文件 / 文件夹</b><p>保留完整目录层级，自动跳过图片、二进制与系统隐藏文件；也可以 <button type="button" className="btn link" onClick={(e) => { e.stopPropagation(); fileRef.current?.click(); }}>选择单个或多个文件 / zip</button></p></>
          : source === "obsidian"
            ? <><b>选择 Obsidian 库文件夹</b><p>或把库 zip 拖到此处；也可以 <button type="button" className="btn link" onClick={(e) => { e.stopPropagation(); fileRef.current?.click(); }}>选一个 zip 文件</button></p></>
            : source === "onenote"
              ? <><b>选择或拖入 .onepkg / .one 文件</b><p>支持完整笔记本包（.onepkg）、单分区（.one）或 zip；也可以 <button type="button" className="btn link" onClick={(e) => { e.stopPropagation(); folderRef.current?.click(); }}>选择本地笔记本文件夹</button></p></>
              : <><b>选择 Notion 导出 zip</b><p>Notion：设置 → 导出所有内容 → Markdown & CSV</p></>}
      </div>
      <input ref={folderRef} type="file" hidden multiple
        {...({ webkitdirectory: "", directory: "" } as object)}
        onChange={(event) => { if (event.target.files?.length) void bundleFolder(event.target.files); event.target.value = ""; }} />
      <input
        ref={fileRef}
        type="file"
        hidden
        multiple={source === "folder"}
        accept={source === "folder" ? undefined : source === "onenote" ? ".onepkg,.one,.zip,application/zip" : ".zip,application/zip"}
        onChange={(event) => { pickFile(event.target.files); event.target.value = ""; }}
      />
    </>}

    {stage.kind === "scanning" && <div className="import-progress">
      <div className="import-progress__bar"><span style={{ width: `${Math.max(4, Math.round(stage.pct * 100))}%` }} /></div>
      <p className="import-status"><Loader2 size={16} className="spin" aria-hidden="true" /> 正在扫描文件… {stage.detail}</p>
      <div className="import-actions">
        <button type="button" className="btn btn-secondary" onClick={cancelScan}>取消扫描</button>
      </div>
      <p className="account-muted">选择文件夹时会在浏览器内存里打包成 zip；文件很多或体积很大时可改用 heinote CLI 导入。</p>
    </div>}

    {stage.kind === "confirm" && <div className="import-confirm">
      <div className="import-confirm__card">
        <FileText size={18} aria-hidden="true" />
        <div>
          <b>{stage.label}</b>
          <p>{stage.detail}</p>
          {stage.warn ? <p className="import-warn">{stage.warn}</p> : null}
        </div>
      </div>
      {source === "onenote" ? (
        <div className="import-mode" role="radiogroup" aria-label="页面导入方式">
          <span className="import-mode__label">页面排版方式</span>
          <div className="import-mode__options">
            {ONENOTE_MODES.map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={oneNoteMode === opt.id}
                className={`import-mode__opt${oneNoteMode === opt.id ? " is-selected" : ""}`}
                onClick={() => setOneNoteMode(opt.id)}
              >
                <b>{opt.label}</b>
                <span>{opt.hint}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}
      <div className="import-actions">
        <button type="button" className="btn btn-secondary" onClick={() => setStage({ kind: "pick" })}>重选</button>
        <button type="button" className="btn btn-primary" onClick={() => void upload(stage.payload, stage.label)}>开始导入</button>
      </div>
      <p className="account-muted">
        {source === "folder" ? "导入会按原目录结构新建页面树，不改动现有笔记。" : `导入会新建「${label} 导入」页面树，不改动现有笔记。`}
      </p>
    </div>}

    {(stage.kind === "uploading" || stage.kind === "running") && <div className="import-progress">
      <div className="import-progress__bar"><span style={{ width: stage.kind === "uploading" ? "8%" : `${Math.max(10, Math.round((stage.job.done / Math.max(1, stage.job.total)) * 90))}%` }} /></div>
      <p className="import-status"><Loader2 size={16} className="spin" aria-hidden="true" /> {stage.kind === "uploading" ? stage.detail : `${stage.job.phase}（${stage.job.done}/${stage.job.total}）`}</p>
    </div>}

    {stage.kind === "done" && <div className="import-done">
      <p className="import-status import-status--ok">
        <Check size={16} aria-hidden="true" />
        导入完成：{stage.report.pages} 个页面
        {(stage.report.canvasPages || stage.report.documentPages)
          ? `（内容画布 ${stage.report.canvasPages ?? 0} 页、文档 ${stage.report.documentPages ?? 0} 页）`
          : ""}
        {stage.report.attachments ? `、${stage.report.attachments} 个附件` : ""}
        {stage.report.links ? `、${stage.report.links} 条链接` : ""}
        {stage.report.skippedFiles ? `（已跳过 ${stage.report.skippedFiles} 个非文本文件）` : ""}。
      </p>
      {stage.report.warnings.map((w) => <p key={w} className="import-warn">{w}</p>)}
      {stage.report.unresolved.length ? <p className="account-muted">{stage.report.unresolved.length} 条链接未解析（保留原样）：{stage.report.unresolved.slice(0, 3).join("、")}{stage.report.unresolved.length > 3 ? "…" : ""}</p> : null}
      <div className="import-actions">
        {onOpenPage ? <button type="button" className="btn btn-primary" onClick={() => { const id = stage.report.rootPageId; close(); onOpenPage(id); }}>打开「{stage.report.title}」</button> : null}
        <button type="button" className="btn btn-secondary" onClick={close}>关闭</button>
      </div>
    </div>}

    {stage.kind === "failed" && <div className="import-done">
      <p className="account-error" role="alert">{stage.message}</p>
      <div className="import-actions">
        <button type="button" className="btn btn-secondary" onClick={() => setStage({ kind: "pick" })}>重试</button>
        <button type="button" className="btn btn-secondary" onClick={close}>关闭</button>
      </div>
    </div>}
  </div>;
}

export function DataImport({ onBusyChange, onOpenPage }: {
  onBusyChange(busy: boolean): void;
  onOpenPage?(pageId: string): void;
}) {
  const [open, setOpen] = useState<Source | null>(null);
  const sources = useMemo(() => ([
    { id: "folder" as Source, label: "导入本地文件 / 文件夹", desc: "选整个本地文件夹、单个或多个 .md / .txt / .html / 代码文件或 zip，自动兼容编码并保留目录层级。" },
    { id: "obsidian" as Source, label: "从 Obsidian 导入", desc: "选一个库文件夹或它的 zip：双链、附件、frontmatter 一并迁移。" },
    { id: "notion" as Source, label: "从 Notion 导入", desc: "上传 Notion 的「Markdown & CSV」导出 zip：页面树、表格、块样式一并迁移。" },
    { id: "onenote" as Source, label: "从 OneNote 导入", desc: "上传离线笔记本包（.onepkg）、单分区（.one）或本地笔记本文件夹：文本、附件与手写画布一并迁移。" },
  ]), []);
  return <section className="settings-group" aria-label="导入笔记">
    <h2>导入</h2>
    {open
      ? <Wizard source={open} onClose={() => setOpen(null)} onOpenPage={onOpenPage} onBusyChange={onBusyChange} />
      : <>
        {sources.map((source) => (
          <button key={source.id} type="button" className="settings-row settings-row--nav" onClick={() => setOpen(source.id)} data-setting={`import-${source.id}`}>
            <Brand source={source.id} />
            <div className="settings-row__text">
              <label>{source.label}</label>
              <p>{source.desc}</p>
            </div>
            <ChevronRight size={16} className="settings-row__chev" aria-hidden="true" />
          </button>
        ))}
        <p className="settings-group__note">选一个来源开始导入向导。</p>
      </>}
  </section>;
}
