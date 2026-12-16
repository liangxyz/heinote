import type { Migration } from "./index.ts";

export const AGENT_RUNNERS_DDL = `
  CREATE TABLE IF NOT EXISTS runner_agents (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL,
    device_name TEXT NOT NULL,
    agent_key TEXT NOT NULL,
    adapter TEXT NOT NULL,
    display_name TEXT NOT NULL,
    avatar TEXT NOT NULL DEFAULT 'spark',
    protocol TEXT NOT NULL DEFAULT 'acp',
    shared_trigger INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    UNIQUE(user_id, device_id, agent_key)
  );
  CREATE INDEX IF NOT EXISTS idx_runner_agents_user ON runner_agents(user_id);
`;

/** Adds persistent identity metadata for locally scanned agents reported by
 *  long-lived `heinote agent serve` clients. Online presence and ephemeral
 *  per-run delegated credentials live strictly in memory so disconnected
 *  clients never leave stale online slots. */
const migration022: Migration = {
  version: 22,
  description: "add runner_agents table for local CLI agent relay",
  migrate(db) {
    db.exec(AGENT_RUNNERS_DDL);
  },
};

export default migration022;
