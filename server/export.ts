import type { Actor, Row, Store } from "./store.ts";
import { pageName } from "../src/core/block-tree.ts";
import { blockTreeToMarkdown, canvasTreeToMarkdown, wikilinkDescriber } from "../src/core/export-markdown.ts";
import { slidesPageToMarkdown } from "../src/core/slides-agent.ts";
import { typstPageToMarkdown } from "../src/core/typst.ts";
import { cleanAttachmentPath, Namer, safeName, splitFileName } from "../src/core/export-names.ts";
import { extractSourceFileContent, resolveSourceFileExport, type SourceFileSpec } from "../src/core/source-file.ts";
import { isPurging, purgingPageIds } from "../src/core/page-tree.ts";
import type { LoadedNotePage, NotePage, StoredFile } from "../src/core/types.ts";
import { ZipStream } from "../src/core/zip.ts";

/* The member's whole workspace as one zip: each page a Markdown file, the
   attachments beside them, and every record raw in records.json (the
   lossless half — history and fields a Markdown cannot hold). The archive
   is self-contained: a picture's link points into its attachments/. */

/** The page's home plane: the space its shared root points to, else the
 *  plane its own record sits in. (store.page resolves scope the same way.) */
function homeOfPage(pages: Record<string, NotePage>, planes: Map<string, string[]>, pageId: string, fallback: string): string {
  let current: NotePage | undefined = pages[pageId];
  const seen = new Set<string>();
  while (current && !current.share_space_id && current.parent_id && !seen.has(current.id)) {
    seen.add(current.id);
    current = pages[current.parent_id];
  }
  return current?.share_space_id ?? planes.get(pageId)?.[0] ?? fallback;
}

const COLLECTIONS = ["pages", "blocks", "versions", "workspace_settings"] as const;

interface ScopeExport {
  scope: string;
  label: string;
  dir: string;
  pages: LoadedNotePage[];
  records: Record<string, Record<string, Row>>;
}

export interface WriteExportOptions {
  onlyScope?: string;
}

