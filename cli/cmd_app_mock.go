package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"
)

type appBoundDB struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Read  bool   `json:"read"`
	Write bool   `json:"write"`
}

type mockDBSpec struct {
	ID         string           `json:"id"`
	Title      string           `json:"title"`
	Read       *bool            `json:"read,omitempty"`
	Write      *bool            `json:"write,omitempty"`
	Revision   string           `json:"revision,omitempty"`
	Properties []any            `json:"properties,omitempty"`
	Views      []any            `json:"views,omitempty"`
	Rows       []map[string]any `json:"rows,omitempty"`
}

type appMockStore struct {
	mu  sync.Mutex
	dbs map[string]*mockDBSpec
}

func newAppMockStore(raw any) (*appMockStore, []appBoundDB, error) {
	b, err := json.Marshal(raw)
	if err != nil {
		return nil, nil, err
	}
	var specs []mockDBSpec
	switch raw.(type) {
	case []any:
		if err := json.Unmarshal(b, &specs); err != nil {
			return nil, nil, fmt.Errorf("解析 --mock 数组失败: %v", err)
		}
	case map[string]any:
		var single mockDBSpec
		if err := json.Unmarshal(b, &single); err != nil {
			return nil, nil, fmt.Errorf("解析 --mock 对象失败: %v", err)
		}
		specs = []mockDBSpec{single}
	default:
		return nil, nil, fmt.Errorf("--mock 需要 JSON 对象或数组。")
	}

	store := &appMockStore{dbs: map[string]*mockDBSpec{}}
	bindings := make([]appBoundDB, 0, len(specs))
	for i := range specs {
		cp, binding := normalizeMockDBSpec(specs[i], i)
		store.dbs[cp.ID] = &cp
		bindings = append(bindings, binding)
	}
	return store, bindings, nil
}

func normalizeMockDBSpec(s mockDBSpec, index int) (mockDBSpec, appBoundDB) {
	if s.ID == "" {
		s.ID = fmt.Sprintf("mock-db-%d", index+1)
	}
	if s.Title == "" {
		s.Title = s.ID
	}
	if s.Revision == "" {
		s.Revision = "mock-rev-1"
	}
	if s.Properties == nil {
		s.Properties = []any{}
	}
	if s.Views == nil {
		s.Views = []any{}
	}
	for ri := range s.Rows {
		if _, ok := s.Rows[ri]["id"]; !ok {
			s.Rows[ri]["id"] = fmt.Sprintf("mock-row-%d", ri+1)
		}
		if _, ok := s.Rows[ri]["revision"]; !ok {
			s.Rows[ri]["revision"] = "mock-row-rev-1"
		}
		if _, ok := s.Rows[ri]["values"]; !ok {
			if props, ok := s.Rows[ri]["properties"]; ok {
				s.Rows[ri]["values"] = props
			} else {
				s.Rows[ri]["values"] = map[string]any{}
			}
		}
	}
	readFlag := true
	if s.Read != nil {
		readFlag = *s.Read
	}
	writeFlag := true
	if s.Write != nil {
		writeFlag = *s.Write
	}
	if writeFlag {
		readFlag = true
	}
	return s, appBoundDB{ID: s.ID, Title: s.Title, Read: readFlag, Write: writeFlag}
}

func (m *appMockStore) call(dbID, op string, args map[string]any) (any, string, string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	db, ok := m.dbs[dbID]
	if !ok {
		return nil, "not_found", "数据源不存在。"
	}
	switch op {
	case "schema":
		return mockSchemaResponse(db), "", ""
	case "rows.list", "rows.query":
		return mockQueryRows(db, args), "", ""
	case "rows.create":
		return mockCreateRow(db, args), "", ""
	case "rows.update":
		return mockUpdateRow(db, args)
	default:
		return nil, "bad_request", fmt.Sprintf("未知操作 %s。", op)
	}
}

func mockSchemaResponse(db *mockDBSpec) map[string]any {
	return map[string]any{
		"id":         db.ID,
		"title":      db.Title,
		"revision":   db.Revision,
		"properties": db.Properties,
		"views":      db.Views,
	}
}

func mockQueryRows(db *mockDBSpec, args map[string]any) map[string]any {
	queryStr, _ := args["query"].(string)
	qLower := strings.ToLower(strings.TrimSpace(queryStr))
	filtered := make([]map[string]any, 0, len(db.Rows))
	for _, r := range db.Rows {
		if qLower != "" {
			title, _ := r["title"].(string)
			if !strings.Contains(strings.ToLower(title), qLower) {
				continue
			}
		}
		filtered = append(filtered, r)
	}
	offset := 0
	if v, ok := args["offset"].(float64); ok && int(v) > 0 {
		offset = int(v)
	}
	limit := 100
	if v, ok := args["limit"].(float64); ok && int(v) > 0 {
		limit = int(v)
	}
	if offset > len(filtered) {
		offset = len(filtered)
	}
	end := offset + limit
	if end > len(filtered) {
		end = len(filtered)
	}
	selected := filtered[offset:end]
	hasMore := end < len(filtered)
	var nextOffset any
	if hasMore {
		nextOffset = end
	}
	return map[string]any{
		"databaseId": db.ID,
		"revision":   db.Revision,
		"rows":       selected,
		"total":      len(filtered),
		"hasMore":    hasMore,
		"nextOffset": nextOffset,
	}
}

func mockCreateRow(db *mockDBSpec, args map[string]any) map[string]any {
	title, _ := args["title"].(string)
	props, _ := args["properties"].(map[string]any)
	if props == nil {
		props = map[string]any{}
	}
	rowID := fmt.Sprintf("mock-row-%d", len(db.Rows)+1)
	row := map[string]any{
		"id":       rowID,
		"title":    title,
		"revision": "mock-row-rev-1",
		"values":   props,
	}
	db.Rows = append(db.Rows, row)
	return row
}

func mockUpdateRow(db *mockDBSpec, args map[string]any) (any, string, string) {
	rowID, _ := args["rowId"].(string)
	baseRev, _ := args["baseRevision"].(string)
	if rowID == "" {
		return nil, "bad_request", "rows.update 需要 rowId。"
	}
	if baseRev == "" {
		return nil, "bad_request", "rows.update 需要条目的 baseRevision（来自 rows.list 或 rows.query）。"
	}
	for _, row := range db.Rows {
		if id, _ := row["id"].(string); id == rowID {
			if t, ok := args["title"].(string); ok {
				row["title"] = t
			}
			if props, ok := args["properties"].(map[string]any); ok {
				vals, _ := row["values"].(map[string]any)
				if vals == nil {
					vals = map[string]any{}
				}
				for k, v := range props {
					if v == nil {
						delete(vals, k)
					} else {
						vals[k] = v
					}
				}
				row["values"] = vals
			}
			row["revision"] = fmt.Sprintf("mock-row-rev-%d", time.Now().UnixNano())
			return row, "", ""
		}
	}
	return nil, "not_found", "条目不存在。"
}
