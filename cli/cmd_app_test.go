package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAnalyzeAppHTML_CleanAndViolations(t *testing.T) {
	t.Run("clean self-contained app with data-theme", func(t *testing.T) {
		html := `<!doctype html>
<html>
<head>
<style>
  :root { --bg: #fff; }
  html[data-theme="dark"] { --bg: #111; }
  body { background: var(--bg); }
</style>
</head>
<body>
  <!-- fetch("https://example.com") in HTML comment must not trigger -->
  <div id="app">Hello</div>
  <script>
    // localStorage.getItem("x") in line comment must not trigger
    /* fetch("https://example.com") in block comment must not trigger */
    window.notes.ready().then(async () => {
      const db = window.notes.databases[0];
      if (!db) return;
      const list = await db.rows.list({ limit: 5 });
      if (list.rows[0]) {
        await db.rows.update({
          requestId: "r-1",
          rowId: list.rows[0].id,
          baseRevision: list.rows[0].revision,
          title: "Updated",
        });
      }
      await db.rows.create({ requestId: "r-2", title: "New" });
    });
  </script>
</body>
</html>`
		rep := analyzeAppHTML(html, true)
		if len(rep.Errors) != 0 {
			t.Fatalf("expected 0 errors, got %+v", rep.Errors)
		}
		if len(rep.Warnings) != 0 {
			t.Fatalf("expected 0 warnings, got %+v", rep.Warnings)
		}
	})

	t.Run("detects CSP, storage, syntax, theme, and notes issues", func(t *testing.T) {
		html := `<!doctype html>
<html>
<head>
  <link rel="stylesheet" href="https://cdn.example.com/a.css">
  <script src="https://cdn.example.com/a.js"></script>
  <style>
    @import url("https://fonts.googleapis.com/css2");
    @media (prefers-color-scheme: dark) { body { background: #000; } }
    .hero { background-image: url(https://img.example.com/bg.png); }
  </style>
</head>
<body>
  <img src="https://img.example.com/a.png">
  <script>
    localStorage.setItem("k", "v");
    fetch("https://api.example.com/x");
    window.notes.databases[0].rows.create({ title: "no rid" });
    window.notes.databases[0].rows.update({ rowId: "1" });
  </script>
</body>
</html>`
		rep := analyzeAppHTML(html, false)
		codes := map[string]bool{}
		for _, e := range rep.Errors {
			codes[e.Code] = true
		}
		for _, w := range rep.Warnings {
			codes[w.Code] = true
		}
		want := []string{
			"csp_external_link",
			"csp_external_script",
			"csp_css_import",
			"csp_external_css_url",
			"csp_external_media",
			"sandbox_storage_blocked",
			"csp_network_api",
			"theme_media_only",
			"notes_missing_request_id",
			"notes_missing_update_fields",
		}
		for _, code := range want {
			if !codes[code] {
				t.Errorf("expected issue code %q, got errors=%+v warnings=%+v", code, rep.Errors, rep.Warnings)
			}
		}
		if len(rep.Infos) == 0 || rep.Infos[0].Code != "notes_no_bindings_configured" {
			t.Errorf("expected notes_no_bindings_configured info, got %+v", rep.Infos)
		}
	})

	t.Run("empty and oversized sources", func(t *testing.T) {
		if rep := analyzeAppHTML("   ", false); len(rep.Errors) == 0 || rep.Errors[0].Code != "empty_source" {
			t.Fatalf("expected empty_source, got %+v", rep.Errors)
		}
		huge := strings.Repeat("a", appSourceBudgetBytes+10)
		rep := analyzeAppHTML(huge, false)
		found := false
		for _, e := range rep.Errors {
			if e.Code == "size_exceeded" {
				found = true
			}
		}
		if !found {
			t.Fatalf("expected size_exceeded, got %+v", rep.Errors)
		}
	})
}

func TestBuildAppDocument_PreservesLineNumbersAndSafeInjection(t *testing.T) {
	src := "<!doctype html>\n<html>\n<!-- <head>fake</head> -->\n<head>\n<title>t</title>\n</head>\n<body>\n<script>\nthrow new Error('line 9');\n</script>\n</body>\n</html>"
	doc := buildAppDocument(src, "dark", true)

	if !strings.Contains(doc, `<html data-theme="dark">`) {
		t.Fatalf("expected data-theme injected onto <html>")
	}
	// CSP meta must be injected after the REAL <head>, not inside the HTML comment.
	commentEnd := strings.Index(doc, "-->")
	metaIdx := strings.Index(doc, `http-equiv="Content-Security-Policy"`)
	if metaIdx < commentEnd {
		t.Fatalf("CSP meta was injected before HTML comment closed: commentEnd=%d metaIdx=%d", commentEnd, metaIdx)
	}
	// Single-line shim injection must keep original script line number intact.
	origLine := strings.Count(src[:strings.Index(src, "throw new Error")], "\n") + 1
	docLine := strings.Count(doc[:strings.Index(doc, "throw new Error")], "\n") + 1
	if origLine != docLine {
		t.Fatalf("expected line number preserved (%d), got %d", origLine, docLine)
	}
}

