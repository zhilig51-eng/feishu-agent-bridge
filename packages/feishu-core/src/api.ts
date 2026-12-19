import {
    getMaxFileBytes,
    type FeishuFileType,
    type FileAttachment,
    inferFeishuFileType,
    sanitizeFileName,
    validFileKey,
} from './files'
import { downloadImage, validImageKey } from './images'
import {
    getRuntime,
    hasRuntime,
    type FeishuAuthMode,
    type FeishuRegion,
} from './ports'
import { topicApi } from './topic'
export interface Account {
    app: string
    owner: string
    secret: string
    lark: boolean
    region?: FeishuRegion
    authMode?: FeishuAuthMode
    binding?: string
}
export const openId = /^ou_[A-Za-z0-9_-]{1,128}$/
export const chatId = /^oc_[A-Za-z0-9_-]{1,128}$/
export const messageId = /^om_[A-Za-z0-9_-]{1,128}$/
declare function setTimeout(f: () => void, ms: number): unknown
export const sleep = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms))
export const accountKey = (a: Pick<Account, 'app' | 'owner' | 'lark'>) =>
    JSON.stringify([a.lark, a.app, a.owner])
export async function getAccount(): Promise<Account | null> {
    const value = await getRuntime().store.secrets.get('account')
    return value ? JSON.parse(value) : null
}
export async function saveAccount(a: Account): Promise<void> {
    await getRuntime().store.secrets.set('account', JSON.stringify(a))
}
export async function load<T>(key: string, fallback: T): Promise<T> {
    const raw = await getRuntime().store.kv.get(key)
    return raw ? JSON.parse(raw) : fallback
}
export const save = (key: string, data: unknown) =>
    getRuntime().store.kv.set(key, JSON.stringify(data))
export async function request(
    url: string,
    body?: object | string,
    token?: string,
    polling = false,
    method = body === undefined ? 'GET' : 'POST',
) {
    const form = typeof body === 'string'
    const headers: Record<string, string> = {
        'Content-Type': form
            ? 'application/x-www-form-urlencoded'
            : 'application/json',
    }
    if (token) headers.Authorization = 'Bearer ' + token
    const res = await getRuntime().transport.request({
        url,
        method,
        body: form ? body : JSON.stringify(body),
        headers,
        redirectPolicy: 'error',
        retryPolicy: 'never',
        maxResponseBytes: 256 * 1024,
        timeoutMs: 15000,
    })
    if (res.status !== 200 && !(polling && res.status === 400)) {
        let detail = ''
        try {
            const parsed = JSON.parse(res.body)
            const code =
                typeof parsed?.code === 'number' ||
                typeof parsed?.code === 'string'
                    ? String(parsed.code)
                    : ''
            const msg =
                typeof parsed?.msg === 'string'
                    ? parsed.msg.trim().slice(0, 240)
                    : ''
            if (code || msg)
                detail = ': ' + [code, msg].filter(Boolean).join(' ')
        } catch {}
        const message = 'http ' + res.status + detail
        throw res.status >= 400 &&
            res.status < 500 &&
            ![408, 429].includes(res.status)
            ? new RejectedDelivery(message)
            : Error(message)
    }
    return JSON.parse(res.body)
}
const accountsOrigin = (lark: boolean) => {
    const custom = hasRuntime()
        ? getRuntime().config.endpoints?.accountsOrigin
        : undefined
    if (custom) return custom.replace(/\/+$/, '')
    return `https://accounts.${lark ? 'larksuite.com' : 'feishu.cn'}`
}
const openOrigin = (a: Pick<Account, 'lark' | 'region'>) => {
    const custom = hasRuntime()
        ? getRuntime().config.endpoints?.openOrigin
        : undefined
    if (custom) return custom.replace(/\/+$/, '')
    const defaultLark = hasRuntime() && getRuntime().config.region === 'lark'
    const isLark = a.region ? a.region === 'lark' : a.lark || defaultLark
    return 'https://open.' + (isLark ? 'larksuite.com' : 'feishu.cn')
}
const registration = (lark: boolean) =>
    `${accountsOrigin(lark)}/oauth/v1/app/registration`
