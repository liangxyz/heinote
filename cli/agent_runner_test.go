package main

import (
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestACPRunnerEndToEndAndReplaySuppression(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell mock script test runs on unix")
	}
	dir := t.TempDir()
	script := filepath.Join(dir, "mock-acp.sh")
	body := `#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}\n' "$id"
      ;;
    *'"method":"session/new"'*)
      # Verify HeiNote MCP server was injected with Bearer token (JSON map keys are sorted alphabetically)
      case "$line" in
        *'"name":"heinote"'*)
          case "$line" in
            *'"Bearer hnd_test_secret"'*)
              printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"acp-sess-1"}}\n' "$id"
              ;;
            *)
              printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"missing bearer token in injected mcp"}}\n' "$id"
              ;;
          esac
          ;;
        *)
          printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"missing injected heinote mcp"}}\n' "$id"
          ;;
      esac
      ;;
    *'"method":"session/load"'*)
      # Emit historical replay chunk that MUST be suppressed by readyForUpdates gate
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"acp-sess-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"REPLAY_MUST_IGNORE"}}}}\n'
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"acp-sess-1"}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*)
      # Send permission request for dangerous shell (should be rejected in safe mode)
      printf '{"jsonrpc":"2.0","id":99,"method":"session/request_permission","params":{"toolCall":{"title":"bash rm -rf"},"options":[{"optionId":"allow-1","kind":"allow_once"},{"optionId":"deny-1","kind":"reject_once"}]}}\n'
      IFS= read -r permResp
      case "$permResp" in
        *'"optionId":"deny-1"'*)
          printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"acp-sess-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"SAFE_OK"}}}}\n'
          printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
          ;;
        *)
          printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"expected deny-1 in safe mode"}}\n' "$id"
          ;;
      esac
      ;;
  esac
done
`
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// 1. Fresh session/new verifies MCP injection + safe permission rejection
	h, err := launchLocalAgent(ctx, agentRunRequest{
		Agent: DiscoveredAgent{
			Key:        "mock-acp",
			Name:       "Mock ACP",
			Protocol:   protoACP,
			BinaryPath: script,
		},
		Prompt:          "hello",
		WorkDir:         dir,
		MCPURL:          "http://127.0.0.1:3000/mcp",
		DelegatedToken:  "hnd_test_secret",
		AllowLocalTools: false,
	})
	if err != nil {
		t.Fatalf("launchLocalAgent(new) failed: %v", err)
	}
	var gotSess, gotText, gotErr string
	for ev := range h.Events() {
		switch ev.Kind {
		case evSessionInit:
			gotSess = ev.SessionID
		case evTextDelta:
			gotText += ev.Text
		case evError:
			gotErr = ev.Err
		}
	}
	if gotErr != "" {
		t.Fatalf("unexpected ACP error: %s", gotErr)
	}
	if gotSess != "acp-sess-1" || gotText != "SAFE_OK" {
		t.Fatalf("expected session=acp-sess-1 text=SAFE_OK, got session=%q text=%q", gotSess, gotText)
	}

	// 2. Resumed session/load MUST suppress historical replay chunks
	h2, err := launchLocalAgent(ctx, agentRunRequest{
		Agent: DiscoveredAgent{
			Key:        "mock-acp",
			Name:       "Mock ACP",
			Protocol:   protoACP,
			BinaryPath: script,
		},
		Prompt:          "follow up",
		SessionID:       "acp-sess-1",
		WorkDir:         dir,
		MCPURL:          "http://127.0.0.1:3000/mcp",
		DelegatedToken:  "hnd_test_secret",
		AllowLocalTools: false,
	})
	if err != nil {
		t.Fatalf("launchLocalAgent(resume) failed: %v", err)
	}
	var resumedText string
	for ev := range h2.Events() {
		if ev.Kind == evTextDelta {
			resumedText += ev.Text
		} else if ev.Kind == evError {
			t.Fatalf("unexpected resume error: %s", ev.Err)
		}
	}
	if strings.Contains(resumedText, "REPLAY_MUST_IGNORE") || resumedText != "SAFE_OK" {
		t.Fatalf("replay suppression failed, got %q", resumedText)
	}
}

