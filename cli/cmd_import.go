package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

func putRawChunk(endpoint string, c *Client, data []byte) (int, any, error) {
	req, err := http.NewRequest("PUT", endpoint, bytes.NewReader(data))
	if err != nil {
		return 0, nil, err
	}
	c.applyAuthHeaders(req.Header)
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("User-Agent", "heinote-cli/"+Version)
	httpClient := &http.Client{Timeout: 120 * time.Second}
	res, err := httpClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	return res.StatusCode, decodePayload(raw), nil
}

func fileSHA256(p string) (string, error) {
	f, err := os.Open(p)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

var folderIgnoredDirs = map[string]bool{
	"__macosx":                  true,
	"node_modules":              true,
	"__pycache__":               true,
	"$recycle.bin":              true,
	"system volume information": true,
	"onenote_recyclebin":        true,
}

var folderIgnoredFiles = map[string]bool{
	"thumbs.db":   true,
	"desktop.ini": true,
}

var folderTextExts = map[string]bool{
	"md": true, "markdown": true, "mdown": true, "mkd": true,
	"txt": true, "text": true, "rst": true, "org": true, "adoc": true, "asciidoc": true,
	"html": true, "htm": true, "xhtml": true,
	"sql": true, "php": true, "phtml": true,
	"json": true, "jsonc": true, "json5": true, "jsonl": true,
	"xml": true, "plist": true, "xaml": true, "xsl": true, "xsd": true, "rss": true, "atom": true,
	"vue": true, "svelte": true, "astro": true,
	"yaml": true, "yml": true,
	"js": true, "mjs": true, "cjs": true, "jsx": true,
	"ts": true, "mts": true, "cts": true, "tsx": true,
	"py": true, "pyw": true, "pyi": true,
	"go": true, "rs": true, "java": true, "kt": true, "kts": true,
	"c": true, "h": true, "cpp": true, "cc": true, "cxx": true, "hpp": true, "hh": true, "hxx": true,
	"cs": true, "rb": true, "rake": true, "gemspec": true, "swift": true,
	"sh": true, "bash": true, "zsh": true, "fish": true, "ksh": true, "bat": true, "cmd": true, "ps1": true,
	"css": true, "scss": true, "sass": true, "less": true,
	"diff": true, "patch": true, "mmd": true, "mermaid": true, "puml": true, "plantuml": true,
	"csv": true, "tsv": true, "ini": true, "conf": true, "cfg": true, "cnf": true, "toml": true,
	"properties": true, "props": true, "env": true, "log": true,
	"lua": true, "pl": true, "pm": true, "r": true, "scala": true, "dart": true,
	"ex": true, "exs": true, "erl": true, "hs": true, "clj": true,
	"groovy": true, "gradle": true, "cmake": true, "mk": true,
	"tf": true, "hcl": true, "proto": true, "graphql": true, "gql": true,
	"nginx": true, "vim": true, "asm": true, "s": true,
}

var folderExtensionlessCode = map[string]bool{
	"makefile": true, "dockerfile": true, "justfile": true, "procfile": true,
	"vagrantfile": true, "gemfile": true, "rakefile": true, "cmakelists": true,
}

const (
	cliMaxImportTextBytes        = 10 * 1024 * 1024
	cliMaxExtensionlessTextBytes = 2 * 1024 * 1024
)

func isFolderIgnoredName(name string, isDir bool) bool {
	if name == "" || strings.HasPrefix(name, ".") {
		return true
	}
	lower := strings.ToLower(name)
	if isDir {
		return folderIgnoredDirs[lower]
	}
	if folderIgnoredDirs[lower] || folderIgnoredFiles[lower] {
		return true
	}
	if strings.HasPrefix(name, "~$") || strings.HasSuffix(lower, ".tmp") ||
		strings.HasSuffix(lower, ".swp") || strings.HasSuffix(lower, ".swo") || strings.HasSuffix(lower, "~") {
		return true
	}
	return false
}

func isFolderImportableFile(name string, size int64) bool {
	if isFolderIgnoredName(name, false) {
		return false
	}
	if size > cliMaxImportTextBytes {
		return false
	}
	dot := strings.LastIndex(name, ".")
	if dot <= 0 {
		if folderExtensionlessCode[strings.ToLower(name)] {
			return true
		}
		return size <= cliMaxExtensionlessTextBytes
	}
	ext := strings.ToLower(name[dot+1:])
	return folderTextExts[ext]
}

func packSingleFolderFileZipE(filePath string) (string, string, error) {
	info, err := os.Stat(filePath)
	if err != nil {
		return "", "", fmt.Errorf("无法读取文件: %w", err)
	}
	base := filepath.Base(filePath)
	if !isFolderImportableFile(base, info.Size()) {
		return "", "", fmt.Errorf("文件 %s 不是可导入的文本或代码文件。", base)
	}
	tmpFile, err := os.CreateTemp("", "heinote-import-*.zip")
	if err != nil {
		return "", "", fmt.Errorf("创建临时 zip 失败: %w", err)
	}
	tmpZip := tmpFile.Name()
	cleanup := func() {
		_ = tmpFile.Close()
		_ = os.Remove(tmpZip)
	}
	zw := zip.NewWriter(tmpFile)
	w, err := zw.Create(base)
	if err != nil {
		cleanup()
		return "", "", fmt.Errorf("写入 zip 失败: %w", err)
	}
	src, err := os.Open(filePath)
	if err != nil {
		cleanup()
		return "", "", fmt.Errorf("读取文件失败: %w", err)
	}
	_, copyErr := io.Copy(w, src)
	_ = src.Close()
	if copyErr != nil {
		cleanup()
		return "", "", fmt.Errorf("压缩文件失败: %w", copyErr)
	}
	if err := zw.Close(); err != nil {
		cleanup()
		return "", "", fmt.Errorf("完成 zip 写入失败: %w", err)
	}
	_ = tmpFile.Close()
	title := strings.TrimSuffix(base, filepath.Ext(base))
	if title == "" {
		title = base
	}
	return tmpZip, title, nil
}

func collectDirFilesToZip(rootAbs, source string) ([]string, int, error) {
	var filesToZip []string
	folderSkipped := 0
	walkErr := filepath.WalkDir(rootAbs, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if path == rootAbs {
			return nil
		}
		rel, err := filepath.Rel(rootAbs, path)
		if err != nil {
			return err
		}
		if source == "folder" {
			if d.IsDir() {
				if isFolderIgnoredName(d.Name(), true) {
					return filepath.SkipDir
				}
				return nil
			}
			if isFolderIgnoredName(d.Name(), false) {
				return nil
			}
			info, statErr := d.Info()
			if statErr != nil {
				return statErr
			}
			if !isFolderImportableFile(d.Name(), info.Size()) {
				folderSkipped++
				return nil
			}
			filesToZip = append(filesToZip, path)
			return nil
		}
		if source == "onenote" {
			if d.IsDir() {
				if strings.HasPrefix(d.Name(), ".") || strings.EqualFold(d.Name(), "OneNote_RecycleBin") {
					return filepath.SkipDir
				}
				return nil
			}
			if strings.HasPrefix(d.Name(), ".") {
				return nil
			}
			lowerName := strings.ToLower(d.Name())
			if strings.HasSuffix(lowerName, ".one") || strings.HasSuffix(lowerName, ".onetoc2") {
				filesToZip = append(filesToZip, path)
			}
			return nil
		}
		inObsidian := rel == ".obsidian" || strings.HasPrefix(rel, ".obsidian"+string(os.PathSeparator))
		if d.IsDir() {
			if strings.HasPrefix(d.Name(), ".") && d.Name() != ".obsidian" {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.HasPrefix(d.Name(), ".") && !inObsidian {
			return nil
		}
		filesToZip = append(filesToZip, path)
		return nil
	})
	if walkErr != nil {
		return nil, 0, fmt.Errorf("扫描目录失败: %w", walkErr)
	}
	sort.Strings(filesToZip)
	return filesToZip, folderSkipped, nil
}

func packDirZipE(directory, source string) (string, string, error) {
	rootAbs, err := filepath.Abs(directory)
	if err != nil {
		return "", "", fmt.Errorf("解析目录失败: %w", err)
	}
	vaultName := filepath.Base(rootAbs)
	if vaultName == "" || vaultName == "." || vaultName == "/" {
		vaultName = "vault"
	}
	filesToZip, folderSkipped, walkErr := collectDirFilesToZip(rootAbs, source)
	if walkErr != nil {
		return "", "", walkErr
	}
	tmpFile, err := os.CreateTemp("", "heinote-import-*.zip")
	if err != nil {
		return "", "", fmt.Errorf("创建临时 zip 失败: %w", err)
	}
	tmpZip := tmpFile.Name()
	cleanup := func() {
		_ = tmpFile.Close()
		_ = os.Remove(tmpZip)
	}

	zw := zip.NewWriter(tmpFile)
	mdCount := 0
	oneCount := 0
	folderCount := 0

	for _, full := range filesToZip {
		rel, _ := filepath.Rel(rootAbs, full)
		relSlash := filepath.ToSlash(rel)
		lowerRel := strings.ToLower(relSlash)
		if source == "folder" {
			folderCount++
		} else if source == "onenote" {
			if strings.HasSuffix(lowerRel, ".one") {
				oneCount++
			}
		} else {
			inObsidian := relSlash == ".obsidian" || strings.HasPrefix(relSlash, ".obsidian/")
			if strings.HasSuffix(lowerRel, ".md") && !inObsidian {
				mdCount++
			}
		}
		w, err := zw.Create(vaultName + "/" + relSlash)
		if err != nil {
			cleanup()
			return "", "", fmt.Errorf("写入 zip 失败: %w", err)
		}
		src, err := os.Open(full)
		if err != nil {
			cleanup()
			return "", "", fmt.Errorf("读取文件失败: %w", err)
		}
		_, copyErr := io.Copy(w, src)
		_ = src.Close()
		if copyErr != nil {
			cleanup()
			return "", "", fmt.Errorf("压缩文件失败: %w", copyErr)
		}
	}
	if err := zw.Close(); err != nil {
		cleanup()
		return "", "", fmt.Errorf("完成 zip 写入失败: %w", err)
	}
	_ = tmpFile.Close()
	if source == "folder" {
		if folderCount == 0 {
			_ = os.Remove(tmpZip)
			if folderSkipped > 0 {
				return "", "", fmt.Errorf("目录 %s 中没有找到可导入的文本或笔记文件（已跳过 %d 个非文本或超大文件）。", directory, folderSkipped)
			}
			return "", "", fmt.Errorf("目录 %s 中没有找到可导入的文本或笔记文件。", directory)
		}
		if folderSkipped > 0 {
			fmt.Fprintf(os.Stderr, "# 已跳过 %d 个非文本或超大文件\n", folderSkipped)
		}
		return tmpZip, vaultName, nil
	}
	if source == "onenote" {
		if oneCount == 0 {
			_ = os.Remove(tmpZip)
			return "", "", fmt.Errorf("目录 %s 中没有找到 OneNote (.one) 分区文件。", directory)
		}
		return tmpZip, vaultName, nil
	}
	if mdCount == 0 {
		_ = os.Remove(tmpZip)
		return "", "", fmt.Errorf("目录 %s 中没有找到 Markdown (.md) 笔记。", directory)
	}
	return tmpZip, vaultName, nil
}

func validateImportSourceAndMode(source, mode string) error {
	if source != "folder" && source != "obsidian" && source != "notion" && source != "onenote" {
		return fmt.Errorf("导入来源必须是 folder、obsidian、notion 或 onenote。")
	}
	if mode != "" {
		if source != "onenote" {
			return fmt.Errorf("--mode 仅适用于 onenote 导入来源。")
		}
		if mode != "auto" && mode != "canvas" && mode != "document" {
			return fmt.Errorf("--mode 必须是 auto、canvas 或 document。")
		}
	}
	return nil
}

func validateImportFileExt(source, filePath string) error {
	lower := strings.ToLower(filePath)
	if source == "folder" {
		if strings.HasSuffix(lower, ".zip") {
			return nil
		}
		if isFolderImportableFile(filepath.Base(filePath), 0) {
			return nil
		}
		return fmt.Errorf("文件 %s 不是可导入的文本/代码文件或 .zip。", filepath.Base(filePath))
	}
	if source == "onenote" {
		if !strings.HasSuffix(lower, ".onepkg") && !strings.HasSuffix(lower, ".one") && !strings.HasSuffix(lower, ".zip") {
			return fmt.Errorf("OneNote 文件必须是 .onepkg、.one 或 .zip（收到 %s）。", filepath.Base(filePath))
		}
		return nil
	}
	if !strings.HasSuffix(lower, ".zip") {
		return fmt.Errorf("文件必须是 .zip（收到 %s）。", filepath.Base(filePath))
	}
	return nil
}

func jsonInt64(v any) int64 {
	switch n := v.(type) {
	case json.Number:
		i, _ := n.Int64()
		return i
	case float64:
		return int64(n)
	case int64:
		return n
	case int:
		return int64(n)
	}
	return 0
}

func cmdImport(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "parent-id"},
		{name: "space-id"},
		{name: "title"},
		{name: "mode"},
		{name: "concurrency"},
		{name: "part-size"},
		{name: "resume-id"},
		{name: "no-wait", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	source := a.requirePos(0, "source")
	mode := a.str("mode")
	if err := validateImportSourceAndMode(source, mode); err != nil {
		die(err.Error(), 2)
	}
	sourcePath := expandHome(a.requirePos(1, "path"))
	info, err := os.Stat(sourcePath)
	if err != nil {
		die(fmt.Sprintf("路径不存在: %s", sourcePath), 2)
	}

	tempZip := ""
	zipPath := sourcePath
	defaultTitle := strings.TrimSuffix(filepath.Base(zipPath), filepath.Ext(zipPath))
	if info.IsDir() {
		fmt.Fprintf(os.Stderr, "# 正在打包目录 %s ...\n", sourcePath)
		var packErr error
		tempZip, defaultTitle, packErr = packDirZipE(sourcePath, source)
		if packErr != nil {
			die(packErr.Error(), 2)
		}
		zipPath = tempZip
	} else if err := validateImportFileExt(source, sourcePath); err != nil {
		die(err.Error(), 2)
	} else if source == "folder" && !strings.HasSuffix(strings.ToLower(sourcePath), ".zip") {
		var packErr error
		tempZip, defaultTitle, packErr = packSingleFolderFileZipE(sourcePath)
		if packErr != nil {
			die(packErr.Error(), 2)
		}
		zipPath = tempZip
	}
	defer func() {
		if tempZip != "" {
			_ = os.Remove(tempZip)
		}
	}()

	cacheDir := expandHome("~/.cache/heinote/imports")
	_ = os.MkdirAll(cacheDir, 0o700)

	zipStat, err := os.Stat(zipPath)
	if err != nil {
		die(fmt.Sprintf("无法读取文件大小: %v", err), 2)
	}
	totalBytes := zipStat.Size()
	partSize := int64(8 * 1024 * 1024)
	if ps, ok := a.intOpt("part-size"); ok {
		partSize = int64(ps)
	}
	digest, err := fileSHA256(zipPath)
	if err != nil {
		die(fmt.Sprintf("计算文件 SHA-256 失败: %v", err), 2)
	}
	absSource, _ := filepath.Abs(sourcePath)
	fpSeed, _ := marshalJSONNoEscape(map[string]any{
		"url":      c.URL,
		"source":   source,
		"mode":     mode,
		"path":     absSource,
		"parentId": a.str("parent-id"),
		"spaceId":  a.str("space-id"),
		"size":     totalBytes,
		"partSize": partSize,
		"sha256":   digest,
	}, false)
	fpSum := sha256.Sum256(fpSeed)
	cacheFile := filepath.Join(cacheDir, hex.EncodeToString(fpSum[:])[:24]+".json")

	var session map[string]any
	resumeID := a.str("resume-id")
	if resumeID == "" {
		if raw, err := os.ReadFile(cacheFile); err == nil {
			var cached map[string]any
			dec := json.NewDecoder(bytes.NewReader(raw))
			dec.UseNumber()
			if dec.Decode(&cached) == nil {
				if cached["sha256"] == digest && jsonInt64(cached["totalBytes"]) == totalBytes && jsonInt64(cached["partSize"]) == partSize {
					resumeID, _ = cached["id"].(string)
				}
			}
		}
	}

	if resumeID != "" {
		st, existing := c.request("GET", "/api/v1/imports/"+resumeID, nil)
		if m, ok := existing.(map[string]any); st == 200 && ok &&
			m["status"] == "uploading" &&
			jsonInt64(m["totalBytes"]) == totalBytes &&
			jsonInt64(m["partSize"]) == partSize {
			session = m
			recv, _ := m["receivedParts"].([]any)
			fmt.Fprintf(os.Stderr, "# 断点续传会话 %s（已收 %d/%d 分片）\n", resumeID, len(recv), jsonInt64(m["partCount"]))
		}
	}

	if session == nil {
		title := a.str("title")
		if title == "" {
			title = defaultTitle
		}
		body := map[string]any{
			"source":     source,
			"totalBytes": totalBytes,
			"partSize":   partSize,
			"sha256":     digest,
			"title":      title,
		}
		if a.str("parent-id") != "" {
			body["parentId"] = a.str("parent-id")
		}
		if a.str("space-id") != "" {
			body["spaceId"] = a.str("space-id")
		}
		if mode != "" {
			body["mode"] = mode
		}
		st, created := c.request("POST", "/api/v1/imports", body)
		m, ok := created.(map[string]any)
		if st >= 400 || !ok {
			emit(st, created)
			return
		}
		session = m
		if cb, err := marshalJSONNoEscape(map[string]any{
			"id":         session["id"],
			"sha256":     digest,
			"totalBytes": totalBytes,
			"partSize":   partSize,
		}, false); err == nil {
			_ = os.WriteFile(cacheFile, cb, 0o600)
		}
	}

	jobID, _ := session["id"].(string)
	partCount := int(jsonInt64(session["partCount"]))
	actualPartSize := jsonInt64(session["partSize"])
	doneSet := map[int]bool{}
	if recv, ok := session["receivedParts"].([]any); ok {
		for _, item := range recv {
			doneSet[int(jsonInt64(item))] = true
		}
	}
	var missing []int
	for i := 0; i < partCount; i++ {
		if !doneSet[i] {
			missing = append(missing, i)
		}
	}

	if len(missing) > 0 {
		concurrency := 4
		if cv, ok := a.intOpt("concurrency"); ok && cv > 0 {
			concurrency = cv
		}
		if concurrency > len(missing) {
			concurrency = len(missing)
		}
		ch := make(chan int, len(missing))
		for _, idx := range missing {
			ch <- idx
		}
		close(ch)

		var wg sync.WaitGroup
		var errMu sync.Mutex
		var firstErr error
		for w := 0; w < concurrency; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for idx := range ch {
					errMu.Lock()
					failed := firstErr != nil
					errMu.Unlock()
					if failed {
						return
					}
					offset := int64(idx) * actualPartSize
					length := actualPartSize
					if offset+length > totalBytes {
						length = totalBytes - offset
					}
					f, err := os.Open(zipPath)
					if err != nil {
						errMu.Lock()
						if firstErr == nil {
							firstErr = err
						}
						errMu.Unlock()
						return
					}
					chunk := make([]byte, length)
					_, rerr := f.ReadAt(chunk, offset)
					_ = f.Close()
					if rerr != nil && rerr != io.EOF {
						errMu.Lock()
						if firstErr == nil {
							firstErr = rerr
						}
						errMu.Unlock()
						return
					}
					endpoint := fmt.Sprintf("%s/api/v1/imports/%s/parts/%d", c.URL, jobID, idx)
					var lastErr string
					okUpload := false
					for attempt := 0; attempt < 3; attempt++ {
						stCode, resp, uerr := putRawChunk(endpoint, c, chunk)
						if uerr == nil && stCode < 400 {
							okUpload = true
							break
						}
						if uerr != nil {
							lastErr = uerr.Error()
						} else {
							lastErr = fmt.Sprintf("HTTP %d: %v", stCode, resp)
							if stCode >= 400 && stCode < 500 {
								break
							}
						}
						time.Sleep(time.Duration(300*(attempt+1)) * time.Millisecond)
					}
					if !okUpload {
						errMu.Lock()
						if firstErr == nil {
							firstErr = fmt.Errorf("分片 %d 上传失败: %s", idx, lastErr)
						}
						errMu.Unlock()
						return
					}
				}
			}()
		}
		wg.Wait()
		if firstErr != nil {
			die(firstErr.Error(), 1)
		}
	}

	st, jobPayload := c.request("POST", "/api/v1/imports/"+jobID+"/complete", nil)
	job, ok := jobPayload.(map[string]any)
	if st >= 400 || !ok {
		emit(st, jobPayload)
		return
	}
	_ = os.Remove(cacheFile)

	if a.flag("no-wait") {
		emit(st, job)
		return
	}

	lastPhase := ""
	for {
		statusStr, _ := job["status"].(string)
		if statusStr == "done" || statusStr == "failed" {
			break
		}
		phaseLine := fmt.Sprintf("%v: %v (%v/%v)", job["status"], job["phase"], job["done"], job["total"])
		if phaseLine != lastPhase {
			fmt.Fprintf(os.Stderr, "# %s\n", phaseLine)
			lastPhase = phaseLine
		}
		time.Sleep(500 * time.Millisecond)
		st, jobPayload = c.request("GET", "/api/v1/imports/"+jobID, nil)
		job, ok = jobPayload.(map[string]any)
		if st >= 400 || !ok {
			emit(st, jobPayload)
			return
		}
	}

	if job["status"] == "done" {
		if rep, ok := job["result"].(map[string]any); ok {
			if warns, ok := rep["warnings"].([]any); ok {
				for _, w := range warns {
					fmt.Fprintf(os.Stderr, "! %v\n", w)
				}
			}
		}
		emit(200, job)
	} else {
		emit(400, job)
	}
}

func cmdImports(c *Client, rawArgs []string) {
	if _, err := parseFlags(rawArgs, nil); err != nil {
		die(err.Error(), 2)
	}
	st, payload := c.request("GET", "/api/v1/imports", nil)
	emit(st, payload)
}

func cmdImportStatus(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	st, payload := c.request("GET", "/api/v1/imports/"+id, nil)
	emit(st, payload)
}

func cmdImportCancel(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	st, payload := c.request("DELETE", "/api/v1/imports/"+id, nil)
	emit(st, payload)
}
