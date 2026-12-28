import {
    execFile,
    spawn,
    type ChildProcessWithoutNullStreams,
} from 'node:child_process'
import { appendFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import {
    type AgentBackend,
    type AgentModelCatalog,
    type AgentModelInfo,
    type AgentReply,
    type AgentSession,
    type AgentSessionStatus,
    type ChatImage,
    type Logger,
    type SessionAccess,
} from '@feishu-agent-bridge/core'
import {
    buildChildEnvWithBinaryDir,
    findDeepSeekHarnessCliCandidates,
    findExecutable,
    findLatestOpenCodeAppCli,
} from './agent-discovery'
import { readLiveDshDesktopDiscovery } from './dsh-plugin-installer'

export { findDeepSeekHarnessCliCandidates, findLatestOpenCodeAppCli }

export type AcpPermissionPolicy = 'by-access' | 'auto-allow' | 'deny-all'

export interface AcpBackendOptions {
    /** Command and arguments to launch an ACP-compatible agent over stdio. */
    command: string[]
    /** Extra environment variables merged into the agent subprocess. */
    env?: Record<string, string>
    /** Resolves a feishu-core workspaceId to an absolute working directory path. */
    resolveWorkspacePath: (workspaceId: string) => string | undefined
    /** Fallback cwd when workspaceId cannot be resolved. */
    defaultCwd: string
    /** Optional MCP server descriptors passed in ACP session/new. */
    mcpServers?: unknown[]
    /** Policy for responding to ACP session/request_permission calls (default: 'by-access'). */
    permissionPolicy?: AcpPermissionPolicy
    /** RPC timeout in ms for initialize / session/new / set_model (default: 30000). */
    handshakeTimeoutMs?: number
    /** Optional override for DeepSeek Harness home directory (defaults to $DSH_HOME or ~/.dsh). */
    dshHome?: string
    /** Optional override for Codex home directory (defaults to $CODEX_HOME or ~/.codex). */
    codexHome?: string
    /** Optional logger. */
    logger?: Logger
}

interface PendingRpc {
    resolve: (value: any) => void
    reject: (err: Error) => void
    timer?: ReturnType<typeof setTimeout>
}

interface TurnState {
    turn: number
    state: 'pending' | 'done' | 'failed'
    chunks: string[]
    error?: string
    cancelled?: boolean
    runChild?: ChildProcessWithoutNullStreams
}

interface TrackedSession extends AgentSession {
    cwd: string
    onOpenCodeService?: boolean
    detached?: boolean
    activeTurn?: TurnState
    turns: Map<number, TurnState>
    nextTurn: number
}

interface ParsedConfigOptions {
    modelConfigId: string
    thinkingConfigId: string
    modeConfigId: string
    models: AgentModelInfo[]
    defaultModel: string
    thinkingLevels: string[]
    defaultThinking: string
}

interface RpcErrorWithData extends Error {
    code?: number
    data?: any
}

function makeRpcError(err: any): RpcErrorWithData {
    const msg =
        typeof err?.message === 'string' ? err.message : JSON.stringify(err)
    const e: RpcErrorWithData = Error(msg)
    if (typeof err?.code === 'number') e.code = err.code
    if (err?.data !== undefined) e.data = err.data
    return e
}

const CODEX_METADATA_WARNING_RE =
    /Model metadata for `[^`]+` not found\. Defaulting to fallback metadata; this can degrade performance and cause issues\.\s*/g

const MUTATING_TOOL_KINDS = new Set([
    'edit',
    'delete',
    'move',
    'execute',
    'write',
    'other',
])

async function resolveAcpBinary(bin: string): Promise<string> {
    if (bin.includes('/') || bin.includes('\\')) return bin
    const extraCandidates =
        bin === 'opencode'
            ? await findLatestOpenCodeAppCli()
            : bin === 'dsh'
              ? await findDeepSeekHarnessCliCandidates()
              : []
    const found = await findExecutable(bin, extraCandidates)
    return found || bin
}

function extractTextFromContent(content: any): string {
    if (!content) return ''
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
        return content.map(extractTextFromContent).join('')
    }
    if (typeof content === 'object') {
        if (typeof content.text === 'string') return content.text
        if (content.content) return extractTextFromContent(content.content)
    }
    return ''
}

function flattenSelectOptions(
    rawOptions: unknown[],
): { item: any; groupName?: string }[] {
    const out: { item: any; groupName?: string }[] = []
    for (const entry of rawOptions) {
        if (!entry || typeof entry !== 'object') continue
        const rec = entry as Record<string, unknown>
        if (Array.isArray(rec.options)) {
            const groupName = String(rec.name || rec.group || '').trim()
            for (const child of rec.options) {
                if (child && typeof child === 'object') {
                    out.push({
                        item: child,
                        ...(groupName ? { groupName } : {}),
                    })
                }
            }
            continue
        }
        out.push({ item: rec })
    }
    return out
}

export function parseConfigOptions(payload: any): ParsedConfigOptions {
    let modelConfigId = ''
    let thinkingConfigId = ''
    let modeConfigId = ''
    let models: AgentModelInfo[] = []
    let defaultModel = ''
    let thinkingLevels: string[] = []
    let defaultThinking = ''

    const configOptions = Array.isArray(payload?.configOptions)
        ? payload.configOptions
        : []
    for (const opt of configOptions) {
        if (!opt || typeof opt !== 'object') continue
        const id = String(opt.id || '').trim()
        const category = String(opt.category || '')
            .trim()
            .toLowerCase()
        const options = Array.isArray(opt.options)
            ? flattenSelectOptions(opt.options)
            : []
        const currentVal = String(opt.currentValue || '').trim()

        if (category === 'model' || id === 'model') {
            modelConfigId = id || 'model'
            if (currentVal) defaultModel = currentVal
            for (const { item, groupName } of options) {
                const ref = String(item?.value || item?.id || '').trim()
                if (!ref) continue
                const name = String(item?.name || item?.label || ref).trim()
                const provider =
                    String(item?.provider || groupName || '').trim() ||
                    undefined
                models.push({
                    ref,
                    id: ref,
                    name,
                    label: name,
                    ...(provider ? { provider } : {}),
                })
            }
        } else if (
            category === 'thought_level' ||
            category === 'thinking' ||
            id === 'effort' ||
            id === 'thinking' ||
            id === 'reasoning_effort'
        ) {
            thinkingConfigId = id
            if (currentVal && currentVal !== 'default') {
                defaultThinking = currentVal.toLowerCase()
            }
            for (const { item } of options) {
                const val = String(item?.value || '')
                    .trim()
                    .toLowerCase()
                if (val && val !== 'default') thinkingLevels.push(val)
            }
        } else if (category === 'mode' || id === 'mode') {
            modeConfigId = id
        }
    }

    // Legacy ACP models shape fallback
    if (!models.length) {
        const rawList =
            payload?.models?.availableModels ||
            payload?.availableModels ||
            payload?.models ||
            []
        if (Array.isArray(rawList)) {
            for (const item of rawList) {
                if (!item) continue
                if (typeof item === 'string') {
                    models.push({ ref: item, name: item, label: item })
                    continue
                }
                const ref = String(
                    item.modelId || item.id || item.ref || '',
                ).trim()
                if (!ref) continue
                const name = String(item.name || item.label || ref).trim()
                models.push({
                    ref,
                    id: ref,
                    name,
                    label: name,
                    provider: item.provider ? String(item.provider) : undefined,
                })
            }
        }
        if (!defaultModel) {
            defaultModel = String(
                payload?.models?.currentModelId ||
                    payload?.currentModelId ||
                    models[0]?.ref ||
                    '',
            ).trim()
        }
    }

    if (thinkingLevels.length) {
        models = models.map((m) => ({
            ...m,
            thinkingLevels,
            ...(defaultThinking ? { defaultThinking } : {}),
        }))
    }

    return {
        modelConfigId,
        thinkingConfigId,
        modeConfigId,
        models,
        defaultModel,
        thinkingLevels,
        defaultThinking,
    }
}

export class AcpBackend implements AgentBackend {
    private child: ChildProcessWithoutNullStreams | null = null
    private socket: Socket | null = null
    private initPromise: Promise<void> | null = null
    private nextRpcId = 1
    private readonly pending = new Map<number, PendingRpc>()
    private readonly sessions = new Map<string, TrackedSession>()
    private stdoutBuffer = ''
    private stderrTail: string[] = []
    private closed = false
    private supportsImages = false
    private supportsLoadSession = false
    private supportsResumeSession = false
    private supportsCloseSession = false
    private supportsSetTitle = true
    private resolvedBin = ''
    private agentName = ''
    private advertisedModels: AgentModelInfo[] = []
    private defaultModelRef = ''
    private advertisedThinkingLevels: string[] = []
    private defaultThinkingLevel = ''
    private modelConfigId = ''
    private thinkingConfigId = ''
    private modeConfigId = ''

    readonly models: AgentModelCatalog

    constructor(private readonly options: AcpBackendOptions) {
        if (!options.command.length || !options.command[0]) {
            throw Error('AcpBackend requires a non-empty command array.')
        }
        this.models = {
            list: async () => [...this.advertisedModels],
            getDefault: async () => this.defaultModelRef,
            getThinkingLevels: async () => [...this.advertisedThinkingLevels],
            getDefaultThinking: async () => this.defaultThinkingLevel,
        }
    }

    get setThinking():
        | ((sessionId: string, level: string) => Promise<void>)
        | undefined {
        if (!this.thinkingConfigId) return undefined
        return async (sessionId: string, level: string) => {
            await this.ensureConnected()
            let session = this.sessions.get(sessionId)
            if (!session || session.detached) {
                session =
                    (await this.loadPersistedSession(sessionId)) || undefined
            }
            if (!session) {
                throw Error(`E_NOT_FOUND: unknown ACP session ${sessionId}`)
            }
            await this.rpcRequest(
                'session/set_config_option',
                {
                    sessionId,
                    configId: this.thinkingConfigId,
                    value: level,
                },
                this.options.handshakeTimeoutMs ?? 15000,
            )
            session.thinking = level
            session.updatedAt = Date.now()
        }
    }

    get sendImages():
        | ((
              sessionId: string,
              prompt: string,
              images: ChatImage[],
          ) => Promise<number>)
        | undefined {
        if (!this.supportsImages) return undefined
        return (sessionId, prompt, images) =>
            this.submitPrompt(sessionId, prompt, images)
    }

    private isTransportAlive(): boolean {
        if (this.socket && !this.socket.destroyed && this.socket.writable) {
            return true
        }
        return Boolean(
            this.child && !this.child.killed && this.child.exitCode === null,
        )
    }

    private isDshCommand(): boolean {
        return /^dsh(?:\.(?:cmd|exe|bat))?$/i.test(
            basename(this.options.command[0] || ''),
        )
    }

    private isCodexAgent(): boolean {
        if (this.agentName.toLowerCase().includes('codex')) return true
        return this.options.command.some((tok) => /codex/i.test(tok))
    }

    private resolveCodexHome(): string {
        return (
            this.options.codexHome?.trim() ||
            this.options.env?.CODEX_HOME?.trim() ||
            process.env.CODEX_HOME?.trim() ||
            join(homedir(), '.codex')
        )
    }

    private async retireIdleChildPreservingSessions(): Promise<void> {
        const child = this.child
        if (!child || this.hasActiveTurn()) return
        this.child = null
        this.initPromise = null
        for (const sess of this.sessions.values()) {
            sess.detached = true
        }
        if (!child.killed && child.exitCode === null) {
            try {
                child.stdin.end()
            } catch {}
            try {
                child.kill('SIGTERM')
            } catch {}
            await new Promise<void>((resolveExit) => {
                const timer = setTimeout(() => {
                    try {
                        child.kill('SIGKILL')
                    } catch {}
                    resolveExit()
                }, 1000)
                child.once('exit', () => {
                    clearTimeout(timer)
                    resolveExit()
                })
            })
        }
    }

    private async syncCodexLocalTitle(
        sessionId: string,
        title: string,
    ): Promise<void> {
        const codexHome = this.resolveCodexHome()
        try {
            const info = await stat(codexHome)
            if (!info.isDirectory()) return
        } catch {
            return
        }

        // 1. Append to ~/.codex/session_index.jsonl
        try {
            const indexLine =
                JSON.stringify({
                    id: sessionId,
                    thread_name: title,
                    updated_at: new Date().toISOString(),
                }) + '\n'
            await appendFile(
                join(codexHome, 'session_index.jsonl'),
                indexLine,
                {
                    encoding: 'utf8',
                },
            )
        } catch {}

        // 2. Update threads.title in ~/.codex/state_*.sqlite (used by Codex Desktop sidebar)
        try {
            const entries = await readdir(codexHome)
            const sqliteFiles = entries
                .filter((f) => /^state(?:_\d+)?\.sqlite$/i.test(f))
                .sort()
                .reverse()
            if (!sqliteFiles.length) return
            const sqliteMod = (await import('bun:sqlite').catch(
                () => null,
            )) as { Database?: any } | null
            if (!sqliteMod?.Database) return
            for (const file of sqliteFiles) {
                let db: any = null
                try {
                    db = new sqliteMod.Database(join(codexHome, file))
                    db.exec('PRAGMA busy_timeout = 2000;')
                    const cols = db
                        .query('PRAGMA table_info(threads);')
                        .all() as Array<{ name?: string }>
                    if (cols.some((c) => c?.name === 'title')) {
                        db.query(
                            'UPDATE threads SET title = ? WHERE id = ?;',
                        ).run(title, sessionId)
                    }
                } catch {
                    /* ignore locked or incompatible sqlite files */
                } finally {
                    try {
                        db?.close?.()
                    } catch {}
                }
            }
        } catch {}
    }

    private async releaseCodexSessionLock(
        session: TrackedSession,
    ): Promise<void> {
        if (!this.isCodexAgent()) return
        if (!this.supportsLoadSession && !this.supportsResumeSession) return
        if (session.activeTurn && session.activeTurn.state === 'pending') return

        if (this.supportsCloseSession && this.isTransportAlive()) {
            try {
                await this.rpcRequest(
                    'session/close',
                    { sessionId: session.id },
                    5000,
                )
                session.detached = true
                return
            } catch (err) {
                if ((err as RpcErrorWithData)?.code === -32601) {
                    this.supportsCloseSession = false
                }
            }
        }

        // Fallback when adapter does not expose session/close: retire the idle
        // subprocess once all turns settle so Codex Desktop immediately unlocks
        // the thread (no more "已在另一个应用中打开").
        if (!session.detached && !this.hasActiveTurn()) {
            await this.retireIdleChildPreservingSessions()
        }
    }

    private hasActiveTurn(): boolean {
        for (const sess of this.sessions.values()) {
            if (sess.activeTurn && sess.activeTurn.state === 'pending') {
                return true
            }
        }
        return false
    }

    private async retireFallbackChild(): Promise<void> {
        const child = this.child
        if (!child) return
        this.child = null
        this.initPromise = null
        this.sessions.clear()
        this.agentName = ''
        if (!child.killed && child.exitCode === null) {
            try {
                child.stdin.end()
            } catch {}
            try {
                child.kill('SIGTERM')
            } catch {}
            await new Promise<void>((resolveExit) => {
                const timer = setTimeout(() => {
                    try {
                        child.kill('SIGKILL')
                    } catch {}
                    resolveExit()
                }, 1000)
                child.once('exit', () => {
                    clearTimeout(timer)
                    resolveExit()
                })
            })
        }
    }

    async ensureConnected(): Promise<void> {
        if (this.closed) {
            throw Error('AcpBackend has been closed.')
        }
        // If currently running fallback `dsh --profile acp` subprocess while idle,
        // automatically upgrade to DeepSeek Harness Desktop live plugin as soon as it appears.
        if (
            !this.socket &&
            this.child &&
            !this.child.killed &&
            this.child.exitCode === null &&
            this.isDshCommand() &&
            !this.hasActiveTurn()
        ) {
            const discovery = await readLiveDshDesktopDiscovery(
                this.options.dshHome,
            )
            if (discovery) {
                this.options.logger?.info?.(
                    '[acp] DeepSeek Harness Desktop plugin detected; upgrading from fallback CLI to live Desktop sync',
                    { port: discovery.port },
                )
                await this.retireFallbackChild()
            }
        }
        if (this.isTransportAlive()) {
            if (this.initPromise) return this.initPromise
        }
        this.initPromise = this.spawnAndInitialize()
        try {
            await this.initPromise
        } catch (err) {
            this.initPromise = null
            throw err
        }
    }

    private handleTransportDrop(reason: string): void {
        const detail = this.stderrTail.slice(-3).join(' | ')
        const err = Error(detail ? `${reason}: ${detail}` : reason)
        for (const [id, rpc] of this.pending) {
            this.pending.delete(id)
            if (rpc.timer) clearTimeout(rpc.timer)
            rpc.reject(err)
        }
        for (const sess of this.sessions.values()) {
            sess.detached = true
            if (sess.activeTurn && sess.activeTurn.state === 'pending') {
                sess.activeTurn.state = 'failed'
                sess.activeTurn.error = err.message
                sess.status = 'error'
            }
        }
        this.agentName = ''
    }

    private async tryConnectDshDesktopBridge(rawBin: string): Promise<boolean> {
        const base = basename(rawBin)
        if (!/^dsh(?:\.(?:cmd|exe|bat))?$/i.test(base)) return false
        const discovery = await readLiveDshDesktopDiscovery(
            this.options.dshHome,
        )
        if (!discovery) return false

        const sock = createConnection({
            host: discovery.host,
            port: discovery.port,
        })
        const connected = await new Promise<boolean>((resolveConn) => {
            let settled = false
            const done = (ok: boolean) => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                sock.off('connect', onConnect)
                sock.off('error', onError)
                resolveConn(ok)
            }
            const timer = setTimeout(() => done(false), 3000)
            const onConnect = () => done(true)
            const onError = () => done(false)
            sock.once('connect', onConnect)
            sock.once('error', onError)
        })
        if (!connected) {
            try {
                sock.destroy()
            } catch {}
            return false
        }

        this.socket = sock
        this.stdoutBuffer = ''
        this.stderrTail = []
        sock.setEncoding('utf8')
        sock.on('data', (chunk: string) => {
            this.stdoutBuffer += chunk
            let idx = this.stdoutBuffer.indexOf('\n')
            while (idx !== -1) {
                const line = this.stdoutBuffer.slice(0, idx).trim()
                this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1)
                if (line) this.handleInboundLine(line)
                idx = this.stdoutBuffer.indexOf('\n')
            }
        })
        const onSocketDrop = (reason: string) => {
            if (this.socket === sock) {
                this.socket = null
                this.initPromise = null
            }
            this.handleTransportDrop(reason)
        }
        sock.once('error', (err) => {
            onSocketDrop(
                `DeepSeek Harness Desktop bridge error: ${err.message}`,
            )
        })
        sock.once('close', () => {
            onSocketDrop('DeepSeek Harness Desktop bridge disconnected')
        })

        try {
            await this.rpcRequest(
                'bridge/auth',
                { token: discovery.token },
                5000,
            )
            this.options.logger?.info?.(
                '[acp] connected to DeepSeek Harness Desktop live plugin',
                { port: discovery.port },
            )
            return true
        } catch {
            if (this.socket === sock) {
                this.socket = null
            }
            try {
                sock.destroy()
            } catch {}
            return false
        }
    }

    private async spawnAndInitialize(): Promise<void> {
        const [rawBin, ...args] = this.options.command
        try {
            const info = await stat(this.options.defaultCwd)
            if (!info.isDirectory()) {
                throw Error(
                    `ACP working directory is not a directory: ${this.options.defaultCwd}`,
                )
            }
        } catch (err) {
            if (
                err instanceof Error &&
                err.message.startsWith('ACP working directory')
            ) {
                throw err
            }
            throw Error(
                `ACP working directory does not exist: ${this.options.defaultCwd}`,
            )
        }

        const connectedDesktop = await this.tryConnectDshDesktopBridge(rawBin)
        if (!connectedDesktop) {
            const bin = await resolveAcpBinary(rawBin)
            this.resolvedBin = bin

            const childEnv = buildChildEnvWithBinaryDir(
                bin,
                process.env,
                this.options.env || {},
            )
            const isWinCmd =
                process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)
            const isWinPs1 = process.platform === 'win32' && /\.ps1$/i.test(bin)
            const child = isWinCmd
                ? spawn(
                      process.env.ComSpec || 'cmd.exe',
                      ['/d', '/c', bin, ...args],
                      {
                          cwd: this.options.defaultCwd,
                          env: childEnv,
                          stdio: ['pipe', 'pipe', 'pipe'],
                      },
                  )
                : isWinPs1
                  ? spawn(
                        'powershell.exe',
                        [
                            '-NoProfile',
                            '-ExecutionPolicy',
                            'Bypass',
                            '-File',
                            bin,
                            ...args,
                        ],
                        {
                            cwd: this.options.defaultCwd,
                            env: childEnv,
                            stdio: ['pipe', 'pipe', 'pipe'],
                        },
                    )
                  : spawn(bin, args, {
                        cwd: this.options.defaultCwd,
                        env: childEnv,
                        stdio: ['pipe', 'pipe', 'pipe'],
                    })
            this.child = child
            this.stdoutBuffer = ''
            this.stderrTail = []

            // Wait until the OS actually spawns the process (or reports ENOENT/EACCES)
            // before attempting to write JSON-RPC frames to stdin.
            await new Promise<void>((resolveSpawn, rejectSpawn) => {
                let settled = false
                const onSpawn = () => {
                    if (settled) return
                    settled = true
                    child.off('error', onError)
                    resolveSpawn()
                }
                const onError = (err: NodeJS.ErrnoException) => {
                    if (settled) return
                    settled = true
                    child.off('spawn', onSpawn)
                    if (this.child === child) {
                        this.child = null
                        this.initPromise = null
                    }
                    if (err.code === 'ENOENT') {
                        rejectSpawn(
                            Error(
                                `ACP command not found: "${bin}". Ensure "${bin}" is installed and on PATH.`,
                            ),
                        )
                        return
                    }
                    rejectSpawn(
                        Error(
                            `Failed to spawn ACP command "${bin}": ${err.message}`,
                        ),
                    )
                }
                child.once('spawn', onSpawn)
                child.once('error', onError)
            })

            child.stdin.on('error', (err) => {
                this.options.logger?.debug?.('[acp stdin error]', {
                    message: err.message,
                })
            })

            child.stdout.setEncoding('utf8')
            child.stdout.on('data', (chunk: string) => {
                this.stdoutBuffer += chunk
                let idx = this.stdoutBuffer.indexOf('\n')
                while (idx !== -1) {
                    const line = this.stdoutBuffer.slice(0, idx).trim()
                    this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1)
                    if (line) this.handleInboundLine(line)
                    idx = this.stdoutBuffer.indexOf('\n')
                }
            })

            child.stderr.setEncoding('utf8')
            child.stderr.on('data', (chunk: string) => {
                for (const line of chunk.split(/\r?\n/)) {
                    const trimmed = line.trim()
                    if (!trimmed) continue
                    this.stderrTail.push(trimmed)
                    if (this.stderrTail.length > 20) this.stderrTail.shift()
                    this.options.logger?.debug?.('[acp stderr]', {
                        line: trimmed,
                    })
                }
            })

            const onExit = (reason: string) => {
                if (this.child === child) {
                    this.child = null
                    this.initPromise = null
                }
                this.handleTransportDrop(reason)
            }

            child.once('error', (err) => {
                onExit(`ACP process error: ${err.message}`)
            })
            child.once('exit', (code, signal) => {
                onExit(
                    `ACP process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
                )
            })
        }

        const initRes = await this.rpcRequest(
            'initialize',
            {
                protocolVersion: 1,
                clientInfo: {
                    name: 'feishu-agent-bridge',
                    version: '0.1.0',
                },
                clientCapabilities: {
                    fs: {
                        readTextFile: false,
                        writeTextFile: false,
                    },
                    terminal: false,
                },
            },
            this.options.handshakeTimeoutMs ?? 30000,
        )

        this.supportsImages = Boolean(
            initRes?.agentCapabilities?.promptCapabilities?.image,
        )
        this.supportsLoadSession = Boolean(
            initRes?.agentCapabilities?.loadSession,
        )
        this.supportsResumeSession = Boolean(
            initRes?.agentCapabilities?.sessionCapabilities?.resume,
        )
        this.supportsCloseSession = Boolean(
            initRes?.agentCapabilities?.sessionCapabilities?.close,
        )
        this.supportsSetTitle = true
        this.agentName = String(initRes?.agentInfo?.name || '').trim()
        this.applyParsedConfig(parseConfigOptions(initRes))
    }

    private applyParsedConfig(parsed: ParsedConfigOptions): void {
        if (parsed.modelConfigId) this.modelConfigId = parsed.modelConfigId
        if (parsed.thinkingConfigId)
            this.thinkingConfigId = parsed.thinkingConfigId
        if (parsed.modeConfigId) this.modeConfigId = parsed.modeConfigId
        if (parsed.models.length) this.advertisedModels = parsed.models
        if (parsed.defaultModel && !this.defaultModelRef) {
            this.defaultModelRef = parsed.defaultModel
        }
        if (parsed.thinkingLevels.length) {
            this.advertisedThinkingLevels = parsed.thinkingLevels
        }
        if (parsed.defaultThinking && !this.defaultThinkingLevel) {
            this.defaultThinkingLevel = parsed.defaultThinking
        }
    }

    private writeJson(payload: object): void {
        if (this.socket && !this.socket.destroyed && this.socket.writable) {
            this.socket.write(JSON.stringify(payload) + '\n')
            return
        }
        if (!this.child || this.child.killed || !this.child.stdin.writable) {
            throw Error('ACP subprocess stdin is not writable')
        }
        this.child.stdin.write(JSON.stringify(payload) + '\n')
    }

    private rpcRequest(
        method: string,
        params: object,
        timeoutMs?: number,
    ): Promise<any> {
        const id = this.nextRpcId++
        return new Promise((resolve, reject) => {
            const entry: PendingRpc = { resolve, reject }
            if (timeoutMs && timeoutMs > 0) {
                entry.timer = setTimeout(() => {
                    this.pending.delete(id)
                    reject(
                        Error(
                            `ACP RPC "${method}" timed out after ${timeoutMs}ms`,
                        ),
                    )
                }, timeoutMs)
            }
            this.pending.set(id, entry)
            try {
                this.writeJson({
                    jsonrpc: '2.0',
                    id,
                    method,
                    params,
                })
            } catch (err) {
                this.pending.delete(id)
                if (entry.timer) clearTimeout(entry.timer)
                reject(err instanceof Error ? err : Error(String(err)))
            }
        })
    }

    private rpcNotify(method: string, params: object): void {
        this.writeJson({
            jsonrpc: '2.0',
            method,
            params,
        })
    }

    private handleInboundLine(line: string): void {
        let msg: any
        try {
            msg = JSON.parse(line)
        } catch {
            this.options.logger?.debug?.('[acp non-json stdout]', { line })
            return
        }

        // JSON-RPC Response to our request
        if (
            msg &&
            typeof msg.id === 'number' &&
            msg.method === undefined &&
            this.pending.has(msg.id)
        ) {
            const rpc = this.pending.get(msg.id)!
            this.pending.delete(msg.id)
            if (rpc.timer) clearTimeout(rpc.timer)
            if (msg.error) {
                rpc.reject(makeRpcError(msg.error))
            } else {
                rpc.resolve(msg.result)
            }
            return
        }

        // JSON-RPC Request from Agent -> Client (e.g. session/request_permission)
        if (msg && msg.id !== undefined && typeof msg.method === 'string') {
            this.handleAgentRequest(msg.id, msg.method, msg.params)
            return
        }

        // JSON-RPC Notification from Agent -> Client (e.g. session/update)
        if (msg && typeof msg.method === 'string') {
            this.handleAgentNotification(msg.method, msg.params)
        }
    }

    private handleAgentRequest(
        id: number | string,
        method: string,
        params: any,
    ): void {
        if (method === 'session/request_permission') {
            const sessionId = String(params?.sessionId || '')
            const session = this.sessions.get(sessionId)
            const policy = this.options.permissionPolicy ?? 'by-access'
            const toolKind = String(
                params?.toolCall?.kind || 'other',
            ).toLowerCase()
            const options: { optionId: string; kind?: string }[] =
                Array.isArray(params?.options) ? params.options : []

            let shouldAllow = false
            if (policy === 'auto-allow') {
                shouldAllow = true
            } else if (policy === 'deny-all') {
                shouldAllow = false
            } else {
                const access: SessionAccess = session?.access || 'build'
                shouldAllow =
                    access === 'build' || !MUTATING_TOOL_KINDS.has(toolKind)
            }

            const chosen = shouldAllow
                ? options.find((o) => o.kind === 'allow_once') ||
                  options.find((o) => o.kind === 'allow_always') ||
                  options.find((o) => String(o.kind || '').startsWith('allow'))
                : options.find((o) => o.kind === 'reject_once') ||
                  options.find((o) => o.kind === 'reject_always') ||
                  options.find((o) => String(o.kind || '').startsWith('reject'))

            const outcome = chosen?.optionId
                ? { outcome: 'selected', optionId: chosen.optionId }
                : { outcome: 'cancelled' }

            try {
                this.writeJson({
                    jsonrpc: '2.0',
                    id,
                    result: { outcome },
                })
            } catch {}
            return
        }

        // Unsupported client method requested by agent
        try {
            this.writeJson({
                jsonrpc: '2.0',
                id,
                error: {
                    code: -32601,
                    message: `Unsupported client method: ${method}`,
                },
            })
        } catch {}
    }

    private handleAgentNotification(method: string, params: any): void {
        if (method !== 'session/update') return
        const sessionId = String(params?.sessionId || '')
        const session = this.sessions.get(sessionId)
        if (!session) return
        const update = params?.update
        if (!update || typeof update !== 'object') return

        const kind = String(update.sessionUpdate || update.type || '')
        if (
            kind === 'session_info_update' &&
            session.title &&
            typeof update.title === 'string' &&
            update.title !== session.title
        ) {
            // Re-assert Feishu topic title if agent's async auto-titler overwrote it.
            void this.syncSessionTitle(session)
            return
        }
        if (
            kind === 'agent_message_chunk' ||
            kind === 'agent_message' ||
            kind === 'message_chunk'
        ) {
            let text = extractTextFromContent(update.content ?? update.text)
            if (text && CODEX_METADATA_WARNING_RE.test(text)) {
                CODEX_METADATA_WARNING_RE.lastIndex = 0
                this.options.logger?.warn?.(
                    '[acp] filtered Codex model metadata fallback warning',
                    { sessionId },
                )
                text = text.replace(CODEX_METADATA_WARNING_RE, '')
            }
            if (
                text &&
                session.activeTurn &&
                session.activeTurn.state === 'pending'
            ) {
                session.activeTurn.chunks.push(text)
            }
            session.updatedAt = Date.now()
        }
    }

    async listSessions(workspaceId?: string): Promise<AgentSession[]> {
        const all = [...this.sessions.values()]
        const filtered = workspaceId
            ? all.filter((s) => s.workspaceId === workspaceId)
            : all
        return filtered.map((s) => ({
            id: s.id,
            title: s.title,
            workspaceId: s.workspaceId,
            model: s.model,
            access: s.access,
            status: s.status,
            thinking: s.thinking,
            thinkingLevels: s.thinkingLevels,
            createdAt: s.createdAt,
            updatedAt: s.updatedAt,
        }))
    }

    private createViaOpenCodeService(
        cwd: string,
        title: string,
    ): Promise<string | null> {
        if (
            !this.resolvedBin ||
            !this.agentName.toLowerCase().includes('opencode')
        ) {
            return Promise.resolve(null)
        }
        const payload = {
            ...(title ? { title } : {}),
            location: { directory: cwd },
        }
        return new Promise((resolveId) => {
            execFile(
                this.resolvedBin,
                ['api', 'session.create', '-d', JSON.stringify(payload)],
                {
                    cwd,
                    env: {
                        ...process.env,
                        ...(this.options.env || {}),
                    },
                    timeout: 8000,
                },
                (err, stdout) => {
                    if (err) {
                        resolveId(null)
                        return
                    }
                    try {
                        const parsed = JSON.parse(String(stdout || ''))
                        const id = String(
                            parsed?.data?.id || parsed?.id || '',
                        ).trim()
                        resolveId(id || null)
                    } catch {
                        resolveId(null)
                    }
                },
            )
        })
    }

    private abortOpenCodeSession(sessionId: string): void {
        if (
            !this.resolvedBin ||
            !this.agentName.toLowerCase().includes('opencode')
        ) {
            return
        }
        execFile(
            this.resolvedBin,
            ['api', 'session.abort', '--param', `sessionID=${sessionId}`],
            {
                env: {
                    ...process.env,
                    ...(this.options.env || {}),
                },
                timeout: 8000,
            },
            () => {},
        )
    }

    private async checkOpenCodeServiceRunning(): Promise<boolean> {
        if (
            !this.resolvedBin ||
            !this.agentName.toLowerCase().includes('opencode')
        ) {
            return false
        }
        return new Promise((resolveRunning) => {
            execFile(
                this.resolvedBin,
                ['service', 'status'],
                {
                    env: {
                        ...process.env,
                        ...(this.options.env || {}),
                    },
                    timeout: 4000,
                },
                (err, stdout) => {
                    resolveRunning(
                        !err &&
                            /^https?:\/\//.test(String(stdout || '').trim()),
                    )
                },
            )
        })
    }

    private async syncSessionTitle(
        session: TrackedSession,
        opts: { codexLocalOnly?: boolean; skipCodexLocal?: boolean } = {},
    ): Promise<void> {
        const title = (session.title || '').trim()
        if (!title) return
        if (this.agentName === 'deepseek-harness-desktop-acp') {
            await this.rpcRequest(
                'session/set_title',
                { sessionId: session.id, title },
                5000,
            ).catch(() => {})
            return
        }
        if (this.isCodexAgent()) {
            if (!opts.codexLocalOnly && this.isTransportAlive()) {
                await this.rpcRequest(
                    'session/set_title',
                    { sessionId: session.id, title },
                    3000,
                ).catch(() => {})
            }
            if (!opts.skipCodexLocal) {
                await this.syncCodexLocalTitle(session.id, title)
            }
            return
        }
        if (
            this.resolvedBin &&
            this.agentName.toLowerCase().includes('opencode')
        ) {
            await new Promise<void>((resolveDone) => {
                execFile(
                    this.resolvedBin,
                    [
                        'api',
                        'session.update',
                        '--param',
                        `sessionID=${session.id}`,
                        '-d',
                        JSON.stringify({ title }),
                    ],
                    {
                        cwd: session.cwd,
                        env: {
                            ...process.env,
                            ...(this.options.env || {}),
                        },
                        timeout: 10000,
                    },
                    () => resolveDone(),
                )
            })
            return
        }
        if (!this.supportsSetTitle || !this.isTransportAlive()) return
        try {
            await this.rpcRequest(
                'session/set_title',
                { sessionId: session.id, title },
                5000,
            )
        } catch (err) {
            if ((err as RpcErrorWithData)?.code === -32601) {
                this.supportsSetTitle = false
            }
        }
    }

    async createSession(args: {
        workspaceId: string
        title: string
        access: SessionAccess
        model?: string
        thinkingLevel?: string
    }): Promise<AgentSession> {
        await this.ensureConnected()
        const cwd =
            this.options.resolveWorkspacePath(args.workspaceId) ||
            this.options.defaultCwd

        // For OpenCode: create the session on OpenCode Desktop's shared background service
        // first so the UI receives a live `session.created` SSE event without restarting,
        // then attach ACP via `session/load`. Falls back to standard ACP `session/new`.
        let id = ''
        let res: any = null
        let createdOnService = false
        if (this.supportsLoadSession) {
            const serviceId = await this.createViaOpenCodeService(
                cwd,
                args.title,
            )
            if (serviceId) {
                try {
                    res = await this.rpcRequest(
                        'session/load',
                        {
                            sessionId: serviceId,
                            cwd,
                            mcpServers: this.options.mcpServers || [],
                        },
                        this.options.handshakeTimeoutMs ?? 30000,
                    )
                    id = serviceId
                    createdOnService = true
                } catch {
                    // Fall back to ACP session/new if session/load rejects
                }
            }
        }
        if (!id) {
            const isDshDesktop =
                this.agentName === 'deepseek-harness-desktop-acp'
            res = await this.rpcRequest(
                'session/new',
                {
                    cwd,
                    mcpServers: this.options.mcpServers || [],
                    ...(isDshDesktop && args.title
                        ? { title: args.title }
                        : {}),
                    ...(isDshDesktop ? { access: args.access } : {}),
                },
                this.options.handshakeTimeoutMs ?? 30000,
            )
            id = String(res?.sessionId || '').trim()
        }
        if (!id) {
            throw Error('ACP session/new did not return a sessionId')
        }
        const advertised = parseConfigOptions(res)
        this.applyParsedConfig(advertised)

        const now = Date.now()
        const tracked: TrackedSession = {
            id,
            title: args.title,
            workspaceId: args.workspaceId,
            cwd,
            onOpenCodeService: createdOnService,
            access: args.access,
            model:
                args.model || advertised.defaultModel || this.defaultModelRef,
            thinking:
                args.thinkingLevel ||
                advertised.defaultThinking ||
                this.defaultThinkingLevel ||
                undefined,
            thinkingLevels: this.advertisedThinkingLevels.length
                ? [...this.advertisedThinkingLevels]
                : undefined,
            status: 'idle',
            createdAt: now,
            updatedAt: now,
            turns: new Map(),
            nextTurn: 1,
        }
        this.sessions.set(id, tracked)

        if (!createdOnService) {
            await this.syncSessionTitle(tracked)
        }

        if (args.access === 'read' && this.modeConfigId) {
            await this.rpcRequest(
                'session/set_config_option',
                {
                    sessionId: id,
                    configId: this.modeConfigId,
                    value: 'plan',
                },
                this.options.handshakeTimeoutMs ?? 15000,
            ).catch(() => {})
        }
        if (args.model && args.model !== advertised.defaultModel) {
            await this.setModel(id, args.model).catch(() => {})
        }
        if (
            args.thinkingLevel &&
            this.setThinking &&
            args.thinkingLevel !== advertised.defaultThinking
        ) {
            await this.setThinking(id, args.thinkingLevel).catch(() => {})
        }

        return {
            id: tracked.id,
            title: tracked.title,
            workspaceId: tracked.workspaceId,
            model: tracked.model,
            access: tracked.access,
            status: tracked.status,
            thinking: tracked.thinking,
            thinkingLevels: tracked.thinkingLevels,
            createdAt: tracked.createdAt,
            updatedAt: tracked.updatedAt,
        }
    }

    private async loadPersistedSession(
        sessionId: string,
    ): Promise<TrackedSession | null> {
        const methods: string[] = []
        if (this.supportsResumeSession) methods.push('session/resume')
        if (this.supportsLoadSession) methods.push('session/load')
        if (!methods.length) return null
        const tryLoad = async (cwd: string) => {
            let lastErr: unknown = null
            for (const method of methods) {
                try {
                    return await this.rpcRequest(
                        method,
                        {
                            sessionId,
                            cwd,
                            mcpServers: this.options.mcpServers || [],
                        },
                        this.options.handshakeTimeoutMs ?? 30000,
                    )
                } catch (err) {
                    lastErr = err
                }
            }
            throw lastErr
        }

        const prev = this.sessions.get(sessionId)
        let resolvedCwd = prev?.cwd || this.options.defaultCwd
        let loadRes: any
        try {
            loadRes = await tryLoad(resolvedCwd)
        } catch (err) {
            const hintedDir =
                typeof (err as RpcErrorWithData)?.data?.directory === 'string'
                    ? String((err as RpcErrorWithData).data.directory).trim()
                    : ''
            if (!hintedDir || hintedDir === resolvedCwd) {
                return null
            }
            try {
                resolvedCwd = hintedDir
                loadRes = await tryLoad(resolvedCwd)
            } catch {
                return null
            }
        }

        const advertised = parseConfigOptions(loadRes)
        this.applyParsedConfig(advertised)
        const serviceRunning = await this.checkOpenCodeServiceRunning()
        const now = Date.now()
        const session: TrackedSession = {
            id: sessionId,
            title: prev?.title || '',
            workspaceId: prev?.workspaceId,
            cwd: resolvedCwd,
            onOpenCodeService: serviceRunning,
            detached: false,
            access: prev?.access || 'build',
            model:
                prev?.model || advertised.defaultModel || this.defaultModelRef,
            thinking:
                prev?.thinking ||
                advertised.defaultThinking ||
                this.defaultThinkingLevel ||
                undefined,
            thinkingLevels: this.advertisedThinkingLevels.length
                ? [...this.advertisedThinkingLevels]
                : undefined,
            status: 'idle',
            createdAt: prev?.createdAt || now,
            updatedAt: now,
            turns: prev?.turns || new Map(),
            nextTurn: prev?.nextTurn || 1,
        }
        this.sessions.set(sessionId, session)
        return session
    }

    private startOpenCodeServiceTurn(
        session: TrackedSession,
        turnState: TurnState,
        prompt: string,
        images: ChatImage[],
    ): void {
        const policy = this.options.permissionPolicy ?? 'by-access'
        const readOnly = policy === 'deny-all' || session.access === 'read'
        const autoApprove =
            policy === 'auto-allow' ||
            (policy === 'by-access' && session.access === 'build')

        void (async () => {
            const tempFiles: string[] = []
            try {
                const args = [
                    'run',
                    '--session',
                    session.id,
                    '--agent',
                    readOnly ? 'plan' : 'build',
                    '--format',
                    'json',
                ]
                if (autoApprove) args.push('--auto')
                if (session.model) {
                    const variant =
                        session.thinking &&
                        session.thinking !== 'off' &&
                        session.thinking !== 'default'
                            ? `#${session.thinking}`
                            : ''
                    args.push('--model', `${session.model}${variant}`)
                }
                for (let i = 0; i < images.length; i++) {
                    const img = images[i]
                    const ext =
                        img.mimeType === 'image/jpeg'
                            ? 'jpg'
                            : img.mimeType === 'image/webp'
                              ? 'webp'
                              : img.mimeType === 'image/gif'
                                ? 'gif'
                                : 'png'
                    const filePath = join(
                        tmpdir(),
                        `fab-oc-${process.pid}-${Date.now()}-${i}.${ext}`,
                    )
                    await writeFile(filePath, Buffer.from(img.data, 'base64'), {
                        mode: 0o600,
                    })
                    tempFiles.push(filePath)
                    args.push('--file', filePath)
                }

                const child = spawn(this.resolvedBin, args, {
                    cwd: session.cwd,
                    env: {
                        ...process.env,
                        ...(this.options.env || {}),
                    },
                    stdio: ['pipe', 'pipe', 'pipe'],
                })
                turnState.runChild = child

                let stdoutBuf = ''
                let stderrText = ''
                let lastError = ''
                const textParts = new Map<string, string>()
                let partSeq = 0

                const syncChunks = () => {
                    turnState.chunks = [
                        [...textParts.values()]
                            .map((s) => s.trim())
                            .filter(Boolean)
                            .join('\n\n'),
                    ]
                }

                const processLine = (line: string) => {
                    const trimmed = line.trim()
                    if (!trimmed) return
                    let evt: any
                    try {
                        evt = JSON.parse(trimmed)
                    } catch {
                        return
                    }
                    if (
                        evt?.type === 'text' &&
                        typeof evt?.part?.text === 'string'
                    ) {
                        const partId = String(evt.part.id || `p_${++partSeq}`)
                        textParts.set(partId, evt.part.text)
                        syncChunks()
                        session.updatedAt = Date.now()
                    } else if (evt?.type === 'error') {
                        const msg =
                            evt?.error?.message ||
                            evt?.message ||
                            JSON.stringify(evt?.error || evt)
                        lastError = String(msg)
                    } else if (
                        evt?.type === 'step_finish' &&
                        evt?.part?.tokens
                    ) {
                        const tok = evt.part.tokens
                        const totalIn =
                            Number(tok.input || 0) + Number(tok.output || 0)
                        if (totalIn > 0) session.contextTokens = totalIn
                    }
                }

                child.stdout.setEncoding('utf8')
                child.stdout.on('data', (chunk: string) => {
                    stdoutBuf += chunk
                    let idx = stdoutBuf.indexOf('\n')
                    while (idx !== -1) {
                        processLine(stdoutBuf.slice(0, idx))
                        stdoutBuf = stdoutBuf.slice(idx + 1)
                        idx = stdoutBuf.indexOf('\n')
                    }
                })
                child.stderr.setEncoding('utf8')
                child.stderr.on('data', (chunk: string) => {
                    stderrText += chunk
                    if (stderrText.length > 2000) {
                        stderrText = stderrText.slice(-2000)
                    }
                })

                child.stdin.on('error', () => {})
                child.stdin.end(
                    prompt || (images.length ? '请查看所附图片。' : ''),
                )

                const exitCode = await new Promise<number | null>(
                    (resolveExit, rejectExit) => {
                        child.once('error', rejectExit)
                        child.once('close', (code) => resolveExit(code))
                    },
                )
                if (stdoutBuf.trim()) processLine(stdoutBuf)
                turnState.runChild = undefined

                if (turnState.cancelled) {
                    turnState.state = 'failed'
                    turnState.error = ''
                } else if (lastError) {
                    turnState.state = 'failed'
                    turnState.error = lastError
                } else if (exitCode && exitCode !== 0 && !turnState.chunks[0]) {
                    turnState.state = 'failed'
                    turnState.error =
                        stderrText.trim() ||
                        `OpenCode exited with code ${exitCode}`
                } else {
                    turnState.state = 'done'
                }
                session.status = 'idle'
                session.updatedAt = Date.now()
                if (session.title) {
                    void this.syncSessionTitle(session)
                }
            } catch (err) {
                turnState.runChild = undefined
                turnState.state = 'failed'
                turnState.error = turnState.cancelled
                    ? ''
                    : err instanceof Error
                      ? err.message
                      : String(err)
                session.status = 'idle'
                session.updatedAt = Date.now()
            } finally {
                for (const f of tempFiles) {
                    await rm(f, { force: true }).catch(() => {})
                }
            }
        })()
    }

    private async submitPrompt(
        sessionId: string,
        prompt: string,
        images: ChatImage[] = [],
    ): Promise<number> {
        await this.ensureConnected()
        let session = this.sessions.get(sessionId)
        if (!session || session.detached) {
            session = (await this.loadPersistedSession(sessionId)) || undefined
        }
        if (!session) {
            throw Error(`E_NOT_FOUND: unknown ACP session ${sessionId}`)
        }
        const turnNumber = session.nextTurn++
        const turnState: TurnState = {
            turn: turnNumber,
            state: 'pending',
            chunks: [],
        }
        session.turns.set(turnNumber, turnState)
        session.activeTurn = turnState
        session.status = 'running'
        session.updatedAt = Date.now()

        // When backed by OpenCode Desktop's shared background service, execute via
        // `opencode run --session <id> --format json` so messages stream LIVE into OpenCode Desktop UI!
        if (session.onOpenCodeService && this.resolvedBin) {
            this.startOpenCodeServiceTurn(session, turnState, prompt, images)
            return turnNumber
        }

        const contentBlocks: object[] = []
        if (prompt) {
            contentBlocks.push({ type: 'text', text: prompt })
        }
        for (const img of images) {
            contentBlocks.push({
                type: 'image',
                mimeType: img.mimeType,
                data: img.data,
            })
        }

        void this.rpcRequest('session/prompt', {
            sessionId,
            prompt: contentBlocks,
        })
            .then(async (res) => {
                const stopReason = String(res?.stopReason || '')
                if (stopReason === 'cancelled' || turnState.cancelled) {
                    turnState.state = 'failed'
                    turnState.error = ''
                } else {
                    if (
                        turnState.chunks.length === 0 &&
                        typeof res?.output === 'string' &&
                        res.output
                    ) {
                        const cleaned = res.output.replace(
                            CODEX_METADATA_WARNING_RE,
                            '',
                        )
                        if (cleaned) turnState.chunks.push(cleaned)
                    }
                    turnState.state = 'done'
                    if (session.title) {
                        await this.syncSessionTitle(session, {
                            skipCodexLocal: true,
                        }).catch(() => {})
                    }
                }
                session.status = 'idle'
                session.updatedAt = Date.now()
                await this.releaseCodexSessionLock(session).catch(() => {})
                if (session.title && this.isCodexAgent()) {
                    await this.syncSessionTitle(session, {
                        codexLocalOnly: true,
                    }).catch(() => {})
                }
            })
            .catch(async (err: unknown) => {
                turnState.state = 'failed'
                turnState.error = turnState.cancelled
                    ? ''
                    : err instanceof Error
                      ? err.message
                      : String(err)
                session.status = 'idle'
                session.updatedAt = Date.now()
                await this.releaseCodexSessionLock(session).catch(() => {})
            })

        return turnNumber
    }

    async sendMessage(sessionId: string, prompt: string): Promise<number> {
        return this.submitPrompt(sessionId, prompt)
    }

    async pollReply(sessionId: string, turn: number): Promise<AgentReply> {
        const session = this.sessions.get(sessionId)
        const state = session?.turns.get(turn)
        if (!session || !state) {
            throw Error(`E_NOT_FOUND: session ${sessionId} turn ${turn}`)
        }
        return {
            state: state.state,
            text: state.chunks.join(''),
            ...(state.error ? { error: state.error } : {}),
        }
    }

    async stopSession(sessionId: string): Promise<void> {
        const session = this.sessions.get(sessionId)
        if (!session) return
        if (session.activeTurn && session.activeTurn.state === 'pending') {
            session.activeTurn.cancelled = true
            if (session.activeTurn.runChild) {
                try {
                    session.activeTurn.runChild.kill('SIGTERM')
                } catch {}
            }
        }
        session.status = 'stopping'
        session.updatedAt = Date.now()
        if (session.onOpenCodeService) {
            this.abortOpenCodeSession(sessionId)
        }
        if (this.isTransportAlive()) {
            try {
                this.rpcNotify('session/cancel', { sessionId })
            } catch {}
        }
    }

    async getStatus(sessionId: string): Promise<AgentSessionStatus | null> {
        const session = this.sessions.get(sessionId)
        if (!session) return null
        const status = session.status || 'idle'
        return {
            status,
            busy: status === 'running' || status === 'stopping',
            model: session.model,
        }
    }

    async setModel(sessionId: string, modelRef: string): Promise<void> {
        await this.ensureConnected()
        let session = this.sessions.get(sessionId)
        if (!session || session.detached) {
            session = (await this.loadPersistedSession(sessionId)) || undefined
        }
        if (!session) {
            throw Error(`E_NOT_FOUND: unknown ACP session ${sessionId}`)
        }
        if (this.modelConfigId) {
            await this.rpcRequest(
                'session/set_config_option',
                {
                    sessionId,
                    configId: this.modelConfigId,
                    value: modelRef,
                },
                this.options.handshakeTimeoutMs ?? 15000,
            )
        } else {
            await this.rpcRequest(
                'session/set_model',
                { sessionId, modelId: modelRef },
                this.options.handshakeTimeoutMs ?? 15000,
            )
        }
        session.model = modelRef
        session.updatedAt = Date.now()
    }

    async close(): Promise<void> {
        this.closed = true
        for (const sess of this.sessions.values()) {
            if (sess.activeTurn?.runChild) {
                try {
                    sess.activeTurn.runChild.kill('SIGTERM')
                } catch {}
            }
        }
        const child = this.child
        const sock = this.socket
        this.child = null
        this.socket = null
        this.initPromise = null
        for (const [id, rpc] of this.pending) {
            this.pending.delete(id)
            if (rpc.timer) clearTimeout(rpc.timer)
            rpc.reject(Error('AcpBackend closed'))
        }
        if (sock && !sock.destroyed) {
            try {
                sock.destroy()
            } catch {}
        }
        if (child && !child.killed && child.exitCode === null) {
            try {
                child.stdin.end()
            } catch {}
            child.kill('SIGTERM')
            await new Promise<void>((resolveExit) => {
                const timer = setTimeout(() => {
                    try {
                        child.kill('SIGKILL')
                    } catch {}
                    resolveExit()
                }, 1500)
                child.once('exit', () => {
                    clearTimeout(timer)
                    resolveExit()
                })
            })
        }
    }
}
