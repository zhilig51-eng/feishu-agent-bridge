import {
    getRuntime,
    hasRuntime,
    type ChatImage,
    type HttpResponse,
} from './ports'
import { unbase64 } from './wire'

export const maxImages = 5
export const maxTotalBytes = 2 * 1024 * 1024
export function getMaxInlineImageBytes(): number {
    if (!hasRuntime()) return maxTotalBytes
    const configured = getRuntime().config.limits?.maxInlineImageBytes
    return typeof configured === 'number' && configured > 0
        ? configured
        : maxTotalBytes
}
export const validImageKey = (key: unknown): key is string =>
    typeof key === 'string' && /^img_[A-Za-z0-9_-]{1,200}$/.test(key)

export type { ChatImage }

export class ImageTooLargeError extends Error {
    constructor(message = 'image size') {
        super(message)
        this.name = 'ImageTooLargeError'
    }
}

export function isImageTooLargeError(err: unknown): boolean {
    if (err instanceof ImageTooLargeError) return true
    const msg = err instanceof Error ? err.message : String(err || '')
    return (
        msg === 'image size' ||
        /\bE_LIMIT\b/.test(msg) ||
        /response body too large/i.test(msg)
    )
}

export async function downloadImage(
    url: string,
    token: string,
    remaining: number,
) {
    const limit = Math.min(getMaxInlineImageBytes(), remaining)
    if (limit < 1) throw new ImageTooLargeError('image size')
    const request = {
        url,
        method: 'GET' as const,
        headers: { Authorization: 'Bearer ' + token },
        redirectPolicy: 'error' as const,
        retryPolicy: 'never' as const,
        responseType: 'base64' as const,
        timeoutMs: 15000,
        maxResponseBytes: limit,
    }
    let res: HttpResponse
    try {
        res = await getRuntime().transport.request(request)
    } catch (err) {
        if (isImageTooLargeError(err))
            throw new ImageTooLargeError('image size')
        throw err
    }
    if (res.status !== 200 || res.url !== url || res.bodyEncoding !== 'base64')
        throw Error('image response')
    const data = res.body
    if (!data || data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data))
        throw Error('image data')
    if (data.length > 4 * Math.ceil(limit / 3))
        throw new ImageTooLargeError('image size')
    const size =
        (data.length / 4) * 3 -
        (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)
    if (size > limit) throw new ImageTooLargeError('image size')
    const prefix = unbase64(data.slice(0, 24))
    let mimeType: string
    if (prefix.startsWith('\x89PNG\r\n\x1a\n')) mimeType = 'image/png'
    else if (prefix.startsWith('\xff\xd8\xff')) mimeType = 'image/jpeg'
    else if (/^GIF8[79]a/.test(prefix)) mimeType = 'image/gif'
    else if (prefix.startsWith('RIFF') && prefix.slice(8, 12) === 'WEBP')
        mimeType = 'image/webp'
    else throw Error('image format')
    const types = Object.entries(res.headers || {})
        .filter(([name]) => name.toLowerCase() === 'content-type')
        .flatMap(([, values]) => (Array.isArray(values) ? values : [values]))
    const type = types[0]?.split(';')[0].trim().toLowerCase()
    if (
        types.length !== 1 ||
        (type !== mimeType && type !== 'application/octet-stream')
    )
        throw Error('image content type')
    return { image: { mimeType, data }, size }
}
