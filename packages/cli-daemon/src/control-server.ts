#!/usr/bin/env bun
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import * as readline from 'node:readline'
import QRCode from 'qrcode'
import {
    access as loadAccessPolicy,
    background,
    begin,
    changeAccess,
    configureRuntime,
    createMcpHandler,
    emptyPolicy,
    getAccount,
    groupAccess,
    key,
    load,
    loadDirectoryGroups,
    loadDirectoryMembers,
    openId,
    poll,
    provider,
    sanitizeReplyError,
    saveAccount,
    setWhitelistEntries,
    unbind,
    whitelistEntries,
    type AccessPolicy,
    type Account,
    type AgentBackend,
    type DiscoveredGroup,
    type FeishuRegion,
    type McpJsonRpcRequest,
    type McpJsonRpcResponse,
    type WhitelistEntry,
} from '@feishu-agent-bridge/core'
import { AcpBackend, type AcpPermissionPolicy } from './acp-backend'
import {
    findDeepSeekHarnessCliCandidates,
    findExecutable,
    findLatestOpenCodeAppCli,
    findPaseoCliCandidates,
} from './agent-discovery'
import { parseCommandLine } from './cli'
import {
    getDshDesktopPluginStatus,
    installDshDesktopPlugin,
} from './dsh-plugin-installer'
import { createNodeRuntime, defaultDataDir } from './node-adapter'
import { PaseoBackend, getPaseoStatus, isPaseoCommand } from './paseo-backend'

export interface DetectedAgent {
    id: string
    name: string
    command: string
    installed: boolean
    binaryPath?: string
    hint: string
    custom?: boolean
}

export interface CustomAgentPreset {
    id: string
    name: string
    command: string
    hint?: string
}

export interface DesktopConfig {
    acpCommand: string
    workspaces: string[]
    customAgents: CustomAgentPreset[]
    brandName: string
    locale: 'zh-Hans' | 'en'
    permissionPolicy: AcpPermissionPolicy
    allowAll: boolean
    isolatedWorkspaces: boolean
    autoStartDaemon: boolean
}

export interface LogEntry {
    id: number
    ts: number
    level: 'info' | 'warn' | 'error'
    message: string
}

export interface ControlServerOptions {
    dataDir?: string
    port?: number
    token?: string
    /** Override for testing or custom default workspace */
    defaultWorkspace?: string
}

export async function detectLocalAgents(): Promise<DetectedAgent[]> {
    const [openCodeExtra, deepSeekExtra, paseoExtra, dshPluginStatus] =
        await Promise.all([
            findLatestOpenCodeAppCli(),
            findDeepSeekHarnessCliCandidates(),
            findPaseoCliCandidates(),
            getDshDesktopPluginStatus(),
        ])
    const [opencode, deepseekHarness, paseo, claude, codex, gemini] =
        await Promise.all([
            findExecutable('opencode', openCodeExtra),
            findExecutable('dsh', deepSeekExtra),
            findExecutable('paseo', paseoExtra),
            findExecutable('claude'),
            findExecutable('codex'),
            findExecutable('gemini'),
        ])
    const dshInstalled = Boolean(
        deepseekHarness ||
        dshPluginStatus.desktopBridgeReady ||
        dshPluginStatus.desktopProfileExists,
    )
    return [
        {
            id: 'opencode',
            name: 'OpenCode',
            command: 'opencode acp',
            installed: Boolean(opencode),
            ...(opencode ? { binaryPath: opencode } : {}),
            hint: '原生 ACP，支持多模型与思考强度切换',
        },
        {
            id: 'deepseek-harness',
            name: 'DeepSeek Harness',
            command: 'dsh --profile acp',
            installed: dshInstalled,
            ...(deepseekHarness ? { binaryPath: deepseekHarness } : {}),
            hint: '原生 ACP，支持 DeepSeek 多模型与思考强度切换',
        },
        {
            id: 'paseo',
            name: 'Paseo',
            command: 'paseo',
            installed: Boolean(paseo),
            ...(paseo ? { binaryPath: paseo } : {}),
            hint: '直连 Paseo，多模型调度并实时同步桌面与手机端',
        },
        {
            id: 'claude-code',
            name: 'Claude Code',
            command: 'npx -y @zed-industries/claude-code-acp@latest',
            installed: Boolean(claude),
            ...(claude ? { binaryPath: claude } : {}),
            hint: '通过官方 ACP 适配器连接本机 Claude Code',
        },
        {
            id: 'codex',
            name: 'Codex',
            command: 'npx -y @zed-industries/codex-acp@latest',
            installed: Boolean(codex),
            ...(codex ? { binaryPath: codex } : {}),
            hint: '通过官方 ACP 适配器连接本机 Codex',
        },
        {
            id: 'gemini-cli',
            name: 'Gemini CLI',
            command: 'gemini --experimental-acp',
            installed: Boolean(gemini),
            ...(gemini ? { binaryPath: gemini } : {}),
            hint: '使用 Gemini CLI 内置 ACP 模式',
        },
    ]
}

