package main

import (
	"bufio"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
)

// agentProtocolKind defines how heinote communicates with a local CLI agent.
type agentProtocolKind string

const (
	protoACP              agentProtocolKind = "acp"
	protoClaudeStreamJSON agentProtocolKind = "claude-stream-json"
	protoCodexAppServer   agentProtocolKind = "codex-app-server"
)

// BuiltinAgentSpec is the single source of truth for built-in local CLI agent discovery & launch.
type BuiltinAgentSpec struct {
	Key           string
	Adapter       string
	Name          string
	Avatar        string
	Binary        string
	Protocol      agentProtocolKind
	ACPArgs       []string
	SupportsSteer bool
	PreferredDirs func(home string) []string
}

// DiscoveredAgent represents a locally available agent ready to report to HeiNote server.
type DiscoveredAgent struct {
	Key             string            `json:"key"`
	Adapter         string            `json:"adapter"`
	Name            string            `json:"name"`
	Avatar          string            `json:"avatar"`
	Protocol        agentProtocolKind `json:"protocol"`
	SupportsSteer   bool              `json:"supportsSteer"`
	BinaryPath      string            `json:"binaryPath"`
	Args            []string          `json:"args,omitempty"`
	WorkDir         string            `json:"workDir,omitempty"`
	AllowLocalTools bool              `json:"allowLocalTools,omitempty"`
}

// CustomAgentEntry lets users register arbitrary ACP-compatible CLIs in ~/.config/heinote/agents.json.
type CustomAgentEntry struct {
	Key             string   `json:"key"`
	Name            string   `json:"name"`
	Avatar          string   `json:"avatar,omitempty"`
	Command         string   `json:"command"`
	Args            []string `json:"args,omitempty"`
	Protocol        string   `json:"protocol,omitempty"` // default "acp"
	WorkDir         string   `json:"workDir,omitempty"`
	AllowLocalTools bool     `json:"allowLocalTools,omitempty"`
	Disabled        bool     `json:"disabled,omitempty"`
}

type LocalAgentsConfig struct {
	DeviceName      string             `json:"deviceName,omitempty"`
	DefaultWorkDir  string             `json:"defaultWorkDir,omitempty"`
	AllowLocalTools bool               `json:"allowLocalTools,omitempty"`
	DisabledKeys    []string           `json:"disabledKeys,omitempty"`
	CustomAgents    []CustomAgentEntry `json:"customAgents,omitempty"`
}

func builtinAgentSpecs() []BuiltinAgentSpec {
	return []BuiltinAgentSpec{
		{
			Key:           "claude",
			Adapter:       "claude",
			Name:          "Claude Code",
			Avatar:        "preset:claude",
			Binary:        "claude",
			Protocol:      protoClaudeStreamJSON,
			SupportsSteer: true,
			PreferredDirs: func(home string) []string {
				if home == "" {
					return nil
				}
				return []string{filepath.Join(home, ".claude", "local")}
			},
		},
		{
			Key:           "codex",
			Adapter:       "codex",
			Name:          "Codex",
			Avatar:        "preset:codex",
			Binary:        "codex",
			Protocol:      protoCodexAppServer,
			SupportsSteer: true,
		},
		{
			Key:           "gemini",
			Adapter:       "gemini",
			Name:          "Gemini CLI",
			Avatar:        "preset:gemini",
			Binary:        "gemini",
			Protocol:      protoACP,
			ACPArgs:       []string{"--acp"},
			SupportsSteer: false,
		},
		{
			Key:           "antigravity",
			Adapter:       "antigravity",
			Name:          "Antigravity",
			Avatar:        "initial",
			Binary:        "agy",
			Protocol:      protoACP,
			ACPArgs:       []string{"acp"},
			SupportsSteer: false,
		},
		{
			Key:           "opencode",
			Adapter:       "opencode",
			Name:          "OpenCode",
			Avatar:        "initial",
			Binary:        "opencode",
			Protocol:      protoACP,
			ACPArgs:       []string{"acp"},
			SupportsSteer: false,
			PreferredDirs: func(home string) []string {
				if home == "" {
					return nil
				}
				return []string{filepath.Join(home, ".opencode", "bin")}
			},
		},
		{
			Key:           "devin",
			Adapter:       "devin",
			Name:          "Devin",
			Avatar:        "initial",
			Binary:        "devin",
			Protocol:      protoACP,
			ACPArgs:       []string{"acp"},
			SupportsSteer: true,
		},
		{
			Key:           "grok",
			Adapter:       "grok",
			Name:          "Grok",
			Avatar:        "initial",
			Binary:        "grok",
			Protocol:      protoACP,
			ACPArgs:       []string{"agent", "--no-leader", "stdio"},
			SupportsSteer: false,
			PreferredDirs: func(home string) []string {
				var out []string
				if d := strings.TrimSpace(os.Getenv("GROK_BIN_DIR")); d != "" {
					out = append(out, d)
				}
				if home != "" {
					out = append(out, filepath.Join(home, ".grok", "bin"))
				}
				return out
			},
		},
		{
			Key:           "deepseek",
			Adapter:       "deepseek",
			Name:          "DeepSeek",
			Avatar:        "preset:deepseek",
			Binary:        "dsh",
			Protocol:      protoACP,
			ACPArgs:       []string{"--profile", "acp"},
			SupportsSteer: false,
		},
	}
}

