import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useUi } from "../../app/ui-context";
import { useWorkspace } from "../../app/workspace-context";
import { subscribeChatEvents } from "../../collaboration/client";
import { createId } from "../../core/ids";
import { formatFileSize, getFileUploadLimits } from "../../core/files";
import type {
  ChatAgentCandidate,
  ChatAgentRunStatus,
  ChatMessageDto,
  ChatMode,
  ChatPageListResponse,
  ChatQuoteSnapshot,
  ChatRealtimeEvent,
  ChatUnreadItem,
  ChatUnreadSummary,
  PublicChatListResponse,
} from "../../core/page-chat";
import type { StoredFile } from "../../core/types";
import {
  getDesktopAlertState,
  isWindowInBackground,
  refreshNotificationPermission,
  resolveChatBadgeCount,
  showSystemNotification,
  subscribeDesktopAlertState,
  syncUnreadIndicators,
} from "../../platform/desktop-alerts";
import { api, errorMessage } from "../account/api";
import { buildScopeUrl, getRemoteMount, requestForScope, rewriteRemoteAvatarUrl, wireScopeOf } from "../../platform/remote-mounts";
import { notifyPageQuotesChanged } from "./usePageQuotes";

const EMPTY_SUMMARY: ChatUnreadSummary = { totalUnread: 0, totalMentions: 0, pages: [] };

let storeUserId = "";
let storeSummary: ChatUnreadSummary = EMPTY_SUMMARY;
let watchCount = 0;
let stopSocket: (() => void) | null = null;
let stopFocus: (() => void) | null = null;
let fetchSeq = 0;
let activeOpenChatPageId = "";
const storeListeners = new Set<() => void>();

function emitUnread(): void {
  for (const listener of [...storeListeners]) listener();
}

export function setActiveOpenChatPage(pageId: string): void {
  activeOpenChatPageId = pageId;
}

export async function refreshChatUnread(expectedUserId?: string): Promise<void> {
  const uid = expectedUserId ?? storeUserId;
  if (!uid) return;
  const seq = ++fetchSeq;
  try {
    const summary = await api<ChatUnreadSummary>("/api/v1/chat/unread");
    if (seq !== fetchSeq || storeUserId !== uid) return;
    storeSummary = summary;
    emitUnread();
  } catch {
    /* keep existing summary on transient failure */
  }
}

function acquireUnreadWatch(userId: string): () => void {
  if (storeUserId !== userId) {
    storeUserId = userId;
    storeSummary = EMPTY_SUMMARY;
    fetchSeq += 1;
    stopSocket?.();
    stopSocket = null;
    stopFocus?.();
    stopFocus = null;
  }
  watchCount += 1;
  if (!stopSocket && userId) {
    void refreshChatUnread(userId);
    stopSocket = subscribeChatEvents((event) => {
      if (storeUserId !== userId) return;
      if (event.action === "created" || event.action === "deleted" || event.action === "read") {
        void refreshChatUnread(userId);
      }
    });
    const onFocus = () => {
      if (storeUserId === userId) void refreshChatUnread(userId);
    };
    window.addEventListener("focus", onFocus);
    stopFocus = () => window.removeEventListener("focus", onFocus);
  }
  return () => {
    watchCount = Math.max(0, watchCount - 1);
    if (watchCount === 0) {
      stopSocket?.();
      stopSocket = null;
      stopFocus?.();
      stopFocus = null;
    }
  };
}

/** Reactive global chat unread summary across personal & joined spaces. */
export function useChatUnread(enabled = true): {
  summary: ChatUnreadSummary;
  unreadByPage: Map<string, ChatUnreadItem>;
  refresh: () => Promise<void>;
} {
  const { platform, shareToken } = useWorkspace();
  const userId = enabled && !shareToken ? (platform?.bootstrap.user.id ?? "") : "";
  const [summary, setSummary] = useState<ChatUnreadSummary>(() => (userId && storeUserId === userId ? storeSummary : EMPTY_SUMMARY));

  useEffect(() => {
    if (!userId) {
      setSummary(EMPTY_SUMMARY);
      return;
    }
    const sync = () => setSummary(storeSummary);
    storeListeners.add(sync);
    const release = acquireUnreadWatch(userId);
    sync();
    return () => {
      storeListeners.delete(sync);
      release();
    };
  }, [userId]);

  const unreadByPage = new Map<string, ChatUnreadItem>();
  for (const item of summary.pages) unreadByPage.set(item.pageId, item);

  const refresh = useCallback(async () => {
    if (userId) await refreshChatUnread(userId);
  }, [userId]);

  return { summary, unreadByPage, refresh };
}

