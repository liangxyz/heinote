//go:build darwin

package main

import (
	_ "embed"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/wailsapp/wails/v3/pkg/application"
)

//go:embed assets/tray.png
var trayIconBytes []byte

//go:embed assets/appicon_macos.png
var appIconBytes []byte

const macLaunchAgentLabel = "cn.babelgo.heinote.desktop"

func platformTrayIcon() []byte {
	return trayIconBytes
}

func platformAppIcon() []byte {
	return appIconBytes
}

func applyPlatformWindowTheme(_ *application.WebviewWindow, _ string) {}

func hideConsoleWindow(_ *exec.Cmd) {}

func ensureProtocolRegistered() {}

func requestGracefulStop(cmd *exec.Cmd) {
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Signal(syscall.SIGTERM)
	}
}

func tryLockFile(f *os.File) error {
	return syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
}

func unlockAndCloseFile(f *os.File) error {
	_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	return f.Close()
}

func copyToClipboard(text string) error {
	cmd := exec.Command("pbcopy")
	cmd.Stdin = strings.NewReader(text)
	return cmd.Run()
}

func openPathInOS(path string) error {
	return exec.Command("open", path).Start()
}

func launchAgentPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, "Library", "LaunchAgents", macLaunchAgentLabel+".plist"), nil
}

func isAutoStartEnabled() bool {
	p, err := launchAgentPath()
	if err != nil {
		return false
	}
	return fileExists(p)
}

func setAutoStartEnabled(enabled bool) error {
	p, err := launchAgentPath()
	if err != nil {
		return err
	}
	if !enabled {
		if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if realExe, err := filepath.EvalSymlinks(exe); err == nil {
		exe = realExe
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	escaped := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;").Replace(exe)
	plist := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>%s</string>
  <key>ProgramArguments</key>
  <array>
    <string>%s</string>
    <string>--autostart</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
`, macLaunchAgentLabel, escaped)
	return os.WriteFile(p, []byte(plist), 0o644)
}
