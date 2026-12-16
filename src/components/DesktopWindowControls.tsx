import {
  closeDesktopWindow,
  minimizeDesktopWindow,
  toggleMaximizeDesktopWindow,
  useDesktopShell,
} from "../platform/desktop-shell";

/** Native-style Windows 11 thin-line caption controls embedded inside the
 *  desktop warm-grey tray (Option A: zero separate titlebar). Renders nothing
 *  on macOS, Linux, or regular Web/PWA browsers. */
export function DesktopWindowControls({ className = "" }: { className?: string }) {
  const shell = useDesktopShell();
  if (!shell.active || shell.shell !== "wails" || shell.platform !== "windows") return null;

  return (
    <div
      className={`desktop-win-controls ${className}`.trim()}
      role="group"
      aria-label="窗口控制"
      data-window-no-drag="true"
    >
      <button
        type="button"
        className="desktop-win-btn desktop-win-btn--min"
        aria-label="最小化"
        title="最小化"
        onClick={minimizeDesktopWindow}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M1 5h8" stroke="currentColor" strokeWidth="1" />
        </svg>
      </button>

      <button
        type="button"
        className="desktop-win-btn desktop-win-btn--max"
        aria-label={shell.maximized ? "还原窗口" : "最大化"}
        title={shell.maximized ? "还原" : "最大化"}
        aria-pressed={shell.maximized}
        onClick={toggleMaximizeDesktopWindow}
      >
        {shell.maximized ? (
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <path d="M3 3V1.5h5.5V7H7" fill="none" stroke="currentColor" strokeWidth="1" />
            <rect x="1.5" y="3" width="5.5" height="5.5" fill="none" stroke="currentColor" strokeWidth="1" />
          </svg>
        ) : (
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <rect x="1.5" y="1.5" width="7" height="7" fill="none" stroke="currentColor" strokeWidth="1" />
          </svg>
        )}
      </button>

      <button
        type="button"
        className="desktop-win-btn desktop-win-btn--close"
        aria-label="关闭窗口"
        title="关闭"
        onClick={closeDesktopWindow}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M1.5 1.5l7 7M8.5 1.5l-7 7" stroke="currentColor" strokeWidth="1.05" />
        </svg>
      </button>
    </div>
  );
}

/** 36px draggable warm-grey tray strip placed above non-tabbed islands
 *  (Memos, Todos, Admin) in desktop shell so window drag & Windows caption
 *  buttons stay aligned with tabbed Notes mode without jumping. */
export function DesktopTrayStrip() {
  const shell = useDesktopShell();
  if (!shell.active) return null;
  if (shell.platform === "darwin" && shell.fullscreen) return null;

  return (
    <div className="desktop-tray-strip" data-window-drag="true">
      <div className="desktop-tray-strip__drag" aria-hidden="true" />
      <DesktopWindowControls />
    </div>
  );
}

/** Fallback top drag bar + Windows controls shown only outside the main
 *  workspace shell (Login, Loading, Error, OAuth, Public Share). */
export function DesktopFallbackChrome() {
  const shell = useDesktopShell();
  if (!shell.active || shell.chromeClaimed) return null;
  if (shell.platform === "darwin" && shell.fullscreen) return null;

  return (
    <div className="desktop-fallback-chrome" data-window-drag="true">
      <div className="desktop-fallback-chrome__drag" aria-hidden="true" />
      <DesktopWindowControls />
    </div>
  );
}
