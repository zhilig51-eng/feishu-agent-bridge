import { afterEach, describe, expect, it } from 'bun:test'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findPaseoCliCandidates } from '../src/agent-discovery'
import { detectLocalAgents } from '../src/control-server'
import {
    PaseoBackend,
    extractAgentIdFromRunOutput,
    extractTurnAssistantText,
    getPaseoStatus,
    isPaseoCommand,
    parsePaseoCommand,
    splitProviderModelRef,
} from '../src/paseo-backend'

const tempDirs: string[] = []

afterEach(async () => {
    while (tempDirs.length) {
        const d = tempDirs.pop()!
        await rm(d, { recursive: true, force: true }).catch(() => {})
    }
})

async function createMockPaseoCli(dir: string): Promise<{
    binPath: string
    statePath: string
}> {
    const statePath = join(dir, 'mock-paseo-state.json')
    const binPath = join(dir, 'paseo')

    const script = `#!/usr/bin/env bun
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs'

const statePath = process.env.MOCK_PASEO_STATE!
const callsPath = statePath + '.calls.jsonl'
function loadState() {
    try {
        return JSON.parse(readFileSync(statePath, 'utf8'))
    } catch {
        return {
            nextId: 1,
            agents: {},
        }
    }
}
function saveState(s) {
    const tmp = statePath + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp'
    writeFileSync(tmp, JSON.stringify(s, null, 2))
    renameSync(tmp, statePath)
}

const rawArgs = process.argv.slice(2)
const args = []
let host = ''
let home = ''
for (let i = 0; i < rawArgs.length; i++) {
    if (rawArgs[i] === '--host' && rawArgs[i + 1]) {
        host = rawArgs[++i]
        continue
    }
    if (rawArgs[i] === '--home' && rawArgs[i + 1]) {
        home = rawArgs[++i]
        continue
    }
    args.push(rawArgs[i])
}

appendFileSync(callsPath, JSON.stringify({
    args,
    host,
    home,
    envSawAgentId: Boolean(process.env.PASEO_AGENT_ID),
    envSawWorkspaceId: Boolean(process.env.PASEO_WORKSPACE_ID),
    envSawAgentCwd: Boolean(process.env.PASEO_AGENT_CWD),
}) + '\\n')
const state = loadState()

const cmd = args[0]

if (cmd === 'status') {
    console.log(JSON.stringify({
        localDaemon: 'running',
        serverId: 'srv_mock_paseo',
        daemonVersion: '0.22.4',
        listen: host || '127.0.0.1:6767',
        providers: [
            { provider: 'antigravity', available: true },
            { provider: 'opencode', available: true },
            { provider: 'claude', available: false },
        ],
    }))
    process.exit(0)
}

if (cmd === 'provider' && args[1] === 'ls') {
    console.log(JSON.stringify([
        {
            provider: 'antigravity',
            label: 'Antigravity',
            status: 'available',
            enabled: 'Enabled',
            defaultMode: 'full-access',
            modes: 'Default, Accept edits, Auto, Plan, Full access',
        },
        {
            provider: 'opencode',
            label: 'OpenCode',
            status: 'available',
            enabled: 'Enabled',
            defaultMode: 'default',
            modes: 'Build, Plan',
        },
        {
            provider: 'claude',
            label: 'Claude',
            status: 'unavailable',
            enabled: 'Disabled',
            defaultMode: 'auto',
            modes: '',
        },
    ]))
    process.exit(0)
}

if (cmd === 'provider' && args[1] === 'models') {
    const prov = args[2]
    if (prov === 'antigravity') {
        console.log(JSON.stringify([
            {
                model: 'Gemini Neon',
                id: 'gemini-4-neon',
                thinkingOptionIds: ['low', 'medium', 'high', 'xhigh'],
                defaultThinkingOptionId: 'high',
            },
        ]))
    } else if (prov === 'opencode') {
        console.log(JSON.stringify([
            {
                model: 'Nested Slash Model',
                id: 'google-ai-plan/gemini-4-neon',
                thinkingOptionIds: ['low', 'high'],
                defaultThinkingOptionId: 'low',
            },
        ]))
    } else {
        console.log('[]')
    }
    process.exit(0)
}

if (cmd === 'ls') {
    const rows = Object.values(state.agents).map((a) => ({
        id: a.id,
        name: a.title,
        provider: a.provider + (a.model ? '/' + a.model : ''),
        thinking: a.thinking || null,
        status: a.status,
        cwd: a.cwd,
        archivedAt: null,
    }))
    console.log(JSON.stringify(rows))
    process.exit(0)
}

if (cmd === 'workspace' && args[1] === 'create') {
    let wsPath = ''
    let wsTitle = ''
    for (let i = 2; i < args.length; i++) {
        if (args[i] === '--path' && args[i + 1]) wsPath = args[++i]
        else if (args[i] === '--title' && args[i + 1]) wsTitle = args[++i]
    }
    state.workspaces = state.workspaces || {}
    const wsId = 'wks_mock_' + (Object.keys(state.workspaces).length + 1)
    state.workspaces[wsId] = { workspaceId: wsId, path: wsPath, title: wsTitle }
    saveState(state)
    console.log(JSON.stringify({ workspaceId: wsId, title: wsTitle, path: wsPath }))
    process.exit(0)
}

if (cmd === 'run') {
    let title = ''
    let cwd = ''
    let workspaceId = ''
    let provider = ''
    let model = ''
    let thinking = ''
    let mode = ''
    const images = []
    let prompt = ''
    for (let i = 1; i < args.length; i++) {
        const a = args[i]
        if (a === '--title') title = args[++i]
        else if (a === '--cwd') cwd = args[++i]
        else if (a === '--workspace') workspaceId = args[++i]
        else if (a === '--provider') provider = args[++i]
        else if (a === '--model') model = args[++i]
        else if (a === '--thinking') thinking = args[++i]
        else if (a === '--mode') mode = args[++i]
        else if (a === '--image') {
            const p = args[++i]
            images.push(readFileSync(p).toString('base64'))
        } else if (a === '--label') {
            i++
        } else if (a === '--') {
            prompt = args.slice(i + 1).join(' ')
            break
        } else if (!a.startsWith('-')) {
            prompt = a
        }
    }
    const id = 'paseo-agent-' + state.nextId++
    const needsPerm = prompt.includes('NEED_PERM')
    state.agents[id] = {
        id,
        title,
        cwd,
        workspaceId,
        provider,
        model,
        thinking,
        mode,
        status: 'running',
        inspectPolls: 0,
        pendingPermissions: needsPerm
            ? [{ id: 'perm-1', toolName: 'bash', kind: 'execute' }]
            : [],
        permissionDecisions: [],
        items: [{ type: 'user_message', text: prompt }],
        replyToEmit:
            'Paseo reply: ' +
            prompt +
            (images.length ? ' [images:' + images.length + ']' : '') +
            ' [mode:' +
            mode +
            ']',
    }
    saveState(state)
    console.log(JSON.stringify({ agentId: id, status: 'running' }))
    process.exit(0)
}

if (cmd === 'send') {
    let prompt = ''
    const images = []
    let id = ''
    for (let i = 1; i < args.length; i++) {
        const a = args[i]
        if (a === '--prompt-file') {
            prompt = readFileSync(args[++i], 'utf8')
        } else if (a === '--prompt') {
            prompt = args[++i]
        } else if (a === '--behavior') {
            i++
        } else if (a === '--image') {
            images.push(readFileSync(args[++i]).toString('base64'))
        } else if (!a.startsWith('-')) {
            if (!id) id = a
            else prompt = a
        }
    }
    const agent = state.agents[id]
    if (!agent) {
        console.error('Unknown agent ' + id)
        process.exit(1)
    }
    agent.status = 'running'
    agent.inspectPolls = 0
    agent.items.push({ type: 'user_message', text: prompt })
    agent.replyToEmit =
        'Follow-up: ' +
        prompt +
        (images.length ? ' [images:' + images.length + ']' : '')
    saveState(state)
    console.log(JSON.stringify({ ok: true, agentId: id }))
    process.exit(0)
}

if (cmd === 'inspect') {
    const id = args[1]
    const agent = state.agents[id]
    if (!agent) {
        console.log(JSON.stringify({
            error: {
                code: 'AGENT_NOT_FOUND',
                message: 'Agent not found: ' + id,
            },
        }))
        process.exit(1)
    }
    if (agent.status === 'running') {
        agent.inspectPolls++
        if (agent.pendingPermissions.length === 0 && agent.inspectPolls >= 2) {
            agent.status = 'idle'
            if (agent.replyToEmit) {
                agent.items.push({
                    type: 'assistant_message',
                    text: agent.replyToEmit,
                })
                agent.replyToEmit = ''
            }
        }
    }
    saveState(state)
    console.log(JSON.stringify({
        Id: agent.id,
        Name: agent.title,
        Provider: agent.provider,
        Model: agent.model,
        Thinking: agent.thinking || null,
        Status: agent.status,
        Mode: agent.mode,
        Cwd: agent.cwd,
        LastUsage: {
            InputTokens: 1200,
            OutputTokens: 350,
            CachedTokens: 5000,
        },
        PendingPermissions: agent.pendingPermissions,
    }))
    process.exit(0)
}

if (cmd === 'logs') {
    const id = args[1]
    const agent = state.agents[id]
    console.log(JSON.stringify({
        agentId: id,
        items: agent ? agent.items : [],
    }))
    process.exit(0)
}

if (cmd === 'permit') {
    const decision = args[1]
    const id = args[2]
    const reqId = args[3]
    const agent = state.agents[id]
    if (agent) {
        agent.permissionDecisions.push({ reqId, decision })
        agent.pendingPermissions = agent.pendingPermissions.filter(
            (p) => p.id !== reqId,
        )
    }
    saveState(state)
    console.log(JSON.stringify({ ok: true }))
    process.exit(0)
}

if (cmd === 'agent' && args[1] === 'update') {
    const id = args[2]
    const agent = state.agents[id]
    for (let i = 3; i < args.length; i++) {
        if (args[i] === '--thinking' && args[i + 1]) {
            if (agent) agent.thinking = args[++i]
        }
    }
    saveState(state)
    console.log(JSON.stringify({ ok: true }))
    process.exit(0)
}

if (cmd === 'stop') {
    const id = args[1]
    const agent = state.agents[id]
    if (agent) agent.status = 'idle'
    saveState(state)
    console.log(JSON.stringify({ ok: true }))
    process.exit(0)
}

saveState(state)
console.error('Unhandled mock paseo command: ' + args.join(' '))
process.exit(1)
`

    await writeFile(binPath, script, 'utf8')
    await chmod(binPath, 0o755)
    return { binPath, statePath }
}

