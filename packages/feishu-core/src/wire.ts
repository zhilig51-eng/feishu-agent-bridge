// Byte strings keep uint64 sequence/log IDs intact when echoing an ACK.
const alphabet =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
export function base64(raw: string) {
    let result = ''
    for (let i = 0; i < raw.length; i += 3) {
        const n =
            (raw.charCodeAt(i) << 16) |
            (raw.charCodeAt(i + 1) << 8) |
            raw.charCodeAt(i + 2)
        result +=
            alphabet[n >>> 18] +
            alphabet[(n >>> 12) & 63] +
            (i + 1 < raw.length ? alphabet[(n >>> 6) & 63] : '=') +
            (i + 2 < raw.length ? alphabet[n & 63] : '=')
    }
    return result
}
export function unbase64(s: string) {
    if (
        s.length > 2_000_000 ||
        s.length % 4 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(s)
    )
        throw Error('frame')
    let result = '',
        bits = 0,
        n = 0
    for (const ch of s) {
        if (ch === '=') break
        n = (n << 6) | alphabet.indexOf(ch)
        bits += 6
        if (bits >= 8) {
            bits -= 8
            result += String.fromCharCode((n >>> bits) & 255)
        }
    }
    return result
}
export function utf8(raw: string) {
    return decodeURIComponent(
        raw.replace(
            /[\s\S]/g,
            (c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0'),
        ),
    )
}
export function encodeUtf8(text: string) {
    return encodeURIComponent(text).replace(/%([0-9A-F]{2})/gi, (_, hex) =>
        String.fromCharCode(parseInt(hex, 16)),
    )
}
function integer(n: number): string {
    let bytes = ''
    while (n >= 128) {
        bytes += String.fromCharCode(128 | (n % 128))
        n = Math.floor(n / 128)
    }
    return bytes + String.fromCharCode(n)
}
function field(id: number, bytes: string) {
    return integer(id * 8 + 2) + integer(bytes.length) + bytes
}
function header(k: string, v: string) {
    return field(5, field(1, k) + field(2, v))
}
function fields(raw: string) {
    const result: { id: number; value: string; raw: string }[] = []
    let i = 0
    function variable() {
        const start = i
        for (; i < raw.length && i - start < 10;)
            if (raw.charCodeAt(i++) < 128) return raw.slice(start, i)
        throw Error('varint')
    }
    function number() {
        const bytes = variable()
        if (bytes.length > 5) throw Error('length')
        return Array.from(bytes).reduce(
            (n, c, j) => n + (c.charCodeAt(0) & 127) * 128 ** j,
            0,
        )
    }
    while (i < raw.length) {
        const start = i,
            tag = number(),
            wire = tag % 8
        let value: string
        if (wire === 0) value = variable()
        else {
            const size =
                wire === 2 ? number() : wire === 1 ? 8 : wire === 5 ? 4 : -1
            if (size < 0 || i + size > raw.length) throw Error('field')
            value = raw.slice(i, i + size)
            i += size
        }
        result.push({
            id: Math.floor(tag / 8),
            value,
            raw: raw.slice(start, i),
        })
        if (result.length > 256) throw Error('fields')
    }
    return result
}
export function decode(data: string) {
    const parts = fields(unbase64(data)),
        headers: Record<string, string> = Object.create(null)
    for (const part of parts.filter((p) => p.id === 5)) {
        const kv = fields(part.value)
        headers[kv.find((p) => p.id === 1)?.value || ''] =
            kv.find((p) => p.id === 2)?.value || ''
    }
    const payload = parts.find((p) => p.id === 8)?.value || ''
    return {
        headers,
        payload,
        ack(code: number, elapsed: number, response?: unknown) {
            const data =
                response === undefined || response === null
                    ? null
                    : base64(encodeUtf8(JSON.stringify(response)))
            return base64(
                parts
                    .filter((p) => p.id !== 8)
                    .map((p) => p.raw)
                    .join('') +
                    header('biz_rt', String(elapsed)) +
                    field(
                        8,
                        encodeUtf8(
                            JSON.stringify({ code, headers: null, data }),
                        ),
                    ),
            )
        },
    }
}
export function ping(service: number) {
    return base64(
        '\x08\x00\x10\x00\x18' +
            integer(service) +
            '\x20\x00' +
            header('type', 'ping'),
    )
}
export function fragments() {
    const pending = new Map<
        string,
        {
            expires: number
            bytes: number
            parts: Map<number, string>
            total: number
        }
    >()
    return (headers: Record<string, string>, payload: string) => {
        const total = Number(headers.sum || 1),
            index = Number(headers.seq || 0)
        if (
            !Number.isInteger(total) ||
            total < 1 ||
            total > 64 ||
            !Number.isInteger(index) ||
            index < 0 ||
            index >= total
        )
            throw Error('fragment')
        if (total === 1) return payload
        for (const [id, group] of pending)
            if (Date.now() > group.expires) pending.delete(id)
        const id = headers.message_id
        if (!id || (!pending.has(id) && pending.size >= 8))
            throw Error('fragments')
        const group = pending.get(id) || {
            expires: Date.now() + 60_000,
            bytes: 0,
            parts: new Map<number, string>(),
            total,
        }
        group.bytes += payload.length - (group.parts.get(index)?.length || 0)
        if (group.total !== total || group.bytes > 1_000_000) {
            pending.delete(id)
            throw Error('fragments')
        }
        group.parts.set(index, payload)
        pending.set(id, group)
        if (group.parts.size !== total) return null
        pending.delete(id)
        return Array.from({ length: total }, (_, i) => group.parts.get(i)).join(
            '',
        )
    }
}
