package main

import (
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
)

type commandSpec struct {
	name         string
	group        string
	usage        string
	help         string
	flags        []flagSpec
	requireToken bool
	run          func(c *Client, args []string)
}

var (
	commands    = map[string]commandSpec{}
	groupOrder  = []string{
		"页面与搜索",
		"数据库",
		"页面聊天室",
		"事件通知与 Webhook",
		"闪念",
		"待办",
		"附件与批量导入",
		"跨实例挂载",
		"运维只读",
		"认证、诊断与更新",
	}
)

func register(name string, spec commandSpec) {
	spec.name = name
	if spec.usage == "" {
		spec.usage = "heinote " + name
	}
	commands[name] = spec
}

func init() {
	// ── 页面与搜索 ──
	register("search", commandSpec{
		group: "页面与搜索",
		usage: "heinote search <query> [--space S] [--include-archived] [--limit N] [--offset N]",
		help:  "跨空间搜索页面（个人 + 团队知识库）",
		flags: []flagSpec{
			{name: "space", valueName: "SCOPE", help: "限定空间：personal 或空间 ID"},
			{name: "include-archived", isBool: true, help: "包含已归档页面与已归档团队知识库"},
			{name: "limit", valueName: "N", help: "每页条数，默认 12，上限 100"},
			{name: "offset", valueName: "N", help: "分页偏移，默认 0"},
		},
		requireToken: true,
		run:          cmdSearch,
	})
	register("spaces", commandSpec{
		group:        "页面与搜索",
		usage:        "heinote spaces",
		help:         "列出可见空间（个人空间、共享空间与团队知识库）",
		requireToken: true,
		run:          cmdSpaces,
	})
	register("pages", commandSpec{
		group: "页面与搜索",
		usage: "heinote pages [--full] [--space S] [--parent-id P] [--include-trashed] [--no-archived]",
		help:  "列出可见页面（默认轻量摘要，--full 完整对象）",
		flags: []flagSpec{
			{name: "full", isBool: true, help: "返回完整页面对象而非轻量摘要"},
			{name: "space", valueName: "SCOPE", help: "限定空间：personal 或空间 ID"},
			{name: "parent-id", valueName: "ID", help: "限定父页面 ID，或 top（顶层页面）"},
			{name: "include-trashed", isBool: true, help: "包含回收站中的页面"},
			{name: "no-archived", isBool: true, help: "排除已收纳（归档）页面"},
		},
		requireToken: true,
		run:          cmdPages,
	})
	register("page", commandSpec{
		group:        "页面与搜索",
		usage:        "heinote page <id>",
		help:         "读取页面与完整块树 JSON",
		requireToken: true,
		run:          cmdPage,
	})
	register("markdown", commandSpec{
		group: "页面与搜索",
		usage: "heinote markdown <id> [--out FILE]",
		help:  "读取页面正文 Markdown（块树的可读投影）",
		flags: []flagSpec{
			{name: "out", valueName: "FILE", help: "写入本地文件；省略时输出到 stdout"},
		},
		requireToken: true,
		run:          cmdMarkdown,
	})
	register("link", commandSpec{
		group: "页面与搜索",
		usage: "heinote link [<page_id>] [--chat <msg_id>] [--memos | --todos | --new]",
		help:  "生成页面或视图直达链接（本机桌面端优先 heinote://，远端返回 https 与 web+heinote://）",
		flags: []flagSpec{
			{name: "chat", valueName: "MSG_ID", help: "可选：定位到页面聊天室指定消息 ID（需配合 page_id）"},
			{name: "memos", isBool: true, help: "生成闪念视图链接"},
			{name: "todos", isBool: true, help: "生成待办视图链接"},
			{name: "new", isBool: true, help: "生成新建页面链接"},
		},
		requireToken: false,
		run:          cmdLink,
	})
	register("open", commandSpec{
		group: "页面与搜索",
		usage: "heinote open [<page_id>] [--chat <msg_id>] [--memos | --todos | --new] [--desktop | --web | --pwa]",
		help:  "在桌面客户端或默认浏览器中打开指定页面或视图",
		flags: []flagSpec{
			{name: "chat", valueName: "MSG_ID", help: "可选：定位到页面聊天室指定消息 ID（需配合 page_id）"},
			{name: "memos", isBool: true, help: "打开闪念视图"},
			{name: "todos", isBool: true, help: "打开待办视图"},
			{name: "new", isBool: true, help: "打开并新建页面"},
			{name: "desktop", isBool: true, help: "强制使用 heinote:// 协议在桌面客户端打开"},
			{name: "web", isBool: true, help: "强制使用 HTTP/HTTPS 网页链接打开"},
			{name: "pwa", isBool: true, help: "强制使用 web+heinote:// 协议打开"},
		},
		requireToken: false,
		run:          cmdOpen,
	})
	register("create-page", commandSpec{
		group: "页面与搜索",
		usage: "heinote create-page [title] [--title T] [--icon E | --icon-file F] [--cover P | --cover-file F] [--text S | --markdown S | --markdown-file F] [--assets-dir D] [--kind document|app|canvas] [--canvas JSON|FILE|-] [--parent-id P] [--space-id S]",
		help:  "创建文档页、应用页或画布页（支持图标/封面与 --markdown-file 自动传图）",
		flags: append([]flagSpec{
			{name: "title", valueName: "TITLE", help: "页面标题（也可用首个位置参数传入）"},
			{name: "icon", valueName: "EMOJI", help: "页面 emoji 图标（与 --icon-file 互斥）"},
			{name: "icon-file", valueName: "FILE", help: "本地图片文件，自动上传并设为页面图标（与 --icon 互斥）"},
			{name: "cover", valueName: "PRESET", choices: pageCoverPresets, help: "页面预设渐变封面（与 --cover-file 互斥）"},
			{name: "cover-file", valueName: "FILE", help: "本地图片文件，自动上传并设为页面封面（与 --cover 互斥）"},
			{name: "text", valueName: "TEXT", help: "纯文本正文；传 - 从 stdin 读取"},
			{name: "markdown", valueName: "MD", help: "Markdown 正文；传 - 从 stdin 读取（与 --text/--markdown-file 互斥）"},
			{name: "markdown-file", valueName: "FILE", help: "本地 Markdown 文件，自动上传引用图片/附件；缺省标题取文件名"},
			{name: "assets-dir", valueName: "DIR", help: "本地附件补充搜索目录（配合 --markdown-file）"},
			{name: "kind", valueName: "KIND", choices: []string{"document", "app", "canvas"}, help: "页面类型"},
			{name: "canvas", valueName: "JSON|FILE|-", help: "画布初始配置 JSON（仅 --kind canvas，如 '{\"background\":\"grid\"}'）"},
			{name: "parent-id", valueName: "ID", help: "父页面 ID"},
			{name: "space-id", valueName: "ID", help: "目标空间或知识库 ID"},
			{name: "scope", valueName: "SCOPE", help: "目标 scope（兼容别名）"},
		}, ridSpecs(true)...),
		requireToken: true,
		run:          cmdCreatePage,
	})
	register("update-page", commandSpec{
		group: "页面与搜索",
		usage: "heinote update-page <id> [--title T] [--icon E | --icon-file F | --clear-icon] [--cover P | --cover-file F | --clear-cover] [--canvas JSON|FILE|-] [--text S | --markdown S | --markdown-file F] [--assets-dir D]",
		help:  "修改标题、图标/封面、画布配置或整页替换正文（支持 --markdown-file 自动传图）",
		flags: []flagSpec{
			{name: "title", valueName: "TITLE", help: "新标题"},
			{name: "icon", valueName: "EMOJI", help: "设置页面 emoji 图标（传空串可清除；与 --icon-file/--clear-icon 互斥）"},
			{name: "icon-file", valueName: "FILE", help: "上传本地图片并设为页面图标（与 --icon/--clear-icon 互斥）"},
			{name: "clear-icon", isBool: true, help: "清除页面图标（同时清除 emoji 与图片图标）"},
			{name: "cover", valueName: "PRESET", choices: pageCoverPresets, help: "设置预设渐变封面（传空串可清除；与 --cover-file/--clear-cover 互斥）"},
			{name: "cover-file", valueName: "FILE", help: "上传本地图片并设为页面封面（与 --cover/--clear-cover 互斥）"},
			{name: "clear-cover", isBool: true, help: "清除页面封面（同时清除预设与图片封面）"},
			{name: "canvas", valueName: "JSON|FILE|-", help: "画布配置 JSON（如 '{\"background\":\"grid\"}'）"},
			{name: "text", valueName: "TEXT", help: "按纯文本替换整页；传 - 从 stdin 读取"},
			{name: "markdown", valueName: "MD", help: "按 Markdown 整页替换正文；传 - 从 stdin 读取"},
			{name: "markdown-file", valueName: "FILE", help: "用本地 Markdown 文件整页替换正文并自动传图"},
			{name: "assets-dir", valueName: "DIR", help: "本地附件补充搜索目录"},
		},
		requireToken: true,
		run:          cmdUpdatePage,
	})
	register("set-title", commandSpec{
		group: "页面与搜索",
		usage: "heinote set-title <id> --title <TITLE>",
		help:  "只修改页面标题，不动正文",
		flags: []flagSpec{
			{name: "title", valueName: "TITLE", required: true, help: "新标题"},
		},
		requireToken: true,
		run:          cmdSetTitle,
	})
	register("append", commandSpec{
		group: "页面与搜索",
		usage: "heinote append <id> [--text S | --markdown S | --markdown-file F] [--assets-dir D] [--format markdown] [--kind K]",
		help:  "在页面末尾追加内容（支持 --markdown-file 自动传图）",
		flags: append([]flagSpec{
			{name: "text", valueName: "TEXT", help: "单块文字；传 - 从 stdin 读取"},
			{name: "markdown", valueName: "MD", help: "Markdown 展开为多块追加；传 - 从 stdin 读取"},
			{name: "markdown-file", valueName: "FILE", help: "追加本地 Markdown 文件内容并自动传图"},
			{name: "assets-dir", valueName: "DIR", help: "本地附件补充搜索目录"},
			{name: "format", valueName: "FMT", choices: []string{"markdown"}, help: "把 --text 按行内 Markdown 解析"},
			{name: "kind", valueName: "KIND", help: "块类型（仅配合 --text，默认 text）"},
		}, ridSpecs(true)...),
		requireToken: true,
		run:          cmdAppend,
	})
	register("ops", commandSpec{
		group: "页面与搜索",
		usage: "heinote ops <id> --ops <JSON|FILE|->",
		help:  "提交结构化块操作（自动带 generation 与 baseRevision）",
		flags: append([]flagSpec{
			{name: "ops", valueName: "JSON", required: true, help: "JSON 操作数组、文件路径或 -"},
		}, ridSpecs(true)...),
		requireToken: true,
		run:          cmdOps,
	})
	register("trash", commandSpec{
		group:        "页面与搜索",
		usage:        "heinote trash <id...>",
		help:         "将页面（含子树）移入回收站",
		flags:        ridSpecs(true),
		requireToken: true,
		run:          cmdTrash,
	})
	register("untrash", commandSpec{
		group:        "页面与搜索",
		usage:        "heinote untrash <id...>",
		help:         "从回收站恢复页面",
		flags:        ridSpecs(true),
		requireToken: true,
		run:          cmdUntrash,
	})
	register("archive", commandSpec{
		group: "页面与搜索",
		usage: "heinote archive <id...> [--undo]",
		help:  "收纳（归档）或取消收纳页面树",
		flags: append([]flagSpec{
			{name: "undo", isBool: true, help: "取消收纳"},
		}, ridSpecs(true)...),
		requireToken: true,
		run:          cmdArchive,
	})
	register("duplicate", commandSpec{
		group:        "页面与搜索",
		usage:        "heinote duplicate <id>",
		help:         "在原位置复制页面（含子树）",
		flags:        ridSpecs(true),
		requireToken: true,
		run:          cmdDuplicate,
	})
	register("copy", commandSpec{
		group: "页面与搜索",
		usage: "heinote copy <id> [--space-id S] [--parent-id P]",
		help:  "把页面（含子树）拷贝到个人空间或指定空间",
		flags: append([]flagSpec{
			{name: "space-id", valueName: "ID", help: "目标空间：personal（默认）或空间 ID"},
			{name: "parent-id", valueName: "ID", help: "目标空间内的父页面 ID"},
		}, ridSpecs(true)...),
		requireToken: true,
		run:          cmdCopy,
	})
	register("move", commandSpec{
		group: "页面与搜索",
		usage: "heinote move <id...> --parent <ID|top> [--sidebar-order NUM]",
		help:  "移动页面（含子树）到指定父页面、数据库或个人顶层",
		flags: append([]flagSpec{
			{name: "parent", valueName: "ID|top", required: true, help: "目标父页面/数据库 ID，或 top（个人顶层）"},
			{name: "sidebar-order", valueName: "NUM", help: "可选侧栏排序权重"},
		}, ridSpecs(true)...),
		requireToken: true,
		run:          cmdMove,
	})
	register("convert", commandSpec{
		group: "页面与搜索",
		usage: "heinote convert <id> --to <database|document>",
		help:  "普通页面与数据库原地互转",
		flags: append([]flagSpec{
			{name: "to", valueName: "KIND", required: true, choices: []string{"database", "document"}, help: "目标类型"},
		}, ridSpecs(true)...),
		requireToken: true,
		run:          cmdConvert,
	})
	register("versions", commandSpec{
		group:        "页面与搜索",
		usage:        "heinote versions <id>",
		help:         "读取页面检查点与固定版本列表",
		requireToken: true,
		run:          cmdVersions,
	})
	register("events", commandSpec{
		group:        "页面与搜索",
		usage:        "heinote events <id>",
		help:         "读取页面历史活动事件",
		requireToken: true,
		run:          cmdEvents,
	})
	register("checkpoint", commandSpec{
		group: "页面与搜索",
		usage: "heinote checkpoint <id> [--summary TEXT] [--pinned]",
		help:  "保存检查点或固定版本",
		flags: []flagSpec{
			{name: "summary", valueName: "TEXT", help: "检查点摘要"},
			{name: "pinned", isBool: true, help: "保存为手动固定版本"},
		},
		requireToken: true,
		run:          cmdCheckpoint,
	})
	register("version-delete", commandSpec{
		group: "页面与搜索",
		usage: "heinote version-delete <id> --version-id <VID>",
		help:  "删除手动保存的固定版本",
		flags: []flagSpec{
			{name: "version-id", valueName: "VID", required: true, help: "要删除的版本 ID"},
		},
		requireToken: true,
		run:          cmdVersionDelete,
	})
	register("restore", commandSpec{
		group: "页面与搜索",
		usage: "heinote restore <id> --version-id <VID> [--no-revision]",
		help:  "恢复到指定检查点版本",
		flags: []flagSpec{
			{name: "version-id", valueName: "VID", required: true, help: "目标版本 ID"},
			{name: "no-revision", isBool: true, help: "不携带当前 baseRevision"},
		},
		requireToken: true,
		run:          cmdRestore,
	})
	register("get-app", commandSpec{
		group: "页面与搜索",
		usage: "heinote get-app <id> [--out FILE]",
		help:  "读出应用页面 HTML 源码（draft 优先于 enabled）",
		flags: []flagSpec{
			{name: "out", valueName: "FILE", help: "写入文件；省略时输出到 stdout"},
		},
		requireToken: true,
		run:          cmdGetApp,
	})
	register("set-app", commandSpec{
		group: "页面与搜索",
		usage: "heinote set-app <id> [--file HTML|-] [--db ID[:r|w|rw]] [--databases JSON] [--draft-only]",
		help:  "更新应用页面 HTML 源码或绑定数据源并自动启用",
		flags: append([]flagSpec{
			{name: "file", valueName: "FILE|-", help: "HTML 文件路径或 - 读 stdin"},
			{name: "databases", valueName: "JSON", help: "数据源绑定 JSON 数组、文件或 -"},
			{name: "db", valueName: "ID[:MODE]", multi: true, help: "绑定数据库（格式 <dbId> 或 <dbId>:r|w|rw）"},
			{name: "draft-only", isBool: true, help: "只写入 app.draft，不自动启用"},
		}, ridSpecs(true)...),
		requireToken: true,
		run:          cmdSetApp,
	})
	register("enable", commandSpec{
		group:        "页面与搜索",
		usage:        "heinote enable <id>",
		help:         "启用应用页面的草稿源码",
		flags:        ridSpecs(true),
		requireToken: true,
		run:          cmdEnable,
	})
	register("app-conn", commandSpec{
		group:        "页面与搜索",
		usage:        "heinote app-conn <app_id>",
		help:         "列出小应用已配置的外部 HTTP 连接（不回显密钥头值）",
		requireToken: true,
		run:          cmdAppConnList,
	})
	register("app-conn-set", commandSpec{
		group: "页面与搜索",
		usage: "heinote app-conn-set <app_id> <name> --base-url URL [--methods GET,POST] [--header K:V] [--allow-public] [--cache SEC]",
		help:  "为小应用创建或更新受控外部 HTTP 连接（供 window.notes.fetch 与定时采集使用）",
		flags: []flagSpec{
			{name: "base-url", valueName: "URL", help: "允许访问的基址 URL（必填）"},
			{name: "methods", valueName: "LIST", help: "允许的 HTTP 方法，逗号分隔，默认 GET"},
			{name: "header", valueName: "K:V", multi: true, help: "服务端自动注入的请求头（可重复，保存后永不回显）"},
			{name: "clear-headers", isBool: true, help: "清空已保存的服务端请求头"},
			{name: "allow-public", isBool: true, help: "允许公开分享访客调用此连接"},
			{name: "no-allow-public", isBool: true, help: "禁止公开分享访客调用此连接"},
			{name: "cache", valueName: "SECONDS", help: "GET 响应服务端缓存秒数（0-86400）"},
			{name: "timeout", valueName: "MS", help: "上游请求超时毫秒数（1000-30000）"},
		},
		requireToken: true,
		run:          cmdAppConnSet,
	})
	register("app-conn-delete", commandSpec{
		group:        "页面与搜索",
		usage:        "heinote app-conn-delete <app_id> <name>",
		help:         "删除小应用的指定外部 HTTP 连接",
		requireToken: true,
		run:          cmdAppConnDelete,
	})
	register("app-fetch", commandSpec{
		group: "页面与搜索",
		usage: "heinote app-fetch <app_id> <name> [--path PATH] [--method GET] [--header K:V] [--body JSON|STR]",
		help:  "通过小应用的受控连接由服务端代发一次 HTTP 请求（可用于调试验证）",
		flags: []flagSpec{
			{name: "path", valueName: "PATH", help: "相对于连接基址的路径与查询串"},
			{name: "method", valueName: "METHOD", help: "HTTP 方法，默认 GET"},
			{name: "header", valueName: "K:V", multi: true, help: "附加非敏感请求头"},
			{name: "body", valueName: "JSON|STR", help: "请求体（POST/PUT/PATCH）"},
		},
		requireToken: true,
		run:          cmdAppFetch,
	})
	register("app-sync", commandSpec{
		group:        "页面与搜索",
		usage:        "heinote app-sync <app_id>",
		help:         "列出小应用的服务端定时采集任务及最近执行状态",
		requireToken: true,
		run:          cmdAppSyncList,
	})
	register("app-sync-set", commandSpec{
		group: "页面与搜索",
		usage: "heinote app-sync-set <app_id> --data <JSON|FILE|-> [--job-id ID]",
		help:  "创建或更新小应用的定时采集任务（定时拉取 JSON 并增量写入绑定数据库）",
		flags: []flagSpec{
			{name: "data", valueName: "JSON|FILE|-", help: "任务配置 JSON（name/connectionName/path/databaseId/mapping/intervalMinutes）"},
			{name: "job-id", valueName: "ID", help: "指定已有任务 ID 时执行增量更新（PATCH）"},
		},
		requireToken: true,
		run:          cmdAppSyncSet,
	})
	register("app-sync-delete", commandSpec{
		group:        "页面与搜索",
		usage:        "heinote app-sync-delete <app_id> <job_id>",
		help:         "删除小应用的指定定时采集任务",
		requireToken: true,
		run:          cmdAppSyncDelete,
	})
	register("app-sync-run", commandSpec{
		group:        "页面与搜索",
		usage:        "heinote app-sync-run <app_id> <job_id>",
		help:         "立即执行一次小应用定时采集任务并返回同步摘要",
		requireToken: true,
		run:          cmdAppSyncRun,
	})
	register("app-check", commandSpec{
		group: "页面与搜索",
		usage: "heinote app-check [file|-] [--app ID] [--db ID[:r|w|rw]] [--mock JSON|FILE] [--themes light,dark] [--viewport WxH] [--mobile] [--wait-ms N] [--screenshots DIR | --no-screenshots] [--static-only] [--allow-write] [--browser PATH]",
		help:  "静态体检并在本地 1:1 沙箱中无头运行小应用（抓报错/CSP/数据桥/浅深色截图）",
		flags: []flagSpec{
			{name: "app", valueName: "ID", help: "绑定已有应用页的数据库（省略 file 时直接拉取线上源码体检）"},
			{name: "db", valueName: "ID[:MODE]", multi: true, help: "绑定线上数据源（格式 <dbId> 或 <dbId>:r|w|rw）"},
			{name: "mock", valueName: "JSON|FILE", help: "离线模拟数据源 JSON 对象/数组或文件路径"},
			{name: "themes", valueName: "LIST", help: "检查的主题列表，默认 light,dark"},
			{name: "viewport", valueName: "WxH", help: "主视口尺寸，默认 1280x800"},
			{name: "mobile", isBool: true, help: "额外追加移动端窄屏（390x844）检查"},
			{name: "wait-ms", valueName: "N", help: "每个主题的虚拟等待毫秒数（300-30000，默认 2500）"},
			{name: "screenshots", valueName: "DIR", help: "将浅/深色渲染截图保存到指定目录（默认输出临时目录路径）"},
			{name: "no-screenshots", isBool: true, help: "不保存渲染截图"},
			{name: "static-only", isBool: true, help: "仅做静态体检，不启动无头浏览器"},
			{name: "allow-write", isBool: true, help: "放开 window.notes 写入（默认预览只读，防误写线上库）"},
			{name: "browser", valueName: "PATH", help: "显式指定 Chrome/Chromium/Edge 可执行文件路径"},
		},
		requireToken: false,
		run:          cmdAppCheck,
	})
	register("app-dev", commandSpec{
		group: "页面与搜索",
		usage: "heinote app-dev [file] [--app ID] [--db ID[:r|w|rw]] [--mock JSON|FILE] [--port N] [--theme light|dark] [--allow-write] [--open]",
		help:  "启动免登录本地 1:1 沙箱调试宿主（实时代理数据源与错误日志）",
		flags: []flagSpec{
			{name: "app", valueName: "ID", help: "继承已有应用页的数据库绑定（省略 file 时拉取线上源码）"},
			{name: "db", valueName: "ID[:MODE]", multi: true, help: "代理线上数据源（格式 <dbId> 或 <dbId>:r|w|rw）"},
			{name: "mock", valueName: "JSON|FILE", help: "离线模拟数据源 JSON 对象/数组或文件路径"},
			{name: "port", valueName: "N", help: "本地监听端口（默认自动分配）"},
			{name: "theme", valueName: "THEME", choices: []string{"light", "dark"}, help: "初始主题（默认 light）"},
			{name: "allow-write", isBool: true, help: "允许写入绑定的数据源（默认只读预览）"},
			{name: "open", isBool: true, help: "启动后自动用默认浏览器打开调试地址"},
		},
		requireToken: false,
		run:          cmdAppDev,
	})

	// ── 数据库 ──
	register("db", commandSpec{
		group:        "数据库",
		usage:        "heinote db <id>",
		help:         "读取数据库结构、属性、视图与修订",
		requireToken: true,
		run:          cmdDB,
	})
	register("db-query", commandSpec{
		group: "数据库",
		usage: "heinote db-query <id> [--query JSON|FILE|-]",
		help:  "只读查询数据库条目",
		flags: []flagSpec{
			{name: "query", valueName: "JSON", help: "查询对象（filters/sorts/viewId 等），缺省查全部"},
		},
		requireToken: true,
		run:          cmdDBQuery,
	})
	register("db-create", commandSpec{
		group: "数据库",
		usage: "heinote db-create --data <JSON|FILE|->",
		help:  "创建数据库",
		flags: append([]flagSpec{
			{name: "data", valueName: "JSON", required: true, help: "JSON 对象（title/database/parentId/spaceId）"},
		}, ridSpecs(true)...),
		requireToken: true,
		run:          cmdDBCreate,
	})
	register("db-from-pages", commandSpec{
		group: "数据库",
		usage: "heinote db-from-pages <id...> [--title T] [--parent-id ID|top]",
		help:  "新建数据库并将已有普通页面聚合移入为有序行",
		flags: append([]flagSpec{
			{name: "title", valueName: "TITLE", help: "新数据库标题"},
			{name: "parent-id", valueName: "ID|top", help: "新数据库父页面 ID 或 top"},
		}, ridSpecs(true)...),
		requireToken: true,
		run:          cmdDBFromPages,
	})
	register("row-create", commandSpec{
		group: "数据库",
		usage: "heinote row-create <db_id> [--data JSON] [--markdown-file FILE] [--assets-dir DIR]",
		help:  "在数据库中创建条目（支持 --markdown-file 自动传图）",
		flags: append([]flagSpec{
			{name: "data", valueName: "JSON", help: "JSON 对象（title/text/properties）"},
			{name: "markdown-file", valueName: "FILE", help: "本地 Markdown 文件，自动传图写入条目正文"},
			{name: "assets-dir", valueName: "DIR", help: "本地附件补充搜索目录"},
		}, ridSpecs(true)...),
		requireToken: true,
		run:          cmdRowCreate,
	})
	register("row-set", commandSpec{
		group: "数据库",
		usage: "heinote row-set <db_id> <row_id> --data <JSON|FILE|->",
		help:  "修改数据库条目标题与属性值",
		flags: append([]flagSpec{
			{name: "data", valueName: "JSON", required: true, help: "JSON 对象（title/properties/propertyFiles）"},
		}, ridSpecs(true)...),
		requireToken: true,
		run:          cmdRowSet,
	})
	register("row-delete", commandSpec{
		group:        "数据库",
		usage:        "heinote row-delete <db_id> <row_id>",
		help:         "将数据库条目移入回收站",
		flags:        ridSpecs(true),
		requireToken: true,
		run:          cmdRowDelete,
	})
	register("db-prop", commandSpec{
		group: "数据库",
		usage: "heinote db-prop <db_id> --data <JSON> [--property-id PID]",
		help:  "新增或修改数据库属性列",
		flags: append([]flagSpec{
			{name: "data", valueName: "JSON", required: true, help: "JSON 属性对象"},
			{name: "property-id", valueName: "PID", help: "提供则 PATCH 修改已有属性，否则新增"},
		}, ridSpecs(true)...),
		requireToken: true,
		run:          cmdDBProp,
	})
	register("db-view", commandSpec{
		group: "数据库",
		usage: "heinote db-view <db_id> --data <JSON> [--view-id VID]",
		help:  "新增或修改数据库视图",
		flags: append([]flagSpec{
			{name: "data", valueName: "JSON", required: true, help: "JSON 视图对象"},
			{name: "view-id", valueName: "VID", help: "提供则 PATCH 修改已有视图，否则新增"},
		}, ridSpecs(true)...),
		requireToken: true,
		run:          cmdDBView,
	})

	// ── 页面聊天室 ──
	register("chat-unread", commandSpec{
		group:        "页面聊天室",
		usage:        "heinote chat-unread",
		help:         "获取全局页面聊天室未读讨论汇总",
		requireToken: true,
		run:          cmdChatUnread,
	})
	register("chat-quotes", commandSpec{
		group:        "页面聊天室",
		usage:        "heinote chat-quotes <page_id>",
		help:         "读取指定页面正文被引用的段落锚点清单（不标记已读）",
		requireToken: true,
		run:          cmdChatQuotes,
	})
	register("chat-list", commandSpec{
		group: "页面聊天室",
		usage: "heinote chat-list <page_id> [--limit N] [--before M] [--after M] [--around M] [--q Q] [--pinned]",
		help:  "读取指定页面聊天室历史消息（支持 --around 拉上下文窗口）",
		flags: []flagSpec{
			{name: "limit", valueName: "N", help: "最多返回条数（1-100，默认 50）"},
			{name: "before", valueName: "MSG_ID", help: "向前翻页游标"},
			{name: "after", valueName: "MSG_ID", help: "向后翻页游标"},
			{name: "around", valueName: "MSG_ID", help: "锚点消息 ID，返回该消息前后上下文"},
			{name: "q", valueName: "QUERY", help: "搜索本页聊天关键词"},
			{name: "pinned", isBool: true, help: "仅返回置顶消息"},
		},
		requireToken: true,
		run:          cmdChatList,
	})
	register("chat-send", commandSpec{
		group: "页面聊天室",
		usage: "heinote chat-send <page_id> [body] [--body TEXT|-] [--reply-to M] [--quote-block B] [--quote-preview T] [--attachments JSON]",
		help:  "在页面聊天室发言（支持 @Agent、[[page:<id>]]、回复与引用）",
		flags: []flagSpec{
			{name: "body", valueName: "TEXT|-", help: "消息正文（与位置参数二选一；传 - 读 stdin）"},
			{name: "reply-to", valueName: "MSG_ID", help: "回复指定消息 ID"},
			{name: "quote-block", valueName: "BLK_ID", help: "引用页面正文段落 ID"},
			{name: "quote-preview", valueName: "TEXT", help: "引用段落摘要文本"},
			{name: "attachments", valueName: "JSON", help: "已上传附件 JSON 数组（字符串、文件或 -）"},
		},
		requireToken: true,
		run:          cmdChatSend,
	})
	register("chat-pin", commandSpec{
		group: "页面聊天室",
		usage: "heinote chat-pin <page_id> <message_id> [--unpin]",
		help:  "置顶或取消置顶页面聊天消息",
		flags: []flagSpec{
			{name: "unpin", isBool: true, help: "取消置顶"},
		},
		requireToken: true,
		run:          cmdChatPin,
	})
	register("chat-delete", commandSpec{
		group:        "页面聊天室",
		usage:        "heinote chat-delete <page_id> <message_id>",
		help:         "删除页面聊天消息",
		requireToken: true,
		run:          cmdChatDelete,
	})
	register("chat-react", commandSpec{
		group:        "页面聊天室",
		usage:        "heinote chat-react <page_id> <message_id> <emoji>",
		help:         "为页面聊天消息切换表情回应",
		requireToken: true,
		run:          cmdChatReact,
	})
	register("chat-read", commandSpec{
		group: "页面聊天室",
		usage: "heinote chat-read <page_id> [--message-id M]",
		help:  "将指定页面聊天室标记为已读",
		flags: []flagSpec{
			{name: "message-id", valueName: "MSG_ID", help: "标记已读到的指定消息 ID（默认最新）"},
		},
		requireToken: true,
		run:          cmdChatRead,
	})

	// ── 事件通知与 Webhook ──
	register("runner", commandSpec{
		group: "事件通知与 Webhook",
		usage: "heinote runner [serve|scan|status|rescan <deviceId>|cancel <runId>] [--device-name NAME] [--only LIST] [--workdir DIR] [--allow-local-tools] [--no-open] [--config FILE] [--json]",
		help:  "本机 Agent 中转站（亦可用 heinote agent serve/scan/status）：自动扫描本机 CLI（Claude Code / Codex / Gemini / OpenCode / 自定义 ACP），缺令牌时自动发起授权，长连接上报至小黑笔记并在聊天室 @ 时实时唤醒",
		flags: []flagSpec{
			{name: "device-name", valueName: "NAME", help: "设备展示名（默认使用本机主机名）"},
			{name: "only", valueName: "LIST", help: "仅启用指定 Agent key（逗号分隔，如 claude,codex,gemini）"},
			{name: "workdir", valueName: "DIR", help: "本机 Agent 默认工作目录（默认隔离目录 ~/.config/heinote/agent-workdir）"},
			{name: "allow-local-tools", isBool: true, help: "允许本机 Agent 执行本地写文件/Shell 工具（默认安全模式仅放行 HeiNote 操作与只读）"},
			{name: "no-open", isBool: true, help: "缺令牌自动授权时不自动打开浏览器，只打印授权链接"},
			{name: "auth-timeout", valueName: "SEC", help: "缺令牌自动授权等待批准超时秒数（默认 540）"},
			{name: "config", valueName: "FILE", help: "自定义本机 Agent 配置文件路径（默认 ~/.config/heinote/agents.json）"},
			{name: "json", isBool: true, help: "以 JSON 格式输出扫描结果（用于 runner scan）"},
		},
		requireToken: false,
		run:          cmdRunner,
	})
	register("listen", commandSpec{
		group: "事件通知与 Webhook",
		usage: "heinote listen [--events LIST] [--space S] [--database ID] [--property P] [--value V] [--tag T] [--no-shared-trigger] [--once] [--after ID] [--cursor-file PATH] [--exec CMD] [--concurrency N] [--exec-timeout SEC] [--forward URL]",
		help:  "通过 SSE 实时监听小黑事件流（零端口、支持本机/云端；可输出 NDJSON、执行 --exec 命令或 --forward 转发到本地 HTTP）",
		flags: []flagSpec{
			{name: "events", valueName: "LIST", help: "逗号分隔订阅事件（chat.mention,chat.message,database.row.created,database.row.updated,memo.created,todo.created,todo.completed）"},
			{name: "space", valueName: "SCOPE", help: "仅监听指定空间（personal 或空间 ID）"},
			{name: "database", valueName: "ID", help: "仅监听指定数据库的记录变更事件"},
			{name: "property", valueName: "PROP", help: "仅监听指定属性（ID 或名称）发生变化的数据库事件"},
			{name: "value", valueName: "VAL", help: "配合 --property，仅匹配新值等于 VAL 的事件"},
			{name: "tag", valueName: "TAG", help: "仅监听匹配指定标签（含子标签）的新闪念事件"},
			{name: "no-shared-trigger", isBool: true, help: "仅接收令牌拥有者本人触发的事件"},
			{name: "once", isBool: true, help: "收到第一条事件并处理完毕后立即退出"},
			{name: "after", valueName: "ID", help: "起始事件序号（对应 Last-Event-ID 断点续接）"},
			{name: "cursor-file", valueName: "PATH", help: "本地持久化游标文件，断线/重启后自动续接不丢不重"},
			{name: "exec", valueName: "CMD", help: "每收到一条事件就执行命令（事件 JSON 从 stdin 传入并注入 HEINOTE_* 环境变量）"},
			{name: "concurrency", valueName: "N", help: "--exec / --forward 最大并发数（1-64，默认 1）"},
			{name: "exec-timeout", valueName: "SEC", help: "--exec 单次执行超时秒数（1-3600，默认 120）"},
			{name: "forward", valueName: "URL", help: "将每条事件 JSON 通过 HTTP POST 转发到本地或目标 Webhook URL"},
		},
		requireToken: true,
		run:          cmdListen,
	})
	register("channel", commandSpec{
		group: "事件通知与 Webhook",
		usage: "heinote channel [--events LIST] [--space S] [--database ID] [--property P] [--value V] [--tag T] [--no-shared-trigger] [--after ID] [--cursor-file PATH] [--name heinote]",
		help:  "作为 MCP stdio Server 运行：同时支持标准 MCP 资源订阅（heinote://inbox）与 Claude Code Channel 实时推送",
		flags: []flagSpec{
			{name: "events", valueName: "LIST", help: "逗号分隔订阅事件（chat.mention,chat.message,database.row.created,database.row.updated,memo.created,todo.created,todo.completed）"},
			{name: "space", valueName: "SCOPE", help: "仅监听指定空间（personal 或空间 ID）"},
			{name: "database", valueName: "ID", help: "仅监听指定数据库的记录变更事件"},
			{name: "property", valueName: "PROP", help: "仅监听指定属性（ID 或名称）发生变化的数据库事件"},
			{name: "value", valueName: "VAL", help: "配合 --property，仅匹配新值等于 VAL 的事件"},
			{name: "tag", valueName: "TAG", help: "仅监听匹配指定标签（含子标签）的新闪念事件"},
			{name: "no-shared-trigger", isBool: true, help: "仅接收令牌拥有者本人触发的事件"},
			{name: "after", valueName: "ID", help: "起始事件序号（对应 Last-Event-ID 断点续接）"},
			{name: "cursor-file", valueName: "PATH", help: "本地持久化游标文件，断线/重启后自动续接"},
			{name: "name", valueName: "NAME", help: "MCP serverInfo.name（默认 heinote）"},
		},
		requireToken: true,
		run:          cmdChannel,
	})
	register("webhook", commandSpec{
		group:        "事件通知与 Webhook",
		usage:        "heinote webhook",
		help:         "查看当前令牌的 Webhook 配置摘要（不回显密钥）",
		requireToken: true,
		run:          cmdWebhook,
	})
	register("webhook-set", commandSpec{
		group: "事件通知与 Webhook",
		usage: "heinote webhook-set <url> [--events LIST] [--enable|--disable] [--shared-trigger|--no-shared-trigger] [--rotate-secret]",
		help:  "注册或更新当前令牌的 Webhook 回调配置",
		flags: []flagSpec{
			{name: "events", valueName: "LIST", help: "逗号分隔订阅事件：chat.mention,chat.message,database.row.created,database.row.updated,memo.created,todo.created,todo.completed"},
			{name: "enable", isBool: true, help: "启用 Webhook 推送"},
			{name: "disable", isBool: true, help: "暂停 Webhook 推送"},
			{name: "shared-trigger", isBool: true, help: "允许同空间其他成员触发（默认）"},
			{name: "no-shared-trigger", isBool: true, help: "仅允许令牌拥有者触发"},
			{name: "rotate-secret", isBool: true, help: "轮换并一次性返回新的 HMAC 签名密钥"},
		},
		requireToken: true,
		run:          cmdWebhookSet,
	})
	register("webhook-delete", commandSpec{
		group:        "事件通知与 Webhook",
		usage:        "heinote webhook-delete",
		help:         "清空当前令牌的 Webhook 配置并停止投递",
		requireToken: true,
		run:          cmdWebhookDelete,
	})
	register("webhook-test", commandSpec{
		group:        "事件通知与 Webhook",
		usage:        "heinote webhook-test",
		help:         "同步发送一次 ping 测试通知并查看结果",
		requireToken: true,
		run:          cmdWebhookTest,
	})
	register("webhook-deliveries", commandSpec{
		group: "事件通知与 Webhook",
		usage: "heinote webhook-deliveries [--limit N]",
		help:  "查看当前令牌最近的 Webhook 投递记录",
		flags: []flagSpec{
			{name: "limit", valueName: "N", help: "返回条数（1-50，默认 20）"},
		},
		requireToken: true,
		run:          cmdWebhookDeliveries,
	})

	// ── 闪念 ──
	register("memos", commandSpec{
		group: "闪念",
		usage: "heinote memos [--filter all|pinned|commented|untagged|trashed] [--tag T] [--q Q] [--limit N]",
		help:  "列出个人空间闪念流",
		flags: []flagSpec{
			{name: "filter", valueName: "TYPE", choices: []string{"all", "pinned", "commented", "untagged", "trashed"}, help: "筛选类型"},
			{name: "tag", valueName: "TAG", help: "按标签或父级标签前缀筛选（不含 #）"},
			{name: "q", valueName: "QUERY", help: "按正文关键词筛选"},
			{name: "limit", valueName: "N", help: "每页条数"},
		},
		requireToken: true,
		run:          cmdMemos,
	})
	register("memo-add", commandSpec{
		group: "闪念",
		usage: "heinote memo-add [--text S | --markdown S | --markdown-file F] [--attach FILE] [--parent-id ID] [--pinned]",
		help:  "记录一条闪念或给卡片追加批注",
		flags: []flagSpec{
			{name: "text", valueName: "TEXT|-", help: "纯文本"},
			{name: "markdown", valueName: "MD|-", help: "Markdown 正文"},
			{name: "markdown-file", valueName: "FILE", help: "本地 Markdown 文件并自动传图"},
			{name: "assets-dir", valueName: "DIR", help: "本地附件补充搜索目录"},
			{name: "attach", valueName: "FILE", multi: true, help: "上传并附加本地图片文件"},
			{name: "parent-id", valueName: "ID", help: "父闪念 ID（作为 1 层批注）"},
			{name: "pinned", isBool: true, help: "创建时置顶"},
		},
		requireToken: true,
		run:          cmdMemoAdd,
	})
	register("memo-tags", commandSpec{
		group:        "闪念",
		usage:        "heinote memo-tags",
		help:         "列出闪念多级标签树与置顶标签",
		requireToken: true,
		run:          cmdMemoTags,
	})
	register("memo-edit", commandSpec{
		group: "闪念",
		usage: "heinote memo-edit <id> [--text S | --markdown S | --markdown-file F] [--attach FILE] [--pin | --unpin]",
		help:  "修改闪念正文、附件或置顶状态",
		flags: []flagSpec{
			{name: "text", valueName: "TEXT|-", help: "纯文本"},
			{name: "markdown", valueName: "MD|-", help: "Markdown 正文"},
			{name: "markdown-file", valueName: "FILE", help: "本地 Markdown 文件并自动传图"},
			{name: "assets-dir", valueName: "DIR", help: "本地附件补充搜索目录"},
			{name: "attach", valueName: "FILE", multi: true, help: "上传并附加本地图片文件"},
			{name: "pin", isBool: true, help: "置顶该闪念"},
			{name: "unpin", isBool: true, help: "取消置顶"},
		},
		requireToken: true,
		run:          cmdMemoEdit,
	})
	register("memo-delete", commandSpec{
		group: "闪念",
		usage: "heinote memo-delete <id> [--permanent]",
		help:  "将闪念移入回收站（--permanent 彻底删除）",
		flags: []flagSpec{
			{name: "permanent", isBool: true, help: "从回收站彻底删除"},
		},
		requireToken: true,
		run:          cmdMemoDelete,
	})
	register("memo-restore", commandSpec{
		group:        "闪念",
		usage:        "heinote memo-restore <id>",
		help:         "从回收站恢复闪念",
		requireToken: true,
		run:          cmdMemoRestore,
	})
	register("memo-promote", commandSpec{
		group: "闪念",
		usage: "heinote memo-promote <id> [--title TITLE]",
		help:  "将闪念升级为工作区正式文档页",
		flags: []flagSpec{
			{name: "title", valueName: "TITLE", help: "新页面标题（默认从首行提取）"},
		},
		requireToken: true,
		run:          cmdMemoPromote,
	})
	register("memo-tag-pin", commandSpec{
		group: "闪念",
		usage: "heinote memo-tag-pin [tag...] | --clear",
		help:  "设置闪念置顶标签列表（--clear 清空）",
		flags: []flagSpec{
			{name: "clear", isBool: true, help: "清空置顶标签"},
		},
		requireToken: true,
		run:          cmdMemoTagPin,
	})
	register("memo-tag-rename", commandSpec{
		group:        "闪念",
		usage:        "heinote memo-tag-rename <from_tag> <to_tag>",
		help:         "全量重命名闪念标签",
		requireToken: true,
		run:          cmdMemoTagRename,
	})
	register("memo-tag-delete", commandSpec{
		group:        "闪念",
		usage:        "heinote memo-tag-delete <tag>",
		help:         "删除指定闪念标签及子级标签",
		requireToken: true,
		run:          cmdMemoTagDelete,
	})

	// ── 待办 ──
	register("todos", commandSpec{
		group: "待办",
		usage: "heinote todos [--status active|completed|all|trashed] [--date YYYY-MM-DD] [--from D] [--to D] [--page-id P] [--color C] [--q Q] [--tz-offset MIN] [--limit N]",
		help:  "列出个人空间极简待办与完成日志日期树",
		flags: []flagSpec{
			{name: "status", valueName: "ST", choices: []string{"active", "completed", "all", "trashed"}, help: "筛选状态"},
			{name: "date", valueName: "YYYY-MM-DD", help: "按完成日期筛选"},
			{name: "from", valueName: "YYYY-MM-DD", help: "完成日期起"},
			{name: "to", valueName: "YYYY-MM-DD", help: "完成日期止"},
			{name: "page-id", valueName: "ID", help: "仅返回关联指定页面的待办"},
			{name: "color", valueName: "COLOR", choices: todoColorFilterChoices, help: "按背景色筛选（9 色或 none 表示无色）"},
			{name: "q", valueName: "QUERY", help: "搜索标题、备注或关联页面"},
			{name: "tz-offset", valueName: "MIN", help: "时区偏移分钟（如东八区 -480）"},
			{name: "limit", valueName: "N", help: "最大返回条数"},
		},
		requireToken: true,
		run:          cmdTodos,
	})
	register("todo-add", commandSpec{
		group: "待办",
		usage: "heinote todo-add [title] [--title T] [--note N] [--attach FILE] [--link PAGE_ID] [--color C] [--pin] [--done|--undone] [--completed-at ISO] [--order NUM]",
		help:  "创建个人空间极简待办",
		flags: []flagSpec{
			{name: "title", valueName: "TITLE", help: "待办标题（与位置参数二选一；传 --attach 或 --note 时可省略）"},
			{name: "note", valueName: "TEXT|-", help: "备注（支持 Markdown）或 - 读 stdin"},
			{name: "attach", valueName: "FILE", multi: true, help: "上传并附带本地图片或任意文件（可重复）"},
			{name: "link", valueName: "PAGE_ID", multi: true, help: "关联已有页面 ID"},
			{name: "color", valueName: "COLOR", choices: todoColorChoices, help: "条目背景色（gray|brown|orange|yellow|green|blue|purple|pink|red）"},
			{name: "pin", isBool: true, help: "创建时置顶"},
			{name: "done", isBool: true, help: "创建时标记已完成"},
			{name: "undone", isBool: true, help: "显式标记未完成"},
			{name: "completed-at", valueName: "ISO", help: "指定 ISO 完成时间"},
			{name: "order", valueName: "NUM", help: "排序数值"},
		},
		requireToken: true,
		run:          cmdTodoAdd,
	})
	register("todo-edit", commandSpec{
		group: "待办",
		usage: "heinote todo-edit <id> [--title T] [--note N] [--attach FILE] [--link P | --clear-links] [--color C | --clear-color] [--pin|--unpin] [--done|--undone] [--completed-at ISO|null] [--order NUM]",
		help:  "修改极简待办内容、备注、附件、关联页、背景色或完成状态",
		flags: []flagSpec{
			{name: "title", valueName: "TITLE", help: "新标题"},
			{name: "note", valueName: "TEXT|-", help: "新备注（支持 Markdown）或 - 读 stdin"},
			{name: "attach", valueName: "FILE", multi: true, help: "上传并更新附件列表（可重复）"},
			{name: "link", valueName: "PAGE_ID", multi: true, help: "覆盖关联页面 ID 列表"},
			{name: "clear-links", isBool: true, help: "清空所有关联页面"},
			{name: "color", valueName: "COLOR", choices: todoColorChoices, help: "设置条目背景色（gray|brown|orange|yellow|green|blue|purple|pink|red）"},
			{name: "clear-color", isBool: true, help: "清除条目背景色"},
			{name: "pin", isBool: true, help: "置顶"},
			{name: "unpin", isBool: true, help: "取消置顶"},
			{name: "done", isBool: true, help: "标记已完成"},
			{name: "undone", isBool: true, help: "撤回为未完成"},
			{name: "completed-at", valueName: "ISO|null", help: "改写或清空完成时间"},
			{name: "order", valueName: "NUM", help: "更新排序数值"},
		},
		requireToken: true,
		run:          cmdTodoEdit,
	})
	register("todo-color-label", commandSpec{
		group: "待办",
		usage: "heinote todo-color-label <color> [<label> | --clear]",
		help:  "设置或清空个人待办颜色类型名称",
		flags: []flagSpec{
			{name: "clear", isBool: true, help: "清除该颜色的自定义名称，恢复默认颜色名"},
		},
		requireToken: true,
		run:          cmdTodoColorLabel,
	})
	register("todo-delete", commandSpec{
		group: "待办",
		usage: "heinote todo-delete <id> [--permanent]",
		help:  "将极简待办移入回收站（--permanent 彻底删除）",
		flags: []flagSpec{
			{name: "permanent", isBool: true, help: "从回收站彻底删除"},
		},
		requireToken: true,
		run:          cmdTodoDelete,
	})
	register("todo-restore", commandSpec{
		group:        "待办",
		usage:        "heinote todo-restore <id>",
		help:         "从回收站恢复极简待办",
		requireToken: true,
		run:          cmdTodoRestore,
	})

	// ── 附件与批量导入 ──
	register("upload", commandSpec{
		group: "附件与批量导入",
		usage: "heinote upload <file> [--scope S | --page P] [--path files/...] [--name NAME] [--type MIME]",
		help:  "上传附件字节，返回可引用的 StoredFile JSON",
		flags: []flagSpec{
			{name: "scope", valueName: "SCOPE", help: "目标空间：personal 或空间 ID"},
			{name: "page", valueName: "PAGE_ID", help: "按目标页面自动推导所属空间"},
			{name: "path", valueName: "PATH", help: "附件路径（files/ 前缀）"},
			{name: "name", valueName: "NAME", help: "显示名（默认取本地文件名）"},
			{name: "type", valueName: "MIME", help: "Content-Type（默认按扩展名猜测）"},
		},
		requireToken: true,
		run:          cmdUpload,
	})
	register("download", commandSpec{
		group: "附件与批量导入",
		usage: "heinote download --path <files/...> [--scope S] [--out FILE]",
		help:  "下载附件字节（--out 流式写文件，否则输出到 stdout）",
		flags: []flagSpec{
			{name: "scope", valueName: "SCOPE", help: "空间：personal（默认）或空间 ID"},
			{name: "path", valueName: "PATH", required: true, help: "附件路径（files/...）"},
			{name: "out", valueName: "FILE", help: "输出文件路径"},
		},
		requireToken: true,
		run:          cmdDownload,
	})
	register("export", commandSpec{
		group: "附件与批量导入",
		usage: "heinote export [--out FILE] [--space S]",
		help:  "整体导出工作区（Markdown、附件与无损 records.json）为 zip（--out - 输出到 stdout）",
		flags: []flagSpec{
			{name: "out", valueName: "FILE", help: "输出 zip 路径或目录（默认当前目录按日期命名，- 输出到 stdout）"},
			{name: "space", valueName: "SCOPE", help: "仅导出指定空间：personal 或空间 ID（省略时导出令牌可见的全部空间）"},
		},
		requireToken: true,
		run:          cmdExport,
	})
	register("files", commandSpec{
		group: "附件与批量导入",
		usage: "heinote files [--scope S] [--sort size_desc|created_desc] [--category all|image|pdf|document|media|archive|other] [--q Q] [--limit N] [--offset N]",
		help:  "列出指定空间附件清单、占用大小与引用页面",
		flags: []flagSpec{
			{name: "scope", valueName: "SCOPE", help: "空间：personal（默认）或空间 ID"},
			{name: "sort", valueName: "SORT", help: "排序：size_desc（默认）或 created_desc"},
			{name: "category", valueName: "CAT", help: "类型筛选：all|image|pdf|document|media|archive|other"},
			{name: "q", valueName: "QUERY", help: "按文件名或路径关键字筛选"},
			{name: "limit", valueName: "N", help: "每页条数（1-200，默认 50）"},
			{name: "offset", valueName: "N", help: "分页偏移量"},
		},
		requireToken: true,
		run:          cmdFiles,
	})
	register("import", commandSpec{
		group: "附件与批量导入",
		usage: "heinote import <obsidian|notion|onenote> <path> [--mode auto|canvas|document] [--parent-id P] [--space-id S] [--title T] [--concurrency N] [--part-size BYTES] [--resume-id ID] [--no-wait]",
		help:  "分片并发导入 Obsidian/Notion 目录或 zip，以及 OneNote .onepkg/.one/笔记本目录（支持断点续传）",
		flags: []flagSpec{
			{name: "parent-id", valueName: "ID", help: "目标父页面 ID"},
			{name: "space-id", valueName: "ID", help: "目标空间或知识库 ID"},
			{name: "title", valueName: "TITLE", help: "进度提示显示名"},
			{name: "mode", valueName: "MODE", choices: []string{"auto", "canvas", "document"}, help: "OneNote 页面判定模式：auto（默认，智能判定）、canvas 或 document"},
			{name: "concurrency", valueName: "N", help: "并发上传通道数，默认 4"},
			{name: "part-size", valueName: "BYTES", help: "分片大小（字节，默认 8MB）"},
			{name: "resume-id", valueName: "ID", help: "显式断点续传的导入会话 ID"},
			{name: "no-wait", isBool: true, help: "入队后立即返回，不等待后台解析完成"},
		},
		requireToken: true,
		run:          cmdImport,
	})
	register("imports", commandSpec{
		group:        "附件与批量导入",
		usage:        "heinote imports",
		help:         "列出当前可见的导入任务与进度",
		requireToken: true,
		run:          cmdImports,
	})
	register("import-status", commandSpec{
		group:        "附件与批量导入",
		usage:        "heinote import-status <id>",
		help:         "查询单个导入会话/任务状态与分片进度",
		requireToken: true,
		run:          cmdImportStatus,
	})
	register("import-cancel", commandSpec{
		group:        "附件与批量导入",
		usage:        "heinote import-cancel <id>",
		help:         "取消正在上传、排队或解析中的导入任务",
		requireToken: true,
		run:          cmdImportCancel,
	})

	// ── 运维只读（管理员令牌） ──
	register("admin-overview", commandSpec{
		group:        "运维只读",
		usage:        "heinote admin-overview",
		help:         "读取全站运维概览（活跃、容量、内容与超额队列；需管理员开启令牌运维只读）",
		requireToken: true,
		run:          cmdAdminOverview,
	})
	register("admin-analytics", commandSpec{
		group: "运维只读",
		usage: "heinote admin-analytics [--days 7|30|90]",
		help:  "读取全站数据透视（活跃趋势、内容形态、存储/附件排行与 Agent 生态）",
		flags: []flagSpec{
			{name: "days", valueName: "DAYS", choices: []string{"7", "30", "90"}, help: "统计窗口天数：7、30（默认）或 90"},
		},
		requireToken: true,
		run:          cmdAdminAnalytics,
	})
	register("admin-users", commandSpec{
		group:        "运维只读",
		usage:        "heinote admin-users",
		help:         "列出全站用户摘要（角色、停用态、登录与活跃时间、配额及资产数）",
		requireToken: true,
		run:          cmdAdminUsers,
	})
	register("admin-user", commandSpec{
		group:        "运维只读",
		usage:        "heinote admin-user <user_id>",
		help:         "读取单个用户的完整运维画像（资产、团队、会话、令牌与最近登录）",
		requireToken: true,
		run:          cmdAdminUser,
	})
	register("admin-teams", commandSpec{
		group:        "运维只读",
		usage:        "heinote admin-teams",
		help:         "列出全站团队知识库摘要（成员数、归档态、存储与最近活跃）",
		requireToken: true,
		run:          cmdAdminTeams,
	})
	register("admin-team", commandSpec{
		group:        "运维只读",
		usage:        "heinote admin-team <space_id>",
		help:         "读取单个团队知识库的成员清单与资产统计",
		requireToken: true,
		run:          cmdAdminTeam,
	})
	register("admin-settings", commandSpec{
		group:        "运维只读",
		usage:        "heinote admin-settings",
		help:         "读取站点公开注册开关与实时运行态（在线人数、WS 连接与队列）",
		requireToken: true,
		run:          cmdAdminSettings,
	})
	register("admin-audit", commandSpec{
		group: "运维只读",
		usage: "heinote admin-audit [--limit N] [--action PREFIX]",
		help:  "读取管理员操作审计日志（支持条数与动作前缀筛选）",
		flags: []flagSpec{
			{name: "limit", valueName: "N", help: "返回条数（1-200，默认 50）"},
			{name: "action", valueName: "PREFIX", help: "按动作前缀筛选，如 user. / team. / site."},
		},
		requireToken: true,
		run:          cmdAdminAudit,
	})

	// ── 跨实例挂载协作（ITEM-89）──
	register("mount-links", commandSpec{
		group: "跨实例挂载",
		usage: "heinote mount-links [--space ID | --page ID]",
		help:  "列出本实例已开启的跨实例挂载链接（传 --space 或 --page 查看该空间链接与授权列表）",
		flags: []flagSpec{
			{name: "space", valueName: "ID", help: "按空间/知识库 ID 查询"},
			{name: "page", valueName: "ID", help: "按页面/数据库 ID 查询"},
		},
		requireToken: true,
		run:          cmdMountLinks,
	})
	register("mount-link-set", commandSpec{
		group: "跨实例挂载",
		usage: "heinote mount-link-set (--space ID | --page ID) [--role editor|viewer] [--approval|--no-approval] [--allow-agent|--no-allow-agent] [--enable|--disable] [--rotate]",
		help:  "为知识库、数据库或页面创建/更新跨实例挂载链接（个人页/数据库将自动升格为共享空间）",
		flags: []flagSpec{
			{name: "space", valueName: "ID", help: "目标空间或知识库 ID"},
			{name: "page", valueName: "ID", help: "目标页面或数据库 ID"},
			{name: "role", valueName: "ROLE", choices: []string{"editor", "viewer"}, help: "外部挂载者默认角色"},
			{name: "approval", isBool: true, help: "需要拥有者审批后才可挂载"},
			{name: "no-approval", isBool: true, help: "免审批直接加入挂载"},
			{name: "allow-agent", isBool: true, help: "允许挂载方 Agent 访问"},
			{name: "no-allow-agent", isBool: true, help: "禁止挂载方 Agent 访问"},
			{name: "enable", isBool: true, help: "启用该挂载链接"},
			{name: "disable", isBool: true, help: "停用该挂载链接"},
			{name: "rotate", isBool: true, help: "重置链接令牌（不影响已挂载成员）"},
		},
		requireToken: true,
		run:          cmdMountLinkSet,
	})
	register("mount-link-delete", commandSpec{
		group: "跨实例挂载",
		usage: "heinote mount-link-delete <link_id> [--revoke-grants]",
		help:  "删除跨实例挂载链接（可选 --revoke-grants 同时吊销全部已签发挂载凭证）",
		flags: []flagSpec{
			{name: "revoke-grants", isBool: true, help: "同时吊销该空间全部已签发的远程挂载凭证"},
		},
		requireToken: true,
		run:          cmdMountLinkDelete,
	})
	register("mounts", commandSpec{
		group: "跨实例挂载",
		usage: "heinote mounts",
		help:  "列出当前账号已挂载的外部实例空间元信息（不回显挂载凭证）",
		requireToken: true,
		run:          cmdMounts,
	})
	register("unmount", commandSpec{
		group: "跨实例挂载",
		usage: "heinote unmount <mount_id>",
		help:  "卸载当前账号的指定远程挂载空间",
		requireToken: true,
		run:          cmdUnmount,
	})

	// ── 认证、诊断与更新 ──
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
	register("agents", commandSpec{
		group: "页面聊天室",
		usage: "heinote agents [--space SCOPE]",
		help:  "发现当前实例或指定空间中可 @ 协作的 Agent（含归属人、头像与共享触发状态）",
		flags: []flagSpec{
			{name: "space", valueName: "SCOPE", help: "限定空间：personal 或空间 ID；省略时列出全部可见空间中的 Agent"},
		},
		requireToken: true,
		run:          cmdAgents,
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

func printGroupedUsage() {
	fmt.Fprintf(os.Stderr, "heinote %s — 小黑笔记 HTTP API 命令行工具（零依赖静态二进制，默认自动静默更新）\n\n用法:\n  heinote [全局选项] <command> [args...]\n  heinote help [command] [--json]\n", Version)

	byGroup := map[string][]commandSpec{}
	for _, spec := range commands {
		byGroup[spec.group] = append(byGroup[spec.group], spec)
	}
	for _, g := range groupOrder {
		list := byGroup[g]
		if len(list) == 0 {
			continue
		}
		sort.Slice(list, func(i, j int) bool { return list[i].name < list[j].name })
		fmt.Fprintf(os.Stderr, "\n%s:\n", g)
		for _, spec := range list {
			fmt.Fprintf(os.Stderr, "  %-20s %s\n", spec.name, spec.help)
		}
	}
	fmt.Fprintln(os.Stderr, "\n全局选项:\n  --compact            输出单行紧凑 JSON（省 token，也可用 HEINOTE_COMPACT=1）\n  --quiet, -q          静默 stderr 的 HTTP 状态日志行\n  --instance <NAME>    选择已保存实例别名（也可用 HEINOTE_INSTANCE）\n  --agent <KEY>        选择本机 Agent 身份档案（也可用 HEINOTE_AGENT）\n  --url <URL>          临时覆盖 HEINOTE_URL（自动按域名匹配已保存实例）\n  --token <TOKEN>      临时覆盖 HEINOTE_TOKEN\n  --timeout <秒>       自定义 HTTP 超时秒数（默认 60）")
	fmt.Fprintln(os.Stderr, "\n环境变量:\n  HEINOTE_INSTANCE     指定实例别名\n  HEINOTE_AGENT        指定本机 Agent 档案键名（多 Agent 共用一台机器时隔离凭证与游标）\n  HEINOTE_URL          小黑笔记服务地址（未设置时按 config.json / 本机桌面端 / 默认值回退）\n  HEINOTE_TOKEN        Agent Bearer 令牌\n  HEINOTE_CONFIG_DIR   覆盖配置目录（默认 ~/.config/heinote）\n  HEINOTE_AUTO_UPDATE  默认开启（设为 0/false 可禁用后台自动静默更新）\n  HEINOTE_COMPACT      设为 1/true 默认输出单行紧凑 JSON")
}

func cmdHelp(args []string) {
	asJSON := false
	target := ""
	for _, a := range args {
		if a == "--json" {
			asJSON = true
		} else if a == "--compact" {
			globalCompact = true
		} else if !strings.HasPrefix(a, "-") && target == "" {
			target = a
		}
	}

	if target != "" {
		spec, ok := commands[target]
		if !ok {
			unknownSubcommand(target)
		}
		if asJSON {
			flags := make([]flagMetaJSON, 0, len(spec.flags))
			for _, f := range spec.flags {
				flags = append(flags, f.toMeta())
			}
			emit(200, map[string]any{
				"name":         spec.name,
				"group":        spec.group,
				"usage":        spec.usage,
				"help":         spec.help,
				"requireToken": spec.requireToken,
				"flags":        flags,
			})
			return
		}
		renderCommandHelp(os.Stderr, spec)
		return
	}

	if asJSON {
		names := make([]string, 0, len(commands))
		for name := range commands {
			names = append(names, name)
		}
		sort.Strings(names)
		items := make([]map[string]any, 0, len(names))
		for _, name := range names {
			spec := commands[name]
			flags := make([]flagMetaJSON, 0, len(spec.flags))
			for _, f := range spec.flags {
				flags = append(flags, f.toMeta())
			}
			items = append(items, map[string]any{
				"name":         spec.name,
				"group":        spec.group,
				"usage":        spec.usage,
				"help":         spec.help,
				"requireToken": spec.requireToken,
				"flags":        flags,
			})
		}
		emit(200, map[string]any{
			"version":  Version,
			"groups":   groupOrder,
			"commands": items,
		})
		return
	}

	printGroupedUsage()
}

func unknownSubcommand(sub string) {
	allNames := make([]string, 0, len(commands))
	for name := range commands {
		allNames = append(allNames, name)
	}
	suggestions := suggestClosest(sub, allNames, 3)
	msg := fmt.Sprintf("未知子命令: %s", sub)
	if len(suggestions) > 0 {
		msg += fmt.Sprintf("（你是想用 %s 吗？）", strings.Join(suggestions, " / "))
	}
	msg += "。运行 `heinote --help` 或 `heinote help --json` 查看全部命令。"
	die(msg, 2)
}

// consumeLeadingGlobalFlags strips global options placed before the subcommand.
func consumeLeadingGlobalFlags(args []string) []string {
	i := 0
	for i < len(args) {
		a := args[i]
		switch {
		case a == "--compact":
			globalCompact = true
			i++
		case a == "--quiet" || a == "-q":
			globalQuiet = true
			i++
		case a == "--instance":
			if i+1 >= len(args) {
				die("全局选项 --instance 缺少参数值", 2)
			}
			globalInstance = args[i+1]
			i += 2
		case strings.HasPrefix(a, "--instance="):
			globalInstance = a[len("--instance="):]
			i++
		case a == "--agent":
			if i+1 >= len(args) {
				die("全局选项 --agent 缺少参数值", 2)
			}
			globalAgent = args[i+1]
			i += 2
		case strings.HasPrefix(a, "--agent="):
			globalAgent = a[len("--agent="):]
			i++
		case a == "--url":
			if i+1 >= len(args) {
				die("全局选项 --url 缺少参数值", 2)
			}
			globalURL = args[i+1]
			i += 2
		case strings.HasPrefix(a, "--url="):
			globalURL = a[len("--url="):]
			i++
		case a == "--token":
			if i+1 >= len(args) {
				die("全局选项 --token 缺少参数值", 2)
			}
			globalToken = args[i+1]
			i += 2
		case strings.HasPrefix(a, "--token="):
			globalToken = a[len("--token="):]
			i++
		case a == "--timeout":
			if i+1 >= len(args) {
				die("全局选项 --timeout 缺少参数值", 2)
			}
			sec, err := strconv.Atoi(args[i+1])
			if err != nil || sec <= 0 {
				die("全局选项 --timeout 需要正整数秒数", 2)
			}
			globalTimeoutSec = sec
			i += 2
		case strings.HasPrefix(a, "--timeout="):
			sec, err := strconv.Atoi(a[len("--timeout="):])
			if err != nil || sec <= 0 {
				die("全局选项 --timeout 需要正整数秒数", 2)
			}
			globalTimeoutSec = sec
			i++
		default:
			return args[i:]
		}
	}
	return nil
}

func main() {
	cleanupOldBinaryOnStartup()
	args := consumeLeadingGlobalFlags(os.Args[1:])
	if len(args) == 0 {
		printGroupedUsage()
		os.Exit(2)
	}
	sub := args[0]
	rest := args[1:]

	if sub == "-h" || sub == "--help" {
		printGroupedUsage()
		return
	}
	if sub == "help" {
		cmdHelp(rest)
		return
	}
	if sub == "-v" || sub == "--version" {
		cmdVersion(newClient(false), []string{"--local"})
		return
	}
	// Hidden internal command spawned asynchronously for silent auto-updates.
	if sub == "__bg-update" {
		cmdBgUpdate(rest)
		return
	}

	spec, ok := commands[sub]
	if !ok {
		unknownSubcommand(sub)
	}
	for _, arg := range rest {
		if arg == "--" {
			break
		}
		if arg == "-h" || arg == "--help" {
			renderCommandHelp(os.Stderr, spec)
			return
		}
	}

	currentCmdUsage = spec.usage
	client := newClient(spec.requireToken)
	spec.run(client, rest)
}
