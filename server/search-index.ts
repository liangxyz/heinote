import type { DatabaseSync } from "node:sqlite";
import { inlinePlainText, inlineReadableText } from "../src/core/inline-content.ts";
import { readableDescriber } from "../src/core/export-markdown.ts";
import { extractMentionedPageIds, formatChatPlainText } from "../src/core/page-chat.ts";
import { tableCells, tableGrid } from "../src/core/simple-table.ts";
import { contentOfRuns } from "../src/core/stored-runs.ts";
import { parseBlockRecordId } from "../src/platform/record-ids.ts";
import type { InlineContent, SimpleTable } from "../src/core/types.ts";

/**
 * Derived SQLite search index (pages metadata, block plain text + FTS5 trigram,
 * page mention references, and chat messages + FTS5 trigram).
 *
 * `records` and `page_messages` remain the sole sources of truth. All writes to
 * `records` are already captured by `record_seq` / `record_changes` triggers,
 * and `page_messages` mutations are queued into `search_chat_queue` by trigger.
 * Before querying, `sync()` catches up incrementally in O(changed rows), so
 * searches never re-parse the vault or run `Projector` over all blocks.
 */

const SEARCH_INDEX_SCHEMA_VERSION = "1";

export const SEARCH_INDEX_DDL = `
  CREATE TABLE IF NOT EXISTS search_meta(
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS search_cursors(
    scope TEXT NOT NULL,
    collection TEXT NOT NULL,
    seq INTEGER NOT NULL,
    PRIMARY KEY(scope, collection)
  );

  CREATE TABLE IF NOT EXISTS search_pages(
    scope TEXT NOT NULL,
    page_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'document',
    parent_id TEXT,
    share_space_id TEXT,
    icon TEXT NOT NULL DEFAULT '',
    archived INTEGER NOT NULL DEFAULT 0,
    purging INTEGER NOT NULL DEFAULT 0,
    shelved INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT '',
    completed_at TEXT,
    title TEXT NOT NULL DEFAULT '',
    folded_title TEXT NOT NULL DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]',
    folded_tags TEXT NOT NULL DEFAULT '',
    linked_page_ids_json TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY(scope, page_id)
  );
  CREATE INDEX IF NOT EXISTS search_pages_scope_kind ON search_pages(scope, kind);
  CREATE INDEX IF NOT EXISTS search_pages_page_id ON search_pages(page_id);

  CREATE TABLE IF NOT EXISTS search_blocks(
    rowid INTEGER PRIMARY KEY,
    scope TEXT NOT NULL,
    record_id TEXT NOT NULL,
    page_id TEXT NOT NULL,
    block_id TEXT NOT NULL,
    folded_text TEXT NOT NULL DEFAULT '',
    file_name_folded TEXT NOT NULL DEFAULT '',
    UNIQUE(scope, record_id)
  );
  CREATE INDEX IF NOT EXISTS search_blocks_page ON search_blocks(scope, page_id);

  CREATE VIRTUAL TABLE IF NOT EXISTS search_blocks_fts USING fts5(
    folded_text,
    file_name_folded,
    content='search_blocks',
    content_rowid='rowid',
    tokenize='trigram case_sensitive 1'
  );

  CREATE TABLE IF NOT EXISTS search_refs(
    scope TEXT NOT NULL,
    source_kind TEXT NOT NULL,
    source_id TEXT NOT NULL,
    page_id TEXT NOT NULL,
    ref_page_id TEXT NOT NULL,
    PRIMARY KEY(scope, source_kind, source_id, ref_page_id)
  );
  CREATE INDEX IF NOT EXISTS search_refs_target ON search_refs(ref_page_id, scope);
  CREATE INDEX IF NOT EXISTS search_refs_source ON search_refs(scope, source_kind, source_id);

  CREATE TABLE IF NOT EXISTS search_chat(
    rowid INTEGER PRIMARY KEY,
    message_id TEXT NOT NULL UNIQUE,
    scope TEXT NOT NULL,
    page_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT '',
    folded_text TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS search_chat_scope_page ON search_chat(scope, page_id, created_at DESC);

  CREATE VIRTUAL TABLE IF NOT EXISTS search_chat_fts USING fts5(
    folded_text,
    content='search_chat',
    content_rowid='rowid',
    tokenize='trigram case_sensitive 1'
  );

  CREATE TABLE IF NOT EXISTS search_chat_queue(
    message_id TEXT PRIMARY KEY,
    deleted INTEGER NOT NULL DEFAULT 0
  );
`;

const ENQUEUE_CHAT = (alias: string, deleted: number) => `
  UPDATE search_chat_queue SET deleted=${deleted} WHERE message_id=${alias}.id;
  INSERT INTO search_chat_queue(message_id, deleted) SELECT ${alias}.id, ${deleted}
    WHERE NOT EXISTS(SELECT 1 FROM search_chat_queue WHERE message_id=${alias}.id);
`;