// gzip + base64url of additive tenant scopes (message read/send/DM/group/bot mentions/history/reactions, file & image resources, group/member directory), receive event, and card.action.trigger callback.
const addons =
    'H4sIAAAAAAACE42Q0QqDMAxF_6XPUtge-ysySq2Xrsy2klTHkP37qj6o2xh7zM05Scgk2KYeLNQkMqKJWaha-KACmI2DIpg2xe4hqn3KiK02rJuUDw3Zn3sd2H3XpKM09NrkPxHpo-2GFvOan3hhj3GBbfYpsrqTz9CbSOA0kMVa2at5nzxHMiA0IF5a4vKsBEbEvHypjAsf75LbYgs_Qo-nohXPmq5rjL3t1bqk1Mr1QpnJOwea8Rf9zzfkjQEAAA'
export async function begin(existing?: string) {
    const data = await request(
        registration(false),
        'action=begin&archetype=PersonalAgent&auth_method=client_secret&request_user_info=open_id',
    )
    const uri: string = data.verification_uri_complete || ''
    if (
        !/^https:\/\/(?:[\w-]+\.)*(?:feishu\.cn|larksuite\.com)\//i.test(uri) ||
        !data.device_code ||
        uri.includes('#')
    )
        throw Error('registration')
    const [base, query = ''] = uri.split('?')
    const pairs = query
        .split('&')
        .filter(
            (p) =>
                p && !/^(createOnly|clientID|from|source|tp|addons)=/.test(p),
        )
    const sourceTag =
        (hasRuntime() ? getRuntime().config.registrationSource : '') ||
        'feishu-agent-bridge'
    pairs.push('from=sdk', 'source=' + sourceTag, 'tp=sdk', 'addons=' + addons)
    if (existing) pairs.push('clientID=' + encodeURIComponent(existing))
    return {
        url: base + '?' + pairs.join('&'),
        device: String(data.device_code),
        expires: Date.now() + 1000 * Math.min(data.expires_in ?? 600, 1800),
        interval: Math.max(1, Number(data.interval) || 5) * 1000,
        lark: false,
    }
}
export async function poll(flow: Awaited<ReturnType<typeof begin>>) {
    if (Date.now() >= flow.expires) throw Error('expired')
    const data = await request(
        registration(flow.lark),
        'action=poll&device_code=' + encodeURIComponent(flow.device),
        undefined,
        true,
    )
    if (!flow.lark && data.user_info?.tenant_brand === 'lark') {
        flow.lark = true
        return false
    }
    if (data.error === 'slow_down') {
        flow.interval += 5000
        return false
    }
    if (data.error === 'authorization_pending') return false
    if (
        data.error ||
        !/^cli_[\w-]+$/.test(data.client_id || '') ||
        !data.client_secret ||
        !openId.test(data.user_info?.open_id || '')
    )
        throw Error('registration')
    const prev = await getAccount().catch(() => null)
    const sameIdentity =
        prev &&
        prev.app === data.client_id &&
        prev.owner === data.user_info.open_id &&
        prev.lark === flow.lark
    const a: Account = {
        app: data.client_id,
        secret: data.client_secret,
        owner: data.user_info.open_id,
        binding:
            (sameIdentity && prev.binding) ||
            Date.now().toString(36) + Math.random().toString(36).slice(2),
        lark: flow.lark,
    }
    await getRuntime().store.secrets.set('account', JSON.stringify(a))
    return true
}
export function serializeCard(payload: object) {
    const content = JSON.stringify(payload)
    if (
        encodeURIComponent(content).replace(/%[0-9A-F]{2}/g, 'x').length > 30000
    )
        throw new RejectedDelivery('card too large')
    return content
}
function card(text: string) {
    const title =
        (hasRuntime()
            ? getRuntime().config.hostName || getRuntime().config.brandName
            : '') || 'Feishu Agent Bridge'
    return serializeCard({
        schema: '2.0',
        config: { update_multi: true },
        header: {
            title: { tag: 'plain_text', content: title },
            template: 'blue',
        },
        body: { elements: [{ tag: 'markdown', content: text }] },
    })
}
export class RejectedDelivery extends Error {}
export function provider(a: Account, current = async () => true) {
    const origin = openOrigin(a)
    let token = '',
        expires = 0,
        self = ''
    async function authorize() {
        if (Date.now() >= expires) {
            const data = await request(
                origin + '/open-apis/auth/v3/tenant_access_token/internal',
                { app_id: a.app, app_secret: a.secret },
            )
            if (data.code !== 0 || !data.tenant_access_token)
                throw Error('auth')
            token = data.tenant_access_token
            expires = Date.now() + 1000 * Math.max(0, Number(data.expire) - 90)
        }
        if (!(await current())) throw Error('cancelled')
        return token
    }
    async function api(path: string, body?: object, method?: string) {
        await authorize()
        const data = await request(
            origin + '/open-apis' + path,
            body,
            token,
            false,
            method,
        )
        if (data.code !== 0) {
            if ([99991663, 99991664].includes(data.code)) {
                expires = 0
                throw Error('expired token')
            }
            if (typeof data.code !== 'number' || data.code === 99991400)
                throw Error('provider unavailable')
            throw new RejectedDelivery('provider ' + data.code)
        }
        return data
    }
    return {
        ...topicApi(api),
        async image(
            id: string,
            key: string,
            remaining: number,
            permitted = current,
        ) {
            if (!messageId.test(id) || !validImageKey(key))
                throw Error('image resource')
            const url = `${origin}/open-apis/im/v1/messages/${id}/resources/${key}?type=image`
            const bearer = await authorize()
            if (!(await permitted())) throw Error('cancelled')
            return downloadImage(url, bearer, remaining)
        },
        async getMessage(id: string): Promise<any | null> {
            if (!messageId.test(id)) return null
            const { data } = await api('/im/v1/messages/' + id)
            const item = data?.items?.find((m: any) => m?.message_id === id)
            return item || data?.items?.[0] || null
        },
        async listMessages(opts: {
            containerIdType: 'chat' | 'thread'
            containerId: string
            pageSize?: number
            sortType?: 'ByCreateTimeAsc' | 'ByCreateTimeDesc'
            startTime?: string
            endTime?: string
        }): Promise<{ items: any[]; hasMore: boolean }> {
            if (
                opts.containerIdType === 'chat'
                    ? !chatId.test(opts.containerId)
                    : !/^omt?_[\w-]{1,128}$/.test(opts.containerId)
            )
                throw Error('invalid container_id')
            const size = Math.max(
                1,
                Math.min(50, Math.floor(opts.pageSize || 20)),
            )
            const params = [
                'container_id_type=' + opts.containerIdType,
                'container_id=' + encodeURIComponent(opts.containerId),
                'sort_type=' + (opts.sortType || 'ByCreateTimeDesc'),
                'page_size=' + size,
            ]
            if (
                opts.containerIdType === 'chat' &&
                opts.startTime &&
                /^\d+$/.test(opts.startTime)
            )
                params.push('start_time=' + opts.startTime)
            if (
                opts.containerIdType === 'chat' &&
                opts.endTime &&
                /^\d+$/.test(opts.endTime)
            )
                params.push('end_time=' + opts.endTime)
            const { data } = await api('/im/v1/messages?' + params.join('&'))
            return {
                items: Array.isArray(data?.items) ? data.items : [],
                hasMore: Boolean(data?.has_more),
            }
        },
        async messageMedia(
            chat: string,
            id: string,
        ): Promise<{
            messageId: string
            files: FileAttachment[]
            imageKeys: string[]
        } | null> {
            if (!chatId.test(chat) || !messageId.test(id)) return null
            const { data } = await api('/im/v1/messages/' + id)
            const item = data?.items?.find(
                (m: any) => m?.message_id === id && m.chat_id === chat,
            )
            if (!item || item.deleted) return null
            let body: any
            try {
                body =
                    typeof item.body?.content === 'string'
                        ? JSON.parse(item.body.content)
                        : item.body?.content
            } catch {
                return null
            }
            const files: FileAttachment[] = []
            const imageKeys: string[] = []
            const seenFiles = new Set<string>()
            const seenImages = new Set<string>()
            const addFile = (fileKey: unknown, fileName: unknown) => {
                if (!validFileKey(fileKey) || seenFiles.has(fileKey)) return
                seenFiles.add(fileKey)
                files.push({
                    messageId: id,
                    key: fileKey,
                    name: sanitizeFileName(fileName, fileKey),
                })
            }
            const addImage = (imageKey: unknown) => {
                if (!validImageKey(imageKey) || seenImages.has(imageKey)) return
                seenImages.add(imageKey)
                imageKeys.push(imageKey)
            }
            if (item.msg_type === 'file') {
                addFile(body?.file_key, body?.file_name)
            } else if (item.msg_type === 'image') {
                addImage(body?.image_key)
            } else if (item.msg_type === 'post') {
                const value = body?.post ?? body
                const post = Array.isArray(value?.content)
                    ? value
                    : [
                          value?.zh_cn,
                          value?.en_us,
                          ...Object.entries(value || {})
                              .filter(([lang]) =>
                                  /^[a-z]{2}_[a-z]{2}$/i.test(lang),
                              )
                              .map(([, entry]) => entry),
                      ].find((p) => Array.isArray(p?.content))
                if (Array.isArray(post?.content)) {
                    for (const row of post.content) {
                        if (!Array.isArray(row)) continue
                        for (const node of row) {
                            if (!node || typeof node !== 'object') continue
                            if (node.tag === 'img') addImage(node.image_key)
                            else if (node.tag === 'media')
                                addFile(node.file_key, node.file_name)
                        }
                    }
                }
            }
            if (!files.length && !imageKeys.length) return null
            return { messageId: id, files, imageKeys }
        },
        async messageFile(
            chat: string,
            id: string,
        ): Promise<FileAttachment | null> {
            const media = await this.messageMedia(chat, id)
            return media?.files[0] || null
        },
        async downloadResource(
            folder: string,
            relPath: string,
            id: string,
            resourceKey: string,
            type: 'file' | 'image',
            permitted = current,
        ) {
            const validKey =
                type === 'image'
                    ? validImageKey(resourceKey)
                    : validFileKey(resourceKey)
            if (!folder || !relPath || !messageId.test(id) || !validKey)
                throw Error(type + ' resource')
            const download = getRuntime().workspace.downloadToWorkspace
            if (typeof download !== 'function')
                throw Error('file download unsupported')
            const url = `${origin}/open-apis/im/v1/messages/${id}/resources/${resourceKey}?type=${type}`
            const bearer = await authorize()
            if (!(await permitted())) throw Error('cancelled')
            const res = await download({
                workspaceId: folder,
                relPath,
                url,
                headers: { Authorization: 'Bearer ' + bearer },
                redirectPolicy: 'error',
                retryPolicy: 'never',
                timeoutMs: 30000,
                maxBytes: getMaxFileBytes(),
            })
            if (res.status !== 200 || !res.absPath || !res.relPath)
                throw Error(type + ' download failed: http ' + res.status)
            return {
                path: res.relPath,
                absPath: res.absPath,
                size: Number(res.size) || 0,
                ...(res.contentType ? { contentType: res.contentType } : {}),
            }
        },
        async downloadFile(
            folder: string,
            relPath: string,
            id: string,
            key: string,
            permitted = current,
        ) {
            return this.downloadResource(
                folder,
                relPath,
                id,
                key,
                'file',
                permitted,
            )
        },
        async uploadFile(
            source: { localPath?: string; folder?: string; path?: string },
            fileName: string,
            fileType?: FeishuFileType,
        ) {
            const safeName = sanitizeFileName(fileName, 'file')
            const type = fileType || inferFeishuFileType(safeName)
            const bearer = await authorize()
            const res = await getRuntime().transport.request({
                url: origin + '/open-apis/im/v1/files',
                method: 'POST',
                headers: { Authorization: 'Bearer ' + bearer },
                multipart: {
                    fields: {
                        file_type: type,
                        file_name: safeName,
                    },
                    files: [
                        {
                            field: 'file',
                            ...(source.folder !== undefined
                                ? { workspaceId: source.folder }
                                : {}),
                            ...(source.path !== undefined
                                ? { relPath: source.path }
                                : {}),
                            ...(source.localPath !== undefined
                                ? { localPath: source.localPath }
                                : {}),
                            filename: safeName,
                        },
                    ],
                },
                redirectPolicy: 'error',
                retryPolicy: 'never',
                maxResponseBytes: 256 * 1024,
                timeoutMs: 60000,
            })
            if (res.status !== 200)
                throw res.status >= 400 &&
                    res.status < 500 &&
                    ![408, 429].includes(res.status)
                    ? new RejectedDelivery('http ' + res.status)
                    : Error('http ' + res.status)
            const data = JSON.parse(res.body)
            if (data.code !== 0) {
                if ([99991663, 99991664].includes(data.code)) {
                    expires = 0
                    throw Error('expired token')
                }
                throw new RejectedDelivery(
                    'provider ' + data.code + (data.msg ? ': ' + data.msg : ''),
                )
            }
            const fileKey = data.data?.file_key
            if (!validFileKey(fileKey)) throw Error('upload missing file_key')
            return { fileKey, fileName: safeName, fileType: type }
        },
        async endpoint() {
            const r = await request(origin + '/callback/ws/endpoint', {
                AppID: a.app,
                AppSecret: a.secret,
            })
            if (r.code !== 0 || !/^wss:\/\//.test(r.data?.URL || ''))
                throw Error('endpoint')
            return r.data
        },
        async self() {
            if (!self) {
                const r = await api('/bot/v3/info')
                if (!openId.test(r.bot?.open_id || '')) throw Error('identity')
                self = r.bot.open_id
            }
            return self
        },
        async groupInfo(chat: string) {
            const { data } = await api('/im/v1/chats/' + chat)
            const topic =
                data.chat_mode === 'topic' ||
                data.group_message_type === 'thread'
                    ? true
                    : data.chat_mode === 'group' &&
                        (!data.group_message_type ||
                            data.group_message_type === 'chat')
                      ? false
                      : undefined
            return {
                name: typeof data.name === 'string' ? data.name.trim() : '',
                topic,
            }
        },
        async listGroups() {
            const items: { id: string; name: string }[] = []
            const seen = new Set<string>()
            let pageToken = ''
            for (let page = 0; page < 5; page++) {
                const q = pageToken
                    ? '?page_size=100&page_token=' +
                      encodeURIComponent(pageToken)
                    : '?page_size=100'
                const { data } = await api('/im/v1/chats' + q)
                for (const item of Array.isArray(data?.items)
                    ? data.items
                    : []) {
                    const id =
                        typeof item?.chat_id === 'string' ? item.chat_id : ''
                    if (!chatId.test(id) || seen.has(id)) continue
                    seen.add(id)
                    items.push({
                        id,
                        name:
                            typeof item.name === 'string'
                                ? item.name.trim().slice(0, 160)
                                : '',
                    })
                }
                if (
                    !data?.has_more ||
                    typeof data?.page_token !== 'string' ||
                    !data.page_token
                )
                    break
                pageToken = data.page_token
            }
            return items
        },
        async groupMembers(chat: string) {
            if (!chatId.test(chat)) throw Error('invalid chat_id')
            const items: { id: string; name: string }[] = []
            const seen = new Set<string>()
            let pageToken = ''
            for (let page = 0; page < 5; page++) {
                const q =
                    '?member_id_type=open_id&page_size=100' +
                    (pageToken
                        ? '&page_token=' + encodeURIComponent(pageToken)
                        : '')
                const { data } = await api(
                    '/im/v1/chats/' + chat + '/members' + q,
                )
                for (const item of Array.isArray(data?.items)
                    ? data.items
                    : []) {
                    const id =
                        typeof item?.member_id === 'string'
                            ? item.member_id
                            : ''
                    if (!openId.test(id) || seen.has(id)) continue
                    seen.add(id)
                    items.push({
                        id,
                        name:
                            typeof item.name === 'string'
                                ? item.name.trim().slice(0, 80)
                                : '',
                    })
                }
                if (
                    !data?.has_more ||
                    typeof data?.page_token !== 'string' ||
                    !data.page_token
                )
                    break
                pageToken = data.page_token
            }
            return items
        },
        async progress(anchor: string, text: string, uuid: string) {
            const r = await api('/im/v1/messages/' + anchor + '/reply', {
                msg_type: 'interactive',
                content: card(text),
                reply_in_thread: true,
                uuid,
            })
            if (!messageId.test(r.data?.message_id || ''))
                throw Error('unconfirmed card')
            return String(r.data.message_id)
        },
        async patch(id: string, text: string) {
            await api('/im/v1/messages/' + id, { content: card(text) }, 'PATCH')
        },
        async replyCard(
            anchor: string,
            payload: object,
            thread: boolean,
            uuid: string,
        ) {
            if (!messageId.test(anchor)) throw Error('invalid card reply')
            const r = await api('/im/v1/messages/' + anchor + '/reply', {
                msg_type: 'interactive',
                content: serializeCard(payload),
                reply_in_thread: thread,
                uuid,
            })
            return typeof r.data?.message_id === 'string'
                ? r.data.message_id
                : ''
        },
        async sendCard(
            receiveIdType: 'chat_id' | 'open_id',
            receiveId: string,
            payload: object,
            uuid: string,
        ) {
            if (
                receiveIdType === 'chat_id'
                    ? !chatId.test(receiveId)
                    : !openId.test(receiveId)
            )
                throw Error('invalid receive_id')
            const r = await api(
                '/im/v1/messages?receive_id_type=' + receiveIdType,
                {
                    receive_id: receiveId,
                    msg_type: 'interactive',
                    content: serializeCard(payload),
                    uuid,
                },
            )
            return typeof r.data?.message_id === 'string'
                ? r.data.message_id
                : ''
        },
        async patchCard(id: string, payload: object) {
            if (!messageId.test(id)) throw Error('invalid card id')
            await api(
                '/im/v1/messages/' + id,
                { content: serializeCard(payload) },
                'PATCH',
            )
        },
        async addReaction(id: string, emojiType: string) {
            if (!messageId.test(id) || !/^[A-Za-z0-9_]{1,64}$/.test(emojiType))
                throw Error('invalid reaction')
            const r = await api('/im/v1/messages/' + id + '/reactions', {
                reaction_type: { emoji_type: emojiType },
            })
            return typeof r.data?.reaction_id === 'string'
                ? r.data.reaction_id
                : ''
        },
        async deleteReaction(id: string, reactionId: string) {
            if (!messageId.test(id) || !/^[\w-]{1,160}$/.test(reactionId))
                throw Error('invalid reaction_id')
            await api(
                '/im/v1/messages/' +
                    id +
                    '/reactions/' +
                    encodeURIComponent(reactionId),
                undefined,
                'DELETE',
            )
        },
        async reply(
            anchor: string,
            text: string,
            thread: boolean,
            uuid: string,
        ) {
            const r = await api('/im/v1/messages/' + anchor + '/reply', {
                msg_type: 'text',
                content: JSON.stringify({ text }),
                reply_in_thread: thread,
                uuid,
            })
            return typeof r.data?.message_id === 'string'
                ? r.data.message_id
                : ''
        },
        async send(
            receiveIdType: 'chat_id' | 'open_id',
            receiveId: string,
            text: string,
            uuid: string,
        ) {
            if (
                receiveIdType === 'chat_id'
                    ? !chatId.test(receiveId)
                    : !openId.test(receiveId)
            )
                throw Error('invalid receive_id')
            const r = await api(
                '/im/v1/messages?receive_id_type=' + receiveIdType,
                {
                    receive_id: receiveId,
                    msg_type: 'text',
                    content: JSON.stringify({ text }),
                    uuid,
                },
            )
            return typeof r.data?.message_id === 'string'
                ? r.data.message_id
                : ''
        },
        async replyFile(
            anchor: string,
            fileKey: string,
            thread: boolean,
            uuid: string,
        ) {
            if (!messageId.test(anchor) || !validFileKey(fileKey))
                throw Error('invalid file reply')
            const r = await api('/im/v1/messages/' + anchor + '/reply', {
                msg_type: 'file',
                content: JSON.stringify({ file_key: fileKey }),
                reply_in_thread: thread,
                uuid,
            })
            return typeof r.data?.message_id === 'string'
                ? r.data.message_id
                : ''
        },
        async sendFile(
            receiveIdType: 'chat_id' | 'open_id',
            receiveId: string,
            fileKey: string,
            uuid: string,
        ) {
            if (
                !validFileKey(fileKey) ||
                (receiveIdType === 'chat_id'
                    ? !chatId.test(receiveId)
                    : !openId.test(receiveId))
            )
                throw Error('invalid file send')
            const r = await api(
                '/im/v1/messages?receive_id_type=' + receiveIdType,
                {
                    receive_id: receiveId,
                    msg_type: 'file',
                    content: JSON.stringify({ file_key: fileKey }),
                    uuid,
                },
            )
            return typeof r.data?.message_id === 'string'
                ? r.data.message_id
                : ''
        },
    }
}
