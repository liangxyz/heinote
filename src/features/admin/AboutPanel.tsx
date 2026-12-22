import { AlertTriangle, ArrowUpCircle, CheckCircle2, Code2, ExternalLink, Info, Mail, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useUi } from "../../app/ui-context";
import { checkForAppUpdate } from "../../platform/app-update";
import { api, errorMessage } from "../account/api";
import { ChangelogModal } from "../account/ChangelogModal";
import { DesktopStorageRow } from "./DesktopStorageControl";
import { formatDateTime, type About, type UpdateCheck, type UpdateStatus, type UpdateStep } from "./types";

export function AboutPanel() {
  const [data, setData] = useState<About | null>(null);
  const [error, setError] = useState("");
  const [changelogOpen, setChangelogOpen] = useState(false);
  const load = useCallback(async () => {
    setError("");
    try { setData(await api<About>("/api/admin/about")); }
    catch (reason) { setError(errorMessage(reason)); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  if (error) return <div className="ac-empty"><p>{error}</p><button type="button" className="btn" onClick={() => void load()}>重试</button></div>;
  if (!data) return <div className="ac-empty"><p>载入中…</p></div>;

  return (
    <div className="ac-overview ac-about">
      <div className="ac-grid-2 ac-grid-2--wide">
        <section className="ac-panel">
          <div className="ac-about__head">
            <span className="ac-about__logo"><Info size={22} /></span>
            <div>
              <h3>小黑笔记</h3>
              <p className="ac-muted">自托管的团队笔记与知识库。</p>
            </div>
          </div>
          <dl className="ac-fields ac-fields--compact">
            <div className="ac-field">
              <dt>版本</dt>
              <dd style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <strong className="ac-about__value">{data.version ? `v${data.version}` : "未知"}</strong>
                <button type="button" className="btn btn--outline" style={{ minHeight: 26, padding: "0 9px", fontSize: 12 }} onClick={() => setChangelogOpen(true)}>
                  更新日志
                </button>
              </dd>
            </div>
            <div className="ac-field">
              <dt>代码仓库</dt>
              <dd>
                {data.repository ? <a className="ac-about__link" href={data.repository} target="_blank" rel="noreferrer"><Code2 size={15} /> {data.repository.replace(/^https?:\/\//, "")} <ExternalLink size={13} /></a> : <span className="ac-muted">未在 package.json 中声明。</span>}
              </dd>
            </div>
            {data.contact ? (
              <div className="ac-field">
                <dt>联系邮箱</dt>
                <dd>
                  <a className="ac-about__link" href={`mailto:${data.contact}`}><Mail size={15} /> {data.contact}</a>
                </dd>
              </div>
            ) : null}
            <div className="ac-field">
              <dt>运行环境</dt>
              <dd><span className="ac-muted">Node.js {data.node} · 站点时区 {data.timezone}</span></dd>
            </div>
            <div className="ac-field">
              <dt>服务启动于</dt>
              <dd><span className="ac-muted">{formatDateTime(data.startedAt)}</span></dd>
            </div>
            <DesktopStorageRow variant="field" onChanged={() => void load()} />
          </dl>
        </section>
        <UpdateCard data={data} />
      </div>
      <p className="ac-muted ac-about__foot">包标识 {data.name} · 反馈问题请前往仓库提交 Issue{data.contact ? "，或通过上方邮箱联系。" : "。"}</p>
      <ChangelogModal
        open={changelogOpen}
        mode="history"
        currentVersion={data.version}
        onClose={() => setChangelogOpen(false)}
      />
    </div>
  );
}

const STEP_LABEL: Record<UpdateStep, string> = {
  download: "下载产物", verify: "校验完整性", unpack: "解包", install: "安装依赖",
  switch: "切换版本", restart: "重启服务", check: "健康检查",
};
const STEP_ORDER = Object.keys(STEP_LABEL) as UpdateStep[];

function UpdateCard({ data }: { data: About }) {
  const [check, setCheck] = useState<UpdateCheck | null>(null);
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const { toast } = useUi();

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let prevStatus: UpdateStatus["status"] | undefined;
    const poll = async () => {
      try {
        const next = await api<UpdateStatus>("/api/admin/update-status");
        if (!stopped) {
          setStatus(next);
          if (prevStatus === "running" && next.status === "applied") {
            void checkForAppUpdate({ force: true, checkSw: true });
          }
          prevStatus = next.status;
        }
        if (next.status === "running" && !stopped) timer = setTimeout(poll, 2000);
      } catch {
        if (!stopped) timer = setTimeout(poll, 2500);
      }
    };
    void poll();
    return () => { stopped = true; if (timer) clearTimeout(timer); };
  }, []);

  const doCheck = useCallback(async () => {
    setChecking(true); setError("");
    try { setCheck(await api<UpdateCheck>("/api/admin/update-check")); }
    catch (reason) { setCheck(null); setError(errorMessage(reason)); }
    finally { setChecking(false); }
  }, []);

  const apply = useCallback(async () => {
    try {
      const state = await api<UpdateStatus>("/api/admin/update-apply", { method: "POST" });
      setStatus(state);
      toast(`正在更新到 ${state.version}，服务会短暂重启…`);
    } catch (reason) { setError(errorMessage(reason)); }
  }, [toast]);

  const running = status?.status === "running";
  const stepIndex = status?.step ? STEP_ORDER.indexOf(status.step) : -1;
  const progress = running ? Math.round(((stepIndex >= 0 ? stepIndex + 1 : 1) / STEP_ORDER.length) * 100) : 0;
  const releaseUrl = check?.tag ? `${data.repository}/releases/tag/${check.tag}` : null;

  return (
    <section className="ac-panel ac-update">
      <div className="ac-panel__hd">
        <h3>版本更新</h3>
        <span className="ac-muted ac-num">当前 {data.version ? `v${data.version}` : "未知"}</span>
      </div>
      <div className="ac-update__body">
        {running ? (
          <>
            <p className="ac-update__line"><span className="spinner" aria-hidden="true" />正在更新到 {status?.version} · {status?.step ? STEP_LABEL[status.step] : "准备中"}，服务会短暂不可用。</p>
            <div className="ac-update__bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}><span style={{ width: `${Math.max(8, progress)}%` }} /></div>
          </>
        ) : null}
        {!running && status?.status === "failed" ? <p className="ac-update__line ac-update__line--error"><AlertTriangle size={15} aria-hidden="true" />上次更新在「{status?.step ? STEP_LABEL[status.step] : "未知阶段"}」阶段失败：{status?.error || "原因未知"}</p> : null}
        {!running && status?.status === "applied" ? <p className="ac-update__line ac-update__line--ok"><CheckCircle2 size={15} aria-hidden="true" />已更新到 {status?.version}。</p> : null}
        {!running && check ? (
          check.newer ? (
            <p className="ac-update__line ac-update__line--release">
              <ArrowUpCircle size={15} aria-hidden="true" />
              <span className="ac-update__text">发现新版本 <strong className="ac-about__value">{check.tag}</strong>{check.notes ? ` · ${check.notes.split("\n")[0].slice(0, 120)}` : ""}</span>
            </p>
          ) : <p className="ac-update__line ac-update__line--ok"><CheckCircle2 size={15} aria-hidden="true" />已是最新版本（{check.tag}）</p>
        ) : null}
        {!running && error ? <p className="ac-update__line ac-update__line--error"><AlertTriangle size={15} aria-hidden="true" />{error}</p> : null}
        {!running && !check && !error && (!status || status.status === "idle") ? (
          <p className="ac-muted" style={{ margin: 0 }}>检查并应用来自官方仓库的最新正式发布包，支持一键自动升级。</p>
        ) : null}
        {!running ? (
          <div className="ac-update__actions">
            {check?.newer ? (
              check.asset
                ? <button type="button" className="btn btn--primary" onClick={() => void apply()}>更新到 {check.tag}</button>
                : <a className="ac-about__link ac-update__manual" href={releaseUrl ?? data.repository} target="_blank" rel="noreferrer">手动升级 <ExternalLink size={13} /></a>
            ) : null}
            <button type="button" className="btn btn--outline" disabled={checking} onClick={() => void doCheck()}>
              <RefreshCw size={14} aria-hidden="true" className={checking ? "spin" : undefined} />{checking ? "检查中…" : check || error ? "重新检查" : "检查更新"}
            </button>
          </div>
        ) : null}
      </div>
    </section>
  );
}
