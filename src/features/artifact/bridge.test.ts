import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotePage } from "../../core/types";
import { AppBridge } from "./bridge";

vi.mock("../account/api", () => ({
  ApiError: class ApiError extends Error {
    constructor(public status: number, message: string) { super(message); }
  },
  api: vi.fn(),
}));

import { api } from "../account/api";

function makePage(id: string, overrides: Partial<NotePage> = {}): NotePage {
  return {
    id,
    title: id,
    icon: "",
    kind: "document",
    parent_id: null,
    created_at: "2026-12-14T00:00:00.000Z",
    updated_at: "2026-12-14T00:00:00.000Z",
    created_by: "u1",
    updated_by: "u1",
    ...overrides,
  };
}

describe("AppBridge live change notifications", () => {
  const mockedApi = vi.mocked(api);
  let posted: unknown[];
  let frame: HTMLIFrameElement;
  let pages: Record<string, NotePage>;
  let listeners: Set<() => void>;

  const notifyStore = (next: Record<string, NotePage>) => {
    pages = next;
    for (const fn of [...listeners]) fn();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    posted = [];
    listeners = new Set();
    const db1 = makePage("db-1", { kind: "database", title: "Tasks" });
    const row1 = makePage("row-1", { parent_id: "db-1", title: "Alpha" });
    const other = makePage("doc-9", { title: "Unrelated" });
    const app = makePage("app-1", {
      kind: "app",
      title: "Board",
      app: { enabled: "<html></html>", databases: [{ id: "db-1", read: true, write: true }] },
    });
    pages = { "app-1": app, "db-1": db1, "row-1": row1, "doc-9": other };
    frame = {
      contentWindow: {
        postMessage: (msg: unknown) => { posted.push(msg); },
      },
    } as unknown as HTMLIFrameElement;
    mockedApi.mockResolvedValue({
      id: "app-1",
      title: "Board",
      revision: "r1",
      scope: "user:u1",
      page: app,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("emits coalesced change events only for bound databases and stops on unbind or detach", async () => {
    const bridge = new AppBridge(
      "app-1",
      (id) => pages[id]?.title,
      false,
      undefined,
      {
        getPages: () => pages,
        subscribe: (fn) => {
          listeners.add(fn);
          return () => { listeners.delete(fn); };
        },
      },
    );
    bridge.attach(frame);
    await bridge.start();
    expect(posted).toHaveLength(1);
    const initMsg = posted[0] as { t: string; instance: string };
    expect(initMsg.t).toBe("init");

    // Unrelated page update produces no change event.
    notifyStore({ ...pages, "doc-9": makePage("doc-9", { title: "Edited unrelated" }) });
    vi.advanceTimersByTime(300);
    expect(posted).toHaveLength(1);

    // Burst of two updates to bound DB coalesces into one change notification.
    notifyStore({ ...pages, "row-2": makePage("row-2", { parent_id: "db-1", title: "Beta" }) });
    vi.advanceTimersByTime(40);
    notifyStore({ ...pages, "row-1": makePage("row-1", { parent_id: "db-1", title: "Alpha edited" }) });
    vi.advanceTimersByTime(150);
    expect(posted).toHaveLength(2);
    expect(posted[1]).toMatchObject({ t: "change", instance: initMsg.instance, databaseId: "db-1" });

    // Removing the binding stops further notifications for that database.
    notifyStore({
      ...pages,
      "app-1": makePage("app-1", { kind: "app", title: "Board", app: { enabled: "<html></html>", databases: [] } }),
      "row-3": makePage("row-3", { parent_id: "db-1", title: "Gamma" }),
    });
    vi.advanceTimersByTime(300);
    expect(posted).toHaveLength(2);

    bridge.detach();
    expect(listeners.size).toBe(0);
  });
});
