package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var (
	errAgentSessionExpired   = errors.New("agent session expired or cannot be resumed")
	errAgentSteerUnsupported = errors.New("agent does not support mid-turn steer")
	errAgentSteerClosed      = errors.New("agent turn already finished")
)

type agentEventKind string

const (
	evSessionInit agentEventKind = "session_init"
	evThinking    agentEventKind = "thinking"
	evToolUse     agentEventKind = "tool_use"
	evTextDelta   agentEventKind = "text_delta"
	evError       agentEventKind = "error"
	evDone        agentEventKind = "done"
)

type agentEvent struct {
	Kind      agentEventKind
	SessionID string
	Text      string
	ToolName  string
	Err       string
}

type agentAttachment struct {
	Name     string
	MimeType string
	Path     string
	IsImage  bool
}

type agentRunRequest struct {
	Agent           DiscoveredAgent
	Prompt          string
	SystemPrompt    string
	SessionID       string
	WorkDir         string
	SiteURL         string
	MCPURL          string
	DelegatedToken  string
	AllowLocalTools bool
	Attachments     []agentAttachment
}

const (
	maxInlineImageBytes          = 4 * 1024 * 1024
	injectedHeiNoteMCPServerName = "heinote_space"
)

func isSupportedInlineImageMIME(mime string) bool {
	switch strings.ToLower(strings.TrimSpace(mime)) {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
		return true
	default:
		return false
	}
}

func readInlineImageBase64(att agentAttachment) (string, string, bool) {
	if !att.IsImage || att.Path == "" || !isSupportedInlineImageMIME(att.MimeType) {
		return "", "", false
	}
	st, err := os.Stat(att.Path)
	if err != nil || st.IsDir() || st.Size() == 0 || st.Size() > maxInlineImageBytes {
		return "", "", false
	}
	raw, err := os.ReadFile(att.Path)
	if err != nil {
		return "", "", false
	}
	return strings.ToLower(strings.TrimSpace(att.MimeType)), base64.StdEncoding.EncodeToString(raw), true
}

func buildACPPromptBlocks(text string, attachments []agentAttachment) []map[string]any {
	blocks := make([]map[string]any, 0, 1+len(attachments))
	for _, att := range attachments {
		if mime, data, ok := readInlineImageBase64(att); ok {
			blocks = append(blocks, map[string]any{
				"type":     "image",
				"mimeType": mime,
				"data":     data,
			})
		}
	}
	blocks = append(blocks, map[string]any{
		"type": "text",
		"text": text,
	})
	return blocks
}

func marshalClaudeUserFrame(text string, attachments []agentAttachment) ([]byte, error) {
	var blocks []map[string]any
	for _, att := range attachments {
		if mime, data, ok := readInlineImageBase64(att); ok {
			blocks = append(blocks, map[string]any{
				"type": "image",
				"source": map[string]any{
					"type":       "base64",
					"media_type": mime,
					"data":       data,
				},
			})
		}
	}
	var content any = text
	if len(blocks) > 0 {
		blocks = append(blocks, map[string]any{"type": "text", "text": text})
		content = blocks
	}
	b, err := json.Marshal(map[string]any{
		"type": "user",
		"message": map[string]any{
			"role":    "user",
			"content": content,
		},
	})
	if err != nil {
		return nil, err
	}
	return append(b, '\n'), nil
}

func buildCodexUserInput(text string, attachments []agentAttachment) []map[string]any {
	items := make([]map[string]any, 0, 1+len(attachments))
	for _, att := range attachments {
		if att.IsImage && att.Path != "" && isSupportedInlineImageMIME(att.MimeType) {
			items = append(items, map[string]any{
				"type": "localImage",
				"path": att.Path,
			})
		}
	}
	items = append(items, map[string]any{
		"type": "text",
		"text": text,
	})
	return items
}

type agentRunHandle interface {
	Events() <-chan agentEvent
	Steer(ctx context.Context, text string) error
}

