import { AlertTriangle, ArrowLeft, BarChart3, BookMarked, CheckCircle2, DatabaseBackup, Info, LayoutGrid, Shield, SlidersHorizontal, Users } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLayer } from "../../components/layer-stack";
import { ProfileAvatar, personName } from "../../components/ProfileAvatar";
import { DesktopTrayStrip } from "../../components/DesktopWindowControls";
import { useFold } from "../../hooks/useFold";
import { useUi } from "../../app/ui-context";
import { useSession } from "../account/AuthGate";
import { errorMessage } from "../account/api";
import { AboutPanel } from "./AboutPanel";
import { AnalyticsPanel } from "./AnalyticsPanel";
import { BackupsPanel } from "./BackupsPanel";
import { GovernancePanel } from "./GovernancePanel";
import { OverviewPanel } from "./OverviewPanel";
import { QuotasPanel } from "./QuotasPanel";
import { TeamsPanel } from "./TeamsPanel";
import { UsersPanel } from "./UsersPanel";
import { useBusy, type ConfirmState, type Tab } from "./shared";
import type { Overview } from "./types";
import "./admin.css";

const TABS: { id: Tab; label: string; group: "运营" | "系统"; desc: string; icon: typeof LayoutGrid }[] = [
  { id: "overview", label: "概览", group: "运营", desc: "站点容量、实时脉搏与待处理状态总览。", icon: LayoutGrid },
  { id: "analytics", label: "数据透视", group: "运营", desc: "用户活跃趋势、内容产出形态、存储拆解与 Agent 生态。", icon: BarChart3 },
  { id: "users", label: "用户", group: "运营", desc: "查看成员活跃画像、登录历史与会话，执行建号、重置密码与停用治理。", icon: Users },
  { id: "teams", label: "团队知识库", group: "运营", desc: "查看团队知识库的成员、内容资产、归档状态、所有者与存储配额。", icon: BookMarked },
  { id: "quotas", label: "限额设置", group: "系统", desc: "统一调整新旧继承对象的默认存储与建库上限。", icon: SlidersHorizontal },
  { id: "governance", label: "站点与审计", group: "系统", desc: "控制公开注册入口、观察运行态指标并回溯管理员操作记录。", icon: Shield },
  { id: "backups", label: "备份", group: "系统", desc: "配置 WebDAV 异地分片备份、计划时刻与手动触发。", icon: DatabaseBackup },
  { id: "about", label: "关于", group: "系统", desc: "当前运行环境、代码仓库与在线版本更新。", icon: Info },
];
const TAB_GROUPS: readonly ("运营" | "系统")[] = ["运营", "系统"];

