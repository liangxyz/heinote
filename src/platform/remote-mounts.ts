import type { KnowledgeBase, RemoteMountKind, RemoteMountStatus, SpaceRole, SpaceSummary } from "../core/types";
import { ApiError, request } from "./http";

/** ITEM-89: Single frontend authority for cross-instance remote mounts.
 *
 *  Hides local `mount:<id>` <-> remote `spaceId` translation, Bearer `hm_`
 *  credentials, CORS-safe `credentials: "omit"` routing, remote 401/offline
 *  status tracking, and short-lived WS/media ticket refreshes. */

export const MOUNT_SCOPE_PREFIX = "mount:";

export interface StoredRemoteMount {
  id: string;
  remoteOrigin: string;
  remoteSpaceId: string;
  remoteRootPageId: string | null;
  spaceName: string;
  spaceKind: RemoteMountKind;
  remoteRole: SpaceRole;
  remoteUserId: string;
  allowAgent: boolean;
  mountToken: string;
  createdAt: string;
  updatedAt: string;
}

export interface ActiveRemoteMount {
  mountId: string;
  localSpaceId: string;
  origin: string;
  remoteSpaceId: string;
  rootPageId: string | null;
  spaceName: string;
  spaceKind: RemoteMountKind;
  role: SpaceRole;
  remoteUserId: string;
  token: string;
  allowAgent: boolean;
  status: RemoteMountStatus;
  knowledgeBase?: KnowledgeBase;
  wsTicket?: string;
  wsTicketUsed?: boolean;
  mediaTicket?: string;
  ticketExpiresAt?: number;
}

interface BootstrapReply {
  space: SpaceSummary;
  remoteUserId: string;
  rootPageId: string | null;
  spaceName: string;
  spaceKind: RemoteMountKind;
  allowAgent: boolean;
  wsTicket: string;
  mediaTicket: string;
  ticketExpiresAt: string;
}

const BOOTSTRAP_TIMEOUT_MS = 6_000;
const TICKET_REFRESH_MARGIN_MS = 30_000;

const mounts = new Map<string, ActiveRemoteMount>();
const statusListeners = new Set<() => void>();
const inflightTicketRefreshes = new Map<string, Promise<{ wsTicket: string; mediaTicket: string } | null>>();

const notifyMountsChanged = () => {
  for (const listener of statusListeners) {
    try { listener(); } catch { /* ignore */ }
  }
};

export const toMountSpaceId = (mountId: string): string => `${MOUNT_SCOPE_PREFIX}${mountId}`;

export const isMountScope = (scope: string | null | undefined): scope is string =>
  Boolean(scope && scope.startsWith(MOUNT_SCOPE_PREFIX));

export const mountIdFromScope = (scope: string): string =>
  scope.startsWith(MOUNT_SCOPE_PREFIX) ? scope.slice(MOUNT_SCOPE_PREFIX.length) : scope;

export const getRemoteMount = (scope: string | null | undefined): ActiveRemoteMount | undefined =>
  scope && isMountScope(scope) ? mounts.get(scope) : undefined;

export const listActiveRemoteMounts = (): ActiveRemoteMount[] => [...mounts.values()];

export const subscribeRemoteMounts = (listener: () => void): (() => void) => {
  statusListeners.add(listener);
  return () => { statusListeners.delete(listener); };
};

export const clearRemoteMounts = (): void => {
  mounts.clear();
  inflightTicketRefreshes.clear();
  notifyMountsChanged();
};

export const wireScopeOf = (scope: string): string => {
  const mount = getRemoteMount(scope);
  return mount ? mount.remoteSpaceId : scope;
};

export const originKeyOfScope = (scope: string | null | undefined): string =>
  isMountScope(scope) ? scope : "local";

export const buildScopeUrl = (scope: string | null | undefined, path: string): string => {
  const mount = getRemoteMount(scope);
  return mount ? `${mount.origin}${path}` : path;
};

export const buildScopeMediaUrl = (scope: string | null | undefined, path: string): string => {
  const mount = getRemoteMount(scope);
  if (!mount) return path;
  const full = `${mount.origin}${path}`;
  if (!mount.mediaTicket) return full;
  const sep = full.includes("?") ? "&" : "?";
  return `${full}${sep}mount_ticket=${encodeURIComponent(mount.mediaTicket)}`;
};

