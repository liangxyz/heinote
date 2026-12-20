package main

func registerDatabaseCommands() {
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
}

func registerChatCommands() {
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
}

func registerEventCommands() {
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
}

func registerMountCommands() {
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
		group:        "跨实例挂载",
		usage:        "heinote mounts",
		help:         "列出当前账号已挂载的外部实例空间元信息（不回显挂载凭证）",
		requireToken: true,
		run:          cmdMounts,
	})
	register("unmount", commandSpec{
		group:        "跨实例挂载",
		usage:        "heinote unmount <mount_id>",
		help:         "卸载当前账号的指定远程挂载空间",
		requireToken: true,
		run:          cmdUnmount,
	})
}
