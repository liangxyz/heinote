package main

import (
	"errors"
	"fmt"
	"net/http"
	"path/filepath"
	"runtime"
	"time"
)

func (a *DesktopApp) setTemporaryUpdateNote(msg string, duration time.Duration) {
	a.mu.Lock()
	a.updateNote = msg
	a.updateNoteTime = time.Now().Add(duration)
	a.mu.Unlock()
	a.refreshUpdateMenuItem()
	go func() {
		time.Sleep(duration)
		a.mu.Lock()
		if time.Now().After(a.updateNoteTime) {
			a.updateNote = ""
		}
		a.mu.Unlock()
		a.refreshUpdateMenuItem()
	}()
}

func (a *DesktopApp) setUpdateMenu(title string, disabled bool) {
	if a.mUpdate == nil {
		return
	}
	a.onUIThread(func() {
		a.mUpdate.SetLabel(title)
		a.mUpdate.SetEnabled(!disabled)
		a.flushTrayMenusUI()
	})
}

func (a *DesktopApp) stagedUpdateDir() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.stagedUpdate == nil {
		return ""
	}
	return a.stagedUpdate.AppDir
}

func (a *DesktopApp) desktopUpdateStatus() DesktopUpdateStatus {
	a.mu.Lock()
	defer a.mu.Unlock()

	curVer := a.activeApp.Version
	if curVer == "" {
		curVer = normalizeVersion(Version)
	}
	status := DesktopUpdateStatus{
		Managed:         true,
		CurrentVersion:  curVer,
		LauncherVersion: normalizeVersion(Version),
		State:           "idle",
	}

	if a.stagedUpdate != nil && IsNewerVersion(a.stagedUpdate.Version, curVer) {
		status.Available = true
		status.LatestVersion = a.stagedUpdate.Version
		status.Mode = "hot_update"
		status.Staged = true
	} else if a.pendingUpdate != nil && a.pendingUpdate.HasUpdate && IsNewerVersion(a.pendingUpdate.LatestVersion, curVer) {
		status.Available = true
		status.LatestVersion = a.pendingUpdate.LatestVersion
		if a.pendingUpdate.NeedsInstallerOnly {
			status.Mode = "installer"
		} else {
			status.Mode = "hot_update"
		}
	}

	switch {
	case a.updating:
		status.State = "applying"
	case status.Staged:
		status.State = "ready"
	case status.Available && status.Mode == "installer":
		status.State = "installer_required"
	case a.preDownloading:
		status.State = "downloading"
	case status.Available:
		status.State = "ready"
	case a.checkingUpdate:
		status.State = "checking"
	case a.lastUpdateErr != "":
		status.State = "error"
		status.Error = a.lastUpdateErr
	}
	return status
}

func (a *DesktopApp) triggerCheckFromUI() DesktopUpdateStatus {
	a.mu.Lock()
	busy := a.updating || a.checkingUpdate || a.preDownloading
	if !busy {
		a.checkingUpdate = true
		a.lastUpdateErr = ""
	}
	a.mu.Unlock()
	if !busy {
		go a.checkUpdateSilent()
	}
	return a.desktopUpdateStatus()
}

func (a *DesktopApp) triggerApplyFromUI() (DesktopUpdateStatus, int) {
	a.mu.Lock()
	if a.updating || a.migrating {
		a.mu.Unlock()
		return a.desktopUpdateStatus(), http.StatusConflict
	}
	pending := a.pendingUpdate
	cfg := a.cfg
	curVer := a.activeApp.Version
	a.updating = true
	a.updateNote = ""
	a.lastUpdateErr = ""
	a.mu.Unlock()

	go func() {
		// Give the local HTTP server a brief moment to flush the 202 response
		// back to the browser before stopping/restarting Node.
		time.Sleep(150 * time.Millisecond)
		a.executeUpdate(cfg, curVer, pending)
	}()
	return a.desktopUpdateStatus(), http.StatusAccepted
}

