package main

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestParseFlagsInterleaved(t *testing.T) {
	specs := []flagSpec{
		{name: "title"},
		{name: "link", multi: true},
		{name: "pin", isBool: true},
	}
	p, err := parseFlags([]string{"p1", "--title", "Hello", "p2", "--link=a", "--link", "b", "--pin", "--", "--not-a-flag"}, specs)
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if len(p.pos) != 3 || p.pos[0] != "p1" || p.pos[1] != "p2" || p.pos[2] != "--not-a-flag" {
		t.Fatalf("unexpected pos: %#v", p.pos)
	}
	if p.str("title") != "Hello" {
		t.Fatalf("expected title Hello, got %q", p.str("title"))
	}
	if !p.flag("pin") {
		t.Fatalf("expected pin=true")
	}
	links := p.list("link")
	if len(links) != 2 || links[0] != "a" || links[1] != "b" {
		t.Fatalf("unexpected links: %#v", links)
	}
}

func TestParseFlagsDashStdinValue(t *testing.T) {
	p, err := parseFlags([]string{"pg_1", "--text", "-"}, []flagSpec{{name: "text"}})
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if p.str("text") != "-" || len(p.pos) != 1 || p.pos[0] != "pg_1" {
		t.Fatalf("unexpected parse result: pos=%v text=%q", p.pos, p.str("text"))
	}
}

func TestUnknownFlagSuggestsClosestAndUsage(t *testing.T) {
	specs := []flagSpec{
		{name: "parent-id"},
		{name: "space-id"},
	}
	_, err := parseFlagsWithUsage([]string{"--parent_id", "p1"}, specs, "heinote copy <id> [--parent-id P]")
	if err == nil {
		t.Fatalf("expected error for unknown flag")
	}
	msg := err.Error()
	if !strings.Contains(msg, "--parent-id") {
		t.Fatalf("expected --parent-id suggestion, got: %s", msg)
	}
	if !strings.Contains(msg, "用法: heinote copy") {
		t.Fatalf("expected usage line in error, got: %s", msg)
	}
}

func TestSuggestClosestSubcommands(t *testing.T) {
	all := make([]string, 0, len(commands))
	for name := range commands {
		all = append(all, name)
	}
	s1 := suggestClosest("list-pages", all, 3)
	foundPages := false
	for _, s := range s1 {
		if s == "pages" {
			foundPages = true
		}
	}
	if !foundPages {
		t.Fatalf("expected 'pages' in suggestions for 'list-pages', got %v", s1)
	}

	s2 := suggestClosest("webhook_test", all, 3)
	if len(s2) == 0 || s2[0] != "webhook-test" {
		t.Fatalf("expected 'webhook-test' first for 'webhook_test', got %v", s2)
	}
}

func TestAllCommandsHaveValidMetadataAndHelp(t *testing.T) {
	if len(commands) < 72 {
		t.Fatalf("expected >=72 registered commands, got %d", len(commands))
	}
	validGroups := map[string]bool{}
	for _, g := range groupOrder {
		validGroups[g] = true
	}
	for name, spec := range commands {
		if !validGroups[spec.group] {
			t.Errorf("command %q has unknown group %q", name, spec.group)
		}
		if spec.usage == "" || spec.help == "" {
			t.Errorf("command %q missing usage or help", name)
		}
		var buf bytes.Buffer
		renderCommandHelp(&buf, spec)
		if !strings.Contains(buf.String(), "heinote "+name) {
			t.Errorf("rendered help for %q missing command name", name)
		}
	}
}

func TestIsNewerVersion(t *testing.T) {
	cases := []struct {
		cand string
		cur  string
		want bool
	}{
		{"0.1.80", "0.1.79", true},
		{"v0.2.0", "v0.1.99", true},
		{"1.0.0", "0.9.9", true},
		{"0.1.79", "0.1.79", false},
		{"0.1.78", "0.1.79", false},
		{"0.1.80", "0.1.80-rc.1", true},
		{"0.1.80-rc.1", "0.1.80", false},
		{"0.1.80", "dev", false},
		{"invalid", "0.1.79", false},
	}
	for _, tc := range cases {
		if got := isNewerVersion(tc.cand, tc.cur); got != tc.want {
			t.Errorf("isNewerVersion(%q, %q) = %v, want %v", tc.cand, tc.cur, got, tc.want)
		}
	}
}

func TestRewriteMarkdownLineSkipsCodeSpans(t *testing.T) {
	called := 0
	mockUpload := func(target string) map[string]any {
		called++
		return map[string]any{
			"path": "files/agent/x/" + target,
			"name": target,
			"type": "image/png",
		}
	}
	line := "Code `![skip](a.png)` and ``![[skip2.png]]`` plus ![real](pic.png) and ![[wiki.png|300]]"
	got := rewriteMarkdownLine(line, "personal", mockUpload)
	if called != 2 {
		t.Fatalf("expected 2 uploads, got %d (out=%q)", called, got)
	}
	want := "Code `![skip](a.png)` and ``![[skip2.png]]`` plus ![real](/api/v1/files/personal?path=files%2Fagent%2Fx%2Fpic.png) and ![wiki.png](/api/v1/files/personal?path=files%2Fagent%2Fx%2Fwiki.png)"
	if got != want {
		t.Fatalf("mismatch:\n got: %s\nwant: %s", got, want)
	}
}

func TestTransientRetryOnlyOnSafeRequests(t *testing.T) {
	origBackoffs := retryBackoffs
	retryBackoffs = []time.Duration{5 * time.Millisecond, 10 * time.Millisecond}
	defer func() { retryBackoffs = origBackoffs }()

	var getHits atomic.Int32
	var postUnsafeHits atomic.Int32
	var postIdemHits atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/spaces":
			if getHits.Add(1) == 1 {
				w.WriteHeader(502)
				_, _ = w.Write([]byte(`{"error":"bad gateway"}`))
				return
			}
			w.WriteHeader(200)
			_, _ = w.Write([]byte(`[{"id":"personal"}]`))
		case "/api/v1/unsafe":
			postUnsafeHits.Add(1)
			w.WriteHeader(502)
			_, _ = w.Write([]byte(`{"error":"bad gateway"}`))
		case "/api/v1/idempotent":
			if postIdemHits.Add(1) == 1 {
				w.WriteHeader(503)
				_, _ = w.Write([]byte(`{"error":"unavailable"}`))
				return
			}
			w.WriteHeader(201)
			_, _ = w.Write([]byte(`{"ok":true}`))
		}
	}))
	defer srv.Close()

	c := &Client{URL: srv.URL, Token: "notes_test", AutoUpdate: false, HTTP: srv.Client()}

	// GET retries on 502 and recovers on attempt 2.
	st1, _ := c.request("GET", "/api/v1/spaces", nil)
	if st1 != 200 || getHits.Load() != 2 {
		t.Fatalf("expected GET retry to succeed (status=%d hits=%d)", st1, getHits.Load())
	}

	// POST without requestId does NOT retry blindly.
	st2, _ := c.request("POST", "/api/v1/unsafe", map[string]any{"body": "hi"})
	if st2 != 502 || postUnsafeHits.Load() != 1 {
		t.Fatalf("expected non-idempotent POST not to retry (status=%d hits=%d)", st2, postUnsafeHits.Load())
	}

	// POST with requestId DOES retry on 503 and recovers.
	st3, _ := c.request("POST", "/api/v1/idempotent", map[string]any{"requestId": "req-1", "title": "x"})
	if st3 != 201 || postIdemHits.Load() != 2 {
		t.Fatalf("expected idempotent POST to retry (status=%d hits=%d)", st3, postIdemHits.Load())
	}
}