function defaultDesktopConfig(
    agents: DetectedAgent[],
    fallbackWorkspace?: string,
): DesktopConfig {
    const firstInstalled = agents.find((a) => a.installed)
    return {
        acpCommand: firstInstalled?.command || 'opencode acp',
        workspaces: fallbackWorkspace ? [resolve(fallbackWorkspace)] : [],
        customAgents: [],
        brandName: 'Agent',
        locale: 'zh-Hans',
        permissionPolicy: 'by-access',
        allowAll: false,
        isolatedWorkspaces: false,
        autoStartDaemon: false,
    }
}

async function resolveCustomAgentDetected(
    item: CustomAgentPreset,
): Promise<DetectedAgent> {
    const tokens = parseCommandLine(item.command)
    const rawBin = tokens[0] || ''
    let binaryPath: string | null = null
    if (rawBin) {
        if (rawBin.includes('/') || rawBin.includes('\\')) {
            try {
                const info = await stat(rawBin)
                if (info.isFile()) binaryPath = rawBin
            } catch {}
        } else {
            const extra =
                rawBin === 'opencode'
                    ? await findLatestOpenCodeAppCli()
                    : rawBin === 'dsh'
                      ? await findDeepSeekHarnessCliCandidates()
                      : rawBin === 'paseo'
                        ? await findPaseoCliCandidates()
                        : []
            binaryPath = await findExecutable(rawBin, extra)
        }
    }
    return {
        id: item.id,
        name: item.name,
        command: item.command,
        installed: Boolean(binaryPath),
        ...(binaryPath ? { binaryPath } : {}),
        hint: (item.hint || '').trim() || item.command,
        custom: true,
    }
}

