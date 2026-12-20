import { AlertTriangle, Bell, ChevronDown, Copy, ImagePlus, Laptop, Pencil, Plus, RefreshCw, RotateCcw, Send, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { AVATAR_PRESETS, AgentMark, TokenAvatar } from "../../components/AgentMark";
import { subscribeAuthRequests, subscribeChatEvents } from "../../collaboration/client";
import { copyText } from "../../core/clipboard";
import { getShareOriginInfo, isLoopbackOrigin } from "../../core/share-origin";
import type { AccountPanelProps, TokenSecret } from "./account-panel";
import { expiresIn, presetFor } from "./AgentAuthRequest";
import { api, ApiError, errorMessage } from "./api";
import { useSession } from "./AuthGate";
import { ListStatus } from "./ListStatus";
import { formatDate, useAccountList } from "./useAccountList";

type WebhookEventType =
  | "chat.mention"
  | "chat.message"
  | "database.row.created"
  | "database.row.updated"
  | "memo.created"
  | "todo.created"
  | "todo.completed";

interface WebhookConfig {
  url: string;
  events: WebhookEventType[];
  enabled: boolean;
  sharedTrigger: boolean;
  failCount: number;
  pausedReason: string | null;
  lastStatus: number | null;
  lastAt: string | null;
  hasSecret: boolean;
}

interface AgentToken {
  id: string;
  name: string;
  displayName: string;
  avatar: string;
  access: "read" | "write";
  embed: boolean;
  adminRead?: boolean;
  allowedScopes?: string[] | null;
  deviceId?: string | null;
  deviceName?: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  webhook: WebhookConfig | null;
  sseOnline?: boolean;
}

interface RunnerDevice {
  connectionId: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  cliVersion: string;
  connectedAt: string;
  agentCount: number;
}

interface RunnerAgentItem {
  id: string;
  deviceId: string;
  deviceName: string;
  key: string;
  adapter: string;
  displayName: string;
  avatar: string;
  protocol: string;
  sharedTrigger: boolean;
  online: boolean;
  supportsSteer: boolean;
  version: string | null;
  createdAt: string;
  lastSeenAt: string;
}

interface SpaceOption {
  id: string;
  name: string;
}

interface WebhookDelivery {
  id: string;
  tokenId: string;
  event: string;
  scope: string;
  pageId: string;
  messageId: string | null;
  targetUrl: string;
  status: "pending" | "delivering" | "delivered" | "failed" | "cancelled";
  attempts: number;
  httpStatus: number | null;
  durationMs: number | null;
  errorMessage: string | null;
  responseExcerpt: string | null;
  createdAt: string;
  completedAt: string | null;
}

interface WebhookPingResult {
  ok: boolean;
  deliveryId: string;
  httpStatus: number | null;
  durationMs: number;
  error: string | null;
  responseExcerpt: string | null;
}

interface TokenEvent {
  id: string;
  action: string;
  pageId: string;
  pageTitle: string;
  versionId: string | null;
  createdAt: string;
}

interface PendingAgentRequest {
  id: string;
  name: string;
  displayName?: string;
  deviceId?: string | null;
  deviceName?: string | null;
  access: "read" | "write";
  ip: string;
  webhookUrl: string | null;
  webhookEvents: WebhookEventType[];
  createdAt: string;
  expiresAt: string;
}

function formatRequesterIp(ip: string): string {
  const cleaned = ip.trim().toLowerCase();
  if (!cleaned || cleaned === "127.0.0.1" || cleaned === "::1" || cleaned === "::ffff:127.0.0.1" || cleaned.startsWith("127.")) {
    return "本机";
  }
  return cleaned.replace(/^::ffff:/, "");
}

function buildComputerServeCommand(origin: string): string {
  return origin ? `heinote --url ${origin} agent serve` : "heinote agent serve";
}

function buildComputerConnectPrompt(origin: string): string {
  return `请帮我把这台电脑接入小黑笔记（${origin}）的本机 Agent 中转服务。先访问 ${origin} 获取接入说明，确保已安装最新版 heinote CLI，再运行 \`${buildComputerServeCommand(origin)}\` 把本机 CLI Agent 接入并保持后台常驻（如尚未授权请先按指引完成授权，我在小黑笔记里批准后确认本机设备已上线）。`;
}

function buildAgentPrompt(origin: string): string {
  return `请为自己申请小黑笔记（${origin}）的 API 访问令牌（用于读写笔记，无需启动本机中转）。先访问 ${origin} 获取接入说明，按指引发起授权请求，我在小黑笔记里批准后即可开始使用。`;
}

const ACTIONS: Record<string, string> = {
  create: "创建",
  edit: "修改",
  propose: "提案", // 历史提案事件兼容
  checkpoint: "检查点",
  restore: "恢复",
  database: "数据库",
  delete: "删除",
  webhook_update: "修改 Webhook",
  webhook_delete: "删除 Webhook",
};

const DELIVERY_STATUS_LABEL: Record<WebhookDelivery["status"], string> = {
  pending: "待发送",
  delivering: "发送中",
  delivered: "已送达",
  failed: "失败",
  cancelled: "已取消",
};

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString("zh-CN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
}

function activityLabel(item: TokenEvent): string {
  return ACTIONS[item.action] ?? item.action;
}

interface WebhookDraft {
  url: string;
  events: WebhookEventType[];
  enabled: boolean;
  sharedTrigger: boolean;
}

function draftFromToken(item: AgentToken): WebhookDraft {
  return {
    url: item.webhook?.url ?? "",
    events: item.webhook?.events.length ? [...item.webhook.events] : ["chat.mention"],
    enabled: item.webhook ? item.webhook.enabled : true,
    sharedTrigger: item.webhook ? item.webhook.sharedTrigger : true,
  };
}

export function AgentTokens({ onBusyChange, active, secret, onSecretChange: setSecret, onOpenPage }: AccountPanelProps & {
  secret: TokenSecret | null;
  onSecretChange(secret: TokenSecret | null): void;
  onOpenPage?(pageId: string): void;
}) {
  const { user: sessionUser, desktopMode, localOrigin } = useSession();
  const isSiteAdmin = sessionUser?.siteRole === "admin";
  const { items, setItems, loading, error, setError, retry } = useAccountList<AgentToken>("/api/tokens", active);
  const [addressScope, setAddressScope] = useState<"local" | "lan">("local");
  const [pendingRequests, setPendingRequests] = useState<PendingAgentRequest[]>([]);
  const [resolvingReq, setResolvingReq] = useState("");
  const [open, setOpen] = useState("");
  const [name, setName] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [access, setAccess] = useState<AgentToken["access"]>("write");
  const [embed, setEmbed] = useState(false);
  const [adminRead, setAdminRead] = useState(false);
  const [spaceOptions, setSpaceOptions] = useState<SpaceOption[]>([]);
  useEffect(() => {
    if (!active) return;
    api<SpaceOption[]>("/api/spaces")
      .then((list) => setSpaceOptions(Array.isArray(list) ? list : []))
      .catch(() => undefined);
  }, [active]);
  const [createWebhookUrl, setCreateWebhookUrl] = useState("");
  const [createWebhookEvents, setCreateWebhookEvents] = useState<WebhookEventType[]>(["chat.mention"]);
  const [createWebhookShared, setCreateWebhookShared] = useState(true);
  const [preset, setPreset] = useState("");
  const [customFile, setCustomFile] = useState<File | null>(null);
  const [pending, setPending] = useState("");
  const [confirming, setConfirming] = useState("");
  const [editing, setEditing] = useState("");
  const [draft, setDraft] = useState("");
  const [avatarFor, setAvatarFor] = useState("");
  const [creating, setCreating] = useState(false);
  const [notice, setNotice] = useState("");
  const [activities, setActivities] = useState<Record<string, TokenEvent[]>>({});
  const [activityLoading, setActivityLoading] = useState("");
  const [webhookDrafts, setWebhookDrafts] = useState<Record<string, WebhookDraft>>({});
  const [webhookSecrets, setWebhookSecrets] = useState<Record<string, string>>({});
  const [pingResults, setPingResults] = useState<Record<string, WebhookPingResult>>({});
  const [deliveriesOpen, setDeliveriesOpen] = useState<Record<string, boolean>>({});
  const [deliveriesMap, setDeliveriesMap] = useState<Record<string, WebhookDelivery[]>>({});
  const [deliveriesLoading, setDeliveriesLoading] = useState("");
  const [runnerDevices, setRunnerDevices] = useState<RunnerDevice[]>([]);
  const [runnerAgents, setRunnerAgents] = useState<RunnerAgentItem[]>([]);
  const [runnerBusy, setRunnerBusy] = useState("");
  const [selectedKey, setSelectedKey] = useState<string>("");
  const fileInput = useRef<HTMLInputElement>(null);
  const avatarInput = useRef<HTMLInputElement>(null);

  const shareInfo = getShareOriginInfo();
  const browserOrigin = typeof window !== "undefined" ? window.location.origin : "";
  const lanOrigin = shareInfo?.shareOrigin && !isLoopbackOrigin(shareInfo.shareOrigin)
    ? shareInfo.shareOrigin
    : (!isLoopbackOrigin(browserOrigin) ? browserOrigin : null);
  const primaryLocalOrigin = desktopMode ? (localOrigin || (isLoopbackOrigin(browserOrigin) ? browserOrigin : null)) : null;
  const canToggleOrigin = Boolean(primaryLocalOrigin && lanOrigin && primaryLocalOrigin !== lanOrigin);
  const agentOrigin = (canToggleOrigin
    ? (addressScope === "lan" ? lanOrigin! : primaryLocalOrigin!)
    : (primaryLocalOrigin || lanOrigin || browserOrigin));

  const fetchPendingRequests = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await api<{ requests?: PendingAgentRequest[] }>("/api/auth/requests", { signal });
      if (!signal?.aborted && Array.isArray(res.requests)) {
        setPendingRequests(res.requests);
      }
    } catch {
      /* Keep current pending requests if refresh fails transiently. */
    }
  }, []);

  const fetchRunners = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await api<{ devices?: RunnerDevice[]; agents?: RunnerAgentItem[] }>("/api/v1/runners", { signal });
      if (!signal?.aborted) {
        setRunnerDevices(Array.isArray(res.devices) ? res.devices : []);
        setRunnerAgents(Array.isArray(res.agents) ? res.agents : []);
      }
    } catch {
      /* Ignore transient refresh failures. */
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void fetchRunners(controller.signal);
    const stop = subscribeChatEvents((evt) => {
      if (evt.action === "agents_changed") void fetchRunners();
    });
    return () => {
      controller.abort();
      stop();
    };
  }, [active, fetchRunners]);

  const toggleRunnerShared = async (agent: RunnerAgentItem, sharedTrigger: boolean) => {
    setRunnerBusy(agent.id);
    try {
      await api(`/api/v1/runners/agents/${encodeURIComponent(agent.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ sharedTrigger }),
      });
      await fetchRunners();
      setNotice(sharedTrigger ? `已允许同空间成员 @「${agent.displayName}」` : `已恢复仅本人可 @「${agent.displayName}」`);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setRunnerBusy("");
    }
  };

  const removeRunnerAgent = async (agent: RunnerAgentItem) => {
    setRunnerBusy(agent.id);
    try {
      await api(`/api/v1/runners/agents/${encodeURIComponent(agent.id)}`, { method: "DELETE" });
      await fetchRunners();
      setNotice(`已移除本机 Agent 记录「${agent.displayName}」`);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setRunnerBusy("");
    }
  };

  const rescanRunnerDevice = async (device: RunnerDevice) => {
    setRunnerBusy(device.deviceId);
    try {
      await api(`/api/v1/runners/devices/${encodeURIComponent(device.deviceId)}/rescan`, { method: "POST" });
      setNotice(`已通知 ${device.deviceName} 重新扫描本机 CLI`);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setRunnerBusy("");
    }
  };

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void fetchPendingRequests(controller.signal);
    const stopSocket = subscribeAuthRequests((pending) => {
      if (Array.isArray(pending)) {
        setPendingRequests(pending as PendingAgentRequest[]);
      }
    });
    const onFocus = () => { void fetchPendingRequests(); };
    window.addEventListener("focus", onFocus);
    return () => {
      controller.abort();
      stopSocket();
      window.removeEventListener("focus", onFocus);
    };
  }, [active, fetchPendingRequests]);

  const resolvePendingRequest = async (req: PendingAgentRequest, approve: boolean) => {
    if (resolvingReq || pending) return;
    setResolvingReq(`${req.id}:${approve ? "approve" : "deny"}`);
    onBusyChange(true);
    setError("");
    setNotice("");
    try {
      await api(`/api/auth/requests/${encodeURIComponent(req.id)}/${approve ? "approve" : "deny"}`, {
        method: "POST",
        ...(approve && req.webhookUrl ? {
          body: JSON.stringify({
            webhookEnabled: true,
            webhookEvents: req.webhookEvents.length ? req.webhookEvents : ["chat.mention"],
            webhookSharedTrigger: true,
          }),
        } : {}),
      });
      setPendingRequests((current) => current.filter((item) => item.id !== req.id));
      if (approve) {
        retry();
        setNotice(`已批准「${req.name}」接入`);
      } else {
        setNotice(`已拒绝「${req.name}」的接入请求`);
      }
    } catch (reason) {
      setError(errorMessage(reason));
      void fetchPendingRequests();
    } finally {
      setResolvingReq("");
      onBusyChange(false);
    }
  };

  useEffect(() => {
    if (!open || activities[open]) return;
    const controller = new AbortController();
    setActivityLoading(open);
    void api<TokenEvent[]>(`/api/tokens/${encodeURIComponent(open)}/activity`, { signal: controller.signal })
      .then((list) => setActivities((current) => ({ ...current, [open]: list })))
      .catch(() => undefined)
      .finally(() => setActivityLoading((current) => current === open ? "" : current));
    return () => controller.abort();
  }, [open, activities]);

  const loadDeliveries = async (tokenId: string) => {
    setDeliveriesLoading(tokenId);
    try {
      const res = await api<{ deliveries: WebhookDelivery[] }>(`/api/tokens/${encodeURIComponent(tokenId)}/webhook/deliveries?limit=20`);
      setDeliveriesMap((current) => ({ ...current, [tokenId]: res.deliveries }));
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setDeliveriesLoading((current) => current === tokenId ? "" : current);
    }
  };

  const selectToken = (item: AgentToken) => {
    setCreating(false);
    setSelectedKey(`token:${item.id}`);
    setOpen(item.id);
    setConfirming("");
    setEditing("");
    setDraft("");
    setWebhookDrafts((current) => ({ ...current, [item.id]: draftFromToken(item) }));
  };

  const selectDevice = (deviceId: string) => {
    setCreating(false);
    setSelectedKey(`device:${deviceId}`);
    setOpen("");
    setConfirming("");
    setEditing("");
  };

  const selectConnect = () => {
    setCreating(false);
    setSelectedKey("connect");
    setOpen("");
    setConfirming("");
    setEditing("");
  };

  const startCreate = () => {
    setCreating(true);
    setSelectedKey("create");
    setOpen("");
    setConfirming("");
    setEditing("");
  };

  const toggleCreateEvent = (evt: WebhookEventType) => {
    setCreateWebhookEvents((prev) => {
      if (prev.includes(evt)) return prev.length > 1 ? prev.filter((v) => v !== evt) : prev;
      return [...prev, evt];
    });
  };

  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending || secret || !name.trim()) return;
    setPending("create");
    onBusyChange(true);
    setError("");
    setNotice("");
    try {
      const trimmedWebhook = createWebhookUrl.trim();
      const created = await api<AgentToken & { token: string; webhookSecret?: string }>("/api/tokens", {
        method: "POST",
        body: JSON.stringify({
          name: name.trim(),
          displayName: displayName.trim() || undefined,
          access,
          embed,
          ...(isSiteAdmin && adminRead ? { adminRead: true } : {}),
          ...(preset ? { avatar: `preset:${preset}` } : {}),
          ...(trimmedWebhook ? {
            webhookUrl: trimmedWebhook,
            webhookEvents: createWebhookEvents,
            webhookSharedTrigger: createWebhookShared,
          } : {}),
        }),
      });
      let final = created;
      if (customFile) {
        final = await api<AgentToken & { token: string; webhookSecret?: string }>(`/api/tokens/${encodeURIComponent(created.id)}/avatar`, {
          method: "PUT", headers: { "Content-Type": customFile.type }, body: customFile,
        });
      }
      setSecret({ value: created.token, name: created.name, webhookSecret: created.webhookSecret });
      const { token: _token, webhookSecret: _whs, ...metadata } = final;
      setItems((current) => [metadata, ...current]);
      setName("");
      setDisplayName("");
      setEmbed(false);
      setAdminRead(false);
      setCreateWebhookUrl("");
      setCreateWebhookEvents(["chat.mention"]);
      setCreateWebhookShared(true);
      setPreset("");
      setCustomFile(null);
      setCreating(false);
      setSelectedKey(`token:${metadata.id}`);
    } catch (reason) {
      setError(errorMessage(reason));
      if (!(reason instanceof ApiError) || reason.status >= 500) {
        setError(`${errorMessage(reason)}。创建结果未确认，原文无法找回。`);
        setNotice("请核对令牌列表。撤销本次令牌后可重新创建。");
        try { setItems(await api<AgentToken[]>("/api/tokens")); }
        catch { retry(); }
      }
    }
    finally { setPending(""); onBusyChange(false); }
  };

  const saveIdentity = async (item: AgentToken, fields: { displayName?: string; avatar?: string }) => {
    if (pending) return;
    setPending(item.id);
    onBusyChange(true);
    setError("");
    try {
      const next = await api<AgentToken>(`/api/tokens/${encodeURIComponent(item.id)}`, {
        method: "PATCH", body: JSON.stringify(fields),
      });
      setItems((current) => current.map((token) => token.id === item.id ? next : token));
      setNotice(`已更新「${item.name}」的身份`);
    } catch (reason) {
      setError(errorMessage(reason));
    }
    finally { setPending(""); onBusyChange(false); }
  };

  const saveEmbed = async (item: AgentToken, enabled: boolean) => {
    if (pending) return;
    setPending(item.id);
    onBusyChange(true);
    setError("");
    try {
      const next = await api<AgentToken>(`/api/tokens/${encodeURIComponent(item.id)}`, {
        method: "PATCH", body: JSON.stringify({ embed: enabled }),
      });
      setItems((current) => current.map((token) => token.id === item.id ? next : token));
      setNotice(enabled ? `「${item.name}」已允许嵌入工作台` : `「${item.name}」已关闭嵌入，已有嵌入会话随即失效`);
    } catch (reason) {
      setError(errorMessage(reason));
    }
    finally { setPending(""); onBusyChange(false); }
  };

  const saveAdminRead = async (item: AgentToken, enabled: boolean) => {
    if (pending) return;
    setPending(item.id);
    onBusyChange(true);
    setError("");
    try {
      const next = await api<AgentToken>(`/api/tokens/${encodeURIComponent(item.id)}`, {
        method: "PATCH", body: JSON.stringify({ adminRead: enabled }),
      });
      setItems((current) => current.map((token) => token.id === item.id ? next : token));
      setNotice(enabled ? `「${item.name}」已开启只读运维数据权限` : `「${item.name}」已关闭只读运维数据权限`);
    } catch (reason) {
      setError(errorMessage(reason));
    }
    finally { setPending(""); onBusyChange(false); }
  };

  const saveAllowedScopes = async (item: AgentToken, allowedScopes: string[] | null) => {
    if (pending) return;
    setPending(item.id);
    onBusyChange(true);
    setError("");
    try {
      const next = await api<AgentToken>(`/api/tokens/${encodeURIComponent(item.id)}`, {
        method: "PATCH", body: JSON.stringify({ allowedScopes }),
      });
      setItems((current) => current.map((token) => token.id === item.id ? next : token));
      setNotice(allowedScopes == null ? `「${item.name}」已恢复全部空间访问权限` : `已更新「${item.name}」的空间白名单（${allowedScopes.length} 个空间）`);
    } catch (reason) {
      setError(errorMessage(reason));
    }
    finally { setPending(""); onBusyChange(false); }
  };

  const saveWebhook = async (
    item: AgentToken,
    payload: {
      webhookUrl?: string | null;
      webhookEvents?: WebhookEventType[];
      webhookEnabled?: boolean;
      webhookSharedTrigger?: boolean;
      rotateWebhookSecret?: boolean;
    },
    successMsg: string,
  ) => {
    if (pending) return;
    setPending(`wh:${item.id}`);
    onBusyChange(true);
    setError("");
    setNotice("");
    try {
      const next = await api<AgentToken & { webhookSecret?: string }>(`/api/tokens/${encodeURIComponent(item.id)}`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      const { webhookSecret, ...metadata } = next;
      setItems((current) => current.map((token) => token.id === item.id ? metadata : token));
      setWebhookDrafts((current) => ({ ...current, [item.id]: draftFromToken(metadata) }));
      if (webhookSecret) {
        setWebhookSecrets((current) => ({ ...current, [item.id]: webhookSecret }));
      } else if (payload.webhookUrl === null || payload.webhookUrl === "") {
        setWebhookSecrets((current) => {
          const copy = { ...current };
          delete copy[item.id];
          return copy;
        });
      }
      setNotice(successMsg);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setPending("");
      onBusyChange(false);
    }
  };

  const sendWebhookPing = async (item: AgentToken) => {
    if (pending) return;
    setPending(`ping:${item.id}`);
    onBusyChange(true);
    setError("");
    setNotice("");
    try {
      const result = await api<WebhookPingResult>(`/api/tokens/${encodeURIComponent(item.id)}/webhook/test`, {
        method: "POST",
      });
      setPingResults((current) => ({ ...current, [item.id]: result }));
      setNotice(result.ok
        ? `测试通知已送达（HTTP ${result.httpStatus} · ${result.durationMs}ms）`
        : `测试通知失败：${result.error || `HTTP ${result.httpStatus}`}`);
      if (deliveriesOpen[item.id]) {
        void loadDeliveries(item.id);
      }
      // Refresh token metadata to pick up latest webhook lastStatus/lastAt
      const refreshed = await api<AgentToken[]>("/api/tokens").catch(() => null);
      if (refreshed) setItems(refreshed);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setPending("");
      onBusyChange(false);
    }
  };

  const retryDelivery = async (item: AgentToken, deliveryId: string) => {
    if (pending) return;
    setPending(`retry:${deliveryId}`);
    setError("");
    try {
      await api(`/api/tokens/${encodeURIComponent(item.id)}/webhook/deliveries/${encodeURIComponent(deliveryId)}/retry`, {
        method: "POST",
      });
      setNotice("已重新入队投递");
      window.setTimeout(() => void loadDeliveries(item.id), 400);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setPending("");
    }
  };

  const uploadAvatar = async (item: AgentToken, file: File) => {
    if (pending) return;
    setPending(item.id);
    onBusyChange(true);
    setError("");
    try {
      const next = await api<AgentToken>(`/api/tokens/${encodeURIComponent(item.id)}/avatar`, {
        method: "PUT", headers: { "Content-Type": file.type }, body: file,
      });
      setItems((current) => current.map((token) => token.id === item.id ? next : token));
      setNotice(`已更换「${item.name}」的头像`);
    } catch (reason) {
      setError(errorMessage(reason));
    }
    finally { setPending(""); onBusyChange(false); }
  };

  const revoke = async (item: AgentToken) => {
    if (pending) return;
    setPending(item.id);
    onBusyChange(true);
    setError("");
    setNotice("");
    try {
      await api(`/api/tokens/${encodeURIComponent(item.id)}`, { method: "DELETE" });
      setItems((current) => current.filter((token) => token.id !== item.id));
      setConfirming("");
      setOpen("");
      setNotice(`已撤销「${item.name}」`);
    } catch (reason) {
      setError(errorMessage(reason));
      if (!(reason instanceof ApiError) || reason.status >= 500) retry();
    }
    finally { setPending(""); onBusyChange(false); }
  };

  const copyValue = async (value: string, label: string) => {
    try { await copyText(value); setNotice(`已复制${label}`); }
    catch { setNotice(`复制失败，请选中${label}复制`); }
  };

  const updateWebhookDraft = (tokenId: string, item: AgentToken, updater: (prev: WebhookDraft) => WebhookDraft) => {
    setWebhookDrafts((current) => {
      const prev = current[tokenId] ?? draftFromToken(item);
      return { ...current, [tokenId]: updater(prev) };
    });
  };

  const regularTokens = items.filter((item) => !item.deviceId);
  const deviceTokens = items.filter((item) => Boolean(item.deviceId));

  // Group online devices, authorized device tokens, and persisted runner/CLI agent profiles by deviceId.
  const deviceGroups = (() => {
    const map = new Map<string, {
      deviceId: string;
      deviceName: string;
      platform: string;
      cliVersion: string;
      online: boolean;
      agents: RunnerAgentItem[];
      tokens: AgentToken[];
    }>();
    for (const dev of runnerDevices) {
      map.set(dev.deviceId, {
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        platform: dev.platform,
        cliVersion: dev.cliVersion,
        online: true,
        agents: [],
        tokens: [],
      });
    }
    for (const tok of deviceTokens) {
      const did = tok.deviceId!;
      let group = map.get(did);
      if (!group) {
        group = {
          deviceId: did,
          deviceName: tok.deviceName || tok.displayName || tok.name,
          platform: "",
          cliVersion: "",
          online: false,
          agents: [],
          tokens: [],
        };
        map.set(did, group);
      }
      group.tokens.push(tok);
    }
    for (const ra of runnerAgents) {
      let group = map.get(ra.deviceId);
      if (!group) {
        group = {
          deviceId: ra.deviceId,
          deviceName: ra.deviceName,
          platform: "",
          cliVersion: "",
          online: ra.online,
          agents: [],
          tokens: [],
        };
        map.set(ra.deviceId, group);
      }
      group.agents.push(ra);
      if (ra.online) group.online = true;
    }
    return [...map.values()].sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      if ((a.tokens.length > 0) !== (b.tokens.length > 0)) return a.tokens.length > 0 ? -1 : 1;
      return a.deviceName.localeCompare(b.deviceName, "zh-CN");
    });
  })();

  const revokeDeviceAuth = async (dev: (typeof deviceGroups)[number]) => {
    if (!dev.tokens.length) return;
    setPending(`revoke-device:${dev.deviceId}`);
    onBusyChange(true);
    setError("");
    setNotice("");
    try {
      for (const tok of dev.tokens) {
        await api(`/api/tokens/${encodeURIComponent(tok.id)}`, { method: "DELETE" });
      }
      const revokedIds = new Set(dev.tokens.map((t) => t.id));
      setItems((current) => current.filter((token) => !revokedIds.has(token.id)));
      setConfirming("");
      await fetchRunners();
      setNotice(`已撤销电脑「${dev.deviceName}」的设备授权，旗下所有 Agent 与中转连接已立即失效`);
    } catch (reason) {
      setError(errorMessage(reason));
      if (!(reason instanceof ApiError) || reason.status >= 500) retry();
    } finally {
      setPending("");
      onBusyChange(false);
    }
  };

  const effectiveKey = (() => {
    if (creating) return "create";
    if (selectedKey === "connect") return "connect";
    if (selectedKey.startsWith("device:")) {
      const did = selectedKey.slice("device:".length);
      if (deviceGroups.some((g) => g.deviceId === did)) return selectedKey;
    }
    if (selectedKey.startsWith("token:")) {
      const tid = selectedKey.slice("token:".length);
      if (regularTokens.some((t) => t.id === tid)) return selectedKey;
    }
    if (deviceGroups.length > 0) return `device:${deviceGroups[0]!.deviceId}`;
    if (regularTokens.length > 0) return `token:${regularTokens[0]!.id}`;
    return "connect";
  })();

  const selectedDevice = effectiveKey.startsWith("device:")
    ? deviceGroups.find((g) => g.deviceId === effectiveKey.slice("device:".length)) ?? null
    : null;
  const selectedToken = effectiveKey.startsWith("token:")
    ? regularTokens.find((t) => t.id === effectiveKey.slice("token:".length)) ?? null
    : null;

  useEffect(() => {
    if (selectedToken && open !== selectedToken.id) {
      setOpen(selectedToken.id);
      setWebhookDrafts((current) => current[selectedToken.id] ? current : ({ ...current, [selectedToken.id]: draftFromToken(selectedToken) }));
    }
  }, [selectedToken, open]);

  const renderPendingBanner = () => (
    pendingRequests.length ? (
      <section className="agent-pending agent-wb-pending" aria-label="待批准的 Agent 请求">
        <div className="agent-pending__head">
          <strong>待批准的接入请求</strong>
          <span className="tag">{pendingRequests.length}</span>
        </div>
        <ul className="agent-pending__list">
          {pendingRequests.map((req) => {
            const isDeviceReq = Boolean(req.deviceId);
            const label = isDeviceReq ? (req.deviceName || req.displayName || req.name) : (req.displayName || req.name);
            const matchedPreset = isDeviceReq ? "" : presetFor(label);
            const busyThis = resolvingReq.startsWith(`${req.id}:`);
            return (
              <li key={req.id} className="agent-pending__item">
                {isDeviceReq
                  ? <span className="agent-wb-entity__icon" aria-hidden="true"><Laptop size={15} /></span>
                  : matchedPreset
                    ? <AgentMark id={matchedPreset} name={label} size={28} />
                    : <TokenAvatar tokenId={req.id} avatar="initial" name={label} size={28} />}
                <div className="agent-pending__meta">
                  <div className="agent-pending__row">
                    <strong>{label}</strong>
                    {isDeviceReq ? <span className="tag">本机设备</span> : null}
                    <span className="tag">{req.access === "write" ? "读写" : "只读"}</span>
                  </div>
                  <small>
                    {isDeviceReq ? `${req.deviceId} · ` : ""}来源 {formatRequesterIp(req.ip)} · {expiresIn(req.expiresAt)}
                  </small>
                  {req.webhookUrl ? <small className="agent-pending__wh">Webhook：{req.webhookUrl}</small> : null}
                </div>
                <div className="agent-pending__actions">
                  <button
                    type="button"
                    className="btn"
                    disabled={Boolean(resolvingReq) || Boolean(pending)}
                    onClick={() => void resolvePendingRequest(req, false)}
                  >
                    {resolvingReq === `${req.id}:deny` ? "处理中…" : "拒绝"}
                  </button>
                  <button
                    type="button"
                    className="btn btn--primary"
                    disabled={Boolean(resolvingReq) || Boolean(pending)}
                    onClick={() => void resolvePendingRequest(req, true)}
                  >
                    {busyThis && resolvingReq.endsWith(":approve") ? "批准中…" : "批准"}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      </section>
    ) : null
  );

  const renderSecretCard = () => (
    secret ? (
      <section className="account-secret" aria-label="新令牌">
        <div className="account-secret__head">
          <strong>{secret.name}</strong>
          <span className="account-muted">新令牌</span>
        </div>
        <div className="account-secret__line">
          <input className="account-secret__value" aria-label="令牌" value={secret.value} readOnly spellCheck={false} onFocus={(event) => event.target.select()} />
          <button type="button" className="account-icon-btn" aria-label="复制令牌" onClick={() => void copyValue(secret.value, "令牌")}><Copy size={14} aria-hidden="true" /></button>
        </div>
        {secret.webhookSecret ? (
          <>
            <div className="account-secret__head" style={{ marginTop: 10 }}>
              <strong>Webhook 签名密钥</strong>
              <span className="account-muted">HMAC-SHA256</span>
            </div>
            <div className="account-secret__line">
              <input className="account-secret__value" aria-label="Webhook 签名密钥" value={secret.webhookSecret} readOnly spellCheck={false} onFocus={(event) => event.target.select()} />
              <button type="button" className="account-icon-btn" aria-label="复制 Webhook 密钥" onClick={() => void copyValue(secret.webhookSecret!, "Webhook 密钥")}><Copy size={14} aria-hidden="true" /></button>
            </div>
          </>
        ) : null}
        <div className="account-secret__foot">
          <span className="account-muted">密钥只显示这一次，请妥善保存。</span>
          <button type="button" className="btn" onClick={() => { setSecret(null); setNotice(""); }}>已保存</button>
        </div>
      </section>
    ) : null
  );

  const renderCreateForm = () => (
    <form className="create-block agent-wb-form" onSubmit={(event) => void create(event)}>
      <div className="agent-wb-head">
        <div>
          <h2 className="agent-wb-head__title">新建长期令牌</h2>
          <p className="agent-wb-head__sub">适合云端服务、脚本自动化或配置 Webhook 驻场 Bot；所有令牌均可在聊天室直接被 @。</p>
        </div>
      </div>
      <div className="account-field">
        <span className="account-field__label">Agent 头像</span>
        <div className="presets" role="radiogroup" aria-label="头像预设">
          {AVATAR_PRESETS.map((item) => <button type="button" key={item.id}
            className={`preset${preset === item.id && !customFile ? " is-on" : ""}`}
            disabled={Boolean(pending)} title={item.name}
            onClick={() => { setPreset(preset === item.id ? "" : item.id); setCustomFile(null); if (preset !== item.id) setDisplayName(item.name); }}>
            <AgentMark id={item.id} name={item.name} size={34} />
            <span>{item.name}</span>
          </button>)}
          <button type="button" className={`preset preset--custom${customFile ? " is-on" : ""}`} disabled={Boolean(pending)} title="上传图片"
            onClick={() => fileInput.current?.click()}>
            <span className="agent-mark agent-mark--upload"><ImagePlus size={16} aria-hidden="true" /></span>
            <span>{customFile ? customFile.name.slice(0, 12) : "上传"}</span>
          </button>
          <input ref={fileInput} type="file" accept="image/jpeg,image/png,image/webp" hidden
            onChange={(event) => { setCustomFile(event.target.files?.[0] ?? null); if (event.target.files?.[0]) setPreset(""); event.target.value = ""; }} />
        </div>
      </div>
      <div className="create-block__row">
        <label className="account-field create-block__name">名称
          <input name="tokenName" placeholder="如：我的 Agent" value={name} onChange={(event) => setName(event.target.value)} required disabled={Boolean(pending)} maxLength={100} autoFocus />
        </label>
        <label className="account-field create-block__name">显示名
          <input name="tokenDisplayName" placeholder="署名显示的名字" value={displayName} onChange={(event) => setDisplayName(event.target.value)} disabled={Boolean(pending)} maxLength={100} />
        </label>
      </div>
      <div className="create-block__row">
        <div className="account-field">
          <span className="account-field__label">权限</span>
          <div className="seg" role="radiogroup" aria-label="权限">
            <button type="button" role="radio" aria-checked={access === "read"} className={access === "read" ? "is-on" : ""} disabled={Boolean(pending)} onClick={() => setAccess("read")}>只读</button>
            <button type="button" role="radio" aria-checked={access === "write"} className={access === "write" ? "is-on" : ""} disabled={Boolean(pending)} onClick={() => setAccess("write")}>读写</button>
          </div>
        </div>
        <label className="account-field create-block__embed">
          <input type="checkbox" name="tokenEmbed" checked={embed} disabled={Boolean(pending)} onChange={(event) => setEmbed(event.target.checked)} />
          <span>允许嵌入工作台<span className="account-muted">（可用此令牌在 iframe 中打开小黑笔记）</span></span>
        </label>
      </div>
      {isSiteAdmin ? (
        <div className="create-block__row">
          <label className="account-field create-block__embed">
            <input type="checkbox" name="tokenAdminRead" checked={adminRead} disabled={Boolean(pending)} onChange={(event) => setAdminRead(event.target.checked)} />
            <span>允许只读访问站点运维数据<span className="account-muted">（仅管理员令牌可用：供 CLI/Agent 拉取概览、数据透视与审计日志，不可执行后台写操作）</span></span>
          </label>
        </div>
      ) : null}
      <div className="create-block__webhook">
        <label className="account-field">
          Webhook 地址（可选，适合云端固定地址回调）
          <input
            type="url"
            name="tokenWebhookUrl"
            placeholder="https://agent.example.com/heinote/webhook"
            value={createWebhookUrl}
            onChange={(event) => setCreateWebhookUrl(event.target.value)}
            disabled={Boolean(pending)}
            maxLength={2048}
          />
        </label>
        {createWebhookUrl.trim() ? (
          <div className="token-webhook__checks">
            <label className="token-webhook__check">
              <input
                type="checkbox"
                checked={createWebhookEvents.includes("chat.mention")}
                disabled={Boolean(pending) || (createWebhookEvents.length === 1 && createWebhookEvents.includes("chat.mention"))}
                onChange={() => toggleCreateEvent("chat.mention")}
              />
              <span>页面聊天室 @提及与回复</span>
            </label>
            <label className="token-webhook__check">
              <input
                type="checkbox"
                checked={createWebhookEvents.includes("chat.message")}
                disabled={Boolean(pending) || (createWebhookEvents.length === 1 && createWebhookEvents.includes("chat.message"))}
                onChange={() => toggleCreateEvent("chat.message")}
              />
              <span>页面聊天室全部新消息</span>
            </label>
            <label className="token-webhook__check">
              <input
                type="checkbox"
                checked={createWebhookShared}
                disabled={Boolean(pending)}
                onChange={(event) => setCreateWebhookShared(event.target.checked)}
              />
              <span>允许同空间成员在聊天室 @ 唤醒</span>
            </label>
          </div>
        ) : null}
      </div>
      <div className="create-block__foot">
        <button type="button" className="btn" disabled={Boolean(pending)} onClick={() => setCreating(false)}>取消</button>
        <button type="submit" className="btn btn--primary" disabled={Boolean(pending) || !name.trim()}>{pending === "create" ? "创建中…" : "创建"}</button>
      </div>
    </form>
  );

  const renderConnectView = () => {
    const serveCmd = buildComputerServeCommand(agentOrigin);
    return (
      <div className="agent-wb-section">
        <div className="agent-wb-head">
          <div>
            <h2 className="agent-wb-head__title">接入设备与 Agent</h2>
            <p className="agent-wb-head__sub">推荐把电脑连入本机中转，自动发现已安装的 CLI 并在聊天室直接 @ 唤醒；若只需远程读写笔记，则单独申请 API 令牌。</p>
          </div>
          {canToggleOrigin ? (
            <div className="seg agent-connect__seg" role="radiogroup" aria-label="接入地址类型">
              <button type="button" role="radio" aria-checked={addressScope === "local"} className={addressScope === "local" ? "is-on" : ""} onClick={() => setAddressScope("local")}>本机</button>
              <button type="button" role="radio" aria-checked={addressScope === "lan"} className={addressScope === "lan" ? "is-on" : ""} onClick={() => setAddressScope("lan")}>局域网</button>
            </div>
          ) : null}
        </div>

        <div className="agent-wb-inset">
          <div className="agent-wb-inset__row agent-wb-inset__row--col">
            <div className="agent-wb-inset__text">
              <strong>1. 连接我的电脑（推荐 · 免 Webhook）</strong>
              <p>在装有 Claude Code、Codex、Gemini CLI 等工具的电脑运行下方命令，或把接入指令发给本机 Agent 代为安装并启动常驻中转（首次未授权时会自动发起授权）。</p>
            </div>
            <div className="agent-wb-cmd-bar">
              <div className="agent-wb-cmd">
                <code>{serveCmd}</code>
                <button type="button" className="account-icon-btn" aria-label="复制启动命令" title="复制启动命令" onClick={() => void copyValue(serveCmd, "启动命令")}>
                  <Copy size={14} aria-hidden="true" />
                </button>
              </div>
              {agentOrigin ? (
                <button type="button" className="btn btn--primary" onClick={() => void copyValue(buildComputerConnectPrompt(agentOrigin), "电脑接入指令")}>
                  复制电脑接入指令
                </button>
              ) : null}
            </div>
          </div>

          {agentOrigin ? (
            <div className="agent-wb-inset__row agent-wb-inset__row--col">
              <div className="agent-wb-inset__text">
                <strong>2. 外部 / 远程 Agent 授权接入（仅 API 令牌）</strong>
                <p>
                  {primaryLocalOrigin && (!canToggleOrigin || addressScope === "local")
                    ? "只需要单个 Agent 通过 API/CLI 读写笔记时，把地址或令牌指令发给它即可，不会启动本机中转；本机回环地址切换 Wi-Fi 也不会掉线。"
                    : "只需要远程或单个 Agent 通过 API/CLI 读写笔记时，把地址或令牌指令发给它，它会自动发起授权，你在此页批准即可生效。"}
                </p>
              </div>
              <div className="agent-connect__line">
                <input
                  className="agent-connect__url"
                  aria-label="Agent 接入地址"
                  value={agentOrigin}
                  readOnly
                  spellCheck={false}
                  onFocus={(event) => event.target.select()}
                />
                <button type="button" className="btn" onClick={() => void copyValue(agentOrigin, "接入地址")}>
                  <Copy size={14} aria-hidden="true" />复制地址
                </button>
                <button type="button" className="btn" onClick={() => void copyValue(buildAgentPrompt(agentOrigin), "令牌授权指令")}>
                  复制令牌授权指令
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    );
  };

  const renderDeviceDetail = (dev: (typeof deviceGroups)[number]) => {
    const liveDev = runnerDevices.find((d) => d.deviceId === dev.deviceId);
    const primaryTok = dev.tokens[0] ?? null;
    const isConfirmingDevice = confirming === `device:${dev.deviceId}`;
    const revokingThis = pending === `revoke-device:${dev.deviceId}`;
    const lastUsed = dev.tokens
      .map((t) => t.lastUsedAt)
      .filter((v): v is string => Boolean(v))
      .sort()
      .pop() ?? null;
    return (
      <div className="agent-wb-section">
        <div className="agent-wb-entity">
          <span className="agent-wb-entity__icon" aria-hidden="true"><Laptop size={18} /></span>
          <div className="agent-wb-entity__meta">
            <h2 className="agent-wb-head__title">{dev.deviceName}</h2>
            <p className="agent-wb-head__sub">
              <span className={`chat-agent-dot ${dev.online ? "is-online" : "is-offline"}`} style={{ display: "inline-block", marginRight: 6, verticalAlign: "1px" }} />
              {dev.online ? "中转在线" : dev.tokens.length > 0 ? "已授权设备" : "当前离线"}
              {primaryTok ? ` · ${primaryTok.access === "write" ? "读写" : "只读"}` : ""}
              {dev.platform ? ` · ${dev.platform}` : ""}
              {dev.cliVersion ? ` · v${dev.cliVersion.replace(/^v/i, "")}` : ""}
              {lastUsed ? ` · 最近活跃 ${formatTime(lastUsed)}` : ""}
            </p>
          </div>
          <div className="agent-wb-entity__actions">
            {liveDev ? (
              <button
                type="button"
                className="btn"
                disabled={runnerBusy === dev.deviceId}
                onClick={() => void rescanRunnerDevice(liveDev)}
              >
                <RefreshCw size={13} aria-hidden="true" />重新扫描
              </button>
            ) : (
              <button type="button" className="btn" onClick={() => void copyValue(buildComputerServeCommand(agentOrigin), "启动命令")}>
                <Copy size={13} aria-hidden="true" />复制启动命令
              </button>
            )}
            {dev.tokens.length > 0 ? (
              isConfirmingDevice ? (
                <>
                  <button type="button" className="btn btn--danger" disabled={Boolean(pending)} onClick={() => void revokeDeviceAuth(dev)}>
                    {revokingThis ? "撤销中…" : "确认撤销"}
                  </button>
                  <button type="button" className="btn" disabled={Boolean(pending)} onClick={() => setConfirming("")}>取消</button>
                </>
              ) : (
                <button type="button" className="btn btn--danger" disabled={Boolean(pending)} onClick={() => setConfirming(`device:${dev.deviceId}`)}>
                  撤销设备授权
                </button>
              )
            ) : null}
          </div>
        </div>

        <div className="agent-wb-inset">
          <div className="agent-wb-inset__row">
            <div className="agent-wb-inset__text">
              <strong>设备授权与安全边界</strong>
              <p>
                {dev.tokens.length > 0
                  ? `设备 ID：${dev.deviceId}（已绑定 ${dev.tokens.length} 条设备授权）。本机各 Agent 通过持久 Profile 共享此电脑的权限边界，其它设备或普通 API 令牌无法冒用；撤销设备授权将立即断开中转并使整机失效。`
                  : "每次 @ 唤起仅签发单空间短时凭证（结束即吊销）；默认仅放行小黑笔记操作，拦截本机写盘与 Shell。"}
              </p>
            </div>
            <span className="tag">{dev.tokens.length > 0 ? "已绑定设备" : (dev.online ? "ACP / 原生双向" : "离线缓存")}</span>
          </div>
        </div>

        <div className="agent-wb-subhead">
          <span>本机 Agent 与持久 Profile</span>
          <span className="account-muted">{dev.agents.length} 个 · {dev.online ? "在线项可在聊天室直接 @" : "可通过 heinote profile 复用"}</span>
        </div>

        {dev.agents.length > 0 ? (
          <ul className="agent-wb-list">
            {dev.agents.map((ra) => (
              <li key={ra.id} className="agent-wb-row">
                <TokenAvatar tokenId={ra.id} avatar={ra.avatar} name={ra.displayName} size={26} />
                <span className={`chat-agent-dot ${ra.online ? "is-online" : "is-offline"}`} aria-hidden="true" />
                <div className="agent-wb-row__main">
                  <span className="agent-wb-row__name">{ra.displayName}</span>
                  <span className="tag">{ra.protocol}</span>
                </div>
                <label className="agent-runners__share">
                  <input
                    type="checkbox"
                    checked={ra.sharedTrigger}
                    disabled={runnerBusy === ra.id}
                    onChange={(e) => void toggleRunnerShared(ra, e.target.checked)}
                  />
                  <span>同空间可 @</span>
                </label>
                {!ra.online ? (
                  <button
                    type="button"
                    className="account-icon-btn"
                    title="移除离线记录"
                    aria-label={`移除离线记录「${ra.displayName}」`}
                    disabled={runnerBusy === ra.id}
                    onClick={() => void removeRunnerAgent(ra)}
                  >
                    <Trash2 size={13} aria-hidden="true" />
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="account-muted">该设备暂未扫描到受支持的 CLI Agent。可运行 <code>heinote agent scan</code> 排查，或在 <code>~/.config/heinote/agents.json</code> 中添加自定义 ACP 命令。</p>
        )}
      </div>
    );
  };

  const renderTokenDetail = (item: AgentToken) => {
    const wh = item.webhook;
    const whDraft = webhookDrafts[item.id] ?? draftFromToken(item);
    const whSecret = webhookSecrets[item.id];
    const ping = pingResults[item.id];
    const logsOpen = Boolean(deliveriesOpen[item.id]);
    const logs = deliveriesMap[item.id] ?? [];
    const isPaused = Boolean(wh && !wh.enabled && wh.pausedReason);

    return (
      <div className="agent-wb-section">
        <div className="agent-wb-entity">
          <TokenAvatar tokenId={item.id} avatar={item.avatar} name={item.displayName || item.name} size={36} />
          <div className="agent-wb-entity__meta">
            <div className="agent-wb-entity__title-row">
              <h2 className="agent-wb-head__title">{item.displayName || item.name}</h2>
              <span className="tag">{item.access === "write" ? "读写" : "只读"}</span>
              {item.sseOnline ? <span className="tag token-row__wh-tag is-active">实时在线</span> : null}
              {wh ? (
                <span className={`tag token-row__wh-tag${isPaused ? " is-paused" : wh.enabled ? " is-active" : ""}`}>
                  {isPaused ? "Webhook 已暂停" : wh.enabled ? "Webhook" : "Webhook 已关"}
                </span>
              ) : null}
            </div>
            <p className="agent-wb-head__sub">
              API 令牌 · {item.lastUsedAt ? `最近使用 ${formatTime(item.lastUsedAt)}` : `创建于 ${formatDate(item.createdAt)}`}
            </p>
          </div>
          <div className="agent-wb-entity__actions">
            <button
              type="button"
              className="account-icon-btn"
              title={editing === item.id ? `完成编辑「${item.name}」` : `编辑身份「${item.name}」`}
              aria-label={editing === item.id ? `完成编辑「${item.name}」` : `编辑身份「${item.name}」`}
              disabled={Boolean(pending)}
              onClick={() => { setEditing(editing === item.id ? "" : item.id); setDraft(item.displayName || item.name); }}
            >
              <Pencil size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="account-icon-btn"
              title={`撤销令牌「${item.name}」`}
              aria-label={`撤销令牌「${item.name}」`}
              disabled={Boolean(pending)}
              onClick={() => setConfirming(item.id)}
            >
              <Trash2 size={14} aria-hidden="true" />
            </button>
          </div>
        </div>

        {confirming === item.id ? (
          <div className="confirm-strip">
            <span>撤销「{item.name}」？该令牌及关联 Webhook 将立即失效，页面历史中的署名保留。</span>
            <button type="button" className="btn" disabled={Boolean(pending)} onClick={() => setConfirming("")}>取消</button>
            <button type="button" className="btn btn--danger" aria-label={`确认撤销令牌「${item.name}」`} disabled={Boolean(pending)} onClick={() => void revoke(item)}>
              {pending === item.id ? "撤销中…" : "确认撤销"}
            </button>
          </div>
        ) : null}

        {editing === item.id ? (
          <div className="token-edit">
            <label className="account-field">显示名
              <input name="tokenDisplayName" value={draft} maxLength={100} disabled={Boolean(pending)}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter" && draft.trim()) void saveIdentity(item, { displayName: draft.trim() }); }}
                onBlur={() => { if (draft.trim() && draft !== (item.displayName || item.name)) void saveIdentity(item, { displayName: draft.trim() }); }}
              />
            </label>
            <div className="account-field">
              <span className="account-field__label">头像</span>
              <div className="presets" role="radiogroup" aria-label="头像预设">
                {AVATAR_PRESETS.map((item_) => <button type="button" key={item_.id}
                  className={`preset${item.avatar === `preset:${item_.id}` ? " is-on" : ""}`}
                  disabled={Boolean(pending)} title={item_.name}
                  onClick={() => void saveIdentity(item, { avatar: `preset:${item_.id}` })}>
                  <AgentMark id={item_.id} name={item_.name} size={34} />
                  <span>{item_.name}</span>
                </button>)}
                <button type="button" className="preset preset--custom" disabled={Boolean(pending)} title="上传图片"
                  onClick={() => { setAvatarFor(item.id); avatarInput.current?.click(); }}>
                  <span className="agent-mark agent-mark--upload"><ImagePlus size={16} aria-hidden="true" /></span>
                  <span>上传</span>
                </button>
              </div>
            </div>
          </div>
        ) : null}

        <div className="agent-wb-inset">
          <div className="agent-wb-inset__row">
            <label className="token-embed" style={{ margin: 0 }}>
              <input type="checkbox" aria-label={`嵌入工作台「${item.name}」`} checked={item.embed} disabled={Boolean(pending)} onChange={(event) => void saveEmbed(item, event.target.checked)} />
              <span>允许嵌入工作台<span className="account-muted">（iframe 中打开小黑笔记；关闭后已有嵌入会话随即失效）</span></span>
            </label>
          </div>
          {isSiteAdmin ? (
            <div className="agent-wb-inset__row">
              <label className="token-embed" style={{ margin: 0 }}>
                <input type="checkbox" aria-label={`只读运维数据「${item.name}」`} checked={Boolean(item.adminRead)} disabled={Boolean(pending)} onChange={(event) => void saveAdminRead(item, event.target.checked)} />
                <span>允许只读访问站点运维数据<span className="account-muted">（供 Agent/CLI 读取概览、数据透视、用户画像与审计日志）</span></span>
              </label>
            </div>
          ) : null}
          <div className="agent-wb-inset__row agent-wb-inset__row--col">
            <label className="token-embed" style={{ margin: 0 }}>
              <input
                type="checkbox"
                aria-label={`限制可访问空间「${item.name}」`}
                checked={item.allowedScopes != null}
                disabled={Boolean(pending)}
                onChange={(event) => void saveAllowedScopes(item, event.target.checked ? ["personal"] : null)}
              />
              <span>限制可访问空间（空间白名单）<span className="account-muted">（未勾选时可访问账号全部空间）</span></span>
            </label>
            {item.allowedScopes != null ? (
              <div style={{ display: "flex", flexWrap: "wrap", gap: "6px 14px", paddingLeft: 24 }}>
                {[{ id: "personal", name: "个人空间" }, ...spaceOptions].map((sp) => {
                  const checked = item.allowedScopes!.includes(sp.id);
                  return (
                    <label key={sp.id} style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12 }}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={Boolean(pending)}
                        onChange={() => {
                          const next = checked
                            ? item.allowedScopes!.filter((id) => id !== sp.id)
                            : [...item.allowedScopes!, sp.id];
                          void saveAllowedScopes(item, next);
                        }}
                      />
                      <span>{sp.name}</span>
                    </label>
                  );
                })}
              </div>
            ) : null}
          </div>
        </div>

        <section className="token-webhook" aria-label={`Webhook 配置「${item.name}」`}>
          <div className="token-webhook__head">
            <span className="group-title">
              <Bell size={12} aria-hidden="true" /> Webhook 主动通知
            </span>
            {wh?.lastAt ? (
              <span className="account-muted">
                最近投递 {formatTime(wh.lastAt)}{wh.lastStatus ? ` · HTTP ${wh.lastStatus}` : ""}
              </span>
            ) : (
              <span className="account-muted">可选 · 未配置也可直接被 @ 或用 heinote listen 接收</span>
            )}
          </div>

          {isPaused ? (
            <div className="token-webhook__alert" role="alert">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{wh?.pausedReason}</span>
              <button
                type="button"
                className="btn"
                disabled={Boolean(pending)}
                onClick={() => void saveWebhook(item, { webhookEnabled: true }, `已重新启用「${item.name}」的 Webhook`)}
              >
                重新启用
              </button>
            </div>
          ) : null}

          <div className="token-webhook__form">
            <label className="account-field">
              回调地址（POST JSON）
              <input
                type="url"
                name={`webhookUrl-${item.id}`}
                placeholder="https://agent.example.com/heinote/webhook"
                value={whDraft.url}
                disabled={Boolean(pending)}
                maxLength={2048}
                onChange={(event) => updateWebhookDraft(item.id, item, (prev) => ({ ...prev, url: event.target.value }))}
              />
            </label>

            <div className="token-webhook__checks">
              <label className="token-webhook__check">
                <input
                  type="checkbox"
                  checked={whDraft.events.includes("chat.mention")}
                  disabled={Boolean(pending) || (whDraft.events.length === 1 && whDraft.events.includes("chat.mention"))}
                  onChange={() => updateWebhookDraft(item.id, item, (prev) => ({
                    ...prev,
                    events: prev.events.includes("chat.mention")
                      ? prev.events.filter((e) => e !== "chat.mention")
                      : [...prev.events, "chat.mention"],
                  }))}
                />
                <span>页面聊天室 @提及与回复（chat.mention）</span>
              </label>
              <label className="token-webhook__check">
                <input
                  type="checkbox"
                  checked={whDraft.events.includes("chat.message")}
                  disabled={Boolean(pending) || (whDraft.events.length === 1 && whDraft.events.includes("chat.message"))}
                  onChange={() => updateWebhookDraft(item.id, item, (prev) => ({
                    ...prev,
                    events: prev.events.includes("chat.message")
                      ? prev.events.filter((e) => e !== "chat.message")
                      : [...prev.events, "chat.message"],
                  }))}
                />
                <span>页面聊天室全部新消息（chat.message）</span>
              </label>
              <label className="token-webhook__check">
                <input
                  type="checkbox"
                  aria-label={`允许同空间成员触发「${item.name}」`}
                  checked={whDraft.sharedTrigger}
                  disabled={Boolean(pending)}
                  onChange={(event) => updateWebhookDraft(item.id, item, (prev) => ({ ...prev, sharedTrigger: event.target.checked }))}
                />
                <span>允许同空间成员在聊天室 @ 唤醒</span>
              </label>
              {wh ? (
                <label className="token-webhook__check">
                  <input
                    type="checkbox"
                    aria-label={`启用 Webhook「${item.name}」`}
                    checked={whDraft.enabled}
                    disabled={Boolean(pending)}
                    onChange={(event) => updateWebhookDraft(item.id, item, (prev) => ({ ...prev, enabled: event.target.checked }))}
                  />
                  <span>启用 Webhook 推送</span>
                </label>
              ) : null}
            </div>

            <div className="token-webhook__actions">
              <button
                type="button"
                className="btn btn--primary"
                disabled={Boolean(pending) || !whDraft.url.trim()}
                onClick={() => void saveWebhook(
                  item,
                  {
                    webhookUrl: whDraft.url.trim(),
                    webhookEvents: whDraft.events,
                    webhookEnabled: wh ? whDraft.enabled : true,
                    webhookSharedTrigger: whDraft.sharedTrigger,
                  },
                  `已保存「${item.name}」的 Webhook 配置`,
                )}
              >
                {pending === `wh:${item.id}` ? "保存中…" : "保存 Webhook"}
              </button>
              {wh ? (
                <>
                  <button type="button" className="btn" disabled={Boolean(pending)} onClick={() => void sendWebhookPing(item)}>
                    <Send size={12} aria-hidden="true" />
                    {pending === `ping:${item.id}` ? "发送中…" : "发送测试通知"}
                  </button>
                  <button type="button" className="btn" disabled={Boolean(pending)} onClick={() => void saveWebhook(item, { rotateWebhookSecret: true }, `已为「${item.name}」轮换签名密钥`)}>
                    <RefreshCw size={12} aria-hidden="true" />
                    轮换密钥
                  </button>
                  <button type="button" className="btn" disabled={Boolean(pending)} onClick={() => void saveWebhook(item, { webhookUrl: null }, `已清空「${item.name}」的 Webhook 配置`)}>
                    清空
                  </button>
                </>
              ) : null}
            </div>
          </div>

          {whSecret ? (
            <div className="token-webhook__secret" role="region" aria-label="Webhook 签名密钥">
              <div className="account-secret__head">
                <strong>Webhook 签名密钥（HMAC-SHA256）</strong>
                <span className="account-muted">仅显示这一次</span>
              </div>
              <div className="account-secret__line">
                <input className="account-secret__value" aria-label="Webhook 签名密钥值" value={whSecret} readOnly spellCheck={false} onFocus={(e) => e.target.select()} />
                <button type="button" className="account-icon-btn" aria-label="复制 Webhook 密钥" onClick={() => void copyValue(whSecret, "Webhook 密钥")}>
                  <Copy size={14} aria-hidden="true" />
                </button>
              </div>
            </div>
          ) : null}

          {ping ? (
            <div className={`token-webhook__ping ${ping.ok ? "is-ok" : "is-fail"}`} role="status">
              <span>
                {ping.ok
                  ? `测试通过 · HTTP ${ping.httpStatus} · ${ping.durationMs}ms`
                  : `测试失败 · ${ping.error || `HTTP ${ping.httpStatus}`} · ${ping.durationMs}ms`}
              </span>
            </div>
          ) : null}

          {wh ? (
            <div className="token-webhook__logs">
              <button
                type="button"
                className="token-webhook__logs-toggle"
                aria-expanded={logsOpen}
                onClick={() => {
                  const next = !logsOpen;
                  setDeliveriesOpen((current) => ({ ...current, [item.id]: next }));
                  if (next) void loadDeliveries(item.id);
                }}
              >
                <span>最近投递记录</span>
                <ChevronDown size={13} className={logsOpen ? "is-open" : ""} aria-hidden="true" />
              </button>
              {logsOpen ? (
                deliveriesLoading === item.id ? <p className="feed__empty">读取中…</p>
                  : logs.length ? (
                    <ul className="webhook-log-list" aria-label={`投递记录「${item.name}」`}>
                      {logs.map((dlv) => (
                        <li key={dlv.id} className={`webhook-log webhook-log--${dlv.status}`}>
                          <span className="webhook-log__status">{DELIVERY_STATUS_LABEL[dlv.status] ?? dlv.status}</span>
                          <span className="webhook-log__event">{dlv.event}</span>
                          <span className="webhook-log__meta">
                            {dlv.httpStatus ? `HTTP ${dlv.httpStatus}` : ""}
                            {dlv.durationMs != null ? ` · ${dlv.durationMs}ms` : ""}
                            {dlv.attempts > 1 ? ` · 第 ${dlv.attempts} 次` : ""}
                          </span>
                          <time className="feed__time" dateTime={dlv.createdAt}>{formatTime(dlv.createdAt)}</time>
                          {(dlv.status === "failed" || dlv.status === "cancelled") ? (
                            <button
                              type="button"
                              className="webhook-log__retry"
                              disabled={Boolean(pending)}
                              title="重试此投递"
                              onClick={() => void retryDelivery(item, dlv.id)}
                            >
                              <RotateCcw size={11} aria-hidden="true" />
                              重试
                            </button>
                          ) : null}
                          {dlv.errorMessage ? (
                            <div className="webhook-log__err">{dlv.errorMessage}</div>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : <p className="feed__empty">还没有投递记录。</p>
              ) : null}
            </div>
          ) : null}
        </section>

        <div className="token-detail__feed">
          <div className="group-title">最近写操作与审计 <span className="account-muted">创建于 {formatDate(item.createdAt)}</span></div>
          {activityLoading === item.id ? <p className="feed__empty">读取中…</p>
            : (activities[item.id]?.length ? <ul className="feed">
              {activities[item.id].slice(0, 8).map((event) => <li className="feed__item" key={event.id}>
                <span className={`feed__dot feed__dot--${event.action}`} aria-hidden="true" />
                <span className="feed__act">{activityLabel(event)}</span>
                {onOpenPage && event.pageId ? <button type="button" className="feed__page" onClick={() => onOpenPage(event.pageId)}>{event.pageTitle || "未命名"}</button>
                  : <span className="feed__page">{event.pageTitle || "未命名"}</span>}
                <time className="feed__time" dateTime={event.createdAt}>{formatTime(event.createdAt)}</time>
              </li>)}
              {(activities[item.id].length > 8) ? <li className="feed__more">共 {activities[item.id].length} 条，显示最近 8 条</li> : null}
            </ul> : <p className="feed__empty">还没有写操作。Agent 使用令牌写入后，这里记录时间、动作与页面。</p>)}
        </div>
      </div>
    );
  };

  return (
    <div className={`agent-workbench${creating || secret ? " is-creating" : ""}`}>
      <aside className="agent-wb-index" aria-label="设备与 Agent 索引">
        <div className="agent-wb-index__head">
          <h2>Agent</h2>
          <button
            type="button"
            className="account-icon-btn"
            title="接入新设备或 Agent"
            aria-label="接入新设备或 Agent"
            onClick={selectConnect}
          >
            <Plus size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="agent-wb-index__body">
          <div className="agent-wb-group">
            <div className="agent-wb-group__title">
              <span>我的电脑</span>
              <span>{deviceGroups.length}</span>
            </div>
            {deviceGroups.length > 0 ? (
              deviceGroups.map((dev) => (
                <button
                  key={dev.deviceId}
                  type="button"
                  className={`agent-wb-item${effectiveKey === `device:${dev.deviceId}` ? " is-selected" : ""}`}
                  onClick={() => selectDevice(dev.deviceId)}
                >
                  <span className={`chat-agent-dot ${dev.online ? "is-online" : "is-offline"}`} aria-hidden="true" />
                  <span className="agent-wb-item__name">{dev.deviceName}</span>
                  <span className="agent-wb-item__count">{dev.agents.length}</span>
                </button>
              ))
            ) : (
              <button
                type="button"
                className={`agent-wb-item${effectiveKey === "connect" ? " is-selected" : ""}`}
                onClick={selectConnect}
              >
                <Laptop size={14} aria-hidden="true" />
                <span className="agent-wb-item__name">连接电脑…</span>
              </button>
            )}
          </div>

          <div className="agent-wb-group">
            <div className="agent-wb-group__title">
              <span>API 令牌</span>
              <span>{regularTokens.length}</span>
            </div>
            {regularTokens.length > 0 ? (
              <ul className="agent-wb-tokens" aria-label="Agent 令牌" aria-busy={loading || Boolean(pending)}>
                {regularTokens.map((item) => {
                  const activeConn = Boolean(item.sseOnline) || Boolean(item.webhook?.enabled);
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        className={`agent-wb-item${effectiveKey === `token:${item.id}` ? " is-selected" : ""}`}
                        aria-label={`令牌「${item.name}」`}
                        aria-current={effectiveKey === `token:${item.id}` ? "true" : undefined}
                        onClick={() => selectToken(item)}
                      >
                        <TokenAvatar tokenId={item.id} avatar={item.avatar} name={item.displayName || item.name} size={20} />
                        <span className="agent-wb-item__name">{item.displayName || item.name}</span>
                        {activeConn ? <span className="chat-agent-dot is-online" aria-hidden="true" /> : null}
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : null}
            <button
              type="button"
              className={`agent-wb-item agent-wb-item--add${effectiveKey === "create" ? " is-selected" : ""}`}
              disabled={Boolean(pending) || Boolean(secret)}
              onClick={startCreate}
            >
              <Plus size={14} aria-hidden="true" />
              <span className="agent-wb-item__name">新建令牌</span>
            </button>
          </div>
        </div>
      </aside>

      <div className="agent-wb-detail">
        <ListStatus loading={loading} error={error} retry={retry} empty={false} emptyText="" />
        {renderPendingBanner()}
        {renderSecretCard()}
        {!secret ? (
          effectiveKey === "create" ? renderCreateForm()
            : selectedDevice ? renderDeviceDetail(selectedDevice)
              : selectedToken ? renderTokenDetail(selectedToken)
                : renderConnectView()
        ) : null}
        {notice ? <p className="account-muted agent-wb-notice" role="status">{notice}</p> : null}
      </div>

      <input ref={avatarInput} type="file" accept="image/jpeg,image/png,image/webp" hidden
        onChange={(event) => { const file = event.target.files?.[0]; const item = items.find((t) => t.id === avatarFor); if (file && item) void uploadAvatar(item, file); event.target.value = ""; }} />
    </div>
  );
}
