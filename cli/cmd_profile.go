package main

import (
	"fmt"
	"net/http"
	"os"
	"sort"
	"strings"
)

func localDeviceName() string {
	if h, err := os.Hostname(); err == nil && strings.TrimSpace(h) != "" {
		return strings.TrimSpace(h)
	}
	return "My-PC"
}

// deviceClientForProfiles returns a client carrying the current instance's
// device/shared token without an X-HeiNote-Profile header, used for listing or
// creating persistent Agent Profiles under this machine.
func deviceClientForProfiles(c *Client, pc *ProfilesConfig, requireToken bool) *Client {
	copied := *c
	copied.ProfileID = ""
	copied.ProfileSource = ""
	if copied.Token == "" {
		inst := copied.InstanceName
		if inst == "" {
			if matched, ok := findInstanceByURL(pc, copied.URL); ok {
				inst = matched
				copied.InstanceName = matched
			}
		}
		if tok, src := sharedInstanceToken(pc, inst); tok != "" {
			copied.Token = tok
			copied.TokenSource = src
		}
	}
	if requireToken && copied.Token == "" {
		die("本机尚未对该实例完成设备授权。请先运行 `heinote auth-request --device` 或 `heinote agent serve` 授权这台电脑一次。", 2)
	}
	return &copied
}