export const rewriteRemoteAvatarUrl = (
  scope: string | null | undefined,
  avatarUrl: string | null | undefined,
): string | null | undefined => {
  if (!avatarUrl) return avatarUrl;
  const mount = getRemoteMount(scope);
  if (!mount) return avatarUrl;
  if (!avatarUrl.startsWith("/")) return avatarUrl;
  return buildScopeMediaUrl(scope, avatarUrl);
};

export const remoteMountHostLabel = (origin: string): string => {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
};

/** Normalize page records entering the local workspace so Projector and core
 *  helpers see `mount:<id>` consistently without knowing remote space IDs. */
export function translateIncomingPageRecord<T>(scope: string, record: T): T {
  const mount = getRemoteMount(scope);
  if (!mount || !record || typeof record !== "object") return record;
  const value = record as Record<string, unknown>;
  if (value.share_space_id === mount.remoteSpaceId) {
    return { ...value, share_space_id: mount.localSpaceId } as T;
  }
  return record;
}

/** Restore remote space ID on page records leaving the browser toward Instance B. */
export function translateOutgoingPageRecord<T>(scope: string, record: T): T {
  const mount = getRemoteMount(scope);
  if (!mount || !record || typeof record !== "object") return record;
  const value = record as Record<string, unknown>;
  if (value.share_space_id === mount.localSpaceId) {
    return { ...value, share_space_id: mount.remoteSpaceId } as T;
  }
  return record;
}

export function mountToSpaceSummary(mount: ActiveRemoteMount): SpaceSummary {
  return {
    spaceId: mount.localSpaceId,
    name: mount.spaceName,
    role: mount.role,
    canInvite: false,
    canManageRoles: false,
    canRemoveMembers: false,
    canLeave: true,
    ...(mount.knowledgeBase ? { knowledgeBase: mount.knowledgeBase } : {}),
    remote: {
      mountId: mount.mountId,
      origin: mount.origin,
      remoteSpaceId: mount.remoteSpaceId,
      rootPageId: mount.rootPageId,
      spaceKind: mount.spaceKind,
      remoteUserId: mount.remoteUserId,
      allowAgent: mount.allowAgent,
      status: mount.status,
    },
  };
}

