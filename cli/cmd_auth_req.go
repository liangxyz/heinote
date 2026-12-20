package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

func openBrowser(targetURL string) error {
	switch runtime.GOOS {
	case "darwin":
		return exec.Command("open", targetURL).Start()
	case "windows":
		return exec.Command("rundll32", "url.dll,FileProtocolHandler", targetURL).Start()
	default:
		return exec.Command("xdg-open", targetURL).Start()
	}
}

func cmdConfig(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "url"},
		{name: "token"},
		{name: "instance"},
		{name: "agent"},
		{name: "show", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	if a.flag("show") {
		tokState := "未设置"
		if c.Token != "" {
			tokState = "已设置"
		}
		emit(200, map[string]any{
			"HEINOTE_URL":         c.URL,
			"urlSource":           c.URLSource,
			"instance":            c.InstanceName,
			"agent":               c.AgentName,
			"agentSource":         c.AgentSource,
			"profileId":           c.ProfileID,
			"deviceId":            ensureLocalDeviceID(),
			"HEINOTE_TOKEN":       tokState,
			"tokenSource":         c.TokenSource,
			"HEINOTE_AUTO_UPDATE": c.AutoUpdate,
			"configFile":          profilesConfigPath(),
			"envFile":             envFilePath(),
		})
		return
	}
	if !a.has("url") && !a.has("token") && !a.has("instance") && !a.has("agent") {
		die("config 需要 --url / --token / --instance / --agent，或 --show 查看当前生效值。", 2)
	}
	if a.has("instance") || a.has("agent") {
		instKey := strings.TrimSpace(a.str("instance"))
		if instKey != "" {
			instKey = validateProfileKey("实例", instKey)
		}
		agentKey := strings.TrimSpace(a.str("agent"))
		if agentKey != "" {
			agentKey = validateProfileKey("Agent", agentKey)
		}
		targetURL := strings.TrimSpace(a.str("url"))
		if targetURL == "" {
			targetURL = c.URL
		}
		tok := strings.TrimSpace(a.str("token"))
		if agentKey == "" && tok != "" {
			savedInst, saveErr := saveInstanceDeviceToken(instKey, targetURL, tok)
			if saveErr != nil {
				die(saveErr.Error(), 2)
			}
			fmt.Fprintf(os.Stderr, "# 设备共享令牌已写入 %s (instance=%s)\n", profilesConfigPath(), savedInst)
			emit(200, map[string]any{
				"savedTo":  profilesConfigPath(),
				"instance": savedInst,
				"device":   true,
				"url":      normalizeOrigin(targetURL),
			})
			return
		}
		savedInst, savedAgent, saveErr := saveProfileCredential(instKey, targetURL, agentKey, nil, tok, "")
		if saveErr != nil {
			die(saveErr.Error(), 2)
		}
		fmt.Fprintf(os.Stderr, "# 已写入 %s (instance=%s, agent=%s)\n", profilesConfigPath(), savedInst, savedAgent)
		emit(200, map[string]any{
			"savedTo":  profilesConfigPath(),
			"instance": savedInst,
			"agent":    savedAgent,
			"url":      normalizeOrigin(targetURL),
		})
		return
	}
	var urlPtr, tokenPtr *string
	var saved []string
	if a.has("url") && a.str("url") != "" {
		v := a.str("url")
		urlPtr = &v
		saved = append(saved, "HEINOTE_URL")
	}
	if a.has("token") && a.str("token") != "" {
		v := a.str("token")
		tokenPtr = &v
		saved = append(saved, "HEINOTE_TOKEN")
	}
	if len(saved) == 0 {
		die("config 需要非空的 --url / --token。", 2)
	}
	saveConfig(urlPtr, tokenPtr)
	fmt.Fprintf(os.Stderr, "# 已写入 %s\n", envFilePath())
	emit(200, map[string]any{"saved": saved})
}

type authRequestOpts struct {
	TargetURL     string
	URLSource     string
	InstanceKey   string
	AgentKey      string
	Name          string
	DisplayName   string
	Avatar        string
	AvatarFile    string
	Access        string
	Scopes        []string
	WebhookURL    string
	WebhookEvents []string
	TimeoutSec    int
	IntervalSec   float64
	ShouldOpen    bool
	DeviceLevel   bool
	DeviceID      string
	DeviceName    string
}

