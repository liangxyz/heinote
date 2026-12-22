package main

import (
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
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

	mu               sync.Mutex
	stageMu          sync.Mutex
	cfg              Config
	activeApp        ActiveApp
	addrs            []LANAddress
	urls             ActiveURLs
	server           *ServerManager
	controlServer    *DesktopControlServer
	instance         *SingleInstance
	wailsApp         *application.App
	mainWindow       *application.WebviewWindow
	tray             *application.SystemTray
	trayMenu         *application.Menu
	nicSubmenu       *application.Menu
	windowLoaded     bool
	loadedOrigin     string
	readyOnce        sync.Once
	runtimeReadyOnce sync.Once
	quitting         atomic.Bool
	stopCh           chan struct{}
	stopOnce         sync.Once
	pendingUpdate    *UpdateCheckResult
	stagedUpdate     *PendingAppRecord
	checkingUpdate   bool
	preDownloading   bool
	updating         bool
	lastUpdateErr    string
	updateNote       string
	updateNoteTime   time.Time
	cliSyncMu        sync.Mutex
	cliSyncInFlight  map[string]bool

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
