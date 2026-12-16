package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
)

type runnerRunStartMsg struct {
	Type           string `json:"type"`
	RunID          string `json:"runId"`
	AgentID        string `json:"agentId"`
	AgentKey       string `json:"agentKey"`
	AgentName      string `json:"agentName"`
	Scope          string `json:"scope"`
	PageID         string `json:"pageId"`
	PageTitle      string `json:"pageTitle"`
	PageKind       string `json:"pageKind"`
	PageURL        string `json:"pageUrl"`
	MessageID      string `json:"messageId"`
	ReplyToID      string `json:"replyToId"`
	SenderName     string `json:"senderName"`
	TriggerText    string `json:"triggerText"`
	PageExcerpt    string `json:"pageExcerpt"`
	SiteURL        string `json:"siteUrl"`
	MCPURL         string `json:"mcpUrl"`
	DelegatedToken string `json:"delegatedToken"`
	TokenAccess    string `json:"tokenAccess"`
	RecentMessages []struct {
		ID        string `json:"id"`
		Author    string `json:"author"`
		IsAgent   bool   `json:"isAgent"`
		Text      string `json:"text"`
		CreatedAt string `json:"createdAt"`
	} `json:"recentMessages"`
}

type runnerRunSteerMsg struct {
	Type       string `json:"type"`
	RunID      string `json:"runId"`
	MessageID  string `json:"messageId"`
	SenderName string `json:"senderName"`
	Text       string `json:"text"`
}

type runnerRunCancelMsg struct {
	Type   string `json:"type"`
	RunID  string `json:"runId"`
	Reason string `json:"reason"`
}

func cmdRunner(_ *Client, args []string) {
	sub := "serve"
	rest := args
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		sub = strings.ToLower(strings.TrimSpace(args[0]))
		rest = args[1:]
	}
	switch sub {
	case "scan":
		cmdAgentScan(rest)
	case "serve", "start", "run":
		cmdAgentServe(rest)
	case "status", "list":
		cmdAgentStatus(rest)
	case "rescan":
		cmdAgentRescan(rest)
	case "cancel":
		cmdAgentCancel(rest)
	default:
		die(fmt.Sprintf("未知 runner 子命令 %q，支持：serve | scan | status | rescan | cancel", sub), 2)
	}
}