// sanitizeAgentEnv strips nested-CLI guard vars (e.g. CLAUDECODE), avoids
// clobbering system NO_PROXY, and injects the per-run HeiNote scoped credentials.
func sanitizeAgentEnv(req agentRunRequest) []string {
	stripKeys := map[string]bool{
		"CLAUDECODE":          true,
		"CLAUDE_CODE_SESSION": true,
		"HEINOTE_TOKEN":       true,
		"HEINOTE_URL":         true,
		"HEINOTE_AGENT":       true,
		"HEINOTE_INSTANCE":    true,
	}
	raw := os.Environ()
	env := make([]string, 0, len(raw)+4)
	for _, kv := range raw {
		eq := strings.IndexByte(kv, '=')
		if eq <= 0 {
			continue
		}
		k := kv[:eq]
		v := kv[eq+1:]
		if stripKeys[strings.ToUpper(k)] {
			continue
		}
		if strings.EqualFold(k, "NO_PROXY") && strings.TrimSpace(v) == "" {
			continue
		}
		env = append(env, kv)
	}
	if req.SiteURL != "" {
		env = append(env, "HEINOTE_URL="+req.SiteURL)
	}
	if req.DelegatedToken != "" {
		env = append(env, "HEINOTE_TOKEN="+req.DelegatedToken)
	}
	return env
}

func ensureWorkDir(dir string) string {
	d := strings.TrimSpace(dir)
	if d == "" {
		d = filepath.Join(configDirPath(), "agent-workdir")
	}
	if abs, err := filepath.Abs(d); err == nil {
		d = abs
	}
	_ = os.MkdirAll(d, 0o700)
	return d
}

func launchLocalAgent(ctx context.Context, req agentRunRequest) (agentRunHandle, error) {
	switch req.Agent.Protocol {
	case protoClaudeStreamJSON:
		return runClaudeStreamJSON(ctx, req)
	case protoCodexAppServer:
		return runCodexAppServer(ctx, req)
	default:
		return runACPAgent(ctx, req)
	}
}

// ── 1. Unified ACP (Agent Client Protocol) Runner ───────────────────────────

type acpHandle struct {
	ctx     context.Context
	events  <-chan agentEvent
	conn    *jsonrpcConn
	sessID  string
	mu      sync.Mutex
	closed  bool
	pending int
	first   error
	allDone chan struct{}
}

func (h *acpHandle) Events() <-chan agentEvent { return h.events }

func (h *acpHandle) Steer(_ context.Context, _ string) error {
	return errAgentSteerUnsupported
}

func buildACPPermissionResponse(params json.RawMessage, allowLocalTools bool) map[string]any {
	var p struct {
		ToolCall struct {
			Title string `json:"title"`
			Kind  string `json:"kind"`
		} `json:"toolCall"`
		Options []struct {
			OptionID string `json:"optionId"`
			Kind     string `json:"kind"`
		} `json:"options"`
	}
	_ = json.Unmarshal(params, &p)

	titleLower := strings.ToLower(p.ToolCall.Title + " " + p.ToolCall.Kind)
	isSafeHeiNoteOrRead := strings.Contains(titleLower, "heinote") ||
		strings.Contains(titleLower, "read") ||
		strings.Contains(titleLower, "search") ||
		strings.Contains(titleLower, "list") ||
		strings.Contains(titleLower, "fetch")

	shouldAllow := allowLocalTools || isSafeHeiNoteOrRead
	chosen := ""
	if shouldAllow {
		for _, opt := range p.Options {
			if opt.Kind == "allow_once" || opt.Kind == "allow_always" {
				chosen = opt.OptionID
				break
			}
		}
		if chosen == "" && len(p.Options) > 0 {
			chosen = p.Options[0].OptionID
		}
	} else {
		for _, opt := range p.Options {
			if opt.Kind == "reject_once" || opt.Kind == "reject_always" {
				chosen = opt.OptionID
				break
			}
		}
	}

	if chosen != "" {
		return map[string]any{
			"outcome": map[string]any{
				"outcome":  "selected",
				"optionId": chosen,
			},
		}
	}
	return map[string]any{
		"outcome": map[string]any{"outcome": "cancelled"},
	}
}

