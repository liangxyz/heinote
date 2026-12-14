/** An app is a page (`kind` "app") that runs the HTML kept in `app.enabled`
 *  in a sandboxed iframe. The iframe and its host page talk only in the
 *  messages typed here. The CSP below is injected as a `<meta>`: the iframe
 *  has `sandbox="allow-scripts"` and no `allow-same-origin`, so it has an
 *  opaque origin — no cookies, no storage, no fetch. `default-src 'none'`
 *  blocks every network channel; `postMessage` is not CSP-gated and is the
 *  one bridge out. */
export const APP_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'unsafe-inline' data: blob:; font-src 'unsafe-inline' data:";

/** At most 2 MiB of HTML, counting draft and enabled together — the
 *  checkpoint history keeps a copy of each, so the budget must be small. */
export const APP_SOURCE_BUDGET_BYTES = 2 * 1024 * 1024;

/** The script the host prepends to the source: it defines `window.notes`,
 *  the app's one API, as calls over `postMessage`. The host answers each
 *  `call` whose `instance` matches this run's; everything else is ignored.
 *  `window.notes.databases` fills in when `init` arrives: each entry is the
 *  declared binding ({id, title, read, write}) plus `schema()`, `rows`,
 *  and `onChange(fn)` calls aimed at it. Writes take a `requestId`;
 *  `update` takes the row's `baseRevision` as `rows.list`/`rows.query`
 *  returned it. */
