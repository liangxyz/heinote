import { LoaderCircle, RefreshCw, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Modal } from "../../components/Modal";
import { api, errorMessage } from "./api";
import "./changelog.css";

export type ChangelogCategory = "feature" | "improvement" | "fix";

export interface ChangelogItem {
  category: ChangelogCategory;
  text: string;
}

export interface ChangelogRelease {
  version: string;
  date: string;
  items: ChangelogItem[];
}

export interface ChangelogPayload {
  currentVersion: string;
  fromVersion: string | null;
  toVersion: string;
  totalReleases: number;
  displayedReleases: number;
  rangeStart: string | null;
  rangeEnd: string | null;
  releases: ChangelogRelease[];
}

const CATEGORY_ORDER: readonly { key: ChangelogCategory; label: string }[] = [
  { key: "feature", label: "新功能" },
  { key: "improvement", label: "改进" },
  { key: "fix", label: "修复" },
];

const CATEGORY_LABELS: Record<ChangelogCategory, string> = {
  feature: "新功能",
  improvement: "改进",
  fix: "修复",
};

function cleanVer(raw: string | undefined | null): string {
  return String(raw ?? "").trim().replace(/^v/i, "");
}

export function buildChangelogRequestQuery(options: {
  mode: "update" | "history";
  currentVersion?: string;
  targetVersion?: string;
}): string {
  const normCurrent = cleanVer(options.currentVersion);
  const normTarget = cleanVer(options.targetVersion);
  const params = new URLSearchParams();
  if (options.mode === "update") {
    if (normCurrent) {
      params.set("from", normCurrent);
    }
    if (normTarget) {
      params.set("to", normTarget);
    }
    params.set("limit", normCurrent ? "40" : "1");
  } else {
    params.set("limit", "40");
  }
  return params.toString();
}

export function formatChangelogMeta(options: {
  mode: "update" | "history";
  currentVersion?: string;
  targetVersion?: string;
  data: ChangelogPayload | null;
}): { title: string; subtitle: string; summaryText: string } {
  const normCurrent = cleanVer(options.currentVersion);
  const normTarget = cleanVer(options.targetVersion);
  const resolvedTarget = normTarget || cleanVer(options.data?.toVersion) || cleanVer(options.data?.currentVersion);
  const resolvedCurrent = normCurrent || cleanVer(options.data?.currentVersion);
  const isSameVersionBuild = options.mode === "update" && Boolean(normCurrent && resolvedTarget && normCurrent === resolvedTarget);

  const title = options.mode === "update"
    ? (isSameVersionBuild ? "发现新版本" : resolvedTarget ? `更新到 v${resolvedTarget}` : "发现新版本")
    : "更新日志";
  const subtitle = options.mode === "update"
    ? (isSameVersionBuild
      ? `当前版本 v${normCurrent} 有新的构建`
      : normCurrent && resolvedTarget && normCurrent !== resolvedTarget
        ? `自 v${normCurrent} 以来的更新内容`
        : "新版本更新内容")
    : (resolvedCurrent ? `当前版本 v${resolvedCurrent}` : "");

  let summaryText = "";
  if (options.data && options.data.displayedReleases > 0) {
    const range = options.data.rangeStart && options.data.rangeEnd
      ? (options.data.rangeStart === options.data.rangeEnd
        ? `v${options.data.rangeEnd}`
        : `v${options.data.rangeStart} – v${options.data.rangeEnd}`)
      : "";
    if (options.mode === "update" && !normCurrent) {
      summaryText = range ? `最新版本 ${range}` : "";
    } else if (options.data.totalReleases > options.data.displayedReleases) {
      summaryText = `${options.data.totalReleases} 个版本 · 显示最新 ${options.data.displayedReleases} 个${range ? `，${range}` : ""}`;
    } else {
      summaryText = `${options.data.displayedReleases} 个版本${range ? ` · ${range}` : ""}`;
    }
  }

  return { title, subtitle, summaryText };
}

