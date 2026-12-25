import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
    type AgentBackend,
    type AgentModelCatalog,
    type AgentModelInfo,
    type AgentReply,
    type AgentSession,
    type AgentSessionStatus,
    type AgentUsage,
    type ChatImage,
    type Logger,
    type SessionAccess,
} from '@feishu-agent-bridge/core'
import { type AcpPermissionPolicy } from './acp-backend'
import {
    buildChildEnvWithBinaryDir,
    findExecutable,
    findPaseoCliCandidates,
} from './agent-discovery'

export interface ParsedPaseoCommand {
    binary: string
    host?: string
    home?: string
    defaultProvider?: string
    defaultModel?: string
    defaultMode?: string
}

export interface PaseoDaemonStatus {
    installed: boolean
    binaryPath?: string
    daemonRunning: boolean
    daemonVersion?: string
    serverId?: string
    listen?: string
    hostname?: string
    availableProviders: string[]
    error?: string
}

export interface PaseoBackendOptions {
    /** Parsed command tokens, e.g. ["paseo"] or ["paseo", "--host", "10.0.0.5:6767"]. */
    command: string[]
    /** Extra environment variables merged into paseo subprocesses. */
    env?: Record<string, string>
    /** Resolves a feishu-core workspaceId to an absolute working directory path. */
    resolveWorkspacePath: (workspaceId: string) => string | undefined
    /** Fallback cwd when workspaceId cannot be resolved. */
    defaultCwd: string
    /** Data directory for persisting sessionId -> Paseo agentId mappings across restarts. */
    dataDir?: string
    /** Policy for handling Paseo permission requests & initial operational mode. */
    permissionPolicy?: AcpPermissionPolicy
    /** Timeout in ms for short CLI control calls (default: 30000). */
    cliTimeoutMs?: number
    /** Polling interval in ms while waiting for a Paseo turn to finish (default: 700). */
    pollIntervalMs?: number
    /** Optional logger. */
    logger?: Logger
}

interface PaseoProviderRow {
    provider: string
    label: string
    status: string
    enabled: string
    defaultMode?: string
    modes?: string
}

interface PaseoModelRow {
    model?: string
    id: string
    description?: string
    thinkingOptionIds?: string[]
    defaultThinkingOptionId?: string | null
}

interface PaseoInspectPayload {
    Id?: string
    id?: string
    Name?: string
    name?: string
    Provider?: string
    provider?: string
    Model?: string
    model?: string
    Thinking?: string | null
    thinking?: string | null
    Status?: string
    status?: string
    Archived?: boolean
    Mode?: string
    Cwd?: string
    LastUsage?: {
        InputTokens?: number
        OutputTokens?: number
        CachedTokens?: number
        CostUsd?: number
    } | null
    AvailableModes?: Array<{ id?: string; label?: string }>
    PendingPermissions?: Array<{
        id?: string
        requestId?: string
        toolName?: string
        tool?: string
        kind?: string
        title?: string
    }>
}

interface PaseoTimelineItem {
    type?: string
    text?: string
    message?: string
    error?: unknown
    messageId?: string
}

interface PersistedSessionEntry {
    paseoAgentId: string
    title?: string
    workspaceId?: string
    cwd?: string
    access?: SessionAccess
    model?: string
    thinking?: string
}

interface TurnState {
    turn: number
    state: 'pending' | 'done' | 'failed'
    chunks: string[]
    error?: string
    cancelled?: boolean
}

interface TrackedSession extends AgentSession {
    paseoAgentId?: string
    cwd: string
    activeTurn?: TurnState
    turns: Map<number, TurnState>
    nextTurn: number
}

const MUTATING_TOOL_HINT =
    /edit|write|replace|patch|delete|remove|bash|shell|exec|run|command|terminal|pwsh/i

function stripWindowsExeSuffix(name: string): string {
    return name.toLowerCase().replace(/\.(?:cmd|exe|bat|ps1)$/i, '')
}

export function isPaseoCommand(cmdTokens: string[]): boolean {
    const raw = (cmdTokens[0] || '').trim()
    if (!raw) return false
    const normalized = raw.replace(/\\/g, '/')
    const base = stripWindowsExeSuffix(basename(normalized))
    return base === 'paseo'
}

export function parsePaseoCommand(cmdTokens: string[]): ParsedPaseoCommand {
    const binary = (cmdTokens[0] || 'paseo').trim() || 'paseo'
    let host: string | undefined
    let home: string | undefined
    let defaultProvider: string | undefined
    let defaultModel: string | undefined
    let defaultMode: string | undefined

    for (let i = 1; i < cmdTokens.length; i++) {
        const tok = cmdTokens[i]
        const readVal = (flag: string): string | undefined => {
            if (tok === flag && i + 1 < cmdTokens.length) {
                i++
                return cmdTokens[i].trim() || undefined
            }
            if (tok.startsWith(`${flag}=`)) {
                return tok.slice(flag.length + 1).trim() || undefined
            }
            return undefined
        }
        host = readVal('--host') ?? host
        home = readVal('--home') ?? home
        defaultProvider = readVal('--provider') ?? defaultProvider
        defaultModel = readVal('--model') ?? defaultModel
        defaultMode = readVal('--mode') ?? defaultMode
    }

    if (defaultProvider && !defaultModel && defaultProvider.includes('/')) {
        const slash = defaultProvider.indexOf('/')
        defaultModel = defaultProvider.slice(slash + 1).trim() || undefined
        defaultProvider = defaultProvider.slice(0, slash).trim() || undefined
    }

    return {
        binary,
        ...(host ? { host } : {}),
        ...(home ? { home } : {}),
        ...(defaultProvider ? { defaultProvider } : {}),
        ...(defaultModel ? { defaultModel } : {}),
        ...(defaultMode ? { defaultMode } : {}),
    }
}

export function splitProviderModelRef(
    ref?: string,
): { provider: string; model?: string } | null {
    const trimmed = String(ref || '').trim()
    if (!trimmed) return null
    const slash = trimmed.indexOf('/')
    if (slash > 0 && slash < trimmed.length - 1) {
        return {
            provider: trimmed.slice(0, slash).trim(),
            model: trimmed.slice(slash + 1).trim(),
        }
    }
    return { provider: trimmed }
}

