package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	appCSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'unsafe-inline' data: blob:; font-src 'unsafe-inline' data:"

	appSourceBudgetBytes = 2 * 1024 * 1024
)

// appProductionShim matches src/core/artifact.ts APP_SHIM behavior 1:1.
const appProductionShim = `(() => {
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
        try { entry.fn(detail); } catch {}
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
})();`

// appDebugProbe runs inside the sandboxed iframe ONLY during local app-check / app-dev.
// It uses postMessage exclusively so the strict default-src 'none' CSP stays untouched.
const appDebugProbe = `(() => {
  const send = (kind, payload) => {
    try {
      window.parent.postMessage({ t: "debug", kind, payload }, "*");
    } catch {}
  };
  const fmt = (val) => {
    if (val instanceof Error) return val.stack || val.message || String(val);
    if (typeof val === "string") return val;
    try { return JSON.stringify(val); } catch { return String(val); }
  };
  window.addEventListener("error", (event) => {
    send("error", {
      message: event.message || (event.error ? fmt(event.error) : "Script error"),
      line: event.lineno || 0,
      col: event.colno || 0,
      stack: event.error && event.error.stack ? String(event.error.stack) : "",
    });
  });
  window.addEventListener("unhandledrejection", (event) => {
    const r = event.reason;
    send("unhandledrejection", {
      message: r instanceof Error ? (r.message || String(r)) : fmt(r),
      code: r && typeof r === "object" && r.code ? String(r.code) : "",
      stack: r instanceof Error && r.stack ? String(r.stack) : "",
    });
  });
  document.addEventListener("securitypolicyviolation", (event) => {
    send("csp", {
      directive: event.violatedDirective || event.effectiveDirective || "",
      blockedURI: event.blockedURI || "",
      line: event.lineNumber || 0,
      col: event.columnNumber || 0,
      sample: event.sample || "",
    });
  });
  for (const level of ["error", "warn"]) {
    const orig = console[level];
    console[level] = function (...args) {
      send(level === "error" ? "console_error" : "console_warn", {
        message: args.map(fmt).join(" "),
      });
      if (typeof orig === "function") return orig.apply(this, args);
    };
  }
  let readyFired = false;
  window.addEventListener("notes:ready", () => {
    readyFired = true;
    send("ready", { databases: (window.notes && window.notes.databases || []).length });
  });
  function emitSnapshot() {
    try {
      const root = document.documentElement;
      const body = document.body;
      const rawText = (body ? body.innerText : "") || "";
      const text = rawText.replace(/\s+/g, " ").trim();
      let elementCount = 0;
      if (body) {
        const all = body.querySelectorAll("*");
        for (let i = 0; i < all.length; i++) {
          const el = all[i];
          if (el.tagName === "SCRIPT" || el.tagName === "STYLE" || el.tagName === "TEMPLATE") continue;
          const st = getComputedStyle(el);
          if (st.display !== "none" && st.visibility !== "hidden") elementCount++;
        }
      }
      const rootStyle = root ? getComputedStyle(root) : null;
      const bodyStyle = body ? getComputedStyle(body) : null;
      const bg = bodyStyle && bodyStyle.backgroundColor && bodyStyle.backgroundColor !== "rgba(0, 0, 0, 0)"
        ? bodyStyle.backgroundColor
        : (rootStyle ? rootStyle.backgroundColor : "");
      const fg = bodyStyle ? bodyStyle.color : (rootStyle ? rootStyle.color : "");
      const sw = root ? root.scrollWidth : 0;
      const cw = root ? root.clientWidth : 0;
      const sh = root ? root.scrollHeight : 0;
      const ch = root ? root.clientHeight : 0;
      send("snapshot", {
        ready: readyFired,
        textLength: text.length,
        textPreview: text.length > 240 ? text.slice(0, 240) + "…" : text,
        elementCount,
        scrollWidth: sw,
        clientWidth: cw,
        scrollHeight: sh,
        clientHeight: ch,
        overflowX: cw > 0 && sw > cw + 2,
        themeAttr: root ? (root.getAttribute("data-theme") || "") : "",
        backgroundColor: bg,
        color: fg,
      });
    } catch (err) {
      send("error", { message: "snapshot failed: " + fmt(err) });
    }
  }
  window.addEventListener("load", () => {
    setTimeout(emitSnapshot, 80);
    setTimeout(emitSnapshot, 350);
  });
  window.addEventListener("message", (event) => {
    if (event.data && event.data.t === "request_snapshot") emitSnapshot();
  });
})();`

func singleLineScript(js string) string {
	lines := strings.Split(js, "\n")
	out := make([]string, 0, len(lines))
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "//") {
			continue
		}
		out = append(out, trimmed)
	}
	return strings.Join(out, " ")
}

type appStaticIssue struct {
	Severity string `json:"severity"` // "error" | "warning" | "info"
	Code     string `json:"code"`
	Line     int    `json:"line,omitempty"`
	Message  string `json:"message"`
	Hint     string `json:"hint,omitempty"`
}

type appStaticReport struct {
	Bytes    int              `json:"bytes"`
	Errors   []appStaticIssue `json:"errors"`
	Warnings []appStaticIssue `json:"warnings"`
	Infos    []appStaticIssue `json:"infos,omitempty"`
}

var (
	reHTMLComment      = regexp.MustCompile(`(?s)<!--.*?-->`)
	reScriptBlock      = regexp.MustCompile(`(?is)<\s*script\b([^>]*)>(.*?)</\s*script\s*>`)
	reStyleBlock       = regexp.MustCompile(`(?is)<\s*style\b([^>]*)>(.*?)</\s*style\s*>`)
	reAttrSrc          = regexp.MustCompile(`(?i)\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))`)
	reAttrHref         = regexp.MustCompile(`(?i)\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))`)
	reAttrRel          = regexp.MustCompile(`(?i)\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))`)
	reAttrType         = regexp.MustCompile(`(?i)\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))`)
	reLinkTag          = regexp.MustCompile(`(?is)<\s*link\b([^>]*)>`)
	reMediaTag         = regexp.MustCompile(`(?is)<\s*(img|iframe|audio|video|source|embed|object)\b([^>]*)>`)
	reCSSImport        = regexp.MustCompile(`(?i)@import\b`)
	reCSSExternalURL   = regexp.MustCompile(`(?i)url\(\s*['"]?\s*(https?:|//)`)
	reJSBlockComment   = regexp.MustCompile(`(?s)/\*.*?\*/`)
	reJSLineComment    = regexp.MustCompile(`(?m)(^|[^:\\])//[^\n]*`)
	reJSNetworkCall    = regexp.MustCompile(`\b(fetch\s*\(|new\s+XMLHttpRequest\b|new\s+WebSocket\b|new\s+EventSource\b|sendBeacon\s*\()`)
	reJSStorageCall    = regexp.MustCompile(`\b(localStorage|sessionStorage|indexedDB)\b|document\.cookie\b`)
	reJSNavCall        = regexp.MustCompile(`\bwindow\.top\b|\bparent\.document\b|\bwindow\.open\s*\(`)
	reNotesCreate      = regexp.MustCompile(`\.rows\.create\s*\(`)
	reNotesUpdate      = regexp.MustCompile(`\.rows\.update\s*\(`)
	reDataThemeAttr    = regexp.MustCompile(`(?i)data-theme`)
	rePrefersColor     = regexp.MustCompile(`(?i)prefers-color-scheme`)
	reWindowNotesUsage = regexp.MustCompile(`\bwindow\.notes\b|\bnotes\.ready\b|\bnotes\.databases\b`)
)

func lineNumberAt(source string, offset int) int {
	if offset <= 0 {
		return 1
	}
	if offset > len(source) {
		offset = len(source)
	}
	return strings.Count(source[:offset], "\n") + 1
}

func extractAttr(attrs string, re *regexp.Regexp) string {
	m := re.FindStringSubmatch(attrs)
	if len(m) == 0 {
		return ""
	}
	for i := 1; i < len(m); i++ {
		if m[i] != "" {
			return strings.TrimSpace(m[i])
		}
	}
	return ""
}

func maskHTMLComments(source string) string {
	return reHTMLComment.ReplaceAllStringFunc(source, func(s string) string {
		var b strings.Builder
		b.Grow(len(s))
		for i := 0; i < len(s); i++ {
			if s[i] == '\n' {
				b.WriteByte('\n')
			} else {
				b.WriteByte(' ')
			}
		}
		return b.String()
	})
}

