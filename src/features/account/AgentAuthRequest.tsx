import { Laptop } from "lucide-react";
import { useEffect, useState } from "react";
import { AgentMark } from "../../components/AgentMark";
import { syncThemeColor } from "../../platform/pwa";
import { api, errorMessage } from "./api";
import { useSession } from "./AuthGate";

/** UC-41 + ITEM-81: ?auth_request=<id> 打开的独立授权页。认领即绑定，批准即签发。
 *  页面上不显示令牌与 Webhook 密钥——两者只经申请方下一次轮询下发一次。 */

type WebhookEventType =
  | "chat.mention"
  | "chat.message"
  | "database.row.created"
  | "database.row.updated"
  | "memo.created"
  | "todo.created"
  | "todo.completed";

const WEBHOOK_EVENT_LABELS: ReadonlyArray<{ id: WebhookEventType; title: string; desc: string }> = [
  { id: "chat.mention", title: "页面聊天室 @提及与回复", desc: "有人在聊天室 @ 该 Agent 或回复它的消息时通知" },
  { id: "chat.message", title: "页面聊天室全部新消息", desc: "可见页面的聊天室有任意新消息时通知" },
  { id: "database.row.created", title: "数据库新增记录", desc: "可见数据库新增一行记录时通知" },
  { id: "database.row.updated", title: "数据库记录更新", desc: "可见数据库记录的属性或标题变化时通知" },
  { id: "memo.created", title: "新增闪念", desc: "创建新闪念或闪念评论时通知" },
  { id: "todo.created", title: "新增待办", desc: "创建新待办事项时通知" },
  { id: "todo.completed", title: "待办完成", desc: "待办事项被勾选完成时通知" },
];

interface PendingRequest {
  id: string; name: string; displayName?: string;
  avatar?: string | null; avatarData?: string | null;
  requestedScopes?: string[] | null;
  deviceId?: string | null; deviceName?: string | null;
  access: "read" | "write";
  ip: string; createdAt: string; expiresAt: string;
  webhookUrl?: string | null;
  webhookEvents?: WebhookEventType[];
}
interface SpaceOption {
  id: string;
  name: string;
}
type View =
  | { kind: "loading" }
  | { kind: "pending"; request: PendingRequest }
  | { kind: "done"; approved: boolean; name: string; webhookEnabled?: boolean }
  | { kind: "gone"; message: string };

const KNOWN: Array<[RegExp, string]> = [
  [/deepseek/i, "deepseek"], [/claude|anthropic/i, "claude"],
  [/codex|openai|chatgpt|gpt/i, "gpt"], [/gemini|google/i, "gemini"], [/cursor/i, "cursor"],
];
export const presetFor = (name: string) => KNOWN.find(([re]) => re.test(name))?.[1] ?? "";

export const expiresIn = (iso: string) => {
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return "已到期";
  const m = Math.floor(ms / 60_000), s = Math.ceil((ms % 60_000) / 1000);
  return m ? `${m}:${String(s).padStart(2, "0")} 后过期` : `${s} 秒后过期`;
};

/** This page mounts inside AuthGate, outside UiProvider — nothing else writes
 *  data-theme for it. Resolve the member's saved preference the same way
 *  useThemeAttribute does: "system" follows the desk's prefers-color-scheme. */
export function useStandaloneTheme(): void {
  useEffect(() => {
    const root = document.documentElement;
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    let mode = "system";
    const apply = () => {
      const resolved = mode === "light" || mode === "dark" ? mode : (query.matches ? "dark" : "light");
      root.dataset.theme = resolved;
      syncThemeColor(resolved);
    };
    query.addEventListener("change", apply);
    let alive = true;
    api<{ id: string; value: { theme?: string } }[]>("/api/records/personal/workspace_settings")
      .then((rows) => {
        const saved = rows.find((row) => row.id === "preferences")?.value.theme;
        if (alive && (saved === "light" || saved === "dark" || saved === "system")) { mode = saved; apply(); }
      })
      .catch(() => undefined);
    apply();
    return () => { alive = false; query.removeEventListener("change", apply); };
  }, []);
}

