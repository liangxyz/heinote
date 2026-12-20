package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const defaultURL = "http://localhost:3000"

var (
	globalCompact    bool
	globalQuiet      bool
	globalURL        string
	globalToken      string
	globalInstance   string
	globalAgent      string
	globalTimeoutSec = 60
	currentCmdUsage  string
)

func envFilePath() string {
	if override := strings.TrimSpace(os.Getenv("HEINOTE_CONFIG_DIR")); override != "" {
		return filepath.Join(filepath.Clean(override), "env")
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ".config/heinote/env"
	}
	return filepath.Join(home, ".config", "heinote", "env")
}

func configDirPath() string {
	return filepath.Dir(envFilePath())
}

func expandHome(p string) string {
	if p == "" {
		return p
	}
	if p == "~" || strings.HasPrefix(p, "~/") || strings.HasPrefix(p, `~\`) {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			if p == "~" {
				return home
			}
			return filepath.Join(home, p[2:])
		}
	}
	return p
}

func die(message string, code int) {
	fmt.Fprintf(os.Stderr, "heinote: %s\n", message)
	os.Exit(code)
}

func logStatus(format string, args ...any) {
	if globalQuiet {
		return
	}
	fmt.Fprintf(os.Stderr, format+"\n", args...)
}

func loadConfig() map[string]string {
	cfg := map[string]string{}
	envPath := envFilePath()
	if f, err := os.Open(envPath); err == nil {
		defer f.Close()
		scanner := bufio.NewScanner(f)
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "" || strings.HasPrefix(line, "#") || !strings.Contains(line, "=") {
				continue
			}
			parts := strings.SplitN(line, "=", 2)
			k := strings.TrimSpace(parts[0])
			v := strings.TrimSpace(parts[1])
			v = strings.Trim(v, `"'`)
			cfg[k] = v
		}
	} else if !os.IsNotExist(err) {
		die(fmt.Sprintf("无法读取 %s: %v", envPath, err), 2)
	}
	for _, key := range []string{"HEINOTE_URL", "HEINOTE_TOKEN", "HEINOTE_AUTO_UPDATE", "HEINOTE_COMPACT"} {
		if val := os.Getenv(key); val != "" {
			cfg[key] = val
		}
	}
	return cfg
}

