//go:build windows

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

const createNoWindowFlag = 0x08000000

func configureAgentCmd(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.HideWindow = true
	cmd.SysProcAttr.CreationFlags |= createNoWindowFlag
}

func killAgentProcessTree(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	pid := cmd.Process.Pid
	if pid <= 0 {
		return
	}
	tk := exec.Command("taskkill", "/T", "/F", "/PID", strconv.Itoa(pid))
	configureAgentCmd(tk)
	_ = tk.Run()
	_ = cmd.Process.Kill()
}

func platformExtraPATHDirs(home string) []string {
	var dirs []string
	if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
		dirs = append(dirs,
			filepath.Join(appData, "npm"),
			filepath.Join(appData, "fnm", "aliases", "default"),
		)
	}
	if localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localAppData != "" {
		dirs = append(dirs,
			filepath.Join(localAppData, "agy", "bin"),
			filepath.Join(localAppData, "pnpm"),
			filepath.Join(localAppData, "Volta", "bin"),
			filepath.Join(localAppData, "Yarn", "bin"),
			filepath.Join(localAppData, "mise", "shims"),
			filepath.Join(localAppData, "fnm", "aliases", "default"),
			filepath.Join(localAppData, "Programs", "claude"),
			filepath.Join(localAppData, "Microsoft", "WinGet", "Links"),
		)
	}
	if pnpmHome := strings.TrimSpace(os.Getenv("PNPM_HOME")); pnpmHome != "" {
		dirs = append(dirs, pnpmHome)
	}
	if home != "" {
		dirs = append(dirs,
			filepath.Join(home, ".local", "bin"),
			filepath.Join(home, ".bun", "bin"),
			filepath.Join(home, ".cargo", "bin"),
			filepath.Join(home, "scoop", "shims"),
		)
	}
	if progFiles := strings.TrimSpace(os.Getenv("ProgramFiles")); progFiles != "" {
		dirs = append(dirs, filepath.Join(progFiles, "nodejs"))
	}
	if progData := strings.TrimSpace(os.Getenv("ProgramData")); progData != "" {
		dirs = append(dirs, filepath.Join(progData, "chocolatey", "bin"))
	}
	dirs = append(dirs, `C:\nvm4w\nodejs`)
	return dirs
}

func isExecutablePath(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func binaryCandidateNames(name string) []string {
	lower := strings.ToLower(name)
	if strings.HasSuffix(lower, ".exe") || strings.HasSuffix(lower, ".cmd") || strings.HasSuffix(lower, ".bat") {
		return []string{name}
	}
	return []string{name + ".exe", name + ".cmd", name + ".bat", name}
}

func pathFoldKey(p string) string {
	return strings.ToLower(strings.TrimSpace(filepath.Clean(p)))
}