export function AgentAuthRequest({ requestId, leave }: { requestId: string; leave: () => void }) {
  const { user, logout } = useSession();
  const [view, setView] = useState<View>({ kind: "loading" });
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [webhookEnabled, setWebhookEnabled] = useState(true);
  const [webhookEvents, setWebhookEvents] = useState<WebhookEventType[]>(["chat.mention"]);
  const [webhookSharedTrigger, setWebhookSharedTrigger] = useState(true);
  const [spaces, setSpaces] = useState<SpaceOption[]>([]);
  const [scopeRestricted, setScopeRestricted] = useState(false);
  const [selectedScopes, setSelectedScopes] = useState<string[]>([]);

  useStandaloneTheme();

  useEffect(() => {
    api<SpaceOption[]>("/api/spaces")
      .then((list) => setSpaces(Array.isArray(list) ? list : []))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    api<{ request: PendingRequest; status: string }>(`/api/auth/requests/${encodeURIComponent(requestId)}/claim`, { method: "POST" })
      .then(({ request, status }) => {
        if (status === "pending") {
          setWebhookEnabled(Boolean(request.webhookUrl));
          setWebhookEvents(request.webhookEvents?.length ? request.webhookEvents : ["chat.mention"]);
          setWebhookSharedTrigger(true);
          if (request.requestedScopes && request.requestedScopes.length > 0) {
            setScopeRestricted(true);
            setSelectedScopes(request.requestedScopes);
          } else {
            setScopeRestricted(false);
            setSelectedScopes(["personal"]);
          }
          setView({ kind: "pending", request });
        } else {
          setView({ kind: "gone", message: "这个链接已被处理。" });
        }
      })
      .catch((reason) => setView({ kind: "gone", message: errorMessage(reason) }));
  }, [requestId]);

  const toggleScope = (scopeId: string) => {
    setSelectedScopes((prev) => (
      prev.includes(scopeId) ? prev.filter((item) => item !== scopeId) : [...prev, scopeId]
    ));
  };

  const toggleWebhookEvent = (evt: WebhookEventType) => {
    setWebhookEvents((prev) => {
      if (prev.includes(evt)) {
        return prev.length > 1 ? prev.filter((item) => item !== evt) : prev;
      }
      return [...prev, evt];
    });
  };

  const resolve = async (approve: boolean) => {
    if (view.kind !== "pending" || busy) return;
    setBusy(approve ? "approve" : "deny");
    try {
      const hasWebhook = Boolean(view.request.webhookUrl);
      const approvePayload: Record<string, unknown> = {};
      if (approve) {
        if (hasWebhook) {
          approvePayload.webhookEnabled = webhookEnabled;
          if (webhookEnabled) {
            approvePayload.webhookEvents = webhookEvents;
            approvePayload.webhookSharedTrigger = webhookSharedTrigger;
          }
        }
        if (scopeRestricted) {
          approvePayload.allowedScopes = selectedScopes;
        }
      }
      const body = approve && Object.keys(approvePayload).length > 0
        ? JSON.stringify(approvePayload)
        : undefined;
      await api(`/api/auth/requests/${encodeURIComponent(requestId)}/${approve ? "approve" : "deny"}`, {
        method: "POST",
        ...(body ? { body } : {}),
      });
      setView({ kind: "done", approved: approve, name: view.request.displayName || view.request.name, webhookEnabled: hasWebhook && webhookEnabled });
    } catch (reason) {
      setView({ kind: "gone", message: errorMessage(reason) });
    } finally { setBusy(null); }
  };

  const req = view.kind === "pending" ? view.request : null;
  const isDeviceAuth = Boolean(req?.deviceId);
  const subjectName = req ? (isDeviceAuth ? (req.deviceName || req.displayName || req.name) : (req.displayName || req.name)) : "";
  const access = req?.access === "read" ? "读" : "写";
  return (
    <main className="agent-auth">
      <section className="agent-auth__card" aria-label={req ? (isDeviceAuth ? `授权设备 ${subjectName} 访问` : `授权 ${subjectName} 访问`) : "授权请求"}>
        <div className="agent-auth__brand"><img src="/brand/heinote-icon.png" width="16" height="16" alt="" />小黑笔记</div>

        {view.kind === "loading" ? <p className="agent-auth__muted">正在核对链接…</p> : null}

        {req ? (
          <>
            <div className="agent-auth__who">
              {isDeviceAuth ? (
                <span className="agent-wb-entity__icon" aria-hidden="true"><Laptop size={18} /></span>
              ) : req.avatarData ? (
                <img src={req.avatarData} width={32} height={32} alt="" style={{ borderRadius: "50%", objectFit: "cover" }} />
              ) : (
                <AgentMark
                  id={req.avatar?.startsWith("preset:") ? req.avatar.slice("preset:".length) : presetFor(subjectName)}
                  name={subjectName}
                  size={32}
                />
              )}
              <div>
                <div className="agent-auth__name">{subjectName}</div>
                <div className="agent-auth__meta">
                  {isDeviceAuth ? `本机设备授权 · ${req.deviceId} · ` : ""}来源 {req.ip} · {expiresIn(req.expiresAt)}
                </div>
              </div>
            </div>
            <h3 className="agent-auth__title">
              {isDeviceAuth ? `授权这台电脑「${subjectName}」${access}权限？` : `授权 ${subjectName} ${access}权限？`}
            </h3>
            <p className="agent-auth__body">
              {isDeviceAuth ? (
                <>
                  批准后，这台电脑可<b>{req.access === "read" ? "读取你的页面" : "读取、创建和修改你的页面"}</b>，本机各 Agent 无需重复审批即可创建或复用持久 Profile 并共享本次权限范围。
                </>
              ) : (
                <>
                  它可以<b>{req.access === "read" ? "读取你的页面" : "读取、创建和修改你的页面"}</b>。身份自称未验证。
                </>
              )}
            </p>
            <div className="agent-auth__webhook">
              <label className="agent-auth__wh-toggle">
                <input
                  type="checkbox"
                  checked={scopeRestricted}
                  disabled={Boolean(busy)}
                  onChange={(e) => setScopeRestricted(e.target.checked)}
                />
                <span>限制可访问空间（空间白名单）</span>
              </label>
              {scopeRestricted ? (
                <div className="agent-auth__wh-opts">
                  <label className="agent-auth__wh-opt">
                    <input
                      type="checkbox"
                      checked={selectedScopes.includes("personal")}
                      disabled={Boolean(busy)}
                      onChange={() => toggleScope("personal")}
                    />
                    <span><strong>个人空间</strong><small>允许访问个人笔记、闪念与待办</small></span>
                  </label>
                  {spaces.map((sp) => (
                    <label key={sp.id} className="agent-auth__wh-opt">
                      <input
                        type="checkbox"
                        checked={selectedScopes.includes(sp.id)}
                        disabled={Boolean(busy)}
                        onChange={() => toggleScope(sp.id)}
                      />
                      <span><strong>{sp.name}</strong><small>{sp.id}</small></span>
                    </label>
                  ))}
                </div>
              ) : null}
            </div>
            {req.webhookUrl ? (
              <div className="agent-auth__webhook">
                <label className="agent-auth__wh-toggle">
                  <input
                    type="checkbox"
                    checked={webhookEnabled}
                    disabled={Boolean(busy)}
                    onChange={(e) => setWebhookEnabled(e.target.checked)}
                  />
                  <span>同时启用 Webhook 主动通知</span>
                </label>
                <div className="agent-auth__wh-url" title={req.webhookUrl}>{req.webhookUrl}</div>
                {webhookEnabled ? (
                  <div className="agent-auth__wh-opts">
                    {WEBHOOK_EVENT_LABELS.map((item) => (
                      <label key={item.id} className="agent-auth__wh-opt">
                        <input
                          type="checkbox"
                          checked={webhookEvents.includes(item.id)}
                          disabled={Boolean(busy) || (webhookEvents.length === 1 && webhookEvents.includes(item.id))}
                          onChange={() => toggleWebhookEvent(item.id)}
                        />
                        <span>
                          <strong>{item.title}</strong>
                          <small>{item.desc}</small>
                        </span>
                      </label>
                    ))}
                    <label className="agent-auth__wh-opt">
                      <input
                        type="checkbox"
                        checked={webhookSharedTrigger}
                        disabled={Boolean(busy)}
                        onChange={(e) => setWebhookSharedTrigger(e.target.checked)}
                      />
                      <span>
                        <strong>允许同空间成员 @ 唤醒</strong>
                        <small>共享空间协作者也可在聊天室 @ 该 Agent</small>
                      </span>
                    </label>
                  </div>
                ) : null}
              </div>
            ) : null}
            <ul className="agent-auth__hint">
              <li>{isDeviceAuth ? "批准后可在「设置 · Agent · 我的电脑」里随时查看本机 Agent 或一键撤销整台设备" : "批准后可在「设置 · 令牌」里随时修改或撤销"}</li>
              <li>{isDeviceAuth ? "仅绑定到此电脑设备 ID，无法被普通 API 令牌或其它设备冒用" : `令牌${req.webhookUrl && webhookEnabled ? "与 Webhook 签名密钥" : ""}只经它的下一次轮询下发一次`}</li>
            </ul>
            <div className="agent-auth__act">
              <button type="button" className="btn btn--danger" disabled={Boolean(busy)} onClick={() => void resolve(false)}>
                {busy === "deny" ? "拒绝中…" : "拒绝"}
              </button>
              <button type="button" className="btn btn--primary agent-auth__approve" disabled={Boolean(busy)} onClick={() => void resolve(true)}>
                {busy === "approve" ? "批准中…" : (isDeviceAuth ? "批准此电脑" : "批准访问")}
              </button>
            </div>
          </>
        ) : null}

        {view.kind === "done" ? (
          <div className="agent-auth__state">
            <h3>{view.approved ? "已授权" : "已拒绝"}</h3>
            <p>
              {view.name} 的下一次轮询
              {view.approved
                ? (view.webhookEnabled ? "会收到它的令牌与 Webhook 签名密钥" : "会收到它的令牌")
                : "只会看到被拒绝"}
              ，这页可以关了。
            </p>
            <button type="button" className="agent-auth__link" onClick={leave}>回到小黑笔记</button>
          </div>
        ) : null}

        {view.kind === "gone" ? (
          <div className="agent-auth__state">
            <h3>这个链接已失效</h3>
            <p>{view.message}回到终端，让 Agent 重新发起。</p>
            <button type="button" className="agent-auth__link" onClick={leave}>回到小黑笔记</button>
          </div>
        ) : null}

        {req ? (
          <footer className="agent-auth__foot">
            <span>以 {user?.displayName ?? user?.handle} 签发</span>
            <button type="button" className="agent-auth__link" onClick={() => void logout()}>切换账号</button>
          </footer>
        ) : null}
      </section>
    </main>
  );
}
