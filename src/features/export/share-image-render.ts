import { blobToDataUrl } from "../../core/clipboard";
import type { NotePage, StoredFile } from "../../core/types";
import { ZipStream } from "../../core/zip";
import type { PlatformClient } from "../../platform/client";
import { highlighterReady, isDiagramLanguage, whenHighlighterReady } from "../editor/code-highlight";
import { mathReady, whenMathReady } from "../editor/math-render";

export const SHARE_CARD_EXPORT_CSS = `
  .share-canvas, .share-canvas * { box-sizing: border-box; }
  .share-canvas {
    --font-sans: "Noto Sans SC Variable", "Noto Sans SC", "PingFang SC", -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif, "Apple Color Emoji", "Segoe UI Emoji";
    --font-serif: "Iowan Old Style", "Palatino Linotype", "Songti SC", "STSong", "Noto Serif SC", "Source Han Serif SC", Georgia, serif;
    --font-mono: "Noto Sans Mono Variable", "Noto Sans Mono", "SF Mono", "SFMono-Regular", Menlo, Consolas, "Liberation Mono", "Noto Sans SC Variable", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", ui-monospace, monospace;
    position: relative;
    color: var(--ink);
    background: var(--canvas);
    font-family: var(--font-sans);
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }
  .share-canvas[data-theme="white"] {
    --canvas: #f3f3f0;
    --paper: #ffffff;
    --ink-strong: #111110;
    --ink: #2c2b28;
    --ink-2: rgba(44, 43, 40, 0.68);
    --ink-3: rgba(44, 43, 40, 0.48);
    --ink-4: rgba(44, 43, 40, 0.3);
    --fill: rgba(55, 53, 47, 0.045);
    --hairline: rgba(55, 53, 47, 0.09);
    --hairline-strong: rgba(55, 53, 47, 0.16);
    --blue: #2383e2;
    --code-bg: rgba(135, 131, 120, 0.15);
    --code-ink: #eb5757;
    --callout-bg: rgba(55, 53, 47, 0.045);
    --card-shadow: 0 1px 2px rgba(15, 15, 15, 0.04), 0 8px 24px rgba(15, 15, 15, 0.06);
    --syntax-comment: #708090;
    --syntax-punctuation: #8c8c8c;
    --syntax-keyword: #0077aa;
    --syntax-string: #669900;
    --syntax-number: #990055;
    --syntax-title: #dd4a68;
    --syntax-variable: #ee9900;
    --syntax-operator: #9a6e3a;
    --text-gray: #787774; --bg-gray: #f1f1ef;
    --text-brown: #9f6b53; --bg-brown: #f4eeee;
    --text-orange: #d9730d; --bg-orange: #fbecdd;
    --text-yellow: #cb912f; --bg-yellow: #fbf3db;
    --text-green: #448361; --bg-green: #edf3ec;
    --text-blue: #337ea9; --bg-blue: #e7f3f8;
    --text-purple: #9065b0; --bg-purple: #f4f0f7;
    --text-pink: #c14c8a; --bg-pink: #f9eef3;
    --text-red: #d44c47; --bg-red: #fdebec;
  }
  .share-canvas[data-theme="warm"] {
    --canvas: #ede8df;
    --paper: #faf7f2;
    --ink-strong: #17130e;
    --ink: #2f2a24;
    --ink-2: rgba(47, 42, 36, 0.68);
    --ink-3: rgba(47, 42, 36, 0.48);
    --ink-4: rgba(47, 42, 36, 0.3);
    --fill: rgba(82, 66, 46, 0.05);
    --hairline: rgba(82, 66, 46, 0.1);
    --hairline-strong: rgba(82, 66, 46, 0.18);
    --blue: #2383e2;
    --code-bg: rgba(135, 120, 100, 0.14);
    --code-ink: #c94b45;
    --callout-bg: rgba(82, 66, 46, 0.05);
    --card-shadow: 0 1px 2px rgba(47, 42, 36, 0.04), 0 8px 24px rgba(47, 42, 36, 0.07);
    --syntax-comment: #766e64;
    --syntax-punctuation: #8f867b;
    --syntax-keyword: #1b6ca8;
    --syntax-string: #55821f;
    --syntax-number: #a1345c;
    --syntax-title: #c44a3f;
    --syntax-variable: #b86c14;
    --syntax-operator: #876037;
    --text-gray: #787774; --bg-gray: #efede7;
    --text-brown: #9f6b53; --bg-brown: #f2ebe5;
    --text-orange: #d9730d; --bg-orange: #f9e8d7;
    --text-yellow: #cb912f; --bg-yellow: #f9efd2;
    --text-green: #448361; --bg-green: #eaf0e7;
    --text-blue: #337ea9; --bg-blue: #e4eff4;
    --text-purple: #9065b0; --bg-purple: #f1ebf4;
    --text-pink: #c14c8a; --bg-pink: #f6e9ef;
    --text-red: #d44c47; --bg-red: #fae7e6;
  }
  .share-canvas[data-theme="dark"] {
    --canvas: #111113;
    --paper: #1c1c1e;
    --ink-strong: #ffffff;
    --ink: #dcdad6;
    --ink-2: #b9b7b2;
    --ink-3: #8e8c87;
    --ink-4: #65635f;
    --fill: rgba(255, 255, 255, 0.055);
    --hairline: rgba(255, 255, 255, 0.1);
    --hairline-strong: rgba(255, 255, 255, 0.18);
    --blue: #4a9eea;
    --code-bg: rgba(255, 255, 255, 0.1);
    --code-ink: #ff7b72;
    --callout-bg: rgba(255, 255, 255, 0.06);
    --card-shadow: 0 1px 2px rgba(0, 0, 0, 0.28), 0 10px 28px rgba(0, 0, 0, 0.38);
    --syntax-comment: #7f8c98;
    --syntax-punctuation: #a3a9b3;
    --syntax-keyword: #c678dd;
    --syntax-string: #98c379;
    --syntax-number: #d19a66;
    --syntax-title: #61afef;
    --syntax-variable: #e5c07b;
    --syntax-operator: #56b6c2;
    --text-gray: #9b9b9b; --bg-gray: #2f2f2f;
    --text-brown: #ba856f; --bg-brown: #4a3228;
    --text-orange: #c77d48; --bg-orange: #5c3b23;
    --text-yellow: #ca9849; --bg-yellow: #564328;
    --text-green: #529e72; --bg-green: #243d30;
    --text-blue: #5e87c9; --bg-blue: #143a4e;
    --text-purple: #9d68d3; --bg-purple: #3c2d49;
    --text-pink: #d15796; --bg-pink: #4e2c3c;
    --text-red: #df5452; --bg-red: #522e2a;
  }

  .share-canvas[data-mode="mobile-long"] { width: 440px; padding: 24px; }
  .share-canvas[data-mode="desktop-long"] { width: 720px; padding: 32px; }
  .share-canvas[data-mode="xhs-cards"] { width: 540px; height: 720px; min-height: 720px; padding: 28px; }
  .share-canvas[data-framed="false"] { padding: 0; background: var(--paper); }

  .share-card {
    display: flex;
    flex-direction: column;
    width: 100%;
    border-radius: 14px;
    background: var(--paper);
    color: var(--ink);
    box-shadow: var(--card-shadow);
    overflow: hidden;
    font-size: 16px;
    line-height: 1.7;
    overflow-wrap: break-word;
    line-break: strict;
    text-autospace: normal;
    text-spacing-trim: normal;
    hanging-punctuation: allow-end last;
  }
  .share-canvas[data-mode="mobile-long"] .share-card { font-size: 15.5px; line-height: 1.72; }
  .share-canvas[data-mode="desktop-long"] .share-card { font-size: 16px; line-height: 1.72; }
  .share-canvas[data-mode="xhs-cards"] .share-card { height: 100%; font-size: 16.5px; line-height: 1.72; }
  .share-canvas[data-framed="false"] .share-card { border-radius: 0; box-shadow: none; }

  .share-card--serif { font-family: var(--font-serif); }
  .share-card--mono { font-family: var(--font-mono); }

  .share-card__cover {
    display: block;
    width: 100%;
    height: 180px;
    object-fit: cover;
    flex: none;
  }
  .share-canvas[data-mode="mobile-long"] .share-card__cover { height: 148px; }
  .share-canvas[data-mode="xhs-cards"] .share-card__cover { height: 146px; }

  .share-card__inner {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-height: 0;
    padding: 28px 28px 22px;
  }
  .share-canvas[data-mode="mobile-long"] .share-card__inner { padding: 26px 22px 20px; }
  .share-canvas[data-mode="desktop-long"] .share-card__inner { padding: 38px 44px 28px; }
  .share-canvas[data-mode="xhs-cards"] .share-card__inner { padding: 30px 30px 20px; }

  .share-card__header { flex: none; margin-bottom: 18px; }
  .share-card__icon { font-size: 38px; line-height: 1.25; margin-bottom: 10px; }
  .share-card__icon .public-reader__page-icon { width: 44px; height: 44px; border-radius: 8px; object-fit: cover; }
  .share-card__title {
    margin: 0;
    font-size: 27px;
    font-weight: 700;
    line-height: 1.32;
    letter-spacing: -0.015em;
    color: var(--ink-strong);
    text-wrap: balance;
  }
  .share-canvas[data-mode="mobile-long"] .share-card__title { font-size: 24px; }
  .share-canvas[data-mode="desktop-long"] .share-card__title { font-size: 30px; }

  .share-card__body {
    display: flex;
    flex-direction: column;
    gap: 10px;
    flex: 1 1 auto;
    min-height: 0;
  }
  .share-canvas[data-mode="xhs-cards"] .share-card__body { overflow: hidden; }

  .share-card__item { flex: none; min-width: 0; margin: 0; }
  .share-card__item[data-depth="1"] { padding-left: 18px; }
  .share-card__item[data-depth="2"] { padding-left: 36px; }
  .share-card__item[data-depth="3"] { padding-left: 54px; }
  .share-card__item[data-depth="4"] { padding-left: 72px; }
  .share-card__item--heading { padding-top: 6px; }
  .share-card__item--heading:first-child { padding-top: 0; }

  .share-card__item h2 { margin: 0; font-size: 21px; font-weight: 700; line-height: 1.35; color: var(--strong-ink, var(--ink-strong)); text-wrap: balance; }
  .share-card__item h3 { margin: 0; font-size: 18.5px; font-weight: 650; line-height: 1.38; color: var(--strong-ink, var(--ink-strong)); text-wrap: balance; }
  .share-card__item h4 { margin: 0; font-size: 16.5px; font-weight: 650; line-height: 1.42; color: var(--strong-ink, var(--ink-strong)); text-wrap: balance; }
  .share-card__item h5, .share-card__item h6 { margin: 0; font-size: 15.5px; font-weight: 600; line-height: 1.45; color: var(--strong-ink, var(--ink-strong)); }
  .share-card__item :is(strong, b) { color: var(--strong-ink, var(--ink-strong)); font-weight: 700; font-synthesis-weight: auto; }

  .share-card__item .public-reader__paragraph { min-height: 1.4em; white-space: pre-wrap; text-wrap: pretty; }
  .share-card__item .public-reader__empty-line { display: none; }
  .share-card__item blockquote {
    --strong-ink: var(--ink);
    margin: 2px 0;
    padding: 2px 0 2px 14px;
    border-left: 3px solid var(--hairline-strong);
    color: var(--ink-2);
    white-space: pre-wrap;
  }
  .share-card__item hr { border: 0; border-top: 1px solid var(--hairline-strong); margin: 8px 0; }
  .share-card__item a { color: inherit; text-decoration-color: var(--ink-4); text-underline-offset: 0.22em; }
  .share-card__item code {
    font-family: var(--font-mono);
    margin-inline: 0.12em;
    padding: 0.1em 0.34em;
    border-radius: 4px;
    background: var(--code-bg);
    color: var(--code-ink);
    font-size: 0.87em;
    line-break: auto;
    text-autospace: no-autospace;
    text-spacing-trim: space-all;
    hanging-punctuation: none;
  }
  .share-card__code-wrap {
    border-radius: 8px;
    background: var(--fill);
    overflow: hidden;
  }
  .share-card__code-lang {
    padding: 6px 12px 0;
    color: var(--ink-3);
    font-family: var(--font-mono);
    font-size: 11px;
    font-weight: 550;
    letter-spacing: 0.02em;
  }
  .share-card__item pre {
    margin: 0;
    padding: 12px 14px;
    border-radius: 8px;
    background: transparent;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    word-break: break-word;
    font-family: var(--font-mono);
    font-size: 13px;
    line-height: 1.58;
    line-break: auto;
    text-autospace: no-autospace;
    text-spacing-trim: space-all;
    hanging-punctuation: none;
  }
  .share-card__item pre code { margin-inline: 0; padding: 0; background: none; color: inherit; font-size: inherit; }

  .share-card__list-row { display: flex; align-items: baseline; gap: 8px; white-space: pre-wrap; }
  .share-card__list-marker { flex: none; min-width: 16px; color: var(--ink-2); font-variant-numeric: tabular-nums; text-align: right; }
  .share-card__list-row--bullet .share-card__list-marker { text-align: center; font-weight: 700; }
  .share-card__list-body { flex: 1 1 auto; min-width: 0; }

  .share-card__item .public-reader__callout {
    display: flex; align-items: start; gap: 10px; padding: 12px 14px; border-radius: 8px; background: var(--callout-bg);
  }
  .share-card__item .public-reader__todo { display: flex; align-items: baseline; gap: 9px; }
  .share-card__item .public-reader__todo > [role="img"] { flex: none; color: var(--ink-2); }
  .share-card__item .public-reader__todo.is-checked > span:last-child { --strong-ink: var(--ink-3); color: var(--ink-3); text-decoration: line-through; }
  .share-card__item .public-reader__image { display: inline-block; max-width: 100%; height: auto; border-radius: 6px; object-fit: contain; vertical-align: middle; }
  .share-canvas[data-mode="xhs-cards"] .share-card__item .public-reader__image { max-height: 380px; width: auto; max-width: 100%; }
  .share-card__item .public-reader__table { width: 100%; margin: 2px 0; white-space: normal; }
  .share-card__item .public-reader__table table { width: 100%; border-collapse: collapse; font-size: 13.5px; line-height: 1.55; table-layout: fixed; font-variant-numeric: tabular-nums; }
  .share-card__item .public-reader__table :is(th, td) { padding: 7px 9px; border: 1px solid var(--hairline-strong); text-align: left; vertical-align: top; white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; }
  .share-card__item .public-reader__table th { background: var(--fill); font-weight: 600; }
  .share-card__item .public-reader__table[data-compact="true"] table { font-size: 10.5px; line-height: 1.4; }
  .share-card__item .public-reader__table[data-compact="true"] :is(th, td) { padding: 5px 4px; }
  .share-card__item :is(.public-reader__table, .share-row-card) code {
    color: var(--ink);
    background: var(--fill);
    margin-inline: 0.08em;
    padding: 0.06em 0.3em;
    border-radius: 3px;
    font-size: 0.88em;
  }

  .share-row-card {
    border: 1px solid var(--hairline-strong);
    border-radius: 9px;
    background: var(--paper);
    overflow: hidden;
  }
  .share-row-card__head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
    padding: 9px 12px;
    background: var(--fill);
    border-bottom: 1px solid var(--hairline);
  }
  .share-row-card__title {
    min-width: 0;
    font-size: 14px;
    font-weight: 650;
    line-height: 1.4;
    color: var(--ink);
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  .share-row-card__index {
    flex: none;
    font-size: 11px;
    line-height: 1.2;
    color: var(--ink-3);
    font-variant-numeric: tabular-nums;
  }
  .share-row-card__grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 9px 12px;
    margin: 0;
    padding: 10px 12px;
  }
  .share-canvas[data-mode="desktop-long"] .share-row-card__grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px 14px;
  }
  .share-row-card__field {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .share-row-card__field--wide {
    grid-column: 1 / -1;
    padding-top: 7px;
    border-top: 1px solid var(--hairline);
  }
  .share-row-card__label {
    margin: 0;
    font-size: 11px;
    line-height: 1.35;
    color: var(--ink-3);
    overflow-wrap: break-word;
  }
  .share-row-card__value {
    margin: 0;
    font-size: 13.5px;
    line-height: 1.48;
    color: var(--ink);
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  .share-card__item .public-reader__equation { padding: 4px 0; text-align: center; overflow: hidden; }
  .share-card__item .public-reader__equation .katex-display { margin: 0; }
  .share-card__item .public-reader__file { display: inline-flex; align-items: center; gap: 6px; color: var(--ink-2); }
  .share-card__item .public-reader__file-chip { display: inline-flex; align-items: center; gap: 6px; padding: 2px 8px; margin: 2px 4px 2px 0; border-radius: 7px; border: 1px solid var(--hairline); color: var(--ink); text-decoration: none; font-size: 0.88em; }
  .share-card__item .public-reader__file-size { color: var(--ink-3); font-size: 0.85em; }
  .share-card__item .public-reader__page-link { display: inline-flex; align-items: center; gap: 6px; font-weight: 500; }
  .share-card__item .public-reader__embed { padding: 8px 12px; border-radius: 8px; background: var(--fill); font-size: 13.5px; }
  .share-card__item .public-reader__embed p { margin: 4px 0 0; color: var(--ink-2); }
  .share-card__item .account-muted { color: var(--ink-3); }

  .share-card__item :is(.mermaid, .plantuml) {
    --pele-bg: var(--fill);
    --pele-fg: var(--ink);
    --pele-muted: var(--ink-3);
    --pele-line: var(--ink-2);
    --pele-surface: var(--paper);
    --pele-surface-alt: var(--fill);
    --pele-border: var(--hairline-strong);
    --pele-accent: var(--blue);
    --pele-error: #eb5757;
    --pele-font: var(--font-sans);
    --pele-font-mono: var(--font-mono);
    padding: 6px 0;
  }
  .share-card__item :is(.mermaid__host, .plantuml__host) svg { display: block; max-width: 100%; height: auto; margin: 0 auto; }
  .share-canvas[data-mode="xhs-cards"] .share-card__item :is(.mermaid__host, .plantuml__host) svg { max-height: 360px; }

  .hljs-comment, .hljs-quote { color: var(--syntax-comment); }
  .hljs-punctuation, .hljs-tag, .hljs-meta { color: var(--syntax-punctuation); }
  .hljs-keyword, .hljs-selector-tag, .hljs-doctag, .hljs-meta .hljs-keyword { color: var(--syntax-keyword); }
  .hljs-string, .hljs-char, .hljs-built_in, .hljs-selector-attr, .hljs-selector-pseudo, .hljs-addition, .hljs-meta .hljs-string { color: var(--syntax-string); }
  .hljs-number, .hljs-literal, .hljs-symbol, .hljs-bullet, .hljs-attr, .hljs-attribute, .hljs-property, .hljs-name, .hljs-selector-id { color: var(--syntax-number); }
  .hljs-title, .hljs-section, .hljs-type, .hljs-selector-class { color: var(--syntax-title); }
  .hljs-variable, .hljs-template-variable, .hljs-regexp { color: var(--syntax-variable); }
  .hljs-operator { color: var(--syntax-operator); }
  .hljs-deletion { color: var(--text-red); }
  .hljs-emphasis { font-style: italic; }
  .hljs-strong { font-weight: 600; }

  .share-card__footer {
    display: flex;
    flex: none;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-top: 20px;
    padding-top: 14px;
    border-top: 1px solid var(--hairline);
    color: var(--ink-3);
    font-size: 12px;
    line-height: 1.3;
  }
  .share-canvas[data-mode="xhs-cards"] .share-card__footer { margin-top: auto; }
  .share-card__brand { display: inline-flex; align-items: center; gap: 7px; min-width: 0; }
  .share-card__brand svg { flex: none; color: var(--ink-2); }
  .share-card__brand-name { font-weight: 600; color: var(--ink-2); }
  .share-card__date { color: var(--ink-3); font-variant-numeric: tabular-nums; }
  .share-card__page-num { margin-left: auto; font-variant-numeric: tabular-nums; font-weight: 550; color: var(--ink-3); }
`;

