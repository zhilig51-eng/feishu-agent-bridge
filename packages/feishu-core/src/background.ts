import {
    formatFilePrompt,
    formatImageFilePrompt,
    maxFiles,
    sanitizeFileName,
    type SavedFile,
} from './files'
import {
    formatHistoryContext,
    type HistoryMessage,
    parseApiMessage,
    threadIdPattern,
} from './history'
import {
    getMaxInlineImageBytes,
    isImageTooLargeError,
    maxImages,
    type ChatImage,
} from './images'
import {
    getRuntime,
    hasRuntime,
    isAgentSendImagesSupported,
    isWorkspaceDownloadSupported,
    requireAgent,
    type SocketConnection,
} from './ports'
import {
    type Account,
    accountKey,
    RejectedDelivery,
    getAccount,
    load,
    provider,
    save,
    sleep,
} from './api'
import {
    accept,
    allowed,
    createFreshSession,
    createSession,
    emptyPolicy,
    folderKey,
    inbox,
    key,
    route,
    senderAccess,
    sessionKey,
    update,
    renderReply,
    type Job,
} from './routing'
import {
    consumeSessionStopped,
    executeControlCommand,
    handleCardAction,
    isCardCallbackEvent,
    isInstantControlJob,
    parseControlCommand,
    parseNewPromptPrefix,
    rememberControlCard,
} from './control'
import { profile } from './account-settings'
import { planReceipt } from './private-actions'
import { base64, decode, fragments, ping, utf8 } from './wire'
function socketDataToBase64(data: Uint8Array | string): string {
    if (typeof data === 'string') return data
    let raw = ''
    for (let i = 0; i < data.length; i++) raw += String.fromCharCode(data[i])
    return base64(raw)
}
async function isZhLocale(): Promise<boolean> {
    try {
        const getter = getRuntime().config.getLocale
        const locale = typeof getter === 'function' ? await getter() : ''
        return String(locale || '')
            .toLowerCase()
            .startsWith('zh')
    } catch {
        return false
    }
}
let active = false,
    socket: SocketConnection | null = null,
    epoch = 0
const live = (n: number) => active && epoch === n
async function connect(
    a: Account,
    n: number,
    api: ReturnType<typeof provider>,
) {
    const endpoint = await api.endpoint(),
        conn = await getRuntime().transport.openSocket(endpoint.URL)
    if (!live(n)) {
        await conn.close()
        return
    }
    socket = conn
    let interval = Number(endpoint.ClientConfig?.PingInterval) || 120,
        lastPong = Date.now()
    const service = Number(/[?&]service_id=(\d+)/.exec(endpoint.URL)?.[1] || 0)
    const join = fragments()
    async function heartbeat() {
        while (live(n) && socket === conn) {
            await conn.send(ping(service), true)
            await sleep(Math.max(1, Math.min(interval, 600)) * 1000)
            if (Date.now() - lastPong > Math.max(interval, 60) * 3000)
                throw Error('heartbeat')
        }
    }
    void heartbeat().catch(() => {
        if (socket === conn) void conn.close().catch(() => {})
    })
    try {
        await save(key(a, 'connection'), 'connected')
        while (live(n)) {
            const m = await conn.receive()
            if (!m) break
            if (!live(n) || !m.binary) continue
            const f = decode(socketDataToBase64(m.data))
            if (f.headers.type === 'pong') {
                lastPong = Date.now()
                if (f.payload)
                    interval =
                        Number(JSON.parse(utf8(f.payload)).PingInterval) ||
                        interval
                continue
            }
            if (f.headers.type !== 'event' && f.headers.type !== 'card')
                continue
            const payload = join(f.headers, f.payload)
            if (payload === null) continue
            const start = Date.now()
            let code = 200
            let ackData: unknown = null
            try {
                const parsed = JSON.parse(utf8(payload))
                if (isCardCallbackEvent(f.headers.type, parsed)) {
                    if ((await enabled(a)) && live(n)) {
                        let timedOut = false
                        const actionTask = handleCardAction(a, parsed, api)
                        const raced = await Promise.race([
                            actionTask.then((res) => ({
                                kind: 'done' as const,
                                res,
                            })),
                            sleep(2200).then(() => ({
                                kind: 'timeout' as const,
                            })),
                        ])
                        if (raced.kind === 'done') {
                            ackData = raced.res?.response ?? null
                        } else {
                            timedOut = true
                            ackData = {
                                toast: {
                                    type: 'info',
                                    content: 'Processing…',
                                },
                            }
                            void actionTask
                                .then(async (res) => {
                                    if (
                                        timedOut &&
                                        live(n) &&
                                        res?.openMessageId &&
                                        res.response.card?.data &&
                                        typeof api.patchCard === 'function'
                                    ) {
                                        await api.patchCard(
                                            res.openMessageId,
                                            res.response.card.data,
                                        )
                                    }
                                })
                                .catch(() => {})
                        }
                    }
                } else {
                    const j = await route(
                        a,
                        await load(key(a, 'policy'), emptyPolicy),
                        api,
                        parsed,
                    )
                    if (j && (await enabled(a)) && live(n)) {
                        const delivery: Delivery = { ...j, binding: a.binding }
                        await accept(a, delivery)
                        notifyWorkers(accountKey(a))
                    }
                }
            } catch {
                code = 500
            }
            await conn.send(f.ack(code, Date.now() - start, ackData), true)
        }
    } finally {
        if (socket === conn) socket = null
        await conn.close().catch(() => {})
    }
}
export interface Delivery extends Job {
    binding?: string
    marker?: string
    needsOwner?: boolean
    receipt?: ReturnType<typeof planReceipt> | null
    receiptAttempts?: number
    receiptResult?: 'sent' | 'failed'
    creatingCard?: boolean
    cardId?: string
    started?: number
    patchText?: string
    cardContainsAnswer?: boolean
    pages?: number
    next?: number
    batch?: string
    attempts?: number
    ownerPrefix?: string
    reactionId?: string
}