func (a *DesktopApp) markInstallerRequired(check UpdateCheckResult, minLauncherVersion string) UpdateCheckResult {
	check.NeedsInstallerOnly = true
	a.mu.Lock()
	cp := check
	a.pendingUpdate = &cp
	a.stagedUpdate = nil
	a.mu.Unlock()
	ClearPendingAppRecord(a.baseDir)
	if minLauncherVersion != "" {
		if err := SaveInstallerRequiredRecord(a.baseDir, InstallerRequiredRecord{
			Version:            check.LatestVersion,
			MinLauncherVersion: minLauncherVersion,
			RecordedAt:         time.Now().UTC(),
		}); err != nil {
			a.appendUpdateLog("save installer-required record v%s warning: %v", check.LatestVersion, err)
		}
	}
	return check
}

func (a *DesktopApp) preDownloadHotUpdate(cfg Config, check UpdateCheckResult) {
	a.stageMu.Lock()
	defer a.stageMu.Unlock()

	a.mu.Lock()
	curVer := a.activeApp.Version
	if !IsNewerVersion(check.LatestVersion, curVer) {
		a.mu.Unlock()
		return
	}
	if a.pendingUpdate != nil && a.pendingUpdate.HasUpdate && a.pendingUpdate.NeedsInstallerOnly &&
		CompareSemver(a.pendingUpdate.LatestVersion, check.LatestVersion) == 0 {
		a.mu.Unlock()
		return
	}
	if IsInstallerRequiredForVersion(a.baseDir, check.LatestVersion, Version) {
		a.mu.Unlock()
		return
	}
	if a.stagedUpdate != nil && CompareSemver(a.stagedUpdate.Version, check.LatestVersion) == 0 {
		if _, ok := IsStagedAppReady(a.stagedUpdate.AppDir, check.LatestVersion, Version); ok {
			a.mu.Unlock()
			return
		}
	}
	a.preDownloading = true
	a.mu.Unlock()
	defer func() {
		a.mu.Lock()
		a.preDownloading = false
		a.mu.Unlock()
		a.refreshUpdateMenuItem()
	}()

	downloadClient := NewUpdateHTTPClient(3*time.Minute, cfg.ProxyURL)
	stagedDir, manifest, err := DownloadAndStageAppUpdate(downloadClient, a.baseDir, check, Version)
	if err != nil {
		if errors.Is(err, ErrLauncherUpdateRequired) {
			a.markInstallerRequired(check, manifest.MinLauncherVersion)
			a.appendUpdateLog("background check detected v%s requires newer launcher", check.LatestVersion)
			return
		}
		a.appendUpdateLog("background pre-download v%s failed: %v", check.LatestVersion, err)
		return
	}

	rec := PendingAppRecord{
		Version:    normalizeVersion(check.LatestVersion),
		AppDir:     stagedDir,
		PreparedAt: time.Now().UTC(),
	}
	if err := SavePendingAppRecord(a.baseDir, rec); err != nil {
		a.appendUpdateLog("save pending update record v%s warning: %v", rec.Version, err)
	}
	if _, cliErr := EnsureLocalCLICached(downloadClient, filepath.Join(stagedDir, "cli"), resolveCLIWebBase(cfg.UpdateAPIBase), DefaultUpdateRepo, rec.Version, runtime.GOOS, runtime.GOARCH); cliErr != nil {
		a.appendUpdateLog("pre-download host CLI v%s warning: %v", rec.Version, cliErr)
	} else {
		a.appendUpdateLog("pre-downloaded host CLI v%s into %s", rec.Version, filepath.Join(stagedDir, "cli"))
	}
	a.mu.Lock()
	a.stagedUpdate = &rec
	a.lastUpdateErr = ""
	a.mu.Unlock()
	a.appendUpdateLog("pre-downloaded hot update v%s to %s (ready for one-click or next launch)", rec.Version, stagedDir)
}

