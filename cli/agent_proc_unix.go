//go:build !windows

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
)

func configureAgentCmd(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.Setpgid = true
}

func killAgentProcessTree(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	pid := cmd.Process.Pid
	if pid <= 0 {
		return
	}
	// Send SIGTERM to the whole process group first, then escalate to SIGKILL.
	_ = syscall.Kill(-pid, syscall.SIGTERM)
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := 0; i < 30; i++ {
			if err := syscall.Kill(-pid, 0); err != nil {
				return
			}
			time.Sleep(100 * time.Millisecond)
		}
		_ = syscall.Kill(-pid, syscall.SIGKILL)
	}()
	select {
	case <-done:
	case <-time.After(3500 * time.Millisecond):
		_ = syscall.Kill(-pid, syscall.SIGKILL)
	}
}

func platformExtraPATHDirs(home string) []string {
	var dirs []string
	if home != "" {
		dirs = append(dirs,
			filepath.Join(home, ".local", "bin"),
			filepath.Join(home, ".local", "share", "mise", "shims"),
			filepath.Join(home, ".asdf", "shims"),
			filepath.Join(home, ".volta", "bin"),
			filepath.Join(home, ".fnm", "aliases", "default", "bin"),
			filepath.Join(home, ".local", "share", "fnm", "aliases", "default", "bin"),
			filepath.Join(home, ".bun", "bin"),
			filepath.Join(home, ".npm-global", "bin"),
			filepath.Join(home, ".npm-packages", "bin"),
			filepath.Join(home, ".yarn", "bin"),
			filepath.Join(home, ".cargo", "bin"),
			filepath.Join(home, "bin"),
		)
		if runtime.GOOS == "darwin" {
			dirs = append(dirs,
				filepath.Join(home, "Library", "Application Support", "fnm", "aliases", "default", "bin"),
				filepath.Join(home, "Library", "pnpm"),
			)
		} else {
			dirs = append(dirs, filepath.Join(home, ".local", "share", "pnpm"))
		}
		// Add nvm installed node bins (newest first).
		if entries, err := os.ReadDir(filepath.Join(home, ".nvm", "versions", "node")); err == nil {
			for i := len(entries) - 1; i >= 0; i-- {
				if entries[i].IsDir() {
					dirs = append(dirs, filepath.Join(home, ".nvm", "versions", "node", entries[i].Name(), "bin"))
				}
			}
		}
	}
	dirs = append(dirs, "/opt/homebrew/bin", "/usr/local/bin")
	return dirs
}

func isExecutablePath(p string) bool {
	st, err := os.Stat(p)
	if err != nil || st.IsDir() {
		return false
	}
	return st.Mode().Perm()&0o111 != 0
}

func binaryCandidateNames(name string) []string {
	return []string{name}
}

func pathFoldKey(p string) string {
	return strings.TrimSpace(filepath.Clean(p))
}