func TestUploadFileSwitchesToChunkedAboveThreshold(t *testing.T) {
	origThreshold := uploadChunkThresholdBytes
	origPartSize := uploadPartSizeBytes
	uploadChunkThresholdBytes = 100
	uploadPartSizeBytes = 64
	defer func() {
		uploadChunkThresholdBytes = origThreshold
		uploadPartSizeBytes = origPartSize
	}()

	tmp := t.TempDir()
	local := filepath.Join(tmp, "big.bin")
	payload := bytes.Repeat([]byte("abcdef0123"), 15) // 150 bytes -> 3 parts (64, 64, 22)
	if err := os.WriteFile(local, payload, 0o600); err != nil {
		t.Fatal(err)
	}

	parts := map[string][]byte{}
	completed := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == "POST" && r.URL.Path == "/api/v1/files/uploads":
			w.WriteHeader(201)
			_, _ = w.Write([]byte(`{"id":"u-1","partSize":64,"totalParts":3}`))
		case r.Method == "PUT" && strings.HasPrefix(r.URL.Path, "/api/v1/files/uploads/u-1/parts/"):
			idx := strings.TrimPrefix(r.URL.Path, "/api/v1/files/uploads/u-1/parts/")
			body, _ := io.ReadAll(r.Body)
			parts[idx] = body
			w.WriteHeader(200)
			_, _ = w.Write([]byte(`{"ok":true}`))
		case r.Method == "POST" && r.URL.Path == "/api/v1/files/uploads/u-1/complete":
			completed = true
			w.WriteHeader(201)
			_, _ = w.Write([]byte(`{"path":"files/agent/u-1/big.bin","owner":"u1","name":"big.bin","size":150,"type":"application/octet-stream"}`))
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	c := &Client{URL: srv.URL, Token: "notes_test", AutoUpdate: false, HTTP: srv.Client()}
	st, resp := uploadFile(c, "personal", local, "", "big.bin", "application/octet-stream")
	if st != 201 || !completed {
		t.Fatalf("expected 201 completed chunked upload, got status=%d completed=%v resp=%v", st, completed, resp)
	}
	reassembled := append(append([]byte{}, parts["0"]...), parts["1"]...)
	reassembled = append(reassembled, parts["2"]...)
	if !bytes.Equal(reassembled, payload) {
		t.Fatalf("chunked bytes mismatch: got %d bytes", len(reassembled))
	}
}

func TestAdminReadCommandsRegisteredAndQueryPaths(t *testing.T) {
	wantCmds := []string{
		"admin-overview", "admin-analytics", "admin-users", "admin-user",
		"admin-teams", "admin-team", "admin-settings", "admin-audit",
	}
	for _, name := range wantCmds {
		spec, ok := commands[name]
		if !ok {
			t.Fatalf("expected command %q to be registered", name)
		}
		if !spec.requireToken {
			t.Fatalf("expected command %q to require token", name)
		}
		if spec.group != "运维只读" {
			t.Fatalf("expected command %q in group 运维只读, got %q", name, spec.group)
		}
	}

	var seen []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.Method+" "+r.URL.RequestURI())
		w.WriteHeader(200)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()

	c := &Client{URL: srv.URL, Token: "notes_admin_read", AutoUpdate: false, HTTP: srv.Client()}
	st, _ := c.request("GET", "/api/v1/admin/analytics?days=7", nil)
	if st != 200 {
		t.Fatalf("expected 200, got %d", st)
	}
	st, _ = c.request("GET", "/api/v1/admin/audit-logs?action=user.&limit=20", nil)
	if st != 200 {
		t.Fatalf("expected 200, got %d", st)
	}
	if len(seen) != 2 || seen[0] != "GET /api/v1/admin/analytics?days=7" || seen[1] != "GET /api/v1/admin/audit-logs?action=user.&limit=20" {
		t.Fatalf("unexpected admin requests: %v", seen)
	}
}