async function readStoredFileDataUrl(files: PlatformClient["files"], file: StoredFile, preferredPath: string): Promise<string | null> {
  const candidates = [preferredPath, file.path, file.preview].filter((p, idx, arr): p is string => Boolean(p) && arr.indexOf(p) === idx);
  for (const path of candidates) {
    try {
      const blob = await files.read(path, { spaceId: file.space });
      const dataUrl = await blobToDataUrl(blob);
      if (dataUrl) return dataUrl;
    } catch {
      // Try fallback preview/original path
    }
  }
  return null;
}

function waitWithTimeout(promise: Promise<void>, timeoutMs = 4000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** Preloads page cover, icon, inline image attachments as self-contained data URLs
 *  and warms syntax highlighting / KaTeX engines needed for accurate rendering. */
export async function prepareShareAssets(
  page: NotePage,
  files: PlatformClient["files"],
): Promise<{ assets: Map<string, string>; missing: number }> {
  const refs = new Map<string, { file: StoredFile; path: string }>();
  const hold = (file: StoredFile | undefined, path?: string) => {
    if (!file) return;
    const target = path || file.path;
    if (target && !refs.has(target)) refs.set(target, { file, path: target });
  };

  if (page.cover_image) hold(page.cover_image, page.cover_image.path);
  if (page.icon_image) hold(page.icon_image, page.icon_image.preview ?? page.icon_image.path);

  let needsHighlighter = false;
  let needsMath = false;

  for (const block of Object.values(page.block_tree?.by_id ?? {})) {
    if (block.kind === "code" && !isDiagramLanguage(block.language)) {
      needsHighlighter = true;
    }
    if (block.kind === "equation") {
      needsMath = true;
    }
    for (const run of block.content ?? []) {
      if (run.mention?.kind === "image") {
        hold(run.mention.file, run.mention.file.path);
      } else if (run.mention?.kind === "equation") {
        needsMath = true;
      }
    }
  }

  const warmup: Promise<void>[] = [];
  if (needsHighlighter && !highlighterReady()) {
    warmup.push(waitWithTimeout(new Promise<void>((resolve) => { whenHighlighterReady(resolve); })));
  }
  if (needsMath && !mathReady()) {
    warmup.push(waitWithTimeout(new Promise<void>((resolve) => { whenMathReady(resolve); })));
  }
  if (typeof document !== "undefined" && document.fonts?.ready) {
    warmup.push(waitWithTimeout(document.fonts.ready.then(() => undefined).catch(() => undefined), 2500));
  }

  const assets = new Map<string, string>();
  let missing = 0;

  await Promise.all([
    ...warmup,
    ...[...refs.values()].map(async ({ file, path }) => {
      const dataUrl = await readStoredFileDataUrl(files, file, path);
      if (dataUrl) assets.set(path, dataUrl);
      else missing += 1;
    }),
  ]);

  return { assets, missing };
}

const fontDataUrlCache = new Map<string, Promise<string | null>>();

function fetchFontAsDataUrl(url: string): Promise<string | null> {
  const cached = fontDataUrlCache.get(url);
  if (cached) return cached;
  const task = fetch(url, { credentials: "same-origin" })
    .then((res) => (res.ok ? res.blob() : null))
    .then((blob) => (blob ? blobToDataUrl(blob) : null))
    .catch(() => null);
  fontDataUrlCache.set(url, task);
  return task;
}

async function inlineCssFontUrls(cssText: string, baseHref: string): Promise<string> {
  const matches = [...cssText.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)];
  if (matches.length === 0) return cssText;

  let out = "";
  let lastIndex = 0;
  for (const match of matches) {
    const full = match[0];
    const rawUrl = match[2];
    const start = match.index ?? 0;
    out += cssText.slice(lastIndex, start);
    lastIndex = start + full.length;
    if (rawUrl.startsWith("data:")) {
      out += full;
      continue;
    }
    let resolved = rawUrl;
    try {
      resolved = new URL(rawUrl, baseHref).href;
    } catch {
      // Keep original
    }
    const dataUrl = await fetchFontAsDataUrl(resolved);
    out += dataUrl ? `url("${dataUrl}")` : full;
  }
  out += cssText.slice(lastIndex);
  return out;
}