function sanitizeEnvForPaseo(
    resolvedBin: string,
    extraEnv: Record<string, string> = {},
): Record<string, string> {
    const merged = buildChildEnvWithBinaryDir(
        resolvedBin,
        process.env,
        extraEnv,
    )
    // Never inherit caller-agent / workspace scoping from a parent shell;
    // bridge sessions should always launch in the explicit --cwd workspace
    // as top-level user-visible agents in Paseo.
    delete merged.PASEO_AGENT_ID
    delete merged.PASEO_CALLER_AGENT_ID
    delete merged.PASEO_AGENT_CWD
    delete merged.PASEO_WORKSPACE_ID
    return merged
}

async function resolvePaseoBinary(rawBin: string): Promise<string | null> {
    if (rawBin.includes('/') || rawBin.includes('\\')) {
        try {
            const info = await stat(rawBin)
            if (info.isFile()) return rawBin
        } catch {}
        return null
    }
    const extra = await findPaseoCliCandidates()
    return findExecutable(rawBin || 'paseo', extra)
}

function execPaseoProcess(
    resolvedBin: string,
    args: string[],
    options: {
        env?: Record<string, string>
        timeoutMs?: number
        cwd?: string
    } = {},
): Promise<{ stdout: string; stderr: string }> {
    const env = sanitizeEnvForPaseo(resolvedBin, options.env)
    const timeout = options.timeoutMs ?? 30_000
    const maxBuffer = 16 * 1024 * 1024

    let file = resolvedBin
    let finalArgs = args
    if (process.platform === 'win32') {
        if (/\.ps1$/i.test(resolvedBin)) {
            file = 'powershell.exe'
            finalArgs = [
                '-NoProfile',
                '-ExecutionPolicy',
                'Bypass',
                '-File',
                resolvedBin,
                ...args,
            ]
        } else if (/\.(?:cmd|bat)$/i.test(resolvedBin)) {
            file = process.env.ComSpec || 'cmd.exe'
            finalArgs = ['/d', '/s', '/c', resolvedBin, ...args]
        }
    }

    return new Promise((resolveDone, rejectDone) => {
        execFile(
            file,
            finalArgs,
            {
                env,
                cwd: options.cwd,
                timeout,
                maxBuffer,
                windowsHide: true,
            },
            (err, stdout, stderr) => {
                const outStr = String(stdout ?? '')
                const errStr = String(stderr ?? '')
                if (err) {
                    const detail =
                        errStr.trim() ||
                        outStr.trim() ||
                        (err instanceof Error ? err.message : String(err))
                    rejectDone(Error(detail))
                    return
                }
                resolveDone({ stdout: outStr, stderr: errStr })
            },
        )
    })
}

function isNotFoundErrorMessage(raw: string): boolean {
    return /AGENT_NOT_FOUND|agent not found|unknown agent|not found/i.test(raw)
}

function normalizePaseoCliError(raw: string, sessionId?: string): Error {
    let code = ''
    let message = raw.trim()
    try {
        const parsed = parseJsonFromOutput<Record<string, any>>(raw)
        if (parsed?.error && typeof parsed.error === 'object') {
            code = String(parsed.error.code || '').trim()
            message = String(parsed.error.message || message).trim()
        }
    } catch {}
    const combined = code ? `${code}: ${message}` : message
    if (isNotFoundErrorMessage(combined)) {
        return Error(
            `E_NOT_FOUND: ${combined}${sessionId ? ` (${sessionId})` : ''}`,
        )
    }
    return Error(combined || 'Paseo CLI error')
}

function parseJsonFromOutput<T>(raw: string): T {
    const trimmed = raw.trim()
    if (!trimmed) throw Error('Empty JSON output from paseo CLI')
    let parsed: any
    try {
        parsed = JSON.parse(trimmed)
    } catch {
        // Some CLI invocations may print a warning line before the JSON payload.
        const startObj = trimmed.indexOf('{')
        const startArr = trimmed.indexOf('[')
        const idx =
            startObj >= 0 && startArr >= 0
                ? Math.min(startObj, startArr)
                : Math.max(startObj, startArr)
        if (idx >= 0) {
            parsed = JSON.parse(trimmed.slice(idx))
        } else {
            throw Error(
                `Invalid JSON output from paseo CLI: ${trimmed.slice(0, 160)}`,
            )
        }
    }
    if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        parsed.error &&
        typeof parsed.error === 'object'
    ) {
        throw normalizePaseoCliError(JSON.stringify(parsed))
    }
    return parsed as T
}

export function extractWorkspaceIdFromOutput(payload: unknown): string {
    if (!payload || typeof payload !== 'object') return ''
    const rec = payload as Record<string, any>
    const direct =
        rec.workspaceId ??
        rec.id ??
        rec.Id ??
        rec.workspace?.workspaceId ??
        rec.workspace?.id
    return typeof direct === 'string' ? direct.trim() : ''
}

export function extractAgentIdFromRunOutput(payload: unknown): string {
    if (!payload || typeof payload !== 'object') return ''
    const rec = payload as Record<string, any>
    const direct =
        rec.agentId ??
        rec.id ??
        rec.Id ??
        rec.agent?.id ??
        rec.agent?.agentId ??
        rec.agent?.Id
    return typeof direct === 'string' ? direct.trim() : ''
}

export function extractTurnAssistantText(
    items: PaseoTimelineItem[],
    baselineCount: number,
): { text: string; error?: string } {
    const slice =
        baselineCount > 0 && baselineCount <= items.length
            ? items.slice(baselineCount)
            : items

    // If a new user_message appeared within the slice, only take assistant
    // replies after the last user_message so previous turns never leak in.
    let startIdx = 0
    for (let i = slice.length - 1; i >= 0; i--) {
        if (slice[i]?.type === 'user_message') {
            startIdx = i + 1
            break
        }
    }

    const replyParts: string[] = []
    let lastError = ''
    for (let i = startIdx; i < slice.length; i++) {
        const item = slice[i]
        if (!item || typeof item !== 'object') continue
        if (
            item.type === 'assistant_message' &&
            typeof item.text === 'string'
        ) {
            const cleaned = item.text.trim()
            if (cleaned) replyParts.push(cleaned)
        } else if (item.type === 'error') {
            const msg =
                typeof item.message === 'string'
                    ? item.message
                    : typeof item.text === 'string'
                      ? item.text
                      : typeof item.error === 'string'
                        ? item.error
                        : ''
            if (msg.trim()) lastError = msg.trim()
        }
    }

    return {
        text: replyParts.join('\n\n'),
        ...(lastError ? { error: lastError } : {}),
    }
}

