package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func TestResolveActiveAppPromotesPendingUpdateOnNextLaunch(t *testing.T) {
	baseDir := t.TempDir()
	bundledDir := filepath.Join(t.TempDir(), "bundled")
	if err := os.MkdirAll(filepath.Join(bundledDir, "server"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(bundledDir, "package.json"), []byte(`{"version":"0.1.97"}`), 0o644)
	_ = os.WriteFile(filepath.Join(bundledDir, "server", "index.mjs"), []byte("console.log('bundled')"), 0o644)

	stagedDir := filepath.Join(updateVersionsDir(baseDir), "0.1.98")
	if err := os.MkdirAll(filepath.Join(stagedDir, "server"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(stagedDir, "dist"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(stagedDir, "package.json"), []byte(`{"version":"0.1.98"}`), 0o644)
	_ = os.WriteFile(filepath.Join(stagedDir, "server", "index.mjs"), []byte("console.log('v98')"), 0o644)
	_ = os.WriteFile(filepath.Join(stagedDir, "dist", "index.html"), []byte("<!doctype html>"), 0o644)
	_ = os.WriteFile(filepath.Join(stagedDir, "desktop-app-manifest.json"), []byte(`{"name":"heinote-desktop-app","version":"0.1.98","minLauncherVersion":"0.0.0","minNodeMajor":24}`), 0o644)

	if err := SavePendingAppRecord(baseDir, PendingAppRecord{
		Version:    "0.1.98",
		AppDir:     stagedDir,
		PreparedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("SavePendingAppRecord: %v", err)
	}

	active := ResolveActiveApp(baseDir, bundledDir, "0.1.97")
	if active.Source != "hot_update" || active.Version != "0.1.98" || active.AppDir != stagedDir {
		t.Fatalf("expected pending update to be promoted on launch, got %+v", active)
	}
	if _, err := LoadPendingAppRecord(baseDir); err == nil {
		t.Fatal("expected pending.json to be cleared after promotion")
	}
	rec, err := LoadActiveAppRecord(baseDir)
	if err != nil || rec.Version != "0.1.98" || rec.PreviousAppDir != bundledDir {
		t.Fatalf("expected active.json with rollback target, got rec=%+v err=%v", rec, err)
	}

	// If a newer full installer is later installed, stale pending is discarded and bundled wins.
	_ = SavePendingAppRecord(baseDir, PendingAppRecord{
		Version:    "0.1.98",
		AppDir:     stagedDir,
		PreparedAt: time.Now().UTC(),
	})
	_ = os.WriteFile(filepath.Join(bundledDir, "package.json"), []byte(`{"version":"0.1.99"}`), 0o644)
	afterInstaller := ResolveActiveApp(baseDir, bundledDir, "0.1.99")
	if afterInstaller.Source != "bundled" || afterInstaller.Version != "0.1.99" {
		t.Fatalf("expected newer bundled installer to win over pending, got %+v", afterInstaller)
	}
	if _, err := LoadPendingAppRecord(baseDir); err == nil {
		t.Fatal("expected stale pending.json to be removed when bundled is newer")
	}
}

func TestDesktopControlServerAuthStatusChangelogAndApply(t *testing.T) {
	stagedDir := t.TempDir()
	changelogJSON := `{"releases":[{"version":"0.1.98","date":"2026-12-10","items":[{"category":"feature","text":"支持应用内一键更新"}]}]}`
	if err := os.WriteFile(filepath.Join(stagedDir, "changelog.json"), []byte(changelogJSON), 0o644); err != nil {
		t.Fatal(err)
	}

	secret := "0123456789abcdef0123456789abcdef"
	var checkCalls, applyCalls atomic.Int32
	ctrl, err := StartDesktopControlServer(DesktopControlHandlers{
		GetSecret: func() string { return secret },
		GetStatus: func() DesktopUpdateStatus {
			return DesktopUpdateStatus{
				Managed:         true,
				CurrentVersion:  "0.1.97",
				LauncherVersion: "0.1.97",
				State:           "ready",
				Available:       true,
				LatestVersion:   "0.1.98",
				Mode:            "hot_update",
				Staged:          true,
			}
		},
		GetStagedDir: func() string { return stagedDir },
		TriggerCheck: func() DesktopUpdateStatus {
			checkCalls.Add(1)
			return DesktopUpdateStatus{Managed: true, State: "checking"}
		},
		TriggerApply: func() (DesktopUpdateStatus, int) {
			applyCalls.Add(1)
			return DesktopUpdateStatus{Managed: true, State: "applying", Available: true, LatestVersion: "0.1.98", Mode: "hot_update", Staged: true}, http.StatusAccepted
		},
	})
	if err != nil {
		t.Fatalf("StartDesktopControlServer: %v", err)
	}
	defer ctrl.Close()

	// Missing secret must be rejected with 403.
	resp, err := http.Get(ctrl.URL() + "/desktop/update/status")
	if err != nil {
		t.Fatalf("GET status unauth: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 without secret, got %d", resp.StatusCode)
	}

	// Authorized status returns ready state.
	req, _ := http.NewRequest(http.MethodGet, ctrl.URL()+"/desktop/update/status", nil)
	req.Header.Set("X-Desktop-Secret", secret)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET status auth: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	var status DesktopUpdateStatus
	if err := json.NewDecoder(resp.Body).Decode(&status); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if !status.Available || !status.Staged || status.LatestVersion != "0.1.98" {
		t.Fatalf("unexpected status: %+v", status)
	}

	// Authorized changelog serves staged changelog.json.
	clReq, _ := http.NewRequest(http.MethodGet, ctrl.URL()+"/desktop/update/changelog", nil)
	clReq.Header.Set("X-Desktop-Secret", secret)
	clResp, err := http.DefaultClient.Do(clReq)
	if err != nil {
		t.Fatalf("GET changelog: %v", err)
	}
	defer clResp.Body.Close()
	if clResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for staged changelog, got %d", clResp.StatusCode)
	}

	// Authorized check & apply invoke handlers.
	chkReq, _ := http.NewRequest(http.MethodPost, ctrl.URL()+"/desktop/update/check", nil)
	chkReq.Header.Set("X-Desktop-Secret", secret)
	chkResp, err := http.DefaultClient.Do(chkReq)
	if err != nil {
		t.Fatalf("POST check: %v", err)
	}
	chkResp.Body.Close()
	if chkResp.StatusCode != http.StatusAccepted || checkCalls.Load() != 1 {
		t.Fatalf("expected 202 and 1 check call, got %d / %d", chkResp.StatusCode, checkCalls.Load())
	}

	appReq, _ := http.NewRequest(http.MethodPost, ctrl.URL()+"/desktop/update/apply", nil)
	appReq.Header.Set("X-Desktop-Secret", secret)
	appResp, err := http.DefaultClient.Do(appReq)
	if err != nil {
		t.Fatalf("POST apply: %v", err)
	}
	appResp.Body.Close()
	if appResp.StatusCode != http.StatusAccepted || applyCalls.Load() != 1 {
		t.Fatalf("expected 202 and 1 apply call, got %d / %d", appResp.StatusCode, applyCalls.Load())
	}
}

func TestCheckUpdateSilentPreDownloadsAndReusesStagedBundle(t *testing.T) {
	archiveBytes, archiveSHA := makeTarGz(t, map[string]string{
		"package.json":              `{"name":"heinote","version":"0.1.98"}`,
		"desktop-app-manifest.json": `{"name":"heinote-desktop-app","version":"0.1.98","minLauncherVersion":"0.0.0","minNodeMajor":24}`,
		"server/index.mjs":          `console.log("ok")`,
		"dist/index.html":           `<!doctype html>`,
		"changelog.json":            `{"releases":[{"version":"0.1.98","date":"2026-12-10","items":[]}]}`,
	})

	var downloads atomic.Int32
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/liu-zhengdong/heinote/releases/latest":
			_ = json.NewEncoder(w).Encode(githubReleaseResponse{
				TagName: "v0.1.98",
				HTMLURL: srv.URL + "/releases/v0.1.98",
				Assets: []githubReleaseAsset{
					{Name: "heinote-desktop-app-v0.1.98.tar.gz", BrowserDownloadURL: srv.URL + "/app.tar.gz"},
					{Name: "heinote-desktop-app-v0.1.98.tar.gz.sha256", BrowserDownloadURL: srv.URL + "/app.tar.gz.sha256"},
				},
			})
		case "/app.tar.gz":
			downloads.Add(1)
			_, _ = w.Write(archiveBytes)
		case "/app.tar.gz.sha256":
			_, _ = fmt.Fprintf(w, "%s  heinote-desktop-app-v0.1.98.tar.gz\n", archiveSHA)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	baseDir := t.TempDir()
	app := &DesktopApp{
		baseDir:   baseDir,
		cfg:       Config{UpdateAPIBase: srv.URL},
		activeApp: ActiveApp{Version: "0.1.97", Source: "bundled"},
	}

	app.checkUpdateSilent()

	st := app.desktopUpdateStatus()
	if !st.Available || !st.Staged || st.State != "ready" || st.LatestVersion != "0.1.98" || st.Mode != "hot_update" {
		t.Fatalf("expected pre-downloaded ready status, got %+v", st)
	}
	if downloads.Load() != 1 {
		t.Fatalf("expected 1 download, got %d", downloads.Load())
	}
	pending, err := LoadPendingAppRecord(baseDir)
	if err != nil || pending.Version != "0.1.98" {
		t.Fatalf("expected pending.json persisted, got rec=%+v err=%v", pending, err)
	}

	// Second silent check must reuse the already staged version without re-downloading.
	app.checkUpdateSilent()
	if downloads.Load() != 1 {
		t.Fatalf("expected second check to reuse staged bundle (1 download), got %d", downloads.Load())
	}
}

func TestCheckUpdateSilentDoesNotRedownloadWhenLauncherTooOld(t *testing.T) {
	origVersion := Version
	Version = "0.1.97"
	t.Cleanup(func() { Version = origVersion })

	archiveBytes, archiveSHA := makeTarGz(t, map[string]string{
		"package.json":              `{"name":"heinote","version":"0.1.99"}`,
		"desktop-app-manifest.json": `{"name":"heinote-desktop-app","version":"0.1.99","minLauncherVersion":"0.1.99","minNodeMajor":24}`,
		"server/index.mjs":          `console.log("ok")`,
		"dist/index.html":           `<!doctype html>`,
	})

	var downloads atomic.Int32
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/liu-zhengdong/heinote/releases/latest":
			_ = json.NewEncoder(w).Encode(githubReleaseResponse{
				TagName: "v0.1.99",
				HTMLURL: srv.URL + "/releases/v0.1.99",
				Assets: []githubReleaseAsset{
					{Name: "heinote-desktop-app-v0.1.99.tar.gz", BrowserDownloadURL: srv.URL + "/app.tar.gz"},
					{Name: "heinote-desktop-app-v0.1.99.tar.gz.sha256", BrowserDownloadURL: srv.URL + "/app.tar.gz.sha256"},
				},
			})
		case "/app.tar.gz":
			downloads.Add(1)
			_, _ = w.Write(archiveBytes)
		case "/app.tar.gz.sha256":
			_, _ = fmt.Fprintf(w, "%s  heinote-desktop-app-v0.1.99.tar.gz\n", archiveSHA)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	baseDir := t.TempDir()
	app := &DesktopApp{
		baseDir:   baseDir,
		cfg:       Config{UpdateAPIBase: srv.URL},
		activeApp: ActiveApp{Version: "0.1.97", Source: "bundled"},
	}

	// First check downloads once and learns v0.1.99 requires launcher >= 0.1.99.
	app.checkUpdateSilent()
	st := app.desktopUpdateStatus()
	if !st.Available || st.Mode != "installer" || st.State != "installer_required" || st.LatestVersion != "0.1.99" {
		t.Fatalf("expected installer_required status after first check, got %+v", st)
	}
	if downloads.Load() != 1 {
		t.Fatalf("expected 1 download on initial check, got %d", downloads.Load())
	}

	// Subsequent 10-minute silent checks must NOT re-download the hot-update archive.
	app.checkUpdateSilent()
	app.checkUpdateSilent()
	if downloads.Load() != 1 {
		t.Fatalf("expected subsequent silent checks not to re-download, got %d", downloads.Load())
	}
	st = app.desktopUpdateStatus()
	if !st.Available || st.Mode != "installer" || st.State != "installer_required" {
		t.Fatalf("expected installer_required preserved on subsequent checks, got %+v", st)
	}

	// Simulating app restart: a fresh DesktopApp must honor the persisted marker too.
	restarted := &DesktopApp{
		baseDir:   baseDir,
		cfg:       Config{UpdateAPIBase: srv.URL},
		activeApp: ActiveApp{Version: "0.1.97", Source: "bundled"},
	}
	restarted.checkUpdateSilent()
	if downloads.Load() != 1 {
		t.Fatalf("expected restart check not to re-download, got %d", downloads.Load())
	}
	st = restarted.desktopUpdateStatus()
	if !st.Available || st.Mode != "installer" || st.State != "installer_required" {
		t.Fatalf("expected installer_required preserved after restart, got %+v", st)
	}

	// Once the launcher itself is upgraded to satisfy minLauncherVersion, hot-update resumes normally.
	Version = "0.1.99"
	upgraded := &DesktopApp{
		baseDir:   baseDir,
		cfg:       Config{UpdateAPIBase: srv.URL},
		activeApp: ActiveApp{Version: "0.1.98", Source: "bundled"},
	}
	upgraded.checkUpdateSilent()
	if downloads.Load() != 2 {
		t.Fatalf("expected upgraded launcher to allow hot-update download (2 total), got %d", downloads.Load())
	}
	st = upgraded.desktopUpdateStatus()
	if !st.Available || !st.Staged || st.Mode != "hot_update" || st.State != "ready" {
		t.Fatalf("expected staged hot_update after launcher upgrade, got %+v", st)
	}
	if _, err := LoadInstallerRequiredRecord(baseDir); !os.IsNotExist(err) {
		t.Fatalf("expected stale installer-required.json cleared, got err=%v", err)
	}
}