func TestReadSSEStreamAndChannelServer(t *testing.T) {
	for _, name := range []string{"listen", "channel"} {
		spec, ok := commands[name]
		if !ok || !spec.requireToken {
			t.Fatalf("expected command %q registered with requireToken=true", name)
		}
	}

	rawStream := ": ping\n\nevent: ready\ndata: {\"event\":\"ready\"}\n\nid: 7\nevent: chat.mention\ndata: {\"event\":\"chat.mention\",\"deliveryId\":\"evt_1\"}\n\n"
	var frames []sseFrame
	if err := readSSEStream(strings.NewReader(rawStream), func(f sseFrame) bool {
		frames = append(frames, f)
		return true
	}); err != nil {
		t.Fatalf("readSSEStream err: %v", err)
	}
	if len(frames) != 2 || frames[0].Event != "ready" || frames[1].ID != "7" || frames[1].Event != "chat.mention" {
		t.Fatalf("unexpected frames: %#v", frames)
	}

	// End-to-end test of runChannelLoop against a local HTTP server simulating /api/v1/events and chat/markdown endpoints.
	var repliedBody string
	eventRelease := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == "GET" && r.URL.Path == "/api/v1/events":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(200)
			flusher, _ := w.(http.Flusher)
			_, _ = io.WriteString(w, "event: ready\ndata: {\"event\":\"ready\"}\n\n")
			if flusher != nil {
				flusher.Flush()
			}
			select {
			case <-eventRelease:
				_, _ = io.WriteString(w, "id: 11\nevent: chat.mention\ndata: {\"event\":\"chat.mention\",\"deliveryId\":\"evt_11\",\"data\":{\"trigger\":\"mention\",\"scope\":\"personal\",\"spaceName\":\"个人空间\",\"page\":{\"id\":\"p1\",\"title\":\"测试页\",\"kind\":\"document\",\"url\":\"http://127.0.0.1/?page=p1\"},\"message\":{\"id\":\"m1\",\"body\":\"@助手 帮我看下\",\"plainText\":\"@助手 帮我看下\",\"author\":{\"name\":\"张三\",\"isAgent\":false}}}}\n\n")
				if flusher != nil {
					flusher.Flush()
				}
			case <-r.Context().Done():
				return
			}
			<-r.Context().Done()
		case r.Method == "POST" && r.URL.Path == "/api/v1/pages/p1/messages":
			b, _ := io.ReadAll(r.Body)
			repliedBody = string(b)
			w.WriteHeader(201)
			_, _ = io.WriteString(w, `{"id":"m2","body":"收到"}`)
		case r.Method == "GET" && r.URL.Path == "/api/v1/pages/p1/messages":
			w.WriteHeader(200)
			_, _ = io.WriteString(w, `{"messages":[{"id":"m1","body":"@助手 帮我看下"}]}`)
		case r.Method == "GET" && r.URL.Path == "/api/v1/pages/p1/markdown":
			w.WriteHeader(200)
			_, _ = io.WriteString(w, `{"id":"p1","markdown":"# 测试页\n正文"}`)
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	client := &Client{URL: srv.URL, Token: "notes_channel_test", AutoUpdate: false, HTTP: srv.Client()}
	done := make(chan error, 1)
	go func() {
		done <- runChannelLoop(ctx, client, "heinote", eventStreamOptions{Events: "chat.mention", SharedTrigger: true}, inR, outW)
		_ = outW.Close()
	}()

	reader := bufio.NewReader(outR)
	readMsg := func() map[string]any {
		t.Helper()
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("read stdout err: %v", err)
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(line), &m); err != nil {
			t.Fatalf("invalid jsonrpc line %q: %v", line, err)
		}
		return m
	}

	// 1. Initialize handshake declares experimental claude/channel AND standard MCP resources.subscribe.
	_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}`+"\n")
	initResp := readMsg()
	resObj, _ := initResp["result"].(map[string]any)
	caps, _ := resObj["capabilities"].(map[string]any)
	exp, _ := caps["experimental"].(map[string]any)
	if _, ok := exp["claude/channel"]; !ok {
		t.Fatalf("expected experimental claude/channel capability, got %#v", initResp)
	}
	resCap, _ := caps["resources"].(map[string]any)
	if subOK, _ := resCap["subscribe"].(bool); !subOK {
		t.Fatalf("expected resources.subscribe=true capability, got %#v", initResp)
	}

	// 1b. Standard MCP resources/list and resources/subscribe on heinote://inbox.
	_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":10,"method":"resources/list"}`+"\n")
	resListResp := readMsg()
	resListObj, _ := resListResp["result"].(map[string]any)
	resItems, _ := resListObj["resources"].([]any)
	if len(resItems) != 1 {
		t.Fatalf("expected 1 MCP resource, got %#v", resListResp)
	}
	_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":11,"method":"resources/subscribe","params":{"uri":"heinote://inbox"}}`+"\n")
	subResp := readMsg()
	if _, hasErr := subResp["error"]; hasErr {
		t.Fatalf("unexpected resources/subscribe error: %#v", subResp)
	}

	// 2. Release an SSE event and verify BOTH notifications/claude/channel AND notifications/resources/updated arrive.
	close(eventRelease)
	notif := readMsg()
	if notif["method"] != "notifications/claude/channel" {
		t.Fatalf("expected notifications/claude/channel, got %#v", notif)
	}
	params, _ := notif["params"].(map[string]any)
	content, _ := params["content"].(string)
	meta, _ := params["meta"].(map[string]any)
	if !strings.Contains(content, "@助手 帮我看下") || meta["page_id"] != "p1" || meta["event_id"] != "11" {
		t.Fatalf("unexpected channel notification params: %#v", params)
	}
	resUpdated := readMsg()
	if resUpdated["method"] != "notifications/resources/updated" {
		t.Fatalf("expected notifications/resources/updated, got %#v", resUpdated)
	}

	// 2b. Standard MCP resources/read returns the buffered event.
	_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":12,"method":"resources/read","params":{"uri":"heinote://inbox"}}`+"\n")
	readInboxResp := readMsg()
	readInboxRes, _ := readInboxResp["result"].(map[string]any)
	contents, _ := readInboxRes["contents"].([]any)
	if len(contents) != 1 || !strings.Contains(fmt.Sprint(contents[0]), "@助手 帮我看下") {
		t.Fatalf("expected inbox resource to contain event, got %#v", readInboxResp)
	}

	// 3. tools/list (3 tools including list_inbox) and tools/call.
	_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":2,"method":"tools/list"}`+"\n")
	listResp := readMsg()
	listRes, _ := listResp["result"].(map[string]any)
	toolsList, _ := listRes["tools"].([]any)
	if len(toolsList) != 3 {
		t.Fatalf("expected 3 tools (reply_page_chat, get_page_context, list_inbox), got %#v", listResp)
	}

	_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":21,"method":"tools/call","params":{"name":"list_inbox","arguments":{"limit":5}}}`+"\n")
	inboxToolResp := readMsg()
	if !strings.Contains(fmt.Sprint(inboxToolResp), "@助手 帮我看下") {
		t.Fatalf("expected list_inbox tool to include buffered event, got %#v", inboxToolResp)
	}

	_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"reply_page_chat","arguments":{"page_id":"p1","body":"马上处理","reply_to_id":"m1"}}}`+"\n")
	callResp := readMsg()
	callRes, _ := callResp["result"].(map[string]any)
	if isErr, _ := callRes["isError"].(bool); isErr {
		t.Fatalf("unexpected reply_page_chat error: %#v", callResp)
	}
	if !strings.Contains(repliedBody, "马上处理") || !strings.Contains(repliedBody, "m1") {
		t.Fatalf("unexpected reply payload sent to server: %s", repliedBody)
	}

	_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"get_page_context","arguments":{"page_id":"p1","around_message_id":"m1"}}}`+"\n")
	ctxResp := readMsg()
	ctxRes, _ := ctxResp["result"].(map[string]any)
	if isErr, _ := ctxRes["isError"].(bool); isErr {
		t.Fatalf("unexpected get_page_context error: %#v", ctxResp)
	}

	_ = inW.Close()
	if err := <-done; err != nil {
		t.Fatalf("runChannelLoop returned error: %v", err)
	}
}

