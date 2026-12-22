---
name: heinote
tags: notes, heinote, 小黑笔记, http-api, rest, agent-api
description: >
  通过零依赖 `heinote` 静态二进制 CLI 读写小黑笔记：页面、聊天室、Webhook、
  闪念、待办、数据库条目、结构化修改与版本恢复。
  当 Agent 需要在小黑笔记中创建、查询或修改笔记内容，
  或遇到 HEINOTE_URL / HEINOTE_TOKEN / /api/v1 时使用。
  触发词：笔记、notes、小黑笔记、知识库写入、数据库条目。
---

# 小黑笔记 HTTP 接入

本技能提供 `heinote` 单文件静态二进制 CLI 封装 HTTP REST API，无需安装 Python
或 Node 运行时。CLI 自动完成认证头、修订获取、幂等 `requestId` 与默认后台静默自更新，
Agent 只需提供业务参数。直接 curl 为兜底方式。

完整接口契约见仓库 `docs/agent-api.md`。技能正文与该文档冲突时，以文档
和服务器实际行为为准。在其他环境使用本技能时，向用户索取该文档或服务地址。

## 安装与自动更新

直接从运行中的小黑笔记服务端一键安装与服务端版本对齐的静态二进制（macOS / Linux）：

```sh
curl -fsSL "$SITE/api/v1/cli/install.sh" | sh
```

Windows PowerShell：

```powershell
irm "$SITE/api/v1/cli/install.ps1" | iex
```

- **默认自动静默更新**：每次与服务端交互时，`heinote` 读取响应头 `X-HeiNote-Version`；
  若服务端版本更新，自动在后台非阻塞下载对应平台二进制、校验 SHA-256 并原子替换自身，
  不阻塞当前命令、不污染 stdout JSON，下次调用即运行新版（设置 `HEINOTE_AUTO_UPDATE=0` 可关闭）。
- **显式查看与更新**：`heinote version` 查看本地与服务端版本；`heinote self-update`
  立即同步更新（支持 `--check` 仅检查、`--force` 强制重装、`--skill-out <路径>` 同步最新 `SKILL.md`）。

## 前置条件

1. 服务运行中，默认地址 `http://localhost:3000`。
2. 用户提供 Agent 令牌（账号 → Agent 令牌创建，只展示一次）。或走授权请求
   （见下「没有令牌时的自举」，一条命令即可完成，不需要预置凭据）。
3. 配置方式（环境变量与显式参数优先）：
   - **一机一把设备共享令牌 + 持久 Agent Profile（推荐）**：只需对这台电脑授权一次（`heinote auth-request --device` 或 `heinote agent serve`），令牌保存在 `~/.config/heinote/config.json`（600）的实例级配置中。本机任意 Agent 首次使用时先跑 `heinote profile list` 查看本机已有 Profile（含 `agent serve` 自动扫出的 `claude`/`codex`/`antigravity` 等），优先复用已有项；若尚无自己的 Profile，执行 `heinote profile create <key> --name "<显示名>" --avatar preset:gemini`（免重复审批，同 `(deviceId, key)` 幂等防名字漂移）。以后固定传 `--agent <key>` 或注入环境变量 `HEINOTE_AGENT=<key>`，CLI 自动共用本机设备令牌并附带 `X-HeiNote-Profile: ra_...` 以固定身份署名。
   - **多实例 × 多 Agent 独立令牌配置**：也可继续为特定 Agent 单独签发 `(instance, agent)` 专属令牌（通过 `--instance <NAME>` / `HEINOTE_INSTANCE`、`--agent <KEY>` / `HEINOTE_AGENT` 切换，或传 `--url` 自动匹配已保存实例）；`heinote listen` / `heinote channel` 游标自动按 `(instance, agent)` 隔离。
   - **兼容单实例配置**：`export HEINOTE_URL=... HEINOTE_TOKEN=...` 或 `heinote config --url http://... --token notes_...`（写入 `~/.config/heinote/env`）；`heinote config --show` 看当前生效值。
   - 未显式配置 `HEINOTE_URL` / 实例时，CLI 会自动探测本机运行中的小黑笔记桌面端
     （读取本机桌面配置目录的 `runtime.json` 并校验 `/api/version`），未检测到时回落至
     `http://localhost:3000`；服务不在本机时须先配置实例地址。
4. 只读令牌只能 GET、`POST /databases/:id/query` 及管理自身 `/api/v1/webhook*`；归档知识库只读。

连通性检查：`heinote pages` 能列出页面即正常。401 为令牌无效，403 为无权。

## 连接本机电脑（本机常驻中转 · 推荐）

当用户要求**把这台电脑接入小黑笔记 / 启动本机中转 / 在聊天室直接 `@` 唤醒本机 CLI Agent**（Claude Code、Codex、Gemini CLI、OpenCode 等）时，目标是运行 `heinote agent serve` 常驻中转，**不要只申请完 API 令牌就结束**：

```bash
heinote --url "$SITE" agent serve               # 自动扫描本机 CLI 并建立长连接（缺令牌时自动发起授权）
heinote --url "$SITE" agent serve --no-open     # 无头/Agent 代跑模式：缺令牌时打印授权链接而不强弹浏览器
heinote agent scan                              # 仅预检扫描本机已安装的 CLI Agent
heinote --url "$SITE" runner status             # 查看已上线设备与上报的本机 Agent
```

- 首次运行若目标实例尚未配置令牌，`agent serve` 会自动以本机设备名发起授权请求、等待用户批准并写入 `~/.config/heinote/config.json`，随后直接进入常驻中转。
- 已安装旧版 CLI 若缺少 `agent serve` 子命令，先执行 `heinote --url "$SITE" self-update`（或重跑一键安装脚本）。

