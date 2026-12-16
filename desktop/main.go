package main

import (
	"errors"
	"flag"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

const (
	maxNICMenuSlots               = 8
	backgroundUpdateCheckInterval = 10 * time.Minute
)

type DesktopApp struct {
	baseDir           string
	bundledAppDir     string
	layout            ServerLayout
	autoStart         bool
	noOpenFlag        bool
	pendingOpenFiles  []string
	pendingOpenURLs   []string
	pendingOpenWindow bool
	starting          bool

	mu             sync.Mutex
	stageMu        sync.Mutex
	cfg            Config
	activeApp      ActiveApp
	addrs          []LANAddress
	urls           ActiveURLs
	server         *ServerManager
	controlServer  *DesktopControlServer
	instance       *SingleInstance
	wailsApp       *application.App
	mainWindow     *application.WebviewWindow
	tray           *application.SystemTray
	trayMenu       *application.Menu
	nicSubmenu     *application.Menu
	windowLoaded     bool
	loadedOrigin     string
	readyOnce        sync.Once
	runtimeReadyOnce sync.Once
	quitting         atomic.Bool
	stopCh         chan struct{}
	stopOnce       sync.Once
	pendingUpdate  *UpdateCheckResult
	stagedUpdate   *PendingAppRecord
	checkingUpdate bool
	preDownloading bool
	updating       bool
	lastUpdateErr  string
	updateNote     string
	updateNoteTime time.Time
	cliSyncMu      sync.Mutex
	cliSyncInFlight map[string]bool

	migrating            bool
	migrationPhase       string
	migrationTarget      string
	migrationCopiedBytes int64
	migrationTotalBytes  int64
	migrationCopiedFiles int
	migrationTotalFiles  int
	lastMigrationErr     string
	lastMigrationWarn    string
	lastMigratedFrom     string

	// Menu items
	mOpen      *application.MenuItem
	mStatus    *application.MenuItem
	mCopyAgent *application.MenuItem
	mCopyShare *application.MenuItem
	mNICAuto   *application.MenuItem
	mNICSlots  []*application.MenuItem
	mNICValues []string
	mAutoStart *application.MenuItem
	mUpdate    *application.MenuItem
	mRestart   *application.MenuItem
}

func main() {
	autostartLaunch := flag.Bool("autostart", false, "launched silently at login")
	noOpen := flag.Bool("no-open", false, "do not open app window on startup")
	printVersion := flag.Bool("version", false, "print desktop launcher version and exit")
	flag.Parse()

	if *printVersion {
		fmt.Println(Version)
		return
	}

	if !ensureWebView2Available() {
		return
	}

	baseDir, err := DefaultBaseDir()
	if err != nil {
		fmt.Fprintf(os.Stderr, "HeiNote desktop error: %v\n", err)
		os.Exit(1)
	}
	cfg, err := LoadConfig(baseDir)
	if err != nil {
		cfg = DefaultConfig()
	}
	_ = SaveConfig(baseDir, cfg)

	initialFiles := collectMarkdownArgs(flag.Args())
	initialURLs := collectDeepLinkArgs(flag.Args())

	app := &DesktopApp{
		baseDir:          baseDir,
		autoStart:        *autostartLaunch,
		noOpenFlag:       *noOpen,
		pendingOpenFiles: initialFiles,
		pendingOpenURLs:  initialURLs,
		cfg:              cfg,
		stopCh:           make(chan struct{}),
	}

	instance, alreadyRunning, err := AcquireSingleInstanceWithLaunch(baseDir, initialFiles, initialURLs, func(files []string, urls []string) {
		if len(files) > 0 {
			app.openWithFiles(files)
		}
		if len(urls) > 0 {
			app.openWithURLs(urls)
		}
		if len(files) == 0 && len(urls) == 0 {
			app.openWindow()
		}
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "HeiNote single-instance lock error: %v\n", err)
		os.Exit(1)
	}
	if alreadyRunning {
		return
	}
	app.instance = instance

	layout, err := ResolveServerLayout()
	if err != nil {
		fmt.Fprintf(os.Stderr, "HeiNote layout error: %v\n", err)
		instance.Close()
		os.Exit(1)
	}
	bundledAppDir := layout.AppDir
	active := ResolveActiveApp(baseDir, bundledAppDir, Version)
	layout.AppDir = active.AppDir
	layout.Entrypoint = active.AppDir + string(os.PathSeparator) + "server" + string(os.PathSeparator) + "index.mjs"
	app.bundledAppDir = bundledAppDir
	app.activeApp = active
	app.layout = layout
	app.server = NewServerManager(baseDir, layout, func(_ error) {
		app.refreshMenu()
	})
	if ctrl, ctrlErr := StartDesktopControlServer(DesktopControlHandlers{
		GetSecret:        app.server.DesktopSecret,
		GetStatus:        app.desktopUpdateStatus,
		GetStagedDir:     app.stagedUpdateDir,
		TriggerCheck:     app.triggerCheckFromUI,
		TriggerApply:     app.triggerApplyFromUI,
		GetStorageStatus: app.desktopStorageStatus,
		InspectStorage:   app.inspectStorageFromUI,
		PickStorageDir:   app.pickStorageDirFromUI,
		OpenStorageDir:   app.openCurrentDataDir,
		MigrateStorage:   app.triggerStorageMigrateFromUI,
	}); ctrlErr == nil {
		app.controlServer = ctrl
		app.server.SetControlURL(ctrl.URL())
	} else {
		app.appendUpdateLog("desktop control server disabled: %v", ctrlErr)
	}

	wailsApp := application.New(application.Options{
		Name:        "小黑笔记",
		Description: "小黑笔记 (HeiNote)",
		Icon:        platformAppIcon(),
		FileAssociations: []string{
			".md",
			".markdown",
		},
		Mac: application.MacOptions{
			ApplicationShouldTerminateAfterLastWindowClosed: false,
		},
		Windows: application.WindowsOptions{
			DisableQuitOnLastWindowClosed: true,
			WebviewUserDataPath:           webviewDataDirPath(baseDir),
		},
		RawMessageHandler: app.handleWebviewRawMessage,
		ShouldQuit: func() bool {
			app.quitting.Store(true)
			return true
		},
		OnShutdown: app.onExit,
	})
	app.wailsApp = wailsApp

	app.setupWindowAndMenus()

	if err := wailsApp.Run(); err != nil {
		fmt.Fprintf(os.Stderr, "HeiNote desktop runtime error: %v\n", err)
		app.onExit()
		os.Exit(1)
	}
}

func (a *DesktopApp) setupWindowAndMenus() {
	win := a.wailsApp.Window.NewWithOptions(application.WebviewWindowOptions{
		Name:               "main",
		Title:              "小黑笔记",
		Width:              1320,
		Height:             860,
		MinWidth:           900,
		MinHeight:          600,
		Hidden:             true,
		Frameless:          runtime.GOOS == "windows",
		BackgroundColour:   application.NewRGB(0xf4, 0xf4, 0xf1),
		HTML:               startupSplashHTML,
		JS:                 currentDesktopBridgeJS(),
		ZoomControlEnabled: true,
		Mac: application.MacWindow{
			TitleBar: application.MacTitleBarHiddenInset,
		},
		Windows: application.WindowsWindow{
			Theme:                             application.SystemDefault,
			DisableFramelessWindowDecorations: false,
		},
	})
	win.RegisterHook(events.Common.WindowClosing, func(e *application.WindowEvent) {
		if a.quitting.Load() {
			return
		}
		e.Cancel()
		win.Hide()
	})
	// Re-inject the desktop bridge after every navigation on both macOS
	// (WKWebView) and Windows (WebView2). On Windows, WebviewWindowOptions.JS
	// is skipped if SetURL races ahead of initial inline HTML setup, and
	// Wails v3's WebviewWindow.ExecJS queues scripts until "wails:runtime:ready"
	// has been handled. Since HeiNote serves its own local Node HTTP app without
	// bundling @wailsio/runtime, explicitly mark runtime ready on first completed
	// navigation so ExecJS and window state pushes always execute immediately.
	injectBridge := func(_ *application.WindowEvent) {
		a.runtimeReadyOnce.Do(func() {
			win.HandleMessage("wails:runtime:ready")
		})
		win.ExecJS(currentDesktopBridgeJS())
		a.pushWindowStateUI(win)
	}
	win.OnWindowEvent(events.Mac.WebViewDidFinishNavigation, injectBridge)
	win.OnWindowEvent(events.Windows.WebViewNavigationCompleted, injectBridge)
	syncState := func(_ *application.WindowEvent) {
		a.syncWindowStateToWebview()
	}
	win.OnWindowEvent(events.Common.WindowMaximise, syncState)
	win.OnWindowEvent(events.Common.WindowUnMaximise, syncState)
	win.OnWindowEvent(events.Common.WindowRestore, syncState)
	win.OnWindowEvent(events.Common.WindowFullscreen, syncState)
	win.OnWindowEvent(events.Common.WindowUnFullscreen, syncState)
	a.mainWindow = win

	// Start the embedded server and background loops only after the native
	// Wails event loop, window, and system tray are fully initialized.
	a.wailsApp.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(_ *application.ApplicationEvent) {
		a.readyOnce.Do(func() {
			a.onReady()
		})
	})

	// Native macOS Dock reopen / custom URL / Markdown file open events.
	a.wailsApp.Event.OnApplicationEvent(events.Mac.ApplicationShouldHandleReopen, func(_ *application.ApplicationEvent) {
		go a.openWindow()
	})
	a.wailsApp.Event.OnApplicationEvent(events.Common.ApplicationLaunchedWithUrl, func(evt *application.ApplicationEvent) {
		if rawURL := evt.Context().URL(); rawURL != "" {
			go a.openWithURLs([]string{rawURL})
		}
	})
	a.wailsApp.Event.OnApplicationEvent(events.Common.ApplicationOpenedWithFile, func(evt *application.ApplicationEvent) {
		files := evt.Context().OpenedFiles()
		if len(files) == 0 {
			if single := evt.Context().Filename(); single != "" {
				files = []string{single}
			}
		}
		if len(files) > 0 {
			go a.openWithFiles(files)
		}
	})

	// macOS standard application menu so Cmd+C/V/X/Z/A/W/R/Zoom work natively.
	if runtime.GOOS == "darwin" {
		appMenu := a.wailsApp.NewMenu()
		appMenu.AddRole(application.AppMenu)
		appMenu.AddRole(application.EditMenu)
		appMenu.AddRole(application.ViewMenu)
		appMenu.AddRole(application.WindowMenu)
		a.wailsApp.Menu.Set(appMenu)
	}

	tray := a.wailsApp.SystemTray.New()
	tray.SetIcon(platformTrayIcon())
	tray.SetTooltip("小黑笔记 (HeiNote)")
	if runtime.GOOS == "windows" {
		tray.OnClick(func() {
			go a.openWindow()
		})
	}
	a.tray = tray

	menu := a.wailsApp.NewMenu()
	a.mOpen = menu.Add("打开小黑笔记").OnClick(func(_ *application.Context) {
		go a.openWindow()
	})
	a.mStatus = menu.Add("状态：正在启动…")
	a.mStatus.SetEnabled(false)
	a.mCopyAgent = menu.Add("复制 Agent 接入地址").OnClick(func(_ *application.Context) {
		go a.copyAgentURL()
	})
	a.mCopyAgent.SetEnabled(false)
	a.mCopyShare = menu.Add("复制内网分享地址").OnClick(func(_ *application.Context) {
		go a.copyShareURL()
	})
	a.mCopyShare.SetEnabled(false)

	nicMenu := menu.AddSubmenu("对外分享地址")
	a.mNICAuto = nicMenu.AddCheckbox("自动推荐最佳内网 IP", a.cfg.PreferredIP == "").OnClick(func(_ *application.Context) {
		go a.selectPreferredIP("")
	})
	a.mNICSlots = make([]*application.MenuItem, maxNICMenuSlots)
	a.mNICValues = make([]string, maxNICMenuSlots)
	for i := 0; i < maxNICMenuSlots; i++ {
		idx := i
		slot := nicMenu.AddCheckbox("...", false).OnClick(func(_ *application.Context) {
			a.mu.Lock()
			ip := a.mNICValues[idx]
			a.mu.Unlock()
			if ip != "" {
				go a.selectPreferredIP(ip)
			}
		})
		slot.SetHidden(true)
		a.mNICSlots[i] = slot
	}
	a.nicSubmenu = nicMenu

	menu.AddSeparator()
	menu.Add("打开数据目录").OnClick(func(_ *application.Context) {
		go func() { _ = a.openCurrentDataDir() }()
	})
	menu.Add("查看运行日志").OnClick(func(_ *application.Context) {
		go func() {
			_ = os.MkdirAll(logDirPath(a.baseDir), 0o755)
			if fileExists(logFilePath(a.baseDir)) {
				_ = openPathInOS(logFilePath(a.baseDir))
			} else {
				_ = openPathInOS(logDirPath(a.baseDir))
			}
		}()
	})
	a.mAutoStart = menu.AddCheckbox("开机自启", isAutoStartEnabled()).OnClick(func(_ *application.Context) {
		go func() {
			next := !isAutoStartEnabled()
			if err := setAutoStartEnabled(next); err == nil {
				a.onUIThread(func() {
					a.mAutoStart.SetChecked(next)
					a.flushTrayMenusUI()
				})
			}
		}()
	})
	a.mUpdate = menu.Add(fmt.Sprintf("检查更新 (v%s)", a.currentAppVersion())).OnClick(func(_ *application.Context) {
		go a.handleUpdateClick()
	})

	menu.AddSeparator()
	a.mRestart = menu.Add("重启服务").OnClick(func(_ *application.Context) {
		go a.restartServer()
	})
	menu.Add("退出小黑笔记").OnClick(func(_ *application.Context) {
		a.requestQuit()
	})

	a.trayMenu = menu
	tray.SetMenu(menu)
}

