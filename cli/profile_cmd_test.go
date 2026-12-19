package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestDeviceProfileEndToEndCLIHeaderAndClaim(t *testing.T) {
	cfgDir := t.TempDir()
	t.Setenv("HEINOTE_CONFIG_DIR", cfgDir)
	t.Setenv("HEINOTE_URL", "")
	t.Setenv("HEINOTE_TOKEN", "")
	t.Setenv("HEINOTE_INSTANCE", "")
	t.Setenv("HEINOTE_AGENT", "")

	var lastAuth, lastProfileHeader string
	var createdBodies []map[string]any

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastAuth = r.Header.Get("Authorization")
		lastProfileHeader = r.Header.Get("X-HeiNote-Profile")
		w.Header().Set("Content-Type", "application/json")

		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/runners/profiles":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			createdBodies = append(createdBodies, body)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"created": true,
				"profile": map[string]any{
					"id":          "ra_1122334455667788",
					"deviceId":    body["deviceId"],
					"deviceName":  body["deviceName"],
					"key":         body["key"],
					"displayName": body["displayName"],
					"avatar":      "preset:gemini",
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/spaces":
			_ = json.NewEncoder(w).Encode([]any{map[string]any{"id": "personal"}})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer ts.Close()

	// 1. Save one shared device token for this instance.
	inst, err := saveInstanceDeviceToken("studio", ts.URL, "notes_device_abc")
	if err != nil || inst != "studio" {
		t.Fatalf("saveInstanceDeviceToken failed: inst=%q err=%v", inst, err)
	}

	// 2. Run `profile create` via deviceClientForProfiles (must NOT send X-HeiNote-Profile when creating).
	pc, err := loadProfilesConfig()
	if err != nil {
		t.Fatal(err)
	}
	baseClient := newClient(false)
	devClient := deviceClientForProfiles(baseClient, pc, true)
	devID := ensureLocalDeviceID()
	st, payload := devClient.request(http.MethodPost, "/api/v1/runners/profiles", map[string]any{
		"deviceId":    devID,
		"deviceName":  "Mac-Mini",
		"key":         "banban-feng",
		"displayName": "斑斑·丰",
		"avatar":      "preset:gemini",
	})
	if st != http.StatusCreated {
		t.Fatalf("expected 201, got %d: %v", st, payload)
	}
	if lastAuth != "Bearer notes_device_abc" || lastProfileHeader != "" {
		t.Fatalf("unexpected create headers: auth=%q profile=%q", lastAuth, lastProfileHeader)
	}

	// 3. Persist returned profile binding and verify subsequent API calls carry BOTH device Bearer token AND X-HeiNote-Profile.
	if _, err := saveAgentProfileBinding(inst, ts.URL, "banban-feng", "ra_1122334455667788", &AgentProfile{
		Name: "斑斑·丰", DisplayName: "斑斑·丰", Avatar: "preset:gemini",
	}, true); err != nil {
		t.Fatal(err)
	}

	t.Setenv("HEINOTE_AGENT", "banban-feng")
	agentClient := newClient(true)
	if agentClient.Token != "notes_device_abc" || agentClient.TokenSource != "device" {
		t.Fatalf("expected shared device token, got token=%q src=%q", agentClient.Token, agentClient.TokenSource)
	}
	if agentClient.ProfileID != "ra_1122334455667788" {
		t.Fatalf("expected ProfileID ra_1122334455667788, got %q", agentClient.ProfileID)
	}

	st2, _ := agentClient.request(http.MethodGet, "/api/v1/spaces", nil)
	if st2 != http.StatusOK {
		t.Fatalf("expected 200 on spaces, got %d", st2)
	}
	if lastAuth != "Bearer notes_device_abc" || lastProfileHeader != "ra_1122334455667788" {
		t.Fatalf("expected Bearer device token + X-HeiNote-Profile header, got auth=%q profile=%q", lastAuth, lastProfileHeader)
	}
}
