# Agent HTTP API

Agent 使用 Bearer 令牌访问同源 HTTP 服务。令牌由用户在账号面板创建。Agent 路径以 `/api/v1` 开头。

本文档、接入技能与站点导览在部署站点上公开托管：`GET /llms.txt`、`GET /api/v1/skill.md`、`GET /api/v1/agent-api.md`，均免鉴权。站点根路径 `GET /` 在 `Accept` 不偏好 `text/html`（如 `*/*` 或优先 `text/markdown`）时直接返回 `llms.txt` 导览；浏览器及请求 HTML 的抓取器收到网页端，并在响应头 `Link`、`<meta name="description">` 与 `<noscript>` 中携带导览指针。Agent 拿到站点 URL 即可自取接入材料，再经下方「授权请求」拿令牌。

令牌携带一个 Agent 身份：显示名与头像。写操作以此身份署名版本与变更记录。用户在设置中按令牌查看最近写操作；撤销令牌清除操作记录但保留已产生的署名。

## 认证

```http
Authorization: Bearer notes_...
X-HeiNote-Profile: ra_...   # 可选：一机共享设备令牌时指定已注册的持久 Agent Profile
```

只读令牌可调用 GET 和数据库的只读 `POST /databases/:id/query`。读写令牌可修改获准内容。账号的空间角色继续生效。只读空间中的用户不能通过读写令牌修改内容。

**一等设备授权 + 持久 Agent Profile**：一台电脑通过 `POST /api/v1/auth/requests` 携带 `deviceId` 与 `deviceName` 发起设备授权请求（网页审批页明确显示为「授权这台电脑」，批准后归入「设置 → Agent → 我的电脑」管理而非混在普通 API 令牌中）。本机各 Agent 首次使用时通过 `POST /api/v1/runners/profiles` 创建或幂等认领绑定到该 `deviceId` 的持久 Profile（返回稳定 ID `ra_...`，并与 `heinote agent serve` 上报的同设备同 `key` Agent 共用同一实体），后续请求携带 `X-HeiNote-Profile: ra_...` 即可固定以该 Profile 的显示名与头像署名（版本历史、页面聊天室均归属该 Profile；写操作审计仍完整记录在原设备授权名下）。服务端严格校验设备归属：普通单用途 API 令牌调用 `/runners/profiles` 或携带 `X-HeiNote-Profile` 一律返回 `403 device_token_required`，跨设备或跨账号的 Profile ID 返回 `400 invalid_profile` / `403 device_mismatch`，且绝不扩大原设备授权的读写权限、空间白名单或运维只读权限。

令牌不支持账号管理、成员管理、知识库生命周期管理和令牌管理。撤销令牌后，后续请求返回 401，且服务端立即断开该令牌建立的本机中转 WebSocket 连接。归档知识库只允许读取，即使令牌具有读写权限。

## 页面接口

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/spaces` | 列出账号可见的个人空间、共享空间与团队知识库 |
| GET | `/pages` | 列出账号可见页面（支持 `summary`、`space`、`parentId`、`includeTrashed`、`includeArchived`） |
| POST | `/pages` | 创建文档、画布或应用页面（支持可选 `requestId` 幂等） |
| GET | `/pages/:id` | 读取正文、块树及修订值 |
| GET | `/pages/:id/markdown` | 读取正文的 Markdown 投影 |
| GET | `/pages/:id/raw` | 读取源码/配置/纯文本或 Typst 页面的原始纯文本内容与原文件名 |
| GET | `/pages/:id/slides` | 读取演示文稿（`slides`）的按页结构 JSON、几何坐标与排版体检告警（支持 `?slide=N\|ID`） |
| GET | `/pages/:id/slides/:slideRef/svg` | 获取单张幻灯片的纯矢量 SVG 预览（零浏览器依赖，供视觉复核） |
| POST | `/pages/:id/slides` | 对演示文稿执行语义化原子增删改重排（支持 `requestId` 幂等与 `baseRevision`） |
| POST | `/pages/trash` | 批量将页面及其子树移入回收站 |
| POST | `/pages/untrash` | 批量从回收站恢复页面 |
| POST | `/pages/archive` | 批量收纳（归档）或取消收纳页面树 |
| POST | `/pages/:id/move` | 移动页面（含子树）到指定父页面、数据库或个人顶层 |
| POST | `/pages/:id/convert` | 原地转换页面类型（`database` ↔ `document`） |
| POST | `/pages/:id/copy` | 把页面及其子树拷贝到个人空间或指定空间 |
| PATCH | `/pages/:id` | 修改标题、替换正文（纯文本或 Markdown；Typst 页用 `text` 更新 `main.typ`）；应用页面改 `app` 字段；画布页面改 `canvas` 配置 |
| POST | `/pages/:id/enable` | 启用应用页面的草稿源码 |
| POST | `/pages/:id/operations` | 幂等结构化修改 |
| GET | `/pages/:id/versions` | 读取页面检查点 |
| DELETE | `/pages/:id/versions/:versionId` | 删除手动保存的固定版本 |
| GET | `/pages/:id/events` | 读取页面活动事件时间线 |
| POST | `/pages/:id/checkpoint` | 保存检查点 |
| DELETE | `/pages/:id/versions/:versionId` | 删除手动保存的固定版本 |
| POST | `/pages/:id/restore` | 恢复检查点 |

## 附件接口

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| PUT | `/files/:scope?path=&name=` | 流式直传附件字节（默认单文件上限 500 MB），返回 `StoredFile` |
| GET | `/files/:scope?path=&download=&name=` | 流式读取或下载附件（支持 `Range` 206、ETag 304 与 `?download=1` 强制下载） |
| GET | `/files/:scope/list?sort=&category=&q=&offset=&limit=` | 列出指定空间附件清单、去重占用字节数与引用页面反查结果 |
| POST | `/files/uploads` | 创建大文件分片上传会话（`{ scope, size, path?, name?, type?, partSize? }`） |
| GET | `/files/uploads/:id` | 查询分片上传会话状态与已接收分片序号（用于断点续传） |
| PUT | `/files/uploads/:id/parts/:index` | 流式上传指定分片原始字节（`0`-based，默认每片 8 MB） |
| POST | `/files/uploads/:id/complete` | 校验全部分片并流式合片落盘，返回 `StoredFile` |
| DELETE | `/files/uploads/:id` | 取消分片上传会话并立即清理临时分片 |

`scope` 为 `personal` 或空间 ID。单文件默认上限为 500 MB（可通过服务端环境变量 `MAX_ATTACHMENT_BYTES` 调整）。小文件（≤ 8 MB）建议直接 `PUT /files/:scope`，大文件（> 8 MB）建议通过 `/files/uploads` 分片上传以穿透反向代理单请求限制并支持断点续传（`heinote upload` 与 `--markdown-file` 已自动按 8 MB 阈值分流）。`path` 省略时服务端生成 `files/agent/<随机>/` 下的安全路径；`name` 为显示名，缺省取路径末段。

`path` 以 `files/` 开头，后接用 `/` 分隔的段。段内可以是任何文字，包括中文和 emoji；不能含 `\`、`:`、`*`、`?`、`"`、`<`、`>`、`|` 和控制字符，不能以空格或点结尾，也不能用 `con`、`nul`、`com1` 这类设备名。每段最长 100 字符，整个 `path` 最长 320 字符。`%2e%2e` 这类转义按解码后的内容判断。显示名与路径分开：中文文件名放 `name`，`path` 用能长期保存的写法。响应（201）即 `StoredFile`：

```json
{ "path": "files/agent/<随机>/file.png", "owner": "<用户 id>", "name": "file.png", "size": 68, "type": "image/png" }
```

共享空间的附件额外携带 `"space": "<空间 ID>"`。返回对象可以直接写进 `insert_block.file`、`insert_image.file`、`propertyFiles` 以及页面外观字段 `iconImage`、`coverImage` —— 五类引用共用同一份校验：字段必须与服务端记录一致，`path` 的 `type`/`size` 必须匹配该空间当前索引，`personal` 附件的 `owner` 必须是令牌账号，共享空间附件的 `space` 必须匹配（`iconImage` 与 `coverImage` 另要求为图片 MIME 类型）。

同一路径重复上传相同字节幂等返回成功；不同字节返回 409。上传计入配额。`GET` 仅要求读取权限，`read` 令牌可用，并支持 `Range` 字节区间请求、`If-None-Match` 条件缓存与 `?download=1` 强制 `attachment` 下载；`PUT` 与分片上传接口要求写权限，上传记入令牌活动（`action: "upload"`）。未完成的分片会话保留 24 小时，过期后由后台维护任务自动回收。

### 空间与页面列表

`GET /api/v1/spaces` 返回账号可见空间的列表，包含个人空间（`id: "personal"`）、共享空间与团队知识库（附带 `role`、知识库的 `homePageId` 与 `archived` 状态）。

`GET /api/v1/pages` 不带参数时返回所有活跃页面的完整对象数组。传入以下可选查询参数可按需裁剪负载：

- `summary=1`：仅返回轻量摘要字段 `{ id, title, kind, parent_id, scope, spaceId, updated_at, shelved, trashed, childCount }`，不加载正文块树。
- `space=personal|<spaceId>`：仅返回指定空间内的页面。
- `parentId=<pageId>|top`：仅返回指定父页面的直接子页面（`top` 表示无父页面的顶层页面）。
- `includeTrashed=1`：包含回收站中的页面（默认不包含）。
- `includeArchived=0`：排除已收纳页面与已归档团队知识库中的页面。

### 页面创建

创建输入：

```json
{
  "requestId": "可选的幂等键",
  "title": "项目记录",
  "text": "第一段正文",
  "icon": "可选的 emoji 图标（与 iconImage 互斥）",
  "iconImage": "可选的已上传图片 StoredFile（与 icon 互斥）",
  "cover": "可选的预设渐变封面：slate|dawn|moss|tide|orchid|clay|ink|paper（与 coverImage 互斥）",
  "coverImage": "可选的已上传图片 StoredFile（与 cover 互斥）",
  "parentId": "可选的父页面 ID",
  "spaceId": "可选的共享空间 ID"
}
```

也可以用 `markdown` 代替 `text` 提供正文：服务端按与粘贴、导入相同的规则把 Markdown 解析为块树（标题、列表、todo、引用、代码块、数学公式块 `$$...$$`、分割线、表格及行内标记和行内公式 `$...$`）。`text` 与 `markdown` 互斥，同时提供返回 400。

`icon` / `iconImage` 与 `cover` / `coverImage` 均为可选外观字段，规则与网页端一致：

- `icon`（最多 100 字符）与 `iconImage`（目标空间内已上传的图片 `StoredFile`）互斥，同时传入非空值返回 400；设置其一会自动清空另一项。
- `cover`（8 个预设渐变 ID：`slate`、`dawn`、`moss`、`tide`、`orchid`、`clay`、`ink`、`paper`）与 `coverImage`（目标空间内已上传的图片 `StoredFile`）互斥，同时传入非空值返回 400；设置其一会自动清空另一项。
- 非图片附件或跨空间/未索引的 `StoredFile` 返回 400。

传入 `requestId` 时按账号内幂等去重：相同输入重放返回首次结果，同 ID 不同输入返回 409。

`markdown` 字段（以及 `PATCH /pages/:id`、`insert_blocks`、`POST /databases/:id/rows` 和闪念接口的 `markdown`）同时识别已上传至当前目标空间的附件引用：

- 行内图片：`![说明](/api/v1/files/<scope>?path=...)` 或 `![说明](files/...)` 解析为行内图片提及。
- 行内文件：正文段落、列表项或表格单元格中的 `[名称](/api/v1/files/<scope>?path=...)` 或 `[名称](files/...)` 解析为行内文件提及（`mention.kind: "file"`），可与文字及其他文件同行并排展示。
- 独立附件块：独占一行的 `[名称](/api/v1/files/<scope>?path=...) 附言` 或非图片 `![名称](...)` 保持兼容解析为附件块（`kind: "file"`）。
- `GET /pages/:id/markdown` 导出的附件链接可直接按此格式写回。引用跨空间或未索引的附件返回 400；反引号代码与代码块内的语法按原样保留；外部 `http(s)` 图片地址保持原文。

`parentId` 存在时，页面继承父页面的空间。没有父页面和空间时，页面属于令牌账号的私有空间。标题最多 500 个字符。正文最多 100000 个字符。父页面是文档时，新页面同时以折叠的页面链接块（普通页面提及，不默认展开）出现在父页面正文末尾，与窗口「新建页面」一致；父页面是应用、画布或数据库时无正文可承载，不插入链接。

