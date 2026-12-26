import { createHash } from 'node:crypto'
import {
    mkdir,
    readFile,
    realpath,
    rename,
    stat,
    writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import {
    basename,
    dirname,
    isAbsolute,
    join,
    relative,
    resolve,
} from 'node:path'
import {
    type AgentBackend,
    type DownloadResult,
    type DownloadToWorkspaceArgs,
    type FeishuCoreDeps,
    type FeishuRegion,
    type HttpRequest,
    type HttpResponse,
    type Logger,
    type RuntimeConfig,
    type SocketConnection,
    type SocketMessage,
    type StateStore,
    type Transport,
    type WorkspaceFS,
    type WorkspaceInfo,
} from '@feishu-agent-bridge/core'

export interface NodeWorkspaceFS extends WorkspaceFS {
    resolveWorkspaceDir(workspaceId: string): string | undefined
    setLinkedWorkspaces(paths: string[]): void
    defaultLinkedWorkspaceId?: string
}

export interface NodeAdapterOptions {
    /** Directory for state.json, secrets.json, and managed workspaces. Defaults to ~/.feishu-agent-bridge */
    dataDir?: string
    /** User project directories exposed as selectable workspaces in Feishu. */
    workspaces?: string[]
    /** Create an isolated empty managed directory per Feishu scope instead of defaulting to the first --workspace. */
    isolatedWorkspaces?: boolean
    /** Extra directories permitted for feishu_send_file local uploads. */
    allowedReadRoots?: string[]
    /** Allow FEISHU_APP_ID / FEISHU_APP_SECRET / FEISHU_OWNER_OPEN_ID env fallback (default true). */
    allowEnvCredentials?: boolean
    /** RuntimeConfig overrides (brandName, region, locale, whitelist default, limits). */
    config?: Partial<RuntimeConfig>
    /** AgentBackend instance (e.g. AcpBackend). */
    agent?: AgentBackend
    /** Optional logger. */
    logger?: Logger
}

export function defaultDataDir(): string {
    const custom = process.env.FEISHU_BRIDGE_HOME?.trim()
    if (custom) return resolve(custom)
    return join(homedir(), '.feishu-agent-bridge')
}

function isInsideRoot(realRoot: string, realTarget: string): boolean {
    const rel = relative(realRoot, realTarget)
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function stableWorkspaceId(prefix: string, seed: string): string {
    const digest = createHash('sha256').update(seed).digest('hex').slice(0, 12)
    return `${prefix}_${digest}`
}

async function readStreamWithLimit(
    res: Response,
    maxBytes?: number,
): Promise<Uint8Array> {
    if (!res.body) return new Uint8Array(0)
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
        while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (!value) continue
            total += value.byteLength
            if (maxBytes !== undefined && total > maxBytes) {
                await reader.cancel().catch(() => {})
                throw Error('E_LIMIT: response body too large')
            }
            chunks.push(value)
        }
    } finally {
        reader.releaseLock()
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
        merged.set(chunk, offset)
        offset += chunk.byteLength
    }
    return merged
}

function collectHeaders(headers: Headers): Record<string, string[]> {
    const out: Record<string, string[]> = {}
    headers.forEach((value, key) => {
        const lower = key.toLowerCase()
        if (!out[lower]) out[lower] = []
        out[lower].push(value)
    })
    return out
}