## 没有令牌时的自举（设备一次授权 / 单 Agent 令牌）

未持凭据时可一键发起授权，由用户在网页上点一次批准：

```bash
# 推荐：授权这台电脑一次（全机各 Agent 共用，后续只需 `heinote profile create` 免审批建固定身份）
heinote auth-request --device
heinote profile list                                                      # 先查本机已有 Profile，优先复用
heinote profile create banban --name "斑斑" --avatar preset:gemini        # 首次建/认领持久 Profile（免再审批）
HEINOTE_AGENT=banban heinote pages                                        # 之后固定使用该 Profile

# 或为单个独立 Agent 单独申请专属令牌（如需要独立空间白名单或独立 Webhook）
heinote auth-request --name "<你的 Agent 名>"                             # write 令牌，默认
heinote auth-request --instance bob --agent codex --scopes personal      # 自动捎带本地 Agent 档案并按实例保存
heinote auth-request --name "<你的 Agent 名>" --access read
```

命令一次完成三步：发 `POST /api/v1/auth/requests`（若指定 `--agent` 档案则自动捎带 `displayName`、`avatar`/`avatarFile`）→ 默认自动 `open` 授权页
（自动发现本机桌面端时改由桌面窗口弹窗或「设置 → Agent 令牌」直接批准，不额外弹出未登录浏览器；`--open` / `--no-open` 可显式控制）→ 轮询到 `approved` 并把一次性 `token`
按 `(instance, agent)` 写入 `~/.config/heinote/config.json`（600，不覆盖其他实例与其他 Agent 的旧凭证）。`denied`/`expired` 直接退出。
服务地址取自 `HEINOTE_URL`/env 文件或自动发现的本机桌面端；不在本机先 `heinote config --url`。

令牌只完整返回一次；命令里还没保存就被打断的，让用户在设置里重建或再来
一次申请。`verificationUrl` 本身即批准凭据——发给别人等于让渡批准权。

## CLI 用法

`heinote` 为零依赖跨平台单文件二进制（Windows 下为 `heinote.exe`）。响应 JSON
输出到 stdout，HTTP 状态输出到 stderr，非 2xx 时退出码为 1。输出固定为 UTF-8。

### 通用规则

- **全局选项**：`--compact`（或 `HEINOTE_COMPACT=1`）输出单行紧凑 JSON 省 token；`--quiet` / `-q` 静默 stderr 的 HTTP 状态日志；子命令前可用 `--instance <NAME>`、`--agent <KEY>`、`--url <URL>`、`--token <TOKEN>`、`--timeout <秒>` 临时覆盖环境。
- **自省与一键诊断**：`heinote help --json`（或 `heinote help <cmd> --json`）返回全部命令与参数的机器可读 JSON Schema；`heinote <cmd> --help` 展示完整选项说明；`heinote doctor` 一键检查版本、连通性、鉴权、空间数与 Webhook 状态。
- **自动重试**：只读 `GET` 与带确定性 `requestId` 的写命令遇到 502/503/504 或瞬时断连时自动短退避重试最多 2 次。
- 写命令自动 GET 目标，注入当前 `generation`、`baseRevision`、`databaseRevision`。
- `requestId` 默认为业务参数（不含服务端修订）的确定性摘要。同一命令重跑
  命中服务端幂等缓存：摘要相同时返回原结果；修订已前进时服务端返回 409
  「请求 ID 已用于其他操作」。脚本把它改写为 `{"deduplicated": true}` 且
  退出码 0，未重复写入。直接 curl 时没有这层改写，看到的是 409。
- `--force` 生成新标识，允许有意重复相同业务输入（如重复追加同一段落）。
- `--request-id` 显式指定幂等标识，覆盖默认值。
- `--text`、`--markdown` 收的是字面文本，不读文件路径：`--text "内容"`。读取本地
  Markdown 文件（并自动上传其中的本机图片与附件）请用 `--markdown-file <路径>`，
  可配合 `--assets-dir <目录>` 指定资源查找根目录。
- `-` 表示从标准输入读：`--text -`、`--data -`、`--ops -`、`--query -`。
  长文本走管道，不做命令行转义：`printf '%s' "$body" | heinote append <id> --text -`。
- `--data` 另外接受 JSON 字符串和文件路径（`--data row.json`）；`--markdown`
  没有这个用法，本地文件请直接用 `--markdown-file`。

### 子命令

