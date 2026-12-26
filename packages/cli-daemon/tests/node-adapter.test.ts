import { afterEach, describe, expect, test } from 'bun:test'
import {
    mkdir,
    mkdtemp,
    readFile,
    rm,
    symlink,
    writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    createFileStateStore,
    createLocalWorkspaceFS,
    createNodeTransport,
} from '../src/node-adapter'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
}

afterEach(async () => {
    while (tempDirs.length) {
        const dir = tempDirs.pop()!
        await rm(dir, { recursive: true, force: true })
    }
})

describe('Node/Bun runtime adapter', () => {
    test('FileStateStore persists KV and secrets atomically and supports env fallback', async () => {
        const dir = await makeTempDir('fab-store-')
        const store = createFileStateStore(dir, false)
        await store.kv.set('k1', JSON.stringify({ ok: true }))
        await store.secrets.set('account', JSON.stringify({ app: 'cli_1' }))

        const store2 = createFileStateStore(dir, false)
        expect(await store2.kv.get('k1')).toBe('{"ok":true}')
        expect(await store2.secrets.get('account')).toBe('{"app":"cli_1"}')

        await store2.kv.delete('k1')
        await store2.secrets.delete('account')
        expect(await store2.kv.get('k1')).toBeUndefined()
        expect(await store2.secrets.get('account')).toBeUndefined()
    })

    test('LocalWorkspaceFS enforces path boundaries and blocks symlink escapes', async () => {
        const root = await makeTempDir('fab-ws-')
        const projectDir = await makeTempDir('fab-proj-')
        const outsideDir = await makeTempDir('fab-outside-')
        const allowedFile = join(projectDir, 'report.txt')
        const secretFile = join(outsideDir, 'id_rsa')
        const escapeLink = join(projectDir, 'escape-link')

        await writeFile(allowedFile, 'hello workspace')
        await writeFile(secretFile, 'PRIVATE KEY')
        await symlink(secretFile, escapeLink)

        const ws = createLocalWorkspaceFS({
            managedRoot: join(root, 'managed'),
            linkedWorkspaces: [projectDir],
        })

        // Allowed file inside linked workspace passes
        await expect(
            ws.assertReadableLocalFile!(allowedFile),
        ).resolves.toBeUndefined()

        // File outside workspace fails
        await expect(ws.assertReadableLocalFile!(secretFile)).rejects.toThrow(
            'E_ACCESS_DENIED',
        )

        // Symlink inside workspace pointing outside fails
        await expect(ws.assertReadableLocalFile!(escapeLink)).rejects.toThrow(
            'E_ACCESS_DENIED',
        )

        // Managed workspace persists across restarts
        const created = await ws.createWorkspace('Feishu · dm:1')
        const ws2 = createLocalWorkspaceFS({
            managedRoot: join(root, 'managed'),
            linkedWorkspaces: [projectDir],
        })
        const listed = await ws2.listWorkspaces()
        expect(listed.some((item) => item.id === created.id)).toBe(true)

        // Hot-updating linkedWorkspaces exposes newly added folders immediately
        const secondDir = join(root, 'zed')
        await mkdir(secondDir, { recursive: true })
        ws2.setLinkedWorkspaces([projectDir, secondDir])
        const updatedList = await ws2.listWorkspaces()
        const linkedNames = updatedList
            .filter((item) => item.kind === 'linked')
            .map((item) => item.name)
        expect(linkedNames).toEqual([projectDir.split('/').pop()!, 'zed'])
        const zedWs = updatedList.find((item) => item.name === 'zed')!
        expect(ws2.resolveWorkspaceDir(zedWs.id)).toBe(secondDir)
        ws2.setLinkedWorkspaces([secondDir, projectDir])
        expect(ws2.defaultLinkedWorkspaceId).toBe(zedWs.id)
    })

    test('NodeTransport handles HTTP, base64, redirect rejection, multipart upload, download, and binary WebSocket pull queue', async () => {
        const dir = await makeTempDir('fab-http-')
        const sampleFile = join(dir, 'hello.txt')
        await writeFile(sampleFile, 'multipart-body')

        let lastWsBinaryHex = ''
        const server = Bun.serve({
            port: 0,
            async fetch(req, srv) {
                const url = new URL(req.url)
                if (url.pathname === '/ws') {
                    if (srv.upgrade(req)) return undefined
                    return new Response('upgrade failed', { status: 500 })
                }
                if (url.pathname === '/redirect') {
                    return Response.redirect(`${url.origin}/json`, 302)
                }
                if (url.pathname === '/json') {
                    return Response.json({ hello: 'world' })
                }
                if (url.pathname === '/bytes') {
                    return new Response(new Uint8Array([1, 2, 3, 4, 5, 6]), {
                        headers: { 'Content-Type': 'application/octet-stream' },
                    })
                }
                if (url.pathname === '/upload') {
                    const form = await req.formData()
                    const uploaded = form.get('file') as File
                    return Response.json({
                        field: form.get('file_type'),
                        name: uploaded?.name,
                        text: uploaded ? await uploaded.text() : '',
                    })
                }
                return new Response('not found', { status: 404 })
            },
            websocket: {
                message(ws, message) {
                    if (message instanceof Uint8Array) {
                        lastWsBinaryHex = Buffer.from(message).toString('hex')
                        ws.send(new Uint8Array([0xde, 0xad, 0xbe, 0xef]))
                    } else {
                        ws.send(`echo:${message}`)
                    }
                },
            },
        })

        try {
            const base = `http://127.0.0.1:${server.port}`
            const ws = createLocalWorkspaceFS({
                managedRoot: join(dir, 'managed'),
                linkedWorkspaces: [dir],
            })
            const transport = createNodeTransport({
                resolveWorkspaceDir: (id) => ws.resolveWorkspaceDir(id),
                assertReadableLocalFile: (p) => ws.assertReadableLocalFile!(p),
            })

            // Redirect policy 'error' returns 302 directly without following
            const redir = await transport.request({
                url: `${base}/redirect`,
                method: 'GET',
                redirectPolicy: 'error',
            })
            expect(redir.status).toBe(302)

            // Base64 response + maxResponseBytes cap
            const b64 = await transport.request({
                url: `${base}/bytes`,
                method: 'GET',
                responseType: 'base64',
                maxResponseBytes: 10,
            })
            expect(b64.bodyEncoding).toBe('base64')
            expect(Buffer.from(b64.body, 'base64')).toEqual(
                Buffer.from([1, 2, 3, 4, 5, 6]),
            )
            await expect(
                transport.request({
                    url: `${base}/bytes`,
                    method: 'GET',
                    responseType: 'base64',
                    maxResponseBytes: 3,
                }),
            ).rejects.toThrow('E_LIMIT')

            // Multipart local file upload
            const uploaded = await transport.request({
                url: `${base}/upload`,
                method: 'POST',
                multipart: {
                    fields: { file_type: 'stream' },
                    files: [
                        {
                            field: 'file',
                            localPath: sampleFile,
                            filename: 'hello.txt',
                        },
                    ],
                },
            })
            expect(JSON.parse(uploaded.body)).toEqual({
                field: 'stream',
                name: 'hello.txt',
                text: 'multipart-body',
            })

            // Streaming download into managed workspace
            const managed = await ws.createWorkspace('downloads')
            const downloaded = await ws.downloadToWorkspace!({
                workspaceId: managed.id,
                relPath: 'attachments/test.bin',
                url: `${base}/bytes`,
                redirectPolicy: 'error',
                maxBytes: 100,
            })
            expect(downloaded.status).toBe(200)
            expect(downloaded.size).toBe(6)
            expect(await readFile(downloaded.absPath)).toEqual(
                Buffer.from([1, 2, 3, 4, 5, 6]),
            )

            // Path traversal blocked
            await expect(
                ws.downloadToWorkspace!({
                    workspaceId: managed.id,
                    relPath: '../escape.bin',
                    url: `${base}/bytes`,
                }),
            ).rejects.toThrow('E_INVALID_ARGUMENT')

            // Pull-based WebSocket with binary base64 -> raw bytes conversion
            const conn = await transport.openSocket(
                `ws://127.0.0.1:${server.port}/ws`,
            )
            await conn.send(Buffer.from([0xca, 0xfe]).toString('base64'), true)
            const reply1 = await conn.receive()
            expect(lastWsBinaryHex).toBe('cafe')
            expect(reply1?.binary).toBe(true)
            expect(
                Buffer.from(reply1!.data as Uint8Array).toString('hex'),
            ).toBe('deadbeef')
            await conn.close()
            expect(await conn.receive()).toBeNull()
        } finally {
            server.stop(true)
        }
    })
})