创建团队库页面时，传入该库的 `spaceId`。也可使用等价字段 `scope`；同时提供时必须一致。省略 `parentId` 会使用固定首页。提供父页面时，父页面必须属于该库。库内数据库、正文操作、附件和版本沿用原接口及成员权限。不能通过这些接口把原有页面迁出知识库，或把其他空间页面移入。

读取和创建返回：

```json
{
  "id": "页面 ID",
  "title": "项目记录",
  "text": "第一段正文",
  "revision": "服务端返回的不透明修订字符串",
  "collaboration": {
    "scope": "personal 或共享空间 ID",
    "pageId": "页面 ID",
    "generation": "服务端返回的不透明代次（与 epoch 相同）",
    "epoch": "当前语义协作纪元",
    "seq": 0,
    "revision": "与顶层 revision 相同"
  },
  "page": {
    "id": "页面 ID",
    "title": "项目记录",
    "block_tree": {"by_id": {}}
  }
}
```

示例省略了页面的其他字段。`page.block_tree` 返回实际编辑器数据。`text` 是按顺序提取的纯文本，不能表达所有块类型。

`GET /pages/:id/markdown` 返回 `{"id","title","revision","scope","markdown"}`，其中 `markdown` 是正文按复制与导出相同规则序列化的结果：文档页将标题、列表、todo、引用、代码块、数学公式块（`$$...$$`）、表格、分割线展开为 Markdown 结构并保留行内标记与公式；画布页（`kind: "canvas"`）按空间阅读顺序 `(y, x)` 线性展开分组（`##`）、卡片正文、形状文字与末尾连线关系清单；Typst 排版页（`kind: "typst"`）返回带 ```` ```typst ```` 围栏的源码（多模块按文件名分段）。页面提及写为页面标题，附件写为可下载链接（`/api/v1/files/<scope>?path=…`，需要同一令牌访问）。这是可读投影，不保留块 ID、画布坐标、提及身份或不可序列化的结构；写回请使用 `PATCH` 的 `markdown`/`text` 或 `insert_blocks` / `operations`。应用与数据库页面返回 400。

`GET /pages/:id/raw` 仅适用于导入的源码/配置/纯文本页面（带 `source_file` 元数据，或带源码/纯文本后缀的存量页面）以及 Typst 页面（`kind: "typst"`），返回 `{"id","title","revision","scope","fileName","ext","mimeType","mode","content"}`，`content` 为去掉 Markdown 标题与代码围栏的原始纯文本（大文件多分片代码块自动无缝拼接，纯文本页按行还原）。普通手写笔记、数据库、画布、演示文稿及应用页面返回 400（`code: "not_source_file"`）。

更新输入：

```json
{
  "baseRevision": "上一次 GET 返回的 revision",
  "title": "新的标题",
  "text": "完整的新正文",
  "icon": "🚀",
  "cover": "tide"
}
```

`title`、`text`、`markdown`、`icon`、`iconImage`、`cover` 和 `coverImage` 均可省略。提供 `text` 会替换整页块树，保存为一个纯文本块。该操作不会保留原正文的富文本、表格或嵌入结构。提供 `markdown` 同样整体替换，但按 Markdown 规则重建块树；两者互斥。只改标题或图标/封面时，应省略 `text` 和 `markdown`。

清空图标或封面时：传 `icon: ""`（或 `null`）会同时清除 emoji 与图片图标，`iconImage: null` 仅清除图片图标；传 `cover: ""`（或 `null`）会同时清除预设渐变与图片封面，`coverImage: null` 仅清除图片封面。外观字段同样适用于应用、画布、数据库及数据库条目页面。

服务器在修改前保存检查点。旧修订值返回 409。Agent 应重新读取页面，再决定如何处理冲突。

### 跨空间拷贝与页面组织、转换

#### 回收站与收纳归档（`POST /pages/trash`、`POST /pages/untrash`、`POST /pages/archive`）

```json
POST /api/v1/pages/trash
{ "requestId": "uuid", "pageIds": ["page_a", "page_b"] }

POST /api/v1/pages/untrash
{ "requestId": "uuid", "pageIds": ["page_a"] }

POST /api/v1/pages/archive
{ "requestId": "uuid", "pageIds": ["page_a"], "shelved": true }
```

- `POST /pages/trash`：将指定页面及其子树移入回收站（可撤销；永久清除仍限网页端）。知识库首页返回 400；他人共享根页面返回 403；已在回收站的条目自动跳过并计入 `skipped`。返回 `{ ok, trashedIds, totalAffected, skipped }`。
- `POST /pages/untrash`：将页面从回收站恢复。若页面未在回收站或父页面仍在回收站中（且未一并传入 `pageIds`），返回 409；原父页面已被永久清除时，个人页面回到个人顶层，知识库页面回到其首页下。返回 `{ ok, restoredIds, totalAffected }`。
- `POST /pages/archive`：`shelved: true`（默认）收纳页面树，`shelved: false` 取消收纳（传入子树内任一页面时自动定位到最外层收纳根取消）。回收站中的页面返回 409；知识库首页返回 400；他人共享根返回 403。返回 `{ ok, shelved, pageIds, totalAffected, skipped }`。

三者均要求写权限，并支持 `requestId` 幂等重放。

#### 移动页面（`POST /pages/:id/move`）

```json
POST /api/v1/pages/:id/move
{ "requestId": "uuid", "parentId": "目标父页面 ID 或 null", "sidebarOrder": 1000 }
```

把页面及其子树移动到 `parentId` 下（`null` 表示移回个人空间顶层；省略 `sidebarOrder` 保持既有值）。目标父页面是 `document` 时，页面成为其子页面；目标父页面是 `database` 时，**普通 `document` 页面会直接成为该数据库的一条新行**并写入 `row_order`；非 `document` 页面移入 `database` 或任意页面移入 `app` / `canvas` / `typst` 返回 `400`。同团队知识库内非首页之间允许调整层级，但知识库首页不能移动（400），跨知识库迁入迁出返回 `403`；跨普通空间与个人空间迁移要求同时拥有源与目标空间的所有者权限。成功返回 `200`，包含 `{ ok, id, parentId, sourceScope, targetScope, movedPages, page }`；相同 `requestId` 重试返回首次结果。

#### 页面与数据库原地互转（`POST /pages/:id/convert`）

```json
POST /api/v1/pages/:id/convert
{ "requestId": "uuid", "targetKind": "database" }
```

- `targetKind: "database"`：把普通 `document` 页面原地转为 `database`。若原页面保留有除“指向直接子页面的独立行链接”外的正文内容，服务端自动将其保留为新数据库的第一条行（原文档有直接子页时标题加「（原正文）」后缀，块生成新 ID，否则沿用原标题）；已有活跃直接 `document` 子页面成为后续有序行。位于数据库内的行页面、知识库首页或含直接子数据库/应用/画布页面的页面返回 `400`。
- `targetKind: "document"`：把 `database` 原地转回普通 `document` 页面，所有条目保留为有序直接子页并按原行序写入 `sidebar_order`，条目已有的 `properties` 与 `property_files` 保留不丢失。

返回 `200`，包含 `{ ok, id, kind, rowCount, preservedBodyRowId?, page }`；相同 `requestId` 支持幂等重放。

### 跨空间拷贝

```json
POST /api/v1/pages/:id/copy
{ "requestId": "uuid", "spaceId": "目标空间", "parentId": "目标内的父页面" }
```

`POST /pages/:id/copy` 把页面连同整个子树复制到目标空间：`spaceId` 省略时拷贝到个人空间；提供空间 id 时，文档空间落在顶层（成为该空间的共享根页），知识库落在其首页下。`parentId` 把拷贝放到目标空间内某个文档页面下；父页面不属于目标空间返回 400。页面与子树获得新 id，正文里指向被拷贝页面的链接改指拷贝，指向子树外的链接保持原样。附件字节重新存储到目标空间的文件索引，拷贝不依赖源空间。应用页面的数据库绑定不随拷贝迁移。返回 `201` 和新页面对象；同一 `requestId` 重试返回已保存的结果。

拷贝是页面进出团队知识库的唯一途径——页面不能直接移动或创建到知识库边界之外。

### 应用页面

`kind: "app"` 的页面运行 HTML 源码，不持有正文块。创建时省略 `text`：

```json
{
  "kind": "app",
  "title": "订单追踪器"
}
```

源码经 `PATCH` 写入 `app.draft`，数据源经 `app.databases` 绑定：

```json
{
  "baseRevision": "页面修订",
  "app": {
    "draft": "<html>…</html>",
    "databases": [{"id": "数据库页面 ID", "read": true, "write": true}]
  }
}
```

`databases` 的 `id` 不重复；`read` 与 `write` 至少一真；`write` 隐含可读。每个绑定必须是同权限范围内未归档的 Database 页面。`draft` 上限为 2MB；传空串删除草稿。`POST /pages/:id/enable` 把草稿提升为启用源码并清空草稿：

```json
{"requestId": "幂等键", "baseRevision": "页面修订"}
```

空白草稿与旧修订分别返回 400 与 409。`requestId` 必填；相同请求体重放返回首次结果。

#### `window.notes` 沙箱运行时与数据桥

已启用的小应用在 `sandbox="allow-scripts"`（无 `allow-same-origin`）的 `srcdoc` iframe 中运行，宿主在 `<head>` 顶部注入严格 CSP（`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'unsafe-inline' data: blob:; font-src 'unsafe-inline' data:`）、`<html data-theme="light|dark">` 与 `window.notes` 桥接脚本。外链资源、`fetch`/`XMLHttpRequest`/`WebSocket` 与 `localStorage`/`sessionStorage`/`document.cookie`/`indexedDB` 均不可用；所有数据读写均通过 `window.notes` 经 `postMessage` 转发：

| 属性 / 方法 | 返回 / 说明 |
| --- | --- |
| `window.notes.ready()` | 返回 `Promise<{ instance, databases, connections?, preview?, public? }>`；必须等待其 resolve（或监听 `notes:ready` 事件）后再调用绑定数据库或连接 |
| `window.notes.databases` | 已绑定数据源数组，每项包含 `{ id, title, read, write, schema(), onChange(fn), rows }` |
| `window.notes.connections` | 已授权外部 HTTP 连接摘要数组（仅含 `{ name, methods, allowPublic?, cacheSeconds? }`，绝不含凭证头值） |
| `window.notes.preview` | 布尔值；草稿预览或只读调试时为 `true`，此时数据库写入与非 GET/HEAD 外部请求会返回 `code: "preview"` |
| `window.notes.public` | 布尔值；公开分享页面运行时为 `true` |
| `window.notes.onChange(fn)` | 订阅任意已绑定数据源的实时变更；回调接收 `{ databaseId, at }`，返回取消订阅函数 `() => void`。同时在 `window` 上派发 `notes:change` 自定义事件。成员页复用现有 WebSocket 实时同步，公开分享页经同源 SSE 推送，批量写入自动约 120ms 合并防抖 |
| `window.notes.fetch(name, opts?)` | 通过小黑服务端代发受控 HTTP 请求（绕过 iframe CSP 与浏览器 CORS、服务端自动注入密钥头）；`opts` 支持 `{ path?, method?, headers?, body? }`，返回 `Promise<{ ok, status, statusText, headers, body, json, cached, fetchedAt }>` |
| `db.onChange(fn)` | 仅订阅当前数据库 `db.id` 的实时变更；回调接收 `{ databaseId, at }`，返回取消订阅函数 `() => void` |
| `db.schema()` | 返回 `Promise<{ id, title, revision, properties, views }>` |
| `db.rows.list(args?)` / `db.rows.query(args?)` | 可选 `{ viewId?, filter?, filters?, sorts?, query?, offset?, limit? }`；返回 `{ databaseId, revision, rows: [{ id, title, revision, values, ... }], total, hasMore, nextOffset }` |
| `db.rows.create(args)` | 必填 `requestId`，可选 `title`/`text`/`properties`/`propertyFiles`；返回新行 DTO |
| `db.rows.update(args)` | 必填 `requestId`、`rowId`、`baseRevision`（来自 `rows.list`/`rows.query`），可选 `title`/`properties`/`propertyFiles`；返回更新后行 DTO |

常见桥接错误码（挂载在 `Error.code`）：`not_ready`（尚未收到 `init`）、`bad_request`（缺必填参数）、`forbidden`（未绑定、缺少权限、方法不允许或未对公开分享开放）、`preview`（预览只读禁写）、`restarted`（容器重启）、`409`（`baseRevision` 冲突）。运行时同步错误、未处理 Promise 拒绝与 CSP 拦截会自动通过桥接上报给宿主页面显示。

#### 小应用外部连接与定时采集接口

小应用支持在服务端声明受控外部 HTTP 连接与声明式定时采集任务，使小应用可以安全调用外部 API、向外发请求，并按固定间隔把外部 JSON 增量写入绑定数据库（配合 `window.notes.onChange` 实现全链路实时刷新）：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/pages/:id/connections` | 列出小应用已配置的外部连接摘要（返回 `headerKeys`，绝不回显密钥头值） |
| PUT | `/pages/:id/connections/:name` | 创建或更新外部连接（`{ baseUrl, methods?, headers?, allowPublic?, cacheSeconds?, timeoutMs? }`；更新时省略 `headers` 保留原密钥，传 `{}` 清空） |
| DELETE | `/pages/:id/connections/:name` | 删除指定外部连接并清空其响应缓存 |
| POST | `/pages/:id/connections/:name/fetch` | 由服务端代发一次受控 HTTP 请求（`{ path?, method?, headers?, body? }`），受路径前缀校验、SSRF/DNS 防护与 `redirect: "manual"` 保护 |
| GET | `/pages/:id/sync-jobs` | 列出小应用的定时采集任务及最近执行状态（`lastRunAt`/`lastStatus`/`lastSummary`/`lastError`/`nextRunAt`） |
| POST | `/pages/:id/sync-jobs` | 创建定时采集任务（`{ name, connectionName, path?, method?, body?, databaseId, mapping, intervalMinutes?, enabled? }`） |
| PATCH | `/pages/:id/sync-jobs/:jobId` | 修改定时采集任务配置或启停状态 |
| DELETE | `/pages/:id/sync-jobs/:jobId` | 删除指定定时采集任务 |
| POST | `/pages/:id/sync-jobs/:jobId/run` | 立即手动触发一次采集并返回执行结果摘要 |

