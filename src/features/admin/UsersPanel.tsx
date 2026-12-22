import { AlertTriangle, ArrowLeft, Ban, BookMarked, CheckCircle2, KeyRound, LogOut, Plus, Search, ShieldCheck, UserPlus } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ProfileAvatar, personName } from "../../components/ProfileAvatar";
import { Select } from "../../components/Select";
import { useUi } from "../../app/ui-context";
import { useSession } from "../account/AuthGate";
import { api, ApiError, errorMessage } from "../account/api";
import { LimitEditor, LOGIN_METHOD_LABEL, Meter, OverBadge, ROLE_LABEL, SecretRevealBox, useBusy, type ConfirmState, type LimitEdit } from "./shared";
import { formatBytes, formatDate, formatDateTime, formatRelativeTime, summarizeUserAgent, type AdminUser, type AdminUserDetail } from "./types";

type UserFilter = "all" | "active7d" | "admin" | "disabled" | "over" | "dormant30d";
type UserSort = "handle" | "storage" | "active" | "login" | "created";

const FILTER_OPTIONS: { id: UserFilter; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "active7d", label: "7日活跃" },
  { id: "admin", label: "管理员" },
  { id: "over", label: "超额" },
  { id: "dormant30d", label: "30天未活" },
  { id: "disabled", label: "已停用" },
];

const SORT_OPTIONS: { value: UserSort; label: string }[] = [
  { value: "handle", label: "按用户名" },
  { value: "storage", label: "按存储占用" },
  { value: "active", label: "按最近活跃" },
  { value: "login", label: "按最近登录" },
  { value: "created", label: "按注册时间" },
];

