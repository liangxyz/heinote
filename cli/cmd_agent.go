package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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

type runnerChatMessageItem struct {
	ID              string   `json:"id"`
	Author          string   `json:"author"`
	IsAgent         bool     `json:"isAgent"`
	Text            string   `json:"text"`
	CreatedAt       string   `json:"createdAt"`
	ReplyToID       string   `json:"replyToId,omitempty"`
	QuotePreview    string   `json:"quotePreview,omitempty"`
	AttachmentNames []string `json:"attachmentNames,omitempty"`
}

type runnerQuoteContext struct {
	BlockID      string `json:"blockId,omitempty"`
	Preview      string `json:"preview,omitempty"`
	SectionTitle string `json:"sectionTitle,omitempty"`
	Selected     string `json:"selected,omitempty"`
	BlockText    string `json:"blockText,omitempty"`
	Before       string `json:"before,omitempty"`
	After        string `json:"after,omitempty"`
}

type runnerMentionedPageContext struct {
	ID         string `json:"id"`
	Title      string `json:"title"`
	Kind       string `json:"kind"`
	Excerpt    string `json:"excerpt"`
	TotalChars int    `json:"totalChars"`
	Truncated  bool   `json:"truncated"`
}

type runnerAttachmentContext struct {
	Name        string `json:"name"`
	Type        string `json:"type"`
	Size        int64  `json:"size"`
	Path        string `json:"path"`
	DownloadURL string `json:"downloadUrl"`
}

type runnerRunStartMsg struct {
	Type              string                       `json:"type"`
	RunID             string                       `json:"runId"`
	AgentID           string                       `json:"agentId"`
	AgentKey          string                       `json:"agentKey"`
	AgentName         string                       `json:"agentName"`
	Scope             string                       `json:"scope"`
	SpaceName         string                       `json:"spaceName"`
	PageID            string                       `json:"pageId"`
	PageTitle         string                       `json:"pageTitle"`
	PageKind          string                       `json:"pageKind"`
	PageBreadcrumb    []string                     `json:"pageBreadcrumb"`
	PageUpdatedAt     string                       `json:"pageUpdatedAt"`
	PageURL           string                       `json:"pageUrl"`
	MessageID         string                       `json:"messageId"`
	ReplyToID         string                       `json:"replyToId"`
	SenderName        string                       `json:"senderName"`
	TriggerText       string                       `json:"triggerText"`
	PageExcerpt       string                       `json:"pageExcerpt"`
	PageTotalChars    int                          `json:"pageTotalChars"`
	PageTruncated     bool                         `json:"pageTruncated"`
	SiteURL           string                       `json:"siteUrl"`
	MCPURL            string                       `json:"mcpUrl"`
	DelegatedToken    string                       `json:"delegatedToken"`
	TokenAccess       string                       `json:"tokenAccess"`
	RecentMessages    []runnerChatMessageItem      `json:"recentMessages"`
	PinnedMessages    []runnerChatMessageItem      `json:"pinnedMessages"`
	TotalMessages     int                          `json:"totalMessages"`
	OlderMessageCount int                          `json:"olderMessageCount"`
	Quote             *runnerQuoteContext          `json:"quote,omitempty"`
	ReplyTo           *runnerChatMessageItem       `json:"replyTo,omitempty"`
	MentionedPages    []runnerMentionedPageContext `json:"mentionedPages,omitempty"`
	Attachments       []runnerAttachmentContext    `json:"attachments,omitempty"`
}