export function AdminConsole({ onClose }: { onClose(): void }) {
  const { user } = useSession();
  const { toast } = useUi();
  const mobile = useFold();
  const [tab, setTab] = useState<Tab>("overview");
  const [selectedUser, setSelectedUser] = useState<string | null>(null);
  const [selectedTeam, setSelectedTeam] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [detail, setDetail] = useState(false);
  const [summary, setSummary] = useState<Overview | null>(null);
  const { busy } = useBusy();
  const root = useRef<HTMLDivElement>(null);

  const openObject = useCallback((kind: "user" | "kb", id: string) => {
    setDetail(true);
    if (kind === "user") { setTab("users"); setSelectedUser(id); }
    else { setTab("teams"); setSelectedTeam(id); }
  }, []);

  useEffect(() => {
    root.current?.focus();
  }, []);

  useLayer(true, () => {
    if (confirm) setConfirm(null);
    else if (detail) setDetail(false);
    else onClose();
  }, { phase: "capture" });

  const doConfirm = async () => {
    if (!confirm) return;
    setConfirming(true);
    try { await confirm.run(); setConfirm(null); }
    catch (reason) {
      toast(errorMessage(reason), "error");
      setConfirm(null);
    } finally { setConfirming(false); }
  };

  const activeMeta = TABS.find((item) => item.id === tab) ?? TABS[0];
  const isSplit = tab === "users" || tab === "teams";

  const tabBadge = (id: Tab) => {
    if (!summary) return null;
    if (id === "overview" && summary.over.length > 0) {
      return <span className="admin__badge admin__badge--danger" aria-hidden="true">{summary.over.length}</span>;
    }
    if (id === "users") return <span className="admin__badge" aria-hidden="true">{summary.users}</span>;
    if (id === "teams") return <span className="admin__badge" aria-hidden="true">{summary.teams.active}</span>;
    return null;
  };

  return (
    <div className="admin" ref={root} tabIndex={-1} data-detail={detail ? "1" : undefined} aria-busy={busy || undefined}>
      <aside className="admin__nav" data-window-drag="true">
        <header className="admin__top">
          <button type="button" className="btn admin__back" onClick={onClose}><ArrowLeft size={15} />返回笔记</button>
          <span className="admin__who admin__who--mobile">{user ? `管理员 · ${personName(user)}` : ""}</span>
        </header>
        <div className="admin__brand-block">
          <strong className="admin__brand">小黑笔记</strong>
          <span className="admin__subtitle">站点后台管理</span>
        </div>
        <nav className="admin__tabs" role="tablist" aria-label="后台管理">
          {TAB_GROUPS.map((group) => (
            <div className="admin__tab-group" key={group}>
              <div className="admin__group-label" aria-hidden="true">{group}</div>
              {TABS.filter((item) => item.group === group).map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-label={item.label}
                    aria-selected={tab === item.id}
                    className={tab === item.id ? "admin__tab admin__tab--on" : "admin__tab"}
                    onClick={() => { setTab(item.id); setDetail(false); }}
                  >
                    <span className="admin__tab-icon" aria-hidden="true"><Icon size={15} /></span>
                    <span className="admin__tab-label">{item.label}</span>
                    {tabBadge(item.id)}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>
        {user ? (
          <div className="admin__foot">
            <ProfileAvatar src={user.avatarUrl} name={personName(user)} size={24} />
            <div className="admin__foot-copy">
              <span className="admin__who">{personName(user)}</span>
              <span className="admin__role">站点管理员</span>
            </div>
          </div>
        ) : null}
      </aside>

      <div className="admin__stage">
        {!mobile ? <DesktopTrayStrip /> : null}
        <div className="admin__island">
        <header className="admin__header">
          <div>
            <h1>{activeMeta.label}</h1>
            <p>{activeMeta.desc}</p>
          </div>
          {tab === "overview" && summary ? (
            summary.over.length > 0
              ? <span className="ac-pill ac-pill--danger"><AlertTriangle size={12} /> {summary.over.length} 项超额</span>
              : <span className="ac-pill ac-pill--ok"><CheckCircle2 size={12} /> 状态健康</span>
          ) : null}
        </header>
        <main className={`admin__main ${isSplit ? "admin__main--split" : ""}`}>
          {tab === "overview" ? <OverviewPanel onOpen={openObject} onNavigate={setTab} onLoaded={setSummary} /> : null}
          {tab === "analytics" ? <AnalyticsPanel onOpen={openObject} /> : null}
          {tab === "users" ? (
            <UsersPanel
              selected={selectedUser}
              onSelect={(id) => { setSelectedUser(id); setDetail(true); }}
              onBack={() => setDetail(false)}
              onOpenTeam={(spaceId) => openObject("kb", spaceId)}
              onConfirm={setConfirm}
            />
          ) : null}
          {tab === "teams" ? (
            <TeamsPanel
              selected={selectedTeam}
              onSelect={(id) => { setSelectedTeam(id); setDetail(true); }}
              onBack={() => setDetail(false)}
              onOpenUser={(userId) => openObject("user", userId)}
              onConfirm={setConfirm}
            />
          ) : null}
          {tab === "quotas" ? <QuotasPanel onConfirm={setConfirm} /> : null}
          {tab === "governance" ? <GovernancePanel /> : null}
          {tab === "backups" ? <BackupsPanel /> : null}
          {tab === "about" ? <AboutPanel /> : null}
        </main>
        </div>
      </div>

      {confirm ? (
        <div className="ac-confirm-scrim" role="presentation" onClick={() => !confirming && setConfirm(null)}>
          <div className="ac-confirm" role="alertdialog" aria-modal="true" aria-label={confirm.title} onClick={(event) => event.stopPropagation()}>
            <h2>{confirm.title}</h2>
            <p>{confirm.body}</p>
            <div className="ac-confirm__actions">
              <button type="button" className="btn" disabled={confirming} onClick={() => setConfirm(null)}>取消</button>
              <button
                type="button"
                className={confirm.danger ? "btn ac-btn-danger-solid" : "btn btn--primary"}
                disabled={confirming}
                onClick={() => void doConfirm()}
              >
                {confirming ? "处理中…" : confirm.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
