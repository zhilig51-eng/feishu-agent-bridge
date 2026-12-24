#!/usr/bin/env bun
import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
    background,
    begin,
    configureRuntime,
    getAccount,
    openId,
    poll,
    provider,
    saveAccount,
    sleep,
    unbind,
    type Account,
    type FeishuRegion,
} from '@feishu-agent-bridge/core'
import { AcpBackend, type AcpPermissionPolicy } from './acp-backend'
import { createNodeRuntime, defaultDataDir } from './node-adapter'
import { PaseoBackend, isPaseoCommand } from './paseo-backend'
import { renderTerminalQr } from './qr-terminal'

export function parseCommandLine(raw: string): string[] {
    const tokens: string[] = []
    let current = ''
    let quote: "'" | '"' | null = null
    let escaped = false
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i]
        if (escaped) {
            current += ch
            escaped = false
            continue
        }
        if (ch === '\\' && quote !== "'") {
            escaped = true
            continue
        }
        if (quote) {
            if (ch === quote) quote = null
            else current += ch
            continue
        }
        if (ch === "'" || ch === '"') {
            quote = ch
            continue
        }
        if (/\s/.test(ch)) {
            if (current) {
                tokens.push(current)
                current = ''
            }
            continue
        }
        current += ch
    }
    if (current) tokens.push(current)
    return tokens
}

interface ParsedArgs {
    command: string
    flags: Record<string, string | boolean | string[]>
}

function parseArgs(argv: string[]): ParsedArgs {
    const args = [...argv]
    const command = args[0] && !args[0].startsWith('-') ? args.shift()! : 'help'
    const flags: Record<string, string | boolean | string[]> = {}
    const multiFlags = new Set(['workspace', 'w'])

    for (let i = 0; i < args.length; i++) {
        const token = args[i]
        if (!token.startsWith('-')) continue
        const eq = token.indexOf('=')
        let name: string
        let value: string | boolean
        if (eq !== -1) {
            name = token.slice(0, eq).replace(/^-+/, '')
            value = token.slice(eq + 1)
        } else {
            name = token.replace(/^-+/, '')
            const next = args[i + 1]
            if (next !== undefined && !next.startsWith('-')) {
                value = next
                i++
            } else {
                value = true
            }
        }
        if (multiFlags.has(name) && typeof value === 'string') {
            const prev = flags[name]
            flags[name] = Array.isArray(prev)
                ? [...prev, value]
                : typeof prev === 'string'
                  ? [prev, value]
                  : [value]
        } else {
            flags[name] = value
        }
    }
    return { command, flags }
}

function flagString(
    flags: Record<string, string | boolean | string[]>,
    ...names: string[]
): string {
    for (const n of names) {
        const v = flags[n]
        if (typeof v === 'string') return v.trim()
        if (Array.isArray(v) && v.length) return String(v[0]).trim()
    }
    return ''
}

function flagBool(
    flags: Record<string, string | boolean | string[]>,
    ...names: string[]
): boolean {
    for (const n of names) {
        if (flags[n] === true || flags[n] === 'true') return true
    }
    return false
}

function flagList(
    flags: Record<string, string | boolean | string[]>,
    ...names: string[]
): string[] {
    const out: string[] = []
    for (const n of names) {
        const v = flags[n]
        if (typeof v === 'string' && v.trim()) out.push(v.trim())
        else if (Array.isArray(v)) {
            for (const item of v) {
                if (item.trim()) out.push(item.trim())
            }
        }
    }
    return out
}

function printHelp(): void {
    console.log(`feishu-agent-bridge — Feishu/Lark channel & Card 2.0 control plane for ACP AI agents

Usage:
  feishu-agent-bridge login [options]
  feishu-agent-bridge start --acp "<agent command>" [options]
  feishu-agent-bridge status [--data-dir <dir>]
  feishu-agent-bridge unbind [--data-dir <dir>]

Login options:
  --manual                    Bind manually using App ID + App Secret instead of QR registration
  --app-id <cli_...>          Feishu/Lark App ID (for --manual)
  --app-secret <secret>       Feishu/Lark App Secret (for --manual)
  --owner <ou_...>            Owner open_id allowed to control the bot (for --manual)
  --region <feishu|lark>      feishu (open.feishu.cn) or lark (open.larksuite.com)
  --existing <cli_...>        Reuse an existing app during QR scope upgrade
  --data-dir <dir>            Data directory (default: ~/.feishu-agent-bridge)

Start options:
  --acp "<command>"           ACP stdio agent command or Paseo command (or set ACP_COMMAND env var)
                              Examples:
                                --acp "opencode acp"
                                --acp "dsh --profile acp"
                                --acp "paseo"
                                --acp "paseo --host localhost:6767"
                                --acp "npx @zed-industries/claude-code-acp"
                                --acp "gemini --experimental-acp"
  -w, --workspace <dir>       Expose a local project directory (repeatable; defaults to cwd)
  --isolated-workspaces       Create an isolated empty managed folder per Feishu chat/topic
  --brand <name>              Assistant display name in Feishu cards (default: Agent)
  --locale <zh-Hans|en>       Default reply language (default: zh-Hans)
  --permission <policy>       by-access (default) | auto-allow | deny-all
  --allow-all                 Disable owner-only default whitelist (use with caution)
  --data-dir <dir>            Data directory (default: ~/.feishu-agent-bridge)
`)
}