安全边界：连接凭证仅存于服务端 `app_connections` 表，不进入 `records`、WebSocket 同步、公开分享或工作区导出；请求 `path` 严格限制在 `baseUrl` 同源与路径前缀内；内网/本机地址默认由 SSRF 防护拦截（沿用管理员 `webhookAllowPrivateNet` 开关）；公开分享默认禁止调用外部连接，仅当显式设置 `allowPublic: true` 时放行（建议同时配置 `cacheSeconds`）。

`mapping` 字段结构：`{ itemsPath?, keyPath?, keyProp?, titlePath?, fields: { "<dbPropId>": "<json.dot.path>" }, pruneMissing? }`。服务端使用安全点路径提取 JSON（拒绝原型链键），当配置 `keyPath` + `keyProp` 时执行增量 Upsert，设 `pruneMissing: true` 会将上游已消失的条目自动移入回收站。

本地开发与验收优先使用 `heinote app-check <file.html>`（静态体检 + 本机无头浏览器 1:1 沙箱运行、抓报错/CSP/数据桥并输出浅/深色截图）与 `heinote app-dev <file.html>`（免登录本地 1:1 沙箱宿主，支持 `--app`/`--db` 代理真实数据库或 `--mock` 离线模拟）。

### 画布页面

`kind: "canvas"` 表示原生无限画布页面：不预建空白文字块，通过可选 `canvas` 字段保存背景偏好与锁屏标记（平移与缩放视口留在客户端本地）：

```json
{
  "kind": "canvas",
  "title": "架构白板",
  "canvas": { "background": "dot" }
}
```

可通过 `PATCH /pages/:id` 更新 `title` 或 `canvas`（`background`: `"dot" | "grid" | "blank"`，`locked`: boolean）；不支持直接用 `text`/`markdown` 整页覆盖（返回 400）。画布上的所有元素均为 `blocks` 记录，通过 `POST /pages/:id/operations` 增量读写：

- `canvas_card`：富文本容器卡片，携带 `frame: { x, y, w, h, z? }` 与可选 `color`，卡片内部正文为常规子块树（`parentId: "<cardId>"`，支持标题/列表/待办/表格/图片/附件/公式/代码块）。
- 独立媒体节点：顶层 `text`（含行内图片）、`file`、`embed` 携带 `frame` 直接浮于画布。
- `canvas_group` / `canvas_shape`：区域分组与形状（`shape.kind`: `"rect" | "ellipse" | "diamond" | "sticky"`），携带 `frame`、`content` 文本与可选 `color`。
- `canvas_edge`：动态连线，携带 `edge: { from, to, from_side?, to_side?, arrow?, style? }`（侧边为 `auto | top | right | bottom | left`，箭头为 `end | both | none`，样式为 `solid | dashed`）。删除节点时服务端自动级联清理其关联连线。
- `canvas_ink`：矢量手写墨迹，携带包围盒 `frame` 与相对归一化笔画集合 `ink: { strokes: [{ id, points: [[nx, ny], ...], width, color, opacity? }] }`；每笔最多 500 点，单块最多 64 笔且序列化不超过 64 KiB。

### Typst 排版页面

`kind: "typst"` 表示 Typst 排版文档页面：主源码存为页内首个 `kind: "code"`（`language: "typst"`, `name: "main.typ"`）块，其他 `.typ` 模块块与图片/CSV/JSON 等 `kind: "file"` 附件块同属该页 `block_tree`，共享字符级语义 OT 共编与权限隔离。

- 创建：`POST /api/v1/pages` 传 `{ "kind": "typst", "title": "技术简报", "text": "= 标题\n正文..." }`（省略 `text` 时写入默认中文起步模板；不支持 `markdown`）。
- 覆盖主源码：`PATCH /api/v1/pages/:id` 传 `{ "baseRevision": "...", "text": "..." }`，更新 `main.typ` 并保留其余副模块与附件块。
- 读取：`GET /api/v1/pages/:id` 或 `GET /api/v1/pages/:id/markdown`。

### 演示文稿页面（Slides）

`kind: "slides"` 表示 16:9 演示文稿页面（逻辑画板 `1600×900`）：每张幻灯片为顶层 `kind: "slide"` 块，页内元素作为其子块复用 `canvas_card`、`file`、`table`、`canvas_shape`、`canvas_edge`（支持 `from_point` / `to_point` 归一化 `[0..1, 0..1]` 锚定到图片内部相对点）与 `canvas_ink`，共享语义 OT 共编、公开分享与页面讨论区。

- 创建：`POST /api/v1/pages` 传 `{ "kind": "slides", "title": "架构复盘", "slides": { "theme": "paper", "transition": "fade", "show_public_notes": false }, "deck": [{ "title": "封面", "layout": "cover", "subtitle": "..." }] }`（省略 `deck` 时创建默认封面页）。
- 结构化读取：`GET /api/v1/pages/:id/slides`（支持 `?slide=2` 或 `slideId`）返回按页分组的结构 JSON 与毫秒级几何体检 `warnings`（`out_of_bounds`、`overlap`、`text_overflow`）；`GET /api/v1/pages/:id/markdown` 返回按页线性化的 Markdown 与演讲者备注。
- 纯矢量视觉预览：`GET /api/v1/pages/:id/slides/:slideRef/svg` 返回单页 `image/svg+xml`，零浏览器依赖供 Agent 复核版面。
- 语义化编辑：`POST /api/v1/pages/:id/slides` 传 `{ "operations": [...], "baseRevision"?, "requestId"? }`，支持 `add_slide`、`update_slide`、`relayout_slide`、`move_slide`、`duplicate_slide`、`delete_slide`、`upsert_element`、`delete_element`、`set_deck_config`；`PATCH /api/v1/pages/:id` 支持更新 `slides` 页级主题与翻页动效配置。

## 搜索接口

`GET /api/v1/search` 在令牌账号可见的全部空间中搜索页面，覆盖个人空间与团队知识库。排序与界面 ⌘K 快速查找一致：标题前缀命中、标题包含命中、正文行命中；同档位按更新时间倒序。回收站中的页面不参与结果。

默认只返回活跃页面：已归档（`shelved`）页面及其子树，以及已归档团队知识库中的页面不进入默认 `hits`，但在响应体中返回 `archivedTotal` 表示归档命中总数。需要查询已归档内容时传入 `include_archived`。

关键词与正文按 NFKC 归一化后比较：全角与半角、平假名与半角片假名、以及 `が` 与 `か` + U+3099 这类合成差异都不影响命中。拉丁字母不区分大小写。`hits` 里的 `title` 与 `excerpt` 保留页面原文，不做归一化。

| 参数 | 说明 |
| --- | --- |
| `q` | 必填关键词，首尾空白忽略；空值返回 400 |
| `space` | 可选；`personal` 限定个人空间，或团队知识库的 `spaceId`。无权限的空间返回 403 |
| `include_archived` | 可选；省略或 `false` 仅搜活跃页面；`true`（或 `1`）先返活跃再返归档命中；`only` 仅返归档命中 |
| `limit` | 可选；每页条数，默认 12，上限 100 |
| `offset` | 可选；结果偏移，默认 0 |

返回：

```json
{
  "hits": [
    {
      "id": "页面 ID",
      "title": "页面标题",
      "scope": "user:<id> 或空间 ID",
      "space": "个人空间 或知识库名称",
      "crumb": "祖先页面标题，以 / 分隔",
      "excerpt": "正文命中行截取（仅正文命中时出现）",
      "blockId": "正文命中段落 ID（仅正文命中时出现）",
      "archived": true
    }
  ],
  "total": 3,
  "archivedTotal": 2,
  "hasMore": false,
  "nextOffset": null
}
```

`archived` 仅在命中属于已归档页面或已归档团队知识库时出现。个人空间的闪念及其批注也会返回在 `hits` 中：此时 `kind` 为 `"memo"`，`title` 为摘要，`createdAt` 为原始创建时间；若命中批注，还附带 `"memoParentId": "<主闪念 ID>"` 与 `"memoComment": true`。个人空间的极简待办同样会返回在 `hits` 中：此时 `kind` 为 `"todo"`，携带 `title`、`createdAt`、`completed`（布尔值）与 `completedAt`。正文命中行截取最多 90 个字符。无命中返回空 `hits` 与 `total: 0`。

## 闪念接口

闪念仅存在于账号私有个人空间（`user:<id>`），不进入普通页面目录、关系图谱或团队知识库。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/memos` | 列出个人空间闪念流（支持 `limit`、`cursor`、`filter`、`tag`、`q`、`around`） |
| POST | `/memos` | 创建一条闪念或 1 层批注（`parentId`） |
| PATCH | `/memos/:id` | 修改闪念正文、附件或置顶状态 `pinned` |
| DELETE | `/memos/:id` | 闪念默认软删进回收站；带 `?permanent=true` 彻底删除；批注直接删除 |
| POST | `/memos/:id/restore` | 恢复回收站中的闪念 |
| POST | `/memos/:id/promote` | 将闪念转为正式 `document` 页面，保留原 ID 与反向链接并合并批注 |
| GET | `/memos/tags` | 返回分级标签树（`tags`）及置顶标签列表（`pinnedTags`） |
| PUT | `/memos/tags/pinned` | 保存置顶标签列表 `{ tags }` |
| POST | `/memos/tags/rename` | 批量重命名标签 `{ from, to }` |
| POST | `/memos/tags/delete` | 从所有未入站闪念正文中移除标签 `{ tag }` |

创建与筛选要点：

- `GET /memos` 的 `filter` 可选 `all`、`pinned`、`commented`、`untagged`、`trashed`；传 `tag=parent` 会同时匹配 `#parent` 与 `#parent/...`；传 `around=<memoId>` 返回能包含该卡片的窗口结果。默认按 `pinned DESC, created_at DESC` 排序。
- `POST /memos` 接受 `markdown`、`text` 或无损 `blockTree`（三者互斥；可与 `attachments` 并存）、可选 `parentId`（仅允许指向顶层闪念，不可嵌套）、可选 `pinned` 与 `mentionPageIds`。`attachments` 支持任意已上传的个人空间图片、音频（可带可选 `duration` 秒数）或普通文件附件，仅传附件亦可创建闪念或批注。`PATCH /memos/:id` 同样支持传入 `blockTree`，响应始终附带 `blockTree`。
- 闪念与 `#tag`（含多级 `#工作/设计`）自动从正文提取并索引；添加或删除批注不会改变父闪念的 `created_at` 排序位置。
- `GET /pages` 与 `/api/records/personal/pages` 不返回 `kind: "memo"` 与 `kind: "todo"` 记录。

## 极简待办接口（仅个人空间）

