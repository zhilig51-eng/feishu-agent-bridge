import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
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
}

interface TrackedSession extends AgentSession {
    cwd: string
    activeTurn?: TurnState
    turns: Map<number, TurnState>
    nextTurn: number
}

const MUTATING_TOOL_KINDS = new Set([
    'edit',
    'delete',
    'move',
    'execute',
    'write',
    'other',
])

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

function parseAdvertisedModels(payload: any): {
    models: AgentModelInfo[]
    defaultModel: string
} {
    const rawList =
        payload?.models?.availableModels ||
        payload?.availableModels ||
        payload?.models ||
        []
    const models: AgentModelInfo[] = []
    if (Array.isArray(rawList)) {
        for (const item of rawList) {
            if (!item) continue
            if (typeof item === 'string') {
                models.push({ ref: item, name: item, label: item })
                continue
            }
            const ref = String(item.modelId || item.id || item.ref || '').trim()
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
    const defaultModel = String(
        payload?.models?.currentModelId ||
            payload?.currentModelId ||
            models[0]?.ref ||
            '',
    ).trim()
    return { models, defaultModel }
}

export class AcpBackend implements AgentBackend {
    private child: ChildProcessWithoutNullStreams | null = null
    private initPromise: Promise<void> | null = null
    private nextRpcId = 1
    private readonly pending = new Map<number, PendingRpc>()
    private readonly sessions = new Map<string, TrackedSession>()
    private stdoutBuffer = ''
    private stderrTail: string[] = []
    private closed = false
    private supportsImages = false
    private advertisedModels: AgentModelInfo[] = []
    private defaultModelRef = ''

    readonly models: AgentModelCatalog

    constructor(private readonly options: AcpBackendOptions) {
        if (!options.command.length || !options.command[0]) {
            throw Error('AcpBackend requires a non-empty command array.')
        }
        this.models = {
            list: async () => [...this.advertisedModels],
            getDefault: async () => this.defaultModelRef,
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

    async ensureConnected(): Promise<void> {
        if (this.closed) {
            throw Error('AcpBackend has been closed.')
        }
        if (this.child && !this.child.killed && this.child.exitCode === null) {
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

    private async spawnAndInitialize(): Promise<void> {
        const [bin, ...args] = this.options.command
        const child = spawn(bin, args, {
            cwd: this.options.defaultCwd,
            env: {
                ...process.env,
                ...(this.options.env || {}),
            },
            stdio: ['pipe', 'pipe', 'pipe'],
        })
        this.child = child
        this.stdoutBuffer = ''
        this.stderrTail = []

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
                this.options.logger?.debug?.('[acp stderr]', { line: trimmed })
            }
        })

        const onExit = (reason: string) => {
            if (this.child === child) {
                this.child = null
                this.initPromise = null
            }
            const detail = this.stderrTail.slice(-3).join(' | ')
            const err = Error(detail ? `${reason}: ${detail}` : reason)
            for (const [id, rpc] of this.pending) {
                this.pending.delete(id)
                if (rpc.timer) clearTimeout(rpc.timer)
                rpc.reject(err)
            }
            for (const sess of this.sessions.values()) {
                if (sess.activeTurn && sess.activeTurn.state === 'pending') {
                    sess.activeTurn.state = 'failed'
                    sess.activeTurn.error = err.message
                    sess.status = 'error'
                }
            }
        }

        child.once('error', (err) => {
            onExit(`ACP process error: ${err.message}`)
        })
        child.once('exit', (code, signal) => {
            onExit(
                `ACP process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
            )
        })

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
        const parsed = parseAdvertisedModels(initRes)
        if (parsed.models.length) {
            this.advertisedModels = parsed.models
        }
        if (parsed.defaultModel) {
            this.defaultModelRef = parsed.defaultModel
        }
    }

    private writeJson(payload: object): void {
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
                const errMsg =
                    typeof msg.error?.message === 'string'
                        ? msg.error.message
                        : JSON.stringify(msg.error)
                rpc.reject(Error(errMsg))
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
            kind === 'agent_message_chunk' ||
            kind === 'agent_message' ||
            kind === 'message_chunk'
        ) {
            const text = extractTextFromContent(update.content ?? update.text)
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
            createdAt: s.createdAt,
            updatedAt: s.updatedAt,
        }))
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
        const res = await this.rpcRequest(
            'session/new',
            {
                cwd,
                mcpServers: this.options.mcpServers || [],
            },
            this.options.handshakeTimeoutMs ?? 30000,
        )
        const id = String(res?.sessionId || '').trim()
        if (!id) {
            throw Error('ACP session/new did not return a sessionId')
        }
        const advertised = parseAdvertisedModels(res)
        if (advertised.models.length) {
            this.advertisedModels = advertised.models
        }
        if (advertised.defaultModel && !this.defaultModelRef) {
            this.defaultModelRef = advertised.defaultModel
        }

        const now = Date.now()
        const tracked: TrackedSession = {
            id,
            title: args.title,
            workspaceId: args.workspaceId,
            cwd,
            access: args.access,
            model:
                args.model || advertised.defaultModel || this.defaultModelRef,
            status: 'idle',
            createdAt: now,
            updatedAt: now,
            turns: new Map(),
            nextTurn: 1,
        }
        this.sessions.set(id, tracked)

        if (args.model && args.model !== advertised.defaultModel) {
            await this.setModel(id, args.model).catch(() => {})
        }

        return {
            id: tracked.id,
            title: tracked.title,
            workspaceId: tracked.workspaceId,
            model: tracked.model,
            access: tracked.access,
            status: tracked.status,
            createdAt: tracked.createdAt,
            updatedAt: tracked.updatedAt,
        }
    }

    private async submitPrompt(
        sessionId: string,
        prompt: string,
        images: ChatImage[] = [],
    ): Promise<number> {
        await this.ensureConnected()
        const session = this.sessions.get(sessionId)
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
            .then((res) => {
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
                        turnState.chunks.push(res.output)
                    }
                    turnState.state = 'done'
                }
                session.status = 'idle'
                session.updatedAt = Date.now()
            })
            .catch((err: unknown) => {
                turnState.state = 'failed'
                turnState.error = turnState.cancelled
                    ? ''
                    : err instanceof Error
                      ? err.message
                      : String(err)
                session.status = 'idle'
                session.updatedAt = Date.now()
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
        }
        session.status = 'stopping'
        session.updatedAt = Date.now()
        if (this.child && !this.child.killed) {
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
        const session = this.sessions.get(sessionId)
        if (!session) {
            throw Error(`E_NOT_FOUND: unknown ACP session ${sessionId}`)
        }
        await this.rpcRequest(
            'session/set_model',
            { sessionId, modelId: modelRef },
            this.options.handshakeTimeoutMs ?? 15000,
        )
        session.model = modelRef
        session.updatedAt = Date.now()
    }

    async close(): Promise<void> {
        this.closed = true
        const child = this.child
        this.child = null
        this.initPromise = null
        for (const [id, rpc] of this.pending) {
            this.pending.delete(id)
            if (rpc.timer) clearTimeout(rpc.timer)
            rpc.reject(Error('AcpBackend closed'))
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