func saveConfig(urlVal, tokenVal *string) {
	envPath := envFilePath()
	cfg := map[string]string{}
	if f, err := os.Open(envPath); err == nil {
		scanner := bufio.NewScanner(f)
		for scanner.Scan() {
			line := scanner.Text()
			if strings.Contains(line, "=") {
				parts := strings.SplitN(line, "=", 2)
				cfg[strings.TrimSpace(parts[0])] = strings.TrimRight(parts[1], "\r\n")
			}
		}
		f.Close()
	}
	if urlVal != nil {
		cfg["HEINOTE_URL"] = strings.TrimRight(*urlVal, "/")
	}
	if tokenVal != nil {
		cfg["HEINOTE_TOKEN"] = *tokenVal
	}
	if err := os.MkdirAll(filepath.Dir(envPath), 0o700); err != nil {
		die(fmt.Sprintf("无法创建配置目录: %v", err), 2)
	}
	keys := make([]string, 0, len(cfg))
	for k := range cfg {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	for _, k := range keys {
		b.WriteString(k)
		b.WriteByte('=')
		b.WriteString(cfg[k])
		b.WriteByte('\n')
	}
	if err := os.WriteFile(envPath, []byte(b.String()), 0o600); err != nil {
		die(fmt.Sprintf("无法写入 %s: %v", envPath, err), 2)
	}
	_ = os.Chmod(envPath, 0o600)
}

func readValue(val string) string {
	if val == "-" {
		b, err := io.ReadAll(os.Stdin)
		if err != nil {
			die(fmt.Sprintf("读取标准输入失败: %v", err), 2)
		}
		return string(b)
	}
	return val
}

func readJSON(val string) any {
	text := readValue(val)
	if info, err := os.Stat(text); err == nil && !info.IsDir() {
		b, err := os.ReadFile(text)
		if err != nil {
			die(fmt.Sprintf("无法读取 %s: %v", text, err), 2)
		}
		text = string(b)
	}
	var out any
	dec := json.NewDecoder(strings.NewReader(text))
	dec.UseNumber()
	if err := dec.Decode(&out); err != nil {
		die(fmt.Sprintf("JSON 解析失败: %v", err), 2)
	}
	return out
}

func marshalJSONNoEscape(v any, indent bool) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if indent {
		enc.SetIndent("", "  ")
	}
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

func emit(status int, payload any) {
	if payload == nil {
		fmt.Println("null")
	} else {
		b, err := marshalJSONNoEscape(payload, !globalCompact)
		if err != nil {
			die(fmt.Sprintf("JSON 序列化失败: %v", err), 2)
		}
		fmt.Println(string(b))
	}
	if status >= 400 {
		os.Exit(1)
	}
}

func isDuplicateConflict(payload any) bool {
	m, ok := payload.(map[string]any)
	if !ok {
		return false
	}
	code, _ := m["code"].(string)
	errText := fmt.Sprint(m["error"])
	return code == "conflict" && strings.Contains(errText, "已用于其他操作")
}

func makeRequestID(parts ...any) string {
	b, _ := marshalJSONNoEscape(parts, false)
	sum := sha256.Sum256(b)
	return "heinote-" + hex.EncodeToString(sum[:])[:32]
}

type Client struct {
	URL           string
	URLSource     string
	InstanceName  string
	AgentName     string
	AgentSource   string
	Token         string
	TokenSource   string
	ProfileID     string
	ProfileSource string
	AutoUpdate    bool
	HTTP          *http.Client
	updateDone    bool
}

func (c *Client) applyAuthHeaders(hdr http.Header) {
	if c.Token != "" {
		hdr.Set("Authorization", "Bearer "+c.Token)
	}
	if c.ProfileID != "" {
		hdr.Set("X-HeiNote-Profile", c.ProfileID)
	}
}

func newClient(requireToken bool) *Client {
	cfg := loadConfig()
	if raw := strings.ToLower(strings.TrimSpace(cfg["HEINOTE_COMPACT"])); raw == "1" || raw == "true" || raw == "yes" {
		globalCompact = true
	}
	pc, err := loadProfilesConfig()
	if err != nil {
		die(err.Error(), 2)
	}
	resolved, err := resolveClientTarget(cfg, pc, globalURL, globalToken, globalInstance, globalAgent, discoverDesktopURL)
	if err != nil {
		die(err.Error(), 2)
	}
	if requireToken && resolved.Token == "" {
		hint := "先用 `heinote auth-request --name \"MyAgent\"` 申请一条"
		if resolved.InstanceName != "" {
			hint = fmt.Sprintf("实例 %q（Agent %q）尚未配置令牌，请运行 `heinote auth-request --instance %s --agent %s`", resolved.InstanceName, resolved.AgentName, resolved.InstanceName, resolved.AgentName)
		}
		die("缺少 HEINOTE_TOKEN。"+hint+"，或在账号 → Agent 令牌创建后写入 "+profilesConfigPath(), 2)
	}
	auto := true
	if raw := strings.ToLower(strings.TrimSpace(cfg["HEINOTE_AUTO_UPDATE"])); raw == "0" || raw == "false" || raw == "off" || raw == "no" {
		auto = false
	}
	timeout := time.Duration(globalTimeoutSec) * time.Second
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	return &Client{
		URL:           resolved.URL,
		URLSource:     resolved.URLSource,
		InstanceName:  resolved.InstanceName,
		AgentName:     resolved.AgentName,
		AgentSource:   resolved.AgentSource,
		Token:         resolved.Token,
		TokenSource:   resolved.TokenSource,
		ProfileID:     resolved.ProfileID,
		ProfileSource: resolved.ProfileSource,
		AutoUpdate:    auto,
		HTTP:          &http.Client{Timeout: timeout},
	}
}

func (c *Client) observeServerVersion(hdr http.Header) {
	if c.updateDone || !c.AutoUpdate {
		return
	}
	serverVer := strings.TrimSpace(hdr.Get("X-HeiNote-Version"))
	if serverVer == "" {
		return
	}
	c.updateDone = true
	maybeTriggerBackgroundUpdate(c.URL, serverVer)
}

func decodePayload(raw []byte) any {
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil
	}
	var out any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&out); err != nil {
		return string(raw)
	}
	return out
}

func isRetryableStatus(status int) bool {
	return status == 502 || status == 503 || status == 504
}

func isSafeToRetry(method string, body any) bool {
	if method == "GET" || method == "HEAD" {
		return true
	}
	if m, ok := body.(map[string]any); ok {
		if rid, ok := m["requestId"].(string); ok && rid != "" {
			return true
		}
	}
	return false
}

var retryBackoffs = []time.Duration{300 * time.Millisecond, 900 * time.Millisecond}

