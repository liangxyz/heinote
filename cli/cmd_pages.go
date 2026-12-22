package main

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

func cmdSearch(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "space"},
		{name: "include-archived", isBool: true},
		{name: "limit"},
		{name: "offset"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	query := a.requirePos(0, "query")
	q := url.Values{}
	q.Set("q", query)
	if a.has("space") && a.str("space") != "" {
		q.Set("space", a.str("space"))
	}
	if a.flag("include-archived") {
		q.Set("include_archived", "true")
	}
	if lim, ok := a.intOpt("limit"); ok {
		q.Set("limit", strconv.Itoa(lim))
	}
	if off, ok := a.intOpt("offset"); ok && off != 0 {
		q.Set("offset", strconv.Itoa(off))
	}
	st, payload := c.request("GET", "/api/v1/search?"+q.Encode(), nil)
	emit(st, payload)
}

func cmdSpaces(c *Client, rawArgs []string) {
	if _, err := parseFlags(rawArgs, nil); err != nil {
		die(err.Error(), 2)
	}
	st, payload := c.request("GET", "/api/v1/spaces", nil)
	emit(st, payload)
}

func cmdPages(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "full", isBool: true},
		{name: "space"},
		{name: "parent-id"},
		{name: "include-trashed", isBool: true},
		{name: "no-archived", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	q := url.Values{}
	if !a.flag("full") {
		q.Set("summary", "1")
	}
	if a.str("space") != "" {
		q.Set("space", a.str("space"))
	}
	if a.str("parent-id") != "" {
		q.Set("parentId", a.str("parent-id"))
	}
	if a.flag("include-trashed") {
		q.Set("includeTrashed", "1")
	}
	if a.flag("no-archived") {
		q.Set("includeArchived", "0")
	}
	qs := ""
	if len(q) > 0 {
		qs = "?" + q.Encode()
	}
	st, payload := c.request("GET", "/api/v1/pages"+qs, nil)
	emit(st, payload)
}

func cmdPage(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	st, payload := c.request("GET", "/api/v1/pages/"+id, nil)
	emit(st, payload)
}

func cmdMarkdown(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{{name: "out"}})
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	st, payload := c.request("GET", "/api/v1/pages/"+id+"/markdown", nil)
	m, ok := payload.(map[string]any)
	if st != 200 || !ok {
		emit(st, payload)
	}
	text, _ := m["markdown"].(string)
	if outPath := a.str("out"); outPath != "" {
		target := expandHome(outPath)
		if err := os.WriteFile(target, []byte(text), 0o644); err != nil {
			die(fmt.Sprintf("写入文件失败: %v", err), 2)
		}
		emit(200, map[string]any{"saved": target, "title": m["title"], "revision": m["revision"]})
		return
	}
	fmt.Print(text)
	if text != "" && !strings.HasSuffix(text, "\n") {
		fmt.Print("\n")
	}
}

var pageCoverPresets = []string{"slate", "dawn", "moss", "tide", "orchid", "clay", "ink", "paper"}

func isValidCoverPreset(v string) bool {
	for _, p := range pageCoverPresets {
		if v == p {
			return true
		}
	}
	return false
}

func uploadPageImage(c *Client, targetScope, filePath, flagName string) (map[string]any, error) {
	p := expandHome(filePath)
	info, err := os.Stat(p)
	if err != nil || info.IsDir() {
		return nil, fmt.Errorf("%s 指定的文件不存在: %s", flagName, filePath)
	}
	media := guessMIME(p, "")
	if !imageMIMETypes[media] {
		return nil, fmt.Errorf("%s 仅支持图片文件（检测到 %s）: %s", flagName, media, filePath)
	}
	st, payload := uploadFile(c, targetScope, filePath, "", "", "")
	if st < 200 || st >= 300 {
		return nil, fmt.Errorf("上传 %s 失败（HTTP %d）: %v", flagName, st, payload)
	}
	stored, ok := payload.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("上传 %s 返回格式异常。", flagName)
	}
	return stored, nil
}