export function UsersPanel({ selected, onSelect, onBack, onOpenTeam, onConfirm }: {
  selected: string | null;
  onSelect(id: string): void;
  onBack(): void;
  onOpenTeam(spaceId: string): void;
  onConfirm(state: ConfirmState | null): void;
}) {
  const { user: me, refresh } = useSession();
  const { toast } = useUi();
  const [items, setItems] = useState<AdminUser[]>([]);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<UserFilter>("all");
  const [sort, setSort] = useState<UserSort>("handle");
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [edit, setEdit] = useState<LimitEdit>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [secretReveal, setSecretReveal] = useState<{ title: string; handle: string; value: string; hint: string } | null>(null);
  const [detailTick, setDetailTick] = useState(0);
  const { busy, run } = useBusy();

  const load = useCallback(async () => {
    setError("");
    try {
      setItems(await api<AdminUser[]>("/api/admin/users"));
      setLoaded(true);
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const now = Date.now();
    const cut7 = now - 7 * 86_400_000;
    const cut30 = now - 30 * 86_400_000;
    const filtered = items.filter((item) => {
      if (q && !personName(item).toLowerCase().includes(q) && !item.handle.toLowerCase().includes(q) && !(item.githubLogin?.toLowerCase().includes(q))) {
        return false;
      }
      if (filter === "admin") return item.siteRole === "admin";
      if (filter === "disabled") return item.disabled;
      if (filter === "over") return item.storageOver > 0 || item.teamCount > item.teamLimit;
      if (filter === "active7d") return item.lastActiveAt != null && Date.parse(item.lastActiveAt) >= cut7;
      if (filter === "dormant30d") return !item.disabled && (item.lastActiveAt == null || Date.parse(item.lastActiveAt) < cut30);
      return true;
    });
    const ts = (iso: string | null) => (iso ? Date.parse(iso) || 0 : 0);
    return [...filtered].sort((a, b) => {
      if (sort === "storage") return b.storageBytes - a.storageBytes || a.handle.localeCompare(b.handle);
      if (sort === "active") return ts(b.lastActiveAt) - ts(a.lastActiveAt) || a.handle.localeCompare(b.handle);
      if (sort === "login") return ts(b.lastLoginAt) - ts(a.lastLoginAt) || a.handle.localeCompare(b.handle);
      if (sort === "created") return ts(b.createdAt) - ts(a.createdAt) || a.handle.localeCompare(b.handle);
      return a.handle.localeCompare(b.handle);
    });
  }, [items, query, filter, sort]);

  const current = items.find((item) => item.id === selected) ?? null;

  const patchUser = (target: AdminUser, body: { siteRole?: "admin" | "user"; disabled?: boolean }, okMsg?: string) => run(async () => {
    const updated = await api<AdminUser>(`/api/admin/users/${encodeURIComponent(target.id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
    setItems((list) => list.map((item) => item.id === target.id ? { ...item, ...updated } : item));
    setDetailTick((n) => n + 1);
    if (target.id === me?.id) await refresh();
    if (okMsg) toast(okMsg);
  }).catch((reason) => toast(errorMessage(reason), "error"));

  const saveLimit = (target: AdminUser, kind: "storage" | "teams", value: number | null) => run(async () => {
    const body = kind === "storage" ? { storageLimit: value } : { teamCreationLimit: value };
    const updated = await api<AdminUser>(`/api/admin/users/${encodeURIComponent(target.id)}/limits`, {
      method: "PATCH",
      body: JSON.stringify({
        ...body,
        base: {
          storageLimit: target.storageSource === "custom" ? target.storageLimit : null,
          teamCreationLimit: target.teamLimitSource === "custom" ? target.teamLimit : null,
        },
      }),
    });
    setItems((list) => list.map((item) => item.id === target.id ? { ...item, ...updated } : item));
    setDetailTick((n) => n + 1);
    setEdit(null);
    toast("限额已保存。");
  }).catch((reason) => {
    if (reason instanceof ApiError && reason.status === 409) {
      toast("限额已被其他管理员修改，已刷新。", "error");
      void load();
      setEdit(null);
    } else {
      toast(errorMessage(reason), "error");
    }
  });

  const revokeSessions = (target: AdminUser) => {
    onConfirm({
      title: `强制下线 @${target.handle}？`,
      body: "将立即吊销该用户的所有浏览器会话并断开在线协作连接，用户需重新登录。",
      confirmLabel: "强制下线",
      run: async () => {
        const res = await api<{ ok: boolean; revokedCount: number }>(`/api/admin/users/${encodeURIComponent(target.id)}/revoke-sessions`, { method: "POST" });
        await load();
        setDetailTick((n) => n + 1);
        toast(res.revokedCount > 0 ? `已下线，共清除 ${res.revokedCount} 个会话。` : "已断开在线连接（无活跃浏览器会话）。");
      },
    });
  };

  const resetPassword = (target: AdminUser) => {
    onConfirm({
      title: `重置 @${target.handle} 的密码？`,
      body: "系统将生成一个新的随机临时密码，并自动吊销该用户的全部现有浏览器会话。临时密码仅展示一次。",
      confirmLabel: "确认重置",
      run: async () => {
        const res = await api<{ ok: boolean; tempPassword?: string }>(`/api/admin/users/${encodeURIComponent(target.id)}/reset-password`, {
          method: "POST",
          body: "{}",
        });
        await load();
        setDetailTick((n) => n + 1);
        if (res.tempPassword) {
          setSecretReveal({
            title: "已生成临时密码",
            handle: target.handle,
            value: res.tempPassword,
            hint: "请将以下临时密码私下发给用户，并提醒其登录后在个人设置中修改。关闭窗口后无法再次查看。",
          });
        }
      },
    });
  };

  const toggleDisabled = (target: AdminUser) => {
    const nextDisabled = !target.disabled;
    onConfirm({
      title: nextDisabled ? `停用账号 @${target.handle}？` : `恢复账号 @${target.handle}？`,
      body: nextDisabled
        ? "停用后该账号将无法通过密码或 GitHub 登录，现有浏览器会话、Agent 令牌与 MCP 授权将立即被阻断；笔记与附件数据完整保留。"
        : "恢复后该用户可正常登录并恢复使用原有权限与令牌。",
      confirmLabel: nextDisabled ? "确认停用" : "确认恢复",
      danger: nextDisabled,
      run: async () => {
        await patchUser(target, { disabled: nextDisabled }, nextDisabled ? "账号已停用。" : "账号已恢复。");
      },
    });
  };

  return (
    <div className="ac-split">
      <div className="ac-list" role="list" aria-label="站点用户">
        <div className="ac-list__head">
          <div className="ac-list__tools">
            <label className="ac-search">
              <Search size={14} />
              <input value={query} placeholder="搜索用户 / @handle" onChange={(event) => setQuery(event.target.value)} />
            </label>
            <button type="button" className="btn btn--outline ac-btn-xs" aria-label="新建用户" onClick={() => setCreateOpen(true)}>
              <Plus size={14} /> 新建
            </button>
          </div>
          <div className="ac-list__filters">
            <div className="ac-chips" role="group" aria-label="筛选用户">
              {FILTER_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={filter === opt.id ? "ac-chip is-on" : "ac-chip"}
                  onClick={() => setFilter(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <div className="ac-list__sort-row">
              <span className="ac-muted">{visible.length} / {items.length} 位</span>
              <Select
                value={sort}
                aria-label="排序方式"
                onValueChange={(v) => setSort(v as UserSort)}
                options={SORT_OPTIONS}
              />
            </div>
          </div>
        </div>

        {error ? <div className="ac-empty"><p>{error}</p><button type="button" className="btn" onClick={() => void load()}>重试</button></div> : null}
        {!loaded && !error ? <div className="ac-empty"><p>载入中…</p></div> : null}
        {loaded && !visible.length ? <div className="ac-empty"><p>{query || filter !== "all" ? "没有匹配的用户。" : "暂无账号。"}</p></div> : null}
        <ul>
          {visible.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className={`${item.id === selected ? "ac-item ac-item--on" : "ac-item"}${item.disabled ? " ac-item--disabled" : ""}`}
                aria-current={item.id === selected || undefined}
                onClick={() => { onSelect(item.id); setEdit(null); }}
              >
                <ProfileAvatar src={item.avatarUrl} name={personName(item)} size={26} />
                <span className="ac-item__main">
                  <span className="ac-item__name">
                    {personName(item)}{item.id === me?.id ? "（我）" : ""}
                    {item.disabled ? <span className="ac-mini-tag ac-mini-tag--danger">已停用</span> : null}
                    {item.storageOver > 0 ? <i className="ac-dot" aria-label="超额" /> : null}
                  </span>
                  <Meter used={item.storageBytes} limit={item.storageLimit} />
                </span>
                <span className="ac-item__side">
                  <small>{item.siteRole === "admin" ? "管理员" : "用户"}{item.hasGithub ? " · GH" : ""}</small>
                  <small className="ac-num">{formatRelativeTime(item.lastActiveAt)}</small>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>

      <div className="ac-ins">
        {current ? (
          <UserInspector
            user={current}
            me={me?.id === current.id}
            busy={busy}
            edit={edit}
            setEdit={setEdit}
            reloadKey={detailTick}
            onBack={onBack}
            onOpenTeam={onOpenTeam}
            onRole={(role) => void patchUser(current, { siteRole: role }, "角色已更新。")}
            onSave={(kind, value) => void saveLimit(current, kind, value)}
            onRevokeSessions={() => revokeSessions(current)}
            onResetPassword={() => resetPassword(current)}
            onToggleDisabled={() => toggleDisabled(current)}
          />
        ) : (
          <div className="ac-empty"><p>从左侧选择一个用户查看画像与治理操作。</p></div>
        )}
      </div>

      {createOpen ? (
        <CreateUserModal
          onClose={() => setCreateOpen(false)}
          onCreated={(created, tempPassword) => {
            setCreateOpen(false);
            void load();
            onSelect(created.id);
            if (tempPassword) {
              setSecretReveal({
                title: "用户已创建",
                handle: created.handle,
                value: tempPassword,
                hint: "已为该账号生成随机临时密码，请复制并私下告知用户。关闭窗口后无法再次查看。",
              });
            } else {
              toast(`已创建用户 @${created.handle}。`);
            }
          }}
        />
      ) : null}

      {secretReveal ? (
        <SecretRevealBox
          title={secretReveal.title}
          handle={secretReveal.handle}
          secretValue={secretReveal.value}
          hint={secretReveal.hint}
          onClose={() => setSecretReveal(null)}
        />
      ) : null}
    </div>
  );
}

function CreateUserModal({ onClose, onCreated }: {
  onClose(): void;
  onCreated(user: AdminUser, tempPassword?: string): void;
}) {
  const [handle, setHandle] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [siteRole, setSiteRole] = useState<"user" | "admin">("user");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setSaving(true);
    try {
      const body: Record<string, unknown> = {
        handle: handle.trim(),
        displayName: (displayName.trim() || handle.trim()),
        siteRole,
      };
      if (password.trim()) body.password = password;
      const res = await api<{ user: AdminUser; tempPassword?: string }>("/api/admin/users", {
        method: "POST",
        body: JSON.stringify(body),
      });
      onCreated(res.user, res.tempPassword);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="ac-confirm-scrim" role="presentation" onClick={() => !saving && onClose()}>
      <form className="ac-confirm ac-modal-form" role="dialog" aria-modal="true" aria-label="新建用户" onClick={(e) => e.stopPropagation()} onSubmit={(e) => void submit(e)}>
        <h2><UserPlus size={16} /> 新建站点用户</h2>
        <p className="ac-muted">适用于关闭公开注册后由管理员手动开通账号。留空密码将自动生成高强度临时密码。</p>
        <div className="ac-form-grid">
          <label className="ac-form-field">
            <span>用户名（handle）</span>
            <input className="ac-input" required placeholder="alice" value={handle} onChange={(e) => setHandle(e.target.value)} autoFocus />
          </label>
          <label className="ac-form-field">
            <span>显示名称</span>
            <input className="ac-input" placeholder="留空默认同用户名" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
          </label>
          <label className="ac-form-field">
            <span>初始密码（可选，至少 10 位）</span>
            <input className="ac-input" type="password" placeholder="留空自动生成随机密码" value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
          <label className="ac-form-field">
            <span>站点角色</span>
            <Select
              value={siteRole}
              aria-label="新建用户站点角色"
              onValueChange={(v) => setSiteRole(v as "user" | "admin")}
              options={[{ value: "user", label: "普通用户" }, { value: "admin", label: "站点管理员" }]}
            />
          </label>
        </div>
        {error ? <p className="ac-error">{error}</p> : null}
        <div className="ac-confirm__actions">
          <button type="button" className="btn" disabled={saving} onClick={onClose}>取消</button>
          <button type="submit" className="btn btn--primary" disabled={saving || !handle.trim()}>{saving ? "创建中…" : "创建用户"}</button>
        </div>
      </form>
    </div>
  );
}

function UserInspector({ user, me, busy, edit, setEdit, reloadKey, onBack, onOpenTeam, onRole, onSave, onRevokeSessions, onResetPassword, onToggleDisabled }: {
  user: AdminUser;
  me: boolean;
  busy: boolean;
  edit: LimitEdit;
  setEdit(edit: LimitEdit): void;
  reloadKey: number;
  onBack(): void;
  onOpenTeam(spaceId: string): void;
  onRole(role: "admin" | "user"): void;
  onSave(kind: "storage" | "teams", value: number | null): void;
  onRevokeSessions(): void;
  onResetPassword(): void;
  onToggleDisabled(): void;
}) {
  const [detail, setDetail] = useState<AdminUserDetail | null>(null);
  const [detailError, setDetailError] = useState("");

  useEffect(() => {
    let cancelled = false;
    setDetailError("");
    void api<AdminUserDetail>(`/api/admin/users/${encodeURIComponent(user.id)}`)
      .then((next) => { if (!cancelled) setDetail(next); })
      .catch((reason) => { if (!cancelled) setDetailError(errorMessage(reason)); });
    return () => { cancelled = true; };
  }, [user.id, reloadKey]);

  const u = detail?.user ?? user;
  const authWays = [
    u.hasPassword ? "密码" : null,
    u.hasGithub ? `GitHub (@${u.githubLogin ?? ""})` : null,
  ].filter(Boolean).join(" + ") || "未设凭据";

  return (
    <div className="ac-ins__inner ac-ins__inner--wide">
      <button type="button" className="btn ac-ins__back" onClick={onBack}><ArrowLeft size={15} />用户列表</button>
      <header className="ac-head">
        <ProfileAvatar src={u.avatarUrl} name={personName(u)} size={46} />
        <div className="ac-head__body">
          <div className="ac-head__title-row">
            <h2>{personName(u)}{me ? "（我）" : ""}</h2>
            {u.disabled ? (
              <span className="ac-pill ac-pill--danger"><Ban size={12} /> 已停用</span>
            ) : (
              <span className="ac-pill ac-pill--ok"><CheckCircle2 size={12} /> 正常</span>
            )}
            {u.siteRole === "admin" ? <span className="ac-pill ac-pill--neutral"><ShieldCheck size={12} /> 管理员</span> : null}
          </div>
          <p className="ac-muted">@{u.handle} · 注册于 {formatDate(u.createdAt)}{u.disabledAt ? ` · 停用于 ${formatDateTime(u.disabledAt)}` : ""}</p>
        </div>
      </header>

      {/* Activity & Identity summary cards */}
      <div className="ac-mini-grid">
        <div className="ac-mini-card">
          <span>最近登录</span>
          <strong title={formatDateTime(u.lastLoginAt)}>{formatRelativeTime(u.lastLoginAt)}</strong>
          <small className="ac-muted">{u.lastLoginAt ? formatDateTime(u.lastLoginAt) : "尚无登录记录"}</small>
        </div>
        <div className="ac-mini-card">
          <span>最近活跃</span>
          <strong title={formatDateTime(u.lastActiveAt)}>{formatRelativeTime(u.lastActiveAt)}</strong>
          <small className="ac-muted">{u.lastActiveAt ? formatDateTime(u.lastActiveAt) : "尚无活跃记录"}</small>
        </div>
        <div className="ac-mini-card">
          <span>登录方式</span>
          <strong>{authWays}</strong>
          <small className="ac-muted">活跃会话 {u.activeSessions} · 令牌 {u.tokenCount}</small>
        </div>
        <div className="ac-mini-card">
          <span>个人资产</span>
          <strong className="ac-num">{detail ? detail.assets.documents + detail.assets.databases + detail.assets.apps : u.pageCount} 页</strong>
          <small className="ac-muted">
            闪念 {detail ? detail.assets.memos : u.memoCount} · 待办 {detail ? detail.assets.todosActive + detail.assets.todosCompleted : u.todoCount} · 附件 {detail ? detail.assets.files : u.fileCount}
          </small>
        </div>
      </div>

      {/* Role & Quotas (keeps existing DOM contract for UC-16 tests) */}
      <dl className="ac-fields">
        <div className="ac-field">
          <dt>站点角色</dt>
          <dd>
            <Select
              value={u.siteRole}
              disabled={busy}
              aria-label="站点角色"
              onValueChange={(role) => onRole(role as "admin" | "user")}
              options={[{ value: "user", label: "用户" }, { value: "admin", label: "管理员" }]}
            />
            <span className="ac-muted">至少保留一名活跃管理员。</span>
          </dd>
        </div>
        <div className="ac-field">
          <dt>存储限额 <small className="ac-src">{u.storageSource === "custom" ? "单独设置" : "默认"}</small></dt>
          <dd>
            <Meter used={u.storageBytes} limit={u.storageLimit} />
            <OverBadge bytes={u.storageOver} />
            <button
              type="button"
              className="btn btn--outline"
              disabled={busy || Boolean(edit)}
              onClick={() => setEdit({ kind: "storage", input: String(Math.round(u.storageLimit / 1e8) / 10) })}
            >
              调整
            </button>
            {edit?.kind === "storage" ? (
              <LimitEditor edit={edit} setEdit={setEdit} used={u.storageBytes} source={u.storageSource} unit="GB" busy={busy} onSave={(value) => onSave("storage", value)} />
            ) : null}
          </dd>
        </div>
        <div className="ac-field">
          <dt>团队创建上限 <small className="ac-src">{u.teamLimitSource === "custom" ? "单独设置" : "默认"}</small></dt>
          <dd>
            <span className="ac-teams-line">
              已拥有 {u.teamCount} 个 · 上限 {u.teamLimit} 个
              {u.teamCount > u.teamLimit ? <span className="ac-over"><AlertTriangle size={12} /> 超额 {u.teamCount - u.teamLimit} 个</span> : null}
            </span>
            <button
              type="button"
              className="btn btn--outline"
              disabled={busy || Boolean(edit)}
              onClick={() => setEdit({ kind: "teams", input: String(u.teamLimit) })}
            >
              调整
            </button>
            {edit?.kind === "teams" ? (
              <LimitEditor edit={edit} setEdit={setEdit} used={u.teamCount} source={u.teamLimitSource} unit="个" busy={busy} onSave={(value) => onSave("teams", value)} />
            ) : null}
          </dd>
        </div>
        <div className="ac-field">
          <dt>账号治理</dt>
          <dd className="ac-gov-actions">
            <button type="button" className="btn btn--outline" disabled={busy} onClick={onResetPassword}>
              <KeyRound size={14} /> 重置密码
            </button>
            <button type="button" className="btn btn--outline" disabled={busy} onClick={onRevokeSessions}>
              <LogOut size={14} /> 强制下线
            </button>
            {!me ? (
              <button
                type="button"
                className={u.disabled ? "btn btn--outline" : "btn btn--outline ac-btn-danger"}
                disabled={busy}
                onClick={onToggleDisabled}
              >
                <Ban size={14} /> {u.disabled ? "恢复账号" : "停用账号"}
              </button>
            ) : null}
          </dd>
        </div>
      </dl>

      {detailError ? <p className="ac-error">{detailError}</p> : null}

      {detail ? (
        <div className="ac-detail-sections">
          {/* Asset detail strip */}
          <section className="ac-subpanel ac-subpanel--full">
            <h4>资产明细</h4>
            <div className="ac-stat-inline">
              <span>文档 <strong className="ac-num">{detail.assets.documents}</strong></span>
              <span>Database <strong className="ac-num">{detail.assets.databases}</strong></span>
              <span>HTML 应用 <strong className="ac-num">{detail.assets.apps}</strong></span>
              <span>闪念 <strong className="ac-num">{detail.assets.memos}</strong></span>
              <span>待办 <strong className="ac-num">{detail.assets.todosActive}/{detail.assets.todosActive + detail.assets.todosCompleted}</strong></span>
              <span>公开分享 <strong className="ac-num">{detail.assets.shares}</strong></span>
              <span>回收站 <strong className="ac-num">{detail.assets.trashed}</strong></span>
              <span>附件 <strong className="ac-num">{detail.assets.files}（{formatBytes(detail.assets.fileBytes)}）</strong></span>
            </div>
          </section>

          {/* Team memberships */}
          <section className="ac-subpanel">
            <h4>所属团队知识库（{detail.teams.length}）</h4>
            {detail.teams.length ? (
              <ul className="ac-simple-list">
                {detail.teams.map((t) => (
                  <li key={t.spaceId}>
                    <button type="button" className="ac-simple-row ac-simple-row--click" onClick={() => onOpenTeam(t.spaceId)}>
                      <span className="ac-simple-row__main"><BookMarked size={14} /> {t.name}{t.archived ? "（已归档）" : ""}</span>
                      <span className="ac-pill ac-pill--neutral">{ROLE_LABEL[t.role] ?? t.role}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : <p className="ac-muted">未加入任何团队知识库。</p>}
          </section>

          {/* Agent tokens */}
          <section className="ac-subpanel">
            <h4>Agent 与 MCP 令牌（{detail.tokens.length}）</h4>
            {detail.tokens.length ? (
              <ul className="ac-simple-list">
                {detail.tokens.map((tok) => (
                  <li key={tok.id} className="ac-simple-row">
                    <span className="ac-simple-row__main">
                      <strong>{tok.displayName}</strong>
                      <span className="ac-pill ac-pill--neutral">{tok.isMcp ? "MCP" : "API"} · {tok.access === "write" ? "读写" : "只读"}</span>
                      {tok.webhookPausedReason ? <span className="ac-pill ac-pill--danger">Webhook 已暂停</span> : tok.webhookEnabled ? <span className="ac-pill ac-pill--ok">Webhook</span> : null}
                    </span>
                    <span className="ac-muted ac-num">最近调用 {formatRelativeTime(tok.lastUsedAt)}</span>
                  </li>
                ))}
              </ul>
            ) : <p className="ac-muted">尚未签发任何 Agent 或 MCP 令牌。</p>}
          </section>

          {/* Recent login history */}
          <section className="ac-subpanel">
            <h4>最近登录记录（{detail.recentLogins.length}）</h4>
            {detail.recentLogins.length ? (
              <ul className="ac-simple-list">
                {detail.recentLogins.map((ev) => (
                  <li key={ev.id} className="ac-simple-row">
                    <span className="ac-simple-row__main">
                      <span className="ac-pill ac-pill--neutral">{LOGIN_METHOD_LABEL[ev.method] ?? ev.method}</span>
                      <span>{summarizeUserAgent(ev.userAgent)}</span>
                      {ev.ip ? <span className="ac-muted ac-num">{ev.ip}</span> : null}
                    </span>
                    <span className="ac-muted ac-num">{formatDateTime(ev.createdAt)}</span>
                  </li>
                ))}
              </ul>
            ) : <p className="ac-muted">暂无登录历史记录。</p>}
          </section>

          {/* Active sessions */}
          <section className="ac-subpanel">
            <h4>活跃浏览器会话（{detail.sessions.length}）</h4>
            {detail.sessions.length ? (
              <ul className="ac-simple-list">
                {detail.sessions.map((s, idx) => (
                  <li key={`${s.expiresAt}-${idx}`} className="ac-simple-row">
                    <span className="ac-simple-row__main">
                      <span>{summarizeUserAgent(s.userAgent)}</span>
                      <span className="ac-muted">登录 {formatDateTime(s.createdAt)}</span>
                    </span>
                    <span className="ac-muted ac-num">最近活动 {formatRelativeTime(s.lastSeenAt ?? s.createdAt)}</span>
                  </li>
                ))}
              </ul>
            ) : <p className="ac-muted">当前无有效浏览器会话。</p>}
          </section>
        </div>
      ) : null}
    </div>
  );
}
