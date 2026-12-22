import type { WorkspaceActionsValue } from "./workspace-context";

/** Agent-Native Capability Registry & Parity Ratchet.
 *
 *  Every action added to `WorkspaceActionsValue` MUST be registered in
 *  `WORKSPACE_CAPABILITIES` (checked at compile time by `tsc --noEmit`), and
 *  every live `/api/v1/*`, `/mcp`, `skills/heinote/heinote`, and non-infra
 *  browser `/api/*` route is cross-checked by `tests/agent-parity.test.ts`
 *  during `npm test`. New capabilities cannot silently ship UI-only without an
 *  Agent API + CLI wrapper, or an explicit `ui_only` / `human_only` rationale. */

export type WorkspaceCapabilitySpec =
  | { status: "exposed"; apis: readonly string[]; cli: readonly string[]; mcp?: readonly string[]; note?: string }
  | { status: "ui_only"; reason: string }
  | { status: "human_only"; reason: string }
  | { status: "gap"; uc: string; reason: string; suggestedApi: string; suggestedCli: string };

export type AgentRouteSpec =
  | { cli: string; mcp?: string | null; docPath?: string; docGap?: string; note?: string }
  | { cli: null; cliExempt: string; mcp?: string | null; docPath?: string; docGap?: string }
  | { cli: null; cliGap: string; suggestedCli: string; mcp?: string | null; docPath?: string; docGap?: string };

export type BrowserRouteSpec =
  | { status: "exposed"; agentApi: string }
  | { status: "human_only"; reason: string }
  | { status: "gap"; uc: string; reason: string; suggestedApi: string; suggestedCli: string };

