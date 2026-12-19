import { openId } from './api'
import {
    type FileAttachment,
    maxFiles,
    sanitizeFileName,
    validFileKey,
} from './files'
import { validImageKey, maxImages } from './images'

export type Mention = { id: string; name: string; bot: boolean }
const tag = (m: Mention) => `<at user_id="${m.id}">${m.name}</at>`

// Only event placeholders and actual post at-nodes can address the bridge.
export function parseMessage(msg: any, self: string, botSender: boolean) {
    let body
    try {
        body = JSON.parse(msg.content)
    } catch {
        return null
    }
    const mentions: Mention[] = []
    const imageKeys: string[] = []
    const files: FileAttachment[] = []
    let addressed = false
    const metadata = Array.isArray(msg.mentions) ? msg.mentions : []
    function mention(value: string, node = false): string {
        const direct = node && openId.test(value)
        const m = metadata.find(
            (item: any) =>
                item &&
                (direct
                    ? item.id?.open_id === value
                    : /^@_user_\d+$/.test(value) && item.key === value),
        )
        const id = m?.id?.open_id ?? (node ? value : '')
        if (typeof id !== 'string' || !openId.test(id))
            return m?.name ? '@' + m.name : value
        if (id === self) {
            if (!botSender || !m?.mentioned_type || m.mentioned_type === 'bot')
                addressed = true
            return ''
        }
        const name =
            String(m?.name || id)
                .replace(/[<>&\r\n]/g, '')
                .trim()
                .slice(0, 80) || id
        const target = { id, name, bot: m?.mentioned_type !== 'user' }
        if (!mentions.some((other) => other.id === id) && mentions.length < 32)
            mentions.push(target)
        return tag(target) + (m?.mentioned_type === 'bot' ? ' (bot)' : '')
    }
    let text: string
    if (msg.message_type === 'text' && typeof body?.text === 'string') {
        text = self
            ? body.text.replace(/@_user_\d+/g, (value: string) =>
                  mention(value),
              )
            : body.text
    } else if (msg.message_type === 'image') {
        if (!validImageKey(body?.image_key)) return null
        imageKeys.push(body.image_key)
        addressed =
            !!self &&
            metadata.some(
                (m: any) =>
                    m?.id?.open_id === self &&
                    (!botSender ||
                        !m.mentioned_type ||
                        m.mentioned_type === 'bot'),
            )
        text = ''
    } else if (msg.message_type === 'file') {
        if (!validFileKey(body?.file_key)) return null
        files.push({
            key: body.file_key,
            name: sanitizeFileName(body?.file_name, body.file_key),
        })
        addressed =
            !!self &&
            metadata.some(
                (m: any) =>
                    m?.id?.open_id === self &&
                    (!botSender ||
                        !m.mentioned_type ||
                        m.mentioned_type === 'bot'),
            )
        text = ''
    } else if (msg.message_type === 'post') {
        const value = body?.post ?? body
        const post = Array.isArray(value?.content)
            ? value
            : [
                  value?.zh_cn,
                  value?.en_us,
                  ...Object.entries(value || {})
                      .filter(([lang]) => /^[a-z]{2}_[a-z]{2}$/i.test(lang))
                      .map(([, item]) => item),
              ].find((p) => Array.isArray(p?.content) && p.content.length)
        if (!Array.isArray(post?.content)) return null
        const rows = []
        for (const row of post.content) {
            if (!Array.isArray(row)) return null
            let line = ''
            for (const node of row) {
                if (node?.tag === 'at' && typeof node.user_id === 'string')
                    line += mention(node.user_id, true)
                else if (node?.tag === 'img') {
                    if (
                        !validImageKey(node.image_key) ||
                        imageKeys.length >= maxImages
                    )
                        return null
                    imageKeys.push(node.image_key)
                } else if (
                    node?.tag === 'media' &&
                    validFileKey(node.file_key)
                ) {
                    if (files.length >= maxFiles) return null
                    files.push({
                        key: node.file_key,
                        name: sanitizeFileName(node.file_name, node.file_key),
                    })
                } else if (
                    (node?.tag === 'text' || node?.tag === 'a') &&
                    typeof node.text === 'string'
                )
                    line += node.text
            }
            rows.push(line)
        }
        text = [typeof post.title === 'string' ? post.title : '', ...rows].join(
            '\n',
        )
    } else return null
    return { text: text.trim(), addressed, mentions, imageKeys, files }
}

export function outputMentions(
    text: string,
    targets: Mention[],
    allowBots: boolean,
    owner?: string,
) {
    const used = new Set<string>()
    function render(m: Mention) {
        if ((m.bot && !allowBots) || used.has(m.id)) return '@' + m.name
        used.add(m.id)
        return tag(m)
    }
    const names = [...targets].sort((a, b) => b.name.length - a.name.length)
    const tokens = /<at\b[^>]*(?:>[^<>]*<\/at\s*>|>|$)|@/gi
    let end = 0,
        rendered = '',
        match
    while ((match = tokens.exec(text))) {
        rendered += text.slice(end, match.index)
        if (match[0] === '@') {
            const name =
                (!match.index ||
                    !/[\p{L}\p{N}_]/u.test(text[match.index - 1])) &&
                names.find(
                    (m) =>
                        text.startsWith(m.name, tokens.lastIndex) &&
                        !/[\p{L}\p{N}_]/u.test(
                            text[tokens.lastIndex + m.name.length] || '',
                        ),
                )?.name
            const candidates = name ? names.filter((m) => m.name === name) : []
            rendered +=
                candidates.length === 1
                    ? render(candidates[0])
                    : '@' + (name || '')
            if (name) tokens.lastIndex += name.length
        } else {
            const id =
                /^<at\s+(?:user_id|bot_id|open_id|id)\s*=\s*["']?(ou_[\w-]+)["']?\s*\/?>/i.exec(
                    match[0],
                )?.[1]
            const target = targets.find((m) => m.id === id)
            rendered += target ? render(target) : '@'
        }
        end = tokens.lastIndex
    }
    rendered += text.slice(end)
    return owner && !used.has(owner)
        ? tag(
              targets.find((m) => m.id === owner) || {
                  id: owner,
                  name: owner,
                  bot: false,
              },
          ) +
              ' ' +
              rendered
        : rendered
}
