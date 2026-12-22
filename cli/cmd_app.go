package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type appViewportSpec struct {
	label string
	w, h  int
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
		sourceHTML, bindings, err = resolveRemoteAppBindings(c, appID, dbSpecs, sourcePath, sourceHTML)
		if err != nil {
			return "", "", nil, nil, err
		}
	}

	if sourceHTML == "" && sourcePath == "" {
		return "", "", nil, nil, fmt.Errorf("请提供 HTML 文件路径（或 - 读 stdin），或使用 --app <id>。")
	}
	return sourcePath, sourceHTML, bindings, mockStore, nil
}

func resolveRemoteAppBindings(c *Client, appID string, dbSpecs []string, sourcePath, sourceHTML string) (string, []appBoundDB, error) {
	if c.Token == "" {
		return "", nil, fmt.Errorf("使用 --app 或 --db 需要先配置 HEINOTE_TOKEN。")
	}
	var bindings []appBoundDB
	if appID != "" {
		page := pageState(c, appID)
		inner, _ := page["page"].(map[string]any)
		if kind, _ := inner["kind"].(string); kind != "app" {
			return "", nil, fmt.Errorf("目标页面 %s 不是应用页面。", appID)
		}
		appMap, _ := inner["app"].(map[string]any)
		if sourceHTML == "" && sourcePath == "" {
			if draft, ok := appMap["draft"].(string); ok && strings.TrimSpace(draft) != "" {
				sourceHTML = draft
			} else if enabled, ok := appMap["enabled"].(string); ok && strings.TrimSpace(enabled) != "" {
				sourceHTML = enabled
			} else {
				return "", nil, fmt.Errorf("应用页面 %s 没有源码，且未提供本地 HTML 文件。", appID)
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
					bindings = append(bindings, appBoundDB{ID: id, Title: resolveDBTitle(c, id), Read: rFlag, Write: wFlag})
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
			bindings = append(bindings, appBoundDB{ID: id, Title: resolveDBTitle(c, id), Read: rFlag, Write: wFlag})
		}
	}
	return sourceHTML, bindings, nil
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

func parseAppCheckRuntimeConfig(a *parsedArgs) (themes []string, viewports []appViewportSpec, waitMs int, shotDir string) {
	themes = []string{"light", "dark"}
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
	viewports = []appViewportSpec{{label: fmt.Sprintf("%dx%d", vpW, vpH), w: vpW, h: vpH}}
	if a.flag("mobile") {
		viewports = append(viewports, appViewportSpec{label: "390x844", w: 390, h: 844})
	}

	waitMs = 2500
	if rawWait := strings.TrimSpace(a.str("wait-ms")); rawWait != "" {
		v, convErr := strconv.Atoi(rawWait)
		if convErr != nil || v < 300 || v > 30000 {
			die("--wait-ms 须为 300-30000 之间的整数。", 2)
		}
		waitMs = v
	}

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
	return themes, viewports, waitMs, shotDir
}

func runAppCheckSingle(srv *appSandboxServer, browserBin, shotDir string, vp appViewportSpec, th string, multiViewport bool, waitMs int) (appRunReport, bool) {
	runID := fmt.Sprintf("%s-%s-%s", th, vp.label, randomHex(3))
	shotPath := ""
	if shotDir != "" {
		name := fmt.Sprintf("%s.png", th)
		if multiViewport {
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
	hasIssue := len(rep.Errors) > 0 || len(rep.CSPViolations) > 0 || len(rep.ConsoleErrors) > 0
	if rep.Snapshot != nil && rep.Snapshot.ElementCount == 0 && rep.Snapshot.TextLength == 0 {
		rep.Errors = append(rep.Errors, appRuntimeError{
			Kind:    "blank_render",
			Message: "页面渲染后无可见元素与文本（疑似白屏）。",
		})
		hasIssue = true
	}
	return *rep, hasIssue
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

	themes, viewports, waitMs, shotDir := parseAppCheckRuntimeConfig(a)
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
			rep, hasIssue := runAppCheckSingle(srv, browserBin, shotDir, vp, th, len(viewports) > 1, waitMs)
			if hasIssue {
				runtimeIssues++
			}
			runs = append(runs, rep)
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