export const APP_SHIM = `(() => {
  let instance = null;
  let init = null;
  const pending = new Map();
  const changeListeners = new Set();
  let seq = 0;
  const isObject = (value) => value && typeof value === "object" && !Array.isArray(value);
  function call(op, args) {
    if (!instance) return Promise.reject(Object.assign(new Error("小应用尚未就绪。"), { code: "not_ready" }));
    return new Promise((resolve, reject) => {
      const id = "c" + (++seq);
      pending.set(id, { resolve, reject });
      window.parent.postMessage({ t: "call", instance, id, op, args: args ?? {} }, "*");
    });
  }
  const need = (args, key, op) => {
    if (typeof (args || {})[key] !== "string" || !args[key])
      throw Object.assign(new Error(op + " 需要 " + key + "。"), { code: "bad_request" });
  };
  const subscribeChange = (fn, dbId) => {
    if (typeof fn !== "function")
      throw Object.assign(new Error("onChange 需要回调函数。"), { code: "bad_request" });
    const entry = { fn, dbId: dbId || null };
    changeListeners.add(entry);
    return () => { changeListeners.delete(entry); };
  };
  const bind = (db) => ({
    id: db.id, title: db.title, read: db.read, write: db.write,
    schema: () => call("schema", { db: db.id }),
    onChange: (fn) => subscribeChange(fn, db.id),
    rows: {
      list: (args) => call("rows.list", { ...(isObject(args) ? args : {}), db: db.id }),
      query: (args) => call("rows.query", { ...(isObject(args) ? args : {}), db: db.id }),
      create: (args) => { need(args, "requestId", "rows.create"); return call("rows.create", { ...args, db: db.id }); },
      update: (args) => { need(args, "requestId", "rows.update"); need(args, "rowId", "rows.update"); return call("rows.update", { ...args, db: db.id }); },
    },
  });
  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.t === "init") {
      instance = msg.instance; init = msg;
      /* A new run replaces this instance; calls sent under the old one get
       *  no answer, so end them instead of leaving them pending. */
      for (const [id, waiter] of pending) { pending.delete(id); waiter.reject(Object.assign(new Error("小应用已重新启动。"), { code: "restarted" })); }
      window.notes.databases = (msg.databases || []).map(bind);
      window.notes.connections = Array.isArray(msg.connections) ? msg.connections : [];
      window.notes.preview = msg.preview === true;
      window.notes.public = msg.public === true;
      window.dispatchEvent(new Event("notes:ready"));
      return;
    }
    if (msg.t === "change" && instance && msg.instance === instance && typeof msg.databaseId === "string" && msg.databaseId) {
      const detail = { databaseId: msg.databaseId, at: typeof msg.at === "number" ? msg.at : Date.now() };
      for (const entry of [...changeListeners]) {
        if (entry.dbId && entry.dbId !== detail.databaseId) continue;
        try { entry.fn(detail); } catch (err) { emitDiag("error", err instanceof Error ? err.message : String(err || "onChange 回调错误")); }
      }
      window.dispatchEvent(new CustomEvent("notes:change", { detail }));
      return;
    }
    if (msg.t === "result" && instance && msg.instance === instance && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.ok) resolve(msg.data); else reject(Object.assign(new Error(msg.message || "调用失败。"), { code: msg.code }));
    }
  });
  window.notes = {
    databases: [],
    connections: [],
    preview: false,
    /* Set by the public reader's init: no databases follow, and calls
     *  made against the empty list stay errors — the app must degrade. */
    public: false,
    ready: () => new Promise((resolve) => init ? resolve(init) : window.addEventListener("notes:ready", () => resolve(init), { once: true })),
    onChange: (fn) => subscribeChange(fn),
    fetch: (connection, options) => {
      if (typeof connection !== "string" || !connection)
        throw Object.assign(new Error("fetch 需要连接名。"), { code: "bad_request" });
      const opts = isObject(options) ? options : {};
      return call("net.fetch", {
        connection,
        path: typeof opts.path === "string" ? opts.path : "",
        method: typeof opts.method === "string" ? opts.method.toUpperCase() : "GET",
        ...(isObject(opts.headers) ? { headers: opts.headers } : {}),
        ...(opts.body !== undefined ? { body: opts.body } : {}),
      });
    },
  };
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) {
      window.parent.postMessage({ t: "escape" }, "*");
    }
  });
  const emitDiag = (kind, message, line) => {
    try {
      const text = String(message || "").slice(0, 240);
      window.parent.postMessage({ t: "diag", kind, message: text, ...(line ? { line } : {}) }, "*");
    } catch {}
  };
  window.addEventListener("error", (event) => {
    emitDiag("error", event.message || (event.error && event.error.message) || "脚本执行错误", event.lineno || 0);
  });
  window.addEventListener("unhandledrejection", (event) => {
    const r = event.reason;
    emitDiag("unhandledrejection", r instanceof Error ? r.message : String(r || "未处理的异步拒绝"));
  });
  document.addEventListener("securitypolicyviolation", (event) => {
    const dir = event.violatedDirective || event.effectiveDirective || "CSP";
    const uri = event.blockedURI || "";
    emitDiag("csp", uri ? dir + ": " + uri : dir, event.lineNumber || 0);
  });
})();`;

/** An app's declaration of the databases it may reach. `write` implies
 *  `read`; ids are page ids of `kind` "database" in the app's own scope. */
export interface AppBinding {
  id: string;
  read: boolean;
  write: boolean;
}

/** What the host hands the app at run start: the databases it may call,
 *  with the same capability flags the binding declared. */
export interface BoundDb extends AppBinding {
  title: string;
}

/** Public-safe metadata for an authorized server-side HTTP connection. */
export interface BoundConnection {
  name: string;
  methods: string[];
  allowPublic?: boolean;
  cacheSeconds?: number;
}

/** `call` carries the app's arguments; `db` names the bound database,
 *  defaulting to the first one when the app binds exactly one. `requestId`
 *  makes a write idempotent; reads never need it. */
export type AppMsg =
  | { t: "init"; instance: string; databases: BoundDb[]; connections?: BoundConnection[]; preview?: boolean; public?: boolean }
  | { t: "change"; instance: string; databaseId: string; at: number }
  | { t: "call"; instance: string; id: string; requestId?: string; op: string; args: Record<string, unknown> }
  | { t: "result"; instance: string; id: string; ok: true; data: unknown }
  | { t: "result"; instance: string; id: string; ok: false; code: string; message: string }
  | { t: "diag"; kind: "error" | "unhandledrejection" | "csp"; message: string; line?: number };