async function cmdLogin(
    flags: Record<string, string | boolean | string[]>,
): Promise<number> {
    const dataDir = flagString(flags, 'data-dir') || defaultDataDir()
    const regionRaw = flagString(flags, 'region').toLowerCase()
    const region: FeishuRegion = regionRaw === 'lark' ? 'lark' : 'feishu'

    const { deps } = createNodeRuntime({
        dataDir,
        config: { region },
    })
    configureRuntime(deps)

    if (flagBool(flags, 'manual')) {
        const app =
            flagString(flags, 'app-id') || process.env.FEISHU_APP_ID || ''
        const secret =
            flagString(flags, 'app-secret') ||
            process.env.FEISHU_APP_SECRET ||
            ''
        const owner =
            flagString(flags, 'owner') || process.env.FEISHU_OWNER_OPEN_ID || ''
        if (!/^cli_[\w-]+$/.test(app)) {
            console.error('Error: --app-id must match cli_...')
            return 1
        }
        if (!secret) {
            console.error('Error: --app-secret is required')
            return 1
        }
        if (!openId.test(owner)) {
            console.error(
                'Error: --owner must be a valid Feishu open_id (ou_...)',
            )
            return 1
        }
        const account: Account = {
            app,
            secret,
            owner,
            lark: region === 'lark',
            region,
            authMode: 'manual',
            binding:
                Date.now().toString(36) + Math.random().toString(36).slice(2),
        }
        console.log('Verifying Feishu credentials via /bot/v3/info...')
        const botOpenId = await provider(account).self()
        await saveAccount(account)
        console.log(
            `Bound successfully! app=${app} bot=${botOpenId} owner=${owner} region=${region}`,
        )
        console.log(`Credentials saved to ${dataDir}/secrets.json (mode 0600)`)
        return 0
    }

    const existing = flagString(flags, 'existing') || undefined
    console.log('Starting Feishu OAuth app registration flow...')
    const flow = await begin(existing)
    const qrText = await renderTerminalQr(flow.url)
    if (qrText) {
        console.log('\nScan this QR code with Feishu/Lark:\n')
        console.log(qrText)
    }
    console.log('\nOpen this confirmation URL in Feishu/Lark:\n')
    console.log(`  ${flow.url}\n`)
    console.log('Waiting for authorization...')

    while (Date.now() < flow.expires) {
        await sleep(flow.interval)
        const done = await poll(flow)
        if (done) {
            const bound = await getAccount()
            console.log(
                `Bound successfully! app=${bound?.app} owner=${bound?.owner} region=${bound?.lark ? 'lark' : 'feishu'}`,
            )
            console.log(
                `Credentials saved to ${dataDir}/secrets.json (mode 0600)`,
            )
            return 0
        }
    }
    console.error('Authorization expired. Please run login again.')
    return 1
}

async function cmdStatus(
    flags: Record<string, string | boolean | string[]>,
): Promise<number> {
    const dataDir = flagString(flags, 'data-dir') || defaultDataDir()
    const { deps } = createNodeRuntime({ dataDir })
    configureRuntime(deps)
    const account = await getAccount()
    if (!account) {
        console.log(`Status: unlinked (dataDir=${dataDir})`)
        console.log('Run `feishu-agent-bridge login` to link a Feishu bot.')
        return 0
    }
    console.log(`Status: linked`)
    console.log(`  App ID:    ${account.app}`)
    console.log(`  Owner:     ${account.owner}`)
    console.log(
        `  Region:    ${account.region || (account.lark ? 'lark' : 'feishu')}`,
    )
    console.log(`  Auth Mode: ${account.authMode || 'oauth-qr'}`)
    console.log(`  Data Dir:  ${dataDir}`)
    return 0
}

async function cmdUnbind(
    flags: Record<string, string | boolean | string[]>,
): Promise<number> {
    const dataDir = flagString(flags, 'data-dir') || defaultDataDir()
    const { deps } = createNodeRuntime({ dataDir })
    configureRuntime(deps)
    const account = await getAccount()
    if (!account) {
        console.log('No linked account found.')
        return 0
    }
    await unbind(account)
    console.log(`Unbound app ${account.app}.`)
    return 0
}

