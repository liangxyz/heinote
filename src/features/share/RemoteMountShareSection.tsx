import { useCallback, useEffect, useState } from "react";
import { Check, Copy, Globe, Plus, RefreshCw, ShieldX, Trash2 } from "lucide-react";
import { ProfileAvatar } from "../../components/ProfileAvatar";
import { copyText } from "../../core/clipboard";
import { api, errorMessage } from "../account/api";
import { remoteMountHostLabel } from "../../platform/remote-mounts";

interface MountLinkState {
  id: string;
  token: string;
  spaceId: string;
  spaceName: string;
  defaultRole: "editor" | "viewer";
  requireApproval: boolean;
  allowAgent: boolean;
  enabled: boolean;
  mountPath: string;
  mountUrl: string;
}

interface MountGrantItem {
  id: string;
  userId: string;
  handle: string;
  displayName: string;
  avatarUrl: string | null;
  peerOrigin: string;
  role: string;
  lastUsedAt: string | null;
}

interface MountJoinRequestItem {
  id: string;
  peerOrigin: string;
  requester: {
    id: string;
    handle: string;
    displayName: string;
    avatarUrl: string | null;
  };
  note: string;
  createdAt: string;
}

interface MountLinkResponse {
  link: MountLinkState | null;
  spaceId: string | null;
  grants: MountGrantItem[];
  pendingRequests: MountJoinRequestItem[];
}

