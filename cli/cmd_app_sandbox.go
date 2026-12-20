package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"sync"
	"time"
)

type appRuntimeError struct {
	Kind    string `json:"kind"`
	Message string `json:"message"`
	Line    int    `json:"line,omitempty"`
	Col     int    `json:"col,omitempty"`
	Code    string `json:"code,omitempty"`
	Stack   string `json:"stack,omitempty"`
}

type appCSPViolation struct {
	Directive  string `json:"directive"`
	BlockedURI string `json:"blockedURI"`
	Line       int    `json:"line,omitempty"`
	Col        int    `json:"col,omitempty"`
	Sample     string `json:"sample,omitempty"`
}

type appNotesCallRecord struct {
	Op      string `json:"op"`
	DB      string `json:"db,omitempty"`
	OK      bool   `json:"ok"`
	Code    string `json:"code,omitempty"`
	Message string `json:"message,omitempty"`
	Ms      int64  `json:"ms"`
}

type appDOMSnapshot struct {
	Ready           bool   `json:"ready"`
	TextLength      int    `json:"textLength"`
	TextPreview     string `json:"textPreview"`
	ElementCount    int    `json:"elementCount"`
	ScrollWidth     int    `json:"scrollWidth"`
	ClientWidth     int    `json:"clientWidth"`
	ScrollHeight    int    `json:"scrollHeight"`
	ClientHeight    int    `json:"clientHeight"`
	OverflowX       bool   `json:"overflowX"`
	ThemeAttr       string `json:"themeAttr"`
	BackgroundColor string `json:"backgroundColor"`
	Color           string `json:"color"`
}

type appRunReport struct {
	RunID           string               `json:"-"`
	Theme           string               `json:"theme"`
	Viewport        string               `json:"viewport,omitempty"`
	Screenshot      string               `json:"screenshot,omitempty"`
	Errors          []appRuntimeError    `json:"errors"`
	CSPViolations   []appCSPViolation    `json:"cspViolations"`
	ConsoleErrors   []string             `json:"consoleErrors"`
	ConsoleWarnings []string             `json:"consoleWarnings"`
	NotesCalls      []appNotesCallRecord `json:"notesCalls"`
	Snapshot        *appDOMSnapshot      `json:"snapshot,omitempty"`
}

type appSandboxServer struct {
	client     *Client
	sourcePath string
	staticHTML string
	bindings   []appBoundDB
	mock       *appMockStore
	readOnly   bool
	verboseLog bool

	mu        sync.Mutex
	runs      map[string]*appRunReport
	runMeta   map[string]*appRunMeta
	latestRun string
	server    *http.Server
	listener  net.Listener
	baseURL   string
}

type appRunMeta struct {
	inflightCalls  int
	hasSnapshot    bool
	lastActivityAt time.Time
}

func newAppSandboxServer(client *Client, sourcePath, staticHTML string, bindings []appBoundDB, mock *appMockStore, readOnly, verboseLog bool) *appSandboxServer {
	if bindings == nil {
		bindings = []appBoundDB{}
	}
	return &appSandboxServer{
		client:     client,
		sourcePath: sourcePath,
		staticHTML: staticHTML,
		bindings:   bindings,
		mock:       mock,
		readOnly:   readOnly,
		verboseLog: verboseLog,
		runs:       map[string]*appRunReport{},
		runMeta:    map[string]*appRunMeta{},
	}
}

func (s *appSandboxServer) readSource() (string, error) {
	if s.sourcePath != "" {
		b, err := os.ReadFile(s.sourcePath)
		if err != nil {
			return "", err
		}
		return string(b), nil
	}
	return s.staticHTML, nil
}

