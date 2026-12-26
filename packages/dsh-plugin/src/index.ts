import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const name = 'feishu-agent-bridge-acp'
export const inject = {
    agents: { required: true },
    llm: { required: true },
    workspaceRegistry: { required: true },
    sessionTitle: { required: false },
    permissionPresets: { required: false },
    agentDefaultModel: { required: false },
    sessionPersistence: { required: false },
}

export const DSH_BRIDGE_DISCOVERY_FILENAME = 'feishu-agent-bridge-acp.json'
const PLUGIN_VERSION = '0.1.11'
const MAX_LINE_BYTES = 16 * 1024 * 1024

export interface DshBridgeDiscovery {
    host: string
    port: number
    token: string
    pid: number
    version: string
    startedAt: number
}

interface ModelSelection {
    provider: string
    model: string
    reasoningEffort?: string
}

interface DshSession {
    id: string
    header?: { cwd?: string }
}

interface DshAgentModelControl {
    select?(selection: ModelSelection): void
    current?: ModelSelection
}

interface DshAgent {
    id: string
    session: DshSession
    ctx: DshContext
    status?: string
    options?: { provider?: string; model?: string; reasoningEffort?: string }
    model?: DshAgentModelControl
    followup(message: unknown): void
    cancel(cause: { kind: string }): void
}

interface DshAgentHandle {
    agent: DshAgent
    dispose(): Promise<void>
}

interface DshWorkspace {
    id: string
    path: string
    title: string
    attachSession(sessionId: string): Promise<void>
}

export interface DshContext {
    agents: {
        create(options: {
            sessionId: string
            meta?: { cwd?: string }
            agentOptions?: {
                provider?: string
                model?: string
                reasoningEffort?: string
            }
            setup?: (agentCtx: DshContext) => void | Promise<void>
        }): Promise<DshAgentHandle>
        resume(options: {
            resumeSessionId: string
            agentOptions?: {
                provider?: string
                model?: string
                reasoningEffort?: string
            }
            setup?: (agentCtx: DshContext) => void | Promise<void>
        }): Promise<DshAgentHandle>
        get(id: string): DshAgent | undefined
    }
    llm: {
        listProviders(): { id: string; name: string }[]
        listModels(provider: string): Promise<
            readonly {
                provider: string
                id: string
                name: string
                description?: string
            }[]
        >
        resolveModel?(
            provider: string,
            model: string,
        ): Promise<{
            reasoning?: {
                efforts: readonly {
                    id: string
                    name: string
                    description?: string
                }[]
                defaultEffort?: string
            }
        }>
    }
    workspaceRegistry: {
        create(path: string, title?: string): Promise<DshWorkspace>
        resolveByPath(path: string): Promise<DshWorkspace | undefined>
        archiveSession?(sessionId: string): Promise<void>
    }
    sessionTitle?: {
        rename(session: DshSession, title: string): unknown
    }
    permissionPresets?: {
        names?: readonly string[]
        set(session: DshSession, name: string): void
    }
    agentDefaultModel?: {
        currentSelection(): ModelSelection | undefined
    }
    get?(key: string): any
    parallel?(event: string, ...args: any[]): Promise<void>
    on(event: string, listener: (...args: any[]) => any): () => void
    effect(callback: () => void | (() => void | Promise<void>)): void
}

function getOptionalService<K extends keyof DshContext>(
    ctx: DshContext,
    key: K,
): DshContext[K] | undefined {
    try {
        if (typeof ctx.get === 'function') {
            return ctx.get(String(key)) as DshContext[K] | undefined
        }
        return ctx[key]
    } catch {
        return undefined
    }
}

export interface ApplyOptions {
    dshHome?: string
    discoveryPath?: string
}

function defaultDshHome(): string {
    return (process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh')
}

function deepFreeze<T>(value: T): T {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value)
        for (const v of Object.values(value as Record<string, unknown>)) {
            deepFreeze(v)
        }
    }
    return value
}