export async function startControlServer(options: ControlServerOptions = {}) {
    const dataDir = resolve(options.dataDir || defaultDataDir())
    const token = options.token || randomBytes(24).toString('hex')
    const configPath = join(dataDir, 'desktop-config.json')

    let detectedAgents = await detectLocalAgents()
    let config: DesktopConfig = defaultDesktopConfig(
        detectedAgents,
        options.defaultWorkspace,
    )

    try {
        const raw = await readFile(configPath, 'utf8')
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object') {
            config = {
                ...config,
                ...(typeof parsed.acpCommand === 'string'
                    ? { acpCommand: parsed.acpCommand }
                    : {}),
                ...(Array.isArray(parsed.workspaces)
                    ? {
                          workspaces: parsed.workspaces.filter(
                              (w: unknown): w is string =>
                                  typeof w === 'string' && w.trim().length > 0,
                          ),
                      }
                    : {}),
                ...(Array.isArray(parsed.customAgents)
                    ? {
                          customAgents: parsed.customAgents
                              .filter(
                                  (a: unknown): a is CustomAgentPreset =>
                                      Boolean(a) &&
                                      typeof a === 'object' &&
                                      typeof (a as any).id === 'string' &&
                                      typeof (a as any).name === 'string' &&
                                      typeof (a as any).command === 'string' &&
                                      (a as any).name.trim().length > 0 &&
                                      (a as any).command.trim().length > 0,
                              )
                              .map((a: CustomAgentPreset) => ({
                                  id: a.id.trim(),
                                  name: a.name.trim().slice(0, 60),
                                  command: a.command.trim(),
                                  ...(typeof a.hint === 'string' &&
                                  a.hint.trim()
                                      ? { hint: a.hint.trim().slice(0, 120) }
                                      : {}),
                              })),
                      }
                    : {}),
                ...(typeof parsed.brandName === 'string' &&
                parsed.brandName.trim()
                    ? { brandName: parsed.brandName.trim() }
                    : {}),
                ...(parsed.locale === 'en' || parsed.locale === 'zh-Hans'
                    ? { locale: parsed.locale }
                    : {}),
                ...(parsed.permissionPolicy === 'by-access' ||
                parsed.permissionPolicy === 'auto-allow' ||
                parsed.permissionPolicy === 'deny-all'
                    ? { permissionPolicy: parsed.permissionPolicy }
                    : {}),
                ...(typeof parsed.allowAll === 'boolean'
                    ? { allowAll: parsed.allowAll }
                    : {}),
                ...(typeof parsed.isolatedWorkspaces === 'boolean'
                    ? { isolatedWorkspaces: parsed.isolatedWorkspaces }
                    : {}),
                ...(typeof parsed.autoStartDaemon === 'boolean'
                    ? { autoStartDaemon: parsed.autoStartDaemon }
                    : {}),
            }
        }
    } catch {}

    async function saveConfig(): Promise<void> {
        await mkdir(dirname(configPath), { recursive: true, mode: 0o700 })
        await writeFile(configPath, JSON.stringify(config, null, 2) + '\n', {
            encoding: 'utf8',
            mode: 0o600,
        })
    }

    let logSeq = 0
    const logs: LogEntry[] = []
    const sseClients = new Set<(chunk: string) => void>()

    function broadcast(event: string, data: unknown): void {
        const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
        for (const push of [...sseClients]) {
            try {
                push(frame)
            } catch {
                sseClients.delete(push)
            }
        }
    }

    function pushLog(level: LogEntry['level'], raw: string): void {
        const message = sanitizeReplyError(raw) || raw
        const entry: LogEntry = {
            id: ++logSeq,
            ts: Date.now(),
            level,
            message,
        }
        logs.push(entry)
        if (logs.length > 250) logs.shift()
        broadcast('log', entry)
    }

    type DaemonStatus = 'stopped' | 'starting' | 'running' | 'error'
    let daemonStatus: DaemonStatus = 'stopped'
    let daemonStartedAt = 0
    let daemonError = ''
    let activeBackend:
        | (AgentBackend & {
              ensureConnected(): Promise<void>
              close(): Promise<void>
          })
        | null = null
    let activeRuntime: ReturnType<typeof createNodeRuntime> | null = null
    let activeQrFlow: Awaited<ReturnType<typeof begin>> | null = null
    let paseoStatusCache: {
        key: string
        ts: number
        value: Awaited<ReturnType<typeof getPaseoStatus>>
    } | null = null

    async function readCachedPaseoStatus(cmdTokens: string[]) {
        const probeTokens = isPaseoCommand(cmdTokens) ? cmdTokens : ['paseo']
        const cacheKey = probeTokens.join('\0')
        if (
            paseoStatusCache &&
            paseoStatusCache.key === cacheKey &&
            Date.now() - paseoStatusCache.ts < 3000
        ) {
            return paseoStatusCache.value
        }
        const value = await getPaseoStatus(probeTokens)
        paseoStatusCache = { key: cacheKey, ts: Date.now(), value }
        return value
    }

    function buildRuntime(agent?: AgentBackend) {
        const linkedWorkspaces = config.workspaces.length
            ? config.workspaces
            : [homedir()]
        const runtime = createNodeRuntime({
            dataDir,
            workspaces: linkedWorkspaces,
            isolatedWorkspaces: config.isolatedWorkspaces,
            config: {
                brandName: config.brandName || 'Agent',
                hostName: 'Feishu Agent Bridge',
                defaultWhitelistEnabled: !config.allowAll,
                getLocale: () => config.locale,
            },
            agent,
            logger: {
                info: (m, meta) =>
                    pushLog('info', meta ? `${m} ${JSON.stringify(meta)}` : m),
                warn: (m, meta) =>
                    pushLog('warn', meta ? `${m} ${JSON.stringify(meta)}` : m),
                error: (m, meta) =>
                    pushLog('error', meta ? `${m} ${JSON.stringify(meta)}` : m),
            },
        })
        configureRuntime(runtime.deps)
        activeRuntime = runtime
        return runtime
    }

    buildRuntime()

    async function getSnapshot() {
        const account = await getAccount()
        let connection = 'waiting'
        let policy: AccessPolicy = { ...emptyPolicy }
        let discoveredGroups: DiscoveredGroup[] = []
        if (account) {
            connection = await load(key(account, 'connection'), 'waiting')
            policy = await loadAccessPolicy(account)
            discoveredGroups = await load<DiscoveredGroup[]>(
                key(account, 'discoveredGroups'),
                [],
            )
        }
        const cmdTokens = parseCommandLine(config.acpCommand)
        const shouldProbePaseo =
            isPaseoCommand(cmdTokens) ||
            detectedAgents.some((a) => a.id === 'paseo' && a.installed)
        const [dshDesktopPlugin, paseoStatus, resolvedCustom] =
            await Promise.all([
                getDshDesktopPluginStatus(),
                shouldProbePaseo
                    ? readCachedPaseoStatus(cmdTokens)
                    : Promise.resolve(undefined),
                Promise.all(
                    (config.customAgents || []).map((c) =>
                        resolveCustomAgentDetected(c),
                    ),
                ),
            ])
        return {
            account: account
                ? {
                      app: account.app,
                      owner: account.owner,
                      region:
                          account.region || (account.lark ? 'lark' : 'feishu'),
                      authMode: account.authMode || 'oauth-qr',
                  }
                : null,
            daemon: {
                status: daemonStatus,
                connection: daemonStatus === 'running' ? connection : 'stopped',
                startedAt: daemonStartedAt || null,
                error: daemonError || null,
            },
            config,
            detectedAgents: [...detectedAgents, ...resolvedCustom],
            dshDesktopPlugin,
            ...(paseoStatus ? { paseoStatus } : {}),
            policy: {
                groups: policy.groups || [],
                groupWide: policy.groupWide || [],
                whitelistEnabled:
                    typeof policy.whitelistEnabled === 'boolean'
                        ? policy.whitelistEnabled
                        : !config.allowAll,
                whitelistEntries: whitelistEntries(policy),
                bots: Boolean(policy.bots),
                allowBotMentions: Boolean(policy.allowBotMentions),
                discoveredGroups,
            },
            dataDir,
            logs: logs.slice(-100),
        }
    }

    async function notifyState() {
        broadcast('state', await getSnapshot())
    }

    async function stopDaemon(): Promise<void> {
        background.stop()
        if (activeBackend) {
            const backend = activeBackend
            activeBackend = null
            await backend.close().catch(() => {})
        }
        if (daemonStatus !== 'stopped') {
            daemonStatus = 'stopped'
            daemonStartedAt = 0
            pushLog('info', '桥接守护进程已停止')
            await notifyState()
        }
    }

    async function startDaemon(): Promise<void> {
        if (daemonStatus === 'running' || daemonStatus === 'starting') return
        daemonError = ''
        daemonStatus = 'starting'
        await notifyState()

        try {
            const acpCmd = parseCommandLine(config.acpCommand)
            if (!acpCmd.length) {
                throw Error('请先选择或填写 Agent 启动命令')
            }
            const workspaces = config.workspaces.length
                ? config.workspaces
                : [homedir()]
            for (const dir of workspaces) {
                const info = await stat(dir).catch(() => null)
                if (!info || !info.isDirectory()) {
                    throw Error(`工作区目录不存在：${dir}`)
                }
            }

            const runtime = buildRuntime()
            const account = await getAccount()
            if (!account) {
                throw Error('请先绑定飞书机器人账号')
            }

            const usePaseo = isPaseoCommand(acpCmd)
            const backend = usePaseo
                ? new PaseoBackend({
                      command: acpCmd,
                      resolveWorkspacePath: (id) =>
                          runtime.workspace.resolveWorkspaceDir(id),
                      defaultCwd: workspaces[0],
                      dataDir,
                      permissionPolicy: config.permissionPolicy,
                      logger: runtime.deps.logger,
                  })
                : new AcpBackend({
                      command: acpCmd,
                      resolveWorkspacePath: (id) =>
                          runtime.workspace.resolveWorkspaceDir(id),
                      defaultCwd: workspaces[0],
                      permissionPolicy: config.permissionPolicy,
                      logger: runtime.deps.logger,
                  })
            activeBackend = backend
            runtime.deps.agent = backend
            configureRuntime(runtime.deps)

            pushLog(
                'info',
                usePaseo
                    ? `正在连接 Paseo: ${acpCmd.join(' ')}`
                    : `正在启动 ACP Agent: ${acpCmd.join(' ')}`,
            )
            await backend.ensureConnected()
            pushLog(
                'info',
                usePaseo
                    ? `Paseo 已就绪，正在连接飞书长连接 (${account.app})`
                    : `ACP Agent 已就绪，正在连接飞书长连接 (${account.app})`,
            )

            daemonStatus = 'running'
            daemonStartedAt = Date.now()
            await notifyState()

            void background.start().catch(async (err) => {
                daemonStatus = 'error'
                daemonError =
                    sanitizeReplyError(
                        err instanceof Error ? err.message : String(err),
                    ) || '后台运行异常'
                pushLog('error', `守护进程异常退出: ${daemonError}`)
                await notifyState()
            })
        } catch (err) {
            await stopDaemon()
            daemonStatus = 'error'
            daemonError =
                sanitizeReplyError(
                    err instanceof Error ? err.message : String(err),
                ) || '启动失败'
            pushLog('error', `启动失败: ${daemonError}`)
            await notifyState()
            throw err
        }
    }

    function corsHeaders(req: Request): Record<string, string> {
        const origin = req.headers.get('origin') || ''
        const allowedTauriOrigin =
            origin === 'tauri://localhost' ||
            origin === 'http://tauri.localhost' ||
            origin === 'https://tauri.localhost'
        if (!allowedTauriOrigin) return {}
        return {
            'Access-Control-Allow-Origin': origin,
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Authorization, Content-Type',
            Vary: 'Origin',
        }
    }

    function json(req: Request, body: unknown, status = 200): Response {
        return new Response(JSON.stringify(body), {
            status,
            headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
                ...corsHeaders(req),
            },
        })
    }

    function isAuthorized(req: Request, url: URL): boolean {
        const auth = req.headers.get('authorization') || ''
        if (auth === `Bearer ${token}`) return true
        if (url.searchParams.get('token') === token) return true
        return false
    }

    const server = Bun.serve({
        hostname: '127.0.0.1',
        port: options.port ?? 0,
        idleTimeout: 120,
        async fetch(req) {
            const url = new URL(req.url)
            if (req.method === 'OPTIONS') {
                return new Response(null, {
                    status: 204,
                    headers: corsHeaders(req),
                })
            }
            if (url.pathname === '/health') {
                return json(req, { ok: true })
            }
            if (!isAuthorized(req, url)) {
                return json(req, { error: 'Unauthorized' }, 401)
            }

            try {
                if (req.method === 'GET' && url.pathname === '/api/state') {
                    return json(req, await getSnapshot())
                }

                if (req.method === 'GET' && url.pathname === '/api/events') {
                    const encoder = new TextEncoder()
                    let pushFn: ((chunk: string) => void) | null = null
                    const stream = new ReadableStream<Uint8Array>({
                        start(controller) {
                            pushFn = (chunk: string) => {
                                controller.enqueue(encoder.encode(chunk))
                            }
                            sseClients.add(pushFn)
                            void getSnapshot().then((snap) => {
                                pushFn?.(
                                    `event: state\ndata: ${JSON.stringify(snap)}\n\n`,
                                )
                            })
                        },
                        cancel() {
                            if (pushFn) sseClients.delete(pushFn)
                        },
                    })
                    return new Response(stream, {
                        headers: {
                            'Content-Type': 'text/event-stream; charset=utf-8',
                            'Cache-Control': 'no-cache',
                            Connection: 'keep-alive',
                            ...corsHeaders(req),
                        },
                    })
                }

                if (
                    req.method === 'POST' &&
                    url.pathname === '/api/agents/rescan'
                ) {
                    paseoStatusCache = null
                    detectedAgents = await detectLocalAgents()
                    await notifyState()
                    const snap = await getSnapshot()
                    return json(req, { detectedAgents: snap.detectedAgents })
                }

                if (
                    req.method === 'POST' &&
                    url.pathname === '/api/agents/custom'
                ) {
                    const body = (await req.json()) as {
                        id?: string
                        name?: string
                        command?: string
                        hint?: string
                        select?: boolean
                    }
                    const name = String(body.name || '')
                        .trim()
                        .slice(0, 60)
                    const command = String(body.command || '').trim()
                    const hint = String(body.hint || '')
                        .trim()
                        .slice(0, 120)
                    if (!name) {
                        return json(req, { error: '请填写 Agent 名称' }, 400)
                    }
                    if (!command) {
                        return json(
                            req,
                            { error: '请填写 ACP 启动命令或选择可执行文件' },
                            400,
                        )
                    }
                    const id =
                        typeof body.id === 'string' && body.id.trim()
                            ? body.id.trim()
                            : `custom_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`
                    const entry: CustomAgentPreset = {
                        id,
                        name,
                        command,
                        ...(hint ? { hint } : {}),
                    }
                    const prev = config.customAgents || []
                    const idx = prev.findIndex((a) => a.id === id)
                    const prevCmd = idx >= 0 ? prev[idx].command.trim() : ''
                    config.customAgents =
                        idx >= 0
                            ? prev.map((a, i) => (i === idx ? entry : a))
                            : [...prev, entry]
                    if (
                        body.select === true ||
                        (body.select !== false &&
                            (idx < 0 || config.acpCommand.trim() === prevCmd))
                    ) {
                        config.acpCommand = command
                    }
                    await saveConfig()
                    pushLog(
                        'info',
                        idx >= 0
                            ? `已更新自定义 Agent：${name} (${command})`
                            : `已添加自定义 Agent：${name} (${command})`,
                    )
                    await notifyState()
                    return json(req, {
                        ok: true,
                        agent: entry,
                        state: await getSnapshot(),
                    })
                }

                if (
                    req.method === 'POST' &&
                    url.pathname === '/api/agents/custom/delete'
                ) {
                    const body = (await req.json()) as { id?: string }
                    const id = String(body.id || '').trim()
                    if (!id) {
                        return json(req, { error: '缺少 Agent ID' }, 400)
                    }
                    const before = config.customAgents || []
                    const removed = before.find((a) => a.id === id)
                    config.customAgents = before.filter((a) => a.id !== id)
                    await saveConfig()
                    if (removed) {
                        pushLog('info', `已移除自定义 Agent：${removed.name}`)
                    }
                    await notifyState()
                    return json(req, { ok: true, state: await getSnapshot() })
                }

                if (req.method === 'POST' && url.pathname === '/api/config') {
                    const body = (await req.json()) as Partial<DesktopConfig>
                    if (typeof body.acpCommand === 'string') {
                        config.acpCommand = body.acpCommand.trim()
                        paseoStatusCache = null
                    }
                    if (Array.isArray(body.workspaces)) {
                        const normalized: string[] = []
                        const seen = new Set<string>()
                        for (const item of body.workspaces) {
                            if (typeof item !== 'string' || !item.trim())
                                continue
                            const abs = resolve(item.trim())
                            if (seen.has(abs)) continue
                            seen.add(abs)
                            normalized.push(abs)
                        }
                        config.workspaces = normalized
                    }
                    if (
                        typeof body.brandName === 'string' &&
                        body.brandName.trim()
                    ) {
                        config.brandName = body.brandName.trim().slice(0, 40)
                    }
                    if (body.locale === 'en' || body.locale === 'zh-Hans') {
                        config.locale = body.locale
                    }
                    if (
                        body.permissionPolicy === 'by-access' ||
                        body.permissionPolicy === 'auto-allow' ||
                        body.permissionPolicy === 'deny-all'
                    ) {
                        config.permissionPolicy = body.permissionPolicy
                    }
                    if (typeof body.allowAll === 'boolean') {
                        config.allowAll = body.allowAll
                    }
                    if (typeof body.isolatedWorkspaces === 'boolean') {
                        config.isolatedWorkspaces = body.isolatedWorkspaces
                    }
                    if (typeof body.autoStartDaemon === 'boolean') {
                        config.autoStartDaemon = body.autoStartDaemon
                    }
                    await saveConfig()
                    if (daemonStatus === 'stopped') {
                        buildRuntime()
                    } else if (activeRuntime) {
                        const liveWorkspaces = config.workspaces.length
                            ? config.workspaces
                            : [homedir()]
                        activeRuntime.workspace.setLinkedWorkspaces(
                            liveWorkspaces,
                        )
                        activeRuntime.deps.config.defaultWorkspaceId =
                            config.isolatedWorkspaces
                                ? undefined
                                : activeRuntime.workspace
                                      .defaultLinkedWorkspaceId
                        activeRuntime.deps.config.brandName =
                            config.brandName || 'Agent'
                    }
                    pushLog('info', '配置已保存')
                    await notifyState()
                    return json(req, { ok: true, config })
                }

                if (
                    req.method === 'POST' &&
                    url.pathname === '/api/login/qr/start'
                ) {
                    const body = (await req.json().catch(() => ({}))) as {
                        existing?: string
                    }
                    const existing =
                        typeof body?.existing === 'string' &&
                        body.existing.trim()
                            ? body.existing.trim()
                            : undefined
                    const flow = await begin(existing)
                    activeQrFlow = flow
                    const svg = await QRCode.toString(flow.url, {
                        type: 'svg',
                        errorCorrectionLevel: 'M',
                        margin: 2,
                    })
                    const qrDataUrl =
                        'data:image/svg+xml;base64,' +
                        Buffer.from(svg, 'utf8').toString('base64')
                    pushLog('info', '已生成飞书扫码授权二维码')
                    return json(req, {
                        url: flow.url,
                        svg,
                        qrDataUrl,
                        expires: flow.expires,
                        interval: flow.interval,
                    })
                }

                if (
                    req.method === 'GET' &&
                    url.pathname === '/api/login/qr/status'
                ) {
                    if (!activeQrFlow) {
                        return json(req, { status: 'idle' })
                    }
                    try {
                        const done = await poll(activeQrFlow)
                        if (done) {
                            activeQrFlow = null
                            pushLog('info', '飞书机器人扫码绑定成功')
                            await notifyState()
                            return json(req, {
                                status: 'done',
                                state: await getSnapshot(),
                            })
                        }
                        return json(req, {
                            status: 'pending',
                            interval: activeQrFlow.interval,
                        })
                    } catch (err) {
                        const msg =
                            err instanceof Error ? err.message : String(err)
                        activeQrFlow = null
                        return json(req, {
                            status: msg === 'expired' ? 'expired' : 'error',
                            error: sanitizeReplyError(msg),
                        })
                    }
                }

                if (
                    req.method === 'POST' &&
                    url.pathname === '/api/login/manual'
                ) {
                    const body = (await req.json()) as {
                        appId?: string
                        appSecret?: string
                        ownerOpenId?: string
                        region?: FeishuRegion
                    }
                    const app = String(body?.appId || '').trim()
                    const secret = String(body?.appSecret || '').trim()
                    const owner = String(body?.ownerOpenId || '').trim()
                    const region: FeishuRegion =
                        body?.region === 'lark' ? 'lark' : 'feishu'
                    if (!/^cli_[\w-]+$/.test(app)) {
                        return json(
                            req,
                            { error: 'App ID 格式不正确（应以 cli_ 开头）' },
                            400,
                        )
                    }
                    if (!secret) {
                        return json(req, { error: '请填写 App Secret' }, 400)
                    }
                    if (!openId.test(owner)) {
                        return json(
                            req,
                            {
                                error: 'Owner open_id 格式不正确（应以 ou_ 开头）',
                            },
                            400,
                        )
                    }
                    const account: Account = {
                        app,
                        secret,
                        owner,
                        lark: region === 'lark',
                        region,
                        authMode: 'manual',
                        binding:
                            Date.now().toString(36) +
                            Math.random().toString(36).slice(2),
                    }
                    await provider(account).self()
                    await saveAccount(account)
                    pushLog('info', `已手动绑定飞书应用 ${app} (${region})`)
                    await notifyState()
                    return json(req, { ok: true, state: await getSnapshot() })
                }

                if (
                    req.method === 'POST' &&
                    url.pathname === '/api/dsh-plugin/install'
                ) {
                    const status = await installDshDesktopPlugin()
                    pushLog(
                        'info',
                        `已安装 DeepSeek Harness 桌面实时同步插件 v${status.latestVersion}（重启 DeepSeek Harness 生效）`,
                    )
                    await notifyState()
                    return json(req, {
                        ok: true,
                        dshDesktopPlugin: status,
                        state: await getSnapshot(),
                    })
                }

                if (req.method === 'POST' && url.pathname === '/api/logout') {
                    await stopDaemon()
                    const account = await getAccount()
                    if (account) {
                        await unbind(account)
                        pushLog('info', `已解绑飞书应用 ${account.app}`)
                    }
                    await notifyState()
                    return json(req, { ok: true })
                }

                if (req.method === 'GET' && url.pathname === '/api/directory') {
                    const account = await getAccount()
                    if (!account) {
                        return json(req, { error: '尚未绑定飞书账号' }, 400)
                    }
                    const policy = await loadAccessPolicy(account)
                    const discovered = await load<DiscoveredGroup[]>(
                        key(account, 'discoveredGroups'),
                        [],
                    )
                    const feishuApi = provider(account)
                    const groupRes = await loadDirectoryGroups(
                        discovered,
                        policy.groups || [],
                        feishuApi,
                    )
                    const memberRes = await loadDirectoryMembers(
                        account,
                        groupRes.groups,
                        'all',
                        feishuApi,
                    )
                    return json(req, {
                        groups: groupRes.groups,
                        members: memberRes.members,
                        partialError:
                            groupRes.partialError || memberRes.partialError,
                        permissionError:
                            groupRes.permissionError ||
                            memberRes.permissionError,
                    })
                }

                if (req.method === 'POST' && url.pathname === '/api/policy') {
                    const account = await getAccount()
                    if (!account) {
                        return json(req, { error: '尚未绑定飞书账号' }, 400)
                    }
                    const body = (await req.json()) as {
                        groupId?: string
                        groupEnabled?: boolean
                        whitelistEnabled?: boolean
                        whitelistEntries?: WhitelistEntry[]
                        bots?: boolean
                        allowBotMentions?: boolean
                    }
                    await changeAccess(account, (p) => {
                        let next = { ...p }
                        if (
                            typeof body.groupId === 'string' &&
                            typeof body.groupEnabled === 'boolean'
                        ) {
                            next = groupAccess(
                                next,
                                body.groupId,
                                body.groupEnabled,
                            )
                        }
                        if (typeof body.whitelistEnabled === 'boolean') {
                            next.whitelistEnabled = body.whitelistEnabled
                        }
                        if (Array.isArray(body.whitelistEntries)) {
                            next = setWhitelistEntries(
                                next,
                                body.whitelistEntries,
                            )
                        }
                        if (typeof body.bots === 'boolean') {
                            next.bots = body.bots
                        }
                        if (typeof body.allowBotMentions === 'boolean') {
                            next.allowBotMentions = body.allowBotMentions
                        }
                        return next
                    })
                    pushLog('info', '权限策略已更新')
                    await notifyState()
                    return json(req, { ok: true, state: await getSnapshot() })
                }

                if (
                    req.method === 'POST' &&
                    url.pathname === '/api/daemon/start'
                ) {
                    await startDaemon()
                    return json(req, { ok: true, state: await getSnapshot() })
                }

                if (
                    req.method === 'POST' &&
                    url.pathname === '/api/daemon/stop'
                ) {
                    await stopDaemon()
                    return json(req, { ok: true, state: await getSnapshot() })
                }

                if (
                    req.method === 'POST' &&
                    url.pathname === '/api/logs/clear'
                ) {
                    logs.length = 0
                    await notifyState()
                    return json(req, { ok: true })
                }

                if (
                    req.method === 'GET' &&
                    url.pathname === '/api/mcp-config'
                ) {
                    const ws = config.workspaces[0] || homedir()
                    const isCompiledSidecar =
                        import.meta.dir.startsWith('/$bunfs') ||
                        import.meta.dir.includes('\\$bunfs') ||
                        basename(process.execPath)
                            .toLowerCase()
                            .startsWith('feishu-bridge-sidecar')
                    const snippet = isCompiledSidecar
                        ? {
                              mcpServers: {
                                  feishu: {
                                      command: process.execPath,
                                      args: ['mcp', '--workspace', ws],
                                  },
                              },
                          }
                        : {
                              mcpServers: {
                                  feishu: {
                                      command: 'bun',
                                      args: [
                                          'run',
                                          resolve(
                                              import.meta.dir,
                                              '../../mcp-server/src/cli.ts',
                                          ),
                                          '--workspace',
                                          ws,
                                      ],
                                  },
                              },
                          }
                    return json(req, {
                        snippet,
                        text: JSON.stringify(snippet, null, 2),
                    })
                }

                return json(req, { error: 'Not found' }, 404)
            } catch (err) {
                const msg =
                    sanitizeReplyError(
                        err instanceof Error ? err.message : String(err),
                    ) || 'Internal error'
                return json(req, { error: msg }, 500)
            }
        },
    })

    const port = server.port ?? 0
    if (config.autoStartDaemon) {
        const account = await getAccount()
        if (account && config.workspaces.length) {
            void startDaemon().catch(() => {})
        }
    }

    return {
        port,
        token,
        baseUrl: `http://127.0.0.1:${port}`,
        startDaemon,
        stopDaemon,
        async close() {
            await stopDaemon()
            server.stop(true)
        },
    }
}

