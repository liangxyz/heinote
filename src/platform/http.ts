export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) { super(message); }
}

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && typeof init.body === "string" && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const response = await fetch(path, {
    credentials: "same-origin", ...init,
    headers,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    if (response.status === 401) window.dispatchEvent(new Event("notes:session-expired"));
    throw new ApiError(error.error ?? `Request failed (${response.status})`, response.status, error.code ?? "request_failed");
  }
  return response.status === 204 ? undefined as T : response.json() as Promise<T>;
}

let prefetchedSpaces: { userId: string; promise: Promise<unknown> } | null = null;

/** Start loading /api/spaces while the lazy WorkspaceShell chunk initializes. */
export function prefetchSpaces(userId: string): void {
  if (prefetchedSpaces?.userId === userId) return;
  const promise = request<unknown>("/api/spaces");
  promise.catch(() => undefined);
  prefetchedSpaces = { userId, promise };
}

/** Take ownership of a user-scoped /api/spaces prefetch once on boot. */
export function consumePrefetchedSpaces<T>(userId: string): Promise<T> | null {
  if (!prefetchedSpaces || prefetchedSpaces.userId !== userId) return null;
  const { promise } = prefetchedSpaces;
  prefetchedSpaces = null;
  return promise as Promise<T>;
}

/** Discard any prefetched space catalog across logout or account change. */
export function clearPrefetchedSpaces(): void {
  prefetchedSpaces = null;
}

export interface PollOptions<T> {
  initial?: T;
  /** Pause periodic polling while the browser tab is hidden (default true). */
  pauseWhenHidden?: boolean;
  /** Subscribe external push/mutation triggers that request an immediate poll. */
  registerTrigger?: (trigger: () => void) => () => void;
}

export function poll<T>(
  read: () => Promise<T>,
  listener: (value: T) => void,
  interval: number | (() => number) = 1500,
  options: PollOptions<T> = {},
): () => void {
  const pauseWhenHidden = options.pauseWhenHidden ?? true;
  let closed = false;
  let inFlight = false;
  let pendingTrigger = false;
  let last = options.initial !== undefined ? JSON.stringify(options.initial) : "";
  let timer: ReturnType<typeof setTimeout> | undefined;

  const isHidden = () =>
    pauseWhenHidden && typeof document !== "undefined" && document.visibilityState === "hidden";

  const clear = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const nextDelay = () => Math.max(0, typeof interval === "function" ? interval() : interval);

  const schedule = () => {
    clear();
    if (closed || isHidden()) return;
    timer = setTimeout(() => { void tick(); }, nextDelay());
  };

  const tick = async () => {
    if (closed) return;
    if (inFlight) {
      pendingTrigger = true;
      return;
    }
    clear();
    inFlight = true;
    try {
      const value = await read();
      const serialized = JSON.stringify(value);
      if (!closed && serialized !== last) {
        last = serialized;
        listener(value);
      }
    } catch { /* Keep the last successful snapshot during a connection gap. */ }
    finally {
      inFlight = false;
    }
    if (closed) return;
    if (pendingTrigger) {
      pendingTrigger = false;
      void tick();
      return;
    }
    schedule();
  };

  const trigger = () => {
    if (closed || isHidden()) return;
    void tick();
  };

  const onVisibilityChange = () => {
    if (closed) return;
    if (isHidden()) clear();
    else void tick();
  };

  const onOnline = () => {
    if (!closed && !isHidden()) void tick();
  };

  if (pauseWhenHidden && typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("online", onOnline);
  }
  const unregisterTrigger = options.registerTrigger?.(trigger);

  if (options.initial !== undefined) schedule();
  else if (!isHidden()) void tick();

  return () => {
    closed = true;
    clear();
    unregisterTrigger?.();
    if (pauseWhenHidden && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("online", onOnline);
    }
  };
}