function choosePaseoMode(
    providerInfo: PaseoProviderRow | undefined,
    access: SessionAccess,
    policy: AcpPermissionPolicy,
    explicitMode?: string,
): string | undefined {
    if (explicitMode) return explicitMode
    const modeTokens = String(providerInfo?.modes || '')
        .split(',')
        .map((m) => m.trim().toLowerCase().replace(/\s+/g, '-'))
        .filter(Boolean)
    const has = (id: string) =>
        modeTokens.includes(id) ||
        (providerInfo?.defaultMode || '').toLowerCase() === id

    if (policy === 'deny-all' || access === 'read') {
        if (has('plan')) return 'plan'
        return providerInfo?.defaultMode || undefined
    }
    if (policy === 'auto-allow' || access === 'build') {
        for (const preferred of [
            'full-access',
            'bypass',
            'auto',
            'accept-edits',
            'build',
            'default',
        ]) {
            if (has(preferred)) return preferred
        }
        return providerInfo?.defaultMode || undefined
    }
    return providerInfo?.defaultMode || undefined
}

function imageExtFromMime(mime: string): string {
    const lower = (mime || '').toLowerCase()
    if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg'
    if (lower.includes('webp')) return 'webp'
    if (lower.includes('gif')) return 'gif'
    return 'png'
}

function sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms))
}

export async function getPaseoStatus(
    commandTokens: string[] = ['paseo'],
    env?: Record<string, string>,
): Promise<PaseoDaemonStatus> {
    const parsed = parsePaseoCommand(commandTokens)
    const binaryPath = await resolvePaseoBinary(parsed.binary)
    if (!binaryPath) {
        return {
            installed: false,
            daemonRunning: false,
            availableProviders: [],
        }
    }
    const baseArgs: string[] = []
    if (parsed.host) baseArgs.push('--host', parsed.host)
    if (parsed.home) baseArgs.push('--home', parsed.home)

    try {
        const { stdout } = await execPaseoProcess(
            binaryPath,
            [...baseArgs, 'status', '--json'],
            { env, timeoutMs: 5000 },
        )
        const payload = parseJsonFromOutput<Record<string, any>>(stdout)
        const providers: string[] = Array.isArray(payload.providers)
            ? payload.providers
                  .filter((p: any) => p && p.available === true && p.provider)
                  .map((p: any) => String(p.provider))
            : []
        const daemonRunning =
            payload.localDaemon === 'running' ||
            Boolean(payload.serverId) ||
            Boolean(payload.pid)
        return {
            installed: true,
            binaryPath,
            daemonRunning,
            ...(typeof payload.daemonVersion === 'string'
                ? { daemonVersion: payload.daemonVersion }
                : {}),
            ...(typeof payload.serverId === 'string'
                ? { serverId: payload.serverId }
                : {}),
            ...(typeof payload.listen === 'string'
                ? { listen: payload.listen }
                : {}),
            ...(typeof payload.hostname === 'string'
                ? { hostname: payload.hostname }
                : {}),
            availableProviders: providers,
        }
    } catch (err) {
        return {
            installed: true,
            binaryPath,
            daemonRunning: false,
            availableProviders: [],
            error: err instanceof Error ? err.message : String(err),
        }
    }
}

export class PaseoBackend implements AgentBackend {
    private readonly parsedCmd: ParsedPaseoCommand
    private readonly options: PaseoBackendOptions
    private readonly permissionPolicy: AcpPermissionPolicy
    private readonly cliTimeoutMs: number
    private readonly pollIntervalMs: number
    private readonly sessions = new Map<string, TrackedSession>()
    private readonly providers = new Map<string, PaseoProviderRow>()
    private readonly sessionsFilePath?: string

    private resolvedBin: string | null = null
    private cachedModels: AgentModelInfo[] = []
    private defaultModelRef = ''
    private connected = false
    private closed = false
    private loadedPersisted = false

    public readonly models: AgentModelCatalog

    constructor(options: PaseoBackendOptions) {
        if (!options.command.length) {
            throw Error('PaseoBackend requires a non-empty command')
        }
        this.options = options
        this.parsedCmd = parsePaseoCommand(options.command)
        this.permissionPolicy = options.permissionPolicy ?? 'by-access'
        this.cliTimeoutMs = options.cliTimeoutMs ?? 30_000
        this.pollIntervalMs = options.pollIntervalMs ?? 700
        this.sessionsFilePath = options.dataDir
            ? join(options.dataDir, 'paseo-sessions.json')
            : undefined

        this.models = {
            list: async () => {
                await this.ensureConnected()
                return [...this.cachedModels]
            },
            getDefault: async () => {
                await this.ensureConnected()
                return this.defaultModelRef
            },
            getThinkingLevels: async (modelRef?: string) => {
                await this.ensureConnected()
                const target = modelRef || this.defaultModelRef
                const found = this.cachedModels.find((m) => m.ref === target)
                return found?.thinkingLevels?.length
                    ? [...found.thinkingLevels]
                    : []
            },
            getDefaultThinking: async (modelRef?: string) => {
                await this.ensureConnected()
                const target = modelRef || this.defaultModelRef
                const found = this.cachedModels.find((m) => m.ref === target)
                return found?.defaultThinking
                    ? String(found.defaultThinking)
                    : ''
            },
        }
    }

    private baseArgs(): string[] {
        const args: string[] = []
        if (this.parsedCmd.host) args.push('--host', this.parsedCmd.host)
        if (this.parsedCmd.home) args.push('--home', this.parsedCmd.home)
        return args
    }

    private async runJson<T>(
        subArgs: string[],
        timeoutMs = this.cliTimeoutMs,
    ): Promise<T> {
        if (!this.resolvedBin) {
            this.resolvedBin = await resolvePaseoBinary(this.parsedCmd.binary)
            if (!this.resolvedBin) {
                throw Error(
                    `未找到 Paseo CLI（${this.parsedCmd.binary}），请先安装 Paseo 桌面端或 CLI。`,
                )
            }
        }
        try {
            const { stdout } = await execPaseoProcess(
                this.resolvedBin,
                [...this.baseArgs(), ...subArgs],
                {
                    env: this.options.env,
                    timeoutMs,
                },
            )
            return parseJsonFromOutput<T>(stdout)
        } catch (err) {
            const raw = err instanceof Error ? err.message : String(err)
            if (raw.includes('E_NOT_FOUND')) throw err
            throw normalizePaseoCliError(raw)
        }
    }

