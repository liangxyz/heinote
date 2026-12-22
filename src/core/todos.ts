import { COLOR_NAMES } from "../../schema";
import { inlinePlainText } from "./inline-content";
import { replaceInTitle, titleRuns } from "./title";
import type { ColorName, InlineContent } from "./types";

/** All 9 HeiNote background colors exposed for personal todos (vibrant hues first). */
export const TODO_COLORS: readonly ColorName[] = [
  "blue",
  "green",
  "yellow",
  "orange",
  "red",
  "purple",
  "pink",
  "brown",
  "gray",
] as const;

export const TODO_COLOR_DEFAULT_NAMES: Readonly<Record<ColorName, string>> = {
  blue: "蓝色",
  green: "绿色",
  yellow: "黄色",
  orange: "橙色",
  red: "红色",
  purple: "紫色",
  pink: "粉色",
  brown: "棕色",
  gray: "灰色",
};

export const TODO_COLOR_LABEL_MAX_LENGTH = 24;

const TODO_COLOR_SET = new Set<string>(COLOR_NAMES);

export function isTodoColor(raw: unknown): raw is ColorName {
  return typeof raw === "string" && TODO_COLOR_SET.has(raw);
}

export function normalizeTodoColor(raw: unknown): ColorName | null {
  return isTodoColor(raw) ? raw : null;
}

export function normalizeTodoColorLabels(raw: unknown): Partial<Record<ColorName, string>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Partial<Record<ColorName, string>> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isTodoColor(key) || typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    out[key] = trimmed.slice(0, TODO_COLOR_LABEL_MAX_LENGTH);
  }
  return out;
}

export function todoColorDisplayName(
  color: ColorName,
  labels?: Readonly<Partial<Record<ColorName, string>>>,
): string {
  const custom = labels?.[color]?.trim();
  return custom || TODO_COLOR_DEFAULT_NAMES[color];
}

export interface TodoMarkdownItem {
  title: string;
  titleContent?: InlineContent;
  createdAt: string;
  completedAt: string;
  linkedPages?: ReadonlyArray<{ pageId: string; title: string }>;
  note?: string;
  noteMarkdown?: string;
}

interface CalendarParts {
  year: number;
  month: number;
  day: number;
  hours: number;
  minutes: number;
  weekday: number;
}

const pad2 = (value: number): string => String(value).padStart(2, "0");

function dateToParts(date: Date, tzOffsetMinutes?: number): CalendarParts {
  if (tzOffsetMinutes === undefined) {
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hours: date.getHours(),
      minutes: date.getMinutes(),
      weekday: date.getDay(),
    };
  }
  // Date.prototype.getTimezoneOffset() returns (UTC - local) in minutes, e.g. UTC+8 is -480.
  const shifted = new Date(date.getTime() - tzOffsetMinutes * 60_000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hours: shifted.getUTCHours(),
    minutes: shifted.getUTCMinutes(),
    weekday: shifted.getUTCDay(),
  };
}

function isoParts(iso: string, tzOffsetMinutes?: number): CalendarParts | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return dateToParts(new Date(ms), tzOffsetMinutes);
}

function partsToDateKey(parts: Pick<CalendarParts, "year" | "month" | "day">): string {
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
}

function shiftCalendarDay(dateKey: string, deltaDays: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) return "";
  const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + deltaDays));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

/** Deduplicate and clean an ordered list of linked page IDs. */
export function normalizeLinkedPageIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** Local calendar date key (`YYYY-MM-DD`) for an ISO timestamp. */
export function localDateKey(iso: string, tzOffsetMinutes?: number): string {
  const parts = isoParts(iso, tzOffsetMinutes);
  return parts ? partsToDateKey(parts) : "";
}

/** Local clock time (`HH:mm`) for an ISO timestamp. */
export function localTimeHHMM(iso: string, tzOffsetMinutes?: number): string {
  const parts = isoParts(iso, tzOffsetMinutes);
  return parts ? `${pad2(parts.hours)}:${pad2(parts.minutes)}` : "";
}