func runACPAgent(ctx context.Context, req agentRunRequest) (agentRunHandle, error) {
	cwd := ensureWorkDir(req.WorkDir)
	env := sanitizeAgentEnv(req)

	eventsCh := make(chan agentEvent, 64)
	var (
		activeSessionID string
		sessionMu       sync.RWMutex
		readyForUpdates atomic.Bool
		connRef         atomic.Pointer[jsonrpcConn]
	)

	emit := func(ev agentEvent) {
		select {
		case eventsCh <- ev:
		case <-ctx.Done():
		}
	}

	conn, err := startJSONRPCConn(ctx, req.Agent.BinaryPath, req.Agent.Args, cwd, env, jsonrpcHandlers{
		OnServerRequest: func(id json.RawMessage, method string, params json.RawMessage) {
			c := connRef.Load()
			if c == nil {
				return
			}
			if method == "session/request_permission" {
				_ = c.ReplyResult(id, buildACPPermissionResponse(params, req.AllowLocalTools))
				return
			}
			_ = c.ReplyError(id, -32601, fmt.Sprintf("unsupported client method: %s", method))
		},
		OnNotification: func(method string, params json.RawMessage) bool {
			// Some ACP servers emit permission prompts as notifications without id.
			if method == "session/request_permission" {
				return false
			}
			if method != "session/update" {
				return false
			}
			// Guard against historical replay emitted during session/load before prompt starts.
			if !readyForUpdates.Load() {
				return false
			}
			sessionMu.RLock()
			wantSID := activeSessionID
			sessionMu.RUnlock()
			handleACPUpdate(params, wantSID, emit)
			return false
		},
	})
	if err != nil {
		return nil, err
	}
	connRef.Store(conn)

	// 1. Handshake: initialize.
	initCtx, initCancel := context.WithTimeout(ctx, 20*time.Second)
	initRaw, err := conn.Call(initCtx, "initialize", map[string]any{
		"protocolVersion":    1,
		"clientCapabilities": map[string]any{},
		"clientInfo": map[string]any{
			"name":    "heinote",
			"version": Version,
		},
	})
	initCancel()
	if err != nil {
		conn.Close()
		conn.WaitReader()
		return nil, fmt.Errorf("acp initialize: %w", err)
	}

	var initResp struct {
		AgentCapabilities struct {
			LoadSession         bool `json:"loadSession"`
			SessionCapabilities struct {
				Resume any `json:"resume"`
			} `json:"sessionCapabilities"`
		} `json:"agentCapabilities"`
	}
	_ = json.Unmarshal(initRaw, &initResp)

	// Inject HeiNote MCP server with ephemeral scoped Bearer token so the agent can
	// read/edit pages in the current space with zero manual MCP setup.
	mcpServers := []any{}
	if req.MCPURL != "" && req.DelegatedToken != "" {
		mcpServers = append(mcpServers, map[string]any{
			"name": "heinote",
			"type": "http",
			"url":  req.MCPURL,
			"headers": []map[string]string{
				{"name": "Authorization", "value": "Bearer " + req.DelegatedToken},
			},
		})
	}

	// 2. Open or resume ACP session.
	var sessResp struct {
		SessionID string `json:"sessionId"`
	}
	sessCtx, sessCancel := context.WithTimeout(ctx, 20*time.Second)
	if req.SessionID != "" {
		method := "session/load"
		if !initResp.AgentCapabilities.LoadSession && initResp.AgentCapabilities.SessionCapabilities.Resume != nil {
			method = "session/resume"
		}
		raw, loadErr := conn.Call(sessCtx, method, map[string]any{
			"sessionId":  req.SessionID,
			"cwd":        cwd,
			"mcpServers": mcpServers,
		})
		sessCancel()
		if loadErr != nil {
			conn.Close()
			conn.WaitReader()
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, fmt.Errorf("%w: %v", errAgentSessionExpired, loadErr)
		}
		_ = json.Unmarshal(raw, &sessResp)
		if sessResp.SessionID == "" {
			sessResp.SessionID = req.SessionID
		}
	} else {
		raw, newErr := conn.Call(sessCtx, "session/new", map[string]any{
			"cwd":        cwd,
			"mcpServers": mcpServers,
		})
		sessCancel()
		if newErr != nil {
			conn.Close()
			conn.WaitReader()
			return nil, fmt.Errorf("acp session/new: %w", newErr)
		}
		_ = json.Unmarshal(raw, &sessResp)
	}
	if sessResp.SessionID == "" {
		conn.Close()
		conn.WaitReader()
		return nil, errors.New("acp session/new 未返回 sessionId")
	}

	sessionMu.Lock()
	activeSessionID = sessResp.SessionID
	sessionMu.Unlock()
	emit(agentEvent{Kind: evSessionInit, SessionID: sessResp.SessionID})

	// Open update gate right before sending prompt (after any session/load replay).
	readyForUpdates.Store(true)

	fullPrompt := req.Prompt
	if strings.TrimSpace(req.SystemPrompt) != "" && req.SessionID == "" {
		fullPrompt = "<system>\n" + req.SystemPrompt + "\n</system>\n\n" + req.Prompt
	}

	h := &acpHandle{
		ctx:     ctx,
		events:  eventsCh,
		conn:    conn,
		sessID:  sessResp.SessionID,
		allDone: make(chan struct{}),
	}

	go func() {
		defer close(eventsCh)
		defer func() {
			conn.Close()
			conn.WaitReader()
		}()

		ch, cleanup, startErr := conn.StartCall("session/prompt", map[string]any{
			"sessionId": sessResp.SessionID,
			"prompt":    buildACPPromptBlocks(fullPrompt, req.Attachments),
		})
		if startErr != nil {
			emit(agentEvent{Kind: evError, Err: startErr.Error()})
			emit(agentEvent{Kind: evDone})
			return
		}

		select {
		case res := <-ch:
			if res.Err != "" {
				emit(agentEvent{Kind: evError, Err: res.Err})
			}
		case <-ctx.Done():
			cleanup()
			_ = conn.Notify("session/cancel", map[string]any{"sessionId": sessResp.SessionID})
			emit(agentEvent{Kind: evError, Err: "已取消执行"})
		}
		emit(agentEvent{Kind: evDone})
	}()

	return h, nil
}