func (a *DesktopApp) onUIThread(fn func()) {
	if a.wailsApp == nil || fn == nil {
		return
	}
	application.InvokeAsync(fn)
}

func (a *DesktopApp) flushTrayMenusUI() {
	if a.nicSubmenu != nil {
		a.nicSubmenu.Update()
	}
	if a.trayMenu != nil {
		a.trayMenu.Update()
	}
}

func (a *DesktopApp) requestQuit() {
	a.quitting.Store(true)
	if a.wailsApp != nil {
		a.wailsApp.Quit()
	}
}

func (a *DesktopApp) onReady() {
	// Start server in background so tray icon appears immediately.
	ensureProtocolRegistered()
	go func() {
		a.startAndSync(!a.autoStart && !a.noOpenFlag && a.cfg.OpenOnStartup)
	}()

	// Silent background update check: 10s after boot, then every 10 minutes.
	go func() {
		select {
		case <-a.stopCh:
			return
		case <-time.After(10 * time.Second):
			a.checkUpdateSilent()
		}
		ticker := time.NewTicker(backgroundUpdateCheckInterval)
		defer ticker.Stop()
		for {
			select {
			case <-a.stopCh:
				return
			case <-ticker.C:
				a.checkUpdateSilent()
			}
		}
	}()

	// Periodic LAN address refresh so DHCP/Wi-Fi changes are reflected automatically.
	go func() {
		ticker := time.NewTicker(15 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-a.stopCh:
				return
			case <-ticker.C:
				a.refreshMenu()
			}
		}
	}()
}

