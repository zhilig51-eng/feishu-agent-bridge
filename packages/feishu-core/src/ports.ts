// Core port contracts for feishu-agent-bridge (feishu-core).
// Pure TypeScript with zero host SDK, Node, Bun, or DOM dependencies.

export type FeishuRegion = 'feishu' | 'lark'

export type FeishuAuthMode = 'oauth-qr' | 'manual'

export type SessionAccess = 'read' | 'build'

export type ThinkingLevel =
    | 'off'
    | 'minimal'
    | 'low'
    | 'medium'
    | 'high'
    | 'xhigh'
    | 'max'

export interface RuntimeEndpoints {
    openOrigin?: string
    accountsOrigin?: string
}

export interface RuntimeLimits {
    maxInlineImageBytes?: number
    maxFileBytes?: number
    maxConcurrentDispatches?: number
}

export interface RuntimeConfig {
    /** Display name for the assistant in progress/error copy (e.g. "Agent"). */
    brandName: string
    /** Optional host product name for card headers and upgrade notices (defaults to brandName). */
    hostName?: string
    /** Default Feishu region: feishu -> feishu.cn, lark -> larksuite.com. */
    region?: FeishuRegion
    /** Optional custom API/OAuth origins for private deployments. */
    endpoints?: RuntimeEndpoints
    /** Optional source tag passed to OAuth app registration URL. */
    registrationSource?: string
    /** Active UI/reply locale getter (e.g. "zh-Hans" or "en"). */
    getLocale?: () => Promise<string> | string
    /** Optional host-provided locale JSON loader (e.g. bundled locale asset). */
    loadLocaleAsset?: (locale: 'en' | 'zh-Hans') => Promise<string | null>
    /** Default whitelist posture when policy.whitelistEnabled is unset. */
    defaultWhitelistEnabled?: boolean
    /** Optional default workspace ID for new scopes (e.g. CLI --workspace) instead of auto-creating empty managed folders. */
    defaultWorkspaceId?: string
    /** Media and concurrency caps. */
    limits?: RuntimeLimits
}

export interface Logger {
    debug?(message: string, meta?: Record<string, unknown>): void
    info?(message: string, meta?: Record<string, unknown>): void
    warn?(message: string, meta?: Record<string, unknown>): void
    error?(message: string, meta?: Record<string, unknown>): void
}

export interface HttpMultipartFile {
    field: string
    filename?: string
    contentType?: string
    /** Mutually exclusive: managed workspace file or local absolute path. */
    workspaceId?: string
    relPath?: string
    localPath?: string
}

export interface HttpRequest {
    url: string
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | string
    headers?: Record<string, string>
    body?: string
    multipart?: {
        fields?: Record<string, string>
        files?: HttpMultipartFile[]
    }
    responseType?: 'text' | 'base64'
    redirectPolicy?: 'error' | 'follow'
    retryPolicy?: '' | 'never'
    maxResponseBytes?: number
    timeoutMs?: number
}

export interface HttpResponse {
    status: number
    url?: string
    headers?: Record<string, string | string[]>
    body: string
    bodyEncoding?: 'text' | 'base64' | string
}

export interface SocketMessage {
    binary: boolean
    /** When binary=true, either raw Uint8Array bytes or a base64-encoded string. */
    data: Uint8Array | string
}

export interface SocketConnection {
    send(data: Uint8Array | string, binary: boolean): Promise<void>
    /** Blocks until next frame; resolves to null when closed cleanly. */
    receive(): Promise<SocketMessage | null>
    close(): Promise<void>
}

export interface Transport {
    request(req: HttpRequest): Promise<HttpResponse>
    openSocket(
        url: string,
        headers?: Record<string, string>,
    ): Promise<SocketConnection>
}

export interface StateStore {
    kv: {
        get(key: string): Promise<string | undefined>
        set(key: string, value: string): Promise<void>
        delete(key: string): Promise<void>
    }
    secrets: {
        get(key: string): Promise<string | undefined>
        set(key: string, value: string): Promise<void>
        delete(key: string): Promise<void>
    }
}

export interface WorkspaceInfo {
    id: string
    name: string
    path?: string
    kind?: 'managed' | 'linked'
    managed?: boolean
}

export interface DownloadToWorkspaceArgs {
    workspaceId: string
    relPath: string
    url: string
    headers?: Record<string, string>
    timeoutMs?: number
    redirectPolicy?: 'error'
    retryPolicy?: '' | 'never'
    maxBytes?: number
}

export interface DownloadResult {
    status: number
    relPath: string
    absPath: string
    size: number
    contentType?: string
}

export interface WorkspaceFS {
    listWorkspaces(): Promise<WorkspaceInfo[]>
    createWorkspace(name: string): Promise<WorkspaceInfo>
    ensureWorkspace?(name: string): Promise<WorkspaceInfo>
    /** Optional streaming download into a workspace directory (feature-detected). */
    downloadToWorkspace?(args: DownloadToWorkspaceArgs): Promise<DownloadResult>
    /** Optional path guard before reading/uploading arbitrary local files. */
    assertReadableLocalFile?(localPath: string): Promise<void>
}