func cmdAgentScan(args []string) {
	a, err := parseFlags(args, []flagSpec{
		{name: "config"},
		{name: "only"},
		{name: "json", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	cfg, err := loadLocalAgentsConfig(a.str("config"))
	if err != nil {
		die(fmt.Sprintf("读取本机 Agent 配置失败: %v", err), 1)
	}
	agents := scanLocalAgents(cfg, splitCSVKeys(a.str("only")))
	if a.flag("json") {
		emit(200, map[string]any{
			"platform": runtime.GOOS + "/" + runtime.GOARCH,
			"agents":   agents,
		})
		return
	}
	if len(agents) == 0 {
		fmt.Println("未在本机扫描到受支持的 CLI Agent（Claude Code / Codex / Gemini CLI / Antigravity / OpenCode / Devin / Grok / DeepSeek）。")
		fmt.Printf("提示：可在 %s 中通过 customAgents 添加任意自定义 ACP 命令。\n", filepath.Join(configDirPath(), "agents.json"))
		return
	}
	fmt.Printf("已在本机发现 %d 个 CLI Agent：\n", len(agents))
	for _, ag := range agents {
		fmt.Printf("  - %-12s %-14s [%s]  %s\n", ag.Key, ag.Name, ag.Protocol, ag.BinaryPath)
	}
}

func cmdAgentStatus(args []string) {
	if _, err := parseFlags(args, nil); err != nil {
		die(err.Error(), 2)
	}
	c := newClient(true)
	st, payload := c.request(http.MethodGet, "/api/v1/runners", nil)
	emit(st, payload)
}

func cmdAgentRescan(args []string) {
	a, err := parseFlags(args, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	devID := a.requirePos(0, "device_id")
	c := newClient(true)
	st, payload := c.request(http.MethodPost, "/api/v1/runners/devices/"+url.PathEscape(devID)+"/rescan", nil)
	emit(st, payload)
}

func cmdAgentCancel(args []string) {
	a, err := parseFlags(args, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	runID := a.requirePos(0, "run_id")
	c := newClient(true)
	st, payload := c.request(http.MethodPost, "/api/v1/runners/runs/"+url.PathEscape(runID)+"/cancel", nil)
	emit(st, payload)
}

func cmdAgentServe(args []string) {
	a, err := parseFlags(args, []flagSpec{
		{name: "device-name"},
		{name: "only"},
		{name: "workdir"},
		{name: "config"},
		{name: "allow-local-tools", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	c := newClient(true)
	cfg, err := loadLocalAgentsConfig(a.str("config"))
	if err != nil {
		die(fmt.Sprintf("读取本机 Agent 配置失败: %v", err), 1)
	}
	if wd := strings.TrimSpace(a.str("workdir")); wd != "" {
		cfg.DefaultWorkDir = wd
	}
	if a.flag("allow-local-tools") {
		cfg.AllowLocalTools = true
	}

	deviceID := ensureLocalDeviceID()
	deviceName := strings.TrimSpace(a.str("device-name"))
	if deviceName == "" && strings.TrimSpace(cfg.DeviceName) != "" {
		deviceName = strings.TrimSpace(cfg.DeviceName)
	}
	if deviceName == "" {
		if h, err := os.Hostname(); err == nil && strings.TrimSpace(h) != "" {
			deviceName = strings.TrimSpace(h)
		} else {
			deviceName = "My-PC"
		}
	}

	onlyKeys := splitCSVKeys(a.str("only"))
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	relay := &localAgentRelay{
		client:      c,
		cfg:         cfg,
		onlyKeys:    onlyKeys,
		deviceID:    deviceID,
		deviceName:  deviceName,
		sessions:    map[string]string{},
		activeRuns:  map[string]*runningLocalTask{},
		pageLocks:   map[string]*sync.Mutex{},
	}

	if err := relay.runLoop(ctx); err != nil && !errors.Is(err, context.Canceled) {
		die(fmt.Sprintf("本机 Agent 中转退出：%v", err), 1)
	}
}

type runningLocalTask struct {
	cancel context.CancelFunc
	mu     sync.Mutex
	handle agentRunHandle
}

type localAgentRelay struct {
	client     *Client
	cfg        *LocalAgentsConfig
	onlyKeys   []string
	deviceID   string
	deviceName string

	agentsMu sync.RWMutex
	agents   map[string]DiscoveredAgent // key -> DiscoveredAgent

	sessMu   sync.Mutex
	sessions map[string]string // origin|pageId|agentKey -> sessionId

	runsMu     sync.Mutex
	activeRuns map[string]*runningLocalTask

	locksMu   sync.Mutex
	pageLocks map[string]*sync.Mutex
}

func (r *localAgentRelay) scanAndStore() []DiscoveredAgent {
	list := scanLocalAgents(r.cfg, r.onlyKeys)
	m := make(map[string]DiscoveredAgent, len(list))
	for _, a := range list {
		m[a.Key] = a
	}
	r.agentsMu.Lock()
	r.agents = m
	r.agentsMu.Unlock()
	return list
}

func (r *localAgentRelay) pageLock(key string) *sync.Mutex {
	r.locksMu.Lock()
	defer r.locksMu.Unlock()
	mu := r.pageLocks[key]
	if mu == nil {
		mu = &sync.Mutex{}
		r.pageLocks[key] = mu
	}
	return mu
}

func (r *localAgentRelay) wsEndpointURL() (string, error) {
	u, err := url.Parse(strings.TrimRight(r.client.URL, "/") + "/api/v1/runner/ws")
	if err != nil {
		return "", err
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		u.Scheme = "wss"
	case "http":
		u.Scheme = "ws"
	}
	return u.String(), nil
}

func (r *localAgentRelay) runLoop(ctx context.Context) error {
	wsURL, err := r.wsEndpointURL()
	if err != nil {
		return err
	}

	backoff := time.Second
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		agents := r.scanAndStore()
		fmt.Fprintf(os.Stderr, "# [heinote agent] 设备 %s (%s) 扫描到 %d 个本机 CLI Agent，正在连接 %s …\n",
			r.deviceName, r.deviceID, len(agents), wsURL)

		headers := http.Header{}
		headers.Set("Authorization", "Bearer "+r.client.Token)
		headers.Set("User-Agent", "heinote-cli/"+Version)

		dialCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		ws, dialErr := dialWebSocket(dialCtx, wsURL, headers)
		cancel()
		if dialErr != nil {
			fmt.Fprintf(os.Stderr, "# [heinote agent] 连接失败（%v），%s 后重试…\n", dialErr, backoff)
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(backoff):
			}
			if backoff < 30*time.Second {
				backoff *= 2
				if backoff > 30*time.Second {
					backoff = 30 * time.Second
				}
			}
			continue
		}

		backoff = time.Second
		if err := r.serveConn(ctx, ws, agents); err != nil && ctx.Err() == nil {
			fmt.Fprintf(os.Stderr, "# [heinote agent] 连接已断开（%v），准备重连…\n", err)
		}
		_ = ws.Close()
		if ctx.Err() != nil {
			return ctx.Err()
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(backoff):
		}
	}
}

func toReportedPayload(list []DiscoveredAgent) []map[string]any {
	out := make([]map[string]any, 0, len(list))
	for _, a := range list {
		out = append(out, map[string]any{
			"key":           a.Key,
			"adapter":       a.Adapter,
			"name":          a.Name,
			"avatar":        a.Avatar,
			"protocol":      string(a.Protocol),
			"supportsSteer": a.SupportsSteer,
			"binaryPath":    a.BinaryPath,
		})
	}
	return out
}

func (r *localAgentRelay) serveConn(ctx context.Context, ws *wsConn, agents []DiscoveredAgent) error {
	if err := ws.WriteJSON(map[string]any{
		"type":       "hello",
		"deviceId":   r.deviceID,
		"deviceName": r.deviceName,
		"platform":   runtime.GOOS + "/" + runtime.GOARCH,
		"cliVersion": Version,
		"agents":     toReportedPayload(agents),
	}); err != nil {
		return err
	}

	connCtx, cancelConn := context.WithCancel(ctx)
	defer cancelConn()

	// Unblock ReadMessage immediately on parent context cancel.
	go func() {
		<-connCtx.Done()
		_ = ws.Close()
	}()

	for {
		raw, err := ws.ReadMessage()
		if err != nil {
			return err
		}
		var env struct {
			Type string `json:"type"`
		}
		if json.Unmarshal(raw, &env) != nil {
			continue
		}
		switch env.Type {
		case "welcome":
			var w struct {
				Agents []struct {
					Key         string `json:"key"`
					ID          string `json:"id"`
					DisplayName string `json:"displayName"`
				} `json:"agents"`
			}
			_ = json.Unmarshal(raw, &w)
			names := make([]string, 0, len(w.Agents))
			for _, a := range w.Agents {
				names = append(names, a.DisplayName)
			}
			fmt.Fprintf(os.Stderr, "# [heinote agent] 已上线并注册 %d 个本机 Agent：%s\n",
				len(w.Agents), strings.Join(names, "、"))

		case "ping":
			_ = ws.WriteJSON(map[string]any{"type": "pong"})

		case "rescan":
			updated := r.scanAndStore()
			fmt.Fprintf(os.Stderr, "# [heinote agent] 重新扫描完成，发现 %d 个 Agent\n", len(updated))
			_ = ws.WriteJSON(map[string]any{
				"type":   "agents_update",
				"agents": toReportedPayload(updated),
			})

		case "run_start":
			var msg runnerRunStartMsg
			if json.Unmarshal(raw, &msg) == nil && msg.RunID != "" {
				go r.executeRun(connCtx, ws, msg)
			}

		case "run_steer":
			var msg runnerRunSteerMsg
			if json.Unmarshal(raw, &msg) == nil && msg.RunID != "" {
				r.runsMu.Lock()
				task := r.activeRuns[msg.RunID]
				r.runsMu.Unlock()
				if task != nil {
					task.mu.Lock()
					h := task.handle
					task.mu.Unlock()
					if h != nil {
						_ = h.Steer(connCtx, fmt.Sprintf("[%s 追问] %s", msg.SenderName, msg.Text))
					}
				}
			}

		case "run_cancel":
			var msg runnerRunCancelMsg
			if json.Unmarshal(raw, &msg) == nil && msg.RunID != "" {
				r.runsMu.Lock()
				task := r.activeRuns[msg.RunID]
				r.runsMu.Unlock()
				if task != nil {
					task.cancel()
				}
			}
		}
	}
}

func (r *localAgentRelay) executeRun(parentCtx context.Context, ws *wsConn, msg runnerRunStartMsg) {
	r.agentsMu.RLock()
	agent, ok := r.agents[msg.AgentKey]
	r.agentsMu.RUnlock()
	if !ok {
		_ = ws.WriteJSON(map[string]any{
			"type":  "run_done",
			"runId": msg.RunID,
			"error": fmt.Sprintf("本机未找到 Agent %q", msg.AgentKey),
		})
		return
	}

	// Serialize runs per (origin, pageId, agentKey) so resumed sessions never collide.
	lockKey := msg.SiteURL + "|" + msg.PageID + "|" + msg.AgentKey
	pageMu := r.pageLock(lockKey)
	pageMu.Lock()
	defer pageMu.Unlock()

	runCtx, cancel := context.WithTimeout(parentCtx, 12*time.Minute)
	task := &runningLocalTask{cancel: cancel}
	r.runsMu.Lock()
	r.activeRuns[msg.RunID] = task
	r.runsMu.Unlock()
	defer func() {
		cancel()
		r.runsMu.Lock()
		delete(r.activeRuns, msg.RunID)
		r.runsMu.Unlock()
	}()

	_ = ws.WriteJSON(map[string]any{
		"type":   "run_status",
		"runId":  msg.RunID,
		"phase":  "thinking",
		"detail": fmt.Sprintf("正在启动 %s (%s)…", agent.Name, agent.Protocol),
	})

	sysPrompt, userPrompt := buildLocalAgentPrompts(msg)

	r.sessMu.Lock()
	prevSessionID := r.sessions[lockKey]
	r.sessMu.Unlock()

	runAttempt := func(sessionID string) (string, string, error) {
		req := agentRunRequest{
			Agent:           agent,
			Prompt:          userPrompt,
			SystemPrompt:    sysPrompt,
			SessionID:       sessionID,
			WorkDir:         agent.WorkDir,
			SiteURL:         msg.SiteURL,
			MCPURL:          msg.MCPURL,
			DelegatedToken:  msg.DelegatedToken,
			AllowLocalTools: agent.AllowLocalTools,
		}
		handle, err := launchLocalAgent(runCtx, req)
		if err != nil {
			return "", "", err
		}
		task.mu.Lock()
		task.handle = handle
		task.mu.Unlock()

		var textBuf strings.Builder
		var finalSessionID = sessionID
		var runErr error
		lastPush := time.Now()
		pendingDelta := ""

		flushStream := func(force bool) {
			if pendingDelta == "" && !force {
				return
			}
			if !force && time.Since(lastPush) < 250*time.Millisecond {
				return
			}
			_ = ws.WriteJSON(map[string]any{
				"type":      "run_status",
				"runId":     msg.RunID,
				"phase":     "streaming",
				"textDelta": pendingDelta,
			})
			pendingDelta = ""
			lastPush = time.Now()
		}

		for ev := range handle.Events() {
			switch ev.Kind {
			case evSessionInit:
				if ev.SessionID != "" {
					finalSessionID = ev.SessionID
				}
			case evThinking:
				if time.Since(lastPush) >= 400*time.Millisecond {
					_ = ws.WriteJSON(map[string]any{
						"type":   "run_status",
						"runId":  msg.RunID,
						"phase":  "thinking",
						"detail": "正在思考…",
					})
					lastPush = time.Now()
				}
			case evToolUse:
				_ = ws.WriteJSON(map[string]any{
					"type":     "run_status",
					"runId":    msg.RunID,
					"phase":    "tool",
					"toolName": ev.ToolName,
					"detail":   "正在调用 " + ev.ToolName,
				})
				lastPush = time.Now()
			case evTextDelta:
				textBuf.WriteString(ev.Text)
				pendingDelta += ev.Text
				flushStream(false)
			case evError:
				if ev.Err != "" && runErr == nil {
					runErr = errors.New(ev.Err)
				}
			case evDone:
				flushStream(true)
			}
		}
		return textBuf.String(), finalSessionID, runErr
	}

	finalText, newSessionID, runErr := runAttempt(prevSessionID)
	// Automatic fallback if a previously saved session expired or could not be resumed.
	if runErr != nil && prevSessionID != "" && errors.Is(runErr, errAgentSessionExpired) {
		r.sessMu.Lock()
		delete(r.sessions, lockKey)
		r.sessMu.Unlock()
		finalText, newSessionID, runErr = runAttempt("")
	}

	if newSessionID != "" {
		r.sessMu.Lock()
		r.sessions[lockKey] = newSessionID
		r.sessMu.Unlock()
	}

	if runCtx.Err() != nil {
		_ = ws.WriteJSON(map[string]any{
			"type":      "run_done",
			"runId":     msg.RunID,
			"cancelled": true,
		})
		return
	}

	donePayload := map[string]any{
		"type":      "run_done",
		"runId":     msg.RunID,
		"finalText": strings.TrimSpace(finalText),
		"sessionId": newSessionID,
	}
	if runErr != nil {
		donePayload["error"] = runErr.Error()
	}
	_ = ws.WriteJSON(donePayload)
}

func buildLocalAgentPrompts(msg runnerRunStartMsg) (string, string) {
	sys := strings.Join([]string{
		fmt.Sprintf("你是运行在用户本机的 AI 助手「%s」，刚刚在小黑笔记（HeiNote）的页面聊天室里被 @ 唤醒。", msg.AgentName),
		fmt.Sprintf("当前页面：%s（pageId: %s，空间: %s）。", msg.PageTitle, msg.PageID, msg.Scope),
		"你本次运行已自动注入该空间的短时环境变量（HEINOTE_URL、HEINOTE_TOKEN）及 HeiNote MCP（若协议支持），可直接读取或按需编辑当前空间的笔记。",
		"直接输出给用户的最终回复正文即可，小黑笔记会自动把你的回答发回该页面聊天室；若你已经通过工具主动发送过聊天室回复，则简洁总结即可。",
	}, "\n")

	var sb strings.Builder
	if strings.TrimSpace(msg.PageExcerpt) != "" {
		sb.WriteString("## 当前页面内容摘要\n")
		sb.WriteString(msg.PageExcerpt)
		sb.WriteString("\n\n")
	}
	if len(msg.RecentMessages) > 0 {
		sb.WriteString("## 页面聊天室最近消息\n")
		for _, m := range msg.RecentMessages {
			sb.WriteString(fmt.Sprintf("- %s: %s\n", m.Author, m.Text))
		}
		sb.WriteString("\n")
	}
	sb.WriteString(fmt.Sprintf("## 本次 @ 你的消息（来自 %s）\n%s\n", msg.SenderName, msg.TriggerText))
	return sys, sb.String()
}

func splitCSVKeys(raw string) []string {
	var out []string
	for _, part := range strings.Split(raw, ",") {
		if s := strings.TrimSpace(part); s != "" {
			out = append(out, s)
		}
	}
	return out
}

func ensureLocalDeviceID() string {
	p := filepath.Join(configDirPath(), "device-id")
	if raw, err := os.ReadFile(p); err == nil {
		if s := strings.TrimSpace(string(raw)); len(s) >= 8 && len(s) <= 80 {
			return s
		}
	}
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	devID := "dev_" + hex.EncodeToString(b)
	_ = os.MkdirAll(filepath.Dir(p), 0o700)
	_ = os.WriteFile(p, []byte(devID+"\n"), 0o600)
	return devID
}
