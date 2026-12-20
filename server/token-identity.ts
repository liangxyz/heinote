import { randomUUID } from "node:crypto";
import type { Row } from "./store.ts";
import { fail } from "./store.ts";
import { webhookConfigFromRow } from "./webhooks.ts";

/** Agent 令牌的身份：一个 displayName 加一个头像引用。
 *  头像只存形态引用，不存路径：`preset:<id>` 用内置品牌标，
 *  `upload:<sha>.webp` 指附件区 `avatar-token:<tokenId>` 里的文件，
 *  `initial` 走按名生成。 */

const PRESET_IDS = new Set(["claude", "codex", "gpt", "gemini", "cursor", "deepseek"]);
const UPLOAD_RE = /^upload:[0-9a-f]{64}\.(?:webp|png|jpg)$/;

export type TokenAvatar =
  | { kind: "preset"; preset: string }
  | { kind: "upload"; path: string }
  | { kind: "initial" };

export function parseTokenAvatar(raw: unknown): TokenAvatar {
  if (raw == null || raw === "" || raw === "initial") return { kind: "initial" };
  if (typeof raw !== "string") fail(400, "头像引用无效。", "bad_request");
  const [kind, value] = raw.split(":", 2);
  if (kind === "preset" && PRESET_IDS.has(value)) return { kind: "preset", preset: value };
  if (kind === "upload" && UPLOAD_RE.test(raw)) return { kind: "upload", path: value };
  fail(400, "头像引用无效。", "bad_request");
}

export function tokenAvatarRef(input: { avatar?: string; avatarPreset?: string }): string {
  if (input.avatar !== undefined) {
    parseTokenAvatar(input.avatar);
    return input.avatar;
  }
  if (input.avatarPreset !== undefined) {
    if (!PRESET_IDS.has(input.avatarPreset)) fail(400, "预设头像不存在。", "bad_request");
    return `preset:${input.avatarPreset}`;
  }
  return "initial";
}

export function tokenAvatarUrl(tokenId: string, avatar: string): string | null {
  const parsed = parseTokenAvatar(avatar);
  if (parsed.kind === "upload") return `/api/tokens/${encodeURIComponent(tokenId)}/avatar/${encodeURIComponent(parsed.path)}`;
  return null; // preset 与 initial 由客户端渲染，URL 为空
}

export const AVATAR_PRESETS = [...PRESET_IDS];

/** 从 Agent 自报名推断品牌预设。授权页与批准 mint 共用同一映射：
 *  认不出的名字退回首字母头像。 */
const NAME_PRESETS: Array<[RegExp, string]> = [
  [/deepseek/i, "deepseek"], [/claude|anthropic/i, "claude"],
  [/codex|openai|chatgpt|gpt/i, "gpt"], [/gemini|google/i, "gemini"], [/cursor/i, "cursor"],
];
export function presetForName(name: string): string | undefined {
  return NAME_PRESETS.find(([re]) => re.test(name))?.[1];
}

/** 解析令牌空间白名单：null/undefined 表示不限空间（全空间兼容）；非空数组仅放行列表内空间（"personal" 或空间 ID）。 */
export function parseAllowedScopes(raw: unknown): string[] | null {
  if (raw == null) return null;
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(parsed)) return null;
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (typeof item !== "string") continue;
    const val = item.trim();
    if (!val || seen.has(val)) continue;
    seen.add(val);
    deduped.push(val);
  }
  return deduped;
}

export function normalizeAllowedScopesInput(raw: unknown): string[] | null {
  if (raw == null) return null;
  if (!Array.isArray(raw)) fail(400, "空间白名单格式无效。", "bad_request");
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") fail(400, "空间白名单包含无效条目。", "bad_request");
    const val = item.trim();
    if (!val || val.length > 128) fail(400, "空间白名单包含无效空间 ID。", "bad_request");
    if (!seen.has(val)) {
      seen.add(val);
      deduped.push(val);
    }
  }
  if (deduped.length > 100) fail(400, "空间白名单条目过多。", "bad_request");
  return deduped;
}

/** 令牌行的对外形状。avatar 只给 `preset`/`upload` 引用，不给密钥。 */
export function tokenDto(row: Row) {
  return {
    id: String(row.id),
    name: String(row.name),
    displayName: row.display_name == null ? String(row.name) : String(row.display_name),
    avatar: row.avatar == null ? "initial" : String(row.avatar),
    access: String(row.access),
    createdAt: String(row.created_at),
    lastUsedAt: row.last_used_at == null ? null : String(row.last_used_at),
    embed: Number(row.embed) === 1,
    adminRead: Number(row.admin_read ?? 0) === 1,
    allowedScopes: parseAllowedScopes(row.allowed_scopes),
    deviceId: row.device_id == null ? null : String(row.device_id),
    deviceName: row.device_name == null ? null : String(row.device_name),
    webhook: webhookConfigFromRow(row),
  };
}

export const tokenAvatarScope = (tokenId: string) => `avatar-token:${tokenId}`;

/** 写操作事件。与内容写入同事务记录；撤销令牌时随令牌删除。 */
export interface TokenEvent {
  action: string;
  pageId: string;
  pageTitle: string;
  versionId?: string;
}

export function recordTokenEvent(
  db: { prepare(sql: string): { run(...args: unknown[]): unknown } },
  tokenId: string | undefined,
  event: TokenEvent,
): void {
  if (!tokenId || tokenId.startsWith("ra_")) return;
  db.prepare("INSERT INTO token_events(id,token_id,action,page_id,page_title,version_id,created_at) VALUES(?,?,?,?,?,?,?)")
    .run(randomUUID(), tokenId, event.action, event.pageId, event.pageTitle.slice(0, 500), event.versionId ?? null, new Date().toISOString());
}

export function eventDto(row: Row) {
  return {
    id: String(row.id),
    action: String(row.action),
    pageId: String(row.page_id),
    pageTitle: String(row.page_title),
    versionId: row.version_id == null ? null : String(row.version_id),
    createdAt: String(row.created_at),
  };
}
