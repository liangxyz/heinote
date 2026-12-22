package main

func registerPageReadCommands() {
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
	register("raw", commandSpec{
		group: "页面与搜索",
		usage: "heinote raw <id> [--out PATH]",
		help:  "导出源码/配置/纯文本或 Typst 页面的原文件内容（不含 Markdown 包装）",
		flags: []flagSpec{
			{name: "out", valueName: "PATH", help: "写入本地文件或目录（传目录时自动采用原文件名）；省略时输出到 stdout"},
		},
		requireToken: true,
		run:          cmdRaw,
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
}

func registerPageWriteCommands() {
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
			{name: "kind", valueName: "KIND", choices: []string{"document", "app", "canvas", "typst", "slides"}, help: "页面类型"},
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
}

func registerPageManageCommands() {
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
}

func registerAppCoreCommands() {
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
}

func registerAppRuntimeCommands() {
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
}