async function runEmbeddedMcpStdio(argv: string[]): Promise<void> {
    let dataDir = defaultDataDir()
    const workspaces: string[] = []
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        if (arg === '--data-dir' && argv[i + 1]) dataDir = resolve(argv[++i])
        else if ((arg === '--workspace' || arg === '-w') && argv[i + 1]) {
            workspaces.push(resolve(argv[++i]))
        }
    }
    const { deps } = createNodeRuntime({
        dataDir,
        workspaces: workspaces.length ? workspaces : [process.cwd()],
        config: {
            brandName: 'Agent',
            hostName: 'Feishu Agent MCP',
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

    const handleMessage = createMcpHandler()
    const rl = readline.createInterface({
        input: process.stdin,
        crlfDelay: Infinity,
    })
    let chain = Promise.resolve()
    const writeResponse = (res: McpJsonRpcResponse) => {
        process.stdout.write(JSON.stringify(res) + '\n')
    }
    rl.on('line', (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        let parsed: McpJsonRpcRequest
        try {
            parsed = JSON.parse(trimmed)
        } catch {
            writeResponse({
                jsonrpc: '2.0',
                id: null,
                error: { code: -32700, message: 'Parse error' },
            })
            return
        }
        chain = chain
            .then(() => handleMessage(parsed))
            .then((response) => {
                if (response) writeResponse(response)
            })
            .catch((err) => {
                if (parsed.id !== undefined) {
                    writeResponse({
                        jsonrpc: '2.0',
                        id: parsed.id ?? null,
                        error: {
                            code: -32603,
                            message:
                                err instanceof Error
                                    ? err.message
                                    : 'Internal error',
                        },
                    })
                }
            })
    })
    await new Promise<void>((resolveDone) => {
        rl.once('close', () => {
            void chain.finally(() => resolveDone())
        })
        process.once('SIGINT', () => rl.close())
        process.once('SIGTERM', () => rl.close())
    })
}

if (import.meta.main) {
    const argv = process.argv.slice(2)
    if (argv[0] === 'mcp') {
        runEmbeddedMcpStdio(argv.slice(1)).then(
            () => process.exit(0),
            (err) => {
                process.stderr.write(
                    (err instanceof Error ? err.message : String(err)) + '\n',
                )
                process.exit(1)
            },
        )
    } else {
        let dataDir: string | undefined
        let port: number | undefined
        for (let i = 0; i < argv.length; i++) {
            if (argv[i] === '--data-dir' && argv[i + 1]) dataDir = argv[++i]
            else if (argv[i] === '--port' && argv[i + 1])
                port = Number(argv[++i]) || 0
        }
        startControlServer({ dataDir, port }).then(
            (handle) => {
                // Single-line JSON handshake read by Tauri shell on startup
                process.stdout.write(
                    JSON.stringify({
                        ready: true,
                        port: handle.port,
                        token: handle.token,
                        baseUrl: handle.baseUrl,
                    }) + '\n',
                )
                const shutdown = () => {
                    void handle.close().finally(() => process.exit(0))
                }
                process.once('SIGINT', shutdown)
                process.once('SIGTERM', shutdown)
            },
            (err) => {
                process.stderr.write(
                    (err instanceof Error ? err.message : String(err)) + '\n',
                )
                process.exit(1)
            },
        )
    }
}