    private async loadPersistedSessions(): Promise<void> {
        if (this.loadedPersisted || !this.sessionsFilePath) return
        this.loadedPersisted = true
        try {
            const raw = await readFile(this.sessionsFilePath, 'utf8')
            const parsed = JSON.parse(raw) as Record<
                string,
                PersistedSessionEntry
            >
            if (!parsed || typeof parsed !== 'object') return
            for (const [sessionId, entry] of Object.entries(parsed)) {
                if (!entry || typeof entry.paseoAgentId !== 'string') continue
                if (this.sessions.has(sessionId)) continue
                this.sessions.set(sessionId, {
                    id: sessionId,
                    paseoAgentId: entry.paseoAgentId,
                    title: entry.title,
                    workspaceId: entry.workspaceId,
                    cwd: entry.cwd || this.options.defaultCwd,
                    access: entry.access || 'build',
                    model: entry.model,
                    thinking: entry.thinking,
                    status: 'idle',
                    turns: new Map(),
                    nextTurn: 1,
                })
            }
        } catch {}
    }

    private async persistSessions(): Promise<void> {
        if (!this.sessionsFilePath) return
        const payload: Record<string, PersistedSessionEntry> = {}
        for (const [id, s] of this.sessions) {
            if (!s.paseoAgentId) continue
            payload[id] = {
                paseoAgentId: s.paseoAgentId,
                ...(s.title ? { title: s.title } : {}),
                ...(s.workspaceId ? { workspaceId: s.workspaceId } : {}),
                ...(s.cwd ? { cwd: s.cwd } : {}),
                ...(s.access ? { access: s.access } : {}),
                ...(s.model ? { model: s.model } : {}),
                ...(s.thinking ? { thinking: s.thinking } : {}),
            }
        }
        try {
            await mkdir(dirname(this.sessionsFilePath), {
                recursive: true,
                mode: 0o700,
            })
            const tmp = `${this.sessionsFilePath}.${process.pid}.tmp`
            await writeFile(tmp, JSON.stringify(payload, null, 2) + '\n', {
                encoding: 'utf8',
                mode: 0o600,
            })
            await rename(tmp, this.sessionsFilePath)
        } catch (err) {
            this.options.logger?.warn?.('paseo.persist_sessions_failed', {
                error: err instanceof Error ? err.message : String(err),
            })
        }
    }

    private async refreshCatalog(): Promise<void> {
        const providerRows = await this.runJson<PaseoProviderRow[]>([
            'provider',
            'ls',
            '--json',
        ])
        this.providers.clear()
        const available: PaseoProviderRow[] = []
        for (const row of Array.isArray(providerRows) ? providerRows : []) {
            if (!row?.provider) continue
            this.providers.set(row.provider, row)
            const isAvailable =
                String(row.status || '').toLowerCase() === 'available'
            const isEnabled =
                String(row.enabled || '').toLowerCase() !== 'disabled'
            if (isAvailable && isEnabled) {
                available.push(row)
            }
        }

        const models: AgentModelInfo[] = []
        const seen = new Set<string>()
        const modelResults = await Promise.all(
            available.map(async (prov) => {
                try {
                    const list = await this.runJson<PaseoModelRow[]>(
                        ['provider', 'models', prov.provider, '--json'],
                        15_000,
                    )
                    return { prov, list: Array.isArray(list) ? list : [] }
                } catch {
                    return { prov, list: [] as PaseoModelRow[] }
                }
            }),
        )

        for (const { prov, list } of modelResults) {
            if (!list.length) {
                const ref = prov.provider
                if (!seen.has(ref)) {
                    seen.add(ref)
                    models.push({
                        ref,
                        id: ref,
                        name: prov.label || prov.provider,
                        provider: prov.label || prov.provider,
                        images: true,
                    })
                }
                continue
            }
            for (const m of list) {
                if (!m?.id) continue
                const ref = `${prov.provider}/${m.id}`
                if (seen.has(ref)) continue
                seen.add(ref)
                const thinkingLevels = Array.isArray(m.thinkingOptionIds)
                    ? m.thinkingOptionIds
                          .map((t) => String(t).trim())
                          .filter(Boolean)
                    : []
                const defaultThinking =
                    typeof m.defaultThinkingOptionId === 'string' &&
                    m.defaultThinkingOptionId.trim()
                        ? m.defaultThinkingOptionId.trim()
                        : undefined
                models.push({
                    ref,
                    id: m.id,
                    name: m.model || m.id,
                    provider: prov.label || prov.provider,
                    reasoning: thinkingLevels.length > 0,
                    ...(thinkingLevels.length ? { thinkingLevels } : {}),
                    ...(defaultThinking ? { defaultThinking } : {}),
                    images: true,
                })
            }
        }

        this.cachedModels = models

        // Determine default model reference
        if (this.parsedCmd.defaultProvider && this.parsedCmd.defaultModel) {
            this.defaultModelRef = `${this.parsedCmd.defaultProvider}/${this.parsedCmd.defaultModel}`
        } else if (this.parsedCmd.defaultProvider) {
            const firstMatch = models.find(
                (m) =>
                    m.ref === this.parsedCmd.defaultProvider ||
                    m.ref.startsWith(`${this.parsedCmd.defaultProvider}/`),
            )
            this.defaultModelRef =
                firstMatch?.ref || this.parsedCmd.defaultProvider
        } else {
            const preferredOrder = [
                'claude',
                'codex',
                'antigravity',
                'opencode',
                'gemini',
            ]
            let chosen = ''
            for (const pref of preferredOrder) {
                const hit = models.find(
                    (m) => m.ref === pref || m.ref.startsWith(`${pref}/`),
                )
                if (hit) {
                    chosen = hit.ref
                    break
                }
            }
            this.defaultModelRef = chosen || models[0]?.ref || ''
        }
    }