func (s *appSandboxServer) getOrCreateRun(runID, theme string) *appRunReport {
	if runID == "" {
		runID = "default"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.runs[runID]
	if !ok {
		r = &appRunReport{
			RunID:           runID,
			Theme:           theme,
			Errors:          []appRuntimeError{},
			CSPViolations:   []appCSPViolation{},
			ConsoleErrors:   []string{},
			ConsoleWarnings: []string{},
			NotesCalls:      []appNotesCallRecord{},
		}
		s.runs[runID] = r
	} else if theme != "" && r.Theme == "" {
		r.Theme = theme
	}
	s.latestRun = runID
	return r
}

func (s *appSandboxServer) snapshotRun(runID string) *appRunReport {
	s.mu.Lock()
	defer s.mu.Unlock()
	if runID == "" {
		runID = s.latestRun
	}
	r, ok := s.runs[runID]
	if !ok {
		return nil
	}
	cp := *r
	cp.Errors = make([]appRuntimeError, len(r.Errors))
	copy(cp.Errors, r.Errors)
	cp.CSPViolations = make([]appCSPViolation, len(r.CSPViolations))
	copy(cp.CSPViolations, r.CSPViolations)
	cp.ConsoleErrors = make([]string, len(r.ConsoleErrors))
	copy(cp.ConsoleErrors, r.ConsoleErrors)
	cp.ConsoleWarnings = make([]string, len(r.ConsoleWarnings))
	copy(cp.ConsoleWarnings, r.ConsoleWarnings)
	cp.NotesCalls = make([]appNotesCallRecord, len(r.NotesCalls))
	copy(cp.NotesCalls, r.NotesCalls)
	if r.Snapshot != nil {
		snap := *r.Snapshot
		cp.Snapshot = &snap
	}
	return &cp
}

func (s *appSandboxServer) start(port int) error {
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return err
	}
	s.listener = ln
	s.baseURL = "http://" + ln.Addr().String()
	mux := http.NewServeMux()
	mux.HandleFunc("/", s.handleHostPage)
	mux.HandleFunc("/__api/init", s.handleInit)
	mux.HandleFunc("/__api/call", s.handleBridgeCall)
	mux.HandleFunc("/__debug/event", s.handleDebugEvent)
	mux.HandleFunc("/__debug/report", s.handleDebugReport)
	mux.HandleFunc("/__debug/settle", s.handleDebugSettle)
	s.server = &http.Server{Handler: mux}
	go func() {
		_ = s.server.Serve(ln)
	}()
	return nil
}

func (s *appSandboxServer) close() {
	if s.server != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = s.server.Shutdown(ctx)
	}
}

func (s *appSandboxServer) handleInit(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"databases": s.bindings,
		"preview":   s.readOnly,
		"public":    false,
	})
}