function safeTokenEqual(provided: string, expected: string): boolean {
    const a = Buffer.from(provided, 'utf8')
    const b = Buffer.from(expected, 'utf8')
    if (a.length !== b.length) return false
    return timingSafeEqual(a, b)
}

function encodeModelRef(provider: string, model: string): string {
    return JSON.stringify([provider, model])
}

function decodeModelRef(
    raw: string,
): { provider: string; model: string } | null {
    const trimmed = String(raw || '').trim()
    if (!trimmed) return null
    try {
        const parsed = JSON.parse(trimmed)
        if (
            Array.isArray(parsed) &&
            parsed.length === 2 &&
            typeof parsed[0] === 'string' &&
            typeof parsed[1] === 'string' &&
            parsed[0] &&
            parsed[1]
        ) {
            return { provider: parsed[0], model: parsed[1] }
        }
    } catch {}
    const slash = trimmed.indexOf('/')
    if (slash > 0 && slash < trimmed.length - 1) {
        return {
            provider: trimmed.slice(0, slash),
            model: trimmed.slice(slash + 1),
        }
    }
    return null
}

function inferToolKind(toolName: string): string {
    const lower = String(toolName || '').toLowerCase()
    if (
        lower.includes('read') ||
        lower.includes('grep') ||
        lower.includes('glob') ||
        lower.includes('search') ||
        lower.includes('list')
    ) {
        return 'read'
    }
    if (
        lower.includes('bash') ||
        lower.includes('pwsh') ||
        lower.includes('shell') ||
        lower.includes('exec') ||
        lower.includes('run')
    ) {
        return 'execute'
    }
    if (
        lower.includes('edit') ||
        lower.includes('write') ||
        lower.includes('replace') ||
        lower.includes('patch')
    ) {
        return 'edit'
    }
    if (lower.includes('delete') || lower.includes('remove')) return 'delete'
    return 'other'
}

function extractTextFromBlocks(blocks: unknown): string {
    if (!Array.isArray(blocks)) return ''
    const parts: string[] = []
    for (const block of blocks) {
        if (!block || typeof block !== 'object') continue
        const rec = block as Record<string, unknown>
        if (rec.type === 'text' && typeof rec.text === 'string' && rec.text) {
            parts.push(rec.text)
        }
    }
    return parts.join('\n')
}

function extractAssistantText(message: any): string {
    const content = message?.content
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content
        .filter(
            (b: any) => b && b.type === 'text' && typeof b.text === 'string',
        )
        .map((b: any) => b.text)
        .join('')
}

async function writeDiscoveryAtomically(
    filePath: string,
    payload: DshBridgeDiscovery,
): Promise<void> {
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
    const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    await writeFile(tmp, JSON.stringify(payload, null, 2) + '\n', {
        encoding: 'utf8',
        mode: 0o600,
    })
    await rename(tmp, filePath)
}

interface ManagedSessionState {
    selection: { current?: ModelSelection }
    activeConn?: ClientConnection
    activePermissionPolicy?: 'by-access' | 'auto-allow' | 'deny-all'
}

interface PendingClientRpc {
    resolve: (result: any) => void
    reject: (err: Error) => void
    timer?: ReturnType<typeof setTimeout>
}

class ClientConnection {
    authenticated = false
    private buffer = ''
    private closed = false
    private nextReqId = 1
    private readonly pending = new Map<number, PendingClientRpc>()

    constructor(
        readonly socket: Socket,
        private readonly token: string,
        private readonly onRequest: (
            conn: ClientConnection,
            id: number | string,
            method: string,
            params: any,
        ) => Promise<void>,
        private readonly onNotify: (
            conn: ClientConnection,
            method: string,
            params: any,
        ) => void,
        private readonly onClose: (conn: ClientConnection) => void,
    ) {
        socket.setEncoding('utf8')
        socket.on('data', (chunk: string) => {
            if (this.closed) return
            this.buffer += chunk
            if (this.buffer.length > MAX_LINE_BYTES) {
                this.close()
                return
            }
            let idx = this.buffer.indexOf('\n')
            while (idx !== -1) {
                const line = this.buffer.slice(0, idx).trim()
                this.buffer = this.buffer.slice(idx + 1)
                if (line) this.handleLine(line)
                if (this.closed) return
                idx = this.buffer.indexOf('\n')
            }
        })
        socket.on('error', () => this.close())
        socket.on('close', () => this.close())
    }

