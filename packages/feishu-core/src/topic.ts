// Feishu receive events and the message API encode rich posts differently.
function clean(value: unknown) {
    return typeof value === 'string'
        ? value
              .replace(/<at\b[^>]*>[\s\S]*?<\/at>|@_user_\d+/gi, ' ')
              .replace(/\s+/g, ' ')
              .trim()
        : ''
}
const short = (value: unknown) => Array.from(clean(value)).slice(0, 64).join('')
export function topicTitle(message: any): string {
    let body = message?.body?.content ?? message?.content
    if (typeof body === 'string') {
        try {
            body = JSON.parse(body)
        } catch {
            body = undefined
        }
    }
    const post = body?.post ?? body
    const locales =
        post && typeof post === 'object' ? [post, ...Object.values(post)] : []
    for (const title of [
        message?.topic_title,
        message?.thread_title,
        message?.title,
        message?.body?.title,
        body?.topic_title,
        body?.thread_title,
        ...locales.map((p) => p?.title),
    ]) {
        const label = clean(title)
        if (label) return label
    }
    for (const p of locales) {
        if (!Array.isArray(p?.content)) continue
        const text = p.content
            .flat()
            .filter((n: any) => n?.tag === 'text' || n?.tag === 'a')
            .map((n: any) => n.text)
            .join(' ')
        const label = short(text)
        if (label) return label
    }
    return short(body?.text)
}
export function topicApi(get: (path: string) => Promise<any>) {
    return {
        async rootTitle(chat: string, root: string) {
            const { data } = await get('/im/v1/messages/' + root)
            const item = data?.items?.find(
                (m: any) => m?.message_id === root && m.chat_id === chat,
            )
            return topicTitle(item)
        },
        async threadRoot(chat: string, thread: string) {
            const { data } = await get(
                '/im/v1/messages?container_id_type=thread&container_id=' +
                    thread +
                    '&sort_type=ByCreateTimeAsc&page_size=1',
            )
            const first = data?.items?.[0]
            if (
                !first ||
                first.chat_id !== chat ||
                (first.thread_id && first.thread_id !== thread)
            )
                return ''
            const root = first.root_id || (!first.parent_id && first.message_id)
            return typeof root === 'string' && /^om_[\w-]{1,128}$/.test(root)
                ? root
                : ''
        },
    }
}
