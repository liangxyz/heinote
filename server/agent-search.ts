import type { Express, Request } from "express";
import { BoundedRateLimiter } from "./rate-limit.ts";
import type { Actor, Store } from "./store.ts";
import { fail } from "./store.ts";
import type { Block, BlockTree, InlineContent, NotePage, SimpleTable } from "../src/core/types.ts";
import { blocksInOrder, normalizeBlockTree, orderedBlocks, pageFirstLine } from "../src/core/block-tree.ts";
import { inlinePlainText, inlineReadableText } from "../src/core/inline-content.ts";
import { memoSummaryTitle } from "../src/core/memos.ts";
import { tableCells, tableGrid } from "../src/core/simple-table.ts";
import { readableDescriber } from "../src/core/export-markdown.ts";
import { contentOfRuns } from "../src/core/stored-runs.ts";
import { parseBlockRecordId } from "../src/platform/record-ids.ts";
import { searchWorkspaceChatMessages, type ChatSearchMatch } from "./page-chat.ts";
import { foldSearch, type IndexedPageRow } from "./search-index.ts";

/** Comparison form for search text: NFKC folds width and composition — full-width
 *  ＡＢＣ compares as ABC, half-width katakana as full width, and か + U+3099 as
 *  the single kana が — then lower case makes Latin matching case-free. The excerpt keeps the
 *  page's own text; only the comparison is folded. */
function fold(text: string): string {
  return foldSearch(text);
}

export interface SearchPagesOptions {
  q: string;
  space?: string;
  includeArchived?: string | boolean;
  limit?: number;
  offset?: number;
}

interface ProjectedMeta {
  id: string;
  plane: string;
  kind: NotePage["kind"];
  parent_id: string | null;
  share_space_id: string | null;
  icon: string;
  archived: boolean;
  purging: boolean;
  shelved: boolean;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  title: string;
  folded_title: string;
  tags: string[];
  linked_page_ids: string[];
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === "object" && !Array.isArray(v));

function parseStringArray(raw: string): string[] {
  if (!raw || raw === "[]") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
  } catch {
    return [];
  }
}

function rowToMeta(row: IndexedPageRow, plane: string): ProjectedMeta {
  return {
    id: row.page_id,
    plane,
    kind: (row.kind || "document") as NotePage["kind"],
    parent_id: row.parent_id ?? null,
    share_space_id: row.share_space_id ?? null,
    icon: row.icon ?? "",
    archived: Boolean(row.archived),
    purging: Boolean(row.purging),
    shelved: Boolean(row.shelved),
    created_at: row.created_at ?? "",
    updated_at: row.updated_at ?? "",
    completed_at: row.completed_at ?? null,
    title: row.title ?? "",
    folded_title: row.folded_title ?? "",
    tags: parseStringArray(row.tags_json),
    linked_page_ids: parseStringArray(row.linked_page_ids_json),
  };
}

/** Mirror `Projector.project` page ownership & `withoutUnhomed` rules using only
 *  lightweight indexed page rows (zero block JSON parsing). */
