import {
    type Account,
    accountKey,
    chatId,
    messageId,
    openId,
    provider,
    load,
    save,
} from './api'
import { type Mention, parseMessage, outputMentions } from './mentions'
import { type FileAttachment } from './files'
import { maxImages } from './images'
import {
    getRuntime,
    hasRuntime,
    isAgentSendImagesSupported,
    isWorkspaceDownloadSupported,
    requireAgent,
} from './ports'
import { topicTitle } from './topic'
export type WhitelistAccess = 'read' | 'build'
export type WhitelistEntry = {
    id: string
    name?: string
    access: WhitelistAccess
}
export type Policy = {
    groups: string[]
    grants: string[]
    bots: boolean
    groupWide?: string[]
    allowBotMentions?: boolean
    whitelistEnabled?: boolean
    whitelist?: string[]
    whitelistEntries?: WhitelistEntry[]
}
export type DiscoveredGroup = { id: string; name: string }
export const emptyPolicy: Policy = { groups: [], grants: [], bots: false }
export function whitelistEntries(p: Policy): WhitelistEntry[] {
    const seen = new Set<string>()
    const result: WhitelistEntry[] = []
    if (Array.isArray(p.whitelistEntries)) {
        for (const item of p.whitelistEntries) {
            if (!item || !openId.test(item.id || '') || seen.has(item.id))
                continue
            seen.add(item.id)
            const name =
                typeof item.name === 'string'
                    ? item.name.trim().slice(0, 80)
                    : ''
            result.push({
                id: item.id,
                ...(name ? { name } : {}),
                access: item.access === 'build' ? 'build' : 'read',
            })
        }
        return result
    }
    for (const id of p.whitelist || []) {
        if (!openId.test(id || '') || seen.has(id)) continue
        seen.add(id)
        result.push({ id, access: 'build' })
    }
    return result
}
function isWhitelistEnabled(p: Policy): boolean {
    if (typeof p.whitelistEnabled === 'boolean') return p.whitelistEnabled
    return hasRuntime() && Boolean(getRuntime().config.defaultWhitelistEnabled)
}
export function senderAccess(
    a: Account,
    p: Policy,
    sender: string,
    bot: boolean,
): WhitelistAccess {
    if (!bot && sender === a.owner) return 'build'
    if (!isWhitelistEnabled(p)) return 'build'
    const entry = whitelistEntries(p).find((item) => item.id === sender)
    return entry?.access === 'build' ? 'build' : 'read'
}
export const key = (a: Account, kind: string, scope = '') =>
    JSON.stringify([accountKey(a), kind, scope])
