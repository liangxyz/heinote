package main

func registerIdentityCommands() {
	register("instance", commandSpec{
		group: "认证、诊断与更新",
		usage: "heinote instance [list | add <name> --url <URL> [--default] | use <name> | remove <name>]",
		help:  "管理多实例配置（~/.config/heinote/config.json）",
		flags: []flagSpec{
			{name: "url", valueName: "URL", help: "实例地址（add 子操作必填）"},
			{name: "default", isBool: true, help: "设为默认实例"},
		},
		requireToken: false,
		run:          cmdInstance,
	})
	register("profile", commandSpec{
		group: "认证、诊断与更新",
		usage: "heinote profile [list [--local] | create <key> [--name N] [--display-name D] [--avatar A] [--update] [--default] | use <key> | remove <key>]",
		help:  "管理本机共享设备令牌下的持久 Agent Profile（免重复审批，固定身份不漂移）",
		flags: []flagSpec{
			{name: "name", valueName: "NAME", help: "新建 Profile 时的显示名（已有同 key Profile 默认幂等复用不覆写）"},
			{name: "display-name", valueName: "TEXT", help: "与 --name 等价的显示名"},
			{name: "avatar", valueName: "REF", help: "预设头像（preset:claude/gpt/gemini/cursor/deepseek 或 initial）"},
			{name: "adapter", valueName: "NAME", help: "可选：适配器标识（默认 profile）"},
			{name: "device-name", valueName: "NAME", help: "可选：设备显示名（默认取本机主机名）"},
			{name: "update", isBool: true, help: "当同 key Profile 已存在时显式更新其显示名与头像"},
			{name: "default", isBool: true, help: "创建后设为本机默认 Agent Profile"},
			{name: "local", isBool: true, help: "list 时仅列出本地配置，不请求服务端"},
		},
		requireToken: false,
		run:          cmdProfile,
	})
	register("agent", commandSpec{
		group: "认证、诊断与更新",
		usage: "heinote agent [list | set <key> [--name N] [--display-name D] [--avatar A] [--avatar-file F] [--access read|write] [--default] | use <key> | remove <key>]",
		help:  "管理本地 Agent 身份档案（跨实例申请令牌时自动捎带）",
		flags: []flagSpec{
			{name: "name", valueName: "NAME", help: "Agent 标识名"},
			{name: "display-name", valueName: "TEXT", help: "Agent 显示名"},
			{name: "avatar", valueName: "REF", help: "预设头像（preset:claude/gpt/gemini/cursor/deepseek 或 initial）"},
			{name: "avatar-file", valueName: "FILE", help: "本地小头像图片（PNG/JPEG/WebP，≤ 64 KiB）"},
			{name: "access", valueName: "ACCESS", choices: []string{"read", "write"}, help: "默认权限级别（read 或 write）"},
			{name: "default", isBool: true, help: "设为默认 Agent"},
		},
		requireToken: false,
		run:          cmdAgent,
	})
	register("config", commandSpec{
		group: "认证、诊断与更新",
		usage: "heinote config [--url URL] [--token TOKEN] [--instance NAME] [--agent KEY] [--show]",
		help:  "读写配置（支持多实例/多 Agent 二维 config.json 与兼容旧 env）",
		flags: []flagSpec{
			{name: "url", valueName: "URL", help: "小黑笔记服务地址"},
			{name: "token", valueName: "TOKEN", help: "notes_ 开头的 Agent 令牌"},
			{name: "instance", valueName: "NAME", help: "写入 config.json 的目标实例名"},
			{name: "agent", valueName: "KEY", help: "写入 config.json 的目标 Agent 键名"},
			{name: "show", isBool: true, help: "查看当前生效配置"},
		},
		requireToken: false,
		run:          cmdConfig,
	})
	register("auth-request", commandSpec{
		group: "认证、诊断与更新",
		usage: "heinote auth-request [--device] [--name NAME] [--display-name D] [--avatar A] [--avatar-file F] [--scopes S1,S2] [--instance I] [--agent KEY] [--access read|write] [--webhook-url URL] [--webhook-events LIST] [--no-open] [--timeout SEC]",
		help:  "申请一条设备共享令牌（--device）或单 Agent 令牌（自动保存到 config.json，不覆盖旧凭证）",
		flags: []flagSpec{
			{name: "device", isBool: true, help: "申请全机共享设备令牌（一次批准后，本机各 Agent 可用 `heinote profile create` 免审批建持久 Profile）"},
			{name: "name", valueName: "NAME", help: "显示在授权页上的 Agent/设备自称（--device 或已保存 --agent 档案时可省）"},
			{name: "display-name", valueName: "TEXT", help: "可选：Agent 显示名（缺省取本地档案或 --name）"},
			{name: "avatar", valueName: "REF", help: "可选：预设头像（preset:<id> 或 initial）"},
			{name: "avatar-file", valueName: "FILE", help: "可选：本地头像图片（PNG/JPEG/WebP，≤ 64 KiB）"},
			{name: "scopes", valueName: "LIST", help: "可选：逗号分隔的期望空间白名单（如 personal,space_id）"},
			{name: "instance", valueName: "NAME", help: "可选：保存到 config.json 的实例别名"},
			{name: "agent", valueName: "KEY", help: "可选：本地 Agent 档案键名（读取资料并隔离凭证）"},
			{name: "access", valueName: "ACCESS", choices: []string{"read", "write"}, help: "权限级别（默认 write）"},
			{name: "webhook-url", valueName: "URL", help: "可选：同时声明的 Webhook 回调地址"},
			{name: "webhook-events", valueName: "LIST", help: "可选：逗号分隔订阅事件（chat.mention,chat.message）"},
			{name: "timeout", valueName: "SEC", help: "等待批准超时秒数，默认 540"},
			{name: "interval", valueName: "SEC", help: "轮询间隔秒数，默认 3"},
			{name: "open", isBool: true, help: "自动打开浏览器授权页（默认）"},
			{name: "no-open", isBool: true, help: "不自动打开浏览器，只打印链接"},
		},
		requireToken: false,
		run:          cmdAuthRequest,
	})
}