type authRequestOutcome struct {
	HTTPStatus    int
	Approved      bool
	Token         string
	WebhookSecret string
	WebhookURL    string
	WebhookEvents any
	SavedInstance string
	SavedAgent    string
	RawPayload    any
}

func normalizeVerifyURL(targetURL, verifyURL string) string {
	t, err1 := url.Parse(strings.TrimSpace(targetURL))
	v, err2 := url.Parse(strings.TrimSpace(verifyURL))
	if err1 != nil || err2 != nil || t == nil || v == nil {
		return verifyURL
	}
	if strings.EqualFold(t.Scheme, "https") && strings.EqualFold(v.Scheme, "http") && strings.EqualFold(t.Host, v.Host) {
		v.Scheme = "https"
		return v.String()
	}
	return verifyURL
}

func runAuthRequestFlow(ctx context.Context, c *Client, opts authRequestOpts) (*authRequestOutcome, error) {
	if opts.TimeoutSec <= 0 {
		opts.TimeoutSec = 540
	}
	if opts.IntervalSec <= 0 {
		opts.IntervalSec = 3.0
	}
	if opts.Access == "" {
		opts.Access = "write"
	}

	reqBody := map[string]any{"name": opts.Name, "access": opts.Access}
	if opts.DisplayName != "" {
		reqBody["displayName"] = opts.DisplayName
	}
	if opts.DeviceID != "" {
		reqBody["deviceId"] = opts.DeviceID
		if opts.DeviceName != "" {
			reqBody["deviceName"] = opts.DeviceName
		} else {
			reqBody["deviceName"] = opts.Name
		}
	}
	if opts.Avatar != "" {
		reqBody["avatar"] = opts.Avatar
	}
	if opts.AvatarFile != "" {
		dataURL, encErr := encodeAvatarDataURL(opts.AvatarFile)
		if encErr != nil {
			return nil, encErr
		}
		reqBody["avatarData"] = dataURL
	}
	if len(opts.Scopes) > 0 {
		reqBody["requestedScopes"] = opts.Scopes
	}
	if opts.WebhookURL != "" {
		reqBody["webhookUrl"] = opts.WebhookURL
	}
	if len(opts.WebhookEvents) > 0 {
		reqBody["webhookEvents"] = opts.WebhookEvents
	}

	st, createdPayload, hdr := anonRequest(opts.TargetURL, "POST", "/api/v1/auth/requests", reqBody)
	if c != nil {
		c.observeServerVersion(hdr)
	}
	created, ok := createdPayload.(map[string]any)
	if st != 201 || !ok {
		return &authRequestOutcome{
			HTTPStatus: st,
			Approved:   false,
			RawPayload: createdPayload,
		}, nil
	}
	requestID, _ := created["id"].(string)
	verifyURL, _ := created["verificationUrl"].(string)
	verifyURL = normalizeVerifyURL(opts.TargetURL, verifyURL)
	fmt.Fprintf(os.Stderr, "# 授权页: %s\n", verifyURL)
	if opts.ShouldOpen {
		if err := openBrowser(verifyURL); err != nil {
			fmt.Fprintf(os.Stderr, "# 自动打开失败（请手动访问上面的链接）: %v\n", err)
		} else {
			fmt.Fprintln(os.Stderr, "# 已在浏览器打开授权页，等待用户批准…")
		}
	} else if opts.URLSource == "desktop_runtime" {
		fmt.Fprintln(os.Stderr, "# 已发现本机小黑笔记桌面端：请在桌面窗口弹窗或「设置 → Agent 令牌」中点「批准」，等待批准中…")
	} else {
		fmt.Fprintln(os.Stderr, "# 请把上面的链接发给已登录用户打开并批准。")
	}

	deadline := time.Now().Add(time.Duration(opts.TimeoutSec) * time.Second)
	sleepDur := time.Duration(opts.IntervalSec * float64(time.Second))
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(sleepDur):
		}
		pollSt, polledPayload, _ := anonRequest(opts.TargetURL, "GET", "/api/v1/auth/requests/"+requestID, nil)
		polled, ok := polledPayload.(map[string]any)
		state := ""
		if ok {
			state, _ = polled["status"].(string)
		}
		if state == "pending" {
			continue
		}
		if state == "approved" {
			token, _ := polled["token"].(string)
			if token == "" {
				return nil, fmt.Errorf("请求已批准但令牌未下发（token 只在首次轮询返回一次）。若你之前已拿过，直接用它；否则请用户在设置里重建。")
			}
			ws, _ := polled["webhookSecret"].(string)
			var savedInst, savedAgent string
			if opts.DeviceLevel && opts.AgentKey == "" && ws == "" {
				var saveErr error
				savedInst, saveErr = saveInstanceDeviceToken(opts.InstanceKey, opts.TargetURL, token)
				if saveErr != nil {
					return nil, saveErr
				}
				fmt.Fprintf(os.Stderr, "# 设备共享令牌已保存到 %s (instance=%s)，本机各 Agent 可通过 `heinote profile create` 共用\n", profilesConfigPath(), savedInst)
			} else {
				profile := &AgentProfile{
					Name:        opts.Name,
					DisplayName: opts.DisplayName,
					Avatar:      opts.Avatar,
					AvatarFile:  opts.AvatarFile,
					Access:      opts.Access,
				}
				var saveErr error
				savedInst, savedAgent, saveErr = saveProfileCredential(opts.InstanceKey, opts.TargetURL, opts.AgentKey, profile, token, ws)
				if saveErr != nil {
					return nil, saveErr
				}
				fmt.Fprintf(os.Stderr, "# 令牌已保存到 %s (instance=%s, agent=%s)\n", profilesConfigPath(), savedInst, savedAgent)
			}
			wu, _ := polled["webhookUrl"].(string)
			return &authRequestOutcome{
				HTTPStatus:    pollSt,
				Approved:      true,
				Token:         token,
				WebhookSecret: ws,
				WebhookURL:    wu,
				WebhookEvents: polled["webhookEvents"],
				SavedInstance: savedInst,
				SavedAgent:    savedAgent,
				RawPayload:    polledPayload,
			}, nil
		}
		return &authRequestOutcome{
			HTTPStatus: pollSt,
			Approved:   false,
			RawPayload: polledPayload,
		}, nil
	}
	return nil, fmt.Errorf("超时未获处理（%d 秒）。用户未及时打开链接，或请求已过期。", opts.TimeoutSec)
}