func maskJSComments(code string) string {
	step1 := reJSBlockComment.ReplaceAllStringFunc(code, func(s string) string {
		var b strings.Builder
		b.Grow(len(s))
		for i := 0; i < len(s); i++ {
			if s[i] == '\n' {
				b.WriteByte('\n')
			} else {
				b.WriteByte(' ')
			}
		}
		return b.String()
	})
	return reJSLineComment.ReplaceAllStringFunc(step1, func(s string) string {
		idx := strings.Index(s, "//")
		if idx < 0 {
			return s
		}
		return s[:idx] + strings.Repeat(" ", len(s)-idx)
	})
}

func isExternalURI(raw string) bool {
	u := strings.ToLower(strings.TrimSpace(raw))
	return strings.HasPrefix(u, "http://") || strings.HasPrefix(u, "https://") || strings.HasPrefix(u, "//")
}

func checkJSSyntaxWithNode(nodeBin, script, scriptType string) string {
	if nodeBin == "" || strings.TrimSpace(script) == "" {
		return ""
	}
	t := strings.ToLower(strings.TrimSpace(scriptType))
	if t != "" && t != "text/javascript" && t != "application/javascript" && t != "module" {
		return ""
	}
	args := []string{"--check"}
	if t == "module" {
		args = append(args, "--input-type=module")
	} else {
		args = append(args, "--input-type=commonjs")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, nodeBin, args...)
	cmd.Stdin = strings.NewReader(script)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		lines := strings.Split(msg, "\n")
		if len(lines) > 4 {
			lines = lines[:4]
		}
		return strings.Join(lines, " | ")
	}
	return ""
}

func analyzeAppHTML(source string, hasBindings bool) appStaticReport {
	report := appStaticReport{
		Bytes:    len(source),
		Errors:   []appStaticIssue{},
		Warnings: []appStaticIssue{},
		Infos:    []appStaticIssue{},
	}
	if strings.TrimSpace(source) == "" {
		report.Errors = append(report.Errors, appStaticIssue{
			Severity: "error",
			Code:     "empty_source",
			Message:  "HTML 源码为空。",
		})
		return report
	}
	if len(source) > appSourceBudgetBytes {
		report.Errors = append(report.Errors, appStaticIssue{
			Severity: "error",
			Code:     "size_exceeded",
			Message:  fmt.Sprintf("源码大小 %d 字节超过 2MB 上限（%d 字节）。", len(source), appSourceBudgetBytes),
			Hint:     "精简内嵌资源或拆分为外部附件，总大小需 ≤ 2 MiB。",
		})
	}

	masked := maskHTMLComments(source)

	// 1. Check <script> tags: external src, JS syntax, CSP network APIs, sandbox storage, window.notes usage
	nodeBin, _ := exec.LookPath("node")
	scriptMatches := reScriptBlock.FindAllStringSubmatchIndex(masked, -1)
	for _, loc := range scriptMatches {
		attrs := masked[loc[2]:loc[3]]
		body := masked[loc[4]:loc[5]]
		tagLine := lineNumberAt(masked, loc[0])
		bodyStartOffset := loc[4]
		if src := extractAttr(attrs, reAttrSrc); src != "" {
			report.Errors = append(report.Errors, appStaticIssue{
				Severity: "error",
				Code:     "csp_external_script",
				Line:     tagLine,
				Message:  fmt.Sprintf("检测到外部脚本 <script src=%q>，小应用 CSP (default-src 'none') 会直接拦截。", src),
				Hint:     "将脚本逻辑改为内联 <script>...",
			})
			continue
		}
		scriptType := extractAttr(attrs, reAttrType)
		if syntaxErr := checkJSSyntaxWithNode(nodeBin, body, scriptType); syntaxErr != "" {
			report.Errors = append(report.Errors, appStaticIssue{
				Severity: "error",
				Code:     "js_syntax_error",
				Line:     tagLine,
				Message:  fmt.Sprintf("内联脚本存在语法错误：%s", syntaxErr),
			})
		}

		jsCode := maskJSComments(body)
		for _, m := range reJSNetworkCall.FindAllStringIndex(jsCode, -1) {
			matched := strings.TrimSpace(jsCode[m[0]:m[1]])
			if strings.HasPrefix(matched, "fetch") {
				prefix := strings.TrimRight(jsCode[:m[0]], " \t\r\n")
				if strings.HasSuffix(prefix, "notes.") || strings.HasSuffix(prefix, "notes?.") {
					continue
				}
			}
			report.Errors = append(report.Errors, appStaticIssue{
				Severity: "error",
				Code:     "csp_network_api",
				Line:     lineNumberAt(masked, bodyStartOffset+m[0]),
				Message:  fmt.Sprintf("检测到直接网络请求调用 %q，小应用 CSP (default-src 'none') 禁止浏览器直连外网。", matched),
				Hint:     "读写小黑笔记数据请使用 window.notes.databases；调用外部 HTTP 接口请在应用管理配置连接并改用 window.notes.fetch(connectionName, { path, method, body })。",
			})
		}
		for _, m := range reJSStorageCall.FindAllStringIndex(jsCode, -1) {
			report.Errors = append(report.Errors, appStaticIssue{
				Severity: "error",
				Code:     "sandbox_storage_blocked",
				Line:     lineNumberAt(masked, bodyStartOffset+m[0]),
				Message:  fmt.Sprintf("检测到 %q：sandbox=\"allow-scripts\"（无 allow-same-origin）为不透明源，访问本地存储会抛 SecurityError。", strings.TrimSpace(jsCode[m[0]:m[1]])),
				Hint:     "持久化状态请写入绑定的小黑笔记数据库（window.notes），临时状态存内存变量。",
			})
		}
		for _, m := range reJSNavCall.FindAllStringIndex(jsCode, -1) {
			report.Warnings = append(report.Warnings, appStaticIssue{
				Severity: "warning",
				Code:     "sandbox_navigation_blocked",
				Line:     lineNumberAt(masked, bodyStartOffset+m[0]),
				Message:  fmt.Sprintf("检测到 %q：沙箱 iframe 禁止访问宿主 DOM 或弹窗导航。", strings.TrimSpace(jsCode[m[0]:m[1]])),
			})
		}
		if m := reNotesCreate.FindStringIndex(jsCode); m != nil && !strings.Contains(jsCode, "requestId") {
			report.Warnings = append(report.Warnings, appStaticIssue{
				Severity: "warning",
				Code:     "notes_missing_request_id",
				Line:     lineNumberAt(masked, bodyStartOffset+m[0]),
				Message:  "调用了 rows.create() 但脚本中未见到 requestId 字段，运行时会被 shim 拒绝（bad_request）。",
				Hint:     "写入参数必须包含唯一幂等键 requestId（如 crypto.randomUUID()）。",
			})
		}
		if m := reNotesUpdate.FindStringIndex(jsCode); m != nil {
			if !strings.Contains(jsCode, "requestId") || !strings.Contains(jsCode, "baseRevision") {
				report.Warnings = append(report.Warnings, appStaticIssue{
					Severity: "warning",
					Code:     "notes_missing_update_fields",
					Line:     lineNumberAt(masked, bodyStartOffset+m[0]),
					Message:  "调用了 rows.update() 但脚本中缺少 requestId 或 baseRevision，运行时会返回 bad_request。",
					Hint:     "rows.update 必须传 requestId、rowId 与该行读取到的 baseRevision。",
				})
			}
		}
	}

	// 2. Check <link> tags
	for _, loc := range reLinkTag.FindAllStringSubmatchIndex(masked, -1) {
		attrs := masked[loc[2]:loc[3]]
		href := extractAttr(attrs, reAttrHref)
		if href == "" || strings.HasPrefix(strings.ToLower(href), "data:") || strings.HasPrefix(href, "#") {
			continue
		}
		rel := strings.ToLower(extractAttr(attrs, reAttrRel))
		if isExternalURI(href) || strings.Contains(rel, "stylesheet") || strings.Contains(rel, "preload") || strings.Contains(rel, "modulepreload") {
			report.Errors = append(report.Errors, appStaticIssue{
				Severity: "error",
				Code:     "csp_external_link",
				Line:     lineNumberAt(masked, loc[0]),
				Message:  fmt.Sprintf("检测到外部资源链接 <link href=%q>，会被 CSP (default-src 'none') 拦截。", href),
				Hint:     "样式与字体请改为内联 <style> 或 data URI。",
			})
		}
	}

	// 3. Check external media tags (<img>, <iframe>, <audio>, <video>, <source>)
	for _, loc := range reMediaTag.FindAllStringSubmatchIndex(masked, -1) {
		tag := strings.ToLower(masked[loc[2]:loc[3]])
		attrs := masked[loc[4]:loc[5]]
		src := extractAttr(attrs, reAttrSrc)
		if src == "" {
			continue
		}
		if tag == "iframe" {
			report.Errors = append(report.Errors, appStaticIssue{
				Severity: "error",
				Code:     "csp_nested_iframe",
				Line:     lineNumberAt(masked, loc[0]),
				Message:  fmt.Sprintf("检测到嵌套 <iframe src=%q>，default-src 'none' 会阻止加载子框架。", src),
			})
		} else if isExternalURI(src) {
			report.Errors = append(report.Errors, appStaticIssue{
				Severity: "error",
				Code:     "csp_external_media",
				Line:     lineNumberAt(masked, loc[0]),
				Message:  fmt.Sprintf("检测到外链媒体 <%s src=%q>，CSP 仅允许 data:/blob: 或内联 SVG。", tag, src),
				Hint:     "图标请用内联 SVG，小图请转 data URI。",
			})
		}
	}

	// 4. Check <style> blocks for @import and external url(...)
	styleMatches := reStyleBlock.FindAllStringSubmatchIndex(masked, -1)
	hasStyle := len(styleMatches) > 0
	for _, loc := range styleMatches {
		body := masked[loc[4]:loc[5]]
		bodyStart := loc[4]
		for _, m := range reCSSImport.FindAllStringIndex(body, -1) {
			report.Errors = append(report.Errors, appStaticIssue{
				Severity: "error",
				Code:     "csp_css_import",
				Line:     lineNumberAt(masked, bodyStart+m[0]),
				Message:  "样式中检测到 @import，小应用 CSP 会拦截外部样式表加载。",
				Hint:     "将样式规则直接内联到 <style> 中。",
			})
		}
		for _, m := range reCSSExternalURL.FindAllStringIndex(body, -1) {
			report.Errors = append(report.Errors, appStaticIssue{
				Severity: "error",
				Code:     "csp_external_css_url",
				Line:     lineNumberAt(masked, bodyStart+m[0]),
				Message:  fmt.Sprintf("样式中检测到外链 %s...)，会被 CSP 拦截。", body[m[0]:m[1]]),
				Hint:     "字体与图片请使用 data URI 或系统字体栈。",
			})
		}
	}

	// 5. Theme & window.notes hygiene
	hasDataTheme := reDataThemeAttr.MatchString(masked)
	hasPrefersColor := rePrefersColor.MatchString(masked)
	if hasPrefersColor && !hasDataTheme {
		report.Warnings = append(report.Warnings, appStaticIssue{
			Severity: "warning",
			Code:     "theme_media_only",
			Message:  "检测到 prefers-color-scheme 但未适配 data-theme：sandboxed srcdoc iframe 中媒体查询并不可靠。",
			Hint:     "请同时用 html[data-theme=\"dark\"] 适配宿主注入的主题属性。",
		})
	} else if hasStyle && !hasDataTheme && len(masked) > 200 {
		report.Warnings = append(report.Warnings, appStaticIssue{
			Severity: "warning",
			Code:     "theme_no_data_theme",
			Message:  "样式未适配 html[data-theme=\"dark\"]，暗色模式下可能出现刺眼白底或对比度异常。",
			Hint:     "宿主会在 <html> 上注入 data-theme=\"light|dark\"，建议用 CSS 变量适配两种主题。",
		})
	}

	if reWindowNotesUsage.MatchString(masked) && !hasBindings {
		report.Infos = append(report.Infos, appStaticIssue{
			Severity: "info",
			Code:     "notes_no_bindings_configured",
			Message:  "源码使用了 window.notes，但本次检查未传 --app / --db / --mock，window.notes.databases 将为空数组。",
			Hint:     "可传 --app <应用页ID>、--db <数据库ID>:r 或 --mock mock.json 联调真实/模拟数据。",
		})
	}

	return report
}