func handleACPUpdate(params json.RawMessage, wantSID string, emit func(agentEvent)) {
	var env struct {
		SessionID string `json:"sessionId"`
		Update    struct {
			SessionUpdate string `json:"sessionUpdate"`
			Title         string `json:"title"`
			Kind          string `json:"kind"`
			Content       *struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
		} `json:"update"`
	}
	if err := json.Unmarshal(params, &env); err != nil {
		return
	}
	if wantSID != "" && env.SessionID != "" && env.SessionID != wantSID {
		return
	}
	u := env.Update
	switch u.SessionUpdate {
	case "agent_message_chunk":
		if u.Content != nil && u.Content.Text != "" {
			emit(agentEvent{Kind: evTextDelta, Text: u.Content.Text})
		}
	case "agent_thought_chunk":
		if u.Content != nil && u.Content.Text != "" {
			emit(agentEvent{Kind: evThinking, Text: u.Content.Text})
		}
	case "tool_call", "tool_call_update":
		name := strings.TrimSpace(u.Title)
		if name == "" {
			name = strings.TrimSpace(u.Kind)
		}
		if name != "" {
			emit(agentEvent{Kind: evToolUse, ToolName: name})
		}
	}
}

// ── 2. Claude Code Native Bidirectional stream-json Runner ──────────────────

type claudeStreamHandle struct {
	events <-chan agentEvent
	mu     sync.Mutex
	stdin  io.WriteCloser
	closed bool
}

func (h *claudeStreamHandle) Events() <-chan agentEvent { return h.events }

func (h *claudeStreamHandle) steerWithAttachments(ctx context.Context, text string, attachments []agentAttachment) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	frame, err := marshalClaudeUserFrame(text, attachments)
	if err != nil {
		return err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed || h.stdin == nil {
		return errAgentSteerClosed
	}
	_, err = h.stdin.Write(frame)
	return err
}

func (h *claudeStreamHandle) Steer(ctx context.Context, text string) error {
	return h.steerWithAttachments(ctx, text, nil)
}

func (h *claudeStreamHandle) closeStdin() {
	h.mu.Lock()
	if !h.closed {
		h.closed = true
		if h.stdin != nil {
			_ = h.stdin.Close()
		}
	}
	h.mu.Unlock()
}

func writeClaudeMCPConfigFile(mcpURL, token string) (string, func(), error) {
	if mcpURL == "" || token == "" {
		return "", func() {}, nil
	}
	payload, err := json.Marshal(map[string]any{
		"mcpServers": map[string]any{
			injectedHeiNoteMCPServerName: map[string]any{
				"type": "http",
				"url":  mcpURL,
				"headers": map[string]string{
					"Authorization": "Bearer " + token,
				},
			},
		},
	})
	if err != nil {
		return "", func() {}, err
	}
	f, err := os.CreateTemp("", "heinote-claude-mcp-*.json")
	if err != nil {
		return "", func() {}, err
	}
	path := f.Name()
	_ = f.Chmod(0o600)
	if _, err := f.Write(payload); err != nil {
		_ = f.Close()
		_ = os.Remove(path)
		return "", func() {}, err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(path)
		return "", func() {}, err
	}
	return path, func() { _ = os.Remove(path) }, nil
}