func (a *DesktopApp) onExit() {
	a.stopOnce.Do(func() {
		close(a.stopCh)
		if a.controlServer != nil {
			a.controlServer.Close()
		}
		if a.server != nil {
			a.server.Stop()
		}
		RemoveRuntimeState(a.baseDir)
		if a.instance != nil {
			a.instance.Close()
		}
	})
}

func (a *DesktopApp) currentAppVersion() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.activeApp.Version != "" {
		return a.activeApp.Version
	}
	return normalizeVersion(Version)
}

func (a *DesktopApp) appendUpdateLog(format string, args ...any) {
	f, err := openRotatingLog(logFilePath(a.baseDir))
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = fmt.Fprintf(f, "[updater %s] %s\n", time.Now().Format(time.RFC3339), fmt.Sprintf(format, args...))
}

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

func (a *DesktopApp) currentDataDir() string {
	a.mu.Lock()
	cfg := a.cfg
	a.mu.Unlock()
	return ResolveDataDir(a.baseDir, cfg)
}

func (a *DesktopApp) openCurrentDataDir() error {
	dir := a.currentDataDir()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	return openPathInOS(dir)
}

func (a *DesktopApp) desktopStorageStatus() DesktopStorageStatus {
	a.mu.Lock()
	cfg := a.cfg
	migrating := a.migrating
	phase := a.migrationPhase
	targetDir := a.migrationTarget
	copiedBytes := a.migrationCopiedBytes
	totalBytes := a.migrationTotalBytes
	copiedFiles := a.migrationCopiedFiles
	totalFiles := a.migrationTotalFiles
	lastErr := a.lastMigrationErr
	lastWarn := a.lastMigrationWarn
	lastFrom := a.lastMigratedFrom
	a.mu.Unlock()

	curDir := ResolveDataDir(a.baseDir, cfg)
	defDir := dataDirPath(a.baseDir)
	status := DesktopStorageStatus{
		Managed:          true,
		Supported:        true,
		CurrentDir:       curDir,
		DefaultDir:       defDir,
		IsCustom:         !samePath(curDir, defDir),
		FreeBytes:        -1,
		State:            "idle",
		Warning:          lastWarn,
		LastMigratedFrom: lastFrom,
	}

	if migrating {
		status.State = "migrating"
		status.Phase = phase
		status.TargetDir = targetDir
		status.CopiedBytes = copiedBytes
		status.TotalBytes = totalBytes
		status.CopiedFiles = copiedFiles
		status.TotalFiles = totalFiles
		status.DataBytes = totalBytes
	} else {
		if dataBytes, _, err := ComputeDirSize(curDir); err == nil {
			status.DataBytes = dataBytes
		}
		if lastErr != "" {
			status.State = "error"
			status.Error = lastErr
		}
	}

	probeDir := curDir
	if ancestor := nearestExistingAncestor(curDir); ancestor != "" {
		probeDir = ancestor
	}
	if free, err := getVolumeFreeBytes(probeDir); err == nil {
		status.FreeBytes = free
	}
	return status
}