func validatePageAppearanceFlags(a *parsedArgs, allowClear bool) error {
	iconCount := 0
	if a.has("icon") {
		iconCount++
	}
	if a.has("icon-file") {
		iconCount++
	}
	if allowClear && a.flag("clear-icon") {
		iconCount++
	}
	if iconCount > 1 {
		if allowClear {
			return fmt.Errorf("--icon、--icon-file 与 --clear-icon 只能提供一个。")
		}
		return fmt.Errorf("--icon 与 --icon-file 只能提供一个。")
	}

	coverCount := 0
	if a.has("cover") {
		coverCount++
	}
	if a.has("cover-file") {
		coverCount++
	}
	if allowClear && a.flag("clear-cover") {
		coverCount++
	}
	if coverCount > 1 {
		if allowClear {
			return fmt.Errorf("--cover、--cover-file 与 --clear-cover 只能提供一个。")
		}
		return fmt.Errorf("--cover 与 --cover-file 只能提供一个。")
	}

	if a.has("cover") {
		v := a.str("cover")
		if v != "" && !isValidCoverPreset(v) {
			return fmt.Errorf("--cover 仅支持预设值 %s（或传空串清除）。", strings.Join(pageCoverPresets, "|"))
		}
	}
	return nil
}

func applyPageAppearanceFlags(c *Client, a *parsedArgs, allowClear bool, resolveScope func() string, body map[string]any) (bool, error) {
	if err := validatePageAppearanceFlags(a, allowClear); err != nil {
		return false, err
	}

	changed := false
	if allowClear && a.flag("clear-icon") {
		body["icon"] = ""
		changed = true
	} else if a.has("icon") {
		body["icon"] = a.str("icon")
		changed = true
	} else if a.has("icon-file") {
		stored, err := uploadPageImage(c, resolveScope(), a.str("icon-file"), "--icon-file")
		if err != nil {
			return false, err
		}
		body["iconImage"] = stored
		changed = true
	}

	if allowClear && a.flag("clear-cover") {
		body["cover"] = ""
		changed = true
	} else if a.has("cover") {
		body["cover"] = a.str("cover")
		changed = true
	} else if a.has("cover-file") {
		stored, err := uploadPageImage(c, resolveScope(), a.str("cover-file"), "--cover-file")
		if err != nil {
			return false, err
		}
		body["coverImage"] = stored
		changed = true
	}

	return changed, nil
}

