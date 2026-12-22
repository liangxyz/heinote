import { AlertTriangle, Bot, FileBox, RefreshCw, Users } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { api, errorMessage } from "../account/api";
import { Meter, OverBadge } from "./shared";
import { formatBytes, formatDate, formatRelativeTime, type AdminAnalytics, type AnalyticsActivityPoint } from "./types";

type WindowDays = 7 | 30 | 90;
type ActivityChartMode = "split" | "total" | "new";

const FILE_CAT_COLOR: Record<string, string> = {
  image: "var(--blue)",
  video: "#cb912f",
  audio: "#8b5cf6",
  document: "var(--green)",
  archive: "#d9730d",
  other: "var(--ink-4)",
};

function shortDay(day: string): string {
  return day.length >= 10 ? day.slice(5) : day;
}

function useContainerWidth(ref: RefObject<HTMLDivElement | null>, fallback: number): number {
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const sync = () => {
      const next = Math.round(el.clientWidth);
      if (next > 0) setWidth((prev) => (Math.abs(prev - next) >= 2 ? next : prev));
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return width;
}

function sampleTickIndices(length: number, maxTicks: number): number[] {
  if (length <= 1) return [0];
  if (length <= maxTicks) return Array.from({ length }, (_, i) => i);
  const count = Math.max(2, maxTicks);
  const out: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const idx = Math.round((i / (count - 1)) * (length - 1));
    if (out[out.length - 1] !== idx) out.push(idx);
  }
  return out;
}