export type ChangelogUpdateKind = "reload" | "desktop-hot-staged" | "desktop-hot" | "desktop-installer";

export function ChangelogModal({
  open,
  mode,
  currentVersion,
  targetVersion,
  updateKind = "reload",
  updating = false,
  actionError = "",
  onClose,
  onLater,
  onConfirmUpdate,
}: {
  open: boolean;
  mode: "update" | "history";
  currentVersion?: string;
  targetVersion?: string;
  updateKind?: ChangelogUpdateKind;
  updating?: boolean;
  actionError?: string;
  onClose(): void;
  onLater?(): void;
  onConfirmUpdate?(): void;
}) {
  const [data, setData] = useState<ChangelogPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [view, setView] = useState<"category" | "version">(mode === "update" ? "category" : "version");
  const [reloadTick, setReloadTick] = useState(0);

  const normCurrent = cleanVer(currentVersion);
  const normTarget = cleanVer(targetVersion);

  useEffect(() => {
    if (open) {
      setView(mode === "update" ? "category" : "version");
    }
  }, [open, mode]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    const query = buildChangelogRequestQuery({
      mode,
      currentVersion: normCurrent,
      targetVersion: normTarget,
    });
    void api<ChangelogPayload>(`/api/changelog${query ? `?${query}` : ""}`, { signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) setData(res);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(errorMessage(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [open, mode, normCurrent, normTarget, reloadTick]);

  const groupedByCategory = useMemo(() => {
    const releases = data?.releases ?? [];
    const buckets: Record<ChangelogCategory, Array<{ text: string; version: string }>> = {
      feature: [],
      improvement: [],
      fix: [],
    };
    for (const release of releases) {
      for (const item of release.items) {
        if (buckets[item.category]) {
          buckets[item.category].push({ text: item.text, version: release.version });
        }
      }
    }
    return CATEGORY_ORDER
      .map((entry) => ({ ...entry, items: buckets[entry.key] }))
      .filter((entry) => entry.items.length > 0);
  }, [data]);

  const { title, subtitle, summaryText } = useMemo(
    () => formatChangelogMeta({ mode, currentVersion: normCurrent, targetVersion: normTarget, data }),
    [mode, normCurrent, normTarget, data],
  );

  const confirmLabel = updateKind === "desktop-hot-staged"
    ? "立即重启更新"
    : updateKind === "desktop-hot"
      ? "立即更新"
      : updateKind === "desktop-installer"
        ? "安装新版客户端"
        : "刷新以更新";
  const updatingLabel = updateKind === "desktop-hot-staged"
    ? "正在切换版本…"
    : updateKind === "desktop-hot"
      ? "正在下载更新…"
      : updateKind === "desktop-installer"
        ? "正在下载并安装…"
        : "刷新中…";
  const emptyUpdateText = updateKind === "desktop-hot-staged"
    ? "新版本已提前下载并校验完成，点击下方按钮立即重启生效（暂不更新也会在下次启动时自动生效）。"
    : updateKind === "desktop-hot"
      ? "点击下方按钮将自动下载并校验新版本，然后重启本地服务生效。"
      : updateKind === "desktop-installer"
        ? "此版本包含桌面启动器升级，点击下方按钮将在应用内自动下载校验安装包并静默覆装重启。"
        : "新版本已准备就绪，刷新页面即可切换到最新版本。";

  return (
    <Modal open={open} label={title} className="changelog-modal" onClose={updating ? () => {} : onClose}>
      <header className="changelog-modal__head">
        <div className="changelog-modal__title-wrap">
          <h2>{title}</h2>
          {subtitle ? <span className="changelog-modal__subtitle">{subtitle}</span> : null}
        </div>
        <button
          type="button"
          className="icon-btn changelog-modal__close"
          aria-label="关闭更新日志"
          disabled={updating}
          onClick={onClose}
        >
          <X size={17} aria-hidden="true" />
        </button>
      </header>

      <div className="changelog-modal__body">
        {loading ? (
          <div className="changelog-modal__status" role="status">
            <LoaderCircle size={16} className="sync-indicator__spin" aria-hidden="true" />
            <span>正在读取更新内容…</span>
          </div>
        ) : error ? (
          <div className="changelog-modal__status changelog-modal__status--error" role="alert">
            <span>{error}</span>
            <button type="button" className="btn" onClick={() => setReloadTick((v) => v + 1)}>重试</button>
          </div>
        ) : !data || data.releases.length === 0 ? (
          <p className="changelog-modal__empty">
            {mode === "update" ? emptyUpdateText : "暂无可显示的更新记录。"}
          </p>
        ) : (
          <>
            <div className="changelog-modal__meta">
              <span className="changelog-modal__summary">{summaryText}</span>
              <div className="seg changelog-modal__seg" role="radiogroup" aria-label="更新日志视图">
                <button
                  type="button"
                  role="radio"
                  aria-checked={view === "category"}
                  className={view === "category" ? "is-on" : ""}
                  onClick={() => setView("category")}
                >
                  按类别
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={view === "version"}
                  className={view === "version" ? "is-on" : ""}
                  onClick={() => setView("version")}
                >
                  按版本
                </button>
              </div>
            </div>

            {view === "category" ? (
              <div className="changelog-groups">
                {groupedByCategory.map((group) => (
                  <section key={group.key} className="changelog-group" aria-label={group.label}>
                    <h3 className="changelog-group__title">
                      <span>{group.label}</span>
                      <span className="changelog-group__count">{group.items.length}</span>
                    </h3>
                    <ul className="changelog-list">
                      {group.items.map((item, idx) => (
                        <li key={`${group.key}-${item.version}-${idx}`} className="changelog-list__item">
                          <span className="changelog-list__text">{item.text}</span>
                          <span className="changelog-list__ver">v{item.version}</span>
                        </li>
                      ))}
                    </ul>
                  </section>
                ))}
              </div>
            ) : (
              <div className="changelog-groups">
                {data.releases.map((release) => (
                  <section key={release.version} className="changelog-group" aria-label={`v${release.version}`}>
                    <h3 className="changelog-group__title">
                      <span className="changelog-group__ver">v{release.version}</span>
                      {release.date ? <span className="changelog-group__date">{release.date}</span> : null}
                    </h3>
                    <ul className="changelog-list">
                      {release.items.map((item, idx) => (
                        <li key={`${release.version}-${idx}`} className="changelog-list__item changelog-list__item--tagged">
                          <span className={`changelog-badge changelog-badge--${item.category}`}>
                            {CATEGORY_LABELS[item.category]}
                          </span>
                          <span className="changelog-list__text">{item.text}</span>
                        </li>
                      ))}
                    </ul>
                  </section>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      {actionError ? (
        <div className="changelog-modal__status changelog-modal__status--error" role="alert" style={{ padding: "8px 20px 0" }}>
          <span>{actionError}</span>
        </div>
      ) : null}

      <footer className="changelog-modal__foot">
        {mode === "update" ? (
          <>
            <button type="button" className="btn" disabled={updating} onClick={onLater ?? onClose}>
              稍后
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={updating}
              onClick={onConfirmUpdate}
            >
              {updating ? (
                <>
                  <RefreshCw size={14} className="sync-indicator__spin" aria-hidden="true" />
                  {updatingLabel}
                </>
              ) : confirmLabel}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn" disabled={updating} onClick={onClose}>
              关闭
            </button>
            {onConfirmUpdate ? (
              <button
                type="button"
                className="btn btn--primary"
                disabled={updating}
                onClick={onConfirmUpdate}
              >
                {updating ? updatingLabel : confirmLabel}
              </button>
            ) : null}
          </>
        )}
      </footer>
    </Modal>
  );
}