func (s *appSandboxServer) handleBridgeCall(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var reqBody struct {
		RunID     string         `json:"runId"`
		Op        string         `json:"op"`
		Args      map[string]any `json:"args"`
		RequestID string         `json:"requestId"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4*1024*1024)).Decode(&reqBody); err != nil {
		writeBridgeReply(w, false, nil, "bad_request", "无效的 JSON 请求。")
		return
	}
	if reqBody.Args == nil {
		reqBody.Args = map[string]any{}
	}
	ridKey := reqBody.RunID
	if ridKey == "" {
		ridKey = "default"
	}
	s.mu.Lock()
	meta := s.ensureMetaLocked(ridKey)
	meta.inflightCalls++
	meta.lastActivityAt = time.Now()
	s.mu.Unlock()

	start := time.Now()
	data, code, msg, dbID := s.dispatchBridge(reqBody.Op, reqBody.Args, reqBody.RequestID)
	elapsed := time.Since(start).Milliseconds()

	rec := appNotesCallRecord{
		Op:      reqBody.Op,
		DB:      dbID,
		OK:      code == "",
		Code:    code,
		Message: msg,
		Ms:      elapsed,
	}
	s.mu.Lock()
	if m := s.ensureMetaLocked(ridKey); m.inflightCalls > 0 {
		m.inflightCalls--
		m.lastActivityAt = time.Now()
	}
	run := s.runs[ridKey]
	if run == nil {
		run = &appRunReport{
			RunID:           ridKey,
			Errors:          []appRuntimeError{},
			CSPViolations:   []appCSPViolation{},
			ConsoleErrors:   []string{},
			ConsoleWarnings: []string{},
			NotesCalls:      []appNotesCallRecord{},
		}
		s.runs[ridKey] = run
		s.latestRun = ridKey
	}
	run.NotesCalls = append(run.NotesCalls, rec)
	s.mu.Unlock()

	if s.verboseLog {
		statusStr := "OK"
		if !rec.OK {
			statusStr = fmt.Sprintf("ERR(%s): %s", rec.Code, rec.Message)
		}
		fmt.Fprintf(os.Stderr, "[notes] %s db=%s %dms -> %s\n", rec.Op, rec.DB, rec.Ms, statusStr)
	}
	writeBridgeReply(w, code == "", data, code, msg)
}

func writeBridgeReply(w http.ResponseWriter, ok bool, data any, code, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if ok {
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "data": data})
	} else {
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "code": code, "message": message})
	}
}

func (s *appSandboxServer) dispatchBridge(op string, args map[string]any, reqID string) (any, string, string, string) {
	wantsWrite := op == "rows.create" || op == "rows.update"
	if wantsWrite && s.readOnly {
		return nil, "preview", "预览只读，不能写入数据源。", ""
	}
	wantsRead := op == "schema" || op == "rows.list" || op == "rows.query" || wantsWrite
	dbID, _ := args["db"].(string)
	if dbID == "" && len(s.bindings) == 1 {
		dbID = s.bindings[0].ID
	}
	if dbID == "" {
		return nil, "bad_request", "调用未指明数据源，且应用未绑定或绑定了多个数据源。", ""
	}
	var binding *appBoundDB
	for i := range s.bindings {
		if s.bindings[i].ID == dbID {
			binding = &s.bindings[i]
			break
		}
	}
	if binding == nil {
		return nil, "forbidden", "数据源未绑定到该应用。", dbID
	}
	if wantsRead && !binding.Read && !binding.Write {
		return nil, "forbidden", "该数据源未授予读取权限。", dbID
	}
	if wantsWrite && !binding.Write {
		return nil, "forbidden", "该数据源未授予写入权限。", dbID
	}
	if s.mock != nil {
		data, code, msg := s.mock.call(dbID, op, args)
		return data, code, msg, dbID
	}
	if s.client == nil || s.client.Token == "" {
		return nil, "unauthorized", "未配置 HEINOTE_TOKEN，无法访问远端数据源。", dbID
	}

	requestID := reqID
	if requestID == "" {
		if v, ok := args["requestId"].(string); ok && v != "" {
			requestID = v
		} else {
			requestID = randomHex(12)
		}
	}
	rid := url.PathEscape(dbID)
	switch op {
	case "schema":
		return s.dispatchRemoteSchema(dbID, rid)
	case "rows.list", "rows.query":
		return s.dispatchRemoteQuery(dbID, rid, args)
	case "rows.create":
		return s.dispatchRemoteCreate(dbID, rid, requestID, args)
	case "rows.update":
		return s.dispatchRemoteUpdate(dbID, rid, requestID, args)
	default:
		return nil, "bad_request", fmt.Sprintf("未知操作 %s。", op), dbID
	}
}

func (s *appSandboxServer) dispatchRemoteSchema(dbID, rid string) (any, string, string, string) {
	st, payload := s.client.request("GET", "/api/v1/databases/"+rid, nil)
	if st >= 400 {
		return nil, fmt.Sprintf("%d", st), extractAPIError(payload), dbID
	}
	dto, _ := payload.(map[string]any)
	pageObj, _ := dto["page"].(map[string]any)
	dbCfg, _ := pageObj["database"].(map[string]any)
	props := dbCfg["properties"]
	if props == nil {
		props = []any{}
	}
	views := dbCfg["views"]
	if views == nil {
		views = []any{}
	}
	return map[string]any{
		"id":         dto["id"],
		"title":      dto["title"],
		"revision":   dto["revision"],
		"properties": props,
		"views":      views,
	}, "", "", dbID
}

func (s *appSandboxServer) dispatchRemoteQuery(dbID, rid string, args map[string]any) (any, string, string, string) {
	body := map[string]any{"query": "", "offset": 0, "limit": 100}
	if v, ok := args["viewId"].(string); ok && v != "" {
		body["viewId"] = v
	}
	if v, ok := args["filter"]; ok && v != nil {
		body["filter"] = v
	}
	if v, ok := args["filters"]; ok && v != nil {
		body["filters"] = v
	}
	if v, ok := args["sorts"].([]any); ok {
		body["sorts"] = v
	}
	if v, ok := args["query"].(string); ok {
		body["query"] = v
	}
	if v, ok := args["offset"].(float64); ok {
		body["offset"] = int(v)
	}
	if v, ok := args["limit"].(float64); ok {
		body["limit"] = int(v)
	}
	st, payload := s.client.request("POST", "/api/v1/databases/"+rid+"/query", body)
	if st >= 400 {
		return nil, fmt.Sprintf("%d", st), extractAPIError(payload), dbID
	}
	return payload, "", "", dbID
}

func (s *appSandboxServer) dispatchRemoteCreate(dbID, rid, requestID string, args map[string]any) (any, string, string, string) {
	stDB, dbPayload := s.client.request("GET", "/api/v1/pages/"+rid, nil)
	if stDB >= 400 {
		return nil, fmt.Sprintf("%d", stDB), extractAPIError(dbPayload), dbID
	}
	dbDTO, _ := dbPayload.(map[string]any)
	body := map[string]any{
		"requestId":    requestID,
		"baseRevision": dbDTO["revision"],
	}
	if v, ok := args["title"].(string); ok {
		body["title"] = v
	}
	if v, ok := args["text"].(string); ok {
		body["text"] = v
	}
	if v, ok := args["properties"]; ok && v != nil {
		body["properties"] = v
	}
	if v, ok := args["propertyFiles"]; ok && v != nil {
		body["propertyFiles"] = v
	}
	st, payload := s.client.request("POST", "/api/v1/databases/"+rid+"/rows", body)
	if st >= 400 {
		return nil, fmt.Sprintf("%d", st), extractAPIError(payload), dbID
	}
	return payload, "", "", dbID
}

func (s *appSandboxServer) dispatchRemoteUpdate(dbID, rid, requestID string, args map[string]any) (any, string, string, string) {
	rowID, _ := args["rowId"].(string)
	if rowID == "" {
		return nil, "bad_request", "rows.update 需要 rowId。", dbID
	}
	baseRevision, _ := args["baseRevision"].(string)
	if baseRevision == "" {
		return nil, "bad_request", "rows.update 需要条目的 baseRevision（来自 rows.list 或 rows.query）。", dbID
	}
	stDB, dbPayload := s.client.request("GET", "/api/v1/pages/"+rid, nil)
	if stDB >= 400 {
		return nil, fmt.Sprintf("%d", stDB), extractAPIError(dbPayload), dbID
	}
	dbDTO, _ := dbPayload.(map[string]any)
	body := map[string]any{
		"requestId":        requestID,
		"baseRevision":     baseRevision,
		"databaseRevision": dbDTO["revision"],
	}
	if v, ok := args["title"].(string); ok {
		body["title"] = v
	}
	if v, ok := args["properties"]; ok && v != nil {
		body["properties"] = v
	}
	if v, ok := args["propertyFiles"]; ok && v != nil {
		body["propertyFiles"] = v
	}
	st, payload := s.client.request("PATCH", "/api/v1/databases/"+rid+"/rows/"+url.PathEscape(rowID), body)
	if st >= 400 {
		return nil, fmt.Sprintf("%d", st), extractAPIError(payload), dbID
	}
	return payload, "", "", dbID
}

func extractAPIError(payload any) string {
	if m, ok := payload.(map[string]any); ok {
		if msg, ok := m["error"].(string); ok && msg != "" {
			return msg
		}
		if msg, ok := m["message"].(string); ok && msg != "" {
			return msg
		}
	}
	return "远端接口调用失败。"
}

func (s *appSandboxServer) handleDebugEvent(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var ev struct {
		RunID   string         `json:"runId"`
		Theme   string         `json:"theme"`
		Kind    string         `json:"kind"`
		Payload map[string]any `json:"payload"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 2*1024*1024)).Decode(&ev); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	run := s.getOrCreateRun(ev.RunID, ev.Theme)
	s.mu.Lock()
	meta := s.ensureMetaLocked(run.RunID)
	meta.lastActivityAt = time.Now()
	switch ev.Kind {
	case "error", "unhandledrejection":
		errItem := appRuntimeError{
			Kind:    ev.Kind,
			Message: strFromMap(ev.Payload, "message"),
			Line:    intFromMap(ev.Payload, "line"),
			Col:     intFromMap(ev.Payload, "col"),
			Code:    strFromMap(ev.Payload, "code"),
			Stack:   strFromMap(ev.Payload, "stack"),
		}
		run.Errors = append(run.Errors, errItem)
		if s.verboseLog {
			fmt.Fprintf(os.Stderr, "[%s] %s (line %d:%d)\n", ev.Kind, errItem.Message, errItem.Line, errItem.Col)
		}
	case "csp":
		cspItem := appCSPViolation{
			Directive:  strFromMap(ev.Payload, "directive"),
			BlockedURI: strFromMap(ev.Payload, "blockedURI"),
			Line:       intFromMap(ev.Payload, "line"),
			Col:        intFromMap(ev.Payload, "col"),
			Sample:     strFromMap(ev.Payload, "sample"),
		}
		run.CSPViolations = append(run.CSPViolations, cspItem)
		if s.verboseLog {
			fmt.Fprintf(os.Stderr, "[csp] directive=%s blocked=%s (line %d)\n", cspItem.Directive, cspItem.BlockedURI, cspItem.Line)
		}
	case "console_error":
		msg := strFromMap(ev.Payload, "message")
		run.ConsoleErrors = append(run.ConsoleErrors, msg)
		if s.verboseLog {
			fmt.Fprintf(os.Stderr, "[console.error] %s\n", msg)
		}
	case "console_warn":
		msg := strFromMap(ev.Payload, "message")
		run.ConsoleWarnings = append(run.ConsoleWarnings, msg)
		if s.verboseLog {
			fmt.Fprintf(os.Stderr, "[console.warn] %s\n", msg)
		}
	case "snapshot":
		meta.hasSnapshot = true
		run.Snapshot = &appDOMSnapshot{
			Ready:           boolFromMap(ev.Payload, "ready"),
			TextLength:      intFromMap(ev.Payload, "textLength"),
			TextPreview:     strFromMap(ev.Payload, "textPreview"),
			ElementCount:    intFromMap(ev.Payload, "elementCount"),
			ScrollWidth:     intFromMap(ev.Payload, "scrollWidth"),
			ClientWidth:     intFromMap(ev.Payload, "clientWidth"),
			ScrollHeight:    intFromMap(ev.Payload, "scrollHeight"),
			ClientHeight:    intFromMap(ev.Payload, "clientHeight"),
			OverflowX:       boolFromMap(ev.Payload, "overflowX"),
			ThemeAttr:       strFromMap(ev.Payload, "themeAttr"),
			BackgroundColor: strFromMap(ev.Payload, "backgroundColor"),
			Color:           strFromMap(ev.Payload, "color"),
		}
	}
	s.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}