function ActivityTrendChart({ series, mode }: { series: AnalyticsActivityPoint[]; mode: ActivityChartMode }) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const measuredW = useContainerWidth(wrapRef, 720);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const w = Math.max(320, measuredW);
  const h = 204;
  const padL = 32;
  const padR = 16;
  const padT = 14;
  const padB = 26;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const maxVal = useMemo(() => {
    let m = 1;
    for (const p of series) {
      if (mode === "split") m = Math.max(m, p.dauWeb, p.dauAgent, p.dauTotal);
      else if (mode === "total") m = Math.max(m, p.dauTotal);
      else m = Math.max(m, p.newUsers);
    }
    return m;
  }, [series, mode]);

  const xOf = (idx: number) => series.length <= 1 ? padL + plotW / 2 : padL + (idx / (series.length - 1)) * plotW;
  const yOf = (val: number) => padT + plotH - (val / maxVal) * plotH;

  const buildPath = (pick: (p: AnalyticsActivityPoint) => number) =>
    series.map((p, i) => `${i === 0 ? "M" : "L"}${xOf(i).toFixed(1)},${yOf(pick(p)).toFixed(1)}`).join(" ");

  const buildArea = (pick: (p: AnalyticsActivityPoint) => number) => {
    if (!series.length) return "";
    return `${buildPath(pick)} L${xOf(series.length - 1).toFixed(1)},${(padT + plotH).toFixed(1)} L${xOf(0).toFixed(1)},${(padT + plotH).toFixed(1)} Z`;
  };

  const active = hoverIdx !== null && series[hoverIdx] ? series[hoverIdx]! : series[series.length - 1];
  const tickCount = w >= 1100 ? 9 : w >= 760 ? 7 : 5;
  const tickIndices = useMemo(() => sampleTickIndices(series.length, tickCount), [series.length, tickCount]);

  const yTicks = Array.from(new Set([0, Math.ceil(maxVal / 2), maxVal]));

  return (
    <div className="ac-chart-wrap" ref={wrapRef}>
      <div className="ac-chart-readout">
        {active ? (
          <>
            <span className="ac-num ac-chart-readout__day">{active.day}</span>
            <span>总活跃 <strong className="ac-num">{active.dauTotal}</strong></span>
            <span><i className="ac-legend-dot ac-legend-dot--blue" />网页 <strong className="ac-num">{active.dauWeb}</strong></span>
            <span><i className="ac-legend-dot ac-legend-dot--green" />Agent <strong className="ac-num">{active.dauAgent}</strong></span>
            <span><i className="ac-legend-dot ac-legend-dot--amber" />新增 <strong className="ac-num">{active.newUsers}</strong></span>
          </>
        ) : null}
      </div>
      <svg
        width="100%"
        height={h}
        viewBox={`0 0 ${w} ${h}`}
        className="ac-chart-svg"
        role="img"
        aria-label="用户活跃趋势图"
        onMouseLeave={() => setHoverIdx(null)}
      >
        {yTicks.map((t, idx) => (
          <g key={`${t}-${idx}`}>
            <line x1={padL} x2={w - padR} y1={yOf(t)} y2={yOf(t)} className="ac-chart-grid" />
            <text x={padL - 6} y={yOf(t) + 3.5} textAnchor="end" className="ac-chart-axis">{t}</text>
          </g>
        ))}

        {mode === "split" ? (
          <>
            <path d={buildArea((p) => p.dauWeb)} fill="var(--blue)" fillOpacity="0.09" />
            <path d={buildPath((p) => p.dauWeb)} fill="none" stroke="var(--blue)" strokeWidth="2" strokeLinejoin="round" />
            <path d={buildPath((p) => p.dauAgent)} fill="none" stroke="var(--green)" strokeWidth="2" strokeDasharray="4 3" strokeLinejoin="round" />
          </>
        ) : mode === "total" ? (
          <>
            <path d={buildArea((p) => p.dauTotal)} fill="var(--blue)" fillOpacity="0.11" />
            <path d={buildPath((p) => p.dauTotal)} fill="none" stroke="var(--blue)" strokeWidth="2" strokeLinejoin="round" />
          </>
        ) : (
          <>
            <path d={buildArea((p) => p.newUsers)} fill="#cb912f" fillOpacity="0.12" />
            <path d={buildPath((p) => p.newUsers)} fill="none" stroke="#cb912f" strokeWidth="2" strokeLinejoin="round" />
          </>
        )}

        {hoverIdx !== null && series[hoverIdx] ? (
          <line x1={xOf(hoverIdx)} x2={xOf(hoverIdx)} y1={padT} y2={padT + plotH} className="ac-chart-cursor" />
        ) : null}

        {series.map((p, i) => {
          const cx = xOf(i);
          const cy = yOf(mode === "new" ? p.newUsers : mode === "total" ? p.dauTotal : p.dauWeb);
          const step = series.length > 1 ? plotW / (series.length - 1) : plotW;
          return (
            <g key={p.day}>
              {hoverIdx === i || series.length <= 14 ? (
                <circle
                  cx={cx}
                  cy={cy}
                  r={hoverIdx === i ? 4 : 2.5}
                  fill={mode === "new" ? "#cb912f" : "var(--blue)"}
                />
              ) : null}
              <rect
                x={cx - step / 2}
                y={padT}
                width={Math.max(4, step)}
                height={plotH}
                fill="transparent"
                onMouseEnter={() => setHoverIdx(i)}
                onClick={() => setHoverIdx(i)}
              />
            </g>
          );
        })}

        {tickIndices.map((idx) => (
          <text key={idx} x={xOf(idx)} y={h - 6} textAnchor="middle" className="ac-chart-axis">
            {shortDay(series[idx]?.day ?? "")}
          </text>
        ))}
      </svg>
    </div>
  );
}