func cmdAuthRequest(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "name"},
		{name: "display-name"},
		{name: "avatar"},
		{name: "avatar-file"},
		{name: "scopes"},
		{name: "instance"},
		{name: "agent"},
		{name: "device", isBool: true},
		{name: "access"},
		{name: "webhook-url"},
		{name: "webhook-events"},
		{name: "timeout"},
		{name: "interval"},
		{name: "open", isBool: true},
		{name: "no-open", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}

	pc, err := loadProfilesConfig()
	if err != nil {
		die(err.Error(), 2)
	}

	instanceKey := strings.TrimSpace(a.str("instance"))
	if instanceKey != "" {
		instanceKey = validateProfileKey("实例", instanceKey)
	} else {
		instanceKey = c.InstanceName
	}
	targetURL := c.URL
	if instanceKey != "" {
		if entry, ok := pc.Instances[instanceKey]; ok && strings.TrimSpace(entry.URL) != "" && globalURL == "" {
			targetURL = normalizeOrigin(entry.URL)
		}
	}

	deviceLevel := a.flag("device")
	agentKey := strings.TrimSpace(a.str("agent"))
	if deviceLevel && agentKey != "" {
		die("--device 与 --agent 不能同时指定（--device 申请全机共享设备令牌）", 2)
	}
	if !deviceLevel {
		if agentKey != "" {
			agentKey = validateProfileKey("Agent", agentKey)
		} else if globalAgent != "" {
			agentKey = validateProfileKey("Agent", globalAgent)
		} else if c.AgentName != "" && c.AgentName != "default" {
			agentKey = c.AgentName
		}
	}

	var savedProfile AgentProfile
	hasSavedProfile := false
	if agentKey != "" {
		if p, ok := pc.Agents[agentKey]; ok {
			savedProfile = p
			hasSavedProfile = true
		}
	}

	name := strings.TrimSpace(a.str("name"))
	if name == "" && deviceLevel {
		if h, hErr := os.Hostname(); hErr == nil && strings.TrimSpace(h) != "" {
			name = strings.TrimSpace(h)
		} else {
			name = "My-PC"
		}
	}
	if name == "" && hasSavedProfile {
		name = strings.TrimSpace(savedProfile.Name)
	}
	if name == "" && agentKey != "" {
		name = agentKey
	}
	if name == "" {
		die("auth-request 需要 --name <NAME>（或 --device / --agent <已保存档案>）", 2)
	}

	displayName := strings.TrimSpace(a.str("display-name"))
	if displayName == "" && hasSavedProfile {
		displayName = strings.TrimSpace(savedProfile.DisplayName)
	}

	avatar := strings.TrimSpace(a.str("avatar"))
	if avatar == "" && hasSavedProfile {
		avatar = strings.TrimSpace(savedProfile.Avatar)
	}

	avatarFile := strings.TrimSpace(a.str("avatar-file"))
	if avatarFile == "" && hasSavedProfile {
		avatarFile = strings.TrimSpace(savedProfile.AvatarFile)
	}

	access := strings.TrimSpace(a.str("access"))
	if access == "" && hasSavedProfile && savedProfile.Access != "" {
		access = savedProfile.Access
	}
	if access == "" {
		access = "write"
	}
	if access != "read" && access != "write" {
		die("参数 --access 仅支持 read 或 write", 2)
	}

	timeoutSec := 540
	if tv, ok := a.intOpt("timeout"); ok {
		timeoutSec = tv
	}
	intervalSec := 3.0
	if iv, ok := a.floatOpt("interval"); ok && iv > 0 {
		intervalSec = iv
	}
	shouldOpen := c.URLSource != "desktop_runtime"
	if a.flag("no-open") {
		shouldOpen = false
	} else if a.has("open") {
		shouldOpen = a.flag("open")
	}

	var scopes []string
	if scopesRaw := strings.TrimSpace(a.str("scopes")); scopesRaw != "" {
		for _, part := range strings.Split(scopesRaw, ",") {
			if p := strings.TrimSpace(part); p != "" {
				scopes = append(scopes, p)
			}
		}
	}
	var events []string
	if evRaw := a.str("webhook-events"); evRaw != "" {
		for _, part := range strings.Split(evRaw, ",") {
			if p := strings.TrimSpace(part); p != "" {
				events = append(events, p)
			}
		}
	}

	outcome, flowErr := runAuthRequestFlow(context.Background(), c, authRequestOpts{
		TargetURL:     targetURL,
		URLSource:     c.URLSource,
		InstanceKey:   instanceKey,
		AgentKey:      agentKey,
		Name:          name,
		DisplayName:   displayName,
		Avatar:        avatar,
		AvatarFile:    avatarFile,
		Access:        access,
		Scopes:        scopes,
		WebhookURL:    a.str("webhook-url"),
		WebhookEvents: events,
		TimeoutSec:    timeoutSec,
		IntervalSec:   intervalSec,
		ShouldOpen:    shouldOpen,
		DeviceLevel:   deviceLevel,
		DeviceID:      func() string { if deviceLevel { return ensureLocalDeviceID() }; return "" }(),
		DeviceName:    func() string { if deviceLevel { return name }; return "" }(),
	})
	if flowErr != nil {
		if strings.Contains(flowErr.Error(), "超时未获处理") {
			die(flowErr.Error(), 1)
		}
		die(flowErr.Error(), 2)
	}
	if !outcome.Approved {
		emit(outcome.HTTPStatus, outcome.RawPayload)
		return
	}
	out := map[string]any{
		"status":   "approved",
		"savedTo":  profilesConfigPath(),
		"instance": outcome.SavedInstance,
		"agent":    outcome.SavedAgent,
		"device":   deviceLevel,
		"url":      normalizeOrigin(targetURL),
	}
	if outcome.WebhookSecret != "" {
		out["webhookSecret"] = outcome.WebhookSecret
	}
	if outcome.WebhookURL != "" {
		out["webhookUrl"] = outcome.WebhookURL
	}
	if outcome.WebhookEvents != nil {
		out["webhookEvents"] = outcome.WebhookEvents
	}
	emit(outcome.HTTPStatus, out)
}

