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
