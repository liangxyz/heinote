<p align="center">
  <img src="public/brand/heinote-icon.png" width="72" alt="小黑笔记" />
</p>

<h1 align="center">小黑笔记 · HeiNote</h1>

<p align="center">
  数据完全归自己的自托管知识库：文档写作、多视图数据库、闪念与待办、多人实时协作，以及面向 AI Agent 的原生工作台。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/license-MIT-4f8a51" alt="License: MIT" />
  <img src="https://img.shields.io/badge/self--hosted-ready-4f8a51" alt="Self-Hosted" />
  <img src="https://img.shields.io/badge/docker-ready-4f8a51" alt="Docker" />
  <a href="https://linux.do/" target="_blank" rel="noopener noreferrer"><img src="https://img.shields.io/badge/LINUX%20DO-Community-4f8a51" alt="LINUX DO Community" /></a>
  <a href="https://liu-zhengdong.github.io/heinote/health/" target="_blank" rel="noopener noreferrer"><img src="https://img.shields.io/badge/anti--rot-live%20dashboard-4f8a51" alt="Anti-Rot Live Dashboard" /></a>
</p>

<p align="center">
  <a href="#核心功能">核心功能</a> ·
  <a href="#ai-agent-原生协作">AI Agent 协作</a> ·
  <a href="#迁移与数据自主">迁移与数据自主</a> ·
  <a href="#快速开始">快速开始</a>
</p>

<p align="center">
  <img src="docs/assets/readme/hero.jpg" alt="小黑笔记" width="900" />
</p>

---

## 核心功能

### 顺手的中文写作体验
- **丰富的块级内容**：支持多级标题、列表、待办清单、引用、高亮提示、简单表格（支持合并单元格与单元格底色）、代码块语法高亮、Mermaid 图表、行内与块级数学公式。
- **为中文输入法打磨**：全角与中文标点可直接触发 Markdown 快捷转换（如 `·代码·`、`～～删除线～～`、`1、`、`【】`、`···`、`、表格`），选中文本按键即可套用格式或建立双链，不打断输入法选词。
- **富媒体与附件管理**：支持图片拖拽粘贴、大图预览与标注、行内与卡片文件附件、大文件分片上传，并可在空间附件面板中反查每个文件的引用页面。
- **双链与内容导航**：支持 `[[` / `【【` 页面互链、`@` 页面与日期提及、反向链接面板、浮动大纲目录与页内查找。

<p align="center">
  <img src="docs/assets/readme/doc-page.jpg" alt="中文块编辑器、数学公式、Mermaid 图表与多页签" width="900" />
</p>

### 多视图数据库
- **五种视图自由切换**：同一份数据可同时以**表格、看板、列表、画廊、日历**视图呈现，支持多条件筛选、排序、分组与底部汇总统计。
- **丰富的字段类型**：涵盖文本、数字、状态、单选与多选、日期、人员、关联、汇总、公式、复选框、文件图片等 20 余种属性。
- **万物皆页面**：数据库的每一行都是一页完整文档；普通页面与数据库可随时互相转换，也可在任意文档中嵌入数据库的关联视图。

<p align="center">
  <img src="docs/assets/readme/database.jpg" alt="多视图数据库" width="900" />
</p>

### 闪念笔记与极简待办
- **闪念笔记（Memos）**：像发动态一样随时记下灵感，支持标签筛选、图片、批注，以及**直接录音与行内音频播放**。
- **个人待办（Todos）**：轻量任务清单，支持关联多个知识库页面、展开编写带链接与图片的详细说明，并自动沉淀带时间戳的完成记录。

<p align="center">
  <img src="docs/assets/readme/memos.jpg" alt="闪念笔记、多级标签树与行内语音播放" width="900" />
</p>

