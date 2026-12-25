# feishu-agent-bridge

**English** | [简体中文](./README.zh-CN.md)

> A universal Feishu / Lark WebSocket channel, Card 2.0 control plane, and agent tool bridge for **ACP** and CLI AI coding agents.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Release](https://img.shields.io/github/v/release/zhilig51-eng/feishu-agent-bridge)](https://github.com/zhilig51-eng/feishu-agent-bridge/releases)

Control local or remote AI coding agents (OpenCode, DeepSeek Harness, Paseo, Claude Code ACP, Codex ACP, Gemini CLI, or any [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) agent) directly from Feishu / Lark on mobile or desktop.

## Highlights

- **Zero-dependency core (`@feishu-agent-bridge/core`)**: Pure TypeScript Protobuf WebSocket client (no public webhook URL needed), message routing, topic & quote history injection, attachment streaming, A2A bot loop prevention, and full **Feishu Card 2.0 Assistant Center**.
- **In-chat Control Plane**: Switch workspaces, switch sessions, archive/unarchive sessions, switch models, `/new`, `/stop` (out-of-band interrupt), `/status`, `/help` directly via slash commands or interactive cards.
- **Universal ACP Backend**: Speaks standard JSON-RPC 2.0 ACP over stdio (`initialize`, `session/new`, `session/prompt`, `session/update`, `session/cancel`, `session/set_model`, `session/request_permission`).
- **Two Auth Modes**:
  1. **One-scan OAuth QR registration** (auto-creates bot & configures scopes/events/callbacks).
  2. **Manual credentials** (`APP_ID` + `APP_SECRET` + `OWNER_OPEN_ID`, via CLI flags or env vars), supporting both **Feishu (`open.feishu.cn`)** and **Lark (`open.larksuite.com`)**.
- **Safe by Default**: Standalone mode enables owner-only whitelist by default (`defaultWhitelistEnabled: true`), enforces workspace `realpath` boundaries against symlink escape on local file uploads, and redacts tokens/home paths from error replies.

## Architecture

```text
feishu-agent-bridge/
├── packages/
│   ├── feishu-core/     # Pure TS core (zero runtime/SDK dependencies)
│   │                    # 5 Ports: RuntimeConfig, Transport, StateStore, WorkspaceFS, AgentBackend
│   ├── mcp-server/      # Zero-dependency stdio MCP Server exposing 5 feishu_* tools
│   ├── cli-daemon/      # Node/Bun adapter + ACP stdio/socket backend + CLI daemon + local control API
│   ├── dsh-plugin/      # DeepSeek Harness Desktop Cordis plugin for live session & message sync
│   └── desktop/         # Tauri 2 menu-bar / system-tray desktop app (.app / .dmg / .exe)
├── LICENSE              # MIT
└── README.md
```

## Desktop App (Tauri 2 GUI)

For non-terminal users, `packages/desktop` packages the entire bridge (including a standalone compiled sidecar binary with built-in MCP server) as a menu-bar / system-tray desktop app with:

- Visual Feishu QR code binding (and manual App ID / Secret mode)
- Per-member **Access Whitelist** with `Read` / `Build` permissions & group member picker
- Auto-detection of locally installed agents (OpenCode, DeepSeek Harness, Paseo, Claude Code, Codex, Gemini CLI) plus custom agent presets
- Native OS folder picker for project workspaces
- Launch-at-login autostart & close-to-tray background operation
- One-click copyable MCP client config JSON (using the bundled sidecar binary, no Bun/Node required) and live log stream

Prebuilt installers (macOS Apple Silicon / Intel `.dmg` & Windows `.exe` / `.msi`) are published via GitHub Actions on [Releases](https://github.com/zhilig51-eng/feishu-agent-bridge/releases).

> **macOS unsigned build note**: If macOS Gatekeeper blocks a community `.dmg` download, drag **Feishu Agent Bridge.app** into `/Applications` and run once:
>
> ```bash
> xattr -cr "/Applications/Feishu Agent Bridge.app"
> ```

```bash
# Development mode
bun run desktop:dev

# Build native installer (.app / .dmg on macOS, .exe / .msi on Windows)
bun run desktop:build
```

## Quick Start (CLI)

### Requirements

- [Bun](https://bun.sh) >= 1.4.4 (or Node >= 22 with TypeScript runner)
- Any ACP-compatible AI coding agent installed locally

### 1. Link your Feishu / Lark Bot

**Option A: Interactive QR Registration (recommended)**

```bash
bun run start login
# Or for international Lark:
bun run start login --region lark
```

Open the printed confirmation URL (or scan the terminal QR code) in Feishu/Lark.

**Option B: Manual App ID & App Secret**

```bash
bun run start login --manual \
  --app-id cli_xxxxxxxxxxxx \
  --app-secret xxxxxxxxxxxx \
  --owner ou_xxxxxxxxxxxx \
  --region feishu
```

### 2. Start the Daemon with an ACP Agent

```bash
bun run start start \
  --acp "opencode acp" \
  --workspace /path/to/your/project \
  --brand "MyAgent"
```

Examples with other ACP agents:

```bash
# DeepSeek Harness (auto-detects DeepSeek Harness.app bundled dsh CLI)
bun run start start --acp "dsh --profile acp" -w ~/projects/app

# Paseo (local or remote daemon; live sync with Paseo Desktop & Mobile)
bun run start start --acp "paseo" -w ~/projects/app
# Or target a remote Paseo host:
bun run start start --acp "paseo --host 10.0.0.5:6767" -w ~/projects/app

# Claude Code ACP
bun run start start --acp "npx @zed-industries/claude-code-acp" -w ~/projects/app

# Gemini CLI ACP
bun run start start --acp "gemini --experimental-acp" -w ~/projects/app
```

Now message or `@mention` your bot in Feishu/Lark, or send `/panel` to open the interactive **Assistant Center** card.

### 3. Use as a Standalone Stdio MCP Server

`packages/mcp-server` shares the same credentials (`~/.feishu-agent-bridge/secrets.json` or `FEISHU_APP_ID` / `FEISHU_APP_SECRET` / `FEISHU_OWNER_OPEN_ID`) and exposes all 5 Feishu tools over standard stdio MCP:

- `feishu_list_targets`
- `feishu_read_history`
- `feishu_download_attachment`
- `feishu_send_message`
- `feishu_send_file`

Example MCP client config (Claude Code / Cursor / Codex / Antigravity):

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

Or run `bun run mcp login` to authenticate first, then `bun run mcp --workspace /path/to/your/project`.

## Development & Tests

```bash
bun run format:check
bun run check
bun test
```

## License

[MIT](./LICENSE)