function parseUnicodeRanges(rangeStr: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const part of rangeStr.split(",")) {
    const token = part.trim().replace(/^u\+/i, "");
    if (!token) continue;
    if (token.includes("?")) {
      const start = parseInt(token.replace(/\?/g, "0"), 16);
      const end = parseInt(token.replace(/\?/g, "f"), 16);
      if (!Number.isNaN(start) && !Number.isNaN(end)) ranges.push([start, end]);
    } else if (token.includes("-")) {
      const [a, b] = token.split("-");
      const start = parseInt(a, 16);
      const end = parseInt(b, 16);
      if (!Number.isNaN(start) && !Number.isNaN(end)) ranges.push([start, end]);
    } else {
      const code = parseInt(token, 16);
      if (!Number.isNaN(code)) ranges.push([code, code]);
    }
  }
  return ranges;
}

function codePointsIntersectRanges(codePoints: Set<number>, ranges: Array<[number, number]>): boolean {
  if (ranges.length === 0) return true;
  for (const cp of codePoints) {
    for (const [start, end] of ranges) {
      if (cp >= start && cp <= end) return true;
    }
  }
  return false;
}

async function collectEmbeddedCss(root: HTMLElement): Promise<string> {
  if (typeof document === "undefined") return "";
  const chunks: string[] = [];
  const hasKatex = Boolean(root.querySelector(".katex"));
  const notoScLoaded = typeof document.fonts !== "undefined"
    && [...document.fonts].some((face) => /noto sans sc/i.test(face.family) && face.status === "loaded");
  const hasMono = root.matches(".share-card--mono")
    || Boolean(root.querySelector(".share-card--mono, code, pre, .share-card__code-lang, .mermaid, .plantuml"));
  const notoMonoLoaded = hasMono && typeof document.fonts !== "undefined"
    && [...document.fonts].some((face) => /noto sans mono/i.test(face.family) && face.status === "loaded");

  if (!hasKatex && !notoScLoaded && !notoMonoLoaded) return "";

  const codePoints = new Set<number>();
  if (notoScLoaded || notoMonoLoaded) {
    for (const ch of root.textContent ?? "") {
      const cp = ch.codePointAt(0);
      if (cp !== undefined) codePoints.add(cp);
    }
  }

  for (const sheet of [...document.styleSheets]) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue;
    }
    const baseHref = sheet.href ?? window.location.href;
    for (const rule of [...rules]) {
      const text = rule.cssText;
      if (hasKatex && (text.includes(".katex") || (rule.type === CSSRule.FONT_FACE_RULE && /KaTeX_/i.test(text)))) {
        chunks.push(await inlineCssFontUrls(text, baseHref));
        continue;
      }
      const isNotoScRule = notoScLoaded && rule.type === CSSRule.FONT_FACE_RULE && /Noto Sans SC/i.test(text);
      const isNotoMonoRule = notoMonoLoaded && rule.type === CSSRule.FONT_FACE_RULE && /Noto Sans Mono/i.test(text);
      if (isNotoScRule || isNotoMonoRule) {
        const rangeMatch = /unicode-range:\s*([^;]+)/i.exec(text);
        const ranges = rangeMatch ? parseUnicodeRanges(rangeMatch[1]) : [];
        if (codePointsIntersectRanges(codePoints, ranges)) {
          chunks.push(await inlineCssFontUrls(text, baseHref));
        }
      }
    }
  }

  return chunks.join("\n");
}

