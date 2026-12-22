import { Archive, ArrowLeft, ArrowRightLeft, BookMarked, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ProfileAvatar } from "../../components/ProfileAvatar";
import { Select } from "../../components/Select";
import { useUi } from "../../app/ui-context";
import { api, ApiError, errorMessage } from "../account/api";
import { LimitEditor, Meter, OverBadge, ROLE_LABEL, useBusy, type ConfirmState, type LimitEdit } from "./shared";
import { formatBytes, formatDate, formatRelativeTime, type AdminTeam, type AdminTeamDetail, type AdminUser } from "./types";

type TeamFilter = "all" | "active" | "archived" | "over";
type TeamSort = "name" | "storage" | "members" | "activity";

export function TeamsPanel({ selected, onSelect, onBack, onOpenUser, onConfirm }: {
  selected: string | null;
  onSelect(id: string): void;
  onBack(): void;
  onOpenUser(userId: string): void;
  onConfirm(state: ConfirmState | null): void;
}) {
  const { toast } = useUi();
  const [items, setItems] = useState<AdminTeam[]>([]);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<TeamFilter>("all");
  const [sort, setSort] = useState<TeamSort>("name");
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [edit, setEdit] = useState<LimitEdit>(null);
  const [detail, setDetail] = useState<AdminTeamDetail | null>(null);
  const [detailTick, setDetailTick] = useState(0);
  const [transferTarget, setTransferTarget] = useState("");
  const { busy, run } = useBusy();

  const load = useCallback(async () => {
    setError("");
    try {
      const [teamList, userList] = await Promise.all([
        api<AdminTeam[]>("/api/admin/teams"),
        api<AdminUser[]>("/api/admin/users"),
      ]);
      setItems(teamList);
      setUsers(userList);
      setLoaded(true);
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = items.filter((item) => {
      if (q && !item.name.toLowerCase().includes(q) && !item.ownerName.toLowerCase().includes(q) && !item.ownerHandle.toLowerCase().includes(q)) {
        return false;
      }
      if (filter === "active") return !item.archived;
      if (filter === "archived") return item.archived;
      if (filter === "over") return item.storageOver > 0;
      return true;
    });
    const ts = (iso: string | null) => (iso ? Date.parse(iso) || 0 : 0);
    return [...filtered].sort((a, b) => {
      if (sort === "storage") return b.storageBytes - a.storageBytes || a.name.localeCompare(b.name);
      if (sort === "members") return b.memberCount - a.memberCount || a.name.localeCompare(b.name);
      if (sort === "activity") return ts(b.lastActivityAt) - ts(a.lastActivityAt) || a.name.localeCompare(b.name);
      return a.name.localeCompare(b.name);
    });
  }, [items, query, filter, sort]);

  const current = items.find((item) => item.spaceId === selected) ?? null;
  const currentSpaceId = current?.spaceId ?? null;

  useEffect(() => {
    if (!currentSpaceId) { setDetail(null); return; }
    let cancelled = false;
    setTransferTarget("");
    void api<AdminTeamDetail>(`/api/admin/teams/${encodeURIComponent(currentSpaceId)}`)
      .then((next) => { if (!cancelled) setDetail(next); })
      .catch(() => { /* fallback to list item */ });
    return () => { cancelled = true; };
  }, [currentSpaceId, detailTick]);

  const saveLimit = (target: AdminTeam, value: number | null) => run(async () => {
    const updated = await api<AdminTeam>(`/api/admin/teams/${encodeURIComponent(target.spaceId)}/limits`, {
      method: "PATCH",
      body: JSON.stringify({ storageLimit: value, base: { storageLimit: target.storageSource === "custom" ? target.storageLimit : null } }),
    });
    setItems((list) => list.map((item) => item.spaceId === target.spaceId ? { ...item, ...updated } : item));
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

  const toggleArchive = (target: AdminTeam) => {
    const nextArchived = !target.archived;
    onConfirm({
      title: nextArchived ? `归档知识库「${target.name}」？` : `恢复知识库「${target.name}」？`,
      body: nextArchived
        ? "归档后该知识库将转为只读状态，成员仍可查看内容，但不能编辑或邀请新成员。"
        : "恢复后该知识库将重新允许编辑与邀请成员。",
      confirmLabel: nextArchived ? "确认归档" : "确认恢复",
      run: async () => {
        const updated = await api<AdminTeam>(`/api/admin/teams/${encodeURIComponent(target.spaceId)}`, {
          method: "PATCH",
          body: JSON.stringify({ archived: nextArchived }),
        });
        setItems((list) => list.map((item) => item.spaceId === target.spaceId ? { ...item, ...updated } : item));
        setDetailTick((n) => n + 1);
        toast(nextArchived ? "知识库已归档。" : "知识库已恢复活跃。");
      },
    });
  };

  const transferOwner = (target: AdminTeam, newOwnerId: string) => {
    const candidate = users.find((u) => u.id === newOwnerId);
    if (!candidate) return;
    onConfirm({
      title: `将「${target.name}」转让给 @${candidate.handle}？`,
      body: `转让后 ${candidate.displayName} (@${candidate.handle}) 将成为该团队知识库的所有者，原所有者将降为知识库管理员。`,
      confirmLabel: "确认转让",
      run: async () => {
        const updated = await api<AdminTeam>(`/api/admin/teams/${encodeURIComponent(target.spaceId)}`, {
          method: "PATCH",
          body: JSON.stringify({ ownerId: newOwnerId }),
        });
        setItems((list) => list.map((item) => item.spaceId === target.spaceId ? { ...item, ...updated } : item));
        setDetailTick((n) => n + 1);
        setTransferTarget("");
        toast(`已转让给 @${candidate.handle}。`);
      },
    });
  };

  const transferCandidates = useMemo(() => {
    if (!current) return [];
    return users
      .filter((u) => !u.disabled && u.id !== current.ownerId)
      .map((u) => ({ value: u.id, label: `${u.displayName} (@${u.handle})` }));
  }, [users, current]);

  return (
    <div className="ac-split">
      <div className="ac-list" role="list" aria-label="团队知识库">
        <div className="ac-list__head">
          <div className="ac-list__tools">
            <label className="ac-search">
              <Search size={14} />
              <input value={query} placeholder="搜索知识库或所有者" onChange={(event) => setQuery(event.target.value)} />
            </label>
          </div>
          <div className="ac-list__filters">
            <div className="ac-chips" role="group" aria-label="筛选知识库">
              {([
                { id: "all", label: "全部" },
                { id: "active", label: "使用中" },
                { id: "archived", label: "已归档" },
                { id: "over", label: "超额" },
              ] as const).map((opt) => (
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
              <span className="ac-muted">{visible.length} 项</span>
              <Select
                value={sort}
                aria-label="知识库排序"
                onValueChange={(v) => setSort(v as TeamSort)}
                options={[
                  { value: "name", label: "按名称" },
                  { value: "storage", label: "按存储占用" },
                  { value: "members", label: "按成员数" },
                  { value: "activity", label: "按最近更新" },
                ]}
              />
            </div>
          </div>
        </div>

        {error ? <div className="ac-empty"><p>{error}</p><button type="button" className="btn" onClick={() => void load()}>重试</button></div> : null}
        {!loaded && !error ? <div className="ac-empty"><p>载入中…</p></div> : null}
        {loaded && !visible.length ? <div className="ac-empty"><p>{query || filter !== "all" ? "没有匹配的知识库。" : "暂无团队知识库。"}</p></div> : null}
        <ul>
          {visible.map((item) => (
            <li key={item.spaceId}>
              <button
                type="button"
                className={item.spaceId === selected ? "ac-item ac-item--on" : "ac-item"}
                aria-current={item.spaceId === selected || undefined}
                onClick={() => { onSelect(item.spaceId); setEdit(null); }}
              >
                <span className="ac-item__icon"><BookMarked size={18} /></span>
                <span className="ac-item__main">
                  <span className="ac-item__name">{item.name}{item.storageOver > 0 ? <i className="ac-dot" aria-label="超额" /> : null}</span>
                  <Meter used={item.storageBytes} limit={item.storageLimit} />
                </span>
                <span className="ac-item__side">
                  <small>{item.archived ? "已归档" : "使用中"}</small>
                  <small>{item.memberCount} 名成员</small>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>

      <div className="ac-ins">
        {current ? (
          <div className="ac-ins__inner ac-ins__inner--wide">
            <button type="button" className="btn ac-ins__back" onClick={onBack}><ArrowLeft size={15} />知识库列表</button>
            <header className="ac-head">
              <span className="ac-item__icon ac-item__icon--lg"><BookMarked size={22} /></span>
              <div className="ac-head__body">
                <div className="ac-head__title-row">
                  <h2>{current.name}</h2>
                  <span className={`ac-pill ${current.archived ? "ac-pill--neutral" : "ac-pill--ok"}`}>
                    {current.archived ? "已归档" : "使用中"}
                  </span>
                </div>
                <p className="ac-muted">
                  所有者 {current.ownerName} · {current.memberCount} 名成员 · 创建于 {formatDate(current.createdAt)} · 最近更新 {formatRelativeTime(current.lastActivityAt)}
                </p>
              </div>
            </header>

            {detail ? (
              <div className="ac-mini-grid">
                <div className="ac-mini-card">
                  <span>内容页</span>
                  <strong className="ac-num">{detail.assets.documents + detail.assets.databases + detail.assets.apps}</strong>
                  <small className="ac-muted">文档 {detail.assets.documents} · 数据库 {detail.assets.databases} · 应用 {detail.assets.apps}</small>
                </div>
                <div className="ac-mini-card">
                  <span>附件</span>
                  <strong className="ac-num">{detail.assets.files}</strong>
                  <small className="ac-muted">共 {formatBytes(detail.assets.fileBytes)}</small>
                </div>
                <div className="ac-mini-card">
                  <span>记录与协作</span>
                  <strong className="ac-num">{formatBytes(detail.assets.recordsBytes)}</strong>
                  <small className="ac-muted">分享 {detail.assets.shares} · 聊天 {detail.assets.chatMessages}</small>
                </div>
                <div className="ac-mini-card">
                  <span>回收站</span>
                  <strong className="ac-num">{detail.assets.trashed}</strong>
                  <small className="ac-muted">待清理页面</small>
                </div>
              </div>
            ) : null}

            <dl className="ac-fields">
              <div className="ac-field">
                <dt>存储限额 <small className="ac-src">{current.storageSource === "custom" ? "单独设置" : "默认"}</small></dt>
                <dd>
                  <Meter used={current.storageBytes} limit={current.storageLimit} />
                  <OverBadge bytes={current.storageOver} />
                  <button
                    type="button"
                    className="btn btn--outline"
                    disabled={busy || Boolean(edit)}
                    onClick={() => setEdit({ kind: "storage", input: String(Math.round(current.storageLimit / 1e8) / 10) })}
                  >
                    调整
                  </button>
                  {edit?.kind === "storage" ? (
                    <LimitEditor edit={edit} setEdit={setEdit} used={current.storageBytes} source={current.storageSource} unit="GB" busy={busy} onSave={(value) => void saveLimit(current, value)} />
                  ) : null}
                </dd>
              </div>

              <div className="ac-field">
                <dt>知识库状态</dt>
                <dd>
                  <button type="button" className="btn btn--outline" disabled={busy} onClick={() => toggleArchive(current)}>
                    <Archive size={14} /> {current.archived ? "恢复为活跃" : "归档知识库"}
                  </button>
                  <span className="ac-muted">{current.archived ? "恢复后重新允许编辑。" : "归档后转为只读。"}</span>
                </dd>
              </div>

              <div className="ac-field">
                <dt>转让所有者</dt>
                <dd>
                  {transferCandidates.length ? (
                    <>
                      <Select
                        value={transferTarget}
                        placeholder="选择新所有者"
                        aria-label="选择新所有者"
                        disabled={busy}
                        onValueChange={setTransferTarget}
                        options={transferCandidates}
                      />
                      <button
                        type="button"
                        className="btn btn--outline"
                        disabled={busy || !transferTarget}
                        onClick={() => transferOwner(current, transferTarget)}
                      >
                        <ArrowRightLeft size={14} /> 确认转让
                      </button>
                    </>
                  ) : <span className="ac-muted">暂无其他可接管的活跃用户。</span>}
                </dd>
              </div>
            </dl>

            {detail ? (
              <div className="ac-detail-sections">
                <section className="ac-subpanel ac-subpanel--full">
                  <h4>成员清单（{detail.members.length}）</h4>
                  <ul className="ac-simple-list">
                    {detail.members.map((m) => (
                      <li key={m.userId}>
                        <button type="button" className="ac-simple-row ac-simple-row--click" onClick={() => onOpenUser(m.userId)}>
                          <span className="ac-simple-row__main">
                            <ProfileAvatar src={m.avatarUrl} name={m.displayName || m.handle} size={22} />
                            <span>{m.displayName || m.handle}</span>
                            <span className="ac-muted">@{m.handle}</span>
                            {m.disabled ? <span className="ac-mini-tag ac-mini-tag--danger">已停用</span> : null}
                          </span>
                          <span className="ac-pill ac-pill--neutral">{ROLE_LABEL[m.role] ?? m.role}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="ac-empty"><p>从左侧选择一个知识库查看成员与治理操作。</p></div>
        )}
      </div>
    </div>
  );
}
