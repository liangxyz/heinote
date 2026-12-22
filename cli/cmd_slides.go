package main

import (
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
)

func registerSlidesCommands() {
	register("slides", commandSpec{
		group: "页面与搜索",
		usage: "heinote slides <page-id> [--slide N|ID]",
		help:  "读取演示文稿的按页结构 JSON（含坐标、箭头相对锚点、备注与几何体检告警）",
		flags: []flagSpec{
			{name: "slide", valueName: "REF", help: "可选：仅读取第 N 页（1 起）或指定 slideId"},
		},
		requireToken: true,
		run:          cmdSlidesShow,
	})
	register("slides-svg", commandSpec{
		group: "页面与搜索",
		usage: "heinote slides-svg <page-id> --slide N|ID [--out FILE]",
		help:  "获取单张幻灯片的纯矢量 SVG 预览（零浏览器依赖，供 Agent 视觉复核版面）",
		flags: []flagSpec{
			{name: "slide", valueName: "REF", help: "必填：第 N 页（1 起）或 slideId"},
			{name: "out", valueName: "FILE", help: "可选：保存到本地 SVG 文件路径；省略则输出到 stdout"},
		},
		requireToken: true,
		run:          cmdSlidesSVG,
	})
	register("slides-edit", commandSpec{
		group: "页面与搜索",
		usage: "heinote slides-edit <page-id> --ops <JSON|FILE|-> [--base-revision REV] [--request-id ID]",
		help:  "对演示文稿执行语义化原子增删改重排（add_slide / update_slide / relayout_slide / upsert_element 等）",
		flags: append([]flagSpec{
			{name: "ops", valueName: "JSON|FILE|-", help: "必填：operations JSON 数组或文件路径"},
			{name: "base-revision", valueName: "REV", help: "可选：乐观锁修订值"},
		}, ridSpecs(true)...),
		requireToken: true,
		run:          cmdSlidesEdit,
	})
}

func cmdSlidesShow(c *Client, args []string) {
	if len(args) < 1 {
		die("用法: heinote slides <page-id> [--slide N|ID]", 2)
	}
	pageID := args[0]
	a, err := parseFlags(args[1:], []flagSpec{{name: "slide", valueName: "REF"}})
	if err != nil {
		die(err.Error(), 2)
	}
	q := ""
	if a.has("slide") {
		q = "?slide=" + url.QueryEscape(a.str("slide"))
	}
	st, payload := c.request("GET", "/api/v1/pages/"+url.PathEscape(pageID)+"/slides"+q, nil)
	emit(st, payload)
}

func cmdSlidesSVG(c *Client, args []string) {
	if len(args) < 1 {
		die("用法: heinote slides-svg <page-id> --slide N|ID [--out FILE]", 2)
	}
	pageID := args[0]
	a, err := parseFlags(args[1:], []flagSpec{
		{name: "slide", valueName: "REF"},
		{name: "out", valueName: "FILE"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	ref := a.str("slide")
	if ref == "" {
		die("必须提供 --slide（1 起页码或 slideId）。", 2)
	}
	reqURL := c.URL + "/api/v1/pages/" + url.PathEscape(pageID) + "/slides/" + url.PathEscape(ref) + "/svg"
	req, err := http.NewRequest("GET", reqURL, nil)
	if err != nil {
		die(fmt.Sprintf("构造请求失败: %v", err), 2)
	}
	c.applyAuthHeaders(req.Header)
	req.Header.Set("User-Agent", "heinote-cli/"+Version)
	res, err := c.HTTP.Do(req)
	if err != nil {
		die(fmt.Sprintf("请求失败: %v", err), 2)
	}
	defer res.Body.Close()
	c.observeServerVersion(res.Header)
	raw, _ := io.ReadAll(res.Body)
	if res.StatusCode >= 400 {
		die(fmt.Sprintf("HTTP %d: %s", res.StatusCode, string(raw)), 1)
	}
	if outPath := a.str("out"); outPath != "" {
		if err := os.WriteFile(outPath, raw, 0o644); err != nil {
			die(fmt.Sprintf("写入 %s 失败: %v", outPath, err), 1)
		}
		emit(200, map[string]any{"ok": true, "path": outPath, "bytes": len(raw)})
		return
	}
	_, _ = os.Stdout.Write(raw)
}

func cmdSlidesEdit(c *Client, args []string) {
	if len(args) < 1 {
		die("用法: heinote slides-edit <page-id> --ops <JSON|FILE|-> [--base-revision REV]", 2)
	}
	pageID := args[0]
	specs := append([]flagSpec{
		{name: "ops", valueName: "JSON|FILE|-"},
		{name: "base-revision", valueName: "REV"},
	}, ridSpecs(true)...)
	a, err := parseFlags(args[1:], specs)
	if err != nil {
		die(err.Error(), 2)
	}
	if !a.has("ops") {
		die("必须提供 --ops（operations JSON 数组或文件路径）。", 2)
	}
	opsVal, ok := readJSON(a.str("ops")).([]any)
	if !ok {
		die("--ops 必须是合法 JSON 数组。", 2)
	}
	body := map[string]any{"operations": opsVal}
	if a.has("base-revision") {
		body["baseRevision"] = a.str("base-revision")
	}
	if a.has("request-id") {
		body["requestId"] = a.str("request-id")
	}
	st, payload := c.request("POST", "/api/v1/pages/"+url.PathEscape(pageID)+"/slides", body)
	emit(st, payload)
}
