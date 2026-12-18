import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

interface CssRuleBlock {
  selector: string;
  body: string;
  line: number;
}

/** Semantic Markdown blockquotes are the ONLY allowed left vertical bars. */
function isAllowedMarkdownBlockquote(rel: string, selector: string): boolean {
  const norm = selector.replace(/\s+/g, " ").trim();
  if (rel === "features/editor/editor.css" && norm === ".block--quote .block__editable") return true;
  if (rel === "features/export/export-reader.css" && norm === ".public-reader__content blockquote") return true;
  return false;
}

function stripCssCommentsPreserveLines(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "));
}

/** Extract leaf CSS declaration blocks (including rules inside @media / @keyframes)
 *  with their starting 1-based line numbers so multi-line declarations cannot slip past. */
function extractCssRuleBlocks(source: string): CssRuleBlock[] {
  const clean = stripCssCommentsPreserveLines(source);
  const blocks: CssRuleBlock[] = [];
  const stack: Array<{ selector: string; line: number; bodyStart: number; hasNested: boolean }> = [];
  let tokenStart = 0;
  let line = 1;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === "\n") {
      line += 1;
      continue;
    }
    if (ch === "{") {
      const rawSelector = clean.slice(tokenStart, i).trim();
      const selectorLine = line - (rawSelector.match(/\n/g)?.length ?? 0);
      if (stack.length > 0) stack[stack.length - 1].hasNested = true;
      stack.push({ selector: rawSelector, line: selectorLine, bodyStart: i + 1, hasNested: false });
      tokenStart = i + 1;
    } else if (ch === "}") {
      const top = stack.pop();
      if (top && !top.hasNested) {
        blocks.push({
          selector: top.selector.replace(/\s+/g, " ").trim(),
          body: clean.slice(top.bodyStart, i),
          line: top.line,
        });
      }
      tokenStart = i + 1;
    } else if (ch === ";" && stack.length === 0) {
      tokenStart = i + 1;
    }
  }
  return blocks;
}

/** Parse a CSS length token to approximate px (> 1px triggers the guard). */
function cssLengthExceedsOnePx(rawValue: string): boolean {
  const m = rawValue.trim().match(/^(\d+(?:\.\d+)?|\.\d+)(px|rem|em)$/i);
  if (!m) return false;
  const num = Number.parseFloat(m[1]);
  const unit = m[2].toLowerCase();
  const px = unit === "px" ? num : num * 16;
  return px > 1.001;
}

function splitCssDeclarations(body: string): Array<{ prop: string; value: string }> {
  const out: Array<{ prop: string; value: string }> = [];
  for (const part of body.split(";")) {
    const idx = part.indexOf(":");
    if (idx === -1) continue;
    const prop = part.slice(0, idx).trim().toLowerCase();
    const value = part.slice(idx + 1).replace(/\s+/g, " ").trim();
    if (prop && value) out.push({ prop, value });
  }
  return out;
}

/** Detects pseudo-element vertical accent bars (::before / ::after) attached to
 *  active/selected/hover/highlighted UI items, while excluding resize handles,
 *  drop lines, checkboxes, and structural tree lines. */
const PSEUDO_ACCENT_EXCLUDE_RE = /(?:resize|seam|drop|check|thumb|grip|image|page-frame|tree-children|win-controls|tag)/i;
const PSEUDO_ACCENT_STATE_RE = /(?:is-active|is-selected|is-current|aria-current|:hover|:focus|flash|highlight|alert|callout|note|quote|card|entry|item|row|tab)/i;