export interface ChatImage {
    mimeType: string
    data: string
}

export interface AgentSession {
    id: string
    title?: string
    workspaceId?: string
    model?: string
    access?: SessionAccess
    status?:
        | 'unloaded'
        | 'idle'
        | 'running'
        | 'stopping'
        | 'compacting'
        | 'error'
        | string
    thinking?: ThinkingLevel | string
    thinkingLevels?: (ThinkingLevel | string)[]
    contextTokens?: number
    contextWindow?: number
    busySince?: number
    queued?: number
    version?: number
    archived?: boolean
    createdAt?: number
    updatedAt?: number
}

export interface AgentReply {
    state: 'pending' | 'done' | 'failed' | string
    text: string
    error?: string
}

export interface AgentSessionStatus {
    status:
        | 'unloaded'
        | 'idle'
        | 'running'
        | 'stopping'
        | 'compacting'
        | 'error'
        | string
    busy: boolean
    compacting?: boolean
    model?: string
    thinkingLevel?: string
    contextPercent?: number
}

export interface AgentUsage {
    id?: string
    status?:
        | 'unloaded'
        | 'idle'
        | 'running'
        | 'stopping'
        | 'compacting'
        | 'error'
        | string
    model?: string
    thinking?: ThinkingLevel | string
    thinkingLevels?: (ThinkingLevel | string)[]
    contextTokens?: number
    contextWindow?: number
    contextKnown?: boolean
    estimatedTokens?: number
    reserveTokens?: number
    autoCompact?: boolean
    availableTokens?: number
    remainingTokens?: number
    percent?: number
    sessionTokens?: number
    totalTokens?: number
    messages?: number
    systemTokens?: number
    toolTokens?: number
    skillTokens?: number
    userTokens?: number
    assistantTokens?: number
    toolResultTokens?: number
    conversationTokens?: number
    lastNotice?: string
}

export interface AgentModelInfo {
    ref: string
    id?: string
    name?: string
    label?: string
    provider?: string
    reasoning?: boolean
    thinkingLevels?: (ThinkingLevel | string)[]
    defaultThinking?: ThinkingLevel | string
    images?: boolean
    context?: number
    favorite?: boolean
}

export interface AgentModelCatalog {
    list(): Promise<AgentModelInfo[]>
    getDefault(): Promise<string>
    getThinkingLevels?(modelRef?: string): Promise<string[]>
    getDefaultThinking?(modelRef?: string): Promise<string>
}

export interface AgentBackend {
    // ── Required minimal capability set ────────────────────────────────
    listSessions(workspaceId?: string): Promise<AgentSession[]>
    createSession(args: {
        workspaceId: string
        title: string
        access: SessionAccess
        model?: string
        thinkingLevel?: string
    }): Promise<AgentSession>
    sendMessage(sessionId: string, prompt: string): Promise<number>
    pollReply(sessionId: string, turn: number): Promise<AgentReply>
    stopSession?(sessionId: string): Promise<void>

    // ── Optional multimodal & runtime controls (feature-detected) ─────
    sendImages?(
        sessionId: string,
        prompt: string,
        images: ChatImage[],
    ): Promise<number>
    getStatus?(sessionId: string): Promise<AgentSessionStatus | null>
    getUsage?(sessionId: string): Promise<AgentUsage | null>
    setModel?(sessionId: string, modelRef: string): Promise<void>
    setThinking?(sessionId: string, level: string): Promise<void>
    compact?(sessionId: string): Promise<{ status: string }>

    // ── Optional model catalog ─────────────────────────────────────────
    models?: AgentModelCatalog
}

export interface FeishuCoreDeps {
    config: RuntimeConfig
    transport: Transport
    store: StateStore
    workspace: WorkspaceFS
    /** Optional in MCP-only setups; required for full bot runtime. */
    agent?: AgentBackend
    logger?: Logger
}

let activeRuntime: FeishuCoreDeps | null = null

export function configureRuntime(deps: FeishuCoreDeps): FeishuCoreDeps {
    activeRuntime = deps
    return deps
}

export function getRuntime(): FeishuCoreDeps {
    if (!activeRuntime) {
        throw Error(
            'feishu-core runtime is not configured. Call configureRuntime(deps) first.',
        )
    }
    return activeRuntime
}

export function hasRuntime(): boolean {
    return activeRuntime !== null
}

export function resetRuntime(): void {
    activeRuntime = null
}

export function requireAgent(
    deps: FeishuCoreDeps = getRuntime(),
): AgentBackend {
    if (!deps.agent) {
        throw Error('AgentBackend is not configured in feishu-core runtime.')
    }
    return deps.agent
}

export function isWorkspaceDownloadSupported(
    deps: FeishuCoreDeps | null = activeRuntime,
): boolean {
    return typeof deps?.workspace?.downloadToWorkspace === 'function'
}

export function isAgentSendImagesSupported(
    deps: FeishuCoreDeps | null = activeRuntime,
): boolean {
    return typeof deps?.agent?.sendImages === 'function'
}