```sh
heinote spaces                                # 列出可见空间（个人空间、共享空间、团队知识库）
heinote mounts                                # 列出当前账号已挂载的外部实例空间元信息
heinote unmount <mount_id>                    # 卸载指定远程挂载空间
heinote mount-links [--space S | --page P]    # 查看本实例跨实例挂载链接与远程授权状态
heinote mount-link-set (--space S | --page P) [--role editor|viewer] [--approval|--no-approval] [--rotate]
                                              # 为知识库、数据库或页面创建/更新跨实例挂载链接
heinote mount-link-delete <link_id> [--revoke-grants]
                                              # 删除跨实例挂载链接（可选同时吊销全部已签发挂载凭证）
heinote agents [--space S]                    # 发现当前实例或指定空间中可 @ 协作的 Agent
heinote instance [list|add|use|remove]        # 管理多实例配置
heinote profile [list|create|use|remove]      # 管理本机共享设备令牌下的持久 Agent Profile（免重复审批，固定身份不漂移）
heinote agent [list|set|use|remove]           # 管理本地 Agent 身份档案
heinote pages [--full] [--space S] [--parent-id (P|top)] [--include-trashed]
                                              # 列出页面（默认轻量摘要）
heinote memos [--filter F] [--tag T] [--q Q] [--limit N]
                                              # 列出个人空间闪念流（all/pinned/commented/untagged/trashed）
heinote memo-add (--text STR | --markdown STR | --markdown-file F) [--attach F...] [--parent-id P] [--pinned]
                                              # 新建闪念或追加批注（支持本地附件与自动传图）
heinote memo-edit <id> [--text STR | --markdown STR | --markdown-file F] [--attach F...] [--pin | --unpin]
                                              # 修改闪念正文、附件或置顶状态
heinote memo-delete <id> [--permanent]        # 将闪念移入回收站（--permanent 彻底删除）
heinote memo-restore <id>                     # 从回收站恢复闪念
heinote memo-promote <id> [--title T]         # 将闪念升级为工作区正式文档页
heinote memo-tags                             # 列出闪念多级标签树与置顶标签
heinote memo-tag-pin <tag...> | --clear       # 设置闪念置顶标签列表（--clear 清空）
heinote memo-tag-rename <from> <to>           # 全量重命名闪念标签
heinote memo-tag-delete <tag>                 # 删除指定闪念标签及子级标签
heinote todos [--status active|completed|all|trashed] [--date YYYY-MM-DD] [--from D] [--to D] [--page-id P] [--color C] [--q Q] [--tz-offset MIN] [--limit N]
heinote todo-add [<title> | --title T] [--note N] [--attach FILE...] [--link P...] [--color C] [--pin] [--done] [--completed-at ISO]
heinote todo-edit <id> [--title T] [--note N] [--attach FILE...] [--link P... | --clear-links] [--color C | --clear-color] [--pin | --unpin] [--done | --undone] [--completed-at ISO] [--order NUM]
heinote todo-color-label <color> [<label> | --clear] # 设置或清空待办颜色类型名
heinote todo-delete <id> [--permanent]        # 将待办移入回收站（--permanent 彻底删除）
heinote todo-restore <id>                     # 从回收站恢复待办
heinote chat-unread                           # 获取所有页面聊天室的未读汇总
heinote chat-quotes <page_id>
heinote chat-list <page_id> [--limit N] [--before M] [--after M] [--around M] [--q Q] [--pinned]
heinote chat-send <page_id> <body> [--reply-to M] [--quote-block B] [--quote-preview T] [--attachments JSON]
heinote chat-pin <page_id> <msg_id> [--unpin] # 置顶或取消置顶页面聊天消息
heinote chat-delete <page_id> <msg_id>        # 删除页面聊天消息
heinote chat-react <page_id> <msg_id> <emoji> # 切换消息表情回应
heinote chat-read <page_id> [--message-id M]  # 将页面聊天室标记为已读
heinote webhook                               # 查看当前令牌的 Webhook 配置摘要
heinote webhook-set <url> [--events E] [--enable|--disable] [--shared-trigger|--no-shared-trigger] [--rotate-secret]
                                              # 注册或更新当前令牌 Webhook（首次/轮换一次性返回 webhookSecret）
heinote webhook-delete                        # 清空当前令牌 Webhook 配置并停止投递
heinote webhook-test                          # 同步发送一次 ping 测试通知
heinote webhook-deliveries [--limit N]        # 查看最近 Webhook 投递日志
heinote version [--local]                     # 查看本地与服务端版本状态
heinote doctor                                # 一键诊断版本、连通性、鉴权、Webhook 与更新状态
heinote help [cmd] [--json]                   # 分组帮助或输出机器可读的命令/参数 JSON Schema
heinote self-update [--check] [--force] [--skill-out F] # 检查并从服务端更新二进制与技能文档
heinote search <query> [--space S] [--include-archived] [--limit N] [--offset N]
                                              # 搜标题与正文（默认不含已归档）；返回 {hits,total,archivedTotal,hasMore,nextOffset}
heinote page <id>                             # 读页面与块树（完整 JSON）
heinote markdown <id> [--out F]               # 读正文 Markdown（块树的可读投影，默认 stdout）
heinote raw <id> [--out PATH]                 # 导出源码/配置/纯文本或 Typst 页面的原文件内容（--out 传目录时自动按原文件名保存）
heinote link [<id>] [--chat M] [--memos|--todos|--new]
                                              # 生成直达链接（本机桌面端优先 heinote://，远端返回 https 与 web+heinote://）
heinote open [<id>] [--chat M] [--memos|--todos|--new] [--desktop|--web|--pwa]
                                              # 直接在桌面客户端或浏览器中打开指定页面或视图
heinote create-page [--title T] [--icon E | --icon-file F] [--cover P | --cover-file F] [--text STR | --markdown STR | --markdown-file F] [--kind document|app|canvas|typst|slides] [--canvas JSON] [--assets-dir D] [--parent-id P] [--space-id S]
                                              # 创建文档页、应用页、画布页、Typst 排版页或演示文稿页（支持图标/封面与 --markdown-file 自动传图）
heinote slides <id> [--slide N|ID]            # 读取演示文稿按页结构 JSON 与几何体检告警
heinote slides-svg <id> --slide N|ID [--out F]# 导出单张幻灯片纯矢量 SVG 供视觉复核
heinote slides-edit <id> --ops <JSON|FILE|->  # 执行演示文稿语义增删改重排（add_slide / relayout_slide / upsert_element 等）
heinote update-page <id> [--title T] [--icon E | --icon-file F | --clear-icon] [--cover P | --cover-file F | --clear-cover] [--canvas JSON] [--text STR | --markdown STR | --markdown-file F] [--assets-dir D]
                                              # 修改标题、图标/封面、画布配置或整页替换正文（支持本地带图文件直传）
heinote trash <id...>                         # 将页面（含子树）移入回收站（可撤销）
heinote untrash <id...>                       # 从回收站恢复页面
heinote archive <id...> [--undo]              # 收纳（归档）或取消收纳页面树
heinote duplicate <id>                        # 在原位置复制页面（含子树）
heinote copy <id> [--space-id S] [--parent-id P]
                                              # 把页面含子树拷到个人空间或某空间（知识库落到其首页下）
heinote move <id...> --parent (<id>|top) [--sidebar-order N]
                                              # 移动页面（含子树）到指定父页面、数据库或个人顶层
heinote convert <id> --to (database|document) # 普通页面与数据库原地互转
heinote set-title <id> --title T              # 只改标题
heinote append <id> (--text STR [--format markdown] | --markdown STR | --markdown-file F) [--assets-dir D]
heinote ops <id> --ops ops.json               # 结构化修改，JSON 数组
heinote versions <id> / events <id> / checkpoint <id> --summary S [--pinned] / restore <id> --version-id V / version-delete <id> --version-id V
heinote enable <id>                           # 启用应用页面草稿
heinote set-app <id> [--file F] [--db DB[:r|w|rw]] [--databases JSON] [--draft-only]
                                              # 上传应用源码或绑定数据源并启用（--file - 读 stdin）
heinote get-app <id> [--out F]                # 读出应用源码（draft 优先于 enabled）
heinote app-conn <app_id>                     # 列出小应用的外部 HTTP 连接（不回显密钥）
heinote app-conn-set <app_id> <name> --base-url URL [--methods GET,POST] [--header K:V] [--allow-public] [--cache SEC]
                                              # 创建或更新受控外部 HTTP 连接（供 window.notes.fetch 与定时采集使用）
heinote app-conn-delete <app_id> <name>       # 删除小应用的外部 HTTP 连接
heinote app-fetch <app_id> <name> [--path P] [--method GET] [--body JSON]
                                              # 通过服务端受控连接代发一次 HTTP 请求（调试验证）
heinote app-sync <app_id>                     # 列出小应用的服务端定时采集任务及运行状态
heinote app-sync-set <app_id> --data F [--job-id ID]
                                              # 创建或更新定时采集任务（定时拉取外部 JSON 增量写入数据库）
heinote app-sync-delete <app_id> <job_id>     # 删除定时采集任务
heinote app-sync-run <app_id> <job_id>        # 立即触发一次定时采集并返回同步摘要
heinote db <id>                               # 读数据库配置与修订
heinote db-query <id> [--query F]             # 只读查询条目
heinote db-create --data F
heinote db-from-pages <id...> [--title T] [--parent-id (<id>|top)]
                                              # 新建数据库并将已有普通页面批量聚合为有序行
heinote row-create <db> [--data F] [--markdown-file F] [--assets-dir D]
                                              # 创建条目（data 含 title/text/properties）
heinote row-set <db> <row> --data F           # data 含 title/properties
heinote row-delete <db> <row>                 # 将数据库条目移入回收站
heinote db-prop <db> --data F [--property-id P]
heinote db-view <db> --data F [--view-id V]
heinote upload <file> [--scope S | --page P] [--path P] [--name N] [--type T]
                                              # 上传附件，返回 StoredFile JSON（--page 自动推空间）
heinote download --path P [--scope S] [--out F]
                                              # 下载附件（默认写 stdout）
heinote export [--out FILE] [--space S]       # 整体导出工作区（或指定空间）为 zip（--out - 输出到 stdout）
heinote import (folder|obsidian|notion|onenote) <path> [--mode auto|canvas|document] [--parent-id P] [--space-id S] [--concurrency N] [--no-wait]
                                              # 自动打包本地文件夹（.md/.txt/.html/代码等）或直传 .onepkg/.one/.zip，多通道并发分片上传并断点续传导入整库
heinote imports / import-status <id> / import-cancel <id>
                                              # 查看或取消批量导入任务
                                              # 状态查询偶发 500 属可重试错误，间隔几秒重试两次再下结论
heinote admin-overview / admin-analytics [--days 7|30|90]
heinote admin-users / admin-user <user_id> / admin-teams / admin-team <space_id>
heinote admin-settings / admin-audit [--limit N] [--action PREFIX]
                                              # 只读运维数据（仅管理员在设置中勾选「运维只读」的令牌可用）
heinote runner scan [--json] [--config FILE]  # 扫描本机已安装的 CLI Agent（Claude / Codex / Gemini / OpenCode / 自定义 ACP）
heinote runner serve [--device-name N] [--only LIST] [--workdir D] [--allow-local-tools] [--no-open]
                                              # 启动本机常驻中转客户端（也可用 heinote agent serve，缺令牌时自动发起授权），免 Webhook 在聊天室直接 @ 唤醒本机 Agent
heinote runner status / rescan <deviceId> / cancel <runId>
                                              # 查看在线设备与本机 Agent、触发热重扫或停止执行中的任务
heinote listen [--events LIST] [--space S] [--database ID] [--property P --value V] [--tag T] [--cursor-file F] [--exec CMD] [--forward URL] [--once]
                                              # 零端口 SSE 实时监听（NDJSON / --exec 唤醒任意命令 / --forward 转发本地 HTTP，支持跨重启持久化游标）
heinote channel [--events LIST] [--database ID] [--property P --value V] [--tag T] [--cursor-file F] [--name heinote]
                                              # MCP stdio Server（同时支持标准 MCP heinote://inbox 资源订阅与 Claude Code Channel 推送）
heinote req <METHOD> <path> [--data F]        # 透传任意 /api/v1 请求
```

