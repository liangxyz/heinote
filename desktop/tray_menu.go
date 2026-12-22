package main

import (
	"fmt"
	"os"
	"runtime"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

func (a *DesktopApp) setupWindowAndMenus() {
	a.setupMainWindow()
	a.setupAppEventsAndMenu()
	a.setupSystemTrayMenu()
}

func (a *DesktopApp) setupMainWindow() {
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
}

func (a *DesktopApp) setupAppEventsAndMenu() {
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
}

func (a *DesktopApp) setupSystemTrayMenu() {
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
