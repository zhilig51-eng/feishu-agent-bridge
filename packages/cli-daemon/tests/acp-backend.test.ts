import { afterEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { AcpBackend, parseConfigOptions } from '../src/acp-backend'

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
})