    send(payload: object): void {
        if (this.closed || this.socket.destroyed || !this.socket.writable) {
            return
        }
        try {
            this.socket.write(JSON.stringify(payload) + '\n')
        } catch {}
    }

    sendResult(id: number | string, result: unknown): void {
        this.send({ jsonrpc: '2.0', id, result })
    }

    sendError(
        id: number | string,
        code: number,
        message: string,
        data?: unknown,
    ): void {
        this.send({
            jsonrpc: '2.0',
            id,
            error: {
                code,
                message,
                ...(data !== undefined ? { data } : {}),
            },
        })
    }

    sendNotification(method: string, params: object): void {
        this.send({ jsonrpc: '2.0', method, params })
    }

    requestClient(
        method: string,
        params: object,
        timeoutMs = 15000,
    ): Promise<any> {
        if (this.closed || !this.authenticated) {
            return Promise.reject(Error('Bridge connection closed'))
        }
        const id = this.nextReqId++
        return new Promise((resolve, reject) => {
            const entry: PendingClientRpc = { resolve, reject }
            if (timeoutMs > 0) {
                entry.timer = setTimeout(() => {
                    this.pending.delete(id)
                    reject(Error(`Client RPC "${method}" timed out`))
                }, timeoutMs)
            }
            this.pending.set(id, entry)
            this.send({ jsonrpc: '2.0', id, method, params })
        })
    }

    private handleLine(line: string): void {
        let msg: any
        try {
            msg = JSON.parse(line)
        } catch {
            this.close()
            return
        }
        if (!msg || typeof msg !== 'object') {
            this.close()
            return
        }

        // Response from bridge client to our server->client request (e.g. session/request_permission)
        if (
            this.authenticated &&
            typeof msg.id === 'number' &&
            msg.method === undefined &&
            this.pending.has(msg.id)
        ) {
            const rpc = this.pending.get(msg.id)!
            this.pending.delete(msg.id)
            if (rpc.timer) clearTimeout(rpc.timer)
            if (msg.error) {
                rpc.reject(
                    Error(String(msg.error?.message || 'Client RPC error')),
                )
            } else {
                rpc.resolve(msg.result)
            }
            return
        }

        if (typeof msg.method !== 'string') {
            this.close()
            return
        }

        // Mandatory first-frame authentication before any ACP method
        if (!this.authenticated) {
            if (
                msg.method === 'bridge/auth' &&
                msg.id !== undefined &&
                typeof msg.params?.token === 'string' &&
                safeTokenEqual(msg.params.token, this.token)
            ) {
                this.authenticated = true
                this.sendResult(msg.id, { ok: true, version: PLUGIN_VERSION })
                return
            }
            if (msg.id !== undefined) {
                this.sendError(msg.id, -32001, 'Unauthorized')
            }
            this.close()
            return
        }

        if (msg.id !== undefined) {
            void this.onRequest(this, msg.id, msg.method, msg.params).catch(
                (err: unknown) => {
                    this.sendError(
                        msg.id,
                        -32000,
                        err instanceof Error ? err.message : String(err),
                    )
                },
            )
            return
        }

        this.onNotify(this, msg.method, msg.params)
    }

    close(): void {
        if (this.closed) return
        this.closed = true
        for (const [id, rpc] of this.pending) {
            this.pending.delete(id)
            if (rpc.timer) clearTimeout(rpc.timer)
            rpc.reject(Error('Bridge client disconnected'))
        }
        try {
            this.socket.destroy()
        } catch {}
        this.onClose(this)
    }
}