var hydratePATHMu sync.Mutex

// hydrateProcessPATH augments os.Getenv("PATH") with standard user/package-manager
// directories so background daemons and desktop apps can find user-installed CLIs.
func hydrateProcessPATH() {
	hydratePATHMu.Lock()
	defer hydratePATHMu.Unlock()

	cur := os.Getenv("PATH")
	home, _ := os.UserHomeDir()
	extras := append(platformExtraPATHDirs(home), npmrcPrefixBinDirs(home)...)
	if len(extras) == 0 {
		return
	}
	existing := filepath.SplitList(cur)
	seen := make(map[string]bool, len(existing)+len(extras))
	merged := make([]string, 0, len(existing)+len(extras))
	for _, seg := range existing {
		seg = strings.TrimSpace(seg)
		if seg == "" {
			continue
		}
		k := pathFoldKey(seg)
		if seen[k] {
			continue
		}
		seen[k] = true
		merged = append(merged, seg)
	}
	added := false
	for _, dir := range extras {
		dir = strings.TrimSpace(dir)
		if dir == "" {
			continue
		}
		k := pathFoldKey(dir)
		if seen[k] {
			continue
		}
		if st, err := os.Stat(dir); err != nil || !st.IsDir() {
			continue
		}
		seen[k] = true
		merged = append(merged, dir)
		added = true
	}
	if added {
		_ = os.Setenv("PATH", strings.Join(merged, string(os.PathListSeparator)))
	}
}

