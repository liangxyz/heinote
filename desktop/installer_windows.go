//go:build windows

package main

import (
	"fmt"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	swShowNormal       = 1
	seErrAccessDenied  = 5
	errCancelledResult = 1223
)

var (
	shell32           = windows.NewLazySystemDLL("shell32.dll")
	procShellExecuteW = shell32.NewProc("ShellExecuteW")
)

func windowsSilentInstallerArgs() string {
	// Include `/S` for NSIS installers while keeping Inno Setup flags for legacy installers.
	return "/S /SP- /SILENT /SUPPRESSMSGBOXES /CLOSEAPPLICATIONS /FORCECLOSEAPPLICATIONS /NORESTART"
}

// LaunchSilentInstaller triggers Inno Setup elevation via ShellExecuteW so UAC
// works cleanly from a non-elevated tray process. Returns ErrInstallerCancelled
// if the user dismisses the UAC prompt.
func LaunchSilentInstaller(installerPath string) error {
	cleanPath := filepath.Clean(strings.TrimSpace(installerPath))
	if cleanPath == "" || !fileExists(cleanPath) {
		return fmt.Errorf("installer not found: %s", installerPath)
	}

	verb, err := windows.UTF16PtrFromString("open")
	if err != nil {
		return err
	}
	filePtr, err := windows.UTF16PtrFromString(cleanPath)
	if err != nil {
		return err
	}
	paramsPtr, err := windows.UTF16PtrFromString(windowsSilentInstallerArgs())
	if err != nil {
		return err
	}
	dirPtr, err := windows.UTF16PtrFromString(filepath.Dir(cleanPath))
	if err != nil {
		return err
	}

	r, _, callErr := procShellExecuteW.Call(
		0,
		uintptr(unsafe.Pointer(verb)),
		uintptr(unsafe.Pointer(filePtr)),
		uintptr(unsafe.Pointer(paramsPtr)),
		uintptr(unsafe.Pointer(dirPtr)),
		uintptr(swShowNormal),
	)
	if r <= 32 {
		if r == seErrAccessDenied || callErr == windows.ERROR_CANCELLED || callErr == windows.Errno(errCancelledResult) {
			return ErrInstallerCancelled
		}
		return fmt.Errorf("ShellExecuteW failed (code=%d): %w", r, callErr)
	}
	return nil
}