    async ensureConnected(): Promise<void> {
        if (this.connected && !this.closed) return
        this.closed = false
        await this.loadPersistedSessions()

        const bin = await resolvePaseoBinary(this.parsedCmd.binary)
        if (!bin) {
            throw Error(
                `未找到 Paseo CLI（${this.parsedCmd.binary}），请先安装 Paseo 桌面端或在终端安装 paseo CLI。`,
            )
        }
        this.resolvedBin = bin

        const status = await this.runJson<Record<string, any>>(
            ['status', '--json'],
            10_000,
        ).catch((err) => {
            throw Error(
                `无法连接 Paseo 守护进程，请确认 Paseo 桌面端已打开或已运行 paseo start（${err instanceof Error ? err.message : String(err)}）`,
            )
        })
        const running =
            status?.localDaemon === 'running' ||
            Boolean(status?.serverId) ||
            Boolean(status?.pid)
        if (!running) {
            throw Error(
                'Paseo 守护进程未运行，请先打开 Paseo 桌面端或执行 `paseo start`。',
            )
        }

        await this.refreshCatalog()
        this.connected = true
        this.options.logger?.info?.('paseo.connected', {
            serverId: status.serverId,
            version: status.daemonVersion,
            providers: [...this.providers.values()]
                .filter(
                    (p) =>
                        String(p.status).toLowerCase() === 'available' &&
                        String(p.enabled).toLowerCase() !== 'disabled',
                )
                .map((p) => p.provider),
            models: this.cachedModels.length,
            defaultModel: this.defaultModelRef,
        })
    }

    async close(): Promise<void> {
        this.closed = true
        this.connected = false
        for (const session of this.sessions.values()) {
            if (session.activeTurn && session.activeTurn.state === 'pending') {
                session.activeTurn.cancelled = true
                session.activeTurn.state = 'failed'
                session.activeTurn.error = 'Paseo backend closed'
            }
        }
    }

    private resolvePaseoAgentId(sessionId: string): string | undefined {
        const tracked = this.sessions.get(sessionId)
        if (tracked) return tracked.paseoAgentId
        // If sessionId is not a pending placeholder, assume it's a direct Paseo agent ID.
        if (sessionId && !sessionId.startsWith('paseo-pending-')) {
            return sessionId
        }
        return undefined
    }

    async listSessions(workspaceId?: string): Promise<AgentSession[]> {
        await this.ensureConnected()
        const targetCwd = workspaceId
            ? this.options.resolveWorkspacePath(workspaceId)
            : undefined

        const out = new Map<string, AgentSession>()
        const knownPaseoIds = new Set<string>()
        for (const s of this.sessions.values()) {
            if (workspaceId && s.workspaceId && s.workspaceId !== workspaceId) {
                continue
            }
            out.set(s.id, {
                id: s.id,
                title: s.title,
                workspaceId: s.workspaceId,
                model: s.model,
                access: s.access,
                status: s.status || 'idle',
                thinking: s.thinking,
                createdAt: s.createdAt,
                updatedAt: s.updatedAt,
            })
            if (s.paseoAgentId) knownPaseoIds.add(s.paseoAgentId)
        }

        try {
            const listArgs = ['ls', '--json']
            if (targetCwd) listArgs.push('--cwd', targetCwd)
            const remote = await this.runJson<Array<Record<string, any>>>(
                listArgs,
                10_000,
            )
            for (const item of Array.isArray(remote) ? remote : []) {
                const id = String(item?.id || '').trim()
                if (!id || knownPaseoIds.has(id)) continue
                out.set(id, {
                    id,
                    title: typeof item.name === 'string' ? item.name : id,
                    workspaceId,
                    model:
                        typeof item.provider === 'string'
                            ? item.provider
                            : undefined,
                    thinking:
                        typeof item.thinking === 'string'
                            ? item.thinking
                            : undefined,
                    status:
                        typeof item.status === 'string' ? item.status : 'idle',
                    archived: Boolean(item.archivedAt),
                })
            }
        } catch {}

        return [...out.values()]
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
        const id = `paseo-pending-${randomUUID()}`
        const now = Date.now()
        const chosenModel = args.model || this.defaultModelRef || undefined
        const tracked: TrackedSession = {
            id,
            title: args.title,
            workspaceId: args.workspaceId,
            cwd,
            access: args.access,
            model: chosenModel,
            thinking: args.thinkingLevel,
            status: 'idle',
            createdAt: now,
            updatedAt: now,
            turns: new Map(),
            nextTurn: 1,
        }
        this.sessions.set(id, tracked)
        return {
            id: tracked.id,
            title: tracked.title,
            workspaceId: tracked.workspaceId,
            model: tracked.model,
            access: tracked.access,
            status: tracked.status,
            thinking: tracked.thinking,
            createdAt: tracked.createdAt,
            updatedAt: tracked.updatedAt,
        }
    }

    async setModel(sessionId: string, modelRef: string): Promise<void> {
        await this.ensureConnected()
        const tracked = this.sessions.get(sessionId)
        if (tracked && !tracked.paseoAgentId) {
            tracked.model = modelRef
            tracked.updatedAt = Date.now()
            return
        }
        throw Error(
            'Paseo does not switch provider/model on an already-created agent via CLI; start a new session with /new.',
        )
    }

    async setThinking(sessionId: string, level: string): Promise<void> {
        await this.ensureConnected()
        const tracked = this.sessions.get(sessionId)
        const paseoAgentId = this.resolvePaseoAgentId(sessionId)
        if (!paseoAgentId) {
            if (tracked) {
                tracked.thinking = level
                tracked.updatedAt = Date.now()
            }
            return
        }
        await this.runJson([
            'agent',
            'update',
            paseoAgentId,
            '--thinking',
            level,
            '--json',
        ])
        if (tracked) {
            tracked.thinking = level
            tracked.updatedAt = Date.now()
            await this.persistSessions()
        }
    }

    async getStatus(sessionId: string): Promise<AgentSessionStatus | null> {
        await this.ensureConnected()
        const tracked = this.sessions.get(sessionId)
        const paseoAgentId = this.resolvePaseoAgentId(sessionId)
        if (!paseoAgentId) {
            if (!tracked) return null
            const busy = tracked.activeTurn?.state === 'pending'
            return {
                status: busy ? 'running' : tracked.status || 'idle',
                busy,
                model: tracked.model,
                thinkingLevel: tracked.thinking,
            }
        }
        try {
            const info = await this.runJson<PaseoInspectPayload>(
                ['inspect', paseoAgentId, '--json'],
                10_000,
            )
            const rawStatus = String(
                info.Status ?? info.status ?? 'idle',
            ).toLowerCase()
            const busy =
                rawStatus === 'running' ||
                rawStatus === 'initializing' ||
                tracked?.activeTurn?.state === 'pending'
            const provider = info.Provider ?? info.provider ?? ''
            const model = info.Model ?? info.model ?? ''
            const modelRef =
                provider && model
                    ? `${provider}/${model}`
                    : model || provider || tracked?.model
            const thinking =
                (info.Thinking ?? info.thinking ?? tracked?.thinking) ||
                undefined
            return {
                status: busy ? 'running' : rawStatus || 'idle',
                busy,
                ...(modelRef ? { model: modelRef } : {}),
                ...(thinking ? { thinkingLevel: thinking } : {}),
            }
        } catch {
            if (!tracked) return null
            const busy = tracked.activeTurn?.state === 'pending'
            return {
                status: busy ? 'running' : tracked.status || 'idle',
                busy,
                model: tracked.model,
                thinkingLevel: tracked.thinking,
            }
        }
    }