func buildClaudeStreamArgs(req agentRunRequest, mcpConfigPath string) []string {
	args := []string{
		"-p",
		"--input-format", "stream-json",
		"--output-format", "stream-json",
		"--include-partial-messages",
		"--verbose",
	}
	if mcpConfigPath != "" {
		args = append(args, "--mcp-config", mcpConfigPath)
	}
	if req.AllowLocalTools {
		args = append(args, "--permission-mode", "bypassPermissions")
	} else if mcpConfigPath != "" {
		args = append(args, "--allowedTools", "mcp__"+injectedHeiNoteMCPServerName+"__*")
	}
	if req.SessionID != "" {
		args = append(args, "--resume", req.SessionID)
	}
	if strings.TrimSpace(req.SystemPrompt) != "" && req.SessionID == "" {
		args = append(args, "--append-system-prompt", req.SystemPrompt)
	}
	return args
}

func runClaudeStreamJSON(ctx context.Context, req agentRunRequest) (agentRunHandle, error) {
	cwd := ensureWorkDir(req.WorkDir)
	env := sanitizeAgentEnv(req)

	mcpConfigPath, cleanupMCP, err := writeClaudeMCPConfigFile(req.MCPURL, req.DelegatedToken)
	if err != nil {
		// Non-fatal: fall back to env vars if temp file creation fails.
		mcpConfigPath = ""
		cleanupMCP = func() {}
	}
	args := buildClaudeStreamArgs(req, mcpConfigPath)

	cmd := exec.Command(req.Agent.BinaryPath, args...)
	configureAgentCmd(cmd)
	cmd.Dir = cwd
	cmd.Env = env

	stdin, err := cmd.StdinPipe()
	if err != nil {
		cleanupMCP()
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		cleanupMCP()
		return nil, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		cleanupMCP()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		cleanupMCP()
		return nil, err
	}

	eventsCh := make(chan agentEvent, 64)
	handle := &claudeStreamHandle{events: eventsCh, stdin: stdin}

	// Send initial prompt frame immediately (with inline base64 images if present).
	if err := handle.steerWithAttachments(ctx, req.Prompt, req.Attachments); err != nil {
		handle.closeStdin()
		killAgentProcessTree(cmd)
		cleanupMCP()
		return nil, err
	}

	var stderrBuf bytes.Buffer
	var stderrMu sync.Mutex
	go func() {
		raw, _ := io.ReadAll(io.LimitReader(stderr, 8192))
		stderrMu.Lock()
		stderrBuf.Write(raw)
		stderrMu.Unlock()
	}()

	stopWatch := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			handle.closeStdin()
			killAgentProcessTree(cmd)
		case <-stopWatch:
		}
	}()

	go func() {
		defer close(eventsCh)
		defer close(stopWatch)
		defer cleanupMCP()

		emit := func(ev agentEvent) {
			select {
			case eventsCh <- ev:
			case <-ctx.Done():
			}
		}

		br := bufio.NewReaderSize(stdout, 64*1024)
		sawDelta := false
		sawError := false
		for {
			line, rerr := readLineUnlimited(br)
			if len(line) > 0 {
				trimmed := bytes.TrimSpace(line)
				if len(trimmed) > 0 && trimmed[0] == '{' {
					var frame struct {
						Type      string `json:"type"`
						Subtype   string `json:"subtype"`
						SessionID string `json:"session_id"`
						Result    string `json:"result"`
						IsError   bool   `json:"is_error"`
						Event     *struct {
							Type  string `json:"type"`
							Delta *struct {
								Type     string `json:"type"`
								Text     string `json:"text"`
								Thinking string `json:"thinking"`
							} `json:"delta"`
							ContentBlock *struct {
								Type string `json:"type"`
								Name string `json:"name"`
							} `json:"content_block"`
						} `json:"event"`
						Message *struct {
							Content []struct {
								Type string `json:"type"`
								Text string `json:"text"`
								Name string `json:"name"`
							} `json:"content"`
						} `json:"message"`
					}
					if json.Unmarshal(trimmed, &frame) == nil {
						switch frame.Type {
						case "system":
							if frame.SessionID != "" {
								emit(agentEvent{Kind: evSessionInit, SessionID: frame.SessionID})
							}
						case "stream_event":
							if frame.Event != nil {
								if frame.Event.Delta != nil {
									if frame.Event.Delta.Type == "text_delta" && frame.Event.Delta.Text != "" {
										sawDelta = true
										emit(agentEvent{Kind: evTextDelta, Text: frame.Event.Delta.Text})
									} else if frame.Event.Delta.Type == "thinking_delta" && frame.Event.Delta.Thinking != "" {
										emit(agentEvent{Kind: evThinking, Text: frame.Event.Delta.Thinking})
									}
								}
								if frame.Event.Type == "content_block_start" && frame.Event.ContentBlock != nil && frame.Event.ContentBlock.Type == "tool_use" {
									emit(agentEvent{Kind: evToolUse, ToolName: frame.Event.ContentBlock.Name})
								}
							}
						case "assistant":
							if !sawDelta && frame.Message != nil {
								for _, blk := range frame.Message.Content {
									if blk.Type == "text" && blk.Text != "" {
										emit(agentEvent{Kind: evTextDelta, Text: blk.Text})
									} else if blk.Type == "tool_use" && blk.Name != "" {
										emit(agentEvent{Kind: evToolUse, ToolName: blk.Name})
									}
								}
							}
						case "result":
							if frame.SessionID != "" {
								emit(agentEvent{Kind: evSessionInit, SessionID: frame.SessionID})
							}
							if frame.IsError {
								sawError = true
								msg := strings.TrimSpace(frame.Result)
								if msg == "" {
									msg = "Claude Code 执行返回错误"
								}
								emit(agentEvent{Kind: evError, Err: msg})
							} else if !sawDelta && strings.TrimSpace(frame.Result) != "" {
								emit(agentEvent{Kind: evTextDelta, Text: frame.Result})
							}
							// Close stdin cleanly so Claude exits promptly once turn finishes.
							handle.closeStdin()
						}
					}
				}
			}
			if rerr != nil {
				break
			}
		}

		waitErr := cmd.Wait()
		if ctx.Err() != nil {
			emit(agentEvent{Kind: evError, Err: "已取消执行"})
		} else if waitErr != nil && !sawError {
			stderrMu.Lock()
			tail := strings.TrimSpace(stderrBuf.String())
			stderrMu.Unlock()
			msg := waitErr.Error()
			if tail != "" {
				msg += ": " + tail
			}
			emit(agentEvent{Kind: evError, Err: msg})
		}
		emit(agentEvent{Kind: evDone})
	}()

	return handle, nil
}