export function createNodeTransport(
    options: {
        resolveWorkspaceDir?: (workspaceId: string) => string | undefined
        assertReadableLocalFile?: (localPath: string) => Promise<void>
    } = {},
): Transport {
    return {
        async request(req: HttpRequest): Promise<HttpResponse> {
            const method = (req.method || 'GET').toUpperCase()
            const headers: Record<string, string> = { ...(req.headers || {}) }
            let body: BodyInit | undefined

            if (req.multipart) {
                const form = new FormData()
                for (const [k, v] of Object.entries(
                    req.multipart.fields || {},
                )) {
                    form.append(k, v)
                }
                for (const file of req.multipart.files || []) {
                    let absPath = ''
                    if (file.localPath) {
                        if (options.assertReadableLocalFile) {
                            await options.assertReadableLocalFile(
                                file.localPath,
                            )
                        }
                        absPath = file.localPath
                    } else if (file.workspaceId && file.relPath) {
                        const root = options.resolveWorkspaceDir?.(
                            file.workspaceId,
                        )
                        if (!root) {
                            throw Error(
                                `Unknown workspace: ${file.workspaceId}`,
                            )
                        }
                        const candidate = resolve(root, file.relPath)
                        const realRoot = await realpath(root)
                        const realCandidate = await realpath(candidate)
                        if (!isInsideRoot(realRoot, realCandidate)) {
                            throw Error(
                                'E_ACCESS_DENIED: file escapes workspace boundary',
                            )
                        }
                        absPath = realCandidate
                    } else {
                        throw Error('Multipart file missing source path')
                    }
                    const bytes = await readFile(absPath)
                    const blob = new Blob([bytes], {
                        type: file.contentType || 'application/octet-stream',
                    })
                    form.append(
                        file.field,
                        blob,
                        file.filename || basename(absPath),
                    )
                }
                // Let fetch set the multipart boundary Content-Type header.
                for (const k of Object.keys(headers)) {
                    if (k.toLowerCase() === 'content-type') delete headers[k]
                }
                body = form
            } else if (
                req.body !== undefined &&
                method !== 'GET' &&
                method !== 'HEAD'
            ) {
                body = req.body
            }

            const timeoutMs = req.timeoutMs ?? 15000
            const controller = new AbortController()
            const timer = setTimeout(() => controller.abort(), timeoutMs)
            try {
                const res = await fetch(req.url, {
                    method,
                    headers,
                    body,
                    redirect:
                        req.redirectPolicy === 'error' ? 'manual' : 'follow',
                    signal: controller.signal,
                })
                const rawBytes = await readStreamWithLimit(
                    res,
                    req.maxResponseBytes,
                )
                const isBase64 = req.responseType === 'base64'
                return {
                    status: res.status,
                    url: res.url || req.url,
                    headers: collectHeaders(res.headers),
                    body: isBase64
                        ? Buffer.from(rawBytes).toString('base64')
                        : Buffer.from(rawBytes).toString('utf8'),
                    bodyEncoding: isBase64 ? 'base64' : 'text',
                }
            } finally {
                clearTimeout(timer)
            }
        },

        async openSocket(
            url: string,
            headers?: Record<string, string>,
        ): Promise<SocketConnection> {
            const WebSocketCtor = globalThis.WebSocket as unknown as new (
                url: string,
                options?: { headers?: Record<string, string> },
            ) => WebSocket
            if (typeof WebSocketCtor !== 'function') {
                throw Error(
                    'WebSocket is not available in this runtime. Use Bun >= 1.4 or Node >= 22.',
                )
            }

            const ws =
                headers && Object.keys(headers).length > 0
                    ? new WebSocketCtor(url, { headers })
                    : new WebSocketCtor(url)
            ws.binaryType = 'arraybuffer'

            const queue: SocketMessage[] = []
            const waiters: ((msg: SocketMessage | null) => void)[] = []
            let closed = false

            const pushMessage = (msg: SocketMessage) => {
                const waiter = waiters.shift()
                if (waiter) waiter(msg)
                else queue.push(msg)
            }

            const markClosed = () => {
                if (closed) return
                closed = true
                while (waiters.length > 0) {
                    const waiter = waiters.shift()
                    waiter?.(null)
                }
            }

            await new Promise<void>((resolveOpen, rejectOpen) => {
                let settled = false
                const onOpen = () => {
                    if (settled) return
                    settled = true
                    resolveOpen()
                }
                const onEarlyError = () => {
                    if (settled) return
                    settled = true
                    rejectOpen(Error('WebSocket connection failed'))
                }
                const onEarlyClose = () => {
                    markClosed()
                    if (settled) return
                    settled = true
                    rejectOpen(Error('WebSocket closed before open'))
                }
                ws.addEventListener('open', onOpen, { once: true })
                ws.addEventListener('error', onEarlyError, { once: true })
                ws.addEventListener('close', onEarlyClose, { once: true })
            })

            ws.addEventListener('message', (event: MessageEvent) => {
                const raw = event.data
                if (typeof raw === 'string') {
                    pushMessage({ binary: false, data: raw })
                } else if (raw instanceof ArrayBuffer) {
                    pushMessage({ binary: true, data: new Uint8Array(raw) })
                } else if (ArrayBuffer.isView(raw)) {
                    pushMessage({
                        binary: true,
                        data: new Uint8Array(
                            raw.buffer,
                            raw.byteOffset,
                            raw.byteLength,
                        ),
                    })
                } else if (raw instanceof Blob) {
                    void raw.arrayBuffer().then((buf) => {
                        pushMessage({ binary: true, data: new Uint8Array(buf) })
                    })
                }
            })

            ws.addEventListener('close', () => {
                markClosed()
            })
            ws.addEventListener('error', () => {
                markClosed()
            })

            return {
                async send(
                    data: Uint8Array | string,
                    binary: boolean,
                ): Promise<void> {
                    if (closed || ws.readyState !== ws.OPEN) {
                        throw Error('WebSocket is closed')
                    }
                    if (binary) {
                        const bytes =
                            typeof data === 'string'
                                ? new Uint8Array(Buffer.from(data, 'base64'))
                                : new Uint8Array(data)
                        ws.send(bytes)
                    } else {
                        const text =
                            typeof data === 'string'
                                ? data
                                : Buffer.from(data).toString('utf8')
                        ws.send(text)
                    }
                },
                async receive(): Promise<SocketMessage | null> {
                    if (queue.length > 0) return queue.shift()!
                    if (closed) return null
                    return new Promise<SocketMessage | null>((resolveMsg) => {
                        waiters.push(resolveMsg)
                    })
                },
                async close(): Promise<void> {
                    if (!closed) {
                        try {
                            ws.close()
                        } catch {}
                        markClosed()
                    }
                },
            }
        },
    }
}