func (a *DesktopApp) inspectStorageFromUI(targetDir string) DesktopStorageInspectResult {
	return ValidateTargetDataDir(a.currentDataDir(), targetDir)
}

func (a *DesktopApp) pickStorageDirFromUI() DesktopStoragePickResult {
	return pickFolderDialog(filepath.Dir(a.currentDataDir()))
}

func (a *DesktopApp) triggerStorageMigrateFromUI(rawTarget string) (any, int) {
	a.mu.Lock()
	if a.updating {
		a.mu.Unlock()
		return map[string]any{
			"error":  "桌面端正在执行版本更新，请更新完成后再更改存储位置。",
			"status": a.desktopStorageStatus(),
		}, http.StatusConflict
	}
	if a.migrating {
		a.mu.Unlock()
		return a.desktopStorageStatus(), http.StatusConflict
	}
	cfg := a.cfg
	curDir := ResolveDataDir(a.baseDir, cfg)
	a.mu.Unlock()

	inspect := ValidateTargetDataDir(curDir, rawTarget)
	if !inspect.Valid {
		return map[string]any{
			"error":   inspect.Reason,
			"inspect": inspect,
		}, http.StatusBadRequest
	}

	srcBytes, srcFiles, _ := ComputeDirSize(curDir)
	a.mu.Lock()
	if a.updating || a.migrating {
		a.mu.Unlock()
		return a.desktopStorageStatus(), http.StatusConflict
	}
	a.migrating = true
	a.migrationPhase = "stopping"
	a.migrationTarget = inspect.ResolvedDir
	a.migrationCopiedBytes = 0
	a.migrationTotalBytes = srcBytes
	a.migrationCopiedFiles = 0
	a.migrationTotalFiles = srcFiles
	a.lastMigrationErr = ""
	a.lastMigrationWarn = ""
	a.mu.Unlock()

	go func() {
		// Let the Node HTTP server flush the 202 response back to the browser
		// before shutting it down to copy SQLite cleanly.
		time.Sleep(150 * time.Millisecond)
		a.executeStorageMigration(cfg, curDir, inspect.ResolvedDir)
	}()
	return a.desktopStorageStatus(), http.StatusAccepted
}

