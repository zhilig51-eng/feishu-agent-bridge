import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    apply,
    DSH_BRIDGE_DISCOVERY_FILENAME,
    type DshBridgeDiscovery,
    type DshContext,
} from '../src/index'

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
    while (cleanups.length) {
        await cleanups.pop()!()
    }
})

function createMockDshContext(opts: { strictModelSelect?: boolean } = {}) {
    const strictModelSelect = opts.strictModelSelect !== false
    const listeners = new Map<string, Set<(...args: any[]) => any>>()
    const agentHooks = new Map<string, Map<string, (...args: any[]) => any>>()
    const agents = new Map<string, any>()
    const workspaces = new Map<
        string,
        { id: string; path: string; title: string; sessionIds: string[] }
    >()
    const titles = new Map<string, string>()
    const presets = new Map<string, string>()
    let teardown: (() => void | Promise<void>) | null = null

    const emit = (event: string, ...args: any[]) => {
        for (const fn of [...(listeners.get(event) || [])]) {
            fn(...args)
        }
    }

    const makeAgentCtx = (sessionId: string): DshContext => {
        const hooks = new Map<string, (...args: any[]) => any>()
        agentHooks.set(sessionId, hooks)
        return {
            ...ctx,
            on(event: string, fn: (...args: any[]) => any) {
                hooks.set(event, fn)
                return () => hooks.delete(event)
            },
        }
    }

    const ctx: DshContext = {
        agents: {
            async create(opts) {
                const session = {
                    id: opts.sessionId,
                    header: { cwd: opts.meta?.cwd },
                }
                const agentCtx = makeAgentCtx(opts.sessionId)
                await opts.setup?.(agentCtx)
                let fixedSelection: {
                    provider: string
                    model: string
                    reasoningEffort?: string
                } = {
                    provider:
                        opts.agentOptions?.provider || 'deepseek-official',
                    model: opts.agentOptions?.model || 'deepseek-v4-flash',
                    ...(opts.agentOptions?.reasoningEffort
                        ? {
                              reasoningEffort:
                                  opts.agentOptions.reasoningEffort,
                          }
                        : {}),
                }
                const agent = {
                    id: opts.sessionId,
                    session,
                    ctx: agentCtx,
                    options: opts.agentOptions,
                    ...(strictModelSelect
                        ? {
                              model: {
                                  select(nextSel: {
                                      provider: string
                                      model: string
                                      reasoningEffort?: string
                                  }) {
                                      fixedSelection = {
                                          provider: nextSel.provider,
                                          model: nextSel.model,
                                          ...(nextSel.reasoningEffort
                                              ? {
                                                    reasoningEffort:
                                                        nextSel.reasoningEffort,
                                                }
                                              : {}),
                                      }
                                  },
                              },
                          }
                        : {}),
                    followup(msg: any) {
                        const text = msg?.content?.[0]?.text || ''
                        const hooks = agentHooks.get(opts.sessionId)
                        void (async () => {
                            const prepared = { ...fixedSelection }
                            const reqHook = hooks?.get('agent/request')
                            const cfg = reqHook
                                ? await reqHook({}, async () => ({
                                      ...prepared,
                                  }))
                                : { ...prepared }

                            if (
                                strictModelSelect &&
                                (cfg.provider !== prepared.provider ||
                                    cfg.model !== prepared.model ||
                                    cfg.reasoningEffort !==
                                        prepared.reasoningEffort)
                            ) {
                                emit('session/event', session, {
                                    type: 'turn/end',
                                    data: {
                                        reason: {
                                            kind: 'error',
                                            error: {
                                                message: `agent/request proposed reasoning effort "${cfg.reasoningEffort ?? 'adapter default'}" after step preparation fixed "${prepared.reasoningEffort ?? 'adapter default'}"; use agent.model.select() before step preparation`,
                                            },
                                        },
                                    },
                                })
                                return
                            }

                            if (text === '[NEED_APPROVAL]') {
                                const approvalHook =
                                    hooks?.get('approval/request')
                                const outcome = approvalHook
                                    ? await approvalHook(
                                          {
                                              toolName: 'edit',
                                              callId: 'call_1',
                                              reason: 'Edit README.md',
                                          },
                                          async () => 'unavailable',
                                      )
                                    : 'unavailable'
                                emit('session/event', session, {
                                    type: 'assistant/chunk',
                                    data: {
                                        chunk: {
                                            type: 'text-delta',
                                            text: `approval=${outcome}`,
                                        },
                                    },
                                })
                                emit('session/event', session, {
                                    type: 'turn/end',
                                    data: { reason: { kind: 'completed' } },
                                })
                                return
                            }

                            emit('session/event', session, {
                                type: 'assistant/chunk',
                                data: {
                                    chunk: {
                                        type: 'text-delta',
                                        text: `reply[${cfg.provider}/${cfg.model}#${cfg.reasoningEffort || 'default'}]: `,
                                    },
                                },
                            })
                            emit('session/event', session, {
                                type: 'assistant/chunk',
                                data: {
                                    chunk: { type: 'text-delta', text },
                                },
                            })
                            emit('session/event', session, {
                                type: 'turn/end',
                                data: { reason: { kind: 'completed' } },
                            })
                        })()
                    },
                    cancel() {
                        emit('session/event', session, {
                            type: 'turn/end',
                            data: { reason: { kind: 'aborted' } },
                        })
                    },
                }
                agents.set(opts.sessionId, agent)
                return {
                    agent,
                    dispose: async () => {
                        agents.delete(opts.sessionId)
                    },
                }
            },
            async resume(opts) {
                return ctx.agents.create({
                    sessionId: opts.resumeSessionId,
                    meta: { cwd: '/tmp/resumed' },
                    setup: opts.setup,
                })
            },
            get(id) {
                return agents.get(id)
            },
        },
        llm: {
            listProviders() {
                return [
                    { id: 'deepseek-official', name: 'DeepSeek API' },
                    { id: 'deepseek-account', name: 'DeepSeek Account' },
                ]
            },
            async listModels(provider) {
                return [
                    {
                        provider,
                        id: 'deepseek-v4-flash',
                        name: 'DeepSeek-V4.1-Flash',
                    },
                    {
                        provider,
                        id: 'deepseek-v4-pro',
                        name: 'DeepSeek-V4-Pro',
                    },
                ]
            },
            async resolveModel() {
                return {
                    reasoning: {
                        defaultEffort: 'high',
                        efforts: [
                            { id: 'off', name: 'Off' },
                            { id: 'low', name: 'Low' },
                            { id: 'high', name: 'High' },
                            { id: 'max', name: 'Max' },
                        ],
                    },
                }
            },
        },
        workspaceRegistry: {
            async create(path) {
                let ws = workspaces.get(path)
                if (!ws) {
                    ws = {
                        id: `ws_${workspaces.size + 1}`,
                        path,
                        title: path.split('/').pop() || 'ws',
                        sessionIds: [],
                    }
                    workspaces.set(path, ws)
                }
                return {
                    id: ws.id,
                    path: ws.path,
                    title: ws.title,
                    async attachSession(sid: string) {
                        if (!ws!.sessionIds.includes(sid)) {
                            ws!.sessionIds.unshift(sid)
                        }
                    },
                }
            },
            async resolveByPath(path) {
                const ws = workspaces.get(path)
                if (!ws) return undefined
                return {
                    id: ws.id,
                    path: ws.path,
                    title: ws.title,
                    async attachSession(sid: string) {
                        if (!ws.sessionIds.includes(sid)) {
                            ws.sessionIds.unshift(sid)
                        }
                    },
                }
            },
        },
        sessionTitle: {
            rename(session, title) {
                titles.set(session.id, title)
            },
        },
        permissionPresets: {
            names: ['read-only', 'workspace-write', 'danger-full-access'],
            set(session, preset) {
                presets.set(session.id, preset)
            },
        },
        agentDefaultModel: {
            currentSelection() {
                return {
                    provider: 'deepseek-official',
                    model: 'deepseek-v4-flash',
                    reasoningEffort: 'high',
                }
            },
        },
        on(event, listener) {
            let set = listeners.get(event)
            if (!set) {
                set = new Set()
                listeners.set(event, set)
            }
            set.add(listener)
            return () => set!.delete(listener)
        },
        effect(cb) {
            const dispose = cb()
            if (typeof dispose === 'function') teardown = dispose
        },
    }

    return {
        ctx,
        workspaces,
        titles,
        presets,
        dispose: async () => {
            await teardown?.()
        },
    }
}