极简待办仅存在于账号私有个人空间（`user:<id>`），记录创建时间与精确到分钟的完成时间，支持关联 `0..N` 篇跨空间可读页面（含双向反向链接），不进入普通页面目录、关系图谱或团队知识库。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/todos` | 列出个人待办、统计（`counts`）、已完成日期树（`days`）与颜色类型名（`colorLabels`） |
| POST | `/todos` | 创建一条待办，支持 `title` / `titleContent`、`note`（Markdown）/ `blockTree`、`attachments`、`color`、`pinned`、`order`、`linkedPageIds`、`completed`、`completedAt` |
| PATCH | `/todos/:id` | 更新待办标题（含富文本链接）、备注/块树、附件、关联页、背景色（`color`）、置顶、排序或完成状态/补录时间 |
| PUT | `/todos/colors` | 设置或清空个人待办颜色类型名称 `{ labels }` |
| DELETE | `/todos/:id` | 默认软删进回收站；传 `?permanent=true` 彻底删除 |
| POST | `/todos/:id/restore` | 从回收站恢复待办 |

筛选与时间约定：

- `GET /todos` 支持 `status`（`active` / `completed` / `all` / `trashed`）、`date`（`YYYY-MM-DD`）、`from` / `to`、`pageId`（按关联页或正文提及筛选）、`color`（`gray|brown|orange|yellow|green|blue|purple|pink|red` 或 `none` 筛选无色）、`q`（按标题、备注、附件文件名或关联页标题搜索）、`tzOffset`（分钟偏移，与 JS `Date.prototype.getTimezoneOffset()` 一致）与 `limit`（最大 200），并一并返回 `colorLabels`（`{ [color]: "类型名" }`）。
- 返回的每条待办包含 `title`、`titleContent`（保留标题内链接的 `InlineContent`）、`note`（纯文本投影）、`noteMarkdown`（Markdown 投影）、`blockTree`（完整正文块树）、`color`（9 色名或 `null`）与 `attachments`（提取自块树的图片与文件附件列表）。
- `POST /todos` 与 `PATCH /todos/:id` 中的 `color` 支持 9 种内容背景色（`gray|brown|orange|yellow|green|blue|purple|pink|red`）；更新时传 `null` 或 `""` 可清除背景色。`PUT /todos/colors` 接受 `{ labels: { [color]: "名称" | null } }` 合并更新（传 `null` 或空串清除对应自定义名称）。
- `POST /todos` 与 `PATCH /todos/:id` 中的 `note` 按与页面/闪念相同的 Markdown 规则解析（支持链接、格式、子清单及 `/api/v1/files/personal?path=...` 图片/文件引用）；`note` 与 `blockTree` 互斥；`attachments` 支持任意已上传的个人空间图片或文件附件。仅传 `attachments` 或 `note` 创建待办时，标题可省略（服务端自动生成兜底标题）。
- 完成时间 `completedAt` 为 ISO 时间戳；设为已完成未传 `completedAt` 时由服务端记录当前时间；传 `completed: false` 或 `completedAt: null` 则退回未完成。
- 关联的每篇页面返回 `{ pageId, title, icon, status }`；原页面入回收站或彻底删除后分别呈现 `trashed` / `deleted`，不破坏待办记录本身。

## 批量导入接口（分片与断点续传）

Agent 与网页端共用同一套落盘分片导入协议，支持将本地 Obsidian 笔记库、Notion 导出 zip 或 OneNote 离线包（`.onepkg`、单分区 `.one`、本地笔记本 zip）迁移到个人空间、指定父页面或团队知识库。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| POST | `/imports` | 创建分片上传会话，预检权限、父页面、配额与磁盘空间 |
| PUT | `/imports/:id/parts/:index` | 上传单个二进制分片（支持多通道并发与幂等重试） |
| POST | `/imports/:id/complete` | 校验分片齐备（及可选 `sha256`）并投入 FIFO 后台导入队列 |
| GET | `/imports` | 列出当前可见的活跃、近期完成及未关闭失败导入任务 |
| GET | `/imports/:id` | 查询任务进度、已收分片 `receivedParts` 或最终报告 |
| DELETE | `/imports/:id` | 取消上传中、排队中或解析中的导入任务并清理临时文件 |
| POST | `/imports/:id/dismiss` | 关闭已失败或已完成的终端占位提示 |

### 创建会话与目标挂载

```json
{
  "source": "obsidian",
  "totalBytes": 104857600,
  "partSize": 8388608,
  "parentId": "可选的目标文档父页面 ID",
  "spaceId": "可选的目标团队知识库或空间 ID",
  "title": "MyVault",
  "mode": "可选（仅 source=onenote）：auto（默认，智能判定）| canvas | document",
  "keepRootFolder": "可选布尔值（仅 source=folder）：指定 parentId 时是否保留最外层文件夹作为父页下的子页（默认 false）",
  "sha256": "可选的 64 位小写 hex 整包校验和"
}
```

- `source` 取值为 `"folder"`、`"obsidian"`、`"notion"` 或 `"onenote"`。
- **本地文件夹导入（`source: "folder"`）**：上传本地文件夹打包的 `.zip`（保留多级目录层级并映射为父子页面树）。自动兼容 UTF-8 / UTF-8 BOM / UTF-16 BOM / GBK(GB18030) 编码并拦截含 NUL 字节的二进制文件：`.md` / `.markdown` 按 Markdown 解析，`.txt` 与可读无扩展名纯文本按原样段落导入（保留换行与空行，不误解析 Markdown 语法），常见代码/配置文件（如 `.sql` / `.php` / `.json` / `.xml` / `.yaml` / `.csv` / `.ini` / `.log` 等）按带语言标识的代码块页导入，`.html` / `.htm` 提取可读结构化正文（无正文时无损回退为 HTML 代码块）；自动忽略 `.DS_Store` / `__MACOSX` / `Thumbs.db` / `.git/` / `node_modules/` 等系统噪声，图片、PDF 等非文本二进制文件不建空页并在 `result.skippedFiles` 与 `warnings` 中汇总报告。
- **OneNote 导入（`source: "onenote"`）**：直接上传 `.onepkg`（MS-CAB 离线笔记本包）、单个 `.one` 分区文件或包含 `.onetoc2` / `.one` 的 `.zip` 即可（无需提前转为 Markdown）；`mode` 默认为 `"auto"`（含手写墨迹 `Ink`、非单列自由排布容器或独立定位媒体自动转为 `canvas` 画布页并保留 `canvas_ink` / `canvas_card`，纯线性笔记转为 `document` 文档页），也可强制 `"canvas"` 或 `"document"`。已加密的 `.one` 分区会在 `warnings` 中告警跳过而不中断其余分区；最终 `result` 额外附带 `canvasPages`、`documentPages` 与可选 `skippedSections`。
- `partSize` 可省略（默认 `8 MiB`，合法范围 `1024`–`16 MiB`）。
- **直接展开挂载**：指定 `parentId` 时，自动继承父页面所属空间，剥离归档共有的最外层根目录（如 `MyVault/`）后，顶层文件夹页、顶层笔记页与 `.base` 数据库直接设置 `parent_id = parentId`（不额外套外框容器页，不修改父页面自身正文），报告返回 `parentPageId` 与 `topLevelPageIds`。
- **仅指定 `spaceId`**：团队知识库默认挂载到其首页（`home_page_id`）下直接展开；都不指定时在个人空间新建「`Obsidian 导入 — <库名>`」／「`Notion 导入`」／「`OneNote 导入 — <笔记本或分区名>`」容器页。
- 只读令牌（403）、无权限或非文档/已归档父页面（403/404/409/400）、超出空间限额（413）或磁盘可用空间不足（507）在建会话时立即拒绝。

### 多通道上传、断点续传与后台隔离

- `PUT /api/v1/imports/:id/parts/:index` 接收原始二进制分片体（`index` 从 `0` 开始），服务端按 `offset = index * partSize` 直接随机写盘，支持并发乱序上传与同分片幂等重传；未完成的上传会话在 24 小时内支持重启后通过 `GET /api/v1/imports/:id` 查询 `receivedParts` 续传。
- 解析支持 ZIP64（按文件偏移随机读取，不把整包读入堆内存），并在低优先级、带堆内存上限的独立子进程中执行；准备阶段（扫描、Markdown／`.base` 解析、写附件）不阻塞主服务普通读写，仅最后单事务原子提交 `bulkTransaction` 的极短窗口进入写保护（其他写请求返回 503）。
- 进行中与未关闭失败任务会在网页端侧边栏目标父页下以纯虚拟占位条目呈现（不写入 `records` 表），点击可查看实时进度与取消操作。

## 整体导出接口

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/export` | 流式下载当前账号（或指定 `?space=`）的完整工作区 zip 导出包 |

- **认证与权限**：同时支持 `read` 与 `write` Bearer 令牌，严格遵守令牌的 `allowedScopes` 白名单与成员角色；省略 `space` 时导出令牌获准访问的全部可见范围（个人空间及已加入的共享空间／团队知识库）。传入未授权空间返回 `403`（`code: "scope_forbidden"`），传入非成员或不存在空间返回 `403`，多余查询参数返回 `400`。
- **可选筛选**：`GET /api/v1/export?space=personal` 仅导出个人空间；`?space=<spaceId>` 仅导出指定共享空间或团队知识库。
- **归档结构**：流式返回 `application/zip`（带 `Content-Disposition: attachment; filename="notes-export-YYYY-MM-DD.zip"`）。内含根目录 `README.md` 与 `export.json` 清单，以及按空间分目录的 `pages/`（普通笔记导出为 `.md`，导入的源码/配置/纯文本及 Typst 页面自动还原为原文件名与原始纯文本内容，图片/文件使用相对链接指向同范围 `attachments/`）、`trash/`（回收站镜像）、`attachments/`（全部图片与文件附件）和 `records.json`（无损原始记录，含页面、块、历史版本与个人设置）。
- **并发保护**：与网页端账号导出共享单用户并发上限 1、全站并发上限 2 的限流保护；超出分别返回 `429` 或 `503`（`code: "export_busy"`）。

## 数据库接口

以下路径也以 `/api/v1` 开头。数据库条目是以 Database 为父页面的普通文档。正文继续使用页面与 `operations` 接口。数据库及条目创建、属性和视图修改均使用 Bearer 令牌，不需要浏览器会话。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| POST | `/databases` | 创建 Database |
| POST | `/databases/from-pages` | 新建 Database 并将已有普通页面批量聚合为有序行 |
| GET | `/databases/:id` | 读取 Database、配置和修订 |
| POST | `/databases/:id/properties` | 新增属性 |
| PATCH | `/databases/:id/properties/:propertyId` | 修改属性 |
| POST | `/databases/:id/views` | 新增视图 |
| PATCH | `/databases/:id/views/:viewId` | 修改视图 |
| POST | `/databases/:id/rows` | 创建条目及属性值 |
| PATCH | `/databases/:id/rows/:rowId` | 修改条目标题与属性值 |
| DELETE | `/databases/:id/rows/:rowId` | 将数据库条目移入回收站 |
| POST | `/databases/:id/query` | 只读查询条目 |

### 创建 Database

```json
{
  "requestId": "uc-db-001",
  "title": "UC",
  "database": {
    "title_name": "UC 名称",
    "properties": [
      {"id":"number","name":"UC 编号","type":"text"},
      {"id":"status","name":"状态","type":"status"},
      {"id":"priority","name":"优先级","type":"select","options":["P1","P2","P3"]}
    ],
    "views": [
      {"id":"table","name":"全部 UC","kind":"table"}
    ]
  }
}
```

可选 `parentId` 和 `spaceId` 沿用页面的位置语义。两者同时提供时，空间必须一致。新建共享根数据库须具有空间所有者权限。编辑者可以在已有共享父页面下创建数据库。归档页面及其子树不能作为新内容的位置。

省略 `database` 时，创建空属性与一个 Table 视图。省略 `views` 时，同样建立 Table。显式提供的视图列表不能是空数组。返回 `201` 和页面对象。`page.kind` 为 `database`，`page.database` 包含实际配置。

属性类型为 `text`、`number`、`select`、`multi_select`、`status`、`date`、`person`、`image`、`checkbox`、`url`、`email`、`phone`、`relation`、`formula`、`created_time`、`last_edited_time`、`created_by`、`last_edited_by` 和 `id`。视图类型为 `table`、`board`、`list`、`gallery` 和 `calendar`。属性和视图使用调用方指定的稳定 `id`。属性 ID `name` 保留给标题列。单库最多 100 个属性和 100 个视图。单个选项属性最多 100 个选项。数据库配置支持可选字段 `sub_items_parent`（指向本库一个正向自关联属性 ID，用于表格树状子项目展示）。