// findSafeHTMLTag mirrors src/core/artifact.ts findSafeHtmlTag so CSP/shim injection
// matches production byte-for-byte.
func findSafeHTMLTag(source, tagName string) (start, end int, ok bool) {
	re := regexp.MustCompile(`(?is)<!--.*?(?:-->|$)|<\s*(script|style)(?:\s[^>]*)?>.*?(?:</\s*(?:script|style)\s*>|$)|<\s*` + tagName + `(?:\s[^>]*)?>`)
	locs := re.FindAllStringSubmatchIndex(source, -1)
	for _, loc := range locs {
		seg := source[loc[0]:loc[1]]
		if strings.HasPrefix(seg, "<!--") {
			continue
		}
		if loc[2] != -1 { // script or style group matched
			continue
		}
		return loc[0], loc[1], true
	}
	return 0, 0, false
}

var (
	reHasDataThemeOnTag = regexp.MustCompile(`(?i)data-theme\s*=`)
	reHTMLOpenPrefix    = regexp.MustCompile(`(?i)<\s*html`)
)

func buildAppDocument(source, theme string, includeDebugProbe bool) string {
	meta := `<meta http-equiv="Content-Security-Policy" content="` + strings.ReplaceAll(appCSP, `"`, `&quot;`) + `">`
	scheme := ""
	themeAttr := ""
	if theme == "light" || theme == "dark" {
		scheme = `<meta name="color-scheme" content="` + theme + `">`
		themeAttr = ` data-theme="` + theme + `"`
	}
	shim := `<script>` + singleLineScript(appProductionShim) + `</script>`
	if includeDebugProbe {
		shim += `<script>` + singleLineScript(appDebugProbe) + `</script>`
	}

	themed := source
	if s, e, ok := findSafeHTMLTag(source, "html"); ok && themeAttr != "" && !reHasDataThemeOnTag.MatchString(source[s:e]) {
		tag := source[s:e]
		replaced := reHTMLOpenPrefix.ReplaceAllString(tag, `<html`+themeAttr)
		themed = source[:s] + replaced + source[e:]
	}
	if _, e, ok := findSafeHTMLTag(themed, "head"); ok {
		return themed[:e] + meta + scheme + shim + themed[e:]
	}
	if _, e, ok := findSafeHTMLTag(themed, "html"); ok {
		return themed[:e] + `<head>` + meta + scheme + shim + `</head>` + themed[e:]
	}
	return meta + scheme + shim + themed
}

type appBoundDB struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Read  bool   `json:"read"`
	Write bool   `json:"write"`
}

type mockDBSpec struct {
	ID         string           `json:"id"`
	Title      string           `json:"title"`
	Read       *bool            `json:"read,omitempty"`
	Write      *bool            `json:"write,omitempty"`
	Revision   string           `json:"revision,omitempty"`
	Properties []any            `json:"properties,omitempty"`
	Views      []any            `json:"views,omitempty"`
	Rows       []map[string]any `json:"rows,omitempty"`
}

type appMockStore struct {
	mu  sync.Mutex
	dbs map[string]*mockDBSpec
}

func newAppMockStore(raw any) (*appMockStore, []appBoundDB, error) {
	b, err := json.Marshal(raw)
	if err != nil {
		return nil, nil, err
	}
	var specs []mockDBSpec
	switch raw.(type) {
	case []any:
		if err := json.Unmarshal(b, &specs); err != nil {
			return nil, nil, fmt.Errorf("解析 --mock 数组失败: %v", err)
		}
	case map[string]any:
		var single mockDBSpec
		if err := json.Unmarshal(b, &single); err != nil {
			return nil, nil, fmt.Errorf("解析 --mock 对象失败: %v", err)
		}
		specs = []mockDBSpec{single}
	default:
		return nil, nil, fmt.Errorf("--mock 需要 JSON 对象或数组。")
	}

	store := &appMockStore{dbs: map[string]*mockDBSpec{}}
	bindings := make([]appBoundDB, 0, len(specs))
	for i := range specs {
		s := specs[i]
		if s.ID == "" {
			s.ID = fmt.Sprintf("mock-db-%d", i+1)
		}
		if s.Title == "" {
			s.Title = s.ID
		}
		if s.Revision == "" {
			s.Revision = "mock-rev-1"
		}
		if s.Properties == nil {
			s.Properties = []any{}
		}
		if s.Views == nil {
			s.Views = []any{}
		}
		for ri := range s.Rows {
			if _, ok := s.Rows[ri]["id"]; !ok {
				s.Rows[ri]["id"] = fmt.Sprintf("mock-row-%d", ri+1)
			}
			if _, ok := s.Rows[ri]["revision"]; !ok {
				s.Rows[ri]["revision"] = "mock-row-rev-1"
			}
			if _, ok := s.Rows[ri]["values"]; !ok {
				if props, ok := s.Rows[ri]["properties"]; ok {
					s.Rows[ri]["values"] = props
				} else {
					s.Rows[ri]["values"] = map[string]any{}
				}
			}
		}
		readFlag := true
		if s.Read != nil {
			readFlag = *s.Read
		}
		writeFlag := true
		if s.Write != nil {
			writeFlag = *s.Write
		}
		if writeFlag {
			readFlag = true
		}
		cp := s
		store.dbs[cp.ID] = &cp
		bindings = append(bindings, appBoundDB{
			ID:    cp.ID,
			Title: cp.Title,
			Read:  readFlag,
			Write: writeFlag,
		})
	}
	return store, bindings, nil
}

