import { Activity, RefreshCw, ShieldAlert } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useUi } from "../../app/ui-context";
import { api, errorMessage } from "../account/api";
import { AUDIT_ACTION_LABEL, useBusy } from "./shared";
import { formatDateTime, type AdminAuditLog, type AdminSiteSettings } from "./types";

const AUDIT_FILTERS = [
  { prefix: "", label: "全部" },
  { prefix: "user.", label: "用户" },
  { prefix: "team.", label: "知识库" },
  { prefix: "quota.", label: "限额" },
  { prefix: "site.", label: "站点" },
  { prefix: "backup.", label: "备份" },
] as const;

export function GovernancePanel() {
  const { toast } = useUi();
  const [settings, setSettings] = useState<AdminSiteSettings | null>(null);
  const [logs, setLogs] = useState<AdminAuditLog[]>([]);
  const [actionFilter, setActionFilter] = useState("");
  const [error, setError] = useState("");
  const { busy, run } = useBusy();

  const load = useCallback(async (prefix = actionFilter) => {
    setError("");
    try {
      const qs = prefix ? `?limit=100&action=${encodeURIComponent(prefix)}` : "?limit=100";
      const [nextSettings, nextLogs] = await Promise.all([
        api<AdminSiteSettings>("/api/admin/settings"),
        api<AdminAuditLog[]>(`/api/admin/audit-logs${qs}`),
      ]);
      setSettings(nextSettings);
      setLogs(nextLogs);
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }, [actionFilter]);

  useEffect(() => { void load(actionFilter); }, [actionFilter, load]);

  const toggleRegistration = () => {
    if (!settings) return;
    const nextOpen = !settings.registrationOpen;
    void run(async () => {
      const updated = await api<AdminSiteSettings>("/api/admin/settings", {
        method: "PATCH",
        body: JSON.stringify({ registrationOpen: nextOpen }),
      });
      setSettings(updated);
      toast(nextOpen ? "已开启公开注册。" : "已关闭公开注册。");
      await load(actionFilter);
    }).catch((reason) => toast(errorMessage(reason), "error"));
  };

  const toggleWebhookPrivateNet = () => {
    if (!settings) return;
    const nextAllow = !settings.webhookAllowPrivateNet;
    void run(async () => {
      const updated = await api<AdminSiteSettings>("/api/admin/settings", {
        method: "PATCH",
        body: JSON.stringify({ webhookAllowPrivateNet: nextAllow }),
      });
      setSettings(updated);
      toast(nextAllow ? "已允许本机与内网 Webhook。" : "已恢复禁止本机与内网 Webhook。");
      await load(actionFilter);
    }).catch((reason) => toast(errorMessage(reason), "error"));
  };

  if (error && !settings) {
    return <div className="ac-empty"><p>{error}</p><button type="button" className="btn" onClick={() => void load()}>重试</button></div>;
  }
  if (!settings) {
    return <div className="ac-empty"><p>载入中…</p></div>;
  }

  const { runtime } = settings;

  return (
    <div className="ac-overview">
      <div className="ac-grid-2 ac-grid-2--wide">
        {/* 1. Site access & registration */}
        <section className="ac-panel">
          <div className="ac-panel__hd">
            <h3><ShieldAlert size={15} /> 站点访问控制</h3>
            <span className={`ac-pill ${settings.registrationOpen ? "ac-pill--ok" : "ac-pill--neutral"}`}>
              {settings.registrationOpen ? "公开注册已开启" : "仅管理员建号"}
            </span>
          </div>
          <dl className="ac-fields ac-fields--compact">
            <div className="ac-field">
              <dt>允许公开注册</dt>
              <dd>
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.registrationOpen}
                  aria-label="允许公开注册"
                  className={`ac-switch ${settings.registrationOpen ? "is-on" : ""}`}
                  disabled={busy}
                  onClick={toggleRegistration}
                >
                  <span className="ac-switch__thumb" />
                </button>
                <span className="ac-switch__label">{settings.registrationOpen ? "已开启" : "已关闭"}</span>
                <span className="ac-muted">关闭后外部访客无法自助注册，管理员仍可在「用户」页手动创建账号。</span>
              </dd>
            </div>
            <div className="ac-field">
              <dt>允许本机与内网 Webhook</dt>
              <dd>
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.webhookAllowPrivateNet}
                  aria-label="允许本机与内网 Webhook"
                  className={`ac-switch ${settings.webhookAllowPrivateNet ? "is-on" : ""}`}
                  disabled={busy}
                  onClick={toggleWebhookPrivateNet}
                >
                  <span className="ac-switch__thumb" />
                </button>
                <span className="ac-switch__label">{settings.webhookAllowPrivateNet ? "已允许" : "已拦截"}</span>
                <span className="ac-muted">适用于本机或局域网部署时接收 HTTP/HTTPS 回调（如 localhost / 127.0.0.1 / 内网地址）；云元数据与保留地址仍强制拦截。</span>
              </dd>
            </div>
          </dl>
        </section>

        {/* 2. Runtime status */}
        <section className="ac-panel">
          <div className="ac-panel__hd">
            <h3><Activity size={15} /> 实时运行状态</h3>
            <button type="button" className="btn btn--outline ac-btn-xs" disabled={busy} onClick={() => void load(actionFilter)}>
              <RefreshCw size={13} /> 刷新
            </button>
          </div>
          <div className="ac-kpi-row ac-gov-kpis">
            <div className="ac-kpi"><span className="ac-kpi__label">实时在线用户</span><strong className="ac-num">{runtime.onlineUsers}</strong></div>
            <div className="ac-kpi"><span className="ac-kpi__label">协作连接数</span><strong className="ac-num">{runtime.wsConnections}</strong></div>
            <div className="ac-kpi"><span className="ac-kpi__label">待清理队列</span><strong className="ac-num">{runtime.purgeQueueCount}</strong></div>
            <div className="ac-kpi"><span className="ac-kpi__label">单附件上限</span><strong className="ac-num">{Math.round(runtime.maxAttachmentBytes / (1024 * 1024))} MB</strong></div>
            <div className="ac-kpi"><span className="ac-kpi__label">数据库版本</span><strong className="ac-num">v{runtime.schemaVersion}</strong></div>
            <div className="ac-kpi"><span className="ac-kpi__label">服务启动于</span><strong className="ac-num ac-kpi__time">{formatDateTime(runtime.startedAt)}</strong></div>
          </div>
        </section>
      </div>

      {/* 3. Admin audit log */}
      <section className="ac-panel">
        <div className="ac-panel__hd">
          <h3>管理员审计日志</h3>
          <div className="ac-chips" role="group" aria-label="按类型筛选审计日志">
            {AUDIT_FILTERS.map((f) => (
              <button
                key={f.prefix || "all"}
                type="button"
                className={actionFilter === f.prefix ? "ac-chip is-on" : "ac-chip"}
                onClick={() => setActionFilter(f.prefix)}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>
        {logs.length ? (
          <div className="ac-table-wrap">
            <table className="ac-table">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>管理员</th>
                  <th>动作</th>
                  <th>目标</th>
                  <th>变更说明</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((entry) => (
                  <tr key={entry.id}>
                    <td className="ac-muted ac-num">{formatDateTime(entry.createdAt)}</td>
                    <td>@{entry.actorHandle}</td>
                    <td><span className="ac-pill ac-pill--neutral">{AUDIT_ACTION_LABEL[entry.action] ?? entry.action}</span></td>
                    <td>{entry.targetLabel || entry.targetId}</td>
                    <td className="ac-muted">{entry.detail || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="ac-muted">暂无审计记录。执行角色变更、停用账号、重置密码、限额或注册开关修改后将自动记入。</p>
        )}
      </section>
    </div>
  );
}