export const WORKSPACE_CAPABILITIES = {
  // ── UI navigation, viewport, tabs, cache & permission queries ───────────
  switchSpace: { status: "ui_only", reason: "Workspace sidebar active-space UI state; Agent endpoints target scopes explicitly" },
  activateSpace: { status: "ui_only", reason: "UI space hydration trigger on navigation" },
  ensureAllSpaces: { status: "ui_only", reason: "UI lazy hydration before cross-space pickers" },
  openLocatedPage: { status: "ui_only", reason: "UI navigation focus helper" },
  setSidebarSort: { status: "ui_only", reason: "Personal UI sidebar display preference" },
  refreshSpaces: { status: "ui_only", reason: "UI state reload helper" },
  selectPage: { status: "ui_only", reason: "UI active route/pane selection" },
  openInNewTab: { status: "ui_only", reason: "Browser multi-tab layout action" },
  openInRightSplit: { status: "ui_only", reason: "Browser split-pane layout action" },
  goBack: { status: "ui_only", reason: "Browser per-pane back navigation history action" },
  goForward: { status: "ui_only", reason: "Browser per-pane forward navigation history action" },
  activateTab: { status: "ui_only", reason: "Browser tab focus switch" },
  togglePinTab: { status: "ui_only", reason: "Browser tab pin preference" },
  closeTab: { status: "ui_only", reason: "Browser tab close action" },
  closeOtherTabs: { status: "ui_only", reason: "Browser tab management action" },
  closeRightTabs: { status: "ui_only", reason: "Browser tab management action" },
  moveTab: { status: "ui_only", reason: "Browser tab drag reorder action" },
  toggleSplit: { status: "ui_only", reason: "Browser split-pane toggle" },
  focusPane: { status: "ui_only", reason: "Browser split-pane focus" },
  setSplitRatio: { status: "ui_only", reason: "Browser split-pane width ratio" },
  createPageInPane: { status: "ui_only", reason: "UI shortcut wrapper around createPage + pane selection" },
  loadPages: { status: "ui_only", reason: "Client lazy block-tree hydration (UC-48)" },
  loadHistory: { status: "ui_only", reason: "Client lazy history hydration (UC-56)" },
  saveNow: { status: "ui_only", reason: "Client sync flush trigger (⌘S)" },
  openGraph: { status: "ui_only", reason: "UI knowledge graph panel toggle" },
  closeGraph: { status: "ui_only", reason: "UI knowledge graph panel toggle" },
  spaceOf: { status: "ui_only", reason: "Client read-only derived helper" },
  canEdit: { status: "ui_only", reason: "Client UI permission guard" },
  canMovePage: { status: "ui_only", reason: "Client UI permission guard" },
  canOrderPage: { status: "ui_only", reason: "Client UI permission guard" },
  canShelvePage: { status: "ui_only", reason: "Client UI permission guard" },
  canTrashPage: { status: "ui_only", reason: "Client UI permission guard" },
  canRestorePage: { status: "ui_only", reason: "Client UI permission guard" },
  canDeletePage: { status: "ui_only", reason: "Client UI permission guard" },
  isFavorite: { status: "ui_only", reason: "Personal UI favorite check" },
  toggleFavorite: { status: "ui_only", reason: "Personal UI star toggle" },
  setFavorites: { status: "ui_only", reason: "Personal UI batch star toggle" },
  setPreference: { status: "ui_only", reason: "Personal UI layout/theme preference" },
  undo: { status: "ui_only", reason: "Local interactive editor/window undo stack (⌘Z)" },
  redo: { status: "ui_only", reason: "Local interactive editor/window redo stack (⌘⇧Z)" },
  canUndo: { status: "ui_only", reason: "Client undo availability state" },
  canRedo: { status: "ui_only", reason: "Client redo availability state" },
  checkpointHistory: { status: "ui_only", reason: "Client interactive undo coalescing boundary" },
  annotateHistory: { status: "ui_only", reason: "Client interactive undo focus annotation" },

  // ── Human-only safety & governance actions ──────────────────────────────
  deletePage: { status: "human_only", reason: "Permanent purge intentionally withheld from Agent tokens to prevent irreversible data loss" },
  deletePages: { status: "human_only", reason: "Permanent batch purge intentionally withheld from Agent tokens to prevent irreversible data loss" },
  ensureShareSpace: { status: "human_only", reason: "Member sharing/ACL administration belongs to human workspace owners" },
  stopSharing: { status: "human_only", reason: "Member sharing/ACL administration belongs to human workspace owners" },
  leaveShare: { status: "human_only", reason: "Member space membership exit belongs to human users" },
  knowledgeBases: { status: "human_only", reason: "Team knowledge-base administration belongs to human workspace owners/admins" },

  // ── Capabilities exposed to Agents ──────────────────────────────────────
  createPage: {
    status: "exposed",
    apis: ["POST /api/v1/pages", "POST /api/v1/databases"],
    cli: ["create-page", "db-create"],
    mcp: ["create_page"],
  },
  updatePage: {
    status: "exposed",
    apis: [
      "PATCH /api/v1/pages/:id",
      "PATCH /api/v1/databases/:id/rows/:rowId",
      "PATCH /api/v1/databases/:id/properties/:propertyId",
      "PATCH /api/v1/databases/:id/views/:viewId",
    ],
    cli: ["set-title", "update-page", "set-app", "row-set", "db-prop", "db-view"],
    mcp: ["edit_page", "save_database_row"],
  },
  copyPageTo: {
    status: "exposed",
    apis: ["POST /api/v1/pages/:id/copy"],
    cli: ["copy"],
  },
  applyBlockMutations: {
    status: "exposed",
    apis: ["POST /api/v1/pages/:id/operations"],
    cli: ["ops", "append"],
    mcp: ["edit_page"],
  },
  commitWrites: {
    status: "exposed",
    apis: [
      "POST /api/v1/pages/:id/operations",
      "POST /api/v1/databases/:id/rows",
      "PATCH /api/v1/databases/:id/rows/:rowId",
    ],
    cli: ["ops", "row-create", "row-set"],
    mcp: ["edit_page", "save_database_row"],
  },
  commitPageOps: {
    status: "exposed",
    apis: ["POST /api/v1/pages/:id/operations"],
    cli: ["ops", "append"],
    mcp: ["edit_page"],
  },
  checkpointPage: {
    status: "exposed",
    apis: ["POST /api/v1/pages/:id/checkpoint"],
    cli: ["checkpoint"],
  },
  savePinnedVersion: {
    status: "exposed",
    apis: ["POST /api/v1/pages/:id/checkpoint"],
    cli: ["checkpoint"],
  },
  deleteVersion: {
    status: "exposed",
    apis: ["DELETE /api/v1/pages/:id/versions/:versionId"],
    cli: ["version-delete"],
  },
  canDeleteVersion: { status: "ui_only", reason: "Client UI permission guard" },
  restoreVersion: {
    status: "exposed",
    apis: ["POST /api/v1/pages/:id/restore"],
    cli: ["restore"],
  },
  movePage: {
    status: "exposed",
    apis: ["POST /api/v1/pages/:id/move"],
    cli: ["move"],
  },
  movePages: {
    status: "exposed",
    apis: ["POST /api/v1/pages/:id/move"],
    cli: ["move"],
  },
  groupPagesIntoDatabase: {
    status: "exposed",
    apis: ["POST /api/v1/databases/from-pages"],
    cli: ["db-from-pages"],
  },
  convertDocumentToDatabase: {
    status: "exposed",
    apis: ["POST /api/v1/pages/:id/convert"],
    cli: ["convert"],
  },
  convertDatabaseToDocument: {
    status: "exposed",
    apis: ["POST /api/v1/pages/:id/convert"],
    cli: ["convert"],
  },

  setPageShelved: {
    status: "exposed",
    apis: ["POST /api/v1/pages/archive"],
    cli: ["archive"],
  },
  setPagesShelved: {
    status: "exposed",
    apis: ["POST /api/v1/pages/archive"],
    cli: ["archive"],
  },
  archivePage: {
    status: "exposed",
    apis: ["POST /api/v1/pages/trash"],
    cli: ["trash"],
  },
  archivePages: {
    status: "exposed",
    apis: ["POST /api/v1/pages/trash"],
    cli: ["trash"],
  },
  restorePage: {
    status: "exposed",
    apis: ["POST /api/v1/pages/untrash"],
    cli: ["untrash"],
  },
  restorePages: {
    status: "exposed",
    apis: ["POST /api/v1/pages/untrash"],
    cli: ["untrash"],
  },
  duplicatePage: {
    status: "exposed",
    apis: ["POST /api/v1/pages/:id/copy"],
    cli: ["duplicate", "copy"],
  },
} satisfies Record<keyof WorkspaceActionsValue, WorkspaceCapabilitySpec>;

