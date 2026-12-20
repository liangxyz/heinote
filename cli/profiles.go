package main

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

const (
	profilesConfigVersion = 1
	maxAuthAvatarBytes    = 64 * 1024
)

type InstanceEntry struct {
	URL   string `json:"url"`
	Token string `json:"token,omitempty"`
}

type AgentProfile struct {
	Name        string            `json:"name"`
	DisplayName string            `json:"displayName,omitempty"`
	Avatar      string            `json:"avatar,omitempty"`
	AvatarFile  string            `json:"avatarFile,omitempty"`
	Access      string            `json:"access,omitempty"`
	ProfileIDs  map[string]string `json:"profileIds,omitempty"`
}

type CredentialEntry struct {
	Token         string `json:"token"`
	WebhookSecret string `json:"webhookSecret,omitempty"`
}

type ProfilesConfig struct {
	Version         int                                   `json:"version"`
	DefaultInstance string                                `json:"defaultInstance,omitempty"`
	DefaultAgent    string                                `json:"defaultAgent,omitempty"`
	Instances       map[string]InstanceEntry              `json:"instances,omitempty"`
	Agents          map[string]AgentProfile               `json:"agents,omitempty"`
	Credentials     map[string]map[string]CredentialEntry `json:"credentials,omitempty"`
}

var validProfileKeyRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

func profilesConfigPath() string {
	return filepath.Join(configDirPath(), "config.json")
}

func newEmptyProfilesConfig() *ProfilesConfig {
	return &ProfilesConfig{
		Version:     profilesConfigVersion,
		Instances:   map[string]InstanceEntry{},
		Agents:      map[string]AgentProfile{},
		Credentials: map[string]map[string]CredentialEntry{},
	}
}

func ensureProfilesMaps(pc *ProfilesConfig) {
	if pc.Version == 0 {
		pc.Version = profilesConfigVersion
	}
	if pc.Instances == nil {
		pc.Instances = map[string]InstanceEntry{}
	}
	if pc.Agents == nil {
		pc.Agents = map[string]AgentProfile{}
	}
	if pc.Credentials == nil {
		pc.Credentials = map[string]map[string]CredentialEntry{}
	}
}

func loadProfilesConfig() (*ProfilesConfig, error) {
	p := profilesConfigPath()
	raw, err := os.ReadFile(p)
	if err != nil {
		if os.IsNotExist(err) {
			return newEmptyProfilesConfig(), nil
		}
		return nil, fmt.Errorf("无法读取 %s: %w", p, err)
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return newEmptyProfilesConfig(), nil
	}
	var pc ProfilesConfig
	if err := json.Unmarshal(raw, &pc); err != nil {
		return nil, fmt.Errorf("解析 %s 失败: %w", p, err)
	}
	ensureProfilesMaps(&pc)
	return &pc, nil
}

func saveProfilesConfig(pc *ProfilesConfig) error {
	ensureProfilesMaps(pc)
	p := profilesConfigPath()
	dir := filepath.Dir(p)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("无法创建配置目录: %w", err)
	}
	b, err := marshalJSONNoEscape(pc, true)
	if err != nil {
		return fmt.Errorf("序列化配置失败: %w", err)
	}
	b = append(b, '\n')
	tmp, err := os.CreateTemp(dir, ".config-*.json")
	if err != nil {
		return fmt.Errorf("无法创建临时配置文件: %w", err)
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(b); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return fmt.Errorf("写入配置失败: %w", err)
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return fmt.Errorf("设置配置权限失败: %w", err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return fmt.Errorf("关闭临时配置失败: %w", err)
	}
	if err := os.Rename(tmpName, p); err != nil {
		_ = os.Remove(tmpName)
		return fmt.Errorf("保存配置到 %s 失败: %w", p, err)
	}
	_ = os.Chmod(p, 0o600)
	return nil
}

func normalizeOrigin(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return strings.TrimRight(trimmed, "/")
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Hostname())
	port := u.Port()
	if (scheme == "http" && port == "80") || (scheme == "https" && port == "443") {
		port = ""
	}
	if strings.Contains(host, ":") && !strings.HasPrefix(host, "[") {
		host = "[" + host + "]"
	}
	if port != "" {
		return fmt.Sprintf("%s://%s:%s", scheme, host, port)
	}
	return fmt.Sprintf("%s://%s", scheme, host)
}

