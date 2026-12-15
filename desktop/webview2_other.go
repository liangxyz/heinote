//go:build !windows

package main

func ensureWebView2Available() bool {
	return true
}
