import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    accept,
    configureRuntime,
    dispatch,
    inbox,
    resetRuntime,
    route,
    saveAccount,
    type Account,
    type Delivery,
    type provider,
} from '@feishu-agent-bridge/core'
import { AcpBackend } from '../src/acp-backend'
import { createNodeRuntime } from '../src/node-adapter'

const mockAgentPath = join(import.meta.dir, 'mock-acp-agent.ts')
const tempDirs: string[] = []
const activeBackends: AcpBackend[] = []

afterEach(async () => {
    resetRuntime()
    while (activeBackends.length) {
        await activeBackends.pop()!.close()
    }
    while (tempDirs.length) {
        await rm(tempDirs.pop()!, { recursive: true, force: true })
    }
})

describe('End-to-end Feishu Core + Node Adapter + ACP Backend', () => {
    test('routes DM prompt, opens Card 2.0 /panel, and switches ACP model in-place', async () => {
        const dataDir = await mkdtemp(join(tmpdir(), 'fab-e2e-data-'))
        const projectDir = await mkdtemp(join(tmpdir(), 'fab-e2e-proj-'))
        tempDirs.push(dataDir, projectDir)

        const runtime = createNodeRuntime({
            dataDir,
            workspaces: [projectDir],
            config: {
                brandName: 'BridgeAgent',
                hostName: 'Feishu Agent Bridge',
                defaultWhitelistEnabled: true,
                getLocale: () => 'en',
            },
        })
        const acp = new AcpBackend({
            command: [process.execPath, 'run', mockAgentPath],
            resolveWorkspacePath: (id) =>
                runtime.workspace.resolveWorkspaceDir(id),
            defaultCwd: projectDir,
        })
        activeBackends.push(acp)
        runtime.deps.agent = acp
        configureRuntime(runtime.deps)

        const account: Account = {
            app: 'cli_e2e',
            owner: 'ou_owner',
            secret: 'sec_e2e',
            lark: false,
            binding: 'b_e2e',
        }
        await saveAccount(account)

        const replies: { anchor: string; text: string }[] = []
        const cards: { anchor: string; payload: any }[] = []
        const mockApi = {
            self: async () => 'ou_bot',
            reply: async (anchor: string, text: string) => {
                replies.push({ anchor, text })
                return 'om_reply_' + replies.length
            },
            replyCard: async (anchor: string, payload: any) => {
                cards.push({ anchor, payload })
                return 'om_card_' + cards.length
            },
            progress: async () => 'om_progress',
            patch: async () => {},
            addReaction: async () => 'rx_1',
            deleteReaction: async () => {},
            rootTitle: async () => '',
        } as unknown as ReturnType<typeof provider>

        const sendInbound = async (msgId: string, text: string) => {
            const job = await route(
                account,
                { groups: [], grants: [], bots: false },
                mockApi,
                {
                    header: {
                        event_type: 'im.message.receive_v1',
                        app_id: account.app,
                    },
                    event: {
                        sender: {
                            sender_type: 'user',
                            sender_id: { open_id: account.owner },
                        },
                        message: {
                            message_id: msgId,
                            chat_id: 'oc_dm',
                            chat_type: 'p2p',
                            message_type: 'text',
                            content: JSON.stringify({ text }),
                        },
                    },
                },
            )
            expect(job).not.toBeNull()
            const delivery: Delivery = { ...job!, binding: account.binding }
            await accept(account, delivery)
            const queued = (await inbox(account)).jobs[0] as Delivery
            await dispatch(account, queued, () => true, mockApi)
        }

        // 1. Ordinary prompt -> routed to ACP subprocess in the real --workspace projectDir -> echoed back
        await sendInbound('om_1', 'fix the build')
        expect(replies).toHaveLength(1)
        expect(replies[0].text).toContain(`echo[acp-sonnet@${projectDir}]:`)
        expect(replies[0].text).toContain('fix the build')

        // 2. /panel -> renders Card 2.0 Assistant Center with ACP session + models + workspace
        await sendInbound('om_2', '/panel')
        expect(cards).toHaveLength(1)
        const cardJson = JSON.stringify(cards[0].payload)
        expect(cardJson).toContain('ACP Sonnet')
        expect(cardJson).toContain('ACP Opus')
        expect(cardJson).toContain('acp_sess_1')

        // 3. /model acp-opus -> switches ACP model in-place and next prompt uses acp-opus
        await sendInbound('om_3', '/model acp-opus')
        await sendInbound('om_4', 'check status')
        expect(replies[replies.length - 1].text).toContain('echo[acp-opus@')
        expect(replies[replies.length - 1].text).toContain('check status')
    })
})
