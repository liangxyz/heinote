import type { AppBootstrap, CollaboratorPresence, Person, PresenceState, SidebarSort, SpaceMember, SpaceRoster, SpaceSummary } from "../core/types";
import { getFileUploadLimits, setFileUploadLimits, type FileUploadLimits } from "../core/files";
import { setShareOriginInfo, type ShareOriginInfo } from "../core/share-origin";
import type { FileUrl } from "./schema";
import { uuid } from "../core/ids";
import { ApiError, poll, request } from "./http";
import {
  configureCollaboration,
  disconnectRemoteCollaboration,
  isCollaborationConnected,
  onCollaborationConnection,
  sendSpacePresence,
  subscribeSpacePresence,
  subscribeSpacesChanged,
} from "../collaboration/client";
import {
  buildScopeMediaUrl,
  buildScopeUrl,
  getRemoteMount,
  isMountScope,
  loadAndBootstrapRemoteMounts,
  requestForScope,
  rewriteRemoteAvatarUrl,
  subscribeRemoteMounts,
  unmountRemoteSpace,
  wireScopeOf,
} from "./remote-mounts";

const SPACE_POLL_CONNECTED_MS = 30_000;
const SPACE_POLL_DISCONNECTED_MS = 3_000;
const SPACE_PUSH_COALESCE_MS = 80;

export const SHARED_FILES_BUCKET = "page_files";
export interface KnowledgeBaseClient {
  create(input: { requestId: string; name: string; description?: string }): Promise<SpaceSummary>;
  update(spaceId: string, input: { requestId: string; revision: number; name?: string; description?: string; sort?: SidebarSort }): Promise<SpaceSummary>;
  archive(spaceId: string, input: { requestId: string; revision: number; archived: boolean }): Promise<SpaceSummary>;
  transfer(spaceId: string, input: { requestId: string; revision: number; userId: string }): Promise<SpaceSummary>;
  operation(requestId: string): Promise<SpaceSummary | undefined>;
}
export interface PlatformClient {
  readonly bootstrap: AppBootstrap;
  presence: {
    set(state: PresenceState | null, spaceId?: string): Promise<void>;
    watch(listener: (presence: CollaboratorPresence[]) => void, spaceId?: string): Promise<() => void>;
    release(spaceId: string): Promise<void>;
  };
  users: { search(query: string): Promise<Person[]> };
  files: {
    write(
      path: string,
      bytes: Blob,
      options: {
        spaceId?: string;
        mediaType: string;
        name?: string;
        onProgress?: (loaded: number, total: number) => void;
        signal?: AbortSignal;
        resumeUploadId?: string;
        onUploadId?: (uploadId: string | undefined) => void;
      },
    ): Promise<void>;
    read(path: string, options: { spaceId?: string }): Promise<Blob>;
    url(path: string, options: { spaceId?: string }): FileUrl;
    href?(path: string, options?: { spaceId?: string; download?: boolean; name?: string }): string;
    clone?(fromPath: string, toPath: string, options: { fromSpaceId?: string; toSpaceId?: string }): Promise<void>;
  };
  spaces: {
    create(name: string): Promise<{ spaceId: string; name: string }>;
    installations(): Promise<SpaceSummary[]>;
    watchInstallations(listener: (spaces: SpaceSummary[]) => void, options?: { initial?: SpaceSummary[] }): Promise<() => void>;
    members(spaceId: string): Promise<SpaceMember[]>;
    watchRoster(spaceId: string, listener: (roster: SpaceRoster) => void): Promise<() => void>;
    invite(spaceId: string, handle: string, role: "admin" | "editor" | "viewer"): Promise<{ created: boolean }>;
    updateRole(spaceId: string, userId: string, role: "admin" | "editor" | "viewer"): Promise<void>;
    removeMember(spaceId: string, userId: string): Promise<void>;
    revokeInvitation(spaceId: string, invitationId: string): Promise<void>;
    leave(spaceId: string): Promise<void>;
  };
  knowledgeBases: KnowledgeBaseClient;
  close(): Promise<void>;
}