func (a *DesktopApp) ensureHostCLICached(cfg Config, appDir, version string) {
	ver := normalizeVersion(version)
	if ver == "" || CLIAssetName(ver, runtime.GOOS, runtime.GOARCH) == "" {
		return
	}
	dataDir := ResolveDataDir(a.baseDir, cfg)
	appCLIDir := filepath.Join(appDir, "cli")
	cacheDir := filepath.Join(dataDir, "cli-cache", "v"+ver)
	if HasLocalCLIBinary(appCLIDir, ver, runtime.GOOS, runtime.GOARCH) || HasLocalCLIBinary(cacheDir, ver, runtime.GOOS, runtime.GOARCH) {
		return
	}

	targetDir := ResolveHostCLITargetDir(a.baseDir, appDir, dataDir, ver)
	key := ver + "|" + targetDir
	a.cliSyncMu.Lock()
	if a.cliSyncInFlight == nil {
		a.cliSyncInFlight = make(map[string]bool)
	}
	if a.cliSyncInFlight[key] {
		a.cliSyncMu.Unlock()
		return
	}
	a.cliSyncInFlight[key] = true
	a.cliSyncMu.Unlock()
	defer func() {
		a.cliSyncMu.Lock()
		delete(a.cliSyncInFlight, key)
		a.cliSyncMu.Unlock()
	}()

	client := NewUpdateHTTPClient(90*time.Second, cfg.ProxyURL)
	if binPath, err := EnsureLocalCLICached(client, targetDir, resolveCLIWebBase(cfg.UpdateAPIBase), DefaultUpdateRepo, ver, runtime.GOOS, runtime.GOARCH); err != nil {
		a.appendUpdateLog("sync host CLI v%s warning: %v", ver, err)
	} else {
		a.appendUpdateLog("cached host CLI v%s at %s", ver, binPath)
	}
}

func (a *DesktopApp) checkUpdateSilent() {
	a.mu.Lock()
	if a.updating {
		a.checkingUpdate = false
		a.mu.Unlock()
		return
	}
	a.checkingUpdate = true
	cfg := a.cfg
	curVer := a.activeApp.Version
	var cachedPending *UpdateCheckResult
	if a.pendingUpdate != nil {
		cp := *a.pendingUpdate
		cachedPending = &cp
	}
	a.mu.Unlock()

	defer func() {
		a.mu.Lock()
		a.checkingUpdate = false
		a.mu.Unlock()
		a.refreshUpdateMenuItem()
	}()

	client := NewUpdateHTTPClient(20*time.Second, cfg.ProxyURL)
	res, err := CheckForUpdate(client, cfg.UpdateAPIBase, DefaultUpdateRepo, curVer)
	if err != nil {
		a.appendUpdateLog("background check failed: %v", err)
		return
	}
	syncInstallerRequirement(a.baseDir, Version, &res, cachedPending)
	a.mu.Lock()
	if res.HasUpdate {
		cp := res
		a.pendingUpdate = &cp
		if a.stagedUpdate != nil && CompareSemver(a.stagedUpdate.Version, res.LatestVersion) != 0 {
			a.stagedUpdate = nil
		}
	} else {
		a.pendingUpdate = nil
		a.stagedUpdate = nil
		ClearPendingAppRecord(a.baseDir)
	}
	a.lastUpdateErr = ""
	a.mu.Unlock()
	a.refreshUpdateMenuItem()

	if res.HasUpdate && !res.NeedsInstallerOnly {
		a.preDownloadHotUpdate(cfg, res)
	}
}

func (a *DesktopApp) handleUpdateClick() {
	a.mu.Lock()
	if a.updating || a.migrating {
		a.mu.Unlock()
		return
	}
	pending := a.pendingUpdate
	cfg := a.cfg
	curVer := a.activeApp.Version
	a.updating = true
	a.updateNote = ""
	a.lastUpdateErr = ""
	a.mu.Unlock()

	a.executeUpdate(cfg, curVer, pending)
}