### 多页签、分屏与知识网络
- **像浏览器一样管理文档**：支持多页签打开、固定常用页签、**左右分屏对照编辑**，以及宽屏与全屏沉浸阅读模式。
- **随时找到你要的内容**：全局快速搜索与跳转（`⌘K`）、页面树框选批量拖拽与归档，以及可视化的**知识关系图谱**。
- **安心的版本历史**：自动记录页面历史修订，支持随时预览对比与恢复，也可手动钉住重要里程碑为命名版本。

### 团队知识库、实时共编与分享
- **个人与团队空间分离**：个人空间仅自己可见；团队知识库支持成员邀请与分级权限（所有者、编辑者、查看者）。
- **多人实时共编**：协作者光标实时可见，各自撤销互不覆盖；网络波动时自动保留本地草稿，避免内容丢失。
- **页面专属讨论室**：每个页面自带侧边聊天室，支持划词引用正文段落并一键跳回高亮位置、`@` 提及成员、发送图片与文件，并提供未读角标与桌面提醒。
- **对外公开分享与分享图**：一键生成公开访问链接（支持目录导航、跨页搜索与开放访客申请加入协作）；也可将任意页面导出为精美的**长图或 3:4 社交卡片图**。

## AI Agent 原生协作

小黑笔记把 AI Agent 视为一等协作者，而不只是外挂脚本：

- **精细授权与多种接入方式**：支持在设置页签发独立的只读 / 读写令牌，提供完整的开放接口、官方独立命令行工具（`heinote` CLI）与远程 MCP 服务，主流 AI 助手与自动化工作流均可直接接入。
- **对话唤醒与事件推送**：支持配置 Webhook；在页面讨论室中 `@Agent`，即可自动唤醒你的 AI 助手读取上下文、整理笔记、更新数据库或记录待办。
- **交互式应用页面（Apps）**：除普通文档与数据库外，还可直接在知识库中承载与运行 Agent 生成的交互式应用页面，支持全屏浏览与复用。

<p align="center">
  <img src="docs/assets/readme/chat-agent.jpg" alt="团队知识库、页面讨论室划词引用与 @Agent 协作" width="900" />
</p>

详细接口与接入方式见 [Agent 接口文档](docs/agent-api.md) 与 [Agent 接入指南](skills/heinote/SKILL.md)。

## 迁移与数据自主

- **无痛迁入**：支持直接导入 Obsidian 笔记库（保留双链与附件）、Notion 导出包与通用 Markdown 压缩包。
- **随时带走**：可将页面和子页面导出为 Markdown、单文件离线 HTML 或 A4 分页 PDF。PDF 支持搜索和复制正文，保留插图。需要原始附件时，可选 Markdown、HTML 或整库备份。
- **自动备份与便捷运维**：支持配置 WebDAV 定时自动备份；管理后台内置用户与存储配额管理、使用统计、审计日志，以及**一键检查更新与自动升级**。
- **桌面与移动端皆顺手**：支持安装为桌面或手机端 PWA 应用（支持 `focus-existing` 窗口复用与 `web+heinote://` 协议捕获），移动端提供专属编辑栏，并支持从系统分享面板直接收集内容到笔记。

## 快速开始

### 桌面安装包（Windows / macOS，适合本机与大内网零门槛使用）