`formula` 属性通过 `formula` 字段存放只读表达式（如 `prop("单价") * prop("数量")`、`if(prop("完成"), "已完成", "进行中")`、`dateBetween(prop("截止"), today(), "days")`），读取与查询时动态求值，写入行 `properties` 时返回 `400`；非法语法在配置写入时返回 `400`。

`relation` 属性使用 `relation_database` 指定目标数据库的页面 ID，必填且创建后不可修改。`relation_limit` 为 `unlimited`（默认）或 `1`；`relation_two_way` 为 `true` 时，服务器在目标库上建立镜像属性：其 `relation_database` 指回来源库，`relation_origin` 为正向属性 ID。镜像属性不携带方向字段。`relation_backlink_name` 命名镜像属性，省略时使用来源库标题。自关联（`relation_database` 等于本库 ID）允许。`relation_two_way` 不能在新库建立时提供——库尚无页面可落镜像——先建库再添加属性。`relation_backlink_name` 仅在 `relation_two_way` 为 `true` 时提供。修改 `relation_two_way` 会同步建立或移除镜像；修改 `relation_backlink_name` 会重命名已有镜像。删除关联属性时移除其镜像。镜像写入要求目标库可写，写入在同一事务提交。

`created_time`、`last_edited_time`、`created_by`、`last_edited_by` 和 `id` 是只读元数据列。它们读取条目自身记录的创建、更新、归属和标识字段，不写入 `properties`。对它们写入 `properties` 返回 `400`。

Board 缺少可分组属性时，系统按界面规则补充 Status。Calendar 缺少日期属性时，系统补充 Date。返回值包含生成的属性 ID。

### 从已有页面聚合创建 Database（`POST /databases/from-pages`）

```json
{
  "requestId": "uc-db-from-pages-001",
  "pageIds": ["page_a", "page_b", "page_c"],
  "title": "汇总数据库",
  "parentId": "可选的目标父页面 ID（null 表示个人顶层；省略时沿用首个页面父位置）"
}
```

新建一个空白 `database` 页面，并按 `pageIds` 顺序将选中普通 `document` 页面移入成为数据库条目（若同时传入了某页面的祖先和子孙，自动保留祖先与完整子树）。不能包含 `database`/`app`、已单独分享的根页面、已收纳页面或团队知识库首页（返回 400）。返回 `201` 和 `{ id, title, movedPageIds, rowCount, page }`；支持 `requestId` 幂等重放。

### 修改属性与视图

新增属性：

```json
{"requestId":"uc-add-date-001","baseRevision":"数据库 revision","property":{"id":"due","name":"截止日期","type":"date"}}
```

修改属性：

```json
{"requestId":"uc-rename-001","baseRevision":"数据库 revision","property":{"name":"处理状态"}}
```

PATCH 不接受 `property.id`。修改类型使用 `property.type`，并复用界面规则。转为 Select 或 Multi-select 时，已有文字值加入选项。转为 Status 时，已有文字值加入状态选项。类型变更保留原属性 ID 和条目值。

Select 和 Multi-select 使用 `options` 选项名列表。两者共用 `option_colors` 保存选项颜色：对象以选项名为键，值为 `default` 或九种内容颜色之一（`gray`、`brown`、`orange`、`yellow`、`green`、`blue`、`purple`、`pink`、`red`）。键必须引用已存在的选项，否则返回 `400`。`option_colors` 整体替换；省略时保留。

Status 使用 `status_options` 自定义状态。每项包含 `id`、`name`、`group` 和 `color`。`group` 为 `todo`、`progress` 或 `complete`。系统按此组顺序保存，同组保留输入顺序。`color` 为 `default` 或现有内容颜色。`default_status` 使用状态选项的 ID；传 `null` 清除自定义默认值。状态列表至少保留一项。名称不能重复。

修改选项名称时保留其 ID。系统在同一事务更新相应条目与视图筛选。删除状态选项后，原值清空并使用默认状态；对应视图取消该筛选。修改 Select 选项不会删除条目中已有的原始文字值。重命名或删除 Select 选项通过 `options` 整体替换完成，不会重写条目值；条目中的原名称仍保留。

PATCH 镜像属性（携带 `relation_origin`）不允许修改类型或方向字段。`relation_database` 在创建后保持不变。

新增视图的请求体使用 `view`：

```json
{"requestId":"uc-board-001","baseRevision":"数据库 revision","view":{"id":"board","name":"状态看板","kind":"board","group_by":"status"}}
```

视图 PATCH 只需提交要修改的字段。例如：

```json
{"requestId":"uc-filter-001","baseRevision":"数据库 revision","view":{"filter":{"property_id":"status","value":"In progress"},"sorts":[{"property_id":"priority","direction":"asc"}]}}
```

视图配置沿用现有 `filter`、`sorts`、`group_by`、`date_by`、`minimal`、`card_preview`、`card_properties`、`widths` 和 `wrap` 字段，并支持 `filters`、`hidden` 和 `calcs`。PATCH 不接受 `view.id`。`filter: null` 清除全部筛选（含 `filters`）。`sorts: []` 清除排序。`hidden: []` 显示全部列，`calcs: {}` 清除汇总，`group_by: ""` 清除分组。

`filters` 是条件列表，条目之间按 AND 组合。每项是一个条件 `{"property_id","op","value"}`，或一个条件组 `{"logic":"and"|"or","conditions":[…]}`。最多一个组，组内不能再含组。`op` 省略时使用该属性类型的默认运算符；`is_empty` 与 `is_not_empty` 不需要 `value`。写入 `filters` 会清除旧的单值 `filter` 字段；读取时非空 `filters` 优先，仅含 `filter` 的视图按一条 `is` 条件理解。写入 `filter` 同样清除 `filters`。`filters: []` 清除筛选。

可用运算符按类型区分：文字类（text、url、email、phone、person、formula、created_by、last_edited_by、id）为 `contains`、`not_contains`、`is`、`is_not`、`is_empty`、`is_not_empty`；number 为 `eq`、`neq`、`gt`、`gte`、`lt`、`lte` 加两个空值运算符；date 与两个时间元数据列为 `before`、`after`、`on_or_before`、`on_or_after`、`is` 加两个空值运算符；checkbox 只有 `is`（值为 `true` 或 `false`）；select 与 status 为 `is`、`is_not` 加两个空值运算符；multi_select 为 `contains`、`not_contains` 加两个空值运算符。image 不可筛选。选项类属性的 `value` 必须是已存在的选项名。

`hidden` 是不绘制的属性 ID 列表，作用于 table 列与 list、gallery 的条目摘要。标题列不能隐藏。`calcs` 以列 ID（属性 ID 或 `name`）为键，值为汇总函数：`count`、`count_unique`、`count_empty`、`count_not_empty`；number 与 formula 另有 `sum`、`avg`、`min`、`max`；checkbox 另有 `checked`、`unchecked`、`percent_checked`；date 与时间列另有 `earliest`、`latest`。汇总对筛选后的条目集合计算。`group_by` 在 table 与 list 上接受 Status、Select、Multi-select、Person、Checkbox 与 Date 属性，条目按值分行并显示分组头；board 仍只接受 Status 或有选项的 Select。

配置更新要求数据库 `baseRevision`。新增返回 `201`，修改返回 `200`。两者均返回当前数据库页面对象。旧修订返回 `409`。数据库标题使用现有页面 PATCH 修改。

### 创建与修改条目

```json
{
  "requestId":"uc-row-001",
  "baseRevision":"数据库 revision",
  "title":"创建笔记",
  "text":"参与者：小黑笔记用户。\n主流程：输入标题和正文，系统保存。",
  "properties":{"number":"UC-01","status":"Not started","priority":"P1"}
}
```

创建要求数据库 `baseRevision`。创建条目不改变数据库配置修订，因此多条创建可以使用同一配置修订。返回 `201` 和条目页面对象。正文初始值与普通页面创建规则一致：可用 `markdown` 代替 `text` 写入带格式正文，两者互斥。

修改条目：

```json
{
  "requestId":"uc-status-001",
  "baseRevision":"条目 revision",
  "databaseRevision":"数据库 revision",
  "properties":{"status":"In progress"}
}
```

修改可以提供 `title`、`properties` 和 `propertyFiles`。省略的属性保留。`properties` 中的 `null` 清除该值。修改要求条目与数据库的当前修订。条目必须属于路径指定的数据库。正文追加或格式修改继续使用 `/pages/:id/operations`。`propertyFiles` 的每个值是 `StoredFile` 数组，校验规则与「附件接口」一致；用 `PUT /files/:scope` 上传即可取得合法引用。

值规则：

`properties` 的值在存储层是字符串，但 JSON 标量自动归一化：布尔 `true`/`false`、数字 `42`/`12.5` 按字符串处理，字符串数组如 `["a","b"]` 按 JSON 数组字符串处理。筛选条件的 `value` 同样接受标量。

- Text、Url、Email、Phone 和 Person 使用文字。Person 是显示名，不关联账号 ID。
- Number 使用数字（`12.5` 或 `"12.5"`），或空字符串。支持正负号、小数和科学计数法；非数字返回 `400`。
- Select 使用已定义的选项名称，或空字符串。
- Multi-select 使用选项名列表。值保存为 JSON 数组字符串，例如 `["P1","P2"]`；JSON 数组 `["P1","P2"]`、逗号分隔的名称列表同样接受（名称不含逗号时）。每个名称必须是已定义选项，否则返回 `400`。空字符串清空。
- Status 使用状态选项名称。未设置或清空时，界面使用默认状态。
- Relation 使用页面 ID 的 JSON 数组字符串，例如 `["page_a","page_b"]`；单个 ID 也接受并规范化为数组。每个 ID 必须是目标数据库的一条现有条目，否则返回 `400`。`relation_limit` 为 `1` 时最多一条。`null` 或空字符串清空。写入关联时，镜像一侧的对应条目在同一事务中加入或移除反向链接：双向关联保持两侧一致。镜像写入要求目标库可写，不可写时整个请求失败（403），两侧不部分提交。
- Date 使用真实的 `YYYY-MM-DD` 日期，或区间 `YYYY-MM-DD/YYYY-MM-DD`，或空字符串。结束日期早于开始日期时系统按顺序保存。
- Checkbox 使用布尔 `true` 或字符串 `"true"`；`false` 与 `"false"` 均归一化为空字符串。
- Image 使用 `propertyFiles`，不写入字符串 `properties`。每格最多 50 张图片。
- 元数据列（`created_time` 等）与 `formula` 列只读，写入返回 `400`。

`propertyFiles` 按图片属性 ID 保存已有 `StoredFile` 引用数组。文件必须已经存在于条目所属空间，且类型、大小和归属信息匹配。引用不上传附件字节。空数组清空该图片单元格。

条目响应保留原有 `page.properties` 与 `page.property_files`。额外的 `values` 按属性 ID 返回非图片属性的界面有效值，包括默认状态和元数据列的记录值。

### 查询条目

```json
{
  "viewId":"table",
  "filters":[{"logic":"or","conditions":[
    {"property_id":"status","op":"is","value":"Not started"},
    {"property_id":"amount","op":"gt","value":"10"}
  ]}],
  "sorts":[{"property_id":"priority","direction":"asc"}],
  "query":"笔记",
  "offset":0,
  "limit":100
}
```

查询是只读操作。只读令牌可以调用。省略 `viewId` 时使用第一个视图。提供 `filters`、`filter`、`sorts` 时，仅覆盖本次查询的对应配置，不保存视图。`filters` 优先于 `filter`；`filters: []` 或 `filter: null` 表示本次不筛选。`query` 搜索条目标题。

`filters` 的结构与视图字段一致：条件列表按 AND 组合，可含一个 `and`/`or` 条件组。运算符按属性类型区分，同视图 `filters` 一节。`filter` 保留旧语义，是 Select 或 Status 的一个等值条件。排序支持标题列 `name` 和非图片属性。Select 与 Status 按选项顺序排序。Number 按数值排序，非数字值位于末尾。Date 按日期或区间开始日排序。Checkbox 未勾选在前、已勾选在后。Multi-select 按第一个选项名排序。Relation 按第一个链接页面的标题排序。其他值使用界面的自然数字文字排序（不区分大小写，数字段按数值大小比较，例如 `001-2` 排在 `001-10` 之前）。空值在两个排序方向都位于末尾（Checkbox 的空值即未勾选，不视为空值）。同值保留条目原顺序。

Relation 的筛选运算符为 `contains`、`not_contains`、`is_empty`、`is_not_empty`；`value` 为页面 ID。汇总仅支持 `count` 和 `count_unique`。`group_by` 不接受 Relation。