func npmrcPrefixBinDirs(home string) []string {
	var out []string
	add := func(raw string) {
		p := strings.Trim(strings.TrimSpace(raw), `"'`)
		if p == "" {
			return
		}
		if (strings.HasPrefix(p, "~/") || strings.HasPrefix(p, `~\`)) && home != "" {
			p = filepath.Join(home, p[2:])
		}
		out = append(out, p)
		if runtime.GOOS != "windows" {
			out = append(out, filepath.Join(p, "bin"))
		}
	}
	if v := strings.TrimSpace(os.Getenv("NPM_CONFIG_PREFIX")); v != "" {
		add(v)
	}
	if home != "" {
		if f, err := os.Open(filepath.Join(home, ".npmrc")); err == nil {
			defer f.Close()
			sc := bufio.NewScanner(f)
			for sc.Scan() {
				line := strings.TrimSpace(sc.Text())
				if strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";") {
					continue
				}
				if eq := strings.IndexByte(line, '='); eq > 0 {
					key := strings.ToLower(strings.TrimSpace(line[:eq]))
					if key == "prefix" {
						add(line[eq+1:])
					}
				}
			}
		}
	}
	return out
}

func resolveCLIBinary(name string, preferredDirs ...string) (string, bool) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", false
	}
	if filepath.IsAbs(name) || strings.ContainsAny(name, `/\`) {
		if isExecutablePath(name) {
			return name, true
		}
		return "", false
	}
	for _, dir := range preferredDirs {
		if strings.TrimSpace(dir) == "" {
			continue
		}
		for _, cand := range binaryCandidateNames(name) {
			full := filepath.Join(dir, cand)
			if isExecutablePath(full) {
				return full, true
			}
		}
	}
	if p, err := exec.LookPath(name); err == nil && p != "" {
		return p, true
	}
	home, _ := os.UserHomeDir()
	for _, dir := range append(platformExtraPATHDirs(home), npmrcPrefixBinDirs(home)...) {
		for _, cand := range binaryCandidateNames(name) {
			full := filepath.Join(dir, cand)
			if isExecutablePath(full) {
				return full, true
			}
		}
	}
	return "", false
}

func loadLocalAgentsConfig(configPath string) (*LocalAgentsConfig, error) {
	p := strings.TrimSpace(configPath)
	if p == "" {
		p = filepath.Join(configDirPath(), "agents.json")
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		if os.IsNotExist(err) {
			return &LocalAgentsConfig{}, nil
		}
		return nil, err
	}
	if strings.TrimSpace(string(raw)) == "" {
		return &LocalAgentsConfig{}, nil
	}
	var cfg LocalAgentsConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return nil, err
	}
	return &cfg, nil
}

// scanLocalAgents discovers built-in and custom CLI agents without invoking unsafe
// `--version` probes (LL-055: some CLIs like opencode boot full sessions on --version).
func scanLocalAgents(cfg *LocalAgentsConfig, onlyKeys []string) []DiscoveredAgent {
	hydrateProcessPATH()
	home, _ := os.UserHomeDir()

	onlySet := map[string]bool{}
	for _, k := range onlyKeys {
		k = strings.ToLower(strings.TrimSpace(k))
		if k != "" {
			onlySet[k] = true
		}
	}
	disabledSet := map[string]bool{}
	if cfg != nil {
		for _, k := range cfg.DisabledKeys {
			k = strings.ToLower(strings.TrimSpace(k))
			if k != "" {
				disabledSet[k] = true
			}
		}
	}
	allowed := func(key string) bool {
		lk := strings.ToLower(strings.TrimSpace(key))
		if lk == "" || disabledSet[lk] {
			return false
		}
		if len(onlySet) > 0 && !onlySet[lk] {
			return false
		}
		return true
	}

	var out []DiscoveredAgent
	seen := map[string]bool{}

	for _, spec := range builtinAgentSpecs() {
		if !allowed(spec.Key) {
			continue
		}
		var pref []string
		if spec.PreferredDirs != nil {
			pref = spec.PreferredDirs(home)
		}
		binPath, ok := resolveCLIBinary(spec.Binary, pref...)
		if !ok {
			continue
		}
		seen[spec.Key] = true
		out = append(out, DiscoveredAgent{
			Key:             spec.Key,
			Adapter:         spec.Adapter,
			Name:            spec.Name,
			Avatar:          spec.Avatar,
			Protocol:        spec.Protocol,
			SupportsSteer:   spec.SupportsSteer,
			BinaryPath:      binPath,
			Args:            append([]string{}, spec.ACPArgs...),
			WorkDir:         cfgWorkDir(cfg),
			AllowLocalTools: cfg != nil && cfg.AllowLocalTools,
		})
	}

	if cfg != nil {
		for _, custom := range cfg.CustomAgents {
			if custom.Disabled || !allowed(custom.Key) {
				continue
			}
			binPath, ok := resolveCLIBinary(custom.Command)
			if !ok {
				continue
			}
			proto := agentProtocolKind(strings.TrimSpace(custom.Protocol))
			if proto == "" {
				proto = protoACP
			}
			name := strings.TrimSpace(custom.Name)
			if name == "" {
				name = custom.Key
			}
			avatar := strings.TrimSpace(custom.Avatar)
			if avatar == "" {
				avatar = "initial"
			}
			workDir := strings.TrimSpace(custom.WorkDir)
			if workDir == "" {
				workDir = cfgWorkDir(cfg)
			}
			entry := DiscoveredAgent{
				Key:             custom.Key,
				Adapter:         custom.Key,
				Name:            name,
				Avatar:          avatar,
				Protocol:        proto,
				SupportsSteer:   proto == protoClaudeStreamJSON || proto == protoCodexAppServer,
				BinaryPath:      binPath,
				Args:            append([]string{}, custom.Args...),
				WorkDir:         workDir,
				AllowLocalTools: custom.AllowLocalTools || cfg.AllowLocalTools,
			}
			if seen[custom.Key] {
				for i := range out {
					if out[i].Key == custom.Key {
						out[i] = entry
						break
					}
				}
			} else {
				seen[custom.Key] = true
				out = append(out, entry)
			}
		}
	}

	return out
}

func cfgWorkDir(cfg *LocalAgentsConfig) string {
	if cfg != nil && strings.TrimSpace(cfg.DefaultWorkDir) != "" {
		return strings.TrimSpace(cfg.DefaultWorkDir)
	}
	return filepath.Join(configDirPath(), "agent-workdir")
}
