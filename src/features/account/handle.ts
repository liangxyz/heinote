export const HANDLE_PATTERN = /^[a-z0-9][a-z0-9_.-]{1,39}$/;

/** Normalizes a typed or pasted account handle (trims whitespace, strips leading `@`, lowercases). */
export function normalizeHandleInput(raw: string): string {
  return raw.trim().replace(/^@+/, "").toLowerCase();
}

export function validateHandleInput(raw: string, registering: boolean): { handle: string; error?: string } {
  const normalized = normalizeHandleInput(raw);
  if (!HANDLE_PATTERN.test(normalized)) {
    return {
      handle: normalized,
      error: registering
        ? "账号需为 2–40 位小写字母、数字或 _ . -，且以字母或数字开头"
        : "请输入有效的账号名（2–40 位小写字母、数字或 _ . -，不是显示名称）",
    };
  }
  return { handle: normalized };
}