function ContentBarsChart({ series }: { series: AnalyticsActivityPoint[] }) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const measuredW = useContainerWidth(wrapRef, 560);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const w = Math.max(300, measuredW);
  const h = 186;
  const padL = 28;
  const padR = 12;
  const padT = 12;
  const padB = 24;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const totals = useMemo(
    () => series.map((p) => p.pagesCreated + p.memosCreated + p.todosCreated + p.chatMessages),
    [series],
  );
  const maxVal = Math.max(1, ...totals);
  const active = hoverIdx !== null && series[hoverIdx] ? series[hoverIdx]! : series[series.length - 1];
  const slotW = plotW / Math.max(1, series.length);
  const barGap = series.length > 40 ? 1.5 : 4;
  const barW = Math.min(22, Math.max(2, slotW - barGap));
  const tickCount = w >= 620 ? 5 : 3;
  const tickIndices = useMemo(() => sampleTickIndices(series.length, tickCount), [series.length, tickCount]);

  return (
    <div className="ac-chart-wrap" ref={wrapRef}>
      <div className="ac-chart-readout">
        {active ? (
          <>
            <span className="ac-num ac-chart-readout__day">{active.day}</span>
            <span><i className="ac-legend-dot ac-legend-dot--blue" />页面 <strong className="ac-num">{active.pagesCreated}</strong></span>
            <span><i className="ac-legend-dot ac-legend-dot--green" />闪念 <strong className="ac-num">{active.memosCreated}</strong></span>
            <span><i className="ac-legend-dot ac-legend-dot--amber" />待办 <strong className="ac-num">{active.todosCreated}</strong></span>
            <span><i className="ac-legend-dot ac-legend-dot--purple" />聊天 <strong className="ac-num">{active.chatMessages}</strong></span>
          </>
        ) : null}
      </div>
      <svg
        width="100%"
        height={h}
        viewBox={`0 0 ${w} ${h}`}
        className="ac-chart-svg"
        role="img"
        aria-label="内容新增趋势图"
        onMouseLeave={() => setHoverIdx(null)}
      >
        {[0, maxVal].map((t) => {
          const y = padT + plotH - (t / maxVal) * plotH;
          return (
            <g key={t}>
              <line x1={padL} x2={w - padR} y1={y} y2={y} className="ac-chart-grid" />
              <text x={padL - 5} y={y + 3.5} textAnchor="end" className="ac-chart-axis">{t}</text>
            </g>
          );
        })}
        {series.map((p, i) => {
          const slotX = padL + i * slotW;
          const x = slotX + (slotW - barW) / 2;
          const segs = [
            { v: p.pagesCreated, color: "var(--blue)" },
            { v: p.memosCreated, color: "var(--green)" },
            { v: p.todosCreated, color: "#cb912f" },
            { v: p.chatMessages, color: "#8b5cf6" },
          ];
          let acc = 0;
          return (
            <g key={p.day} onMouseEnter={() => setHoverIdx(i)} onClick={() => setHoverIdx(i)}>
              <rect
                x={slotX}
                y={padT}
                width={slotW}
                height={plotH}
                fill={hoverIdx === i ? "var(--fill-hover)" : "transparent"}
              />
              {segs.map((seg, sIdx) => {
                if (seg.v <= 0) return null;
                const sh = (seg.v / maxVal) * plotH;
                acc += sh;
                const y = padT + plotH - acc;
                return <rect key={sIdx} x={x} y={y} width={barW} height={Math.max(1.5, sh)} rx="1.5" fill={seg.color} />;
              })}
            </g>
          );
        })}
        {tickIndices.map((idx) => (
          <text
            key={idx}
            x={padL + (idx + 0.5) * slotW}
            y={h - 6}
            textAnchor="middle"
            className="ac-chart-axis"
          >
            {shortDay(series[idx]?.day ?? "")}
          </text>
        ))}
      </svg>
    </div>
  );
}

