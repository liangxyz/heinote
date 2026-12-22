#!/usr/bin/env node
/**
 * Runs the server/API test suite (optionally sharded for CI parallelism).
 *
 * Usage:
 *   node scripts/run-server-tests.mjs                 # run all server tests
 *   node scripts/run-server-tests.mjs --shard 1/3     # run shard 1 of 3
 */
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const SERVER_TEST_FILES = [
  "tests/server.test.ts",
  "tests/canvas.test.ts",
  "tests/typst-page.test.ts",
  "tests/slides-page.test.ts",
  "tests/pinned-versions.test.ts",
  "tests/collaboration.test.ts",
  "tests/files.test.ts",
  "tests/export.test.ts",
  "tests/github-auth.test.ts",
  "tests/desktop-auth.test.ts",
  "tests/desktop-update.test.ts",
  "tests/desktop-storage.test.ts",
  "tests/changelog.test.ts",
  "tests/account-profile.test.ts",
  "tests/agent-databases.test.ts",
  "tests/agent-markdown.test.ts",
  "tests/agent-apps.test.ts",
  "tests/app-connections.test.ts",
  "tests/agent-files.test.ts",
  "tests/agent-search.test.ts",
  "tests/agent-memos.test.ts",
  "tests/agent-todos.test.ts",
  "tests/agent-organize.test.ts",
  "tests/agent-auth-requests.test.ts",
  "tests/account-avatar.test.ts",
  "tests/knowledge-bases.test.ts",
  "tests/import.test.ts",
  "tests/import-chunked.test.ts",
  "tests/import-base.test.ts",
  "tests/import-onenote.test.ts",
  "tests/import-folder.test.ts",
  "tests/admin-quotas.test.ts",
  "tests/admin-governance-analytics.test.ts",
  "tests/agent-tokens.test.ts",
  "tests/agent-onboarding.test.ts",
  "tests/agent-parity.test.ts",
  "tests/style-guard.test.ts",
  "tests/perf-guard.test.ts",
  "tests/sql-perf-contract.test.ts",
  "tests/mcp.test.ts",
  "tests/migrations.test.ts",
  "tests/secure-context.test.ts",
  "tests/update.test.ts",
  "tests/webdav-backup.test.ts",
  "tests/purge.test.ts",
  "tests/embed-session.test.ts",
  "tests/scale-perf-gc.test.ts",
  "tests/share-join-requests.test.ts",
  "tests/public-share-site.test.ts",
  "tests/page-chat.test.ts",
  "tests/agent-webhooks.test.ts",
  "tests/agent-runners.test.ts",
  "tests/cli-distribution-update.test.ts",
  "tests/pwa.test.ts",
  "tests/network.test.ts",
  "tests/item86-multi-instance-agent.test.ts",
  "tests/item89-remote-mounts.test.ts",
  "tests/security-hardening.test.ts",
];

export function selectShard(files, shardSpec) {
  if (!shardSpec) return files;
  const match = /^(\d+)\/(\d+)$/.exec(shardSpec);
  if (!match) {
    throw new Error(`Invalid --shard value "${shardSpec}". Expected <index>/<total>, e.g. 1/3.`);
  }
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (total < 1 || index < 1 || index > total) {
    throw new Error(`Invalid --shard bounds "${shardSpec}": index must be between 1 and total.`);
  }
  // Round-robin keeps heavier integration suites distributed evenly across shards.
  return files.filter((_, i) => i % total === index - 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let shardSpec = "";
  const passthrough = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--shard" && args[i + 1]) {
      shardSpec = args[++i];
    } else if (args[i].startsWith("--shard=")) {
      shardSpec = args[i].slice("--shard=".length);
    } else {
      passthrough.push(args[i]);
    }
  }
  const selected = selectShard(SERVER_TEST_FILES, shardSpec);
  if (shardSpec) {
    console.log(`Running server test shard ${shardSpec} (${selected.length}/${SERVER_TEST_FILES.length} files)`);
  }
  const tsxBin = process.platform === "win32" ? "npx.cmd" : "npx";
  const result = spawnSync(tsxBin, ["tsx", "--test", ...passthrough, ...selected], {
    cwd: ROOT,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}
