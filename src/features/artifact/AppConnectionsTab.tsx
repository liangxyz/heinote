import { useCallback, useEffect, useState } from "react";
import { Globe, Play, Plus, RefreshCw, Trash2 } from "lucide-react";
import { api } from "../account/api";
import type { NotePage } from "../../core/types";

interface ConnectionItem {
  id: string;
  name: string;
  baseUrl: string;
  methods: string[];
  headerKeys: string[];
  allowPublic: boolean;
  cacheSeconds: number;
  timeoutMs: number;
  updatedAt: string;
}

interface SyncJobItem {
  id: string;
  name: string;
  connectionName: string;
  path: string;
  method: "GET" | "POST";
  databaseId: string;
  intervalMinutes: number;
  enabled: boolean;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  lastSummary: string | null;
  nextRunAt: string | null;
}

interface Props {
  appPageId: string;
  editable: boolean;
  pages: Record<string, NotePage>;
}

const ALL_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

export function AppConnectionsTab({ appPageId, editable, pages }: Props) {
  const [connections, setConnections] = useState<ConnectionItem[]>([]);
  const [jobs, setJobs] = useState<SyncJobItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [methods, setMethods] = useState<string[]>(["GET"]);
  const [headersText, setHeadersText] = useState("");
  const [allowPublic, setAllowPublic] = useState(false);
  const [cacheSeconds, setCacheSeconds] = useState("0");

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [cRes, jRes] = await Promise.all([
        api<{ connections: ConnectionItem[] }>(`/api/v1/pages/${encodeURIComponent(appPageId)}/connections`),
        api<{ jobs: SyncJobItem[] }>(`/api/v1/pages/${encodeURIComponent(appPageId)}/sync-jobs`),
      ]);
      setConnections(cRes.connections ?? []);
      setJobs(jRes.jobs ?? []);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "加载连接配置失败。");
    } finally {
      setLoading(false);
    }
  }, [appPageId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const toggleMethod = (m: string) => {
    setMethods((prev) => (prev.includes(m) ? (prev.length > 1 ? prev.filter((x) => x !== m) : prev) : [...prev, m]));
  };

  const saveConnection = async () => {
    const trimmedName = name.trim();
    const trimmedUrl = baseUrl.trim();
    if (!trimmedName || !trimmedUrl) return;
    setError(null);
    const headers: Record<string, string> = {};
    for (const rawLine of headersText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const idx = line.indexOf(":");
      if (idx <= 0) {
        setError(`Header 格式应为「名称: 值」：${line}`);
        return;
      }
      headers[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
    setBusyId("save-conn");
    try {
      await api(`/api/v1/pages/${encodeURIComponent(appPageId)}/connections/${encodeURIComponent(trimmedName)}`, {
        method: "PUT",
        body: JSON.stringify({
          baseUrl: trimmedUrl,
          methods,
          ...(Object.keys(headers).length ? { headers } : {}),
          allowPublic,
          cacheSeconds: Math.max(0, Math.min(86400, Number(cacheSeconds) || 0)),
        }),
      });
      setName("");
      setBaseUrl("");
      setMethods(["GET"]);
      setHeadersText("");
      setAllowPublic(false);
      setCacheSeconds("0");
      setAdding(false);
      await reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "保存连接失败。");
    } finally {
      setBusyId(null);
    }
  };

  const deleteConnection = async (connName: string) => {
    setBusyId(`del-conn:${connName}`);
    setError(null);
    try {
      await api(`/api/v1/pages/${encodeURIComponent(appPageId)}/connections/${encodeURIComponent(connName)}`, { method: "DELETE" });
      await reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "删除连接失败。");
    } finally {
      setBusyId(null);
    }
  };

  const runJob = async (jobId: string) => {
    setBusyId(`run-job:${jobId}`);
    setError(null);
    try {
      await api(`/api/v1/pages/${encodeURIComponent(appPageId)}/sync-jobs/${encodeURIComponent(jobId)}/run`, { method: "POST" });
      await reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "执行同步失败。");
    } finally {
      setBusyId(null);
    }
  };

  const toggleJob = async (job: SyncJobItem) => {
    setBusyId(`toggle-job:${job.id}`);
    setError(null);
    try {
      await api(`/api/v1/pages/${encodeURIComponent(appPageId)}/sync-jobs/${encodeURIComponent(job.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !job.enabled }),
      });
      await reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "更新定时任务失败。");
    } finally {
      setBusyId(null);
    }
  };

  const deleteJob = async (jobId: string) => {
    setBusyId(`del-job:${jobId}`);
    setError(null);
    try {
      await api(`/api/v1/pages/${encodeURIComponent(appPageId)}/sync-jobs/${encodeURIComponent(jobId)}`, { method: "DELETE" });
      await reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "删除定时任务失败。");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="app-sheet__connections">
      {error && <p className="app-conn__error">{error}</p>}
      <section className="app-inspect__sec">
        <div className="app-conn__head">
          <p className="app-inspect__lbl">外部连接（window.notes.fetch）</p>
          <span className="app-sheet__spacer" />
          <button type="button" className="app-editor__btn" onClick={() => void reload()} disabled={loading} aria-label="刷新连接列表">
            <RefreshCw size={12} aria-hidden="true" />刷新
          </button>
          {editable && (
            <button type="button" className="app-editor__btn" onClick={() => setAdding((open) => !open)}>
              <Plus size={12} aria-hidden="true" />添加连接
            </button>
          )}
        </div>

        {adding && editable && (
          <div className="app-conn__form">
            <div className="app-conn__row">
              <input
                type="text"
                className="app-conn__input"
                placeholder="连接名（如 codehub、weather）"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
              <input
                type="url"
                className="app-conn__input app-conn__input--wide"
                placeholder="基址 URL（如 https://api.example.com/v1/）"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
              />
            </div>
            <div className="app-conn__row">
              <span className="app-inspect__sub">方法：</span>
              {ALL_METHODS.map((m) => (
                <label key={m} className="app-editor__check">
                  <input type="checkbox" checked={methods.includes(m)} onChange={() => toggleMethod(m)} />
                  {m}
                </label>
              ))}
              <label className="app-editor__check">
                <input type="checkbox" checked={allowPublic} onChange={(e) => setAllowPublic(e.target.checked)} />
                允许公开分享调用
              </label>
              <label className="app-editor__check">
                缓存(秒)
                <input
                  type="number"
                  min={0}
                  max={86400}
                  className="app-conn__num"
                  value={cacheSeconds}
                  onChange={(e) => setCacheSeconds(e.target.value)}
                />
              </label>
            </div>
            <textarea
              className="app-conn__headers"
              rows={2}
              placeholder="可选服务端注入 Header（每行一项，如 Authorization: Bearer xxx，保存后永不回显给前端）"
              value={headersText}
              onChange={(e) => setHeadersText(e.target.value)}
            />
            <div className="app-conn__row">
              <button
                type="button"
                className="app-editor__btn app-editor__btn--primary"
                disabled={!name.trim() || !baseUrl.trim() || busyId === "save-conn"}
                onClick={() => void saveConnection()}
              >
                保存连接
              </button>
              <button type="button" className="app-editor__btn" onClick={() => setAdding(false)}>取消</button>
            </div>
          </div>
        )}

        {connections.length === 0 ? (
          <p className="app-inspect__hint">未配置外部连接。配置后小应用可通过 window.notes.fetch(&quot;连接名&quot;, &#123; path &#125;) 由服务端安全代发请求。</p>
        ) : (
          connections.map((conn) => (
            <div key={conn.id} className="app-conn__card">
              <Globe size={14} aria-hidden="true" />
              <div className="app-conn__meta">
                <div className="app-conn__title">
                  <strong>{conn.name}</strong>
                  <span className="app-inspect__type">{conn.methods.join(" / ")}</span>
                  {conn.allowPublic && <span className="app-inspect__type">公开可用</span>}
                  {conn.cacheSeconds > 0 && <span className="app-inspect__type">缓存 {conn.cacheSeconds}s</span>}
                  {conn.headerKeys.length > 0 && <span className="app-inspect__type">凭证头 {conn.headerKeys.join(", ")}</span>}
                </div>
                <div className="app-inspect__sub">{conn.baseUrl}</div>
              </div>
              {editable && (
                <button
                  type="button"
                  className="app-editor__btn app-editor__btn--danger"
                  disabled={busyId === `del-conn:${conn.name}`}
                  onClick={() => void deleteConnection(conn.name)}
                >
                  <Trash2 size={12} aria-hidden="true" />删除
                </button>
              )}
            </div>
          ))
        )}
      </section>

      <section className="app-inspect__sec">
        <p className="app-inspect__lbl">定时采集任务（服务端自动拉取写库）</p>
        {jobs.length === 0 ? (
          <p className="app-inspect__hint">暂无定时任务。可通过 Agent 或 CLI（heinote app-sync-set）配置定时拉取外部 JSON 并增量写入绑定数据库。</p>
        ) : (
          jobs.map((job) => (
            <div key={job.id} className="app-conn__card">
              <div className="app-conn__meta">
                <div className="app-conn__title">
                  <strong>{job.name}</strong>
                  <span className="app-inspect__type">每 {job.intervalMinutes} 分钟</span>
                  <span className="app-inspect__type">{job.enabled ? "已启用" : "已暂停"}</span>
                  {job.lastStatus && <span className="app-inspect__type">{job.lastStatus === "ok" ? "上次成功" : "上次失败"}</span>}
                </div>
                <div className="app-inspect__sub">
                  {job.connectionName}/{job.path} → {pages[job.databaseId]?.title || job.databaseId}
                  {job.lastSummary ? ` · ${job.lastSummary}` : ""}
                  {job.lastError ? ` · 错误：${job.lastError}` : ""}
                </div>
              </div>
              {editable && (
                <div className="app-conn__actions">
                  <button
                    type="button"
                    className="app-editor__btn"
                    disabled={busyId === `run-job:${job.id}`}
                    onClick={() => void runJob(job.id)}
                  >
                    <Play size={12} aria-hidden="true" />立即同步
                  </button>
                  <button
                    type="button"
                    className="app-editor__btn"
                    disabled={busyId === `toggle-job:${job.id}`}
                    onClick={() => void toggleJob(job)}
                  >
                    {job.enabled ? "暂停" : "启用"}
                  </button>
                  <button
                    type="button"
                    className="app-editor__btn app-editor__btn--danger"
                    disabled={busyId === `del-job:${job.id}`}
                    onClick={() => void deleteJob(job.id)}
                  >
                    <Trash2 size={12} aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>
          ))
        )}
      </section>
    </div>
  );
}
