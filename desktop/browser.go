package main

import (
	"net/url"
	"os"
	"os/exec"
	"runtime"
	"strings"
)

const (
	externalLinkMsgPrefix = "heinote:open-external:"
	maxExternalURLLen     = 4096
)

type BrowserCommand struct {
	Path string
	Args []string
}

func ResolveExternalURLCommand(goos, targetURL string) BrowserCommand {
	switch goos {
	case "windows":
		return BrowserCommand{
			Path: "rundll32",
			Args: []string{"url.dll,FileProtocolHandler", targetURL},
		}
	case "darwin":
		return BrowserCommand{
			Path: "open",
			Args: []string{targetURL},
		}
	default:
		return BrowserCommand{
			Path: "xdg-open",
			Args: []string{targetURL},
		}
	}
}

func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

func dirExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

// ParseExternalLinkMessage validates a raw message sent from the embedded
// WebView JS bridge requesting the OS default browser to open an external URL.
// Only well-formed http, https, and mailto URLs are accepted.
func ParseExternalLinkMessage(raw string) (string, bool) {
	if !strings.HasPrefix(raw, externalLinkMsgPrefix) {
		return "", false
	}
	target := strings.TrimSpace(strings.TrimPrefix(raw, externalLinkMsgPrefix))
	if target == "" || len(target) > maxExternalURLLen {
		return "", false
	}
	for i := 0; i < len(target); i++ {
		if target[i] < 0x20 || target[i] == 0x7f {
			return "", false
		}
	}
	parsed, err := url.Parse(target)
	if err != nil {
		return "", false
	}
	switch strings.ToLower(parsed.Scheme) {
	case "http", "https":
		if strings.TrimSpace(parsed.Host) == "" {
			return "", false
		}
		return parsed.String(), true
	case "mailto":
		if strings.TrimSpace(parsed.Opaque) == "" && strings.TrimSpace(parsed.Path) == "" {
			return "", false
		}
		return parsed.String(), true
	default:
		return "", false
	}
}

// OpenExternalURL opens a URL in the OS default browser (used for external
// links clicked inside the WebView, WebView2 installation guidance, or
// downloading a newer full installer).
func OpenExternalURL(targetURL string) error {
	bc := ResolveExternalURLCommand(runtime.GOOS, targetURL)
	cmd := exec.Command(bc.Path, bc.Args...)
	hideConsoleWindow(cmd)
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}