// ── 3. Codex CLI Native `codex app-server --stdio` Runner ───────────────────

type codexHandle struct {
	events       <-chan agentEvent
	conn         *jsonrpcConn
	mu           sync.Mutex
	threadID     string
	activeTurnID string
}

func (h *codexHandle) Events() <-chan agentEvent { return h.events }

func (h *codexHandle) Steer(ctx context.Context, text string) error {
	h.mu.Lock()
	tid := h.threadID
	turnID := h.activeTurnID
	h.mu.Unlock()
	if tid == "" || turnID == "" {
		return errAgentSteerClosed
	}
	steerCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, err := h.conn.Call(steerCtx, "turn/steer", map[string]any{
		"threadId":       tid,
		"expectedTurnId": turnID,
		"input":          []map[string]any{{"type": "text", "text": text}},
	})
	return err
}

func buildCodexAppServerArgs(req agentRunRequest) []string {
	args := []string{"app-server", "--stdio"}
	if req.MCPURL != "" && req.DelegatedToken != "" {
		// Use a dedicated MCP server name (`heinote_space`) so we never collide with a user's
		// pre-existing stdio `[mcp_servers.heinote]` entry in ~/.codex/config.toml.
		// Token is sourced from HEINOTE_TOKEN env var (never leaked in CLI argv).
		override := fmt.Sprintf(
			"mcp_servers.%s={url=%s, bearer_token_env_var=\"HEINOTE_TOKEN\", enabled=true}",
			injectedHeiNoteMCPServerName,
			strconv.Quote(req.MCPURL),
		)
		args = append(args, "-c", override)
	}
	if req.AllowLocalTools {
		args = append(args, "-c", "sandbox_workspace_write.network_access=true")
	}
	return args
}

func buildCodexSandboxPolicy(allowLocalTools bool) map[string]any {
	if allowLocalTools {
		return map[string]any{
			"type":          "workspaceWrite",
			"networkAccess": true,
		}
	}
	return map[string]any{
		"type":          "readOnly",
		"networkAccess": true,
	}
}