func cmdReq(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "data"},
		{name: "request-id"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	method := strings.ToUpper(a.requirePos(0, "method"))
	rawPath := a.requirePos(1, "path")
	path := rawPath
	if !strings.HasPrefix(path, "/api/v1") {
		if strings.HasPrefix(path, "/") {
			path = "/api/v1" + path
		} else {
			path = "/api/v1/" + path
		}
	}
	var body any
	if a.has("data") {
		body = readJSON(a.str("data"))
	}
	if m, ok := body.(map[string]any); ok && a.str("request-id") != "" {
		if a.str("request-id") == "auto" {
			m["requestId"] = makeRequestID(method, path, m)
		} else {
			m["requestId"] = a.str("request-id")
		}
	}
	st, payload := c.request(method, path, body)
	emit(st, payload)
}

func cmdDoctor(c *Client, rawArgs []string) {
	if _, err := parseFlags(rawArgs, nil); err != nil {
		die(err.Error(), 2)
	}
	exePath, _ := os.Executable()
	if resolved, err := filepath.EvalSymlinks(exePath); err == nil {
		exePath = resolved
	}
	hints := []string{}
	result := map[string]any{
		"ok":              false,
		"cliVersion":      Version,
		"platform":        runtime.GOOS + "/" + runtime.GOARCH,
		"binaryPath":      exePath,
		"configFile":      profilesConfigPath(),
		"envFile":         envFilePath(),
		"url":             c.URL,
		"urlSource":       c.URLSource,
		"instance":        c.InstanceName,
		"agent":           c.AgentName,
		"profileId":       c.ProfileID,
		"deviceId":        ensureLocalDeviceID(),
		"tokenSource":     c.TokenSource,
		"autoUpdate":      c.AutoUpdate,
		"tokenConfigured": c.Token != "",
		"serverReachable": false,
		"authValid":       false,
	}

	httpClient := &http.Client{Timeout: 8 * time.Second}
	if res, err := httpClient.Get(c.URL + "/api/version"); err != nil {
		result["serverError"] = err.Error()
		hints = append(hints, fmt.Sprintf("无法连接服务 %s：请确认小黑笔记服务已启动，或用 `heinote config --url <地址>` 修正。", c.URL))
	} else {
		raw, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		if res.StatusCode == 200 {
			result["serverReachable"] = true
			var ver map[string]any
			if json.Unmarshal(raw, &ver) == nil {
				if sv, ok := ver["version"].(string); ok {
					result["serverVersion"] = sv
					updateAvail := isNewerVersion(sv, Version)
					result["updateAvailable"] = updateAvail
					if updateAvail {
						hints = append(hints, fmt.Sprintf("发现新版本 %s（当前 %s），可运行 `heinote self-update` 立即更新。", sv, Version))
					}
				}
			}
		} else {
			result["serverError"] = fmt.Sprintf("HTTP %d", res.StatusCode)
			hints = append(hints, fmt.Sprintf("服务 %s/api/version 返回 HTTP %d，请检查地址是否正确。", c.URL, res.StatusCode))
		}
	}

	if c.Token == "" {
		hints = append(hints, "未配置 HEINOTE_TOKEN：运行 `heinote auth-request --name \"MyAgent\"` 一键申请访问令牌。")
	} else if result["serverReachable"] == true {
		req, _ := http.NewRequest("GET", c.URL+"/api/v1/spaces", nil)
		c.applyAuthHeaders(req.Header)
		req.Header.Set("User-Agent", "heinote-cli/"+Version)
		if res, err := httpClient.Do(req); err != nil {
			result["authError"] = err.Error()
		} else {
			raw, _ := io.ReadAll(res.Body)
			_ = res.Body.Close()
			if res.StatusCode == 200 {
				result["authValid"] = true
				if arr, ok := decodePayload(raw).([]any); ok {
					result["spacesCount"] = len(arr)
				}
				// Also inspect current token's webhook status (non-fatal).
				wReq, _ := http.NewRequest("GET", c.URL+"/api/v1/webhook", nil)
				wReq.Header.Set("Authorization", "Bearer "+c.Token)
				wReq.Header.Set("User-Agent", "heinote-cli/"+Version)
				if wRes, wErr := httpClient.Do(wReq); wErr == nil {
					wRaw, _ := io.ReadAll(wRes.Body)
					_ = wRes.Body.Close()
					if wRes.StatusCode == 200 {
						result["webhook"] = decodePayload(wRaw)
					}
				}
			} else if res.StatusCode == 401 {
				result["authError"] = "HTTP 401"
				hints = append(hints, "令牌无效或已撤销（401）：请重新运行 `heinote auth-request --name \"MyAgent\"` 或在设置页重建令牌。")
			} else {
				result["authError"] = fmt.Sprintf("HTTP %d", res.StatusCode)
			}
		}
	}

	ok := result["serverReachable"] == true && result["authValid"] == true
	result["ok"] = ok
	if len(hints) > 0 {
		result["hints"] = hints
	}
	emit(200, result)
}