/** Every `/api/v1/*` HTTP endpoint implemented in `server/*.ts` MUST appear here
 *  with its ergonomic CLI command, doc path, and MCP parity status. */
export const AGENT_API_ROUTES: Record<string, AgentRouteSpec> = {
  // ── Auth bootstrap (UC-41) ──
  "POST /api/v1/auth/requests": { cli: "auth-request" },
  "GET /api/v1/auth/requests/:id": { cli: "auth-request" },

  // ── Search & Pages ──
  "GET /api/v1/search": { cli: "search", mcp: "search" },
  "GET /api/v1/spaces": { cli: "spaces", mcp: "list_pages", docPath: "/spaces" },
  "GET /api/v1/pages": { cli: "pages", mcp: "list_pages", docPath: "/pages" },
  "POST /api/v1/pages": { cli: "create-page", mcp: "create_page", docPath: "/pages" },
  "GET /api/v1/pages/:id": { cli: "page", mcp: "read_page", docPath: "/pages/:id" },
  "GET /api/v1/pages/:id/markdown": { cli: "markdown", mcp: "read_page", docPath: "/pages/:id/markdown" },
  "GET /api/v1/pages/:id/raw": { cli: "raw", docPath: "/pages/:id/raw" },
  "GET /api/v1/pages/:id/slides": { cli: "slides", mcp: "read_page", docPath: "/pages/:id/slides" },
  "GET /api/v1/pages/:id/slides/:slideRef/svg": { cli: "slides-svg", docPath: "/pages/:id/slides/:slideRef/svg" },
  "POST /api/v1/pages/:id/slides": { cli: "slides-edit", mcp: "edit_page", docPath: "/pages/:id/slides" },
  "PATCH /api/v1/pages/:id": { cli: "update-page", mcp: "edit_page", docPath: "/pages/:id" },
  "POST /api/v1/pages/trash": { cli: "trash", docPath: "/pages/trash" },
  "POST /api/v1/pages/untrash": { cli: "untrash", docPath: "/pages/untrash" },
  "POST /api/v1/pages/archive": { cli: "archive", docPath: "/pages/archive" },
  "POST /api/v1/pages/:id/copy": { cli: "copy", docPath: "/pages/:id/copy" },
  "POST /api/v1/pages/:id/move": { cli: "move", docPath: "/pages/:id/move" },
  "POST /api/v1/pages/:id/convert": { cli: "convert", docPath: "/pages/:id/convert" },
  "POST /api/v1/pages/:id/operations": { cli: "ops", mcp: "edit_page", docPath: "/pages/:id/operations" },
  "POST /api/v1/pages/:id/enable": { cli: "enable", docPath: "/pages/:id/enable" },
  "GET /api/v1/pages/:id/connections": { cli: "app-conn", docPath: "/pages/:id/connections" },
  "PUT /api/v1/pages/:id/connections/:name": { cli: "app-conn-set", docPath: "/pages/:id/connections/:name" },
  "DELETE /api/v1/pages/:id/connections/:name": { cli: "app-conn-delete", docPath: "/pages/:id/connections/:name" },
  "POST /api/v1/pages/:id/connections/:name/fetch": { cli: "app-fetch", docPath: "/pages/:id/connections/:name/fetch" },
  "GET /api/v1/pages/:id/sync-jobs": { cli: "app-sync", docPath: "/pages/:id/sync-jobs" },
  "POST /api/v1/pages/:id/sync-jobs": { cli: "app-sync-set", docPath: "/pages/:id/sync-jobs" },
  "PATCH /api/v1/pages/:id/sync-jobs/:jobId": { cli: "app-sync-set", docPath: "/pages/:id/sync-jobs/:jobId" },
  "DELETE /api/v1/pages/:id/sync-jobs/:jobId": { cli: "app-sync-delete", docPath: "/pages/:id/sync-jobs/:jobId" },
  "POST /api/v1/pages/:id/sync-jobs/:jobId/run": { cli: "app-sync-run", docPath: "/pages/:id/sync-jobs/:jobId/run" },
  "GET /api/v1/pages/:id/versions": { cli: "versions", docPath: "/pages/:id/versions" },
  "DELETE /api/v1/pages/:id/versions/:versionId": { cli: "version-delete", docPath: "/pages/:id/versions/:versionId" },
  "GET /api/v1/pages/:id/events": { cli: "events", docPath: "/pages/:id/events" },
  "POST /api/v1/pages/:id/checkpoint": { cli: "checkpoint", docPath: "/pages/:id/checkpoint" },
  "POST /api/v1/pages/:id/restore": { cli: "restore", docPath: "/pages/:id/restore" },

  // ── Databases ──
  "POST /api/v1/databases": { cli: "db-create", docPath: "/databases" },
  "POST /api/v1/databases/from-pages": { cli: "db-from-pages", docPath: "/databases/from-pages" },
  "GET /api/v1/databases/:id": { cli: "db", mcp: "read_page", docPath: "/databases/:id" },
  "POST /api/v1/databases/:id/properties": { cli: "db-prop", docPath: "/databases/:id/properties" },
  "PATCH /api/v1/databases/:id/properties/:propertyId": { cli: "db-prop", docPath: "/databases/:id/properties/:propertyId" },
  "POST /api/v1/databases/:id/views": { cli: "db-view", docPath: "/databases/:id/views" },
  "PATCH /api/v1/databases/:id/views/:viewId": { cli: "db-view", docPath: "/databases/:id/views/:viewId" },
  "POST /api/v1/databases/:id/rows": { cli: "row-create", mcp: "save_database_row", docPath: "/databases/:id/rows" },
  "PATCH /api/v1/databases/:id/rows/:rowId": { cli: "row-set", mcp: "save_database_row", docPath: "/databases/:id/rows/:rowId" },
  "DELETE /api/v1/databases/:id/rows/:rowId": { cli: "row-delete", docPath: "/databases/:id/rows/:rowId" },
  "POST /api/v1/databases/:id/query": { cli: "db-query", mcp: "query_database", docPath: "/databases/:id/query" },

  // ── Files & Bulk Imports ──
  "PUT /api/v1/files/:scope": { cli: "upload", docPath: "/files/:scope" },
  "GET /api/v1/files/:scope": { cli: "download", docPath: "/files/:scope" },
  "GET /api/v1/files/:scope/list": { cli: "files", docPath: "/files/:scope/list" },
  "POST /api/v1/files/uploads": { cli: "upload", docPath: "/files/uploads" },
  "GET /api/v1/files/uploads/:id": { cli: "upload", docPath: "/files/uploads/:id" },
  "PUT /api/v1/files/uploads/:id/parts/:index": { cli: "upload", docPath: "/files/uploads/:id/parts/:index" },
  "POST /api/v1/files/uploads/:id/complete": { cli: "upload", docPath: "/files/uploads/:id/complete" },
  "DELETE /api/v1/files/uploads/:id": { cli: "upload", docPath: "/files/uploads/:id" },
  "POST /api/v1/imports": { cli: "import" },
  "PUT /api/v1/imports/:id/parts/:index": { cli: "import" },
  "POST /api/v1/imports/:id/complete": { cli: "import" },
  "GET /api/v1/imports": { cli: "imports" },
  "GET /api/v1/imports/:id": { cli: "import-status" },
  "DELETE /api/v1/imports/:id": { cli: "import-cancel" },
  "POST /api/v1/imports/:id/dismiss": {
    cli: null,
    cliExempt: "Web UI notification dismiss action for completed/failed import banners",
  },
  "GET /api/v1/export": { cli: "export", docPath: "/export" },

  // ── Memos (UC-64) ──
  "GET /api/v1/memos": { cli: "memos", mcp: "list_memos", docPath: "/memos" },
  "POST /api/v1/memos": { cli: "memo-add", mcp: "save_memo", docPath: "/memos" },
  "PATCH /api/v1/memos/:id": { cli: "memo-edit", mcp: "save_memo", docPath: "/memos/:id" },
  "DELETE /api/v1/memos/:id": { cli: "memo-delete", docPath: "/memos/:id" },
  "POST /api/v1/memos/:id/restore": { cli: "memo-restore", docPath: "/memos/:id/restore" },
  "POST /api/v1/memos/:id/promote": { cli: "memo-promote", docPath: "/memos/:id/promote" },
  "GET /api/v1/memos/tags": { cli: "memo-tags", docPath: "/memos/tags" },
  "PUT /api/v1/memos/tags/pinned": { cli: "memo-tag-pin", docPath: "/memos/tags/pinned" },
  "POST /api/v1/memos/tags/rename": { cli: "memo-tag-rename", docPath: "/memos/tags/rename" },
  "POST /api/v1/memos/tags/delete": { cli: "memo-tag-delete", docPath: "/memos/tags/delete" },

  // ── Todos (ITEM-73) ──
  "GET /api/v1/todos": { cli: "todos", mcp: "list_todos", docPath: "/todos" },
  "POST /api/v1/todos": { cli: "todo-add", mcp: "save_todo", docPath: "/todos" },
  "PATCH /api/v1/todos/:id": { cli: "todo-edit", mcp: "save_todo", docPath: "/todos/:id" },
  "PUT /api/v1/todos/colors": { cli: "todo-color-label", docPath: "/todos/colors" },
  "DELETE /api/v1/todos/:id": { cli: "todo-delete", docPath: "/todos/:id" },
  "POST /api/v1/todos/:id/restore": { cli: "todo-restore", docPath: "/todos/:id/restore" },

  // ── Page Chat Room (ITEM-80 & ITEM-86) ──
  "GET /api/v1/agents": { cli: "agents", mcp: "list_agents", docPath: "/agents" },
  "GET /api/v1/chat/unread": { cli: "chat-unread", mcp: "list_page_chat", docPath: "/chat/unread" },
  "GET /api/v1/pages/:id/chat/quotes": { cli: "chat-quotes", mcp: "list_page_chat", docPath: "/pages/:id/chat/quotes" },
  "GET /api/v1/pages/:id/messages": { cli: "chat-list", mcp: "list_page_chat", docPath: "/pages/:id/messages" },
  "POST /api/v1/pages/:id/messages": { cli: "chat-send", mcp: "post_page_chat", docPath: "/pages/:id/messages" },
  "PATCH /api/v1/pages/:id/messages/:messageId": { cli: "chat-pin", mcp: "post_page_chat", docPath: "/pages/:id/messages/:messageId" },
  "DELETE /api/v1/pages/:id/messages/:messageId": { cli: "chat-delete", mcp: "post_page_chat", docPath: "/pages/:id/messages/:messageId" },
  "POST /api/v1/pages/:id/messages/:messageId/reactions": { cli: "chat-react", mcp: "post_page_chat", docPath: "/pages/:id/messages/:messageId/reactions" },
  "POST /api/v1/pages/:id/chat/read": { cli: "chat-read", mcp: "post_page_chat", docPath: "/pages/:id/chat/read" },

  // ── Agent Webhooks & Realtime Event Stream (ITEM-81) ──
  "GET /api/v1/events": { cli: "listen", docPath: "/events" },
  "GET /api/v1/webhook": { cli: "webhook", docPath: "/webhook" },
  "PUT /api/v1/webhook": { cli: "webhook-set", docPath: "/webhook" },
  "DELETE /api/v1/webhook": { cli: "webhook-delete", docPath: "/webhook" },
  "POST /api/v1/webhook/test": { cli: "webhook-test", docPath: "/webhook/test" },
  "GET /api/v1/webhook/deliveries": { cli: "webhook-deliveries", docPath: "/webhook/deliveries" },

  // ── CLI Binary Distribution & Self-Update (ITEM-82) ──
  "GET /api/v1/cli/manifest": { cli: "self-update", docPath: "/cli/manifest" },
  "GET /api/v1/cli/download": { cli: "self-update", docPath: "/cli/download" },
  "GET /api/v1/cli/install.sh": {
    cli: null,
    cliExempt: "POSIX shell bootstrap installer fetched before the heinote CLI binary is installed",
    docPath: "/cli/install.sh",
  },
  "GET /api/v1/cli/install.ps1": {
    cli: null,
    cliExempt: "Windows PowerShell bootstrap installer fetched before the heinote CLI binary is installed",
    docPath: "/cli/install.ps1",
  },

  // ── Admin Read-Only Operations Telemetry (ITEM-84-1) ──
  "GET /api/v1/admin/overview": { cli: "admin-overview", docPath: "/admin/overview" },
  "GET /api/v1/admin/analytics": { cli: "admin-analytics", docPath: "/admin/analytics" },
  "GET /api/v1/admin/users": { cli: "admin-users", docPath: "/admin/users" },
  "GET /api/v1/admin/users/:id": { cli: "admin-user", docPath: "/admin/users/:id" },
  "GET /api/v1/admin/teams": { cli: "admin-teams", docPath: "/admin/teams" },
  "GET /api/v1/admin/teams/:id": { cli: "admin-team", docPath: "/admin/teams/:id" },
  "GET /api/v1/admin/settings": { cli: "admin-settings", docPath: "/admin/settings" },
  "GET /api/v1/admin/audit-logs": { cli: "admin-audit", docPath: "/admin/audit-logs" },

  // ── Cross-Instance Remote Mounts (ITEM-89) ──
  "GET /api/v1/mount-links": { cli: "mount-links", docPath: "/mount-links" },
  "POST /api/v1/mount-links": { cli: "mount-link-set", docPath: "/mount-links" },
  "DELETE /api/v1/mount-links/:id": { cli: "mount-link-delete", docPath: "/mount-links/:id" },
  "GET /api/v1/remote-mounts": { cli: "mounts", docPath: "/remote-mounts" },
  "DELETE /api/v1/remote-mounts/:id": { cli: "unmount", docPath: "/remote-mounts/:id" },

  // ── Embedded Workspace Host Session (UC-58) ──
  "POST /api/v1/embed/tickets": {
    cli: null,
    cliExempt: "Host-backend iframe ticket minting endpoint (server-to-server integration, not a CLI task)",
  },
  "GET /api/v1/embed/session": {
    cli: null,
    cliExempt: "Browser iframe top-level navigation handshake endpoint (requires Sec-Fetch-Dest: iframe)",
  },

  // ── Local CLI Agent Runners (WebSocket Relay + ACP/Native Dispatch) ─────
  "GET /api/v1/runners": {
    cli: "runner",
    docPath: "/runners",
    note: "List online local runner devices and reported CLI agents (`heinote runner status` / `heinote agent status` / `heinote profile list`)",
  },
  "POST /api/v1/runners/profiles": {
    cli: "profile",
    docPath: "/runners/profiles",
    note: "Idempotently create or claim a persistent Agent Profile (`ra_...`) under a device token (`heinote profile create <key>`)",
  },
  "PATCH /api/v1/runners/agents/:agentId": {
    cli: null,
    cliExempt: "Human account UI setting toggling sharedTrigger/displayName on a locally reported agent",
    docPath: "/runners/agents/:agentId",
  },
  "DELETE /api/v1/runners/agents/:agentId": {
    cli: null,
    cliExempt: "Human account UI cleanup for offline reported agent records",
    docPath: "/runners/agents/:agentId",
  },
  "POST /api/v1/runners/runs/:runId/cancel": {
    cli: "runner",
    docPath: "/runners/runs/:runId/cancel",
    note: "Cancel an in-flight local agent run (`heinote runner cancel <runId>`)",
  },
  "POST /api/v1/runners/devices/:deviceId/rescan": {
    cli: "runner",
    docPath: "/runners/devices/:deviceId/rescan",
    note: "Request an online local runner client to rescan installed CLIs (`heinote runner rescan <deviceId>`)",
  },
};

