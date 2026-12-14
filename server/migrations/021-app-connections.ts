import type { Migration } from "./index.ts";

export const APP_CONNECTIONS_DDL = `
  CREATE TABLE IF NOT EXISTS app_connections (
    id TEXT PRIMARY KEY,
    app_page_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    methods_json TEXT NOT NULL,
    headers_json TEXT NOT NULL,
    allow_public INTEGER NOT NULL DEFAULT 0,
    cache_seconds INTEGER NOT NULL DEFAULT 0,
    timeout_ms INTEGER NOT NULL DEFAULT 15000,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(app_page_id, name)
  );
  CREATE INDEX IF NOT EXISTS idx_app_connections_app ON app_connections(app_page_id, scope);

  CREATE TABLE IF NOT EXISTS app_sync_jobs (
    id TEXT PRIMARY KEY,
    app_page_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    name TEXT NOT NULL,
    connection_name TEXT NOT NULL,
    path TEXT NOT NULL,
    method TEXT NOT NULL DEFAULT 'GET',
    body_json TEXT,
    database_id TEXT NOT NULL,
    mapping_json TEXT NOT NULL,
    interval_minutes INTEGER NOT NULL DEFAULT 5,
    enabled INTEGER NOT NULL DEFAULT 1,
    owner_user_id TEXT NOT NULL,
    last_run_at TEXT,
    last_status TEXT,
    last_error TEXT,
    last_summary TEXT,
    next_run_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_app_sync_jobs_app ON app_sync_jobs(app_page_id, scope);
  CREATE INDEX IF NOT EXISTS idx_app_sync_jobs_due ON app_sync_jobs(enabled, next_run_at);
`;

/** Adds server-side outbound HTTP connections and scheduled sync jobs for `app`
 *  pages. Secrets (connection headers) live exclusively in `app_connections`
 *  and never enter `records`, WebSocket sync, public shares, or workspace exports. */
const migration021: Migration = {
  version: 21,
  description: "add app_connections and app_sync_jobs tables",
  migrate(db) {
    db.exec(APP_CONNECTIONS_DDL);
  },
};

export default migration021;
