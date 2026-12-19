// Minimal ACP (Agent Client Protocol) JSON-RPC 2.0 stdio test agent.
// Supports: initialize, session/new, session/prompt, session/update,
// session/cancel, session/set_model, and session/request_permission.

import * as readline from 'node:readline'

interface SessionRecord {
    id: string
    cwd: string
    model: string
    cancelled: boolean
    pendingTimer?: ReturnType<typeof setTimeout>
    pendingResolve?: (stopReason: string) => void
}

const sessions = new Map<string, SessionRecord>()
const pendingClientRequests = new Map<number, (result: any) => void>()
let sessionSeq = 0
let agentReqSeq = 1000

function send(msg: object): void {
    process.stdout.write(JSON.stringify(msg) + '\n')
}

function requestClient(method: string, params: object): Promise<any> {
    const id = ++agentReqSeq
    return new Promise((resolve) => {
        pendingClientRequests.set(id, resolve)
        send({ jsonrpc: '2.0', id, method, params })
    })
}

function sendChunk(sessionId: string, text: string): void {
    send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
            sessionId,
            update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text },
            },
        },
    })
}

async function handlePrompt(id: number, params: any): Promise<void> {
    const sessionId = String(params?.sessionId || '')
    const sess = sessions.get(sessionId)
    if (!sess) {
        send({
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `Unknown session ${sessionId}` },
        })
        return
    }
    sess.cancelled = false
    const blocks: any[] = Array.isArray(params?.prompt) ? params.prompt : []
    const text = blocks
        .filter((b) => b?.type === 'text')
        .map((b) => String(b.text || ''))
        .join('\n')
    const images = blocks.filter((b) => b?.type === 'image')

    const permMatch = /\[NEED_PERMISSION:(\w+)\]/.exec(text)
    if (permMatch) {
        const kind = permMatch[1]
        const permRes = await requestClient('session/request_permission', {
            sessionId,
            toolCall: {
                toolCallId: 'tc_1',
                title: `Run ${kind} tool`,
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
        })
        const chosen = permRes?.outcome?.optionId || permRes?.outcome?.outcome
        sendChunk(sessionId, `permission:${kind}=${chosen}`)
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
        return
    }

    if (text.includes('[SLOW]')) {
        sendChunk(sessionId, 'working...')
        const stopReason = await new Promise<string>((resolve) => {
            sess.pendingResolve = resolve
            sess.pendingTimer = setTimeout(() => {
                sess.pendingResolve = undefined
                sendChunk(sessionId, 'done-slow')
                resolve('end_turn')
            }, 5000)
        })
        send({ jsonrpc: '2.0', id, result: { stopReason } })
        return
    }

    sendChunk(sessionId, `echo[${sess.model}@${sess.cwd}]: `)
    sendChunk(sessionId, text)
    if (images.length) {
        sendChunk(
            sessionId,
            ` [images=${images.length}:${images.map((i) => i.mimeType).join(',')}]`,
        )
    }
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
}

const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
})
rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg: any
    try {
        msg = JSON.parse(trimmed)
    } catch {
        return
    }

    // Response from client to our session/request_permission
    if (
        typeof msg.id === 'number' &&
        msg.method === undefined &&
        pendingClientRequests.has(msg.id)
    ) {
        const resolve = pendingClientRequests.get(msg.id)!
        pendingClientRequests.delete(msg.id)
        resolve(msg.result)
        return
    }

    if (msg.method === 'initialize') {
        send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
                protocolVersion: 1,
                agentInfo: { name: 'mock-acp-agent', version: '1.0.0' },
                agentCapabilities: {
                    promptCapabilities: { image: true },
                },
                models: {
                    currentModelId: 'acp-sonnet',
                    availableModels: [
                        { modelId: 'acp-sonnet', name: 'ACP Sonnet' },
                        { modelId: 'acp-opus', name: 'ACP Opus' },
                    ],
                },
            },
        })
        return
    }

    if (msg.method === 'session/new') {
        const sessionId = `acp_sess_${++sessionSeq}`
        const cwd = String(msg.params?.cwd || process.cwd())
        sessions.set(sessionId, {
            id: sessionId,
            cwd,
            model: 'acp-sonnet',
            cancelled: false,
        })
        send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
                sessionId,
                models: {
                    currentModelId: 'acp-sonnet',
                    availableModels: [
                        { modelId: 'acp-sonnet', name: 'ACP Sonnet' },
                        { modelId: 'acp-opus', name: 'ACP Opus' },
                    ],
                },
            },
        })
        return
    }

    if (msg.method === 'session/set_model') {
        const sess = sessions.get(String(msg.params?.sessionId || ''))
        if (!sess) {
            send({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32602, message: 'Unknown session' },
            })
            return
        }
        sess.model = String(msg.params?.modelId || sess.model)
        send({ jsonrpc: '2.0', id: msg.id, result: {} })
        return
    }

    if (msg.method === 'session/cancel') {
        const sess = sessions.get(String(msg.params?.sessionId || ''))
        if (sess) {
            sess.cancelled = true
            if (sess.pendingTimer) {
                clearTimeout(sess.pendingTimer)
                sess.pendingTimer = undefined
            }
            if (sess.pendingResolve) {
                const fn = sess.pendingResolve
                sess.pendingResolve = undefined
                fn('cancelled')
            }
        }
        return
    }

    if (msg.method === 'session/prompt') {
        void handlePrompt(msg.id, msg.params)
        return
    }

    if (msg.id !== undefined) {
        send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: `Unknown method: ${msg.method}` },
        })
    }
})