func TestAppSandboxServer_MockAndReadOnlyGuard(t *testing.T) {
	mockData := map[string]any{
		"id":    "db-1",
		"title": "待办表",
		"rows": []any{
			map[string]any{"id": "r1", "title": "第一条", "revision": "rev-1", "values": map[string]any{"status": "进行中"}},
			map[string]any{"id": "r2", "title": "第二条", "revision": "rev-2", "values": map[string]any{"status": "已完成"}},
		},
	}
	store, bindings, err := newAppMockStore(mockData)
	if err != nil {
		t.Fatalf("newAppMockStore failed: %v", err)
	}

	// Read-only sandbox blocks writes with preview code
	roSrv := newAppSandboxServer(nil, "", "<html><body>ok</body></html>", bindings, store, true, false)
	if err := roSrv.start(0); err != nil {
		t.Fatalf("start failed: %v", err)
	}
	defer roSrv.close()

	postCall := func(baseURL string, body map[string]any) map[string]any {
		b, _ := json.Marshal(body)
		resp, err := http.Post(baseURL+"/__api/call", "application/json", bytes.NewReader(b))
		if err != nil {
			t.Fatalf("POST /__api/call failed: %v", err)
		}
		defer resp.Body.Close()
		var out map[string]any
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatalf("decode failed: %v", err)
		}
		return out
	}

	listRes := postCall(roSrv.baseURL, map[string]any{
		"runId": "run-1",
		"op":    "rows.list",
		"args":  map[string]any{"db": "db-1", "query": "第一"},
	})
	if listRes["ok"] != true {
		t.Fatalf("expected rows.list ok, got %+v", listRes)
	}
	data := listRes["data"].(map[string]any)
	if int(data["total"].(float64)) != 1 {
		t.Fatalf("expected filtered total=1, got %+v", data["total"])
	}

	blocked := postCall(roSrv.baseURL, map[string]any{
		"runId": "run-1",
		"op":    "rows.create",
		"args":  map[string]any{"db": "db-1", "requestId": "req-1", "title": "blocked"},
	})
	if blocked["ok"] != false || blocked["code"] != "preview" {
		t.Fatalf("expected preview error on read-only write, got %+v", blocked)
	}

	// Writable sandbox supports create + update
	rwSrv := newAppSandboxServer(nil, "", "<html><body>ok</body></html>", bindings, store, false, false)
	if err := rwSrv.start(0); err != nil {
		t.Fatalf("start rw failed: %v", err)
	}
	defer rwSrv.close()

	created := postCall(rwSrv.baseURL, map[string]any{
		"runId": "run-2",
		"op":    "rows.create",
		"args":  map[string]any{"db": "db-1", "requestId": "req-2", "title": "第三条"},
	})
	if created["ok"] != true {
		t.Fatalf("expected rows.create ok, got %+v", created)
	}
	newRow := created["data"].(map[string]any)
	updated := postCall(rwSrv.baseURL, map[string]any{
		"runId": "run-2",
		"op":    "rows.update",
		"args": map[string]any{
			"db":           "db-1",
			"requestId":    "req-3",
			"rowId":        newRow["id"],
			"baseRevision": newRow["revision"],
			"title":        "第三条-改",
		},
	})
	if updated["ok"] != true || updated["data"].(map[string]any)["title"] != "第三条-改" {
		t.Fatalf("expected rows.update ok, got %+v", updated)
	}
}

