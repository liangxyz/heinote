package main

import (
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
)

func TestConfigRoundTripAndNormalize(t *testing.T) {
	dir := t.TempDir()

	// Missing config falls back to defaults.
	cfg, err := LoadConfig(dir)
	if err != nil {
		t.Fatalf("LoadConfig empty dir: %v", err)
	}
	if cfg.Host != DefaultHost || cfg.Port != DefaultPort || cfg.RegistrationOpen || !cfg.OpenOnStartup {
		t.Fatalf("unexpected defaults: %+v", cfg)
	}

	// Out-of-range values normalize cleanly.
	cfg.Host = "  "
	cfg.Port = 99999
	cfg.PublicURL = "https://notes.corp.internal/ "
	cfg.PreferredIP = " 10.1.2.3 "
	if err := SaveConfig(dir, cfg); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}
	loaded, err := LoadConfig(dir)
	if err != nil {
		t.Fatalf("LoadConfig saved: %v", err)
	}
	if loaded.Host != DefaultHost {
		t.Fatalf("expected default host, got %q", loaded.Host)
	}
	if loaded.Port != DefaultPort {
		t.Fatalf("expected default port, got %d", loaded.Port)
	}
	if loaded.PublicURL != "https://notes.corp.internal" {
		t.Fatalf("expected trimmed publicUrl, got %q", loaded.PublicURL)
	}
	if loaded.PreferredIP != "10.1.2.3" {
		t.Fatalf("expected trimmed preferredIp, got %q", loaded.PreferredIP)
	}
}

func TestFindAvailablePortStepsPastOccupied(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()
	occupiedPort := ln.Addr().(*net.TCPAddr).Port

	got, err := FindAvailablePort("127.0.0.1", occupiedPort)
	if err != nil {
		t.Fatalf("FindAvailablePort: %v", err)
	}
	if got == occupiedPort || got <= 0 {
		t.Fatalf("expected port != %d, got %d", occupiedPort, got)
	}
}

func TestRankLANAddressesAndResolveActiveURLs(t *testing.T) {
	ranked := RankLANAddresses([]LANAddress{
		{Address: "172.17.0.1", Interface: "docker0", Virtual: true},
		{Address: "100.64.0.8", Interface: "utun4", Virtual: true},
		{Address: "192.168.50.12", Interface: "en1", Virtual: false},
		{Address: "10.10.20.30", Interface: "en0", Virtual: false, Outbound: true},
	})
	if ranked[0].Address != "10.10.20.30" || !ranked[0].Preferred {
		t.Fatalf("expected outbound physical NIC first, got %+v", ranked)
	}
	if ranked[1].Address != "192.168.50.12" || ranked[1].Preferred {
		t.Fatalf("expected second physical NIC next, got %+v", ranked[1])
	}

	// Default auto mode uses preferred LAN IP for both ShareURL and OpenURL.
	auto := ResolveActiveURLs(DefaultConfig(), 3000, ranked)
	if auto.ShareURL != "http://10.10.20.30:3000" || auto.OpenURL != "http://10.10.20.30:3000" {
		t.Fatalf("unexpected auto urls: %+v", auto)
	}

	// Pinned NIC overrides auto detection.
	pinnedCfg := DefaultConfig()
	pinnedCfg.PreferredIP = "192.168.50.12"
	pinned := ResolveActiveURLs(pinnedCfg, 3456, ranked)
	if pinned.ShareURL != "http://192.168.50.12:3456" || pinned.OpenURL != "http://192.168.50.12:3456" {
		t.Fatalf("unexpected pinned urls: %+v", pinned)
	}

	// Explicit PublicURL wins over PreferredIP.
	pubCfg := pinnedCfg
	pubCfg.PublicURL = "https://notes.team.internal/"
	pub := ResolveActiveURLs(pubCfg, 3000, ranked)
	if pub.ShareURL != "https://notes.team.internal" || pub.OpenURL != "https://notes.team.internal" {
		t.Fatalf("unexpected public urls: %+v", pub)
	}

	// Offline fallback: ShareURL is empty, OpenURL falls back to loopback.
	offline := ResolveActiveURLs(DefaultConfig(), 3000, nil)
	if offline.ShareURL != "" || offline.OpenURL != "http://127.0.0.1:3000" {
		t.Fatalf("unexpected offline urls: %+v", offline)
	}
}