func buildCreatePageBody(c *Client, rawArgs []string) (map[string]any, string, bool, error) {
	specs := append([]flagSpec{
		{name: "title"},
		{name: "text"},
		{name: "markdown"},
		{name: "markdown-file"},
		{name: "assets-dir"},
		{name: "kind"},
		{name: "canvas"},
		{name: "icon"},
		{name: "icon-file"},
		{name: "cover"},
		{name: "cover-file"},
		{name: "parent-id"},
		{name: "space-id"},
		{name: "scope"},
	}, ridSpecs(true)...)
	a, err := parseFlags(rawArgs, specs)
	if err != nil {
		return nil, "", false, err
	}
	a.checkChoice("kind", "document", "app", "canvas", "typst", "slides")

	cnt := 0
	for _, k := range []string{"text", "markdown", "markdown-file"} {
		if a.has(k) {
			cnt++
		}
	}
	if cnt > 1 {
		return nil, "", false, fmt.Errorf("--text、--markdown 与 --markdown-file 只能提供一个。")
	}
	kind := a.str("kind")
	if kind == "app" && cnt > 0 {
		return nil, "", false, fmt.Errorf("应用页面没有正文。")
	}
	if kind == "canvas" && cnt > 0 {
		return nil, "", false, fmt.Errorf("画布页面请通过 ops 写入元素，不支持 --text / --markdown。")
	}
	if kind == "typst" && (a.has("markdown") || a.has("markdown-file")) {
		return nil, "", false, fmt.Errorf("Typst 页面请通过 --text 写入源码，不支持 --markdown。")
	}
	if kind == "slides" && cnt > 0 {
		return nil, "", false, fmt.Errorf("演示文稿页面请通过 slides-edit 写入幻灯片，不支持 --text / --markdown。")
	}
	if a.has("canvas") && kind != "canvas" {
		return nil, "", false, fmt.Errorf("--canvas 仅适用于 --kind canvas。")
	}

	var resolvedScope string
	resolveScope := func() string {
		if resolvedScope != "" {
			return resolvedScope
		}
		if a.str("parent-id") != "" {
			resolvedScope = scopeOfPage(c, a.str("parent-id"))
		} else if a.str("space-id") != "" {
			resolvedScope = a.str("space-id")
		} else if a.str("scope") != "" {
			resolvedScope = a.str("scope")
		} else {
			resolvedScope = "personal"
		}
		return resolvedScope
	}

	title := a.str("title")
	if !a.has("title") && len(a.pos) > 0 {
		title = a.pos[0]
	}
	if title == "" && !a.has("title") && a.has("markdown-file") {
		base := filepath.Base(expandHome(a.str("markdown-file")))
		title = strings.TrimSuffix(base, filepath.Ext(base))
	}
	body := map[string]any{"title": title}
	if _, err := applyPageAppearanceFlags(c, a, false, resolveScope, body); err != nil {
		return nil, "", false, err
	}
	if a.has("markdown-file") {
		body["markdown"] = prepareMarkdownFile(c, a.str("markdown-file"), resolveScope(), a.str("assets-dir"))
	} else if a.has("markdown") {
		body["markdown"] = readValue(a.str("markdown"))
	} else if kind != "app" && kind != "canvas" && kind != "slides" {
		if a.has("text") {
			body["text"] = readValue(a.str("text"))
		} else if kind != "typst" {
			body["text"] = ""
		}
	}
	if a.has("canvas") {
		canvasVal, ok := readJSON(a.str("canvas")).(map[string]any)
		if !ok {
			return nil, "", false, fmt.Errorf("--canvas 需要 JSON 对象，例如 '{\"background\":\"grid\"}'。")
		}
		body["canvas"] = canvasVal
	}
	if a.str("parent-id") != "" {
		body["parentId"] = a.str("parent-id")
	}
	if a.str("space-id") != "" {
		body["spaceId"] = a.str("space-id")
	}
	if a.str("scope") != "" {
		body["scope"] = a.str("scope")
	}
	if kind != "" {
		body["kind"] = kind
	}
	return body, a.str("request-id"), a.flag("force"), nil
}

func cmdCreatePage(c *Client, rawArgs []string) {
	body, rid, force, err := buildCreatePageBody(c, rawArgs)
	if err != nil {
		die(err.Error(), 2)
	}
	mutate(c, "POST", "/api/v1/pages", body, []any{"create-page", body}, rid, force)
}