class JsonFileMap {
    private cache: Record<string, string> | null = null
    private queue: Promise<void> = Promise.resolve()

    constructor(
        private readonly filePath: string,
        private readonly fileMode: number,
    ) {}

    private async load(): Promise<Record<string, string>> {
        if (this.cache) return this.cache
        try {
            const raw = await readFile(this.filePath, 'utf8')
            const parsed = JSON.parse(raw)
            if (
                parsed &&
                typeof parsed === 'object' &&
                !Array.isArray(parsed)
            ) {
                this.cache = { ...(parsed as Record<string, string>) }
                return this.cache
            }
        } catch {}
        this.cache = {}
        return this.cache
    }

    private async persist(data: Record<string, string>): Promise<void> {
        const dir = dirname(this.filePath)
        await mkdir(dir, { recursive: true, mode: 0o700 })
        const tmp = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
        await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', {
            encoding: 'utf8',
            mode: this.fileMode,
        })
        await rename(tmp, this.filePath)
    }

    private serialize<T>(fn: () => Promise<T>): Promise<T> {
        const next = this.queue.then(fn)
        this.queue = next.then(
            () => {},
            () => {},
        )
        return next
    }

    async get(key: string): Promise<string | undefined> {
        return this.serialize(async () => {
            const data = await this.load()
            return Object.prototype.hasOwnProperty.call(data, key)
                ? data[key]
                : undefined
        })
    }

    async set(key: string, value: string): Promise<void> {
        return this.serialize(async () => {
            const data = await this.load()
            data[key] = value
            await this.persist(data)
        })
    }

    async delete(key: string): Promise<void> {
        return this.serialize(async () => {
            const data = await this.load()
            if (!Object.prototype.hasOwnProperty.call(data, key)) return
            delete data[key]
            await this.persist(data)
        })
    }
}

