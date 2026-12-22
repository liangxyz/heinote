import {
  Frame,
  Group,
  Code2,
  FileText,
  Heading1,
  Heading2,
  Heading3,
  Heading4,
  Heading5,
  List,
  ListOrdered,
  Minus,
  Quote,
  Sigma,
  SquareCheck,
  Table,
  Table2,
  Text as TextIcon,
  MessageSquareQuote,
  Paperclip,
  SquarePlay,
  type LucideIcon,
} from "lucide-react";
import type { ElementType, ReactNode } from "react";
import type { BlockKind, NotePage } from "../../core/types";
import { PageIconMark } from "./PageIcon";

export interface BlockDefinition {
  kind: BlockKind;
  label: string;
  icon: LucideIcon;
  /** Its words can be typed in: drawn as `tag`, `placeholder` inside it
   *  while empty, and Enter at its end starts a `continueAs`. */
  editable: boolean;
  tag?: ElementType;
  continueAs?: BlockKind;
  /** Shown inside an empty block. Notion prints it only for the focused block,
   *  except on a page's single empty paragraph. */
  placeholder?: string;
  shortcuts: string[];
  /** Notion-style digit shortcut (`⌘⌥<digit>` on macOS, `Ctrl+Shift+<digit>` elsewhere). */
  keyDigit?: string;
  canHaveChildren: boolean;
  /** Offered by the slash menu, matched on its label and these keywords as
   *  well, so "check" finds the to-do and "snippet" finds code. */
  slash?: { aliases: string[] };
}

