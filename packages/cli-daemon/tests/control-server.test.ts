import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveAccount, type Account } from '@feishu-agent-bridge/core'
import { detectLocalAgents, startControlServer } from '../src/control-server'

const tempDirs: string[] = []
const servers: Awaited<ReturnType<typeof startControlServer>>[] = []

afterEach(async () => {
    while (servers.length) {
        await servers.pop()!.close()
    }
    while (tempDirs.length) {
        await rm(tempDirs.pop()!, { recursive: true, force: true })
    }
})

describe('Desktop control server API', () => {
    test('detectLocalAgents returns standard ACP presets', async () => {
        const agents = await detectLocalAgents()
        expect(agents.map((a) => a.id)).toEqual([
            'opencode',
            'deepseek-harness',
            'paseo',
            'claude-code',
            'codex',
            'gemini-cli',
        ])
    })

    test('enforces Bearer token, persists config, starts/stops daemon with mock ACP, and serves MCP config', async () => {
        const dataDir = await mkdtemp(join(tmpdir(), 'fab-ctrl-data-'))
        const workspaceDir = await mkdtemp(join(tmpdir(), 'fab-ctrl-ws-'))
        tempDirs.push(dataDir, workspaceDir)

        const srv = await startControlServer({
            dataDir,
            defaultWorkspace: workspaceDir,
        })
        servers.push(srv)

        // Unauthorized request rejected
        const unauth = await fetch(`${srv.baseUrl}/api/state`)
        expect(unauth.status).toBe(401)

        // CORS only allows explicit Tauri webview origins
        const tauriCors = await fetch(`${srv.baseUrl}/api/state`, {
            headers: {
                Authorization: `Bearer ${srv.token}`,
                Origin: 'tauri://localhost',
            },
        })
        expect(tauriCors.headers.get('access-control-allow-origin')).toBe(
            'tauri://localhost',
        )
        expect(tauriCors.headers.get('vary')).toBe('Origin')

        for (const badOrigin of [
            'https://evil.example',
            'http://localhost:3000',
            'http://127.0.0.1:8080',
        ]) {
            const rejected = await fetch(`${srv.baseUrl}/api/state`, {
                headers: {
                    Authorization: `Bearer ${srv.token}`,
                    Origin: badOrigin,
                },
            })
            expect(rejected.headers.get('access-control-allow-origin')).toBe(
                null,
            )
        }

        const authHeaders = {
            Authorization: `Bearer ${srv.token}`,
            'Content-Type': 'application/json',
        }

        // Initial state
        const state1 = await (
            await fetch(`${srv.baseUrl}/api/state`, { headers: authHeaders })
        ).json()
        expect(state1.account).toBeNull()
        expect(state1.daemon.status).toBe('stopped')
        expect(state1.config.workspaces).toEqual([workspaceDir])

        // Update config to point at mock-acp-agent.ts
        const mockAgentPath = join(import.meta.dir, 'mock-acp-agent.ts')
        const cfgRes = await (
            await fetch(`${srv.baseUrl}/api/config`, {
                method: 'POST',
                headers: authHeaders,
                body: JSON.stringify({
                    acpCommand: `${process.execPath} run ${mockAgentPath}`,
                    brandName: 'DesktopBot',
                    workspaces: [workspaceDir],
                }),
            })
        ).json()
        expect(cfgRes.ok).toBe(true)
        expect(cfgRes.config.brandName).toBe('DesktopBot')

        // Seed linked account
        const account: Account = {
            app: 'cli_desktop',
            owner: 'ou_owner',
            secret: 'sec_desktop',
            lark: false,
            binding: 'b_desk',
        }
        await saveAccount(account)

        // Update per-member whitelist entries (read vs build)
        const wlRes = await (
            await fetch(`${srv.baseUrl}/api/policy`, {
                method: 'POST',
                headers: authHeaders,
                body: JSON.stringify({
                    whitelistEnabled: true,
                    whitelistEntries: [
                        { id: 'ou_alice', name: 'Alice', access: 'build' },
                        { id: 'ou_bob', name: 'Bob', access: 'read' },
                    ],
                }),
            })
        ).json()
        expect(wlRes.ok).toBe(true)
        expect(wlRes.state.policy.whitelistEnabled).toBe(true)
        expect(wlRes.state.policy.whitelistEntries).toEqual([
            { id: 'ou_alice', name: 'Alice', access: 'build' },
            { id: 'ou_bob', name: 'Bob', access: 'read' },
        ])

        // Start & stop daemon cleanly
        const startRes = await (
            await fetch(`${srv.baseUrl}/api/daemon/start`, {
                method: 'POST',
                headers: authHeaders,
            })
        ).json()
        expect(startRes.ok).toBe(true)
        expect(startRes.state.daemon.status).toBe('running')

        const stopRes = await (
            await fetch(`${srv.baseUrl}/api/daemon/stop`, {
                method: 'POST',
                headers: authHeaders,
            })
        ).json()
        expect(stopRes.ok).toBe(true)
        expect(stopRes.state.daemon.status).toBe('stopped')

        // MCP snippet endpoint
        const mcpRes = await (
            await fetch(`${srv.baseUrl}/api/mcp-config`, {
                headers: authHeaders,
            })
        ).json()
        expect(mcpRes.snippet.mcpServers.feishu.args).toContain(workspaceDir)

        // Add & delete custom ACP agent preset
        const addAgentRes = await (
            await fetch(`${srv.baseUrl}/api/agents/custom`, {
                method: 'POST',
                headers: authHeaders,
                body: JSON.stringify({
                    name: 'My Custom Agent',
                    command: `${process.execPath} run ${mockAgentPath}`,
                    hint: 'Custom test agent',
                    select: true,
                }),
            })
        ).json()
        expect(addAgentRes.ok).toBe(true)
        expect(addAgentRes.agent.name).toBe('My Custom Agent')
        const addedCard = addAgentRes.state.detectedAgents.find(
            (a: any) => a.id === addAgentRes.agent.id,
        )
        expect(addedCard.custom).toBe(true)
        expect(addedCard.installed).toBe(true)
        expect(addAgentRes.state.config.acpCommand).toBe(
            `${process.execPath} run ${mockAgentPath}`,
        )

        const delAgentRes = await (
            await fetch(`${srv.baseUrl}/api/agents/custom/delete`, {
                method: 'POST',
                headers: authHeaders,
                body: JSON.stringify({ id: addAgentRes.agent.id }),
            })
        ).json()
        expect(delAgentRes.ok).toBe(true)
        expect(
            delAgentRes.state.detectedAgents.some(
                (a: any) => a.id === addAgentRes.agent.id,
            ),
        ).toBe(false)
    })
})