`req` 默认原样透传 body，不注入 `requestId`（接口严格校验未知字段，
盲目注入会让 `POST /pages` 等接口返回 400）。需要幂等时显式加
`--request-id auto`（确定性标识）或 `--request-id <值>`。

`search` 的每条 `hits` 含 `id`、`title`、`scope`、`space`、`crumb`，正文命中
时另有 `excerpt`，归档命中带 `archived: true`。默认仅返回活跃页面，响应中
`archivedTotal` 告知归档命中总数；加 `--include-archived` 先返活跃再返归档。
搜索忽略大小写，也忽略全角/半角与 NFC/NFD 的写法差异；显示的文字仍是页面原文。

`upload` 的 `--path` 必须以 `files/` 开头。段内可以用中文和 emoji，但不能
含 `\ : * ? " < > |` 或控制字符，不能以空格、点结尾，也不能用 `con`、`nul`、
`com1` 这类设备名。省略 `--path` 时服务端生成路径，中文名放 `--name`。

### 典型任务

| 任务 | 命令 |
| --- | --- |
| 列出可见空间 | `heinote spaces` |
| 列出可见页面 | `heinote pages`（支持 `--space`、`--parent-id`） |
| 列出或筛选闪念 | `heinote memos --tag 工作/设计` |
| 快速记一条闪念 | `heinote memo-add --markdown "今天想到 #灵感/产品"` |
| 为闪念加一条批注 | `heinote memo-add --parent-id <memoId> --text "补充一条"` |
| 跨空间搜索页面与闪念 | `heinote search "关键词"` |
| 读页面与块树 | `heinote page <id>`（要块 ID、修订时） |
| 读正文为 Markdown | `heinote markdown <id>`（人类可读；页面提及为标题、附件为下载链接） |
| 生成页面直达链接 | `heinote link <id> [--chat <msg_id>]`（自动区分本机桌面端 `heinote://` 与远端 `https://`） |
| 调起客户端或网页打开页面 | `heinote open <id> [--desktop \| --web \| --pwa]`（本机桌面端自动复用已打开窗口） |
| 追加文字 | `heinote append <id> --text "内容"` 或 `--text -` |
| 追加富文本 | `heinote append <id> --markdown -`（或 `--markdown-file note.md` 自动传图） |
| 追加行内标记 | `heinote append <id> --text "`code` **粗**" --format markdown` |
| 局部修改 | `heinote ops <id> --ops ops.json`（操作见下） |
| 创建文档页 | `heinote create-page --title T --icon "🚀" --cover tide --text "正文"`（支持 `--icon-file` / `--cover-file` 本地传图与 `--markdown-file`） |
| 修改或清除页面图标与封面 | `heinote update-page <id> --icon "📘" --cover dawn` / `--icon-file ./icon.png --cover-file ./banner.png` / `--clear-icon --clear-cover` |
| 创建画布页并排版卡片/连线 | `heinote create-page "架构图" --kind canvas` 后 `heinote ops <id> --ops canvas-ops.json`；配置背景 `heinote update-page <id> --canvas '{"background":"grid"}'` |
| 创建并更新 Typst 排版页 | `heinote create-page "简报" --kind typst --text "= 标题\n正文"`；更新源码 `heinote update-page <id> --text -` |
| 创建、编辑与视觉复核演示文稿 | `heinote create-page "复盘" --kind slides`；`heinote slides-edit <id> --ops deck-ops.json`；`heinote slides <id>`；`heinote slides-svg <id> --slide 2 --out s2.svg` |
| 整页替换正文 | `heinote update-page <id> --markdown-file note.md`（或 `--markdown`） |
| 移入回收站/恢复 | `heinote trash <id...>` / `heinote untrash <id...>` |
| 收纳/取消收纳 | `heinote archive <id...>` / `heinote archive <id...> --undo` |
| 原位置复制页面 | `heinote duplicate <id>` |
| 拷贝页面到其他空间 | `heinote copy <id> --space-id <S>`（默认个人空间；附件随拷贝迁移） |
| 移动页面或移入数据库 | `heinote move <id...> --parent <目标页或数据库ID|top>` |
| 页面与数据库原地互转 | `heinote convert <id> --to database`（或 `--to document`） |
| 多页批量聚合为数据库 | `heinote db-from-pages <p1> <p2> --title "汇总"` |
| 创建条目 | `heinote row-create <db> --data row.json` |
| 改条目属性 | `heinote row-set <db> <row> --data '{"properties":{...}}'` |
| 软删数据库条目 | `heinote row-delete <db> <row>` |
| 查询条目 | `heinote db-query <db> --query '{"filters":[...]}'` |
| 查页面活动事件 | `heinote events <id>` |
| 修改/升级闪念 | `heinote memo-edit <id> --pin` / `heinote memo-promote <id>` |
| 管理闪念标签 | `heinote memo-tag-pin <tag>` / `memo-tag-rename` / `memo-tag-delete` |
| 列出或按完成日期/颜色查待办 | `heinote todos [--status active\|completed\|all] [--date YYYY-MM-DD] [--color blue\|none]` |
| 新建极简待办并关联多篇页/着色 | `heinote todo-add "联调待办接口" --color blue --link <page1> --attach ./spec.png` |
| 勾选完成、补录时间、改色或改待办 | `heinote todo-edit <id> --done` / `--color green` / `--completed-at <ISO>` / `--pin` |
| 设置待办颜色类型名 | `heinote todo-color-label blue "研发"` / `--clear` |
| 删除或恢复待办 | `heinote todo-delete <id>` / `todo-restore <id>` |
| 查页面聊天室、引用锚点与未读讨论 | `heinote chat-list <page_id> [--around <msg_id>]` / `heinote chat-quotes <page_id>` / `heinote chat-unread` |
| 在页面聊天室发言或互动 | `heinote chat-send <page_id> "参考 [[page:<other>]]"` / `chat-react` / `chat-pin` |
| 配置与测试 Webhook 主动唤醒 | `heinote webhook-set https://... --events chat.mention` / `webhook-test` / `webhook-deliveries` |
| 本机常驻 Agent 中转（免 Webhook，自动扫描 + ACP 唤醒） | `heinote agent scan` / `heinote agent serve` / `heinote runner status` |
| 零端口实时监听 / 命令唤醒 / 本地转发 / MCP 通道 | `heinote listen --database <id> --property 状态 --value 待处理 --cursor-file ~/.heinote.cur --exec "..."` / `--forward http://127.0.0.1:8787/hook` / `heinote channel` |
| 拉取全站运维概览与数据透视（只读） | `heinote admin-overview` / `heinote admin-analytics --days 30` / `heinote admin-audit` |
| 存检查点 / 固定版本 | `heinote checkpoint <id> --summary S [--pinned]` |
| 删除固定版本 | `heinote version-delete <id> --version-id V` |
| 恢复版本 | `heinote restore <id> --version-id V` |
| 嵌 HTML 进正文 | `create-page --kind app --parent-id <宿主>` → 写本地 `f.html` → `app-check f.html` → `set-app <app> --file f.html`。创建子页时父页末尾已自动生成展开嵌入块，不要再手动插（见下方「嵌入块的形状与摆放」） |
| 改已嵌 HTML | `get-app <app> --out f.html` → 改文件 → `app-check f.html --app <app>` → `set-app <app> --file f.html` |
| 本地自检 / 调试小应用 | `heinote app-check f.html [--app <id> \| --db <db>:r \| --mock m.json] [--mobile]`（静态体检 + 1:1 沙箱无头实跑 + 报错/CSP 抓取 + 浅/深色截图）；交互调试用 `heinote app-dev f.html` |
| 插入页面链接提及 | `ops`：`{"type":"insert_page_link","blockId":...,"index":"end","pageId":"<页>","expanded":true}` |
| 上传附件 | `heinote upload pic.png --name "截图"`（返回 `StoredFile`） |
| 整体导出工作区或单空间备份包 | `heinote export [--out backup.zip] [--space personal\|<spaceId>]` |
| 整库迁入指定父页 | `heinote import obsidian ./MyVault --parent-id <父页ID>`（支持断点续传） |
| 导入 OneNote 离线包/单分区 | `heinote import onenote ./Notebook.onepkg [--mode auto\|canvas\|document]`（支持 `.onepkg` / `.one` / `.zip` / 本地笔记本目录） |