export const SEARCH_INDEX_TRIGGERS = `
  DROP TRIGGER IF EXISTS search_blocks_fts_ai;
  DROP TRIGGER IF EXISTS search_blocks_fts_ad;
  DROP TRIGGER IF EXISTS search_blocks_fts_au;
  CREATE TRIGGER search_blocks_fts_ai AFTER INSERT ON search_blocks BEGIN
    INSERT INTO search_blocks_fts(rowid, folded_text, file_name_folded)
    VALUES (new.rowid, new.folded_text, new.file_name_folded);
  END;
  CREATE TRIGGER search_blocks_fts_ad AFTER DELETE ON search_blocks BEGIN
    INSERT INTO search_blocks_fts(search_blocks_fts, rowid, folded_text, file_name_folded)
    VALUES ('delete', old.rowid, old.folded_text, old.file_name_folded);
  END;
  CREATE TRIGGER search_blocks_fts_au AFTER UPDATE OF folded_text, file_name_folded ON search_blocks BEGIN
    INSERT INTO search_blocks_fts(search_blocks_fts, rowid, folded_text, file_name_folded)
    VALUES ('delete', old.rowid, old.folded_text, old.file_name_folded);
    INSERT INTO search_blocks_fts(rowid, folded_text, file_name_folded)
    VALUES (new.rowid, new.folded_text, new.file_name_folded);
  END;

  DROP TRIGGER IF EXISTS search_chat_fts_ai;
  DROP TRIGGER IF EXISTS search_chat_fts_ad;
  DROP TRIGGER IF EXISTS search_chat_fts_au;
  CREATE TRIGGER search_chat_fts_ai AFTER INSERT ON search_chat BEGIN
    INSERT INTO search_chat_fts(rowid, folded_text) VALUES (new.rowid, new.folded_text);
  END;
  CREATE TRIGGER search_chat_fts_ad AFTER DELETE ON search_chat BEGIN
    INSERT INTO search_chat_fts(search_chat_fts, rowid, folded_text) VALUES ('delete', old.rowid, old.folded_text);
  END;
  CREATE TRIGGER search_chat_fts_au AFTER UPDATE OF folded_text ON search_chat BEGIN
    INSERT INTO search_chat_fts(search_chat_fts, rowid, folded_text) VALUES ('delete', old.rowid, old.folded_text);
    INSERT INTO search_chat_fts(rowid, folded_text) VALUES (new.rowid, new.folded_text);
  END;

  DROP TRIGGER IF EXISTS search_page_messages_ai;
  DROP TRIGGER IF EXISTS search_page_messages_au;
  DROP TRIGGER IF EXISTS search_page_messages_ad;
  CREATE TRIGGER search_page_messages_ai AFTER INSERT ON page_messages BEGIN
    ${ENQUEUE_CHAT("NEW", 0)}
  END;
  CREATE TRIGGER search_page_messages_au AFTER UPDATE OF scope, page_id, body, quote_preview ON page_messages BEGIN
    ${ENQUEUE_CHAT("NEW", 0)}
  END;
  CREATE TRIGGER search_page_messages_ad AFTER DELETE ON page_messages BEGIN
    ${ENQUEUE_CHAT("OLD", 1)}
  END;
`;

export function foldSearch(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

function canUseTrigram(foldedQuery: string): boolean {
  if (!foldedQuery || foldedQuery.includes("\0")) return false;
  let count = 0;
  for (const _ch of foldedQuery) {
    count += 1;
    if (count >= 3) return true;
  }
  return false;
}

function ftsPhrase(foldedQuery: string): string {
  return `"${foldedQuery.replace(/"/g, '""')}"`;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === "object" && !Array.isArray(v));

function extractTitleFromRawPage(raw: Record<string, unknown>): string {
  if (raw.title_content !== undefined) {
    return inlinePlainText(contentOfRuns(raw.title_content));
  }
  return typeof raw.title === "string" ? raw.title : "";
}

function tableOfRawBlock(value: unknown): SimpleTable | undefined {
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

function collectMentionPageIds(content: InlineContent): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const run of content) {
    if (run.mention?.kind === "page" && run.mention.page_id && !seen.has(run.mention.page_id)) {
      seen.add(run.mention.page_id);
      ids.push(run.mention.page_id);
    }
  }
  return ids;
}

export interface IndexedPageRow {
  scope: string;
  page_id: string;
  kind: string;
  parent_id: string | null;
  share_space_id: string | null;
  icon: string;
  archived: number;
  purging: number;
  shelved: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  title: string;
  folded_title: string;
  tags_json: string;
  folded_tags: string;
  linked_page_ids_json: string;
}

export interface ChatCandidateRow {
  message_id: string;
  scope: string;
  page_id: string;
  created_at: string;
}

export class SearchIndex {
  private schemaReady = false;
  private readonly db: DatabaseSync;
  private readonly inTx: () => boolean;
  private readonly stmts = new Map<string, ReturnType<DatabaseSync["prepare"]>>();

  constructor(db: DatabaseSync, inTransaction: () => boolean) {
    this.db = db;
    this.inTx = inTransaction;
  }

  private stmt(sql: string): ReturnType<DatabaseSync["prepare"]> {
    let prepared = this.stmts.get(sql);
    if (!prepared) {
      if (this.stmts.size >= 128) {
        const oldest = this.stmts.keys().next();
        if (!oldest.done) this.stmts.delete(oldest.value);
      }
      prepared = this.db.prepare(sql);
      this.stmts.set(sql, prepared);
    }
    return prepared;
  }