function projectPageMeta(
  rows: readonly IndexedPageRow[],
  personalScope: string,
  orderedScopes: readonly string[],
): Map<string, ProjectedMeta> {
  const byScope = new Map<string, IndexedPageRow[]>();
  for (const row of rows) {
    let list = byScope.get(row.scope);
    if (!list) byScope.set(row.scope, list = []);
    list.push(row);
  }

  const chosen = new Map<string, ProjectedMeta>();
  if (orderedScopes.includes(personalScope)) {
    for (const row of byScope.get(personalScope) ?? []) {
      chosen.set(row.page_id, rowToMeta(row, personalScope));
    }
  }

  for (const scope of orderedScopes) {
    if (scope === personalScope) continue;
    const scopeRows = byScope.get(scope);
    if (!scopeRows?.length) continue;
    const read = new Map<string, IndexedPageRow>();
    for (const row of scopeRows) read.set(row.page_id, row);

    const claimed = (id: string) => {
      const own = chosen.get(id);
      return own !== undefined && !(own.plane === personalScope && own.share_space_id === scope);
    };

    const admitted = new Map<string, IndexedPageRow>();
    for (const [id, row] of read) {
      if (row.share_space_id === scope && !claimed(id)) admitted.set(id, row);
    }
    for (let frontier = [...admitted.keys()]; frontier.length;) {
      const parents = new Set(frontier);
      frontier = [];
      for (const [id, row] of read) {
        if (admitted.has(id) || claimed(id) || row.share_space_id || !row.parent_id || !parents.has(row.parent_id)) continue;
        admitted.set(id, row);
        frontier.push(id);
      }
    }
    for (const [id, row] of admitted) {
      const own = chosen.get(id);
      const parentId = row.share_space_id === scope ? own?.parent_id ?? null : (row.parent_id ?? null);
      const meta = rowToMeta(row, scope);
      meta.parent_id = parentId;
      chosen.set(id, meta);
    }
  }

  // `withoutUnhomed`: drop any page whose ancestor trail stops at a missing parent
  // without passing through a shared root.
  const ancestryOf = (pageId: string): ProjectedMeta[] => {
    const trail: ProjectedMeta[] = [];
    const seen = new Set<string>();
    let cur = chosen.get(pageId);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      trail.unshift(cur);
      cur = cur.parent_id ? chosen.get(cur.parent_id) : undefined;
    }
    return trail;
  };
  const lost: string[] = [];
  for (const id of chosen.keys()) {
    const trail = ancestryOf(id);
    if (!trail.length || (trail[0].parent_id && !trail.some((p) => p.share_space_id))) {
      lost.push(id);
    }
  }
  for (const id of lost) chosen.delete(id);
  return chosen;
}

function tableOfRecordValue(value: unknown): SimpleTable | undefined {
  if (!isObj(value) || !isObj(value.rows)) return undefined;
  const rows: SimpleTable["rows"] = {};
  for (const [id, row] of Object.entries(value.rows)) {
    if (!isObj(row)) continue;
    const rawCells = isObj(row.cells) ? row.cells : {};
    const cells: Record<string, InlineContent> = {};
    for (const [col, cell] of Object.entries(rawCells)) {
      cells[col] = contentOfRuns(cell);
    }
    rows[id] = { ...(row as unknown as SimpleTable["rows"][string]), cells };
  }
  return { ...(value as unknown as SimpleTable), rows };
}

function blockTreeFromBundle(blocks: ReadonlyArray<{ id: string; value: Record<string, unknown> }>): BlockTree {
  const byId: Record<string, unknown> = {};
  for (const row of blocks) {
    const parsed = parseBlockRecordId(row.id);
    if (!parsed) continue;
    const raw = row.value;
    byId[parsed.blockId] = {
      ...raw,
      id: parsed.blockId,
      content: contentOfRuns(raw.content),
      ...(raw.table !== undefined ? { table: tableOfRecordValue(raw.table) } : {}),
    };
  }
  return normalizeBlockTree({ by_id: byId as Record<string, Block> });
}

