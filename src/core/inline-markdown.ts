import { linkifyContent } from "./autolink";
import { decodeHtmlEntities } from "./html-entities";
import {
  applyMarkToRange,
  inlinePlainText,
  MENTION_CHAR,
  normalizeInlineContent,
  normalizeMarkdownLinkHref,
  replaceRange,
  sameInlineContent,
  setRangeMarks,
  sliceInlineContent,
  splitInlineContent,
} from "./inline-content";
import type { InlineContent, InlineMarks } from "./types";

interface Rule {
  pattern: RegExp;
  marks: InlineMarks;
}

/** Markdown's inline marks: one list for what pasting/importing reads. Order
 *  matters. Code wins over everything inside it, and `**` must be tried before
 *  `*` or a bold delimiter would be read as two italics (`***` is both, as an
 *  export writes them). Bold words may hold an italic's single delimiters and
 *  italic words a bold's double ones, so either nests in the other. A `*` or
 *  `_` against a word opens nothing, so snake_case stays words. */
const RULES: readonly Rule[] = [
  { pattern: /`([^`\n]+)`/, marks: { code: true } },
  { pattern: /\*\*\*([^*\n]+)\*\*\*/, marks: { bold: true, italic: true } },
  { pattern: /\*\*((?:[^*\n]|\*(?!\*))+)\*\*/, marks: { bold: true } },
  { pattern: /__((?:[^_\n]|_(?!_))+)__/, marks: { bold: true } },
  { pattern: /~~([^~\n]+)~~/, marks: { strike: true } },
  { pattern: /(?<![*\w])\*((?:[^*\n]|\*\*)+)\*/, marks: { italic: true } },
  { pattern: /(?<![_\w])_((?:[^_\n]|__)+)_/, marks: { italic: true } },
];

interface LiveRule extends Rule {
  /** Family of single-character delimiters for auto-pair trailing-closer cleanup. */
  singleDelimiter?: RegExp;
  /** Guard against false positives (e.g. Chinese middot separators `A · B · C`). */
  accept?(match: RegExpExecArray): boolean;
}

const CODE_DELIM = "[`·｀]";
const STAR_DELIM = "[*＊]";
const UNDER_DELIM = "[_＿]";
const TILDE_DELIM = "[~～]";

/** Live typing rules: accept ASCII and Chinese/fullwidth IME delimiters
 *  (`·`/`｀` for code, `＊` for bold/italic, `＿` for bold/italic, `～` for
 *  strikethrough), including mixed pairs from switching IME mid-word.
 *  Pasting/importing stays strictly on `RULES` so prose middots never become code. */
