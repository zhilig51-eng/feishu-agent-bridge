import {
    type Account,
    chatId,
    getAccount,
    load,
    messageId,
    openId,
    provider,
    save,
} from './api'
import { splitReply } from './background'
import { type FeishuFileType, sanitizeFileName, validFileKey } from './files'
import { getRuntime, isWorkspaceDownloadSupported } from './ports'
import {
    formatHistoryLine,
    type HistoryMessage,
    isHistoryPermissionError,
    parseApiMessage,
    threadIdPattern,
} from './history'
import { validImageKey } from './images'
import { type Mention, outputMentions } from './mentions'
import {
    type DiscoveredGroup,
    emptyPolicy,
    folderKey,
    inbox,
    key,
    type Policy,
    whitelistEntries,
} from './routing'

type ParsedScope =
    | { kind: 'topic'; scope: string; chatId: string; rootMessageId: string }
    | { kind: 'group'; scope: string; chatId: string }
    | { kind: 'dm'; scope: string; chatId: string; peerId: string }

function parseScope(scope: string): ParsedScope | null {
    const parts = scope.split(':')
    if (
        parts[0] === 'topic' &&
        parts.length === 3 &&
        chatId.test(parts[1]) &&
        messageId.test(parts[2])
    )
        return {
            kind: 'topic',
            scope,
            chatId: parts[1],
            rootMessageId: parts[2],
        }
    if (parts[0] === 'group' && parts.length === 2 && chatId.test(parts[1]))
        return { kind: 'group', scope, chatId: parts[1] }
    if (
        parts[0] === 'dm' &&
        parts.length === 3 &&
        chatId.test(parts[1]) &&
        openId.test(parts[2])
    )
        return { kind: 'dm', scope, chatId: parts[1], peerId: parts[2] }
    return null
}

async function collectMentions(
    a: Account,
    scopes: string[],
    targetScope?: string,
    targetChatId?: string,
): Promise<Mention[]> {
    const seen = new Set<string>()
    const result: Mention[] = []
    const add = (items: Mention[]) => {
        for (const item of items) {
            if (!openId.test(item.id) || seen.has(item.id)) continue
            seen.add(item.id)
            result.push(item)
        }
    }
    if (targetScope)
        add(await load<Mention[]>(key(a, 'mentions', targetScope), []))
    if (targetChatId) {
        for (const s of scopes) {
            if (s === targetScope) continue
            const parsed = parseScope(s)
            if (parsed && parsed.chatId === targetChatId)
                add(await load<Mention[]>(key(a, 'mentions', s), []))
        }
    }
    if (!seen.has(a.owner) && openId.test(a.owner))
        result.push({ id: a.owner, name: a.owner, bot: false })
    return result
}

