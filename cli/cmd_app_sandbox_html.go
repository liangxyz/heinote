package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
)

const appSandboxHostHTMLTemplate = `<!doctype html>
<html lang="zh-CN" data-theme="%s">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>HeiNote App Sandbox</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; width: 100%%; height: 100%%; background: %s; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  body { display: flex; flex-direction: column; overflow: hidden; }
  .bar { display: flex; align-items: center; gap: 8px; padding: 6px 12px; font-size: 12px; border-bottom: 1px solid #e5e7eb; background: #fafafa; color: #374151; flex-shrink: 0; }
  html[data-theme="dark"] .bar { background: #1c1c20; border-color: #2e2e34; color: #d4d4d8; }
  .bar button, .bar a { font: inherit; font-size: 12px; padding: 3px 8px; border-radius: 5px; border: 1px solid #d1d5db; background: #fff; color: inherit; cursor: pointer; text-decoration: none; }
  html[data-theme="dark"] .bar button, html[data-theme="dark"] .bar a { background: #27272a; border-color: #3f3f46; }
  .bar .spacer { flex: 1; }
  .badge { padding: 2px 7px; border-radius: 99px; font-weight: 600; background: #dcfce7; color: #166534; }
  .badge.err { background: #fee2e2; color: #991b1b; }
  .stage { flex: 1; display: flex; justify-content: center; overflow: hidden; min-height: 0; }
  iframe { width: 100%%; height: 100%%; border: 0; background: transparent; }
  .log { max-height: 180px; overflow: auto; border-top: 1px solid #e5e7eb; background: #111827; color: #e5e7eb; font: 11px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; padding: 8px 12px; display: none; }
  .log.open { display: block; }
</style>
</head>
<body>
%s
<div class="stage"><iframe id="app-frame" sandbox="allow-scripts" title="HeiNote App Sandbox"></iframe></div>
%s
<pre id="debug-log" class="log"></pre>
<script>
(() => {
  const RUN_ID = %s;
  const THEME = %s;
  const BARE = %s;
  const INITIAL_DOC = %s;
  const INIT_DATA = %s;
  const instance = "inst-" + Math.random().toString(36).slice(2, 10);
  const frame = document.getElementById("app-frame");
  const logEl = document.getElementById("debug-log");
  const badgeEl = document.getElementById("err-badge");
  let errCount = 0;

  function appendLog(line) {
    if (!logEl) return;
    logEl.textContent += line + "\n";
  }
  function bumpError() {
    errCount++;
    if (badgeEl) {
      badgeEl.textContent = errCount + " 个错误";
      badgeEl.classList.add("err");
    }
  }
  function report(kind, payload) {
    fetch("/__debug/event", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: RUN_ID, theme: THEME, kind, payload }),
      keepalive: true,
    }).catch(() => {});
  }

  window.addEventListener("message", async (event) => {
    if (event.source !== frame.contentWindow) return;
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.t === "debug") {
      if (msg.kind === "error" || msg.kind === "unhandledrejection" || msg.kind === "csp" || msg.kind === "console_error") {
        bumpError();
        appendLog("[" + msg.kind + "] " + JSON.stringify(msg.payload));
      } else if (msg.kind === "console_warn") {
        appendLog("[warn] " + (msg.payload && msg.payload.message || ""));
      }
      report(msg.kind, msg.payload || {});
      return;
    }
    if (msg.t === "call" && msg.instance === instance && typeof msg.id === "string" && typeof msg.op === "string") {
      try {
        const res = await fetch("/__api/call", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ runId: RUN_ID, op: msg.op, args: msg.args || {}, requestId: msg.requestId || "" }),
        });
        const reply = await res.json();
        appendLog("[notes] " + msg.op + " -> " + (reply.ok ? "ok" : ("err:" + reply.code + " " + reply.message)));
        frame.contentWindow.postMessage({ t: "result", instance, id: msg.id, ...reply }, "*");
        if (reply.ok && (msg.op === "rows.create" || msg.op === "rows.update")) {
          const targetDb = (msg.args && msg.args.db) || (INIT_DATA.databases && INIT_DATA.databases[0] && INIT_DATA.databases[0].id);
          if (targetDb) frame.contentWindow.postMessage({ t: "change", instance, databaseId: targetDb, at: Date.now() }, "*");
        }
        setTimeout(() => {
          try { frame.contentWindow.postMessage({ t: "request_snapshot" }, "*"); } catch {}
        }, 60);
      } catch (err) {
        frame.contentWindow.postMessage({ t: "result", instance, id: msg.id, ok: false, code: "bridge_error", message: String(err) }, "*");
      }
    }
  });

  frame.addEventListener("load", () => {
    frame.contentWindow.postMessage({
      t: "init",
      instance,
      databases: INIT_DATA.databases || [],
      preview: INIT_DATA.preview === true,
      public: false,
    }, "*");
  });
  frame.srcdoc = INITIAL_DOC;

  if (!BARE) {
    const toggleBtn = document.getElementById("toggle-log");
    if (toggleBtn) toggleBtn.addEventListener("click", () => logEl.classList.toggle("open"));
    const reloadBtn = document.getElementById("reload-btn");
    if (reloadBtn) reloadBtn.addEventListener("click", () => location.reload());
    const vpSel = document.getElementById("vp-sel");
    if (vpSel) vpSel.addEventListener("change", () => {
      const v = vpSel.value;
      frame.style.width = v === "full" ? "100%%" : v + "px";
      frame.style.borderLeft = v === "full" ? "0" : "1px solid #d4d4d8";
      frame.style.borderRight = v === "full" ? "0" : "1px solid #d4d4d8";
    });
  }
})();
</script>
</body>
</html>`