  private withTransaction<T>(fn: () => T): T {
    if (this.inTx()) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    }
  }

  private lookupTitle(scope: string, pageId: string, titleCache: Map<string, string>): string {
    const key = `${scope}\0${pageId}`;
    const cached = titleCache.get(key);
    if (cached !== undefined) return cached;
    const inScope = this.stmt("SELECT title FROM search_pages WHERE scope=? AND page_id=?").get(scope, pageId) as { title?: string } | undefined;
    if (inScope && typeof inScope.title === "string" && inScope.title) {
      titleCache.set(key, inScope.title);
      return inScope.title;
    }
    const anyScope = this.stmt("SELECT title FROM search_pages WHERE page_id=? AND title != '' LIMIT 1").get(pageId) as { title?: string } | undefined;
    const resolved = typeof anyScope?.title === "string" ? anyScope.title : "";
    titleCache.set(key, resolved);
    return resolved;
  }

  private lookupUserName(userId: string, userCache: Map<string, string>): string {
    const cached = userCache.get(userId);
    if (cached !== undefined) return cached;
    const row = this.stmt("SELECT display_name FROM users WHERE id=?").get(userId) as { display_name?: string } | undefined;
    const name = typeof row?.display_name === "string" ? row.display_name : "";
    userCache.set(userId, name);
    return name;
  }

  private upsertPageRecord(scope: string, pageId: string, rawJson: string): { titleChanged: boolean } {
    let raw: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawJson);
      if (!isObj(parsed)) {
        this.deletePageRecord(scope, pageId);
        return { titleChanged: true };
      }
      raw = parsed;
    } catch {
      this.deletePageRecord(scope, pageId);
      return { titleChanged: true };
    }

    const prev = this.stmt("SELECT title FROM search_pages WHERE scope=? AND page_id=?").get(scope, pageId) as { title?: string } | undefined;
    const title = extractTitleFromRawPage(raw);
    const foldedTitle = foldSearch(title);
    const kind = typeof raw.kind === "string" && raw.kind ? raw.kind : "document";
    const parentId = typeof raw.parent_id === "string" && raw.parent_id ? raw.parent_id : null;
    const shareSpaceId = typeof raw.share_space_id === "string" && raw.share_space_id ? raw.share_space_id : null;
    const icon = typeof raw.icon === "string" ? raw.icon : "";
    const archived = raw.archived ? 1 : 0;
    const purging = raw.purging ? 1 : 0;
    const shelved = raw.shelved ? 1 : 0;
    const createdAt = typeof raw.created_at === "string" ? raw.created_at : "";
    const updatedAt = typeof raw.updated_at === "string" ? raw.updated_at : "";
    const completedAt = typeof raw.completed_at === "string" && raw.completed_at ? raw.completed_at : null;
    const tags = Array.isArray(raw.tags)
      ? raw.tags.filter((tag): tag is string => typeof tag === "string" && tag.length > 0)
      : [];
    const tagsJson = JSON.stringify(tags);
    const foldedTags = tags.length ? foldSearch(tags.join("\n")) : "";
    const linkedIds = Array.isArray(raw.linked_page_ids)
      ? [...new Set(raw.linked_page_ids.filter((id): id is string => typeof id === "string" && id.length > 0))]
      : [];
    const linkedJson = JSON.stringify(linkedIds);

    this.stmt(`
      INSERT INTO search_pages(
        scope, page_id, kind, parent_id, share_space_id, icon,
        archived, purging, shelved, created_at, updated_at, completed_at,
        title, folded_title, tags_json, folded_tags, linked_page_ids_json
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(scope, page_id) DO UPDATE SET
        kind=excluded.kind,
        parent_id=excluded.parent_id,
        share_space_id=excluded.share_space_id,
        icon=excluded.icon,
        archived=excluded.archived,
        purging=excluded.purging,
        shelved=excluded.shelved,
        created_at=excluded.created_at,
        updated_at=excluded.updated_at,
        completed_at=excluded.completed_at,
        title=excluded.title,
        folded_title=excluded.folded_title,
        tags_json=excluded.tags_json,
        folded_tags=excluded.folded_tags,
        linked_page_ids_json=excluded.linked_page_ids_json
    `).run(
      scope, pageId, kind, parentId, shareSpaceId, icon,
      archived, purging, shelved, createdAt, updatedAt, completedAt,
      title, foldedTitle, tagsJson, foldedTags, linkedJson,
    );

    this.stmt("DELETE FROM search_refs WHERE scope=? AND source_kind='todo' AND source_id=?").run(scope, pageId);
    if (kind === "todo" && linkedIds.length) {
      const insertRef = this.stmt(
        "INSERT OR IGNORE INTO search_refs(scope, source_kind, source_id, page_id, ref_page_id) VALUES(?,?,?,?,?)",
      );
      for (const refId of linkedIds) {
        insertRef.run(scope, "todo", pageId, pageId, refId);
      }
    }

    return { titleChanged: prev !== undefined && prev.title !== title };
  }

  private deletePageRecord(scope: string, pageId: string): void {
    this.stmt("DELETE FROM search_pages WHERE scope=? AND page_id=?").run(scope, pageId);
    this.stmt("DELETE FROM search_refs WHERE scope=? AND source_kind='todo' AND source_id=?").run(scope, pageId);
  }

  private upsertBlockRecord(
    scope: string,
    recordId: string,
    rawJson: string,
    titleCache: Map<string, string>,
  ): void {
    const parsedId = parseBlockRecordId(recordId);
    if (!parsedId) {
      this.deleteBlockRecord(scope, recordId);
      return;
    }
    let raw: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawJson);
      if (!isObj(parsed)) {
        this.deleteBlockRecord(scope, recordId);
        return;
      }
      raw = parsed;
    } catch {
      this.deleteBlockRecord(scope, recordId);
      return;
    }

    const pageId = typeof raw.page === "string" && raw.page ? raw.page : parsedId.pageId;
    const blockId = parsedId.blockId;
    const kind = typeof raw.kind === "string" ? raw.kind : "text";
    const readable = readableDescriber((refPageId) => this.lookupTitle(scope, refPageId, titleCache));

    let text = "";
    let mentionIds: string[] = [];
    if (kind === "table") {
      const table = tableOfRawBlock(raw.table);
      if (table) {
        text = tableCells(tableGrid(table)).flat().map(inlinePlainText).filter(Boolean).join(" · ");
      }
    } else {
      const content = contentOfRuns(raw.content);
      mentionIds = collectMentionPageIds(content);
      text = inlineReadableText(content, readable);
    }

    let fileNameFolded = "";
    if (kind === "file" && isObj(raw.file) && typeof raw.file.name === "string" && raw.file.name) {
      fileNameFolded = foldSearch(raw.file.name);
    }

    const foldedText = text ? foldSearch(text) : "";
    const existing = this.stmt("SELECT rowid FROM search_blocks WHERE scope=? AND record_id=?").get(scope, recordId) as { rowid?: number } | undefined;
    if (existing?.rowid !== undefined) {
      this.stmt("UPDATE search_blocks SET page_id=?, block_id=?, folded_text=?, file_name_folded=? WHERE rowid=?")
        .run(pageId, blockId, foldedText, fileNameFolded, existing.rowid);
    } else {
      this.stmt("INSERT INTO search_blocks(scope, record_id, page_id, block_id, folded_text, file_name_folded) VALUES(?,?,?,?,?,?)")
        .run(scope, recordId, pageId, blockId, foldedText, fileNameFolded);
    }

    this.stmt("DELETE FROM search_refs WHERE scope=? AND source_kind='block' AND source_id=?").run(scope, recordId);
    if (mentionIds.length) {
      const insertRef = this.stmt(
        "INSERT OR IGNORE INTO search_refs(scope, source_kind, source_id, page_id, ref_page_id) VALUES(?,?,?,?,?)",
      );
      for (const refId of mentionIds) {
        insertRef.run(scope, "block", recordId, pageId, refId);
      }
    }
  }

  private deleteBlockRecord(scope: string, recordId: string): void {
    this.stmt("DELETE FROM search_blocks WHERE scope=? AND record_id=?").run(scope, recordId);
    this.stmt("DELETE FROM search_refs WHERE scope=? AND source_kind='block' AND source_id=?").run(scope, recordId);
  }

  private upsertChatMessage(
    row: { id: string; scope: string; page_id: string; body: string; quote_preview: string | null; created_at: string },
    titleCache: Map<string, string>,
    userCache: Map<string, string>,
  ): void {
    const scope = String(row.scope);
    const pageId = String(row.page_id);
    const messageId = String(row.id);
    const body = String(row.body ?? "");
    const quote = String(row.quote_preview ?? "");
    const refPageIds = extractMentionedPageIds(body);

    const plain = formatChatPlainText(
      body,
      (pid) => this.lookupTitle(scope, pid, titleCache) || null,
      (uid, fb) => this.lookupUserName(uid, userCache) || fb || "用户",
    );
    const combined = quote ? `${plain}\n${quote}` : plain;
    const foldedText = combined ? foldSearch(combined) : "";

    const existing = this.stmt("SELECT rowid FROM search_chat WHERE message_id=?").get(messageId) as { rowid?: number } | undefined;
    if (existing?.rowid !== undefined) {
      this.stmt("UPDATE search_chat SET scope=?, page_id=?, created_at=?, folded_text=? WHERE rowid=?")
        .run(scope, pageId, String(row.created_at ?? ""), foldedText, existing.rowid);
    } else {
      this.stmt("INSERT INTO search_chat(message_id, scope, page_id, created_at, folded_text) VALUES(?,?,?,?,?)")
        .run(messageId, scope, pageId, String(row.created_at ?? ""), foldedText);
    }

    this.stmt("DELETE FROM search_refs WHERE source_kind='chat' AND source_id=?").run(messageId);
    if (refPageIds.length) {
      const insertRef = this.stmt(
        "INSERT OR IGNORE INTO search_refs(scope, source_kind, source_id, page_id, ref_page_id) VALUES(?,?,?,?,?)",
      );
      for (const refId of refPageIds) {
        insertRef.run(scope, "chat", messageId, pageId, refId);
      }
    }
  }

  private deleteChatMessage(messageId: string): void {
    this.stmt("DELETE FROM search_chat WHERE message_id=?").run(messageId);
    this.stmt("DELETE FROM search_refs WHERE source_kind='chat' AND source_id=?").run(messageId);
  }

  private refreshDependentsOfRenamedPages(renamedPageIds: ReadonlySet<string>): void {
    if (!renamedPageIds.size) return;
    const ids = [...renamedPageIds];
    const titleCache = new Map<string, string>();
    const userCache = new Map<string, string>();

    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400);
      const marks = chunk.map(() => "?").join(",");
      const refs = this.db.prepare(
        `SELECT DISTINCT scope, source_kind, source_id FROM search_refs WHERE ref_page_id IN (${marks})`,
      ).all(...chunk) as Array<{ scope: string; source_kind: string; source_id: string }>;

      for (const ref of refs) {
        if (ref.source_kind === "block") {
          const rec = this.stmt("SELECT value FROM records WHERE scope=? AND collection='blocks' AND id=?")
            .get(ref.scope, ref.source_id) as { value?: string } | undefined;
          if (rec?.value !== undefined) this.upsertBlockRecord(ref.scope, ref.source_id, String(rec.value), titleCache);
          else this.deleteBlockRecord(ref.scope, ref.source_id);
        } else if (ref.source_kind === "chat") {
          const msg = this.stmt(
            "SELECT id, scope, page_id, body, quote_preview, created_at FROM page_messages WHERE id=?",
          ).get(ref.source_id) as { id: string; scope: string; page_id: string; body: string; quote_preview: string | null; created_at: string } | undefined;
          if (msg) this.upsertChatMessage(msg, titleCache, userCache);
          else this.deleteChatMessage(ref.source_id);
        }
      }
    }
  }

  private rebuildScopeCollection(scope: string, collection: "pages" | "blocks", titleCache: Map<string, string>): void {
    if (collection === "pages") {
      this.stmt("DELETE FROM search_pages WHERE scope=?").run(scope);
      this.stmt("DELETE FROM search_refs WHERE scope=? AND source_kind='todo'").run(scope);
      const rows = this.stmt("SELECT id, value FROM records WHERE scope=? AND collection='pages'")
        .all(scope) as Array<{ id: string; value: string }>;
      for (const row of rows) {
        this.upsertPageRecord(scope, String(row.id), String(row.value));
      }
      return;
    }
    this.stmt("DELETE FROM search_blocks WHERE scope=?").run(scope);
    this.stmt("DELETE FROM search_refs WHERE scope=? AND source_kind='block'").run(scope);
    const rows = this.stmt("SELECT id, value FROM records WHERE scope=? AND collection='blocks'")
      .all(scope) as Array<{ id: string; value: string }>;
    for (const row of rows) {
      this.upsertBlockRecord(scope, String(row.id), String(row.value), titleCache);
    }
  }

  /** Full rebuild from `records` and `page_messages`. Runs once per DB lifetime
   *  (or when the index schema version bumps). */
  rebuildAll(): void {
    this.withTransaction(() => {
      this.db.exec(`
        DELETE FROM search_cursors;
        DELETE FROM search_refs;
        DELETE FROM search_pages;
        DELETE FROM search_blocks;
        DELETE FROM search_chat;
        DELETE FROM search_chat_queue;
      `);

      const pageRows = this.db.prepare("SELECT scope, id, value FROM records WHERE collection='pages'")
        .all() as Array<{ scope: string; id: string; value: string }>;
      const touchedScopes = new Set<string>();
      for (const row of pageRows) {
        const scope = String(row.scope);
        touchedScopes.add(scope);
        this.upsertPageRecord(scope, String(row.id), String(row.value));
      }

      const titleCache = new Map<string, string>();
      const blockRows = this.db.prepare("SELECT scope, id, value FROM records WHERE collection='blocks'")
        .all() as Array<{ scope: string; id: string; value: string }>;
      for (const row of blockRows) {
        const scope = String(row.scope);
        touchedScopes.add(scope);
        this.upsertBlockRecord(scope, String(row.id), String(row.value), titleCache);
      }

      const userCache = new Map<string, string>();
      const chatRows = this.db.prepare(
        "SELECT id, scope, page_id, body, quote_preview, created_at FROM page_messages",
      ).all() as Array<{ id: string; scope: string; page_id: string; body: string; quote_preview: string | null; created_at: string }>;
      for (const row of chatRows) {
        this.upsertChatMessage(row, titleCache, userCache);
      }

      const seqRows = this.db.prepare(
        "SELECT scope, collection, seq FROM record_seq WHERE collection IN ('pages', 'blocks')",
      ).all() as Array<{ scope: string; collection: string; seq: number }>;
      const seqMap = new Map<string, number>();
      for (const row of seqRows) {
        const scope = String(row.scope);
        touchedScopes.add(scope);
        seqMap.set(`${scope}\0${row.collection}`, Number(row.seq ?? 0));
      }

      const setCursor = this.stmt(
        "INSERT INTO search_cursors(scope, collection, seq) VALUES(?,?,?) ON CONFLICT(scope, collection) DO UPDATE SET seq=excluded.seq",
      );
      for (const scope of touchedScopes) {
        for (const collection of ["pages", "blocks"] as const) {
          setCursor.run(scope, collection, seqMap.get(`${scope}\0${collection}`) ?? 0);
        }
      }

      this.stmt("INSERT INTO search_meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(SEARCH_INDEX_SCHEMA_VERSION);
      this.schemaReady = true;
    });
  }

  private ensureInitialized(): void {
    if (this.schemaReady) return;
    const row = this.stmt("SELECT value FROM search_meta WHERE key='schema_version'").get() as { value?: string } | undefined;
    if (row?.value === SEARCH_INDEX_SCHEMA_VERSION) {
      this.schemaReady = true;
      return;
    }
    this.rebuildAll();
  }

  /** Incrementally sync `pages` + `blocks` for `scopes`, plus `pages` only for
   *  `extraPageScopes` (e.g. so cross-space linked page titles stay fresh when
   *  searching a single space), and any queued chat mutations. */
  sync(scopes: readonly string[], extraPageScopes: readonly string[] = []): void {
    this.ensureInitialized();
    const blockScopes = [...new Set(scopes.filter(Boolean))];
    const pageScopes = [...new Set([...blockScopes, ...extraPageScopes.filter(Boolean)])];
    if (!pageScopes.length) {
      this.syncChatQueue();
      return;
    }

    // Fast path check outside a write transaction: skip opening BEGIN IMMEDIATE
    // when every requested scope's watermark matches `search_cursors` and chat queue is empty.
    const marks = pageScopes.map(() => "?").join(",");
    const seqRows = this.db.prepare(
      `SELECT scope, collection, seq, pruned_before FROM record_seq WHERE collection IN ('pages', 'blocks') AND scope IN (${marks})`,
    ).all(...pageScopes) as Array<{ scope: string; collection: string; seq: number; pruned_before: number }>;
    const cursorRows = this.db.prepare(
      `SELECT scope, collection, seq FROM search_cursors WHERE collection IN ('pages', 'blocks') AND scope IN (${marks})`,
    ).all(...pageScopes) as Array<{ scope: string; collection: string; seq: number }>;

    const seqByKey = new Map<string, { seq: number; prunedBefore: number }>();
    for (const row of seqRows) {
      seqByKey.set(`${row.scope}\0${row.collection}`, {
        seq: Number(row.seq ?? 0),
        prunedBefore: Number(row.pruned_before ?? 0),
      });
    }
    const cursorByKey = new Map<string, number>();
    for (const row of cursorRows) {
      cursorByKey.set(`${row.scope}\0${row.collection}`, Number(row.seq ?? 0));
    }

    type SyncWork = { scope: string; collection: "pages" | "blocks"; mode: "rebuild" | "delta"; after: number; targetSeq: number };
    const pageWork: SyncWork[] = [];
    const blockWork: SyncWork[] = [];
    const blockScopeSet = new Set(blockScopes);

    for (const scope of pageScopes) {
      const collections: ReadonlyArray<"pages" | "blocks"> = blockScopeSet.has(scope)
        ? ["pages", "blocks"]
        : ["pages"];
      for (const collection of collections) {
        const key = `${scope}\0${collection}`;
        const seqInfo = seqByKey.get(key);
        const latest = seqInfo?.seq ?? 0;
        const prunedBefore = seqInfo?.prunedBefore ?? 0;
        const cursor = cursorByKey.get(key);
        if (cursor === undefined) {
          // Scope never indexed yet; rebuild (cheap when empty) and record cursor.
          const item: SyncWork = { scope, collection, mode: "rebuild", after: 0, targetSeq: latest };
          if (collection === "pages") pageWork.push(item);
          else blockWork.push(item);
        } else if (cursor < prunedBefore) {
          const item: SyncWork = { scope, collection, mode: "rebuild", after: 0, targetSeq: latest };
          if (collection === "pages") pageWork.push(item);
          else blockWork.push(item);
        } else if (latest > cursor) {
          const item: SyncWork = { scope, collection, mode: "delta", after: cursor, targetSeq: latest };
          if (collection === "pages") pageWork.push(item);
          else blockWork.push(item);
        }
      }
    }

    const hasChatWork = Boolean(this.stmt("SELECT 1 FROM search_chat_queue LIMIT 1").get());
    if (!pageWork.length && !blockWork.length && !hasChatWork) return;

    this.withTransaction(() => {
      const renamedPageIds = new Set<string>();
      const setCursor = this.stmt(
        "INSERT INTO search_cursors(scope, collection, seq) VALUES(?,?,?) ON CONFLICT(scope, collection) DO UPDATE SET seq=excluded.seq",
      );
      const titleCache = new Map<string, string>();

      for (const work of pageWork) {
        if (work.mode === "rebuild") {
          this.rebuildScopeCollection(work.scope, "pages", titleCache);
        } else {
          const changes = this.stmt(`
            SELECT c.id, c.deleted, r.value
            FROM record_changes c
            LEFT JOIN records r ON r.scope=c.scope AND r.collection=c.collection AND r.id=c.id
            WHERE c.scope=? AND c.collection='pages' AND c.seq > ?
            ORDER BY c.seq ASC
          `).all(work.scope, work.after) as Array<{ id: string; deleted: number; value: string | null }>;
          for (const change of changes) {
            const pageId = String(change.id);
            if (change.deleted || change.value === null) {
              this.deletePageRecord(work.scope, pageId);
              renamedPageIds.add(pageId);
            } else {
              const res = this.upsertPageRecord(work.scope, pageId, String(change.value));
              if (res.titleChanged) renamedPageIds.add(pageId);
            }
          }
        }
        setCursor.run(work.scope, "pages", work.targetSeq);
      }

      for (const work of blockWork) {
        if (work.mode === "rebuild") {
          this.rebuildScopeCollection(work.scope, "blocks", titleCache);
        } else {
          const changes = this.stmt(`
            SELECT c.id, c.deleted, r.value
            FROM record_changes c
            LEFT JOIN records r ON r.scope=c.scope AND r.collection=c.collection AND r.id=c.id
            WHERE c.scope=? AND c.collection='blocks' AND c.seq > ?
            ORDER BY c.seq ASC
          `).all(work.scope, work.after) as Array<{ id: string; deleted: number; value: string | null }>;
          for (const change of changes) {
            const recordId = String(change.id);
            if (change.deleted || change.value === null) {
              this.deleteBlockRecord(work.scope, recordId);
            } else {
              this.upsertBlockRecord(work.scope, recordId, String(change.value), titleCache);
            }
          }
        }
        setCursor.run(work.scope, "blocks", work.targetSeq);
      }

      if (hasChatWork) {
        this.applyChatQueue(titleCache);
      }

      if (renamedPageIds.size) {
        this.refreshDependentsOfRenamedPages(renamedPageIds);
      }
    });
  }

  syncChatQueue(): void {
    this.ensureInitialized();
    const hasChatWork = Boolean(this.stmt("SELECT 1 FROM search_chat_queue LIMIT 1").get());
    if (!hasChatWork) return;
    this.withTransaction(() => {
      this.applyChatQueue(new Map<string, string>());
    });
  }

  private applyChatQueue(titleCache: Map<string, string>): void {
    const queued = this.stmt("SELECT message_id, deleted FROM search_chat_queue").all() as Array<{ message_id: string; deleted: number }>;
    if (!queued.length) return;
    const userCache = new Map<string, string>();
    for (const item of queued) {
      const messageId = String(item.message_id);
      if (item.deleted) {
        this.deleteChatMessage(messageId);
      } else {
        const msg = this.stmt(
          "SELECT id, scope, page_id, body, quote_preview, created_at FROM page_messages WHERE id=?",
        ).get(messageId) as { id: string; scope: string; page_id: string; body: string; quote_preview: string | null; created_at: string } | undefined;
        if (msg) this.upsertChatMessage(msg, titleCache, userCache);
        else this.deleteChatMessage(messageId);
      }
    }
    this.stmt("DELETE FROM search_chat_queue").run();
  }

  /** Read lightweight indexed page metadata for the given scopes. */
  pagesInScopes(scopes: readonly string[]): IndexedPageRow[] {
    if (!scopes.length) return [];
    const marks = scopes.map(() => "?").join(",");
    return this.stmt(
      `SELECT scope, page_id, kind, parent_id, share_space_id, icon,
              archived, purging, shelved, created_at, updated_at, completed_at,
              title, folded_title, tags_json, folded_tags, linked_page_ids_json
       FROM search_pages
       WHERE scope IN (${marks})`,
    ).all(...scopes) as unknown as IndexedPageRow[];
  }

  /** Return `scope\0pageId` sets separately for block text hits (`textKeys`)
   *  and file-attachment name hits (`fileKeys`, used by todos) in one query. */
  findBlockMatches(
    scopes: readonly string[],
    foldedQuery: string,
  ): { textKeys: Set<string>; fileKeys: Set<string> } {
    const textKeys = new Set<string>();
    const fileKeys = new Set<string>();
    if (!scopes.length || !foldedQuery) return { textKeys, fileKeys };
    const marks = scopes.map(() => "?").join(",");

    let rows: Array<{ scope: string; page_id: string; text_hit: number; file_hit: number }>;
    if (canUseTrigram(foldedQuery)) {
      const phrase = ftsPhrase(foldedQuery);
      try {
        rows = this.stmt(`
          SELECT b.scope, b.page_id,
                 (instr(b.folded_text, ?) > 0) AS text_hit,
                 (b.file_name_folded != '' AND instr(b.file_name_folded, ?) > 0) AS file_hit
          FROM search_blocks_fts f
          JOIN search_blocks b ON b.rowid = f.rowid
          WHERE search_blocks_fts MATCH ?
            AND b.scope IN (${marks})
        `).all(foldedQuery, foldedQuery, phrase, ...scopes) as Array<{
          scope: string; page_id: string; text_hit: number; file_hit: number;
        }>;
      } catch {
        rows = this.scanBlockMatchesByInstr(scopes, marks, foldedQuery);
      }
    } else {
      rows = this.scanBlockMatchesByInstr(scopes, marks, foldedQuery);
    }

    for (const row of rows) {
      if (!row.text_hit && !row.file_hit) continue;
      const key = `${row.scope}\0${row.page_id}`;
      if (row.text_hit) textKeys.add(key);
      if (row.file_hit) fileKeys.add(key);
    }
    return { textKeys, fileKeys };
  }

  private scanBlockMatchesByInstr(
    scopes: readonly string[],
    marks: string,
    foldedQuery: string,
  ): Array<{ scope: string; page_id: string; text_hit: number; file_hit: number }> {
    return this.stmt(`
      SELECT scope, page_id,
             (instr(folded_text, ?) > 0) AS text_hit,
             (file_name_folded != '' AND instr(file_name_folded, ?) > 0) AS file_hit
      FROM search_blocks
      WHERE scope IN (${marks})
        AND (instr(folded_text, ?) > 0 OR (file_name_folded != '' AND instr(file_name_folded, ?) > 0))
    `).all(foldedQuery, foldedQuery, ...scopes, foldedQuery, foldedQuery) as Array<{
      scope: string; page_id: string; text_hit: number; file_hit: number;
    }>;
  }

  /** Return `scope\0pageId` keys whose blocks match `foldedQuery` in `folded_text`
   *  (and optionally `file_name_folded`, used for todos). */
  findBlockMatchedPageKeys(
    scopes: readonly string[],
    foldedQuery: string,
    options: { includeFileNames?: boolean } = {},
  ): Set<string> {
    const out = new Set<string>();
    if (!scopes.length || !foldedQuery) return out;
    const marks = scopes.map(() => "?").join(",");
    const includeFiles = Boolean(options.includeFileNames);

    let rows: Array<{ scope: string; page_id: string }>;
    if (canUseTrigram(foldedQuery)) {
      const phrase = ftsPhrase(foldedQuery);
      try {
        if (includeFiles) {
          rows = this.stmt(`
            SELECT DISTINCT b.scope, b.page_id
            FROM search_blocks_fts f
            JOIN search_blocks b ON b.rowid = f.rowid
            WHERE search_blocks_fts MATCH ?
              AND b.scope IN (${marks})
              AND (instr(b.folded_text, ?) > 0 OR instr(b.file_name_folded, ?) > 0)
          `).all(phrase, ...scopes, foldedQuery, foldedQuery) as Array<{ scope: string; page_id: string }>;
        } else {
          rows = this.stmt(`
            SELECT DISTINCT b.scope, b.page_id
            FROM search_blocks_fts f
            JOIN search_blocks b ON b.rowid = f.rowid
            WHERE search_blocks_fts MATCH ?
              AND b.scope IN (${marks})
              AND instr(b.folded_text, ?) > 0
          `).all(`folded_text : ${phrase}`, ...scopes, foldedQuery) as Array<{ scope: string; page_id: string }>;
        }
      } catch {
        rows = this.scanBlocksByInstr(scopes, marks, foldedQuery, includeFiles);
      }
    } else {
      rows = this.scanBlocksByInstr(scopes, marks, foldedQuery, includeFiles);
    }

    for (const row of rows) {
      out.add(`${row.scope}\0${row.page_id}`);
    }
    return out;
  }

  private scanBlocksByInstr(
    scopes: readonly string[],
    marks: string,
    foldedQuery: string,
    includeFiles: boolean,
  ): Array<{ scope: string; page_id: string }> {
    if (includeFiles) {
      return this.stmt(`
        SELECT DISTINCT scope, page_id
        FROM search_blocks
        WHERE scope IN (${marks})
          AND (instr(folded_text, ?) > 0 OR instr(file_name_folded, ?) > 0)
      `).all(...scopes, foldedQuery, foldedQuery) as Array<{ scope: string; page_id: string }>;
    }
    return this.stmt(`
      SELECT DISTINCT scope, page_id
      FROM search_blocks
      WHERE scope IN (${marks})
        AND instr(folded_text, ?) > 0
    `).all(...scopes, foldedQuery) as Array<{ scope: string; page_id: string }>;
  }

  /** Return `page_id`s inside a single scope whose blocks match `foldedQuery`. */
  findBlockMatchedPageIdsInScope(
    scope: string,
    foldedQuery: string,
    options: { includeFileNames?: boolean } = {},
  ): Set<string> {
    this.sync([scope]);
    const keys = this.findBlockMatchedPageKeys([scope], foldedQuery, options);
    const out = new Set<string>();
    const prefix = `${scope}\0`;
    for (const key of keys) {
      if (key.startsWith(prefix)) out.add(key.slice(prefix.length));
    }
    return out;
  }

  /** Find `page_id`s inside `scope` whose blocks contain a page mention to `refPageId`. */
  findPageIdsMentioning(scope: string, refPageId: string): Set<string> {
    this.sync([scope]);
    const out = new Set<string>();
    if (!refPageId) return out;
    const rows = this.stmt(
      "SELECT DISTINCT page_id FROM search_refs WHERE scope=? AND source_kind='block' AND ref_page_id=?",
    ).all(scope, refPageId) as Array<{ page_id: string }>;
    for (const row of rows) out.add(String(row.page_id));
    return out;
  }

  /** Find `todo` pages in `scope` that link (via `linked_page_ids`) to any page
   *  whose title contains `foldedQuery` (even across spaces the todo links to). */
  findTodoIdsWithMatchingLinkedTitle(scope: string, foldedQuery: string): Set<string> {
    const out = new Set<string>();
    if (!foldedQuery) return out;
    const rows = this.stmt(`
      SELECT DISTINCT r.source_id
      FROM search_refs r
      JOIN search_pages p ON p.page_id = r.ref_page_id
      WHERE r.scope = ? AND r.source_kind = 'todo' AND instr(p.folded_title, ?) > 0
    `).all(scope, foldedQuery) as Array<{ source_id: string }>;
    for (const row of rows) out.add(String(row.source_id));
    return out;
  }

  /** Find chat messages matching `foldedQuery` across `scopes`, newest first. */
  findChatCandidates(scopes: readonly string[], foldedQuery: string): ChatCandidateRow[] {
    if (!scopes.length || !foldedQuery) return [];
    this.sync(scopes);
    const marks = scopes.map(() => "?").join(",");
    if (canUseTrigram(foldedQuery)) {
      const phrase = ftsPhrase(foldedQuery);
      try {
        return this.db.prepare(`
          SELECT c.message_id, c.scope, c.page_id, c.created_at
          FROM search_chat_fts f
          JOIN search_chat c ON c.rowid = f.rowid
          WHERE search_chat_fts MATCH ?
            AND c.scope IN (${marks})
            AND instr(c.folded_text, ?) > 0
          ORDER BY c.created_at DESC
        `).all(phrase, ...scopes, foldedQuery) as unknown as ChatCandidateRow[];
      } catch {
        // Fall back to direct instr scan if FTS syntax rejects an exotic query.
      }
    }
    return this.db.prepare(`
      SELECT message_id, scope, page_id, created_at
      FROM search_chat
      WHERE scope IN (${marks})
        AND instr(folded_text, ?) > 0
      ORDER BY created_at DESC
    `).all(...scopes, foldedQuery) as unknown as ChatCandidateRow[];
  }
}