func (a *DesktopApp) executeUpdate(cfg Config, curVer string, pending *UpdateCheckResult) {
	defer func() {
		a.mu.Lock()
		a.updating = false
		a.mu.Unlock()
		a.refreshMenu()
	}()

	a.setUpdateMenu("正在检查更新…", true)
	client := NewUpdateHTTPClient(30*time.Second, cfg.ProxyURL)
	check, err := RefreshPendingUpdate(client, cfg.UpdateAPIBase, DefaultUpdateRepo, curVer, pending)
	if err != nil {
		if pending == nil || !pending.HasUpdate {
			a.mu.Lock()
			a.lastUpdateErr = err.Error()
			a.mu.Unlock()
			a.appendUpdateLog("check failed: %v", err)
			a.setTemporaryUpdateNote("检查更新失败（请查看运行日志）", 4*time.Second)
			return
		}
		a.appendUpdateLog("refresh check before update failed (using cached v%s): %v", check.LatestVersion, err)
	} else {
		syncInstallerRequirement(a.baseDir, Version, &check, pending)
		a.mu.Lock()
		if check.HasUpdate {
			cp := check
			a.pendingUpdate = &cp
		} else {
			a.pendingUpdate = nil
			a.stagedUpdate = nil
			ClearPendingAppRecord(a.baseDir)
		}
		a.mu.Unlock()
	}
	if !check.HasUpdate {
		a.setTemporaryUpdateNote(fmt.Sprintf("已是最新版本 (v%s)", curVer), 3*time.Second)
		return
	}
	if check.NeedsInstallerOnly {
		a.runLauncherInstallerUpdate(cfg, check)
		return
	}

	// Reuse an already pre-downloaded & verified hot update when available;
	// otherwise download & stage under stageMu to avoid colliding with background pre-download.
	a.setUpdateMenu(fmt.Sprintf("正在下载更新 v%s…", check.LatestVersion), true)
	a.stageMu.Lock()
	nextAppDir := ""
	a.mu.Lock()
	if a.stagedUpdate != nil && CompareSemver(a.stagedUpdate.Version, check.LatestVersion) == 0 {
		if _, ok := IsStagedAppReady(a.stagedUpdate.AppDir, check.LatestVersion, Version); ok {
			nextAppDir = a.stagedUpdate.AppDir
		}
	}
	a.mu.Unlock()

	var stagedManifest DesktopAppManifest
	if nextAppDir == "" {
		downloadClient := NewUpdateHTTPClient(3*time.Minute, cfg.ProxyURL)
		var stageErr error
		nextAppDir, stagedManifest, stageErr = DownloadAndStageAppUpdate(downloadClient, a.baseDir, check, Version)
		err = stageErr
	} else {
		err = nil
	}
	a.stageMu.Unlock()

	if err != nil {
		if errors.Is(err, ErrLauncherUpdateRequired) {
			check = a.markInstallerRequired(check, stagedManifest.MinLauncherVersion)
			a.appendUpdateLog("v%s requires newer launcher; switching to in-app installer update", check.LatestVersion)
			a.runLauncherInstallerUpdate(cfg, check)
			return
		}
		a.mu.Lock()
		a.lastUpdateErr = err.Error()
		a.mu.Unlock()
		a.appendUpdateLog("stage v%s failed: %v", check.LatestVersion, err)
		a.setTemporaryUpdateNote("更新下载或校验失败（请查看日志）", 5*time.Second)
		return
	}

	// Switch runtime with automatic rollback on health failure.
	a.setUpdateMenu(fmt.Sprintf("正在切换到 v%s…", check.LatestVersion), true)
	prevDir := a.server.AppDir()
	prevVer := curVer
	if _, err := a.server.SwitchAppAndRestart(cfg, nextAppDir, check.LatestVersion); err != nil {
		a.mu.Lock()
		a.lastUpdateErr = err.Error()
		a.stagedUpdate = nil
		a.mu.Unlock()
		ClearPendingAppRecord(a.baseDir)
		a.appendUpdateLog("switch to v%s failed (rolled back): %v", check.LatestVersion, err)
		a.setTemporaryUpdateNote("新版本启动失败，已自动回滚", 5*time.Second)
		return
	}

	rec := ActiveAppRecord{
		Version:         check.LatestVersion,
		AppDir:          nextAppDir,
		PreviousVersion: prevVer,
		PreviousAppDir:  prevDir,
		UpdatedAt:       time.Now().UTC(),
	}
	_ = SaveActiveAppRecord(a.baseDir, rec)
	ClearPendingAppRecord(a.baseDir)
	PruneOldUpdateVersions(a.baseDir, nextAppDir, prevDir)

	a.mu.Lock()
	a.activeApp = ActiveApp{Version: check.LatestVersion, AppDir: nextAppDir, Source: "hot_update"}
	a.pendingUpdate = nil
	a.stagedUpdate = nil
	a.lastUpdateErr = ""
	a.mu.Unlock()
	go a.ensureHostCLICached(cfg, nextAppDir, check.LatestVersion)
	a.appendUpdateLog("updated hot app from v%s to v%s", prevVer, check.LatestVersion)
	a.setTemporaryUpdateNote(fmt.Sprintf("已更新到 v%s", check.LatestVersion), 4*time.Second)
}