func buildUpdatePageBody(c *Client, rawArgs []string) (string, map[string]any, error) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "title"},
		{name: "text"},
		{name: "markdown"},
		{name: "markdown-file"},
		{name: "assets-dir"},
		{name: "canvas"},
		{name: "icon"},
		{name: "icon-file"},
		{name: "clear-icon", isBool: true},
		{name: "cover"},
		{name: "cover-file"},
		{name: "clear-cover", isBool: true},
	})
	if err != nil {
		return "", nil, err
	}
	id := a.requirePos(0, "id")
	cnt := 0
	for _, k := range []string{"text", "markdown", "markdown-file"} {
		if a.has(k) {
			cnt++
		}
	}
	if cnt > 1 {
		return "", nil, fmt.Errorf("--text、--markdown 与 --markdown-file 只能提供一个。")
	}
	hasAppearance := a.has("icon") || a.has("icon-file") || a.flag("clear-icon") || a.has("cover") || a.has("cover-file") || a.flag("clear-cover")
	if !a.has("title") && !a.has("canvas") && cnt == 0 && !hasAppearance {
		return "", nil, fmt.Errorf("update-page 至少需要 --title / --icon / --icon-file / --clear-icon / --cover / --cover-file / --clear-cover / --canvas / --text / --markdown / --markdown-file 之一。")
	}
	// Validate appearance flags before fetching page state or uploading files.
	if err := validatePageAppearanceFlags(a, true); err != nil {
		return "", nil, err
	}

	page := pageState(c, id)
	body := map[string]any{"baseRevision": page["revision"]}
	if a.has("title") {
		body["title"] = a.str("title")
	}
	if a.has("canvas") {
		canvasVal, ok := readJSON(a.str("canvas")).(map[string]any)
		if !ok {
			return "", nil, fmt.Errorf("--canvas 需要 JSON 对象，例如 '{\"background\":\"grid\"}'。")
		}
		body["canvas"] = canvasVal
	}
	targetScope := func() string {
		rawScope, _ := page["scope"].(string)
		if rawScope == "" || strings.HasPrefix(rawScope, "user:") {
			return "personal"
		}
		return rawScope
	}
	if _, err := applyPageAppearanceFlags(c, a, true, targetScope, body); err != nil {
		return "", nil, err
	}
	if a.has("markdown-file") {
		body["markdown"] = prepareMarkdownFile(c, a.str("markdown-file"), targetScope(), a.str("assets-dir"))
	} else if a.has("markdown") {
		body["markdown"] = readValue(a.str("markdown"))
	} else if a.has("text") {
		body["text"] = readValue(a.str("text"))
	}
	return id, body, nil
}

func cmdUpdatePage(c *Client, rawArgs []string) {
	id, body, err := buildUpdatePageBody(c, rawArgs)
	if err != nil {
		die(err.Error(), 2)
	}
	st, payload := c.request("PATCH", "/api/v1/pages/"+id, body)
	emit(st, payload)
}

func cmdTrash(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, ridSpecs(true))
	if err != nil {
		die(err.Error(), 2)
	}
	ids := a.requirePosList("ids")
	mutate(c, "POST", "/api/v1/pages/trash", map[string]any{"pageIds": ids}, []any{"trash", ids}, a.str("request-id"), a.flag("force"))
}

func cmdUntrash(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, ridSpecs(true))
	if err != nil {
		die(err.Error(), 2)
	}
	ids := a.requirePosList("ids")
	mutate(c, "POST", "/api/v1/pages/untrash", map[string]any{"pageIds": ids}, []any{"untrash", ids}, a.str("request-id"), a.flag("force"))
}

func cmdArchive(c *Client, rawArgs []string) {
	specs := append([]flagSpec{{name: "undo", isBool: true}}, ridSpecs(true)...)
	a, err := parseFlags(rawArgs, specs)
	if err != nil {
		die(err.Error(), 2)
	}
	ids := a.requirePosList("ids")
	shelved := !a.flag("undo")
	mutate(c, "POST", "/api/v1/pages/archive", map[string]any{"pageIds": ids, "shelved": shelved}, []any{"archive", ids, shelved}, a.str("request-id"), a.flag("force"))
}

func cmdDuplicate(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, ridSpecs(true))
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	page := pageState(c, id)
	inner, _ := page["page"].(map[string]any)
	rawScope, _ := page["scope"].(string)
	if rawScope == "" {
		rawScope = "personal"
	}
	body := map[string]any{}
	if !strings.HasPrefix(rawScope, "user:") {
		if shareSpace, _ := inner["share_space_id"].(string); shareSpace == "" {
			body["spaceId"] = rawScope
		}
	}
	if parentID, _ := inner["parent_id"].(string); parentID != "" {
		body["parentId"] = parentID
	}
	mutate(c, "POST", "/api/v1/pages/"+id+"/copy", body, []any{"duplicate", id, body}, a.str("request-id"), a.flag("force"))
}

