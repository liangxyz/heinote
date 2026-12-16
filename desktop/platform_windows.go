//go:build windows

package main

import (
	_ "embed"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/application"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

//go:embed assets/tray.ico
var trayIconBytes []byte

const (
	winRunRegPath   = `Software\Microsoft\Windows\CurrentVersion\Run`
	winRunValueName = "HeiNote"
	cfUnicodeText   = 13
	gmemMoveable    = 0x0002
)

var (
	dwmapi                  = windows.NewLazySystemDLL("dwmapi.dll")
	procDwmSetWindowAttr    = dwmapi.NewProc("DwmSetWindowAttribute")
	user32                  = windows.NewLazySystemDLL("user32.dll")
	kernel32         = windows.NewLazySystemDLL("kernel32.dll")
	procOpenClip     = user32.NewProc("OpenClipboard")
	procCloseClip    = user32.NewProc("CloseClipboard")
	procEmptyClip    = user32.NewProc("EmptyClipboard")
	procSetClipData  = user32.NewProc("SetClipboardData")
	procGlobalAlloc  = kernel32.NewProc("GlobalAlloc")
	procGlobalLock   = kernel32.NewProc("GlobalLock")
	procGlobalUnlock = kernel32.NewProc("GlobalUnlock")
	procGlobalFree   = kernel32.NewProc("GlobalFree")
)

func platformTrayIcon() []byte {
	return trayIconBytes
}

func platformAppIcon() []byte {
	return trayIconBytes
}

func applyPlatformWindowTheme(win *application.WebviewWindow, theme string) {
	if win == nil {
		return
	}
	hwnd := uintptr(win.NativeWindow())
	if hwnd == 0 {
		return
	}
	var dark uint32
	if theme == "dark" {
		dark = 1
	}
	const (
		dwmwaUseImmersiveDarkModeBefore20H1 = 19
		dwmwaUseImmersiveDarkMode           = 20
	)
	hr, _, _ := procDwmSetWindowAttr.Call(
		hwnd,
		dwmwaUseImmersiveDarkMode,
		uintptr(unsafe.Pointer(&dark)),
		unsafe.Sizeof(dark),
	)
	if hr != 0 {
		_, _, _ = procDwmSetWindowAttr.Call(
			hwnd,
			dwmwaUseImmersiveDarkModeBefore20H1,
			uintptr(unsafe.Pointer(&dark)),
			unsafe.Sizeof(dark),
		)
	}
}

func hideConsoleWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: windows.CREATE_NO_WINDOW,
	}
}

func requestGracefulStop(_ *exec.Cmd) {
	// Windows child shutdown is coordinated cleanly via stdin EOF in ServerManager.Stop.
}

func tryLockFile(f *os.File) error {
	var ov windows.Overlapped
	return windows.LockFileEx(
		windows.Handle(f.Fd()),
		windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY,
		0, 1, 0, &ov,
	)
}

func unlockAndCloseFile(f *os.File) error {
	var ov windows.Overlapped
	_ = windows.UnlockFileEx(windows.Handle(f.Fd()), 0, 1, 0, &ov)
	return f.Close()
}

func copyToClipboard(text string) error {
	utf16Data, err := windows.UTF16FromString(text)
	if err != nil {
		return err
	}
	byteLen := uintptr(len(utf16Data) * 2)

	r, _, callErr := procOpenClip.Call(0)
	if r == 0 {
		return fmt.Errorf("OpenClipboard failed: %w", callErr)
	}
	defer procCloseClip.Call()

	procEmptyClip.Call()
	hMem, _, allocErr := procGlobalAlloc.Call(gmemMoveable, byteLen)
	if hMem == 0 {
		return fmt.Errorf("GlobalAlloc failed: %w", allocErr)
	}
	ptr, _, lockErr := procGlobalLock.Call(hMem)
	if ptr == 0 {
		procGlobalFree.Call(hMem)
		return fmt.Errorf("GlobalLock failed: %w", lockErr)
	}
	dst := unsafe.Slice((*uint16)(unsafe.Pointer(ptr)), len(utf16Data))
	copy(dst, utf16Data)
	procGlobalUnlock.Call(hMem)

	res, _, setErr := procSetClipData.Call(cfUnicodeText, hMem)
	if res == 0 {
		procGlobalFree.Call(hMem)
		return fmt.Errorf("SetClipboardData failed: %w", setErr)
	}
	return nil
}

func openPathInOS(path string) error {
	cmd := exec.Command("explorer.exe", path)
	return cmd.Start()
}

func isAutoStartEnabled() bool {
	key, err := registry.OpenKey(registry.CURRENT_USER, winRunRegPath, registry.QUERY_VALUE)
	if err != nil {
		return false
	}
	defer key.Close()
	val, _, err := key.GetStringValue(winRunValueName)
	return err == nil && val != ""
}

func setAutoStartEnabled(enabled bool) error {
	key, _, err := registry.CreateKey(registry.CURRENT_USER, winRunRegPath, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer key.Close()
	if !enabled {
		err := key.DeleteValue(winRunValueName)
		if err == registry.ErrNotExist {
			return nil
		}
		return err
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	return key.SetStringValue(winRunValueName, fmt.Sprintf(`"%s" --autostart`, exe))
}

// ensureProtocolRegistered registers `heinote://` under HKCU\Software\Classes
// so portable `.zip` users (who did not run the Inno Setup installer) also get
// native `heinote://` launching without requiring administrator privileges.
func ensureProtocolRegistered() {
	exe, err := os.Executable()
	if err != nil {
		return
	}
	if realExe, symErr := filepath.EvalSymlinks(exe); symErr == nil {
		exe = realExe
	}
	exe = filepath.Clean(exe)

	iconVal := exe + ",0"
	icoPath := filepath.Join(filepath.Dir(exe), "heinote.ico")
	if fileExists(icoPath) {
		iconVal = icoPath + ",0"
	}

	baseKey, _, err := registry.CreateKey(registry.CURRENT_USER, `Software\Classes\heinote`, registry.SET_VALUE)
	if err != nil {
		return
	}
	_ = baseKey.SetStringValue("", "URL:HeiNote Protocol")
	_ = baseKey.SetStringValue("URL Protocol", "")
	_ = baseKey.Close()

	if iconKey, _, err := registry.CreateKey(registry.CURRENT_USER, `Software\Classes\heinote\DefaultIcon`, registry.SET_VALUE); err == nil {
		_ = iconKey.SetStringValue("", iconVal)
		_ = iconKey.Close()
	}
	if cmdKey, _, err := registry.CreateKey(registry.CURRENT_USER, `Software\Classes\heinote\shell\open\command`, registry.SET_VALUE); err == nil {
		_ = cmdKey.SetStringValue("", buildWindowsProtocolCommand(exe))
		_ = cmdKey.Close()
	}
}