async function waitForReply(
    backend: PaseoBackend,
    sessionId: string,
    turn: number,
) {
    for (let i = 0; i < 60; i++) {
        const reply = await backend.pollReply(sessionId, turn)
        if (reply.state !== 'pending') return reply
        await new Promise((r) => setTimeout(r, 20))
    }
    throw Error('Timed out waiting for Paseo reply')
}

describe('PaseoBackend', () => {
    it('detects and parses Paseo commands across platforms and flags', () => {
        expect(isPaseoCommand(['paseo'])).toBe(true)
        expect(isPaseoCommand(['paseo', '--host', '10.0.0.2:6767'])).toBe(true)
        expect(
            isPaseoCommand([
                '/Applications/Paseo.app/Contents/Resources/bin/paseo',
            ]),
        ).toBe(true)
        expect(
            isPaseoCommand([
                'C:\\Program Files\\Paseo\\resources\\bin\\paseo.cmd',
            ]),
        ).toBe(true)
        expect(isPaseoCommand(['opencode', 'acp'])).toBe(false)
        expect(isPaseoCommand(['dsh', '--profile', 'acp'])).toBe(false)

        expect(
            parsePaseoCommand([
                'paseo',
                '--host',
                '10.0.0.2:6767',
                '--home=/tmp/paseo',
                '--provider',
                'opencode/google-ai-plan/gemini-4-neon',
                '--mode',
                'plan',
            ]),
        ).toEqual({
            binary: 'paseo',
            host: '10.0.0.2:6767',
            home: '/tmp/paseo',
            defaultProvider: 'opencode',
            defaultModel: 'google-ai-plan/gemini-4-neon',
            defaultMode: 'plan',
        })

        expect(
            splitProviderModelRef('opencode/google-ai-plan/gemini-4-neon'),
        ).toEqual({
            provider: 'opencode',
            model: 'google-ai-plan/gemini-4-neon',
        })
        expect(extractAgentIdFromRunOutput({ agentId: 'a1' })).toBe('a1')
        expect(extractAgentIdFromRunOutput({ id: 'a2' })).toBe('a2')
        expect(extractAgentIdFromRunOutput({ agent: { id: 'a3' } })).toBe('a3')
    })

    it('extracts only assistant messages from the current turn', () => {
        const items = [
            { type: 'user_message', text: 'turn 1' },
            { type: 'assistant_message', text: 'old reply' },
            { type: 'user_message', text: 'turn 2' },
            { type: 'reasoning', text: 'thinking...' },
            { type: 'assistant_message', text: 'part A' },
            { type: 'assistant_message', text: 'part B' },
        ]
        expect(extractTurnAssistantText(items, 2)).toEqual({
            text: 'part A\n\npart B',
        })
    })

    it('discovers macOS and Windows Paseo bundled CLI candidates', async () => {
        const mac = await findPaseoCliCandidates({
            platform: 'darwin',
            home: '/Users/tester',
            env: {},
        })
        expect(mac).toContain(
            '/Applications/Paseo.app/Contents/Resources/bin/paseo',
        )

        const win = await findPaseoCliCandidates({
            platform: 'win32',
            home: 'C:\\Users\\tester',
            env: {
                LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
                ProgramFiles: 'C:\\Program Files',
            },
        })
        const winNorm = win.map((p) => p.replace(/\\/g, '/'))
        expect(winNorm).toContain(
            'C:/Users/tester/AppData/Local/Programs/Paseo/resources/bin/paseo.cmd',
        )
        expect(winNorm).toContain(
            'C:/Program Files/Paseo/resources/bin/paseo.cmd',
        )

        const agents = await detectLocalAgents()
        const paseoPreset = agents.find((a) => a.id === 'paseo')
        expect(paseoPreset).toBeDefined()
        expect(paseoPreset?.command).toBe('paseo')
    })

    it('runs full session lifecycle, image upload, permissions, thinking update, usage, and restart persistence', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'feishu-paseo-test-'))
        tempDirs.push(dir)
        const dataDir = join(dir, 'data')
        const { binPath, statePath } = await createMockPaseoCli(dir)

        const prevAgentEnv = process.env.PASEO_AGENT_ID
        process.env.PASEO_AGENT_ID = 'should-not-leak-parent-agent'

        try {
            const status = await getPaseoStatus(
                [binPath, '--host', '127.0.0.1:6767'],
                { MOCK_PASEO_STATE: statePath },
            )
            expect(status.installed).toBe(true)
            expect(status.daemonRunning).toBe(true)
            expect(status.daemonVersion).toBe('0.22.4')
            expect(status.availableProviders).toEqual([
                'antigravity',
                'opencode',
            ])

            const backend = new PaseoBackend({
                command: [binPath, '--host', '127.0.0.1:6767'],
                env: { MOCK_PASEO_STATE: statePath },
                resolveWorkspacePath: () => dir,
                defaultCwd: dir,
                dataDir,
                permissionPolicy: 'by-access',
                pollIntervalMs: 15,
            })

            await backend.ensureConnected()
            const models = await backend.models.list()
            expect(models.map((m) => m.ref)).toEqual([
                'antigravity/gemini-4-neon',
                'opencode/google-ai-plan/gemini-4-neon',
            ])
            expect(
                await backend.models.getThinkingLevels?.(
                    'antigravity/gemini-4-neon',
                ),
            ).toEqual(['low', 'medium', 'high', 'xhigh'])

            // Create pending session and switch model in-place before first prompt
            const session = await backend.createSession({
                workspaceId: 'ws-1',
                title: '需求讨论 (飞书)',
                access: 'build',
                thinkingLevel: 'high',
            })
            await backend.setModel(
                session.id,
                'opencode/google-ai-plan/gemini-4-neon',
            )

            // First turn triggers `paseo run` with image + pending permission auto-allow
            const turn1 = await backend.sendImages(
                session.id,
                'NEED_PERM inspect image',
                [
                    {
                        mimeType: 'image/png',
                        data: Buffer.from('fake-png-bytes').toString('base64'),
                    },
                ],
            )
            const reply1 = await waitForReply(backend, session.id, turn1)
            expect(reply1.state).toBe('done')
            expect(reply1.text).toContain(
                'Paseo reply: NEED_PERM inspect image',
            )
            expect(reply1.text).toContain('[images:1]')

            // Update thinking level on live Paseo agent
            await backend.setThinking(session.id, 'low')

            // Usage & status
            const usage = await backend.getUsage(session.id)
            expect(usage?.totalTokens).toBe(1550)
            expect(usage?.contextTokens).toBe(1200)
            const liveStatus = await backend.getStatus(session.id)
            expect(liveStatus?.status).toBe('idle')
            expect(liveStatus?.thinkingLevel).toBe('low')

            await backend.close()

            // Re-instantiate backend to verify persisted sessionId -> paseoAgentId mapping
            const backend2 = new PaseoBackend({
                command: [binPath, '--host', '127.0.0.1:6767'],
                env: { MOCK_PASEO_STATE: statePath },
                resolveWorkspacePath: () => dir,
                defaultCwd: dir,
                dataDir,
                permissionPolicy: 'by-access',
                pollIntervalMs: 15,
            })
            await backend2.ensureConnected()
            const turn2 = await backend2.sendMessage(
                session.id,
                'second turn after restart',
            )
            const reply2 = await waitForReply(backend2, session.id, turn2)
            expect(reply2.state).toBe('done')
            expect(reply2.text).toBe('Follow-up: second turn after restart')
            await backend2.close()

            const state = JSON.parse(await readFile(statePath, 'utf8'))
            const calls = (await readFile(statePath + '.calls.jsonl', 'utf8'))
                .trim()
                .split('\n')
                .map((l) => JSON.parse(l))
            expect(Object.keys(state.agents)).toEqual(['paseo-agent-1'])
            expect(state.agents['paseo-agent-1'].title).toBe('需求讨论 (飞书)')
            expect(state.agents['paseo-agent-1'].workspaceId).toBe('wks_mock_1')
            expect(state.workspaces['wks_mock_1'].title).toBe('需求讨论 (飞书)')
            expect(state.agents['paseo-agent-1'].provider).toBe('opencode')
            expect(state.agents['paseo-agent-1'].model).toBe(
                'google-ai-plan/gemini-4-neon',
            )
            expect(state.agents['paseo-agent-1'].thinking).toBe('low')
            expect(state.agents['paseo-agent-1'].permissionDecisions).toEqual([
                { reqId: 'perm-1', decision: 'allow' },
            ])
            expect(
                calls.every(
                    (c: any) =>
                        c.envSawAgentId === false &&
                        c.envSawWorkspaceId === false &&
                        c.envSawAgentCwd === false,
                ),
            ).toBe(true)
            expect(calls.every((c: any) => c.host === '127.0.0.1:6767')).toBe(
                true,
            )
        } finally {
            if (prevAgentEnv === undefined) delete process.env.PASEO_AGENT_ID
            else process.env.PASEO_AGENT_ID = prevAgentEnv
        }
    })

    it('throws E_NOT_FOUND for stale cross-channel sessions and gracefully resolves/falls back stale models', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'feishu-paseo-stale-'))
        tempDirs.push(dir)
        const dataDir = join(dir, 'data')
        const { binPath, statePath } = await createMockPaseoCli(dir)

        const prevWs = process.env.PASEO_WORKSPACE_ID
        const prevCwd = process.env.PASEO_AGENT_CWD
        process.env.PASEO_WORKSPACE_ID = 'wks_parent_leak'
        process.env.PASEO_AGENT_CWD = '/tmp/wrong'

        try {
            const backend = new PaseoBackend({
                command: [binPath],
                env: { MOCK_PASEO_STATE: statePath },
                resolveWorkspacePath: () => dir,
                defaultCwd: dir,
                dataDir,
                pollIntervalMs: 15,
            })
            await backend.ensureConnected()

            // Stale DeepSeek Harness session ID must throw E_NOT_FOUND so feishu-core self-heals
            let errMsg = ''
            try {
                await backend.sendMessage(
                    'session-dbc637fd-1cc5-4e97-8b51-0c133dbd44a8',
                    'hello',
                )
            } catch (err) {
                errMsg = err instanceof Error ? err.message : String(err)
            }
            expect(errMsg).toContain('E_NOT_FOUND')

            // Stale OpenCode bare model ID ('google-ai-plan/gemini-4-neon') should match opencode's model id
            const s1 = await backend.createSession({
                workspaceId: 'ws-1',
                title: '跨渠道模型匹配 (飞书)',
                access: 'build',
                model: 'google-ai-plan/gemini-4-neon',
                thinkingLevel: 'xhigh', // unsupported by opencode model (only low/high) -> omitted cleanly
            })
            const t1 = await backend.sendMessage(s1.id, 'ping matched')
            const r1 = await waitForReply(backend, s1.id, t1)
            expect(r1.state).toBe('done')

            // Completely unknown provider/model from another channel should fall back to defaultModelRef
            const s2 = await backend.createSession({
                workspaceId: 'ws-1',
                title: '未知模型回退 (飞书)',
                access: 'build',
                model: 'deepseek-legacy/v4-pro',
            })
            const t2 = await backend.sendMessage(s2.id, 'ping fallback')
            const r2 = await waitForReply(backend, s2.id, t2)
            expect(r2.state).toBe('done')

            await backend.close()

            const state = JSON.parse(await readFile(statePath, 'utf8'))
            expect(state.agents['paseo-agent-1'].provider).toBe('opencode')
            expect(state.agents['paseo-agent-1'].model).toBe(
                'google-ai-plan/gemini-4-neon',
            )
            expect(state.agents['paseo-agent-1'].thinking).toBe('')
            expect(state.agents['paseo-agent-2'].provider).toBe('antigravity')
            expect(state.agents['paseo-agent-2'].model).toBe('gemini-4-neon')
        } finally {
            if (prevWs === undefined) delete process.env.PASEO_WORKSPACE_ID
            else process.env.PASEO_WORKSPACE_ID = prevWs
            if (prevCwd === undefined) delete process.env.PASEO_AGENT_CWD
            else process.env.PASEO_AGENT_CWD = prevCwd
        }
    })
})