func (c *Client) request(method, path string, body any) (int, any) {
	var bodyBytes []byte
	if body != nil {
		b, err := marshalJSONNoEscape(body, false)
		if err != nil {
			die(fmt.Sprintf("请求体序列化失败: %v", err), 2)
		}
		bodyBytes = b
	}

	maxAttempts := 1
	if isSafeToRetry(method, body) {
		maxAttempts = 1 + len(retryBackoffs)
	}

	var lastErr error
	for attempt := 0; attempt < maxAttempts; attempt++ {
		if attempt > 0 {
			time.Sleep(retryBackoffs[attempt-1])
		}
		var reader io.Reader
		if bodyBytes != nil {
			reader = bytes.NewReader(bodyBytes)
		}
		req, err := http.NewRequest(method, c.URL+path, reader)
		if err != nil {
			die(fmt.Sprintf("构造请求失败: %v", err), 2)
		}
		c.applyAuthHeaders(req.Header)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("User-Agent", "heinote-cli/"+Version)

		res, err := c.HTTP.Do(req)
		if err != nil {
			lastErr = err
			if attempt+1 < maxAttempts {
				logStatus("# %s %s 网络抖动，正在第 %d 次重试…", method, path, attempt+1)
				continue
			}
			die(fmt.Sprintf("无法连接 %s: %v", c.URL, err), 2)
		}
		c.observeServerVersion(res.Header)
		raw, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()

		if isRetryableStatus(res.StatusCode) && attempt+1 < maxAttempts {
			logStatus("# %s %s -> %d（瞬时错误，正在第 %d 次重试…）", method, path, res.StatusCode, attempt+1)
			continue
		}
		logStatus("# %s %s -> %d", method, path, res.StatusCode)
		return res.StatusCode, decodePayload(raw)
	}
	die(fmt.Sprintf("无法连接 %s: %v", c.URL, lastErr), 2)
	return 0, nil
}

func anonRequest(baseURL, method, path string, body any) (int, any, http.Header) {
	var bodyReader io.Reader
	if body != nil {
		b, err := marshalJSONNoEscape(body, false)
		if err != nil {
			die(fmt.Sprintf("请求体序列化失败: %v", err), 2)
		}
		bodyReader = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, strings.TrimRight(baseURL, "/")+path, bodyReader)
	if err != nil {
		die(fmt.Sprintf("构造请求失败: %v", err), 2)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "heinote-cli/"+Version)

	httpClient := &http.Client{Timeout: 30 * time.Second}
	res, err := httpClient.Do(req)
	if err != nil {
		die(fmt.Sprintf("无法连接 %s: %v", baseURL, err), 2)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	logStatus("# %s %s -> %d", method, path, res.StatusCode)
	return res.StatusCode, decodePayload(raw), res.Header
}

func mutate(c *Client, method, path string, body map[string]any, seed any, reqIDArg string, force bool) {
	if _, exists := body["requestId"]; !exists {
		if reqIDArg != "" {
			body["requestId"] = reqIDArg
		} else {
			body["requestId"] = makeRequestID(method, path, seed)
		}
	}
	if force {
		body["requestId"] = makeRequestID(method, path, seed, "force")
	}
	status, payload := c.request(method, path, body)
	if status == 409 && isDuplicateConflict(payload) {
		logStatus("# %s %s -> 409（相同命令已应用，未重复写入）", method, path)
		out := map[string]any{
			"deduplicated": true,
			"requestId":    body["requestId"],
			"hint":         "上次同命令已成功；如需再次应用请加 --force 或 --request-id",
		}
		b, _ := marshalJSONNoEscape(out, false)
		fmt.Println(string(b))
		os.Exit(0)
	}
	emit(status, payload)
}

func pageState(c *Client, pageID string) map[string]any {
	status, payload := c.request("GET", "/api/v1/pages/"+pageID, nil)
	m, ok := payload.(map[string]any)
	if status != 200 || !ok {
		emit(status, payload)
	}
	return m
}

func scopeOfPage(c *Client, pageID string) string {
	raw, _ := pageState(c, pageID)["scope"].(string)
	if raw == "" || strings.HasPrefix(raw, "user:") {
		return "personal"
	}
	return raw
}

func dbState(c *Client, dbID string) map[string]any {
	status, payload := c.request("GET", "/api/v1/databases/"+dbID, nil)
	m, ok := payload.(map[string]any)
	if status != 200 || !ok {
		emit(status, payload)
	}
	return m
}

func opsBody(c *Client, pageID string, operations any, reqIDArg string, force bool) {
	page := pageState(c, pageID)
	collab, _ := page["collaboration"].(map[string]any)
	gen, _ := collab["generation"].(string)
	if gen == "" {
		die("页面响应缺少 collaboration.generation，无法提交结构化修改。", 2)
	}
	body := map[string]any{
		"generation":   gen,
		"baseRevision": page["revision"],
		"operations":   operations,
	}
	mutate(c, "POST", "/api/v1/pages/"+pageID+"/operations", body, []any{"ops", pageID, operations}, reqIDArg, force)
}