func (m *appMockStore) call(dbID, op string, args map[string]any) (any, string, string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	db, ok := m.dbs[dbID]
	if !ok {
		return nil, "not_found", "数据源不存在。"
	}
	switch op {
	case "schema":
		return map[string]any{
			"id":         db.ID,
			"title":      db.Title,
			"revision":   db.Revision,
			"properties": db.Properties,
			"views":      db.Views,
		}, "", ""
	case "rows.list", "rows.query":
		queryStr, _ := args["query"].(string)
		qLower := strings.ToLower(strings.TrimSpace(queryStr))
		filtered := make([]map[string]any, 0, len(db.Rows))
		for _, r := range db.Rows {
			if qLower != "" {
				title, _ := r["title"].(string)
				if !strings.Contains(strings.ToLower(title), qLower) {
					continue
				}
			}
			filtered = append(filtered, r)
		}
		offset := 0
		if v, ok := args["offset"].(float64); ok && int(v) > 0 {
			offset = int(v)
		}
		limit := 100
		if v, ok := args["limit"].(float64); ok && int(v) > 0 {
			limit = int(v)
		}
		if offset > len(filtered) {
			offset = len(filtered)
		}
		end := offset + limit
		if end > len(filtered) {
			end = len(filtered)
		}
		selected := filtered[offset:end]
		hasMore := end < len(filtered)
		var nextOffset any
		if hasMore {
			nextOffset = end
		}
		return map[string]any{
			"databaseId": db.ID,
			"revision":   db.Revision,
			"rows":       selected,
			"total":      len(filtered),
			"hasMore":    hasMore,
			"nextOffset": nextOffset,
		}, "", ""
	case "rows.create":
		title, _ := args["title"].(string)
		props, _ := args["properties"].(map[string]any)
		if props == nil {
			props = map[string]any{}
		}
		rowID := fmt.Sprintf("mock-row-%d", len(db.Rows)+1)
		row := map[string]any{
			"id":       rowID,
			"title":    title,
			"revision": "mock-row-rev-1",
			"values":   props,
		}
		db.Rows = append(db.Rows, row)
		return row, "", ""
	case "rows.update":
		rowID, _ := args["rowId"].(string)
		baseRev, _ := args["baseRevision"].(string)
		if rowID == "" {
			return nil, "bad_request", "rows.update 需要 rowId。"
		}
		if baseRev == "" {
			return nil, "bad_request", "rows.update 需要条目的 baseRevision（来自 rows.list 或 rows.query）。"
		}
		for _, row := range db.Rows {
			if id, _ := row["id"].(string); id == rowID {
				if t, ok := args["title"].(string); ok {
					row["title"] = t
				}
				if props, ok := args["properties"].(map[string]any); ok {
					vals, _ := row["values"].(map[string]any)
					if vals == nil {
						vals = map[string]any{}
					}
					for k, v := range props {
						if v == nil {
							delete(vals, k)
						} else {
							vals[k] = v
						}
					}
					row["values"] = vals
				}
				row["revision"] = fmt.Sprintf("mock-row-rev-%d", time.Now().UnixNano())
				return row, "", ""
			}
		}
		return nil, "not_found", "条目不存在。"
	default:
		return nil, "bad_request", fmt.Sprintf("未知操作 %s。", op)
	}
}

type appRuntimeError struct {
	Kind    string `json:"kind"`
	Message string `json:"message"`
	Line    int    `json:"line,omitempty"`
	Col     int    `json:"col,omitempty"`
	Code    string `json:"code,omitempty"`
	Stack   string `json:"stack,omitempty"`
}

type appCSPViolation struct {
	Directive  string `json:"directive"`
	BlockedURI string `json:"blockedURI"`
	Line       int    `json:"line,omitempty"`
	Col        int    `json:"col,omitempty"`
	Sample     string `json:"sample,omitempty"`
}

type appNotesCallRecord struct {
	Op      string `json:"op"`
	DB      string `json:"db,omitempty"`
	OK      bool   `json:"ok"`
	Code    string `json:"code,omitempty"`
	Message string `json:"message,omitempty"`
	Ms      int64  `json:"ms"`
}

type appDOMSnapshot struct {
	Ready           bool   `json:"ready"`
	TextLength      int    `json:"textLength"`
	TextPreview     string `json:"textPreview"`
	ElementCount    int    `json:"elementCount"`
	ScrollWidth     int    `json:"scrollWidth"`
	ClientWidth     int    `json:"clientWidth"`
	ScrollHeight    int    `json:"scrollHeight"`
	ClientHeight    int    `json:"clientHeight"`
	OverflowX       bool   `json:"overflowX"`
	ThemeAttr       string `json:"themeAttr"`
	BackgroundColor string `json:"backgroundColor"`
	Color           string `json:"color"`
}

type appRunReport struct {
	RunID           string               `json:"-"`
	Theme           string               `json:"theme"`
	Viewport        string               `json:"viewport,omitempty"`
	Screenshot      string               `json:"screenshot,omitempty"`
	Errors          []appRuntimeError    `json:"errors"`
	CSPViolations   []appCSPViolation    `json:"cspViolations"`
	ConsoleErrors   []string             `json:"consoleErrors"`
	ConsoleWarnings []string             `json:"consoleWarnings"`
	NotesCalls      []appNotesCallRecord `json:"notesCalls"`
	Snapshot        *appDOMSnapshot      `json:"snapshot,omitempty"`
}

type appSandboxServer struct {
	client     *Client
	sourcePath string
	staticHTML string
	bindings   []appBoundDB
	mock       *appMockStore
	readOnly   bool
	verboseLog bool

	mu         sync.Mutex
	runs       map[string]*appRunReport
	runMeta    map[string]*appRunMeta
	latestRun  string
	server     *http.Server
	listener   net.Listener
	baseURL    string
}

type appRunMeta struct {
	inflightCalls  int
	hasSnapshot    bool
	lastActivityAt time.Time
}

func newAppSandboxServer(client *Client, sourcePath, staticHTML string, bindings []appBoundDB, mock *appMockStore, readOnly, verboseLog bool) *appSandboxServer {
	if bindings == nil {
		bindings = []appBoundDB{}
	}
	return &appSandboxServer{
		client:     client,
		sourcePath: sourcePath,
		staticHTML: staticHTML,
		bindings:   bindings,
		mock:       mock,
		readOnly:   readOnly,
		verboseLog: verboseLog,
		runs:       map[string]*appRunReport{},
		runMeta:    map[string]*appRunMeta{},
	}
}

func (s *appSandboxServer) readSource() (string, error) {
	if s.sourcePath != "" {
		b, err := os.ReadFile(s.sourcePath)
		if err != nil {
			return "", err
		}
		return string(b), nil
	}
	return s.staticHTML, nil
}