func TestListenExecForwardAndCursorFile(t *testing.T) {
	u := buildEventsURL("http://127.0.0.1:4173", eventStreamOptions{
		Events:        "database.row.created, database.row.updated",
		SharedTrigger: false,
		Once:          true,
		Space:         "personal",
		Database:      "db_1",
		Property:      "状态",
		Value:         "待处理",
		HasValue:      true,
	})
	for _, want := range []string{"events=database.row.created%2Cdatabase.row.updated", "sharedTrigger=0", "once=1", "space=personal", "database=db_1"} {
		if !strings.Contains(u, want) {
			t.Fatalf("expected %q in URL %q", want, u)
		}
	}

	var forwardedHeaderEvent, forwardedHeaderID, forwardedBody string
	forwardSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwardedHeaderEvent = r.Header.Get("X-HeiNote-Event")
		forwardedHeaderID = r.Header.Get("X-HeiNote-Event-Id")
		b, _ := io.ReadAll(r.Body)
		forwardedBody = string(b)
		w.WriteHeader(200)
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer forwardSrv.Close()

	var seenLastEventID string
	sseSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenLastEventID = r.Header.Get("Last-Event-ID")
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(200)
		_, _ = io.WriteString(w, "event: ready\ndata: {\"event\":\"ready\"}\n\n")
		_, _ = io.WriteString(w, "id: 42\nevent: database.row.updated\ndata: {\"event\":\"database.row.updated\",\"deliveryId\":\"evt_42\",\"data\":{\"scope\":\"personal\",\"spaceName\":\"个人空间\",\"database\":{\"id\":\"db_9\",\"title\":\"需求池\"},\"row\":{\"id\":\"row_7\",\"title\":\"支持离线重放\"},\"changedProperties\":[{\"id\":\"p_st\",\"name\":\"状态\",\"before\":\"草稿\",\"after\":\"待处理\"}],\"actor\":{\"name\":\"张三\"}}}\n\n")
	}))
	defer sseSrv.Close()

	dir := t.TempDir()
	cursorPath := filepath.Join(dir, "state", "cursor")
	if err := writeCursorFileAtomic(cursorPath, "40"); err != nil {
		t.Fatalf("writeCursorFileAtomic: %v", err)
	}

	var outBuf, errBuf bytes.Buffer
	client := &Client{URL: sseSrv.URL, Token: "notes_listen_test", AutoUpdate: false, HTTP: sseSrv.Client()}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	err := runListenLoop(ctx, client, listenConfig{
		Stream: eventStreamOptions{
			Events:        "database.row.updated",
			SharedTrigger: true,
			Once:          true,
			Database:      "db_9",
			CursorFile:    cursorPath,
		},
		ExecCmd:     `printf "%s|%s|%s" "$HEINOTE_EVENT" "$HEINOTE_DATABASE_ID" "$HEINOTE_ROW_ID"`,
		ForwardURL:  forwardSrv.URL + "/hook",
		Concurrency: 1,
		ExecTimeout: 10 * time.Second,
	}, &outBuf, &errBuf)
	if err != nil {
		t.Fatalf("runListenLoop failed: %v (stderr=%s)", err, errBuf.String())
	}
	if seenLastEventID != "40" {
		t.Fatalf("expected Last-Event-ID=40 loaded from cursor file, got %q", seenLastEventID)
	}
	if outBuf.String() != "database.row.updated|db_9|row_7" {
		t.Fatalf("unexpected --exec output: %q (stderr=%s)", outBuf.String(), errBuf.String())
	}
	if forwardedHeaderEvent != "database.row.updated" || forwardedHeaderID != "42" || !strings.Contains(forwardedBody, "支持离线重放") {
		t.Fatalf("unexpected --forward capture: event=%q id=%q body=%q", forwardedHeaderEvent, forwardedHeaderID, forwardedBody)
	}
	if gotCursor := readCursorFile(cursorPath); gotCursor != "42" {
		t.Fatalf("expected cursor file updated to 42, got %q", gotCursor)
	}

	// Verify channel formatting for database, memo, and todo events.
	dbNotif := formatChannelNotification(sseFrame{
		ID:    "42",
		Event: "database.row.updated",
		Data:  `{"event":"database.row.updated","data":{"scope":"personal","spaceName":"个人空间","database":{"id":"db_9","title":"需求池"},"row":{"id":"row_7","title":"支持离线重放"},"changedProperties":[{"name":"状态","before":"草稿","after":"待处理"}],"actor":{"name":"张三"}}}`,
	})
	if !strings.Contains(fmt.Sprint(dbNotif), "状态: 草稿 → 待处理") {
		t.Fatalf("unexpected db channel notification: %#v", dbNotif)
	}
	memoNotif := formatChannelNotification(sseFrame{
		ID:    "43",
		Event: "memo.created",
		Data:  `{"event":"memo.created","data":{"scope":"personal","spaceName":"个人空间","memo":{"id":"m_1","text":"买牛奶 #生活","tags":["生活"]},"actor":{"name":"张三"}}}`,
	})
	if !strings.Contains(fmt.Sprint(memoNotif), "#生活") {
		t.Fatalf("unexpected memo channel notification: %#v", memoNotif)
	}
	todoNotif := formatChannelNotification(sseFrame{
		ID:    "44",
		Event: "todo.completed",
		Data:  `{"event":"todo.completed","data":{"scope":"personal","spaceName":"个人空间","todo":{"id":"t_1","title":"发版检查","completed":true},"actor":{"name":"张三"}}}`,
	})
	if !strings.Contains(fmt.Sprint(todoNotif), "完成了待办") {
		t.Fatalf("unexpected todo channel notification: %#v", todoNotif)
	}
}

func TestDesktopRuntimeAutoDiscoveryAndPrecedence(t *testing.T) {
	// Live stub imitating HeiNote's /api/version over loopback.
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/version" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"name":"heinote","version":"0.1.90"}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer ts.Close()

	desktopHome := t.TempDir()
	t.Setenv("HEINOTE_DESKTOP_HOME", desktopHome)
	t.Setenv("HEINOTE_URL", "")

	runtimeFile := filepath.Join(desktopHome, "runtime.json")
	if err := os.WriteFile(runtimeFile, []byte(fmt.Sprintf(`{"localUrl":%q,"port":3000}`, ts.URL)), 0o644); err != nil {
		t.Fatal(err)
	}

	// Discovers running desktop server when no explicit URL is configured.
	gotURL, source := resolveBaseURL(map[string]string{}, "")
	if gotURL != ts.URL || source != "desktop_runtime" {
		t.Fatalf("expected desktop_runtime %q, got url=%q source=%q", ts.URL, gotURL, source)
	}

	// Explicit config / env / --url flag always win over runtime.json.
	if u, src := resolveBaseURL(map[string]string{"HEINOTE_URL": "https://notes.example.com/"}, ""); u != "https://notes.example.com" || src != "config" {
		t.Fatalf("expected config override, got url=%q source=%q", u, src)
	}
	if u, src := resolveBaseURL(map[string]string{"HEINOTE_URL": "https://notes.example.com"}, "https://flag.example.com/"); u != "https://flag.example.com" || src != "flag" {
		t.Fatalf("expected flag override, got url=%q source=%q", u, src)
	}
	t.Setenv("HEINOTE_URL", "https://env.example.com/")
	if u, src := resolveBaseURL(map[string]string{"HEINOTE_URL": "https://notes.example.com"}, ""); u != "https://env.example.com" || src != "env" {
		t.Fatalf("expected env override, got url=%q source=%q", u, src)
	}
	t.Setenv("HEINOTE_URL", "")

	// Reject non-loopback runtime URLs.
	if err := os.WriteFile(runtimeFile, []byte(`{"localUrl":"http://evil.example.com:3000"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if u, src := resolveBaseURL(map[string]string{}, ""); u != defaultURL || src != "default" {
		t.Fatalf("expected non-loopback runtime URL to be rejected, got url=%q source=%q", u, src)
	}

	// Reject non-HeiNote loopback servers (e.g. stale runtime.json whose port was reused).
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"name":"something-else"}`))
	}))
	defer other.Close()
	if err := os.WriteFile(runtimeFile, []byte(fmt.Sprintf(`{"localUrl":%q}`, other.URL)), 0o644); err != nil {
		t.Fatal(err)
	}
	if u, src := resolveBaseURL(map[string]string{}, ""); u != defaultURL || src != "default" {
		t.Fatalf("expected non-heinote server to be rejected, got url=%q source=%q", u, src)
	}
}