/** Format a creation timestamp with exact HH:mm precision. */
export function formatTodoCreated(iso: string, now: Date = new Date(), tzOffsetMinutes?: number): string {
  const parts = isoParts(iso, tzOffsetMinutes);
  if (!parts) return iso;
  const nowParts = dateToParts(now, tzOffsetMinutes);
  const todayKey = partsToDateKey(nowParts);
  const yesterdayKey = shiftCalendarDay(todayKey, -1);
  const key = partsToDateKey(parts);
  const hm = `${pad2(parts.hours)}:${pad2(parts.minutes)}`;
  if (key === todayKey) return `今天 ${hm}`;
  if (key === yesterdayKey) return `昨天 ${hm}`;
  if (parts.year === nowParts.year) return `${pad2(parts.month)}-${pad2(parts.day)} ${hm}`;
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)} ${hm}`;
}

/** Format the created -> completed span with exact HH:mm precision. */
export function formatTodoCompletedSpan(
  createdIso: string,
  completedIso: string,
  now: Date = new Date(),
  tzOffsetMinutes?: number,
): string {
  const startDay = localDateKey(createdIso, tzOffsetMinutes);
  const endDay = localDateKey(completedIso, tzOffsetMinutes);
  const startHm = localTimeHHMM(createdIso, tzOffsetMinutes);
  const endHm = localTimeHHMM(completedIso, tzOffsetMinutes);
  if (!startDay || !endDay) return endHm || completedIso;
  if (startDay === endDay) return `${startHm} → ${endHm}`;
  return `${formatTodoCreated(createdIso, now, tzOffsetMinutes)} → ${endHm}`;
}

/** Format exact duration down to minutes between created and completed timestamps. */
export function formatTodoDuration(createdIso: string, completedIso: string): string {
  const startMs = Date.parse(createdIso);
  const endMs = Date.parse(completedIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return "耗时 <1分钟";
  const totalMins = Math.round((endMs - startMs) / 60_000);
  if (totalMins <= 0) return "耗时 <1分钟";
  const days = Math.floor(totalMins / 1440);
  const hours = Math.floor((totalMins % 1440) / 60);
  const mins = totalMins % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}天`);
  if (hours > 0) parts.push(`${hours}小时`);
  if (mins > 0) parts.push(`${mins}分钟`);
  return `耗时 ${parts.join("")}`;
}

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

/** Short sidebar label for a `YYYY-MM-DD` date key (`今天` / `昨天` / `11月30日`). */
export function formatTodoDayLabel(dateKey: string, now: Date = new Date(), tzOffsetMinutes?: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) return dateKey;
  const nowParts = dateToParts(now, tzOffsetMinutes);
  const todayKey = partsToDateKey(nowParts);
  const yesterdayKey = shiftCalendarDay(todayKey, -1);
  if (dateKey === todayKey) return "今天";
  if (dateKey === yesterdayKey) return "昨天";
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year === nowParts.year) return `${month}月${day}日`;
  return `${year}年${month}月${day}日`;
}

/** Full header label for a `YYYY-MM-DD` date key (`今天 · 12月2日 周三`). */
export function formatTodoDayFull(dateKey: string, now: Date = new Date(), tzOffsetMinutes?: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) return dateKey;
  const nowParts = dateToParts(now, tzOffsetMinutes);
  const todayKey = partsToDateKey(nowParts);
  const yesterdayKey = shiftCalendarDay(todayKey, -1);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const weekday = WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
  const prefix = dateKey === todayKey ? "今天 · " : dateKey === yesterdayKey ? "昨天 · " : year !== nowParts.year ? `${year}年` : "";
  return `${prefix}${month}月${day}日 ${weekday}`;
}

/** Convert a local `YYYY-MM-DD` and `HH:mm` into an exact UTC ISO string. */
export function buildLocalIso(dateKey: string, hhmm: string, tzOffsetMinutes?: number): string {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey.trim());
  const timeMatch = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!dateMatch || !timeMatch) {
    throw new Error("请提供合法的日期（YYYY-MM-DD）与时分（HH:mm）。");
  }
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) {
    throw new Error("日期或时分超出合法范围。");
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw new Error("日期不存在。");
  }
  if (tzOffsetMinutes === undefined) {
    const local = new Date(year, month - 1, day, hour, minute, 0, 0);
    return local.toISOString();
  }
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0) + tzOffsetMinutes * 60_000;
  return new Date(utcMs).toISOString();
}