func registerDiagnosticCommands() {
	register("doctor", commandSpec{
		group:        "认证、诊断与更新",
		usage:        "heinote doctor",
		help:         "一键诊断 CLI 版本、服务连通性、令牌鉴权、Webhook 与更新状态",
		requireToken: false,
		run:          cmdDoctor,
	})
	register("version", commandSpec{
		group: "认证、诊断与更新",
		usage: "heinote version [--local]",
		help:  "查看本地 CLI 版本与服务端版本状态",
		flags: []flagSpec{
			{name: "local", isBool: true, help: "仅输出本地版本，不探测服务端"},
		},
		requireToken: false,
		run:          cmdVersion,
	})
	register("self-update", commandSpec{
		group: "认证、诊断与更新",
		usage: "heinote self-update [--check] [--force] [--url URL] [--skill-out FILE]",
		help:  "从当前连接的小黑笔记服务端检查并更新 CLI 到最新版本",
		flags: []flagSpec{
			{name: "check", isBool: true, help: "仅检查是否有新版本，不执行下载替换"},
			{name: "force", isBool: true, help: "强制重新下载并替换当前二进制"},
			{name: "url", valueName: "URL", help: "临时指定升级源服务端地址"},
			{name: "skill-out", valueName: "FILE", help: "顺带同步最新 SKILL.md 到指定路径"},
		},
		requireToken: false,
		run:          cmdSelfUpdate,
	})
	register("req", commandSpec{
		group: "认证、诊断与更新",
		usage: "heinote req <METHOD> <path> [--data JSON|FILE|-] [--request-id auto|ID]",
		help:  "透传任意 /api/v1 HTTP 请求",
		flags: []flagSpec{
			{name: "data", valueName: "JSON", help: "请求体 JSON、文件路径或 -"},
			{name: "request-id", valueName: "ID", help: "auto 生成确定性标识；其他值原样使用；缺省不注入"},
		},
		requireToken: true,
		run:          cmdReq,
	})
}
