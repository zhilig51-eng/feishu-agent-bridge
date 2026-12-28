import { afterEach, describe, expect, test } from 'bun:test'
import {
    chmod,
    mkdir,
    mkdtemp,
    readFile,
    rm,
    writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply as applyDshPlugin } from '../../dsh-plugin/src/index'
import { AcpBackend, parseConfigOptions } from '../src/acp-backend'
import {
    buildChildEnvWithBinaryDir,
    findDeepSeekHarnessCliCandidates,
    findExecutable,
    findLatestOpenCodeAppCli,
} from '../src/agent-discovery'
import {
    getDshDesktopPluginStatus,
    installDshDesktopPlugin,
} from '../src/dsh-plugin-installer'

const mockAgentPath = join(import.meta.dir, 'mock-acp-agent.ts')
const activeBackends: AcpBackend[] = []

function createTestAcp(
    permissionPolicy: 'by-access' | 'auto-allow' | 'deny-all' = 'by-access',
): AcpBackend {
    const backend = new AcpBackend({
        command: [process.execPath, 'run', mockAgentPath],
        resolveWorkspacePath: (id) =>
            id === 'ws_demo' ? '/tmp/demo-project' : undefined,
        defaultCwd: process.cwd(),
        permissionPolicy,
    })
    activeBackends.push(backend)
    return backend
}

async function waitForTurn(
    backend: AcpBackend,
    sessionId: string,
    turn: number,
) {
    for (let i = 0; i < 100; i++) {
        const res = await backend.pollReply(sessionId, turn)
        if (res.state !== 'pending') return res
        await new Promise((r) => setTimeout(r, 20))
    }
    throw Error('Timed out waiting for ACP turn')
}

afterEach(async () => {
    while (activeBackends.length) {
        const b = activeBackends.pop()!
        await b.close()
    }
})