```json
{"databaseId":"数据库 ID","revision":"数据库 revision","rows":[],"total":0,"hasMore":false,"nextOffset":null}
```

`rows` 为条目页面对象数组，包含 `values`。`limit` 默认 100，范围为 1–100。`offset` 默认 0。存在后续结果时，`nextOffset` 为下次位置。分页不保留跨请求快照；其他人修改内容后，后续查询使用当前数据。

### 幂等与错误

所有数据库写接口要求 `requestId`。同一账号的这些接口共用请求 ID 空间。重试须保持方法、路径和完整输入一致。服务器返回首次状态与响应，不重复创建或修改。相同 ID 用于其他路径或输入返回 `409`。

重放仍检查当前内容权限。原结果可能早于当前内容。继续修改前先读取最新对象。结果在事务提交后返回；失败请求不缓存成功结果。每个请求原子执行，多请求任务保留先前已完成内容。

数据库接口以及普通页面创建、更新严格拒绝未知字段。无效类型、属性、选项、日期和视图配置返回 `400`。`POST /pages` 可创建 `document`、`app` 或 `canvas`，不能通过额外字段创建 `database`。

## 结构化修改

多人正在编辑时，优先使用 `operations`。先读取页面，取得 `collaboration.epoch`（或等价别名 `collaboration.generation`）、`revision` 和目标块的 `id`。请求体传 `epoch` 或 `generation` 均可。Agent 不需要浏览器 Cookie，也不需要连接浏览器 WebSocket。

```http
POST /api/v1/pages/:id/operations
Content-Type: application/json

{
  "requestId": "release-note-insert-001",
  "generation": "GET 返回的 generation",
  "operations": [
    {"type":"insert_text","blockId":"目标块 ID","index":"end","text":"\n补充发布说明。"}
  ]
}
```

`index: "start"` 和 `index: "end"` 使用提交时的当前位置。它们可以省略 `baseRevision`。同代次的普通输入通过服务端语义协作引擎合并；需要基于精确操作序号提交时可附带 `baseSeq`（省略时按 `baseRevision` 或最新序号合并）。

数值范围和结构操作必须携带 `baseRevision`：

```json
{
  "requestId": "release-format-002",
  "generation": "GET 返回的 generation",
  "baseRevision": "GET 返回的 revision",
  "operations": [
    {"type":"format_text","blockId":"目标块 ID","index":0,"length":4,"marks":{"bold":true}}
  ]
}
```

| 操作 | 参数 | 结果 |
| --- | --- | --- |
| `insert_text` | `blockId, index, text, format?` | 在起点、终点或数值位置插入；`format: "markdown"` 时按行内 Markdown 解析标记（code、粗斜体、链接），不产生新块 |
| `delete_text` | `blockId, index, length` | 删除指定文字范围 |
| `format_text` | `blockId, index, length, marks` | 修改指定范围的格式 |
| `insert_block` | `id?, parentId?, afterId?, text?, kind?, color?, format?, file?, embed?, frame?, shape?, edge?, ink?` | 插入块（支持画布原语及卡片子块）；`id` 可选用于单批内先建节点再连线；`format: "markdown"` 解析行内标记；提供 `file`（`StoredFile`）时 `kind` 强制为 `file` |
| `update_block` | `blockId, kind?, color?, embed?, frame?, shape?, edge?, ink?` | 原位更新块字段（如画布拖拽/缩放 `frame`、配色 `color`、形态 `shape`、连线 `edge` 或墨迹 `ink`，支持部分 `frame` 补丁）；传 `null` 清除对应可选字段 |
| `insert_blocks` | `markdown, parentId?, afterId?` | 把 Markdown 展开为块树插入（标题、列表、表格、代码块等）；画布页面须传 `parentId` 指定目标 `canvas_card` |
| `insert_image` | `blockId, index, file, width?` | 在文字段落内插入行内图片提及，`file` 必须是图片 `StoredFile`，`width` 取 16–10000 |
| `insert_page_link` | `blockId, index, pageId, expanded?, locked?` | 在段落内插入页面链接提及；`expanded: true` 把目标页就地展开渲染（小应用即显示为运行中的 iframe），`locked: true` 使其在展开态只读 |
| `delete_block` | `blockId` | 删除块及其子树 |
| `move_block` | `blockId, parentId?, order` | 在本页移动块；`parentId: null` 表示顶层 |

数值索引和长度使用 UTF-16。emoji 可能占两个单位，原子提及占一个单位。范围不能切开代理对。`format_text.marks` 支持 `bold`、`italic`、`underline`、`strike`、`code`、`link` 和 `color`。布尔格式用 `true` 设置，用 `null` 清除。

每次最多提交 100 项操作。修改失败时整批回滚。成功返回页面对象和最新 `collaboration`。Agent 应保留返回值，供后续操作使用。

Linked view 以页面链接 mention 的字段表达：`expanded: true` 就地展开，`locked: true` 在块内只读，`view` 固定一个数据库视图 ID。字段随块树记录保存。`insert_page_link` 可写入 `expanded`/`locked`（如嵌入小应用页面就地渲染）；`view` 字段仍无 HTTP 写路径，固定视图使用窗口命令 `create_page`（`expanded` + `locked`，数据库链接自动固定首个视图）或 `update_block`（`view` 指定视图，`""` 清除，含 `view` 的请求隐含 `expanded: true`）。

`requestId` 必须在该账号中唯一。网络重试使用相同 ID 和完全相同的输入。服务器返回原结果，不重复插入。相同 ID 配合不同输入返回 409。重试仍会检查当前权限。原结果可能早于当前页面，继续编辑前应重新读取。

收到 409 后，Agent 应读取当前页面，再决定新操作。不得只替换旧请求的代次并重发旧范围。

## 版本接口

保存检查点：

```http
POST /api/v1/pages/:id/checkpoint
Content-Type: application/json

{"summary":"批量修改前","pinned":true}
```

- 默认保存自动检查点（`pinned` 为 false/省略），自动检查点按单页最多 20 条、30 天、10 MiB 滚动清理。
- 传入 `"pinned": true` 时保存为手动固定版本（名称 `summary` 留空默认为 `"手动保存"`），**不参与自动淘汰与合并**，单页最多保留 10 个固定版本；超过 10 个返回 `409`（`code: "pinned_limit_reached"`），需先删除旧固定版本。
- 返回 `PageVersion`，包含 `id`、`page_id`、作者、时间、摘要、`pinned`（仅固定版本为 `true`）和完整快照。版本列表返回同样的对象数组。

删除手动保存的固定版本：

```http
DELETE /api/v1/pages/:id/versions/:versionId
```

仅允许删除 `pinned: true` 的手动保存版本（自动检查点返回 `400` `not_pinned`）。权限规则：个人空间由所有者删除；共享空间与团队知识库中仅允许**版本保存者本人**或**空间管理员（`owner` / `admin`）**删除，其他编辑者或只读成员返回 `403`。成功返回 `{"deleted":true,"id":"版本 ID"}`。

恢复版本：

```http
POST /api/v1/pages/:id/restore
Content-Type: application/json

{"versionId":"版本 ID","baseRevision":"可选的当前 revision"}
```

恢复保留当前页面位置、归档状态和分享范围。服务器先保存恢复前的版本。提供 `baseRevision` 时，旧修订返回 409。恢复成功后建立新代次，并返回当前页面和协作元数据。旧代次的待提交更新不能写入。

读取页面活动时间线：

```http
GET /api/v1/pages/:id/events
```

返回按时间顺序排列的页面活动事件数组（包含事件 `id`、操作摘要、作者署名与时间戳；`read` 令牌可调用）。

## 错误

```json
{"error":"页面已被修改。请重新读取。","code":"conflict"}
```

| 状态 | 含义 |
| --- | --- |
| 400 | 输入无效 |
| 401 | 会话或令牌无效 |
| 403 | 账号或令牌无权执行 |
| 404 | 页面、版本或接口不存在 |
| 409 | 修订冲突，或操作与当前状态冲突 |
| 413 | 请求过大 |
| 429 | 登录或注册尝试过多 |

内容写入在 SQLite 事务提交后返回成功。结构化 `operations`、页面组织与生命周期写接口、数据库写接口以及携带 `requestId` 的 `POST /pages` 均提供请求 ID 去重。普通文档的 `POST /pages` 未传 `requestId` 时不做去重；若响应丢失，Agent 应先查询页面，避免重复创建。

## 令牌身份与会话管理

以下路径使用浏览器会话，不签发 Bearer 令牌。它们管理 Agent 身份本身，所以不向 Agent 开放。

- `GET /api/tokens`：列出账号令牌。`id`、`name`、`displayName`、`avatar`、`access`、`embed`、`createdAt`、`lastUsedAt`。`avatar` 取 `preset:<id>`、`upload:<文件>` 或 `initial`。
- `GET /api/tokens/presets`：列出头像预设 `id` 与 `name`。客户端自带预设图；`preset:<id>` 头像不经过网络加载。
- `POST /api/tokens`：创建令牌。`name`、`access`，可选 `displayName`、`avatar`、`embed`。只在本响应返回一次 `token` 原文。
- `PATCH /api/tokens/:id`：改 `displayName`、`avatar`、`embed`。只影响此后的署名，不回写历史快照。关闭 `embed` 立即使该令牌的嵌入会话失效。
- `PUT /api/tokens/:id/avatar`：上传头像图片，服务端裁为 webp。存储范围随令牌，撤销时删除。
- `GET /api/tokens/:id/avatar/:path`：读上传头像。
- `GET /api/tokens/:id/activity`：该令牌最近 100 条写操作。`action`、`pageId`、`pageTitle`、`versionId`、`createdAt`，按时间倒序。只读操作不记录。
- `DELETE /api/tokens/:id`：撤销。令牌立即 401，事件与头像删除，其嵌入会话一并删除。

## 嵌入会话（工作台 iframe）

勾选 `embed` 的令牌可以把整个网页端嵌进第三方工作台 iframe。令牌以自身身份换取一次性票据，票据在 iframe 导航中核销，得到一张跨站会话 Cookie（`notes_embed`，`HttpOnly; Secure; SameSite=None; Partitioned`）。会话里的浏览行为按令牌身份执行：内容读写受 `access` 约束，账号、认证、成员与令牌管理一律拒绝，令牌撤销或关闭 `embed` 时会话立即失效。

- `POST /api/v1/embed/tickets`：签发票据。仅 `embed` 令牌的 Bearer 可调。父页源从 `Origin` 请求头或请求体 `origin` 取得（两者同时给出必须一致）；缺省或冲突返回 400。返回 `{ ticket, expiresAt }`，有效期 60 秒。跨站调用已被写闸豁免。
- `GET /api/v1/embed/session?t=<ticket>`：核销票据。设计为 iframe `src` 的顶层导航调用：要求 `Sec-Fetch-Dest: iframe`，父页源按 `Referer`（缺省回退 `Origin`）核对与票据声明一致，不一致或缺席返回 403；票据无效、过期或重放返回 401。成功时 302 到 `/` 并写入会话 Cookie；仅持该会话的框架响应返回 `Content-Security-Policy: frame-ancestors 'self' <声明源>`，其余响应仍 `X-Frame-Options: DENY`。票据签发时的声明源是会话固定绑定的父页源，票据泄露不能把它换到别的源。

注意：跨站会话依赖 `SameSite=None`，生产部署需要 HTTPS；不支持 CHIPS 的旧浏览器按未分区存储处理。父页 `referrerpolicy="no-referrer"` 会导致核销 403。

会话接口的 `actor` 仍要求账号角色与空间权限。令牌的 `access: read` 只追加只读约束，不扩展权限。

## 授权请求（免手动令牌）

Agent 可以向站点申请一次授权。未持凭据的 Agent 也能发起，由网页端已登录用户在独立授权页批准。

- `POST /api/v1/auth/requests`：发起申请。`name`（自称）、`access`（`read` 或 `write`，默认 `write`）。返回 `id`、`status: pending`、`verificationUrl`、`expiresAt`（10 分钟）。匿名可访问，按来源 IP 与全局 pending 上限限流。
- `GET /api/v1/auth/requests/:id`：轮询状态。`pending` / `approved` / `denied` / `expired`。批准后的首次读取附带 `token`（`notes_` 前缀）一次，此后只回 `status`；令牌不在浏览器可见。

浏览器侧流程（`verificationUrl` → `?auth_request=<id>`）：

