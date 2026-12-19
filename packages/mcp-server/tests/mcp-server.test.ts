import { afterEach, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as readline from 'node:readline'
import {
    configureRuntime,
    resetRuntime,
    saveAccount,
    type Account,
} from '@feishu-agent-bridge/core'
import { createNodeRuntime } from 'feishu-agent-bridge'
import { FeishuMcpServer } from '../src/server'

const tempDirs: string[] = []

afterEach(async () => {
    resetRuntime()
    while (tempDirs.length) {
        await rm(tempDirs.pop()!, { recursive: true, force: true })
    }
})

describe('@feishu-agent-bridge/mcp-server', () => {
    test('handles initialize, ping, tools/list, tools/call, error redaction, and unknown methods', async () => {
        const dataDir = await mkdtemp(join(tmpdir(), 'fab-mcp-unit-'))
        tempDirs.push(dataDir)
        const { deps } = createNodeRuntime({
            dataDir,
            allowEnvCredentials: false,
        })
        configureRuntime(deps)

        const server = new FeishuMcpServer()

        const initRes = await server.handleMessage({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-03-26' },
        })
        expect(initRes?.result).toMatchObject({
            protocolVersion: '2025-03-26',
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'feishu-agent-mcp' },
        })

        // notifications/initialized returns null (no response)
        expect(
            await server.handleMessage({
                jsonrpc: '2.0',
                method: 'notifications/initialized',
            }),
        ).toBeNull()

        // ping
        expect(
            await server.handleMessage({
                jsonrpc: '2.0',
                id: 2,
                method: 'ping',
            }),
        ).toEqual({ jsonrpc: '2.0', id: 2, result: {} })

        // tools/list returns all 5 feishu_* tools with schemas and annotations
        const listRes = await server.handleMessage({
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/list',
        })
        const listedTools = (listRes?.result as any)?.tools || []
        expect(listedTools.map((t: any) => t.name)).toEqual([
            'feishu_list_targets',
            'feishu_read_history',
            'feishu_download_attachment',
            'feishu_send_message',
            'feishu_send_file',
        ])
        expect(listedTools[0].annotations.readOnlyHint).toBe(true)
        expect(listedTools[3].annotations.readOnlyHint).toBe(false)

        // feishu_list_targets when unlinked returns structured unlinked state
        const targetsRes = await server.handleMessage({
            jsonrpc: '2.0',
            id: 4,
            method: 'tools/call',
            params: { name: 'feishu_list_targets', arguments: {} },
        })
        expect((targetsRes?.result as any)?.isError).toBe(false)
        expect((targetsRes?.result as any)?.structuredContent).toMatchObject({
            linked: false,
        })

        // Unknown tool -> JSON-RPC -32602
        const unknownRes = await server.handleMessage({
            jsonrpc: '2.0',
            id: 5,
            method: 'tools/call',
            params: { name: 'nonexistent_tool', arguments: {} },
        })
        expect(unknownRes?.error?.code).toBe(-32602)

        // Tool error is returned as MCP isError=true with sensitive tokens redacted
        const customServer = new FeishuMcpServer({
            tools: {
                feishu_list_targets: async () => {
                    throw Error(
                        'Failed at /Users/bob/app.ts with Bearer tok_secret999999',
                    )
                },
            },
        })
        const errRes = await customServer.handleMessage({
            jsonrpc: '2.0',
            id: 6,
            method: 'tools/call',
            params: { name: 'feishu_list_targets', arguments: {} },
        })
        expect((errRes?.result as any)?.isError).toBe(true)
        const errText = (errRes?.result as any)?.content?.[0]?.text || ''
        expect(errText).toContain('/Users/***')
        expect(errText).toContain('[REDACTED]')
        expect(errText).not.toContain('tok_secret999999')
    })

    test('stdio subprocess executes feishu_send_message, feishu_send_file (with path guard), and feishu_download_attachment', async () => {
        const dataDir = await mkdtemp(join(tmpdir(), 'fab-mcp-data-'))
        const workspaceDir = await mkdtemp(join(tmpdir(), 'fab-mcp-ws-'))
        const outsideDir = await mkdtemp(join(tmpdir(), 'fab-mcp-out-'))
        tempDirs.push(dataDir, workspaceDir, outsideDir)

        const okFile = join(workspaceDir, 'summary.md')
        const secretFile = join(outsideDir, 'secret.pem')
        await writeFile(okFile, '# Summary\nAll green.')
        await writeFile(secretFile, 'TOP SECRET')

        const sentMessages: any[] = []
        const uploadedFiles: any[] = []
        const mockFeishu = Bun.serve({
            port: 0,
            async fetch(req) {
                const url = new URL(req.url)
                if (
                    url.pathname.endsWith(
                        '/auth/v3/tenant_access_token/internal',
                    )
                ) {
                    return Response.json({
                        code: 0,
                        tenant_access_token: 'tok_mcp_test',
                        expire: 3600,
                    })
                }
                if (url.pathname === '/open-apis/im/v1/messages') {
                    const body = await req.json()
                    sentMessages.push({
                        receiveIdType: url.searchParams.get('receive_id_type'),
                        ...body,
                    })
                    return Response.json({
                        code: 0,
                        data: { message_id: 'om_mcp_' + sentMessages.length },
                    })
                }
                if (url.pathname === '/open-apis/im/v1/files') {
                    const form = await req.formData()
                    const file = form.get('file') as File
                    uploadedFiles.push({
                        fileType: form.get('file_type'),
                        fileName: form.get('file_name'),
                        content: file ? await file.text() : '',
                    })
                    return Response.json({
                        code: 0,
                        data: { file_key: 'file_mcp_uploaded_1' },
                    })
                }
                if (
                    url.pathname ===
                    '/open-apis/im/v1/messages/om_hist_1/resources/file_hist_1'
                ) {
                    return new Response('downloaded attachment body', {
                        headers: { 'Content-Type': 'text/plain' },
                    })
                }
                return Response.json({ code: 0, data: {} })
            },
        })

        // Pre-seed linked account in shared dataDir
        const account: Account = {
            app: 'cli_mcp',
            owner: 'ou_owner',
            secret: 'sec_mcp',
            lark: false,
            binding: 'b_mcp',
        }
        const seedRuntime = createNodeRuntime({
            dataDir,
            workspaces: [workspaceDir],
        })
        configureRuntime(seedRuntime.deps)
        await saveAccount(account)
        resetRuntime()

        // Spawn the real packages/mcp-server/src/cli.ts binary over stdio
        const cliPath = join(import.meta.dir, '../src/cli.ts')
        const child = spawn(
            process.execPath,
            [
                'run',
                cliPath,
                '--data-dir',
                dataDir,
                '--workspace',
                workspaceDir,
            ],
            {
                cwd: join(import.meta.dir, '../../..'),
                env: {
                    ...process.env,
                    FEISHU_OPEN_ORIGIN: `http://127.0.0.1:${mockFeishu.port}`,
                },
                stdio: ['pipe', 'pipe', 'pipe'],
            },
        )
        const rl = readline.createInterface({ input: child.stdout })
        const pending = new Map<number, (msg: any) => void>()
        rl.on('line', (line) => {
            const msg = JSON.parse(line)
            const fn = pending.get(msg.id)
            if (fn) {
                pending.delete(msg.id)
                fn(msg)
            }
        })
        let seq = 1
        const rpc = (method: string, params?: object) =>
            new Promise<any>((resolve) => {
                const id = seq++
                pending.set(id, resolve)
                child.stdin.write(
                    JSON.stringify({ jsonrpc: '2.0', id, method, params }) +
                        '\n',
                )
            })

        try {
            const init = await rpc('initialize', {
                protocolVersion: '2025-03-26',
            })
            expect(init.result.serverInfo.name).toBe('feishu-agent-mcp')

            // 1. feishu_send_message
            const sendRes = await rpc('tools/call', {
                name: 'feishu_send_message',
                arguments: { chatId: 'oc_group_1', text: 'Build succeeded!' },
            })
            expect(sendRes.result.isError).toBe(false)
            expect(sendRes.result.structuredContent.messageIds).toEqual([
                'om_mcp_1',
            ])
            expect(sentMessages[0].receive_id).toBe('oc_group_1')

            // 2. feishu_send_file inside allowed workspace succeeds
            const fileOkRes = await rpc('tools/call', {
                name: 'feishu_send_file',
                arguments: { chatId: 'oc_group_1', filePath: okFile },
            })
            expect(fileOkRes.result.isError).toBe(false)
            expect(fileOkRes.result.structuredContent.fileKey).toBe(
                'file_mcp_uploaded_1',
            )
            expect(uploadedFiles[0].content).toBe('# Summary\nAll green.')

            // 3. feishu_send_file outside workspace is rejected with isError=true
            const fileDenyRes = await rpc('tools/call', {
                name: 'feishu_send_file',
                arguments: { chatId: 'oc_group_1', filePath: secretFile },
            })
            expect(fileDenyRes.result.isError).toBe(true)
            expect(fileDenyRes.result.content[0].text).toContain(
                'E_ACCESS_DENIED',
            )

            // 4. feishu_download_attachment saves file into managed downloads workspace
            const dlRes = await rpc('tools/call', {
                name: 'feishu_download_attachment',
                arguments: {
                    messageId: 'om_hist_1',
                    key: 'file_hist_1',
                    fileName: 'notes.txt',
                },
            })
            expect(dlRes.result.isError).toBe(false)
            const absPath = dlRes.result.structuredContent.absPath
            expect(await readFile(absPath, 'utf8')).toBe(
                'downloaded attachment body',
            )
        } finally {
            rl.close()
            child.stdin.end()
            child.kill('SIGTERM')
            mockFeishu.stop(true)
        }
    })
})