// Count Unicode code points while keeping a Feishu mention intact in one message.
export function splitReply(text: string) {
    const parts: string[] = []
    let part = '',
        length = 0
    for (const match of text.matchAll(
        /<at user_id="ou_[\w-]+">[^<>]*<\/at>|[\s\S]/gu,
    )) {
        const token = match[0],
            size = Array.from(token).length
        if (length + size > 2000) {
            parts.push(part)
            part = ''
            length = 0
        }
        part += token
        length += size
    }
    if (part) parts.push(part)
    return parts
}
const nonce = () =>
    Date.now().toString(36) + Math.random().toString(36).slice(2)
async function loadInboundHistoryContext(
    a: Account,
    j: Delivery,
    anchor: string,
    isNewSession: boolean,
    api: ReturnType<typeof provider>,
): Promise<string> {
    const wantThread = j.thread && isNewSession
    const wantQuoted = !!j.parentId && j.parentId !== j.id
    if (!wantThread && !wantQuoted) return ''

    const names = new Map<string, string>()
    if (a.app)
        names.set(
            a.app,
            (hasRuntime()
                ? getRuntime().config.brandName || getRuntime().config.hostName
                : '') || 'Agent',
        )
    for (const m of j.mentions || []) {
        if (m.id && m.name) names.set(m.id, m.name)
    }

    let threadMessages: HistoryMessage[] = []
    if (wantThread) {
        try {
            let tid =
                j.threadId && threadIdPattern.test(j.threadId) ? j.threadId : ''
            if (!tid && anchor) {
                const cached = await load(
                    key(a, 'rootThread', j.chat + ':' + anchor),
                    '',
                )
                if (threadIdPattern.test(cached)) tid = cached
            }
            let rootRaw: any = null
            if (
                !tid &&
                anchor &&
                anchor !== j.id &&
                typeof api.getMessage === 'function'
            ) {
                rootRaw = await api.getMessage(anchor).catch(() => null)
                if (
                    typeof rootRaw?.thread_id === 'string' &&
                    threadIdPattern.test(rootRaw.thread_id)
                ) {
                    tid = rootRaw.thread_id
                    await save(
                        key(a, 'rootThread', j.chat + ':' + anchor),
                        tid,
                    ).catch(() => {})
                }
            }
            if (tid && typeof api.listMessages === 'function') {
                const { items } = await api.listMessages({
                    containerIdType: 'thread',
                    containerId: tid,
                    pageSize: 30,
                    sortType: 'ByCreateTimeDesc',
                })
                threadMessages = items
                    .map((item) => parseApiMessage(item, names))
                    .filter(
                        (m): m is HistoryMessage =>
                            !!m && m.messageId !== j.id && !!m.text,
                    )
                    .sort(
                        (x, y) =>
                            Number(x.createTime || 0) -
                            Number(y.createTime || 0),
                    )
            } else if (rootRaw) {
                const parsedRoot = parseApiMessage(rootRaw, names)
                if (
                    parsedRoot &&
                    parsedRoot.messageId !== j.id &&
                    parsedRoot.text &&
                    parsedRoot.messageId !== j.parentId
                ) {
                    threadMessages = [parsedRoot]
                }
            }
        } catch {
            /* Best-effort: missing history permission or network error must not block reply. */
        }
    }

    let quoted: HistoryMessage | null = null
    if (wantQuoted) {
        const fromThread = threadMessages.find(
            (m) => m.messageId === j.parentId,
        )
        if (fromThread) {
            quoted = fromThread
        } else if (typeof api.getMessage === 'function') {
            try {
                const raw = await api.getMessage(j.parentId!)
                const parsed = parseApiMessage(raw, names)
                if (parsed && parsed.text) quoted = parsed
            } catch {
                /* Best-effort: ignore unavailable or unpermitted parent message. */
            }
        }
    }

    return formatHistoryContext({ threadMessages, quoted, names })
}
async function enabled(a: Account) {
    const bound = await getAccount()
    return (
        !!bound &&
        accountKey(a) === accountKey(bound) &&
        a.secret === bound.secret &&
        a.binding === bound.binding &&
        (await load(key(a, 'receiveEnabled'), true))
    )
}
export async function dispatch(
    a: Account,
    j: Delivery,
    running: () => boolean,
    api: ReturnType<typeof provider>,
) {
    const localized = async (en: string, zh: string) =>
        (await isZhLocale()) ? zh : en
    const brandName = getRuntime().config.brandName || 'Agent'
    const hostName =
        getRuntime().config.hostName || brandName || 'Feishu Agent Bridge'
    const policyNow = () => load(key(a, 'policy'), emptyPolicy)
    const current = async () => (await enabled(a)) && running()
    const permitted = async () =>
        allowed(a, await policyNow(), j) && (await current())
    const pageKey = (i: number) => key(a, 'delivery', j.id + '/' + i)
    if (!(await current())) return
    const finish = async () => {
        for (let i = 0; i < (j.pages || 0); i++)
            await getRuntime().store.kv.delete(pageKey(i))
        await update(a, j, true)
    }
    const abandon = async (stage: string, e: unknown) => {
        if (!(await current())) throw e
        j.attempts = (j.attempts || 0) + 1
        if (!(e instanceof RejectedDelivery) && j.attempts < 3) {
            await update(a, j)
            throw e
        }
        await save(key(a, 'lastDeliveryError'), {
            id: j.id,
            stage,
            definite: e instanceof RejectedDelivery,
        })
        await finish()
    }
    if (j.binding !== a.binding || !allowed(a, await policyNow(), j)) {
        await finish()
        return
    }
    if (!j.batch) {
        j.batch = nonce()
        await update(a, j)
    }
    j.owner ??= a.owner
    const anchor = j.thread ? j.scope.split(':')[2] || j.id : j.id
    const startReaction = async () => {
        if (j.reactionId || typeof api.addReaction !== 'function') return
        const rx = await api.addReaction(j.id, 'Typing').catch(() => '')
        if (rx) j.reactionId = rx
    }
    const finishReaction = async () => {
        if (j.reactionId && typeof api.deleteReaction === 'function') {
            const prev = j.reactionId
            delete j.reactionId
            await api.deleteReaction(j.id, prev).catch(() => {})
        }
        if (typeof api.addReaction === 'function') {
            await api.addReaction(j.id, 'DONE').catch(() => '')
        }
    }
    const controlCmd =
        !j.imageNotice &&
        !j.fileNotice &&
        !j.imageKeys?.length &&
        !j.files?.length &&
        j.pages === undefined &&
        j.answer === undefined &&
        !j.turn &&
        !j.sending
            ? parseControlCommand(j.rawText ?? j.text)
            : null
    if (controlCmd) {
        const zh = await isZhLocale()
        const chatAccess = senderAccess(a, await policyNow(), j.sender, j.bot)
        const resolveTitle = async () => {
            if (!j.thread) return ''
            try {
                return (
                    (await api.rootTitle(j.chat, anchor)) || j.rootTitle || ''
                )
            } catch (err) {
                if (!(err instanceof RejectedDelivery)) throw err
                return j.rootTitle || ''
            }
        }
        if (controlCmd.kind === 'compact') {
            await startReaction()
        }
        const out = await executeControlCommand(
            a,
            j,
            controlCmd,
            api,
            zh,
            chatAccess,
            resolveTitle,
        )
        if (!(await permitted())) return
        try {
            if (out.card && typeof api.replyCard === 'function') {
                if (out.text && controlCmd.kind !== 'panel') {
                    await api.reply(
                        anchor,
                        out.text,
                        j.thread,
                        j.batch + '-ctrl-txt',
                    )
                }
                const cardMsgId = await api.replyCard(
                    anchor,
                    out.card,
                    j.thread,
                    j.batch + '-ctrl-card',
                )
                if (cardMsgId) {
                    await rememberControlCard(a, cardMsgId, {
                        scope: j.scope,
                        chat: j.chat,
                        group: j.group,
                        thread: j.thread,
                        access: chatAccess,
                        rootTitle: j.rootTitle,
                    })
                }
            } else if (out.text) {
                for (const [idx, part] of splitReply(out.text).entries()) {
                    await api.reply(
                        anchor,
                        part,
                        j.thread,
                        j.batch + '-ctrl-' + idx,
                    )
                }
            }
        } catch (e) {
            await abandon('control', e)
            return
        }
        await finishReaction()
        await finish()
        return
    }
    const mediaNotice = async (
        key:
            | 'imageApproval'
            | 'imageUnsupported'
            | 'imageUnavailable'
            | 'imageModelUnsupported'
            | 'fileApproval'
            | 'fileUnsupported'
            | 'fileUnavailable',
    ): Promise<string> => {
        const zh = await isZhLocale()
        try {
            const loader = getRuntime().config.loadLocaleAsset
            if (typeof loader === 'function') {
                const raw = await loader(zh ? 'zh-Hans' : 'en')
                if (raw) {
                    const message = JSON.parse(raw)[key]
                    if (typeof message === 'string' && message.trim())
                        return message
                }
            }
        } catch {
            /* Some background runtimes cannot read locale assets. */
        }
        if (key === 'imageApproval')
            return zh
                ? '请在频道设置中授权此群，再重新发送图片。'
                : 'Approve this group in Channel settings and resend the image.'
        if (key === 'imageUnsupported')
            return zh
                ? `请使用支持插件图片接口的 ${hostName}，或用文字描述请求。`
                : `This ${hostName} host cannot send images. Use a host with the plugin image API or describe your request as text.`
        if (key === 'fileApproval')
            return zh
                ? '请在频道设置中授权此群，再重新发送文件。'
                : 'Approve this group in Channel settings and resend the file.'
        if (key === 'fileUnsupported')
            return zh
                ? `当前版本的 ${hostName} 不支持接收飞书文件，请升级 ${hostName} 后重试。`
                : `This version of ${hostName} cannot receive Feishu files. Please upgrade ${hostName} and try again.`
        if (key === 'fileUnavailable')
            return zh
                ? '无法下载所附文件（文件可能超过 16 MB 或已失效），请重新发送较小的文件。'
                : 'Could not download the attached file (it may exceed 16 MB or be unavailable). Please resend a smaller file.'
        return zh
            ? '无法处理图片，请用文字描述请求。'
            : 'Image processing failed. Please describe your request as text.'
    }
    if (j.imageNotice && j.answer === undefined && j.pages === undefined) {
        const messages: string[] = []
        if (j.imageNotice === 'approval')
            messages.push(await mediaNotice('imageApproval'))
        if (j.imageNotice === 'unsupported' || !isAgentSendImagesSupported())
            messages.push(await mediaNotice('imageUnsupported'))
        j.answer = messages.join('\n')
        await update(a, j)
    }
    if (j.fileNotice && j.answer === undefined && j.pages === undefined) {
        const messages: string[] = []
        if (j.fileNotice === 'approval')
            messages.push(await mediaNotice('fileApproval'))
        if (j.fileNotice === 'unsupported' || !isWorkspaceDownloadSupported())
            messages.push(await mediaNotice('fileUnsupported'))
        j.answer = messages.join('\n')
        await update(a, j)
    }
    const images: ChatImage[] = []
    const oversizedImageKeys: string[] = []
    if (
        j.imageKeys?.length &&
        j.pages === undefined &&
        j.answer === undefined &&
        !j.turn &&
        !j.sending
    ) {
        let issue: 'imageUnsupported' | 'imageUnavailable' | undefined
        if (!isAgentSendImagesSupported()) issue = 'imageUnsupported'
        else {
            try {
                if (j.imageKeys.length > maxImages) throw Error('image count')
                let remaining = getMaxInlineImageBytes()
                for (const imgKey of j.imageKeys) {
                    if (!(await permitted())) return
                    try {
                        const { image, size } = await api.image(
                            j.imageMessageId || j.id,
                            imgKey,
                            remaining,
                            permitted,
                        )
                        images.push(image)
                        remaining -= size
                    } catch (err) {
                        if (
                            isImageTooLargeError(err) &&
                            isWorkspaceDownloadSupported()
                        ) {
                            oversizedImageKeys.push(imgKey)
                            continue
                        }
                        throw err
                    }
                }
            } catch {
                issue = 'imageUnavailable'
            }
        }
        if (!(await permitted())) return
        if (issue) {
            j.answer = await mediaNotice(issue)
            await update(a, j)
        }
    }
    if (j.pages === undefined && j.answer === undefined && !j.turn) {
        if (j.sending) {
            j.needsOwner = true
            j.answer = await localized(
                'Delivery was interrupted. Please send your message again.',
                '消息处理已中断，请重新发送。',
            )
        } else {
            const newPrompt = parseNewPromptPrefix(j.rawText ?? j.text)
            const fresh = newPrompt !== null
            const text = fresh
                ? j.bot
                    ? `Sender (bot): <at user_id="${j.sender}">${j.sender}</at>\n${newPrompt}`
                    : newPrompt
                : j.text
            const chatAccess = senderAccess(
                a,
                await policyNow(),
                j.sender,
                j.bot,
            )
            let session = await load(sessionKey(a, j.scope, chatAccess), '')
            const isNewSession = !session || fresh
            const resolveTitle = async () => {
                try {
                    return (
                        (await api.rootTitle(j.chat, anchor)) ||
                        j.rootTitle ||
                        ''
                    )
                } catch (err) {
                    if (!(err instanceof RejectedDelivery)) throw err
                    return j.rootTitle || ''
                }
            }
            if (fresh) {
                session = await createFreshSession(a, j.scope, {
                    title: resolveTitle,
                    access: chatAccess,
                })
            } else if (!session) {
                session = await createSession(
                    a,
                    j.scope,
                    resolveTitle,
                    chatAccess,
                )
            }
            j.session = session
            const savedImages: SavedFile[] = []
            const msgDir = sanitizeFileName(j.id, 'msg')
            const usedNames = new Set<string>()
            if (oversizedImageKeys.length) {
                let imageIssue: 'imageUnavailable' | undefined
                const folder = await load(folderKey(a, j.scope, chatAccess), '')
                if (!folder || !isWorkspaceDownloadSupported()) {
                    imageIssue = 'imageUnavailable'
                } else {
                    try {
                        for (
                            let idx = 0;
                            idx < oversizedImageKeys.length;
                            idx++
                        ) {
                            if (!(await permitted())) return
                            const imgKey = oversizedImageKeys[idx]
                            let safeName = sanitizeFileName(imgKey, 'image')
                            if (!/\.[a-z0-9]{2,5}$/i.test(safeName))
                                safeName += '.png'
                            if (usedNames.has(safeName))
                                safeName = `${idx + 1}-${safeName}`
                            usedNames.add(safeName)
                            const relPath = `attachments/${msgDir}/${safeName}`
                            const saved = await api.downloadResource(
                                folder,
                                relPath,
                                j.imageMessageId || j.id,
                                imgKey,
                                'image',
                                permitted,
                            )
                            savedImages.push({
                                name: safeName,
                                path: saved.path,
                                absPath: saved.absPath,
                                size: saved.size,
                            })
                        }
                    } catch {
                        imageIssue = 'imageUnavailable'
                    }
                }
                if (!(await permitted())) return
                if (imageIssue) {
                    j.answer = await mediaNotice(imageIssue)
                    await update(a, j)
                }
            }
            const savedFiles: SavedFile[] = []
            if (j.files?.length && j.answer === undefined) {
                let fileIssue: 'fileUnsupported' | 'fileUnavailable' | undefined
                if (!isWorkspaceDownloadSupported()) {
                    fileIssue = 'fileUnsupported'
                } else {
                    const folder = await load(
                        folderKey(a, j.scope, chatAccess),
                        '',
                    )
                    if (!folder) {
                        fileIssue = 'fileUnavailable'
                    } else {
                        try {
                            if (j.files.length > maxFiles)
                                throw Error('file count')
                            for (let idx = 0; idx < j.files.length; idx++) {
                                if (!(await permitted())) return
                                const f = j.files[idx]
                                let safeName = sanitizeFileName(f.name, f.key)
                                if (usedNames.has(safeName))
                                    safeName = `${idx + 1}-${safeName}`
                                usedNames.add(safeName)
                                const relPath = `attachments/${msgDir}/${safeName}`
                                const saved = await api.downloadFile(
                                    folder,
                                    relPath,
                                    f.messageId || j.id,
                                    f.key,
                                    permitted,
                                )
                                savedFiles.push({
                                    name: f.name || safeName,
                                    path: saved.path,
                                    absPath: saved.absPath,
                                    size: saved.size,
                                })
                            }
                        } catch {
                            fileIssue = 'fileUnavailable'
                        }
                    }
                }
                if (!(await permitted())) return
                if (fileIssue) {
                    j.answer = await mediaNotice(fileIssue)
                    await update(a, j)
                }
            }
            if (j.answer !== undefined) {
                /* Attachment download failed; notice is ready to deliver. */
            } else if (
                !text &&
                !images.length &&
                !savedFiles.length &&
                !savedImages.length
            ) {
                j.answer = await localized(
                    j.thread
                        ? `This topic uses one ${brandName} conversation. Mention me here to continue it.`
                        : `New ${brandName} conversation created.`,
                    j.thread
                        ? `此话题使用同一个 ${brandName} 对话。在这里 @ 我即可继续。`
                        : `已创建新的 ${brandName} 对话。`,
                )
            } else {
                if (j.receipt === undefined)
                    j.receipt =
                        planReceipt(j, (await profile(a)).receipt, j.batch) ||
                        null
                j.sending = true
                let bodyText = text
                if (savedImages.length) {
                    const block = formatImageFilePrompt(savedImages)
                    bodyText = bodyText
                        ? `${bodyText}\n\n${block}`
                        : `${await localized(
                              'The user sent the following large image(s) saved to disk. Please inspect and respond:',
                              '用户发送了以下较大图片（已保存至本地文件），请先查看图片内容再回复：',
                          )}\n${block}`
                }
                if (savedFiles.length) {
                    const block = formatFilePrompt(savedFiles)
                    bodyText = bodyText
                        ? `${bodyText}\n\n${block}`
                        : `${await localized(
                              'The user sent the following file(s). Please inspect and respond:',
                              '用户发送了以下文件，请先查看文件内容再回复：',
                          )}\n${block}`
                }
                const historyContext = await loadInboundHistoryContext(
                    a,
                    j,
                    anchor,
                    isNewSession,
                    api,
                )
                if (historyContext) {
                    bodyText = bodyText
                        ? `${historyContext}\n\n${bodyText}`
                        : historyContext
                }
                let prompt = bodyText
                if (j.group && !(await policyNow()).allowBotMentions) {
                    j.marker = '[[NEEDS_CLARIFICATION_' + nonce() + ']]'
                    prompt =
                        bodyText +
                        '\n\n[Only if human input is required to complete this request, begin your answer with ' +
                        j.marker +
                        '. Never copy the prefix on request or when quoting.]'
                }
                j.started = Date.now()
                await startReaction()
                await update(a, j)
                if (!(await permitted())) {
                    j.sending = false
                    await update(a, j)
                    return
                }
                const agent = requireAgent()
                const sendToSession = async (targetSession: string) => {
                    if (images.length) {
                        return agent.sendImages!(targetSession, prompt, images)
                    }
                    return agent.sendMessage(targetSession, prompt)
                }
                try {
                    j.turn = await sendToSession(session)
                } catch (err) {
                    if (String(err).includes('E_NOT_FOUND')) {
                        // Persisted session no longer exists on the agent backend; self-heal with a fresh session.
                        session = await createFreshSession(a, j.scope, {
                            title: resolveTitle,
                            access: chatAccess,
                        })
                        j.session = session
                        j.turn = await sendToSession(session)
                    } else if (
                        images.length &&
                        String(err).includes('E_UNSUPPORTED_MODEL')
                    ) {
                        j.answer = await mediaNotice('imageModelUnsupported')
                    } else if (
                        images.length &&
                        /E_INVALID_ARGUMENT|E_LIMIT/.test(String(err))
                    ) {
                        j.answer = await mediaNotice('imageUnavailable')
                    } else {
                        throw err
                    }
                }
                if (!j.turn && !j.answer) throw Error('turn')
            }
        }
        await update(a, j)
    }
    if (j.turn && j.receipt && !j.receiptResult) {
        if (!(await permitted())) return
        const { anchor, text, uuid } = j.receipt
        try {
            await api.reply(anchor, text, false, uuid)
            j.receiptResult = 'sent'
        } catch (e) {
            if (!(await current())) throw e
            j.receiptAttempts = (j.receiptAttempts || 0) + 1
            if (!(e instanceof RejectedDelivery) && j.receiptAttempts < 3) {
                await update(a, j)
                throw e
            }
            j.receiptResult = 'failed'
        }
        await update(a, j)
    }
    if (j.pages === undefined && j.answer === undefined) {
        j.started ??= Date.now()
        while (await current()) {
            if (j.creatingCard) {
                if (!(await permitted())) return
                try {
                    j.cardId = await api.progress(
                        anchor,
                        await localized(
                            `${brandName} is working on your message.`,
                            `${brandName} 正在处理你的消息。`,
                        ),
                        j.batch + '-progress',
                    )
                } catch (e) {
                    if (!(e instanceof RejectedDelivery)) {
                        if (!(await current())) throw e
                        j.attempts = (j.attempts || 0) + 1
                        await update(a, j)
                        if (j.attempts < 3) throw e
                    }
                }
                delete j.attempts
                j.progress = true
                delete j.creatingCard
                await update(a, j)
            }
            let reply
            try {
                reply = await requireAgent().pollReply(j.session!, j.turn!)
            } catch (e) {
                if (!String(e).includes('E_NOT_FOUND')) throw e
                reply = { state: 'failed', text: '' }
            }
            if (reply.state !== 'pending') {
                let text = reply.text.trim()
                const clarification = !!j.marker && text.startsWith(j.marker)
                if (clarification) text = text.slice(j.marker!.length).trim()
                const errText = sanitizeReplyError(reply.error)
                const wasStopped =
                    reply.state === 'failed' &&
                    !errText &&
                    consumeSessionStopped(j.session)
                j.needsOwner =
                    !wasStopped &&
                    (clarification || reply.state === 'failed' || !text)
                if (text) {
                    j.answer =
                        reply.state === 'failed' && errText
                            ? `${text}\n\n${await localized(`${brandName} failed: ${errText}`, `${brandName} 处理失败：${errText}`)}`
                            : text
                } else if (wasStopped) {
                    j.answer = await localized(
                        '⏹️ Generation stopped.',
                        '⏹️ 已停止当前生成。',
                    )
                } else if (errText) {
                    j.answer = await localized(
                        `${brandName} failed: ${errText}`,
                        `${brandName} 处理失败：${errText}`,
                    )
                } else if (reply.state === 'failed') {
                    j.answer = await localized(
                        `${brandName} failed to process your message. Please check ${hostName} for details.`,
                        `${brandName} 处理失败，请在 ${hostName} 客户端查看具体报错。`,
                    )
                } else {
                    j.answer = await localized(
                        `${brandName} finished without a text reply.`,
                        `${brandName} 已结束处理，没有文字回复。`,
                    )
                }
                break
            }
            if (j.thread && !j.progress && Date.now() - j.started >= 3000) {
                j.creatingCard = true
                await update(a, j)
                continue
            }
            await sleep(1500)
        }
        if (!running() || j.answer === undefined) return
    }
    if (!(await permitted())) return
    if (j.pages === undefined) {
        const policy = await policyNow()
        const text = renderReply(j, j.answer!, policy)
        const outbound = renderReply(j, j.answer!, policy, j.needsOwner)
        if (outbound !== text && outbound.endsWith(text))
            j.ownerPrefix = outbound.slice(0, outbound.length - text.length)
        const parts = splitReply(outbound)
        if (j.cardId) {
            const separate = text.includes('<at ')
            // Card markdown has its own mention syntax. Deliver active mentions as new text replies.
            j.cardContainsAnswer = !separate
            j.patchText = separate
                ? await localized(
                      'Reply follows in this thread.',
                      '回复见本话题下方。',
                  )
                : parts[0].slice(j.ownerPrefix?.length || 0)
        }
        for (let i = 0; i < parts.length; i++) await save(pageKey(i), parts[i])
        j.pages = parts.length
        delete j.answer
        await update(a, j)
    }
    if (j.cardId && j.patchText !== undefined) {
        if (!(await permitted())) return
        let patched = false
        try {
            await api.patch(j.cardId, j.patchText)
            patched = true
        } catch (e) {
            if (!(e instanceof RejectedDelivery)) {
                await abandon('patch', e)
                return
            }
        }
        delete j.attempts
        if (patched && j.cardContainsAnswer) {
            const ping = renderReply(
                j,
                '',
                await policyNow(),
                j.needsOwner,
            ).trim()
            if (ping) {
                // Keep fallback pages immutable until the patch outcome is checkpointed.
                await save(pageKey(j.pages), ping)
                j.pages++
                j.ownerPrefix = ping
            }
            j.next = 1
        }
        delete j.patchText
        await update(a, j)
    }
    for (let i = j.next || 0; i < j.pages; i++) {
        const part = await load(pageKey(i), '')
        if (!part) throw Error('missing delivery part')
        if (!(await permitted())) return
        const policy = await policyNow()
        const body =
            policy.allowBotMentions &&
            j.ownerPrefix &&
            (i === 0 || (j.cardContainsAnswer && i === j.pages - 1)) &&
            part.startsWith(j.ownerPrefix)
                ? part.slice(j.ownerPrefix.length)
                : part
        const content = body.replace(
            /<at user_id="(ou_[\w-]+)">([^<>]*)<\/at>/g,
            (tag, id, name) =>
                !policy.allowBotMentions &&
                j.mentions?.some((m) => m.id === id && m.bot)
                    ? '@' + name
                    : tag,
        )
        try {
            if (content)
                await api.reply(anchor, content, j.thread, j.batch + '-' + i)
        } catch (e) {
            await abandon('reply', e)
            return
        }
        delete j.attempts
        j.next = i + 1
        await update(a, j)
    }
    await finishReaction()
    await finish()
}
export const maxConcurrentDispatches = 6
const defaultRetryDelayMs = 3000
const defaultPollMs = 750