func (a *DesktopApp) runLauncherInstallerUpdate(cfg Config, check UpdateCheckResult) {
	openFallback := func(note string) {
		target := check.InstallerURL
		if target == "" {
			target = check.ReleasePageURL
		}
		if target != "" {
			_ = OpenExternalURL(target)
		}
		a.setTemporaryUpdateNote(note, 5*time.Second)
	}

	if !check.HasInstallerAsset() {
		a.setUpdateMenu("正在获取新版客户端信息…", true)
		refreshClient := NewUpdateHTTPClient(30*time.Second, cfg.ProxyURL)
		if refreshed, err := RefreshPendingUpdate(refreshClient, cfg.UpdateAPIBase, DefaultUpdateRepo, a.currentAppVersion(), &check); err == nil && refreshed.HasUpdate && refreshed.HasInstallerAsset() {
			check = refreshed
			a.mu.Lock()
			cp := check
			a.pendingUpdate = &cp
			a.mu.Unlock()
		}
	}

	if !check.HasInstallerAsset() {
		a.appendUpdateLog("v%s installer asset or checksum unavailable; falling back to browser download", check.LatestVersion)
		openFallback(fmt.Sprintf("v%s 需安装新版客户端，已打开下载页", check.LatestVersion))
		return
	}

	a.setUpdateMenu(fmt.Sprintf("正在下载新版客户端 v%s…", check.LatestVersion), true)
	downloadClient := NewUpdateHTTPClient(10*time.Minute, cfg.ProxyURL)
	installerPath, err := DownloadInstallerUpdate(downloadClient, a.baseDir, check)
	if err != nil {
		a.mu.Lock()
		a.lastUpdateErr = err.Error()
		a.mu.Unlock()
		a.appendUpdateLog("download installer v%s failed: %v", check.LatestVersion, err)
		openFallback(fmt.Sprintf("下载新版客户端 v%s 失败，已打开下载页", check.LatestVersion))
		return
	}

	if err := BackupSQLiteFromDir(a.baseDir, a.currentDataDir(), check.LatestVersion); err != nil {
		a.appendUpdateLog("pre-installer sqlite backup warning: %v", err)
	}

	a.setUpdateMenu(fmt.Sprintf("正在启动安装程序 v%s…", check.LatestVersion), true)
	if err := LaunchSilentInstaller(installerPath); err != nil {
		if errors.Is(err, ErrInstallerCancelled) {
			a.appendUpdateLog("user cancelled launcher installer v%s", check.LatestVersion)
			a.setTemporaryUpdateNote("已取消客户端更新", 4*time.Second)
			return
		}
		a.appendUpdateLog("launch silent installer v%s failed: %v", check.LatestVersion, err)
		if openErr := openPathInOS(installerPath); openErr == nil {
			a.setTemporaryUpdateNote(fmt.Sprintf("已下载 v%s 安装包，请按提示完成安装", check.LatestVersion), 5*time.Second)
			return
		}
		openFallback(fmt.Sprintf("启动 v%s 安装程序失败，已打开下载页", check.LatestVersion))
		return
	}

	a.appendUpdateLog("launched silent installer %s for v%s; exiting for upgrade", installerPath, check.LatestVersion)
	a.requestQuit()
}

func (a *DesktopApp) refreshUpdateMenuItem() {
	if a.mUpdate == nil {
		return
	}
	a.mu.Lock()
	updating := a.updating
	note := a.updateNote
	pending := a.pendingUpdate
	staged := a.stagedUpdate
	curVer := a.activeApp.Version
	a.mu.Unlock()

	if updating {
		return
	}
	var label string
	switch {
	case note != "":
		label = note
	case staged != nil && IsNewerVersion(staged.Version, curVer):
		label = fmt.Sprintf("更新到 v%s（已就绪，点击重启生效）", staged.Version)
	case pending != nil && pending.HasUpdate:
		if pending.NeedsInstallerOnly {
			label = fmt.Sprintf("更新到 v%s（点击安装新版）", pending.LatestVersion)
		} else {
			label = fmt.Sprintf("更新到 v%s（点击立即热更）", pending.LatestVersion)
		}
	default:
		label = fmt.Sprintf("检查更新 (v%s)", curVer)
	}
	a.onUIThread(func() {
		a.mUpdate.SetEnabled(true)
		a.mUpdate.SetLabel(label)
		a.flushTrayMenusUI()
	})
}