/** App-level WebSocket listener keeping Dock/Taskbar/tab unread badges in sync
 *  and showing quiet Toasts or OS desktop notifications on @mentions, replies,
 *  or new external reader messages on public share links. */
export function useChatNotifications(): void {
  const { platform, shareToken, selectPage, openLocatedPage, preferences, setPreference } = useWorkspace();
  const { toast, openChat } = useUi();
  const userId = !shareToken ? (platform?.bootstrap.user.id ?? "") : "";
  const { summary } = useChatUnread(Boolean(userId));
  const alertState = useSyncExternalStore(
    subscribeDesktopAlertState,
    getDesktopAlertState,
    getDesktopAlertState,
  );
  const alertStateRef = useRef(alertState);
  alertStateRef.current = alertState;
  const sidebarViewRef = useRef(preferences.sidebar_view);
  sidebarViewRef.current = preferences.sidebar_view;

  // Keep PWA app icon badge (Dock / Taskbar), tab title, and tab favicon synchronized.
  const badgeCount = userId ? resolveChatBadgeCount(summary, alertState.badgeScope) : 0;
  useEffect(() => {
    if (shareToken) return;
    syncUnreadIndicators(badgeCount);
  }, [badgeCount, shareToken]);

  useEffect(() => {
    if (shareToken) return;
    const onFocus = () => {
      refreshNotificationPermission();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      syncUnreadIndicators(0);
    };
  }, [shareToken]);

  useEffect(() => {
    if (!userId) return;
    const seen = new Set<string>();
    return subscribeChatEvents((event: ChatRealtimeEvent) => {
      if (event.action !== "created" || !event.messageId) return;
      if (seen.has(event.messageId)) return;
      seen.add(event.messageId);
      if (seen.size > 200) seen.clear();

      // Skip own human messages. When the window is focused on this page's open chat drawer,
      // the user is already reading the thread in real time.
      const isOwnHuman = event.authorUserId === userId && !event.message?.author.isAgent;
      if (isOwnHuman) return;
      const background = isWindowInBackground();
      if (!background && activeOpenChatPageId === event.pageId) return;

      const mentionedMe = Boolean(event.mentionedUserIds?.includes(userId));
      const repliedMe = event.replyToAuthorId === userId;
      const isPublicExternal = event.source === "public";

      if (!mentionedMe && !repliedMe && !isPublicExternal) return;

      const who = event.authorName || "有人";
      const excerpt = event.excerpt ? `：${event.excerpt.slice(0, 48)}` : "";
      const prefix = mentionedMe
        ? `${who} 在讨论中提到了你`
        : repliedMe
          ? `${who} 回复了你的讨论`
          : `外部读者 ${who} 在公开页留言`;
      const targetPageId = event.pageId;
      const targetMessageId = event.messageId;

      const jumpToChat = () => {
        void (async () => {
          const opened = await openLocatedPage(targetPageId);
          if (!opened) selectPage(targetPageId);
          if (sidebarViewRef.current === "memos" || sidebarViewRef.current === "todos") {
            setPreference("sidebar_view", "files");
          }
          openChat({ pageId: targetPageId, messageId: targetMessageId });
        })();
      };

      const alerts = alertStateRef.current;
      if (background && alerts.systemNotificationsEnabled && alerts.notificationPermission === "granted") {
        const title = mentionedMe
          ? `${who} 提到了你`
          : repliedMe
            ? `${who} 回复了你`
            : `外部读者 ${who} 留言`;
        showSystemNotification({
          title,
          body: event.excerpt || "点击查看这条讨论",
          icon: event.message?.author.avatarUrl ?? null,
          tag: `heinote-chat-${targetMessageId}`,
          url: `/?page=${encodeURIComponent(targetPageId)}&chat=${encodeURIComponent(targetMessageId)}`,
          onClick: jumpToChat,
        });
        return;
      }

      toast(`${prefix}${excerpt}`, "info", {
        action: {
          label: "查看讨论",
          onClick: jumpToChat,
        },
      });
    });
  }, [openChat, openLocatedPage, selectPage, setPreference, toast, userId]);
}

