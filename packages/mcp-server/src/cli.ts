#!/usr/bin/env bun
import { resolve } from 'node:path'
import { configureRuntime, type FeishuRegion } from '@feishu-agent-bridge/core'
import { createNodeRuntime, defaultDataDir, runCli } from 'feishu-agent-bridge'
import { FeishuMcpServer } from './server'

function parseMcpArgs(argv: string[]) {
    const args = [...argv]
    const first = args[0]
    const subcommand = first && !first.startsWith('-') ? args.shift()! : 'serve'
    const workspaces: string[] = []
    const allowedReadRoots: string[] = []
    let dataDir = ''
    let brandName = ''
    let region: FeishuRegion | undefined
    let help = false

    for (let i = 0; i < args.length; i++) {
        const token = args[i]
        if (token === '-h' || token === '--help') {
            help = true
            continue
        }
        const eq = token.indexOf('=')
        const flag = (eq === -1 ? token : token.slice(0, eq)).replace(/^-+/, '')
        const value = eq === -1 ? args[++i] || '' : token.slice(eq + 1)
        if (flag === 'data-dir') dataDir = value
        else if (flag === 'workspace' || flag === 'w') {
            if (value.trim()) workspaces.push(resolve(value.trim()))
        } else if (flag === 'allow-read') {
            if (value.trim()) allowedReadRoots.push(resolve(value.trim()))
        } else if (flag === 'brand') brandName = value.trim()
        else if (flag === 'region') {
            region = value.trim().toLowerCase() === 'lark' ? 'lark' : 'feishu'
        }
    }

    return {
        subcommand,
        workspaces,
        allowedReadRoots,
        dataDir: dataDir || defaultDataDir(),
        brandName: brandName || 'Agent',
        region,
        help,
    }
}

function printHelp(): void {
    process.stderr
        .write(`feishu-agent-mcp — Stdio MCP server exposing 5 Feishu/Lark tools

Tools:
  feishu_list_targets         List discovered/approved groups, recent scopes, and @mention targets
  feishu_read_history         Read group/DM/topic/message history and attachment keys
  feishu_download_attachment  Download Feishu file or image attachments to local workspace
  feishu_send_message         Send or reply with text (supporting @mentions)
  feishu_send_file            Upload and send a local file (workspace boundary enforced)

Usage:
  feishu-agent-mcp [serve] [options]
  feishu-agent-mcp login [login options]
  feishu-agent-mcp status [--data-dir <dir>]
  feishu-agent-mcp unbind [--data-dir <dir>]

Options:
  -w, --workspace <dir>       Allowed workspace directory for file uploads (repeatable; default: cwd)
  --allow-read <dir>          Additional read-only directory allowed for feishu_send_file
  --data-dir <dir>            Data directory shared with feishu-agent-bridge (default: ~/.feishu-agent-bridge)
  --region <feishu|lark>      Default region (feishu or lark)
  --brand <name>              Assistant display name (default: Agent)
`)
}

export async function runMcpCli(argv: string[]): Promise<number> {
    const first = argv[0]
    if (first === 'login' || first === 'status' || first === 'unbind') {
        return runCli(argv)
    }

    const opts = parseMcpArgs(argv)
    if (opts.help || opts.subcommand === 'help') {
        printHelp()
        return 0
    }
    if (opts.subcommand !== 'serve') {
        process.stderr.write(`Unknown command: ${opts.subcommand}\n\n`)
        printHelp()
        return 1
    }

    const linkedWorkspaces = opts.workspaces.length
        ? opts.workspaces
        : [process.cwd()]
    const { deps } = createNodeRuntime({
        dataDir: opts.dataDir,
        workspaces: linkedWorkspaces,
        allowedReadRoots: opts.allowedReadRoots,
        config: {
            brandName: opts.brandName,
            hostName: 'Feishu Agent MCP',
            region: opts.region,
        },
        logger: {
            info: (m, meta) =>
                process.stderr.write(
                    `[feishu-mcp] ${m}${meta ? ' ' + JSON.stringify(meta) : ''}\n`,
                ),
            warn: (m, meta) =>
                process.stderr.write(
                    `[feishu-mcp WARN] ${m}${meta ? ' ' + JSON.stringify(meta) : ''}\n`,
                ),
            error: (m, meta) =>
                process.stderr.write(
                    `[feishu-mcp ERROR] ${m}${meta ? ' ' + JSON.stringify(meta) : ''}\n`,
                ),
        },
    })
    configureRuntime(deps)

    const server = new FeishuMcpServer()
    const handle = server.serveStdio(process.stdin, process.stdout)
    process.once('SIGINT', () => handle.close())
    process.once('SIGTERM', () => handle.close())
    await handle.done
    return 0
}

if (import.meta.main) {
    runMcpCli(process.argv.slice(2)).then(
        (code) => {
            if (code !== 0) process.exit(code)
        },
        (err) => {
            process.stderr.write(
                (err instanceof Error ? err.message : String(err)) + '\n',
            )
            process.exit(1)
        },
    )
}