export function findLeftAccentViolationsInCss(rel: string, source: string): string[] {
  const violations: string[] = [];
  for (const block of extractCssRuleBlocks(source)) {
    if (isAllowedMarkdownBlockquote(rel, block.selector)) continue;
    const decls = splitCssDeclarations(block.body);

    for (const { prop, value } of decls) {
      if (prop === "border-left" || prop === "border-inline-start") {
        const widthToken = value.split(/\s+/).find((tok) => /^(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em)$/i.test(tok));
        if (widthToken && cssLengthExceedsOnePx(widthToken)) {
          violations.push(`${rel}:${block.line} [${block.selector}] ${prop}: ${value}`);
        }
      } else if (prop === "border-left-width" || prop === "border-inline-start-width") {
        if (cssLengthExceedsOnePx(value)) {
          violations.push(`${rel}:${block.line} [${block.selector}] ${prop}: ${value}`);
        }
      } else if (prop === "border-left-color" || prop === "border-inline-start-color") {
        if (!/^(?:transparent|inherit|initial|unset|none)$/i.test(value)) {
          violations.push(`${rel}:${block.line} [${block.selector}] ${prop}: ${value}`);
        }
      } else if (prop === "box-shadow") {
        const insetMatches = value.matchAll(/inset\s+((?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em))\s+0(?:px)?\s+0(?:px)?\b/gi);
        for (const match of insetMatches) {
          if (cssLengthExceedsOnePx(match[1])) {
            violations.push(`${rel}:${block.line} [${block.selector}] box-shadow: ${value}`);
            break;
          }
        }
      }
    }

    if (/::(?:before|after)\b/i.test(block.selector)
      && PSEUDO_ACCENT_STATE_RE.test(block.selector)
      && !PSEUDO_ACCENT_EXCLUDE_RE.test(block.selector)) {
      const propMap = new Map(decls.map((d) => [d.prop, d.value]));
      const width = propMap.get("width") ?? "";
      const left = propMap.get("left") ?? propMap.get("inset-inline-start") ?? "";
      const bg = propMap.get("background") ?? propMap.get("background-color") ?? "";
      const height = propMap.get("height") ?? "";
      const hasVerticalSpan = propMap.has("top") && propMap.has("bottom") || (height !== "" && height !== width);
      if (width && cssLengthExceedsOnePx(width) && left !== "" && bg !== "" && !/transparent/i.test(bg) && hasVerticalSpan) {
        const widthNum = Number.parseFloat(width);
        if (Number.isFinite(widthNum) && widthNum <= 6) {
          violations.push(`${rel}:${block.line} [${block.selector}] pseudo left vertical stripe (width: ${width}, left: ${left}, background: ${bg})`);
        }
      }
    }
  }
  return violations;
}

