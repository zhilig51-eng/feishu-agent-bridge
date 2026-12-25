# feishu-agent-bridge

[English](./README.md) | **简体中文**

> 面向 **ACP** 与 CLI AI 编程助手的通用飞书 / Lark 长连接通道、Card 2.0 聊天内控制台与 MCP 工具桥。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Release](https://img.shields.io/github/v/release/zhilig51-eng/feishu-agent-bridge)](https://github.com/zhilig51-eng/feishu-agent-bridge/releases)

在手机或电脑端飞书 / Lark 里直接 `@机器人`，即可远程操控本机或服务器上的 AI 编程助手（OpenCode、DeepSeek Harness、Paseo、Claude Code ACP、Codex ACP、Gemini CLI，以及任何支持 [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) 协议的 Agent）写代码、查日志、切换项目目录、切换模型与思考强度。

---

## 核心特性

- **开箱即用的桌面客户端（Tauri 2）**：菜单栏 / 系统托盘常驻，无需懂终端、无需安装 Bun / Node，提供可视化扫码绑定、自动扫描本机 Agent、原生文件夹选择、逐成员访问白名单管理、开机自启与实时日志。
- **零依赖核心库（`@feishu-agent-bridge/core`）**：纯 TypeScript 手写 Protobuf WebSocket 长连接（**无需公网域名与 Webhook**）、话题与引用上下文自动注入、图片/文件附件流式落盘、多机器人 A2A 防死循环，以及完整的 **飞书 Card 2.0 助手中心**。
- **聊天内控制台**：在飞书里发 `/panel` 打开交互卡片，或直接使用 `/new`、`/stop`（带外秒停）、`/model`、`/thinking`、`/status`、`/help` 管理会话、工作区、模型与思考强度。
- **通用 ACP 后端**：标准 JSON-RPC 2.0 over stdio 客户端，支持 `initialize`、`session/new`、`session/load`、`session/prompt`、`session/update`、`session/cancel`、`session/set_config_option` / `session/set_model` 与 `session/request_permission`；针对 OpenCode 自动同步 `<话题名>(飞书)` 会话标题并支持 15+ 模型与思考强度切换。
- **双模式认证（支持飞书国内版 & Lark 国际版）**：
  1. **扫码一键绑定（推荐）**：自动创建机器人并配置事件订阅与卡片回调权限。
  2. **手动凭据模式**：手动填写 `APP_ID`、`APP_SECRET`、`OWNER_OPEN_ID`，同时支持环境变量配置。
- **默认安全策略**：默认仅管理员本人可触发，支持按白名单成员分别配置 **`完整权限 (Build)`** 或 **`只读问答 (Read)`**；本地文件外发强制 `realpath` 工作区边界与符号链接逃逸校验，错误回复自动脱敏密钥与本机路径。

---

## 桌面客户端下载与安装（推荐普通用户）

前往 **[Releases 页面](https://github.com/zhilig51-eng/feishu-agent-bridge/releases)** 下载对应平台的安装包：

- **macOS（Apple Silicon M1–M4）**：下载 `*_aarch64.dmg`
- **macOS（Intel）**：下载 `*_x64.dmg`
- **Windows（64 位）**：下载 `*_x64-setup.exe` 或 `*_x64_en-US.msi`

> **macOS 提示**：社区版安装包暂未经过 Apple Developer 公证，首次从浏览器或聊天软件下载后，如系统提示「已损坏」或「无法验证开发者」，将 **Feishu Agent Bridge.app** 拖进「应用程序」后在终端执行一次即可正常打开：
>
> ```bash
> xattr -cr "/Applications/Feishu Agent Bridge.app"
> ```

### 桌面端 3 步上手

1. 打开 **Feishu Agent Bridge**，进入 **「飞书账号」** → 点击 **「生成飞书二维码」**，用手机飞书扫码完成绑定；
2. 进入 **「Agent 与 MCP」**，选择自动检测到的本机 Agent（如 OpenCode / DeepSeek Harness / Paseo / Claude Code / Codex / Gemini CLI），或点击「+ 手动添加」接入自定义 Agent；
3. 回到 **「运行总览」**，点击 **「+ 选择文件夹…」** 添加你的项目目录，再点击 **「启动桥接」**，即可在飞书里找机器人对话。

---

## 飞书常用指令

| 指令 | 作用 |
| --- | --- |
| `/panel` | 打开「🤖 助手中心」Card 2.0 交互控制台（切换会话、目录、模型、思考强度、归档） |
| `/new` 或 `/new <问题>` | 开启全新会话（可选直接带问题提问） |
| `/stop` | 立即中止当前正在执行的生成任务 |
| `/model` / `/model <模型>` | 查看或原地切换模型 |
| `/thinking` / `/thinking <档位>` | 查看或原地切换思考强度（如 `low / medium / high / xhigh`） |
| `/status` | 查看当前会话状态、工作区、模型与连接状态 |
| `/help` | 查看完整指令说明 |

---

## 架构概览

```text
feishu-agent-bridge/
├── packages/
│   ├── feishu-core/     # 纯 TS 核心库（零外部运行时依赖）
│   │                    # 5 大端口：RuntimeConfig, Transport, StateStore, WorkspaceFS, AgentBackend
│   ├── mcp-server/      # 零依赖 stdio MCP Server，暴露 5 个 feishu_* 工具
│   ├── cli-daemon/      # Node/Bun 适配器 + ACP stdio/本地桥接后端 + CLI 守护进程 + 本地控制 API
│   ├── dsh-plugin/      # DeepSeek Harness 桌面端 Cordis 同步插件（飞书会话与流式消息实时同步）
│   └── desktop/         # Tauri 2 菜单栏/托盘桌面应用（.app / .dmg / .exe / .msi）
├── LICENSE              # MIT
├── README.md            # English
└── README.zh-CN.md      # 简体中文
```

---

## 命令行快速开始（开发者 / 服务器部署）

### 环境要求

- [Bun](https://bun.sh) >= 1.4.4（或 Node >= 22）
- 本机已安装任意 ACP 兼容的 AI 编程助手

### 1. 绑定飞书 / Lark 机器人

**方式 A：扫码一键绑定（推荐）**

```bash
bun run start login
# 国际版 Lark：
bun run start login --region lark
```

**方式 B：手动填写凭据**

```bash
bun run start login --manual \
  --app-id cli_xxxxxxxxxxxx \
  --app-secret xxxxxxxxxxxx \
  --owner ou_xxxxxxxxxxxx \
  --region feishu
```

### 2. 启动 ACP 桥接守护进程

```bash
# OpenCode（macOS 上会自动识别 OpenCode.app 内置 CLI）
bun run start start --acp "opencode acp" --workspace /path/to/your/project

# DeepSeek Harness（自动识别 DeepSeek Harness.app 内置 dsh CLI）
bun run start start --acp "dsh --profile acp" -w ~/projects/app

# Paseo（直连本机或远端 Paseo，会话实时同步到 Paseo 桌面端与手机端）
bun run start start --acp "paseo" -w ~/projects/app
# 指定远端 Paseo 主机：
bun run start start --acp "paseo --host 10.0.0.5:6767" -w ~/projects/app

# Claude Code ACP
bun run start start --acp "npx -y @zed-industries/claude-code-acp" -w ~/projects/app

# Codex ACP
bun run start start --acp "npx -y @zed-industries/codex-acp" -w ~/projects/app

# Gemini CLI ACP
bun run start start --acp "gemini --experimental-acp" -w ~/projects/app
```

### 3. 作为独立 Stdio MCP Server 使用

与守护进程共享同一份凭据（`~/.feishu-agent-bridge/secrets.json` 或环境变量 `FEISHU_APP_ID` / `FEISHU_APP_SECRET` / `FEISHU_OWNER_OPEN_ID`），向 Claude Code / Cursor / Codex / Antigravity 等 MCP 客户端暴露 5 个飞书工具：

- `feishu_list_targets`：列出已发现/授权的群聊、最近会话 scope 与 `@` 成员清单
- `feishu_read_history`：读取群聊、私聊、话题或单条消息历史（含附件 key）
- `feishu_download_attachment`：按需下载消息中的文件或图片附件到本地工作区
- `feishu_send_message`：以机器人身份发送或回复文本消息（支持 `@人` / `@机器人`）
- `feishu_send_file`：上传工作区内的本地文件并发送到飞书（带路径边界安全校验）

> 桌面端用户可直接打开 **「Agent 与 MCP」→「复制 JSON」** 获取免依赖配置；源码用户可使用如下配置：

```json
{
  "mcpServers": {
    "feishu": {
      "command": "bun",
      "args": [
        "run",
        "/path/to/feishu-agent-bridge/packages/mcp-server/src/cli.ts",
        "--workspace",
        "/path/to/your/project"
      ]
    }
  }
}
```

---

## 本地开发与构建

```bash
# 安装依赖
bun install

# 代码格式与类型检查
bun run format:check
bun run check

# 运行全部单测
bun test

# 启动桌面端开发模式
bun run desktop:dev

# 构建本机桌面安装包
bun run desktop:build
```

## 开源协议

[MIT](./LICENSE)