func TestBuildCreatePageBodyForCanvas(t *testing.T) {
	body, _, _, err := buildCreatePageBody(nil, []string{"建筑蓝图", "--kind", "canvas", "--canvas", `{"background":"grid"}`})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if body["kind"] != "canvas" || body["title"] != "建筑蓝图" {
		t.Fatalf("unexpected kind/title: %#v", body)
	}
	if _, hasText := body["text"]; hasText {
		t.Fatalf("canvas create-page must not inject default text field: %#v", body)
	}
	canvasCfg, ok := body["canvas"].(map[string]any)
	if !ok || canvasCfg["background"] != "grid" {
		t.Fatalf("expected canvas background grid, got %#v", body["canvas"])
	}

	if _, _, _, err := buildCreatePageBody(nil, []string{"错", "--kind", "canvas", "--markdown", "# hi"}); err == nil {
		t.Fatalf("expected error when passing --markdown with --kind canvas")
	}
	if _, _, _, err := buildCreatePageBody(nil, []string{"Doc", "--canvas", `{"background":"dot"}`}); err == nil {
		t.Fatalf("expected error when passing --canvas without --kind canvas")
	}
}

func TestBuildLinkResultAndLocalDesktopDetection(t *testing.T) {
	localPage := buildLinkResult("http://127.0.0.1:3000", true, linkTargetOpts{PageID: "Page_1", ChatID: "Msg_2"})
	if localPage.PreferredURL != "heinote://open?page=Page_1&chat=Msg_2" ||
		localPage.WebURL != "http://127.0.0.1:3000/?page=Page_1&chat=Msg_2" ||
		localPage.DesktopURL != "heinote://open?page=Page_1&chat=Msg_2" ||
		localPage.PwaProtocolURL != "web+heinote://open?page=Page_1&chat=Msg_2" ||
		!localPage.IsLocalDesktop || localPage.Target != "page" {
		t.Fatalf("unexpected local page link result: %+v", localPage)
	}

	remotePage := buildLinkResult("https://notes.example.com/", false, linkTargetOpts{PageID: "Page_1"})
	if remotePage.PreferredURL != "https://notes.example.com/?page=Page_1" ||
		remotePage.WebURL != "https://notes.example.com/?page=Page_1" ||
		remotePage.DesktopURL != "heinote://open?page=Page_1" ||
		remotePage.PwaProtocolURL != "web+heinote://open?page=Page_1" ||
		remotePage.IsLocalDesktop || remotePage.Target != "page" {
		t.Fatalf("unexpected remote page link result: %+v", remotePage)
	}

	memosLink := buildLinkResult("http://127.0.0.1:3000", true, linkTargetOpts{Action: "memo"})
	if memosLink.PreferredURL != "heinote://memos" || memosLink.WebURL != "http://127.0.0.1:3000/?action=memo" || memosLink.Target != "memos" {
		t.Fatalf("unexpected memos link: %+v", memosLink)
	}
	todosLink := buildLinkResult("https://notes.example.com", false, linkTargetOpts{Action: "todo"})
	if todosLink.PreferredURL != "https://notes.example.com/?action=todo" || todosLink.DesktopURL != "heinote://todos" || todosLink.Target != "todos" {
		t.Fatalf("unexpected todos link: %+v", todosLink)
	}
	newLink := buildLinkResult("http://127.0.0.1:3000", true, linkTargetOpts{Action: "new"})
	if newLink.PreferredURL != "heinote://new" || newLink.Target != "new" {
		t.Fatalf("unexpected new link: %+v", newLink)
	}
	homeLink := buildLinkResult("http://127.0.0.1:3000", true, linkTargetOpts{})
	if homeLink.PreferredURL != "heinote://open" || homeLink.Target != "home" {
		t.Fatalf("unexpected home link: %+v", homeLink)
	}

	liveState := func() (desktopRuntimeFile, string, bool) {
		return desktopRuntimeFile{
			LocalURL: "http://127.0.0.1:3000",
			ShareURL: "http://192.168.1.50:3000",
			OpenURL:  "http://192.168.1.50:3000",
			Port:     3000,
		}, "", true
	}
	if !isLocalDesktopTargetWithState("http://127.0.0.1:3000", "desktop_runtime", nil) {
		t.Fatal("desktop_runtime source should be local desktop")
	}
	if !isLocalDesktopTargetWithState("http://localhost:3000", "env", liveState) {
		t.Fatal("localhost matching live desktop port should be local desktop")
	}
	if !isLocalDesktopTargetWithState("http://192.168.1.50:3000", "flag", liveState) {
		t.Fatal("matching desktop ShareURL should be local desktop")
	}
	if isLocalDesktopTargetWithState("https://notes.example.com", "profile", liveState) {
		t.Fatal("remote HTTPS site should NOT be local desktop")
	}
	if isLocalDesktopTargetWithState("http://127.0.0.1:3000", "default", func() (desktopRuntimeFile, string, bool) { return desktopRuntimeFile{}, "", false }) {
		t.Fatal("absent desktop runtime should NOT be classified as local desktop")
	}
}

func TestCmdLinkEmitsJSON(t *testing.T) {
	oldStdout := os.Stdout
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	os.Stdout = w
	defer func() {
		os.Stdout = oldStdout
	}()

	c := &Client{URL: "https://notes.example.com", URLSource: "profile"}
	cmdLink(c, []string{"Page_XYZ", "--chat", "Msg_1"})
	_ = w.Close()

	raw, err := io.ReadAll(r)
	if err != nil {
		t.Fatal(err)
	}
	var decoded linkResult
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("invalid json from cmdLink: %v (raw=%s)", err, string(raw))
	}
	if decoded.PreferredURL != "https://notes.example.com/?page=Page_XYZ&chat=Msg_1" ||
		decoded.DesktopURL != "heinote://open?page=Page_XYZ&chat=Msg_1" ||
		decoded.PwaProtocolURL != "web+heinote://open?page=Page_XYZ&chat=Msg_1" ||
		decoded.IsLocalDesktop || decoded.Target != "page" {
		t.Fatalf("unexpected cmdLink JSON: %+v", decoded)
	}
}