func (s *appSandboxServer) getOrCreateRun(runID, theme string) *appRunReport {
	if runID == "" {
		runID = "default"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.runs[runID]
	if !ok {
		r = &appRunReport{
			RunID:           runID,
			Theme:           theme,
			Errors:          []appRuntimeError{},
			CSPViolations:   []appCSPViolation{},
			ConsoleErrors:   []string{},
			ConsoleWarnings: []string{},
			NotesCalls:      []appNotesCallRecord{},
		}
		s.runs[runID] = r
	} else if theme != "" && r.Theme == "" {
		r.Theme = theme
	}
	s.latestRun = runID
	return r
}

func (s *appSandboxServer) snapshotRun(runID string) *appRunReport {
	s.mu.Lock()
	defer s.mu.Unlock()
	if runID == "" {
		runID = s.latestRun
	}
	r, ok := s.runs[runID]
	if !ok {
		return nil
	}
	cp := *r
	cp.Errors = make([]appRuntimeError, len(r.Errors))
	copy(cp.Errors, r.Errors)
	cp.CSPViolations = make([]appCSPViolation, len(r.CSPViolations))
	copy(cp.CSPViolations, r.CSPViolations)
	cp.ConsoleErrors = make([]string, len(r.ConsoleErrors))
	copy(cp.ConsoleErrors, r.ConsoleErrors)
	cp.ConsoleWarnings = make([]string, len(r.ConsoleWarnings))
	copy(cp.ConsoleWarnings, r.ConsoleWarnings)
	cp.NotesCalls = make([]appNotesCallRecord, len(r.NotesCalls))
	copy(cp.NotesCalls, r.NotesCalls)
	if r.Snapshot != nil {
		snap := *r.Snapshot
		cp.Snapshot = &snap
	}
	return &cp
}

func (s *appSandboxServer) start(port int) error {
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return err
	}
	s.listener = ln
	s.baseURL = "http://" + ln.Addr().String()
	mux := http.NewServeMux()
	mux.HandleFunc("/", s.handleHostPage)
	mux.HandleFunc("/__api/init", s.handleInit)
	mux.HandleFunc("/__api/call", s.handleBridgeCall)
	mux.HandleFunc("/__debug/event", s.handleDebugEvent)
	mux.HandleFunc("/__debug/report", s.handleDebugReport)
	mux.HandleFunc("/__debug/settle", s.handleDebugSettle)
	s.server = &http.Server{Handler: mux}
	go func() {
		_ = s.server.Serve(ln)
	}()
	return nil
}

func (s *appSandboxServer) close() {
	if s.server != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = s.server.Shutdown(ctx)
	}
}

func (s *appSandboxServer) handleInit(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"databases": s.bindings,
		"preview":   s.readOnly,
		"public":    false,
	})
}

func (s *appSandboxServer) handleBridgeCall(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var reqBody struct {
		RunID     string         `json:"runId"`
		Op        string         `json:"op"`
		Args      map[string]any `json:"args"`
		RequestID string         `json:"requestId"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4*1024*1024)).Decode(&reqBody); err != nil {
		writeBridgeReply(w, false, nil, "bad_request", "无效的 JSON 请求。")
		return
	}
	if reqBody.Args == nil {
		reqBody.Args = map[string]any{}
	}
	ridKey := reqBody.RunID
	if ridKey == "" {
		ridKey = "default"
	}
	s.mu.Lock()
	meta := s.ensureMetaLocked(ridKey)
	meta.inflightCalls++
	meta.lastActivityAt = time.Now()
	s.mu.Unlock()

	start := time.Now()
	data, code, msg, dbID := s.dispatchBridge(reqBody.Op, reqBody.Args, reqBody.RequestID)
	elapsed := time.Since(start).Milliseconds()

	rec := appNotesCallRecord{
		Op:      reqBody.Op,
		DB:      dbID,
		OK:      code == "",
		Code:    code,
		Message: msg,
		Ms:      elapsed,
	}
	s.mu.Lock()
	if m := s.ensureMetaLocked(ridKey); m.inflightCalls > 0 {
		m.inflightCalls--
		m.lastActivityAt = time.Now()
	}
	run := s.runs[ridKey]
	if run == nil {
		run = &appRunReport{
			RunID:           ridKey,
			Errors:          []appRuntimeError{},
			CSPViolations:   []appCSPViolation{},
			ConsoleErrors:   []string{},
			ConsoleWarnings: []string{},
			NotesCalls:      []appNotesCallRecord{},
		}
		s.runs[ridKey] = run
		s.latestRun = ridKey
	}
	run.NotesCalls = append(run.NotesCalls, rec)
	s.mu.Unlock()

	if s.verboseLog {
		statusStr := "OK"
		if !rec.OK {
			statusStr = fmt.Sprintf("ERR(%s): %s", rec.Code, rec.Message)
		}
		fmt.Fprintf(os.Stderr, "[notes] %s db=%s %dms -> %s\n", rec.Op, rec.DB, rec.Ms, statusStr)
	}
	writeBridgeReply(w, code == "", data, code, msg)
}

func writeBridgeReply(w http.ResponseWriter, ok bool, data any, code, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if ok {
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "data": data})
	} else {
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "code": code, "message": message})
	}
}

func (s *appSandboxServer) dispatchBridge(op string, args map[string]any, reqID string) (any, string, string, string) {
	wantsWrite := op == "rows.create" || op == "rows.update"
	if wantsWrite && s.readOnly {
		return nil, "preview", "预览只读，不能写入数据源。", ""
	}
	wantsRead := op == "schema" || op == "rows.list" || op == "rows.query" || wantsWrite
	dbID, _ := args["db"].(string)
	if dbID == "" && len(s.bindings) == 1 {
		dbID = s.bindings[0].ID
	}
	if dbID == "" {
		return nil, "bad_request", "调用未指明数据源，且应用未绑定或绑定了多个数据源。", ""
	}
	var binding *appBoundDB
	for i := range s.bindings {
		if s.bindings[i].ID == dbID {
			binding = &s.bindings[i]
			break
		}
	}
	if binding == nil {
		return nil, "forbidden", "数据源未绑定到该应用。", dbID
	}
	if wantsRead && !binding.Read && !binding.Write {
		return nil, "forbidden", "该数据源未授予读取权限。", dbID
	}
	if wantsWrite && !binding.Write {
		return nil, "forbidden", "该数据源未授予写入权限。", dbID
	}
	if s.mock != nil {
		data, code, msg := s.mock.call(dbID, op, args)
		return data, code, msg, dbID
	}
	if s.client == nil || s.client.Token == "" {
		return nil, "unauthorized", "未配置 HEINOTE_TOKEN，无法访问远端数据源。", dbID
	}

	rid := url.PathEscape(dbID)
	requestID := reqID
	if requestID == "" {
		if v, ok := args["requestId"].(string); ok && v != "" {
			requestID = v
		} else {
			requestID = randomHex(12)
		}
	}

	switch op {
	case "schema":
		st, payload := s.client.request("GET", "/api/v1/databases/"+rid, nil)
		if st >= 400 {
			return nil, fmt.Sprintf("%d", st), extractAPIError(payload), dbID
		}
		dto, _ := payload.(map[string]any)
		pageObj, _ := dto["page"].(map[string]any)
		dbCfg, _ := pageObj["database"].(map[string]any)
		props := dbCfg["properties"]
		if props == nil {
			props = []any{}
		}
		views := dbCfg["views"]
		if views == nil {
			views = []any{}
		}
		return map[string]any{
			"id":         dto["id"],
			"title":      dto["title"],
			"revision":   dto["revision"],
			"properties": props,
			"views":      views,
		}, "", "", dbID

	case "rows.list", "rows.query":
		body := map[string]any{
			"query":  "",
			"offset": 0,
			"limit":  100,
		}
		if v, ok := args["viewId"].(string); ok && v != "" {
			body["viewId"] = v
		}
		if v, ok := args["filter"]; ok && v != nil {
			body["filter"] = v
		}
		if v, ok := args["filters"]; ok && v != nil {
			body["filters"] = v
		}
		if v, ok := args["sorts"].([]any); ok {
			body["sorts"] = v
		}
		if v, ok := args["query"].(string); ok {
			body["query"] = v
		}
		if v, ok := args["offset"].(float64); ok {
			body["offset"] = int(v)
		}
		if v, ok := args["limit"].(float64); ok {
			body["limit"] = int(v)
		}
		st, payload := s.client.request("POST", "/api/v1/databases/"+rid+"/query", body)
		if st >= 400 {
			return nil, fmt.Sprintf("%d", st), extractAPIError(payload), dbID
		}
		return payload, "", "", dbID

	case "rows.create":
		stDB, dbPayload := s.client.request("GET", "/api/v1/pages/"+rid, nil)
		if stDB >= 400 {
			return nil, fmt.Sprintf("%d", stDB), extractAPIError(dbPayload), dbID
		}
		dbDTO, _ := dbPayload.(map[string]any)
		body := map[string]any{
			"requestId":    requestID,
			"baseRevision": dbDTO["revision"],
		}
		if v, ok := args["title"].(string); ok {
			body["title"] = v
		}
		if v, ok := args["text"].(string); ok {
			body["text"] = v
		}
		if v, ok := args["properties"]; ok && v != nil {
			body["properties"] = v
		}
		if v, ok := args["propertyFiles"]; ok && v != nil {
			body["propertyFiles"] = v
		}
		st, payload := s.client.request("POST", "/api/v1/databases/"+rid+"/rows", body)
		if st >= 400 {
			return nil, fmt.Sprintf("%d", st), extractAPIError(payload), dbID
		}
		return payload, "", "", dbID

	case "rows.update":
		rowID, _ := args["rowId"].(string)
		if rowID == "" {
			return nil, "bad_request", "rows.update 需要 rowId。", dbID
		}
		baseRevision, _ := args["baseRevision"].(string)
		if baseRevision == "" {
			return nil, "bad_request", "rows.update 需要条目的 baseRevision（来自 rows.list 或 rows.query）。", dbID
		}
		stDB, dbPayload := s.client.request("GET", "/api/v1/pages/"+rid, nil)
		if stDB >= 400 {
			return nil, fmt.Sprintf("%d", stDB), extractAPIError(dbPayload), dbID
		}
		dbDTO, _ := dbPayload.(map[string]any)
		body := map[string]any{
			"requestId":        requestID,
			"baseRevision":     baseRevision,
			"databaseRevision": dbDTO["revision"],
		}
		if v, ok := args["title"].(string); ok {
			body["title"] = v
		}
		if v, ok := args["properties"]; ok && v != nil {
			body["properties"] = v
		}
		if v, ok := args["propertyFiles"]; ok && v != nil {
			body["propertyFiles"] = v
		}
		st, payload := s.client.request("PATCH", "/api/v1/databases/"+rid+"/rows/"+url.PathEscape(rowID), body)
		if st >= 400 {
			return nil, fmt.Sprintf("%d", st), extractAPIError(payload), dbID
		}
		return payload, "", "", dbID

	default:
		return nil, "bad_request", fmt.Sprintf("未知操作 %s。", op), dbID
	}
}

func extractAPIError(payload any) string {
	if m, ok := payload.(map[string]any); ok {
		if msg, ok := m["error"].(string); ok && msg != "" {
			return msg
		}
		if msg, ok := m["message"].(string); ok && msg != "" {
			return msg
		}
	}
	return "远端接口调用失败。"
}

func (s *appSandboxServer) handleDebugEvent(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var ev struct {
		RunID   string         `json:"runId"`
		Theme   string         `json:"theme"`
		Kind    string         `json:"kind"`
		Payload map[string]any `json:"payload"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 2*1024*1024)).Decode(&ev); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	run := s.getOrCreateRun(ev.RunID, ev.Theme)
	s.mu.Lock()
	meta := s.ensureMetaLocked(run.RunID)
	meta.lastActivityAt = time.Now()
	switch ev.Kind {
	case "error", "unhandledrejection":
		errItem := appRuntimeError{
			Kind:    ev.Kind,
			Message: strFromMap(ev.Payload, "message"),
			Line:    intFromMap(ev.Payload, "line"),
			Col:     intFromMap(ev.Payload, "col"),
			Code:    strFromMap(ev.Payload, "code"),
			Stack:   strFromMap(ev.Payload, "stack"),
		}
		run.Errors = append(run.Errors, errItem)
		if s.verboseLog {
			fmt.Fprintf(os.Stderr, "[%s] %s (line %d:%d)\n", ev.Kind, errItem.Message, errItem.Line, errItem.Col)
		}
	case "csp":
		cspItem := appCSPViolation{
			Directive:  strFromMap(ev.Payload, "directive"),
			BlockedURI: strFromMap(ev.Payload, "blockedURI"),
			Line:       intFromMap(ev.Payload, "line"),
			Col:        intFromMap(ev.Payload, "col"),
			Sample:     strFromMap(ev.Payload, "sample"),
		}
		run.CSPViolations = append(run.CSPViolations, cspItem)
		if s.verboseLog {
			fmt.Fprintf(os.Stderr, "[csp] directive=%s blocked=%s (line %d)\n", cspItem.Directive, cspItem.BlockedURI, cspItem.Line)
		}
	case "console_error":
		msg := strFromMap(ev.Payload, "message")
		run.ConsoleErrors = append(run.ConsoleErrors, msg)
		if s.verboseLog {
			fmt.Fprintf(os.Stderr, "[console.error] %s\n", msg)
		}
	case "console_warn":
		msg := strFromMap(ev.Payload, "message")
		run.ConsoleWarnings = append(run.ConsoleWarnings, msg)
		if s.verboseLog {
			fmt.Fprintf(os.Stderr, "[console.warn] %s\n", msg)
		}
	case "snapshot":
		meta.hasSnapshot = true
		run.Snapshot = &appDOMSnapshot{
			Ready:           boolFromMap(ev.Payload, "ready"),
			TextLength:      intFromMap(ev.Payload, "textLength"),
			TextPreview:     strFromMap(ev.Payload, "textPreview"),
			ElementCount:    intFromMap(ev.Payload, "elementCount"),
			ScrollWidth:     intFromMap(ev.Payload, "scrollWidth"),
			ClientWidth:     intFromMap(ev.Payload, "clientWidth"),
			ScrollHeight:    intFromMap(ev.Payload, "scrollHeight"),
			ClientHeight:    intFromMap(ev.Payload, "clientHeight"),
			OverflowX:       boolFromMap(ev.Payload, "overflowX"),
			ThemeAttr:       strFromMap(ev.Payload, "themeAttr"),
			BackgroundColor: strFromMap(ev.Payload, "backgroundColor"),
			Color:           strFromMap(ev.Payload, "color"),
		}
	}
	s.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}

