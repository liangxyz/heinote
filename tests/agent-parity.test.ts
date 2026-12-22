import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { auditAgentParity, evaluateAgentParity, scanRepoParity } from "../scripts/agent-parity-lib.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

test("agent-native parity lint: scanner sees live routes, CLI commands, MCP tools, and zero parity errors", () => {
  const snapshot = scanRepoParity(repoRoot);
  assert.ok(snapshot.serverRoutes.length > 60, `expected >60 server routes, saw ${snapshot.serverRoutes.length}`);
  assert.ok(snapshot.cliCommands.size > 20, `expected >20 CLI commands, saw ${snapshot.cliCommands.size}`);
  assert.ok(snapshot.mcpTools.size >= 9, `expected >=9 MCP tools, saw ${snapshot.mcpTools.size}`);

  const report = auditAgentParity(repoRoot);
  assert.deepEqual(report.errors, [], report.errors.join("\n"));
});

test("agent-native parity lint: detects new unregistered routes, CLI drift, and un-ratcheted gaps", async () => {
  const base = scanRepoParity(repoRoot);

  // 1. Adding a browser content route without registering it or giving an /api/v1 endpoint fails immediately.
  const withBrowserRoute = {
    ...base,
    serverRoutes: [
      ...base.serverRoutes,
      { key: "POST /api/pages/:id/magic-convert", method: "POST", path: "/api/pages/:id/magic-convert", file: "server/index.ts" },
    ],
  };
  const browserErr = evaluateAgentParity(withBrowserRoute);
  assert.ok(browserErr.errors.some((e) => e.includes("POST /api/pages/:id/magic-convert")), "should catch unregistered browser content route");

  // 2. Adding an /api/v1 route without registering it in AGENT_API_ROUTES + docs fails immediately.
  const withAgentRoute = {
    ...base,
    serverRoutes: [
      ...base.serverRoutes,
      { key: "POST /api/v1/pages/:id/magic", method: "POST", path: "/api/v1/pages/:id/magic", file: "server/agent-pages.ts" },
    ],
  };
  const agentErr = evaluateAgentParity(withAgentRoute);
  assert.ok(agentErr.errors.some((e) => e.includes("POST /api/v1/pages/:id/magic")), "should catch unregistered /api/v1 route");

  // 3. Adding an un-ratcheted capability gap fails the zero-growth ratchet.
  const ratchetErr = evaluateAgentParity(base, {
    ...{
      workspaceCapabilities: {
        ...Object.fromEntries(
          (await import("../src/app/agent-capabilities.ts").then((m) => Object.entries(m.WORKSPACE_CAPABILITIES))),
        ),
        newUiOnlyFeature: {
          status: "gap",
          uc: "UC-99",
          reason: "Forgot agent API",
          suggestedApi: "POST /api/v1/magic",
          suggestedCli: "heinote magic",
        },
      },
    },
    ...(await import("../src/app/agent-capabilities.ts").then((m) => ({
      agentApiRoutes: m.AGENT_API_ROUTES,
      browserContentRoutes: m.BROWSER_CONTENT_ROUTES,
      infrastructurePrefixes: m.INFRASTRUCTURE_ROUTE_PREFIXES,
      trackedCapabilityGaps: m.TRACKED_CAPABILITY_GAPS,
      trackedRouteGaps: m.TRACKED_ROUTE_GAPS,
      trackedCliGaps: m.TRACKED_CLI_GAPS,
      trackedDocGaps: m.TRACKED_DOC_GAPS,
    }))),
  });
  assert.ok(ratchetErr.errors.some((e) => e.includes("newUiOnlyFeature")), "should reject new un-ratcheted capability gap");
});

test("agent-native parity lint: CLI scanner only counts commands reachable from func init()", () => {
  const dir = mkdtempSync(join(tmpdir(), "heinote-parity-cli-"));
  try {
    mkdirSync(join(dir, "server"), { recursive: true });
    mkdirSync(join(dir, "cli"), { recursive: true });
    mkdirSync(join(dir, "docs"), { recursive: true });
    mkdirSync(join(dir, "skills/heinote"), { recursive: true });
    writeFileSync(join(dir, "server/mcp.ts"), "const TOOLS = [];\n");
    writeFileSync(join(dir, "docs/agent-api.md"), "");
    writeFileSync(join(dir, "skills/heinote/SKILL.md"), "");
    writeFileSync(join(dir, "cli/main.go"), "package main\nfunc init() {\n\tregisterLive()\n}\n");
    writeFileSync(
      join(dir, "cli/commands.go"),
      [
        "package main",
        'func registerLive() { register("live-cmd", commandSpec{}) }',
        'func registerDead() { register("dead-cmd", commandSpec{}) }',
      ].join("\n") + "\n",
    );

    const snap = scanRepoParity(dir);
    assert.equal(snap.cliCommands.has("live-cmd"), true);
    assert.equal(snap.cliCommands.has("dead-cmd"), false, "unreachable register() helper must not be counted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