func findInstanceByURL(pc *ProfilesConfig, rawURL string) (string, bool) {
	if pc == nil {
		return "", false
	}
	target := normalizeOrigin(rawURL)
	if target == "" {
		return "", false
	}
	keys := make([]string, 0, len(pc.Instances))
	for k := range pc.Instances {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if normalizeOrigin(pc.Instances[k].URL) == target {
			return k, true
		}
	}
	return "", false
}

func deriveInstanceName(rawURL string) string {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Host == "" {
		return "default"
	}
	host := strings.ToLower(u.Hostname())
	if host == "localhost" || host == "127.0.0.1" || host == "::1" {
		if p := u.Port(); p != "" && p != "3000" {
			return "local-" + p
		}
		return "local"
	}
	var b strings.Builder
	for _, r := range host {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '.' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	slug := strings.Trim(b.String(), "-._")
	if slug == "" {
		return "instance"
	}
	if len(slug) > 48 {
		slug = slug[:48]
	}
	return slug
}

func validateProfileKey(kind, key string) string {
	key = strings.TrimSpace(key)
	if !validProfileKeyRe.MatchString(key) {
		die(fmt.Sprintf("%s名称 %q 无效（仅支持字母、数字、点、下划线、连字符，1-64 字符）", kind, key), 2)
	}
	return key
}

func sanitizeSlug(raw string) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(raw) {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	out := strings.Trim(b.String(), "._")
	if out == "" {
		return "default"
	}
	if len(out) > 48 {
		out = out[:48]
	}
	return out
}

func defaultCursorFilePath(c *Client) string {
	instSlug := sanitizeSlug(c.InstanceName)
	if c.InstanceName == "" {
		sum := sha256.Sum256([]byte(normalizeOrigin(c.URL)))
		instSlug = "url-" + hex.EncodeToString(sum[:])[:12]
	}
	agentSlug := sanitizeSlug(c.AgentName)
	if c.AgentName == "" {
		agentSlug = "default"
	}
	return filepath.Join(configDirPath(), "cursors", fmt.Sprintf("%s__%s.cursor", instSlug, agentSlug))
}

type resolvedTarget struct {
	URL           string
	URLSource     string
	InstanceName  string
	AgentName     string
	AgentSource   string
	Token         string
	TokenSource   string
	ProfileID     string
	ProfileSource string
}

func sharedInstanceToken(pc *ProfilesConfig, instanceName string) (string, string) {
	if pc == nil || instanceName == "" {
		return "", ""
	}
	if tok := strings.TrimSpace(pc.Instances[instanceName].Token); tok != "" {
		return tok, "device"
	}
	creds := pc.Credentials[instanceName]
	if len(creds) == 0 {
		return "", ""
	}
	if pc.DefaultAgent != "" {
		if tok := strings.TrimSpace(creds[pc.DefaultAgent].Token); tok != "" {
			return tok, "instance_shared"
		}
	}
	var found string
	for _, entry := range creds {
		tok := strings.TrimSpace(entry.Token)
		if tok == "" {
			continue
		}
		if found != "" && found != tok {
			return "", ""
		}
		found = tok
	}
	if found != "" {
		return found, "instance_shared"
	}
	return "", ""
}

func resolveClientTarget(
	legacyCfg map[string]string,
	pc *ProfilesConfig,
	flagURL, flagToken, flagInstance, flagAgent string,
	discoverDesktop func() (string, string, bool),
) (resolvedTarget, error) {
	ensureProfilesMaps(pc)
	out := resolvedTarget{}

	envURL := strings.TrimSpace(os.Getenv("HEINOTE_URL"))
	envToken := strings.TrimSpace(os.Getenv("HEINOTE_TOKEN"))
	envInstance := strings.TrimSpace(os.Getenv("HEINOTE_INSTANCE"))
	envAgent := strings.TrimSpace(os.Getenv("HEINOTE_AGENT"))

	explicitInstanceOrURL := false
	explicitAgent := false

	switch {
	case strings.TrimSpace(flagURL) != "":
		explicitInstanceOrURL = true
		out.URL = normalizeOrigin(flagURL)
		out.URLSource = "flag"
		if matched, ok := findInstanceByURL(pc, out.URL); ok {
			out.InstanceName = matched
		}
	case strings.TrimSpace(flagInstance) != "":
		explicitInstanceOrURL = true
		name := strings.TrimSpace(flagInstance)
		entry, ok := pc.Instances[name]
		if !ok || strings.TrimSpace(entry.URL) == "" {
			return out, fmt.Errorf("未找到名为 %q 的实例配置。运行 `heinote instance list` 查看已保存实例。", name)
		}
		out.InstanceName = name
		out.URL = normalizeOrigin(entry.URL)
		out.URLSource = "instance_flag"
	case envURL != "":
		explicitInstanceOrURL = true
		out.URL = normalizeOrigin(envURL)
		out.URLSource = "env"
		if matched, ok := findInstanceByURL(pc, out.URL); ok {
			out.InstanceName = matched
		}
	case envInstance != "":
		explicitInstanceOrURL = true
		entry, ok := pc.Instances[envInstance]
		if !ok || strings.TrimSpace(entry.URL) == "" {
			return out, fmt.Errorf("环境变量 HEINOTE_INSTANCE=%q 未在配置中找到。运行 `heinote instance list` 查看。", envInstance)
		}
		out.InstanceName = envInstance
		out.URL = normalizeOrigin(entry.URL)
		out.URLSource = "instance_env"
	case pc.DefaultInstance != "" && strings.TrimSpace(pc.Instances[pc.DefaultInstance].URL) != "":
		out.InstanceName = pc.DefaultInstance
		out.URL = normalizeOrigin(pc.Instances[pc.DefaultInstance].URL)
		out.URLSource = "profile"
	case strings.TrimSpace(legacyCfg["HEINOTE_URL"]) != "":
		out.URL = normalizeOrigin(legacyCfg["HEINOTE_URL"])
		out.URLSource = "config"
		if matched, ok := findInstanceByURL(pc, out.URL); ok {
			out.InstanceName = matched
		}
	default:
		if discoverDesktop != nil {
			if u, _, ok := discoverDesktop(); ok {
				out.URL = normalizeOrigin(u)
				out.URLSource = "desktop_runtime"
				if matched, ok := findInstanceByURL(pc, out.URL); ok {
					out.InstanceName = matched
				}
			}
		}
		if out.URL == "" {
			out.URL = defaultURL
			out.URLSource = "default"
			if matched, ok := findInstanceByURL(pc, out.URL); ok {
				out.InstanceName = matched
			}
		}
	}

	switch {
	case strings.TrimSpace(flagAgent) != "":
		explicitAgent = true
		out.AgentName = strings.TrimSpace(flagAgent)
		out.AgentSource = "flag"
	case envAgent != "":
		explicitAgent = true
		out.AgentName = envAgent
		out.AgentSource = "env"
	case pc.DefaultAgent != "":
		out.AgentName = pc.DefaultAgent
		out.AgentSource = "profile"
	default:
		if out.InstanceName != "" {
			if creds := pc.Credentials[out.InstanceName]; len(creds) == 1 {
				for agentKey := range creds {
					out.AgentName = agentKey
					out.AgentSource = "instance_only"
				}
			}
		}
		if out.AgentName == "" {
			out.AgentName = "default"
			out.AgentSource = "default"
		}
	}

	// Token resolution: explicit flag/env > dedicated (instance, agent) token > instance device token > shared instance token (when bound profileId exists) > legacy env.
	boundProfileID := ""
	if out.InstanceName != "" && out.AgentName != "" {
		if p, ok := pc.Agents[out.AgentName]; ok && p.ProfileIDs != nil {
			boundProfileID = strings.TrimSpace(p.ProfileIDs[out.InstanceName])
		}
	}

	switch {
	case strings.TrimSpace(flagToken) != "":
		out.Token = strings.TrimSpace(flagToken)
		out.TokenSource = "flag"
	case envToken != "":
		out.Token = envToken
		out.TokenSource = "env"
	case out.InstanceName != "" && pc.Credentials[out.InstanceName] != nil && strings.TrimSpace(pc.Credentials[out.InstanceName][out.AgentName].Token) != "":
		out.Token = strings.TrimSpace(pc.Credentials[out.InstanceName][out.AgentName].Token)
		out.TokenSource = "profile"
	case out.InstanceName != "" && strings.TrimSpace(pc.Instances[out.InstanceName].Token) != "":
		out.Token = strings.TrimSpace(pc.Instances[out.InstanceName].Token)
		out.TokenSource = "device"
	case boundProfileID != "":
		if tok, src := sharedInstanceToken(pc, out.InstanceName); tok != "" {
			out.Token = tok
			out.TokenSource = src
		}
	default:
		legacyToken := strings.TrimSpace(legacyCfg["HEINOTE_TOKEN"])
		legacyURL := normalizeOrigin(legacyCfg["HEINOTE_URL"])
		canUseLegacy := legacyToken != "" && !explicitAgent && (
			!explicitInstanceOrURL ||
				(legacyURL != "" && legacyURL == normalizeOrigin(out.URL)))
		if canUseLegacy {
			out.Token = legacyToken
			out.TokenSource = "config"
		}
	}

	if boundProfileID != "" && out.Token != "" && out.TokenSource != "profile" && out.TokenSource != "flag" {
		out.ProfileID = boundProfileID
		out.ProfileSource = "profile"
	}

	return out, nil
}

func resolveOrCreateInstanceKey(pc *ProfilesConfig, instanceKey, normURL string) string {
	if instanceKey != "" {
		return instanceKey
	}
	if matched, ok := findInstanceByURL(pc, normURL); ok {
		return matched
	}
	base := deriveInstanceName(normURL)
	candidate := base
	for suffix := 2; ; suffix++ {
		existing, exists := pc.Instances[candidate]
		if !exists || normalizeOrigin(existing.URL) == normURL {
			return candidate
		}
		candidate = fmt.Sprintf("%s-%d", base, suffix)
	}
}

func saveInstanceDeviceToken(instanceKey, instanceURL, token string) (string, error) {
	pc, err := loadProfilesConfig()
	if err != nil {
		return "", err
	}
	normURL := normalizeOrigin(instanceURL)
	instanceKey = resolveOrCreateInstanceKey(pc, instanceKey, normURL)
	entry := pc.Instances[instanceKey]
	entry.URL = normURL
	if strings.TrimSpace(token) != "" {
		entry.Token = strings.TrimSpace(token)
	}
	pc.Instances[instanceKey] = entry
	if pc.DefaultInstance == "" {
		pc.DefaultInstance = instanceKey
	}
	if err := saveProfilesConfig(pc); err != nil {
		return "", err
	}
	return instanceKey, nil
}

func saveAgentProfileBinding(instanceKey, instanceURL, agentKey, profileID string, profile *AgentProfile, setDefault bool) (string, error) {
	pc, err := loadProfilesConfig()
	if err != nil {
		return "", err
	}
	normURL := normalizeOrigin(instanceURL)
	instanceKey = resolveOrCreateInstanceKey(pc, instanceKey, normURL)
	entry := pc.Instances[instanceKey]
	entry.URL = normURL
	pc.Instances[instanceKey] = entry
	if pc.DefaultInstance == "" {
		pc.DefaultInstance = instanceKey
	}
	prev := pc.Agents[agentKey]
	if profile != nil {
		if profile.Name != "" {
			prev.Name = profile.Name
		}
		if profile.DisplayName != "" {
			prev.DisplayName = profile.DisplayName
		}
		if profile.Avatar != "" {
			prev.Avatar = profile.Avatar
		}
		if profile.AvatarFile != "" {
			prev.AvatarFile = profile.AvatarFile
		}
		if profile.Access != "" {
			prev.Access = profile.Access
		}
	}
	if prev.Name == "" {
		prev.Name = agentKey
	}
	if prev.ProfileIDs == nil {
		prev.ProfileIDs = map[string]string{}
	}
	if strings.TrimSpace(profileID) != "" {
		prev.ProfileIDs[instanceKey] = strings.TrimSpace(profileID)
	}
	pc.Agents[agentKey] = prev
	if setDefault || pc.DefaultAgent == "" {
		pc.DefaultAgent = agentKey
	}
	if err := saveProfilesConfig(pc); err != nil {
		return "", err
	}
	return instanceKey, nil
}

func saveProfileCredential(instanceKey, instanceURL, agentKey string, profile *AgentProfile, token, webhookSecret string) (string, string, error) {
	pc, err := loadProfilesConfig()
	if err != nil {
		return "", "", err
	}
	normURL := normalizeOrigin(instanceURL)
	if instanceKey == "" {
		if matched, ok := findInstanceByURL(pc, normURL); ok {
			instanceKey = matched
		} else {
			base := deriveInstanceName(normURL)
			instanceKey = base
			for suffix := 2; ; suffix++ {
				existing, exists := pc.Instances[instanceKey]
				if !exists || normalizeOrigin(existing.URL) == normURL {
					break
				}
				instanceKey = fmt.Sprintf("%s-%d", base, suffix)
			}
		}
	}
	if agentKey == "" {
		if pc.DefaultAgent != "" {
			agentKey = pc.DefaultAgent
		} else {
			agentKey = "default"
		}
	}
	entry := pc.Instances[instanceKey]
	entry.URL = normURL
	pc.Instances[instanceKey] = entry
	if pc.DefaultInstance == "" {
		pc.DefaultInstance = instanceKey
	}
	if profile != nil {
		prev := pc.Agents[agentKey]
		if profile.Name != "" {
			prev.Name = profile.Name
		}
		if profile.DisplayName != "" {
			prev.DisplayName = profile.DisplayName
		}
		if profile.Avatar != "" {
			prev.Avatar = profile.Avatar
		}
		if profile.AvatarFile != "" {
			prev.AvatarFile = profile.AvatarFile
		}
		if profile.Access != "" {
			prev.Access = profile.Access
		}
		pc.Agents[agentKey] = prev
	}
	if pc.DefaultAgent == "" {
		pc.DefaultAgent = agentKey
	}
	if pc.Credentials[instanceKey] == nil {
		pc.Credentials[instanceKey] = map[string]CredentialEntry{}
	}
	cred := pc.Credentials[instanceKey][agentKey]
	if token != "" {
		cred.Token = token
	}
	if webhookSecret != "" {
		cred.WebhookSecret = webhookSecret
	}
	pc.Credentials[instanceKey][agentKey] = cred
	if err := saveProfilesConfig(pc); err != nil {
		return "", "", err
	}
	return instanceKey, agentKey, nil
}

func encodeAvatarDataURL(rawPath string) (string, error) {
	p := expandHome(strings.TrimSpace(rawPath))
	bytes, err := os.ReadFile(p)
	if err != nil {
		return "", fmt.Errorf("无法读取头像文件 %s: %w", p, err)
	}
	if len(bytes) == 0 || len(bytes) > maxAuthAvatarBytes {
		return "", fmt.Errorf("头像文件大小必须在 1 字节到 %d KiB 之间（当前 %d 字节）", maxAuthAvatarBytes/1024, len(bytes))
	}
	var contentType string
	switch {
	case len(bytes) >= 8 && bytes[0] == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4e && bytes[3] == 0x47:
		contentType = "image/png"
	case len(bytes) >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff:
		contentType = "image/jpeg"
	case len(bytes) >= 12 && string(bytes[0:4]) == "RIFF" && string(bytes[8:12]) == "WEBP":
		contentType = "image/webp"
	default:
		return "", fmt.Errorf("头像文件必须为 PNG、JPEG 或 WebP 图片")
	}
	return "data:" + contentType + ";base64," + base64.StdEncoding.EncodeToString(bytes), nil
}

func cmdInstance(_ *Client, rawArgs []string) {
	action := "list"
	rest := rawArgs
	if len(rawArgs) > 0 && !strings.HasPrefix(rawArgs[0], "-") {
		action = rawArgs[0]
		rest = rawArgs[1:]
	}
	pc, err := loadProfilesConfig()
	if err != nil {
		die(err.Error(), 2)
	}
	switch action {
	case "list", "ls":
		keys := make([]string, 0, len(pc.Instances))
		for k := range pc.Instances {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		items := make([]map[string]any, 0, len(keys))
		for _, k := range keys {
			agentKeys := make([]string, 0, len(pc.Credentials[k]))
			for ak, cred := range pc.Credentials[k] {
				if strings.TrimSpace(cred.Token) != "" {
					agentKeys = append(agentKeys, ak)
				}
			}
			sort.Strings(agentKeys)
			items = append(items, map[string]any{
				"name":           k,
				"url":            pc.Instances[k].URL,
				"isDefault":      k == pc.DefaultInstance,
				"hasDeviceToken": strings.TrimSpace(pc.Instances[k].Token) != "",
				"agents":         agentKeys,
			})
		}
		emit(200, map[string]any{
			"defaultInstance": pc.DefaultInstance,
			"instances":       items,
			"configFile":      profilesConfigPath(),
		})
	case "add", "set":
		a, err := parseFlags(rest, []flagSpec{
			{name: "url", required: true},
			{name: "default", isBool: true},
		})
		if err != nil {
			die(err.Error(), 2)
		}
		name := validateProfileKey("实例", a.requirePos(0, "name"))
		normURL := normalizeOrigin(a.requireFlag("url"))
		if !strings.HasPrefix(normURL, "http://") && !strings.HasPrefix(normURL, "https://") {
			die("实例地址必须以 http:// 或 https:// 开头", 2)
		}
		entry := pc.Instances[name]
		entry.URL = normURL
		pc.Instances[name] = entry
		if a.flag("default") || pc.DefaultInstance == "" {
			pc.DefaultInstance = name
		}
		if err := saveProfilesConfig(pc); err != nil {
			die(err.Error(), 2)
		}
		emit(200, map[string]any{
			"saved":           name,
			"url":             normURL,
			"defaultInstance": pc.DefaultInstance,
			"configFile":      profilesConfigPath(),
		})
	case "use":
		a, err := parseFlags(rest, nil)
		if err != nil {
			die(err.Error(), 2)
		}
		name := a.requirePos(0, "name")
		if _, ok := pc.Instances[name]; !ok {
			die(fmt.Sprintf("实例 %q 不存在", name), 2)
		}
		pc.DefaultInstance = name
		if err := saveProfilesConfig(pc); err != nil {
			die(err.Error(), 2)
		}
		emit(200, map[string]any{"defaultInstance": name, "url": pc.Instances[name].URL})
	case "remove", "rm", "delete":
		a, err := parseFlags(rest, nil)
		if err != nil {
			die(err.Error(), 2)
		}
		name := a.requirePos(0, "name")
		if _, ok := pc.Instances[name]; !ok {
			die(fmt.Sprintf("实例 %q 不存在", name), 2)
		}
		delete(pc.Instances, name)
		delete(pc.Credentials, name)
		if pc.DefaultInstance == name {
			pc.DefaultInstance = ""
			for k := range pc.Instances {
				if pc.DefaultInstance == "" || k < pc.DefaultInstance {
					pc.DefaultInstance = k
				}
			}
		}
		if err := saveProfilesConfig(pc); err != nil {
			die(err.Error(), 2)
		}
		emit(200, map[string]any{"removed": name, "defaultInstance": pc.DefaultInstance})
	default:
		die(fmt.Sprintf("未知 instance 子操作: %s（支持 list / add / use / remove）", action), 2)
	}
}

func cmdAgent(_ *Client, rawArgs []string) {
	action := "list"
	rest := rawArgs
	if len(rawArgs) > 0 && !strings.HasPrefix(rawArgs[0], "-") {
		action = rawArgs[0]
		rest = rawArgs[1:]
	}
	pc, err := loadProfilesConfig()
	if err != nil {
		die(err.Error(), 2)
	}
	switch action {
	case "scan":
		cmdAgentScan(rest)
		return
	case "serve", "start", "run":
		cmdAgentServe(rest)
		return
	case "status":
		cmdAgentStatus(rest)
		return
	case "rescan":
		cmdAgentRescan(rest)
		return
	case "cancel":
		cmdAgentCancel(rest)
		return
	case "list", "ls":
		keys := make([]string, 0, len(pc.Agents))
		for k := range pc.Agents {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		items := make([]map[string]any, 0, len(keys))
		for _, k := range keys {
			p := pc.Agents[k]
			var insts []string
			for instName, agentMap := range pc.Credentials {
				if strings.TrimSpace(agentMap[k].Token) != "" {
					insts = append(insts, instName)
				}
			}
			sort.Strings(insts)
			items = append(items, map[string]any{
				"key":         k,
				"name":        p.Name,
				"displayName": p.DisplayName,
				"avatar":      p.Avatar,
				"avatarFile":  p.AvatarFile,
				"access":      p.Access,
				"profileIds":  p.ProfileIDs,
				"isDefault":   k == pc.DefaultAgent,
				"instances":   insts,
			})
		}
		emit(200, map[string]any{
			"defaultAgent": pc.DefaultAgent,
			"agents":       items,
			"configFile":   profilesConfigPath(),
		})
	case "set", "add":
		a, err := parseFlags(rest, []flagSpec{
			{name: "name"},
			{name: "display-name"},
			{name: "avatar"},
			{name: "avatar-file"},
			{name: "access", choices: []string{"read", "write"}},
			{name: "default", isBool: true},
		})
		if err != nil {
			die(err.Error(), 2)
		}
		key := validateProfileKey("Agent", a.requirePos(0, "key"))
		a.checkChoice("access", "read", "write")
		p := pc.Agents[key]
		if a.has("name") {
			p.Name = strings.TrimSpace(a.str("name"))
		}
		if p.Name == "" {
			p.Name = key
		}
		if a.has("display-name") {
			p.DisplayName = strings.TrimSpace(a.str("display-name"))
		}
		if a.has("avatar") {
			p.Avatar = strings.TrimSpace(a.str("avatar"))
		}
		if a.has("avatar-file") {
			p.AvatarFile = strings.TrimSpace(a.str("avatar-file"))
			if p.AvatarFile != "" {
				if _, err := encodeAvatarDataURL(p.AvatarFile); err != nil {
					die(err.Error(), 2)
				}
			}
		}
		if a.has("access") {
			p.Access = strings.TrimSpace(a.str("access"))
		}
		pc.Agents[key] = p
		if a.flag("default") || pc.DefaultAgent == "" {
			pc.DefaultAgent = key
		}
		if err := saveProfilesConfig(pc); err != nil {
			die(err.Error(), 2)
		}
		emit(200, map[string]any{
			"saved":        key,
			"profile":      p,
			"defaultAgent": pc.DefaultAgent,
			"configFile":   profilesConfigPath(),
		})
	case "use":
		a, err := parseFlags(rest, nil)
		if err != nil {
			die(err.Error(), 2)
		}
		key := a.requirePos(0, "key")
		if _, ok := pc.Agents[key]; !ok {
			die(fmt.Sprintf("Agent 档案 %q 不存在", key), 2)
		}
		pc.DefaultAgent = key
		if err := saveProfilesConfig(pc); err != nil {
			die(err.Error(), 2)
		}
		emit(200, map[string]any{"defaultAgent": key, "profile": pc.Agents[key]})
	case "remove", "rm", "delete":
		a, err := parseFlags(rest, nil)
		if err != nil {
			die(err.Error(), 2)
		}
		key := a.requirePos(0, "key")
		delete(pc.Agents, key)
		for instKey, agentMap := range pc.Credentials {
			delete(agentMap, key)
			if len(agentMap) == 0 {
				delete(pc.Credentials, instKey)
			}
		}
		if pc.DefaultAgent == key {
			pc.DefaultAgent = ""
			for k := range pc.Agents {
				if pc.DefaultAgent == "" || k < pc.DefaultAgent {
					pc.DefaultAgent = k
				}
			}
		}
		if err := saveProfilesConfig(pc); err != nil {
			die(err.Error(), 2)
		}
		emit(200, map[string]any{"removed": key, "defaultAgent": pc.DefaultAgent})
	default:
		die(fmt.Sprintf("未知 agent 子操作: %s（支持 list / set / use / remove）", action), 2)
	}
}

func cmdAgents(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "space"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	path := "/api/v1/agents"
	if sp := strings.TrimSpace(a.str("space")); sp != "" {
		path += "?space=" + url.QueryEscape(sp)
	}
	st, payload := c.request("GET", path, nil)
	emit(st, payload)
}
