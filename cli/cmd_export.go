package main

import (
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

func parseExportFilename(contentDisposition string, now time.Time) string {
	if contentDisposition != "" {
		if _, params, err := mime.ParseMediaType(contentDisposition); err == nil {
			if raw := strings.TrimSpace(params["filename"]); raw != "" {
				base := filepath.Base(raw)
				if base != "" && base != "." && base != ".." && !strings.ContainsAny(base, `/\`) {
					return base
				}
			}
		}
	}
	return fmt.Sprintf("notes-export-%s.zip", now.Format("2006-01-02"))
}

func exportZipE(c *Client, space, outPath string, stdout io.Writer) (int, any, error) {
	reqPath := "/api/v1/export"
	if space != "" {
		reqPath += "?space=" + url.QueryEscape(space)
	}
	req, err := http.NewRequest("GET", c.URL+reqPath, nil)
	if err != nil {
		return 0, nil, fmt.Errorf("构造导出请求失败: %w", err)
	}
	c.applyAuthHeaders(req.Header)
	req.Header.Set("User-Agent", "heinote-cli/"+Version)

	httpClient := c.HTTP
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 600 * time.Second}
	} else if httpClient.Timeout > 0 && httpClient.Timeout < 600*time.Second && globalTimeoutSec == 60 {
		copied := *httpClient
		copied.Timeout = 600 * time.Second
		httpClient = &copied
	}

	res, err := httpClient.Do(req)
	if err != nil {
		return 0, nil, fmt.Errorf("无法连接 %s: %w", c.URL, err)
	}
	defer res.Body.Close()
	c.observeServerVersion(res.Header)
	logStatus("# GET %s -> %d", reqPath, res.StatusCode)
	if res.StatusCode != 200 {
		data, _ := io.ReadAll(res.Body)
		return res.StatusCode, decodePayload(data), nil
	}

	if outPath == "-" {
		written, copyErr := io.Copy(stdout, res.Body)
		if copyErr != nil {
			return 0, nil, fmt.Errorf("输出导出流失败: %w", copyErr)
		}
		logStatus("# 已输出 %d 字节到 stdout", written)
		return res.StatusCode, nil, nil
	}

	defaultName := parseExportFilename(res.Header.Get("Content-Disposition"), time.Now())
	var target string
	if outPath == "" {
		target = defaultName
	} else {
		expanded := expandHome(outPath)
		if strings.HasSuffix(expanded, "/") || strings.HasSuffix(expanded, string(os.PathSeparator)) {
			if err := os.MkdirAll(expanded, 0o755); err != nil {
				return 0, nil, fmt.Errorf("创建输出目录失败: %w", err)
			}
			target = filepath.Join(expanded, defaultName)
		} else if info, statErr := os.Stat(expanded); statErr == nil && info.IsDir() {
			target = filepath.Join(expanded, defaultName)
		} else {
			target = expanded
			if dir := filepath.Dir(target); dir != "" && dir != "." {
				if err := os.MkdirAll(dir, 0o755); err != nil {
					return 0, nil, fmt.Errorf("创建输出目录失败: %w", err)
				}
			}
		}
	}

	tmpFile, err := os.CreateTemp(filepath.Dir(target), ".heinote-export-*.zip.tmp")
	if err != nil {
		return 0, nil, fmt.Errorf("创建临时文件失败: %w", err)
	}
	tmpPath := tmpFile.Name()
	written, copyErr := io.Copy(tmpFile, res.Body)
	if copyErr != nil {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
		return 0, nil, fmt.Errorf("写入导出文件失败: %w", copyErr)
	}
	if closeErr := tmpFile.Close(); closeErr != nil {
		_ = os.Remove(tmpPath)
		return 0, nil, fmt.Errorf("写入导出文件失败: %w", closeErr)
	}
	if err := os.Rename(tmpPath, target); err != nil {
		_ = os.Remove(tmpPath)
		return 0, nil, fmt.Errorf("保存导出文件失败: %w", err)
	}

	result := map[string]any{
		"saved": target,
		"bytes": written,
	}
	if space != "" {
		result["space"] = space
	}
	return res.StatusCode, result, nil
}

func cmdExport(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "out"},
		{name: "space"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	if len(a.pos) > 0 {
		die(fmt.Sprintf("多余参数：%s（输出路径请用 --out，限定空间请用 --space）", strings.Join(a.pos, " ")), 2)
	}
	outPath := a.str("out")
	space := strings.TrimSpace(a.str("space"))
	if a.has("space") && space == "" {
		die("--space 不能为空", 2)
	}
	status, payload, err := exportZipE(c, space, outPath, os.Stdout)
	if err != nil {
		die(err.Error(), 2)
	}
	if outPath == "-" && status == 200 {
		return
	}
	emit(status, payload)
}

func safeRawFilename(raw, fallback string) string {
	cleaned := strings.TrimSpace(raw)
	if cleaned != "" {
		base := filepath.Base(strings.ReplaceAll(cleaned, `\`, "/"))
		if base != "" && base != "." && base != ".." && !strings.ContainsAny(base, `/\`) {
			return base
		}
	}
	return fallback
}

func rawPageE(c *Client, id, outPath string, stdout io.Writer) (int, any, error) {
	st, payload := c.request("GET", "/api/v1/pages/"+url.PathEscape(id)+"/raw", nil)
	m, ok := payload.(map[string]any)
	if st != 200 || !ok {
		return st, payload, nil
	}
	content, _ := m["content"].(string)
	fileName, _ := m["fileName"].(string)
	if outPath == "" || outPath == "-" {
		if _, err := io.WriteString(stdout, content); err != nil {
			return 0, nil, fmt.Errorf("输出原文件内容失败: %w", err)
		}
		return st, nil, nil
	}
	expanded := expandHome(outPath)
	defaultName := safeRawFilename(fileName, id+".txt")
	var target string
	if strings.HasSuffix(expanded, "/") || strings.HasSuffix(expanded, string(os.PathSeparator)) {
		if err := os.MkdirAll(expanded, 0o755); err != nil {
			return 0, nil, fmt.Errorf("创建输出目录失败: %w", err)
		}
		target = filepath.Join(expanded, defaultName)
	} else if info, statErr := os.Stat(expanded); statErr == nil && info.IsDir() {
		target = filepath.Join(expanded, defaultName)
	} else {
		target = expanded
		if dir := filepath.Dir(target); dir != "" && dir != "." {
			if err := os.MkdirAll(dir, 0o755); err != nil {
				return 0, nil, fmt.Errorf("创建输出目录失败: %w", err)
			}
		}
	}
	if err := os.WriteFile(target, []byte(content), 0o644); err != nil {
		return 0, nil, fmt.Errorf("写入原文件失败: %w", err)
	}
	return st, map[string]any{
		"id":       id,
		"fileName": defaultName,
		"saved":    target,
		"bytes":    len(content),
	}, nil
}

func cmdRaw(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{{name: "out"}})
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	outPath := a.str("out")
	status, payload, err := rawPageE(c, id, outPath, os.Stdout)
	if err != nil {
		die(err.Error(), 2)
	}
	if (outPath == "" || outPath == "-") && status == 200 {
		return
	}
	emit(status, payload)
}