export function apply(ctx: DshContext, options: ApplyOptions = {}): void {
    const dshHome = options.dshHome || defaultDshHome()
    const discoveryPath =
        options.discoveryPath || join(dshHome, DSH_BRIDGE_DISCOVERY_FILENAME)
    const token = randomBytes(32).toString('hex')
    const connections = new Set<ClientConnection>()
    const managedSessions = new Map<string, ManagedSessionState>()
    const ownedHandles = new Map<string, DshAgentHandle>()
    let server: Server | null = null

    async function buildConfigOptions(
        selection?: ModelSelection,
    ): Promise<object[]> {
        const providers = ctx.llm.listProviders()
        const groups: {
            group: string
            name: string
            options: { value: string; name: string; description?: string }[]
        }[] = []
        let firstRef = ''

        for (const prov of providers) {
            let models: readonly {
                provider: string
                id: string
                name: string
                description?: string
            }[] = []
            try {
                models = await ctx.llm.listModels(prov.id)
            } catch {
                continue
            }
            if (!models.length) continue
            const opts = models.map((m) => {
                const value = encodeModelRef(prov.id, m.id)
                if (!firstRef) firstRef = value
                return {
                    value,
                    name: m.name || m.id,
                    ...(m.description ? { description: m.description } : {}),
                }
            })
            groups.push({
                group: prov.id,
                name: prov.name || prov.id,
                options: opts,
            })
        }

        const effectiveSel =
            selection ||
            getOptionalService(ctx, 'agentDefaultModel')?.currentSelection()
        const currentModelRef =
            effectiveSel?.provider && effectiveSel?.model
                ? encodeModelRef(effectiveSel.provider, effectiveSel.model)
                : firstRef

        const configOptions: object[] = []
        if (groups.length) {
            configOptions.push({
                id: 'model',
                name: 'Model',
                category: 'model',
                type: 'select',
                currentValue: currentModelRef,
                options: groups,
            })
        }

        const resolvedRoute =
            decodeModelRef(currentModelRef) ||
            (effectiveSel?.provider && effectiveSel?.model
                ? { provider: effectiveSel.provider, model: effectiveSel.model }
                : null)
        if (resolvedRoute && typeof ctx.llm.resolveModel === 'function') {
            try {
                const resolved = await ctx.llm.resolveModel(
                    resolvedRoute.provider,
                    resolvedRoute.model,
                )
                const efforts = resolved?.reasoning?.efforts
                if (Array.isArray(efforts) && efforts.length) {
                    const currentEffort =
                        effectiveSel?.reasoningEffort ||
                        resolved.reasoning?.defaultEffort ||
                        efforts[0]?.id ||
                        ''
                    configOptions.push({
                        id: 'reasoning_effort',
                        name: 'Reasoning effort',
                        category: 'thought_level',
                        type: 'select',
                        currentValue: currentEffort,
                        options: efforts.map((e) => ({
                            value: e.id,
                            name: e.name || e.id,
                            ...(e.description
                                ? { description: e.description }
                                : {}),
                        })),
                    })
                }
            } catch {}
        }

        return configOptions
    }

    function ensureManagedState(sessionId: string): ManagedSessionState {
        let state = managedSessions.get(sessionId)
        if (!state) {
            const def = getOptionalService(
                ctx,
                'agentDefaultModel',
            )?.currentSelection()
            state = {
                selection: {
                    current: def ? { ...def } : undefined,
                },
            }
            managedSessions.set(sessionId, state)
        }
        return state
    }

    function applyModelSelection(
        agent: DshAgent | undefined,
        sel: ModelSelection | undefined,
    ): boolean {
        if (!agent || !sel?.provider || !sel?.model) return false
        if (typeof agent.model?.select === 'function') {
            agent.model.select({
                provider: sel.provider,
                model: sel.model,
                ...(sel.reasoningEffort
                    ? { reasoningEffort: sel.reasoningEffort }
                    : {}),
            })
            return true
        }
        return false
    }

    function installSessionHooks(
        agentCtx: DshContext,
        sessionId: string,
    ): void {
        const state = ensureManagedState(sessionId)

        // Legacy fallback for older DeepSeek Harness builds without agent.model.select().
        // Newer DSH fixes provider/model/reasoningEffort during step preparation via
        // agent.model.select() and throws if agent/request proposes a different value.
        agentCtx.on('agent/request', async (_payload: any, next: () => any) => {
            const base = await next()
            const liveAgent = ctx.agents.get(sessionId)
            if (typeof liveAgent?.model?.select === 'function') {
                return base
            }
            const sel = state.selection.current
            if (!sel) return base
            const nextCfg = {
                ...base,
                provider: sel.provider,
                model: sel.model,
            }
            if (sel.reasoningEffort) {
                nextCfg.reasoningEffort = sel.reasoningEffort
            } else {
                delete nextCfg.reasoningEffort
            }
            return nextCfg
        })

        // Route tool approval requests to Feishu bridge when a bridge prompt is active;
        // otherwise delegate to Desktop UI's native approval dialog.
        agentCtx.on(
            'approval/request',
            async (req: any, next: () => Promise<string>) => {
                const conn = state.activeConn
                if (!conn || !conn.authenticated) {
                    return next()
                }
                const toolName = String(req?.toolName || 'tool')
                const kind = inferToolKind(toolName)
                try {
                    const res = await conn.requestClient(
                        'session/request_permission',
                        {
                            sessionId,
                            toolCall: {
                                toolCallId: String(req?.callId || randomUUID()),
                                title: req?.reason
                                    ? `${toolName}: ${req.reason}`
                                    : toolName,
                                kind,
                                status: 'pending',
                            },
                            options: [
                                {
                                    optionId: 'allow_once',
                                    kind: 'allow_once',
                                    name: 'Allow once',
                                },
                                {
                                    optionId: 'reject_once',
                                    kind: 'reject_once',
                                    name: 'Reject once',
                                },
                            ],
                        },
                    )
                    const outcome = res?.outcome
                    if (
                        outcome?.outcome === 'selected' &&
                        String(outcome?.optionId || '').startsWith('allow')
                    ) {
                        return 'allowed-once'
                    }
                    if (outcome?.outcome === 'cancelled') {
                        return 'cancelled'
                    }
                    return 'rejected'
                } catch {
                    return 'rejected'
                }
            },
        )
    }

    async function attachToWorkspace(
        cwd: string,
        sessionId: string,
    ): Promise<void> {
        if (!cwd) return
        try {
            const ws = await ctx.workspaceRegistry.create(cwd)
            await ws.attachSession(sessionId)
        } catch {}
    }

    async function resolveDefaultSelection(
        preferred?: ModelSelection,
    ): Promise<ModelSelection | undefined> {
        const providers = ctx.llm.listProviders()
        const providerIds = new Set(providers.map((p) => p.id))
        const candidates = [
            preferred,
            getOptionalService(ctx, 'agentDefaultModel')?.currentSelection(),
        ]
        for (const cand of candidates) {
            if (
                cand?.provider &&
                cand?.model &&
                (providerIds.size === 0 || providerIds.has(cand.provider))
            ) {
                return { ...cand }
            }
        }
        for (const prov of providers) {
            try {
                const models = await ctx.llm.listModels(prov.id)
                if (models.length && models[0]?.id) {
                    return { provider: prov.id, model: models[0].id }
                }
            } catch {}
        }
        return candidates.find((c) => c?.provider && c?.model)
    }

    async function resolveOrResumeAgent(
        sessionId: string,
        cwd?: string,
    ): Promise<DshAgent> {
        const existing = ctx.agents.get(sessionId)
        if (existing) {
            if (!managedSessions.has(sessionId)) {
                installSessionHooks(existing.ctx, sessionId)
            }
            if (cwd) await attachToWorkspace(cwd, sessionId)
            return existing
        }
        const state = ensureManagedState(sessionId)
        const def = await resolveDefaultSelection(state.selection.current)
        if (def && !state.selection.current) {
            state.selection.current = { ...def }
        }
        const handle = await ctx.agents.resume({
            resumeSessionId: sessionId,
            ...(def?.provider && def?.model
                ? {
                      agentOptions: {
                          provider: def.provider,
                          model: def.model,
                          ...(def.reasoningEffort
                              ? { reasoningEffort: def.reasoningEffort }
                              : {}),
                      },
                  }
                : {}),
            setup: (agentCtx) => {
                installSessionHooks(agentCtx, sessionId)
            },
        })
        ownedHandles.set(sessionId, handle)
        applyModelSelection(handle.agent, state.selection.current)
        const targetCwd = cwd || handle.agent.session.header?.cwd || ''
        if (targetCwd) await attachToWorkspace(targetCwd, sessionId)
        return handle.agent
    }

    async function runPrompt(
        conn: ClientConnection,
        sessionId: string,
        text: string,
    ): Promise<{ stopReason: string }> {
        let agent: DshAgent
        try {
            agent = await resolveOrResumeAgent(sessionId)
        } catch {
            throw Error(`E_NOT_FOUND: unknown session ${sessionId}`)
        }
        const state = ensureManagedState(sessionId)
        state.activeConn = conn

        const msg = deepFreeze({
            id: randomUUID(),
            role: 'user' as const,
            content: [{ type: 'text' as const, text }],
            source: { kind: 'user' as const },
        })

        return new Promise<{ stopReason: string }>(
            (resolveTurn, rejectTurn) => {
                let emittedChunks = false
                let fallbackAssistantText = ''
                let settled = false
                let offEvent: (() => void) | null = null
                let offDisposed: (() => void) | null = null

                const cleanup = () => {
                    if (state.activeConn === conn) {
                        state.activeConn = undefined
                    }
                    try {
                        offEvent?.()
                    } catch {}
                    try {
                        offDisposed?.()
                    } catch {}
                    offEvent = null
                    offDisposed = null
                }

                const finishResolve = (stopReason: string) => {
                    if (settled) return
                    settled = true
                    if (!emittedChunks && fallbackAssistantText) {
                        conn.sendNotification('session/update', {
                            sessionId,
                            update: {
                                sessionUpdate: 'agent_message_chunk',
                                content: {
                                    type: 'text',
                                    text: fallbackAssistantText,
                                },
                            },
                        })
                    }
                    cleanup()
                    resolveTurn({ stopReason })
                }

                const finishReject = (err: Error) => {
                    if (settled) return
                    settled = true
                    cleanup()
                    rejectTurn(err)
                }

                offEvent = ctx.on(
                    'session/event',
                    (session: any, event: any) => {
                        if (settled || session?.id !== sessionId || !event)
                            return
                        if (event.type === 'assistant/chunk') {
                            const chunk = event.data?.chunk
                            if (
                                chunk?.type === 'text-delta' &&
                                typeof chunk.text === 'string' &&
                                chunk.text
                            ) {
                                emittedChunks = true
                                conn.sendNotification('session/update', {
                                    sessionId,
                                    update: {
                                        sessionUpdate: 'agent_message_chunk',
                                        content: {
                                            type: 'text',
                                            text: chunk.text,
                                        },
                                    },
                                })
                            }
                            return
                        }
                        if (event.type === 'assistant/message') {
                            const assembled = extractAssistantText(
                                event.data?.message,
                            )
                            if (assembled) fallbackAssistantText = assembled
                            return
                        }
                        if (event.type === 'turn/end') {
                            const reason = event.data?.reason
                            const kind = String(reason?.kind || 'completed')
                            if (kind === 'aborted') {
                                finishResolve('cancelled')
                            } else if (kind === 'error') {
                                const errMsg = String(
                                    reason?.error?.message ||
                                        reason?.error?.code ||
                                        'Turn failed',
                                )
                                finishReject(Error(errMsg))
                            } else {
                                finishResolve('end_turn')
                            }
                        }
                    },
                )

                offDisposed = ctx.on('agent/disposed', (payload: any) => {
                    if (payload?.agent?.id === sessionId) {
                        finishReject(Error('Agent session disposed'))
                    }
                })

                try {
                    applyModelSelection(agent, state.selection.current)
                    agent.followup(msg)
                } catch (err) {
                    finishReject(
                        err instanceof Error ? err : Error(String(err)),
                    )
                }
            },
        )
    }

    async function handleRequest(
        conn: ClientConnection,
        id: number | string,
        method: string,
        params: any,
    ): Promise<void> {
        if (method === 'initialize') {
            const configOptions = await buildConfigOptions()
            conn.sendResult(id, {
                protocolVersion: 1,
                agentInfo: {
                    name: 'deepseek-harness-desktop-acp',
                    version: PLUGIN_VERSION,
                },
                agentCapabilities: {
                    loadSession: true,
                    promptCapabilities: {
                        image: false,
                        audio: false,
                        embeddedContext: false,
                    },
                    sessionCapabilities: {
                        resume: {},
                        list: {},
                        close: {},
                    },
                },
                configOptions,
                authMethods: [],
            })
            return
        }

        if (method === 'session/new') {
            const cwd = String(params?.cwd || process.cwd()).trim()
            const title =
                typeof params?.title === 'string' ? params.title.trim() : ''
            const access = String(params?.access || 'build')
            const sessionId = `session-${randomUUID()}`
            const def = await resolveDefaultSelection()
            const state = ensureManagedState(sessionId)
            if (def) state.selection.current = { ...def }

            const handle = await ctx.agents.create({
                sessionId,
                meta: { cwd },
                ...(def?.provider && def?.model
                    ? {
                          agentOptions: {
                              provider: def.provider,
                              model: def.model,
                              ...(def.reasoningEffort
                                  ? { reasoningEffort: def.reasoningEffort }
                                  : {}),
                          },
                      }
                    : {}),
                setup: (agentCtx) => {
                    installSessionHooks(agentCtx, sessionId)
                },
            })
            ownedHandles.set(sessionId, handle)
            applyModelSelection(handle.agent, state.selection.current)
            await attachToWorkspace(cwd, sessionId)

            const sessionTitle = getOptionalService(ctx, 'sessionTitle')
            if (title && sessionTitle) {
                try {
                    sessionTitle.rename(handle.agent.session, title)
                    await ctx.parallel?.('session/flush', handle.agent.session)
                } catch {}
            }
            const permissionPresets = getOptionalService(
                ctx,
                'permissionPresets',
            )
            if (access === 'read' && permissionPresets) {
                try {
                    if (
                        !permissionPresets.names ||
                        permissionPresets.names.includes('read-only')
                    ) {
                        permissionPresets.set(handle.agent.session, 'read-only')
                    }
                } catch {}
            }

            const configOptions = await buildConfigOptions(
                state.selection.current,
            )
            conn.sendResult(id, {
                sessionId,
                configOptions,
            })
            return
        }

        if (method === 'session/load' || method === 'session/resume') {
            const sessionId = String(params?.sessionId || '').trim()
            if (!sessionId) {
                conn.sendError(id, -32602, 'sessionId is required')
                return
            }
            const cwd =
                typeof params?.cwd === 'string' ? params.cwd.trim() : undefined
            await resolveOrResumeAgent(sessionId, cwd)
            const state = ensureManagedState(sessionId)
            const configOptions = await buildConfigOptions(
                state.selection.current,
            )
            conn.sendResult(id, {
                sessionId,
                configOptions,
            })
            return
        }

        if (method === 'session/set_title') {
            const sessionId = String(params?.sessionId || '').trim()
            const title = String(params?.title || '').trim()
            let agent: DshAgent
            try {
                agent = await resolveOrResumeAgent(sessionId)
            } catch {
                conn.sendError(id, -32602, `Unknown session ${sessionId}`)
                return
            }
            const sessionTitle = getOptionalService(ctx, 'sessionTitle')
            if (title && sessionTitle) {
                try {
                    sessionTitle.rename(agent.session, title)
                    await ctx.parallel?.('session/flush', agent.session)
                } catch {}
            }
            conn.sendResult(id, { ok: true })
            return
        }

        if (method === 'session/set_config_option') {
            const sessionId = String(params?.sessionId || '').trim()
            const configId = String(params?.configId || '').trim()
            const value = String(params?.value || '').trim()
            let agent: DshAgent
            try {
                agent = await resolveOrResumeAgent(sessionId)
            } catch {
                conn.sendError(id, -32602, `Unknown session ${sessionId}`)
                return
            }
            const state = ensureManagedState(sessionId)
            const current: ModelSelection = state.selection.current ||
                getOptionalService(
                    ctx,
                    'agentDefaultModel',
                )?.currentSelection() || {
                    provider: agent.options?.provider || '',
                    model: agent.options?.model || '',
                }

            if (configId === 'model') {
                const decoded = decodeModelRef(value)
                if (!decoded) {
                    conn.sendError(id, -32602, `Invalid model ref: ${value}`)
                    return
                }
                state.selection.current = {
                    ...current,
                    provider: decoded.provider,
                    model: decoded.model,
                }
                applyModelSelection(agent, state.selection.current)
            } else if (
                configId === 'reasoning_effort' ||
                configId === 'thinking' ||
                configId === 'effort'
            ) {
                state.selection.current = {
                    ...current,
                    reasoningEffort:
                        value && value !== 'default' ? value : undefined,
                }
                applyModelSelection(agent, state.selection.current)
            } else if (configId === 'mode') {
                const permissionPresets = getOptionalService(
                    ctx,
                    'permissionPresets',
                )
                if (permissionPresets) {
                    const preset =
                        value === 'plan' ? 'read-only' : 'workspace-write'
                    try {
                        permissionPresets.set(agent.session, preset)
                    } catch {}
                }
            }

            const configOptions = await buildConfigOptions(
                state.selection.current,
            )
            conn.sendResult(id, { configOptions })
            return
        }

        if (method === 'session/prompt') {
            const sessionId = String(params?.sessionId || '').trim()
            const text = extractTextFromBlocks(params?.prompt)
            const result = await runPrompt(conn, sessionId, text)
            conn.sendResult(id, result)
            return
        }

        conn.sendError(id, -32601, `Unknown method: ${method}`)
    }

    function handleNotify(
        _conn: ClientConnection,
        method: string,
        params: any,
    ): void {
        if (method === 'session/cancel') {
            const sessionId = String(params?.sessionId || '').trim()
            const agent = ctx.agents.get(sessionId)
            if (agent) {
                try {
                    agent.cancel({ kind: 'user' })
                } catch {}
            }
        }
    }

    ctx.effect(() => {
        const srv = createServer((socket) => {
            const conn = new ClientConnection(
                socket,
                token,
                handleRequest,
                handleNotify,
                (closedConn) => {
                    connections.delete(closedConn)
                    for (const state of managedSessions.values()) {
                        if (state.activeConn === closedConn) {
                            state.activeConn = undefined
                        }
                    }
                },
            )
            connections.add(conn)
        })
        server = srv

        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address()
            if (!addr || typeof addr === 'string') return
            const discovery: DshBridgeDiscovery = {
                host: '127.0.0.1',
                port: addr.port,
                token,
                pid: process.pid,
                version: PLUGIN_VERSION,
                startedAt: Date.now(),
            }
            void writeDiscoveryAtomically(discoveryPath, discovery).catch(
                () => {},
            )
        })

        return async () => {
            for (const conn of [...connections]) {
                conn.close()
            }
            connections.clear()
            if (server) {
                const closing = server
                server = null
                await new Promise<void>((resolveClose) => {
                    closing.close(() => resolveClose())
                })
            }
            await rm(discoveryPath, { force: true }).catch(() => {})
            ownedHandles.clear()
            managedSessions.clear()
        }
    })
}

export default { name, inject, apply }