function envAccountJson(): string | undefined {
    const app = process.env.FEISHU_APP_ID?.trim()
    const secret = process.env.FEISHU_APP_SECRET?.trim()
    const owner = process.env.FEISHU_OWNER_OPEN_ID?.trim()
    if (!app || !secret || !owner) return undefined
    const region: FeishuRegion =
        process.env.FEISHU_REGION?.trim().toLowerCase() === 'lark'
            ? 'lark'
            : 'feishu'
    return JSON.stringify({
        app,
        secret,
        owner,
        lark: region === 'lark',
        region,
        authMode: 'manual',
        binding: 'env',
    })
}

export function createFileStateStore(
    dataDir: string = defaultDataDir(),
    allowEnvCredentials = true,
): StateStore {
    const kvFile = new JsonFileMap(join(dataDir, 'state.json'), 0o600)
    const secretsFile = new JsonFileMap(join(dataDir, 'secrets.json'), 0o600)
    return {
        kv: {
            get: (k) => kvFile.get(k),
            set: (k, v) => kvFile.set(k, v),
            delete: (k) => kvFile.delete(k),
        },
        secrets: {
            async get(k) {
                const stored = await secretsFile.get(k)
                if (stored !== undefined) return stored
                if (allowEnvCredentials && k === 'account') {
                    return envAccountJson()
                }
                return undefined
            },
            set: (k, v) => secretsFile.set(k, v),
            delete: (k) => secretsFile.delete(k),
        },
    }
}

interface ManagedWorkspaceRecord {
    id: string
    name: string
    path: string
}