func isSafeHeiNoteCommand(cmd string) bool {
	trimmed := strings.TrimSpace(cmd)
	if trimmed == "" {
		return false
	}
	if strings.ContainsAny(trimmed, ";&|`\n\r<>") {
		return false
	}
	fields := strings.Fields(trimmed)
	if len(fields) == 0 {
		return false
	}
	exe := strings.ReplaceAll(strings.Trim(fields[0], `"'`), "\\", "/")
	base := strings.ToLower(filepath.Base(exe))
	return base == "heinote" || base == "heinote.exe"
}

func buildCodexApprovalResponse(_ string, params json.RawMessage, allowLocalTools bool) map[string]any {
	if allowLocalTools {
		return map[string]any{"decision": "accept"}
	}
	var p struct {
		Command    string `json:"command"`
		ServerName string `json:"serverName"`
		Server     string `json:"server"`
	}
	_ = json.Unmarshal(params, &p)
	srv := strings.ToLower(strings.TrimSpace(p.ServerName))
	if srv == "" {
		srv = strings.ToLower(strings.TrimSpace(p.Server))
	}
	if srv == injectedHeiNoteMCPServerName || srv == "heinote" || isSafeHeiNoteCommand(p.Command) {
		return map[string]any{"decision": "accept"}
	}
	return map[string]any{"decision": "decline"}
}

