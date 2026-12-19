import * as readline from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import {
    createMcpHandler,
    SUPPORTED_MCP_VERSIONS,
    type McpHandlerOptions,
    type McpJsonRpcRequest,
    type McpJsonRpcResponse,
    type McpServerInfo,
} from '@feishu-agent-bridge/core'

export {
    SUPPORTED_MCP_VERSIONS,
    type McpJsonRpcRequest,
    type McpJsonRpcResponse,
    type McpServerInfo,
}

export type McpServerOptions = McpHandlerOptions

export class FeishuMcpServer {
    private readonly handler: (
        msg: McpJsonRpcRequest,
    ) => Promise<McpJsonRpcResponse | null>

    constructor(options: McpServerOptions = {}) {
        this.handler = createMcpHandler(options)
    }

    handleMessage(msg: McpJsonRpcRequest): Promise<McpJsonRpcResponse | null> {
        return this.handler(msg)
    }

    serveStdio(
        input: Readable = process.stdin,
        output: Writable = process.stdout,
    ): { close: () => void; done: Promise<void> } {
        const rl = readline.createInterface({ input, crlfDelay: Infinity })
        let chain = Promise.resolve()

        const writeResponse = (res: McpJsonRpcResponse) => {
            output.write(JSON.stringify(res) + '\n')
        }

        rl.on('line', (line) => {
            const trimmed = line.trim()
            if (!trimmed) return
            let parsed: McpJsonRpcRequest
            try {
                parsed = JSON.parse(trimmed)
            } catch {
                writeResponse({
                    jsonrpc: '2.0',
                    id: null,
                    error: { code: -32700, message: 'Parse error' },
                })
                return
            }
            chain = chain
                .then(() => this.handleMessage(parsed))
                .then((response) => {
                    if (response) writeResponse(response)
                })
                .catch((err) => {
                    if (parsed.id !== undefined) {
                        writeResponse({
                            jsonrpc: '2.0',
                            id: parsed.id ?? null,
                            error: {
                                code: -32603,
                                message:
                                    err instanceof Error
                                        ? err.message
                                        : 'Internal error',
                            },
                        })
                    }
                })
        })

        const done = new Promise<void>((resolveDone) => {
            rl.once('close', () => {
                void chain.finally(() => resolveDone())
            })
        })

        return {
            close: () => rl.close(),
            done,
        }
    }
}
