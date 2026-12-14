import { useEffect, useMemo, useRef, useState } from "react";
import { AppWindow, ChevronsDownUp, ChevronsUpDown, Database, Maximize2 } from "lucide-react";
import type { NotePage } from "../../core/types";
import { appDocument } from "../../core/artifact";
import { FullscreenExitPill } from "../../components/FullscreenExitPill";
import { useLayer } from "../../components/layer-stack";
import { AppBridge } from "./bridge";
import { PublicBridge } from "./public-bridge";
import { usePages, useWorkspaceStore } from "../../app/workspace-store";
import { useWorkspaceOptional } from "../../app/workspace-context";
import "./artifact.css";

/** The host bar under a running app, drawn only where it carries
 *  something: embedded inside a document (name, bindings, collapse), a
 *  draft preview (tag and stop/start), or an error. On the app's own page
 *  and in public shares a plain run needs none of that — the strip below
 *  already reports the app's state.
 *  `embedded` is the expanded link inside a parent page; the app page itself
 *  renders the same surface standalone, with its source and binding
 *  controls beside it (AppPage). */

interface Props {
  page: NotePage;
  /** Embedded in a parent page (the expanded link): chrome is compact and
   *  unscripted HTML runs on sight. */
  embedded?: boolean;
  /** Called when the member asks to open the app's own page. */
  onOpen?: () => void;
  /** Draft source to run instead of the enabled one — the standalone
   *  page's preview, which is read-only. */
  previewSource?: string | null;
  /** Fill the stage instead of a fixed height — the standalone page. */
  grow?: boolean;
  /** Fill whatever vertical space the surrounding layout leaves — the
   *  public share route, whose document scrolls like a page. */
  fill?: boolean;
  /** A public-reader run. The app's bound databases are shared with it:
   *  calls go through `/api/public/:token`, which re-checks the bindings
   *  server-side — read and write under the owner, stamped 公开分享.
   *  The member paths keep the member bridge. */
  shareToken?: string;
}

const DB_SCOPE_NOTE = "数据源与应用在同一权限范围内运行。";

/* The resolved theme: "system" follows the desk and re-resolves live, the
 *  same rule ui-context applies to the root attribute. The iframe document
 *  rebuilds on every change, so the app inside re-themes with the shell. */