class JsonRpcSocketClient {
    private buffer = ''
    private seq = 1
    private readonly pending = new Map<
        number,
        { resolve: (v: any) => void; reject: (e: Error) => void }
    >()
    readonly notifications: any[] = []
    onServerRequest?: (msg: any) => any

    constructor(readonly socket: Socket) {
        socket.setEncoding('utf8')
        socket.on('data', (chunk: string) => {
            this.buffer += chunk
            let idx = this.buffer.indexOf('\n')
            while (idx !== -1) {
                const line = this.buffer.slice(0, idx).trim()
                this.buffer = this.buffer.slice(idx + 1)
                if (line) {
                    const msg = JSON.parse(line)
                    if (
                        typeof msg.id === 'number' &&
                        msg.method === undefined &&
                        this.pending.has(msg.id)
                    ) {
                        const p = this.pending.get(msg.id)!
                        this.pending.delete(msg.id)
                        if (msg.error) p.reject(Error(msg.error.message))
                        else p.resolve(msg.result)
                    } else if (msg.id !== undefined && msg.method) {
                        const result = this.onServerRequest?.(msg)
                        this.socket.write(
                            JSON.stringify({
                                jsonrpc: '2.0',
                                id: msg.id,
                                result,
                            }) + '\n',
                        )
                    } else if (msg.method) {
                        this.notifications.push(msg)
                    }
                }
                idx = this.buffer.indexOf('\n')
            }
        })
    }