export function searchPages(store: Store, who: Actor, options: SearchPagesOptions) {
  const q = fold(options.q.trim());
  if (!q) fail(400, "请提供搜索关键词 q。", "bad_request");

  const personalScope = `user:${who.user.id}`;
  const spaceParam = options.space;
  const wanted = spaceParam === undefined ? undefined
    : store.scope(who, spaceParam === "personal" ? "personal" : spaceParam);

  const spaceNames = new Map<string, string>();
  const allVisibleScopes: string[] = [];
  if (store.scopeAllowed(who, "personal")) allVisibleScopes.push(personalScope);
  for (const row of store.all("SELECT s.id, s.name FROM spaces s JOIN members m ON s.id=m.space_id WHERE m.user_id=?", who.user.id)) {
    const sid = String(row.id);
    spaceNames.set(sid, String(row.name));
    if (store.scopeAllowed(who, sid)) allVisibleScopes.push(sid);
  }

  const limit = Math.min(Math.max(Number(options.limit) || 12, 1), 100);
  const offset = Math.max(Number(options.offset) || 0, 0);
  const rawArchived = typeof options.includeArchived === "boolean"
    ? (options.includeArchived ? "true" : "false")
    : typeof options.includeArchived === "string" ? options.includeArchived.trim().toLowerCase() : "";
  const archivedMode: "exclude" | "include" | "only" =
    rawArchived === "only" ? "only"
    : rawArchived === "1" || rawArchived === "true" ? "include"
    : "exclude";

  const activeScopes = wanted
    ? (allVisibleScopes.includes(wanted) ? [wanted] : [])
    : allVisibleScopes;
  if (!activeScopes.length) {
    return { hits: [], total: 0, archivedTotal: 0, hasMore: false, nextOffset: null };
  }

  // Incremental index catch-up: only processes changed rows since last watermark.
  // Also refresh `pages` metadata for other visible scopes so cross-space todo links stay current.
  store.searchIndex.sync(activeScopes, allVisibleScopes);

  const pageRows = store.searchIndex.pagesInScopes(activeScopes);
  const pages = projectPageMeta(pageRows, personalScope, activeScopes);

  // Memoized ancestry / trash / shelved / scope helpers over lightweight metadata.
  const trashCache = new Map<string, boolean>();
  const isTrashed = (pageId: string): boolean => {
    const cached = trashCache.get(pageId);
    if (cached !== undefined) return cached;
    const seen = new Set<string>();
    let cur = pages.get(pageId);
    let result = false;
    while (cur && !seen.has(cur.id)) {
      if (cur.archived || cur.purging) { result = true; break; }
      seen.add(cur.id);
      cur = cur.parent_id ? pages.get(cur.parent_id) : undefined;
    }
    trashCache.set(pageId, result);
    return result;
  };

  const shelvedCache = new Map<string, boolean>();
  const isPageShelved = (pageId: string): boolean => {
    const cached = shelvedCache.get(pageId);
    if (cached !== undefined) return cached;
    const seen = new Set<string>();
    let cur = pages.get(pageId);
    let result = false;
    while (cur && !seen.has(cur.id)) {
      if (cur.shelved) { result = true; break; }
      seen.add(cur.id);
      cur = cur.parent_id ? pages.get(cur.parent_id) : undefined;
    }
    shelvedCache.set(pageId, result);
    return result;
  };

  const scopeCache = new Map<string, string>();
  const scopeOf = (page: ProjectedMeta): string => {
    const cached = scopeCache.get(page.id);
    if (cached !== undefined) return cached;
    let cur = page;
    const seen = new Set<string>();
    while (!cur.share_space_id && cur.parent_id && !seen.has(cur.id)) {
      seen.add(cur.id);
      const parent = pages.get(cur.parent_id);
      if (!parent) break;
      cur = parent;
    }
    const resolved = cur.share_space_id ?? personalScope;
    scopeCache.set(page.id, resolved);
    return resolved;
  };

  const treeCache = new Map<string, BlockTree>();
  const loadTree = (scope: string, pageId: string): BlockTree => {
    const key = `${scope}\0${pageId}`;
    let tree = treeCache.get(key);
    if (!tree) {
      tree = blockTreeFromBundle(store.pageBundle(scope, pageId).blocks);
      treeCache.set(key, tree);
    }
    return tree;
  };

  const resolvedTitleCache = new Map<string, string>();
  const resolvedPageName = (page: ProjectedMeta): string => {
    if (page.title) return page.title;
    const cached = resolvedTitleCache.get(page.id);
    if (cached !== undefined) return cached;
    const tree = loadTree(page.plane, page.id);
    const first = pageFirstLine({ block_tree: tree });
    const name = first || "Untitled";
    resolvedTitleCache.set(page.id, name);
    return name;
  };

  const readable = readableDescriber((pageId) => {
    const target = pages.get(pageId);
    return target ? resolvedPageName(target) : "";
  });

  const crumbOf = (page: ProjectedMeta): string => {
    const trail: ProjectedMeta[] = [];
    const seen = new Set<string>();
    let cur: ProjectedMeta | undefined = page;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      trail.unshift(cur);
      cur = cur.parent_id ? pages.get(cur.parent_id) : undefined;
    }
    return trail.slice(0, -1).map((item) => resolvedPageName(item)).join(" / ");
  };

  // Indexed recall across blocks, todo linked titles, and page chat messages.
  const { textKeys, fileKeys } = store.searchIndex.findBlockMatches(activeScopes, q);
  const todoLinkedHitIds = activeScopes.includes(personalScope)
    ? store.searchIndex.findTodoIdsWithMatchingLinkedTitle(personalScope, q)
    : new Set<string>();
  const chatHitsByKey = new Map<string, ChatSearchMatch>(
    searchWorkspaceChatMessages(store, who, q, wanted).map((m) => [`${m.scope}\0${m.pageId}`, m]),
  );

  const untitledMatchesQ = "untitled".includes(q);
  const qTag = q.startsWith("#") ? q.slice(1) : q;

  type Candidate =
    | {
        kind: "ready";
        hit: Record<string, unknown>;
        rank: number;
        updated: string;
        archived: boolean;
      }
    | {
        kind: "lazy-doc";
        page: ProjectedMeta;
        scope: string;
        rank: number;
        updated: string;
        archived: boolean;
        chatMatch?: ChatSearchMatch;
      }
    | {
        kind: "lazy-todo";
        page: ProjectedMeta;
        scope: string;
        rank: number;
        updated: string;
        archived: boolean;
      };

  const activeCandidates: Candidate[] = [];
  const archivedCandidates: Candidate[] = [];
  const pushCandidate = (candidate: Candidate) => {
    if (candidate.archived) archivedCandidates.push(candidate);
    else activeCandidates.push(candidate);
  };

  for (const page of pages.values()) {
    if (isTrashed(page.id)) continue;
    const scope = scopeOf(page);
    if (wanted && scope !== wanted) continue;
    const pageKey = `${page.plane}\0${page.id}`;

    if (page.kind === "memo") {
      if (!scope.startsWith("user:")) continue;
      const parentMemo = page.parent_id ? pages.get(page.parent_id) : undefined;
      if (page.parent_id && (!parentMemo || parentMemo.kind !== "memo" || isTrashed(parentMemo.id))) continue;
      const matchedTag = qTag ? page.tags.find((tag) => fold(tag).includes(qTag)) : undefined;
      const blockMatched = textKeys.has(pageKey);
      if (!blockMatched && !matchedTag) continue;

      const tree = loadTree(page.plane, page.id);
      const lines = orderedBlocks(tree).map((block) => inlineReadableText(block.content, readable));
      const matchedLine = lines.find((line) => fold(line).includes(q));
      if (!matchedLine && !matchedTag) continue;
      const summary = memoSummaryTitle(lines.join("\n"));
      const isComment = Boolean(page.parent_id);
      const foldedSummary = fold(summary);
      const rank = foldedSummary.startsWith(q) ? 0 : foldedSummary.includes(q) || matchedTag ? 1 : 2;
      const library = store.knowledgeBases.get(scope);
      const archived = Boolean(library?.archived);
      pushCandidate({
        kind: "ready",
        rank,
        updated: page.updated_at,
        archived,
        hit: {
          id: page.id,
          title: isComment ? (matchedLine ?? summary).slice(0, 60) : summary,
          scope,
          spaceId: "personal",
          icon: "",
          kind: page.kind,
          space: "个人空间",
          crumb: isComment ? "闪念 / 批注" : (page.tags.length ? `闪念 · #${page.tags.slice(0, 3).join(" #")}` : "闪念"),
          tags: page.tags,
          createdAt: page.created_at,
          ...(isComment ? { memoParentId: page.parent_id, memoComment: true } : {}),
          ...(matchedLine ? { excerpt: matchedLine.slice(0, 90) } : matchedTag ? { excerpt: `#${matchedTag}` } : {}),
          ...(archived ? { archived: true } : {}),
        },
      });
      continue;
    }

    if (page.kind === "todo") {
      if (!scope.startsWith("user:")) continue;
      const library = store.knowledgeBases.get(scope);
      const archived = Boolean(library?.archived);
      const completedAt = page.completed_at;
      const buildTodoHit = (title: string, excerpt?: string) => ({
        id: page.id,
        title: title || "无标题待办",
        scope,
        spaceId: "personal",
        icon: "",
        kind: page.kind,
        space: "个人空间",
        crumb: completedAt ? "待办 · 已完成" : "待办",
        completed: Boolean(completedAt),
        completedAt,
        createdAt: page.created_at,
        ...(excerpt !== undefined ? { excerpt } : {}),
        ...(archived ? { archived: true } : {}),
      });

      if (page.title) {
        if (page.folded_title.startsWith(q)) {
          pushCandidate({ kind: "ready", rank: 0, updated: page.updated_at, archived, hit: buildTodoHit(page.title) });
          continue;
        }
        if (page.folded_title.includes(q)) {
          pushCandidate({ kind: "ready", rank: 1, updated: page.updated_at, archived, hit: buildTodoHit(page.title) });
          continue;
        }
      }

      const bodyHit = textKeys.has(pageKey) || fileKeys.has(pageKey) || todoLinkedHitIds.has(page.id);
      if (!bodyHit && !(page.title === "" && untitledMatchesQ)) continue;

      if (!page.title) {
        // Unnamed todo: resolve its effective title (first line or "Untitled") to rank accurately.
        const rawTitle = resolvedPageName(page);
        const foldedTitle = fold(rawTitle);
        if (foldedTitle.startsWith(q)) {
          pushCandidate({ kind: "ready", rank: 0, updated: page.updated_at, archived, hit: buildTodoHit(rawTitle) });
          continue;
        }
        if (foldedTitle.includes(q)) {
          pushCandidate({ kind: "ready", rank: 1, updated: page.updated_at, archived, hit: buildTodoHit(rawTitle) });
          continue;
        }
        if (!bodyHit) continue;
      }

      pushCandidate({ kind: "lazy-todo", page, scope, rank: 2, updated: page.updated_at, archived });
      continue;
    }

    // Document / database / canvas / app pages.
    const library = store.knowledgeBases.get(scope);
    const spaceId = scope.startsWith("user:") ? "personal" : (library ? scope : "personal");
    const archived = isPageShelved(page.id) || Boolean(library?.archived);
    const chatMatch = chatHitsByKey.get(`${scope}\0${page.id}`);

    const buildDocHit = (
      title: string,
      extra: { excerpt?: string; blockId?: string; chatMessageId?: string } = {},
    ): Record<string, unknown> => ({
      id: page.id,
      title,
      scope,
      spaceId,
      icon: page.icon,
      kind: page.kind,
      space: scope.startsWith("user:") ? "个人空间" : (spaceNames.get(scope) ?? scope),
      crumb: crumbOf(page),
      ...(extra.excerpt !== undefined ? { excerpt: extra.excerpt } : {}),
      ...(extra.blockId !== undefined ? { blockId: extra.blockId } : {}),
      ...(extra.chatMessageId !== undefined ? { chatMessageId: extra.chatMessageId, chatMatch: true } : {}),
      ...(archived ? { archived: true } : {}),
    });

    if (page.title) {
      if (page.folded_title.startsWith(q)) {
        pushCandidate({ kind: "ready", rank: 0, updated: page.updated_at, archived, hit: buildDocHit(page.title) });
        continue;
      }
      if (page.folded_title.includes(q)) {
        pushCandidate({ kind: "ready", rank: 1, updated: page.updated_at, archived, hit: buildDocHit(page.title) });
        continue;
      }
      if (textKeys.has(pageKey)) {
        pushCandidate({ kind: "lazy-doc", page, scope, rank: 2, updated: page.updated_at, archived, chatMatch });
        continue;
      }
      if (chatMatch) {
        pushCandidate({
          kind: "ready",
          rank: 3,
          updated: page.updated_at,
          archived,
          hit: buildDocHit(page.title, {
            excerpt: `${chatMatch.authorName}: ${chatMatch.excerpt}`.slice(0, 90),
            chatMessageId: chatMatch.messageId,
          }),
        });
      }
      continue;
    }

    // Unnamed page: only touch its blocks when indexed body/chat or "untitled" matched.
    const bodyMatched = textKeys.has(pageKey);
    if (!bodyMatched && !chatMatch && !untitledMatchesQ) continue;

    const effectiveTitle = resolvedPageName(page);
    const foldedEffective = fold(effectiveTitle);
    if (foldedEffective.startsWith(q)) {
      pushCandidate({ kind: "ready", rank: 0, updated: page.updated_at, archived, hit: buildDocHit(effectiveTitle) });
      continue;
    }
    if (foldedEffective.includes(q)) {
      pushCandidate({ kind: "ready", rank: 1, updated: page.updated_at, archived, hit: buildDocHit(effectiveTitle) });
      continue;
    }
    if (bodyMatched) {
      pushCandidate({ kind: "lazy-doc", page, scope, rank: 2, updated: page.updated_at, archived, chatMatch });
      continue;
    }
    if (chatMatch) {
      pushCandidate({
        kind: "ready",
        rank: 3,
        updated: page.updated_at,
        archived,
        hit: buildDocHit(effectiveTitle, {
          excerpt: `${chatMatch.authorName}: ${chatMatch.excerpt}`.slice(0, 90),
          chatMessageId: chatMatch.messageId,
        }),
      });
    }
  }

  const byRank = (a: Candidate, b: Candidate) => a.rank - b.rank || b.updated.localeCompare(a.updated);
  activeCandidates.sort(byRank);
  archivedCandidates.sort(byRank);

  const hydrateCandidate = (candidate: Candidate): Record<string, unknown> | null => {
    if (candidate.kind === "ready") return candidate.hit;

    if (candidate.kind === "lazy-todo") {
      const { page, scope, archived } = candidate;
      const tree = loadTree(page.plane, page.id);
      let matchedNote: string | undefined;
      for (const block of orderedBlocks(tree)) {
        const text = inlineReadableText(block.content, readable);
        const line = block.kind === "file" && block.file ? (text ? `${text} ${block.file.name}` : block.file.name) : text;
        if (line && fold(line).includes(q)) {
          matchedNote = line;
          break;
        }
      }
      let matchedLink: string | undefined;
      if (!matchedNote && page.linked_page_ids.length) {
        for (const pid of page.linked_page_ids) {
          const target = pages.get(pid);
          let name = target ? resolvedPageName(target) : "";
          if (!name) {
            const rec = store.pageRecord(who, pid);
            const runs = Array.isArray(rec?.title_content) ? (rec.title_content as Array<{ text?: string }>) : [];
            name = runs.map((r) => r.text ?? "").join("");
          }
          if (name && fold(name).includes(q)) {
            matchedLink = name;
            break;
          }
        }
      }
      if (!matchedNote && !matchedLink) return null;
      const excerpt = matchedNote ? matchedNote.slice(0, 90) : `@${matchedLink!.slice(0, 88)}`;
      const completedAt = page.completed_at;
      return {
        id: page.id,
        title: resolvedPageName(page) || "无标题待办",
        scope,
        spaceId: "personal",
        icon: "",
        kind: page.kind,
        space: "个人空间",
        crumb: completedAt ? "待办 · 已完成" : "待办",
        completed: Boolean(completedAt),
        completedAt,
        createdAt: page.created_at,
        excerpt,
        ...(archived ? { archived: true } : {}),
      };
    }

    // lazy-doc: load this single page's blocks and short-circuit on the first matching block in reading order.
    const { page, scope, archived, chatMatch } = candidate;
    const tree = loadTree(page.plane, page.id);
    let matchedLine: string | undefined;
    let matchedBlockId: string | undefined;
    for (const block of blocksInOrder(tree)) {
      const line = block.kind === "table"
        ? tableCells(tableGrid(block.table)).flat().map(inlinePlainText).filter(Boolean).join(" · ")
        : inlineReadableText(block.content, readable);
      if (line && fold(line).includes(q)) {
        matchedLine = line;
        matchedBlockId = block.id;
        break;
      }
    }
    const library = store.knowledgeBases.get(scope);
    const spaceId = scope.startsWith("user:") ? "personal" : (library ? scope : "personal");
    const base = {
      id: page.id,
      title: resolvedPageName(page),
      scope,
      spaceId,
      icon: page.icon,
      kind: page.kind,
      space: scope.startsWith("user:") ? "个人空间" : (spaceNames.get(scope) ?? scope),
      crumb: crumbOf(page),
      ...(archived ? { archived: true } : {}),
    };
    if (matchedLine !== undefined) {
      return { ...base, excerpt: matchedLine.slice(0, 90), blockId: matchedBlockId };
    }
    if (chatMatch) {
      return {
        ...base,
        excerpt: `${chatMatch.authorName}: ${chatMatch.excerpt}`.slice(0, 90),
        chatMessageId: chatMatch.messageId,
        chatMatch: true,
      };
    }
    return null;
  };

  const pool = archivedMode === "only"
    ? archivedCandidates
    : archivedMode === "include"
      ? [...activeCandidates, ...archivedCandidates]
      : activeCandidates;

  const total = pool.length;
  const hits: Record<string, unknown>[] = [];
  for (let i = offset; i < pool.length && hits.length < limit; i += 1) {
    const hydrated = hydrateCandidate(pool[i]);
    if (hydrated) hits.push(hydrated);
  }
  const hasMore = offset + hits.length < total;
  return {
    hits,
    total,
    archivedTotal: archivedCandidates.length,
    hasMore,
    nextOffset: hasMore ? offset + hits.length : null,
  };
}

/** Mirrors the window's quick-find ranking: titles that start with the query,
 *  then titles holding it, then pages whose body holds it — newest first
 *  within each band, at most 12 by default. `space` limits the search to one
 *  scope ("personal" or a space id); without it every scope the actor's token
 *  account can read is searched. */
export function attachAgentSearch(app: Express, store: Store, actor: (req: Request) => Actor): void {
  const searchLimiter = new BoundedRateLimiter({ windowMs: 60_000, max: 120 });
  app.get("/api/v1/search", (req, res) => {
    const who = actor(req);
    searchLimiter.consume(who.user.id, "搜索请求过于频繁，请稍后再试。");
    const q = typeof req.query.q === "string" ? req.query.q.slice(0, 500) : "";
    const space = typeof req.query.space === "string" ? req.query.space : undefined;
    const includeArchived = typeof req.query.include_archived === "string" ? req.query.include_archived : undefined;
    const limit = Number(req.query.limit) || undefined;
    const offset = Number(req.query.offset) || undefined;
    res.json(searchPages(store, who, { q, space, includeArchived, limit, offset }));
  });
}