### 给用户返回可点击页面链接的约定

- **编辑或新建页面后向用户汇报时，优先运行 `heinote link <page_id>` 取回 `preferredUrl`**：
  - 连接**本机桌面端内置服务**时，`preferredUrl` 为 `heinote://open?page=<id>`（以及可选 `&chat=<msg_id>`、`heinote://memos`、`heinote://todos`、`heinote://new`），点击后由本机桌面客户端直接复用已打开的独立窗口原地切页并置顶，不跳转外部普通浏览器。
  - 连接**远端 HTTPS 服务**时，`preferredUrl` 为 `https://<origin>/?page=<id>`（同时附带 `web+heinote://open?page=<id>`）；当用户在浏览器将远端站点安装为 PWA 并启用链接捕获后，同样会直接聚焦并复用已有 PWA 桌面窗口打开目标页面。
  - 需要直接帮用户弹开页面时，可直接执行 `heinote open <page_id>`。

**Obsidian 批量迁移优先用 imports 接口，不要逐页 POST 手工重建**：wikilink
按 Obsidian 规则解析为页面 mention、`![[图片]]` 与 frontmatter 自动落为
附件块/inline image 与 yaml code 块。已验证的坑：

- 原文中 `[[全路径/页名#锚点|别名]]` 形式的全路径链接导入后无法解析（库名
  路径段与导入树不匹配），变成纯文本，须事后读块树用 `insert_page_link`
  修补；验证修补结果必须读块树 JSON，导出 markdown 里 mention 只显示为
  标题文字，看不出身份。
