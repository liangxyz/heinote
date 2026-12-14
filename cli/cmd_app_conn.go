package main

import (
	"net/url"
	"strconv"
	"strings"
)

func cmdAppConnList(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	appID := a.requirePos(0, "app_id")
	st, payload := c.request("GET", "/api/v1/pages/"+url.PathEscape(appID)+"/connections", nil)
	emit(st, payload)
}

func cmdAppConnSet(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "base-url", valueName: "URL"},
		{name: "methods", valueName: "LIST"},
		{name: "header", valueName: "K:V", multi: true},
		{name: "clear-headers", isBool: true},
		{name: "allow-public", isBool: true},
		{name: "no-allow-public", isBool: true},
		{name: "cache", valueName: "SECONDS"},
		{name: "timeout", valueName: "MS"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	appID := a.requirePos(0, "app_id")
	name := a.requirePos(1, "name")
	baseURL := strings.TrimSpace(a.str("base-url"))
	if baseURL == "" {
		die("必须指定 --base-url <URL>", 2)
	}
	body := map[string]any{"baseUrl": baseURL}
	if m := strings.TrimSpace(a.str("methods")); m != "" {
		var list []string
		for _, part := range strings.Split(m, ",") {
			if p := strings.ToUpper(strings.TrimSpace(part)); p != "" {
				list = append(list, p)
			}
		}
		if len(list) > 0 {
			body["methods"] = list
		}
	}
	if a.has("clear-headers") {
		body["headers"] = map[string]string{}
	} else if hdrs := a.multis["header"]; len(hdrs) > 0 {
		hmap := map[string]string{}
		for _, item := range hdrs {
			idx := strings.Index(item, ":")
			if idx <= 0 {
				die("--header 格式应为 Key:Value，收到："+item, 2)
			}
			hmap[strings.TrimSpace(item[:idx])] = strings.TrimSpace(item[idx+1:])
		}
		body["headers"] = hmap
	}
	if a.has("allow-public") {
		body["allowPublic"] = true
	} else if a.has("no-allow-public") {
		body["allowPublic"] = false
	}
	if cs := strings.TrimSpace(a.str("cache")); cs != "" {
		n, err := strconv.Atoi(cs)
		if err != nil || n < 0 {
			die("--cache 必须是非负整数秒数", 2)
		}
		body["cacheSeconds"] = n
	}
	if ts := strings.TrimSpace(a.str("timeout")); ts != "" {
		n, err := strconv.Atoi(ts)
		if err != nil || n < 1000 {
			die("--timeout 必须是 >= 1000 的整数毫秒", 2)
		}
		body["timeoutMs"] = n
	}
	st, payload := c.request("PUT", "/api/v1/pages/"+url.PathEscape(appID)+"/connections/"+url.PathEscape(name), body)
	emit(st, payload)
}

func cmdAppConnDelete(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	appID := a.requirePos(0, "app_id")
	name := a.requirePos(1, "name")
	st, payload := c.request("DELETE", "/api/v1/pages/"+url.PathEscape(appID)+"/connections/"+url.PathEscape(name), nil)
	emit(st, payload)
}

func cmdAppFetch(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "path", valueName: "PATH"},
		{name: "method", valueName: "METHOD"},
		{name: "header", valueName: "K:V", multi: true},
		{name: "body", valueName: "JSON|STR"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	appID := a.requirePos(0, "app_id")
	name := a.requirePos(1, "name")
	body := map[string]any{}
	if p := a.str("path"); p != "" {
		body["path"] = p
	}
	if m := strings.TrimSpace(a.str("method")); m != "" {
		body["method"] = strings.ToUpper(m)
	}
	if hdrs := a.multis["header"]; len(hdrs) > 0 {
		hmap := map[string]string{}
		for _, item := range hdrs {
			idx := strings.Index(item, ":")
			if idx <= 0 {
				die("--header 格式应为 Key:Value，收到："+item, 2)
			}
			hmap[strings.TrimSpace(item[:idx])] = strings.TrimSpace(item[idx+1:])
		}
		body["headers"] = hmap
	}
	if rawBody := a.str("body"); rawBody != "" {
		trimmed := strings.TrimSpace(rawBody)
		if strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[") || trimmed == "-" {
			body["body"] = readJSON(rawBody)
		} else {
			body["body"] = rawBody
		}
	}
	st, payload := c.request("POST", "/api/v1/pages/"+url.PathEscape(appID)+"/connections/"+url.PathEscape(name)+"/fetch", body)
	emit(st, payload)
}

func cmdAppSyncList(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	appID := a.requirePos(0, "app_id")
	st, payload := c.request("GET", "/api/v1/pages/"+url.PathEscape(appID)+"/sync-jobs", nil)
	emit(st, payload)
}

func cmdAppSyncSet(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "data", valueName: "JSON|FILE|-"},
		{name: "job-id", valueName: "ID"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	appID := a.requirePos(0, "app_id")
	raw := a.str("data")
	if raw == "" {
		die("必须指定 --data <JSON|FILE|->", 2)
	}
	body := readJSON(raw)
	if jobID := strings.TrimSpace(a.str("job-id")); jobID != "" {
		st, payload := c.request("PATCH", "/api/v1/pages/"+url.PathEscape(appID)+"/sync-jobs/"+url.PathEscape(jobID), body)
		emit(st, payload)
		return
	}
	st, payload := c.request("POST", "/api/v1/pages/"+url.PathEscape(appID)+"/sync-jobs", body)
	emit(st, payload)
}

func cmdAppSyncDelete(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	appID := a.requirePos(0, "app_id")
	jobID := a.requirePos(1, "job_id")
	st, payload := c.request("DELETE", "/api/v1/pages/"+url.PathEscape(appID)+"/sync-jobs/"+url.PathEscape(jobID), nil)
	emit(st, payload)
}

func cmdAppSyncRun(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	appID := a.requirePos(0, "app_id")
	jobID := a.requirePos(1, "job_id")
	st, payload := c.request("POST", "/api/v1/pages/"+url.PathEscape(appID)+"/sync-jobs/"+url.PathEscape(jobID)+"/run", nil)
	emit(st, payload)
}
