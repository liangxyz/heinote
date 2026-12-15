package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const (
	DefaultHost = "0.0.0.0"
	DefaultPort = 3000
)

type Config struct {
	Host             string `json:"host"`
	Port             int    `json:"port"`
	RegistrationOpen bool   `json:"registrationOpen"`
	PreferredIP      string `json:"preferredIp"`
	PublicURL        string `json:"publicUrl"`
	OpenOnStartup    bool   `json:"openOnStartup"`
	UpdateAPIBase    string `json:"updateApiBase,omitempty"`
	ProxyURL         string `json:"proxyUrl,omitempty"`
	DataDir          string `json:"dataDir,omitempty"`
}

type RuntimeState struct {
	PID       int       `json:"pid"`
	Port      int       `json:"port"`
	LocalURL  string    `json:"localUrl"`
	ShareURL  string    `json:"shareUrl"`
	OpenURL   string    `json:"openUrl"`
	DataDir   string    `json:"dataDir"`
	Version   string    `json:"version"`
	StartedAt time.Time `json:"startedAt"`
}

func DefaultConfig() Config {
	return Config{
		Host:             DefaultHost,
		Port:             DefaultPort,
		RegistrationOpen: false,
		PreferredIP:      "",
		PublicURL:        "",
		OpenOnStartup:    true,
	}
}

func DefaultBaseDir() (string, error) {
	if override := strings.TrimSpace(os.Getenv("HEINOTE_DESKTOP_HOME")); override != "" {
		return filepath.Clean(override), nil
	}
	if runtime.GOOS == "windows" {
		if localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localAppData != "" {
			return filepath.Join(localAppData, "HeiNote"), nil
		}
	}
	cfgDir, err := os.UserConfigDir()
	if err != nil {
		return "", fmt.Errorf("resolve user config dir: %w", err)
	}
	return filepath.Join(cfgDir, "HeiNote"), nil
}

func configPath(baseDir string) string {
	return filepath.Join(baseDir, "desktop.json")
}

func dataDirPath(baseDir string) string {
	return filepath.Join(baseDir, "data")
}

// ResolveDataDir returns the active data directory for the desktop backend.
// When cfg.DataDir is empty or not an absolute path, it falls back to <baseDir>/data.
func ResolveDataDir(baseDir string, cfg Config) string {
	custom := strings.TrimSpace(cfg.DataDir)
	if custom != "" && filepath.IsAbs(custom) {
		return filepath.Clean(custom)
	}
	return dataDirPath(baseDir)
}

func logDirPath(baseDir string) string {
	return filepath.Join(baseDir, "logs")
}

func logFilePath(baseDir string) string {
	return filepath.Join(logDirPath(baseDir), "server.log")
}

func runtimeStatePath(baseDir string) string {
	return filepath.Join(baseDir, "runtime.json")
}

func webviewDataDirPath(baseDir string) string {
	return filepath.Join(baseDir, "webview2")
}

func NormalizeConfig(cfg Config) Config {
	cfg.Host = strings.TrimSpace(cfg.Host)
	if cfg.Host == "" {
		cfg.Host = DefaultHost
	}
	if cfg.Port < 1 || cfg.Port > 65535 {
		cfg.Port = DefaultPort
	}
	cfg.PreferredIP = strings.TrimSpace(cfg.PreferredIP)
	cfg.PublicURL = strings.TrimRight(strings.TrimSpace(cfg.PublicURL), "/")
	cfg.UpdateAPIBase = strings.TrimRight(strings.TrimSpace(cfg.UpdateAPIBase), "/")
	cfg.ProxyURL = strings.TrimSpace(cfg.ProxyURL)
	cfg.DataDir = strings.TrimSpace(cfg.DataDir)
	if cfg.DataDir != "" {
		cfg.DataDir = filepath.Clean(cfg.DataDir)
	}
	return cfg
}

func LoadConfig(baseDir string) (Config, error) {
	cfg := DefaultConfig()
	raw, err := os.ReadFile(configPath(baseDir))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return cfg, nil
		}
		return cfg, fmt.Errorf("read config: %w", err)
	}
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return DefaultConfig(), fmt.Errorf("parse config: %w", err)
	}
	return NormalizeConfig(cfg), nil
}

func SaveConfig(baseDir string, cfg Config) error {
	cfg = NormalizeConfig(cfg)
	if err := os.MkdirAll(baseDir, 0o755); err != nil {
		return fmt.Errorf("create config dir: %w", err)
	}
	encoded, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	tmp := configPath(baseDir) + ".tmp"
	if err := os.WriteFile(tmp, encoded, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, configPath(baseDir))
}

func WriteRuntimeState(baseDir string, state RuntimeState) error {
	if err := os.MkdirAll(baseDir, 0o755); err != nil {
		return err
	}
	encoded, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	tmp := runtimeStatePath(baseDir) + ".tmp"
	if err := os.WriteFile(tmp, encoded, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, runtimeStatePath(baseDir))
}

func RemoveRuntimeState(baseDir string) {
	_ = os.Remove(runtimeStatePath(baseDir))
}

// FindAvailablePort prefers the requested port and steps forward up to 50 ports
// if occupied, falling back to an OS-assigned ephemeral port.
func FindAvailablePort(host string, preferred int) (int, error) {
	bindHost := strings.TrimSpace(host)
	if bindHost == "" {
		bindHost = DefaultHost
	}
	if preferred < 1 || preferred > 65535 {
		preferred = DefaultPort
	}
	for offset := 0; offset <= 50; offset++ {
		candidate := preferred + offset
		if candidate > 65535 {
			break
		}
		ln, err := net.Listen("tcp", fmt.Sprintf("%s:%d", bindHost, candidate))
		if err == nil {
			_ = ln.Close()
			return candidate, nil
		}
	}
	ln, err := net.Listen("tcp", fmt.Sprintf("%s:0", bindHost))
	if err != nil {
		return 0, fmt.Errorf("find available port: %w", err)
	}
	addr := ln.Addr().(*net.TCPAddr)
	_ = ln.Close()
	return addr.Port, nil
}