- 页面不能嵌入自身，页内章节自链保持纯文本即可。
- zip 内附件按 basename 扁平收集即可，目录结构不需要重建。
| 插图进段落 | `upload` 后 `ops`：`{"type":"insert_image","blockId":...,"index":"end","file":<StoredFile>}` |
| 附件块 | `ops`：`{"type":"insert_block","text":"说明","file":<StoredFile>}`（kind 自动为 file） |
| 条目图片属性 | `row-create --data` 的 `propertyFiles`：`{"<属性id>":[<StoredFile>]}` |
| 未封装接口 | `heinote req POST pages/<id>/checkpoint --data '{}'` |

### ops 操作数组

`heinote ops` 的 `--ops` 是一个 JSON 数组，每项为 `docs/agent-api.md`
「结构化修改」一节的操作对象：

```json
[
  {"type":"insert_text","blockId":"<块ID>","index":"end","text":"追加"},
  {"type":"insert_text","blockId":"<块ID>","index":"end","text":"`code` *斜体*","format":"markdown"},
  {"type":"format_text","blockId":"<块ID>","index":0,"length":4,"marks":{"bold":true}},
  {"type":"insert_block","text":"新段落","afterId":"<块ID>","kind":"text"},
  {"type":"insert_blocks","markdown":"# 标题\n\n- 列表\n\n| a | b |\n| --- | --- |\n| 1 | 2 |"},
  {"type":"delete_block","blockId":"<块ID>"},
  {"type":"move_block","blockId":"<块ID>","order":1024},
  {"type":"insert_page_link","blockId":"<块ID>","index":"end","pageId":"<页ID>","expanded":true}
]
```