async function waitImagesReady(root: HTMLElement): Promise<void> {
  const imgs = [...root.querySelectorAll("img")];
  await Promise.all(imgs.map(async (img) => {
    if (!img.complete) {
      await waitWithTimeout(new Promise<void>((resolve) => {
        img.addEventListener("load", () => resolve(), { once: true });
        img.addEventListener("error", () => resolve(), { once: true });
      }), 3000);
    }
    if (typeof img.decode === "function") {
      await img.decode().catch(() => undefined);
    }
  }));
}

/** Rasterizes a `.share-canvas` DOM element into a crisp PNG Blob using
 *  standard cross-browser SVG <foreignObject> -> <canvas>. */
export async function captureElementToPng(
  element: HTMLElement,
  options: { width: number; height: number; scale: number; backgroundColor: string },
): Promise<Blob> {
  await waitImagesReady(element);

  const scaleFactor = element.offsetWidth > 0 ? element.getBoundingClientRect().width / element.offsetWidth : 1;
  const normalizedScale = scaleFactor > 0 ? scaleFactor : 1;

  const liveSvgs = [...element.querySelectorAll("svg")];
  const liveImgs = [...element.querySelectorAll("img")];
  const clone = element.cloneNode(true) as HTMLElement;
  const cloneSvgs = [...clone.querySelectorAll("svg")];
  const cloneImgs = [...clone.querySelectorAll("img")];

  for (let i = 0; i < cloneSvgs.length; i += 1) {
    const liveSvg = liveSvgs[i];
    const cloneSvg = cloneSvgs[i];
    if (!liveSvg || !cloneSvg) continue;
    const rect = liveSvg.getBoundingClientRect();
    const w = Math.round((rect.width / normalizedScale) * 100) / 100;
    const h = Math.round((rect.height / normalizedScale) * 100) / 100;
    if (w > 0 && h > 0) {
      cloneSvg.setAttribute("width", String(w));
      cloneSvg.setAttribute("height", String(h));
    }
  }

  // Prevent broken/non-data images from tainting the canvas during rasterization.
  for (let i = 0; i < cloneImgs.length; i += 1) {
    const liveImg = liveImgs[i];
    const cloneImg = cloneImgs[i];
    if (!liveImg || !cloneImg) continue;
    if (!liveImg.complete || liveImg.naturalWidth === 0 || !cloneImg.getAttribute("src")?.startsWith("data:")) {
      cloneImg.style.display = "none";
      cloneImg.removeAttribute("src");
    }
  }

  clone.style.width = `${options.width}px`;
  clone.style.height = `${options.height}px`;
  clone.style.minHeight = `${options.height}px`;
  clone.style.margin = "0";
  clone.style.transform = "none";

  const wrapper = document.createElement("div");
  wrapper.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");
  wrapper.appendChild(clone);
  const xhtml = new XMLSerializer().serializeToString(wrapper);

  const embeddedCss = await collectEmbeddedCss(element);
  const fullCss = `${SHARE_CARD_EXPORT_CSS}\n${embeddedCss}`.replace(/]]>/g, "]]]]><![CDATA[>");
  const svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg" width="${options.width}" height="${options.height}" viewBox="0 0 ${options.width} ${options.height}"><style><![CDATA[${fullCss}]]></style><foreignObject x="0" y="0" width="100%" height="100%">${xhtml}</foreignObject></svg>`;

  const image = await new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("生成分享图失败，请重试"));
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`;
  });

  const canvas = document.createElement("canvas");
  canvas.width = Math.round(options.width * options.scale);
  canvas.height = Math.round(options.height * options.scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("浏览器不支持绘制分享图");

  ctx.fillStyle = options.backgroundColor;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.scale(options.scale, options.scale);
  ctx.drawImage(image, 0, 0, options.width, options.height);

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("无法导出 PNG 图片"));
    }, "image/png");
  });
}

export async function buildPngZip(items: ReadonlyArray<{ name: string; blob: Blob }>): Promise<Blob> {
  const chunks: Uint8Array[] = [];
  const zip = new ZipStream({
    write: (chunk) => chunks.push(new Uint8Array(chunk)),
  });
  for (const item of items) {
    const bytes = new Uint8Array(await item.blob.arrayBuffer());
    await zip.add(item.name, bytes);
  }
  zip.finish();
  return new Blob(chunks.map((chunk) => new Uint8Array(chunk)), { type: "application/zip" });
}
