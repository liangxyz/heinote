/** Maximum raw text length inspected for one-click JSON formatting to avoid
 *  stalling live selection updates on very large pastes. */
export const MAX_JSON_FORMAT_LENGTH = 512_000;

/** Cheap O(1) structural pre-check before calling `JSON.parse`: only non-empty
 *  JSON object (`{...}`) or array (`[...]`) candidates within the length cap
 *  pass. Plain words, numbers, booleans, `null`, and bare quoted strings are
 *  rejected immediately without parsing. */
function looksLikeJsonContainer(trimmed: string): boolean {
  if (!trimmed || trimmed.length > MAX_JSON_FORMAT_LENGTH) return false;
  const first = trimmed.charCodeAt(0);
  const last = trimmed.charCodeAt(trimmed.length - 1);
  return (first === 0x7b && last === 0x7d) || (first === 0x5b && last === 0x5d);
}

/** Parses `text` as a JSON object or array and returns a 2-space indented JSON
 *  string, or `null` when `text` is not a valid JSON object/array.
 *
 *  `JSON.parse` + `JSON.stringify` naturally decodes `\uXXXX` Unicode escapes
 *  (such as escaped Chinese text) into readable characters while preserving
 *  valid escapes, HTML strings, and URL `%XX` query parameters intact. */
export function tryFormatJson(text: string): string | null {
  if (!text || text.length > MAX_JSON_FORMAT_LENGTH) return null;
  const trimmed = text.trim();
  if (!looksLikeJsonContainer(trimmed)) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== "object") return null;
    return JSON.stringify(parsed, null, 2);
  } catch {
    return null;
  }
}

/** True when `text` can be formatted as a JSON object or array. */
export function isFormattableJson(text: string): boolean {
  return tryFormatJson(text) !== null;
}