func (s *appSandboxServer) ensureMetaLocked(runID string) *appRunMeta {
	m, ok := s.runMeta[runID]
	if !ok {
		m = &appRunMeta{lastActivityAt: time.Now()}
		s.runMeta[runID] = m
	}
	return m
}

// 1x1 transparent PNG returned when the sandbox run has settled so headless Chrome
// waits for async window.notes calls and DOM snapshots before taking the screenshot.
var transparentPixelPNG = []byte{
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
	0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
	0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
	0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
	0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
}

func (s *appSandboxServer) handleDebugSettle(w http.ResponseWriter, r *http.Request) {
	runID := r.URL.Query().Get("run")
	if runID == "" {
		runID = "default"
	}
	waitMs := 2500
	if raw := r.URL.Query().Get("wait"); raw != "" {
		if v, err := strconv.Atoi(raw); err == nil && v >= 300 && v <= 30000 {
			waitMs = v
		}
	}
	deadline := time.Now().Add(time.Duration(waitMs) * time.Millisecond)
	start := time.Now()
	ticker := time.NewTicker(40 * time.Millisecond)
	defer ticker.Stop()
	for {
		s.mu.Lock()
		meta := s.ensureMetaLocked(runID)
		settled := meta.inflightCalls == 0 &&
			meta.hasSnapshot &&
			time.Since(meta.lastActivityAt) >= 220*time.Millisecond &&
			time.Since(start) >= 350*time.Millisecond
		s.mu.Unlock()
		if settled || time.Now().After(deadline) {
			break
		}
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
		}
	}
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(transparentPixelPNG)
}

func (s *appSandboxServer) handleDebugReport(w http.ResponseWriter, r *http.Request) {
	runID := r.URL.Query().Get("run")
	rep := s.snapshotRun(runID)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if rep == nil {
		_ = json.NewEncoder(w).Encode(map[string]any{"status": "no_run_yet"})
		return
	}
	_ = json.NewEncoder(w).Encode(rep)
}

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

	html := fmt.Sprintf(`<!doctype html>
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
</html>`, theme, pageBg, renderHostBar(bare, theme, len(s.bindings), s.readOnly), settleTag, string(runIDJSON), string(themeJSON), bareFlag, string(docJSON), string(initJSON))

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

func strFromMap(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	v, _ := m[key].(string)
	return v
}

func intFromMap(m map[string]any, key string) int {
	if m == nil {
		return 0
	}
	switch v := m[key].(type) {
	case float64:
		return int(v)
	case int:
		return v
	}
	return 0
}

func boolFromMap(m map[string]any, key string) bool {
	if m == nil {
		return false
	}
	v, _ := m[key].(bool)
	return v
}