export async function createPlatformClient(knownUser?: Person | null): Promise<PlatformClient> {
  let user = knownUser ?? null;
  if (!user) {
    const session = await request<{ user: Person | null; limits?: Partial<FileUploadLimits> } & Partial<ShareOriginInfo>>("/api/session");
    setFileUploadLimits(session.limits);
    setShareOriginInfo(session);
    user = session.user;
  }
  if (!user) throw new Error("请先登录小黑笔记。");
  configureCollaboration(user.id);
  const stops = new Set<() => void>();
  const spaceChangeTriggers = new Set<(spaceId?: string) => void>();
  const notifyLocalSpaceChange = (spaceId?: string) => {
    for (const trigger of [...spaceChangeTriggers]) trigger(spaceId);
  };
  let pushCoalesceTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingPushAll = false;
  const pendingPushSpaces = new Set<string>();
  const schedulePushSpaceChange = (spaceId?: string) => {
    if (spaceId) pendingPushSpaces.add(spaceId);
    else pendingPushAll = true;
    if (pushCoalesceTimer !== undefined) return;
    pushCoalesceTimer = setTimeout(() => {
      pushCoalesceTimer = undefined;
      const all = pendingPushAll;
      const spaces = [...pendingPushSpaces];
      pendingPushAll = false;
      pendingPushSpaces.clear();
      if (all || spaces.length === 0) notifyLocalSpaceChange();
      else for (const id of spaces) notifyLocalSpaceChange(id);
    }, SPACE_PUSH_COALESCE_MS);
  };
  const stopSpacesPush = subscribeSpacesChanged((spaceId) => schedulePushSpaceChange(spaceId));
  const stopMountsPush = subscribeRemoteMounts(() => schedulePushSpaceChange());
  stops.add(() => {
    if (pushCoalesceTimer !== undefined) {
      clearTimeout(pushCoalesceTimer);
      pushCoalesceTimer = undefined;
    }
    pendingPushSpaces.clear();
    pendingPushAll = false;
    stopSpacesPush();
    stopMountsPush();
  });

  const watch = <T,>(
    read: () => Promise<T>,
    listener: (value: T) => void,
    options: { initial?: T; spaceId?: string } = {},
  ) => {
    const stop = poll(
      read,
      listener,
      () => (isCollaborationConnected() ? SPACE_POLL_CONNECTED_MS : SPACE_POLL_DISCONNECTED_MS),
      {
        initial: options.initial,
        registerTrigger: (trigger) => {
          const onChange = (changedSpaceId?: string) => {
            if (!options.spaceId || !changedSpaceId || changedSpaceId === options.spaceId) {
              trigger();
            }
          };
          spaceChangeTriggers.add(onChange);
          return () => { spaceChangeTriggers.delete(onChange); };
        },
      },
    );
    stops.add(stop);
    return () => { stop(); stops.delete(stop); };
  };
  const json = (method: string, body?: unknown): RequestInit => ({
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const filePath = (path: string, spaceId?: string, extra?: { download?: boolean; name?: string }) => {
    const params = new URLSearchParams({ path });
    if (extra?.download) params.set("download", "1");
    if (extra?.name) params.set("name", extra.name);
    const scope = spaceId ? wireScopeOf(spaceId) : "personal";
    return `/api/files/${encodeURIComponent(scope)}?${params.toString()}`;
  };
  const xhrPut = (
    url: string,
    body: Blob,
    mediaType: string,
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal,
    spaceId?: string,
  ): Promise<void> => {
    const remote = getRemoteMount(spaceId);
    const fullUrl = remote ? `${remote.origin}${url}` : url;
    if (typeof XMLHttpRequest === "undefined") {
      return fetch(fullUrl, {
        method: "PUT",
        credentials: remote ? "omit" : "same-origin",
        body,
        headers: {
          "Content-Type": mediaType,
          ...(remote ? { Authorization: `Bearer ${remote.token}` } : {}),
        },
        signal,
      }).then(async (response) => {
        if (!response.ok) {
          let message = "附件上传失败。";
          let code = "upload_failed";
          try {
            const parsed = await response.json() as { error?: string; code?: string };
            if (parsed?.error) message = parsed.error;
            if (parsed?.code) code = parsed.code;
          } catch { /* ignore */ }
          throw new ApiError(message, response.status, code);
        }
        onProgress?.(body.size, body.size);
      });
    }
    return new Promise<void>((resolvePut, rejectPut) => {
      if (signal?.aborted) { rejectPut(new DOMException("上传已取消", "AbortError")); return; }
      const xhr = new XMLHttpRequest();
      const onAbort = () => { xhr.abort(); };
      signal?.addEventListener("abort", onAbort, { once: true });
      xhr.open("PUT", fullUrl, true);
      xhr.withCredentials = !remote;
      xhr.setRequestHeader("Content-Type", mediaType);
      if (remote) xhr.setRequestHeader("Authorization", `Bearer ${remote.token}`);
      xhr.upload.onprogress = (event) => {
        const total = event.lengthComputable && event.total > 0 ? event.total : body.size;
        onProgress?.(Math.min(event.loaded, total), total);
      };
      xhr.onload = () => {
        signal?.removeEventListener("abort", onAbort);
        if (xhr.status >= 200 && xhr.status < 300) {
          onProgress?.(body.size, body.size);
          resolvePut();
          return;
        }
        let message = "附件上传失败。";
        let code = "upload_failed";
        try {
          const parsed = JSON.parse(xhr.responseText) as { error?: string; code?: string };
          if (parsed?.error) message = parsed.error;
          if (parsed?.code) code = parsed.code;
        } catch { /* ignore */ }
        rejectPut(new ApiError(message, xhr.status, code));
      };
      xhr.onerror = () => {
        signal?.removeEventListener("abort", onAbort);
        rejectPut(new TypeError("网络异常，附件上传失败。"));
      };
      xhr.onabort = () => {
        signal?.removeEventListener("abort", onAbort);
        rejectPut(new DOMException("上传已取消", "AbortError"));
      };
      xhr.send(body);
    });
  };
  const writeChunked = async (
    path: string,
    bytes: Blob,
    options: {
      spaceId?: string;
      mediaType: string;
      name?: string;
      onProgress?: (loaded: number, total: number) => void;
      signal?: AbortSignal;
      resumeUploadId?: string;
      onUploadId?: (uploadId: string | undefined) => void;
    },
  ): Promise<void> => {
    const limits = getFileUploadLimits();
    type SessionDto = { id: string; partSize: number; totalParts: number; receivedParts: number[] };
    let session: SessionDto | null = null;
    if (options.resumeUploadId) {
      try {
        session = await requestForScope<SessionDto>(options.spaceId, `/api/files/uploads/${encodeURIComponent(options.resumeUploadId)}`, { signal: options.signal });
      } catch {
        session = null;
      }
    }
    if (!session) {
      session = await requestForScope<SessionDto>(options.spaceId, "/api/files/uploads", {
        ...json("POST", {
          scope: options.spaceId ? wireScopeOf(options.spaceId) : "personal",
          path,
          name: options.name ?? path.split("/").at(-1) ?? "file",
          type: options.mediaType,
          size: bytes.size,
          partSize: limits.partSizeBytes,
        }),
        signal: options.signal,
      });
      options.onUploadId?.(session.id);
    }
    const { id: uploadId, partSize, totalParts } = session;
    const doneSet = new Set(session.receivedParts);
    const partLoaded = new Map<number, number>();
    for (const index of doneSet) {
      const len = index === totalParts - 1 ? bytes.size - index * partSize : partSize;
      partLoaded.set(index, len);
    }
    const reportProgress = () => {
      let sum = 0;
      for (const value of partLoaded.values()) sum += value;
      options.onProgress?.(Math.min(sum, bytes.size), bytes.size);
    };
    reportProgress();
    const pending: number[] = [];
    for (let i = 0; i < totalParts; i += 1) {
      if (!doneSet.has(i)) pending.push(i);
    }
    let cursor = 0;
    const concurrency = Math.min(3, Math.max(1, pending.length));
    const worker = async () => {
      while (cursor < pending.length) {
        if (options.signal?.aborted) throw new DOMException("上传已取消", "AbortError");
        const index = pending[cursor++];
        const start = index * partSize;
        const end = Math.min(bytes.size, start + partSize);
        const slice = bytes.slice(start, end);
        await xhrPut(
          `/api/files/uploads/${encodeURIComponent(uploadId)}/parts/${index}`,
          slice,
          "application/octet-stream",
          (loaded) => {
            partLoaded.set(index, loaded);
            reportProgress();
          },
          options.signal,
          options.spaceId,
        );
        partLoaded.set(index, slice.size);
        reportProgress();
      }
    };
    try {
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      await requestForScope(options.spaceId, `/api/files/uploads/${encodeURIComponent(uploadId)}/complete`, {
        ...json("POST", {}),
        signal: options.signal,
      });
      options.onUploadId?.(undefined);
      options.onProgress?.(bytes.size, bytes.size);
    } catch (error) {
      if (options.signal?.aborted) {
        options.onUploadId?.(undefined);
        void requestForScope(options.spaceId, `/api/files/uploads/${encodeURIComponent(uploadId)}`, { method: "DELETE" }).catch(() => undefined);
      }
      throw error;
    }
  };
  const readFile = async (path: string, spaceId?: string): Promise<Blob> => {
    const remote = getRemoteMount(spaceId);
    const targetUrl = buildScopeUrl(spaceId, filePath(path, spaceId));
    const response = await fetch(targetUrl, {
      credentials: remote ? "omit" : "same-origin",
      headers: remote ? { Authorization: `Bearer ${remote.token}` } : undefined,
    });
    if (!response.ok) throw Object.assign(new Error("无法读取附件。"), { status: response.status, code: response.status === 404 ? "not_found" : "forbidden" });
    return response.blob();
  };

  const presenceId = uuid();
  const presenceStates = new Map<string, PresenceState>();

  // Re-publish active presence immediately whenever WebSocket reconnects.
  const stopConn = onCollaborationConnection((connected) => {
    if (!connected) return;
    for (const [spaceId, state] of presenceStates) {
      sendSpacePresence(spaceId, presenceId, state);
    }
  });
  stops.add(stopConn);

  // Heartbeat refreshes presence TTL over WS (or HTTP fallback only if WS is disconnected).
  const heartbeat = setInterval(() => {
    for (const [spaceId, state] of presenceStates) {
      if (!sendSpacePresence(spaceId, presenceId, state)) {
        void requestForScope(spaceId, `/api/spaces/${encodeURIComponent(wireScopeOf(spaceId))}/presence`, json("POST", { state, clientId: presenceId })).catch(() => undefined);
      }
    }
  }, 15_000);

  const loadAllSpaces = async (): Promise<SpaceSummary[]> => {
    const [local, remote] = await Promise.all([
      request<SpaceSummary[]>("/api/spaces"),
      loadAndBootstrapRemoteMounts().catch(() => [] as SpaceSummary[]),
    ]);
    return [...local, ...remote];
  };

  const loadRoster = async (spaceId: string): Promise<SpaceRoster> => {
    const roster = await requestForScope<SpaceRoster>(spaceId, `/api/spaces/${encodeURIComponent(wireScopeOf(spaceId))}/roster`);
    if (!isMountScope(spaceId)) return roster;
    return {
      members: roster.members.map((m) => ({ ...m, avatarUrl: rewriteRemoteAvatarUrl(spaceId, m.avatarUrl) ?? null })),
      invitations: roster.invitations.map((inv) => ({
        ...inv,
        invitee: { ...inv.invitee, avatarUrl: rewriteRemoteAvatarUrl(spaceId, inv.invitee.avatarUrl) ?? null },
      })),
    };
  };

  return {
    bootstrap: { appId: "notes", installationId: "standalone", appName: "HeiNote", user },
    presence: {
      async set(state, spaceId) {
        if (!spaceId) return;
        if (state) presenceStates.set(spaceId, state);
        else presenceStates.delete(spaceId);
        if (sendSpacePresence(spaceId, presenceId, state)) return;
        await requestForScope(spaceId, `/api/spaces/${encodeURIComponent(wireScopeOf(spaceId))}/presence`, json("POST", { state, clientId: presenceId }));
      },
      async watch(listener, spaceId) {
        if (!spaceId) { listener([]); return () => {}; }
        // Real-time WebSocket presence push replaces 1.5s HTTP polling.
        const stopWs = subscribeSpacePresence(spaceId, listener);
        // One initial HTTP seed only if WebSocket isn't connected yet.
        if (!isCollaborationConnected(spaceId)) {
          void requestForScope<CollaboratorPresence[]>(spaceId, `/api/spaces/${encodeURIComponent(wireScopeOf(spaceId))}/presence`)
            .then((list) => listener(list))
            .catch(() => undefined);
        }
        stops.add(stopWs);
        return () => { stopWs(); stops.delete(stopWs); };
      },
      async release(spaceId) {
        presenceStates.delete(spaceId);
        if (sendSpacePresence(spaceId, presenceId, null)) return;
        await requestForScope(spaceId, `/api/spaces/${encodeURIComponent(wireScopeOf(spaceId))}/presence`, json("POST", { state: null, clientId: presenceId })).catch(() => undefined);
      },
    },
    users: { search: (query) => request(`/api/users?query=${encodeURIComponent(query)}`) },
    files: {
      async write(path, bytes, options) {
        const limits = getFileUploadLimits();
        if (bytes.size > limits.chunkThresholdBytes) {
          await writeChunked(path, bytes, options);
          return;
        }
        await xhrPut(filePath(path, options.spaceId), bytes, options.mediaType, options.onProgress, options.signal, options.spaceId);
      },
      read: (path, { spaceId }) => readFile(path, spaceId),
      url(path, { spaceId }) {
        let url: string | null = null;
        let released = false;
        const ready = readFile(path, spaceId).then((blob) => {
          url = URL.createObjectURL(blob);
          if (released) URL.revokeObjectURL(url);
          return url;
        });
        ready.catch(() => undefined);
        return { get url() { return url; }, ready, release() { released = true; if (url) URL.revokeObjectURL(url); } };
      },
      href(path, options = {}) {
        return buildScopeMediaUrl(options.spaceId, filePath(path, options.spaceId, { download: options.download, name: options.name }));
      },
      async clone(fromPath, toPath, { fromSpaceId, toSpaceId }) {
        if (isMountScope(fromSpaceId) || isMountScope(toSpaceId)) {
          if (fromSpaceId === toSpaceId) {
            await requestForScope(fromSpaceId, "/api/files/clone", json("POST", {
              fromScope: wireScopeOf(fromSpaceId!),
              fromPath,
              toScope: wireScopeOf(toSpaceId!),
              toPath,
            }));
            return;
          }
          // Cross-instance clone downloads from source and uploads to target.
          const blob = await readFile(fromPath, fromSpaceId);
          await xhrPut(filePath(toPath, toSpaceId), blob, blob.type || "application/octet-stream", undefined, undefined, toSpaceId);
          return;
        }
        await request("/api/files/clone", json("POST", {
          fromScope: fromSpaceId ?? "personal",
          fromPath,
          toScope: toSpaceId ?? "personal",
          toPath,
        }));
      },
    },
    knowledgeBases: {
      async create(input) {
        const result = await request<SpaceSummary>("/api/knowledge-bases", json("POST", input));
        notifyLocalSpaceChange(result.spaceId);
        return result;
      },
      async update(spaceId, input) {
        const result = await request<SpaceSummary>(`/api/knowledge-bases/${encodeURIComponent(spaceId)}`, json("PATCH", input));
        notifyLocalSpaceChange(spaceId);
        return result;
      },
      async archive(spaceId, input) {
        const result = await request<SpaceSummary>(`/api/knowledge-bases/${encodeURIComponent(spaceId)}/archive`, json("POST", input));
        notifyLocalSpaceChange(spaceId);
        return result;
      },
      async transfer(spaceId, input) {
        const result = await request<SpaceSummary>(`/api/knowledge-bases/${encodeURIComponent(spaceId)}/transfer`, json("POST", input));
        notifyLocalSpaceChange(spaceId);
        return result;
      },
      async operation(requestId) {
        try { return (await request<{ status: "committed"; result: SpaceSummary }>(`/api/knowledge-bases/operations/${encodeURIComponent(requestId)}`)).result; }
        catch (error) { if (error instanceof ApiError && error.status === 404) return undefined; throw error; }
      },
    },
    spaces: {
      async create(name) {
        const result = await request<{ spaceId: string; name: string }>("/api/spaces", json("POST", { name }));
        notifyLocalSpaceChange(result.spaceId);
        return result;
      },
      installations: () => loadAllSpaces(),
      async watchInstallations(listener, options) { return watch(loadAllSpaces, listener, options); },
      async members(spaceId) { return (await loadRoster(spaceId)).members; },
      async watchRoster(spaceId, listener) { return watch(() => loadRoster(spaceId), listener, { spaceId }); },
      async invite(id, handle, role) {
        const result = await request<{ created: boolean }>(`/api/spaces/${id}/invitations`, json("POST", { handle, role }));
        notifyLocalSpaceChange(id);
        return result;
      },
      async updateRole(id, userId, role) {
        await request(`/api/spaces/${id}/members/${userId}`, json("PATCH", { role }));
        notifyLocalSpaceChange(id);
      },
      async removeMember(id, userId) {
        await request(`/api/spaces/${id}/members/${userId}`, json("DELETE"));
        notifyLocalSpaceChange(id);
      },
      async revokeInvitation(id, invitationId) {
        await request(`/api/spaces/${encodeURIComponent(id)}/invitations/${encodeURIComponent(invitationId)}`, json("DELETE"));
        notifyLocalSpaceChange(id);
      },
      async leave(id) {
        if (isMountScope(id)) {
          disconnectRemoteCollaboration(id);
          await unmountRemoteSpace(id, { leaveRemote: true });
          notifyLocalSpaceChange(id);
          return;
        }
        await request(`/api/spaces/${String(id)}/leave`, json("POST"));
        notifyLocalSpaceChange(id);
      },
    },
    async close() {
      clearInterval(heartbeat);
      presenceStates.clear();
      spaceChangeTriggers.clear();
      stops.forEach((stop) => stop());
      stops.clear();
    },
  };
}