- `POST /api/auth/requests/:id/claim`：打开链接的用户认领请求，绑定其账号，返回 pending 详情（`name`、`access`、`ip`、`expiresAt`）。已绑定他人时 404。
- `POST /api/auth/requests/:id/approve`：批准。签发一条与请求 `access` 一致的令牌，记录 `user_id`/`token_id`。409 表示已被处理，410 表示过期。
- `POST /api/auth/requests/:id/deny`：拒绝。同样含认领语义。
- `GET /api/auth/requests`：当前用户自己的 pending 列表（已绑定且未过期）。

批准后令牌立即生效。请求不过期时同一 Agent 可重复申请，不会拿到已有令牌；用户随时在设置里撤销。`verificationUrl` 即批准凭据，转发等于让渡批准权。

## 远程 MCP 接口（Streamable HTTP + OAuth 2.1）

小黑笔记在同源 `/mcp` 路径提供远程 MCP（Streamable HTTP，JSON-RPC 2.0）接口，支持标准的 OAuth 2.1 授权发现与无手动配置接入，也可直接携带静态 `notes_...` Bearer 令牌访问。

### 发现与 OAuth 2.1 端点

- **MCP 端点**：`POST /mcp`（JSON-RPC 请求与批量请求；纯通知返回 `202`），`DELETE /mcp` 返回 `204`，`GET /mcp` 返回 `405`；未带凭据时返回 `401` 与 `WWW-Authenticate` 指示元信息路径。
- **受保护资源元数据（RFC 9728）**：`GET /.well-known/oauth-protected-resource` 与 `GET /.well-known/oauth-protected-resource/mcp`。
- **授权服务器元数据（RFC 8414）**：`GET /.well-known/oauth-authorization-server` 与 `GET /.well-known/openid-configuration`。
- **客户端注册**：`POST /oauth/register`（RFC 7591 动态客户端注册，允许 HTTPS 回调与 `localhost`/`127.0.0.1` 回环回调），并支持基于 HTTPS URL 的 CIMD（Client ID Metadata Documents）。
- **授权、换票与撤销**：`GET /oauth/authorize`（强制 PKCE `S256`；在浏览器跳转 `/?oauth_request=<id>` 供已登录用户选择「只读」或「读写」后批准）→ `POST /oauth/token`（支持 `authorization_code` 与 `refresh_token` 轮换，授权码重放自动吊销关联会话）→ `POST /oauth/revoke`（RFC 7009）。

### 令牌统一与资源隔离

- OAuth 2.1 签发的 `access_token`（`notes_mcp_` 前缀，有效期 24 小时，`refresh_token` 有效期 90 天）写入现有 `tokens` 表，并在「设置 → Agent 令牌」中统一展示署名、写操作审计与撤销；Refresh 轮换保持同一 `token_id`。
- 遵循 RFC 8707 资源隔离：OAuth 2.1 签发的令牌仅可调用 `/mcp`，直接调用 `/api/v1/*` 返回 `403`；账号面板签发的静态 `notes_...` 令牌同时兼容 `/api/v1/*` 与 `/mcp`。

### 收敛工具列表

`read` 令牌仅在 `tools/list` 暴露以下前 7 个只读工具，`write` 令牌返回全部 13 个工具：

| 工具名 | 权限 | 用途 |
| --- | --- | --- |
| `search` | 只读 | 在个人空间与可见知识库中搜索页面、数据库、闪念、待办与页面聊天记录 |
| `list_pages` | 只读 | 列出可见空间及页面目录树摘要 |
| `read_page` | 只读 | 读取文档 Markdown 与子页、数据库字段与视图、闪念或待办详情 |
| `query_database` | 只读 | 按视图、筛选与排序查询数据库条目摘要 |
| `list_memos` | 只读 | 列出或搜索个人空间闪念流与标签树 |
| `list_todos` | 只读 | 列出或筛选个人空间极简待办与完成日志日期树 |
| `list_page_chat` | 只读 | 读取页面聊天室历史消息或全局未读讨论汇总 |
| `list_agents` | 只读 | 发现当前实例或指定空间中可 `@` 协作的 Agent 列表（含归属人、头像与共享触发状态） |
| `create_page` | 读写 | 新建文档页面（默认）或无限画布页面（`kind: "canvas"`） |
| `edit_page` | 读写 | 追加 Markdown、整页替换（自动检查点）或重命名 |
| `save_memo` | 读写 | 新建闪念、写批注（`parentId`）或更新已有闪念 |
| `save_todo` | 读写 | 新建极简待办，或更新待办标题、备注、关联页、置顶、排序与完成时间 |
| `save_database_row` | 读写 | 新增或更新数据库条目与属性值 |
| `post_page_chat` | 读写 | 在页面聊天室发言、删除、置顶、切换表情回应或标记已读 |

## 页面聊天室（ITEM-80）

每个普通文档（`document`）、无限画布（`canvas`）、数据库（`database`，含数据库行）与内嵌 HTML 小应用（`app`）均拥有独立聊天室（`memo` 与 `todo` 不支持）。已发送的消息正文不可修改。Agent 发言自动携带令牌配置的独立名称与头像。

当用户右键复制聊天消息并粘贴 `[HeiNote 讨论消息]`（含 `page_id` 与 `msg_id`）给 Agent 时，Agent 可直接调用 `GET /api/v1/pages/:id/messages?around=<msg_id>`（或 MCP `list_page_chat` / CLI `heinote chat-list <page_id> --around <msg_id>`）获取该条消息及前后完整讨论上下文，再结合 `GET /api/v1/pages/:id/markdown` 读取页面正文处理任务。

- `GET /api/v1/agents`：发现当前实例或指定空间（`?space=personal|<spaceId>`）中可 `@` 协作的 Agent 列表，返回每个 Agent 的 `tokenId`、`name`、`displayName`、`avatar`、`ownerUserId`、`ownerName`、`isOwn`、`isSelf`、`sharedTrigger`、`webhookEnabled`、`canMention` 与 `scopes`（严格遵守令牌的空间白名单）。
- `GET /api/v1/chat/unread`：获取当前账号在个人空间与所有可见共享空间中的未读聊天室汇总（`totalUnread`、`totalMentions` 与按最新发言排序的 `pages` 列表）。
- `GET /api/v1/pages/:id/chat/quotes`：只读获取指定页面正文被聊天消息引用的锚点摘要列表（`quotes`：`blockId`、`messageId`、`selected`、`quotePreview`、`quoteSnapshot`、`author`、`excerpt`、`createdAt`、`unread`），不触发已读标记。
- `GET /api/v1/pages/:id/messages`：按时间顺序分页读取指定页面聊天记录。查询参数：`limit`（1–100，默认 50）、`before` / `after`（消息 ID 游标）、`around`（锚点消息 ID，返回该消息及其前后上下文窗口）、`q`（本页聊天搜索）、`pinned=1`（仅置顶）。返回 `messages`、`pinnedMessages`、`blockCounts`、`totalCount`、`unreadCount`、`agents`（当前空间可 `@` 唤醒的活跃 Agent 列表）与当前权限标记。
- `POST /api/v1/pages/:id/messages`：向页面聊天室发送消息。请求体：`{ body, attachments?, replyToId?, quoteBlockId?, quotePreview?, quoteSnapshot? }`。`quoteSnapshot` 为可选的轻量引用原文快照（`{ selected, blockText, sectionTitle?, before?, after? }`），随消息永久保存以便原文修改或删除后仍可对照。正文支持使用 `[[page:<id>]]` 提及页面、`@[user:<id>]` 提及空间成员、`@[agent:<tokenId>:<name>]` 提及当前空间任意有权限的 Agent 令牌或在线本机 CLI Runner Agent（`ra_...`，不再要求必须配置 Webhook）；附件须先经 `PUT /api/v1/files/:scope` 上传至页面所属空间。
- `PATCH /api/v1/pages/:id/messages/:messageId`：置顶或取消置顶消息（`{ pinned: boolean }`，需编辑权限；不支持修改消息正文）。
- `DELETE /api/v1/pages/:id/messages/:messageId`：删除自己发的消息（拥有者/管理员可删除任意消息）。
- `POST /api/v1/pages/:id/messages/:messageId/reactions`：切换指定表情回应（`{ emoji }`，重复调用取消）。
- `POST /api/v1/pages/:id/chat/read`：将指定页面聊天室标记为已读（可选 `{ messageId }`，缺省标记至最新一条）。

## Agent Webhook 主动唤醒（ITEM-81）

为 Agent 令牌配置可选的 Webhook 回调 URL 后，小黑笔记可在页面聊天室发生 `@Agent`、回复 Agent 或新消息时向 Agent 服务端主动推送标准 JSON POST 请求，唤醒 Agent 回查上下文并回复。

### 配置入口