function appendExplicitMentions(text: string, known: Mention[]) {
    const seen = new Set(known.map((m) => m.id))
    const merged = [...known]
    const tags =
        /<at\s+(?:user_id|bot_id|open_id|id)\s*=\s*["']?(ou_[\w-]+)["']?\s*>([^<>]*)<\/at\s*>/gi
    let match
    while ((match = tags.exec(text))) {
        const id = match[1]
        if (!openId.test(id) || seen.has(id)) continue
        seen.add(id)
        const name =
            match[2]
                .replace(/[<>&\r\n]/g, '')
                .trim()
                .slice(0, 80) || id
        merged.push({ id, name, bot: false })
    }
    return merged
}

const nonce = () =>
    Date.now().toString(36) + Math.random().toString(36).slice(2)

export interface ListTargetsArgs {
    scope?: string
    chatId?: string
}

export interface TargetArgs {
    scope?: string
    chatId?: string
    openId?: string
    replyToMessageId?: string
    replyInThread?: boolean
}

export interface SendMessageArgs extends TargetArgs {
    text: string
}

export interface SendFileArgs extends TargetArgs {
    filePath: string
    fileName?: string
    fileType?: FeishuFileType
}

export interface ReadHistoryArgs {
    scope?: string
    chatId?: string
    threadId?: string
    messageId?: string
    limit?: number
    startTime?: string
    endTime?: string
}

export interface DownloadAttachmentArgs {
    messageId: string
    key?: string
    type?: 'file' | 'image'
    fileName?: string
    scope?: string
}

function resolveTarget(args: TargetArgs) {
    const scopeArg = typeof args.scope === 'string' ? args.scope.trim() : ''
    const chatArg = typeof args.chatId === 'string' ? args.chatId.trim() : ''
    const openArg = typeof args.openId === 'string' ? args.openId.trim() : ''
    const replyArg =
        typeof args.replyToMessageId === 'string'
            ? args.replyToMessageId.trim()
            : ''

    let mode: 'reply' | 'chat' | 'user'
    let target: string
    let thread = Boolean(args.replyInThread)
    let resolvedScope = ''
    let resolvedChatId = ''

    if (scopeArg) {
        const parsed = parseScope(scopeArg)
        if (!parsed)
            throw Error(
                'Invalid scope. Expected topic:<chat_id>:<root_message_id>, group:<chat_id>, or dm:<chat_id>:<open_id>.',
            )
        resolvedScope = parsed.scope
        resolvedChatId = parsed.chatId
        if (replyArg) {
            if (!messageId.test(replyArg))
                throw Error('Invalid replyToMessageId. Expected om_...')
            mode = 'reply'
            target = replyArg
            thread =
                args.replyInThread !== undefined
                    ? Boolean(args.replyInThread)
                    : parsed.kind === 'topic'
        } else if (parsed.kind === 'topic') {
            mode = 'reply'
            target = parsed.rootMessageId
            thread = true
        } else {
            mode = 'chat'
            target = parsed.chatId
        }
    } else if (replyArg) {
        if (!messageId.test(replyArg))
            throw Error('Invalid replyToMessageId. Expected om_...')
        if (chatArg) {
            if (!chatId.test(chatArg))
                throw Error('Invalid chatId. Expected oc_...')
            resolvedChatId = chatArg
        }
        mode = 'reply'
        target = replyArg
    } else if (chatArg) {
        if (!chatId.test(chatArg))
            throw Error('Invalid chatId. Expected oc_...')
        resolvedChatId = chatArg
        mode = 'chat'
        target = chatArg
    } else if (openArg) {
        if (!openId.test(openArg))
            throw Error('Invalid openId. Expected ou_...')
        mode = 'user'
        target = openArg
    } else {
        throw Error(
            'Specify a target: scope, chatId, openId, or replyToMessageId.',
        )
    }
    return { mode, target, thread, resolvedScope, resolvedChatId }
}

export async function listTargets(args: ListTargetsArgs = {}) {
    const a = await getAccount()
    if (!a) return { linked: false, groups: [], scopes: [] }
    const [policy, discovered, q, receiveEnabled] = await Promise.all([
        load<Policy>(key(a, 'policy'), emptyPolicy),
        load<DiscoveredGroup[]>(key(a, 'discoveredGroups'), []),
        inbox(a),
        load<boolean>(key(a, 'receiveEnabled'), true),
    ])
    const groupNames = new Map<string, string>()
    for (const g of discovered) groupNames.set(g.id, g.name)
    const groupIds = new Set<string>([
        ...discovered.map((g) => g.id),
        ...policy.groups,
    ])
    const groups = [...groupIds]
        .filter((id) => chatId.test(id) && (!args.chatId || id === args.chatId))
        .map((id) => ({
            chatId: id,
            name: groupNames.get(id) || id,
            approved: policy.groups.includes(id),
        }))

    const scopeList = q.scopes.filter((s) => {
        if (args.scope && s !== args.scope) return false
        if (args.chatId) {
            const parsed = parseScope(s)
            if (!parsed || parsed.chatId !== args.chatId) return false
        }
        return true
    })
    const scopes = await Promise.all(
        scopeList.map(async (s) => {
            const parsed = parseScope(s)
            const mentions = await load<Mention[]>(key(a, 'mentions', s), [])
            if (!parsed) return { scope: s, mentions }
            const base = {
                scope: s,
                kind: parsed.kind,
                chatId: parsed.chatId,
                mentions,
            }
            if (parsed.kind === 'topic')
                return {
                    ...base,
                    rootMessageId: parsed.rootMessageId,
                    groupName: groupNames.get(parsed.chatId) || parsed.chatId,
                    approved: policy.groups.includes(parsed.chatId),
                }
            if (parsed.kind === 'group')
                return {
                    ...base,
                    groupName: groupNames.get(parsed.chatId) || parsed.chatId,
                    approved: policy.groups.includes(parsed.chatId),
                }
            return { ...base, peerId: parsed.peerId }
        }),
    )

    const entries = whitelistEntries(policy)
    return {
        linked: true,
        app: a.app,
        owner: a.owner,
        lark: a.lark,
        receiveEnabled,
        allowBotMentions: !!policy.allowBotMentions,
        whitelistEnabled: !!policy.whitelistEnabled,
        whitelist: entries.map((e) => e.id),
        whitelistEntries: entries,
        groups,
        scopes,
    }
}

export async function sendMessage(args: SendMessageArgs) {
    const a = await getAccount()
    if (!a)
        throw Error(
            'Feishu account is not linked. Link your Feishu account in the Feishu Assistant plugin first.',
        )
    const rawText = typeof args?.text === 'string' ? args.text.trim() : ''
    if (!rawText) throw Error('Message text must not be empty.')

    const { mode, target, thread, resolvedScope, resolvedChatId } =
        resolveTarget(args)

    const [policy, q] = await Promise.all([
        load<Policy>(key(a, 'policy'), emptyPolicy),
        inbox(a),
    ])
    const allowBots = !!policy.allowBotMentions
    const known = await collectMentions(
        a,
        q.scopes,
        resolvedScope || undefined,
        resolvedChatId || undefined,
    )
    const mentionTargets = allowBots
        ? appendExplicitMentions(rawText, known)
        : known
    const rendered = outputMentions(rawText, mentionTargets, allowBots).trim()
    if (!rendered) throw Error('Rendered message text is empty.')

    const parts = splitReply(rendered)
    const api = provider(a)
    const batch = 'tool-' + nonce()
    const messageIds: string[] = []
    for (let i = 0; i < parts.length; i++) {
        const uuid = batch + '-' + i
        const id =
            mode === 'reply'
                ? await api.reply(target, parts[i], thread, uuid)
                : await api.send(
                      mode === 'chat' ? 'chat_id' : 'open_id',
                      target,
                      parts[i],
                      uuid,
                  )
        if (id) messageIds.push(id)
    }

    return {
        ok: true,
        mode,
        target,
        ...(resolvedScope ? { scope: resolvedScope } : {}),
        ...(mode === 'reply' ? { replyInThread: thread } : {}),
        parts: parts.length,
        messageIds,
        allowBotMentions: allowBots,
    }
}

const allowedFileTypes = new Set<FeishuFileType>([
    'opus',
    'mp4',
    'pdf',
    'doc',
    'xls',
    'ppt',
    'stream',
])

export async function sendFile(args: SendFileArgs) {
    const a = await getAccount()
    if (!a)
        throw Error(
            'Feishu account is not linked. Link your Feishu account in the Feishu Assistant plugin first.',
        )
    const filePath =
        typeof args?.filePath === 'string' ? args.filePath.trim() : ''
    if (!filePath || !/^(?:\/|[A-Za-z]:[\\/])/.test(filePath))
        throw Error(
            'filePath must be an absolute path to a local file (e.g. /path/to/report.docx).',
        )

    const { workspace } = getRuntime()
    if (typeof workspace.assertReadableLocalFile === 'function') {
        await workspace.assertReadableLocalFile(filePath)
    }

    const { mode, target, thread, resolvedScope } = resolveTarget(args)
    const baseName = filePath.split(/[\\/]/).pop() || 'file'
    const fileName = sanitizeFileName(
        typeof args.fileName === 'string' && args.fileName.trim()
            ? args.fileName.trim()
            : baseName,
        'file',
    )
    const fileType =
        args.fileType && allowedFileTypes.has(args.fileType)
            ? args.fileType
            : undefined

    const api = provider(a)
    const uploaded = await api.uploadFile(
        { localPath: filePath },
        fileName,
        fileType,
    )
    const uuid = 'tool-file-' + nonce()
    const sentId =
        mode === 'reply'
            ? await api.replyFile(target, uploaded.fileKey, thread, uuid)
            : await api.sendFile(
                  mode === 'chat' ? 'chat_id' : 'open_id',
                  target,
                  uploaded.fileKey,
                  uuid,
              )

    return {
        ok: true,
        mode,
        target,
        ...(resolvedScope ? { scope: resolvedScope } : {}),
        ...(mode === 'reply' ? { replyInThread: thread } : {}),
        fileKey: uploaded.fileKey,
        fileName: uploaded.fileName,
        fileType: uploaded.fileType,
        ...(sentId ? { messageId: sentId } : {}),
    }
}

export async function readHistory(args: ReadHistoryArgs = {}) {
    const a = await getAccount()
    if (!a)
        throw Error(
            'Feishu account is not linked. Link your Feishu account in the Feishu Assistant plugin first.',
        )
    const scopeArg = typeof args.scope === 'string' ? args.scope.trim() : ''
    const chatArg = typeof args.chatId === 'string' ? args.chatId.trim() : ''
    const threadArg =
        typeof args.threadId === 'string' ? args.threadId.trim() : ''
    const msgArg =
        typeof args.messageId === 'string' ? args.messageId.trim() : ''
    const limit = Math.max(
        1,
        Math.min(50, Math.floor(Number(args.limit) || 20)),
    )
    const startTime =
        typeof args.startTime === 'string' &&
        /^\d+$/.test(args.startTime.trim())
            ? args.startTime.trim()
            : undefined
    const endTime =
        typeof args.endTime === 'string' && /^\d+$/.test(args.endTime.trim())
            ? args.endTime.trim()
            : undefined

    const parsedScope = scopeArg ? parseScope(scopeArg) : null
    if (scopeArg && !parsedScope)
        throw Error(
            'Invalid scope. Expected topic:<chat_id>:<root_message_id>, group:<chat_id>, or dm:<chat_id>:<open_id>.',
        )
    if (chatArg && !chatId.test(chatArg))
        throw Error('Invalid chatId. Expected oc_...')
    if (threadArg && !threadIdPattern.test(threadArg))
        throw Error('Invalid threadId. Expected omt_...')
    if (msgArg && !messageId.test(msgArg))
        throw Error('Invalid messageId. Expected om_...')

    if (!msgArg && !threadArg && !parsedScope && !chatArg)
        throw Error(
            'Specify a target: scope, chatId, threadId, or messageId. Call feishu_list_targets first to find recent scopes and chatIds.',
        )

    const resolvedChatId = parsedScope?.chatId || chatArg || ''
    const api = provider(a)
    const q = await inbox(a)
    const names = new Map<string, string>()
    if (a.app)
        names.set(
            a.app,
            getRuntime().config.brandName ||
                getRuntime().config.hostName ||
                'Agent',
        )
    const knownMentions = await collectMentions(
        a,
        q.scopes,
        parsedScope?.scope,
        resolvedChatId || undefined,
    )
    for (const m of knownMentions) {
        if (m.id && m.name) names.set(m.id, m.name)
    }
    if (resolvedChatId) {
        const members = await api
            .groupMembers(resolvedChatId)
            .catch(() => [] as { id: string; name: string }[])
        for (const m of members) {
            if (m.id && m.name) names.set(m.id, m.name)
        }
    }

    const toOutput = (items: HistoryMessage[]) =>
        items.map((m) => ({
            messageId: m.messageId,
            ...(m.chatId ? { chatId: m.chatId } : {}),
            ...(m.rootId ? { rootId: m.rootId } : {}),
            ...(m.parentId ? { parentId: m.parentId } : {}),
            ...(m.threadId ? { threadId: m.threadId } : {}),
            msgType: m.msgType,
            senderId: m.senderId,
            senderType: m.senderType,
            ...(m.senderName ? { senderName: m.senderName } : {}),
            createTime: m.createTime,
            text: m.text,
            ...(m.files?.length ? { files: m.files } : {}),
            ...(m.images?.length ? { images: m.images } : {}),
            formatted: formatHistoryLine(m, names),
        }))

    try {
        if (msgArg) {
            const raw = await api.getMessage(msgArg)
            const parsed = parseApiMessage(raw, names, 2000)
            return {
                ok: true,
                containerType: 'message',
                containerId: msgArg,
                count: parsed ? 1 : 0,
                hasMore: false,
                messages: parsed ? toOutput([parsed]) : [],
            }
        }

        let containerType: 'chat' | 'thread'
        let containerId: string
        let fallbackMessage: HistoryMessage | null = null

        if (threadArg) {
            containerType = 'thread'
            containerId = threadArg
        } else if (parsedScope?.kind === 'topic') {
            let tid = await load(
                key(
                    a,
                    'rootThread',
                    parsedScope.chatId + ':' + parsedScope.rootMessageId,
                ),
                '',
            )
            if (!threadIdPattern.test(tid)) {
                const rootRaw = await api
                    .getMessage(parsedScope.rootMessageId)
                    .catch(() => null)
                if (
                    typeof rootRaw?.thread_id === 'string' &&
                    threadIdPattern.test(rootRaw.thread_id)
                ) {
                    tid = rootRaw.thread_id
                    await save(
                        key(
                            a,
                            'rootThread',
                            parsedScope.chatId +
                                ':' +
                                parsedScope.rootMessageId,
                        ),
                        tid,
                    ).catch(() => {})
                } else {
                    fallbackMessage = parseApiMessage(rootRaw, names, 2000)
                }
            }
            if (threadIdPattern.test(tid)) {
                containerType = 'thread'
                containerId = tid
            } else {
                return {
                    ok: true,
                    containerType: 'message',
                    containerId: parsedScope.rootMessageId,
                    scope: parsedScope.scope,
                    chatId: parsedScope.chatId,
                    count: fallbackMessage ? 1 : 0,
                    hasMore: false,
                    messages: fallbackMessage
                        ? toOutput([fallbackMessage])
                        : [],
                    note: 'This reply chain has no Feishu thread_id. Pass chatId to read recent group chat history instead.',
                }
            }
        } else {
            containerType = 'chat'
            containerId = resolvedChatId
        }

        const { items, hasMore } = await api.listMessages({
            containerIdType: containerType,
            containerId,
            pageSize: limit,
            sortType: 'ByCreateTimeDesc',
            ...(containerType === 'chat' ? { startTime, endTime } : {}),
        })
        const messages = items
            .map((item) => parseApiMessage(item, names))
            .filter((m): m is HistoryMessage => !!m && !!m.text)
            .sort(
                (x, y) => Number(x.createTime || 0) - Number(y.createTime || 0),
            )

        return {
            ok: true,
            containerType,
            containerId,
            ...(parsedScope ? { scope: parsedScope.scope } : {}),
            ...(resolvedChatId ? { chatId: resolvedChatId } : {}),
            count: messages.length,
            hasMore,
            messages: toOutput(messages),
        }
    } catch (err) {
        if (isHistoryPermissionError(err)) {
            return {
                ok: false,
                error: 'permission_denied',
                message:
                    'Feishu rejected reading chat history due to missing app permissions (im:message.group_msg is required for reading all group messages, and the bot must be a member of the chat).',
            }
        }
        throw err
    }
}

async function ensureDownloadFolder(a: Account, scope?: string) {
    if (scope) {
        const buildFolder = await load(folderKey(a, scope, 'build'), '')
        if (buildFolder) return buildFolder
        const readFolder = await load(folderKey(a, scope, 'read'), '')
        if (readFolder) return readFolder
    }
    const k = key(a, 'downloadsFolder')
    let folder = await load(k, '')
    if (folder) return folder
    const name = 'Feishu · Downloads'
    const { workspace } = getRuntime()
    const known = ((await workspace.listWorkspaces()) || []).find(
        (f) => (f.kind === 'managed' || f.managed) && f.name === name,
    )
    folder = known ? known.id : (await workspace.createWorkspace(name)).id
    await save(k, folder)
    return folder
}

export async function downloadAttachment(args: DownloadAttachmentArgs) {
    const a = await getAccount()
    if (!a)
        throw Error(
            'Feishu account is not linked. Link your Feishu account in the Feishu Assistant plugin first.',
        )
    if (!isWorkspaceDownloadSupported()) {
        const hostName =
            getRuntime().config.hostName ||
            getRuntime().config.brandName ||
            'Feishu Agent Bridge'
        throw Error(
            `This version of ${hostName} does not support downloading Feishu attachments. Please upgrade ${hostName}.`,
        )
    }
    const msgId =
        typeof args?.messageId === 'string' ? args.messageId.trim() : ''
    if (!messageId.test(msgId))
        throw Error('Invalid messageId. Expected om_...')
    const scopeArg = typeof args?.scope === 'string' ? args.scope.trim() : ''
    if (scopeArg && !parseScope(scopeArg))
        throw Error(
            'Invalid scope. Expected topic:<chat_id>:<root_message_id>, group:<chat_id>, or dm:<chat_id>:<open_id>.',
        )

    let resourceKey = typeof args?.key === 'string' ? args.key.trim() : ''
    let resourceType: 'file' | 'image' | undefined =
        args?.type === 'file' || args?.type === 'image' ? args.type : undefined
    let fileName =
        typeof args?.fileName === 'string' ? args.fileName.trim() : ''

    const api = provider(a)
    if (!resourceKey) {
        const raw = await api.getMessage(msgId)
        const parsed = parseApiMessage(raw)
        if (!parsed) throw Error('Message not found or unavailable: ' + msgId)
        if (resourceType === 'image') {
            resourceKey = parsed.images?.[0]?.imageKey || ''
        } else if (resourceType === 'file') {
            resourceKey = parsed.files?.[0]?.fileKey || ''
            if (!fileName && parsed.files?.[0]?.fileName)
                fileName = parsed.files[0].fileName
        } else if (parsed.files?.length) {
            resourceType = 'file'
            resourceKey = parsed.files[0].fileKey
            if (!fileName) fileName = parsed.files[0].fileName
        } else if (parsed.images?.length) {
            resourceType = 'image'
            resourceKey = parsed.images[0].imageKey
        }
        if (!resourceKey)
            throw Error(
                'No downloadable file or image attachment found in message ' +
                    msgId,
            )
    }

    if (!resourceType) {
        if (validImageKey(resourceKey)) resourceType = 'image'
        else if (validFileKey(resourceKey)) resourceType = 'file'
        else throw Error('Invalid attachment key. Expected file_... or img_...')
    } else if (
        resourceType === 'image'
            ? !validImageKey(resourceKey)
            : !validFileKey(resourceKey)
    ) {
        throw Error(
            resourceType === 'image'
                ? 'Invalid image key. Expected img_...'
                : 'Invalid file key. Expected file_...',
        )
    }

    const folder = await ensureDownloadFolder(a, scopeArg || undefined)
    const msgDir = sanitizeFileName(msgId, 'msg')
    let safeName = sanitizeFileName(fileName, resourceKey)
    if (resourceType === 'image' && !/\.[a-z0-9]{2,5}$/i.test(safeName))
        safeName += '.png'
    const relPath = `attachments/${msgDir}/${safeName}`

    const saved = await api.downloadResource(
        folder,
        relPath,
        msgId,
        resourceKey,
        resourceType,
    )
    return {
        ok: true,
        messageId: msgId,
        type: resourceType,
        key: resourceKey,
        fileName: safeName,
        path: saved.path,
        absPath: saved.absPath,
        size: saved.size,
        ...(saved.contentType ? { contentType: saved.contentType } : {}),
    }
}

export interface FeishuToolSchemaDefinition {
    name: keyof typeof feishuTools
    description: string
    readOnly: boolean
    inputSchema: Record<string, unknown>
}

export const feishuTools = {
    feishu_list_targets: listTargets,
    feishu_read_history: readHistory,
    feishu_download_attachment: downloadAttachment,
    feishu_send_message: sendMessage,
    feishu_send_file: sendFile,
}

export const feishuToolDefinitions: readonly FeishuToolSchemaDefinition[] = [
    {
        name: 'feishu_list_targets',
        description:
            "List the linked Feishu/Lark bot's discovered/approved groups, recent topic/group/DM scopes (most recently active first), known @mention targets (including users and bots with open_id), and whether @mentioning other bots is enabled. Call this before feishu_read_history, feishu_send_message, or feishu_send_file to find the target scope, chatId, and mention names/IDs.",
        readOnly: true,
        inputSchema: {
            type: 'object',
            properties: {
                scope: {
                    type: 'string',
                    description:
                        'Optional exact scope filter, e.g. topic:oc_xxx:om_yyy, group:oc_xxx, or dm:oc_xxx:ou_yyy.',
                },
                chatId: {
                    type: 'string',
                    description: 'Optional Feishu chat ID filter (oc_...).',
                },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'feishu_read_history',
        description:
            'Read recent Feishu/Lark message history from a group chat, DM, topic thread, or a specific message. Returned messages include any file (fileKey, fileName) and image (imageKey) attachments which can be downloaded on demand via feishu_download_attachment. Call feishu_list_targets first to obtain the relevant chatId or scope.',
        readOnly: true,
        inputSchema: {
            type: 'object',
            properties: {
                scope: {
                    type: 'string',
                    description:
                        'Target scope from feishu_list_targets: topic:<chat_id>:<root_message_id>, group:<chat_id>, or dm:<chat_id>:<open_id>.',
                },
                chatId: {
                    type: 'string',
                    description:
                        'Feishu group or DM chat ID (oc_...) to read recent messages from.',
                },
                threadId: {
                    type: 'string',
                    description:
                        'Feishu topic thread ID (omt_...) to read messages in that thread.',
                },
                messageId: {
                    type: 'string',
                    description:
                        'Specific Feishu message ID (om_...) to inspect.',
                },
                limit: {
                    type: 'number',
                    description:
                        'Number of recent messages to fetch (1-50, default 20).',
                },
                startTime: {
                    type: 'string',
                    description:
                        'Optional Unix timestamp in seconds for the start of the query window (chatId/group/dm only).',
                },
                endTime: {
                    type: 'string',
                    description:
                        'Optional Unix timestamp in seconds for the end of the query window (chatId/group/dm only).',
                },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'feishu_download_attachment',
        description:
            'Download a file or image attachment from a Feishu/Lark message (such as one found via feishu_read_history) to a local workspace file so you can inspect its contents. Returns the local absPath.',
        readOnly: true,
        inputSchema: {
            type: 'object',
            properties: {
                messageId: {
                    type: 'string',
                    description:
                        'Feishu message ID (om_...) containing the file or image attachment.',
                },
                key: {
                    type: 'string',
                    description:
                        'Optional Feishu file_key (file_...) or image_key (img_...) from feishu_read_history. When omitted, inspects the message and downloads its first matching attachment.',
                },
                type: {
                    type: 'string',
                    enum: ['file', 'image'],
                    description:
                        "Optional attachment type ('file' or 'image'). Auto-inferred from key prefix when omitted.",
                },
                fileName: {
                    type: 'string',
                    description:
                        'Optional local filename (e.g. prd.docx or screenshot.png).',
                },
                scope: {
                    type: 'string',
                    description:
                        "Optional Feishu scope to store the downloaded attachment inside that scope's managed folder.",
                },
            },
            required: ['messageId'],
            additionalProperties: false,
        },
    },
    {
        name: 'feishu_send_message',
        description:
            'Send a Feishu/Lark text message as the linked bot to a topic thread, group chat, DM, or specific message reply. Supports @Name or <at user_id="ou_...">Name</at> mentions (respecting allowBotMentions). Prefer passing scope from feishu_list_targets when replying inside a topic.',
        readOnly: false,
        inputSchema: {
            type: 'object',
            properties: {
                text: {
                    type: 'string',
                    description:
                        'Message text to send. Use @Name or <at user_id="ou_...">Name</at> for mentions.',
                },
                scope: {
                    type: 'string',
                    description:
                        'Target scope from feishu_list_targets: topic:<chat_id>:<root_message_id>, group:<chat_id>, or dm:<chat_id>:<open_id>.',
                },
                chatId: {
                    type: 'string',
                    description:
                        'Feishu group or DM chat ID (oc_...) when not using scope.',
                },
                openId: {
                    type: 'string',
                    description:
                        'Feishu user open_id (ou_...) to send a direct message.',
                },
                replyToMessageId: {
                    type: 'string',
                    description:
                        'Optional Feishu message ID (om_...) to reply to.',
                },
                replyInThread: {
                    type: 'boolean',
                    description:
                        'When replying to a message, whether to reply inside its thread.',
                },
            },
            required: ['text'],
            additionalProperties: false,
        },
    },
    {
        name: 'feishu_send_file',
        description:
            'Upload a local file inside an allowed workspace directory and send it as a Feishu/Lark file message via the linked bot to a topic thread, group chat, DM, or specific message reply. Prefer passing scope from feishu_list_targets when replying inside a topic.',
        readOnly: false,
        inputSchema: {
            type: 'object',
            properties: {
                filePath: {
                    type: 'string',
                    description:
                        'Absolute path to the local file to upload and send (must be inside an allowed workspace directory).',
                },
                fileName: {
                    type: 'string',
                    description:
                        'Optional filename shown in Feishu. Defaults to the basename of filePath.',
                },
                fileType: {
                    type: 'string',
                    enum: ['opus', 'mp4', 'pdf', 'doc', 'xls', 'ppt', 'stream'],
                    description:
                        'Optional Feishu file_type override. Auto-inferred from extension when omitted (e.g. .docx -> doc, .pdf -> pdf, .md -> stream).',
                },
                scope: {
                    type: 'string',
                    description:
                        'Target scope from feishu_list_targets: topic:<chat_id>:<root_message_id>, group:<chat_id>, or dm:<chat_id>:<open_id>.',
                },
                chatId: {
                    type: 'string',
                    description:
                        'Feishu group or DM chat ID (oc_...) when not using scope.',
                },
                openId: {
                    type: 'string',
                    description:
                        'Feishu user open_id (ou_...) to send a direct message.',
                },
                replyToMessageId: {
                    type: 'string',
                    description:
                        'Optional Feishu message ID (om_...) to reply to.',
                },
                replyInThread: {
                    type: 'boolean',
                    description:
                        'When replying to a message, whether to reply inside its thread.',
                },
            },
            required: ['filePath'],
            additionalProperties: false,
        },
    },
]