const CLOSED: readonly LiveRule[] = [
  {
    pattern: new RegExp(`${CODE_DELIM}([^\`·｀\\n]+)${CODE_DELIM}$`),
    marks: { code: true },
    singleDelimiter: /^[`·｀]$/,
    accept: (match) => {
      // When the Chinese middot `·` is used as either delimiter, require non-space
      // edges so spacing separators like `2026 · 标签 · 作者` do not collapse.
      const raw = match[0];
      const inner = match[1];
      if ((raw.startsWith("·") || raw.endsWith("·")) && (/^\s/.test(inner) || /\s$/.test(inner))) {
        return false;
      }
      return true;
    },
  },
  {
    pattern: new RegExp(`${STAR_DELIM}{3}([^*＊\\n]+)${STAR_DELIM}{3}$`),
    marks: { bold: true, italic: true },
  },
  {
    pattern: new RegExp(`${STAR_DELIM}{2}((?:[^*＊\\n]|${STAR_DELIM}(?!${STAR_DELIM}))+)${STAR_DELIM}{2}$`),
    marks: { bold: true },
  },
  {
    pattern: new RegExp(`${UNDER_DELIM}{2}((?:[^_＿\\n]|${UNDER_DELIM}(?!${UNDER_DELIM}))+)${UNDER_DELIM}{2}$`),
    marks: { bold: true },
  },
  {
    pattern: new RegExp(`${TILDE_DELIM}{2}([^~～\\n]+)${TILDE_DELIM}{2}$`),
    marks: { strike: true },
  },
  {
    pattern: new RegExp(`(?<![*＊\\w])${STAR_DELIM}((?:[^*＊\\n]|${STAR_DELIM}{2})+)${STAR_DELIM}$`),
    marks: { italic: true },
    singleDelimiter: /^[*＊]$/,
  },
  {
    pattern: new RegExp(`(?<![_＿\\w])${UNDER_DELIM}((?:[^_＿\\n]|${UNDER_DELIM}{2})+)${UNDER_DELIM}$`),
    marks: { italic: true },
    singleDelimiter: /^[_＿]$/,
  },
];

interface Reader {
  /** Global, read from where the line is up to. */
  pattern: RegExp;
  read(match: RegExpExecArray, marks: InlineMarks): InlineContent;
}

/** Currency-safe inline math `$E = mc^2$`: avoids `$$` blocks, `\$` escapes,
 *  leading/trailing spaces inside delimiters, and currency values like `$50`. */
const INLINE_MATH_SOURCE = String.raw`(?<!\\)(?<!\$)\$(?!\$)(?!\s)((?:\\\$|[^$\n\u2063])+?)(?<!\s)(?<!\\)\$(?!\$)(?!\d)`;
const INLINE_MATH_CLOSED = new RegExp(`(?:${INLINE_MATH_SOURCE})$`);
const INLINE_DOUBLE_MATH_SOURCE = String.raw`(?<!\\)\$\$(?!\$)([^\n\u2063]+?)(?<!\\)\$\$`;
const INLINE_PAREN_MATH_SOURCE = String.raw`(?<!\\)\\\(([^\n\u2063]+?)(?<!\\)\\\)`;

function equationReader(patternSource: string): Reader {
  return {
    pattern: new RegExp(patternSource, "g"),
    read: (match, marks) => {
      const expr = match[1].trim();
      if (!expr) return [{ text: match[0], ...(Object.keys(marks).length ? { marks } : {}) }];
      return [{
        text: MENTION_CHAR,
        mention: { kind: "equation", expression: expr },
        ...(Object.keys(marks).length ? { marks } : {}),
      }];
    },
  };
}

/** Markdown link syntax `[label](href)` supporting balanced single-level
 *  parentheses inside the destination (e.g. Wikipedia URLs like `Foo_(bar)`). */
const MD_LINK_SOURCE = String.raw`\[([^\]\n]+)\]\(((?:[^\s()]|\([^\s()]*\))+)\)`;

/** Live typing rule for `[label](href)` (including Chinese/fullwidth brackets
 *  and parentheses): refuses `![alt](...)` image syntax and `[[page]]` openers. */
const LIVE_LINK_CLOSED = /(?<![![【［])[[【［]([^[\]【】［］\n]+)[\]】］][(\uff08]((?:[^\s()\uff08\uff09]|[(](?:[^\s()]*)[)])+)[)\uff09]$/;

/** What a line of Markdown holds: its marks, each read again inside but
 *  code; inline equations (`$$...$$`, `\(...\)`, `$...$`); a [link](…) to the web, email or a page; and the `<br>` a table's cell
 *  writes for a line break. Code, math, and links sit before emphasis so underscores
 *  or asterisks inside them do not turn into italics/bold. */
const READERS: readonly Reader[] = [
  {
    pattern: new RegExp(RULES[0].pattern.source, "g"),
    read: (match, marks) => [{ text: match[1], marks: { ...marks, ...RULES[0].marks } }],
  },
  equationReader(INLINE_DOUBLE_MATH_SOURCE),
  equationReader(INLINE_PAREN_MATH_SOURCE),
  equationReader(INLINE_MATH_SOURCE),
  {
    pattern: new RegExp(MD_LINK_SOURCE, "g"),
    read: (match, marks) => {
      const href = normalizeMarkdownLinkHref(decodeHtmlEntities(match[2]));
      return href ? markdownRuns(match[1], { ...marks, link: href }) : [{ text: decodeHtmlEntities(match[0]), marks }];
    },
  },
  ...RULES.slice(1).map((rule): Reader => ({
    pattern: new RegExp(rule.pattern.source, "g"),
    read: (match, marks) => markdownRuns(match[1], { ...marks, ...rule.marks }),
  })),
  { pattern: /<br\s*\/?>/gi, read: (_match, marks) => [{ text: "\n", marks }] },
];

export interface MarkdownInlineOptions {
  /** Optional resolver for `![alt](href)` image syntax. Return `null` to keep literal text. */
  resolveImage?: (alt: string, href: string, raw: string) => InlineContent | null;
  /** Optional resolver for `[label](href)` link syntax (e.g. inline file mentions). Return `null` to fall back to ordinary links. */
  resolveLink?: (label: string, href: string, raw: string) => InlineContent | null;
}

/** `text` as runs, read left to right: at each step, the reader whose
 *  pattern starts first — the earlier in the list on a tie. Plain words are
 *  decoded as a renderer shows them (`&emsp;` is a space); code's own rule
 *  returns its text without this walk, so `&amp;` inside backticks stays
 *  literal, as Markdown keeps it. */
function markdownRuns(text: string, marks: InlineMarks, options?: MarkdownInlineOptions): InlineContent {
  const imageReader: Reader | null = options?.resolveImage
    ? {
        pattern: /!\[([^\]\n]*)\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g,
        read: (match, currentMarks) => {
          const resolved = options.resolveImage!(decodeHtmlEntities(match[1]), decodeHtmlEntities(match[2]), match[0]);
          if (resolved) {
            return Object.keys(currentMarks).length
              ? resolved.map((run) => ({ ...run, marks: { ...currentMarks, ...run.marks } }))
              : resolved;
          }
          return [{ text: decodeHtmlEntities(match[0]), marks: currentMarks }];
        },
      }
    : null;
  const linkReader: Reader | null = options?.resolveLink
    ? {
        pattern: new RegExp(MD_LINK_SOURCE, "g"),
        read: (match, currentMarks) => {
          const label = decodeHtmlEntities(match[1]);
          const rawHref = decodeHtmlEntities(match[2]);
          const resolved = options.resolveLink!(label, rawHref, match[0]);
          if (resolved) {
            return Object.keys(currentMarks).length
              ? resolved.map((run) => ({ ...run, marks: { ...currentMarks, ...run.marks } }))
              : resolved;
          }
          const href = normalizeMarkdownLinkHref(rawHref);
          return href ? markdownRuns(match[1], { ...currentMarks, link: href }, options) : [{ text: decodeHtmlEntities(match[0]), marks: currentMarks }];
        },
      }
    : null;
  const baseReaders = linkReader
    ? READERS.map((reader) => (reader.pattern.source === MD_LINK_SOURCE ? linkReader : reader))
    : READERS;
  const activeReaders: readonly Reader[] = imageReader
    ? [...baseReaders.slice(0, 4), imageReader, ...baseReaders.slice(4)]
    : baseReaders;
  const runs: InlineContent = [];
  for (let at = 0; ;) {
    let next: { match: RegExpExecArray; reader: Reader } | undefined;
    for (const reader of activeReaders) {
      reader.pattern.lastIndex = at;
      const match = reader.pattern.exec(text);
      if (match && (!next || match.index < next.match.index)) next = { match, reader };
    }
    if (!next) {
      runs.push({ text: decodeHtmlEntities(text.slice(at)), marks });
      return runs;
    }
    runs.push({ text: decodeHtmlEntities(text.slice(at, next.match.index)), marks }, ...next.reader.read(next.match, marks));
    at = next.match.index + next.match[0].length;
  }
}

/** A line of Markdown as words: its marks, its [links](…), its `<br>`s and
 *  the bare web addresses in it linked, as Markdown renderers link them. */
export function markdownInlineToContent(text: string, options?: MarkdownInlineOptions): InlineContent {
  return linkifyContent(normalizeInlineContent(markdownRuns(text, {}, options)));
}

/** Where typing picks up after a collapse. The caret is left at the end of the
 *  new run, and a browser types on into the run the caret stands in, so the
 *  words after `*word*` would come out italic too. Notion ends the mark at the
 *  closing delimiter: what is typed next carries what was in force where the
 *  delimiters were typed. */
export interface TypingResume {
  /** Where the collapse left the caret. */
  at: number;
  /** The block's content as the collapse left it. */
  content: InlineContent;
  /** The marks in force where the delimiters were typed. */
  marks?: InlineMarks;
}

export interface CollapseInlineOptions {
  /** Whether `$expr$` collapses into an inline equation mention. Defaults to true. */
  equation?: boolean;
}

/** Collapses an inline Markdown delimiter pair the moment its closing half is
 *  typed: `**done**` becomes a bold run and the delimiters disappear, exactly
 *  as they do in Notion. Returns null when nothing closed at the caret. */
export function collapseInlineMarkdown(
  content: InlineContent,
  caret: number,
  options: CollapseInlineOptions = {},
): { content: InlineContent; caret: number; resume: TypingResume } | null {
  const plain = inlinePlainText(content);
  const head = plain.slice(0, caret);
  for (const rule of CLOSED) {
    const match = rule.pattern.exec(head);
    if (!match) continue;
    if (rule.accept && !rule.accept(match)) continue;
    const start = caret - match[0].length;
    const spanned = sliceInlineContent(content, start, caret);
    if (spanned.some((run) => run.marks?.code || run.mention)) continue;
    let end = caret;
    // If an IME auto-paired a single delimiter (e.g. `·|·` → `·foo·|·`), eat
    // the lone unpaired closer right after the caret while leaving paired
    // subsequent spans (`·foo·|·bar·`) intact.
    if (rule.singleDelimiter && caret < plain.length && rule.singleDelimiter.test(plain[caret])) {
      const nextSpanned = sliceInlineContent(content, caret, caret + 1);
      if (!nextSpanned.some((run) => run.marks?.code || run.mention)) {
        const lineTail = plain.slice(caret).split("\n", 1)[0];
        let count = 0;
        for (const ch of lineTail) {
          if (rule.singleDelimiter.test(ch)) count += 1;
        }
        if (count % 2 === 1) end = caret + 1;
      }
    }
    const collapsed = replaceRange(content, start, end, match[1], rule.marks);
    const at = start + match[1].length;
    return {
      content: collapsed,
      caret: at,
      resume: { at, content: collapsed, marks: sliceInlineContent(content, start, start + 1)[0]?.marks },
    };
  }
  const linkMatch = LIVE_LINK_CLOSED.exec(head);
  if (linkMatch) {
    const label = linkMatch[1];
    const href = normalizeMarkdownLinkHref(linkMatch[2]);
    if (href) {
      const start = caret - linkMatch[0].length;
      const spanned = sliceInlineContent(content, start, caret);
      if (!spanned.some((run) => run.marks?.code || run.mention)) {
        let end = caret;
        // Eat an orphan auto-paired closing parenthesis right after the caret
        // (e.g. IME/editor paired `(` → `()`), while preserving balanced ones.
        if (caret < plain.length && (plain[caret] === ")" || plain[caret] === "\uff09")) {
          const nextSpanned = sliceInlineContent(content, caret, caret + 1);
          if (!nextSpanned.some((run) => run.marks?.code || run.mention)) {
            const lineTail = plain.slice(caret).split("\n", 1)[0];
            let opens = 0;
            let closes = 0;
            for (const ch of lineTail) {
              if (ch === "(" || ch === "\uff08") opens += 1;
              else if (ch === ")" || ch === "\uff09") closes += 1;
            }
            if (closes > opens) end = caret + 1;
          }
        }
        const inherited = sliceInlineContent(content, start, start + 1)[0]?.marks;
        const labelRuns = applyMarkToRange(
          sliceInlineContent(content, start + 1, start + 1 + label.length),
          0,
          label.length,
          "link",
          href,
        );
        const [before, rest] = splitInlineContent(content, start);
        const [, after] = splitInlineContent(rest, end - start);
        const collapsed = normalizeInlineContent([...before, ...labelRuns, ...after]);
        const at = start + label.length;
        return {
          content: collapsed,
          caret: at,
          resume: { at, content: collapsed, marks: inherited },
        };
      }
    }
  }
  if (options.equation !== false) {
    const mathMatch = !/^\d/.test(plain.slice(caret)) ? INLINE_MATH_CLOSED.exec(head) : null;
    if (mathMatch) {
      const start = caret - mathMatch[0].length;
      const spanned = sliceInlineContent(content, start, caret);
      if (!spanned.some((run) => run.marks?.code || run.mention)) {
        const inherited = sliceInlineContent(content, start, start + 1)[0]?.marks;
        const [before, rest] = splitInlineContent(content, start);
        const [, after] = splitInlineContent(rest, mathMatch[0].length);
        const collapsed = normalizeInlineContent([
          ...before,
          { text: MENTION_CHAR, mention: { kind: "equation", expression: mathMatch[1] }, ...(inherited ? { marks: inherited } : {}) },
          ...after,
        ]);
        const at = start + 1;
        return {
          content: collapsed,
          caret: at,
          resume: { at, content: collapsed, marks: inherited },
        };
      }
    }
  }
  return null;
}

/** What has been typed where a collapse left the caret, carrying the marks
 *  from before the delimiters instead of the run the browser typed it into —
 *  or null once the typing is anywhere else, or the block has changed around
 *  it. An input method's text counts while it is being composed, with the
 *  caret anywhere in it. `changed` says the browser had the marks wrong, so
 *  the block must be drawn again. */
export function resumeTyping(
  resume: TypingResume,
  content: InlineContent,
  caret: number,
): { content: InlineContent; changed: boolean } | null {
  const typed = inlinePlainText(content).length - inlinePlainText(resume.content).length;
  if (typed <= 0 || caret < resume.at || caret > resume.at + typed) return null;
  const [before, rest] = splitInlineContent(content, resume.at);
  const [, after] = splitInlineContent(rest, typed);
  const [wasBefore, wasAfter] = splitInlineContent(resume.content, resume.at);
  if (!sameInlineContent(before, wasBefore) || !sameInlineContent(after, wasAfter)) return null;
  const resumed = setRangeMarks(content, resume.at, resume.at + typed, resume.marks);
  return { content: resumed, changed: !sameInlineContent(resumed, content) };
}

/* What may follow a menu's trigger: words with single spaces between them,
   as Notion takes "/full page database" — but never a leading space, a
   double space, a line break or a mention, which all mean the writer has
   moved on. */
function menuQuery(query: string, longest: number): boolean {
  return query.length <= longest && !/^[\s\u00a0]|[\s\u00a0]{2}|\n|\u2063/.test(query);
}

/** The `/` (or Chinese IME `、` / fullwidth `／`) that opened the slash menu,
 *  and everything typed after it. Only counts at the start of the block or
 *  after whitespace, so URLs, prose ideographic commas (`苹果、香蕉`), and
 *  numbered lists (`1、`) never open the menu. */
export function slashQueryAt(text: string, caret: number): { from: number; query: string } | null {
  const head = text.slice(0, caret);
  const from = Math.max(head.lastIndexOf("/"), head.lastIndexOf("、"), head.lastIndexOf("／"));
  if (from < 0) return null;
  if (from > 0 && !/[\s\u00a0]/.test(head[from - 1])) return null;
  const query = head.slice(from + 1);
  if (!menuQuery(query, 32)) return null;
  return { from, query };
}

export type MentionTrigger = "@" | "[[";

/** Characters that may stand right before `@` / `＠` to open a mention menu:
 *  whitespace, CJK text/punctuation, or opening quotes/parens — never email
 *  local-part characters. */
const BEFORE_AT_ALLOWED = /[\s\u00a0\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef“‘(]/u;

function isOpenMentionBracket(ch: string): boolean {
  return ch === "[" || ch === "【" || ch === "［";
}

function lastDoubleOpenBracket(text: string): number {
  for (let i = text.length - 2; i >= 0; i -= 1) {
    if (isOpenMentionBracket(text[i]) && isOpenMentionBracket(text[i + 1])) return i;
  }
  return -1;
}

/** The `@` (`＠`) or `[[` (`【【`, `［［`, or mixed) that opened the mention
 *  menu, and what has been typed since. An `@` counts at the start of the
 *  block, after whitespace, or straight after CJK text/punctuation so Chinese
 *  prose (`参考@文档`) opens it while email addresses never do; `[[` counts
 *  anywhere. Whichever is nearer the caret wins. */
export function mentionQueryAt(text: string, caret: number): { from: number; query: string; trigger: MentionTrigger } | null {
  const head = text.slice(0, caret);
  const at = Math.max(head.lastIndexOf("@"), head.lastIndexOf("＠"));
  /* `【【` / `［［` (and mixed `[【` / `【[`) count as `[[`: a Chinese keyboard's
     【 is auto-closed to 【】, so two presses leave 【【】 with the caret between
     them — the same trigger a typist means to make. It reports as "[[" so
     everything downstream sees one kind. */
  const brackets = lastDoubleOpenBracket(head);
  if (brackets >= 0 && brackets + 1 > at) {
    const beforeCaret = head.slice(brackets + 2);
    if (/[\]】］]/.test(beforeCaret)) return null;
    let query = beforeCaret;
    const tail = text.slice(caret);
    const close = tail.search(/[\]】］]/);
    if (close > 0) {
      const afterCaret = tail.slice(0, close);
      if (!/[[【［\n]/.test(afterCaret) && menuQuery(beforeCaret + afterCaret, 60)) {
        query = beforeCaret + afterCaret;
      }
    }
    return menuQuery(query, 60) ? { from: brackets, query, trigger: "[[" } : null;
  }
  if (at < 0 || (at > 0 && !BEFORE_AT_ALLOWED.test(head[at - 1]))) return null;
  const query = head.slice(at + 1);
  return menuQuery(query, 40) ? { from: at, query, trigger: "@" } : null;
}