type pageAgentSessionState struct {
	SessionID         string
	LastSeenMessageID string
	LastPageUpdatedAt string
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

var serveAuthPollInterval = 3.0

func ensureServeClientToken(ctx context.Context, c *Client, deviceName string, noOpen bool, timeoutSec int) error {
	if c.Token != "" {
		return nil
	}
	agentKey := ""
	deviceLevel := true
	if globalAgent != "" {
		agentKey = validateProfileKey("Agent", globalAgent)
		deviceLevel = false
	}
	reqName := strings.TrimSpace(deviceName)
	if reqName == "" {
		reqName = "My-PC"
	}
	fmt.Fprintf(os.Stderr, "# 实例 %s 尚未配置访问令牌，正在为本机设备「%s」自动发起设备授权请求…\n", c.URL, reqName)
	shouldOpen := c.URLSource != "desktop_runtime" && !noOpen
	outcome, err := runAuthRequestFlow(ctx, c, authRequestOpts{
		TargetURL:   c.URL,
		URLSource:   c.URLSource,
		InstanceKey: c.InstanceName,
		AgentKey:    agentKey,
		Name:        reqName,
		DisplayName: reqName,
		Access:      "write",
		TimeoutSec:  timeoutSec,
		IntervalSec: serveAuthPollInterval,
		ShouldOpen:  shouldOpen,
		DeviceLevel: deviceLevel,
		DeviceID:    func() string { if deviceLevel { return ensureLocalDeviceID() }; return "" }(),
		DeviceName:  func() string { if deviceLevel { return reqName }; return "" }(),
	})
	if err != nil {
		return err
	}
	if !outcome.Approved {
		return fmt.Errorf("授权未通过（HTTP %d）：%v", outcome.HTTPStatus, outcome.RawPayload)
	}
	c.Token = outcome.Token
	if deviceLevel {
		c.TokenSource = "device"
	} else {
		c.TokenSource = "profile"
	}
	if outcome.SavedInstance != "" {
		c.InstanceName = outcome.SavedInstance
	}
	if outcome.SavedAgent != "" {
		c.AgentName = outcome.SavedAgent
	}
	fmt.Fprintln(os.Stderr, "# 授权完成，正在启动本机 Agent 中转…")
	return nil
}

func cmdAgentServe(args []string) {
	a, err := parseFlags(args, []flagSpec{
		{name: "device-name"},
		{name: "only"},
		{name: "workdir"},
		{name: "config"},
		{name: "allow-local-tools", isBool: true},
		{name: "no-open", isBool: true},
		{name: "auth-timeout"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	c := newClient(false)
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

	authTimeout := 540
	if tv, ok := a.intOpt("auth-timeout"); ok && tv > 0 {
		authTimeout = tv
	}
	if err := ensureServeClientToken(ctx, c, deviceName, a.flag("no-open"), authTimeout); err != nil {
		if errors.Is(err, context.Canceled) {
			return
		}
		die(fmt.Sprintf("本机中转自动授权失败：%v", err), 1)
	}

	relay := &localAgentRelay{
		client:      c,
		cfg:         cfg,
		onlyKeys:    onlyKeys,
		deviceID:    deviceID,
		deviceName:  deviceName,
		sessions:    map[string]pageAgentSessionState{},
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
	sessions map[string]pageAgentSessionState // origin|pageId|agentKey -> session state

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

func normalizeRunEndpoints(clientBaseURL string, msg *runnerRunStartMsg) {
	base := strings.TrimRight(strings.TrimSpace(clientBaseURL), "/")
	site := strings.TrimRight(strings.TrimSpace(msg.SiteURL), "/")
	if site == "" {
		site = base
	} else if base != "" {
		site = strings.TrimRight(normalizeVerifyURL(base, site), "/")
	}
	msg.SiteURL = site

	mcp := strings.TrimSpace(msg.MCPURL)
	switch {
	case mcp == "" && site != "":
		mcp = site + "/mcp"
	case strings.HasPrefix(mcp, "/") && site != "":
		mcp = site + mcp
	case mcp != "" && base != "":
		mcp = normalizeVerifyURL(base, mcp)
	}
	msg.MCPURL = mcp

	for i := range msg.Attachments {
		dl := strings.TrimSpace(msg.Attachments[i].DownloadURL)
		if strings.HasPrefix(dl, "/") && site != "" {
			msg.Attachments[i].DownloadURL = site + dl
		} else if dl != "" && base != "" {
			msg.Attachments[i].DownloadURL = normalizeVerifyURL(base, dl)
		}
	}
}

func (r *localAgentRelay) executeRun(parentCtx context.Context, ws *wsConn, msg runnerRunStartMsg) {
	normalizeRunEndpoints(r.client.URL, &msg)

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

	// Download small image attachments locally so multimodal CLIs (Claude / Codex / ACP)
	// can inspect screenshots directly; automatically cleaned up when this run exits.
	localAttachments, cleanupAtt := downloadRunImageAttachments(runCtx, msg)
	defer cleanupAtt()

	r.sessMu.Lock()
	prevState := r.sessions[lockKey]
	r.sessMu.Unlock()

	runAttempt := func(stateForRun pageAgentSessionState) (string, string, error) {
		sysPrompt, userPrompt := buildLocalAgentPrompts(msg, stateForRun, localAttachments)
		req := agentRunRequest{
			Agent:           agent,
			Prompt:          userPrompt,
			SystemPrompt:    sysPrompt,
			SessionID:       stateForRun.SessionID,
			WorkDir:         agent.WorkDir,
			SiteURL:         msg.SiteURL,
			MCPURL:          msg.MCPURL,
			DelegatedToken:  msg.DelegatedToken,
			AllowLocalTools: agent.AllowLocalTools,
			Attachments:     localAttachments,
		}
		handle, err := launchLocalAgent(runCtx, req)
		if err != nil {
			return "", "", err
		}
		task.mu.Lock()
		task.handle = handle
		task.mu.Unlock()

		var textBuf strings.Builder
		var finalSessionID = stateForRun.SessionID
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

	finalText, newSessionID, runErr := runAttempt(prevState)
	// Automatic fallback with FULL context if a saved session expired or could not be resumed.
	if runErr != nil && prevState.SessionID != "" && errors.Is(runErr, errAgentSessionExpired) {
		r.sessMu.Lock()
		delete(r.sessions, lockKey)
		r.sessMu.Unlock()
		finalText, newSessionID, runErr = runAttempt(pageAgentSessionState{})
	}

	if newSessionID != "" && runErr == nil && runCtx.Err() == nil {
		r.sessMu.Lock()
		r.sessions[lockKey] = pageAgentSessionState{
			SessionID:         newSessionID,
			LastSeenMessageID: msg.MessageID,
			LastPageUpdatedAt: msg.PageUpdatedAt,
		}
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

func downloadRunImageAttachments(ctx context.Context, msg runnerRunStartMsg) ([]agentAttachment, func()) {
	if len(msg.Attachments) == 0 || msg.DelegatedToken == "" {
		return nil, func() {}
	}
	var candidates []runnerAttachmentContext
	for _, att := range msg.Attachments {
		if isSupportedInlineImageMIME(att.Type) && att.Size > 0 && att.Size <= maxInlineImageBytes && att.DownloadURL != "" {
			candidates = append(candidates, att)
		}
	}
	if len(candidates) == 0 {
		return nil, func() {}
	}
	tmpDir, err := os.MkdirTemp("", "heinote-run-att-*")
	if err != nil {
		return nil, func() {}
	}
	cleanup := func() { _ = os.RemoveAll(tmpDir) }

	hc := &http.Client{Timeout: 15 * time.Second}
	var out []agentAttachment
	for i, att := range candidates {
		if i >= 4 {
			break
		}
		dlCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		req, err := http.NewRequestWithContext(dlCtx, http.MethodGet, att.DownloadURL, nil)
		if err != nil {
			cancel()
			continue
		}
		req.Header.Set("Authorization", "Bearer "+msg.DelegatedToken)
		resp, err := hc.Do(req)
		if err != nil {
			cancel()
			continue
		}
		if resp.StatusCode == http.StatusOK {
			ext := filepath.Ext(att.Name)
			if ext == "" {
				ext = ".img"
			}
			dest := filepath.Join(tmpDir, fmt.Sprintf("img-%d%s", i+1, ext))
			f, ferr := os.OpenFile(dest, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
			if ferr == nil {
				_, werr := io.Copy(f, io.LimitReader(resp.Body, maxInlineImageBytes+1))
				_ = f.Close()
				if werr == nil {
					if st, serr := os.Stat(dest); serr == nil && st.Size() > 0 && st.Size() <= maxInlineImageBytes {
						out = append(out, agentAttachment{
							Name:     att.Name,
							MimeType: att.Type,
							Path:     dest,
							IsImage:  true,
						})
					}
				}
			}
		}
		_ = resp.Body.Close()
		cancel()
	}
	return out, cleanup
}

func filterDeltaMessages(recent []runnerChatMessageItem, lastSeenID string) ([]runnerChatMessageItem, bool) {
	if lastSeenID == "" || len(recent) == 0 {
		return recent, false
	}
	for i, m := range recent {
		if m.ID == lastSeenID {
			return recent[i+1:], true
		}
	}
	return recent, false
}

func buildLocalAgentPrompts(
	msg runnerRunStartMsg,
	prevState pageAgentSessionState,
	localAttachments []agentAttachment,
) (string, string) {
	isResume := prevState.SessionID != ""
	crumb := msg.PageTitle
	if len(msg.PageBreadcrumb) > 0 {
		crumb = strings.Join(msg.PageBreadcrumb, " / ")
	}

	accessInstruction := "你本次运行已自动注入当前空间的读写凭证（HeiNote MCP 工具与短时环境变量 HEINOTE_URL、HEINOTE_TOKEN）。当用户要求修改、追加或写入页面/数据库时，请直接调用已注入的 HeiNote MCP 工具（优先：read_page、edit_page、create_page、query_database、save_database_row）或运行 heinote CLI（如 heinote markdown <pageId>、heinote append <pageId> --markdown ...、heinote update-page <pageId> --markdown ...、heinote ops <pageId> --ops ...）完成实际写入，不要只口头承诺或让用户手动粘贴。"
	if strings.EqualFold(strings.TrimSpace(msg.TokenAccess), "read") {
		accessInstruction = "你本次运行已自动注入当前空间的只读凭证（HeiNote MCP 工具与短时环境变量 HEINOTE_URL、HEINOTE_TOKEN），可读取页面与数据库，但无权写入修改。"
	}

	sys := strings.Join([]string{
		fmt.Sprintf("你是运行在用户本机的 AI 助手「%s」，刚刚在小黑笔记（HeiNote）的页面聊天室里被 @ 唤醒。", msg.AgentName),
		fmt.Sprintf("当前位置：%s（pageId: %s，类型: %s，空间: %s）。", crumb, msg.PageID, msg.PageKind, msg.Scope),
		accessInstruction,
		"直接输出给用户的最终回复正文即可，小黑笔记会自动把你的回答发回该页面聊天室；若你已经通过工具主动发送过聊天室回复，则简洁总结即可。",
	}, "\n")

	var sb strings.Builder

	// 1. Page content: full on fresh session or when page changed; concise note on unchanged resume.
	pageUnchanged := isResume && prevState.LastPageUpdatedAt != "" && prevState.LastPageUpdatedAt == msg.PageUpdatedAt
	if strings.TrimSpace(msg.PageExcerpt) != "" {
		if pageUnchanged {
			sb.WriteString(fmt.Sprintf("## 当前页面\n%s（pageId: %s）自上次对话以来未修改，沿用前文。\n\n", crumb, msg.PageID))
		} else {
			if isResume {
				sb.WriteString("## 当前页面最新内容（较上次对话有更新）\n")
			} else {
				sb.WriteString(fmt.Sprintf("## 当前页面内容（%s）\n", crumb))
			}
			sb.WriteString(msg.PageExcerpt)
			if msg.PageTruncated {
				sb.WriteString(fmt.Sprintf("\n\n[已截断：全文共 %d 字符。如需查看完整内容，请调用 read_page / query_database 或运行 heinote markdown %s]", msg.PageTotalChars, msg.PageID))
			}
			sb.WriteString("\n\n")
		}
	}

	// 2. Pinned consensus messages (fresh session only).
	if !isResume && len(msg.PinnedMessages) > 0 {
		sb.WriteString("## 页面聊天室置顶消息（重要背景/共识）\n")
		for _, m := range msg.PinnedMessages {
			sb.WriteString(fmt.Sprintf("- [置顶] %s: %s\n", m.Author, m.Text))
		}
		sb.WriteString("\n")
	}

	// 3. Recent chat messages (full on fresh session; delta since last seen message on resume).
	chatMsgs := msg.RecentMessages
	usedDelta := false
	if isResume {
		chatMsgs, usedDelta = filterDeltaMessages(msg.RecentMessages, prevState.LastSeenMessageID)
	}
	if len(chatMsgs) > 0 {
		if usedDelta {
			sb.WriteString("## 自上次对话以来的新增讨论\n")
		} else {
			sb.WriteString("## 页面聊天室最近讨论\n")
			if msg.OlderMessageCount > 0 {
				sb.WriteString(fmt.Sprintf("（更早还有 %d 条讨论，如需追溯请调用 list_page_chat 或 heinote chat-list %s）\n", msg.OlderMessageCount, msg.PageID))
			}
		}
		for _, m := range chatMsgs {
			meta := ""
			if m.QuotePreview != "" {
				meta += fmt.Sprintf(" [引用:%s]", m.QuotePreview)
			}
			if len(m.AttachmentNames) > 0 {
				meta += fmt.Sprintf(" [附件:%s]", strings.Join(m.AttachmentNames, ", "))
			}
			sb.WriteString(fmt.Sprintf("- %s%s: %s\n", m.Author, meta, m.Text))
		}
		sb.WriteString("\n")
	}

	// 4. High-priority direct contexts for THIS @mention (always included even on resume).
	if msg.Quote != nil {
		sb.WriteString("## 本次 @ 引用的页面段落\n")
		if msg.Quote.SectionTitle != "" {
			sb.WriteString(fmt.Sprintf("- 所在小节：%s\n", msg.Quote.SectionTitle))
		}
		if msg.Quote.Selected != "" {
			sb.WriteString(fmt.Sprintf("- 划选内容：%s\n", msg.Quote.Selected))
		}
		if msg.Quote.BlockText != "" && msg.Quote.BlockText != msg.Quote.Selected {
			sb.WriteString(fmt.Sprintf("- 所在完整段落：%s\n", msg.Quote.BlockText))
		} else if msg.Quote.Preview != "" && msg.Quote.Selected == "" {
			sb.WriteString(fmt.Sprintf("- 引用摘要：%s\n", msg.Quote.Preview))
		}
		if msg.Quote.Before != "" {
			sb.WriteString(fmt.Sprintf("- 上一段：%s\n", msg.Quote.Before))
		}
		if msg.Quote.After != "" {
			sb.WriteString(fmt.Sprintf("- 下一段：%s\n", msg.Quote.After))
		}
		sb.WriteString("\n")
	}

	if msg.ReplyTo != nil {
		sb.WriteString("## 本次 @ 回复的历史消息\n")
		sb.WriteString(fmt.Sprintf("- %s: %s\n\n", msg.ReplyTo.Author, msg.ReplyTo.Text))
	}

	if len(msg.MentionedPages) > 0 {
		sb.WriteString("## 消息中提及的其他页面摘要\n")
		for _, mp := range msg.MentionedPages {
			sb.WriteString(fmt.Sprintf("### %s（pageId: %s，类型: %s）\n%s", mp.Title, mp.ID, mp.Kind, mp.Excerpt))
			if mp.Truncated {
				sb.WriteString(fmt.Sprintf("\n[已截断：共 %d 字符，可用 read_page %s 查看全文]", mp.TotalChars, mp.ID))
			}
			sb.WriteString("\n\n")
		}
	}

	if len(msg.Attachments) > 0 {
		localByName := map[string]string{}
		for _, la := range localAttachments {
			localByName[la.Name] = la.Path
		}
		sb.WriteString("## 本次消息附带的附件\n")
		for _, att := range msg.Attachments {
			line := fmt.Sprintf("- %s（%s，%d 字节，下载接口：%s）", att.Name, att.Type, att.Size, att.DownloadURL)
			if lp := localByName[att.Name]; lp != "" {
				line += fmt.Sprintf(" [图片已缓存到本地并随多模态附带：%s]", lp)
			}
			sb.WriteString(line + "\n")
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
