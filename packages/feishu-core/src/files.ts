import { getRuntime, hasRuntime } from './ports'

export const maxFiles = 5
export const maxFileBytes = 16 * 1024 * 1024

export function getMaxFileBytes(): number {
    if (!hasRuntime()) return maxFileBytes
    const configured = getRuntime().config.limits?.maxFileBytes
    return typeof configured === 'number' && configured > 0
        ? configured
        : maxFileBytes
}

export const validFileKey = (key: unknown): key is string =>
    typeof key === 'string' && /^file_[A-Za-z0-9_-]{1,200}$/.test(key)

export type FileAttachment = {
    key: string
    name: string
    messageId?: string
}

export type FeishuFileType =
    | 'opus'
    | 'mp4'
    | 'pdf'
    | 'doc'
    | 'xls'
    | 'ppt'
    | 'stream'

export function sanitizeFileName(raw: unknown, fallback = 'attachment') {
    const base =
        typeof raw === 'string'
            ? raw
                  .replace(/[\\/]+/g, '_')
                  .replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_')
                  .trim()
            : ''
    const cleaned = base
        .replace(/^\.+/, '')
        .replace(/\.{2,}/g, '.')
        .slice(0, 120)
        .trim()
    return cleaned || fallback
}

export function inferFeishuFileType(name: string): FeishuFileType {
    const ext = name.toLowerCase().split('.').pop() || ''
    switch (ext) {
        case 'opus':
            return 'opus'
        case 'mp4':
            return 'mp4'
        case 'pdf':
            return 'pdf'
        case 'doc':
        case 'docx':
            return 'doc'
        case 'xls':
        case 'xlsx':
            return 'xls'
        case 'ppt':
        case 'pptx':
            return 'ppt'
        default:
            return 'stream'
    }
}

export function formatFileSize(bytes: number) {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export type SavedFile = {
    name: string
    path: string
    absPath: string
    size: number
}

export function formatFilePrompt(files: SavedFile[]) {
    const lines = files.map(
        (f) =>
            `- ${f.name} (${formatFileSize(f.size)}) @${JSON.stringify(f.absPath)} (workspace path: ${f.path})`,
    )
    return `[Feishu file attachment]\n${lines.join('\n')}`
}

export function formatImageFilePrompt(images: SavedFile[]) {
    const lines = images.map(
        (f) =>
            `- ${f.name} (${formatFileSize(f.size)}) @${JSON.stringify(f.absPath)} (workspace path: ${f.path})`,
    )
    return `[Feishu large image attachment saved to disk]\n${lines.join('\n')}`
}