func cmdCopy(c *Client, rawArgs []string) {
	specs := append([]flagSpec{{name: "space-id"}, {name: "parent-id"}}, ridSpecs(true)...)
	a, err := parseFlags(rawArgs, specs)
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	body := map[string]any{}
	if a.str("space-id") != "" {
		body["spaceId"] = a.str("space-id")
	}
	if a.str("parent-id") != "" {
		body["parentId"] = a.str("parent-id")
	}
	mutate(c, "POST", "/api/v1/pages/"+id+"/copy", body, body, a.str("request-id"), a.flag("force"))
}

func cmdMove(c *Client, rawArgs []string) {
	specs := append([]flagSpec{{name: "parent"}, {name: "sidebar-order"}}, ridSpecs(true)...)
	a, err := parseFlags(rawArgs, specs)
	if err != nil {
		die(err.Error(), 2)
	}
	ids := a.requirePosList("ids")
	parentArg := a.requireFlag("parent")
	var parentVal any = parentArg
	if parentArg == "top" {
		parentVal = nil
	}
	baseBody := map[string]any{"parentId": parentVal}
	var orderOpt any
	if ord, ok := a.floatOpt("sidebar-order"); ok {
		baseBody["sidebarOrder"] = ord
		orderOpt = ord
	}
	if len(ids) == 1 {
		pid := ids[0]
		body := map[string]any{}
		for k, v := range baseBody {
			body[k] = v
		}
		mutate(c, "POST", "/api/v1/pages/"+pid+"/move", body, []any{"move", pid, parentArg, orderOpt}, a.str("request-id"), a.flag("force"))
		return
	}
	results := make([]any, 0, len(ids))
	for idx, pid := range ids {
		var reqID string
		if a.str("request-id") != "" {
			reqID = fmt.Sprintf("%s:%d", a.str("request-id"), idx)
		} else {
			parts := []any{"POST", "/api/v1/pages/" + pid + "/move", []any{"move", pid, parentArg, orderOpt, idx}}
			if a.flag("force") {
				parts = append(parts, "force")
			}
			reqID = makeRequestID(parts...)
		}
		body := map[string]any{"requestId": reqID}
		for k, v := range baseBody {
			body[k] = v
		}
		st, payload := c.request("POST", "/api/v1/pages/"+pid+"/move", body)
		if st == 409 && isDuplicateConflict(payload) {
			results = append(results, map[string]any{"id": pid, "deduplicated": true, "requestId": reqID})
			continue
		}
		if st >= 400 {
			emit(st, payload)
		}
		results = append(results, payload)
	}
	emit(200, map[string]any{"moved": results, "count": len(results)})
}

func cmdConvert(c *Client, rawArgs []string) {
	specs := append([]flagSpec{{name: "to"}}, ridSpecs(true)...)
	a, err := parseFlags(rawArgs, specs)
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	to := a.requireFlag("to")
	a.checkChoice("to", "database", "document")
	mutate(c, "POST", "/api/v1/pages/"+id+"/convert", map[string]any{"targetKind": to}, []any{"convert", id, to}, a.str("request-id"), a.flag("force"))
}

func cmdSetTitle(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{{name: "title"}})
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	title := a.requireFlag("title")
	page := pageState(c, id)
	st, payload := c.request("PATCH", "/api/v1/pages/"+id, map[string]any{"baseRevision": page["revision"], "title": title})
	emit(st, payload)
}