func runCodexAppServer(ctx context.Context, req agentRunRequest) (agentRunHandle, error) {
	cwd := ensureWorkDir(req.WorkDir)
	env := sanitizeAgentEnv(req)

	eventsCh := make(chan agentEvent, 64)
	handle := &codexHandle{events: eventsCh}

	var (
		sawError    atomic.Bool
		sawTurnDone atomic.Bool
		connRef     atomic.Pointer[jsonrpcConn]
	)
	emit := func(ev agentEvent) {
		if ev.Kind == evError {
			sawError.Store(true)
		}
		select {
		case eventsCh <- ev:
		case <-ctx.Done():
		}
	}

	codexArgs := buildCodexAppServerArgs(req)
	conn, err := startJSONRPCConn(ctx, req.Agent.BinaryPath, codexArgs, cwd, env, jsonrpcHandlers{
		OnServerRequest: func(id json.RawMessage, method string, params json.RawMessage) {
			if c := connRef.Load(); c != nil {
				_ = c.ReplyResult(id, buildCodexApprovalResponse(method, params, req.AllowLocalTools))
			}
		},
		OnNotification: func(method string, params json.RawMessage) bool {
			switch method {
			case "turn/started":
				var ts struct {
					ThreadID string `json:"threadId"`
					Turn     struct {
						ID string `json:"id"`
					} `json:"turn"`
				}
				if json.Unmarshal(params, &ts) == nil && ts.Turn.ID != "" {
					handle.mu.Lock()
					if ts.ThreadID != "" {
						handle.threadID = ts.ThreadID
					}
					handle.activeTurnID = ts.Turn.ID
					handle.mu.Unlock()
				}
			case "item/agentMessage/delta":
				var d struct {
					Delta string `json:"delta"`
				}
				if json.Unmarshal(params, &d) == nil && d.Delta != "" {
					emit(agentEvent{Kind: evTextDelta, Text: d.Delta})
				}
			case "item/reasoning/summaryTextDelta", "item/reasoning/textDelta":
				var d struct {
					Delta string `json:"delta"`
				}
				if json.Unmarshal(params, &d) == nil && d.Delta != "" {
					emit(agentEvent{Kind: evThinking, Text: d.Delta})
				}
			case "item/started":
				var it struct {
					Item struct {
						Type    string `json:"type"`
						Command string `json:"command"`
						Tool    string `json:"tool"`
					} `json:"item"`
				}
				if json.Unmarshal(params, &it) == nil {
					name := it.Item.Tool
					if name == "" {
						name = it.Item.Type
					}
					if name != "" && name != "agentMessage" && name != "reasoning" {
						emit(agentEvent{Kind: evToolUse, ToolName: name})
					}
				}
			case "turn/completed":
				sawTurnDone.Store(true)
				handle.mu.Lock()
				handle.activeTurnID = ""
				handle.mu.Unlock()
				var tc struct {
					Turn struct {
						Status string `json:"status"`
						Error  *struct {
							Message string `json:"message"`
						} `json:"error"`
					} `json:"turn"`
				}
				if json.Unmarshal(params, &tc) == nil && tc.Turn.Status == "failed" {
					msg := "Codex 执行失败"
					if tc.Turn.Error != nil && tc.Turn.Error.Message != "" {
						msg = tc.Turn.Error.Message
					}
					emit(agentEvent{Kind: evError, Err: msg})
				}
				return true
			}
			return false
		},
		OnExit: func(waitErr error) {
			defer close(eventsCh)
			if ctx.Err() != nil {
				emit(agentEvent{Kind: evError, Err: "已取消执行"})
				emit(agentEvent{Kind: evDone})
				return
			}
			if waitErr != nil && !sawError.Load() && !sawTurnDone.Load() {
				msg := waitErr.Error()
				if c := connRef.Load(); c != nil {
					if tail := c.StderrTail(); tail != "" {
						msg = msg + ": " + tail
					}
				}
				emit(agentEvent{Kind: evError, Err: msg})
			}
			emit(agentEvent{Kind: evDone})
		},
	})
	if err != nil {
		return nil, err
	}
	connRef.Store(conn)
	handle.conn = conn

	initCtx, initCancel := context.WithTimeout(ctx, 15*time.Second)
	_, err = conn.Call(initCtx, "initialize", map[string]any{
		"clientInfo": map[string]any{"name": "heinote", "version": Version},
	})
	initCancel()
	if err != nil {
		conn.Close()
		conn.WaitReader()
		return nil, fmt.Errorf("codex initialize: %w", err)
	}
	_ = conn.Notify("initialized", map[string]any{})

	sandbox := "read-only"
	approval := "never"
	if req.AllowLocalTools {
		sandbox = "workspace-write"
	}

	var threadID string
	threadCtx, threadCancel := context.WithTimeout(ctx, 15*time.Second)
	if req.SessionID != "" {
		raw, rerr := conn.Call(threadCtx, "thread/resume", map[string]any{
			"threadId":       req.SessionID,
			"cwd":            cwd,
			"sandbox":        sandbox,
			"approvalPolicy": approval,
		})
		threadCancel()
		if rerr != nil {
			conn.Close()
			conn.WaitReader()
			return nil, fmt.Errorf("%w: %v", errAgentSessionExpired, rerr)
		}
		var tr struct {
			Thread struct {
				ID string `json:"id"`
			} `json:"thread"`
		}
		_ = json.Unmarshal(raw, &tr)
		threadID = tr.Thread.ID
		if threadID == "" {
			threadID = req.SessionID
		}
	} else {
		raw, serr := conn.Call(threadCtx, "thread/start", map[string]any{
			"cwd":            cwd,
			"sandbox":        sandbox,
			"approvalPolicy": approval,
		})
		threadCancel()
		if serr != nil {
			conn.Close()
			conn.WaitReader()
			return nil, fmt.Errorf("codex thread/start: %w", serr)
		}
		var ts struct {
			Thread struct {
				ID string `json:"id"`
			} `json:"thread"`
		}
		_ = json.Unmarshal(raw, &ts)
		threadID = ts.Thread.ID
	}
	if threadID == "" {
		conn.Close()
		conn.WaitReader()
		return nil, errors.New("codex 未返回 threadId")
	}

	handle.mu.Lock()
	handle.threadID = threadID
	handle.mu.Unlock()
	emit(agentEvent{Kind: evSessionInit, SessionID: threadID})

	fullPrompt := req.Prompt
	if strings.TrimSpace(req.SystemPrompt) != "" && req.SessionID == "" {
		fullPrompt = "<system>\n" + req.SystemPrompt + "\n</system>\n\n" + req.Prompt
	}

	turnParams := map[string]any{
		"threadId":      threadID,
		"input":         buildCodexUserInput(fullPrompt, req.Attachments),
		"sandboxPolicy": buildCodexSandboxPolicy(req.AllowLocalTools),
	}
	turnCtx, turnCancel := context.WithTimeout(ctx, 15*time.Second)
	_, err = conn.Call(turnCtx, "turn/start", turnParams)
	turnCancel()
	if err != nil && ctx.Err() == nil && strings.Contains(strings.ToLower(err.Error()), "sandbox") {
		// Backward-compatibility fallback for older Codex CLI builds that reject readOnly.networkAccess.
		delete(turnParams, "sandboxPolicy")
		retryCtx, retryCancel := context.WithTimeout(ctx, 15*time.Second)
		_, err = conn.Call(retryCtx, "turn/start", turnParams)
		retryCancel()
	}
	if err != nil {
		conn.Close()
		conn.WaitReader()
		return nil, fmt.Errorf("codex turn/start: %w", err)
	}

	return handle, nil
}