func detectHeadlessBrowser(explicit string) string {
	if explicit != "" {
		if isFile(expandHome(explicit)) {
			return expandHome(explicit)
		}
		if p, err := exec.LookPath(explicit); err == nil {
			return p
		}
		return ""
	}
	if envBin := strings.TrimSpace(os.Getenv("HEINOTE_BROWSER")); envBin != "" {
		if isFile(expandHome(envBin)) {
			return expandHome(envBin)
		}
		if p, err := exec.LookPath(envBin); err == nil {
			return p
		}
	}

	var candidates []string
	switch runtime.GOOS {
	case "darwin":
		candidates = []string{
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"/Applications/Chromium.app/Contents/MacOS/Chromium",
			"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
			"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
		}
	case "windows":
		localApp := os.Getenv("LOCALAPPDATA")
		progFiles := os.Getenv("PROGRAMFILES")
		progFilesX86 := os.Getenv("PROGRAMFILES(X86)")
		for _, base := range []string{progFiles, progFilesX86, localApp} {
			if base == "" {
				continue
			}
			candidates = append(candidates,
				filepath.Join(base, "Google", "Chrome", "Application", "chrome.exe"),
				filepath.Join(base, "Microsoft", "Edge", "Application", "msedge.exe"),
				filepath.Join(base, "Chromium", "Application", "chrome.exe"),
			)
		}
	default:
		candidates = []string{
			"google-chrome",
			"google-chrome-stable",
			"chromium",
			"chromium-browser",
			"microsoft-edge",
		}
	}
	for _, cand := range candidates {
		if filepath.IsAbs(cand) {
			if isFile(cand) {
				return cand
			}
		} else if p, err := exec.LookPath(cand); err == nil {
			return p
		}
	}
	return ""
}

func parseViewport(raw string) (int, int, error) {
	parts := strings.Split(strings.ToLower(strings.TrimSpace(raw)), "x")
	if len(parts) != 2 {
		return 0, 0, fmt.Errorf("视口格式应为 WxH（例如 1280x800），收到 %q。", raw)
	}
	w, err1 := strconv.Atoi(parts[0])
	h, err2 := strconv.Atoi(parts[1])
	if err1 != nil || err2 != nil || w < 200 || h < 200 || w > 4096 || h > 4096 {
		return 0, 0, fmt.Errorf("无效视口尺寸 %q（宽高需在 200-4096 之间）。", raw)
	}
	return w, h, nil
}

func runHeadlessCapture(browserPath, targetURL, screenshotPath string, width, height, waitMs int) error {
	profileDir, err := os.MkdirTemp("", "heinote-chrome-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(profileDir)

	args := []string{
		"--headless=new",
		"--disable-gpu",
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-background-networking",
		"--disable-sync",
		"--disable-extensions",
		"--hide-scrollbars",
		"--user-data-dir=" + profileDir,
		fmt.Sprintf("--window-size=%d,%d", width, height),
	}
	if runtime.GOOS == "linux" {
		args = append(args, "--no-sandbox", "--disable-dev-shm-usage")
	}
	if screenshotPath != "" {
		args = append(args, "--screenshot="+screenshotPath)
	} else {
		args = append(args, "--dump-dom")
	}
	args = append(args, targetURL)

	timeout := time.Duration(waitMs)*time.Millisecond + 30*time.Second
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, browserPath, args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	cmd.Stdout = io.Discard
	if err := cmd.Run(); err != nil {
		detail := strings.TrimSpace(stderr.String())
		if len(detail) > 300 {
			detail = detail[:300]
		}
		if ctx.Err() == context.DeadlineExceeded {
			if detail != "" {
				return fmt.Errorf("无头浏览器运行超时（%s）: %s", timeout, detail)
			}
			return fmt.Errorf("无头浏览器运行超时（%s）", timeout)
		}
		return fmt.Errorf("无头浏览器执行失败: %v (%s)", err, detail)
	}
	return nil
}

func resolveAppSourceAndBindings(c *Client, pos []string, appID string, dbSpecs []string, mockArg string) (sourcePath, sourceHTML string, bindings []appBoundDB, mockStore *appMockStore, err error) {
	if mockArg != "" && (appID != "" || len(dbSpecs) > 0) {
		return "", "", nil, nil, fmt.Errorf("--mock 不能与 --app 或 --db 同时指定。")
	}
	if len(pos) > 1 {
		return "", "", nil, nil, fmt.Errorf("最多只能提供一个 HTML 文件路径。")
	}
	if len(pos) == 1 {
		arg := pos[0]
		if arg == "-" {
			sourceHTML = readValue("-")
		} else {
			fp := expandHome(arg)
			if !isFile(fp) {
				return "", "", nil, nil, fmt.Errorf("文件不存在: %s", arg)
			}
			b, readErr := os.ReadFile(fp)
			if readErr != nil {
				return "", "", nil, nil, fmt.Errorf("读取文件失败: %v", readErr)
			}
			sourcePath = fp
			sourceHTML = string(b)
		}
	}

	if mockArg != "" {
		parsed := readJSON(mockArg)
		ms, bs, mErr := newAppMockStore(parsed)
		if mErr != nil {
			return "", "", nil, nil, mErr
		}
		mockStore = ms
		bindings = bs
	} else if appID != "" || len(dbSpecs) > 0 {
		if c.Token == "" {
			return "", "", nil, nil, fmt.Errorf("使用 --app 或 --db 需要先配置 HEINOTE_TOKEN。")
		}
		if appID != "" {
			page := pageState(c, appID)
			inner, _ := page["page"].(map[string]any)
			if kind, _ := inner["kind"].(string); kind != "app" {
				return "", "", nil, nil, fmt.Errorf("目标页面 %s 不是应用页面。", appID)
			}
			appMap, _ := inner["app"].(map[string]any)
			if sourceHTML == "" && sourcePath == "" {
				if draft, ok := appMap["draft"].(string); ok && strings.TrimSpace(draft) != "" {
					sourceHTML = draft
				} else if enabled, ok := appMap["enabled"].(string); ok && strings.TrimSpace(enabled) != "" {
					sourceHTML = enabled
				} else {
					return "", "", nil, nil, fmt.Errorf("应用页面 %s 没有源码，且未提供本地 HTML 文件。", appID)
				}
			}
			if len(dbSpecs) == 0 {
				if rawDBs, ok := appMap["databases"].([]any); ok {
					for _, item := range rawDBs {
						m, _ := item.(map[string]any)
						id, _ := m["id"].(string)
						if id == "" {
							continue
						}
						rFlag, _ := m["read"].(bool)
						wFlag, _ := m["write"].(bool)
						if wFlag {
							rFlag = true
						}
						title := resolveDBTitle(c, id)
						bindings = append(bindings, appBoundDB{ID: id, Title: title, Read: rFlag, Write: wFlag})
					}
				}
			}
		}
		if len(dbSpecs) > 0 {
			parsed := parseDBBindings("", dbSpecs)
			list, _ := parsed.([]any)
			for _, item := range list {
				m, _ := item.(map[string]any)
				id, _ := m["id"].(string)
				rFlag, _ := m["read"].(bool)
				wFlag, _ := m["write"].(bool)
				if wFlag {
					rFlag = true
				}
				bindings = append(bindings, appBoundDB{
					ID:    id,
					Title: resolveDBTitle(c, id),
					Read:  rFlag,
					Write: wFlag,
				})
			}
		}
	}

	if sourceHTML == "" && sourcePath == "" {
		return "", "", nil, nil, fmt.Errorf("请提供 HTML 文件路径（或 - 读 stdin），或使用 --app <id>。")
	}
	return sourcePath, sourceHTML, bindings, mockStore, nil
}

func resolveDBTitle(c *Client, dbID string) string {
	st, payload := c.request("GET", "/api/v1/pages/"+url.PathEscape(dbID), nil)
	if st == 200 {
		if m, ok := payload.(map[string]any); ok {
			if t, ok := m["title"].(string); ok && t != "" {
				return t
			}
		}
	}
	return dbID
}

func cmdAppCheck(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "app"},
		{name: "db", multi: true},
		{name: "mock"},
		{name: "themes"},
		{name: "viewport"},
		{name: "mobile", isBool: true},
		{name: "wait-ms"},
		{name: "screenshots"},
		{name: "no-screenshots", isBool: true},
		{name: "static-only", isBool: true},
		{name: "allow-write", isBool: true},
		{name: "browser"},
	})
	if err != nil {
		die(err.Error(), 2)
	}

	sourcePath, sourceHTML, bindings, mockStore, err := resolveAppSourceAndBindings(
		c, a.pos, a.str("app"), a.list("db"), a.str("mock"),
	)
	if err != nil {
		die(err.Error(), 2)
	}

	if bindings == nil {
		bindings = []appBoundDB{}
	}
	staticRep := analyzeAppHTML(sourceHTML, len(bindings) > 0)
	okAll := len(staticRep.Errors) == 0

	result := map[string]any{
		"ok":       okAll,
		"bytes":    staticRep.Bytes,
		"bindings": bindings,
		"static":   staticRep,
	}

	if a.flag("static-only") {
		result["runtime"] = map[string]any{"skipped": true, "reason": "static-only"}
		emitAppCheckAndExit(result, okAll)
		return
	}

	browserBin := detectHeadlessBrowser(a.str("browser"))
	if browserBin == "" {
		result["runtime"] = map[string]any{
			"skipped": true,
			"reason":  "未检测到本机 Chrome/Chromium/Edge，已跳过无头渲染检查（可用 --browser 指定路径，或用 heinote app-dev 手动打开）。",
		}
		emitAppCheckAndExit(result, okAll)
		return
	}

	themes := []string{"light", "dark"}
	if rawThemes := strings.TrimSpace(a.str("themes")); rawThemes != "" {
		themes = []string{}
		for _, t := range strings.Split(rawThemes, ",") {
			t = strings.ToLower(strings.TrimSpace(t))
			if t != "light" && t != "dark" {
				die(fmt.Sprintf("无效主题 %q（支持 light,dark）。", t), 2)
			}
			themes = append(themes, t)
		}
	}

	vpW, vpH := 1280, 800
	if rawVP := strings.TrimSpace(a.str("viewport")); rawVP != "" {
		var vpErr error
		vpW, vpH, vpErr = parseViewport(rawVP)
		if vpErr != nil {
			die(vpErr.Error(), 2)
		}
	}
	type vpSpec struct {
		label string
		w, h  int
	}
	viewports := []vpSpec{{label: fmt.Sprintf("%dx%d", vpW, vpH), w: vpW, h: vpH}}
	if a.flag("mobile") {
		viewports = append(viewports, vpSpec{label: "390x844", w: 390, h: 844})
	}

	waitMs := 2500
	if rawWait := strings.TrimSpace(a.str("wait-ms")); rawWait != "" {
		v, convErr := strconv.Atoi(rawWait)
		if convErr != nil || v < 300 || v > 30000 {
			die("--wait-ms 须为 300-30000 之间的整数。", 2)
		}
		waitMs = v
	}

	shotDir := ""
	if !a.flag("no-screenshots") {
		if rawDir := strings.TrimSpace(a.str("screenshots")); rawDir != "" {
			shotDir = expandHome(rawDir)
			if err := os.MkdirAll(shotDir, 0o755); err != nil {
				die(fmt.Sprintf("创建截图目录失败: %v", err), 1)
			}
		} else {
			tmpDir, err := os.MkdirTemp("", "heinote-app-check-")
			if err != nil {
				die(fmt.Sprintf("创建临时截图目录失败: %v", err), 1)
			}
			shotDir = tmpDir
		}
	}

	readOnly := !a.flag("allow-write")
	srv := newAppSandboxServer(c, sourcePath, sourceHTML, bindings, mockStore, readOnly, false)
	if err := srv.start(0); err != nil {
		die(fmt.Sprintf("启动本地沙箱宿主失败: %v", err), 1)
	}
	defer srv.close()

	runs := make([]appRunReport, 0, len(themes)*len(viewports))
	runtimeIssues := 0
	for _, vp := range viewports {
		for _, th := range themes {
			runID := fmt.Sprintf("%s-%s-%s", th, vp.label, randomHex(3))
			shotPath := ""
			if shotDir != "" {
				name := fmt.Sprintf("%s.png", th)
				if len(viewports) > 1 {
					name = fmt.Sprintf("%s-%s.png", th, vp.label)
				}
				shotPath = filepath.Join(shotDir, name)
			}
			targetURL := fmt.Sprintf("%s/?bare=1&theme=%s&run=%s&wait=%d", srv.baseURL, th, runID, waitMs)
			capErr := runHeadlessCapture(browserBin, targetURL, shotPath, vp.w, vp.h, waitMs)
			// Brief grace window for any trailing keepalive debug event
			time.Sleep(80 * time.Millisecond)

			rep := srv.snapshotRun(runID)
			if rep == nil {
				rep = &appRunReport{
					RunID:           runID,
					Theme:           th,
					Errors:          []appRuntimeError{},
					CSPViolations:   []appCSPViolation{},
					ConsoleErrors:   []string{},
					ConsoleWarnings: []string{},
					NotesCalls:      []appNotesCallRecord{},
				}
			}
			rep.Theme = th
			rep.Viewport = vp.label
			if shotPath != "" && isFile(shotPath) {
				rep.Screenshot = shotPath
			}
			if capErr != nil {
				rep.Errors = append(rep.Errors, appRuntimeError{
					Kind:    "browser_error",
					Message: capErr.Error(),
				})
			}
			if len(rep.Errors) > 0 || len(rep.CSPViolations) > 0 || len(rep.ConsoleErrors) > 0 {
				runtimeIssues++
			}
			if rep.Snapshot != nil && rep.Snapshot.ElementCount == 0 && rep.Snapshot.TextLength == 0 {
				rep.Errors = append(rep.Errors, appRuntimeError{
					Kind:    "blank_render",
					Message: "页面渲染后无可见元素与文本（疑似白屏）。",
				})
				runtimeIssues++
			}
			runs = append(runs, *rep)
		}
	}

	okAll = okAll && runtimeIssues == 0
	result["ok"] = okAll
	runtimeSection := map[string]any{
		"browser":  browserBin,
		"readOnly": readOnly,
		"runs":     runs,
	}
	if shotDir != "" {
		runtimeSection["screenshotsDir"] = shotDir
	}
	result["runtime"] = runtimeSection
	emitAppCheckAndExit(result, okAll)
}