export const sessionKey = (
    a: Account,
    scope: string,
    access: WhitelistAccess = 'build',
) => key(a, access === 'read' ? 'session:read' : 'session', scope)
export const folderKey = (
    a: Account,
    scope: string,
    access: WhitelistAccess = 'build',
) => key(a, access === 'read' ? 'folder:read' : 'folder', scope)
export const defaultFolderKey = (
    a: Account,
    scope: string,
    access: WhitelistAccess = 'build',
) => key(a, access === 'read' ? 'defaultFolder:read' : 'defaultFolder', scope)
export const scopeModelKey = (
    a: Account,
    scope: string,
    access: WhitelistAccess = 'build',
) => key(a, access === 'read' ? 'model:read' : 'scopeModel', scope)
export const scopeThinkingKey = (
    a: Account,
    scope: string,
    access: WhitelistAccess = 'build',
) => key(a, access === 'read' ? 'thinking:read' : 'scopeThinking', scope)
export const validThinkingLevels = [
    'off',
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
] as const
export type KnownThinkingLevel = (typeof validThinkingLevels)[number]
export function isKnownThinkingLevel(v: string): v is KnownThinkingLevel {
    return (validThinkingLevels as readonly string[]).includes(v)
}
export const scopeSessionsKey = (
    a: Account,
    scope: string,
    access: WhitelistAccess = 'build',
) => key(a, access === 'read' ? 'sessions:read' : 'sessions', scope)
export const scopeArchivedKey = (
    a: Account,
    scope: string,
    access: WhitelistAccess = 'build',
) => key(a, access === 'read' ? 'archived:read' : 'archived', scope)
export const scopeShowArchivedKey = (
    a: Account,
    scope: string,
    access: WhitelistAccess = 'build',
) => key(a, access === 'read' ? 'showArchived:read' : 'showArchived', scope)
export interface Job {
    id: string
    chat: string
    sender: string
    bot: boolean
    scope: string
    thread: boolean
    threadId?: string
    parentId?: string
    rootTitle?: string
    text: string
    rawText?: string
    group: boolean
    session?: string
    sending?: boolean
    turn?: number
    answer?: string
    progress?: boolean
    imageNotice?: 'approval' | 'unsupported'
    imageKeys?: string[]
    imageMessageId?: string
    fileNotice?: 'approval' | 'unsupported'
    files?: FileAttachment[]
    mentions?: Mention[]
    owner?: string
}
export function allowed(
    a: Account,
    p: Policy,
    j: Pick<
        Job,
        | 'group'
        | 'chat'
        | 'bot'
        | 'sender'
        | 'imageKeys'
        | 'imageNotice'
        | 'files'
        | 'fileNotice'
    >,
) {
    if (j.imageNotice === 'approval' || j.fileNotice === 'approval')
        return j.group && !j.bot && j.sender === a.owner
    if (
        (j.imageKeys?.length ||
            j.imageNotice === 'unsupported' ||
            j.files?.length ||
            j.fileNotice === 'unsupported') &&
        j.group &&
        !p.groups.includes(j.chat)
    )
        return false
    if (!j.bot && j.sender === a.owner) return true
    if (j.group && !p.groups.includes(j.chat)) return false
    if (j.bot && (!j.group || !p.bots)) return false
    if (isWhitelistEnabled(p))
        return whitelistEntries(p).some((entry) => entry.id === j.sender)
    return (
        (j.group && p.groupWide?.includes(j.chat) === true) ||
        p.grants.includes((j.group ? j.chat : 'dm') + '/' + j.sender)
    )
}
export async function route(
    a: Account,
    p: Policy,
    api: ReturnType<typeof provider>,
    event: any,
): Promise<Job | null> {
    if (
        event?.header?.event_type !== 'im.message.receive_v1' ||
        event.header.app_id !== a.app
    )
        return null
    const msg = event.event?.message,
        sender = event.event?.sender,
        who = sender?.sender_id?.open_id
    if (
        !msg ||
        !openId.test(who || '') ||
        !chatId.test(msg.chat_id || '') ||
        !messageId.test(msg.message_id || '') ||
        !['user', 'bot'].includes(sender.sender_type) ||
        !['p2p', 'group'].includes(msg.chat_type)
    )
        return null
    const j: Job = {
        id: msg.message_id,
        chat: msg.chat_id,
        sender: who,
        bot: sender.sender_type === 'bot',
        scope: '',
        thread: false,
        group: msg.chat_type === 'group',
        text: '',
        owner: a.owner,
    }
    const isAllowed = allowed(a, p, j)
    if (j.group && (isAllowed || p.groups.includes(j.chat))) {
        const bots: Mention[] = []
        if (j.bot && openId.test(who))
            bots.push({ id: who, name: '', bot: true })
        for (const m of Array.isArray(msg.mentions) ? msg.mentions : []) {
            const id =
                typeof m?.id === 'string'
                    ? m.id
                    : typeof m?.id?.open_id === 'string'
                      ? m.id.open_id
                      : ''
            if (!openId.test(id) || m?.mentioned_type !== 'bot') continue
            const name =
                typeof m.name === 'string'
                    ? m.name
                          .replace(/[<>&\r\n]/g, '')
                          .trim()
                          .slice(0, 80)
                    : ''
            if (!bots.some((b) => b.id === id))
                bots.push({ id, name, bot: true })
        }
        if (bots.length) await rememberGroupBots(a, j.chat, bots)
    }
    if (
        !isAllowed ||
        typeof msg.content !== 'string' ||
        msg.content.length > 32768
    )
        return null
    const self = j.group ? await api.self() : ''
    if (who === self) return null
    const parsed = parseMessage(msg, self, j.bot)
    if (!parsed || (j.group && !parsed.addressed)) return null
    if (typeof msg.parent_id === 'string' && messageId.test(msg.parent_id))
        j.parentId = msg.parent_id
    const parsedFiles = [...parsed.files]
    const parsedImageKeys = [...parsed.imageKeys]
    let imageMessageId: string | undefined
    if (
        (!parsedFiles.length || !parsedImageKeys.length) &&
        typeof msg.parent_id === 'string' &&
        messageId.test(msg.parent_id)
    ) {
        if (typeof api.messageMedia === 'function') {
            const parentMedia = await api
                .messageMedia(j.chat, msg.parent_id)
                .catch(() => null)
            if (parentMedia) {
                if (!parsedFiles.length && parentMedia.files.length)
                    parsedFiles.push(...parentMedia.files)
                if (!parsedImageKeys.length && parentMedia.imageKeys.length) {
                    parsedImageKeys.push(
                        ...parentMedia.imageKeys.slice(0, maxImages),
                    )
                    imageMessageId = parentMedia.messageId
                }
            }
        } else if (
            !parsedFiles.length &&
            typeof api.messageFile === 'function'
        ) {
            const parentFile = await api
                .messageFile(j.chat, msg.parent_id)
                .catch(() => null)
            if (parentFile) parsedFiles.push(parentFile)
        }
    }
    if (parsedImageKeys.length && j.group && !p.groups.includes(j.chat)) {
        j.imageNotice = 'approval'
    } else if (parsedImageKeys.length && !isAgentSendImagesSupported()) {
        j.imageNotice = 'unsupported'
    } else {
        if (parsedImageKeys.length) {
            j.imageKeys = parsedImageKeys
            if (imageMessageId) j.imageMessageId = imageMessageId
        }
        j.text = parsed.text
        j.mentions = parsed.mentions
    }
    if (!j.imageNotice && parsedFiles.length) {
        if (j.group && !p.groups.includes(j.chat)) {
            j.fileNotice = 'approval'
            j.text = ''
            j.mentions = undefined
        } else if (!isWorkspaceDownloadSupported()) {
            j.fileNotice = 'unsupported'
            j.text = ''
            j.mentions = undefined
        } else {
            j.files = parsedFiles
        }
    }
    const notice = !!(j.imageNotice || j.fileNotice)
    if (j.group) {
        if (
            (msg.root_id && !messageId.test(msg.root_id)) ||
            (msg.parent_id && !messageId.test(msg.parent_id)) ||
            (msg.thread_id && !/^omt?_[\w-]{1,128}$/.test(msg.thread_id))
        )
            return null
        const owner = !j.bot && who === a.owner
        const mediaRoot = !!(j.imageKeys || j.files) && !!msg.root_id
        const info =
            owner || !msg.thread_id
                ? await api.groupInfo(j.chat).catch((err) => {
                      if (!notice && !mediaRoot && !msg.thread_id) throw err
                      return undefined
                  })
                : undefined
        if (owner) await discover(a, j.chat, info?.name || '')
        if (
            !notice &&
            !j.text &&
            !j.imageKeys &&
            !j.files &&
            !p.groups.includes(j.chat)
        )
            return null
        if (
            !msg.thread_id &&
            info?.topic === undefined &&
            !notice &&
            !mediaRoot
        )
            throw Error('mode')
        j.thread =
            !!msg.thread_id ||
            !!info?.topic ||
            mediaRoot ||
            (notice &&
                (!!msg.root_id || !!msg.parent_id || info?.topic === undefined))
        if (j.thread) {
            let root = msg.root_id
            if (msg.thread_id) {
                j.threadId = msg.thread_id
                const alias = key(a, 'threadRoot', j.chat + ':' + msg.thread_id)
                const known = await load(alias, '')
                if (known && root && root !== known) return null
                root ||=
                    known ||
                    (await api
                        .threadRoot(j.chat, msg.thread_id)
                        .catch((err) => {
                            if (!notice) throw err
                            return ''
                        }))
                if (!root && !notice) return null
                if (!known && root) await save(alias, root)
                if (root)
                    await save(
                        key(a, 'rootThread', j.chat + ':' + root),
                        msg.thread_id,
                    )
            } else if (!root && msg.parent_id && !notice) return null
            root ||= j.id
            j.scope = 'topic:' + j.chat + ':' + root
            if (!notice && root === j.id) j.rootTitle = topicTitle(msg)
        } else j.scope = 'group:' + j.chat
    } else j.scope = 'dm:' + j.chat + ':' + who
    j.text = j.text.trim()
    j.rawText = j.text
    if (!notice && !j.text && !j.imageKeys && !j.files && (!j.thread || j.bot))
        return null
    if (j.bot && !notice) {
        j.mentions = [{ id: who, name: who, bot: true }]
        j.text = `Sender (bot): <at user_id="${who}">${who}</at>\n${j.text}`
    }
    return j
}
function discover(a: Account, id: string, name: string) {
    return serial(async () => {
        const k = key(a, 'discoveredGroups')
        const groups = await load<DiscoveredGroup[]>(k, [])
        const previous = groups.find((g) => g.id === id)
        const label = name.slice(0, 160) || previous?.name || id
        if (previous?.name === label) return
        await save(
            k,
            [{ id, name: label }, ...groups.filter((g) => g.id !== id)].slice(
                0,
                128,
            ),
        )
    })
}
function rememberGroupBots(a: Account, chat: string, incoming: Mention[]) {
    return serial(async () => {
        const k = key(a, 'knownBots', chat)
        const existing = await load<Mention[]>(k, [])
        let changed = false
        const byId = new Map<string, Mention>()
        for (const item of existing) {
            if (openId.test(item.id)) byId.set(item.id, item)
        }
        for (const b of incoming) {
            if (!openId.test(b.id) || b.id === a.owner) continue
            const prev = byId.get(b.id)
            const name = b.name || prev?.name || ''
            if (!prev || prev.name !== name) {
                byId.set(b.id, { id: b.id, name, bot: true })
                changed = true
            }
        }
        if (!changed) return
        await save(k, [...byId.values()].slice(0, 32))
    })
}
export function renderReply(
    j: Job,
    text: string,
    p: Policy,
    needsOwner = false,
) {
    return outputMentions(
        text,
        j.mentions || [],
        !!p.allowBotMentions,
        needsOwner && j.group && !p.allowBotMentions ? j.owner : undefined,
    )
}
export function rememberScopeSession(
    a: Account,
    scope: string,
    access: WhitelistAccess,
    sessionId: string,
) {
    if (!sessionId) return Promise.resolve()
    return serial(async () => {
        const k = scopeSessionsKey(a, scope, access)
        const list = await load<string[]>(k, [])
        if (list[0] === sessionId) return
        const next = [
            sessionId,
            ...list.filter(
                (id) => typeof id === 'string' && id && id !== sessionId,
            ),
        ].slice(0, 32)
        await save(k, next)
    })
}
export async function ensureScopeFolder(
    a: Account,
    scope: string,
    access: WhitelistAccess = 'build',
) {
    const topic = scope.startsWith('topic:')
    const fKey = folderKey(a, scope, access)
    const dfKey = defaultFolderKey(a, scope, access)
    let folder = await load(fKey, '')
    if (!folder) {
        const runtime = getRuntime()
        const configuredDefault = runtime.config.defaultWorkspaceId
        if (configuredDefault) {
            folder = configuredDefault
        } else {
            const prefix = access === 'read' ? 'Feishu (read) · ' : 'Feishu · '
            const name = prefix + (topic ? key(a, 'topic', scope) : scope)
            const { workspace } = runtime
            const known =
                topic &&
                ((await workspace.listWorkspaces()) || []).find(
                    (f) =>
                        (f.kind === 'managed' || f.managed) && f.name === name,
                )
            folder = known
                ? known.id
                : (await workspace.createWorkspace(name)).id
        }
        await save(fKey, folder)
        if (!(await load(dfKey, ''))) await save(dfKey, folder)
    }
    return folder
}
export async function resolveScopeModel(
    a: Account,
    scope: string,
    access: WhitelistAccess = 'build',
) {
    return (
        (await load(scopeModelKey(a, scope, access), '')) ||
        (await load(key(a, 'model'), '')) ||
        ''
    )
}
export async function resolveScopeThinking(
    a: Account,
    scope: string,
    access: WhitelistAccess = 'build',
) {
    const raw = (await load(scopeThinkingKey(a, scope, access), ''))
        .trim()
        .toLowerCase()
    return isKnownThinkingLevel(raw) ? raw : ''
}
export async function createFreshSession(
    a: Account,
    scope: string,
    options: {
        title?: () => Promise<string>
        access?: WhitelistAccess
        archiveCurrent?: boolean
    } = {},
) {
    const access = options.access || 'build'
    const topic = scope.startsWith('topic:')
    const sKey = sessionKey(a, scope, access)
    if (options.archiveCurrent) {
        const prev = await load(sKey, '')
        if (prev) {
            await serial(async () => {
                const ak = scopeArchivedKey(a, scope, access)
                const archived = await load<string[]>(ak, [])
                if (!archived.includes(prev)) {
                    await save(ak, [prev, ...archived].slice(0, 32))
                }
            })
        }
    }
    const folder = await ensureScopeFolder(a, scope, access)
    const model = (await resolveScopeModel(a, scope, access)) || undefined
    const thinking = (await resolveScopeThinking(a, scope, access)) || undefined
    const created = await requireAgent().createSession({
        workspaceId: folder,
        title: topic
            ? ((await options.title?.()) || '话题') +
              (access === 'read' ? '(飞书·只读)' : '(飞书)')
            : (access === 'read' ? 'Feishu (read) · ' : 'Feishu · ') + scope,
        access,
        model,
        ...(thinking ? { thinkingLevel: thinking } : {}),
    })
    await save(sKey, created.id)
    await rememberScopeSession(a, scope, access, created.id)
    return created.id
}
const pendingTopics = new Map<string, Promise<string>>()
export function createSession(
    a: Account,
    scope: string,
    title?: () => Promise<string>,
    access: WhitelistAccess = 'build',
) {
    if (!scope.startsWith('topic:'))
        return bindSession(a, scope, undefined, access)
    const routeKey = sessionKey(a, scope, access)
    const pending = pendingTopics.get(routeKey)
    if (pending) return pending
    const task = bindSession(a, scope, title, access).finally(() =>
        pendingTopics.delete(routeKey),
    )
    pendingTopics.set(routeKey, task)
    return task
}
async function bindSession(
    a: Account,
    scope: string,
    title?: () => Promise<string>,
    access: WhitelistAccess = 'build',
) {
    const topic = scope.startsWith('topic:')
    const sKey = sessionKey(a, scope, access)
    if (topic) {
        const existing = await load(sKey, '')
        if (existing) {
            await rememberScopeSession(a, scope, access, existing)
            return existing
        }
    }
    const folder = await ensureScopeFolder(a, scope, access)
    const sharedDefault =
        hasRuntime() && getRuntime().config.defaultWorkspaceId === folder
    if (topic && !sharedDefault) {
        const chats = (await requireAgent().listSessions(folder)) || []
        // Legacy /new could leave multiple chats. Restore the latest one.
        const existing = chats.sort(
            (a, b) =>
                (b.createdAt || 0) - (a.createdAt || 0) ||
                b.id.localeCompare(a.id),
        )[0]
        if (existing) {
            await save(sKey, existing.id)
            await rememberScopeSession(a, scope, access, existing.id)
            return existing.id
        }
    }
    return createFreshSession(a, scope, { title, access })
}
interface Inbox {
    jobs: Job[]
    seen: string[]
    streak: Record<string, number>
    scopes: string[]
}
const empty = (): Inbox => ({ jobs: [], seen: [], streak: {}, scopes: [] })
let tail = Promise.resolve()
function serial<T>(fn: () => Promise<T>) {
    const task = tail.then(fn)
    tail = task.then(
        () => {},
        () => {},
    )
    return task
}
function change<T>(a: Account, fn: (q: Inbox) => T | Promise<T>) {
    return serial(async () => {
        const q = await load(key(a, 'inbox'), empty())
        const result = await fn(q)
        await save(key(a, 'inbox'), q)
        return result
    })
}
export async function accept(a: Account, j: Job) {
    return change(a, async (q) => {
        if (q.seen.includes(j.id)) return
        if (q.jobs.length >= 16) throw Error('busy')
        const streak = q.streak[j.scope] || 0
        if (j.imageNotice || j.fileNotice) {
            if (!j.bot || streak < 2) q.jobs.push(j)
        } else if (!j.bot || streak < 2) {
            if (!q.scopes.includes(j.scope) && q.scopes.length >= 128)
                throw Error('scope-limit')
            q.streak[j.scope] = j.bot ? streak + 1 : 0
            const k = key(a, 'mentions', j.scope)
            const recent = j.mentions || []
            const history = await load<Mention[]>(k, [])
            const mentions = [
                ...recent,
                ...history.filter((m) => !recent.some((r) => r.id === m.id)),
            ].slice(0, 64)
            q.jobs.push({ ...j, mentions })
            q.scopes = [j.scope, ...q.scopes.filter((s) => s !== j.scope)]
        }
        q.seen = [...q.seen.slice(-511), j.id]
        // Leave room for the current turn's settled answer in the 256 KiB value.
        if (
            encodeURIComponent(JSON.stringify(q)).replace(/%[0-9A-F]{2}/g, 'x')
                .length > 200_000
        )
            throw Error('queue capacity')
        const queued = q.jobs[q.jobs.length - 1]
        if (queued?.id === j.id && j.mentions?.length)
            await save(key(a, 'mentions', j.scope), queued.mentions)
    })
}
export const inbox = (a: Account) => load(key(a, 'inbox'), empty())
export async function update(a: Account, j: Job, done = false) {
    await change(a, (q) => {
        const index = q.jobs.findIndex((item) => item.id === j.id)
        if (index === -1) throw Error('queue changed')
        if (done) q.jobs.splice(index, 1)
        else q.jobs[index] = j
    })
}