`format:"markdown"` 只解析行内标记（code、粗斜体、链接）；`insert_blocks`
的 `markdown` 展开为多个块。两者与纯文本路径并存，省略时原样写入字面
文字。

**Markdown 图片与附件语法**：使用 `--markdown-file` 时，`heinote` 会自动上传其中
引用的本地图片（`![alt](path)` 与 `![[path]]`）和本地附件并改写为 `/api/v1/files/...`
链接；直接传 `--markdown` 或调 `insert_blocks` 时，服务端只解析已上传到目标空间的
`/api/v1/files/<scope>?path=...`（或 `files/...`）链接为图片提及/附件块，纯本机路径
无法直接被服务端读取。需要手动指定位置插图时，也可先 `heinote upload pic.png --page <页ID>`
再用 `insert_image` / `insert_block` 携带 `StoredFile`。

`insert_block` 除 `text`/`afterId`/`kind`/`format`/`file` 外，在画布页也可传 `id`/`parentId`/`color`/`embed`/`frame`/`shape`/`edge`/`ink`；修改画布块几何位置或属性用 `update_block`（传 `blockId` 与 `frame`/`color`/`shape`/`edge`/`ink`）。未知字段（如把 `index` 写进 `insert_block`）会被拒（400）。

### 嵌入块的形状与摆放

- 创建任何 document/app 子页时，服务端自动在父页**末尾**追加一个展开嵌入块
  （含 `expanded: true` 的页面提及的独立块）。这是嵌入的标准形状，不需要
  也不应该再手动插一遍——重复插入会出现两处嵌入，一处在段落内、一处悬空
  在文末。
- `insert_page_link` 只是往**段落内**插一个行内提及，不产生独立块。需要
  独立嵌入块时，用自动生成的那个；它不在想要的位置就用 `move_block` 移动。
- `move_block` 的 `order` 决定排序：取目标前一块与后一块 `order` 的中值即可
  插入其间（如 46080 与 47104 之间用 46592）。顶层移动用 `parentId: null`。
- 已插入的提及想移除：`delete_text`，提及在 UTF-16 长度里占 1 个单位。

数值 `index`/`length` 使用 UTF-16。结构操作（`insert_block`、`delete_block`、
`move_block`）和数值范围需要 `baseRevision`，脚本已自动注入当前值。直接
HTTP 提交时缺它会返回 400「数值范围与结构操作必须携带页面基础修订」。

### 查询条目（db-query）

`--query` 的 `filters` 是条件列表，条目之间按 AND 组合：

```json
{"filters":[{"property_id":"status","op":"is","value":"进行中"}]}
```

`op` 按属性类型选：select 与 status 用 `is`、`is_not`；text、url、email 等文字
类用 `contains`、`is`、`is_not`；number 用 `eq`、`gt`、`lt` 等；空值判断用
`is_empty`、`is_not_empty`。省略 `op` 时用该类型的默认运算符。字段名写作
`operator` 会被拒（400 `Unrecognized key: "operator"`）。

`query` 字段搜索条目标题。`sorts` 用 `{"property_id":"status","direction":"asc"}`。
完整运算符表见 `docs/agent-api.md` 的「视图」一节。

## 编写与调试小应用（微应用指南）

小应用不是静态 HTML 快照，而是**带持久化数据库、实时推送、受控外部 HTTP 连接与定时采集能力**的轻量微应用。构建任何小应用前，先按场景选对架构：

| 场景 | 正确做法（活应用闭环） | 禁止的反模式 |
| --- | --- | --- |
| **交互 / 多人协作**（投票、打卡、任务看板、表单） | 建真实数据库 → `set-app --db <id>:rw` 绑定 → 前端用 `window.notes.databases` 读写并用 `window.notes.onChange` 实时刷新 | 用内存假数据刷新即丢；或靠用户手动点刷新按钮 |
| **按需调外部 API / 向外发请求**（查天气、触发 Webhook、调内部接口） | 用 `app-conn-set` 在服务端配置连接（基址 + 允许方法 + 密钥头）→ 前端调 `window.notes.fetch(name, { path, method, body })` | 在 HTML 里直接写 `fetch()`（会被 CSP 拦截）或把 Token/密钥硬编码进 HTML 源码 |
| **外部数据实时看板**（MR 透视图、监控大屏、每日热榜） | 建结构化数据库 + `app-conn-set` 配上游连接 + `app-sync-set` 配服务端定时增量采集写库 + 前端绑库用 `window.notes.onChange` 自动刷新 | 把外部数据抓一次烘焙成静态 JSON 塞进 HTML；或要求用户手动双击本地脚本刷新 |

### 运行约束与编码红线

嵌入的应用运行在 `sandbox="allow-scripts"` 的 srcdoc iframe 里，CSP 为 `default-src 'none'` 加内联脚本/样式白名单。写 HTML 时遵守：