function sanitizeFileName(name: string): string {
  return (name || "file").replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, "_").slice(0, 80) || "file";
}

function measureImageFile(file: File): Promise<{ width?: number; height?: number }> {
  if (!file.type.startsWith("image/")) return Promise.resolve({});
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const dims = img.naturalWidth > 0 && img.naturalHeight > 0
        ? { width: img.naturalWidth, height: img.naturalHeight }
        : {};
      URL.revokeObjectURL(url);
      resolve(dims);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve({});
    };
    img.src = url;
  });
}

export async function uploadChatAttachment(
  file: File,
  scope: string,
  ownerId: string,
): Promise<StoredFile> {
  const limits = getFileUploadLimits();
  if (file.size > limits.maxFileBytes) {
    throw new Error(`单个聊天附件不能超过 ${formatFileSize(limits.maxFileBytes)}。`);
  }
  const safe = sanitizeFileName(file.name);
  const path = `chat/${createId("att")}-${safe}`;
  const targetScope = scope || "personal";
  const wireTargetScope = wireScopeOf(targetScope);
  const remoteMount = getRemoteMount(targetScope);
  const mediaType = file.type || "application/octet-stream";
  if (file.size > limits.chunkThresholdBytes) {
    const init = await requestForScope<{ id: string; partSize: number; totalParts: number }>(targetScope, "/api/files/uploads", {
      method: "POST",
      body: JSON.stringify({ scope: wireTargetScope, path, name: file.name || safe, type: mediaType, size: file.size, partSize: limits.partSizeBytes }),
    });
    for (let index = 0; index < init.totalParts; index += 1) {
      const start = index * init.partSize;
      const end = Math.min(file.size, start + init.partSize);
      const partRes = await fetch(buildScopeUrl(targetScope, `/api/files/uploads/${encodeURIComponent(init.id)}/parts/${index}`), {
        method: "PUT",
        credentials: remoteMount ? "omit" : "same-origin",
        headers: {
          "Content-Type": "application/octet-stream",
          ...(remoteMount ? { Authorization: `Bearer ${remoteMount.token}` } : {}),
        },
        body: file.slice(start, end),
      });
      if (!partRes.ok) {
        let message = "附件上传失败。";
        try { const body = (await partRes.json()) as { error?: string }; if (body.error) message = body.error; } catch { /* ignore */ }
        throw new Error(message);
      }
    }
    await requestForScope(targetScope, `/api/files/uploads/${encodeURIComponent(init.id)}/complete`, { method: "POST", body: JSON.stringify({}) });
  } else {
    const response = await fetch(
      buildScopeUrl(targetScope, `/api/files/${encodeURIComponent(wireTargetScope)}?path=${encodeURIComponent(path)}`),
      {
        method: "PUT",
        credentials: remoteMount ? "omit" : "same-origin",
        headers: {
          "Content-Type": mediaType,
          ...(remoteMount ? { Authorization: `Bearer ${remoteMount.token}` } : {}),
        },
        body: file,
      },
    );
    if (!response.ok) {
      let message = "附件上传失败。";
      try {
        const body = (await response.json()) as { error?: string };
        if (body.error) message = body.error;
      } catch { /* ignore */ }
      throw new Error(message);
    }
  }
  const dims = await measureImageFile(file);
  return {
    path,
    owner: ownerId,
    ...(targetScope === "personal" ? {} : { space: targetScope }),
    name: file.name || safe,
    size: file.size,
    type: mediaType,
    ...dims,
  };
}

export interface PageChatController {
  loading: boolean;
  loadingMore: boolean;
  error: string;
  messages: ChatMessageDto[];
  pinnedMessages: ChatMessageDto[];
  hasMore: boolean;
  totalCount: number;
  blockCounts: Record<string, number>;
  canPost: boolean;
  canUpload: boolean;
  canManage: boolean;
  canMentionMembers: boolean;
  agents: ChatAgentCandidate[];
  activeRuns?: ChatAgentRunStatus[];
  chatMode?: ChatMode;
  scope: string;
  searchQuery: string;
  setSearchQuery(q: string): void;
  reload(): Promise<void>;
  loadMore(): Promise<void>;
  loadAround?(messageId: string): Promise<boolean>;
  cancelAgentRun?(runId: string): Promise<void>;
  dismissAgentRun?(runId: string): void;
  send(input: {
    body: string;
    attachments?: StoredFile[];
    replyToId?: string | null;
    quoteBlockId?: string | null;
    quotePreview?: string | null;
    quoteSnapshot?: ChatQuoteSnapshot | null;
  }): Promise<ChatMessageDto>;
  togglePin(messageId: string, pinned: boolean): Promise<ChatMessageDto>;
  remove(messageId: string): Promise<void>;
  react(messageId: string, emoji: string): Promise<ChatMessageDto>;
}