export function createLocalWorkspaceFS(options: {
    managedRoot: string
    linkedWorkspaces?: string[]
    allowedReadRoots?: string[]
}): NodeWorkspaceFS {
    const managedRoot = resolve(options.managedRoot)
    const indexPath = join(managedRoot, '.workspaces.json')
    const buildLinked = (paths: string[]) =>
        paths.map((rawPath) => {
            const abs = resolve(rawPath)
            return {
                id: stableWorkspaceId('linked', abs),
                name: basename(abs) || abs,
                path: abs,
                kind: 'linked' as const,
                managed: false,
            }
        })
    let linked = buildLinked(options.linkedWorkspaces || [])
    const managedMap = new Map<string, ManagedWorkspaceRecord>()
    let loadedIndex = false

    async function ensureIndexLoaded(): Promise<void> {
        if (loadedIndex) return
        loadedIndex = true
        try {
            const raw = await readFile(indexPath, 'utf8')
            const list = JSON.parse(raw)
            if (Array.isArray(list)) {
                for (const item of list) {
                    if (
                        item &&
                        typeof item.id === 'string' &&
                        typeof item.name === 'string' &&
                        typeof item.path === 'string'
                    ) {
                        managedMap.set(item.id, item)
                    }
                }
            }
        } catch {}
    }

    async function saveIndex(): Promise<void> {
        await mkdir(managedRoot, { recursive: true, mode: 0o700 })
        const tmp = `${indexPath}.${process.pid}.${Date.now()}.tmp`
        await writeFile(
            tmp,
            JSON.stringify([...managedMap.values()], null, 2) + '\n',
            { encoding: 'utf8', mode: 0o600 },
        )
        await rename(tmp, indexPath)
    }

    function resolveWorkspaceDir(workspaceId: string): string | undefined {
        const linkedHit = linked.find((w) => w.id === workspaceId)
        if (linkedHit) return linkedHit.path
        const managedHit = managedMap.get(workspaceId)
        if (managedHit) return managedHit.path
        return undefined
    }

    async function allowedRealRoots(): Promise<string[]> {
        await ensureIndexLoaded()
        await mkdir(managedRoot, { recursive: true, mode: 0o700 })
        const candidates = [
            managedRoot,
            ...linked.map((w) => w.path),
            ...(options.allowedReadRoots || []).map((p) => resolve(p)),
        ]
        const roots: string[] = []
        for (const c of candidates) {
            try {
                roots.push(await realpath(c))
            } catch {}
        }
        return roots
    }

    const fsAdapter: NodeWorkspaceFS = {
        resolveWorkspaceDir,
        setLinkedWorkspaces(paths: string[]) {
            linked = buildLinked(paths)
            fsAdapter.defaultLinkedWorkspaceId = linked[0]?.id
        },
        defaultLinkedWorkspaceId: linked[0]?.id,

        async listWorkspaces(): Promise<WorkspaceInfo[]> {
            await ensureIndexLoaded()
            const managed: WorkspaceInfo[] = [...managedMap.values()].map(
                (item) => ({
                    id: item.id,
                    name: item.name,
                    path: item.path,
                    kind: 'managed',
                    managed: true,
                }),
            )
            return [...linked, ...managed]
        },

        async createWorkspace(name: string): Promise<WorkspaceInfo> {
            await ensureIndexLoaded()
            const id = stableWorkspaceId(
                'ws',
                `${name}:${Date.now()}:${Math.random()}`,
            )
            const dirPath = join(managedRoot, id)
            await mkdir(dirPath, { recursive: true, mode: 0o700 })
            const record: ManagedWorkspaceRecord = { id, name, path: dirPath }
            managedMap.set(id, record)
            await saveIndex()
            return {
                id,
                name,
                path: dirPath,
                kind: 'managed',
                managed: true,
            }
        },

        async ensureWorkspace(name: string): Promise<WorkspaceInfo> {
            await ensureIndexLoaded()
            for (const item of managedMap.values()) {
                if (item.name === name) {
                    return {
                        id: item.id,
                        name: item.name,
                        path: item.path,
                        kind: 'managed',
                        managed: true,
                    }
                }
            }
            return fsAdapter.createWorkspace(name)
        },

        async downloadToWorkspace(
            args: DownloadToWorkspaceArgs,
        ): Promise<DownloadResult> {
            await ensureIndexLoaded()
            const rootDir = resolveWorkspaceDir(args.workspaceId)
            if (!rootDir) {
                throw Error(`Unknown workspace: ${args.workspaceId}`)
            }
            if (
                !args.relPath ||
                isAbsolute(args.relPath) ||
                args.relPath.split(/[\\/]/).includes('..')
            ) {
                throw Error('E_INVALID_ARGUMENT: invalid relative path')
            }
            await mkdir(rootDir, { recursive: true, mode: 0o700 })
            const realRoot = await realpath(rootDir)
            const targetPath = resolve(realRoot, args.relPath)
            if (!isInsideRoot(realRoot, targetPath)) {
                throw Error('E_ACCESS_DENIED: download path escapes workspace')
            }
            const targetDir = dirname(targetPath)
            await mkdir(targetDir, { recursive: true, mode: 0o700 })
            const realTargetDir = await realpath(targetDir)
            if (!isInsideRoot(realRoot, realTargetDir)) {
                throw Error(
                    'E_ACCESS_DENIED: download directory symlink escapes workspace',
                )
            }

            const timeoutMs = args.timeoutMs ?? 30000
            const controller = new AbortController()
            const timer = setTimeout(() => controller.abort(), timeoutMs)
            try {
                const res = await fetch(args.url, {
                    method: 'GET',
                    headers: args.headers,
                    redirect:
                        args.redirectPolicy === 'error' ? 'manual' : 'follow',
                    signal: controller.signal,
                })
                if (res.status !== 200) {
                    return {
                        status: res.status,
                        relPath: args.relPath,
                        absPath: '',
                        size: 0,
                    }
                }
                const bytes = await readStreamWithLimit(res, args.maxBytes)
                const finalPath = join(realTargetDir, basename(targetPath))
                await writeFile(finalPath, bytes, { mode: 0o600 })
                const realFinal = await realpath(finalPath)
                if (!isInsideRoot(realRoot, realFinal)) {
                    throw Error(
                        'E_ACCESS_DENIED: downloaded file escapes workspace',
                    )
                }
                const contentType = res.headers.get('content-type') || undefined
                return {
                    status: res.status,
                    relPath: relative(realRoot, realFinal).replace(/\\/g, '/'),
                    absPath: realFinal,
                    size: bytes.byteLength,
                    ...(contentType ? { contentType } : {}),
                }
            } finally {
                clearTimeout(timer)
            }
        },

        async assertReadableLocalFile(localPath: string): Promise<void> {
            const roots = await allowedRealRoots()
            let realTarget: string
            try {
                realTarget = await realpath(localPath)
            } catch {
                throw Error(`File not found or inaccessible: ${localPath}`)
            }
            const info = await stat(realTarget)
            if (!info.isFile()) {
                throw Error(`Path is not a regular file: ${localPath}`)
            }
            const permitted = roots.some((root) =>
                isInsideRoot(root, realTarget),
            )
            if (!permitted) {
                throw Error(
                    `E_ACCESS_DENIED: "${localPath}" is outside allowed workspace directories.`,
                )
            }
        },
    }

    return fsAdapter
}