func TestOneNoteImportValidationAndDirPacking(t *testing.T) {
	if err := validateImportSourceAndMode("onenote", "auto"); err != nil {
		t.Fatalf("expected valid onenote auto mode: %v", err)
	}
	if err := validateImportSourceAndMode("onenote", "canvas"); err != nil {
		t.Fatalf("expected valid onenote canvas mode: %v", err)
	}
	if err := validateImportSourceAndMode("obsidian", "canvas"); err == nil {
		t.Fatalf("expected --mode to be rejected for obsidian")
	}
	if err := validateImportSourceAndMode("onenote", "invalid"); err == nil {
		t.Fatalf("expected invalid mode to be rejected")
	}
	if err := validateImportSourceAndMode("folder", ""); err != nil {
		t.Fatalf("expected valid folder source: %v", err)
	}
	if err := validateImportSourceAndMode("folder", "auto"); err == nil {
		t.Fatalf("expected --mode to be rejected for folder")
	}
	if err := validateImportFileExt("folder", "notes.txt"); err != nil {
		t.Fatalf("expected .txt accepted for folder: %v", err)
	}
	if err := validateImportFileExt("folder", "schema.sql"); err != nil {
		t.Fatalf("expected .sql accepted for folder: %v", err)
	}
	if err := validateImportFileExt("folder", "bundle.zip"); err != nil {
		t.Fatalf("expected .zip accepted for folder: %v", err)
	}
	if err := validateImportFileExt("folder", "photo.png"); err == nil {
		t.Fatalf("expected .png rejected for folder")
	}
	if err := validateImportFileExt("onenote", "notebook.onepkg"); err != nil {
		t.Fatalf("expected .onepkg accepted: %v", err)
	}
	if err := validateImportFileExt("onenote", "Section.one"); err != nil {
		t.Fatalf("expected .one accepted: %v", err)
	}
	if err := validateImportFileExt("onenote", "notes.txt"); err == nil {
		t.Fatalf("expected .txt rejected for onenote")
	}

	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "Open Notebook.onetoc2"), []byte("toc"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "Notes.one"), []byte("sec"), 0o644); err != nil {
		t.Fatal(err)
	}
	recycleDir := filepath.Join(dir, "OneNote_RecycleBin")
	if err := os.MkdirAll(recycleDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(recycleDir, "Deleted.one"), []byte("del"), 0o644); err != nil {
		t.Fatal(err)
	}

	zipPath, title, err := packDirZipE(dir, "onenote")
	if err != nil {
		t.Fatalf("packDirZipE failed: %v", err)
	}
	defer os.Remove(zipPath)
	if title == "" {
		t.Fatalf("expected non-empty vault title")
	}

	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		t.Fatal(err)
	}
	defer zr.Close()
	var names []string
	for _, f := range zr.File {
		names = append(names, f.Name)
		if strings.Contains(f.Name, "OneNote_RecycleBin") {
			t.Fatalf("OneNote_RecycleBin must be excluded from packed zip: %s", f.Name)
		}
	}
	if len(names) != 2 {
		t.Fatalf("expected 2 packed OneNote files, got %v", names)
	}

	emptyDir := t.TempDir()
	if _, _, err := packDirZipE(emptyDir, "onenote"); err == nil {
		t.Fatalf("expected error packing directory without .one files")
	}
}

func TestFolderImportDirPacking(t *testing.T) {
	dir := t.TempDir()
	sub := filepath.Join(dir, "2018")
	gitDir := filepath.Join(dir, ".git")
	nmDir := filepath.Join(dir, "node_modules", "pkg")
	for _, d := range []string{sub, gitDir, nmDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	files := map[string][]byte{
		filepath.Join(dir, ".DS_Store"):        []byte("junk"),
		filepath.Join(gitDir, "HEAD"):          []byte("ref: refs/heads/main"),
		filepath.Join(nmDir, "index.js"):       []byte("module.exports = 1"),
		filepath.Join(dir, "photo.png"):        {0x89, 0x50, 0x4e, 0x47, 0x00},
		filepath.Join(sub, "old.txt"):          []byte("hello txt"),
		filepath.Join(dir, "app.php"):          []byte("<?php echo 1;"),
		filepath.Join(dir, "README"):           []byte("plain readme"),
	}
	for p, b := range files {
		if err := os.WriteFile(p, b, 0o644); err != nil {
			t.Fatal(err)
		}
	}

	zipPath, title, err := packDirZipE(dir, "folder")
	if err != nil {
		t.Fatalf("packDirZipE folder failed: %v", err)
	}
	defer os.Remove(zipPath)
	if title == "" {
		t.Fatalf("expected non-empty folder title")
	}

	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		t.Fatal(err)
	}
	defer zr.Close()
	var names []string
	for _, f := range zr.File {
		names = append(names, f.Name)
		if strings.Contains(f.Name, ".DS_Store") || strings.Contains(f.Name, ".git") ||
			strings.Contains(f.Name, "node_modules") || strings.HasSuffix(f.Name, ".png") {
			t.Fatalf("noise or binary file must be excluded from folder zip: %s", f.Name)
		}
	}
	if len(names) != 3 {
		t.Fatalf("expected 3 packed text/code files, got %v", names)
	}

	singleZip, singleTitle, err := packSingleFolderFileZipE(filepath.Join(sub, "old.txt"))
	if err != nil {
		t.Fatalf("packSingleFolderFileZipE failed: %v", err)
	}
	defer os.Remove(singleZip)
	if singleTitle != "old" {
		t.Fatalf("expected title 'old', got %q", singleTitle)
	}
	if _, _, err := packSingleFolderFileZipE(filepath.Join(dir, "photo.png")); err == nil {
		t.Fatalf("expected error packing binary single file")
	}
}

func TestTodoColorCommands(t *testing.T) {
	var seen []string
	var bodies []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		seen = append(seen, r.Method+" "+r.URL.RequestURI())
		bodies = append(bodies, string(raw))
		w.WriteHeader(200)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()

	oldStdout := os.Stdout
	devNull, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	os.Stdout = devNull
	defer func() {
		os.Stdout = oldStdout
		_ = devNull.Close()
	}()

	c := &Client{URL: srv.URL, Token: "notes_test", AutoUpdate: false, HTTP: srv.Client()}

	cmdTodos(c, []string{"--status", "active", "--color", "blue"})
	cmdTodoAdd(c, []string{"发布检查", "--color", "pink"})
	cmdTodoEdit(c, []string{"todo_1", "--color", "green"})
	cmdTodoEdit(c, []string{"todo_1", "--clear-color"})
	cmdTodoColorLabel(c, []string{"blue", "研发"})
	cmdTodoColorLabel(c, []string{"blue", "--clear"})

	wantSeen := []string{
		"GET /api/v1/todos?color=blue&status=active",
		"POST /api/v1/todos",
		"PATCH /api/v1/todos/todo_1",
		"PATCH /api/v1/todos/todo_1",
		"PUT /api/v1/todos/colors",
		"PUT /api/v1/todos/colors",
	}
	if len(seen) != len(wantSeen) {
		t.Fatalf("expected %d requests, got %d (%v)", len(wantSeen), len(seen), seen)
	}
	for i, want := range wantSeen {
		if seen[i] != want {
			t.Fatalf("req[%d]: got %q, want %q", i, seen[i], want)
		}
	}
	if !strings.Contains(bodies[1], `"color":"pink"`) {
		t.Fatalf("expected todo-add color pink, got %s", bodies[1])
	}
	if !strings.Contains(bodies[2], `"color":"green"`) {
		t.Fatalf("expected todo-edit color green, got %s", bodies[2])
	}
	if !strings.Contains(bodies[3], `"color":null`) {
		t.Fatalf("expected todo-edit --clear-color null, got %s", bodies[3])
	}
	if !strings.Contains(bodies[4], `"labels":{"blue":"研发"}`) {
		t.Fatalf("expected todo-color-label set body, got %s", bodies[4])
	}
	if !strings.Contains(bodies[5], `"labels":{"blue":null}`) {
		t.Fatalf("expected todo-color-label clear body, got %s", bodies[5])
	}
}