    async getUsage(sessionId: string): Promise<AgentUsage | null> {
        await this.ensureConnected()
        const tracked = this.sessions.get(sessionId)
        const paseoAgentId = this.resolvePaseoAgentId(sessionId)
        if (!paseoAgentId) return null
        try {
            const info = await this.runJson<PaseoInspectPayload>(
                ['inspect', paseoAgentId, '--json'],
                10_000,
            )
            const usage = info.LastUsage
            const input = Number(usage?.InputTokens || 0)
            const output = Number(usage?.OutputTokens || 0)
            const cached = Number(usage?.CachedTokens || 0)
            const total = input + output
            const provider = info.Provider ?? info.provider ?? ''
            const model = info.Model ?? info.model ?? ''
            const modelRef =
                provider && model
                    ? `${provider}/${model}`
                    : model || provider || tracked?.model
            const thinking =
                (info.Thinking ?? info.thinking ?? tracked?.thinking) ||
                undefined
            const status = String(
                info.Status ?? info.status ?? 'idle',
            ).toLowerCase()
            return {
                id: sessionId,
                status,
                ...(modelRef ? { model: modelRef } : {}),
                ...(thinking ? { thinking } : {}),
                ...(input ? { contextTokens: input, contextKnown: true } : {}),
                ...(total ? { totalTokens: total, sessionTokens: total } : {}),
                ...(cached
                    ? {
                          lastNotice: `Cached tokens: ${cached.toLocaleString()}`,
                      }
                    : {}),
            }
        } catch {
            return null
        }
    }

    async stopSession(sessionId: string): Promise<void> {
        await this.ensureConnected()
        const tracked = this.sessions.get(sessionId)
        if (tracked?.activeTurn && tracked.activeTurn.state === 'pending') {
            tracked.activeTurn.cancelled = true
        }
        const paseoAgentId = this.resolvePaseoAgentId(sessionId)
        if (!paseoAgentId) {
            if (tracked?.activeTurn) {
                tracked.activeTurn.state = 'failed'
                tracked.activeTurn.error = 'Turn cancelled'
                tracked.status = 'idle'
            }
            return
        }
        await this.runJson(['stop', paseoAgentId, '--json'], 10_000).catch(
            () => {},
        )
        if (tracked) {
            if (tracked.activeTurn && tracked.activeTurn.state === 'pending') {
                tracked.activeTurn.state = 'failed'
                tracked.activeTurn.error = 'Turn cancelled'
            }
            tracked.status = 'idle'
            tracked.updatedAt = Date.now()
        }
    }

    async sendMessage(sessionId: string, prompt: string): Promise<number> {
        return this.dispatchPrompt(sessionId, prompt, [])
    }

    async sendImages(
        sessionId: string,
        prompt: string,
        images: ChatImage[],
    ): Promise<number> {
        return this.dispatchPrompt(sessionId, prompt, images)
    }

    private resolveProviderAndModel(requestedRef?: string): {
        provider?: string
        model?: string
        matchedInfo?: AgentModelInfo
    } {
        const raw = String(requestedRef || '').trim()
        const isAvailableProvider = (name: string): boolean => {
            const row = this.providers.get(name)
            return (
                Boolean(row) &&
                String(row!.status || '').toLowerCase() === 'available' &&
                String(row!.enabled || '').toLowerCase() !== 'disabled'
            )
        }

        const resolveFromRef = (
            ref: string,
        ): {
            provider?: string
            model?: string
            matchedInfo?: AgentModelInfo
        } | null => {
            if (!ref) return null
            const exact = this.cachedModels.find((m) => m.ref === ref)
            if (exact) {
                const split = splitProviderModelRef(exact.ref)
                return {
                    provider: split?.provider,
                    model: split?.model,
                    matchedInfo: exact,
                }
            }
            const byId = this.cachedModels.find((m) => m.id === ref)
            if (byId) {
                const split = splitProviderModelRef(byId.ref)
                return {
                    provider: split?.provider,
                    model: split?.model,
                    matchedInfo: byId,
                }
            }
            const split = splitProviderModelRef(ref)
            if (split?.provider && isAvailableProvider(split.provider)) {
                return {
                    provider: split.provider,
                    model: split.model,
                }
            }
            return null
        }

        if (raw) {
            const hit = resolveFromRef(raw)
            if (hit) return hit
            this.options.logger?.warn?.('paseo.stale_model_fallback', {
                requested: raw,
                fallback: this.defaultModelRef,
            })
        }

        if (this.defaultModelRef) {
            const defHit = resolveFromRef(this.defaultModelRef)
            if (defHit) return defHit
            const split = splitProviderModelRef(this.defaultModelRef)
            if (split) return split
        }

        return {
            ...(this.parsedCmd.defaultProvider
                ? { provider: this.parsedCmd.defaultProvider }
                : {}),
            ...(this.parsedCmd.defaultModel
                ? { model: this.parsedCmd.defaultModel }
                : {}),
        }
    }