func cmdAppend(c *Client, rawArgs []string) {
	specs := append([]flagSpec{
		{name: "text"},
		{name: "markdown"},
		{name: "markdown-file"},
		{name: "assets-dir"},
		{name: "format"},
		{name: "kind"},
	}, ridSpecs(true)...)
	a, err := parseFlags(rawArgs, specs)
	if err != nil {
		die(err.Error(), 2)
	}
	a.checkChoice("format", "markdown")
	id := a.requirePos(0, "id")
	cnt := 0
	for _, k := range []string{"text", "markdown", "markdown-file"} {
		if a.has(k) {
			cnt++
		}
	}
	if cnt > 1 {
		die("--text、--markdown 与 --markdown-file 只能提供一个。", 2)
	}
	var op map[string]any
	if a.has("markdown-file") {
		if a.str("kind") != "" {
			die("--kind 只作用于 --text 的单块插入。", 2)
		}
		targetScope := scopeOfPage(c, id)
		op = map[string]any{
			"type":     "insert_blocks",
			"markdown": prepareMarkdownFile(c, a.str("markdown-file"), targetScope, a.str("assets-dir")),
		}
	} else if a.has("markdown") {
		if a.str("kind") != "" {
			die("--kind 只作用于 --text 的单块插入。", 2)
		}
		op = map[string]any{"type": "insert_blocks", "markdown": readValue(a.str("markdown"))}
	} else {
		if !a.has("text") {
			die("append 需要 --text、--markdown 或 --markdown-file。", 2)
		}
		op = map[string]any{"type": "insert_block", "text": readValue(a.str("text"))}
		if a.str("format") != "" {
			op["format"] = a.str("format")
		}
	}
	if a.str("kind") != "" && op["type"] == "insert_block" {
		op["kind"] = a.str("kind")
	}
	opsBody(c, id, []any{op}, a.str("request-id"), a.flag("force"))
}

func cmdOps(c *Client, rawArgs []string) {
	specs := append([]flagSpec{{name: "ops"}}, ridSpecs(true)...)
	a, err := parseFlags(rawArgs, specs)
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	opsVal := readJSON(a.requireFlag("ops"))
	if _, ok := opsVal.([]any); !ok {
		die("--ops 需要 JSON 操作数组。", 2)
	}
	opsBody(c, id, opsVal, a.str("request-id"), a.flag("force"))
}

func cmdVersions(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	st, payload := c.request("GET", "/api/v1/pages/"+id+"/versions", nil)
	emit(st, payload)
}

func cmdEvents(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	st, payload := c.request("GET", "/api/v1/pages/"+id+"/events", nil)
	emit(st, payload)
}

func cmdCheckpoint(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "summary"},
		{name: "pinned", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	body := map[string]any{}
	if a.str("summary") != "" {
		body["summary"] = a.str("summary")
	}
	if a.flag("pinned") {
		body["pinned"] = true
	}
	st, payload := c.request("POST", "/api/v1/pages/"+id+"/checkpoint", body)
	emit(st, payload)
}

func cmdVersionDelete(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{{name: "version-id"}})
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	vid := a.requireFlag("version-id")
	st, payload := c.request("DELETE", "/api/v1/pages/"+id+"/versions/"+vid, nil)
	emit(st, payload)
}

func cmdRestore(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "version-id"},
		{name: "no-revision", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	vid := a.requireFlag("version-id")
	body := map[string]any{"versionId": vid}
	if !a.flag("no-revision") {
		body["baseRevision"] = pageState(c, id)["revision"]
	}
	st, payload := c.request("POST", "/api/v1/pages/"+id+"/restore", body)
	emit(st, payload)
}

func cmdEnable(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, ridSpecs(true))
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	page := pageState(c, id)
	mutate(c, "POST", "/api/v1/pages/"+id+"/enable", map[string]any{"baseRevision": page["revision"]}, []any{"enable", id}, a.str("request-id"), a.flag("force"))
}