func cmdProfile(c *Client, rawArgs []string) {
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
	deviceID := ensureLocalDeviceID()

	switch action {
	case "list", "ls":
		a, err := parseFlags(rest, []flagSpec{
			{name: "local", isBool: true},
		})
		if err != nil {
			die(err.Error(), 2)
		}
		inst := c.InstanceName
		if inst == "" {
			if matched, ok := findInstanceByURL(pc, c.URL); ok {
				inst = matched
			}
		}

		// Local configured profiles
		localKeys := make([]string, 0, len(pc.Agents))
		for k := range pc.Agents {
			localKeys = append(localKeys, k)
		}
		sort.Strings(localKeys)
		localByProfileID := map[string]string{}
		localItems := make([]map[string]any, 0, len(localKeys))
		for _, k := range localKeys {
			p := pc.Agents[k]
			pid := ""
			if inst != "" && p.ProfileIDs != nil {
				pid = strings.TrimSpace(p.ProfileIDs[inst])
			}
			if pid != "" {
				localByProfileID[pid] = k
			}
			hasDedicatedToken := inst != "" && pc.Credentials[inst] != nil && strings.TrimSpace(pc.Credentials[inst][k].Token) != ""
			localItems = append(localItems, map[string]any{
				"key":               k,
				"name":              p.Name,
				"displayName":       p.DisplayName,
				"avatar":            p.Avatar,
				"profileId":         pid,
				"hasDedicatedToken": hasDedicatedToken,
				"isDefault":         k == pc.DefaultAgent,
			})
		}

		out := map[string]any{
			"deviceId":        deviceID,
			"deviceName":      localDeviceName(),
			"instance":        inst,
			"url":             c.URL,
			"defaultAgent":    pc.DefaultAgent,
			"hasDeviceToken":  inst != "" && strings.TrimSpace(pc.Instances[inst].Token) != "",
			"localProfiles":   localItems,
			"configFile":      profilesConfigPath(),
		}

		devClient := deviceClientForProfiles(c, pc, false)
		if !a.flag("local") && devClient.Token != "" {
			st, payload := devClient.request(http.MethodGet, "/api/v1/runners", nil)
			if st == 200 {
				if m, ok := payload.(map[string]any); ok {
					if rawAgents, ok := m["agents"].([]any); ok {
						deviceProfiles := make([]map[string]any, 0)
						for _, raw := range rawAgents {
							ag, ok := raw.(map[string]any)
							if !ok {
								continue
							}
							if fmt.Sprint(ag["deviceId"]) != deviceID {
								continue
							}
							idStr := fmt.Sprint(ag["id"])
							boundKey := localByProfileID[idStr]
							deviceProfiles = append(deviceProfiles, map[string]any{
								"id":          idStr,
								"key":         ag["key"],
								"displayName": ag["displayName"],
								"avatar":      ag["avatar"],
								"adapter":     ag["adapter"],
								"protocol":    ag["protocol"],
								"online":      ag["online"],
								"localKey":    boundKey,
								"localBound":  boundKey != "",
								"lastSeenAt":  ag["lastSeenAt"],
							})
						}
						out["deviceProfiles"] = deviceProfiles
					}
				}
			} else {
				out["serverError"] = payload
			}
		}
		emit(200, out)

	case "create", "init", "claim":
		a, err := parseFlags(rest, []flagSpec{
			{name: "name"},
			{name: "display-name"},
			{name: "avatar"},
			{name: "adapter"},
			{name: "device-name"},
			{name: "update", isBool: true},
			{name: "default", isBool: true},
		})
		if err != nil {
			die(err.Error(), 2)
		}
		key := validateProfileKey("Agent Profile", a.requirePos(0, "key"))
		devClient := deviceClientForProfiles(c, pc, true)

		displayName := strings.TrimSpace(a.str("display-name"))
		if displayName == "" {
			displayName = strings.TrimSpace(a.str("name"))
		}
		avatar := strings.TrimSpace(a.str("avatar"))
		adapter := strings.TrimSpace(a.str("adapter"))
		devName := strings.TrimSpace(a.str("device-name"))
		if devName == "" {
			devName = localDeviceName()
		}

		reqBody := map[string]any{
			"deviceId":   deviceID,
			"deviceName": devName,
			"key":        key,
		}
		if displayName != "" {
			reqBody["displayName"] = displayName
		}
		if avatar != "" {
			reqBody["avatar"] = avatar
		}
		if adapter != "" {
			reqBody["adapter"] = adapter
		}
		if a.flag("update") {
			reqBody["update"] = true
		}

		st, payload := devClient.request(http.MethodPost, "/api/v1/runners/profiles", reqBody)
		if st != 200 && st != 201 {
			emit(st, payload)
			return
		}
		m, ok := payload.(map[string]any)
		if !ok {
			emit(st, payload)
			return
		}
		profMap, _ := m["profile"].(map[string]any)
		profileID := strings.TrimSpace(fmt.Sprint(profMap["id"]))
		if profileID == "" || profileID == "<nil>" {
			die("服务端未返回有效的 Profile ID。", 1)
		}
		resolvedDisplay := strings.TrimSpace(fmt.Sprint(profMap["displayName"]))
		if resolvedDisplay == "" || resolvedDisplay == "<nil>" {
			resolvedDisplay = key
		}
		resolvedAvatar := strings.TrimSpace(fmt.Sprint(profMap["avatar"]))
		if resolvedAvatar == "<nil>" {
			resolvedAvatar = ""
		}

		savedInst, saveErr := saveAgentProfileBinding(devClient.InstanceName, devClient.URL, key, profileID, &AgentProfile{
			Name:        resolvedDisplay,
			DisplayName: resolvedDisplay,
			Avatar:      resolvedAvatar,
		}, a.flag("default"))
		if saveErr != nil {
			die(saveErr.Error(), 2)
		}

		created, _ := m["created"].(bool)
		emit(st, map[string]any{
			"created":     created,
			"profileId":   profileID,
			"key":         key,
			"displayName": resolvedDisplay,
			"avatar":      resolvedAvatar,
			"deviceId":    deviceID,
			"instance":    savedInst,
			"savedTo":     profilesConfigPath(),
			"usageHint":   fmt.Sprintf("设置 HEINOTE_AGENT=%s 或传 --agent %s，后续将自动共用本机设备令牌并以该持久 Profile 署名。", key, key),
		})

	case "use":
		a, err := parseFlags(rest, nil)
		if err != nil {
			die(err.Error(), 2)
		}
		key := validateProfileKey("Agent Profile", a.requirePos(0, "key"))
		inst := c.InstanceName
		if inst == "" {
			if matched, ok := findInstanceByURL(pc, c.URL); ok {
				inst = matched
			}
		}
		p, exists := pc.Agents[key]
		hasBinding := exists && inst != "" && (strings.TrimSpace(p.ProfileIDs[inst]) != "" || (pc.Credentials[inst] != nil && strings.TrimSpace(pc.Credentials[inst][key].Token) != ""))
		if !hasBinding {
			// Try idempotently claiming an existing device profile (e.g. scanned by `agent serve`).
			devClient := deviceClientForProfiles(c, pc, false)
			if devClient.Token != "" {
				st, payload := devClient.request(http.MethodGet, "/api/v1/runners", nil)
				if st == 200 {
					if m, ok := payload.(map[string]any); ok {
						if rawAgents, ok := m["agents"].([]any); ok {
							for _, raw := range rawAgents {
								ag, ok := raw.(map[string]any)
								if !ok {
									continue
								}
								if fmt.Sprint(ag["deviceId"]) == deviceID && fmt.Sprint(ag["key"]) == key {
									pid := strings.TrimSpace(fmt.Sprint(ag["id"]))
									dn := strings.TrimSpace(fmt.Sprint(ag["displayName"]))
									av := strings.TrimSpace(fmt.Sprint(ag["avatar"]))
									savedInst, saveErr := saveAgentProfileBinding(devClient.InstanceName, devClient.URL, key, pid, &AgentProfile{
										Name:        dn,
										DisplayName: dn,
										Avatar:      av,
									}, true)
									if saveErr != nil {
										die(saveErr.Error(), 2)
									}
									emit(200, map[string]any{
										"defaultAgent": key,
										"profileId":    pid,
										"displayName":  dn,
										"avatar":       av,
										"instance":     savedInst,
										"claimed":      true,
									})
									return
								}
							}
						}
					}
				}
			}
			if !exists {
				die(fmt.Sprintf("Profile %q 不存在。先运行 `heinote profile list` 查看本机已有 Profile，或用 `heinote profile create %s --name \"显示名\"` 创建。", key, key), 2)
			}
		}
		pc.DefaultAgent = key
		if err := saveProfilesConfig(pc); err != nil {
			die(err.Error(), 2)
		}
		pid := ""
		if inst != "" && pc.Agents[key].ProfileIDs != nil {
			pid = pc.Agents[key].ProfileIDs[inst]
		}
		emit(200, map[string]any{
			"defaultAgent": key,
			"profileId":    pid,
			"profile":      pc.Agents[key],
		})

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
		die(fmt.Sprintf("未知 profile 子操作: %s（支持 list / create / use / remove）", action), 2)
	}
}
