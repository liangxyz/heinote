import { isIgnoredImportPath, normalizeImportPath } from "./folder-import";

/* Browser drag-and-drop & file-picker normalization.
   Snapshots `DataTransferItem.webkitGetAsEntry()` synchronously inside the
   drop event before the browser clears `dataTransfer`, then recursively walks
   dropped directories while short-circuiting ignored directories (.git,
   node_modules, __MACOSX) and looping `readEntries()` past Chromium's 100-item
   page cap. */

interface WebkitFileSystemEntry {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly name: string;
}

interface WebkitFileEntry extends WebkitFileSystemEntry {
  readonly isFile: true;
  file(success: (file: File) => void, error?: (err: DOMException) => void): void;
}

interface WebkitDirectoryReader {
  readEntries(success: (entries: WebkitFileSystemEntry[]) => void, error?: (err: DOMException) => void): void;
}

interface WebkitDirectoryEntry extends WebkitFileSystemEntry {
  readonly isDirectory: true;
  createReader(): WebkitDirectoryReader;
}

type DataTransferItemWithEntry = Omit<DataTransferItem, "webkitGetAsEntry"> & {
  webkitGetAsEntry?: () => WebkitFileSystemEntry | null;
};

export interface DroppedFileEntry {
  path: string;
  file: File;
  fromDirectory: boolean;
}

export interface CapturedDrop {
  entries: WebkitFileSystemEntry[];
  fallbackFiles: File[];
}

/** Synchronously snapshot dropped entries/files before the drop event unwinds. */
export function captureDropPayload(transfer: DataTransfer): CapturedDrop {
  const entries: WebkitFileSystemEntry[] = [];
  if (transfer.items && transfer.items.length > 0) {
    for (let i = 0; i < transfer.items.length; i += 1) {
      const item = transfer.items[i] as DataTransferItemWithEntry;
      if (item.kind !== "file") continue;
      const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
      if (entry) entries.push(entry);
    }
  }
  return {
    entries,
    fallbackFiles: transfer.files ? [...transfer.files] : [],
  };
}

function readFileEntry(entry: WebkitFileEntry): Promise<File> {
  return new Promise((resolve, reject) => {
    entry.file(resolve, (err) => reject(err instanceof Error ? err : new Error(String(err))));
  });
}

function readAllDirectoryEntries(dir: WebkitDirectoryEntry): Promise<WebkitFileSystemEntry[]> {
  const reader = dir.createReader();
  return new Promise((resolve, reject) => {
    const out: WebkitFileSystemEntry[] = [];
    const nextBatch = () => {
      reader.readEntries(
        (batch) => {
          if (!batch.length) {
            resolve(out);
            return;
          }
          out.push(...batch);
          nextBatch();
        },
        (err) => reject(err instanceof Error ? err : new Error(String(err))),
      );
    };
    nextBatch();
  });
}

async function walkEntry(
  entry: WebkitFileSystemEntry,
  prefix: string,
  fromDirectory: boolean,
  out: DroppedFileEntry[],
): Promise<void> {
  const path = prefix ? `${prefix}/${entry.name}` : entry.name;
  if (isIgnoredImportPath(path)) return;
  if (entry.isDirectory) {
    const children = await readAllDirectoryEntries(entry as WebkitDirectoryEntry);
    for (const child of children) {
      await walkEntry(child, path, true, out);
    }
    return;
  }
  if (entry.isFile) {
    const file = await readFileEntry(entry as WebkitFileEntry);
    out.push({ path, file, fromDirectory });
  }
}

/** Recursively expand a previously captured drop payload into normalized file entries. */
export async function resolveCapturedDrop(captured: CapturedDrop): Promise<DroppedFileEntry[]> {
  if (captured.entries.length > 0) {
    const out: DroppedFileEntry[] = [];
    for (const entry of captured.entries) {
      await walkEntry(entry, "", entry.isDirectory, out);
    }
    return out;
  }
  return captured.fallbackFiles.map((file) => {
    const rel = normalizeImportPath(file.webkitRelativePath || file.name);
    return {
      path: rel,
      file,
      fromDirectory: rel.includes("/"),
    };
  });
}

/** Convert an `<input type="file">` / `webkitdirectory` FileList to normalized entries. */
export function entriesFromFileList(files: FileList | readonly File[]): DroppedFileEntry[] {
  return [...files].map((file) => {
    const rel = normalizeImportPath(file.webkitRelativePath || file.name);
    return {
      path: rel,
      file,
      fromDirectory: rel.includes("/"),
    };
  });
}