func (s *appSandboxServer) ensureMetaLocked(runID string) *appRunMeta {
	m, ok := s.runMeta[runID]
	if !ok {
		m = &appRunMeta{lastActivityAt: time.Now()}
		s.runMeta[runID] = m
	}
	return m
}

// 1x1 transparent PNG returned when the sandbox run has settled so headless Chrome
// waits for async window.notes calls and DOM snapshots before taking the screenshot.
var transparentPixelPNG = []byte{
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
	0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
	0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
	0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
	0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
}

func (s *appSandboxServer) handleDebugSettle(w http.ResponseWriter, r *http.Request) {
	runID := r.URL.Query().Get("run")
	if runID == "" {
		runID = "default"
	}
	waitMs := 2500
	if raw := r.URL.Query().Get("wait"); raw != "" {
		if v, err := strconv.Atoi(raw); err == nil && v >= 300 && v <= 30000 {
			waitMs = v
		}
	}
	deadline := time.Now().Add(time.Duration(waitMs) * time.Millisecond)
	start := time.Now()
	ticker := time.NewTicker(40 * time.Millisecond)
	defer ticker.Stop()
	for {
		s.mu.Lock()
		meta := s.ensureMetaLocked(runID)
		settled := meta.inflightCalls == 0 &&
			meta.hasSnapshot &&
			time.Since(meta.lastActivityAt) >= 220*time.Millisecond &&
			time.Since(start) >= 350*time.Millisecond
		s.mu.Unlock()
		if settled || time.Now().After(deadline) {
			break
		}
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
		}
	}
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(transparentPixelPNG)
}

func (s *appSandboxServer) handleDebugReport(w http.ResponseWriter, r *http.Request) {
	runID := r.URL.Query().Get("run")
	rep := s.snapshotRun(runID)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if rep == nil {
		_ = json.NewEncoder(w).Encode(map[string]any{"status": "no_run_yet"})
		return
	}
	_ = json.NewEncoder(w).Encode(rep)
}

func strFromMap(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	v, _ := m[key].(string)
	return v
}

func intFromMap(m map[string]any, key string) int {
	if m == nil {
		return 0
	}
	switch v := m[key].(type) {
	case float64:
		return int(v)
	case int:
		return v
	}
	return 0
}

func boolFromMap(m map[string]any, key string) bool {
	if m == nil {
		return false
	}
	v, _ := m[key].(bool)
	return v
}