export const BLOCK_DEFINITIONS: readonly BlockDefinition[] = [
  {
    kind: "text", label: "Text",
    icon: TextIcon, tag: "div", editable: true, continueAs: "text", shortcuts: [], keyDigit: "0", canHaveChildren: true,
    placeholder: "Write something, or press ‘/’ for commands",
    slash: { aliases: ["paragraph", "plain", "normal", "p", "文本", "正文", "段落", "普通文本"] },
  },
  {
    kind: "heading1", label: "Heading 1",
    icon: Heading1, tag: "h1", editable: true, continueAs: "text", shortcuts: ["#"], keyDigit: "1", canHaveChildren: true,
    placeholder: "Heading 1",
    slash: { aliases: ["h1", "title", "heading", "大标题", "一级标题", "标题1", "标题"] },
  },
  {
    kind: "heading2", label: "Heading 2",
    icon: Heading2, tag: "h2", editable: true, continueAs: "text", shortcuts: ["##"], keyDigit: "2", canHaveChildren: true,
    placeholder: "Heading 2",
    slash: { aliases: ["h2", "subtitle", "subheading", "中标题", "二级标题", "标题2", "标题"] },
  },
  {
    kind: "heading3", label: "Heading 3",
    icon: Heading3, tag: "h3", editable: true, continueAs: "text", shortcuts: ["###"], keyDigit: "3", canHaveChildren: true,
    placeholder: "Heading 3",
    slash: { aliases: ["h3", "小标题", "三级标题", "标题3", "标题"] },
  },
  {
    kind: "heading4", label: "Heading 4",
    icon: Heading4, tag: "h4", editable: true, continueAs: "text", shortcuts: ["####"], canHaveChildren: true,
    placeholder: "Heading 4",
    slash: { aliases: ["h4", "四级标题", "标题4", "标题"] },
  },
  {
    kind: "heading5", label: "Heading 5",
    icon: Heading5, tag: "h5", editable: true, continueAs: "text", shortcuts: ["#####"], canHaveChildren: true,
    placeholder: "Heading 5",
    slash: { aliases: ["h5", "五级标题", "标题5", "标题"] },
  },
  {
    kind: "todo", label: "To-do list",
    icon: SquareCheck, tag: "div", editable: true, continueAs: "todo",
    shortcuts: ["[]", "[ ]", "- [ ]", "[x]", "[X]", "- [x]", "- [X]"], keyDigit: "4", canHaveChildren: true,
    placeholder: "To-do",
    slash: { aliases: ["checkbox", "task", "todo", "待办", "清单", "任务", "复选框"] },
  },
  {
    kind: "bullet", label: "Bulleted list",
    icon: List, tag: "div", editable: true, continueAs: "bullet", shortcuts: ["-", "*", "+"], keyDigit: "5",
    canHaveChildren: true, placeholder: "List",
    slash: { aliases: ["ul", "unordered", "list", "bullet", "points", "dots", "无序列表", "列表", "项目符号"] },
  },
  {
    kind: "numbered", label: "Numbered list",
    icon: ListOrdered, tag: "div", editable: true, continueAs: "numbered", shortcuts: ["1.", "1)"], keyDigit: "6",
    canHaveChildren: true, placeholder: "List",
    slash: { aliases: ["ol", "ordered", "list", "number", "numbered", "有序列表", "编号列表", "数字列表"] },
  },
  {
    kind: "quote", label: "Quote",
    icon: Quote, tag: "blockquote", editable: true, continueAs: "text", shortcuts: [">", '"', "|"], keyDigit: "7",
    canHaveChildren: true, placeholder: "Empty quote",
    slash: { aliases: ["blockquote", "citation", "quote", "引用", "引用块"] },
  },
  {
    kind: "callout", label: "Callout",
    icon: MessageSquareQuote, tag: "div", editable: true, continueAs: "text", shortcuts: [], canHaveChildren: true,
    placeholder: "Type something…",
    slash: { aliases: ["note", "info", "aside", "高亮", "提示", "标注", "高亮提示"] },
  },
  {
    kind: "code", label: "Code",
    icon: Code2, tag: "pre", editable: true, continueAs: "text", shortcuts: ["```"], keyDigit: "8", canHaveChildren: false,
    placeholder: "Code",
    slash: { aliases: ["codeblock", "snippet", "pre", "fence", "programming", "代码", "代码块", "代码片段"] },
  },
  {
    kind: "equation", label: "Block equation",
    icon: Sigma, editable: false, shortcuts: ["$$"], canHaveChildren: false,
    slash: { aliases: ["math", "latex", "katex", "formula", "tex", "equation", "公式", "数学公式", "块级公式"] },
  },
  {
    kind: "file", label: "File",
    icon: Paperclip, tag: "div", editable: true, continueAs: "text", shortcuts: [],
    canHaveChildren: false, placeholder: "Write a caption…",
  },
  {
    // A link shown as a card, as Notion embeds one: a YouTube video, a post
    // on X (`EmbedBlock`). Made from the link — its paste menu, or Embed on
    // its hover card — never picked or typed; its address is its truth.
    kind: "embed", label: "Embed",
    icon: SquarePlay, editable: false, shortcuts: [],
    canHaveChildren: false,
  },
  {
    // A block in the product's sense: paragraphs grouped into one thought, a
    // page of its own drawn in place — a `page` node. It is drawn around its
    // paragraphs (see PageFrame), never as a line of its own; "/group" makes
    // the paragraph it is typed in one. Group, as the block menu's Group and
    // Ungroup say it.
    kind: "page", label: "Group",
    icon: Group, editable: false, shortcuts: [], canHaveChildren: true,
    slash: { aliases: ["block", "section", "thought", "分组", "块组", "内容块组"] },
  },
  {
    // Notion's simple table: a grid of cells in the page, drawn and edited by
    // `SimpleTable` — not a database ("Table view" is one of those).
    kind: "table", label: "Table",
    icon: Table, editable: false, shortcuts: [],
    canHaveChildren: false,
    slash: { aliases: ["simple table", "grid", "cells", "rows", "columns", "spreadsheet", "表格", "表"] },
  },
  {
    kind: "divider", label: "Divider",
    icon: Minus, editable: false, shortcuts: ["---", "___", "***"],
    canHaveChildren: false,
    slash: { aliases: ["hr", "rule", "line", "separator", "horizontal", "分割线", "分隔线", "横线"] },
  },
  {
    kind: "canvas_card", label: "Canvas card",
    icon: Group, editable: false, shortcuts: [],
    canHaveChildren: true,
  },
  {
    kind: "canvas_group", label: "Canvas group",
    icon: Frame, editable: false, shortcuts: [],
    canHaveChildren: false,
  },
  {
    kind: "canvas_shape", label: "Canvas shape",
    icon: SquareCheck, editable: false, shortcuts: [],
    canHaveChildren: false,
  },
  {
    kind: "canvas_edge", label: "Canvas connector",
    icon: Minus, editable: false, shortcuts: [],
    canHaveChildren: false,
  },
  {
    kind: "canvas_ink", label: "Canvas ink",
    icon: Minus, editable: false, shortcuts: [],
    canHaveChildren: false,
  },
] as const;

