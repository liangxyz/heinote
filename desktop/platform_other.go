//go:build !darwin && !windows

package main

import (
	_ "embed"
	"os"
	"os/exec"
	"strings"
	"syscall"

	"github.com/wailsapp/wails/v3/pkg/application"
)

//go:embed assets/tray.png
var trayIconBytes []byte

func platformTrayIcon() []byte {
	return trayIconBytes
}

func platformAppIcon() []byte {
	return trayIconBytes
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
	cmd := exec.Command("xclip", "-selection", "clipboard")
	cmd.Stdin = strings.NewReader(text)
	return cmd.Run()
}

func openPathInOS(path string) error {
	return exec.Command("xdg-open", path).Start()
}

func isAutoStartEnabled() bool {
	return false
}

func setAutoStartEnabled(_ bool) error {
	return nil
}