func TestAppSandboxServer_ProxiesLiveAPI(t *testing.T) {
	var seenAuth string
	var seenPaths []string
	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenAuth = r.Header.Get("Authorization")
		seenPaths = append(seenPaths, r.Method+" "+r.URL.Path)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == "GET" && r.URL.Path == "/api/v1/databases/db-live":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":       "db-live",
				"title":    "线上表",
				"revision": "rev-db-1",
				"page": map[string]any{
					"kind": "database",
					"database": map[string]any{
						"properties": []any{map[string]any{"id": "p1", "name": "状态", "type": "select"}},
						"views":      []any{},
					},
				},
			})
		case r.Method == "POST" && r.URL.Path == "/api/v1/databases/db-live/query":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"databaseId": "db-live",
				"revision":   "rev-db-1",
				"rows":       []any{map[string]any{"id": "row-1", "title": "线上条目", "revision": "r-1", "values": map[string]any{}}},
				"total":      1,
				"hasMore":    false,
				"nextOffset": nil,
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer apiSrv.Close()

	client := &Client{URL: apiSrv.URL, Token: "notes_live_token", HTTP: apiSrv.Client()}
	bindings := []appBoundDB{{ID: "db-live", Title: "线上表", Read: true, Write: false}}
	srv := newAppSandboxServer(client, "", "<html><body>ok</body></html>", bindings, nil, true, false)
	if err := srv.start(0); err != nil {
		t.Fatalf("start failed: %v", err)
	}
	defer srv.close()

	for _, op := range []string{"schema", "rows.list"} {
		body, _ := json.Marshal(map[string]any{"runId": "live-1", "op": op, "args": map[string]any{"db": "db-live"}})
		resp, err := http.Post(srv.baseURL+"/__api/call", "application/json", bytes.NewReader(body))
		if err != nil {
			t.Fatalf("call %s failed: %v", op, err)
		}
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		resp.Body.Close()
		if out["ok"] != true {
			t.Fatalf("op %s failed: %+v", op, out)
		}
	}
	if seenAuth != "Bearer notes_live_token" {
		t.Fatalf("expected Bearer token forwarded, got %q", seenAuth)
	}
	if len(seenPaths) != 2 {
		t.Fatalf("expected 2 proxied calls, got %+v", seenPaths)
	}
}

func TestAppStaticCheck_AllowsNotesFetchButBlocksRawFetch(t *testing.T) {
	okHTML := `<!doctype html><html><body><script>
		window.notes.ready().then(async () => {
			await window.notes.fetch("weather", { path: "now" });
		});
	</script></body></html>`
	r1 := analyzeAppHTML(okHTML, false)
	for _, issue := range r1.Errors {
		if issue.Code == "csp_network_api" {
			t.Fatalf("expected window.notes.fetch to be allowed, got error: %+v", issue)
		}
	}

	badHTML := `<!doctype html><html><body><script>
		fetch("https://example.com/api");
	</script></body></html>`
	r2 := analyzeAppHTML(badHTML, false)
	found := false
	for _, issue := range r2.Errors {
		if issue.Code == "csp_network_api" {
			found = true
		}
	}
	if !found {
		t.Fatalf("expected raw fetch() to still trigger csp_network_api error")
	}
}

func TestAppCheck_EndToEndHeadlessIfBrowserAvailable(t *testing.T) {
	browser := detectHeadlessBrowser("")
	if browser == "" {
		t.Skip("no headless browser installed in this environment")
	}

	tmpDir := t.TempDir()
	goodPath := filepath.Join(tmpDir, "good.html")
	goodHTML := `<!doctype html>
<html>
<head>
<style>
  :root { --bg: #fff; --fg: #111; }
  html[data-theme="dark"] { --bg: #121212; --fg: #eee; }
  body { background: var(--bg); color: var(--fg); }
</style>
</head>
<body>
  <h1 id="out">loading</h1>
  <script>
    window.notes.ready().then(async () => {
      const res = await window.notes.databases[0].rows.list({ limit: 5 });
      document.getElementById("out").textContent = "COUNT=" + res.total;
    });
  </script>
</body>
</html>`
	if err := os.WriteFile(goodPath, []byte(goodHTML), 0o644); err != nil {
		t.Fatal(err)
	}

	store, bindings, err := newAppMockStore(map[string]any{
		"id":    "db-test",
		"title": "测试库",
		"rows":  []any{map[string]any{"title": "A"}, map[string]any{"title": "B"}},
	})
	if err != nil {
		t.Fatal(err)
	}

	srv := newAppSandboxServer(nil, goodPath, goodHTML, bindings, store, true, false)
	if err := srv.start(0); err != nil {
		t.Fatal(err)
	}
	defer srv.close()

	shotPath := filepath.Join(tmpDir, "dark.png")
	targetURL := srv.baseURL + "/?bare=1&theme=dark&run=e2e-1&wait=3000"
	if err := runHeadlessCapture(browser, targetURL, shotPath, 800, 600, 3000); err != nil {
		t.Fatalf("runHeadlessCapture failed: %v", err)
	}
	if !isFile(shotPath) {
		t.Fatalf("expected screenshot written at %s", shotPath)
	}
	rep := srv.snapshotRun("e2e-1")
	if rep == nil || rep.Snapshot == nil {
		t.Fatalf("expected snapshot recorded, got %+v", rep)
	}
	if !strings.Contains(rep.Snapshot.TextPreview, "COUNT=2") {
		t.Fatalf("expected rendered text COUNT=2, got %q", rep.Snapshot.TextPreview)
	}
	if rep.Snapshot.ThemeAttr != "dark" {
		t.Fatalf("expected themeAttr=dark, got %q", rep.Snapshot.ThemeAttr)
	}
	if len(rep.Errors) != 0 || len(rep.CSPViolations) != 0 {
		t.Fatalf("expected zero errors/csp violations, got errors=%+v csp=%+v", rep.Errors, rep.CSPViolations)
	}
}