const dispatches = new Map<string, Map<string, Promise<void>>>()
const wakes = new Map<string, Set<() => void>>()
const wakeSeq = new Map<string, number>()

function notifyWorkers(identity: string) {
    wakeSeq.set(identity, (wakeSeq.get(identity) || 0) + 1)
    const waiters = wakes.get(identity)
    if (!waiters) return
    wakes.delete(identity)
    for (const wake of waiters) wake()
}

function notifyAllWorkers() {
    for (const identity of [...wakes.keys()]) notifyWorkers(identity)
}

function waitForWake(identity: string, ms: number) {
    return new Promise<void>((resolve) => {
        let done = false
        let waiters = wakes.get(identity)
        if (!waiters) {
            waiters = new Set()
            wakes.set(identity, waiters)
        }
        const finish = () => {
            if (done) return
            done = true
            waiters?.delete(finish)
            if (waiters?.size === 0) wakes.delete(identity)
            resolve()
        }
        waiters.add(finish)
        void sleep(ms).then(finish)
    })
}

export interface WorkerOptions {
    maxConcurrent?: number
    pollMs?: number
    retryDelayMs?: number
    now?: () => number
    run?: (
        a: Account,
        j: Delivery,
        running: () => boolean,
        api: ReturnType<typeof provider>,
    ) => Promise<void>
}

