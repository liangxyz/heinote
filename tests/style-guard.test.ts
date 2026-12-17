import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

/** Matches left vertical accent stripes (`border-left: 2px+`, `border-inline-start: 2px+`,
 *  or `box-shadow: inset 2px+ 0 0`) commonly misused as AI-style hover/selection bars. */
const LEFT_ACCENT_STRIPE_RE = /box-shadow\s*:[^;{}]*inset\s+[2-9]\d*px\s+0\s+0|(?:border-left|border-inline-start)\s*:\s*[2-9]\d*px\b/i;

/** Zero-growth ratchet for semantic blockquotes & pre-existing legacy rules.
 *  Counts may only decrease as legacy rules are cleaned up — never increase. */
const ALLOWED_COUNTS: Record<string, number> = {
  "app/workspace.css": 2,
  "features/chat/page-chat.css": 3,
  "features/database/database.css": 1,
  "features/editor/editor.css": 1, // Markdown `.block--quote` only
  "features/export/export-reader.css": 1, // Semantic Markdown blockquote only
  "features/history/history.css": 1,
  "features/memos/memos.css": 1,
  "features/todos/todos.css": 1,
};

function collectCssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...collectCssFiles(full));
    else if (name.endsWith(".css")) out.push(full);
  }
  return out.sort();
}

function scanLeftAccentStripes(rootDir: string): Map<string, Array<{ line: number; text: string }>> {
  const hits = new Map<string, Array<{ line: number; text: string }>>();
  for (const file of collectCssFiles(rootDir)) {
    const rel = relative(rootDir, file).replace(/\\/g, "/");
    const lines = readFileSync(file, "utf8").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (LEFT_ACCENT_STRIPE_RE.test(line)) {
        const list = hits.get(rel) ?? [];
        list.push({ line: i + 1, text: line.trim() });
        hits.set(rel, list);
      }
    }
  }
  return hits;
}

test("style guard: disallow any new left vertical accent/highlight stripes in src/**/*.css", () => {
  const hits = scanLeftAccentStripes(SRC_ROOT);
  const violations: string[] = [];

  for (const [rel, entries] of hits) {
    const limit = ALLOWED_COUNTS[rel] ?? 0;
    if (entries.length > limit) {
      for (const entry of entries) {
        violations.push(`${rel}:${entry.line} (${entries.length} > allowed ${limit}): ${entry.text}`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    "Disallowed left accent stripe detected. Do NOT use left vertical highlight bars (border-left / border-inline-start / box-shadow: inset Npx 0 0) for hover, selection, or emphasis — use a soft background wash without left stripes:\n"
      + violations.join("\n"),
  );
});

const RAW_MONO_RE = /font-family\s*:[^;{}]*(?:\b(?:ui-monospace|SFMono-Regular|Menlo|Consolas)\b|var\(--font-mono\b)/i;

test("style guard: unify all monospace CSS declarations on --heinote-font-code (Noto Sans Mono Variable)", () => {
  const tokensCss = readFileSync(join(SRC_ROOT, "styles/content-tokens.css"), "utf8");
  assert.match(
    tokensCss,
    /--heinote-font-code:\s*"Noto Sans Mono Variable",\s*"Noto Sans Mono"/,
    "--heinote-font-code must prioritize Noto Sans Mono Variable so Windows and macOS render identically",
  );

  const violations: string[] = [];
  for (const file of collectCssFiles(SRC_ROOT)) {
    const rel = relative(SRC_ROOT, file).replace(/\\/g, "/");
    if (rel === "styles/content-tokens.css") continue;
    const lines = readFileSync(file, "utf8").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (RAW_MONO_RE.test(lines[i])) {
        violations.push(`${rel}:${i + 1}: ${lines[i].trim()}`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    "Monospace CSS rules must use var(--heinote-font-code) instead of hardcoded platform stacks or undefined --font-mono:\n"
      + violations.join("\n"),
  );
});
