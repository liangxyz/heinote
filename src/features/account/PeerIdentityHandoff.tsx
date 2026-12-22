import { useEffect, useState, type FormEvent } from "react";
import { Globe, LoaderCircle } from "lucide-react";
import { ProfileAvatar } from "../../components/ProfileAvatar";
import { api, errorMessage } from "./api";
import { useSession } from "./AuthGate";
import { useStandaloneTheme } from "./AgentAuthRequest";

const LAST_PEER_KEY = "heinote:last_peer_origin";

function readLastPeerUrl(): string {
  try {
    return window.localStorage.getItem(LAST_PEER_KEY) ?? "";
  } catch {
    return "";
  }
}

function saveLastPeerUrl(value: string): void {
  try {
    window.localStorage.setItem(LAST_PEER_KEY, value);
  } catch { /* ignore */ }
}

export interface PeerHandoffParams {
  aud: string;
  nonce: string;
  returnTo: string;
  mode?: "login" | "mount";
}

/** Instance A confirmation screen (`/?peer_handoff=1&aud=...&nonce=...&return_to=...`).
 *  Requires an explicit user click before signing a short-lived Ed25519 assertion. */
export function PeerIdentityHandoff({ params, leave }: { params: PeerHandoffParams; leave: () => void }) {
  const { user, logout } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useStandaloneTheme();

  const approve = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const reply = await api<{ redirectUrl: string }>("/api/auth/peer/sign", {
        method: "POST",
        body: JSON.stringify({
          aud: params.aud,
          nonce: params.nonce,
          returnTo: params.returnTo,
        }),
      });
      window.location.assign(reply.redirectUrl);
    } catch (reason) {
      setError(errorMessage(reason));
      setBusy(false);
    }
  };

  return (
    <main className="agent-auth">
      <section className="agent-auth__card" aria-label={`使用小黑笔记身份登录 ${params.aud}`}>
        <div className="agent-auth__brand"><img src="/brand/heinote-icon.png" width="16" height="16" alt="" />小黑笔记</div>
        {user ? (
          <div className="agent-auth__who">
            <ProfileAvatar src={user.avatarUrl} name={user.displayName || user.handle} size={32} />
            <div>
              <div className="agent-auth__name">{user.displayName || user.handle}</div>
              <div className="agent-auth__meta">@{user.handle}</div>
            </div>
          </div>
        ) : null}
        <h3 className="agent-auth__title">
          {params.mode === "mount" ? "授权你的小黑身份用于挂载外部协作空间？" : "使用你的小黑身份登录到对方实例？"}
        </h3>
        <p className="agent-auth__body">
          目标站点：<b>{params.aud}</b>。确认后，本实例会用你的 Ed25519 身份密钥签发一次性短时凭证，并将你的账号名、昵称与头像带入对方站点（无需共享密码，也不会建立实例间后端连接）。
        </p>
        {error ? <p className="account-error" role="alert">{error}</p> : null}
        <div className="agent-auth__act">
          <button type="button" className="btn" disabled={busy} onClick={leave}>取消</button>
          <button type="button" className="btn btn--primary agent-auth__approve" disabled={busy} onClick={() => void approve()}>
            {busy ? <><LoaderCircle size={15} className="account-gate__progress" aria-hidden="true" />签发中…</> : "允许并继续"}
          </button>
        </div>
        <footer className="agent-auth__foot">
          <span>由当前实例签发身份</span>
          <button type="button" className="agent-auth__link" onClick={() => void logout()}>切换账号</button>
        </footer>
      </section>
    </main>
  );
}

/** Instance B reusable inline form to start cross-instance login with user's Instance A URL. */
export function PeerLoginBox({
  authRequest,
  oauthRequest,
  shareJoin,
  disabled,
  label = "使用我的小黑笔记实例登录",
  onBeforeRedirect,
}: {
  authRequest?: string | null;
  oauthRequest?: string | null;
  shareJoin?: string | null;
  disabled?: boolean;
  label?: string;
  onBeforeRedirect?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [peerUrl, setPeerUrl] = useState(() => readLastPeerUrl());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setPeerUrl((current) => current || readLastPeerUrl());
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || disabled) return;
    const trimmed = peerUrl.trim();
    if (!trimmed) {
      setError("请输入你的小黑笔记实例地址，例如 http://127.0.0.1:3000 或 https://notes.example.com");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
      saveLastPeerUrl(normalized);
      onBeforeRedirect?.();
      const reply = await api<{ redirectUrl: string }>("/api/auth/peer/start", {
        method: "POST",
        body: JSON.stringify({
          peerUrl: normalized,
          ...(authRequest ? { authRequest } : {}),
          ...(oauthRequest ? { oauthRequest } : {}),
          ...(shareJoin ? { shareJoin } : {}),
        }),
      });
      window.location.assign(reply.redirectUrl);
    } catch (reason) {
      setError(errorMessage(reason));
      setBusy(false);
    }
  };

  if (!expanded) {
    return (
      <button
        type="button"
        className="btn account-gate__github"
        disabled={disabled || busy}
        onClick={() => setExpanded(true)}
      >
        <Globe size={16} aria-hidden="true" />
        {label}
      </button>
    );
  }

  return (
    <form className="account-form" onSubmit={(event) => void submit(event)} style={{ marginTop: 10 }}>
      <label className="account-field">
        我的小黑笔记实例地址
        <input
          name="peerUrl"
          type="url"
          placeholder="http://127.0.0.1:3000 或 https://my.heinote.site"
          value={peerUrl}
          onChange={(e) => { setPeerUrl(e.target.value); setError(""); }}
          disabled={disabled || busy}
          required
          autoFocus
        />
        <small className="account-hint">将跳转至你的实例一键确认，不会向本站泄露密码</small>
      </label>
      {error ? <p className="account-error" role="alert">{error}</p> : null}
      <div style={{ display: "flex", gap: 8 }}>
        <button type="button" className="btn" disabled={busy} onClick={() => { setExpanded(false); setError(""); }}>
          取消
        </button>
        <button type="submit" className="btn btn--primary" style={{ flex: 1 }} disabled={disabled || busy}>
          {busy ? <><LoaderCircle size={15} className="account-gate__progress" aria-hidden="true" />跳转中…</> : "前往我的实例确认"}
        </button>
      </div>
    </form>
  );
}