const DEFINITIONS_BY_KIND = new Map(BLOCK_DEFINITIONS.map((definition) => [definition.kind, definition]));
const SHORTCUTS = new Map(BLOCK_DEFINITIONS.flatMap((definition) => definition.shortcuts.map((shortcut) => [shortcut, definition.kind] as const)));
const KEY_SHORTCUTS = new Map(
  BLOCK_DEFINITIONS.flatMap((definition) => (definition.keyDigit ? [[definition.keyDigit, definition.kind] as const] : [])),
);

export function blockDefinition(kind: BlockKind): BlockDefinition {
  return DEFINITIONS_BY_KIND.get(kind) ?? BLOCK_DEFINITIONS[0];
}

export const BLOCK_MENU_LABELS: Record<BlockKind, string> = {
  text: "文本",
  heading1: "标题 1",
  heading2: "标题 2",
  heading3: "标题 3",
  heading4: "标题 4",
  heading5: "标题 5",
  todo: "待办清单",
  bullet: "无序列表",
  numbered: "有序列表",
  quote: "引用",
  callout: "高亮提示",
  code: "代码块",
  equation: "块级公式",
  file: "文件",
  embed: "嵌入卡片",
  page: "内容块组",
  table: "表格",
  divider: "分割线",
  canvas_card: "画布卡片",
  canvas_group: "画布分组",
  canvas_shape: "画布形状",
  canvas_edge: "画布连线",
  canvas_ink: "手写墨迹",
  slide: "幻灯片",
};

/** Normalizes Chinese/fullwidth IME punctuation in a block-shortcut trigger so
 *  typing `#`, `1.`, `[]`, `>`, `---`, ```` ``` ````, or `$$` in a Chinese IME
 *  behaves identically to ASCII Markdown. */
export function normalizeBlockShortcut(value: string): string {
  if (/^—{3,}$/.test(value)) return "---";
  if (/^[$¥￥]{2}$/.test(value)) return "$$";
  if (/^[`·｀]{3}$/.test(value)) return "```";
  if (value === "“”" || value === "“" || value === "”" || value === "＂") return '"';
  if (value === "》" || value === "＞") return ">";
  if (value === "｜") return "|";
  if (/^[1１][。、．.]$/.test(value)) return "1.";
  if (/^[1１][）)]$/.test(value)) return "1)";
  return value
    .replaceAll("＃", "#")
    .replaceAll("－", "-")
    .replaceAll("＊", "*")
    .replaceAll("＋", "+")
    .replaceAll("＿", "_")
    .replaceAll("【", "[")
    .replaceAll("】", "]")
    .replaceAll("［", "[")
    .replaceAll("］", "]")
    .replaceAll("\u3000", " ")
    .replaceAll("\u00a0", " ");
}

export function blockShortcut(value: string): { kind: BlockKind; checked?: boolean } | null {
  const normalized = normalizeBlockShortcut(value);
  const kind = SHORTCUTS.get(normalized);
  if (!kind) return null;
  if (kind !== "todo") return { kind };
  return { kind, checked: /x/i.test(normalized) };
}

/** Display hint for a block kind's Notion-style keyboard shortcut (`⌘⌥0`–`8`). */
export function blockKeyHint(kind: BlockKind): string | undefined {
  const digit = blockDefinition(kind).keyDigit;
  return digit ? `⌘⌥${digit}` : undefined;
}

/** Resolves a Notion-style block-format shortcut (`⌘⌥0`–`8` on macOS,
 *  `Ctrl+Shift+0`–`8` elsewhere) to its target BlockKind, or null. */
export function blockKindForKey(event: {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): BlockKind | null {
  const macCombo = event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey;
  const nonMacCombo = event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey;
  if (!macCombo && !nonMacCombo) return null;
  // Option / Shift rewrite event.key (e.g., ¡, ™, ¢, !, @); prefer physical Digit code.
  const fromCode = event.code ? /^Digit([0-9])$/.exec(event.code)?.[1] : undefined;
  const digit = fromCode ?? (event.code ? undefined : /^[0-9]$/.exec(event.key)?.[0]);
  return digit ? KEY_SHORTCUTS.get(digit) ?? null : null;
}

export { Table2 as DatabaseIcon, FileText as PageIcon };

/** How a page is marked wherever it is named — its row, its link, a menu:
 *  the picture or emoji it was given, or its glyph, a database's being its
 *  table. A block is marked as a page is. */
export function pageGlyph(page: Pick<NotePage, "icon" | "icon_image" | "kind"> | undefined, size = 16): ReactNode {
  return <PageIconMark page={page} size={size} />;
}