export function createNodeRuntime(options: NodeAdapterOptions = {}): {
    deps: FeishuCoreDeps
    workspace: NodeWorkspaceFS
    dataDir: string
} {
    const dataDir = resolve(options.dataDir || defaultDataDir())
    const workspace = createLocalWorkspaceFS({
        managedRoot: join(dataDir, 'workspaces'),
        linkedWorkspaces: options.workspaces,
        allowedReadRoots: options.allowedReadRoots,
    })
    const transport = createNodeTransport({
        resolveWorkspaceDir: (id) => workspace.resolveWorkspaceDir(id),
        assertReadableLocalFile: (p) => workspace.assertReadableLocalFile!(p),
    })
    const store = createFileStateStore(
        dataDir,
        options.allowEnvCredentials ?? true,
    )
    const openOrigin =
        options.config?.endpoints?.openOrigin ||
        process.env.FEISHU_OPEN_ORIGIN?.trim() ||
        undefined
    const accountsOrigin =
        options.config?.endpoints?.accountsOrigin ||
        process.env.FEISHU_ACCOUNTS_ORIGIN?.trim() ||
        undefined
    const endpoints =
        openOrigin || accountsOrigin
            ? {
                  ...(openOrigin ? { openOrigin } : {}),
                  ...(accountsOrigin ? { accountsOrigin } : {}),
              }
            : undefined
    const defaultWorkspaceId =
        options.config?.defaultWorkspaceId ??
        (options.isolatedWorkspaces
            ? undefined
            : workspace.defaultLinkedWorkspaceId)
    const config: RuntimeConfig = {
        brandName: options.config?.brandName || 'Agent',
        hostName: options.config?.hostName || 'Feishu Agent Bridge',
        region: options.config?.region || 'feishu',
        endpoints,
        registrationSource:
            options.config?.registrationSource || 'feishu-agent-bridge',
        defaultWhitelistEnabled:
            options.config?.defaultWhitelistEnabled ?? true,
        defaultWorkspaceId,
        limits: {
            maxInlineImageBytes:
                options.config?.limits?.maxInlineImageBytes ?? 2 * 1024 * 1024,
            maxFileBytes:
                options.config?.limits?.maxFileBytes ?? 30 * 1024 * 1024,
            maxConcurrentDispatches:
                options.config?.limits?.maxConcurrentDispatches ?? 6,
        },
        getLocale:
            options.config?.getLocale ??
            (() => process.env.FEISHU_BRIDGE_LOCALE || 'zh-Hans'),
        loadLocaleAsset: options.config?.loadLocaleAsset,
    }
    return {
        dataDir,
        workspace,
        deps: {
            config,
            transport,
            store,
            workspace,
            agent: options.agent,
            logger: options.logger,
        },
    }
}