func TestParseExportFilename(t *testing.T) {
	now := time.Date(2026, 12, 10, 22, 30, 0, 0, time.UTC)
	cases := []struct {
		header string
		want   string
	}{
		{`attachment; filename="notes-export-2026-12-10.zip"`, "notes-export-2026-12-10.zip"},
		{`attachment; filename=notes-custom.zip`, "notes-custom.zip"},
		{`attachment; filename="../../evil.zip"`, "evil.zip"},
		{`attachment; filename="..\\evil.zip"`, "notes-export-2026-12-10.zip"},
		{`attachment; filename=".."`, "notes-export-2026-12-10.zip"},
		{``, "notes-export-2026-12-10.zip"},
	}
	for _, tc := range cases {
		if got := parseExportFilename(tc.header, now); got != tc.want {
			t.Fatalf("parseExportFilename(%q) = %q, want %q", tc.header, got, tc.want)
		}
	}
}

func TestExportCommand(t *testing.T) {
	var seen []string
	var auths []string
	zipBytes := []byte("PK\x03\x04dummy-zip-payload")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.Method+" "+r.URL.RequestURI())
		auths = append(auths, r.Header.Get("Authorization"))
		if r.URL.Query().Get("space") == "forbidden" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(403)
			_, _ = w.Write([]byte(`{"error":"此令牌未被授权访问该空间。","code":"scope_forbidden"}`))
			return
		}
		if r.URL.Query().Get("space") == "busy" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(429)
			_, _ = w.Write([]byte(`{"error":"导出忙","code":"export_busy"}`))
			return
		}
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Disposition", `attachment; filename="notes-export-2026-12-10.zip"`)
		w.WriteHeader(200)
		_, _ = w.Write(zipBytes)
	}))
	defer srv.Close()

	c := &Client{URL: srv.URL, Token: "notes_export_tok", AutoUpdate: false, HTTP: srv.Client()}

	// 1. --out <file>
	tmpDir := t.TempDir()
	outFile := filepath.Join(tmpDir, "nested", "custom.zip")
	st, payload, err := exportZipE(c, "", outFile, io.Discard)
	if err != nil || st != 200 {
		t.Fatalf("exportZipE file failed: status=%d err=%v", st, err)
	}
	gotBytes, err := os.ReadFile(outFile)
	if err != nil || !bytes.Equal(gotBytes, zipBytes) {
		t.Fatalf("saved zip mismatch: err=%v bytes=%q", err, gotBytes)
	}
	m, _ := payload.(map[string]any)
	if m["saved"] != outFile || m["bytes"] != int64(len(zipBytes)) {
		t.Fatalf("unexpected payload: %#v", payload)
	}

	// 2. --out <existing-dir>
	existingDir := filepath.Join(tmpDir, "dir")
	if err := os.MkdirAll(existingDir, 0o755); err != nil {
		t.Fatal(err)
	}
	st, payload, err = exportZipE(c, "personal", existingDir, io.Discard)
	if err != nil || st != 200 {
		t.Fatalf("exportZipE dir failed: status=%d err=%v", st, err)
	}
	wantInDir := filepath.Join(existingDir, "notes-export-2026-12-10.zip")
	if got, err := os.ReadFile(wantInDir); err != nil || !bytes.Equal(got, zipBytes) {
		t.Fatalf("saved zip in dir mismatch: err=%v bytes=%q", err, got)
	}
	m, _ = payload.(map[string]any)
	if m["saved"] != wantInDir || m["space"] != "personal" {
		t.Fatalf("unexpected dir payload: %#v", payload)
	}

	// 3. --out - writes raw bytes to stdout writer
	var stdoutBuf bytes.Buffer
	st, payload, err = exportZipE(c, "", "-", &stdoutBuf)
	if err != nil || st != 200 || payload != nil {
		t.Fatalf("exportZipE stdout failed: status=%d payload=%#v err=%v", st, payload, err)
	}
	if !bytes.Equal(stdoutBuf.Bytes(), zipBytes) {
		t.Fatalf("stdout zip mismatch: got %q", stdoutBuf.Bytes())
	}

	// 4. Default outPath == "" saves into current working directory
	cwdDir := filepath.Join(tmpDir, "cwd")
	if err := os.MkdirAll(cwdDir, 0o755); err != nil {
		t.Fatal(err)
	}
	origWD, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(cwdDir); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chdir(origWD) }()

	st, payload, err = exportZipE(c, "", "", io.Discard)
	if err != nil || st != 200 {
		t.Fatalf("exportZipE cwd failed: status=%d err=%v", st, err)
	}
	if got, err := os.ReadFile(filepath.Join(cwdDir, "notes-export-2026-12-10.zip")); err != nil || !bytes.Equal(got, zipBytes) {
		t.Fatalf("cwd default file mismatch: err=%v bytes=%q", err, got)
	}

	// 5. Non-200 JSON responses (403, 429) leave no target or temp files
	errTarget := filepath.Join(tmpDir, "should-not-exist.zip")
	st, payload, err = exportZipE(c, "forbidden", errTarget, io.Discard)
	if err != nil || st != 403 {
		t.Fatalf("expected 403 payload without go err, got status=%d err=%v", st, err)
	}
	if em, ok := payload.(map[string]any); !ok || em["code"] != "scope_forbidden" {
		t.Fatalf("expected scope_forbidden json error, got %#v", payload)
	}
	if _, statErr := os.Stat(errTarget); !os.IsNotExist(statErr) {
		t.Fatalf("error response must not create target file")
	}

	st, payload, err = exportZipE(c, "busy", errTarget, io.Discard)
	if err != nil || st != 429 {
		t.Fatalf("expected 429 payload without go err, got status=%d err=%v", st, err)
	}
	if em, ok := payload.(map[string]any); !ok || em["code"] != "export_busy" {
		t.Fatalf("expected export_busy json error, got %#v", payload)
	}

	entries, err := os.ReadDir(tmpDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".heinote-export-") {
			t.Fatalf("unexpected temp file left behind: %s", entry.Name())
		}
	}

	wantSeen := []string{
		"GET /api/v1/export",
		"GET /api/v1/export?space=personal",
		"GET /api/v1/export",
		"GET /api/v1/export",
		"GET /api/v1/export?space=forbidden",
		"GET /api/v1/export?space=busy",
	}
	if len(seen) != len(wantSeen) {
		t.Fatalf("expected %d requests, got %d (%v)", len(wantSeen), len(seen), seen)
	}
	for i, want := range wantSeen {
		if seen[i] != want {
			t.Fatalf("req[%d]: got %q, want %q", i, seen[i], want)
		}
		if auths[i] != "Bearer notes_export_tok" {
			t.Fatalf("auth[%d]: got %q", i, auths[i])
		}
	}
}