func TestResolveExternalURLCommandAndLinkMessageValidation(t *testing.T) {
	target := "https://example.com/docs?q=1"

	winCmd := ResolveExternalURLCommand("windows", target)
	if winCmd.Path != "rundll32" || len(winCmd.Args) != 2 || winCmd.Args[1] != target {
		t.Fatalf("unexpected windows external url cmd: %+v", winCmd)
	}
	macCmd := ResolveExternalURLCommand("darwin", target)
	if macCmd.Path != "open" || len(macCmd.Args) != 1 || macCmd.Args[0] != target {
		t.Fatalf("unexpected darwin external url cmd: %+v", macCmd)
	}
	linuxCmd := ResolveExternalURLCommand("linux", target)
	if linuxCmd.Path != "xdg-open" || len(linuxCmd.Args) != 1 || linuxCmd.Args[0] != target {
		t.Fatalf("unexpected linux external url cmd: %+v", linuxCmd)
	}

	if got, ok := ParseExternalLinkMessage("heinote:open-external:https://github.com/liu-zhengdong/heinote"); !ok || got != "https://github.com/liu-zhengdong/heinote" {
		t.Fatalf("expected valid https external link, got %q ok=%v", got, ok)
	}
	if got, ok := ParseExternalLinkMessage("heinote:open-external:mailto:hello@example.com"); !ok || got != "mailto:hello@example.com" {
		t.Fatalf("expected valid mailto external link, got %q ok=%v", got, ok)
	}
	invalid := []string{
		"",
		"other:https://example.com",
		"heinote:open-external:",
		"heinote:open-external:javascript:alert(1)",
		"heinote:open-external:file:///etc/passwd",
		"heinote:open-external:http:///missing-host",
		"heinote:open-external:https://example.com/\nnewline",
	}
	for _, raw := range invalid {
		if got, ok := ParseExternalLinkMessage(raw); ok {
			t.Fatalf("expected %q to be rejected, got %q", raw, got)
		}
	}

	if !originMatchesAny("http://10.1.2.3:3000/page", "http://127.0.0.1:3000", "http://10.1.2.3:3000") {
		t.Fatalf("expected matching LAN origin")
	}
	if originMatchesAny("https://evil.example", "http://127.0.0.1:3000", "http://10.1.2.3:3000") {
		t.Fatalf("expected foreign origin to be rejected")
	}
}

func TestParseWindowControlMessageAndBridgeJS(t *testing.T) {
	cases := []struct {
		raw       string
		wantOK    bool
		wantKind  string
		wantTheme string
	}{
		{"heinote:window:minimize", true, "minimize", ""},
		{"heinote:window:toggle-maximize", true, "toggle-maximize", ""},
		{"heinote:window:close", true, "close", ""},
		{"heinote:window:sync-state", true, "sync-state", ""},
		{"heinote:window:theme:light", true, "theme", "light"},
		{"heinote:window:theme:dark", true, "theme", "dark"},
		{"heinote:window:theme:purple", false, "", ""},
		{"heinote:window:exec:rm", false, "", ""},
		{"heinote:window:", false, "", ""},
		{"wails:drag", false, "", ""},
	}
	for _, tc := range cases {
		got, ok := ParseWindowControlMessage(tc.raw)
		if ok != tc.wantOK || got.Kind != tc.wantKind || got.Theme != tc.wantTheme {
			t.Fatalf("ParseWindowControlMessage(%q) = (%+v, %v), want (%s/%s, %v)",
				tc.raw, got, ok, tc.wantKind, tc.wantTheme, tc.wantOK)
		}
	}

	winJS := desktopBridgeJS("windows")
	if !containsSubstring(winJS, `var PLATFORM = "windows"`) ||
		!containsSubstring(winJS, `wails:resize:`) ||
		!containsSubstring(winJS, `wails:runtime:ready`) ||
		!containsSubstring(winJS, `DOMContentLoaded`) {
		t.Fatalf("expected windows platform, resize hook, runtime-ready handshake, and DOMContentLoaded sync in desktopBridgeJS")
	}
	macJS := desktopBridgeJS("darwin")
	if !containsSubstring(macJS, `var PLATFORM = "darwin"`) ||
		!containsSubstring(macJS, `wails:drag:doubleclick`) ||
		!containsSubstring(macJS, `wails:runtime:ready`) {
		t.Fatalf("expected darwin platform, doubleclick hook, and runtime-ready handshake in desktopBridgeJS")
	}
}

