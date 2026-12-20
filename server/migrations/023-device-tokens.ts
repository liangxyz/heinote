import type { DatabaseSync } from "node:sqlite";

const hasTable = (db: DatabaseSync, table: string): boolean =>
  Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table));

const hasColumn = (db: DatabaseSync, table: string, column: string): boolean =>
  (db.prepare("SELECT name FROM pragma_table_info(?) WHERE name=?").all(table, column) as Array<{ name: string }>).length > 0;

/** First-class device authorization binding on `tokens` and `agent_auth_requests`:
 *  binds a computer-level authorization to a specific `device_id` + `device_name`,
 *  separating device authorizations from standalone API tokens and enforcing
 *  same-device ownership for persistent Agent Profiles (`X-HeiNote-Profile`). */
export default {
  version: 23,
  description: "add device_id and device_name columns to tokens and agent_auth_requests for first-class device authorization",
  migrate(db: DatabaseSync) {
    if (hasTable(db, "tokens")) {
      if (!hasColumn(db, "tokens", "device_id")) {
        db.exec("ALTER TABLE tokens ADD COLUMN device_id TEXT");
      }
      if (!hasColumn(db, "tokens", "device_name")) {
        db.exec("ALTER TABLE tokens ADD COLUMN device_name TEXT");
      }
      db.exec("CREATE INDEX IF NOT EXISTS idx_tokens_device ON tokens(user_id, device_id)");
    }
    if (hasTable(db, "agent_auth_requests")) {
      if (!hasColumn(db, "agent_auth_requests", "device_id")) {
        db.exec("ALTER TABLE agent_auth_requests ADD COLUMN device_id TEXT");
      }
      if (!hasColumn(db, "agent_auth_requests", "device_name")) {
        db.exec("ALTER TABLE agent_auth_requests ADD COLUMN device_name TEXT");
      }
    }
  },
};