    private async ensureTrackedSession(
        sessionId: string,
    ): Promise<TrackedSession> {
        let tracked = this.sessions.get(sessionId)
        if (tracked) return tracked

        if (sessionId.startsWith('paseo-pending-')) {
            throw Error(`E_NOT_FOUND: unknown Paseo session ${sessionId}`)
        }

        // Unrecognized sessionId (e.g. persisted from OpenCode / DeepSeek Harness
        // before switching channels). Verify against Paseo before trying to send;
        // throwing E_NOT_FOUND allows feishu-core to transparently self-heal with a
        // fresh Paseo session.
        try {
            const info = await this.runJson<PaseoInspectPayload>(
                ['inspect', sessionId, '--json'],
                10_000,
            )
            const id = String(info.Id ?? info.id ?? sessionId).trim()
            if (!id || info.Archived) {
                throw Error(`E_NOT_FOUND: unknown Paseo session ${sessionId}`)
            }
            const provider = info.Provider ?? info.provider ?? ''
            const model = info.Model ?? info.model ?? ''
            tracked = {
                id: sessionId,
                paseoAgentId: id,
                title: info.Name ?? info.name,
                cwd: info.Cwd || this.options.defaultCwd,
                access: 'build',
                model:
                    provider && model
                        ? `${provider}/${model}`
                        : model ||
                          provider ||
                          this.defaultModelRef ||
                          undefined,
                thinking: (info.Thinking ?? info.thinking) || undefined,
                status: 'idle',
                turns: new Map(),
                nextTurn: 1,
            }
            this.sessions.set(sessionId, tracked)
            return tracked
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            if (msg.includes('E_NOT_FOUND') || isNotFoundErrorMessage(msg)) {
                throw Error(`E_NOT_FOUND: unknown Paseo session ${sessionId}`)
            }
            throw err
        }
    }

    private async dispatchPrompt(
        sessionId: string,
        prompt: string,
        images: ChatImage[],
    ): Promise<number> {
        await this.ensureConnected()
        const tracked = await this.ensureTrackedSession(sessionId)
        if (tracked.activeTurn && tracked.activeTurn.state === 'pending') {
            throw Error('E_BUSY: Paseo session already has a turn in progress')
        }

        const turnNum = tracked.nextTurn++
        const turnState: TurnState = {
            turn: turnNum,
            state: 'pending',
            chunks: [],
        }
        tracked.turns.set(turnNum, turnState)
        tracked.activeTurn = turnState
        tracked.status = 'running'
        tracked.updatedAt = Date.now()

        const tempFiles: string[] = []
        try {
            for (let i = 0; i < images.length; i++) {
                const img = images[i]
                const ext = imageExtFromMime(img.mimeType)
                const imgPath = join(
                    tmpdir(),
                    `feishu-paseo-img-${Date.now()}-${i}-${randomUUID().slice(0, 8)}.${ext}`,
                )
                await writeFile(imgPath, Buffer.from(img.data, 'base64'))
                tempFiles.push(imgPath)
            }

            let paseoAgentId = tracked.paseoAgentId
            let baselineCount = 0

            if (!paseoAgentId) {
                const resolved = this.resolveProviderAndModel(tracked.model)
                const providerName = resolved.provider || ''
                const modelName = resolved.model
                const providerInfo = providerName
                    ? this.providers.get(providerName)
                    : undefined
                const mode = choosePaseoMode(
                    providerInfo,
                    tracked.access || 'build',
                    this.permissionPolicy,
                    this.parsedCmd.defaultMode,
                )
                const supportedThinking = resolved.matchedInfo?.thinkingLevels
                const effectiveThinking =
                    tracked.thinking &&
                    (!supportedThinking?.length ||
                        supportedThinking.includes(tracked.thinking))
                        ? tracked.thinking
                        : undefined

                // Create a dedicated local workspace titled after the Feishu topic/chat
                // so Paseo's sidebar and workspace header display "<topic>(飞书)" instead
                // of the raw project folder basename.
                let paseoWorkspaceId = ''
                if (tracked.title && tracked.cwd) {
                    try {
                        const wsResult = await this.runJson<unknown>(
                            [
                                'workspace',
                                'create',
                                '--isolation',
                                'local',
                                '--path',
                                tracked.cwd,
                                '--title',
                                tracked.title,
                                '--no-background',
                                '--json',
                            ],
                            15_000,
                        )
                        paseoWorkspaceId =
                            extractWorkspaceIdFromOutput(wsResult)
                    } catch (wsErr) {
                        this.options.logger?.warn?.(
                            'paseo.workspace_create_fallback',
                            {
                                error:
                                    wsErr instanceof Error
                                        ? wsErr.message
                                        : String(wsErr),
                            },
                        )
                    }
                }

                const runArgs = ['run', '--no-wait', '--json']
                if (tracked.title) runArgs.push('--title', tracked.title)
                if (paseoWorkspaceId) {
                    runArgs.push('--workspace', paseoWorkspaceId)
                } else if (tracked.cwd) {
                    runArgs.push('--cwd', tracked.cwd)
                }
                if (providerName) runArgs.push('--provider', providerName)
                if (modelName) runArgs.push('--model', modelName)
                if (effectiveThinking) {
                    runArgs.push('--thinking', effectiveThinking)
                }
                if (mode) runArgs.push('--mode', mode)
                runArgs.push('--label', 'source=feishu-agent-bridge')
                for (const imgPath of tempFiles) {
                    runArgs.push('--image', imgPath)
                }
                runArgs.push(
                    '--',
                    prompt || 'Please analyze the attached image(s).',
                )

                const runResult = await this.runJson<unknown>(runArgs, 60_000)
                paseoAgentId = extractAgentIdFromRunOutput(runResult)
                if (!paseoAgentId) {
                    throw Error(
                        'Paseo `run --no-wait --json` did not return an agent ID',
                    )
                }
                tracked.paseoAgentId = paseoAgentId
                await this.persistSessions()
            } else {
                try {
                    const prevLogs = await this.runJson<{
                        items?: PaseoTimelineItem[]
                    }>(['logs', paseoAgentId, '--json'], 15_000)
                    baselineCount = Array.isArray(prevLogs?.items)
                        ? prevLogs.items.length
                        : 0
                } catch {
                    baselineCount = 0
                }

                const promptPath = join(
                    tmpdir(),
                    `feishu-paseo-prompt-${Date.now()}-${randomUUID().slice(0, 8)}.txt`,
                )
                await writeFile(
                    promptPath,
                    prompt || 'Please analyze the attached image(s).',
                    'utf8',
                )
                tempFiles.push(promptPath)

                const sendArgs = [
                    'send',
                    '--no-wait',
                    '--json',
                    '--behavior',
                    'queue',
                    '--prompt-file',
                    promptPath,
                ]
                for (const imgPath of tempFiles) {
                    if (imgPath === promptPath) continue
                    sendArgs.push('--image', imgPath)
                }
                sendArgs.push(paseoAgentId)

                try {
                    await this.runJson<unknown>(sendArgs, 60_000)
                } catch (sendErr) {
                    const sendMsg =
                        sendErr instanceof Error
                            ? sendErr.message
                            : String(sendErr)
                    if (
                        sendMsg.includes('E_NOT_FOUND') ||
                        isNotFoundErrorMessage(sendMsg)
                    ) {
                        this.sessions.delete(sessionId)
                        await this.persistSessions()
                        throw Error(
                            `E_NOT_FOUND: Paseo agent ${paseoAgentId} no longer exists`,
                        )
                    }
                    throw sendErr
                }
            }

            void this.watchTurn(tracked, paseoAgentId, turnState, baselineCount)
            return turnNum
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            turnState.state = 'failed'
            turnState.error = msg
            tracked.status = 'idle'
            tracked.updatedAt = Date.now()
            throw err
        } finally {
            await Promise.all(
                tempFiles.map((f) => rm(f, { force: true }).catch(() => {})),
            )
        }
    }