- **完全自包含，外联只走 `window.notes.fetch`**：一切外链资源（CDN 脚本、网络字体、外链图片）与浏览器原生 `fetch`/XHR/WebSocket 都会被 CSP 拦截；`localStorage`/`sessionStorage`/`document.cookie`/`indexedDB` 会因不透明源抛 `SecurityError`。脚本样式全部内联，图标用内联 SVG 或 data URI；所有外部 HTTP 调用统一通过 `window.notes.fetch(connectionName, { path, method, headers, body })` 经小黑服务端安全代理（自动绕过 CORS、注入服务端密钥头、遵守 SSRF 防护）。
- **凭证绝不进 HTML，公开分享慎开外联**：Token、API Key、Webhook 密钥一律用 `heinote app-conn-set ... --header "Authorization: Bearer ..."` 存在服务端，永不写进源码；公开分享的连接默认关闭，只有确需访客触发时才加 `--allow-public` 并务必同时配置 `--cache <秒>` 防刷爆上游。
- **明暗主题读 `data-theme`，不要靠媒体查询**：sandbox srcdoc iframe 不映射 `prefers-color-scheme`，`window.matchMedia` 在里面不可靠。宿主会在 `<html>` 上注入 `data-theme="light|dark"` 并随主题切换重建文档——CSS 用 `html[data-theme="dark"]` 选择器，脚本先读 `document.documentElement.dataset.theme`。
- **数据读写与实时订阅走 `window.notes` 桥**：必须先 `await window.notes.ready()` 再读 `window.notes.databases` 与 `window.notes.connections`；每个库提供 `schema()`、`onChange(fn)`、`rows.list(args?)`、`rows.query(args?)`、`rows.create({ requestId, title?, properties? })`、`rows.update({ requestId, rowId, baseRevision, ... })`；顶层提供 `window.notes.onChange(fn)` 监听全部绑定库实时变更（成员端走 WebSocket、公开分享走 SSE，零轮询），以及 `window.notes.fetch(name, opts?)` 发起受控外部请求。完整返回结构与错误码见 `docs/agent-api.md`「`window.notes` 沙箱运行时与数据桥」。
- **推送前必须用 CLI 1:1 沙箱自检（免登录网页端、免开分享）**：
  1. 跑 `heinote app-check app.html [--app <app_id> | --db <db_id>:r | --mock mock.json] [--mobile]`：
     自动执行静态体检（外链/网络/存储/JS 语法/主题/`requestId`）+ 启动本地 1:1 沙箱无头跑完浅/深色主题，
     直接返回 JSON 诊断（JS 异常、CSP 拦截、console 报错、`window.notes` 调用日志、可见文本摘要、横向溢出）及渲染截图路径；
     默认只读保护（`--allow-write` 可显式放开写入），无浏览器环境自动降级为静态检查（也可 `--static-only`）。
  2. 需要交互式点击或实时边改边看时，跑 `heinote app-dev app.html [--app <id> | --mock mock.json]`：
     在 `127.0.0.1` 起免登录本地沙箱壳，实时代理数据源并把报错打印到终端及 `/__debug/report`，改本地文件刷新即生效。
  3. 确认 `ok: true` 且浅/深色画面正常后，再执行 `heinote set-app <app_id> --file app.html` 上线；若配了定时采集，顺手跑一次 `heinote app-sync-run <app_id> <job_id>` 实测入库成功。

## 写入规则（curl 兜底时适用）

- **永久清除仍限网页端**：Agent 可用 `heinote trash` / `untrash` 软删与恢复，但
  永久删除页面与数据库仍仅限网页端操作。写型操作（尤其批量建页、建库）前先
  小步验证形态正确再放大，避免产生大量需人工彻底清理的垃圾页。
- 写入前先 GET，取 `revision` 与 `collaboration.generation`。
- 数据库写接口同样要 `baseRevision`（数据库修订）：脚本自动取，直连 HTTP
  要先 `GET /databases/:id`。
- 结构化修改、数据库写和页面启用要求 `requestId`，同一账号共用 ID 空间。
- 重试必须使用相同 `requestId` 和完全相同的输入；同 ID 不同输入返回 409。
- `index:"start"`/`"end"` 可省略 `baseRevision`；结构操作必须携带。
- PATCH `text` 替换整页块树为一个纯文本块，富文本结构丢失；只改标题省略 `text`。
- 收到 409：重新 GET，基于新修订构造新操作，不得只换代次重发旧范围。
- 接口严格拒绝未知字段，多余字段导致 400。

## 条目属性值规则（properties 字段，属性 ID 为键）

Select 用选项名；Multi-select 用选项名列表；Status 用状态名；Date 用
`YYYY-MM-DD` 或 `起/止` 区间；Relation 用页面 ID 数组（或 JSON 数组字符串）；
Checkbox 用布尔 `true` 或字符串 `"true"`，`false`/`"false"` 表示未勾选；
`null` 清除。Number、多选等也接受 JSON 标量与数组，会归一化为存储字符串。
Image 经 `propertyFiles` 引用已存在的 StoredFile。
完整规则见 `docs/agent-api.md`。

## 参考实现

- 可执行请求示例：`tests/agent-databases.test.ts`、`tests/collaboration.test.ts`、`tests/knowledge-bases.test.ts`。
- 字段定义、视图配置、运算符表和错误码：`docs/agent-api.md`。
- CLI 源码：`cli/`（纯 Go 标准库，运行 `heinote --help` 列全部子命令）。

修订记录见 [CHANGELOG.md](CHANGELOG.md)。
