package main

func registerMemoCommands() {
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
}

func registerTodoCommands() {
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
}

func registerFileAndImportCommands() {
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
		usage: "heinote import <folder|obsidian|notion|onenote> <path> [--mode auto|canvas|document] [--parent-id P] [--space-id S] [--title T] [--concurrency N] [--part-size BYTES] [--resume-id ID] [--no-wait]",
		help:  "分片并发导入本地文件夹（.md/.txt/.html/代码等）、Obsidian/Notion 目录或 zip，以及 OneNote .onepkg/.one/笔记本目录（支持断点续传）",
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
}

func registerAdminCommands() {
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
}