function useResolvedTheme(): "light" | "dark" {
  const workspace = useWorkspaceOptional();
  const choice = workspace?.preferences.theme ?? "system";
  const pick = (): "light" | "dark" =>
    choice === "light" || choice === "dark"
      ? choice
      : window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  const [theme, setTheme] = useState<"light" | "dark">(pick);
  useEffect(() => {
    setTheme(pick());
    if (choice !== "system") return;
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => setTheme(query.matches ? "dark" : "light");
    query.addEventListener("change", apply);
    return () => query.removeEventListener("change", apply);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [choice]);
  return theme;
}

export function AppSurface({ page, embedded = false, onOpen, previewSource, grow = false, fill = false, shareToken }: Props) {
  const pages = usePages();
  const workspaceStore = useWorkspaceStore();
  const enabled = page.app?.enabled ?? "";
  const source = previewSource ?? enabled;
  /* Running is the default for enabled source, scripted or not. */
  const bindings = useMemo(() => page.app?.databases ?? [], [page.app]);
  const boundTitles = useMemo(
    () => bindings.map((binding) => pages[binding.id]?.title || binding.id),
    [bindings, pages],
  );
  /* An enabled app runs on sight; "collapsed" is the member's pause. */
  const [running, setRunning] = useState(true);
  const [runKey, setRunKey] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const bridgeRef = useRef<AppBridge | PublicBridge | null>(null);

  const exitFullscreen = () => {
    setFullscreen(false);
    if (typeof document !== "undefined" && document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    }
  };

  useLayer(embedded && fullscreen, exitFullscreen, { phase: "bubble" });

  /* A preview (draft) never auto-runs — it is an edit scratch, not the
   *  enabled experience. */
  const preview = previewSource !== undefined && previewSource !== null;
  useEffect(() => {
    if (preview) {
      setRunning(false);
      setFullscreen(false);
    }
  }, [preview]);

  useEffect(() => {
    setError(null);
  }, [source]);

  const theme = useResolvedTheme();
  const doc = useMemo(() => (source ? appDocument(source, theme) : ""), [source, theme]);

  const start = () => { setError(null); setRunKey((key) => key + 1); setRunning(true); };
  const stop = () => {
    bridgeRef.current?.detach();
    bridgeRef.current = null;
    setFullscreen(false);
    setRunning(false);
  };

  /* Bind the bridge once per iframe run (`page.id`, `doc`, `runKey`, `shareToken`,
   *  `preview`). Keeping this out of an inline `ref` callback avoids tearing down
   *  the bridge and losing live `onChange` subscriptions whenever unrelated or
   *  bound workspace pages update in `WorkspaceStateStore`. */
  useEffect(() => {
    const frame = frameRef.current;
    if (!running || !source || !frame) return;
    const titleOf = (id: string) => workspaceStore.getState().pages[id]?.title || undefined;
    const bridge = shareToken
      ? new PublicBridge(shareToken, page.id)
      : new AppBridge(
          page.id,
          titleOf,
          preview,
          (summary) => {
            if (bridgeRef.current !== bridge) return;
            setError(summary);
          },
          { getPages: () => workspaceStore.getState().pages, subscribe: workspaceStore.subscribe },
        );
    bridge.attach(frame);
    bridgeRef.current = bridge;
    if (!shareToken) {
      bridge.start().catch((reason: unknown) => {
        if (bridgeRef.current !== bridge) return;
        setError(reason instanceof Error ? reason.message : "启动失败。");
      });
    }
    return () => {
      bridge.detach();
      if (bridgeRef.current === bridge) bridgeRef.current = null;
    };
  }, [page.id, shareToken, preview, running, runKey, doc, source, workspaceStore]);

  const onFrameLoad = () => {
    if (!shareToken) return;
    bridgeRef.current?.start().catch((reason: unknown) => {
      setError(reason instanceof Error ? reason.message : "启动失败。");
    });
  };

  return (
    <div className={`app-surface${embedded ? " app-surface--embedded" : ""}${grow ? " app-surface--grow" : ""}${fill ? " app-surface--fill" : ""}${embedded && fullscreen ? " app-surface--fullscreen" : ""}`}>
      {running && source ? (
        <iframe
          key={runKey}
          ref={frameRef}
          className="app-surface__frame"
          sandbox="allow-scripts"
          srcDoc={doc}
          title={page.title || "小应用"}
          {...(shareToken ? { onLoad: onFrameLoad } : {})}
        />
      ) : (
        <div className="app-surface__empty">
          <AppWindow size={18} aria-hidden="true" />
          {source ? (preview ? "未启用 · 预览" : "已收起") : "未配置源码"}
        </div>
      )}
      {embedded && fullscreen ? <FullscreenExitPill onExit={exitFullscreen} /> : null}
      {(embedded || preview || error || !running) && (
      <div className="app-surface__bar">
        {running && <span className="app-surface__dot" title="运行中" />}
        {/* On its own page the app is already the page; its name and the
         *  bound databases live in the strip below, so the bar only names
         *  itself when it is embedded inside another document. */}
        {embedded && (
          <>
            <AppWindow size={14} aria-hidden="true" />
            <button type="button" className="app-surface__name" onClick={onOpen} title={DB_SCOPE_NOTE}>
              {page.title || "未命名小应用"}
            </button>
            {bindings.length > 0 && (
              <span className="app-surface__dbs" title={`数据源：${boundTitles.join("、")}`}>
                <Database size={12} aria-hidden="true" />
                {boundTitles.join("、")}
              </span>
            )}
          </>
        )}
        {preview && <span className="app-surface__tag">预览</span>}
        {error && <span className="app-surface__error">{error}</span>}
        <span className="app-surface__spacer" />
        {embedded && running && source ? (
          <button type="button" className="app-surface__action" onClick={() => setFullscreen(true)} aria-label="全屏运行">
            <Maximize2 size={12} aria-hidden="true" />全屏
          </button>
        ) : null}
        {running ? (
          <button type="button" className="app-surface__action" onClick={stop}><ChevronsDownUp size={12} aria-hidden="true" />折叠</button>
        ) : source ? (
          <button type="button" className="app-surface__action app-surface__action--run" onClick={start}><ChevronsUpDown size={12} aria-hidden="true" />展开</button>
        ) : null}
      </div>
      )}
    </div>
  );
}