func (a *DesktopApp) setMigrationPhase(phase string) {
	a.mu.Lock()
	a.migrationPhase = phase
	a.mu.Unlock()
}

func (a *DesktopApp) executeStorageMigration(prevCfg Config, oldDir, targetDir string) {
	setTrayStatus := func(title string) {
		if a.mStatus != nil {
			a.onUIThread(func() {
				a.mStatus.SetLabel(title)
				a.flushTrayMenusUI()
			})
		}
	}
	finishErr := func(errMsg string) {
		a.appendUpdateLog("storage migration %s -> %s failed: %s", oldDir, targetDir, errMsg)
		a.mu.Lock()
		a.migrating = false
		a.migrationPhase = ""
		a.migrationTarget = ""
		a.lastMigrationErr = errMsg
		a.mu.Unlock()
		a.refreshMenu()
	}

	setTrayStatus("状态：正在迁移数据目录…")
	a.setMigrationPhase("stopping")
	a.server.Stop()

	// Re-measure quiescent source directory after clean SQLite shutdown.
	srcBytes, srcFiles, _ := ComputeDirSize(oldDir)
	a.mu.Lock()
	a.migrationTotalBytes = srcBytes
	a.migrationTotalFiles = srcFiles
	a.migrationCopiedBytes = 0
	a.migrationCopiedFiles = 0
	a.mu.Unlock()

	a.setMigrationPhase("copying")
	stats, createdRoot, copyErr := CopyDataDir(oldDir, targetDir, func(copiedBytes int64, copiedFiles int) {
		a.mu.Lock()
		a.migrationCopiedBytes = copiedBytes
		a.migrationCopiedFiles = copiedFiles
		a.mu.Unlock()
	})
	if copyErr != nil {
		cleanupFailedTarget(targetDir, createdRoot)
		_, _ = a.server.Start(prevCfg)
		finishErr(copyErr.Error())
		return
	}

	a.setMigrationPhase("verifying")
	if verifyErr := VerifyCopiedDataDir(oldDir, targetDir, stats); verifyErr != nil {
		cleanupFailedTarget(targetDir, createdRoot)
		_, _ = a.server.Start(prevCfg)
		finishErr(verifyErr.Error())
		return
	}

	a.setMigrationPhase("restarting")
	nextCfg := prevCfg
	if samePath(targetDir, dataDirPath(a.baseDir)) {
		nextCfg.DataDir = ""
	} else {
		nextCfg.DataDir = targetDir
	}
	if saveErr := SaveConfig(a.baseDir, nextCfg); saveErr != nil {
		cleanupFailedTarget(targetDir, createdRoot)
		_, _ = a.server.Start(prevCfg)
		finishErr(fmt.Sprintf("写入桌面配置失败: %v", saveErr))
		return
	}

	if _, startErr := a.server.Start(nextCfg); startErr != nil {
		// Automatic rollback: restore old config, drop partial target, restart old server.
		_ = SaveConfig(a.baseDir, prevCfg)
		cleanupFailedTarget(targetDir, createdRoot)
		if _, rbErr := a.server.Start(prevCfg); rbErr != nil {
			finishErr(fmt.Sprintf("新目录启动失败 (%v)，回滚启动也失败 (%v)", startErr, rbErr))
			return
		}
		finishErr(fmt.Sprintf("新目录健康检查失败，已自动回滚到原目录: %v", startErr))
		return
	}

	// New data directory is live and healthy! Persist in memory before cleanup.
	a.mu.Lock()
	a.cfg = nextCfg
	a.mu.Unlock()

	a.setMigrationPhase("cleaning")
	warnMsg := ""
	if !samePath(oldDir, targetDir) {
		if cleanErr := CleanupOldDataDir(oldDir); cleanErr != nil {
			warnMsg = fmt.Sprintf("新目录已启用，但原目录清理未完全完成（可手动删除 %s）：%v", oldDir, cleanErr)
			a.appendUpdateLog("storage migration cleanup warning: %s", warnMsg)
		}
	}

	a.appendUpdateLog("migrated data directory from %s to %s (%d files, %d bytes)", oldDir, targetDir, stats.Files, stats.Bytes)
	a.mu.Lock()
	a.migrating = false
	a.migrationPhase = ""
	a.migrationTarget = ""
	a.lastMigrationErr = ""
	a.lastMigrationWarn = warnMsg
	a.lastMigratedFrom = oldDir
	a.mu.Unlock()
	a.refreshMenu()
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

func (a *DesktopApp) startAndSync(openAfterStart bool) {
	a.mu.Lock()
	if openAfterStart {
		a.pendingOpenWindow = true
	}
	if a.starting {
		a.mu.Unlock()
		return
	}
	a.starting = true
	cfg := a.cfg
	active := a.activeApp
	bundledDir := a.bundledAppDir
	a.mu.Unlock()

	defer func() {
		a.mu.Lock()
		a.starting = false
		a.mu.Unlock()
	}()

	_, err := a.server.Start(cfg)
	if err != nil && active.Source == "hot_update" {
		fallbackDir := bundledDir
		fallbackVer := ReadAppVersionFromDir(bundledDir, Version)
		fallbackSource := "bundled"
		if rec, recErr := LoadActiveAppRecord(a.baseDir); recErr == nil && rec != nil && rec.PreviousAppDir != "" &&
			filepath.Clean(rec.PreviousAppDir) != filepath.Clean(active.AppDir) &&
			fileExists(filepath.Join(rec.PreviousAppDir, "server", "index.mjs")) {
			fallbackDir = rec.PreviousAppDir
			fallbackVer = ReadAppVersionFromDir(fallbackDir, rec.PreviousVersion)
			if filepath.Clean(fallbackDir) != filepath.Clean(bundledDir) {
				fallbackSource = "hot_update"
			}
		}
		if fallbackDir != "" && filepath.Clean(fallbackDir) != filepath.Clean(active.AppDir) {
			a.appendUpdateLog("startup with hot update v%s failed (%v); rolling back to v%s", active.Version, err, fallbackVer)
			a.server.SetAppDir(fallbackDir)
			if fallbackSource == "bundled" {
				_ = os.Remove(activeAppRecordPath(a.baseDir))
			} else {
				_ = SaveActiveAppRecord(a.baseDir, ActiveAppRecord{
					Version:   fallbackVer,
					AppDir:    fallbackDir,
					UpdatedAt: time.Now().UTC(),
				})
			}
			a.mu.Lock()
			a.activeApp = ActiveApp{Version: fallbackVer, AppDir: fallbackDir, Source: fallbackSource}
			a.mu.Unlock()
			_, err = a.server.Start(cfg)
		}
	}
	a.refreshMenu()
	if err != nil {
		return
	}
	a.mu.Lock()
	startedApp := a.activeApp
	initialFiles := a.pendingOpenFiles
	a.pendingOpenFiles = nil
	initialURLs := a.pendingOpenURLs
	a.pendingOpenURLs = nil
	shouldOpen := a.pendingOpenWindow
	a.pendingOpenWindow = false
	a.mu.Unlock()
	go a.ensureHostCLICached(cfg, startedApp.AppDir, startedApp.Version)
	if len(initialFiles) > 0 {
		a.openWithFiles(initialFiles)
	}
	if len(initialURLs) > 0 {
		a.openWithURLs(initialURLs)
	}
	if len(initialFiles) == 0 && len(initialURLs) == 0 && shouldOpen {
		a.openWindow()
	}
}

func (a *DesktopApp) restartServer() {
	a.onUIThread(func() {
		if a.mStatus != nil {
			a.mStatus.SetLabel("状态：正在重启…")
		}
		if a.mCopyShare != nil {
			a.mCopyShare.SetEnabled(false)
		}
		a.flushTrayMenusUI()
	})
	a.mu.Lock()
	cfg := a.cfg
	prevOrigin := a.loadedOrigin
	win := a.mainWindow
	wasLoaded := a.windowLoaded
	a.mu.Unlock()
	_, err := a.server.Restart(cfg)
	a.refreshMenu()
	if err != nil || !wasLoaded {
		return
	}
	a.mu.Lock()
	nextOrigin := a.urls.OpenURL
	a.mu.Unlock()
	if nextOrigin != "" && nextOrigin != prevOrigin {
		if win != nil && win.IsVisible() {
			a.openWindowPath("")
		} else {
			a.mu.Lock()
			a.windowLoaded = false
			a.loadedOrigin = ""
			a.mu.Unlock()
		}
	}
}

func (a *DesktopApp) selectPreferredIP(ip string) {
	a.mu.Lock()
	if a.cfg.PreferredIP == ip && a.cfg.PublicURL == "" {
		a.mu.Unlock()
		return
	}
	a.cfg.PreferredIP = ip
	if ip != "" {
		// Pinning a NIC takes precedence over any stale custom PublicURL.
		a.cfg.PublicURL = ""
	}
	cfg := a.cfg
	a.mu.Unlock()

	_ = SaveConfig(a.baseDir, cfg)
	// Restart server so PUBLIC_URL injected into backend immediately matches the pinned NIC.
	go a.restartServer()
}

func (a *DesktopApp) refreshMenu() {
	running, port, lastErr := a.server.Status()
	addrs := DetectLANAddresses()

	a.mu.Lock()
	a.addrs = addrs
	cfg := a.cfg
	curVer := a.activeApp.Version
	var urls ActiveURLs
	if running && port > 0 {
		urls = ResolveActiveURLs(cfg, port, addrs)
	}
	a.urls = urls
	a.mu.Unlock()

	if running && port > 0 {
		_ = WriteRuntimeState(a.baseDir, RuntimeState{
			PID:       os.Getpid(),
			Port:      port,
			LocalURL:  urls.LocalURL,
			ShareURL:  urls.ShareURL,
			OpenURL:   urls.OpenURL,
			DataDir:   ResolveDataDir(a.baseDir, cfg),
			Version:   curVer,
			StartedAt: time.Now().UTC(),
		})
	}
	if a.mStatus == nil {
		return
	}

	type nicMenuSlotSnapshot struct {
		label   string
		checked bool
		hidden  bool
	}
	nicSnapshots := make([]nicMenuSlotSnapshot, maxNICMenuSlots)
	for i := 0; i < maxNICMenuSlots; i++ {
		if i < len(addrs) {
			entry := addrs[i]
			label := fmt.Sprintf("%s (%s)", entry.Address, entry.Interface)
			if entry.Preferred {
				label += " · 推荐"
			} else if entry.Virtual {
				label += " · 虚拟网卡"
			}
			a.mu.Lock()
			a.mNICValues[i] = entry.Address
			a.mu.Unlock()
			nicSnapshots[i] = nicMenuSlotSnapshot{
				label:   label,
				checked: cfg.PreferredIP == entry.Address,
				hidden:  false,
			}
		} else {
			a.mu.Lock()
			a.mNICValues[i] = ""
			a.mu.Unlock()
			nicSnapshots[i] = nicMenuSlotSnapshot{hidden: true}
		}
	}

	a.onUIThread(func() {
		if running && port > 0 {
			a.mStatus.SetLabel(fmt.Sprintf("状态：运行中 (v%s · 端口 %d)", curVer, port))
			a.mOpen.SetEnabled(true)
			if urls.LocalURL != "" {
				a.mCopyAgent.SetLabel(fmt.Sprintf("复制 Agent 地址 (%s)", urls.LocalURL))
				a.mCopyAgent.SetEnabled(true)
			} else {
				a.mCopyAgent.SetEnabled(false)
			}
			if urls.ShareURL != "" {
				a.mCopyShare.SetLabel(fmt.Sprintf("复制内网地址 (%s)", urls.ShareURL))
				a.mCopyShare.SetEnabled(true)
				if a.tray != nil {
					a.tray.SetTooltip(fmt.Sprintf("小黑笔记 v%s · %s", curVer, urls.ShareURL))
				}
			} else {
				a.mCopyShare.SetLabel("未检测到局域网 IP（仅本机可达）")
				a.mCopyShare.SetEnabled(false)
				if a.tray != nil {
					a.tray.SetTooltip(fmt.Sprintf("小黑笔记 v%s · %s", curVer, urls.LocalURL))
				}
			}
		} else if lastErr != "" {
			a.mStatus.SetLabel("状态：启动失败（请查看运行日志）")
			a.mCopyAgent.SetEnabled(false)
			a.mCopyShare.SetEnabled(false)
			if a.tray != nil {
				a.tray.SetTooltip("小黑笔记 · 服务未运行")
			}
		} else {
			a.mStatus.SetLabel("状态：未运行")
			a.mCopyAgent.SetEnabled(false)
			a.mCopyShare.SetEnabled(false)
			if a.tray != nil {
				a.tray.SetTooltip("小黑笔记")
			}
		}

		a.mNICAuto.SetChecked(cfg.PreferredIP == "" && cfg.PublicURL == "")
		for i, snap := range nicSnapshots {
			if !snap.hidden {
				a.mNICSlots[i].SetLabel(snap.label)
			}
			a.mNICSlots[i].SetChecked(snap.checked)
			a.mNICSlots[i].SetHidden(snap.hidden)
		}
		a.flushTrayMenusUI()
	})

	a.refreshUpdateMenuItem()
}

func (a *DesktopApp) openWithFiles(files []string) {
	mdFiles := collectMarkdownArgs(files)
	if len(mdFiles) == 0 {
		a.openWindow()
		return
	}
	running, port, _ := a.server.Status()
	if !running || port == 0 {
		a.mu.Lock()
		a.pendingOpenFiles = append(a.pendingOpenFiles, mdFiles...)
		a.mu.Unlock()
		a.startAndSync(false)
		return
	}
	var lastPath string
	for _, p := range mdFiles {
		importedPath, err := a.server.ImportLocalMarkdownFile(p)
		if err != nil {
			a.appendUpdateLog("import local markdown %s failed: %v", p, err)
			continue
		}
		lastPath = importedPath
	}
	a.openWindowPath(lastPath)
}

func (a *DesktopApp) openWithURLs(urls []string) {
	var lastRoute string
	hasValid := false
	for _, raw := range urls {
		route, ok := ParseDeepLinkRoute(raw)
		if !ok {
			a.appendUpdateLog("ignored invalid heinote url: %s", raw)
			continue
		}
		lastRoute = route
		hasValid = true
	}
	if !hasValid {
		return
	}
	running, port, _ := a.server.Status()
	if !running || port == 0 {
		a.mu.Lock()
		a.pendingOpenURLs = append(a.pendingOpenURLs, urls...)
		a.mu.Unlock()
		a.startAndSync(false)
		return
	}
	a.openWindowPath(lastRoute)
}

func (a *DesktopApp) openWindow() {
	a.openWindowPath("")
}

func (a *DesktopApp) openWindowPath(nextPath string) {
	running, port, _ := a.server.Status()
	if !running || port == 0 {
		a.startAndSync(true)
		return
	}

	a.mu.Lock()
	origin := a.urls.OpenURL
	if origin == "" {
		origin = FormatHTTPOrigin("127.0.0.1", port)
	}
	loaded := a.windowLoaded
	loadedOrigin := a.loadedOrigin
	a.mu.Unlock()

	if loaded && loadedOrigin == origin {
		if nextPath == "" {
			a.showAndFocusWindow()
			return
		}
		if delivered, err := a.server.NavigateExistingWindow(nextPath); err == nil && delivered > 0 {
			a.showAndFocusWindow()
			return
		}
	}

	target := origin
	if ticket, err := a.server.MintLaunchTicketFor(nextPath); err == nil && ticket != "" {
		target = BuildDesktopEnterURL(origin, ticket)
	} else if nextPath != "" {
		target = origin + nextPath
	}
	a.navigateMainWindow(target, origin)
}

func (a *DesktopApp) copyAgentURL() {
	a.mu.Lock()
	localURL := a.urls.LocalURL
	a.mu.Unlock()
	if localURL == "" {
		return
	}
	if err := copyToClipboard(localURL); err == nil {
		a.onUIThread(func() {
			a.mCopyAgent.SetLabel(fmt.Sprintf("已复制 Agent 地址：%s", localURL))
			a.flushTrayMenusUI()
		})
		go func() {
			time.Sleep(2 * time.Second)
			a.refreshMenu()
		}()
	}
}

func (a *DesktopApp) copyShareURL() {
	a.mu.Lock()
	shareURL := a.urls.ShareURL
	a.mu.Unlock()
	if shareURL == "" {
		return
	}
	if err := copyToClipboard(shareURL); err == nil {
		a.onUIThread(func() {
			a.mCopyShare.SetLabel(fmt.Sprintf("已复制：%s", shareURL))
			a.flushTrayMenusUI()
		})
		go func() {
			time.Sleep(2 * time.Second)
			a.refreshMenu()
		}()
	}
}