前往 [GitHub Releases](https://github.com/liu-zhengdong/heinote/releases) 下载对应系统的安装包：

- **Windows**：`HeiNote-Setup-<版本>-win-x64.exe`（安装器会自动配置内网防火墙放行规则；无管理员权限可选便携版 `.zip`）
- **macOS**：`HeiNote-<版本>-macos-arm64.dmg`（Apple Silicon）或 `x64.dmg`（Intel），拖入「应用程序」即可

启动后程序常驻系统托盘 / macOS 菜单栏，自动在 `0.0.0.0:3000` 启动本机服务（默认关闭开放注册，首次注册的账号自动成为管理员）：
- **原生独立窗口与 `heinote://` 协议复用**：基于 Wails v3 嵌入系统原生 WebView（macOS `WKWebView` / Windows `WebView2`），具备原生应用图标、Dock / 任务栏归属与系统托盘；关闭窗口默认缩进托盘保持局域网服务在线，外链自动交由系统默认浏览器打开（老旧 Windows 10 未安装 WebView2 时会弹窗引导安装）；已注册系统级 `heinote://` 协议（如 `heinote://open?page=<id>`、`heinote://memos`、`heinote://todos`）与 `.md` 文件打开关联，触发时在当前窗口原地切页并置顶。
- **大内网分享友好**：默认优先打开与复制本机局域网地址（自动过滤虚拟网卡），绝不复制出 `127.0.0.1`；多网卡环境下可在托盘「对外分享地址」子菜单一键切换。
- **数据独立存放与可迁移**：数据默认保存在用户目录（Windows `%LOCALAPPDATA%\HeiNote\data`，macOS `~/Library/Application Support/HeiNote/data`），卸载或升级不丢数据；可在后台管理「概览 / 关于」中直接更改数据存储位置（自动校验空间、安全停服迁移并清理原目录，失败自动回滚）。
- **一键业务包热更新**：托盘 / 菜单栏内置「检查更新」，自动读取 Windows 系统代理（手动代理与 PAC 脚本）与 macOS 系统代理访问 GitHub Release；日常功能升级仅需下载 ~8 MB 通用业务包、SHA-256 校验并自动备份数据库后无感重启（失败自动回滚，无需管理员权限），仅在底层启动器升级时提示下载新版安装器。
- **首次运行提示**：当前安装包暂未购买商业代码签名证书。Windows 弹出 SmartScreen 时点击「更多信息 → 仍要运行」；macOS 首次打开可在「系统设置 → 隐私与安全性」中点击「仍要打开」。

如需从源码本地打包桌面安装包：

```bash
npm run build:desktop -- --target darwin-arm64 --use-local-node   # macOS Apple Silicon
npm run build:desktop -- --target win-x64                         # Windows x64（CI/Windows 环境自动生成 .exe）
```

### Docker Compose（推荐服务器部署）

Compose 默认拉取公开镜像 `ghcr.io/liangxyz/heinote:latest`（Linux amd64）。上游正式版使用 `vX.Y.Z` 标签，本仓库正式版使用 `vX.Y.Z-fork`。`latest` 选用两者中最高的正式版本号，同版本优先本仓库。

```bash
git clone https://github.com/liangxyz/heinote.git
cd heinote
cp .env.example .env   # 按需调整端口、访问地址、注册开关或 GitHub 登录
docker compose up -d
```

在 `.env` 中设置 `HEINOTE_TAG=v0.1.132` 可固定镜像版本。升级时执行 `docker compose pull && docker compose up -d`。若数据卷中已有热更新版本，启动脚本优先使用 `current` 指向的运行包，可通过 `/api/version` 查看实际版本。

启动后访问 `http://localhost:3000`。**首次注册的账号自动成为站点管理员。**

### 本地运行

需要 Node.js 24 及以上版本：

```bash
git clone https://github.com/liu-zhengdong/heinote.git
cd heinote
npm ci
npm run build
npm start
```

更多配置说明见 [.env.example](.env.example)。

## 反馈与联系

- **功能建议与问题反馈**：欢迎前往 [GitHub Issues](https://github.com/liu-zhengdong/heinote/issues) 提交。
- **安全漏洞上报**：请通过邮件联系，详见 [SECURITY.md](SECURITY.md)。
- **直接联系与合作**：[liuzhengdong666@gmail.com](mailto:liuzhengdong666@gmail.com)

## 社区与致谢

本项目认可并支持 [LINUX DO](https://linux.do/) 社区的真诚、友善、团结、专业精神，感谢社区为开源开发者提供交流与分享的平台。

## 许可证

[MIT](LICENSE)