    private async handlePendingPermissions(
        tracked: TrackedSession,
        paseoAgentId: string,
        pending: NonNullable<PaseoInspectPayload['PendingPermissions']>,
        handledIds: Set<string>,
    ): Promise<void> {
        for (const req of pending) {
            const reqId = String(req?.id ?? req?.requestId ?? '').trim()
            if (!reqId || handledIds.has(reqId)) continue
            handledIds.add(reqId)

            let allow = false
            if (this.permissionPolicy === 'auto-allow') {
                allow = true
            } else if (this.permissionPolicy === 'deny-all') {
                allow = false
            } else {
                const access = tracked.access || 'build'
                if (access === 'build') {
                    allow = true
                } else {
                    const label = [req.toolName, req.tool, req.kind, req.title]
                        .filter(Boolean)
                        .join(' ')
                    allow = !MUTATING_TOOL_HINT.test(label)
                }
            }

            const verb = allow ? 'allow' : 'deny'
            this.options.logger?.info?.('paseo.permission', {
                agentId: paseoAgentId,
                reqId,
                decision: verb,
            })
            await this.runJson(
                ['permit', verb, paseoAgentId, reqId, '--json'],
                10_000,
            ).catch(() => {})
        }
    }

    private async watchTurn(
        tracked: TrackedSession,
        paseoAgentId: string,
        turnState: TurnState,
        baselineCount: number,
    ): Promise<void> {
        const handledPermissions = new Set<string>()
        let sawRunning = false
        let idleTicks = 0
        let consecutiveErrors = 0

        try {
            while (!this.closed && turnState.state === 'pending') {
                if (turnState.cancelled) {
                    turnState.state = 'failed'
                    turnState.error = 'Turn cancelled'
                    return
                }

                let inspect: PaseoInspectPayload
                try {
                    inspect = await this.runJson<PaseoInspectPayload>(
                        ['inspect', paseoAgentId, '--json'],
                        15_000,
                    )
                    consecutiveErrors = 0
                } catch (err) {
                    consecutiveErrors++
                    if (consecutiveErrors >= 5) {
                        throw err
                    }
                    await sleep(this.pollIntervalMs)
                    continue
                }

                if (
                    Array.isArray(inspect.PendingPermissions) &&
                    inspect.PendingPermissions.length > 0
                ) {
                    await this.handlePendingPermissions(
                        tracked,
                        paseoAgentId,
                        inspect.PendingPermissions,
                        handledPermissions,
                    )
                }

                const status = String(
                    inspect.Status ?? inspect.status ?? '',
                ).toLowerCase()

                let latestText = ''
                let latestError = ''
                try {
                    const logPayload = await this.runJson<{
                        items?: PaseoTimelineItem[]
                    }>(['logs', paseoAgentId, '--json'], 15_000)
                    const items = Array.isArray(logPayload?.items)
                        ? logPayload.items
                        : []
                    const extracted = extractTurnAssistantText(
                        items,
                        baselineCount,
                    )
                    latestText = extracted.text
                    latestError = extracted.error || ''
                    if (latestText) {
                        turnState.chunks = [latestText]
                    }
                } catch {}

                if (
                    status === 'running' ||
                    status === 'initializing' ||
                    status === 'busy'
                ) {
                    sawRunning = true
                    idleTicks = 0
                } else if (status === 'error' || status === 'failed') {
                    if (latestText) {
                        turnState.chunks = [latestText]
                        turnState.state = 'done'
                    } else {
                        turnState.state = 'failed'
                        turnState.error =
                            latestError || 'Paseo agent reported an error'
                    }
                    return
                } else if (status === 'closed' || status === 'archived') {
                    if (latestText) {
                        turnState.chunks = [latestText]
                        turnState.state = 'done'
                    } else {
                        turnState.state = 'failed'
                        turnState.error = latestError || `Paseo agent ${status}`
                    }
                    return
                } else if (status === 'idle') {
                    idleTicks++
                    // Finalize immediately once we observed the turn running or received output/error;
                    // otherwise allow a short startup grace window before settling on empty output.
                    if (
                        sawRunning ||
                        latestText ||
                        latestError ||
                        idleTicks >= 8
                    ) {
                        if (!latestText && latestError) {
                            turnState.state = 'failed'
                            turnState.error = latestError
                        } else {
                            turnState.chunks = latestText ? [latestText] : []
                            turnState.state = 'done'
                        }
                        return
                    }
                }

                await sleep(this.pollIntervalMs)
            }
        } catch (err) {
            if (turnState.state === 'pending') {
                turnState.state = 'failed'
                turnState.error =
                    err instanceof Error ? err.message : String(err)
            }
        } finally {
            tracked.status = 'idle'
            tracked.updatedAt = Date.now()
        }
    }

    async pollReply(sessionId: string, turn: number): Promise<AgentReply> {
        const tracked = this.sessions.get(sessionId)
        if (!tracked) {
            return {
                state: 'failed',
                text: '',
                error: `E_NOT_FOUND: unknown Paseo session ${sessionId}`,
            }
        }
        const t = tracked.turns.get(turn)
        if (!t) {
            return {
                state: 'failed',
                text: '',
                error: `E_NOT_FOUND: unknown turn ${turn} for Paseo session ${sessionId}`,
            }
        }
        return {
            state: t.state,
            text: t.chunks.join(''),
            ...(t.error ? { error: t.error } : {}),
        }
    }
}