function formatTodoTitleMarkdown(title: string, titleContent?: InlineContent): string {
  if (!titleContent?.length) return title;
  const hasLink = titleContent.some((run) => Boolean(run.marks?.link));
  if (!hasLink) return title;
  return titleContent.map((run) => {
    const href = run.marks?.link;
    if (!href) return run.text;
    const label = run.text.trim();
    if (!label || label === href) return `<${href}>`;
    return `[${run.text.replace(/([[\]])/g, "\\$1")}](${href})`;
  }).join("");
}

/** Format one day's completed todos as a shareable Markdown daily log. */
export function formatTodosDayMarkdown(
  dateKey: string,
  items: readonly TodoMarkdownItem[],
  now: Date = new Date(),
  tzOffsetMinutes?: number,
): string {
  const heading = `## ${formatTodoDayFull(dateKey, now, tzOffsetMinutes)} 已完成 (${items.length})`;
  const lines: string[] = [heading, ""];
  for (const item of items) {
    const span = formatTodoCompletedSpan(item.createdAt, item.completedAt, now, tzOffsetMinutes);
    const refs = (item.linkedPages ?? [])
      .map((ref) => `@${ref.title || "Untitled"}`)
      .join(" ");
    const renderedTitle = formatTodoTitleMarkdown(item.title, item.titleContent);
    lines.push(`- [x] ${renderedTitle}${refs ? ` ${refs}` : ""}（${span}）`);
    const noteBody = (item.noteMarkdown?.trim() || item.note?.trim() || "");
    if (noteBody) {
      for (const noteLine of noteBody.split(/\r?\n/)) {
        lines.push(`  > ${noteLine}`);
      }
    }
  }
  return lines.join("\n");
}

export interface InlineMentionTrigger {
  start: number;
  end: number;
  query: string;
}

/** Detect an active `@query` mention token right before the input caret. */
export function extractInlineMentionTrigger(text: string, caret: number): InlineMentionTrigger | null {
  const pos = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, pos);
  const atIndex = before.lastIndexOf("@");
  if (atIndex < 0) return null;
  if (atIndex > 0 && /[A-Za-z0-9._+-]/.test(before[atIndex - 1])) return null;
  const query = before.slice(atIndex + 1);
  if (query.length > 60 || /\s/.test(query)) return null;
  return { start: atIndex, end: pos, query };
}

/** Remove the `@query` token after choosing a page, collapsing boundary whitespace cleanly. */
export function stripInlineMentionToken(
  text: string,
  start: number,
  end: number,
): { value: string; caret: number } {
  const before = text.slice(0, start);
  const after = text.slice(end);
  if (!before) {
    const trimmedAfter = after.replace(/^\s+/, "");
    return { value: trimmedAfter, caret: 0 };
  }
  if (before.endsWith(" ") && after.startsWith(" ")) {
    const nextAfter = after.replace(/^ +/, "");
    return { value: `${before}${nextAfter}`, caret: before.length };
  }
  return { value: `${before}${after}`, caret: before.length };
}

/** Remove the `@query` token from rich `InlineContent`, preserving link marks and boundary spacing. */
export function stripInlineMentionFromContent(
  content: InlineContent,
  start: number,
  end: number,
): { content: InlineContent; caret: number } {
  const plain = inlinePlainText(content);
  const clampedStart = Math.max(0, Math.min(start, plain.length));
  const clampedEnd = Math.max(clampedStart, Math.min(end, plain.length));
  const before = plain.slice(0, clampedStart);
  const after = plain.slice(clampedEnd);
  let removeEnd = clampedEnd;
  if (!before) {
    const leadingSpaces = after.match(/^\s+/)?.[0].length ?? 0;
    removeEnd += leadingSpaces;
    return { content: titleRuns(replaceInTitle(content, 0, removeEnd, "")), caret: 0 };
  }
  if (before.endsWith(" ") && after.startsWith(" ")) {
    const extraSpaces = after.match(/^ +/)?.[0].length ?? 0;
    removeEnd += extraSpaces;
  }
  return { content: titleRuns(replaceInTitle(content, clampedStart, removeEnd, "")), caret: clampedStart };
}