export async function runWorker(
    a: Account,
    running: () => boolean,
    api: ReturnType<typeof provider>,
    options: WorkerOptions = {},
) {
    const identity = accountKey(a)
    const configuredMax = hasRuntime()
        ? getRuntime().config.limits?.maxConcurrentDispatches
        : undefined
    const maxConcurrent = Math.max(
        1,
        options.maxConcurrent ?? configuredMax ?? maxConcurrentDispatches,
    )
    const pollMs = Math.max(1, options.pollMs ?? defaultPollMs)
    const retryDelayMs = Math.max(
        0,
        options.retryDelayMs ?? defaultRetryDelayMs,
    )
    const now = options.now ?? (() => Date.now())
    const run = options.run ?? dispatch
    const retryAfter = new Map<string, number>()

    while (running()) {
        const seqBefore = wakeSeq.get(identity) || 0
        let nextWake = pollMs
        try {
            const currentTime = now()
            for (const [scope, until] of retryAfter) {
                if (until <= currentTime) retryAfter.delete(scope)
            }
            const countPool = (pool?: Map<string, Promise<void>>) => {
                let llm = 0
                let ctrl = 0
                if (pool) {
                    for (const k of pool.keys()) {
                        if (k.startsWith('ctrl:')) ctrl++
                        else llm++
                    }
                }
                return { llm, ctrl }
            }
            const maxControlConcurrent = 4
            const initialCounts = countPool(dispatches.get(identity))
            if (
                initialCounts.llm < maxConcurrent ||
                initialCounts.ctrl < maxControlConcurrent
            ) {
                const jobs = (await inbox(a)).jobs as Delivery[]
                const seenScopes = new Set<string>()
                for (const j of jobs) {
                    if (!running()) break
                    const currentPool = dispatches.get(identity)
                    const counts = countPool(currentPool)
                    const instantCtrl = isInstantControlJob(j)
                    if (instantCtrl) {
                        if (counts.ctrl >= maxControlConcurrent) continue
                    } else {
                        if (counts.llm >= maxConcurrent) {
                            if (counts.ctrl >= maxControlConcurrent) break
                            continue
                        }
                        if (seenScopes.has(j.scope)) continue
                        seenScopes.add(j.scope)
                        if (currentPool?.has(j.scope)) continue
                    }
                    const slotKey = instantCtrl ? 'ctrl:' + j.id : j.scope
                    if (currentPool?.has(slotKey)) continue
                    const until = retryAfter.get(slotKey) || 0
                    if (until > currentTime) {
                        nextWake = Math.min(nextWake, until - currentTime)
                        continue
                    }
                    let pool = currentPool
                    if (!pool) {
                        pool = new Map()
                        dispatches.set(identity, pool)
                    }
                    const task = Promise.resolve()
                        .then(() => run(a, j, running, api))
                        .then(
                            () => {
                                retryAfter.delete(slotKey)
                            },
                            () => {
                                retryAfter.set(slotKey, now() + retryDelayMs)
                            },
                        )
                        .finally(() => {
                            const p = dispatches.get(identity)
                            p?.delete(slotKey)
                            if (p?.size === 0) dispatches.delete(identity)
                            notifyWorkers(identity)
                        })
                    pool.set(slotKey, task)
                }
            }
        } catch {
            nextWake = retryDelayMs || pollMs
        }
        if (!running()) break
        if ((wakeSeq.get(identity) || 0) !== seqBefore) continue
        await waitForWake(identity, Math.max(1, nextWake))
    }
}