1. **授权申请时声明（支持设备绑定、档案捎带与期望空间）**：`POST /api/v1/auth/requests` 可选携带 `deviceId` 与 `deviceName`（声明本机设备级授权，审批页与设置页按「我的电脑」呈现并与该设备严格绑定），以及 `displayName`、`avatar`（`preset:<id>` / `initial`）、`avatarData`（≤ 64 KiB 的 PNG/JPEG/WebP Base64 Data URL）、`requestedScopes`（期望空间白名单，如 `["personal", "<spaceId>"]`）、`webhookUrl` 与 `webhookEvents`（默认 `["chat.mention"]`）。用户在授权页确认后（可勾选或调整空间白名单 `allowedScopes`），首次轮询 `GET /api/v1/auth/requests/:id` 随 `token` 一次性返回 `webhookSecret`（`whsec_` 前缀）。
2. **令牌空间白名单（`allowedScopes`）**：用户创建/审批/编辑令牌时可勾选限制可访问空间（`null` 表示不限，兼容账号全部空间；非空数组仅允许读取、搜索、写入及接收白名单空间内的事件，越界访问返回 `403` `code: "scope_forbidden"`）。
3. **令牌自助管理**：Agent 可持 Bearer 令牌（含 `read` 权限令牌）自主管理当前令牌自身的 Webhook；所有变更均写入令牌活动审计日志，用户可在设置页随时审查、修改或暂停。
4. **设置页人工管理**：用户可在「设置 → Agent 令牌」配置空间白名单、回调地址、勾选事件、开关「允许同空间成员 @ 唤醒」、发送测试通知（`ping`）、轮换密钥、查看投递日志与重试。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/events` | 建立令牌级 SSE 实时事件流（支持 `events`、`space`、`database`、`property`、`value`、`tag`、`sharedTrigger`、`once`、`after` 与 `Last-Event-ID` 跨重启持久化重放，无需回调地址与公网端口） |
| GET | `/runners` | 查看当前账号在线的本机中转设备（`heinote runner serve` / `heinote agent serve`）与自动扫描上报的本机 CLI Agent / 持久 Profile 清单 |
| POST | `/runners/profiles` | 在已授权设备下幂等创建或认领持久 Agent Profile（`{ deviceId?, deviceName?, key, displayName?, avatar?, adapter?, update? }`，返回稳定 `ra_...` ID；仅绑定同一 `deviceId` 的读写设备令牌或登录会话可调用，普通 API 令牌返回 `403 device_token_required`，同 `(deviceId, key)` 已存在时默认保留原显示名与头像防漂移，仅 `update: true` 时更新） |
| PATCH | `/runners/agents/:agentId` | 更新本机上报 Agent 的展示名、头像或同空间共享触发开关（`sharedTrigger`，仅登录用户本人） |
| DELETE | `/runners/agents/:agentId` | 移除不再使用的本机 Agent 离线记录（仅登录用户本人） |
| POST | `/runners/runs/:runId/cancel` | 停止正在执行的本机 Agent 任务并立即吊销其短时委派凭证 |
| POST | `/runners/devices/:deviceId/rescan` | 通知指定在线设备重新扫描本机已安装的 CLI Agent 并刷新上报列表 |
| GET | `/webhook` | 读取当前令牌的 Webhook 配置摘要（不回显密钥明文） |
| PUT | `/webhook` | 注册或更新当前令牌的 Webhook（`{ url, events?, enabled?, sharedTrigger?, rotateSecret? }`；首次配置或轮换时一次性返回 `webhookSecret`） |
| DELETE | `/webhook` | 清空当前令牌的 Webhook 配置、密钥并取消待投递任务 |
| POST | `/webhook/test` | 同步发送一次 `ping` 测试通知，返回 HTTP 状态码、耗时与错误摘要 |
| GET | `/webhook/deliveries` | 查看当前令牌最近投递日志（`?limit=20`，最多保留最近 50 条） |

### 订阅事件、签名与投递规范

- **订阅事件（SSE 与 Webhook 统一支持）**：
  - `chat.mention`（默认）：工作区成员在页面聊天室 `@[agent:<tokenId>:<name>]` 提及该令牌，或回复该令牌发出的消息。
  - `chat.message`：令牌所属账号可见的页面聊天室收到任意新工作区消息。同一条消息同时命中两者时仅投递一条 `chat.mention`。
  - `database.row.created` / `database.row.updated`：可见数据库新增条目，或已有条目的标题/属性发生变化（附带 `changedProperties: [{ id, name, type, before, after, beforeLabel?, afterLabel? }]`、`row.namedProperties` 与 `titleChanged`；批量导入期间自动静默不刷屏）。
  - `memo.created`：个人空间创建新闪念或闪念批注（含 `memo.text`、`memo.tags`、`memo.parentId`）。
  - `todo.created` / `todo.completed`：个人空间新建待办或待办被勾选完成（含 `todo.title`、`todo.completedAt`、`todo.linkedPageIds`）。
- **请求头与验签**：每次 Webhook POST 携带 `Content-Type: application/json; charset=utf-8`、`X-HeiNote-Event`、`X-HeiNote-Delivery`（幂等去重 ID）、`X-HeiNote-Timestamp`（Unix 秒级时间戳）、`X-HeiNote-Token-Id` 与 `X-HeiNote-Signature: sha256=<hex(HMAC_SHA256(webhookSecret, "${timestamp}.${rawBody}"))>`。
- **标准 Payload**：包含顶层字段 `event`、`eventId`（SSE 持久化单调序号）、`deliveryId`、`occurredAt`、`siteUrl`、`agent`（`tokenId`/`name`/`ownerUserId`）与 `data`（聊天、数据库行、闪念、待办均附带可直接回查上下文的 `contextHints`；聊天事件 `chat.mention` 与 `reply` 额外附带轻量 `chatContext: { totalMessages, recentMessages }`，默认包含触发消息前最近最多 10 条、4,000 字符预算内的人类可读讨论摘要；`ping` 事件为 `{ "message": "ok" }`）。本机 CLI 中转（`/api/v1/runner/ws`）下发的 `run_start` 帧则附带更完整的受控上下文：页面正文/画布/数据库/小应用摘要（上限 16,000 字符并标注 `pageTotalChars`/`pageTruncated`）、最近最多 30 条且总长 16,000 字符预算内的聊天上下文（单条上限 2,500 字符并标注 `olderMessageCount`）、滑出窗口的置顶共识消息（最多 5 条）、当前消息引用原文快照 `quote`、被回复消息全文 `replyTo`、同空间被提及页面 `[[page:...]]` 摘要（最多 3 篇、每篇上限 3,000 字符，严格隔离跨空间隐私）以及带鉴权下载链接的图片/文件附件（CLI 自动下载 ≤ 4 MB 图片并按 ACP / Claude / Codex 原生多模态块注入，同页续接会话仅发增量聊天并按页面 `updatedAt` 按需重发正文）。
- **可靠性与安全边界**：异步投递不阻塞业务写入；禁止跟随 HTTP 重定向；10 秒超时；非 `410` 失败按 `5s → 30s → 120s` 重试最多 3 次；连续最终失败 10 次自动熔断暂停；令牌自身操作绝不回推给自己；跨 Agent 互 `@` 接力由连续 Agent 跳数 `agentHop` 兜底防死循环（默认上限 `4` 跳，可通过 `HEINOTE_MAX_AGENT_HOP` 调整；事件 `data` 中透出 `senderIsAgent` 与 `agentHop`，超限时消息照常持久化但停止派发唤醒事件，人类发言立即重置为 `0`）；单令牌每分钟最多 Webhook 投递 20 次；公开分享页外部访客发言永不触发内部 Agent Webhook；默认拦截云元数据与私有网段，自托管/本机部署可在管理后台「治理 → 站点访问控制」开启「允许本机与内网 Webhook」（对应站点设置 `webhookAllowPrivateNet`），或通过环境变量 `WEBHOOK_ALLOW_PRIVATE_NET=true` / `WEBHOOK_ALLOWED_HOSTS` 放行。
- **零端口实时事件流、持久化离线重放与多端 CLI 接入（SSE / `--exec` / `--forward` / MCP `heinote://inbox`）**：
  - 本机或公网部署均可通过 `GET /api/v1/events`（`text/event-stream`，任意有效 Bearer 令牌可用，无需配置 Webhook 回调 URL）实时接收事件。所有事件均持久化写入有界表 `agent_events`（维护任务自动按 7 天 / 5000 条裁剪），连接时携带 `Last-Event-ID` 或 `?after=<seq>` 可跨服务重启与机器休眠续接（单次最多重放最近 200 条命中事件，超出时先发 `event: truncated` 提示，并实时复核空间权限与防自循环）。
  - 服务端过滤查询参数：`events`、`space`（`personal` 或空间 ID）、`database`（数据库 ID）、`property`（属性 ID 或名称）、`value`（须与 `property` 同用，匹配变化后的新值或状态显示名）、`tag`（闪念层级标签前缀）、`sharedTrigger`、`once`、`after`。未显式传 `events` 时，传了 `database`/`property` 自动默认订阅数据库行事件，传了 `tag` 自动默认订阅 `memo.created`。
  - CLI 提供两个开箱即用的零端口消费命令：
    - `heinote listen`：支持上述全部服务端过滤参数与 `--cursor-file <path>` 原子持久化游标；默认逐行输出 NDJSON；加 `--exec "<cmd>"`（支持 `--concurrency N`、`--exec-timeout SEC`）每条事件通过 `stdin` 传 JSON 并注入 `HEINOTE_EVENT`/`HEINOTE_EVENT_ID`/`HEINOTE_PAGE_ID`/`HEINOTE_MESSAGE_ID`/`HEINOTE_DATABASE_ID`/`HEINOTE_ROW_ID`/`HEINOTE_SCOPE`/`HEINOTE_EVENT_JSON` 环境变量唤醒任意 Agent CLI 或本地脚本；加 `--forward <url>` 无内网穿透将事件 POST 转发至本机 HTTP 服务。
    - `heinote channel`：作为标准 MCP `stdio` Server 运行，既兼容 Claude Code Channels（`capabilities.experimental["claude/channel"]` 与 `notifications/claude/channel`），又提供标准 MCP 资源 `heinote://inbox`（`resources/list`、`resources/read`、`resources/subscribe` + `notifications/resources/updated`）及 `list_inbox`、`reply_page_chat`、`get_page_context` 三个工具，Cursor / Windsurf / Codex / 通用 MCP 客户端均可直接接入。

## 命令行二进制分发与自动更新（ITEM-82）

`heinote` CLI 以零依赖跨平台静态二进制形式分发（`darwin/linux/windows × amd64/arm64`），免安装脚本解释器。所有 `/api/v1/*` 响应均附带 `X-HeiNote-Version` 响应头，CLI 正常交互时自动检测服务端版本并默认在后台静默下载校验后原子替换到最新版本（设置 `HEINOTE_AUTO_UPDATE=0` 可关闭）。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/cli/manifest` | 匿名获取当前服务端匹配的 CLI 版本、支持平台列表，以及指定 `?os=&arch=` 时的 `sha256` 与下载地址 |
| GET | `/cli/download` | 匿名按 `?os=&arch=` 下载当前版本静态二进制（桌面端默认内置并同步当前平台 CLI 二进制，本机离线即可更新；服务端对其他平台或未缓存版本按需从 GitHub Release 单飞拉取并校验 SHA-256 缓存在 `DATA_DIR/cli-cache/<tag>/`，不膨胀服务端安装包） |
| GET | `/cli/install.sh` | 匿名获取 macOS / Linux 一键安装脚本（自动识别平台、校验 SHA-256、安装至 `~/.local/bin/heinote` 并写入服务地址） |
| GET | `/cli/install.ps1` | 匿名获取 Windows PowerShell 一键安装脚本 |

## 只读运维数据接口（ITEM-84-1，仅管理员显式授权令牌）

站点管理员可在「设置 → Agent 令牌」中为特定令牌手动勾选 **「允许只读访问站点运维数据」**（`adminRead: true`）。启用后，该令牌可调用下方 8 个只读接口拉取站点运营与排障数据；普通令牌、非管理员账号或未开启该开关的令牌一律返回 `403`（`code: "admin_read_required"`）。所有管理员写操作（停用账号、重置密码、调整限额、开关注册、版本更新等）仍仅允许浏览器人类会话，不向 Agent 开放；所有运维端点均不返回用户私人笔记正文。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/admin/overview` | 读取站点运维概览（用户规模、日活/周活/月活、实时在线、内容资产、配额与磁盘分布、超额队列与 Webhook 告警） |
| GET | `/admin/analytics` | 读取数据透视（支持 `?days=7\|30\|90`，返回人工与 Agent 分离活跃趋势、内容产出趋势、存储与附件类型拆解、Top 10 用户/团队、Top 20 大文件与 Agent/MCP/Webhook 生态） |
| GET | `/admin/users` | 列出全站用户摘要（角色、停用态、最近登录与活跃时间、GitHub 绑定、会话与令牌数、配额与资产数） |
| GET | `/admin/users/:id` | 读取单个用户的完整运维画像（资产明细、所属知识库、活跃会话、Agent/MCP 令牌与最近 10 条登录记录） |
| GET | `/admin/teams` | 列出全站团队知识库摘要（成员数、归档态、存储配额、页面与附件数、最近活跃时间） |
| GET | `/admin/teams/:id` | 读取单个团队知识库的成员清单与资产/存储拆解 |
| GET | `/admin/settings` | 读取公开注册开关、本机与内网 Webhook 放行开关（`webhookAllowPrivateNet`）与实时运行状态（在线用户数、协作连接数、待清理队列、单附件上限与数据库版本） |
| GET | `/admin/audit-logs` | 读取管理员操作审计日志（支持 `?limit=50`、`?action=user.\|team.\|quota.\|site.\|backup.`） |

## 跨实例挂载协作接口（ITEM-89）

支持不同小黑笔记实例之间按「单一事实源 + 浏览器直连」模式挂载共享知识库、协作数据库或页面树。托管方（B 实例）通过挂载链接（`/m/:token`）管理跨实例加入策略；挂载方（A 实例）仅保存轻量的远程挂载指针（`/api/v1/remote-mounts` 绝不回显原始 `hm_` 挂载凭证）。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/mount-links` | 列出本实例作为管理员/所有者已开启的跨实例挂载链接（支持 `?space=<spaceId>` 或 `?page=<pageId>` 查看该空间链接、活跃远程授权与待审批申请） |
| POST | `/mount-links` | 为指定 `spaceId`（团队知识库或共享空间）或 `pageId`（普通页面或数据库，个人空间页面将自动升格为共享空间）创建或更新跨实例挂载链接（`{ spaceId?, pageId?, defaultRole?, requireApproval?, allowAgent?, enabled?, rotateToken? }`） |
| DELETE | `/mount-links/:id` | 删除跨实例挂载链接（附加 `?revokeGrants=1` 可同时吊销该空间全部已签发远程挂载凭证） |
| GET | `/remote-mounts` | 列出当前账号已挂载的外部实例空间元信息（含来源域名、远程空间 ID、空间类型与角色，不返回原始凭证） |
| DELETE | `/remote-mounts/:id` | 卸载当前账号指定的远程挂载空间 |

## 客户端直达链接与协议约定（`heinote://` 与 PWA `web+heinote://`）

- **本机桌面端内置服务（`heinote://`）**：Windows 与 macOS 桌面客户端已注册系统级 `heinote://` 协议。支持 `heinote://open?page=<id>`（可选 `&chat=<msg_id>`）、`heinote://page/<id>`、`heinote://memos`、`heinote://todos`、`heinote://new`、`heinote://admin` 与 `heinote://open`；若本地独立应用窗口已打开，客户端会通过本地控制通道原地切页并置顶窗口，不重复弹窗或跳转普通浏览器。
- **远端 HTTPS 部署与桌面 PWA（`https://` 与 `web+heinote://`）**：`manifest.webmanifest` 已配置 `launch_handler`（`focus-existing`）与 `protocol_handlers`（`web+heinote://` → `/?protocol=%s`）。远端站点建议继续提供标准 `https://<origin>/?page=<id>`（或 `web+heinote://open?page=<id>`），在已安装 PWA 且开启链接捕获的桌面浏览器上同样会直接复用既有 PWA 窗口。
- **CLI 一键生成与打开**：运行 `heinote link <page_id>` 自动识别当前目标是否属于本机桌面端，在 `preferredUrl` 返回最适合给用户的直达链接（本机返回 `heinote://...`，远端返回 `https://...`，同时提供 `desktopUrl`、`webUrl` 与 `pwaProtocolUrl`）；`heinote open <page_id>` 可直接调起对应端打开。