export function RemoteMountShareSection({
  spaceId,
  pageId,
  disabled = false,
  onSpacePromoted,
}: {
  spaceId?: string;
  pageId?: string;
  disabled?: boolean;
  onSpacePromoted?: () => Promise<void> | void;
}) {
  const [data, setData] = useState<MountLinkResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    if (!spaceId && !pageId) return;
    setLoading(true);
    setError("");
    try {
      const qs = new URLSearchParams();
      if (spaceId) qs.set("space", spaceId);
      else if (pageId) qs.set("page", pageId);
      const res = await api<MountLinkResponse>(`/api/v1/mount-links?${qs.toString()}`);
      setData(res);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setLoading(false);
    }
  }, [pageId, spaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  const upsert = async (patch: {
    defaultRole?: "editor" | "viewer";
    requireApproval?: boolean;
    allowAgent?: boolean;
    enabled?: boolean;
    rotateToken?: boolean;
  }) => {
    if (busy || disabled) return;
    setBusy(true);
    setError("");
    try {
      const res = await api<MountLinkResponse & { promoted?: boolean }>("/api/v1/mount-links", {
        method: "POST",
        body: JSON.stringify({
          ...(spaceId ? { spaceId } : { pageId }),
          ...patch,
        }),
      });
      setData(res);
      if (res.promoted) await onSpacePromoted?.();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  const removeLink = async () => {
    if (busy || !data?.link) return;
    setBusy(true);
    setError("");
    try {
      await api(`/api/v1/mount-links/${encodeURIComponent(data.link.id)}`, { method: "DELETE" });
      await load();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  const revokeGrant = async (grantId: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await api(`/api/mount-links/grants/${encodeURIComponent(grantId)}`, { method: "DELETE" });
      await load();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  const resolveRequest = async (requestId: string, decision: "approve" | "reject", role: "editor" | "viewer" = "editor") => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await api(`/api/mount-links/join-requests/${encodeURIComponent(requestId)}/resolve`, {
        method: "POST",
        body: JSON.stringify({ decision, role }),
      });
      await load();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  const copyLink = async () => {
    if (!data?.link?.mountUrl) return;
    try {
      await copyText(data.link.mountUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setError("复制失败，请手动选中链接复制。");
    }
  };

  const link = data?.link;

  return (
    <section className="share-section" aria-label="跨实例挂载协作">
      <div className="share-section__head">
        <div>
          <h2><Globe size={15} aria-hidden="true" />跨实例挂载协作</h2>
          {loading ? (
            <p>读取挂载设置中…</p>
          ) : !link ? (
            <p>开启后，其他小黑笔记实例的用户可通过此链接将该{spaceId ? "空间" : "页面或数据库"}直接挂载到自己的侧边栏参与实时协作，数据始终保存在你的实例中。</p>
          ) : null}
        </div>
        {!link && !loading ? (
          <button
            type="button"
            className="btn share-section__action"
            disabled={busy || disabled}
            onClick={() => void upsert({ defaultRole: "editor", requireApproval: false, enabled: true })}
          >
            <Plus size={14} aria-hidden="true" />生成挂载链接
          </button>
        ) : null}
      </div>

      {!loading && link ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 8 }}>
          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
            <input
              type="text"
              readOnly
              value={link.mountUrl}
              aria-label="跨实例挂载链接"
              onFocus={(event) => event.currentTarget.select()}
              style={{ flex: 1, minWidth: 0, fontSize: 12 }}
            />
            <button type="button" className="btn btn--small" onClick={() => void copyLink()} disabled={busy}>
              {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
              {copied ? "已复制" : "复制"}
            </button>
            <button
              type="button"
              className="btn btn--small"
              title="重置链接（不影响已挂载成员）"
              onClick={() => void upsert({ rotateToken: true })}
              disabled={busy || disabled}
            >
              <RefreshCw size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="btn btn--small"
              title="关闭挂载链接"
              onClick={() => void removeLink()}
              disabled={busy || disabled}
            >
              <Trash2 size={13} aria-hidden="true" />
            </button>
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", gap: 12, fontSize: 12, alignItems: "center" }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <span>默认角色</span>
              <select
                value={link.defaultRole}
                disabled={busy || disabled}
                onChange={(event) => void upsert({ defaultRole: event.target.value as "editor" | "viewer" })}
              >
                <option value="editor">可编辑</option>
                <option value="viewer">仅查看</option>
              </select>
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <input
                type="checkbox"
                checked={link.requireApproval}
                disabled={busy || disabled}
                onChange={(event) => void upsert({ requireApproval: event.target.checked })}
              />
              <span>需要我审批后才可挂载</span>
            </label>
          </div>
        </div>
      ) : null}

      {data && data.pendingRequests.length > 0 ? (
        <div style={{ marginTop: 10 }}>
          <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>待审批的跨实例挂载申请（{data.pendingRequests.length}）</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {data.pendingRequests.map((req) => (
              <div key={req.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "6px 8px", border: "1px solid var(--border)", borderRadius: 6 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                  <ProfileAvatar src={req.requester.avatarUrl} name={req.requester.displayName || req.requester.handle} size={24} />
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 500 }}>{req.requester.displayName} <span style={{ color: "var(--ink-secondary)", fontWeight: 400 }}>· {remoteMountHostLabel(req.peerOrigin)}</span></div>
                    {req.note ? <div style={{ fontSize: 12, color: "var(--ink-secondary)" }}>{req.note}</div> : null}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                  <button type="button" className="btn btn--small btn--primary" disabled={busy} onClick={() => void resolveRequest(req.id, "approve", "editor")}>批准可编辑</button>
                  <button type="button" className="btn btn--small" disabled={busy} onClick={() => void resolveRequest(req.id, "approve", "viewer")}>仅查看</button>
                  <button type="button" className="btn btn--small" disabled={busy} onClick={() => void resolveRequest(req.id, "reject")}>拒绝</button>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {data && data.grants.length > 0 ? (
        <div style={{ marginTop: 10 }}>
          <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>已挂载的外部实例（{data.grants.length}）</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {data.grants.map((grant) => (
              <div key={grant.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "6px 8px", border: "1px solid var(--border)", borderRadius: 6 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                  <ProfileAvatar src={grant.avatarUrl} name={grant.displayName || grant.handle} size={24} />
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 500 }}>
                      {grant.displayName} <span style={{ color: "var(--ink-secondary)", fontWeight: 400 }}>({grant.role === "viewer" ? "仅查看" : "可编辑"})</span>
                    </div>
                    <div style={{ fontSize: 12, color: "var(--ink-secondary)" }}>{grant.peerOrigin}</div>
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn--small"
                  disabled={busy}
                  onClick={() => void revokeGrant(grant.id)}
                  title="立即吊销该远程挂载凭证"
                >
                  <ShieldX size={13} aria-hidden="true" />
                  吊销
                </button>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {error ? <p className="account-error" role="alert" style={{ marginTop: 8 }}>{error}</p> : null}
    </section>
  );
}