/** Non-infrastructure browser `/api/*` endpoints that operate on content/trees
 *  rather than auth, admin, realtime record sync, or public sharing. Every new
 *  content route outside `/api/v1/*` must be registered here. */
export const BROWSER_CONTENT_ROUTES: Record<string, BrowserRouteSpec> = {
  "POST /api/pages/:id/transfer": {
    status: "exposed",
    agentApi: "POST /api/v1/pages/:id/move",
  },
  "POST /api/pages/:id/purge": {
    status: "human_only",
    reason: "Permanent background purge of trashed trees is intentionally restricted to authenticated human sessions",
  },
  "GET /api/knowledge-bases/operations/:requestId": {
    status: "human_only",
    reason: "Team knowledge-base migration status belongs to human administrators",
  },
  "POST /api/knowledge-bases": {
    status: "human_only",
    reason: "Team knowledge-base provisioning belongs to human administrators",
  },
  "PATCH /api/knowledge-bases/:id": {
    status: "human_only",
    reason: "Team knowledge-base settings belong to human administrators",
  },
  "POST /api/knowledge-bases/:id/archive": {
    status: "human_only",
    reason: "Team knowledge-base archiving belongs to human administrators",
  },
  "POST /api/knowledge-bases/:id/transfer": {
    status: "human_only",
    reason: "Team knowledge-base ownership transfer belongs to human owners",
  },
  "DELETE /api/mount-links/grants/:grantId": {
    status: "human_only",
    reason: "Revoking cross-instance remote mount grants belongs to authenticated human owners/admins",
  },
  "GET /api/mount-links/join-requests": {
    status: "human_only",
    reason: "Cross-instance mount approval queue belongs to authenticated human owners/admins",
  },
  "POST /api/mount-links/join-requests/:id/resolve": {
    status: "human_only",
    reason: "Approving or rejecting cross-instance mount join requests belongs to authenticated human owners/admins",
  },
  "GET /api/remote-mounts": {
    status: "exposed",
    agentApi: "GET /api/v1/remote-mounts",
  },
  "POST /api/remote-mounts": {
    status: "human_only",
    reason: "Persisting raw cross-instance hm_ mount tokens happens only via Browser Messenger handshake",
  },
  "PATCH /api/remote-mounts/:id": {
    status: "human_only",
    reason: "Browser-side remote mount metadata cache refresh happens automatically after direct bootstrap",
  },
  "DELETE /api/remote-mounts/:id": {
    status: "exposed",
    agentApi: "DELETE /api/v1/remote-mounts/:id",
  },
};

/** Explicit infrastructure route prefixes exempted from `BROWSER_CONTENT_ROUTES`.
 *  Any non-`/api/v1/*` route outside these prefixes triggers a parity error
 *  until registered in `BROWSER_CONTENT_ROUTES`. */
export const INFRASTRUCTURE_ROUTE_PREFIXES: readonly string[] = [
  "/api/health",
  "/api/version",
  "/api/changelog",
  "/api/session",
  "/api/auth/",
  "/api/oauth/",
  "/api/admin/",
  "/api/account/",
  "/api/users",
  "/api/spaces",
  "/api/invitations",
  "/api/records/",
  "/api/collaboration/",
  "/api/files/",
  "/api/typst/",
  "/api/tokens",
  "/api/shares",
  "/api/public/",
  "/api/mount/",
];

/** Frozen zero-growth ratchet: tests fail if any NEW gap is added or removed
 *  without consciously updating the baseline (shrinking is encouraged!). */
export const TRACKED_CAPABILITY_GAPS: readonly (keyof WorkspaceActionsValue)[] = [];

export const TRACKED_ROUTE_GAPS: readonly string[] = [];

export const TRACKED_CLI_GAPS: readonly string[] = [];

export const TRACKED_DOC_GAPS: readonly string[] = [];
