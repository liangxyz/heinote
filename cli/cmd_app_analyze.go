package main

import (
	"bytes"
	"context"
	"fmt"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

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
	analyzeAppScripts(masked, &report)
	analyzeAppExternalTags(masked, &report)
	hasStyle := analyzeAppStyles(masked, &report)
	analyzeAppHygiene(masked, hasStyle, hasBindings, &report)
	return report
}

func analyzeAppScripts(masked string, report *appStaticReport) {
	nodeBin, _ := exec.LookPath("node")
	for _, loc := range reScriptBlock.FindAllStringSubmatchIndex(masked, -1) {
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
		analyzeAppScriptBody(masked, body, bodyStartOffset, report)
	}
}

func analyzeAppScriptBody(masked, body string, bodyStartOffset int, report *appStaticReport) {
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

func analyzeAppExternalTags(masked string, report *appStaticReport) {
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
}

func analyzeAppStyles(masked string, report *appStaticReport) bool {
	styleMatches := reStyleBlock.FindAllStringSubmatchIndex(masked, -1)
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
	return len(styleMatches) > 0
}

func analyzeAppHygiene(masked string, hasStyle, hasBindings bool, report *appStaticReport) {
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
}