describe('AcpBackend (JSON-RPC 2.0 over stdio)', () => {
    test('initializes, creates session with cwd, streams chunks, switches model, and sends images', async () => {
        const acp = createTestAcp()
        await acp.ensureConnected()

        expect(typeof acp.sendImages).toBe('function')
        const models = await acp.models.list()
        expect(models.map((m) => m.ref)).toEqual(['acp-sonnet', 'acp-opus'])
        expect(await acp.models.getDefault()).toBe('acp-sonnet')

        const session = await acp.createSession({
            workspaceId: 'ws_demo',
            title: 'Demo Session',
            access: 'build',
        })
        expect(session.id).toStartWith('acp_sess_')

        const turn1 = await acp.sendMessage(session.id, 'hello acp')
        const reply1 = await waitForTurn(acp, session.id, turn1)
        expect(reply1.state).toBe('done')
        expect(reply1.text).toBe(
            'echo[acp-sonnet@/tmp/demo-project]: hello acp',
        )

        // In-place model switch via session/set_model
        await acp.setModel(session.id, 'acp-opus')
        const turn2 = await acp.sendImages!(session.id, 'inspect screenshot', [
            { mimeType: 'image/png', data: 'iVBORw0KGgo=' },
        ])
        const reply2 = await waitForTurn(acp, session.id, turn2)
        expect(reply2.state).toBe('done')
        expect(reply2.text).toBe(
            'echo[acp-opus@/tmp/demo-project]: inspect screenshot [images=1:image/png]',
        )
    })

    test('enforces read vs build access in session/request_permission', async () => {
        const acp = createTestAcp('by-access')
        const buildSess = await acp.createSession({
            workspaceId: 'ws_demo',
            title: 'Build',
            access: 'build',
        })
        const readSess = await acp.createSession({
            workspaceId: 'ws_demo',
            title: 'Read',
            access: 'read',
        })

        const t1 = await acp.sendMessage(buildSess.id, '[NEED_PERMISSION:edit]')
        const r1 = await waitForTurn(acp, buildSess.id, t1)
        expect(r1.text).toBe('permission:edit=allow_once')

        const t2 = await acp.sendMessage(readSess.id, '[NEED_PERMISSION:edit]')
        const r2 = await waitForTurn(acp, readSess.id, t2)
        expect(r2.text).toBe('permission:edit=reject_once')

        const t3 = await acp.sendMessage(readSess.id, '[NEED_PERMISSION:read]')
        const r3 = await waitForTurn(acp, readSess.id, t3)
        expect(r3.text).toBe('permission:read=allow_once')
    })

    test('cancels an in-flight turn via session/cancel', async () => {
        const acp = createTestAcp()
        const sess = await acp.createSession({
            workspaceId: 'ws_demo',
            title: 'Cancelable',
            access: 'build',
        })
        const turn = await acp.sendMessage(sess.id, '[SLOW]')
        await new Promise((r) => setTimeout(r, 60))
        expect((await acp.getStatus(sess.id))?.busy).toBe(true)

        await acp.stopSession(sess.id)
        const reply = await waitForTurn(acp, sess.id, turn)
        expect(reply.state).toBe('failed')
        expect(reply.error).toBeUndefined()
        expect((await acp.getStatus(sess.id))?.busy).toBe(false)
    })

    test('reports clear errors for missing ACP command or nonexistent workspace', async () => {
        const missingCmd = new AcpBackend({
            command: ['nonexistent-acp-binary-xyz-12345'],
            resolveWorkspacePath: () => undefined,
            defaultCwd: process.cwd(),
        })
        activeBackends.push(missingCmd)
        await expect(missingCmd.ensureConnected()).rejects.toThrow(
            'ACP command not found: "nonexistent-acp-binary-xyz-12345"',
        )

        const badCwd = new AcpBackend({
            command: [process.execPath, 'run', mockAgentPath],
            resolveWorkspacePath: () => undefined,
            defaultCwd: '/path/that/does/not/exist/fab-test',
        })
        activeBackends.push(badCwd)
        await expect(badCwd.ensureConnected()).rejects.toThrow(
            'ACP working directory does not exist',
        )
    })

    test('parseConfigOptions flattens grouped model select options and reasoning_effort (DeepSeek Harness shape)', () => {
        const parsed = parseConfigOptions({
            configOptions: [
                {
                    id: 'model',
                    name: 'Model',
                    category: 'model',
                    type: 'select',
                    currentValue: '["deepseek-official","deepseek-v4-flash"]',
                    options: [
                        {
                            group: 'deepseek-official',
                            name: 'DeepSeek API',
                            options: [
                                {
                                    value: '["deepseek-official","deepseek-v4-flash"]',
                                    name: 'deepseek-v4-flash',
                                },
                                {
                                    value: '["deepseek-official","deepseek-v4-pro"]',
                                    name: 'DeepSeek-V4-Pro',
                                },
                            ],
                        },
                        {
                            group: 'deepseek-account',
                            name: 'DeepSeek Account',
                            options: [
                                {
                                    value: '["deepseek-account","deepseek-v4-pro"]',
                                    name: 'DeepSeek-V4-Pro',
                                },
                            ],
                        },
                    ],
                },
                {
                    id: 'reasoning_effort',
                    name: 'Reasoning effort',
                    category: 'thought_level',
                    type: 'select',
                    currentValue: 'high',
                    options: [
                        { value: 'off', name: 'Off' },
                        { value: 'low', name: 'Low' },
                        { value: 'high', name: 'High' },
                        { value: 'max', name: 'Max' },
                    ],
                },
            ],
        })

        expect(parsed.modelConfigId).toBe('model')
        expect(parsed.thinkingConfigId).toBe('reasoning_effort')
        expect(parsed.defaultModel).toBe(
            '["deepseek-official","deepseek-v4-flash"]',
        )
        expect(parsed.defaultThinking).toBe('high')
        expect(parsed.thinkingLevels).toEqual(['off', 'low', 'high', 'max'])
        expect(parsed.models).toEqual([
            {
                ref: '["deepseek-official","deepseek-v4-flash"]',
                id: '["deepseek-official","deepseek-v4-flash"]',
                name: 'deepseek-v4-flash',
                label: 'deepseek-v4-flash',
                provider: 'DeepSeek API',
                thinkingLevels: ['off', 'low', 'high', 'max'],
                defaultThinking: 'high',
            },
            {
                ref: '["deepseek-official","deepseek-v4-pro"]',
                id: '["deepseek-official","deepseek-v4-pro"]',
                name: 'DeepSeek-V4-Pro',
                label: 'DeepSeek-V4-Pro',
                provider: 'DeepSeek API',
                thinkingLevels: ['off', 'low', 'high', 'max'],
                defaultThinking: 'high',
            },
            {
                ref: '["deepseek-account","deepseek-v4-pro"]',
                id: '["deepseek-account","deepseek-v4-pro"]',
                name: 'DeepSeek-V4-Pro',
                label: 'DeepSeek-V4-Pro',
                provider: 'DeepSeek Account',
                thinkingLevels: ['off', 'low', 'high', 'max'],
                defaultThinking: 'high',
            },
        ])
    })

    test('installDshDesktopPlugin installs bundle and AcpBackend auto-connects to live Desktop plugin', async () => {
        const dshHome = await mkdtemp(join(tmpdir(), 'fab-dsh-e2e-'))
        const workspaceDir = await mkdtemp(join(tmpdir(), 'fab-dsh-ws-'))
        const teardown: { fn?: () => void | Promise<void> } = {}
        try {
            // Seed minimal DeepSeek Harness desktop profile
            const profileDir = join(dshHome, 'profiles/desktop')
            await mkdir(profileDir, { recursive: true })
            await writeFile(
                join(profileDir, 'package.json'),
                JSON.stringify({
                    name: 'dsh-profile-desktop',
                    private: true,
                    dependencies: {},
                    dsh: {
                        profile: {
                            bundles: [
                                '@deepseek-ai/dsh-base',
                                '@deepseek-ai/dsh-desktop-host',
                            ],
                        },
                    },
                }),
            )

            const before = await getDshDesktopPluginStatus(dshHome)
            expect(before.installed).toBe(false)
            expect(before.desktopProfileExists).toBe(true)

            const afterInstall = await installDshDesktopPlugin(dshHome)
            expect(afterInstall.installed).toBe(true)
            expect(afterInstall.desktopBridgeReady).toBe(false)

            const updatedPkg = JSON.parse(
                await readFile(join(profileDir, 'package.json'), 'utf8'),
            )
            expect(updatedPkg.dsh.profile.bundles).toContain(
                '@feishu-agent-bridge/dsh-plugin',
            )

            // Boot the plugin in-process to simulate live DeepSeek Harness Desktop
            const listeners = new Map<string, Set<(...a: any[]) => any>>()
            const attached: string[] = []
            const renamed: Record<string, string> = {}
            const liveAgents = new Map<string, any>()
            const emit = (ev: string, ...args: any[]) => {
                for (const fn of [...(listeners.get(ev) || [])]) fn(...args)
            }
            applyDshPlugin(
                {
                    agents: {
                        async create(opts) {
                            const session = {
                                id: opts.sessionId,
                                header: { cwd: opts.meta?.cwd },
                            }
                            const agentCtx: any = {
                                on: () => () => {},
                            }
                            await opts.setup?.(agentCtx)
                            const agent = {
                                id: opts.sessionId,
                                session,
                                ctx: agentCtx,
                                followup(msg: any) {
                                    setTimeout(() => {
                                        emit('session/event', session, {
                                            type: 'assistant/chunk',
                                            data: {
                                                chunk: {
                                                    type: 'text-delta',
                                                    text: `dsh-live: ${msg.content[0].text}`,
                                                },
                                            },
                                        })
                                        emit('session/event', session, {
                                            type: 'turn/end',
                                            data: {
                                                reason: { kind: 'completed' },
                                            },
                                        })
                                    }, 10)
                                },
                                cancel() {},
                            }
                            liveAgents.set(opts.sessionId, agent)
                            return { agent, dispose: async () => {} }
                        },
                        async resume(opts) {
                            return this.create({
                                sessionId: opts.resumeSessionId,
                                meta: { cwd: workspaceDir },
                                setup: opts.setup,
                            })
                        },
                        get(id) {
                            return liveAgents.get(id)
                        },
                    },
                    llm: {
                        listProviders: () => [
                            { id: 'deepseek-official', name: 'DeepSeek API' },
                        ],
                        listModels: async () => [
                            {
                                provider: 'deepseek-official',
                                id: 'deepseek-v4-pro',
                                name: 'DeepSeek-V4-Pro',
                            },
                        ],
                    },
                    workspaceRegistry: {
                        create: async (p) => ({
                            id: 'ws_1',
                            path: p,
                            title: 'work',
                            attachSession: async (sid) => {
                                attached.push(sid)
                            },
                        }),
                        resolveByPath: async () => undefined,
                    },
                    sessionTitle: {
                        rename: (s, t) => {
                            renamed[s.id] = t
                        },
                    },
                    on(ev, fn) {
                        let set = listeners.get(ev)
                        if (!set) {
                            set = new Set()
                            listeners.set(ev, set)
                        }
                        set.add(fn)
                        return () => set!.delete(fn)
                    },
                    effect(cb) {
                        const d = cb()
                        if (typeof d === 'function') teardown.fn = d
                    },
                },
                { dshHome },
            )

            // Wait for discovery file
            for (let i = 0; i < 40; i++) {
                const st = await getDshDesktopPluginStatus(dshHome)
                if (st.desktopBridgeReady) break
                await new Promise((r) => setTimeout(r, 20))
            }

            const acp = new AcpBackend({
                command: ['dsh', '--profile', 'acp'],
                resolveWorkspacePath: () => workspaceDir,
                defaultCwd: workspaceDir,
                dshHome,
            })
            activeBackends.push(acp)

            const sess = await acp.createSession({
                workspaceId: 'ws_1',
                title: '需求讨论(飞书)',
                access: 'build',
            })
            expect(sess.id).toStartWith('session-')
            expect(attached).toEqual([sess.id])
            expect(renamed[sess.id]).toBe('需求讨论(飞书)')

            const turn = await acp.sendMessage(sess.id, 'ping desktop')
            const reply = await waitForTurn(acp, sess.id, turn)
            expect(reply.state).toBe('done')
            expect(reply.text).toBe('dsh-live: ping desktop')
        } finally {
            await teardown.fn?.()
            await rm(dshHome, { recursive: true, force: true })
            await rm(workspaceDir, { recursive: true, force: true })
        }
    })

    test('agent-discovery finds Windows npm/DeepSeek/OpenCode binaries and macOS NVM binaries', async () => {
        const root = await mkdtemp(join(tmpdir(), 'fab-win-disc-'))
        try {
            const winHome = join(root, 'user')
            const appData = join(winHome, 'AppData/Roaming')
            const localAppData = join(winHome, 'AppData/Local')
            const npmDir = join(appData, 'npm')
            const dshBinDir = join(
                localAppData,
                'Programs/DeepSeek Harness/resources/runtime/cli/bin',
            )
            const ocDir = join(localAppData, 'Programs/OpenCode/resources')
            const customPathDir = join(root, 'custom tools')

            await mkdir(npmDir, { recursive: true })
            await mkdir(dshBinDir, { recursive: true })
            await mkdir(ocDir, { recursive: true })
            await mkdir(customPathDir, { recursive: true })

            await writeFile(join(npmDir, 'claude.cmd'), '@echo off\n')
            await writeFile(join(npmDir, 'codex.cmd'), '@echo off\n')
            await writeFile(join(customPathDir, 'gemini.cmd'), '@echo off\n')
            await writeFile(join(dshBinDir, 'dsh.cmd'), '@echo off\n')
            await writeFile(join(ocDir, 'opencode-cli.exe'), 'MZ')

            const winOpts = {
                platform: 'win32' as const,
                home: winHome,
                env: {
                    Path: `"${customPathDir}";`,
                    APPDATA: appData,
                    LOCALAPPDATA: localAppData,
                },
            }

            expect(await findExecutable('claude', [], winOpts)).toBe(
                join(npmDir, 'claude.cmd'),
            )
            expect(await findExecutable('codex', [], winOpts)).toBe(
                join(npmDir, 'codex.cmd'),
            )
            expect(await findExecutable('gemini', [], winOpts)).toBe(
                join(customPathDir, 'gemini.cmd'),
            )

            const dshExtras = await findDeepSeekHarnessCliCandidates(winOpts)
            expect(await findExecutable('dsh', dshExtras, winOpts)).toBe(
                join(dshBinDir, 'dsh.cmd'),
            )

            const ocExtras = await findLatestOpenCodeAppCli(winOpts)
            expect(await findExecutable('opencode', ocExtras, winOpts)).toBe(
                join(ocDir, 'opencode-cli.exe'),
            )

            const childEnv = buildChildEnvWithBinaryDir(
                join(npmDir, 'claude.cmd'),
                { Path: 'C:\\Windows\\System32' },
                {},
                'win32',
            )
            expect(childEnv.Path).toContain(npmDir)

            // macOS NVM bin discovery when GUI PATH is minimal
            const macHome = join(root, 'macuser')
            const nvmBin = join(macHome, '.nvm/versions/node/v22.5.0/bin')
            await mkdir(nvmBin, { recursive: true })
            const codexMac = join(nvmBin, 'codex')
            await writeFile(codexMac, '#!/bin/sh\n')
            await chmod(codexMac, 0o755)
            expect(
                await findExecutable('codex', [], {
                    platform: 'darwin',
                    home: macHome,
                    env: { PATH: '/usr/bin:/bin' },
                }),
            ).toBe(codexMac)
        } finally {
            await rm(root, { recursive: true, force: true })
        }
    })

    test('Codex ACP strips model metadata warning, syncs local title (jsonl + sqlite), releases lock after turn, and resumes on next turn', async () => {
        const root = await mkdtemp(join(tmpdir(), 'fab-codex-acp-'))
        const codexHome = join(root, '.codex')
        await mkdir(codexHome, { recursive: true })
        const eventsLog = join(root, 'events.jsonl')
        const mockScript = join(root, 'mock-codex-acp.ts')

        // Prepare a Codex-shaped state_5.sqlite database with a threads table
        const { Database } = await import('bun:sqlite')
        const dbPath = join(codexHome, 'state_5.sqlite')
        const initDb = new Database(dbPath)
        initDb.exec(
            'CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, cwd TEXT);',
        )
        initDb.close()

        await writeFile(
            mockScript,
            `#!/usr/bin/env bun
import { appendFileSync } from 'node:fs'
import * as readline from 'node:readline'
import { Database } from 'bun:sqlite'

const eventsLog = process.env.EVENTS_LOG!
const dbPath = process.env.DB_PATH!
const rl = readline.createInterface({ input: process.stdin })
const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n')

rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    const msg = JSON.parse(trimmed)
    appendFileSync(eventsLog, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n')

    if (msg.method === 'initialize') {
        write({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
                protocolVersion: 1,
                agentInfo: { name: 'codex-acp', version: '0.10.0' },
                agentCapabilities: {
                    loadSession: true,
                    sessionCapabilities: { resume: {}, close: {} },
                },
            },
        })
        return
    }
    if (msg.method === 'session/new') {
        const sid = 'codex-thread-1'
        const db = new Database(dbPath)
        db.query('INSERT OR REPLACE INTO threads (id, title, cwd) VALUES (?, ?, ?)').run(sid, 'Auto prompt title', msg.params?.cwd || '')
        db.close()
        write({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } })
        return
    }
    if (msg.method === 'session/resume' || msg.method === 'session/load') {
        write({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params?.sessionId } })
        return
    }
    if (msg.method === 'session/close') {
        write({ jsonrpc: '2.0', id: msg.id, result: { ok: true } })
        return
    }
    if (msg.method === 'session/set_title') {
        write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })
        return
    }
    if (msg.method === 'session/prompt') {
        const sid = msg.params?.sessionId
        const text = msg.params?.prompt?.[0]?.text || ''
        write({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
                sessionId: sid,
                update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: {
                        type: 'text',
                        text: 'Model metadata for \`gpt-6.3-astra\` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.你好！(' + text + ')',
                    },
                },
            },
        })
        write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
        return
    }
    write({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`,
            'utf8',
        )

        try {
            const acp = new AcpBackend({
                command: ['bun', 'run', mockScript],
                env: { EVENTS_LOG: eventsLog, DB_PATH: dbPath },
                resolveWorkspacePath: () => root,
                defaultCwd: root,
                codexHome,
            })
            activeBackends.push(acp)

            const sess = await acp.createSession({
                workspaceId: 'ws_1',
                title: '测试2(飞书)',
                access: 'build',
            })
            expect(sess.id).toBe('codex-thread-1')

            const t1 = await acp.sendMessage(sess.id, '你好')
            const r1 = await waitForTurn(acp, sess.id, t1)
            expect(r1.state).toBe('done')
            expect(r1.text).toBe('你好！(你好)')

            // Wait briefly for post-turn title sync & lock release
            await new Promise((r) => setTimeout(r, 80))

            const idxRaw = await readFile(
                join(codexHome, 'session_index.jsonl'),
                'utf8',
            )
            expect(idxRaw).toContain('"thread_name":"测试2(飞书)"')

            const checkDb = new Database(dbPath, { readonly: true })
            const row = checkDb
                .query('SELECT title FROM threads WHERE id = ?')
                .get('codex-thread-1') as { title?: string } | null
            checkDb.close()
            expect(row?.title).toBe('测试2(飞书)')

            // Next turn must transparently resume the closed session
            const t2 = await acp.sendMessage(sess.id, '第二句')
            const r2 = await waitForTurn(acp, sess.id, t2)
            expect(r2.state).toBe('done')
            expect(r2.text).toBe('你好！(第二句)')

            const methods = (await readFile(eventsLog, 'utf8'))
                .trim()
                .split('\n')
                .map((l) => JSON.parse(l).method)
            expect(methods).toContain('session/close')
            expect(methods).toContain('session/resume')
        } finally {
            await rm(root, { recursive: true, force: true })
        }
    })

    test('syncs session title via session/set_title for generic ACP servers and gracefully skips -32601', async () => {
        const root = await mkdtemp(join(tmpdir(), 'acp-generic-title-'))
        const mockSupported = join(root, 'supported.ts')
        const mockUnsupported = join(root, 'unsupported.ts')
        const titlesLog = join(root, 'titles.log')
        const callsLog = join(root, 'calls.log')

        await writeFile(
            mockSupported,
            `import { appendFileSync } from "node:fs";
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "custom-acp", version: "1.0" }, agentCapabilities: {} } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ses_1" } }) + "\\n");
  } else if (msg.method === "session/set_title") {
    appendFileSync(process.env.TITLES_LOG!, JSON.stringify(msg.params) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }) + "\\n");
  }
});
`,
            'utf8',
        )

        await writeFile(
            mockUnsupported,
            `import { appendFileSync } from "node:fs";
import readline from "node:readline";
let seq = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "plain-acp", version: "1.0" }, agentCapabilities: {} } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ses_" + (++seq) } }) + "\\n");
  } else if (msg.method === "session/set_title") {
    appendFileSync(process.env.CALLS_LOG!, "set_title\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
  }
});
`,
            'utf8',
        )

        try {
            const acp1 = new AcpBackend({
                command: ['bun', 'run', mockSupported],
                env: { TITLES_LOG: titlesLog },
                resolveWorkspacePath: () => root,
                defaultCwd: root,
            })
            activeBackends.push(acp1)
            await acp1.createSession({
                workspaceId: 'ws_1',
                title: '通用标题(飞书)',
                access: 'build',
            })
            const recorded = JSON.parse(
                (await readFile(titlesLog, 'utf8')).trim(),
            )
            expect(recorded).toEqual({
                sessionId: 'ses_1',
                title: '通用标题(飞书)',
            })

            const acp2 = new AcpBackend({
                command: ['bun', 'run', mockUnsupported],
                env: { CALLS_LOG: callsLog },
                resolveWorkspacePath: () => root,
                defaultCwd: root,
            })
            activeBackends.push(acp2)
            await acp2.createSession({
                workspaceId: 'ws_1',
                title: '会话1(飞书)',
                access: 'build',
            })
            await acp2.createSession({
                workspaceId: 'ws_1',
                title: '会话2(飞书)',
                access: 'build',
            })
            const calls = (await readFile(callsLog, 'utf8')).trim().split('\n')
            expect(calls).toEqual(['set_title'])
        } finally {
            await rm(root, { recursive: true, force: true })
        }
    })
})