const TS_INLINE_LEFT_BAR_RE = /(?:borderLeft|borderInlineStart)\s*:\s*["'`]([^"'`]+)["'`]|(?:borderLeftWidth|borderInlineStartWidth)\s*:\s*(?:(\d+(?:\.\d+)?)|["'`]([^"'`]+)["'`])|(?:borderLeftColor|borderInlineStartColor)\s*:\s*["'`]([^"'`]+)["'`]|boxShadow\s*:\s*["'`][^"'`]*inset\s+((?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em))\s+0(?:px)?\s+0(?:px)?\b/gi;
const TS_EMBEDDED_CSS_LEFT_BAR_RE = /(?:border-left|border-inline-start)\s*:\s*((?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em))\b|box-shadow\s*:[^;{}]*inset\s+((?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em))\s+0(?:px)?\s+0(?:px)?\b/gi;

export function findLeftAccentViolationsInTs(rel: string, source: string): string[] {
  const violations: string[] = [];
  const lines = source.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    // Allow semantic Markdown blockquote template in share-image-render.ts only
    if (rel === "features/export/share-image-render.ts" && i > 0 && /blockquote/.test(lines.slice(Math.max(0, i - 6), i + 1).join(" "))) {
      continue;
    }
    TS_INLINE_LEFT_BAR_RE.lastIndex = 0;
    for (const m of line.matchAll(TS_INLINE_LEFT_BAR_RE)) {
      const shorthand = m[1];
      const numWidth = m[2];
      const strWidth = m[3];
      const color = m[4];
      const insetX = m[5];
      if (shorthand) {
        const tok = shorthand.split(/\s+/).find((t) => /^(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em)$/i.test(t));
        if (tok && cssLengthExceedsOnePx(tok)) violations.push(`${rel}:${i + 1}: ${line.trim()}`);
      } else if (numWidth && Number.parseFloat(numWidth) > 1.001) {
        violations.push(`${rel}:${i + 1}: ${line.trim()}`);
      } else if (strWidth && cssLengthExceedsOnePx(strWidth)) {
        violations.push(`${rel}:${i + 1}: ${line.trim()}`);
      } else if (color && !/^(?:transparent|inherit|none)$/i.test(color.trim())) {
        violations.push(`${rel}:${i + 1}: ${line.trim()}`);
      } else if (insetX && cssLengthExceedsOnePx(insetX)) {
        violations.push(`${rel}:${i + 1}: ${line.trim()}`);
      }
    }
    TS_EMBEDDED_CSS_LEFT_BAR_RE.lastIndex = 0;
    for (const m of line.matchAll(TS_EMBEDDED_CSS_LEFT_BAR_RE)) {
      const len = m[1] ?? m[2];
      if (len && cssLengthExceedsOnePx(len)) {
        violations.push(`${rel}:${i + 1}: ${line.trim()}`);
      }
    }
  }
  return violations;
}

function collectFiles(dir: string, matcher: (name: string) => boolean): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...collectFiles(full, matcher));
    else if (matcher(name)) out.push(full);
  }
  return out.sort();
}

test("style guard: disallow ALL left vertical accent/highlight stripes in src CSS & TS (except Markdown blockquote)", () => {
  const violations: string[] = [];

  for (const file of collectFiles(SRC_ROOT, (n) => n.endsWith(".css"))) {
    const rel = relative(SRC_ROOT, file).replace(/\\/g, "/");
    violations.push(...findLeftAccentViolationsInCss(rel, readFileSync(file, "utf8")));
  }

  for (const file of collectFiles(SRC_ROOT, (n) => (n.endsWith(".ts") || n.endsWith(".tsx")) && !n.endsWith(".test.ts") && !n.endsWith(".test.tsx"))) {
    const rel = relative(SRC_ROOT, file).replace(/\\/g, "/");
    violations.push(...findLeftAccentViolationsInTs(rel, readFileSync(file, "utf8")));
  }

  assert.deepEqual(
    violations,
    [],
    "Disallowed left accent stripe detected. Only semantic Markdown blockquotes may use a left vertical bar; use a soft background wash instead:\n"
      + violations.join("\n"),
  );
});

test("style guard self-test: catches multiline box-shadow, fractional px, split border-left-*, pseudo-element bars, and TSX inline styles", () => {
  const multilineBoxShadow = `.card.is-flash {\n  box-shadow:\n    inset 3px 0 0 var(--blue),\n    var(--shadow-card);\n}`;
  assert.equal(findLeftAccentViolationsInCss("x.css", multilineBoxShadow).length, 1);

  const keyframeInset = `@keyframes flash {\n  0% { background: var(--blue-tint); box-shadow: inset 3px 0 0 var(--accent); }\n}`;
  assert.equal(findLeftAccentViolationsInCss("x.css", keyframeInset).length, 1);

  const fractionalBorder = `.callout { border-left: 1.5px solid var(--blue); border-inline-start: 2px solid var(--accent); }`;
  assert.equal(findLeftAccentViolationsInCss("x.css", fractionalBorder).length, 2);

  const splitWidthAndColor = `.note { border-left-width: 2px; border-left-color: var(--accent); }`;
  assert.equal(findLeftAccentViolationsInCss("x.css", splitWidthAndColor).length, 2);

  const pseudoBar = `.nav-item.is-active::before { content: ""; position: absolute; top: 6px; bottom: 6px; left: 3px; width: 2px; background: var(--blue); }`;
  assert.equal(findLeftAccentViolationsInCss("x.css", pseudoBar).length, 1);

  const allowedHairlineAndBlockquote = `
    .panel { border-left: 1px solid var(--hairline); }
    .block--quote .block__editable { border-left: 3px solid currentColor; }
    .sidebar__resize::after { position: absolute; top: 0; bottom: 0; left: 3px; width: 2px; background: var(--blue); }
  `;
  assert.deepEqual(findLeftAccentViolationsInCss("features/editor/editor.css", allowedHairlineAndBlockquote), []);

  const tsxInline = `<div style={{ borderLeft: "3px solid var(--blue)", boxShadow: "inset 2.5px 0 0 #4f7cff" }} />`;
  assert.equal(findLeftAccentViolationsInTs("components/Foo.tsx", tsxInline).length, 2);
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
  for (const file of collectFiles(SRC_ROOT, (n) => n.endsWith(".css"))) {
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