func TestIsTrustedWindowControlOrigin(t *testing.T) {
	isLocal := func(raw string) bool {
		return originMatchesAny(raw, "http://127.0.0.1:41932", "http://10.0.0.5:41932")
	}

	cases := []struct {
		name   string
		goos   string
		origin *application.OriginInfo
		want   bool
	}{
		{
			name:   "nil origin info allowed",
			goos:   "windows",
			origin: nil,
			want:   true,
		},
		{
			name: "windows webview2 main frame leaves IsMainFrame false",
			goos: "windows",
			origin: &application.OriginInfo{
				Origin:      "http://127.0.0.1:41932/?page=abc",
				TopOrigin:   "http://127.0.0.1:41932/?page=abc",
				IsMainFrame: false,
			},
			want: true,
		},
		{
			name: "windows main frame tolerates hash fragment difference",
			goos: "windows",
			origin: &application.OriginInfo{
				Origin:      "http://127.0.0.1:41932/?page=abc#block-1",
				TopOrigin:   "http://127.0.0.1:41932/?page=abc",
				IsMainFrame: false,
			},
			want: true,
		},
		{
			name: "windows cross-origin iframe rejected",
			goos: "windows",
			origin: &application.OriginInfo{
				Origin:      "https://evil.example/embed",
				TopOrigin:   "http://127.0.0.1:41932/?page=abc",
				IsMainFrame: false,
			},
			want: false,
		},
		{
			name: "windows about:blank or srcdoc iframe rejected",
			goos: "windows",
			origin: &application.OriginInfo{
				Origin:      "about:blank",
				TopOrigin:   "http://127.0.0.1:41932/?page=abc",
				IsMainFrame: false,
			},
			want: false,
		},
		{
			name: "windows same-origin different-path iframe rejected",
			goos: "windows",
			origin: &application.OriginInfo{
				Origin:      "http://127.0.0.1:41932/s/public-page",
				TopOrigin:   "http://127.0.0.1:41932/?page=abc",
				IsMainFrame: false,
			},
			want: false,
		},
		{
			name: "windows foreign top origin rejected even when matching",
			goos: "windows",
			origin: &application.OriginInfo{
				Origin:      "https://evil.example/",
				TopOrigin:   "https://evil.example/",
				IsMainFrame: false,
			},
			want: false,
		},
		{
			name: "macos main frame allowed",
			goos: "darwin",
			origin: &application.OriginInfo{
				Origin:      "http://127.0.0.1:41932/",
				TopOrigin:   "",
				IsMainFrame: true,
			},
			want: true,
		},
		{
			name: "macos child frame rejected",
			goos: "darwin",
			origin: &application.OriginInfo{
				Origin:      "http://127.0.0.1:41932/",
				TopOrigin:   "",
				IsMainFrame: false,
			},
			want: false,
		},
		{
			name: "macos foreign main frame rejected",
			goos: "darwin",
			origin: &application.OriginInfo{
				Origin:      "https://evil.example/",
				TopOrigin:   "",
				IsMainFrame: true,
			},
			want: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := isTrustedWindowControlOrigin(tc.origin, tc.goos, isLocal); got != tc.want {
				t.Fatalf("isTrustedWindowControlOrigin(%+v, %q) = %v, want %v", tc.origin, tc.goos, got, tc.want)
			}
		})
	}
}

func TestSingleInstanceActivatesFirstInstance(t *testing.T) {
	dir := t.TempDir()
	var activated atomic.Int32
	done := make(chan struct{}, 1)

	first, already, err := AcquireSingleInstance(dir, func() {
		activated.Add(1)
		select {
		case done <- struct{}{}:
		default:
		}
	})
	if err != nil || already || first == nil {
		t.Fatalf("first acquire failed: already=%v err=%v", already, err)
	}
	defer first.Close()

	second, already2, err := AcquireSingleInstance(dir, nil)
	if err != nil || !already2 || second != nil {
		t.Fatalf("second acquire should detect running instance: already=%v err=%v", already2, err)
	}

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for activation callback")
	}
	if activated.Load() != 1 {
		t.Fatalf("expected 1 activation, got %d", activated.Load())
	}
}