func cmdGetApp(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{{name: "out"}})
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	page := pageState(c, id)
	inner, _ := page["page"].(map[string]any)
	if kind, _ := inner["kind"].(string); kind != "app" {
		die("目标页面不是应用页面。", 2)
	}
	appMap, _ := inner["app"].(map[string]any)
	source, hasDraft := appMap["draft"].(string)
	from := "draft"
	if !hasDraft {
		var hasEnabled bool
		source, hasEnabled = appMap["enabled"].(string)
		from = "enabled"
		if !hasEnabled {
			die("应用页面还没有源码（draft 与 enabled 都为空）。", 2)
		}
	}
	if outPath := a.str("out"); outPath != "" {
		target := expandHome(outPath)
		if err := os.WriteFile(target, []byte(source), 0o644); err != nil {
			die(fmt.Sprintf("写入文件失败: %v", err), 2)
		}
		emit(200, map[string]any{"saved": outPath, "bytes": len(source), "from": from})
		return
	}
	fmt.Print(source)
}

func parseDBBindings(databasesArg string, dbSpecs []string) any {
	if databasesArg != "" && len(dbSpecs) > 0 {
		die("--databases 与 --db 不能同时指定。", 2)
	}
	if databasesArg != "" {
		parsed := readJSON(databasesArg)
		if _, ok := parsed.([]any); !ok {
			die("--databases 需要 JSON 数组。", 2)
		}
		return parsed
	}
	bindings := make([]any, 0, len(dbSpecs))
	for _, raw := range dbSpecs {
		dbID, mode, hasSep := strings.Cut(raw, ":")
		dbID = strings.TrimSpace(dbID)
		if dbID == "" {
			die(fmt.Sprintf("无效的 --db 参数: %s", raw), 2)
		}
		if !hasSep {
			mode = "rw"
		} else {
			mode = strings.ToLower(strings.TrimSpace(mode))
			if mode == "" {
				mode = "rw"
			}
		}
		if mode != "r" && mode != "w" && mode != "rw" && mode != "wr" {
			die(fmt.Sprintf("无效的数据源权限模式 %s（支持 r / w / rw）: %s", mode, raw), 2)
		}
		bindings = append(bindings, map[string]any{
			"id":    dbID,
			"read":  strings.Contains(mode, "r"),
			"write": strings.Contains(mode, "w"),
		})
	}
	return bindings
}

func cmdSetApp(c *Client, rawArgs []string) {
	specs := append([]flagSpec{
		{name: "file"},
		{name: "databases"},
		{name: "db", multi: true},
		{name: "draft-only", isBool: true},
	}, ridSpecs(true)...)
	a, err := parseFlags(rawArgs, specs)
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	if !a.has("file") && !a.has("databases") && len(a.list("db")) == 0 {
		die("set-app 至少需要 --file、--databases 或 --db 之一。", 2)
	}
	page := pageState(c, id)
	inner, _ := page["page"].(map[string]any)
	if kind, _ := inner["kind"].(string); kind != "app" {
		die("目标页面不是应用页面（create-page --kind app 创建）。", 2)
	}
	appPatch := map[string]any{}
	var source string
	hasSource := false
	if a.has("file") {
		fArg := a.str("file")
		if fArg == "-" {
			source = readValue("-")
		} else {
			fp := expandHome(fArg)
			if !isFile(fp) {
				die(fmt.Sprintf("文件不存在: %s", fArg), 2)
			}
			b, err := os.ReadFile(fp)
			if err != nil {
				die(fmt.Sprintf("读取文件失败: %v", err), 2)
			}
			source = string(b)
		}
		appPatch["draft"] = source
		hasSource = true
		if rep := analyzeAppHTML(source, a.has("databases") || len(a.list("db")) > 0); len(rep.Errors) > 0 {
			fmt.Fprintf(os.Stderr, "警告: 静态检查发现 %d 项可能被小黑笔记沙箱拦截的问题（首项: %s）。建议先运行 `heinote app-check` 验证。\n", len(rep.Errors), rep.Errors[0].Message)
		}
	}
	if a.has("databases") || len(a.list("db")) > 0 {
		appPatch["databases"] = parseDBBindings(a.str("databases"), a.list("db"))
	}
	st, payload := c.request("PATCH", "/api/v1/pages/"+id, map[string]any{"baseRevision": page["revision"], "app": appPatch})
	emit(st, payload)
	if !hasSource || a.flag("draft-only") {
		return
	}
	current := pageState(c, id)
	sum := sha256.Sum256([]byte(source))
	mutate(c, "POST", "/api/v1/pages/"+id+"/enable",
		map[string]any{"baseRevision": current["revision"]},
		[]any{"enable", id, hex.EncodeToString(sum[:])[:16]},
		a.str("request-id"), a.flag("force"))
}