export async function writeExport(out: NodeJS.WritableStream, store: Store, who: Actor, options: WriteExportOptions = {}): Promise<void> {
  // One consistent snapshot of the index; attachment bytes are immutable
  // and read by hash afterwards, outside the transaction.
  store.db.exec("BEGIN DEFERRED");
  let scopeExports: ScopeExport[];
  let state: { pages: Record<string, LoadedNotePage> };
  try {
    const onlyScope = options.onlyScope;
    state = store.projectScopes(who, ["pages", "blocks"], onlyScope);
    const purgingIds = purgingPageIds(state.pages);
    const personal = `user:${who.user.id}`;
    const spaceRows = store
      .all("SELECT s.id,s.name FROM spaces s JOIN members m ON s.id=m.space_id WHERE m.user_id=? ORDER BY s.name", who.user.id)
      .filter((space) => store.scopeAllowed(who, String(space.id)))
      .filter((space) => !onlyScope || String(space.id) === onlyScope);
    const spaceNameById = new Map(spaceRows.map((space) => [String(space.id), String(space.name)]));
    const includePersonal = store.scopeAllowed(who, "personal") && (!onlyScope || onlyScope === personal);
    const scopes = [
      ...(includePersonal ? [personal] : []),
      ...spaceRows.map((space) => String(space.id)),
    ];
    // Each page's record lives in exactly one plane — a shared root's twice:
    // the sharer's plane keeps a pointer record under the same id.
    const planes = new Map<string, string[]>();
    const recordsByScope = new Map<string, Record<string, Record<string, Row>>>();
    for (const scope of scopes) {
      const held: Record<string, Record<string, Row>> = {};
      for (const collection of COLLECTIONS) {
        const rows = store.records(scope, collection).filter((row) => {
          if (collection === "pages") return !purgingIds.has(row.id) && !row.value.purging;
          if (collection === "blocks" || collection === "versions") return !purgingIds.has(String(row.value.page));
          return true;
        });
        held[collection] = Object.fromEntries(rows.map((row) => [row.id, row.value]));
      }
      recordsByScope.set(scope, held);
      for (const id of Object.keys(held.pages)) planes.set(id, [...planes.get(id) ?? [], scope]);
    }
    const homes = new Map(Object.keys(state.pages).filter((id) => !purgingIds.has(id)).map((id) => [id, homeOfPage(state.pages, planes, id, onlyScope ?? personal)]));

    const dirs = new Namer();
    const scopeDir = new Map(scopes.map((scope) => [
      scope,
      dirs.claim(scope === personal ? "个人笔记" : `空间-${safeName(spaceNameById.get(scope) ?? scope)}`),
    ]));
    scopeExports = scopes.map((scope) => ({
      scope,
      label: scope === personal ? "个人笔记" : (spaceNameById.get(scope) ?? scope),
      dir: scopeDir.get(scope)!,
      pages: Object.values(state.pages).filter((page) => !purgingIds.has(page.id) && homes.get(page.id) === scope),
      records: recordsByScope.get(scope)!,
    }));
    store.db.exec("COMMIT");
  } catch (error) {
    try { store.db.exec("ROLLBACK"); } catch { /* already rolled back */ }
    throw error;
  }

  const missing: string[] = [];
  const manifest = {
    version: 1,
    generated_at: new Date().toISOString(),
    account: { handle: who.user.handle, display_name: who.user.displayName },
    scopes: [] as unknown[],
    missing,
  };
  let closed = false;
  out.once("close", () => { closed = true; });
  out.once("error", () => { closed = true; });
  const writeChunk = (chunk: Uint8Array): void | Promise<void> => {
    if (closed || (out as { destroyed?: boolean }).destroyed) {
      throw new Error("客户端已断开导出连接。");
    }
    const ok = out.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    if (ok) return;
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        out.off("drain", onDrain);
        out.off("close", onAbort);
        out.off("error", onError);
      };
      const onDrain = () => { cleanup(); resolve(); };
      const onAbort = () => { cleanup(); reject(new Error("客户端已断开导出连接。")); };
      const onError = (err: Error) => { cleanup(); reject(err); };
      out.once("drain", onDrain);
      out.once("close", onAbort);
      out.once("error", onError);
    });
  };
  const zip = new ZipStream({ write: writeChunk });
  await zip.add("README.md", readme(scopeExports));

  for (const part of scopeExports) {
    const planned = planScopePageExports(part, state.pages);
    const livePageMap = new Map<string, NotePage>(
      Object.values(state.pages)
        .filter((page) => !isPurging(state.pages, page.id))
        .map((page) => [page.id, page]),
    );
    for (const item of planned) {
      const depth = Math.max(0, item.path.split("/").length - 2);
      const body = item.sourceFile
        ? extractSourceFileContent(item.page, livePageMap)
        : pageMarkdown(state.pages, item.page, depth);
      await zip.add(item.path, body);
    }

    const fileRows = store.all("SELECT path FROM files WHERE scope=? ORDER BY path", part.scope);
    for (const row of fileRows) {
      const path = cleanAttachmentPath(String(row.path));
      if (!path) continue;
      const file = store.files.read(part.scope, path);
      if (!file) {
        missing.push(`${part.dir}/attachments/${path}`);
        continue;
      }
      await zip.add(`${part.dir}/attachments/${path}`, file.stream);
    }

    await zip.add(`${part.dir}/records.json`, JSON.stringify(part.records));
    manifest.scopes.push({
      scope: part.scope,
      label: part.label,
      directory: part.dir,
      pages: part.pages.length,
      attachments: fileRows.length,
    });
  }

  await zip.add("export.json", JSON.stringify(manifest, null, 2));
  zip.finish();
}

interface PlannedScopePage {
  page: LoadedNotePage;
  path: string;
  sourceFile: SourceFileSpec | null;
}

/** Plans collision-free archive paths for every page in one scope, restoring
 *  original filenames for source/config/text/typst pages and `.md` for notes. */