func TestRawPageExport(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/pages/p_sql/raw":
			_, _ = w.Write([]byte(`{"id":"p_sql","fileName":"stevedb.sql","ext":".sql","content":"SELECT 1;\n"}`))
		case "/api/v1/pages/p_evil/raw":
			_, _ = w.Write([]byte(`{"id":"p_evil","fileName":"../../evil.sql","ext":".sql","content":"SELECT 2;"}`))
		default:
			w.WriteHeader(400)
			_, _ = w.Write([]byte(`{"error":"不支持","code":"not_source_file"}`))
		}
	}))
	defer srv.Close()

	c := &Client{URL: srv.URL, Token: "notes_raw_tok", AutoUpdate: false, HTTP: srv.Client()}

	// 1. stdout mode
	var stdoutBuf bytes.Buffer
	st, payload, err := rawPageE(c, "p_sql", "", &stdoutBuf)
	if err != nil || st != 200 || payload != nil {
		t.Fatalf("stdout rawPageE failed: status=%d payload=%#v err=%v", st, payload, err)
	}
	if stdoutBuf.String() != "SELECT 1;\n" {
		t.Fatalf("unexpected stdout: %q", stdoutBuf.String())
	}

	// 2. directory target picks server fileName safely
	tmpDir := t.TempDir()
	st, payload, err = rawPageE(c, "p_sql", tmpDir, io.Discard)
	if err != nil || st != 200 {
		t.Fatalf("dir rawPageE failed: status=%d err=%v", st, err)
	}
	wantPath := filepath.Join(tmpDir, "stevedb.sql")
	if got, err := os.ReadFile(wantPath); err != nil || string(got) != "SELECT 1;\n" {
		t.Fatalf("saved raw file mismatch: err=%v content=%q", err, got)
	}

	// 3. path traversal in fileName is stripped to basename
	st, _, err = rawPageE(c, "p_evil", tmpDir, io.Discard)
	if err != nil || st != 200 {
		t.Fatalf("evil rawPageE failed: status=%d err=%v", st, err)
	}
	if got, err := os.ReadFile(filepath.Join(tmpDir, "evil.sql")); err != nil || string(got) != "SELECT 2;" {
		t.Fatalf("sanitized raw file mismatch: err=%v content=%q", err, got)
	}

	// 4. non-source page returns 400 error payload
	st, payload, err = rawPageE(c, "p_note", tmpDir, io.Discard)
	if err != nil || st != 400 {
		t.Fatalf("expected 400, got status=%d err=%v", st, err)
	}
	if em, ok := payload.(map[string]any); !ok || em["code"] != "not_source_file" {
		t.Fatalf("unexpected error payload: %#v", payload)
	}
}

func TestPageIconAndCoverFlags(t *testing.T) {
	tmpDir := t.TempDir()
	iconPath := filepath.Join(tmpDir, "icon.png")
	coverPath := filepath.Join(tmpDir, "cover.png")
	txtPath := filepath.Join(tmpDir, "notes.txt")
	pngBytes := []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
	if err := os.WriteFile(iconPath, pngBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(coverPath, pngBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(txtPath, []byte("not an image"), 0o644); err != nil {
		t.Fatal(err)
	}

	var uploadedScopes []string
	var uploadedNames []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == "GET" && r.URL.Path == "/api/v1/pages/page-1":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":       "page-1",
				"revision": "rev-1",
				"scope":    "kb-space",
			})
		case r.Method == "PUT" && strings.HasPrefix(r.URL.Path, "/api/v1/files/"):
			scope := strings.TrimPrefix(r.URL.Path, "/api/v1/files/")
			name := r.URL.Query().Get("name")
			uploadedScopes = append(uploadedScopes, scope)
			uploadedNames = append(uploadedNames, name)
			resp := map[string]any{
				"path":  "files/agent/" + name,
				"owner": "u1",
				"name":  name,
				"size":  len(pngBytes),
				"type":  "image/png",
			}
			if scope != "personal" {
				resp["space"] = scope
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(resp)
		default:
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": "unexpected " + r.Method + " " + r.URL.Path})
		}
	}))
	defer srv.Close()

	c := &Client{URL: srv.URL, Token: "notes_tok", AutoUpdate: false, HTTP: srv.Client()}

	// 1. create-page with emoji icon and preset cover (no HTTP calls needed).
	body, _, _, err := buildCreatePageBody(c, []string{"带外观页面", "--icon", "🚀", "--cover", "tide"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if body["icon"] != "🚀" || body["cover"] != "tide" {
		t.Fatalf("unexpected create appearance body: %#v", body)
	}

	// 2. create-page with --icon-file and --cover-file uploads to target scope.
	body, _, _, err = buildCreatePageBody(c, []string{"--title", "图片外观", "--space-id", "kb-space", "--icon-file", iconPath, "--cover-file", coverPath})
	if err != nil {
		t.Fatalf("unexpected error uploading icon/cover: %v", err)
	}
	if iconImg, ok := body["iconImage"].(map[string]any); !ok || iconImg["path"] != "files/agent/icon.png" || iconImg["space"] != "kb-space" {
		t.Fatalf("unexpected iconImage: %#v", body["iconImage"])
	}
	if coverImg, ok := body["coverImage"].(map[string]any); !ok || coverImg["path"] != "files/agent/cover.png" || coverImg["space"] != "kb-space" {
		t.Fatalf("unexpected coverImage: %#v", body["coverImage"])
	}

	// 3. update-page with --clear-icon / --clear-cover.
	id, patchBody, err := buildUpdatePageBody(c, []string{"page-1", "--clear-icon", "--clear-cover"})
	if err != nil {
		t.Fatalf("unexpected update error: %v", err)
	}
	if id != "page-1" || patchBody["baseRevision"] != "rev-1" || patchBody["icon"] != "" || patchBody["cover"] != "" {
		t.Fatalf("unexpected clear patch body: %#v", patchBody)
	}

	// 4. update-page with --icon-file uploads to page's own scope.
	_, patchBody, err = buildUpdatePageBody(c, []string{"page-1", "--icon-file", iconPath, "--cover", "dawn"})
	if err != nil {
		t.Fatalf("unexpected update upload error: %v", err)
	}
	if patchBody["cover"] != "dawn" {
		t.Fatalf("expected cover=dawn, got %#v", patchBody["cover"])
	}
	if iconImg, ok := patchBody["iconImage"].(map[string]any); !ok || iconImg["space"] != "kb-space" {
		t.Fatalf("expected iconImage in kb-space, got %#v", patchBody["iconImage"])
	}

	// 5. Validation errors: conflicting flags, bad preset, non-image file.
	for _, args := range [][]string{
		{"--title", "x", "--icon", "🚀", "--icon-file", iconPath},
		{"--title", "x", "--cover", "tide", "--cover-file", coverPath},
		{"--title", "x", "--cover", "neon"},
		{"--title", "x", "--icon-file", txtPath},
		{"--title", "x", "--cover-file", txtPath},
	} {
		if _, _, _, err := buildCreatePageBody(c, args); err == nil {
			t.Fatalf("expected error for create-page %v, got nil", args)
		}
	}
	for _, args := range [][]string{
		{"page-1", "--icon", "🚀", "--clear-icon"},
		{"page-1", "--cover", "tide", "--clear-cover"},
		{"page-1", "--cover", "invalid"},
		{"page-1"},
	} {
		if _, _, err := buildUpdatePageBody(c, args); err == nil {
			t.Fatalf("expected error for update-page %v, got nil", args)
		}
	}

	if len(uploadedScopes) != 3 || uploadedNames[0] != "icon.png" || uploadedNames[1] != "cover.png" || uploadedNames[2] != "icon.png" {
		t.Fatalf("unexpected uploads: scopes=%v names=%v", uploadedScopes, uploadedNames)
	}
}