func cmdUpload(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "scope"},
		{name: "page"},
		{name: "path"},
		{name: "name"},
		{name: "type"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	file := a.requirePos(0, "file")
	if a.str("page") != "" && a.str("scope") != "" {
		die("--scope 与 --page 不能同时指定。", 2)
	}
	scope := "personal"
	if a.str("page") != "" {
		scope = scopeOfPage(c, a.str("page"))
	} else if a.str("scope") != "" {
		scope = a.str("scope")
	}
	st, payload := uploadFile(c, scope, file, a.str("path"), a.str("name"), a.str("type"))
	emit(st, payload)
}

func cmdDownload(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "scope"},
		{name: "path"},
		{name: "out"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	scope := a.strDefault("scope", "personal")
	remotePath := a.requireFlag("path")
	endpoint := fmt.Sprintf("%s/api/v1/files/%s?path=%s", c.URL, url.PathEscape(scope), url.QueryEscape(remotePath))
	req, err := http.NewRequest("GET", endpoint, nil)
	if err != nil {
		die(fmt.Sprintf("构造下载请求失败: %v", err), 2)
	}
	c.applyAuthHeaders(req.Header)
	req.Header.Set("User-Agent", "heinote-cli/"+Version)

	httpClient := &http.Client{Timeout: 600 * time.Second}
	res, err := httpClient.Do(req)
	if err != nil {
		die(fmt.Sprintf("无法连接 %s: %v", c.URL, err), 2)
	}
	defer res.Body.Close()
	c.observeServerVersion(res.Header)
	logStatus("# GET /api/v1/files/%s -> %d", scope, res.StatusCode)
	if res.StatusCode != 200 {
		data, _ := io.ReadAll(res.Body)
		emit(res.StatusCode, decodePayload(data))
		return
	}
	if outPath := a.str("out"); outPath != "" {
		target := expandHome(outPath)
		f, err := os.Create(target)
		if err != nil {
			die(fmt.Sprintf("创建文件失败: %v", err), 2)
		}
		written, copyErr := io.Copy(f, res.Body)
		closeErr := f.Close()
		if copyErr != nil || closeErr != nil {
			_ = os.Remove(target)
			die(fmt.Sprintf("写入文件失败: %v", copyErr), 2)
		}
		emit(200, map[string]any{"saved": target, "bytes": written})
		return
	}
	_, _ = io.Copy(os.Stdout, res.Body)
}

func cmdFiles(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "scope"},
		{name: "sort"},
		{name: "category"},
		{name: "q"},
		{name: "limit"},
		{name: "offset"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	scope := a.strDefault("scope", "personal")
	q := url.Values{}
	if v := a.str("sort"); v != "" {
		q.Set("sort", v)
	}
	if v := a.str("category"); v != "" {
		q.Set("category", v)
	}
	if v := a.str("q"); v != "" {
		q.Set("q", v)
	}
	if v, ok := a.intOpt("limit"); ok {
		q.Set("limit", strconv.Itoa(v))
	}
	if v, ok := a.intOpt("offset"); ok {
		q.Set("offset", strconv.Itoa(v))
	}
	path := fmt.Sprintf("/api/v1/files/%s/list", url.PathEscape(scope))
	if encoded := q.Encode(); encoded != "" {
		path += "?" + encoded
	}
	st, payload := c.request("GET", path, nil)
	emit(st, payload)
}