export function AnalyticsPanel({ onOpen }: { onOpen(kind: "user" | "kb", id: string): void }) {
  const [days, setDays] = useState<WindowDays>(30);
  const [mode, setMode] = useState<ActivityChartMode>("split");
  const [data, setData] = useState<AdminAnalytics | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async (windowDays: WindowDays) => {
    setLoading(true);
    setError("");
    try {
      const next = await api<AdminAnalytics>(`/api/admin/analytics?days=${windowDays}`);
      setData(next);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(days); }, [days, load]);

  if (error && !data) {
    return <div className="ac-empty"><p>{error}</p><button type="button" className="btn" onClick={() => void load(days)}>重试</button></div>;
  }
  if (!data) {
    return <div className="ac-empty"><p>载入数据透视中…</p></div>;
  }

  const windowNewUsers = data.activitySeries.reduce((s, p) => s + p.newUsers, 0);
  const windowContent = data.activitySeries.reduce((s, p) => s + p.pagesCreated + p.memosCreated + p.todosCreated, 0);
  const { userBreakdown: ub, contentBreakdown: cb, storageBreakdown: sb, agentEcosystem: ae } = data;
  const totalFileBytes = Math.max(1, sb.filesBytes);
  const totalTrackedBytes = Math.max(1, sb.recordsBytes + sb.versionsBytes + sb.filesBytes);
  const deliveryRate = ae.deliveriesWindow.total > 0
    ? Math.round((ae.deliveriesWindow.delivered / ae.deliveriesWindow.total) * 100)
    : null;

  return (
    <div className="ac-overview ac-analytics">
      <div className="ac-toolbar">
        <div className="ac-seg" role="group" aria-label="统计时间范围">
          {([7, 30, 90] as const).map((d) => (
            <button
              key={d}
              type="button"
              className={days === d ? "ac-seg__btn is-on" : "ac-seg__btn"}
              onClick={() => setDays(d)}
            >
              近 {d} 天
            </button>
          ))}
        </div>
        <div className="ac-toolbar__right">
          <span className="ac-muted">时区 {data.timezone}</span>
          <button type="button" className="btn btn--outline ac-btn-xs" disabled={loading} onClick={() => void load(days)}>
            <RefreshCw size={13} className={loading ? "spin" : undefined} /> 刷新
          </button>
        </div>
      </div>

      {/* 1. User activity trend */}
      <section className="ac-panel">
        <div className="ac-panel__hd">
          <h3><Users size={15} /> 用户活跃与增长</h3>
          <div className="ac-seg ac-seg--sm" role="group" aria-label="趋势维度">
            <button type="button" className={mode === "split" ? "ac-seg__btn is-on" : "ac-seg__btn"} onClick={() => setMode("split")}>人工 vs Agent</button>
            <button type="button" className={mode === "total" ? "ac-seg__btn is-on" : "ac-seg__btn"} onClick={() => setMode("total")}>总活跃</button>
            <button type="button" className={mode === "new" ? "ac-seg__btn is-on" : "ac-seg__btn"} onClick={() => setMode("new")}>新增注册</button>
          </div>
        </div>
        <div className="ac-kpi-row">
          <div className="ac-kpi"><span className="ac-kpi__label">7 日活跃</span><strong className="ac-num">{ub.active7d}</strong></div>
          <div className="ac-kpi"><span className="ac-kpi__label">30 日活跃</span><strong className="ac-num">{ub.active30d}</strong></div>
          <div className="ac-kpi"><span className="ac-kpi__label">30 天未活跃</span><strong className="ac-num">{ub.dormant30d}</strong></div>
          <div className="ac-kpi"><span className="ac-kpi__label">窗口新增</span><strong className="ac-num">{windowNewUsers}</strong></div>
          <div className="ac-kpi"><span className="ac-kpi__label">GitHub 绑定</span><strong className="ac-num">{ub.githubBound} / {ub.total}</strong></div>
          <div className="ac-kpi"><span className="ac-kpi__label">已停用账号</span><strong className="ac-num">{ub.disabled}</strong></div>
        </div>
        <ActivityTrendChart series={data.activitySeries} mode={mode} />
      </section>

      {/* 2. Content creation & structure */}
      <div className="ac-grid-2 ac-grid-2--chart">
        <section className="ac-panel">
          <div className="ac-panel__hd">
            <h3>内容新增节奏</h3>
            <span className="ac-muted ac-num">窗口新增 {windowContent} 项</span>
          </div>
          <ContentBarsChart series={data.activitySeries} />
        </section>

        <section className="ac-panel">
          <div className="ac-panel__hd">
            <h3>全站内容形态</h3>
            <span className="ac-muted">不含私人正文内容</span>
          </div>
          <div className="ac-stat-grid">
            <div className="ac-stat-item"><span>普通文档</span><strong className="ac-num">{cb.documents}</strong></div>
            <div className="ac-stat-item"><span>Database</span><strong className="ac-num">{cb.databases}</strong></div>
            <div className="ac-stat-item"><span>HTML 小应用</span><strong className="ac-num">{cb.apps}</strong></div>
            <div className="ac-stat-item"><span>闪念卡片</span><strong className="ac-num">{cb.memos}</strong></div>
            <div className="ac-stat-item"><span>进行中待办</span><strong className="ac-num">{cb.todosActive}</strong></div>
            <div className="ac-stat-item"><span>已完成待办</span><strong className="ac-num">{cb.todosCompleted}</strong></div>
            <div className="ac-stat-item"><span>公开分享页</span><strong className="ac-num">{cb.shares}</strong></div>
            <div className="ac-stat-item"><span>聊天室消息</span><strong className="ac-num">{cb.chatMessages}</strong></div>
            <div className="ac-stat-item"><span>已归档(搁置)</span><strong className="ac-num">{cb.shelved}</strong></div>
            <div className="ac-stat-item"><span>回收站</span><strong className="ac-num">{cb.trashed}</strong></div>
          </div>
        </section>
      </div>

      {/* 3. Storage & File Types */}
      <section className="ac-panel">
        <div className="ac-panel__hd">
          <h3><FileBox size={15} /> 存储结构与附件类型</h3>
          <span className="ac-muted ac-num">去重附件 {formatBytes(sb.filesBytes)} · 正文 {formatBytes(sb.recordsBytes)} · 历史版本 {formatBytes(sb.versionsBytes)}</span>
        </div>
        <div className="ac-storage-split">
          <div className="ac-storage-split__main">
            <div className="ac-disk-bar" aria-hidden="true">
              <span className="ac-disk-bar__seg" style={{ width: `${(sb.recordsBytes / totalTrackedBytes) * 100}%`, background: "var(--blue)" }} />
              <span className="ac-disk-bar__seg" style={{ width: `${(sb.versionsBytes / totalTrackedBytes) * 100}%`, background: "#8b5cf6" }} />
              <span className="ac-disk-bar__seg" style={{ width: `${(sb.filesBytes / totalTrackedBytes) * 100}%`, background: "var(--green)" }} />
            </div>
            <div className="ac-disk-legend">
              <span><i className="ac-legend-dot ac-legend-dot--blue" />正文与元数据 <strong className="ac-num">{formatBytes(sb.recordsBytes)}</strong></span>
              <span><i className="ac-legend-dot ac-legend-dot--purple" />历史版本快照 <strong className="ac-num">{formatBytes(sb.versionsBytes)}</strong></span>
              <span><i className="ac-legend-dot ac-legend-dot--green" />去重附件文件 <strong className="ac-num">{formatBytes(sb.filesBytes)}</strong></span>
            </div>
          </div>

          <div className="ac-cat-list">
            {sb.fileTypes.map((ft) => (
              <div className="ac-cat-row" key={ft.category}>
                <span className="ac-cat-row__name">
                  <i className="ac-legend-dot" style={{ background: FILE_CAT_COLOR[ft.category] ?? "var(--ink-4)" }} />
                  {ft.label}
                </span>
                <span className="ac-cat-row__track">
                  <span style={{ width: `${ft.bytes > 0 ? Math.max(2, (ft.bytes / totalFileBytes) * 100) : 0}%`, background: FILE_CAT_COLOR[ft.category] ?? "var(--ink-4)" }} />
                </span>
                <span className="ac-cat-row__meta ac-num">{ft.count} 个 · {formatBytes(ft.bytes)}</span>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* 4. Top storage consumers */}
      <div className="ac-grid-2">
        <section className="ac-panel">
          <div className="ac-panel__hd">
            <h3>用户存储排行（Top 10）</h3>
            <span className="ac-muted">点击直达详情</span>
          </div>
          {sb.topUsers.length ? (
            <ul className="ac-rank-list">
              {sb.topUsers.map((row, idx) => (
                <li key={row.id}>
                  <button type="button" className="ac-rank-row" onClick={() => onOpen("user", row.id)}>
                    <span className="ac-rank-idx ac-num">{idx + 1}</span>
                    <span className="ac-rank-name">{row.label}</span>
                    <Meter used={row.used} limit={row.limit} />
                    <OverBadge bytes={row.over} />
                  </button>
                </li>
              ))}
            </ul>
          ) : <p className="ac-muted">暂无用户数据。</p>}
        </section>

        <section className="ac-panel">
          <div className="ac-panel__hd">
            <h3>团队知识库排行（Top 10）</h3>
            <span className="ac-muted">点击直达详情</span>
          </div>
          {sb.topTeams.length ? (
            <ul className="ac-rank-list">
              {sb.topTeams.map((row, idx) => (
                <li key={row.id}>
                  <button type="button" className="ac-rank-row" onClick={() => onOpen("kb", row.id)}>
                    <span className="ac-rank-idx ac-num">{idx + 1}</span>
                    <span className="ac-rank-name">{row.label}</span>
                    <Meter used={row.used} limit={row.limit} />
                    <OverBadge bytes={row.over} />
                  </button>
                </li>
              ))}
            </ul>
          ) : <p className="ac-muted">暂无团队知识库。</p>}
        </section>
      </div>

      {/* 5. Largest files */}
      <section className="ac-panel">
        <div className="ac-panel__hd">
          <h3>全站大附件排行（Top 20）</h3>
          <span className="ac-muted">用于快速排查大文件占满磁盘</span>
        </div>
        {sb.largestFiles.length ? (
          <div className="ac-table-wrap">
            <table className="ac-table">
              <thead>
                <tr>
                  <th>文件</th>
                  <th>类型</th>
                  <th>归属</th>
                  <th>上传日期</th>
                  <th className="is-right">体积</th>
                </tr>
              </thead>
              <tbody>
                {sb.largestFiles.map((f, i) => (
                  <tr key={`${f.scope}:${f.fileName}:${i}`}>
                    <td className="ac-table__main" title={f.fileName}>{f.fileName}</td>
                    <td><span className="ac-pill ac-pill--neutral">{f.category}</span></td>
                    <td>
                      <button type="button" className="ac-link-btn" onClick={() => onOpen(f.ownerKind, f.ownerId)}>
                        {f.ownerLabel}
                      </button>
                    </td>
                    <td className="ac-muted ac-num">{formatDate(f.createdAt)}</td>
                    <td className="is-right ac-num"><strong>{formatBytes(f.size)}</strong></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="ac-muted">全站尚无附件文件。</p>}
      </section>

      {/* 6. Agent / MCP / Webhook Ecosystem */}
      <section className="ac-panel">
        <div className="ac-panel__hd">
          <h3><Bot size={15} /> Agent、MCP 与 Webhook 生态</h3>
          {ae.webhooksPaused > 0 ? (
            <span className="ac-pill ac-pill--danger"><AlertTriangle size={12} /> {ae.webhooksPaused} 个 Webhook 已暂停</span>
          ) : null}
        </div>
        <div className="ac-kpi-row">
          <div className="ac-kpi"><span className="ac-kpi__label">已签发令牌</span><strong className="ac-num">{ae.totalTokens}</strong></div>
          <div className="ac-kpi"><span className="ac-kpi__label">7 日活跃令牌</span><strong className="ac-num">{ae.active7dTokens}</strong></div>
          <div className="ac-kpi"><span className="ac-kpi__label">MCP 授权</span><strong className="ac-num">{ae.mcpGrants}</strong></div>
          <div className="ac-kpi"><span className="ac-kpi__label">启用 Webhook</span><strong className="ac-num">{ae.webhooksEnabled}</strong></div>
          <div className="ac-kpi">
            <span className="ac-kpi__label">窗口投递成功率</span>
            <strong className="ac-num">{deliveryRate === null ? "—" : `${deliveryRate}%`}</strong>
          </div>
          <div className="ac-kpi">
            <span className="ac-kpi__label">投递成功 / 失败</span>
            <strong className="ac-num">{ae.deliveriesWindow.delivered} / {ae.deliveriesWindow.failed}</strong>
          </div>
        </div>
        {ae.topTokens.length ? (
          <div className="ac-table-wrap">
            <table className="ac-table">
              <thead>
                <tr>
                  <th>令牌名称</th>
                  <th>归属用户</th>
                  <th>通道与权限</th>
                  <th>Webhook</th>
                  <th className="is-right">最近调用</th>
                </tr>
              </thead>
              <tbody>
                {ae.topTokens.map((t) => (
                  <tr key={t.id}>
                    <td className="ac-table__main">{t.name}</td>
                    <td>
                      <button type="button" className="ac-link-btn" onClick={() => onOpen("user", t.userId)}>
                        {t.userLabel}
                      </button>
                    </td>
                    <td>
                      <span className="ac-pill ac-pill--neutral">{t.isMcp ? "MCP" : "API"} · {t.access === "write" ? "读写" : "只读"}</span>
                    </td>
                    <td>
                      {t.webhookPausedReason ? (
                        <span className="ac-pill ac-pill--danger" title={t.webhookPausedReason}>已暂停</span>
                      ) : t.webhookEnabled ? (
                        <span className="ac-pill ac-pill--ok">已启用</span>
                      ) : (
                        <span className="ac-muted">未开启</span>
                      )}
                    </td>
                    <td className="is-right ac-muted ac-num">{formatRelativeTime(t.lastUsedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="ac-muted">暂无已签发的 Agent 或 MCP 令牌。</p>}
      </section>
    </div>
  );
}
