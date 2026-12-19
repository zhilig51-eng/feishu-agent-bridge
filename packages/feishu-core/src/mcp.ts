// Pure JSON-RPC 2.0 MCP handler (zero Node/Bun/DOM dependencies).
// Shared by @feishu-agent-bridge/mcp-server and the standalone desktop sidecar.

import { sanitizeReplyError } from './background'
import {
    feishuToolDefinitions,
    feishuTools,
    type FeishuToolSchemaDefinition,
} from './tools'

export const SUPPORTED_MCP_VERSIONS = [
    '2025-06-18',
    '2025-03-26',
    '2024-11-05',
] as const

export interface McpServerInfo {
    name: string
    version: string
}

export interface McpJsonRpcRequest {
    jsonrpc: '2.0'
    id?: number | string | null
    method: string
    params?: any
}

export interface McpJsonRpcResponse {
    jsonrpc: '2.0'
    id: number | string | null
    result?: unknown
    error?: {
        code: number
        message: string
        data?: unknown
    }
}

export interface McpHandlerOptions {
    serverInfo?: McpServerInfo
    tools?: Record<string, (args: any) => Promise<unknown>>
    definitions?: readonly FeishuToolSchemaDefinition[]
}

export function createMcpHandler(options: McpHandlerOptions = {}) {
    const serverInfo: McpServerInfo = options.serverInfo || {
        name: 'feishu-agent-mcp',
        version: '0.1.0',
    }
    const tools: Record<string, (args: any) => Promise<unknown>> =
        options.tools ||
        (feishuTools as Record<string, (args: any) => Promise<unknown>>)
    const definitions = options.definitions || feishuToolDefinitions

    return async function handleMessage(
        msg: McpJsonRpcRequest,
    ): Promise<McpJsonRpcResponse | null> {
        if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') {
            return {
                jsonrpc: '2.0',
                id: null,
                error: { code: -32600, message: 'Invalid Request' },
            }
        }

        const isNotification = msg.id === undefined
        const id = msg.id ?? null

        if (
            msg.method === 'notifications/initialized' ||
            msg.method === 'notifications/cancelled'
        ) {
            return null
        }

        if (msg.method === 'initialize') {
            const requested = String(msg.params?.protocolVersion || '').trim()
            const protocolVersion = (
                SUPPORTED_MCP_VERSIONS as readonly string[]
            ).includes(requested)
                ? requested
                : SUPPORTED_MCP_VERSIONS[1]
            return {
                jsonrpc: '2.0',
                id,
                result: {
                    protocolVersion,
                    capabilities: {
                        tools: { listChanged: false },
                    },
                    serverInfo,
                },
            }
        }

        if (msg.method === 'ping') {
            return isNotification ? null : { jsonrpc: '2.0', id, result: {} }
        }

        if (msg.method === 'tools/list') {
            const list = definitions.map((def) => ({
                name: def.name,
                description: def.description,
                inputSchema: def.inputSchema,
                annotations: {
                    readOnlyHint: def.readOnly,
                    destructiveHint: false,
                    idempotentHint: def.readOnly,
                    openWorldHint: true,
                },
            }))
            return {
                jsonrpc: '2.0',
                id,
                result: { tools: list },
            }
        }

        if (msg.method === 'tools/call') {
            const name =
                typeof msg.params?.name === 'string'
                    ? msg.params.name.trim()
                    : ''
            const fn = name ? tools[name] : undefined
            if (typeof fn !== 'function') {
                return {
                    jsonrpc: '2.0',
                    id,
                    error: {
                        code: -32602,
                        message: `Unknown tool: ${name || '(empty)'}`,
                    },
                }
            }
            const rawArgs =
                msg.params?.arguments &&
                typeof msg.params.arguments === 'object' &&
                !Array.isArray(msg.params.arguments)
                    ? msg.params.arguments
                    : {}
            try {
                const output = await fn(rawArgs)
                const text =
                    typeof output === 'string'
                        ? output
                        : JSON.stringify(output, null, 2)
                const structuredContent =
                    output &&
                    typeof output === 'object' &&
                    !Array.isArray(output)
                        ? output
                        : undefined
                return {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        content: [{ type: 'text', text }],
                        ...(structuredContent ? { structuredContent } : {}),
                        isError: false,
                    },
                }
            } catch (err) {
                const rawMsg =
                    err instanceof Error ? err.message : String(err || 'Error')
                const safeMsg = sanitizeReplyError(rawMsg) || 'Tool call failed'
                return {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        content: [{ type: 'text', text: safeMsg }],
                        isError: true,
                    },
                }
            }
        }

        if (msg.method === 'resources/list') {
            return { jsonrpc: '2.0', id, result: { resources: [] } }
        }

        if (msg.method === 'prompts/list') {
            return { jsonrpc: '2.0', id, result: { prompts: [] } }
        }

        if (isNotification) return null
        return {
            jsonrpc: '2.0',
            id,
            error: {
                code: -32601,
                message: `Method not found: ${msg.method}`,
            },
        }
    }
}
