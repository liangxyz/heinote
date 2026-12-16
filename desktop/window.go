package main

import (
	"fmt"
	"net/url"
	"runtime"
	"strings"

	"github.com/wailsapp/wails/v3/pkg/application"
)

const startupSplashHTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>小黑笔记</title>
<style>
  :root { color-scheme: light dark; }
  html, body {
    margin: 0; height: 100%; display: flex; align-items: center; justify-content: center;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans SC", "PingFang SC", sans-serif;
    background: #f4f4f1; color: #37352f;
  }
  @media (prefers-color-scheme: dark) {
    html, body { background: #202020; color: #e5e5e5; }
    .sub { color: #9b9a97; }
  }
  .wrap { text-align: center; user-select: none; }
  .title { font-size: 16px; font-weight: 600; letter-spacing: 0.01em; }
  .sub { margin-top: 8px; font-size: 13px; color: #787774; }
</style>
</head>
<body data-window-drag="true">
  <div class="wrap">
    <div class="title">小黑笔记</div>
    <div class="sub">正在启动本地服务…</div>
  </div>
</body>
</html>`

type WindowControlAction struct {
	Kind  string // "minimize", "toggle-maximize", "close", "sync-state", "theme"
	Theme string // "light" or "dark" when Kind == "theme"
}

const windowControlPrefix = "heinote:window:"

// ParseWindowControlMessage validates a window-chrome control message sent from
// the embedded WebView to the native desktop launcher.
func ParseWindowControlMessage(raw string) (WindowControlAction, bool) {
	if !strings.HasPrefix(raw, windowControlPrefix) {
		return WindowControlAction{}, false
	}
	rest := strings.TrimPrefix(raw, windowControlPrefix)
	switch rest {
	case "minimize", "toggle-maximize", "close", "sync-state":
		return WindowControlAction{Kind: rest}, true
	case "theme:light":
		return WindowControlAction{Kind: "theme", Theme: "light"}, true
	case "theme:dark":
		return WindowControlAction{Kind: "theme", Theme: "dark"}, true
	default:
		return WindowControlAction{}, false
	}
}

func desktopPlatformName(goos string) string {
	switch goos {
	case "windows", "darwin", "linux":
		return goos
	default:
		return "other"
	}
}

// desktopBridgeJS runs inside the embedded WebView to:
// 1. Intercept external links (cross-origin, target="_blank", or mailto:) and
//    open them in the OS default browser via Wails RawMessageHandler.
// 2. Expose window.__HEINOTE_DESKTOP__ for native window controls (minimize,
//    maximize/restore, close, theme sync, and window state subscriptions).
// 3. Drive native window dragging and titlebar double-click on [data-window-drag]
//    regions, plus native edge-resizing on frameless Windows windows.
func desktopBridgeJS(goos string) string {
	platform := desktopPlatformName(goos)
	return fmt.Sprintf(`
(function () {
  var PLATFORM = %q;
  var root = document.documentElement;
  if (root) {
    root.dataset.desktopShell = "wails";
    root.dataset.desktopPlatform = PLATFORM;
  }
  window.__HEINOTE_DESKTOP_SHELL__ = "wails";
  window.__HEINOTE_DESKTOP_PLATFORM__ = PLATFORM;

  if (window.__HEINOTE_WAILS_BRIDGE__) {
    if (window.__HEINOTE_DESKTOP__ && typeof window.__HEINOTE_DESKTOP__.syncDom === "function") {
      window.__HEINOTE_DESKTOP__.syncDom();
    }
    if (window.__HEINOTE_DESKTOP__ && typeof window.__HEINOTE_DESKTOP__.requestState === "function") {
      window.__HEINOTE_DESKTOP__.requestState();
    }
    try {
      window.dispatchEvent(new CustomEvent("heinote:desktop-bridge-ready"));
    } catch (_) {}
    return;
  }
  window.__HEINOTE_WAILS_BRIDGE__ = true;

  function postNative(msg) {
    try {
      if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.external) {
        window.webkit.messageHandlers.external.postMessage(msg);
        return true;
      }
      if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === "function") {
        window.chrome.webview.postMessage(msg);
        return true;
      }
    } catch (_) {}
    return false;
  }

  var state = { maximized: false, fullscreen: false };
  var listeners = [];
  var activeResizeEdge = "";
  var savedCursor = "";

  function applyStateAttrs() {
    var el = document.documentElement;
    if (!el) return;
    el.dataset.desktopShell = "wails";
    el.dataset.desktopPlatform = PLATFORM;
    el.dataset.desktopMaximized = state.maximized ? "true" : "false";
    el.dataset.desktopFullscreen = state.fullscreen ? "true" : "false";
  }

  function clearResizeCursor() {
    if (!activeResizeEdge) return;
    activeResizeEdge = "";
    if (document.documentElement) {
      document.documentElement.style.cursor = savedCursor;
    }
    savedCursor = "";
  }

  function setState(next) {
    if (!next || typeof next !== "object") return;
    var nextMax = Boolean(next.maximized);
    var nextFull = Boolean(next.fullscreen);
    var changed = nextMax !== state.maximized || nextFull !== state.fullscreen;
    state = { maximized: nextMax, fullscreen: nextFull };
    applyStateAttrs();
    if (nextMax || nextFull) clearResizeCursor();
    if (!changed) return;
    var snapshot = { maximized: state.maximized, fullscreen: state.fullscreen };
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](snapshot); } catch (_) {}
    }
  }

  applyStateAttrs();

  function syncDomAndTheme() {
    applyStateAttrs();
    var el = document.documentElement;
    if (el && (el.dataset.theme === "light" || el.dataset.theme === "dark")) {
      window.__HEINOTE_DESKTOP__.setTheme(el.dataset.theme);
    }
  }

  window.__HEINOTE_DESKTOP__ = {
    shell: "wails",
    platform: PLATFORM,
    getState: function () { return { maximized: state.maximized, fullscreen: state.fullscreen }; },
    setState: setState,
    syncDom: syncDomAndTheme,
    subscribe: function (fn) {
      if (typeof fn !== "function") return function () {};
      listeners.push(fn);
      return function () {
        var idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      };
    },
    minimize: function () { return postNative("heinote:window:minimize"); },
    toggleMaximize: function () { return postNative("heinote:window:toggle-maximize"); },
    close: function () { return postNative("heinote:window:close"); },
    setTheme: function (theme) {
      if (theme !== "light" && theme !== "dark") return false;
      return postNative("heinote:window:theme:" + theme);
    },
    requestState: function () { return postNative("heinote:window:sync-state"); },
    startDrag: function () { return postNative("wails:drag"); },
    toggleTitlebarDoubleClick: function () { return postNative("wails:drag:doubleclick"); }
  };

  // Unlock Wails v3 ExecJS queue even when the page does not bundle @wailsio/runtime.
  postNative("wails:runtime:ready");

  // WebView2 AddScriptToExecuteOnDocumentCreated runs before <html> exists, so
  // re-apply root dataset attributes once the document element is parsed.
  syncDomAndTheme();
  if (!document.documentElement || document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () {
      syncDomAndTheme();
      try {
        window.dispatchEvent(new CustomEvent("heinote:desktop-bridge-ready"));
      } catch (_) {}
    }, { once: true });
  }
  window.__HEINOTE_DESKTOP__.requestState();
  try {
    window.dispatchEvent(new CustomEvent("heinote:desktop-bridge-ready"));
  } catch (_) {}

  // ── External link interception ────────────────────────────────────────────
  function postExternal(href) {
    return postNative("heinote:open-external:" + href);
  }

  function resolveExternalHref(rawHref, targetAttr) {
    if (!rawHref) return null;
    var trimmed = String(rawHref).trim();
    if (!trimmed || trimmed.charAt(0) === "#") return null;
    var lower = trimmed.toLowerCase();
    if (lower.startsWith("mailto:")) return trimmed;
    if (lower.startsWith("blob:") || lower.startsWith("data:") || lower.startsWith("javascript:")) return null;
    var resolved;
    try {
      resolved = new URL(trimmed, window.location.href);
    } catch (_) {
      return null;
    }
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
    var isBlank = typeof targetAttr === "string" && targetAttr.toLowerCase() === "_blank";
    var isCrossOrigin = resolved.origin !== window.location.origin;
    if (isCrossOrigin || isBlank) {
      return resolved.href;
    }
    return null;
  }

  document.addEventListener("click", function (e) {
    if (e.defaultPrevented || e.button !== 0) return;
    var el = e.target;
    while (el && el.nodeType === 1) {
      if (el.tagName === "A") break;
      el = el.parentElement;
    }
    if (!el || el.tagName !== "A") return;
    if (el.hasAttribute("download")) return;
    var rawHref = el.getAttribute("href");
    var external = resolveExternalHref(rawHref, el.getAttribute("target"));
    if (!external) return;
    if (postExternal(external)) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  var nativeOpen = window.open;
  window.open = function (url, target, features) {
    var external = resolveExternalHref(url, target || "_blank");
    if (external && postExternal(external)) {
      return null;
    }
    return typeof nativeOpen === "function" ? nativeOpen.call(window, url, target, features) : null;
  };

  // ── Unified window drag, titlebar double-click & Windows edge resize ──────
  var NO_DRAG_SELECTOR = 'button, a, input, textarea, select, [contenteditable="true"], [role="button"], [role="tab"], [role="menuitem"], [draggable="true"], [data-window-no-drag]';
  var RESIZE_CURSORS = {
    "se-resize": "nwse-resize",
    "sw-resize": "nesw-resize",
    "nw-resize": "nwse-resize",
    "ne-resize": "nesw-resize",
    "w-resize": "ew-resize",
    "e-resize": "ew-resize",
    "n-resize": "ns-resize",
    "s-resize": "ns-resize"
  };

  function isDragTarget(target) {
    if (!target || target.nodeType !== 1) return false;
    var el = target;
    if (!el.closest("[data-window-drag]")) return false;
    if (el.closest(NO_DRAG_SELECTOR)) return false;
    return true;
  }

  function detectWindowsResizeEdge(e) {
    if (PLATFORM !== "windows" || state.maximized || state.fullscreen) return "";
    var w = window.innerWidth;
    var h = window.innerHeight;
    if (!w || !h) return "";
    var edge = 5;
    var corner = 14;
    var x = e.clientX;
    var y = e.clientY;
    var nearL = x < edge;
    var nearR = x >= w - edge;
    var nearT = y < edge;
    var nearB = y >= h - edge;
    if (!nearL && !nearR && !nearT && !nearB) return "";
    var corL = x < corner;
    var corR = x >= w - corner;
    var corT = y < corner;
    var corB = y >= h - corner;
    if (corL && corT) return "nw-resize";
    if (corR && corT) return "ne-resize";
    if (corL && corB) return "sw-resize";
    if (corR && corB) return "se-resize";
    if (nearT) return "n-resize";
    if (nearB) return "s-resize";
    if (nearL) return "w-resize";
    if (nearR) return "e-resize";
    return "";
  }

  var dragArmed = false;
  var dragDownX = 0;
  var dragDownY = 0;

  window.addEventListener("mousedown", function (e) {
    if (e.button !== 0) {
      dragArmed = false;
      return;
    }
    if (PLATFORM === "windows" && !state.maximized && !state.fullscreen) {
      var edge = detectWindowsResizeEdge(e);
      if (edge) {
        dragArmed = false;
        e.preventDefault();
        e.stopPropagation();
        postNative("wails:resize:" + edge);
        return;
      }
    }
    if (e.detail === 1 && isDragTarget(e.target)) {
      dragArmed = true;
      dragDownX = e.clientX;
      dragDownY = e.clientY;
    } else {
      dragArmed = false;
    }
  }, true);

  window.addEventListener("mousemove", function (e) {
    if (dragArmed) {
      if (!(e.buttons & 1)) {
        dragArmed = false;
      } else if (Math.abs(e.clientX - dragDownX) >= 2 || Math.abs(e.clientY - dragDownY) >= 2) {
        dragArmed = false;
        postNative("wails:drag");
        return;
      }
    }
    if (PLATFORM === "windows") {
      if (e.buttons) {
        clearResizeCursor();
        return;
      }
      var edge = detectWindowsResizeEdge(e);
      if (edge) {
        if (!activeResizeEdge && document.documentElement) {
          savedCursor = document.documentElement.style.cursor || "";
        }
        activeResizeEdge = edge;
        if (document.documentElement) {
          document.documentElement.style.cursor = RESIZE_CURSORS[edge] || "";
        }
      } else {
        clearResizeCursor();
      }
    }
  }, true);

  window.addEventListener("mouseup", function () {
    dragArmed = false;
  }, true);

  window.addEventListener("blur", function () {
    dragArmed = false;
    clearResizeCursor();
  });

  window.addEventListener("dblclick", function (e) {
    if (e.defaultPrevented || e.button !== 0) return;
    if (!isDragTarget(e.target)) return;
    dragArmed = false;
    postNative("wails:drag:doubleclick");
  }, true);
})();
`, platform)
}

func originMatchesAny(rawOrigin string, candidates ...string) bool {
	trimmed := strings.TrimSpace(rawOrigin)
	if trimmed == "" {
		return true
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return false
	}
	norm := strings.ToLower(parsed.Scheme + "://" + parsed.Host)
	for _, c := range candidates {
		c = strings.TrimSpace(c)
		if c == "" {
			continue
		}
		cp, err := url.Parse(c)
		if err != nil || cp.Scheme == "" || cp.Host == "" {
			continue
		}
		if strings.ToLower(cp.Scheme+"://"+cp.Host) == norm {
			return true
		}
	}
	return false
}

func normalizeFrameSource(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return "", false
	}
	parsed.Scheme = strings.ToLower(parsed.Scheme)
	parsed.Host = strings.ToLower(parsed.Host)
	parsed.Fragment = ""
	if parsed.Path == "" {
		parsed.Path = "/"
	}
	return parsed.String(), true
}

// isTrustedWindowControlOrigin validates that a native window-control message
// came from the top-level local HeiNote document rather than a child iframe.
//
// Wails v3.1.0 populates OriginInfo differently per OS:
//   - macOS sets Origin + IsMainFrame (TopOrigin is empty).
//   - Windows WebView2 sets Origin (frame source URL) + TopOrigin (top-level
//     document URL) and leaves IsMainFrame as false.
func isTrustedWindowControlOrigin(originInfo *application.OriginInfo, goos string, isLocalOrigin func(string) bool) bool {
	if originInfo == nil {
		return true
	}
	if goos == "darwin" {
		if !originInfo.IsMainFrame {
			return false
		}
		return originInfo.Origin == "" || isLocalOrigin(originInfo.Origin)
	}
	if originInfo.IsMainFrame {
		return originInfo.Origin == "" || isLocalOrigin(originInfo.Origin)
	}
	origin := strings.TrimSpace(originInfo.Origin)
	top := strings.TrimSpace(originInfo.TopOrigin)
	if origin == "" && top == "" {
		return true
	}
	if origin == "" || top == "" {
		return false
	}
	if !isLocalOrigin(origin) || !isLocalOrigin(top) {
		return false
	}
	normOrigin, ok1 := normalizeFrameSource(origin)
	normTop, ok2 := normalizeFrameSource(top)
	return ok1 && ok2 && normOrigin == normTop
}

func (a *DesktopApp) handleWebviewRawMessage(win application.Window, message string, originInfo *application.OriginInfo) {
	if originInfo != nil {
		if !originInfo.IsMainFrame && originInfo.TopOrigin != "" {
			if !a.isLocalAppOrigin(originInfo.TopOrigin) {
				return
			}
		} else if originInfo.Origin != "" && !a.isLocalAppOrigin(originInfo.Origin) {
			return
		}
	}

	if target, ok := ParseExternalLinkMessage(message); ok {
		_ = OpenExternalURL(target)
		return
	}

	// Only accept window control commands from the top-level local HeiNote frame.
	if !isTrustedWindowControlOrigin(originInfo, runtime.GOOS, a.isLocalAppOrigin) {
		return
	}
	action, ok := ParseWindowControlMessage(message)
	if !ok {
		return
	}

	a.mu.Lock()
	mainWin := a.mainWindow
	a.mu.Unlock()
	if mainWin == nil {
		return
	}
	if win != nil && win.Name() != "" && win.Name() != mainWin.Name() {
		return
	}

	switch action.Kind {
	case "minimize":
		a.onUIThread(func() {
			mainWin.Minimise()
		})
	case "toggle-maximize":
		a.onUIThread(func() {
			mainWin.ToggleMaximise()
			a.pushWindowStateUI(mainWin)
		})
	case "close":
		a.onUIThread(func() {
			mainWin.Close()
		})
	case "theme":
		a.applyWindowTheme(action.Theme)
	case "sync-state":
		a.syncWindowStateToWebview()
	}
}

func (a *DesktopApp) applyWindowTheme(theme string) {
	a.mu.Lock()
	win := a.mainWindow
	a.mu.Unlock()
	if win == nil {
		return
	}
	var bg application.RGBA
	if theme == "dark" {
		bg = application.NewRGB(0x20, 0x20, 0x20)
	} else {
		bg = application.NewRGB(0xf4, 0xf4, 0xf1)
	}
	a.onUIThread(func() {
		win.SetBackgroundColour(bg)
		applyPlatformWindowTheme(win, theme)
	})
}

func (a *DesktopApp) pushWindowStateUI(win *application.WebviewWindow) {
	if win == nil {
		return
	}
	maximized := win.IsMaximised()
	fullscreen := win.IsFullscreen()
	win.ExecJS(fmt.Sprintf(
		"window.__HEINOTE_DESKTOP__&&window.__HEINOTE_DESKTOP__.setState&&window.__HEINOTE_DESKTOP__.setState({maximized:%t,fullscreen:%t});",
		maximized,
		fullscreen,
	))
}

func (a *DesktopApp) syncWindowStateToWebview() {
	a.mu.Lock()
	win := a.mainWindow
	a.mu.Unlock()
	if win == nil {
		return
	}
	a.onUIThread(func() {
		a.pushWindowStateUI(win)
	})
}

func (a *DesktopApp) isLocalAppOrigin(rawOrigin string) bool {
	a.mu.Lock()
	urls := a.urls
	loadedOrigin := a.loadedOrigin
	a.mu.Unlock()
	return originMatchesAny(rawOrigin, urls.LocalURL, urls.ShareURL, urls.OpenURL, loadedOrigin)
}

func (a *DesktopApp) showAndFocusWindow() {
	a.mu.Lock()
	win := a.mainWindow
	a.mu.Unlock()
	if win == nil {
		return
	}
	a.onUIThread(func() {
		if win.IsMinimised() {
			win.UnMinimise()
		}
		win.Show()
		win.Focus()
		a.pushWindowStateUI(win)
	})
}

func (a *DesktopApp) navigateMainWindow(targetURL, origin string) {
	a.mu.Lock()
	win := a.mainWindow
	a.loadedOrigin = origin
	a.windowLoaded = true
	a.mu.Unlock()
	if win == nil {
		return
	}
	a.onUIThread(func() {
		win.SetURL(targetURL)
		if win.IsMinimised() {
			win.UnMinimise()
		}
		win.Show()
		win.Focus()
	})
}

func currentDesktopBridgeJS() string {
	return desktopBridgeJS(runtime.GOOS)
}