    request(method: string, params: object = {}): Promise<any> {
        const id = this.seq++
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject })
            this.socket.write(
                JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n',
            )
        })
    }

    close() {
        this.socket.destroy()
    }
}

async function waitForDiscovery(path: string): Promise<DshBridgeDiscovery> {
    for (let i = 0; i < 50; i++) {
        try {
            return JSON.parse(await readFile(path, 'utf8'))
        } catch {
            await new Promise((r) => setTimeout(r, 20))
        }
    }
    throw Error('Timed out waiting for discovery file')
}

describe('@feishu-agent-bridge/dsh-plugin', () => {
    test('enforces token auth, attaches sessions to workspace, pins title, streams chunks, switches model/thinking, and proxies approvals', async () => {
        const dshHome = await mkdtemp(join(tmpdir(), 'fab-dsh-plugin-'))
        cleanups.push(() => rm(dshHome, { recursive: true, force: true }))

        const mock = createMockDshContext()
        apply(mock.ctx, { dshHome })
        cleanups.push(() => mock.dispose())

        const discovery = await waitForDiscovery(
            join(dshHome, DSH_BRIDGE_DISCOVERY_FILENAME),
        )
        expect(discovery.host).toBe('127.0.0.1')
        expect(discovery.port).toBeGreaterThan(0)

        // 1. Unauthorized client is rejected
        const badSocket = createConnection(discovery.port, discovery.host)
        const badClient = new JsonRpcSocketClient(badSocket)
        cleanups.push(() => badClient.close())
        await expect(badClient.request('initialize', {})).rejects.toThrow(
            'Unauthorized',
        )

        // 2. Authenticated client runs full ACP session lifecycle
        const sock = createConnection(discovery.port, discovery.host)
        const client = new JsonRpcSocketClient(sock)
        cleanups.push(() => client.close())

        const auth = await client.request('bridge/auth', {
            token: discovery.token,
        })
        expect(auth.ok).toBe(true)

        const init = await client.request('initialize', { protocolVersion: 1 })
        expect(init.agentInfo.name).toBe('deepseek-harness-desktop-acp')
        expect(init.configOptions.length).toBe(2)

        const created = await client.request('session/new', {
            cwd: '/tmp/project-a',
            title: '测试话题(飞书)',
            access: 'build',
        })
        expect(created.sessionId).toStartWith('session-')
        // Attached immediately to Desktop workspace sidebar & title pinned!
        expect(mock.workspaces.get('/tmp/project-a')?.sessionIds).toEqual([
            created.sessionId,
        ])
        expect(mock.titles.get(created.sessionId)).toBe('测试话题(飞书)')

        // Switch model + reasoning_effort
        await client.request('session/set_config_option', {
            sessionId: created.sessionId,
            configId: 'model',
            value: JSON.stringify(['deepseek-account', 'deepseek-v4-pro']),
        })
        await client.request('session/set_config_option', {
            sessionId: created.sessionId,
            configId: 'reasoning_effort',
            value: 'max',
        })

        // Prompt streams live chunks via session/update
        const promptRes = await client.request('session/prompt', {
            sessionId: created.sessionId,
            prompt: [{ type: 'text', text: 'hello live desktop' }],
        })
        expect(promptRes.stopReason).toBe('end_turn')
        const streamed = client.notifications
            .map((n) => n.params?.update?.content?.text || '')
            .join('')
        expect(streamed).toBe(
            'reply[deepseek-account/deepseek-v4-pro#max]: hello live desktop',
        )

        // Approval request round-trip
        client.notifications.length = 0
        client.onServerRequest = (req) => {
            expect(req.method).toBe('session/request_permission')
            expect(req.params.toolCall.kind).toBe('edit')
            return {
                outcome: { outcome: 'selected', optionId: 'allow_once' },
            }
        }
        const approvalRes = await client.request('session/prompt', {
            sessionId: created.sessionId,
            prompt: [{ type: 'text', text: '[NEED_APPROVAL]' }],
        })
        expect(approvalRes.stopReason).toBe('end_turn')
        expect(
            client.notifications
                .map((n) => n.params?.update?.content?.text || '')
                .join(''),
        ).toBe('approval=allowed-once')
    })
})