func (s *appSandboxServer) handleHostPage(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		http.NotFound(w, r)
		return
	}
	theme := r.URL.Query().Get("theme")
	if theme != "dark" {
		theme = "light"
	}
	bare := r.URL.Query().Get("bare") == "1"
	runID := r.URL.Query().Get("run")
	if runID == "" {
		runID = "run-" + randomHex(4)
	}
	waitParam := r.URL.Query().Get("wait")
	if waitParam == "" {
		waitParam = "2500"
	}
	s.getOrCreateRun(runID, theme)

	src, err := s.readSource()
	if err != nil {
		http.Error(w, "读取源码失败: "+err.Error(), http.StatusInternalServerError)
		return
	}
	doc := buildAppDocument(src, theme, true)
	docJSON, _ := json.Marshal(doc)
	initJSON, _ := json.Marshal(map[string]any{
		"databases": s.bindings,
		"preview":   s.readOnly,
		"public":    false,
	})
	runIDJSON, _ := json.Marshal(runID)
	themeJSON, _ := json.Marshal(theme)
	bareFlag := "false"
	if bare {
		bareFlag = "true"
	}

	pageBg := "#ffffff"
	if theme == "dark" {
		pageBg = "#141416"
	}
	settleTag := ""
	if bare {
		settleTag = fmt.Sprintf(`<img src="/__debug/settle?run=%s&wait=%s" alt="" style="display:none">`, url.QueryEscape(runID), url.QueryEscape(waitParam))
	}

	html := fmt.Sprintf(
		appSandboxHostHTMLTemplate,
		theme, pageBg, renderHostBar(bare, theme, len(s.bindings), s.readOnly), settleTag,
		string(runIDJSON), string(themeJSON), bareFlag, string(docJSON), string(initJSON),
	)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = io.WriteString(w, html)
}

func renderHostBar(bare bool, theme string, dbCount int, readOnly bool) string {
	if bare {
		return ""
	}
	otherTheme := "dark"
	otherLabel := "切暗色"
	if theme == "dark" {
		otherTheme = "light"
		otherLabel = "切浅色"
	}
	modeLabel := "只读预览"
	if !readOnly {
		modeLabel = "允许写入"
	}
	return fmt.Sprintf(`<div class="bar">
  <strong>HeiNote 沙箱</strong>
  <span>数据源 %d · %s</span>
  <span id="err-badge" class="badge">0 个错误</span>
  <span class="spacer"></span>
  <select id="vp-sel" aria-label="视口宽度">
    <option value="full">全宽</option>
    <option value="760">文档嵌入 (760px)</option>
    <option value="390">移动端 (390px)</option>
  </select>
  <a href="/?theme=%s">%s</a>
  <button id="reload-btn" type="button">重载文件</button>
  <button id="toggle-log" type="button">日志</button>
</div>`, dbCount, modeLabel, otherTheme, otherLabel)
}