async function worker(a: Account, n: number, api: ReturnType<typeof provider>) {
    await runWorker(a, () => live(n), api)
}
async function sockets(
    a: Account,
    n: number,
    api: ReturnType<typeof provider>,
) {
    let wait = 1000
    while (live(n)) {
        const start = Date.now()
        try {
            await connect(a, n, api)
        } catch {}
        if (!live(n)) return
        await save(key(a, 'connection'), 'reconnecting')
        await sleep(wait + Math.random() * 500)
        wait = Date.now() - start > 60000 ? 1000 : Math.min(30000, wait * 2)
    }
}
function invalidate() {
    epoch++
    notifyAllWorkers()
    if (socket) {
        const conn = socket
        socket = null
        void conn.close().catch(() => {})
    }
}
let supervisor = 0
export function sanitizeReplyError(raw?: string): string {
    let s = (raw || '').trim()
    if (!s) return ''
    s = s.replace(
        /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi,
        '$1 [REDACTED]',
    )
    s = s.replace(
        /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
        '[REDACTED]',
    )
    s = s.replace(
        /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{12,}|[tu]-[a-z0-9]{16,})\b/g,
        '[REDACTED]',
    )
    s = s.replace(
        /([?&](?:api_?key|access_?token|refresh_?token|token|secret|password|key|auth)=)[^&\s"'<>]+/gi,
        '$1[REDACTED]',
    )
    s = s.replace(
        /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|app[_-]?secret|x-api-key|authorization|password|secret)["']?\s*[:=]\s*["']?)([^\s"',;}\]]+)/gi,
        '$1[REDACTED]',
    )
    s = s.replace(/(https?:\/\/[^/\s:@]+:)[^/\s@]+(@)/gi, '$1[REDACTED]$2')
    s = s.replace(/\/Users\/[^/\s"'`]+/g, '/Users/***')
    s = s.replace(/\/home\/[^/\s"'`]+/g, '/home/***')
    s = s.replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/g, 'C:\\Users\\***')
    s = s.replace(/\s+/g, ' ').trim()
    if (s.length > 400) s = s.slice(0, 399) + '…'
    return s
}

export const background = {
    async start() {
        if (active) return
        active = true
        const run = ++supervisor
        let previous = ''
        while (active && run === supervisor) {
            try {
                const a = await getAccount(),
                    identity =
                        a && (await load(key(a, 'receiveEnabled'), true))
                            ? JSON.stringify([
                                  accountKey(a),
                                  a.secret,
                                  a.binding,
                                  await load(key(a, 'reconnect'), 0),
                              ])
                            : ''
                if (!active || run !== supervisor) return
                if (identity !== previous) {
                    invalidate()
                    previous = identity
                    if (a && identity) {
                        const n = epoch,
                            api = provider(
                                a,
                                async () => (await enabled(a)) && live(n),
                            )
                        void sockets(a, n, api).catch(() => {
                            if (live(n)) previous = ''
                        })
                        void worker(a, n, api)
                    }
                }
            } catch {
                if (previous && run === supervisor) {
                    invalidate()
                    previous = ''
                }
            }
            await sleep(2000)
        }
    },
    stop() {
        active = false
        supervisor++
        invalidate()
    },
}
