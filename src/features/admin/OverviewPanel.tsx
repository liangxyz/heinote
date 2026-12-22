import { AlertTriangle, BarChart3, BookMarked, CheckCircle2, HardDrive, Settings2, Users } from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, errorMessage } from "../account/api";
import { DesktopStorageRow } from "./DesktopStorageControl";
import { Meter, OverBadge, type Tab } from "./shared";
import { formatBytes, type Overview } from "./types";

export function OverviewPanel({ onOpen, onNavigate, onLoaded }: {
  onOpen(kind: "user" | "kb", id: string): void;
  onNavigate(tab: Tab): void;
  onLoaded(overview: Overview): void;
}) {
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    setError("");
    try {
      const next = await api<Overview>("/api/admin/overview");
      setData(next);
      onLoaded(next);
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }, [onLoaded]);
  useEffect(() => { void load(); }, [load]);

  if (error) return <div className="ac-empty"><p>{error}</p><button type="button" className="btn" onClick={() => void load()}>重试</button></div>;
  if (!data) return <div className="ac-empty"><p>载入中…</p></div>;

  const usedDisk = data.disk.databaseBytes + data.disk.attachmentsBytes;
  const totalDisk = data.disk.freeBytes != null ? usedDisk + data.disk.freeBytes : usedDisk;
  const dbPct = totalDisk > 0 ? Math.max(data.disk.databaseBytes > 0 ? 1.5 : 0, (data.disk.databaseBytes / totalDisk) * 100) : 0;
  const attPct = totalDisk > 0 ? Math.max(data.disk.attachmentsBytes > 0 ? 1.5 : 0, (data.disk.attachmentsBytes / totalDisk) * 100) : 0;

  const disabledHint = data.activeUsers?.disabled ? ` · 已停用 ${data.activeUsers.disabled}` : "";
  const tiles: { icon: ReactNode; label: string; value: string; hint: string; target?: Tab }[] = [
    { icon: <Users size={15} />, label: "用户", value: String(data.users), hint: `今日新增 ${data.newToday} 位${disabledHint} · ${data.timezone}`, target: "users" },
    { icon: <BookMarked size={15} />, label: "团队知识库", value: String(data.teams.active), hint: `已归档 ${data.teams.archived} · 合计 ${data.teams.active + data.teams.archived}`, target: "teams" },
    { icon: <HardDrive size={15} />, label: "配额占用", value: formatBytes(data.quotaBytes.total), hint: `个人 ${formatBytes(data.quotaBytes.personal)} · 团队 ${formatBytes(data.quotaBytes.teams)}`, target: "quotas" },
    { icon: <Settings2 size={15} />, label: "实际存储", value: formatBytes(usedDisk), hint: data.disk.freeBytes != null ? `卷可用 ${formatBytes(data.disk.freeBytes)}` : `数据库 ${formatBytes(data.disk.databaseBytes)} · 附件 ${formatBytes(data.disk.attachmentsBytes)}` },
  ];

  const activeUsers = data.activeUsers;
  const content = data.content;
  const agents = data.agents;

  return (
    <div className="ac-overview">
      <div className="ac-tiles">
        {tiles.map((tile) => tile.target ? (
          <button type="button" className="ac-tile ac-tile--click" key={tile.label} onClick={() => onNavigate(tile.target!)}>
            <span className="ac-tile__top">
              <span className="ac-tile__label">{tile.label}</span>
              <span className="ac-tile__icon">{tile.icon}</span>
            </span>
            <strong className="ac-tile__value">{tile.value}</strong>
            <span className="ac-tile__hint">{tile.hint}</span>
          </button>
        ) : (
          <div className="ac-tile" key={tile.label}>
            <span className="ac-tile__top">
              <span className="ac-tile__label">{tile.label}</span>
              <span className="ac-tile__icon">{tile.icon}</span>
            </span>
            <strong className="ac-tile__value">{tile.value}</strong>
            <span className="ac-tile__hint">{tile.hint}</span>
          </div>
        ))}
      </div>

      {activeUsers && content && agents ? (
        <section className="ac-panel">
          <div className="ac-panel__hd">
            <h3>运行脉搏</h3>
            <button type="button" className="btn btn--outline ac-btn-xs" onClick={() => onNavigate("analytics")}>
              <BarChart3 size={13} /> 数据透视
            </button>
          </div>
          <div className="ac-pulse-grid">
            <div className="ac-pulse-cell">
              <span className="ac-pulse-label">日活 / 7日活 / 30日活</span>
              <strong className="ac-pulse-val ac-num">{activeUsers.dau} / {activeUsers.wau} / {activeUsers.mau}</strong>
              <span className="ac-muted">实时在线 {activeUsers.onlineNow} 人</span>
            </div>
            <div className="ac-pulse-cell">
              <span className="ac-pulse-label">内容资产</span>
              <strong className="ac-pulse-val ac-num">{content.pages + content.databases + content.apps}</strong>
              <span className="ac-muted">文档 {content.pages} · 数据库 {content.databases} · 应用 {content.apps}</span>
            </div>
            <div className="ac-pulse-cell">
              <span className="ac-pulse-label">闪念与待办</span>
              <strong className="ac-pulse-val ac-num">{content.memos + content.todos}</strong>
              <span className="ac-muted">闪念 {content.memos} · 待办 {content.todos} · 聊天 {content.chatMessages}</span>
            </div>
            <div className="ac-pulse-cell">
              <span className="ac-pulse-label">Agent 与分享</span>
              <strong className="ac-pulse-val ac-num">{agents.active7d} / {agents.tokens}</strong>
              <span className="ac-muted">
                7日活跃令牌 · MCP {agents.mcpGrants} · 分享 {content.shares}
              </span>
            </div>
          </div>
          {agents.webhooksPaused > 0 || data.registrationOpen === false ? (
            <div className="ac-pulse-foot">
              {agents.webhooksPaused > 0 ? (
                <button type="button" className="ac-inline-alert" onClick={() => onNavigate("analytics")}>
                  <AlertTriangle size={13} /> {agents.webhooksPaused} 个 Agent Webhook 已因连续失败暂停
                </button>
              ) : null}
              {data.registrationOpen === false ? (
                <button type="button" className="ac-inline-note" onClick={() => onNavigate("governance")}>
                  当前站点已关闭公开注册（仅管理员建号）
                </button>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      <div className="ac-grid-2 ac-grid-2--wide">
        <section className="ac-panel">
          <div className="ac-panel__hd">
            <h3>存储占用分布</h3>
            <span className="ac-muted ac-num">
              已用 {formatBytes(usedDisk)}{data.disk.freeBytes != null ? ` · 卷剩余可用 ${formatBytes(data.disk.freeBytes)}` : ""}
            </span>
          </div>
          <div className="ac-disk-bar" aria-hidden="true">
            <span className="ac-disk-bar__seg ac-disk-bar__db" style={{ width: `${Math.min(100, dbPct)}%` }} />
            <span className="ac-disk-bar__seg ac-disk-bar__att" style={{ width: `${Math.min(100 - dbPct, attPct)}%` }} />
          </div>
          <div className="ac-disk-legend">
            <span><i className="ac-legend-dot ac-legend-dot--db" />数据库 <strong className="ac-num">{formatBytes(data.disk.databaseBytes)}</strong></span>
            <span><i className="ac-legend-dot ac-legend-dot--att" />附件目录 <strong className="ac-num">{formatBytes(data.disk.attachmentsBytes)}</strong></span>
            {data.disk.freeBytes != null ? <span><i className="ac-legend-dot ac-legend-dot--free" />剩余可用 <strong className="ac-num">{formatBytes(data.disk.freeBytes)}</strong></span> : null}
          </div>
          <DesktopStorageRow variant="panel" onChanged={() => void load()} />
        </section>

        <section className="ac-panel ac-queue">
          <div className="ac-panel__hd">
            <h3>需要处理</h3>
            {data.over.length ? <span className="ac-pill ac-pill--danger">{data.over.length} 项待处理</span> : null}
          </div>
          {data.over.length ? (
            <ul className="ac-queue__list">
              {data.over.map((row) => (
                <li key={`${row.kind}:${row.id}`}>
                  <button type="button" className="ac-queue__row" onClick={() => onOpen(row.kind, row.id)}>
                    <span className="ac-queue__name">{row.label}</span>
                    <Meter used={row.used} limit={row.limit} />
                    <OverBadge bytes={row.over} />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <div className="ac-health">
              <div className="ac-health__left">
                <span className="ac-health__icon" aria-hidden="true"><CheckCircle2 size={17} /></span>
                <div>
                  <p className="ac-health__title">所有对象都在限额内。</p>
                  <p className="ac-muted">暂无超额告警；可在「限额设置」调整全局默认上限。</p>
                </div>
              </div>
              <button type="button" className="btn btn--outline" onClick={() => onNavigate("quotas")}>查看默认限额</button>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