async function cmdStart(
    flags: Record<string, string | boolean | string[]>,
): Promise<number> {
    const acpRaw = flagString(flags, 'acp') || process.env.ACP_COMMAND || ''
    const acpCmd = parseCommandLine(acpRaw)
    if (!acpCmd.length) {
        console.error(
            'Error: --acp "<command>" (or ACP_COMMAND env var) is required.',
        )
        console.error('Example: feishu-agent-bridge start --acp "opencode acp"')
        return 1
    }

    const dataDir = flagString(flags, 'data-dir') || defaultDataDir()
    const workspaces = flagList(flags, 'workspace', 'w')
    const linkedWorkspaces = workspaces.length
        ? workspaces.map((p) => resolve(p))
        : [process.cwd()]
    for (const dir of linkedWorkspaces) {
        try {
            const info = await stat(dir)
            if (!info.isDirectory()) {
                console.error(`Error: --workspace is not a directory: ${dir}`)
                return 1
            }
        } catch {
            console.error(`Error: --workspace directory does not exist: ${dir}`)
            return 1
        }
    }
    const brandName = flagString(flags, 'brand') || 'Agent'
    const locale = flagString(flags, 'locale') || 'zh-Hans'
    const allowAll = flagBool(flags, 'allow-all')
    const isolatedWorkspaces = flagBool(flags, 'isolated-workspaces')
    const permRaw = flagString(flags, 'permission') || 'by-access'
    const permissionPolicy: AcpPermissionPolicy =
        permRaw === 'auto-allow' || permRaw === 'deny-all'
            ? permRaw
            : 'by-access'

    let backend: AcpBackend | PaseoBackend | null = null
    const runtime = createNodeRuntime({
        dataDir,
        workspaces: linkedWorkspaces,
        isolatedWorkspaces,
        config: {
            brandName,
            hostName: 'Feishu Agent Bridge',
            defaultWhitelistEnabled: !allowAll,
            getLocale: () => locale,
        },
        logger: {
            info: (m, meta) => console.log(`[bridge] ${m}`, meta || ''),
            warn: (m, meta) => console.warn(`[bridge] ${m}`, meta || ''),
            error: (m, meta) => console.error(`[bridge] ${m}`, meta || ''),
        },
    })

    const usePaseo = isPaseoCommand(acpCmd)
    backend = usePaseo
        ? new PaseoBackend({
              command: acpCmd,
              resolveWorkspacePath: (id) =>
                  runtime.workspace.resolveWorkspaceDir(id),
              defaultCwd: linkedWorkspaces[0],
              dataDir,
              permissionPolicy,
              logger: runtime.deps.logger,
          })
        : new AcpBackend({
              command: acpCmd,
              resolveWorkspacePath: (id) =>
                  runtime.workspace.resolveWorkspaceDir(id),
              defaultCwd: linkedWorkspaces[0],
              permissionPolicy,
              logger: runtime.deps.logger,
          })
    runtime.deps.agent = backend
    configureRuntime(runtime.deps)

    const account = await getAccount()
    if (!account) {
        console.error(
            'Error: No Feishu account linked. Run `feishu-agent-bridge login` first, or set FEISHU_APP_ID / FEISHU_APP_SECRET / FEISHU_OWNER_OPEN_ID.',
        )
        await backend.close()
        return 1
    }

    console.log(`Starting feishu-agent-bridge daemon...`)
    console.log(`  App ID:     ${account.app}`)
    console.log(`  Owner:      ${account.owner}`)
    console.log(
        `  Region:     ${account.region || (account.lark ? 'lark' : 'feishu')}`,
    )
    console.log(
        `  Agent:      ${acpCmd.join(' ')}${usePaseo ? ' (Paseo)' : ' (ACP)'}`,
    )
    console.log(`  Workspaces: ${linkedWorkspaces.join(', ')}`)
    console.log(
        `  Whitelist:  ${allowAll ? 'disabled (--allow-all)' : 'owner-only by default'}`,
    )
    console.log(`  Permission: ${permissionPolicy}`)

    await backend.ensureConnected()
    console.log(
        usePaseo
            ? 'Paseo daemon connected. Connecting to Feishu WebSocket...'
            : 'ACP agent initialized. Connecting to Feishu WebSocket...',
    )

    let stopping = false
    const shutdown = async () => {
        if (stopping) return
        stopping = true
        console.log('\nShutting down feishu-agent-bridge...')
        background.stop()
        await backend?.close()
    }
    process.once('SIGINT', () => {
        void shutdown().finally(() => process.exit(0))
    })
    process.once('SIGTERM', () => {
        void shutdown().finally(() => process.exit(0))
    })

    await background.start()
    return 0
}

export async function runCli(argv: string[]): Promise<number> {
    const { command, flags } = parseArgs(argv)
    if (flagBool(flags, 'help', 'h') || command === 'help') {
        printHelp()
        return 0
    }
    switch (command) {
        case 'login':
            return cmdLogin(flags)
        case 'start':
            return cmdStart(flags)
        case 'status':
            return cmdStatus(flags)
        case 'unbind':
            return cmdUnbind(flags)
        default:
            console.error(`Unknown command: ${command}\n`)
            printHelp()
            return 1
    }
}

if (import.meta.main) {
    runCli(process.argv.slice(2)).then(
        (code) => {
            if (code !== 0) process.exit(code)
        },
        (err) => {
            console.error(err instanceof Error ? err.message : String(err))
            process.exit(1)
        },
    )
}