function normalizeChatMessagesForScope(scope: string | undefined, list: ChatMessageDto[]): ChatMessageDto[] {
  if (!getRemoteMount(scope)) return list;
  return list.map((m) => ({
    ...m,
    author: {
      ...m.author,
      avatarUrl: rewriteRemoteAvatarUrl(scope, m.author.avatarUrl) ?? null,
    },
  }));
}

/** Workspace page chat hook backed by `/api/v1/pages/:id/messages*` + WS. */
export function useWorkspacePageChat(pageId: string, open: boolean, scope?: string): PageChatController {
  const [data, setData] = useState<ChatPageListResponse | null>(null);
  const [activeRuns, setActiveRuns] = useState<ChatAgentRunStatus[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const seqRef = useRef(0);

  const markRead = useCallback(async (pid: string, lastMsgId?: string) => {
    if (!pid) return;
    try {
      await requestForScope(scope, `/api/v1/pages/${encodeURIComponent(pid)}/chat/read`, {
        method: "POST",
        body: JSON.stringify(lastMsgId ? { messageId: lastMsgId } : {}),
      });
      if (!getRemoteMount(scope)) void refreshChatUnread();
      notifyPageQuotesChanged(pid);
    } catch { /* ignore */ }
  }, [scope]);

  const load = useCallback(async (query = searchQuery) => {
    if (!pageId || !open) return;
    const seq = ++seqRef.current;
    setLoading(true);
    setError("");
    try {
      const qs = new URLSearchParams();
      if (query.trim()) qs.set("q", query.trim());
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      const raw = await requestForScope<ChatPageListResponse>(scope, `/api/v1/pages/${encodeURIComponent(pageId)}/messages${suffix}`);
      if (seq !== seqRef.current) return;
      const res: ChatPageListResponse = {
        ...raw,
        scope: scope || raw.scope,
        messages: normalizeChatMessagesForScope(scope, raw.messages),
        pinnedMessages: normalizeChatMessagesForScope(scope, raw.pinnedMessages),
      };
      setData(res);
      setActiveRuns(res.activeRuns ?? []);
      if (!query.trim()) {
        const lastId = res.messages[res.messages.length - 1]?.id;
        void markRead(pageId, lastId);
      }
    } catch (reason) {
      if (seq !== seqRef.current) return;
      setError(errorMessage(reason));
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [markRead, open, pageId, scope, searchQuery]);

  useEffect(() => {
    if (!open || !pageId) {
      setActiveOpenChatPage("");
      return;
    }
    setActiveOpenChatPage(pageId);
    void load(searchQuery);
    return () => { setActiveOpenChatPage(""); };
  }, [load, open, pageId, searchQuery]);

  const prevPageIdRef = useRef(pageId);
  // Reset search only when switching away from a previous page
  useEffect(() => {
    if (prevPageIdRef.current !== pageId) {
      prevPageIdRef.current = pageId;
      setSearchQuery("");
      setActiveRuns([]);
    }
  }, [pageId]);

  // Real-time WebSocket updates for the open page
  useEffect(() => {
    if (!open || !pageId) return;
    return subscribeChatEvents((event) => {
      if (event.action === "agents_changed") {
        void load(searchQuery);
        return;
      }
      if (event.pageId !== pageId) return;
      if (event.action === "agent_run" && event.run) {
        const incoming = event.run;
        setActiveRuns((prev) => {
          if (incoming.phase === "done" || incoming.phase === "cancelled") {
            return prev.filter((r) => r.runId !== incoming.runId);
          }
          const idx = prev.findIndex((r) => r.runId === incoming.runId);
          if (idx === -1) return [...prev, incoming];
          const next = [...prev];
          next[idx] = incoming;
          return next;
        });
        return;
      }
      if (event.action === "created" && event.message) {
        void load(searchQuery);
        void markRead(pageId, event.messageId);
      } else if (event.action === "updated" || event.action === "reaction" || event.action === "deleted") {
        void load(searchQuery);
      }
    });
  }, [load, markRead, open, pageId, searchQuery]);

  const loadMore = useCallback(async () => {
    if (!pageId || !data?.hasMore || !data.nextBefore || loadingMore || searchQuery.trim()) return;
    setLoadingMore(true);
    try {
      const raw = await requestForScope<ChatPageListResponse>(
        scope,
        `/api/v1/pages/${encodeURIComponent(pageId)}/messages?before=${encodeURIComponent(data.nextBefore)}`,
      );
      const res: ChatPageListResponse = {
        ...raw,
        messages: normalizeChatMessagesForScope(scope, raw.messages),
        pinnedMessages: normalizeChatMessagesForScope(scope, raw.pinnedMessages),
      };
      setData((prev) => {
        if (!prev) return res;
        const existingIds = new Set(prev.messages.map((m) => m.id));
        const older = res.messages.filter((m) => !existingIds.has(m.id));
        return {
          ...prev,
          messages: [...older, ...prev.messages],
          hasMore: res.hasMore,
          nextBefore: res.nextBefore,
        };
      });
    } finally {
      setLoadingMore(false);
    }
  }, [data?.hasMore, data?.nextBefore, loadingMore, pageId, scope, searchQuery]);

  const send = useCallback(async (input: {
    body: string;
    attachments?: StoredFile[];
    replyToId?: string | null;
    quoteBlockId?: string | null;
    quotePreview?: string | null;
    quoteSnapshot?: ChatQuoteSnapshot | null;
  }) => {
    const rawCreated = await requestForScope<ChatMessageDto>(scope, `/api/v1/pages/${encodeURIComponent(pageId)}/messages`, {
      method: "POST",
      body: JSON.stringify(input),
    });
    const created = normalizeChatMessagesForScope(scope, [rawCreated])[0]!;
    setData((prev) => {
      if (!prev) return prev;
      if (prev.messages.some((m) => m.id === created.id)) return prev;
      const nextBlockCounts = { ...prev.blockCounts };
      if (created.quoteBlockId) {
        nextBlockCounts[created.quoteBlockId] = (nextBlockCounts[created.quoteBlockId] ?? 0) + 1;
      }
      return {
        ...prev,
        messages: [...prev.messages, created],
        totalCount: prev.totalCount + 1,
        blockCounts: nextBlockCounts,
      };
    });
    void refreshChatUnread();
    if (created.quoteBlockId) notifyPageQuotesChanged(pageId);
    return created;
  }, [pageId, scope]);

  const loadAround = useCallback(async (messageId: string): Promise<boolean> => {
    if (!pageId || !messageId) return false;
    const seq = ++seqRef.current;
    setLoading(true);
    setError("");
    try {
      const raw = await requestForScope<ChatPageListResponse>(
        scope,
        `/api/v1/pages/${encodeURIComponent(pageId)}/messages?around=${encodeURIComponent(messageId)}`,
      );
      if (seq !== seqRef.current) return false;
      const res: ChatPageListResponse = {
        ...raw,
        messages: normalizeChatMessagesForScope(scope, raw.messages),
        pinnedMessages: normalizeChatMessagesForScope(scope, raw.pinnedMessages),
      };
      setData(res);
      return res.messages.some((m) => m.id === messageId);
    } catch {
      return false;
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [pageId, scope]);

  const togglePin = useCallback(async (messageId: string, pinned: boolean) => {
    const rawUpdated = await requestForScope<ChatMessageDto>(
      scope,
      `/api/v1/pages/${encodeURIComponent(pageId)}/messages/${encodeURIComponent(messageId)}`,
      { method: "PATCH", body: JSON.stringify({ pinned }) },
    );
    const updated = normalizeChatMessagesForScope(scope, [rawUpdated])[0]!;
    setData((prev) => {
      if (!prev) return prev;
      const pinnedMessages = pinned
        ? [updated, ...prev.pinnedMessages.filter((m) => m.id !== updated.id)]
        : prev.pinnedMessages.filter((m) => m.id !== updated.id);
      return {
        ...prev,
        messages: prev.messages.map((m) => (m.id === updated.id ? updated : m)),
        pinnedMessages,
      };
    });
    return updated;
  }, [pageId, scope]);

  const remove = useCallback(async (messageId: string) => {
    await requestForScope(scope, `/api/v1/pages/${encodeURIComponent(pageId)}/messages/${encodeURIComponent(messageId)}`, {
      method: "DELETE",
    });
    setData((prev) => prev ? {
      ...prev,
      messages: prev.messages.filter((m) => m.id !== messageId),
      pinnedMessages: prev.pinnedMessages.filter((m) => m.id !== messageId),
      totalCount: Math.max(0, prev.totalCount - 1),
    } : prev);
    void refreshChatUnread();
    notifyPageQuotesChanged(pageId);
  }, [pageId, scope]);

  const react = useCallback(async (messageId: string, emoji: string) => {
    const rawUpdated = await requestForScope<ChatMessageDto>(
      scope,
      `/api/v1/pages/${encodeURIComponent(pageId)}/messages/${encodeURIComponent(messageId)}/reactions`,
      { method: "POST", body: JSON.stringify({ emoji }) },
    );
    const updated = normalizeChatMessagesForScope(scope, [rawUpdated])[0]!;
    setData((prev) => prev ? {
      ...prev,
      messages: prev.messages.map((m) => (m.id === updated.id ? updated : m)),
      pinnedMessages: prev.pinnedMessages.map((m) => (m.id === updated.id ? updated : m)),
    } : prev);
    return updated;
  }, [pageId, scope]);

  const cancelAgentRun = useCallback(async (runId: string) => {
    await requestForScope(scope, `/api/v1/runners/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" });
    setActiveRuns((prev) => prev.filter((r) => r.runId !== runId));
  }, [scope]);

  const dismissAgentRun = useCallback((runId: string) => {
    setActiveRuns((prev) => prev.filter((r) => r.runId !== runId));
  }, []);

  const initialPending = Boolean(open && pageId && !error && data?.pageId !== pageId);

  return {
    loading: loading || initialPending,
    loadingMore,
    error,
    messages: data?.messages ?? [],
    pinnedMessages: data?.pinnedMessages ?? [],
    hasMore: data?.hasMore ?? false,
    totalCount: data?.totalCount ?? 0,
    blockCounts: data?.blockCounts ?? {},
    canPost: data?.canPost ?? false,
    canUpload: data?.canUpload ?? false,
    canManage: data?.canManage ?? false,
    canMentionMembers: data?.canMentionMembers ?? false,
    agents: data?.agents ?? [],
    activeRuns,
    scope: data?.scope ?? "personal",
    searchQuery,
    setSearchQuery,
    reload: () => load(searchQuery),
    loadMore,
    loadAround,
    cancelAgentRun,
    dismissAgentRun,
    send,
    togglePin,
    remove,
    react,
  };
}

/** Public share page chat hook backed by `/api/public/:token/messages*`. */
export function usePublicPageChat(
  token: string,
  pageId: string,
  open: boolean,
  enabled: boolean,
  viewerVersion = 0,
): PageChatController {
  const [data, setData] = useState<PublicChatListResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const seqRef = useRef(0);

  const load = useCallback(async (query = searchQuery) => {
    if (!token || !pageId || !open || !enabled) return;
    const seq = ++seqRef.current;
    setLoading(true);
    setError("");
    try {
      const qs = new URLSearchParams({ pageId });
      if (query.trim()) qs.set("q", query.trim());
      const res = await api<PublicChatListResponse>(`/api/public/${encodeURIComponent(token)}/messages?${qs.toString()}`);
      if (seq !== seqRef.current) return;
      setData(res);
    } catch (reason) {
      if (seq !== seqRef.current) return;
      setError(errorMessage(reason));
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [enabled, open, pageId, searchQuery, token]);

  useEffect(() => {
    if (!open || !enabled || !token || !pageId) return;
    void load(searchQuery);
  }, [enabled, load, open, pageId, searchQuery, token, viewerVersion]);

  const prevPublicPageIdRef = useRef(pageId);
  useEffect(() => {
    if (prevPublicPageIdRef.current !== pageId) {
      prevPublicPageIdRef.current = pageId;
      setSearchQuery("");
    }
  }, [pageId]);

  const loadMore = useCallback(async () => {
    if (!token || !pageId || !data?.hasMore || !data.nextBefore || loadingMore || searchQuery.trim()) return;
    setLoadingMore(true);
    try {
      const qs = new URLSearchParams({ pageId, before: data.nextBefore });
      const res = await api<PublicChatListResponse>(`/api/public/${encodeURIComponent(token)}/messages?${qs.toString()}`);
      setData((prev) => {
        if (!prev) return res;
        const existingIds = new Set(prev.messages.map((m) => m.id));
        const older = res.messages.filter((m) => !existingIds.has(m.id));
        return {
          ...prev,
          messages: [...older, ...prev.messages],
          hasMore: res.hasMore,
          nextBefore: res.nextBefore,
        };
      });
    } finally {
      setLoadingMore(false);
    }
  }, [data?.hasMore, data?.nextBefore, loadingMore, pageId, searchQuery, token]);

  const send = useCallback(async (input: {
    body: string;
    replyToId?: string | null;
    quoteBlockId?: string | null;
    quotePreview?: string | null;
    quoteSnapshot?: ChatQuoteSnapshot | null;
  }) => {
    const created = await api<ChatMessageDto>(`/api/public/${encodeURIComponent(token)}/messages`, {
      method: "POST",
      body: JSON.stringify({
        pageId,
        body: input.body,
        replyToId: input.replyToId ?? null,
        quoteBlockId: input.quoteBlockId ?? null,
        quotePreview: input.quotePreview ?? null,
        quoteSnapshot: input.quoteSnapshot ?? null,
      }),
    });
    setData((prev) => {
      if (!prev) return prev;
      if (prev.messages.some((m) => m.id === created.id)) return prev;
      return {
        ...prev,
        messages: [...prev.messages, created],
        totalCount: prev.totalCount + 1,
      };
    });
    if (created.quoteBlockId) notifyPageQuotesChanged(pageId);
    return created;
  }, [pageId, token]);

  const loadAround = useCallback(async (messageId: string): Promise<boolean> => {
    if (!token || !pageId || !messageId) return false;
    const seq = ++seqRef.current;
    setLoading(true);
    setError("");
    try {
      const qs = new URLSearchParams({ pageId, around: messageId });
      const res = await api<PublicChatListResponse>(`/api/public/${encodeURIComponent(token)}/messages?${qs.toString()}`);
      if (seq !== seqRef.current) return false;
      setData(res);
      return res.messages.some((m) => m.id === messageId);
    } catch {
      return false;
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [pageId, token]);

  const togglePin = useCallback(async () => {
    throw new Error("公开页面不支持置顶操作。");
  }, []);

  const remove = useCallback(async (messageId: string) => {
    await api(`/api/public/${encodeURIComponent(token)}/messages/${encodeURIComponent(messageId)}`, {
      method: "DELETE",
    });
    setData((prev) => prev ? {
      ...prev,
      messages: prev.messages.filter((m) => m.id !== messageId),
      pinnedMessages: prev.pinnedMessages.filter((m) => m.id !== messageId),
      totalCount: Math.max(0, prev.totalCount - 1),
    } : prev);
    notifyPageQuotesChanged(pageId);
  }, [pageId, token]);

  const react = useCallback(async (messageId: string, emoji: string) => {
    const updated = await api<ChatMessageDto>(
      `/api/public/${encodeURIComponent(token)}/messages/${encodeURIComponent(messageId)}/reactions`,
      { method: "POST", body: JSON.stringify({ emoji }) },
    );
    setData((prev) => prev ? {
      ...prev,
      messages: prev.messages.map((m) => (m.id === updated.id ? updated : m)),
      pinnedMessages: prev.pinnedMessages.map((m) => (m.id === updated.id ? updated : m)),
    } : prev);
    return updated;
  }, [token]);

  const publicInitialPending = Boolean(open && enabled && token && pageId && !error && data?.pageId !== pageId);

  return {
    loading: loading || publicInitialPending,
    loadingMore,
    error,
    messages: data?.messages ?? [],
    pinnedMessages: data?.pinnedMessages ?? [],
    hasMore: data?.hasMore ?? false,
    totalCount: data?.totalCount ?? 0,
    blockCounts: data?.blockCounts ?? {},
    canPost: data?.canPost ?? false,
    canUpload: false,
    canManage: data?.canManage ?? false,
    canMentionMembers: false,
    agents: [],
    chatMode: data?.chatMode,
    scope: "public",
    searchQuery,
    setSearchQuery,
    reload: () => load(searchQuery),
    loadMore,
    loadAround,
    send,
    togglePin,
    remove,
    react,
  };
}
