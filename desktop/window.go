package main

import (
	"net/url"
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
    font-family: -apple-system, BlinkMacSystemFont, "Noto Sans SC", "PingFang SC", "Segoe UI", sans-serif;
    background: #ffffff; color: #37352f;
  }
  @media (prefers-color-scheme: dark) {
    html, body { background: #191919; color: #e5e5e5; }
    .sub { color: #9b9a97; }
  }
  .wrap { text-align: center; user-select: none; }
  .title { font-size: 16px; font-weight: 600; letter-spacing: 0.01em; }
  .sub { margin-top: 8px; font-size: 13px; color: #787774; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="title">小黑笔记</div>
    <div class="sub">正在启动本地服务…</div>
  </div>
</body>
</html>`

// externalLinkBridgeJS runs inside the embedded WebView to intercept external
// links (cross-origin, target="_blank", or mailto:) and delegate them to the
// OS default browser via Wails RawMessageHandler so clicking a reference link
// never navigates the HeiNote window away from the user's notes.
const externalLinkBridgeJS = `
(function () {
  if (window.__HEINOTE_WAILS_BRIDGE__) return;
  window.__HEINOTE_WAILS_BRIDGE__ = true;
  window.__HEINOTE_DESKTOP_SHELL__ = "wails";

  function postExternal(href) {
    var msg = "heinote:open-external:" + href;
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
})();
`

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

func (a *DesktopApp) handleWebviewRawMessage(_ application.Window, message string, originInfo *application.OriginInfo) {
	target, ok := ParseExternalLinkMessage(message)
	if !ok {
		return
	}
	if originInfo != nil {
		if !originInfo.IsMainFrame && originInfo.TopOrigin != "" {
			// Still verify top-level origin belongs to our local HeiNote instance.
			if !a.isLocalAppOrigin(originInfo.TopOrigin) {
				return
			}
		} else if originInfo.Origin != "" && !a.isLocalAppOrigin(originInfo.Origin) {
			return
		}
	}
	_ = OpenExternalURL(target)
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
