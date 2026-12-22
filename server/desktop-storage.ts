import { fail } from "./store.ts";

export type DesktopStorageState = "idle" | "migrating" | "error";

export interface DesktopStorageStatus {
  managed: boolean;
  supported: boolean;
  currentDir: string;
  defaultDir: string;
  isCustom: boolean;
  dataBytes: number;
  freeBytes: number;
  state: DesktopStorageState;
  phase?: string;
  targetDir?: string;
  copiedBytes?: number;
  totalBytes?: number;
  copiedFiles?: number;
  totalFiles?: number;
  error?: string;
  warning?: string;
  lastMigratedFrom?: string;
}

export interface DesktopStorageInspectResult {
  valid: boolean;
  resolvedDir: string;
  suggestedDir?: string;
  nonEmpty?: boolean;
  reason?: string;
  freeBytes: number;
  sourceBytes: number;
  requiredBytes: number;
}

export interface DesktopStoragePickResult {
  cancelled: boolean;
  path?: string;
  suggestedDir?: string;
  nonEmpty?: boolean;
  error?: string;
}

export interface DesktopStorageBridge {
  readonly enabled: boolean;
  getStatus(): Promise<DesktopStorageStatus>;
  inspect(targetDir: string): Promise<DesktopStorageInspectResult>;
  pickFolder(): Promise<DesktopStoragePickResult>;
  openCurrentDir(): Promise<void>;
  migrate(targetDir: string): Promise<{ status: DesktopStorageStatus; httpStatus: number }>;
}

function normalizeControlBase(raw: string | undefined): string {
  const trimmed = String(raw ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:") return "";
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost" && parsed.hostname !== "[::1]") {
      return "";
    }
    return parsed.origin;
  } catch {
    return "";
  }
}

export function createDesktopStorageBridge(options: {
  controlUrl?: string;
  secret?: string;
  dataDir: string;
}): DesktopStorageBridge {
  const base = normalizeControlBase(options.controlUrl);
  const secret = String(options.secret ?? "").trim();
  const enabled = Boolean(base && secret.length >= 16);
  const fallbackDir = options.dataDir;

  const requestControl = async (
    path: string,
    method: "GET" | "POST",
    timeoutMs: number,
    body?: unknown,
  ): Promise<globalThis.Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {
        "X-Desktop-Secret": secret,
        Accept: "application/json",
      };
      let encoded: string | undefined;
      if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        encoded = JSON.stringify(body);
      }
      return await fetch(`${base}${path}`, {
        method,
        headers,
        ...(encoded !== undefined ? { body: encoded } : {}),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  if (!enabled) {
    return {
      enabled: false,
      getStatus: async () => ({
        managed: false,
        supported: false,
        currentDir: "",
        defaultDir: "",
        isCustom: false,
        dataBytes: 0,
        freeBytes: -1,
        state: "idle",
      }),
      inspect: async () => fail(409, "当前运行环境不是受桌面启动器托管的实例。", "desktop_storage_unavailable"),
      pickFolder: async () => fail(409, "当前运行环境不是受桌面启动器托管的实例。", "desktop_storage_unavailable"),
      openCurrentDir: async () => fail(409, "当前运行环境不是受桌面启动器托管的实例。", "desktop_storage_unavailable"),
      migrate: async () => fail(409, "当前运行环境不是受桌面启动器托管的实例。", "desktop_storage_unavailable"),
    };
  }

  const upgradeRequired = (): never =>
    fail(501, "当前桌面端启动器版本较旧，请安装新版桌面安装包以支持应用内更改存储位置。", "desktop_launcher_upgrade_required");

  const rethrowOrUnreachable = (error: unknown): never => {
    if (error && typeof error === "object" && "status" in error) throw error;
    fail(503, "无法连接桌面启动器控制服务，请稍后重试。", "desktop_control_unreachable");
  };

  return {
    enabled: true,
    async getStatus(): Promise<DesktopStorageStatus> {
      try {
        const res = await requestControl("/desktop/storage/status", "GET", 4000);
        if (res.status === 404) {
          return {
            managed: true,
            supported: false,
            currentDir: fallbackDir,
            defaultDir: fallbackDir,
            isCustom: false,
            dataBytes: 0,
            freeBytes: -1,
            state: "idle",
          };
        }
        if (!res.ok) {
          return {
            managed: true,
            supported: true,
            currentDir: fallbackDir,
            defaultDir: fallbackDir,
            isCustom: false,
            dataBytes: 0,
            freeBytes: -1,
            state: "error",
            error: `无法读取桌面存储状态（HTTP ${res.status}）`,
          };
        }
        const payload = (await res.json()) as DesktopStorageStatus;
        return {
          ...payload,
          managed: true,
          supported: payload.supported ?? true,
        };
      } catch {
        return {
          managed: true,
          supported: true,
          currentDir: fallbackDir,
          defaultDir: fallbackDir,
          isCustom: false,
          dataBytes: 0,
          freeBytes: -1,
          state: "error",
          error: "无法连接桌面启动器控制服务",
        };
      }
    },

    async inspect(targetDir: string): Promise<DesktopStorageInspectResult> {
      try {
        const res = await requestControl("/desktop/storage/inspect", "POST", 6000, { targetDir });
        if (res.status === 404) upgradeRequired();
        if (!res.ok) fail(502, `桌面启动器返回 HTTP ${res.status}。`, "desktop_control_error");
        return (await res.json()) as DesktopStorageInspectResult;
      } catch (error) {
        return rethrowOrUnreachable(error);
      }
    },

    async pickFolder(): Promise<DesktopStoragePickResult> {
      try {
        const res = await requestControl("/desktop/storage/pick", "POST", 310_000);
        if (res.status === 404) upgradeRequired();
        if (!res.ok) fail(502, `桌面启动器返回 HTTP ${res.status}。`, "desktop_control_error");
        return (await res.json()) as DesktopStoragePickResult;
      } catch (error) {
        return rethrowOrUnreachable(error);
      }
    },

    async openCurrentDir(): Promise<void> {
      try {
        const res = await requestControl("/desktop/storage/open", "POST", 4000);
        if (res.status === 404) upgradeRequired();
        if (!res.ok) {
          const payload = (await res.json().catch(() => null)) as { error?: string } | null;
          fail(502, payload?.error || `打开数据目录失败（HTTP ${res.status}）。`, "desktop_control_error");
        }
      } catch (error) {
        rethrowOrUnreachable(error);
      }
    },

    async migrate(targetDir: string): Promise<{ status: DesktopStorageStatus; httpStatus: number }> {
      try {
        const res = await requestControl("/desktop/storage/migrate", "POST", 10_000, { targetDir });
        if (res.status === 404) upgradeRequired();
        if (res.status === 400) {
          const payload = (await res.json().catch(() => null)) as { error?: string } | null;
          fail(400, payload?.error || "目标目录不符合迁移要求。", "invalid_storage_target");
        }
        if (res.status === 409) {
          const payload = (await res.json().catch(() => null)) as { error?: string; status?: DesktopStorageStatus } | DesktopStorageStatus | null;
          const msg = (payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string" && payload.error)
            ? payload.error
            : "桌面端正在迁移数据或执行更新，请稍后再试。";
          fail(409, msg, "conflict");
        }
        if (!res.ok) {
          fail(502, `桌面启动器返回 HTTP ${res.status}。`, "desktop_control_error");
        }
        const status = (await res.json()) as DesktopStorageStatus;
        return { status, httpStatus: res.status };
      } catch (error) {
        return rethrowOrUnreachable(error);
      }
    },
  };
}