function planScopePageExports(part: ScopeExport, allPages: Record<string, LoadedNotePage>): PlannedScopePage[] {
  const inScope = new Set(part.pages.map((page) => page.id));
  const namers = new Map<string, Namer>();
  const namerOf = (dir: string) => {
    let namer = namers.get(dir);
    if (!namer) namers.set(dir, namer = new Namer());
    return namer;
  };
  const containers = new Map<string, { path: string; trashed: boolean }>();
  const folders = new Map<string, { path: string; trashed: boolean }>();
  const fileNames = new Map<string, string>();
  const sourceSpecs = new Map<string, SourceFileSpec | null>();
  const specOf = (page: LoadedNotePage): SourceFileSpec | null => {
    if (!sourceSpecs.has(page.id)) sourceSpecs.set(page.id, resolveSourceFileExport(page));
    return sourceSpecs.get(page.id) ?? null;
  };
  const logical = (path: string) => path.replace(`${part.dir}/trash/`, `${part.dir}/`);
  const ensureFile = (page: LoadedNotePage, inside: { path: string }): string => {
    const existing = fileNames.get(page.id);
    if (existing) return existing;
    const spec = specOf(page);
    const namer = namerOf(logical(inside.path));
    const claimed = spec
      ? namer.claimFile(spec.fileName)
      : namer.claimFile(`${safeName(pageName(page))}.md`);
    fileNames.set(page.id, claimed);
    return claimed;
  };
  const container = (page: LoadedNotePage, guard: Set<string>): { path: string; trashed: boolean } => {
    const held = containers.get(page.id);
    if (held) return held;
    const parent = page.parent_id && !guard.has(page.parent_id) ? allPages[page.parent_id] : undefined;
    let result: { path: string; trashed: boolean };
    if (parent && inScope.has(parent.id)) {
      const above = folder(parent, new Set([...guard, parent.id]));
      result = above.trashed || page.archived
        ? { path: above.path.replace(`${part.dir}/pages/`, `${part.dir}/trash/pages/`), trashed: true }
        : above;
    } else {
      result = { path: `${part.dir}/${page.archived ? "trash/" : ""}pages/`, trashed: page.archived === true };
    }
    containers.set(page.id, result);
    return result;
  };
  const folder = (page: LoadedNotePage, guard: Set<string>): { path: string; trashed: boolean } => {
    const held = folders.get(page.id);
    if (held) return held;
    const inside = container(page, guard);
    const claimedFile = ensureFile(page, inside);
    const stem = specOf(page) ? splitFileName(claimedFile).stem : claimedFile.slice(0, -3);
    const dirName = namerOf(logical(inside.path)).claim(stem);
    const result = { path: `${inside.path}${dirName}/`, trashed: inside.trashed };
    folders.set(page.id, result);
    return result;
  };

  const sorted = [...part.pages].sort((a, b) => pageName(a).localeCompare(pageName(b), "zh-Hans") || a.id.localeCompare(b.id));
  const planned: PlannedScopePage[] = [];
  for (const page of sorted) {
    const inside = container(page, new Set([page.id]));
    const claimedFile = ensureFile(page, inside);
    planned.push({ page, path: `${inside.path}${claimedFile}`, sourceFile: specOf(page) });
  }
  return planned;
}

function pageMarkdown(pages: Record<string, LoadedNotePage>, page: LoadedNotePage, depth: number): string {
  const titleOf = (id: string) => pages[id] && !isPurging(pages, id) ? pageName(pages[id]) : "";
  const prefix = "../".repeat(depth);
  const href = (file: StoredFile) => `${prefix}attachments/${encodeURI(cleanAttachmentPath(file.path) ?? file.path)}`;
  const markdown = page.kind === "canvas"
    ? canvasTreeToMarkdown(page.block_tree, titleOf, href, wikilinkDescriber(titleOf))
    : page.kind === "typst"
      ? typstPageToMarkdown(page)
      : page.kind === "slides"
        ? slidesPageToMarkdown(page, titleOf, href, wikilinkDescriber(titleOf))
        : blockTreeToMarkdown(page.block_tree, titleOf, href, wikilinkDescriber(titleOf));
  const name = pageName(page);
  if (page.kind === "database" && page.database) {
    const columns = page.database.properties.map((property) =>
      `- ${property.name}（${property.type}${property.options?.length ? `：${property.options.join("、")}` : ""}）`).join("\n");
    const views = page.database.views.map((view) => `- ${view.name}（${view.kind}）`).join("\n");
    return `# ${name}\n\n## 属性\n\n${columns || "- （无）"}\n\n## 视图\n\n${views || "- （无）"}\n\n${markdown}\n`;
  }
  return markdown ? `# ${name}\n\n${markdown}\n` : `# ${name}\n`;
}

function readme(exports: ScopeExport[]): string {
  const scopes = exports.map((part) =>
    `- \`${part.dir}/\` — ${part.label}：\`pages/\` 每页一个 Markdown、\`trash/\` 回收站、\`attachments/\` 图片与文件、\`records.json\` 无损原始记录（含历史版本）`).join("\n");
  return `# 小黑笔记导出\n\n每个目录对应一个可见范围（个人笔记或空间）：\n\n${scopes || "- （无可导出内容）"}\n\n\`export.json\` 说明导出的范围与时间。\n\n- Markdown 中的图片与文件链接指向本压缩包内的 \`attachments/\`。\n- 页面引用保持为页面名称。\n- 完整字段、历史版本与数据库视图定义见各目录的 \`records.json\`。\n`;
}