func TestServerManagerStartAndGracefulStdinShutdown(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node binary not on PATH")
	}

	baseDir := t.TempDir()
	appDir := filepath.Join(t.TempDir(), "app")
	if err := os.MkdirAll(filepath.Join(appDir, "server"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Tiny Node script mimicking HeiNote's /api/health and HEINOTE_EXIT_ON_STDIN_EOF shutdown.
	stub := `
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const port = Number(process.env.PORT);
const host = process.env.HOST || "127.0.0.1";
const marker = path.join(process.env.DATA_DIR, "env-check.json");
fs.writeFileSync(marker, JSON.stringify({
  host,
  port,
  publicUrl: process.env.PUBLIC_URL || "",
  registrationOpen: process.env.REGISTRATION_OPEN || "",
}));

const server = http.createServer((req, res) => {
  if (req.url === "/api/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }
  if (req.method === "POST" && req.url === "/api/auth/desktop/ticket") {
    if (!process.env.HEINOTE_DESKTOP_SECRET || req.headers["x-desktop-secret"] !== process.env.HEINOTE_DESKTOP_SECRET) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "forbidden" }));
      return;
    }
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ ticket: "stub-ticket-123456" }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(port, host);

const shutdown = () => {
  fs.writeFileSync(path.join(process.env.DATA_DIR, "clean-exit"), "ok");
  server.close(() => process.exit(0));
};
if (process.env.HEINOTE_EXIT_ON_STDIN_EOF === "1") {
  process.stdin.resume();
  process.stdin.once("end", shutdown);
  process.stdin.once("close", shutdown);
}
process.once("SIGTERM", shutdown);
`
	entry := filepath.Join(appDir, "server", "index.mjs")
	if err := os.WriteFile(entry, []byte(stub), 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewServerManager(baseDir, ServerLayout{
		NodeBin:    nodeBin,
		AppDir:     appDir,
		Entrypoint: entry,
	}, nil)

	cfg := DefaultConfig()
	cfg.Host = "127.0.0.1"
	cfg.Port = 39123
	cfg.PreferredIP = "10.8.8.8"

	port, err := mgr.Start(cfg)
	if err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	if port <= 0 {
		t.Fatalf("expected valid port, got %d", port)
	}
	running, activePort, lastErr := mgr.Status()
	if !running || activePort != port || lastErr != "" {
		t.Fatalf("unexpected status: running=%v port=%d err=%q", running, activePort, lastErr)
	}

	rawEnv, err := os.ReadFile(filepath.Join(dataDirPath(baseDir), "env-check.json"))
	if err != nil {
		t.Fatalf("read env marker: %v", err)
	}
	expectedPublic := fmt.Sprintf("http://10.8.8.8:%d", port)
	if string(rawEnv) == "" || !containsSubstring(string(rawEnv), expectedPublic) {
		t.Fatalf("expected PUBLIC_URL %q in %s", expectedPublic, string(rawEnv))
	}

	ticket, err := mgr.MintLaunchTicket()
	if err != nil {
		t.Fatalf("MintLaunchTicket failed: %v", err)
	}
	if ticket != "stub-ticket-123456" {
		t.Fatalf("unexpected ticket: %q", ticket)
	}
	enterURL := BuildDesktopEnterURL(expectedPublic, ticket)
	if enterURL != expectedPublic+"/api/auth/desktop/enter?ticket=stub-ticket-123456" {
		t.Fatalf("unexpected enter url: %q", enterURL)
	}

	mgr.Stop()
	if _, err := os.Stat(filepath.Join(dataDirPath(baseDir), "clean-exit")); err != nil {
		t.Fatalf("expected graceful shutdown marker file: %v", err)
	}
}

func containsSubstring(s, sub string) bool {
	return len(sub) == 0 || (len(s) >= len(sub) && indexOf(s, sub) >= 0)
}

func indexOf(s, sub string) int {
	for i := 0; i <= len(s)-len(sub); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}
