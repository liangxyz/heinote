//go:build windows

package main

import (
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const (
	mbOKCancel        = 0x00000001
	mbIconInformation = 0x00000040
	mbTopMost         = 0x00040000
	idOK              = 1
)

var procMessageBoxW = user32.NewProc("MessageBoxW")

func detectInstalledWebView2Version() string {
	type regProbe struct {
		root registry.Key
		path string
	}
	probes := []regProbe{
		{registry.LOCAL_MACHINE, `SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\` + webView2ClientGUID},
		{registry.LOCAL_MACHINE, `SOFTWARE\Microsoft\EdgeUpdate\Clients\` + webView2ClientGUID},
		{registry.CURRENT_USER, `Software\Microsoft\EdgeUpdate\Clients\` + webView2ClientGUID},
	}
	for _, p := range probes {
		key, err := registry.OpenKey(p.root, p.path, registry.QUERY_VALUE)
		if err != nil {
			continue
		}
		ver, _, err := key.GetStringValue("pv")
		_ = key.Close()
		if err == nil && isValidWebView2Version(ver) {
			return ver
		}
	}
	return ""
}

// ensureWebView2Available verifies that Microsoft Edge WebView2 Runtime is
// installed on Windows. When absent (e.g. older Windows 10 machines), it shows
// a native confirmation dialog and optionally opens Microsoft's official
// Evergreen WebView2 Runtime download page before returning false.
func ensureWebView2Available() bool {
	if detectInstalledWebView2Version() != "" {
		return true
	}
	titlePtr, _ := windows.UTF16PtrFromString(webView2MissingTitle)
	textPtr, _ := windows.UTF16PtrFromString(webView2MissingPrompt)
	ret, _, _ := procMessageBoxW.Call(
		0,
		uintptr(unsafe.Pointer(textPtr)),
		uintptr(unsafe.Pointer(titlePtr)),
		uintptr(mbOKCancel|mbIconInformation|mbTopMost),
	)
	if ret == idOK {
		_ = OpenExternalURL(webView2DownloadURL)
	}
	return false
}