func emitAppCheckAndExit(payload map[string]any, ok bool) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	_ = enc.Encode(payload)
	fmt.Print(buf.String())
	if !ok {
		os.Exit(1)
	}
}

func cmdAppDev(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "app"},
		{name: "db", multi: true},
		{name: "mock"},
		{name: "port"},
		{name: "theme"},
		{name: "allow-write", isBool: true},
		{name: "open", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	sourcePath, sourceHTML, bindings, mockStore, err := resolveAppSourceAndBindings(
		c, a.pos, a.str("app"), a.list("db"), a.str("mock"),
	)
	if err != nil {
		die(err.Error(), 2)
	}

	port := 0
	if rawPort := strings.TrimSpace(a.str("port")); rawPort != "" {
		v, convErr := strconv.Atoi(rawPort)
		if convErr != nil || v < 0 || v > 65535 {
			die("--port 须为 0-65535 的整数。", 2)
		}
		port = v
	}
	theme := strings.ToLower(strings.TrimSpace(a.str("theme")))
	if theme == "" {
		theme = "light"
	}
	if theme != "light" && theme != "dark" {
		die("--theme 仅支持 light 或 dark。", 2)
	}

	readOnly := !a.flag("allow-write")
	srv := newAppSandboxServer(c, sourcePath, sourceHTML, bindings, mockStore, readOnly, true)
	if err := srv.start(port); err != nil {
		die(fmt.Sprintf("启动本地沙箱调试服务失败: %v", err), 1)
	}
	defer srv.close()

	lightURL := srv.baseURL + "/?theme=light"
	darkURL := srv.baseURL + "/?theme=dark"
	startURL := srv.baseURL + "/?theme=" + theme

	if bindings == nil {
		bindings = []appBoundDB{}
	}
	staticRep := analyzeAppHTML(sourceHTML, len(bindings) > 0)
	info := map[string]any{
		"url":            startURL,
		"lightUrl":       lightURL,
		"darkUrl":        darkURL,
		"debugReportUrl": srv.baseURL + "/__debug/report",
		"readOnly":       readOnly,
		"bindings":       bindings,
		"liveReloadFile": sourcePath != "",
		"staticErrors":   len(staticRep.Errors),
		"staticWarnings": len(staticRep.Warnings),
	}
	b, _ := json.MarshalIndent(info, "", "  ")
	fmt.Println(string(b))
	if len(staticRep.Errors) > 0 {
		fmt.Fprintf(os.Stderr, "提示: 静态检查发现 %d 项错误，建议另开终端运行 heinote app-check 查看详情。\n", len(staticRep.Errors))
	}
	fmt.Fprintf(os.Stderr, "本地沙箱运行中（按 Ctrl+C 停止），修改本地 HTML 后刷新浏览器即可生效。\n")

	if a.flag("open") {
		_ = openBrowser(startURL)
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	<-sigCh
}