export function markRemoteMountStatus(scope: string, status: RemoteMountStatus): void {
  const mount = getRemoteMount(scope);
  if (!mount || mount.status === status) return;
  mount.status = status;
  if (status === "revoked") {
    mount.wsTicket = undefined;
    mount.mediaTicket = undefined;
    mount.ticketExpiresAt = undefined;
  }
  notifyMountsChanged();
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  try {
    return await fetch(url, { ...init, ...(controller ? { signal: controller.signal } : {}) });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function bootstrapSingleMount(mount: ActiveRemoteMount): Promise<void> {
  try {
    const response = await fetchWithTimeout(
      `${mount.origin}/api/mount/bootstrap`,
      {
        method: "GET",
        credentials: "omit",
        headers: { Authorization: `Bearer ${mount.token}` },
      },
      BOOTSTRAP_TIMEOUT_MS,
    );
    if (response.status === 401 || response.status === 403 || response.status === 404) {
      mount.status = "revoked";
      mount.wsTicket = undefined;
      mount.mediaTicket = undefined;
      mount.ticketExpiresAt = undefined;
      return;
    }
    if (!response.ok) {
      mount.status = "offline";
      return;
    }
    const data = await response.json() as BootstrapReply;
    const prevName = mount.spaceName;
    const prevRole = mount.role;
    const prevRoot = mount.rootPageId;
    const prevKind = mount.spaceKind;
    mount.spaceName = data.spaceName || data.space?.name || mount.spaceName;
    mount.role = data.space?.role ?? mount.role;
    mount.rootPageId = data.rootPageId ?? mount.rootPageId;
    mount.spaceKind = data.spaceKind ?? mount.spaceKind;
    mount.remoteUserId = data.remoteUserId || mount.remoteUserId;
    mount.allowAgent = Boolean(data.allowAgent);
    mount.knowledgeBase = data.space?.knowledgeBase;
    mount.wsTicket = data.wsTicket;
    mount.wsTicketUsed = false;
    mount.mediaTicket = data.mediaTicket;
    mount.ticketExpiresAt = Date.parse(data.ticketExpiresAt) || (Date.now() + 10 * 60_000);
    mount.status = "online";

    if (
      prevName !== mount.spaceName
      || prevRole !== mount.role
      || prevRoot !== mount.rootPageId
      || prevKind !== mount.spaceKind
    ) {
      void request(`/api/remote-mounts/${encodeURIComponent(mount.mountId)}`, {
        method: "PATCH",
        body: JSON.stringify({
          spaceName: mount.spaceName,
          remoteRole: mount.role,
          remoteRootPageId: mount.rootPageId,
          spaceKind: mount.spaceKind,
          allowAgent: mount.allowAgent,
        }),
      }).catch(() => undefined);
    }
  } catch {
    mount.status = "offline";
  }
}

export async function loadAndBootstrapRemoteMounts(): Promise<SpaceSummary[]> {
  let stored: StoredRemoteMount[] = [];
  try {
    const reply = await request<{ mounts: StoredRemoteMount[] }>("/api/remote-mounts");
    stored = reply.mounts ?? [];
  } catch {
    return [...mounts.values()].map(mountToSpaceSummary);
  }

  const seen = new Set<string>();
  const toBootstrap: ActiveRemoteMount[] = [];
  for (const row of stored) {
    const localSpaceId = toMountSpaceId(row.id);
    seen.add(localSpaceId);
    const existing = mounts.get(localSpaceId);
    const entry: ActiveRemoteMount = existing
      ? {
          ...existing,
          origin: row.remoteOrigin,
          remoteSpaceId: row.remoteSpaceId,
          rootPageId: row.remoteRootPageId,
          spaceName: row.spaceName,
          spaceKind: row.spaceKind,
          role: row.remoteRole,
          remoteUserId: row.remoteUserId,
          token: row.mountToken,
          allowAgent: row.allowAgent,
        }
      : {
          mountId: row.id,
          localSpaceId,
          origin: row.remoteOrigin,
          remoteSpaceId: row.remoteSpaceId,
          rootPageId: row.remoteRootPageId,
          spaceName: row.spaceName,
          spaceKind: row.spaceKind,
          role: row.remoteRole,
          remoteUserId: row.remoteUserId,
          token: row.mountToken,
          allowAgent: row.allowAgent,
          status: "online",
        };
    mounts.set(localSpaceId, entry);
    if (!entry.mediaTicket || !entry.ticketExpiresAt || entry.ticketExpiresAt - Date.now() < TICKET_REFRESH_MARGIN_MS || entry.status !== "online") {
      toBootstrap.push(entry);
    }
  }
  for (const key of [...mounts.keys()]) {
    if (!seen.has(key)) mounts.delete(key);
  }
  if (toBootstrap.length) {
    await Promise.all(toBootstrap.map((entry) => bootstrapSingleMount(entry)));
  }
  return [...mounts.values()].map(mountToSpaceSummary);
}

export async function ensureFreshMountTickets(
  localSpaceId: string,
  options: { forceWs?: boolean } = {},
): Promise<{ wsTicket: string; mediaTicket: string } | null> {
  const mount = getRemoteMount(localSpaceId);
  if (!mount || mount.status === "revoked") return null;
  const freshEnough = Boolean(
    mount.wsTicket
    && mount.mediaTicket
    && mount.ticketExpiresAt
    && mount.ticketExpiresAt - Date.now() > TICKET_REFRESH_MARGIN_MS,
  );
  if (freshEnough && (!options.forceWs || !mount.wsTicketUsed)) {
    if (options.forceWs) mount.wsTicketUsed = true;
    return { wsTicket: mount.wsTicket!, mediaTicket: mount.mediaTicket! };
  }
  const existing = inflightTicketRefreshes.get(localSpaceId);
  if (existing) return existing;

  const job = (async () => {
    try {
      const response = await fetchWithTimeout(
        `${mount.origin}/api/mount/ticket`,
        {
          method: "POST",
          credentials: "omit",
          headers: { Authorization: `Bearer ${mount.token}` },
        },
        BOOTSTRAP_TIMEOUT_MS,
      );
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        markRemoteMountStatus(localSpaceId, "revoked");
        return null;
      }
      if (!response.ok) {
        markRemoteMountStatus(localSpaceId, "offline");
        return null;
      }
      const data = await response.json() as { wsTicket: string; mediaTicket: string; expiresAt: string };
      mount.wsTicket = data.wsTicket;
      mount.wsTicketUsed = Boolean(options.forceWs);
      mount.mediaTicket = data.mediaTicket;
      mount.ticketExpiresAt = Date.parse(data.expiresAt) || (Date.now() + 10 * 60_000);
      if (mount.status !== "online") {
        mount.status = "online";
        notifyMountsChanged();
      }
      return { wsTicket: data.wsTicket, mediaTicket: data.mediaTicket };
    } catch {
      markRemoteMountStatus(localSpaceId, "offline");
      return null;
    } finally {
      inflightTicketRefreshes.delete(localSpaceId);
    }
  })();

  inflightTicketRefreshes.set(localSpaceId, job);
  return job;
}

export async function retryRemoteMount(localSpaceId: string): Promise<SpaceSummary | null> {
  const mount = getRemoteMount(localSpaceId);
  if (!mount) return null;
  await bootstrapSingleMount(mount);
  notifyMountsChanged();
  return mountToSpaceSummary(mount);
}

export async function unmountRemoteSpace(
  localSpaceId: string,
  options: { leaveRemote?: boolean } = {},
): Promise<void> {
  const mount = getRemoteMount(localSpaceId);
  const mountId = mount?.mountId ?? mountIdFromScope(localSpaceId);
  if (mount && mount.status !== "revoked") {
    await fetchWithTimeout(
      `${mount.origin}/api/mount/revoke`,
      {
        method: "POST",
        credentials: "omit",
        headers: {
          Authorization: `Bearer ${mount.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ leave: options.leaveRemote !== false }),
      },
      4_000,
    ).catch(() => undefined);
  }
  await request(`/api/remote-mounts/${encodeURIComponent(mountId)}`, { method: "DELETE" });
  mounts.delete(localSpaceId);
  notifyMountsChanged();
}

export async function requestForScope<T>(
  scope: string | null | undefined,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  if (!isMountScope(scope)) {
    return request<T>(path, init);
  }
  const mount = getRemoteMount(scope);
  if (!mount) {
    throw new ApiError("远程挂载空间不存在或已卸载。", 404, "mount_not_found");
  }
  if (mount.status === "revoked") {
    throw new ApiError("远程挂载权限已失效或被撤销。", 401, "mount_revoked");
  }
  let response: Response;
  try {
    const headers = new Headers(init.headers);
    if (!headers.has("Authorization")) headers.set("Authorization", `Bearer ${mount.token}`);
    if (init.body && typeof init.body === "string" && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    response = await fetch(`${mount.origin}${path}`, {
      credentials: "omit",
      ...init,
      headers,
    });
  } catch (error) {
    markRemoteMountStatus(scope, "offline");
    throw error;
  }
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    const code = typeof error.code === "string" ? error.code : "request_failed";
    if (response.status === 401 || code === "mount_revoked") {
      markRemoteMountStatus(scope, "revoked");
    }
    throw new ApiError(error.error ?? `Request failed (${response.status})`, response.status, code);
  }
  if (mount.status !== "online") {
    markRemoteMountStatus(scope, "online");
  }
  return response.status === 204 ? undefined as T : response.json() as Promise<T>;
}

export async function saveRemoteMountGrant(payload: {
  remoteOrigin: string;
  remoteSpaceId: string;
  remoteRootPageId?: string | null;
  spaceName: string;
  spaceKind: RemoteMountKind;
  remoteRole: SpaceRole;
  remoteUserId: string;
  mountToken: string;
  allowAgent?: boolean;
}): Promise<SpaceSummary> {
  const reply = await request<{ mount: StoredRemoteMount }>("/api/remote-mounts", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  const row = reply.mount;
  const localSpaceId = toMountSpaceId(row.id);
  const entry: ActiveRemoteMount = {
    mountId: row.id,
    localSpaceId,
    origin: row.remoteOrigin,
    remoteSpaceId: row.remoteSpaceId,
    rootPageId: row.remoteRootPageId,
    spaceName: row.spaceName,
    spaceKind: row.spaceKind,
    role: row.remoteRole,
    remoteUserId: row.remoteUserId,
    token: row.mountToken,
    allowAgent: row.allowAgent,
    status: "online",
  };
  mounts.set(localSpaceId, entry);
  await bootstrapSingleMount(entry);
  notifyMountsChanged();
  return mountToSpaceSummary(entry);
}