func TestWebSocketClientRoundTrip(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tok_123" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		key := r.Header.Get("Sec-WebSocket-Key")
		sum := sha1.Sum([]byte(key + wsGUID))
		accept := base64.StdEncoding.EncodeToString(sum[:])

		hj, ok := w.(http.Hijacker)
		if !ok {
			t.Errorf("no hijacker")
			return
		}
		conn, rw, err := hj.Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		fmt.Fprintf(rw, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", accept)
		_ = rw.Flush()

		// Read one masked text frame from client.
		var hdr [2]byte
		if _, err := io.ReadFull(rw, hdr[:]); err != nil {
			return
		}
		n := int(hdr[1] & 0x7F)
		var mask [4]byte
		_, _ = io.ReadFull(rw, mask[:])
		payload := make([]byte, n)
		_, _ = io.ReadFull(rw, payload)
		for i := range payload {
			payload[i] ^= mask[i&3]
		}
		// Echo back unmasked text frame.
		resp := append([]byte{0x81, byte(len(payload))}, payload...)
		_, _ = conn.Write(resp)
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	h := http.Header{}
	h.Set("Authorization", "Bearer tok_123")
	wsURL := strings.Replace(srv.URL, "http://", "ws://", 1)
	ws, err := dialWebSocket(ctx, wsURL, h)
	if err != nil {
		t.Fatalf("dialWebSocket failed: %v", err)
	}
	defer ws.Close()

	want := map[string]any{"type": "hello", "ok": true}
	if err := ws.WriteJSON(want); err != nil {
		t.Fatalf("WriteJSON failed: %v", err)
	}
	raw, err := ws.ReadMessage()
	if err != nil {
		t.Fatalf("ReadMessage failed: %v", err)
	}
	var got map[string]any
	if err := json.Unmarshal(raw, &got); err != nil || got["type"] != "hello" {
		t.Fatalf("unexpected echo payload: %s", string(raw))
	}
}

func TestScanCustomACPAgent(t *testing.T) {
	dir := t.TempDir()
	fakeBin := filepath.Join(dir, "my-acp-bot")
	if runtime.GOOS == "windows" {
		fakeBin += ".exe"
	}
	if err := os.WriteFile(fakeBin, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	cfg := &LocalAgentsConfig{
		CustomAgents: []CustomAgentEntry{
			{Key: "my-bot", Name: "My ACP Bot", Command: fakeBin, Args: []string{"--acp"}},
		},
	}
	found := scanLocalAgents(cfg, []string{"my-bot"})
	if len(found) != 1 || found[0].Key != "my-bot" || found[0].Protocol != protoACP {
		t.Fatalf("expected custom ACP agent, got %#v", found)
	}
}

func TestBuildLocalAgentPromptsFreshAndResumeDelta(t *testing.T) {
	msg := runnerRunStartMsg{
		RunID:             "run_1",
		AgentName:         "Claude Code",
		Scope:             "sp_team",
		SpaceName:         "产品空间",
		PageID:            "page_1",
		PageTitle:         "中转设计",
		PageKind:          "document",
		PageBreadcrumb:    []string{"产品空间", "研发", "中转设计"},
		PageExcerpt:       "# 中转设计\n\n这里是页面正文内容。",
		PageTotalChars:    24000,
		PageTruncated:     true,
		PageUpdatedAt:     "2026-12-16T08:00:00Z",
		MessageID:         "m4",
		SenderName:        "Alice",
		TriggerText:       "@Claude Code 请看下这张图和第 1 条消息",
		TotalMessages:     40,
		OlderMessageCount: 9,
		PinnedMessages: []runnerChatMessageItem{
			{ID: "m0", Author: "Alice", Text: "置顶共识：不做桌面托盘"},
		},
		RecentMessages: []runnerChatMessageItem{
			{ID: "m1", Author: "Alice", Text: "第一条历史消息"},
			{ID: "m2", Author: "Claude Code", IsAgent: true, Text: "我之前的回复"},
			{ID: "m3", Author: "Bob", Text: "最新一条增量讨论"},
		},
		Quote: &runnerQuoteContext{
			SectionTitle: "架构",
			Selected:     "只保留 CLI 中转",
			BlockText:    "决定只保留 CLI 中转，不塞进桌面托盘。",
		},
		ReplyTo: &runnerChatMessageItem{
			ID:     "m1",
			Author: "Alice",
			Text:   "第一条历史消息",
		},
		MentionedPages: []runnerMentionedPageContext{
			{ID: "page_ref", Title: "依赖规范", Kind: "document", Excerpt: "零外部依赖原则"},
		},
		Attachments: []runnerAttachmentContext{
			{Name: "ui.png", Type: "image/png", Size: 1024, DownloadURL: "http://127.0.0.1/api/v1/files/sp_team?path=ui.png"},
		},
	}

	// 1. Fresh run: includes full page excerpt + truncation hint + pinned + all recent + quote + reply + mentioned + attachments
	_, freshPrompt := buildLocalAgentPrompts(msg, pageAgentSessionState{}, []agentAttachment{
		{Name: "ui.png", MimeType: "image/png", Path: "/tmp/ui.png", IsImage: true},
	})
	for _, want := range []string{
		"产品空间 / 研发 / 中转设计",
		"这里是页面正文内容。",
		"[已截断：全文共 24000 字符",
		"置顶共识：不做桌面托盘",
		"第一条历史消息",
		"最新一条增量讨论",
		"更早还有 9 条讨论",
		"只保留 CLI 中转",
		"本次 @ 回复的历史消息",
		"依赖规范",
		"零外部依赖原则",
		"图片已缓存到本地并随多模态附带",
	} {
		if !strings.Contains(freshPrompt, want) {
			t.Fatalf("fresh prompt missing %q:\n%s", want, freshPrompt)
		}
	}

	// 2. Resumed run with unchanged PageUpdatedAt and LastSeenMessageID="m2":
	//    skips full page body & m1/m2, sends ONLY delta m3, while still keeping Quote, ReplyTo, MentionedPages, Attachments!
	_, resumePrompt := buildLocalAgentPrompts(msg, pageAgentSessionState{
		SessionID:         "sess_prev",
		LastSeenMessageID: "m2",
		LastPageUpdatedAt: "2026-12-16T08:00:00Z",
	}, nil)
	if strings.Contains(resumePrompt, "这里是页面正文内容。") {
		t.Fatalf("resumed prompt should omit unchanged page body:\n%s", resumePrompt)
	}
	if !strings.Contains(resumePrompt, "自上次对话以来未修改") {
		t.Fatalf("resumed prompt missing unchanged page hint:\n%s", resumePrompt)
	}
	if strings.Contains(resumePrompt, "我之前的回复") {
		t.Fatalf("resumed prompt should omit already-seen messages before/at LastSeenMessageID:\n%s", resumePrompt)
	}
	for _, want := range []string{
		"自上次对话以来的新增讨论",
		"最新一条增量讨论",
		"只保留 CLI 中转",
		"本次 @ 回复的历史消息",
		"零外部依赖原则",
	} {
		if !strings.Contains(resumePrompt, want) {
			t.Fatalf("resumed prompt missing %q:\n%s", want, resumePrompt)
		}
	}

	// 3. Resumed run when PageUpdatedAt changed -> re-includes updated page excerpt!
	_, updatedPagePrompt := buildLocalAgentPrompts(msg, pageAgentSessionState{
		SessionID:         "sess_prev",
		LastSeenMessageID: "m2",
		LastPageUpdatedAt: "2026-12-16T07:00:00Z",
	}, nil)
	if !strings.Contains(updatedPagePrompt, "较上次对话有更新") || !strings.Contains(updatedPagePrompt, "这里是页面正文内容。") {
		t.Fatalf("resumed prompt should re-include updated page content when timestamp changed:\n%s", updatedPagePrompt)
	}
}

func TestMultimodalImageAttachmentEncoding(t *testing.T) {
	dir := t.TempDir()
	imgPath := filepath.Join(dir, "tiny.png")
	pngBytes, _ := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8pQAAAAASUVORK5CYII=")
	if err := os.WriteFile(imgPath, pngBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	pdfPath := filepath.Join(dir, "doc.pdf")
	_ = os.WriteFile(pdfPath, []byte("%PDF-1.4"), 0o600)

	atts := []agentAttachment{
		{Name: "tiny.png", MimeType: "image/png", Path: imgPath, IsImage: true},
		{Name: "doc.pdf", MimeType: "application/pdf", Path: pdfPath, IsImage: false},
		{Name: "bad.svg", MimeType: "image/svg+xml", Path: imgPath, IsImage: true},
	}

	// ACP prompt blocks: 1 image block + 1 text block
	acpBlocks := buildACPPromptBlocks("请看图", atts)
	if len(acpBlocks) != 2 || acpBlocks[0]["type"] != "image" || acpBlocks[0]["mimeType"] != "image/png" || acpBlocks[1]["type"] != "text" {
		t.Fatalf("unexpected ACP blocks: %#v", acpBlocks)
	}

	// Claude Code stream-json frame: Anthropic image source base64 + text
	claudeRaw, err := marshalClaudeUserFrame("请看图", atts)
	if err != nil {
		t.Fatalf("marshalClaudeUserFrame failed: %v", err)
	}
	var claudeMsg struct {
		Message struct {
			Content []map[string]any `json:"content"`
		} `json:"message"`
	}
	if err := json.Unmarshal(claudeRaw, &claudeMsg); err != nil {
		t.Fatalf("unmarshal claude frame failed: %v", err)
	}
	if len(claudeMsg.Message.Content) != 2 || claudeMsg.Message.Content[0]["type"] != "image" || claudeMsg.Message.Content[1]["type"] != "text" {
		t.Fatalf("unexpected Claude content blocks: %#v", claudeMsg.Message.Content)
	}

	// Codex turn/start input: localImage + text
	codexItems := buildCodexUserInput("请看图", atts)
	if len(codexItems) != 2 || codexItems[0]["type"] != "localImage" || codexItems[0]["path"] != imgPath || codexItems[1]["type"] != "text" {
		t.Fatalf("unexpected Codex input items: %#v", codexItems)
	}
}

func TestNormalizeVerifyURL(t *testing.T) {
	got := normalizeVerifyURL("https://heinote.shrc.babelgo.cn", "http://heinote.shrc.babelgo.cn/?auth_request=abc")
	if got != "https://heinote.shrc.babelgo.cn/?auth_request=abc" {
		t.Fatalf("expected https upgrade, got %q", got)
	}
	// Different host must stay untouched.
	other := normalizeVerifyURL("https://heinote.shrc.babelgo.cn", "http://other.example.com/?auth_request=abc")
	if other != "http://other.example.com/?auth_request=abc" {
		t.Fatalf("different host should not be modified, got %q", other)
	}
	// HTTP target stays HTTP.
	local := normalizeVerifyURL("http://127.0.0.1:3000", "http://127.0.0.1:3000/?auth_request=abc")
	if local != "http://127.0.0.1:3000/?auth_request=abc" {
		t.Fatalf("http target should stay http, got %q", local)
	}
}

func TestEnsureServeClientTokenAutoBootstrap(t *testing.T) {
	cfgDir := t.TempDir()
	t.Setenv("HEINOTE_CONFIG_DIR", cfgDir)
	origPoll := serveAuthPollInterval
	serveAuthPollInterval = 0.02
	t.Cleanup(func() { serveAuthPollInterval = origPoll })

	var createdName, createdAccess, createdDeviceID, createdDeviceName string
	pollCount := 0
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/auth/requests":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			createdName, _ = body["name"].(string)
			createdAccess, _ = body["access"].(string)
			createdDeviceID, _ = body["deviceId"].(string)
			createdDeviceName, _ = body["deviceName"].(string)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":              "req-serve-1",
				"verificationUrl": "http://" + r.Host + "/?auth_request=req-serve-1",
				"expiresAt":       time.Now().Add(10 * time.Minute).UTC().Format(time.RFC3339),
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/auth/requests/req-serve-1":
			pollCount++
			if pollCount == 1 {
				_ = json.NewEncoder(w).Encode(map[string]any{"status": "pending"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": "approved",
				"token":  "notes_auto_serve_token_123",
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer ts.Close()

	// 1. Existing token skips auth flow completely.
	existing := &Client{URL: ts.URL, Token: "notes_existing", HTTP: ts.Client()}
	if err := ensureServeClientToken(context.Background(), existing, "MacMini", true, 5); err != nil {
		t.Fatalf("unexpected error for existing token: %v", err)
	}
	if createdName != "" {
		t.Fatalf("expected no auth request when token already set, got name=%q", createdName)
	}

	// 2. Missing token auto-bootstraps, persists to config.json, and populates client.Token.
	client := &Client{URL: ts.URL, HTTP: ts.Client()}
	if err := ensureServeClientToken(context.Background(), client, "MacMini-Studio", true, 5); err != nil {
		t.Fatalf("ensureServeClientToken failed: %v", err)
	}
	if createdName != "MacMini-Studio" || createdAccess != "write" {
		t.Fatalf("unexpected auth request payload: name=%q access=%q", createdName, createdAccess)
	}
	if createdDeviceID == "" || createdDeviceName != "MacMini-Studio" {
		t.Fatalf("expected deviceId and deviceName in auth request payload, got deviceId=%q deviceName=%q", createdDeviceID, createdDeviceName)
	}
	if client.Token != "notes_auto_serve_token_123" {
		t.Fatalf("expected client.Token populated, got %q", client.Token)
	}
	pc, err := loadProfilesConfig()
	if err != nil {
		t.Fatalf("loadProfilesConfig failed: %v", err)
	}
	inst, ok := pc.Instances[client.InstanceName]
	if !ok || inst.Token != "notes_auto_serve_token_123" {
		t.Fatalf("expected saved device token on instance %q in config.json, got %+v", client.InstanceName, pc.Instances)
	}
	if client.TokenSource != "device" {
		t.Fatalf("expected TokenSource=device, got %q", client.TokenSource)
	}
}

func TestCodexMCPInjectionSandboxPolicyAndApprovals(t *testing.T) {
	// 1. Codex CLI args inject scoped MCP server via env var (token never on argv).
	safeArgs := buildCodexAppServerArgs(agentRunRequest{
		MCPURL:          "https://notes.example.com/mcp",
		DelegatedToken:  "hnd_secret_value",
		AllowLocalTools: false,
	})
	joinedSafe := strings.Join(safeArgs, " ")
	if !strings.Contains(joinedSafe, `mcp_servers.heinote_space={url="https://notes.example.com/mcp", bearer_token_env_var="HEINOTE_TOKEN", enabled=true}`) {
		t.Fatalf("expected heinote_space MCP override in args, got: %v", safeArgs)
	}
	if strings.Contains(joinedSafe, "hnd_secret_value") {
		t.Fatalf("delegated token must not appear in CLI argv: %v", safeArgs)
	}
	if strings.Contains(joinedSafe, "sandbox_workspace_write.network_access=true") {
		t.Fatalf("workspace-write network override should only be set when AllowLocalTools=true: %v", safeArgs)
	}

	fullArgs := buildCodexAppServerArgs(agentRunRequest{
		MCPURL:          "https://notes.example.com/mcp",
		DelegatedToken:  "hnd_secret_value",
		AllowLocalTools: true,
	})
	if !strings.Contains(strings.Join(fullArgs, " "), "sandbox_workspace_write.network_access=true") {
		t.Fatalf("expected workspace-write network access override when AllowLocalTools=true, got: %v", fullArgs)
	}

	// 2. SandboxPolicy enables networkAccess in both safe (readOnly) and workspaceWrite modes.
	ro := buildCodexSandboxPolicy(false)
	if ro["type"] != "readOnly" || ro["networkAccess"] != true {
		t.Fatalf("unexpected readOnly sandboxPolicy: %#v", ro)
	}
	ww := buildCodexSandboxPolicy(true)
	if ww["type"] != "workspaceWrite" || ww["networkAccess"] != true {
		t.Fatalf("unexpected workspaceWrite sandboxPolicy: %#v", ww)
	}

	// 3. Approval responses in safe mode allow HeiNote MCP & single heinote CLI commands, block shell chaining & arbitrary commands.
	cases := []struct {
		name      string
		params    string
		allowAll  bool
		wantAllow bool
	}{
		{"heinote_space mcp", `{"serverName":"heinote_space"}`, false, true},
		{"heinote cli append", `{"command":"heinote append pg_1 --markdown hello"}`, false, true},
		{"heinote.exe cli", `{"command":"C:\\bin\\heinote.exe update-page pg_1 --text hi"}`, false, true},
		{"shell chaining blocked", `{"command":"heinote markdown pg_1 && rm -rf /"}`, false, false},
		{"arbitrary command blocked", `{"command":"rm -rf /tmp/x"}`, false, false},
		{"allowLocalTools accepts all", `{"command":"rm -rf /tmp/x"}`, true, true},
	}
	for _, tc := range cases {
		resp := buildCodexApprovalResponse("item/commandExecution/requestApproval", json.RawMessage(tc.params), tc.allowAll)
		want := "decline"
		if tc.wantAllow {
			want = "accept"
		}
		if resp["decision"] != want {
			t.Fatalf("case %q: want decision=%q, got %#v", tc.name, want, resp)
		}
	}
}

func TestClaudeMCPConfigInjectionAndCleanup(t *testing.T) {
	cfgPath, cleanup, err := writeClaudeMCPConfigFile("https://notes.example.com/mcp", "hnd_claude_tok")
	if err != nil {
		t.Fatalf("writeClaudeMCPConfigFile failed: %v", err)
	}
	if cfgPath == "" {
		t.Fatalf("expected non-empty MCP config file path")
	}
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatalf("read mcp config file failed: %v", err)
	}
	var parsed struct {
		MCPServers map[string]struct {
			Type    string            `json:"type"`
			URL     string            `json:"url"`
			Headers map[string]string `json:"headers"`
		} `json:"mcpServers"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("unmarshal mcp config failed: %v", err)
	}
	srv, ok := parsed.MCPServers[injectedHeiNoteMCPServerName]
	if !ok || srv.Type != "http" || srv.URL != "https://notes.example.com/mcp" || srv.Headers["Authorization"] != "Bearer hnd_claude_tok" {
		t.Fatalf("unexpected Claude MCP config: %s", string(raw))
	}

	safeArgs := strings.Join(buildClaudeStreamArgs(agentRunRequest{AllowLocalTools: false}, cfgPath), " ")
	if !strings.Contains(safeArgs, "--mcp-config "+cfgPath) || !strings.Contains(safeArgs, "--allowedTools mcp__heinote_space__*") {
		t.Fatalf("expected --mcp-config and --allowedTools in safe mode, got: %s", safeArgs)
	}
	fullArgs := strings.Join(buildClaudeStreamArgs(agentRunRequest{AllowLocalTools: true}, cfgPath), " ")
	if !strings.Contains(fullArgs, "--permission-mode bypassPermissions") || strings.Contains(fullArgs, "--allowedTools") {
		t.Fatalf("expected bypassPermissions without redundant allowedTools, got: %s", fullArgs)
	}

	cleanup()
	if _, err := os.Stat(cfgPath); !os.IsNotExist(err) {
		t.Fatalf("expected cleanup to remove temp MCP config file %s", cfgPath)
	}
}

func TestNormalizeRunEndpointsAndPromptAccess(t *testing.T) {
	msg := runnerRunStartMsg{
		SiteURL: "http://heinote.shrc.babelgo.cn/",
		MCPURL:  "http://heinote.shrc.babelgo.cn/mcp",
		Attachments: []runnerAttachmentContext{
			{Name: "a.png", DownloadURL: "http://heinote.shrc.babelgo.cn/api/v1/files/personal?path=a.png"},
			{Name: "b.png", DownloadURL: "/api/v1/files/personal?path=b.png"},
		},
	}
	normalizeRunEndpoints("https://heinote.shrc.babelgo.cn", &msg)
	if msg.SiteURL != "https://heinote.shrc.babelgo.cn" {
		t.Fatalf("expected upgraded SiteURL, got %q", msg.SiteURL)
	}
	if msg.MCPURL != "https://heinote.shrc.babelgo.cn/mcp" {
		t.Fatalf("expected upgraded MCPURL, got %q", msg.MCPURL)
	}
	if msg.Attachments[0].DownloadURL != "https://heinote.shrc.babelgo.cn/api/v1/files/personal?path=a.png" {
		t.Fatalf("expected upgraded attachment URL, got %q", msg.Attachments[0].DownloadURL)
	}
	if msg.Attachments[1].DownloadURL != "https://heinote.shrc.babelgo.cn/api/v1/files/personal?path=b.png" {
		t.Fatalf("expected resolved relative attachment URL, got %q", msg.Attachments[1].DownloadURL)
	}

	// Empty siteUrl and relative /mcp fall back to clientBaseURL.
	rel := runnerRunStartMsg{MCPURL: "/mcp"}
	normalizeRunEndpoints("https://notes.example.com/", &rel)
	if rel.SiteURL != "https://notes.example.com" || rel.MCPURL != "https://notes.example.com/mcp" {
		t.Fatalf("unexpected fallback normalization: site=%q mcp=%q", rel.SiteURL, rel.MCPURL)
	}

	// Write vs read-only system prompt + valid `heinote markdown` truncation command.
	writeSys, truncUser := buildLocalAgentPrompts(runnerRunStartMsg{
		AgentName:      "Codex",
		PageID:         "pg_1",
		PageTitle:      "测试",
		PageKind:       "document",
		Scope:          "personal",
		TokenAccess:    "write",
		PageExcerpt:    "body",
		PageTotalChars: 20000,
		PageTruncated:  true,
	}, pageAgentSessionState{}, nil)
	if !strings.Contains(writeSys, "edit_page") || !strings.Contains(writeSys, "heinote append") {
		t.Fatalf("write system prompt should guide edit_page and heinote append: %s", writeSys)
	}
	if !strings.Contains(truncUser, "heinote markdown pg_1") {
		t.Fatalf("truncation hint should reference `heinote markdown`, got: %s", truncUser)
	}
	readSys, _ := buildLocalAgentPrompts(runnerRunStartMsg{
		AgentName:   "Codex",
		PageID:      "pg_1",
		TokenAccess: "read",
	}, pageAgentSessionState{}, nil)
	if !strings.Contains(readSys, "只读") || strings.Contains(readSys, "edit_page") {
		t.Fatalf("read-only system prompt should not advertise write edits: %s", readSys)
	}
}
