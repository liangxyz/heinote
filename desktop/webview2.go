package main

import "strings"

const (
	webView2ClientGUID    = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
	webView2DownloadURL   = "https://go.microsoft.com/fwlink/p/?LinkId=2124703"
	webView2MissingTitle  = "需要安装 Microsoft Edge WebView2 运行时"
	webView2MissingPrompt = "小黑笔记桌面端需要系统内置的 Microsoft Edge WebView2 运行时（Windows 11 已默认自带）。\n\n点击「确定」将打开微软官方下载页下载安装 WebView2，安装完成后重新打开小黑笔记即可。"
)

// isValidWebView2Version checks the `pv` registry string documented by
// Microsoft for detecting Evergreen WebView2 Runtime installations.
func isValidWebView2Version(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "0.0.0.0" {
		return false
	}
	return true
}