/** Every message the shim sends is one of these ops. `rows.list` reads all
 *  rows unfiltered; `rows.update` rewrites one row; `net.fetch` proxies
 *  through an authorized server-side connection. */
export type AppOp = "schema" | "rows.list" | "rows.query" | "rows.create" | "rows.update" | "net.fetch";

/** The source with the bridge shim and the CSP injected. If it names a
 *  `<head>`, the tags go inside it; otherwise they lead the document.
 *  `<!--%SHIM%-->` etc. in the source itself are no risk — the sandbox's
 *  first script defines `window.notes` before anything else runs. */
/** Find a tag match outside HTML comments (`<!-- ... -->`) and raw-text
 *  elements (`<script>`, `<style>`) so crafted comments cannot hijack where
 *  CSP/shim tags are injected. */
function findSafeHtmlTag(source: string, tagName: "html" | "head"): RegExpExecArray | null {
  const token = new RegExp(
    `<!--([\\s\\S]*?)(?:-->|$)|<\\s*(script|style)(?:\\s[^>]*)?>[\\s\\S]*?(?:<\\/\\s*\\2\\s*>|$)|<\\s*${tagName}(?:\\s[^>]*)?>`,
    "gi",
  );
  let match: RegExpExecArray | null;
  while ((match = token.exec(source)) !== null) {
    const text = match[0];
    if (text.startsWith("<!--")) continue;
    if (match[2]) continue;
    return match;
  }
  return null;
}

export function appDocument(source: string, theme?: "light" | "dark"): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${APP_CSP.replace(/"/g, "&quot;")}">`;
  /* The app's own colors follow the member's theme unless it declares a
   *  color-scheme itself. A `data-theme` attribute mirrors it for CSS:
   *  sandboxed srcdoc iframes do not map meta color-scheme onto the
   *  prefers-color-scheme media query in Chromium. */
  const scheme = theme ? `<meta name="color-scheme" content="${theme}">` : "";
  const themeAttr = theme ? ` data-theme="${theme}"` : "";
  const shim = `<script>${APP_SHIM}</script>`;
  /* Mirror the theme onto <html> first, wherever it is. */
  const html = findSafeHtmlTag(source, "html");
  const themed = html && themeAttr && !/data-theme\s*=/i.test(html[0])
    ? `${source.slice(0, html.index)}${html[0].replace(/<\s*html/i, `<html${themeAttr}`)}${source.slice(html.index + html[0].length)}`
    : source;
  const head = findSafeHtmlTag(themed, "head");
  if (head) return `${themed.slice(0, head.index + head[0].length)}${meta}${scheme}${shim}${themed.slice(head.index + head[0].length)}`;
  /* Re-locate <html> in `themed`: the added attribute moved its end,
   *  so `html`'s offsets no longer point after the tag. */
  const tag = findSafeHtmlTag(themed, "html");
  if (tag) return `${themed.slice(0, tag.index + tag[0].length)}<head>${meta}${scheme}${shim}</head>${themed.slice(tag.index + tag[0].length)}`;
  return `${meta}${scheme}${shim}${themed}`;
}

/** The binding list a stored app record gives the host, validated and
 *  cleaned. `write` implies `read`; duplicate ids keep the stronger entry. */
export function normalizeBindings(databases: unknown): AppBinding[] {
  if (!Array.isArray(databases)) return [];
  const byId = new Map<string, AppBinding>();
  for (const entry of databases) {
    if (!entry || typeof entry !== "object") continue;
    const { id, read, write } = entry as Record<string, unknown>;
    if (typeof id !== "string" || !id) continue;
    const prev = byId.get(id);
    byId.set(id, {
      id,
      read: Boolean(read) || Boolean(write) || prev?.read === true,
      write: Boolean(write) || prev?.write === true,
    });
  }
  return [...byId.values()].filter((binding) => binding.read || binding.write);
}
