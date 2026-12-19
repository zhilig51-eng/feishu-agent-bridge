import {
    getRuntime,
    hasRuntime,
    type AgentSession,
    type AgentUsage,
} from './ports'
import {
    type Account,
    accountKey,
    begin,
    chatId,
    load,
    messageId,
    openId,
    poll,
    provider,
    save,
    sleep,
} from './api'
import {
    allowed,
    createFreshSession,
    defaultFolderKey,
    emptyPolicy,
    ensureScopeFolder,
    folderKey,
    isKnownThinkingLevel,
    type Job,
    key,
    type KnownThinkingLevel,
    rememberScopeSession,
    scopeArchivedKey,
    scopeModelKey,
    scopeSessionsKey,
    scopeShowArchivedKey,
    scopeThinkingKey,
    senderAccess,
    sessionKey,
    validThinkingLevels,
    type WhitelistAccess,
} from './routing'

export type ControlCommand =
    | { kind: 'panel' }
    | { kind: 'new' }
    | { kind: 'clear' }
    | { kind: 'compact' }
    | { kind: 'stop' }
    | { kind: 'status' }
    | { kind: 'help' }
    | { kind: 'scopes' }
    | { kind: 'workspaces' }
    | { kind: 'workspace'; target: string }
    | { kind: 'sessions' }
    | { kind: 'session'; target: string }
    | { kind: 'models' }
    | { kind: 'model'; target: string }
    | { kind: 'thinkings' }
    | { kind: 'thinking'; target: string }
    | { kind: 'toggle_archive' }

export interface ControlScopeContext {
    scope: string
    chat: string
    group: boolean
    thread: boolean
    access: WhitelistAccess
    rootTitle?: string
}

export interface StoredControlCard extends ControlScopeContext {
    id: string
    ts: number
}

export interface CardCallbackToast {
    type: 'info' | 'success' | 'warning' | 'error'
    content: string
}

export interface CardCallbackResponse {
    toast?: CardCallbackToast
    card?: {
        type: 'raw'
        data: object
    }
}

interface FolderOption {
    id: string
    label: string
    kind: 'managed' | 'linked'
    isDefault: boolean
}

interface ModelOption {
    ref: string
    name: string
    provider: string
    reasoning?: boolean
    thinkingLevels?: string[]
    defaultThinking?: string
    context?: number
}

export interface ControlSnapshot {
    activeSessionId: string
    activeSession: AgentSession | null
    activeUsage: AgentUsage | null
    liveStatus: string
    sessions: AgentSession[]
    archivedIds: Set<string>
    archivedCount: number
    showArchived: boolean
    activeFolderId: string
    defaultFolderId: string
    folders: FolderOption[]
    scopeModelRef: string
    accountModelRef: string
    hostDefaultModelRef: string
    models: ModelOption[]
    scopeThinking: string
    effectiveThinking: string
    defaultThinking: string
    supportedThinkingLevels: string[]
    thinkingSupported: boolean
    connection: string
}

export interface CardCallout {
    tone: 'grey' | 'blue' | 'orange' | 'green'
    markdown: string
    openUrl?: {
        label: string
        url: string
    }
}

const numericCommands: Record<string, ControlCommand['kind']> = {
    '1': 'workspaces',
    '2': 'new',
    '3': 'sessions',
    '4': 'status',
    '5': 'scopes',
    '6': 'help',
}

export function parseControlCommand(rawText: string): ControlCommand | null {
    const trimmed = (rawText || '').trim()
    if (!trimmed) return null
    if (/^\/?[1-6]$/.test(trimmed)) {
        const digit = trimmed.slice(-1)
        const mapped = numericCommands[digit]
        if (mapped) return { kind: mapped } as ControlCommand
    }
    if (trimmed === '助手中心') return { kind: 'panel' }
    const match = /^\/([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i.exec(trimmed)
    if (!match) return null
    const verb = match[1].toLowerCase()
    const arg = (match[2] || '').trim()

    switch (verb) {
        case 'panel':
        case 'menu':
        case 'center':
        case 'console':
            return arg ? null : { kind: 'panel' }
        case 'new':
            // `/new <prompt>` runs as a normal AI turn on a fresh session.
            return arg ? null : { kind: 'new' }
        case 'clear':
        case 'reset':
            return arg ? null : { kind: 'clear' }
        case 'compact':
        case 'compress':
            return arg ? null : { kind: 'compact' }
        case 'stop':
        case 'abort':
            return arg ? null : { kind: 'stop' }
        case 'status':
            return arg ? null : { kind: 'status' }
        case 'help':
        case 'commands':
            return arg ? null : { kind: 'help' }
        case 'scopes':
        case 'auth':
        case 'permissions':
            return arg ? null : { kind: 'scopes' }
        case 'workspaces':
        case 'folders':
            return arg ? null : { kind: 'workspaces' }
        case 'workspace':
        case 'folder':
        case 'ws':
            return arg
                ? { kind: 'workspace', target: arg }
                : { kind: 'workspaces' }
        case 'sessions':
        case 'chats':
            return arg ? null : { kind: 'sessions' }
        case 'session':
        case 'chat':
            return arg ? { kind: 'session', target: arg } : { kind: 'sessions' }
        case 'models':
            return arg ? null : { kind: 'models' }
        case 'model':
            return arg ? { kind: 'model', target: arg } : { kind: 'models' }
        case 'thinkings':
            return arg ? null : { kind: 'thinkings' }
        case 'thinking':
        case 'think':
        case 'effort':
            return arg
                ? { kind: 'thinking', target: arg }
                : { kind: 'thinkings' }
        case 'archive':
            return arg ? null : { kind: 'toggle_archive' }
        default:
            return null
    }
}

export function parseNewPromptPrefix(rawText: string): string | null {
    const trimmed = (rawText || '').trim()
    const match = /^\/new\s+([\s\S]+)$/i.exec(trimmed)
    if (!match) return null
    const prompt = match[1].trim()
    return prompt || null
}

export function isInstantControlJob(j: Job): boolean {
    if (
        j.imageNotice ||
        j.fileNotice ||
        j.imageKeys?.length ||
        j.files?.length ||
        j.turn ||
        j.sending ||
        j.answer !== undefined
    ) {
        return false
    }
    return parseControlCommand(j.rawText ?? j.text) !== null
}

const stoppedSessions = new Map<string, number>()
const stoppedTtlMs = 30_000

export function markSessionStopped(sessionId: string) {
    if (!sessionId) return
    const now = Date.now()
    for (const [id, ts] of stoppedSessions) {
        if (now - ts > stoppedTtlMs) stoppedSessions.delete(id)
    }
    stoppedSessions.set(sessionId, now)
}

export function consumeSessionStopped(sessionId?: string): boolean {
    if (!sessionId) return false
    const ts = stoppedSessions.get(sessionId)
    if (!ts) return false
    stoppedSessions.delete(sessionId)
    return Date.now() - ts <= stoppedTtlMs
}

function isAutoFeishuFolderName(name: string): boolean {
    return name.startsWith('Feishu · ') || name.startsWith('Feishu (read) · ')
}

function singleLine(text: string, maxLen = 48): string {
    const clean = (text || '').replace(/\s+/g, ' ').trim()
    if (clean.length <= maxLen) return clean
    return clean.slice(0, Math.max(1, maxLen - 1)) + '…'
}

function shortId(id: string): string {
    const clean = (id || '').trim()
    if (clean.length <= 14) return clean
    return clean.slice(0, 8) + '…' + clean.slice(-4)
}

function formatScopeKind(scope: string, zh: boolean): string {
    if (scope.startsWith('topic:')) return zh ? '话题会话' : 'Topic'
    if (scope.startsWith('group:')) return zh ? '群聊会话' : 'Group'
    return zh ? '私聊会话' : 'Direct chat'
}

function formatStatusBadge(
    status: string,
    zh: boolean,
): { label: string; color: string; running: boolean } {
    switch (status) {
        case 'running':
            return {
                label: zh ? '运行中' : 'Running',
                color: 'turquoise',
                running: true,
            }
        case 'compacting':
            return {
                label: zh ? '压缩中' : 'Compacting',
                color: 'wathet',
                running: true,
            }
        case 'stopping':
            return {
                label: zh ? '停止中' : 'Stopping',
                color: 'orange',
                running: true,
            }
        case 'error':
            return {
                label: zh ? '异常' : 'Error',
                color: 'red',
                running: false,
            }
        case 'idle':
            return {
                label: zh ? '空闲' : 'Idle',
                color: 'green',
                running: false,
            }
        default:
            return {
                label: zh ? '待机' : 'Standby',
                color: 'neutral',
                running: false,
            }
    }
}

export async function loadControlSnapshot(
    a: Account,
    scope: string,
    access: WhitelistAccess,
    zh: boolean,
    opts: { includeUsage?: boolean } = {},
): Promise<ControlSnapshot> {
    const activeSessionId = await load(sessionKey(a, scope, access), '')
    const storedFolderId = await load(folderKey(a, scope, access), '')
    const storedDefaultFolderId =
        (await load(defaultFolderKey(a, scope, access), '')) || storedFolderId
    const trackedIds = await load<string[]>(
        scopeSessionsKey(a, scope, access),
        [],
    )
    const archivedList = await load<string[]>(
        scopeArchivedKey(a, scope, access),
        [],
    )
    const showArchived = await load<boolean>(
        scopeShowArchivedKey(a, scope, access),
        false,
    )
    const scopeModelRef = await load(scopeModelKey(a, scope, access), '')
    const scopeThinking = await load(scopeThinkingKey(a, scope, access), '')
    const accountModelRef = await load(key(a, 'model'), '')
    const connection = await load(key(a, 'connection'), 'connected')

    const runtime = getRuntime()
    const workspace = runtime.workspace
    const agent = runtime.agent

    const rawFolders =
        typeof workspace?.listWorkspaces === 'function'
            ? (await workspace.listWorkspaces().catch(() => [])) || []
            : []

    const topic = scope.startsWith('topic:')
    const expectedPrefix = access === 'read' ? 'Feishu (read) · ' : 'Feishu · '
    const expectedManagedName =
        expectedPrefix + (topic ? key(a, 'topic', scope) : scope)
    const configuredDefaultId = runtime.config.defaultWorkspaceId || ''
    const matchedManaged = rawFolders.find(
        (f) =>
            (storedDefaultFolderId && f.id === storedDefaultFolderId) ||
            (configuredDefaultId && f.id === configuredDefaultId) ||
            ((f.kind === 'managed' || f.managed) &&
                f.name === expectedManagedName),
    )
    const defaultFolderId =
        matchedManaged?.id || storedDefaultFolderId || configuredDefaultId || ''
    const activeFolderId = storedFolderId || defaultFolderId || '__default__'

    const folders: FolderOption[] = []
    const defaultId = defaultFolderId || '__default__'
    const defaultIsLinked = matchedManaged?.kind === 'linked'
    folders.push({
        id: defaultId,
        label: defaultIsLinked
            ? `${singleLine(matchedManaged?.name || shortId(defaultId), 28)} (${zh ? '默认' : 'Default'})`
            : zh
              ? 'im（默认托管目录）'
              : 'im (Managed default)',
        kind: defaultIsLinked ? 'linked' : 'managed',
        isDefault: true,
    })
    if (access === 'build') {
        for (const f of rawFolders) {
            if (!f?.id || f.id === defaultId) continue
            const kind: 'managed' | 'linked' =
                f.kind || (f.managed ? 'managed' : 'linked')
            const include =
                kind === 'linked' ||
                f.id === activeFolderId ||
                (kind === 'managed' &&
                    !isAutoFeishuFolderName(f.name || '') &&
                    f.name !== 'Feishu · Downloads')
            if (!include) continue
            folders.push({
                id: f.id,
                label: singleLine(f.name || shortId(f.id), 36),
                kind,
                isDefault: false,
            })
        }
    }

    const allChats: AgentSession[] =
        typeof agent?.listSessions === 'function'
            ? (await agent.listSessions('').catch(() => [])) || []
            : []

    const trackedSet = new Set(trackedIds)
    const archivedIds = new Set(archivedList)
    const scopedChats = allChats.filter((ch) => {
        if (!ch?.id) return false
        if (ch.id === activeSessionId) return true
        if (ch.access && ch.access !== access) return false
        if (trackedSet.has(ch.id)) return true
        if (
            defaultFolderId &&
            !configuredDefaultId &&
            ch.workspaceId === defaultFolderId
        )
            return true
        return false
    })

    // Sort active session first, then tracked order / updatedAt descending.
    scopedChats.sort((x, y) => {
        if (x.id === activeSessionId) return -1
        if (y.id === activeSessionId) return 1
        const diff =
            (y.updatedAt || y.createdAt || 0) -
            (x.updatedAt || x.createdAt || 0)
        if (diff !== 0) return diff
        return y.id.localeCompare(x.id)
    })

    let archivedCount = 0
    for (const ch of scopedChats) {
        if (archivedIds.has(ch.id) && ch.id !== activeSessionId) archivedCount++
    }

    const visibleSessions = scopedChats.filter(
        (ch) =>
            ch.id === activeSessionId ||
            showArchived ||
            !archivedIds.has(ch.id),
    )

    const activeSession =
        scopedChats.find((ch) => ch.id === activeSessionId) || null

    let activeUsage: AgentUsage | null = null
    if (
        activeSessionId &&
        typeof agent?.getUsage === 'function' &&
        (opts.includeUsage ||
            (activeSession && activeSession.status !== 'unloaded'))
    ) {
        activeUsage = await agent.getUsage(activeSessionId).catch(() => null)
    }

    let liveStatus: string =
        activeUsage?.status || activeSession?.status || 'unloaded'
    if (
        activeSessionId &&
        !activeUsage &&
        !activeSession &&
        typeof agent?.getStatus === 'function'
    ) {
        const st = await agent.getStatus(activeSessionId).catch(() => null)
        liveStatus = st?.status || 'unloaded'
    }

    const models: ModelOption[] =
        typeof agent?.models?.list === 'function'
            ? ((await agent.models.list().catch(() => [])) || []).map((m) => ({
                  ref: m.ref,
                  name: m.name || m.label || m.ref,
                  provider: m.provider || '',
                  reasoning: m.reasoning,
                  thinkingLevels: Array.isArray(m.thinkingLevels)
                      ? m.thinkingLevels
                            .map((lvl) => String(lvl).toLowerCase())
                            .filter(isKnownThinkingLevel)
                      : undefined,
                  defaultThinking: m.defaultThinking
                      ? String(m.defaultThinking).toLowerCase()
                      : undefined,
                  context: m.context,
              }))
            : []

    const hostDefaultModelRef =
        typeof agent?.models?.getDefault === 'function'
            ? (await agent.models.getDefault().catch(() => '')) || ''
            : ''

    const effectiveModelRef =
        activeUsage?.model ||
        activeSession?.model ||
        scopeModelRef ||
        accountModelRef ||
        hostDefaultModelRef
    const effectiveModelInfo = models.find((m) => m.ref === effectiveModelRef)

    let supportedThinkingLevels: string[] = []
    if (activeUsage?.thinkingLevels?.length) {
        supportedThinkingLevels = activeUsage.thinkingLevels
            .map((lvl) => String(lvl).toLowerCase())
            .filter(isKnownThinkingLevel)
    } else if (effectiveModelInfo?.thinkingLevels?.length) {
        supportedThinkingLevels = [...effectiveModelInfo.thinkingLevels]
    } else if (typeof agent?.models?.getThinkingLevels === 'function') {
        const fetched =
            (await agent.models
                .getThinkingLevels(effectiveModelRef || undefined)
                .catch(() => [])) || []
        supportedThinkingLevels = fetched
            .map((lvl) => String(lvl).toLowerCase())
            .filter(isKnownThinkingLevel)
    }
    supportedThinkingLevels = [...new Set(supportedThinkingLevels)]

    let defaultThinking = effectiveModelInfo?.defaultThinking || ''
    if (
        !defaultThinking &&
        typeof agent?.models?.getDefaultThinking === 'function'
    ) {
        defaultThinking = (
            (await agent.models
                .getDefaultThinking(effectiveModelRef || undefined)
                .catch(() => '')) || ''
        ).toLowerCase()
    }
    if (!isKnownThinkingLevel(defaultThinking)) {
        defaultThinking = ''
    }

    const normalizedScopeThinking = isKnownThinkingLevel(
        scopeThinking.trim().toLowerCase(),
    )
        ? scopeThinking.trim().toLowerCase()
        : ''
    const rawActiveThinking = (
        activeUsage?.thinking ||
        activeSession?.thinking ||
        ''
    )
        .trim()
        .toLowerCase()
    const effectiveThinking =
        (isKnownThinkingLevel(rawActiveThinking) ? rawActiveThinking : '') ||
        normalizedScopeThinking ||
        defaultThinking ||
        ''
    const thinkingSupported =
        supportedThinkingLevels.length > 1 ||
        (supportedThinkingLevels.length === 1 &&
            supportedThinkingLevels[0] !== 'off')

    return {
        activeSessionId,
        activeSession,
        activeUsage,
        liveStatus,
        sessions: visibleSessions,
        archivedIds,
        archivedCount,
        showArchived,
        activeFolderId,
        defaultFolderId,
        folders,
        scopeModelRef,
        accountModelRef,
        hostDefaultModelRef,
        models,
        scopeThinking: normalizedScopeThinking,
        effectiveThinking,
        defaultThinking,
        supportedThinkingLevels,
        thinkingSupported,
        connection,
    }
}

function formatThinkingLabel(level: string, zh: boolean): string {
    switch (level.toLowerCase()) {
        case 'off':
            return zh ? '关闭 (Off)' : 'Off'
        case 'minimal':
            return zh ? '极简 (Minimal)' : 'Minimal'
        case 'low':
            return zh ? '低 (Low)' : 'Low'
        case 'medium':
            return zh ? '中 (Medium)' : 'Medium'
        case 'high':
            return zh ? '高 (High)' : 'High'
        case 'xhigh':
            return zh ? '极高 (XHigh)' : 'XHigh'
        case 'max':
            return zh ? '最大 (Max)' : 'Max'
        default:
            return zh ? '跟随默认' : 'Default'
    }
}

function normalizeThinkingInput(
    raw: string,
): KnownThinkingLevel | '__default__' | null {
    const v = raw.trim().toLowerCase()
    if (!v) return null
    if (/^(0|default|auto|默认|跟随默认)$/.test(v)) return '__default__'
    if (/^(off|none|关|关闭)$/.test(v)) return 'off'
    if (/^(minimal|min|极简)$/.test(v)) return 'minimal'
    if (/^(low|低)$/.test(v)) return 'low'
    if (/^(medium|med|中|中等)$/.test(v)) return 'medium'
    if (/^(high|高)$/.test(v)) return 'high'
    if (/^(xhigh|xh|veryhigh|极高)$/.test(v)) return 'xhigh'
    if (/^(max|最大)$/.test(v)) return 'max'
    return isKnownThinkingLevel(v) ? v : null
}

function modelDisplayName(ref: string, models: ModelOption[]): string {
    if (!ref) return ''
    const found = models.find((m) => m.ref === ref)
    return found ? found.name : ref
}

function buildSelectStatic(args: {
    placeholder: string
    initialValue: string
    options: { text: string; value: string }[]
    callbackValue: object
    disabled?: boolean
}) {
    const seen = new Set<string>()
    const deduped: {
        text: { tag: 'plain_text'; content: string }
        value: string
    }[] = []
    for (const opt of args.options) {
        if (!opt.value || seen.has(opt.value)) continue
        seen.add(opt.value)
        deduped.push({
            text: {
                tag: 'plain_text',
                content: singleLine(opt.text, 54) || opt.value,
            },
            value: opt.value,
        })
        if (deduped.length >= 25) break
    }
    const hasInitial =
        !!args.initialValue &&
        deduped.some((opt) => opt.value === args.initialValue)
    return {
        tag: 'select_static',
        width: 'fill',
        placeholder: {
            tag: 'plain_text',
            content: singleLine(args.placeholder, 40),
        },
        ...(hasInitial ? { initial_option: args.initialValue } : {}),
        ...(args.disabled ? { disabled: true } : {}),
        behaviors: [{ type: 'callback', value: args.callbackValue }],
        options: deduped,
    }
}

function buildCallbackButton(args: {
    label: string
    type?: 'default' | 'primary' | 'primary_filled' | 'danger' | 'danger_filled'
    value: object
    disabled?: boolean
    confirm?: { title: string; text: string }
}) {
    return {
        tag: 'button',
        text: { tag: 'plain_text', content: singleLine(args.label, 32) },
        type: args.type || 'default',
        width: 'fill',
        ...(args.disabled ? { disabled: true } : {}),
        ...(args.confirm
            ? {
                  confirm: {
                      title: {
                          tag: 'plain_text',
                          content: singleLine(args.confirm.title, 32),
                      },
                      text: {
                          tag: 'plain_text',
                          content: singleLine(args.confirm.text, 120),
                      },
                  },
              }
            : {}),
        behaviors: [{ type: 'callback', value: args.value }],
    }
}

export function buildAssistantCenterCard(
    a: Account,
    ctx: ControlScopeContext,
    snap: ControlSnapshot,
    zh: boolean,
    callout?: CardCallout,
): object {
    const statusBadge = formatStatusBadge(snap.liveStatus, zh)
    const accessLabel =
        ctx.access === 'read'
            ? zh
                ? '只读问答'
                : 'Read-only'
            : zh
              ? '完整权限'
              : 'Build'
    const cbBase = {
        scope: ctx.scope,
        chat: ctx.chat,
        group: ctx.group,
        thread: ctx.thread,
        access: ctx.access,
    }

    // 1. Session options
    const sessionOptions: { text: string; value: string }[] = []
    if (snap.sessions.length === 0 && !snap.activeSessionId) {
        sessionOptions.push({
            value: 'sess:__none__',
            text: zh ? '💬 暂无会话（点击新会话创建）' : '💬 No session yet',
        })
    } else {
        if (
            snap.activeSessionId &&
            !snap.sessions.some((s) => s.id === snap.activeSessionId)
        ) {
            sessionOptions.push({
                value: 'sess:' + snap.activeSessionId,
                text: `💬 ${shortId(snap.activeSessionId)}`,
            })
        }
        for (const s of snap.sessions) {
            const isArchived = snap.archivedIds.has(s.id)
            const tag = isArchived ? (zh ? ' [已归档]' : ' [Archived]') : ''
            const cleanTitle = (s.title || '')
                .replace(/^Feishu(?: \(read\))? · /, '')
                .replace(/\(飞书(?:·只读)?\)$/, '')
                .trim()
            const label =
                cleanTitle && cleanTitle !== ctx.scope
                    ? `${cleanTitle} (${shortId(s.id)})${tag}`
                    : `${shortId(s.id)}${tag}`
            sessionOptions.push({
                value: 'sess:' + s.id,
                text: '💬 ' + label,
            })
        }
    }
    const initialSession = snap.activeSessionId
        ? 'sess:' + snap.activeSessionId
        : 'sess:__none__'

    // 2. Folder options
    const folderOptions = snap.folders.map((f) => ({
        value: 'dir:' + f.id,
        text: '📁 ' + f.label,
    }))
    const activeFolderValue = snap.folders.some(
        (f) => f.id === snap.activeFolderId,
    )
        ? 'dir:' + snap.activeFolderId
        : 'dir:' + (snap.folders[0]?.id || '__default__')

    // 3. Model options
    const fallbackModelRef = snap.accountModelRef || snap.hostDefaultModelRef
    const fallbackModelName = modelDisplayName(fallbackModelRef, snap.models)
    const modelOptions: { text: string; value: string }[] = [
        {
            value: 'mdl:__default__',
            text:
                '🤖 ' +
                (zh ? '跟随默认' : 'Follow default') +
                (fallbackModelName ? ` · ${fallbackModelName}` : ''),
        },
    ]
    if (
        snap.scopeModelRef &&
        !snap.models.some((m) => m.ref === snap.scopeModelRef)
    ) {
        modelOptions.push({
            value: 'mdl:' + snap.scopeModelRef,
            text: '🧠 ' + snap.scopeModelRef,
        })
    }
    for (const m of snap.models) {
        modelOptions.push({
            value: 'mdl:' + m.ref,
            text: '🧠 ' + (m.provider ? `${m.name} · ${m.provider}` : m.name),
        })
    }
    const initialModel = snap.scopeModelRef
        ? 'mdl:' + snap.scopeModelRef
        : 'mdl:__default__'

    // 4. Thinking options
    const thinkingOptions: { text: string; value: string }[] = []
    if (snap.thinkingSupported) {
        const defaultSuffix = snap.defaultThinking
            ? ` · ${formatThinkingLabel(snap.defaultThinking, zh)}`
            : ''
        thinkingOptions.push({
            value: 'thk:__default__',
            text:
                '💡 ' +
                (zh ? '思考：默认' : 'Thinking: Default') +
                defaultSuffix,
        })
        for (const lvl of snap.supportedThinkingLevels) {
            thinkingOptions.push({
                value: 'thk:' + lvl,
                text: '💡 ' + formatThinkingLabel(lvl, zh),
            })
        }
    } else {
        thinkingOptions.push({
            value: 'thk:__unsupported__',
            text: zh ? '💡 当前模型不支持调节思考' : '💡 Thinking N/A',
        })
    }
    const initialThinking = !snap.thinkingSupported
        ? 'thk:__unsupported__'
        : snap.scopeThinking &&
            snap.supportedThinkingLevels.includes(snap.scopeThinking)
          ? 'thk:' + snap.scopeThinking
          : snap.effectiveThinking &&
              snap.effectiveThinking !== snap.defaultThinking &&
              snap.supportedThinkingLevels.includes(snap.effectiveThinking)
            ? 'thk:' + snap.effectiveThinking
            : 'thk:__default__'

    // Active summary line
    const effectiveModelRef =
        snap.activeUsage?.model ||
        snap.activeSession?.model ||
        snap.scopeModelRef ||
        fallbackModelRef
    const brand = (hasRuntime() ? getRuntime().config.brandName : '') || 'Agent'
    const effectiveModelLabel =
        modelDisplayName(effectiveModelRef, snap.models) ||
        (zh ? `${brand} 默认模型` : 'Default model')
    const activeFolderLabel =
        snap.folders.find((f) => 'dir:' + f.id === activeFolderValue)?.label ||
        'im'
    const thinkingPart =
        snap.thinkingSupported && snap.effectiveThinking
            ? ` · ${zh ? '思考' : 'Thinking'} ${formatThinkingLabel(snap.effectiveThinking, zh)}`
            : ''
    const usedTokens = snap.activeUsage
        ? snap.activeUsage.contextKnown && snap.activeUsage.contextTokens
            ? snap.activeUsage.contextTokens
            : snap.activeUsage.estimatedTokens ||
              snap.activeUsage.contextTokens ||
              0
        : snap.activeSession?.contextTokens || 0
    const windowTokens =
        snap.activeUsage?.contextWindow ||
        snap.activeSession?.contextWindow ||
        0
    const tokenPart =
        usedTokens > 0 && windowTokens > 0
            ? ` · Token ${Math.round((usedTokens / windowTokens) * 100)}%`
            : ''
    const summaryLine = zh
        ? `**设置**\n<font color='grey'>当前会话：${snap.activeSessionId ? shortId(snap.activeSessionId) : '未创建'} · 目录：${activeFolderLabel} · 模型：${effectiveModelLabel}${thinkingPart}${tokenPart}</font>`
        : `**Settings**\n<font color='grey'>Session: ${snap.activeSessionId ? shortId(snap.activeSessionId) : 'None'} · Dir: ${activeFolderLabel} · Model: ${effectiveModelLabel}${thinkingPart}${tokenPart}</font>`

    const archiveBtnLabel = zh
        ? `切换归档（${snap.showArchived ? '已显示' : '已隐藏'}${snap.archivedCount ? ` ${snap.archivedCount}` : ''}）`
        : `Archived: ${snap.showArchived ? 'Shown' : 'Hidden'}${snap.archivedCount ? ` (${snap.archivedCount})` : ''}`

    const elements: object[] = [
        {
            tag: 'markdown',
            content: summaryLine,
        },
        {
            tag: 'column_set',
            flex_mode: 'none',
            horizontal_spacing: 'medium',
            columns: [
                {
                    tag: 'column',
                    width: 'weighted',
                    weight: 1,
                    elements: [
                        buildSelectStatic({
                            placeholder: zh
                                ? '💬 切换会话'
                                : '💬 Switch session',
                            initialValue: initialSession,
                            options: sessionOptions,
                            callbackValue: { ...cbBase, act: 'select_session' },
                        }),
                    ],
                },
                {
                    tag: 'column',
                    width: 'weighted',
                    weight: 1,
                    elements: [
                        buildSelectStatic({
                            placeholder: zh
                                ? '📁 选择工作目录'
                                : '📁 Select workspace',
                            initialValue: activeFolderValue,
                            options: folderOptions,
                            callbackValue: { ...cbBase, act: 'select_folder' },
                            disabled: ctx.access === 'read',
                        }),
                    ],
                },
            ],
        },
        {
            tag: 'column_set',
            flex_mode: 'none',
            horizontal_spacing: 'medium',
            columns: [
                {
                    tag: 'column',
                    width: 'weighted',
                    weight: 1,
                    elements: [
                        buildSelectStatic({
                            placeholder: zh ? '🧠 切换模型' : '🧠 Select model',
                            initialValue: initialModel,
                            options: modelOptions,
                            callbackValue: { ...cbBase, act: 'select_model' },
                        }),
                    ],
                },
                {
                    tag: 'column',
                    width: 'weighted',
                    weight: 1,
                    elements: [
                        buildSelectStatic({
                            placeholder: zh
                                ? '💡 思考强度'
                                : '💡 Thinking level',
                            initialValue: initialThinking,
                            options: thinkingOptions,
                            callbackValue: {
                                ...cbBase,
                                act: 'select_thinking',
                            },
                            disabled: !snap.thinkingSupported,
                        }),
                    ],
                },
            ],
        },
        {
            tag: 'column_set',
            flex_mode: 'none',
            horizontal_spacing: 'medium',
            columns: [
                {
                    tag: 'column',
                    width: 'weighted',
                    weight: 1,
                    elements: [
                        buildCallbackButton({
                            label: zh ? '🆕 新会话' : '🆕 New Chat',
                            type: 'primary_filled',
                            value: { ...cbBase, act: 'new' },
                        }),
                    ],
                },
                {
                    tag: 'column',
                    width: 'weighted',
                    weight: 1,
                    elements: [
                        buildCallbackButton({
                            label: archiveBtnLabel,
                            type: 'default',
                            value: { ...cbBase, act: 'toggle_archive' },
                        }),
                    ],
                },
            ],
        },
        { tag: 'hr' },
        {
            tag: 'markdown',
            content: zh
                ? '**任务控制与会话整理**'
                : '**Task & Context Controls**',
        },
        {
            tag: 'column_set',
            flex_mode: 'none',
            horizontal_spacing: 'medium',
            columns: [
                {
                    tag: 'column',
                    width: 'weighted',
                    weight: 1,
                    elements: [
                        buildCallbackButton({
                            label: zh ? '⏹️ 停止' : '⏹️ Stop',
                            type: statusBadge.running ? 'danger' : 'default',
                            value: { ...cbBase, act: 'stop' },
                        }),
                    ],
                },
                {
                    tag: 'column',
                    width: 'weighted',
                    weight: 1,
                    elements: [
                        buildCallbackButton({
                            label:
                                snap.liveStatus === 'compacting'
                                    ? zh
                                        ? '📐 压缩中...'
                                        : '📐 Compacting...'
                                    : zh
                                      ? '📐 压缩'
                                      : '📐 Compact',
                            type: 'default',
                            disabled:
                                !snap.activeSessionId ||
                                snap.liveStatus === 'compacting',
                            value: { ...cbBase, act: 'compact' },
                        }),
                    ],
                },
                {
                    tag: 'column',
                    width: 'weighted',
                    weight: 1,
                    elements: [
                        buildCallbackButton({
                            label: zh ? '🧹 清空上下文' : '🧹 Clear Context',
                            type: 'default',
                            confirm: {
                                title: zh ? '清空上下文' : 'Clear context',
                                text: zh
                                    ? '将归档当前会话并开启全新上下文，确认继续？'
                                    : 'Archive the current conversation and start a fresh context?',
                            },
                            value: { ...cbBase, act: 'clear' },
                        }),
                    ],
                },
            ],
        },
        { tag: 'hr' },
        {
            tag: 'column_set',
            flex_mode: 'none',
            horizontal_spacing: 'medium',
            columns: [
                {
                    tag: 'column',
                    width: 'weighted',
                    weight: 1,
                    elements: [
                        buildCallbackButton({
                            label: zh ? '📊 状态' : '📊 Status',
                            type: 'default',
                            value: { ...cbBase, act: 'status' },
                        }),
                    ],
                },
                {
                    tag: 'column',
                    width: 'weighted',
                    weight: 1,
                    elements: [
                        buildCallbackButton({
                            label: zh ? '🔧 补全权限' : '🔧 Add Scopes',
                            type: 'default',
                            value: { ...cbBase, act: 'scopes' },
                        }),
                    ],
                },
                {
                    tag: 'column',
                    width: 'weighted',
                    weight: 1,
                    elements: [
                        buildCallbackButton({
                            label: zh ? '📖 帮助' : '📖 Help',
                            type: 'default',
                            value: { ...cbBase, act: 'help' },
                        }),
                    ],
                },
            ],
        },
    ]

    if (callout) {
        const calloutElements: object[] = [
            {
                tag: 'markdown',
                content: callout.markdown,
            },
        ]
        if (callout.openUrl) {
            calloutElements.push({
                tag: 'button',
                text: {
                    tag: 'plain_text',
                    content: singleLine(callout.openUrl.label, 36),
                },
                type: 'primary',
                width: 'fill',
                behaviors: [
                    {
                        type: 'open_url',
                        default_url: callout.openUrl.url,
                    },
                ],
            })
        }
        elements.push({
            tag: 'column_set',
            flex_mode: 'none',
            background_style: callout.tone,
            columns: [
                {
                    tag: 'column',
                    width: 'weighted',
                    weight: 1,
                    padding: '8px 10px 8px 10px',
                    elements: calloutElements,
                },
            ],
        })
    }

    elements.push({
        tag: 'markdown',
        content: zh
            ? `<font color='grey'>数字兜底：1工作区列表 · 2新会话 · 3会话列表 · 4状态 · 5🔧补全权限 · 6帮助（或发 /panel 唤出面板）</font>`
            : `<font color='grey'>Shortcuts: 1 Workspaces · 2 New chat · 3 Sessions · 4 Status · 5 🔧 Scopes · 6 Help (or /panel)</font>`,
    })

    return {
        schema: '2.0',
        config: {
            update_multi: true,
            width_mode: 'default',
        },
        header: {
            title: {
                tag: 'plain_text',
                content: zh ? '🤖 助手中心' : '🤖 Assistant Center',
            },
            subtitle: {
                tag: 'plain_text',
                content: `${formatScopeKind(ctx.scope, zh)} · ${a.app}`,
            },
            template: 'blue',
            text_tag_list: [
                {
                    tag: 'text_tag',
                    text: { tag: 'plain_text', content: statusBadge.label },
                    color: statusBadge.color,
                },
                {
                    tag: 'text_tag',
                    text: { tag: 'plain_text', content: accessLabel },
                    color: ctx.access === 'read' ? 'neutral' : 'blue',
                },
            ],
        },
        body: {
            direction: 'vertical',
            padding: '12px 12px 14px 12px',
            vertical_spacing: 'medium',
            elements,
        },
    }
}

export function formatStatusMarkdown(
    a: Account,
    ctx: ControlScopeContext,
    snap: ControlSnapshot,
    zh: boolean,
): string {
    const statusBadge = formatStatusBadge(snap.liveStatus, zh)
    const fallbackRef = snap.accountModelRef || snap.hostDefaultModelRef
    const brand = (hasRuntime() ? getRuntime().config.brandName : '') || 'Agent'
    const currentModel =
        modelDisplayName(
            snap.activeUsage?.model ||
                snap.activeSession?.model ||
                snap.scopeModelRef ||
                fallbackRef,
            snap.models,
        ) || (zh ? `${brand} 默认模型` : 'Default model')
    const nextModel = snap.scopeModelRef
        ? modelDisplayName(snap.scopeModelRef, snap.models)
        : zh
          ? `跟随默认${fallbackRef ? ` (${modelDisplayName(fallbackRef, snap.models)})` : ''}`
          : `Follow default${fallbackRef ? ` (${modelDisplayName(fallbackRef, snap.models)})` : ''}`
    const folderLabel =
        snap.folders.find((f) => f.id === snap.activeFolderId)?.label ||
        snap.folders[0]?.label ||
        'im'
    const thinkingLine = snap.thinkingSupported
        ? formatThinkingLabel(snap.effectiveThinking, zh) +
          (snap.scopeThinking ? '' : zh ? '（默认）' : ' (default)')
        : zh
          ? '当前模型不支持调节'
          : 'Not adjustable for this model'

    const u = snap.activeUsage
    let tokenLine: string
    let breakdownLine = ''
    if (u && u.contextWindow) {
        const used =
            u.contextKnown && u.contextTokens
                ? u.contextTokens
                : (u.estimatedTokens ?? u.contextTokens ?? 0)
        const pct = Math.round((used / u.contextWindow) * 100)
        const approx = u.contextKnown ? '' : zh ? '（估算）' : ' (est.)'
        const availTokens = u.availableTokens ?? u.remainingTokens
        const avail = availTokens
            ? zh
                ? ` · 剩余可用 ${availTokens.toLocaleString()}`
                : ` · ${availTokens.toLocaleString()} available`
            : ''
        const totalTokens = u.sessionTokens ?? u.totalTokens
        const total = totalTokens
            ? zh
                ? ` · 累计 ${totalTokens.toLocaleString()}`
                : ` · ${totalTokens.toLocaleString()} total`
            : ''
        tokenLine = `${used.toLocaleString()} / ${u.contextWindow.toLocaleString()} (${pct}%)${approx}${avail}${total}`
        const systemTokens = u.systemTokens ?? 0
        const toolTokens = u.toolTokens ?? 0
        const dialogTokens =
            u.conversationTokens ??
            (u.userTokens ?? 0) +
                (u.assistantTokens ?? 0) +
                (u.toolResultTokens ?? 0)
        const msgCount = u.messages ?? 0
        if (systemTokens || toolTokens || dialogTokens || msgCount) {
            breakdownLine = zh
                ? `- **构成明细**：系统 ${systemTokens.toLocaleString()} · 工具 ${toolTokens.toLocaleString()} · 对话 ${dialogTokens.toLocaleString()}（${msgCount} 条消息）`
                : `- **Breakdown**: System ${systemTokens.toLocaleString()} · Tools ${toolTokens.toLocaleString()} · Conversation ${dialogTokens.toLocaleString()} (${msgCount} msgs)`
        }
    } else if (
        snap.activeSession?.contextTokens &&
        snap.activeSession?.contextWindow
    ) {
        tokenLine = `${snap.activeSession.contextTokens.toLocaleString()} / ${snap.activeSession.contextWindow.toLocaleString()} (${Math.round((snap.activeSession.contextTokens / snap.activeSession.contextWindow) * 100)}%)`
    } else {
        tokenLine = zh
            ? '按需统计（会话加载后显示）'
            : 'Available when session is loaded'
    }

    if (zh) {
        const lines = [
            '**📊 当前会话状态**',
            `- **应用 / 连接**：\`${a.app}\`（${snap.connection === 'connected' ? '已连接' : snap.connection}）`,
            `- **会话范围**：${formatScopeKind(ctx.scope, true)} · 权限 \`${ctx.access}\``,
            `- **当前会话**：${snap.activeSessionId ? `\`${snap.activeSessionId}\`（${statusBadge.label}）` : '尚未创建'}`,
            `- **工作目录**：${folderLabel}`,
            `- **当前模型**：${currentModel}（新会话：${nextModel}）`,
            `- **思考强度**：${thinkingLine}`,
            `- **上下文占用**：${tokenLine}`,
        ]
        if (breakdownLine) lines.push(breakdownLine)
        if (u?.lastNotice) lines.push(`- **最近提示**：${u.lastNotice}`)
        lines.push(
            `- **会话统计**：可见 ${snap.sessions.length} 个 · 已归档 ${snap.archivedCount} 个`,
        )
        return lines.join('\n')
    }
    const lines = [
        '**📊 Session Status**',
        `- **App / Connection**: \`${a.app}\` (${snap.connection})`,
        `- **Scope**: ${formatScopeKind(ctx.scope, false)} · Access \`${ctx.access}\``,
        `- **Active Session**: ${snap.activeSessionId ? `\`${snap.activeSessionId}\` (${statusBadge.label})` : 'Not created yet'}`,
        `- **Workspace**: ${folderLabel}`,
        `- **Active Model**: ${currentModel} (New chats: ${nextModel})`,
        `- **Thinking**: ${thinkingLine}`,
        `- **Context Usage**: ${tokenLine}`,
    ]
    if (breakdownLine) lines.push(breakdownLine)
    if (u?.lastNotice) lines.push(`- **Last Notice**: ${u.lastNotice}`)
    lines.push(
        `- **Sessions**: ${snap.sessions.length} visible · ${snap.archivedCount} archived`,
    )
    return lines.join('\n')
}

export function formatHelpMarkdown(zh: boolean): string {
    if (zh) {
        return [
            '**📖 飞书助手指令手册**',
            '- `/panel`：打开 **🤖 助手中心** 交互控制卡片',
            `- \`/new\`（或 \`2\`）：开启全新 ${(hasRuntime() ? getRuntime().config.brandName : '') || 'Agent'} 会话；\`/new <问题>\` 在新会话中直接提问`,
            '- `/stop`：立即停止当前正在运行的生成任务',
            '- `/compact`：压缩当前会话上下文，释放窗口空间',
            '- `/clear`：归档当前会话并开启干净上下文',
            '- `/workspaces`（或 `1`）：查看工作区列表；`/workspace <序号>` 切换目录',
            '- `/sessions`（或 `3`）：查看本会话历史列表；`/session <序号>` 切换会话',
            '- `/model`：查看可用模型；`/model <序号|default>` 切换模型',
            '- `/thinking`：查看思考强度；`/thinking <档位|序号|default>` 切换思考强度',
            '- `/status`（或 `4`）：查看当前会话、模型、思考强度与 Token 占用',
            '- `/scopes`（或 `5`）：生成飞书机器人一键补全权限链接（仅绑定者可用）',
            '- `/help`（或 `6`）：查看本帮助说明',
        ].join('\n')
    }
    return [
        '**📖 Feishu Assistant Commands**',
        '- `/panel`: Open the interactive **🤖 Assistant Center** card',
        `- \`/new\` (or \`2\`): Start a new ${(hasRuntime() ? getRuntime().config.brandName : '') || 'Agent'} conversation; \`/new <prompt>\` asks in a new session`,
        '- `/stop`: Abort the currently running generation',
        '- `/compact`: Compact the active conversation context to free up headroom',
        '- `/clear`: Archive current conversation and start a clean context',
        '- `/workspaces` (or `1`): List workspaces; `/workspace <index>` to switch',
        '- `/sessions` (or `3`): List sessions in this scope; `/session <index>` to switch',
        '- `/model`: List enabled models; `/model <index|default>` to switch',
        '- `/thinking`: List thinking levels; `/thinking <level|index|default>` to switch',
        '- `/status` (or `4`): Show active session, model, thinking level, and token usage',
        '- `/scopes` (or `5`): Generate one-click Feishu scope upgrade link (owner only)',
        '- `/help` (or `6`): Show this command guide',
    ].join('\n')
}

const activeScopeFlows = new Map<string, number>()

async function startScopeUpgradeFlow(
    a: Account,
    onConfirmed?: () => Promise<void>,
): Promise<{ url: string; consoleUrl: string }> {
    const consoleUrl = `https://open.${a.lark ? 'larksuite.com' : 'feishu.cn'}/app/${a.app}/auth`
    const flow = await begin(a.app)
    const id = accountKey(a)
    const token = (activeScopeFlows.get(id) || 0) + 1
    activeScopeFlows.set(id, token)
    void (async () => {
        try {
            while (
                activeScopeFlows.get(id) === token &&
                Date.now() < flow.expires
            ) {
                await sleep(flow.interval)
                if (activeScopeFlows.get(id) !== token) return
                if (await poll(flow)) {
                    if (activeScopeFlows.get(id) === token && onConfirmed) {
                        await onConfirmed().catch(() => {})
                    }
                    return
                }
            }
        } catch {
            /* Best-effort background completion for in-chat scope upgrade. */
        }
    })()
    return { url: flow.url, consoleUrl }
}

async function stopScopeSession(
    a: Account,
    scope: string,
    access: WhitelistAccess,
): Promise<{ sessionId: string; stopped: boolean }> {
    const sessionId = await load(sessionKey(a, scope, access), '')
    const stopFn = getRuntime().agent?.stopSession
    if (!sessionId || typeof stopFn !== 'function') {
        return { sessionId, stopped: false }
    }
    try {
        markSessionStopped(sessionId)
        await stopFn(sessionId)
        return { sessionId, stopped: true }
    } catch {
        return { sessionId, stopped: false }
    }
}

async function switchModelForScope(
    a: Account,
    scope: string,
    access: WhitelistAccess,
    nextRef: string,
): Promise<{ appliedInPlace: boolean }> {
    await save(scopeModelKey(a, scope, access), nextRef)
    const sessionId = await load(sessionKey(a, scope, access), '')
    const agent = getRuntime().agent
    const effectiveRef =
        nextRef ||
        (await load(key(a, 'model'), '')) ||
        (typeof agent?.models?.getDefault === 'function'
            ? await agent.models.getDefault().catch(() => '')
            : '')
    if (sessionId && effectiveRef && typeof agent?.setModel === 'function') {
        try {
            await agent.setModel(sessionId, effectiveRef)
            return { appliedInPlace: true }
        } catch {
            /* Host < 0.1.74 or session is currently busy; applies to new conversations. */
        }
    }
    return { appliedInPlace: false }
}

async function switchThinkingForScope(
    a: Account,
    scope: string,
    access: WhitelistAccess,
    nextThinking: string,
): Promise<{
    appliedInPlace: boolean
    busy: boolean
    unsupported: boolean
    error: string
}> {
    await save(scopeThinkingKey(a, scope, access), nextThinking)
    const sessionId = await load(sessionKey(a, scope, access), '')
    if (!sessionId) {
        return {
            appliedInPlace: false,
            busy: false,
            unsupported: false,
            error: '',
        }
    }
    const agent = getRuntime().agent
    if (typeof agent?.setThinking !== 'function') {
        return {
            appliedInPlace: false,
            busy: false,
            unsupported: true,
            error: '',
        }
    }
    let effective = nextThinking
    if (!effective) {
        const modelRef =
            (await load(scopeModelKey(a, scope, access), '')) ||
            (await load(key(a, 'model'), '')) ||
            ''
        if (typeof agent?.models?.getDefaultThinking === 'function') {
            effective = (
                (await agent.models
                    .getDefaultThinking(modelRef || undefined)
                    .catch(() => '')) || ''
            ).toLowerCase()
        }
    }
    if (!effective || !isKnownThinkingLevel(effective)) {
        return {
            appliedInPlace: false,
            busy: false,
            unsupported: false,
            error: '',
        }
    }
    try {
        await agent.setThinking(sessionId, effective)
        return {
            appliedInPlace: true,
            busy: false,
            unsupported: false,
            error: '',
        }
    } catch (e) {
        const msg = e instanceof Error ? e.message : String(e || '')
        return {
            appliedInPlace: false,
            busy: /E_BUSY/i.test(msg),
            unsupported: /E_UNSUPPORTED/i.test(msg),
            error: msg,
        }
    }
}

async function compactScopeSession(
    a: Account,
    scope: string,
    access: WhitelistAccess,
): Promise<
    | { ok: true; status: 'compacting' | 'noop'; sessionId: string }
    | {
          ok: false
          reason: 'no_session' | 'unsupported' | 'busy' | 'limit' | 'error'
          sessionId?: string
          error?: string
      }
> {
    const sessionId = await load(sessionKey(a, scope, access), '')
    if (!sessionId) return { ok: false, reason: 'no_session' }
    const compactFn = getRuntime().agent?.compact
    if (typeof compactFn !== 'function') {
        return { ok: false, reason: 'unsupported', sessionId }
    }
    try {
        const info = await compactFn(sessionId)
        return {
            ok: true,
            status: info?.status === 'compacting' ? 'compacting' : 'noop',
            sessionId,
        }
    } catch (e) {
        const msg = e instanceof Error ? e.message : String(e || '')
        if (/E_BUSY/i.test(msg)) {
            return { ok: false, reason: 'busy', sessionId, error: msg }
        }
        if (/E_LIMIT/i.test(msg)) {
            return { ok: false, reason: 'limit', sessionId, error: msg }
        }
        if (/E_UNSUPPORTED/i.test(msg)) {
            return { ok: false, reason: 'unsupported', sessionId, error: msg }
        }
        return { ok: false, reason: 'error', sessionId, error: msg }
    }
}

export async function rememberControlCard(
    a: Account,
    cardMsgId: string,
    ctx: ControlScopeContext,
) {
    if (!messageId.test(cardMsgId)) return
    const k = key(a, 'controlCards')
    const list = await load<StoredControlCard[]>(k, [])
    const entry: StoredControlCard = {
        ...ctx,
        id: cardMsgId,
        ts: Date.now(),
    }
    const next = [
        entry,
        ...list.filter((item) => item?.id !== cardMsgId),
    ].slice(0, 128)
    await save(k, next)
}

async function findStoredControlCard(
    a: Account,
    cardMsgId: string,
): Promise<StoredControlCard | null> {
    if (!messageId.test(cardMsgId)) return null
    const list = await load<StoredControlCard[]>(key(a, 'controlCards'), [])
    return list.find((item) => item?.id === cardMsgId) || null
}

export async function executeControlCommand(
    a: Account,
    j: Job,
    cmd: ControlCommand,
    api: ReturnType<typeof provider>,
    zh: boolean,
    access: WhitelistAccess,
    resolveTitle: () => Promise<string>,
): Promise<{ text?: string; card?: object }> {
    const ctx: ControlScopeContext = {
        scope: j.scope,
        chat: j.chat,
        group: j.group,
        thread: j.thread,
        access,
        rootTitle: j.rootTitle,
    }

    switch (cmd.kind) {
        case 'panel': {
            const snap = await loadControlSnapshot(a, j.scope, access, zh)
            return {
                text: zh
                    ? '🤖 助手中心已打开。'
                    : '🤖 Assistant Center opened.',
                card: buildAssistantCenterCard(a, ctx, snap, zh),
            }
        }
        case 'new': {
            const newId = await createFreshSession(a, j.scope, {
                title: resolveTitle,
                access,
            })
            const snap = await loadControlSnapshot(a, j.scope, access, zh)
            const brand =
                (hasRuntime() ? getRuntime().config.brandName : '') || 'Agent'
            return {
                text: zh
                    ? `🆕 已开启全新 ${brand} 会话（\`${shortId(newId)}\`）。`
                    : `🆕 Started a new ${brand} conversation (\`${shortId(newId)}\`).`,
                card: buildAssistantCenterCard(a, ctx, snap, zh),
            }
        }
        case 'clear': {
            await stopScopeSession(a, j.scope, access)
            const newId = await createFreshSession(a, j.scope, {
                title: resolveTitle,
                access,
                archiveCurrent: true,
            })
            const snap = await loadControlSnapshot(a, j.scope, access, zh)
            return {
                text: zh
                    ? `🧹 已清空当前上下文并归档旧会话，新会话：\`${shortId(newId)}\`。`
                    : `🧹 Context cleared and previous session archived. Active session: \`${shortId(newId)}\`.`,
                card: buildAssistantCenterCard(a, ctx, snap, zh),
            }
        }
        case 'compact': {
            const res = await compactScopeSession(a, j.scope, access)
            if (!res.ok) {
                const brand =
                    (hasRuntime() ? getRuntime().config.brandName : '') ||
                    'Agent'
                const hostName =
                    (hasRuntime() ? getRuntime().config.hostName : '') ||
                    'Feishu Agent Bridge'
                if (res.reason === 'no_session') {
                    return {
                        text: zh
                            ? `当前还没有可压缩的 ${brand} 会话。`
                            : `No active ${brand} session to compact.`,
                    }
                }
                if (res.reason === 'unsupported') {
                    return {
                        text: zh
                            ? `⚠️ 当前 ${hostName} 版本暂不支持远程压缩上下文，请升级客户端后重试。`
                            : `⚠️ Context compaction requires a newer ${hostName} host version.`,
                    }
                }
                if (res.reason === 'busy') {
                    return {
                        text: zh
                            ? '⏳ 当前会话正在运行或压缩中，请等待结束后再试（或先发 `/stop` 停止）。'
                            : '⏳ Session is currently busy or already compacting. Wait or send `/stop` first.',
                    }
                }
                if (res.reason === 'limit') {
                    return {
                        text: zh
                            ? '⏳ 当前同时运行的插件会话已达上限，请稍后再试。'
                            : '⏳ Plugin concurrency limit reached; please try again shortly.',
                    }
                }
                return {
                    text: zh
                        ? `⚠️ 压缩上下文失败：${res.error || '未知错误'}`
                        : `⚠️ Failed to compact context: ${res.error || 'unknown error'}`,
                }
            }
            const snap = await loadControlSnapshot(a, j.scope, access, zh)
            return {
                text:
                    res.status === 'compacting'
                        ? zh
                            ? `📐 已开始压缩当前会话（\`${shortId(res.sessionId)}\`）的上下文，稍后可发 \`/status\` 查看结果。`
                            : `📐 Started compacting context for \`${shortId(res.sessionId)}\`. Send \`/status\` shortly to check usage.`
                        : zh
                          ? `📐 当前会话（\`${shortId(res.sessionId)}\`）上下文为空或暂无可压缩内容。`
                          : `📐 Session \`${shortId(res.sessionId)}\` has nothing to compact right now.`,
                card: buildAssistantCenterCard(a, ctx, snap, zh),
            }
        }
        case 'stop': {
            const res = await stopScopeSession(a, j.scope, access)
            if (!res.sessionId) {
                const brand =
                    (hasRuntime() ? getRuntime().config.brandName : '') ||
                    'Agent'
                return {
                    text: zh
                        ? `当前还没有正在运行的 ${brand} 会话。`
                        : `No active ${brand} session to stop.`,
                }
            }
            return {
                text: res.stopped
                    ? zh
                        ? `⏹️ 已向当前会话（\`${shortId(res.sessionId)}\`）发送停止指令。`
                        : `⏹️ Stop requested for session \`${shortId(res.sessionId)}\`.`
                    : zh
                      ? `当前会话（\`${shortId(res.sessionId)}\`）未在运行中。`
                      : `Session \`${shortId(res.sessionId)}\` is currently idle.`,
            }
        }
        case 'status': {
            const snap = await loadControlSnapshot(a, j.scope, access, zh, {
                includeUsage: true,
            })
            return { text: formatStatusMarkdown(a, ctx, snap, zh) }
        }
        case 'help': {
            return { text: formatHelpMarkdown(zh) }
        }
        case 'toggle_archive': {
            const cur = await load<boolean>(
                scopeShowArchivedKey(a, j.scope, access),
                false,
            )
            const next = !cur
            await save(scopeShowArchivedKey(a, j.scope, access), next)
            const snap = await loadControlSnapshot(a, j.scope, access, zh)
            return {
                text: zh
                    ? `🗂️ 已${next ? '显示' : '隐藏'}归档会话。`
                    : `🗂️ Archived sessions ${next ? 'shown' : 'hidden'}.`,
                card: buildAssistantCenterCard(a, ctx, snap, zh),
            }
        }
        case 'workspaces': {
            const snap = await loadControlSnapshot(a, j.scope, access, zh)
            const lines = [
                zh ? '**📁 可用工作目录**' : '**📁 Available Workspaces**',
            ]
            snap.folders.forEach((f, idx) => {
                const active =
                    f.id === snap.activeFolderId ||
                    (idx === 0 &&
                        !snap.folders.some((x) => x.id === snap.activeFolderId))
                lines.push(
                    `${idx + 1}. ${active ? '✅ ' : ''}${f.label} \`${shortId(f.id)}\``,
                )
            })
            lines.push(
                zh
                    ? '\n发送 `/workspace <序号>` 或在 `/panel` 助手中心下拉框切换（切换后对新会话生效）。'
                    : '\nSend `/workspace <number>` or use `/panel` to switch (applies to new chats).',
            )
            return { text: lines.join('\n') }
        }
        case 'workspace': {
            if (j.bot || j.sender !== a.owner) {
                return {
                    text: zh
                        ? '⚠️ 仅已关联机器人的账号本人可切换工作目录。'
                        : '⚠️ Only the linked bot owner can switch workspace folders.',
                }
            }
            const snap = await loadControlSnapshot(a, j.scope, access, zh)
            const idx = /^\d+$/.test(cmd.target) ? Number(cmd.target) - 1 : -1
            const target =
                (idx >= 0 && idx < snap.folders.length
                    ? snap.folders[idx]
                    : null) ||
                snap.folders.find(
                    (f) =>
                        f.id === cmd.target ||
                        f.label.toLowerCase() === cmd.target.toLowerCase(),
                )
            if (!target) {
                return {
                    text: zh
                        ? `未找到匹配的工作目录「${cmd.target}」，请先发 \`1\` 或 \`/workspaces\` 查看列表。`
                        : `Workspace "${cmd.target}" not found. Send \`1\` or \`/workspaces\` to list options.`,
                }
            }
            const resolvedFolderId =
                target.id === '__default__'
                    ? await ensureScopeFolder(a, j.scope, access)
                    : target.id
            await save(folderKey(a, j.scope, access), resolvedFolderId)
            return {
                text: zh
                    ? `📁 已切换工作目录至 **${target.label}**（发 \`/new\` 即可在该目录开启新会话）。`
                    : `📁 Switched workspace to **${target.label}** (send \`/new\` to start a session in it).`,
            }
        }
        case 'sessions': {
            const snap = await loadControlSnapshot(a, j.scope, access, zh)
            if (!snap.sessions.length) {
                return {
                    text: zh
                        ? '💬 当前暂无会话记录，直接发消息或发送 `/new` 即可创建。'
                        : '💬 No conversations yet. Send a message or `/new` to start one.',
                }
            }
            const lines = [
                zh ? '**💬 本范围会话列表**' : '**💬 Conversations**',
            ]
            snap.sessions.slice(0, 15).forEach((s, idx) => {
                const active = s.id === snap.activeSessionId
                const archived = snap.archivedIds.has(s.id)
                const badge = formatStatusBadge(
                    s.status || 'unloaded',
                    zh,
                ).label
                lines.push(
                    `${idx + 1}. ${active ? '✅ ' : ''}\`${shortId(s.id)}\` · ${singleLine(s.title || '', 28)} (${badge}${archived ? (zh ? '·已归档' : '·archived') : ''})`,
                )
            })
            lines.push(
                zh
                    ? '\n发送 `/session <序号>` 或在 `/panel` 助手中心切换当前会话。'
                    : '\nSend `/session <number>` or use `/panel` to switch.',
            )
            return { text: lines.join('\n') }
        }
        case 'session': {
            const snap = await loadControlSnapshot(a, j.scope, access, zh)
            const idx = /^\d+$/.test(cmd.target) ? Number(cmd.target) - 1 : -1
            const target =
                (idx >= 0 && idx < snap.sessions.length
                    ? snap.sessions[idx]
                    : null) ||
                snap.sessions.find(
                    (s) => s.id === cmd.target || s.id.startsWith(cmd.target),
                )
            if (!target) {
                return {
                    text: zh
                        ? `未找到会话「${cmd.target}」，请发 \`3\` 或 \`/sessions\` 查看列表。`
                        : `Session "${cmd.target}" not found. Send \`3\` or \`/sessions\` to list conversations.`,
                }
            }
            await save(sessionKey(a, j.scope, access), target.id)
            if (target.workspaceId) {
                await save(folderKey(a, j.scope, access), target.workspaceId)
            }
            await rememberScopeSession(a, j.scope, access, target.id)
            return {
                text: zh
                    ? `💬 已切换至会话 \`${shortId(target.id)}\`（${singleLine(target.title || '', 32)}）。`
                    : `💬 Switched to conversation \`${shortId(target.id)}\` (${singleLine(target.title || '', 32)}).`,
            }
        }
        case 'models': {
            const snap = await loadControlSnapshot(a, j.scope, access, zh)
            const lines = [
                zh ? '**🧠 可用模型列表**' : '**🧠 Available Models**',
            ]
            const defName =
                modelDisplayName(
                    snap.accountModelRef || snap.hostDefaultModelRef,
                    snap.models,
                ) || 'Default'
            lines.push(
                `0. ${!snap.scopeModelRef ? '✅ ' : ''}${zh ? '跟随默认' : 'Follow default'} (${defName})`,
            )
            snap.models.slice(0, 20).forEach((m, idx) => {
                const active = snap.scopeModelRef === m.ref
                lines.push(
                    `${idx + 1}. ${active ? '✅ ' : ''}${m.name}${m.provider ? ` · ${m.provider}` : ''} (\`${m.ref}\`)`,
                )
            })
            lines.push(
                zh
                    ? '\n发送 `/model <序号>`（或 `/model default`）切换模型。'
                    : '\nSend `/model <number>` (or `/model default`) to switch.',
            )
            return { text: lines.join('\n') }
        }
        case 'model': {
            const snap = await loadControlSnapshot(a, j.scope, access, zh)
            const raw = cmd.target.trim()
            if (/^(0|default|默认)$/i.test(raw)) {
                const { appliedInPlace } = await switchModelForScope(
                    a,
                    j.scope,
                    access,
                    '',
                )
                return {
                    text: zh
                        ? `🤖 已恢复为跟随默认模型${appliedInPlace ? '（当前会话已同步切换）' : '（对新会话生效）'}。`
                        : `🤖 Restored default model${appliedInPlace ? ' (active session updated)' : ' (applies to new chats)'}.`,
                }
            }
            const idx = /^\d+$/.test(raw) ? Number(raw) - 1 : -1
            const found =
                (idx >= 0 && idx < snap.models.length
                    ? snap.models[idx]
                    : null) ||
                snap.models.find(
                    (m) =>
                        m.ref.toLowerCase() === raw.toLowerCase() ||
                        m.name.toLowerCase() === raw.toLowerCase(),
                )
            if (!found) {
                return {
                    text: zh
                        ? `未找到模型「${raw}」，请发 \`/model\` 查看可用列表。`
                        : `Model "${raw}" not found. Send \`/model\` to view enabled models.`,
                }
            }
            const { appliedInPlace } = await switchModelForScope(
                a,
                j.scope,
                access,
                found.ref,
            )
            return {
                text: zh
                    ? `🧠 已选择模型 **${found.name}**${appliedInPlace ? '（当前会话已同步切换）' : '（发 `/new` 开启新会话后生效）'}。`
                    : `🧠 Selected model **${found.name}**${appliedInPlace ? ' (active session updated)' : ' (takes effect on `/new`)'}.`,
            }
        }
        case 'thinkings': {
            const snap = await loadControlSnapshot(a, j.scope, access, zh)
            if (!snap.thinkingSupported) {
                return {
                    text: zh
                        ? '💡 当前模型不支持调节思考强度。'
                        : '💡 The active model does not support adjustable thinking levels.',
                }
            }
            const lines = [
                zh ? '**💡 可用思考强度**' : '**💡 Available Thinking Levels**',
            ]
            const defSuffix = snap.defaultThinking
                ? ` (${formatThinkingLabel(snap.defaultThinking, zh)})`
                : ''
            lines.push(
                `0. ${!snap.scopeThinking ? '✅ ' : ''}${zh ? '跟随默认' : 'Follow default'}${defSuffix}`,
            )
            snap.supportedThinkingLevels.forEach((lvl, idx) => {
                const active = snap.scopeThinking === lvl
                lines.push(
                    `${idx + 1}. ${active ? '✅ ' : ''}${formatThinkingLabel(lvl, zh)} (\`${lvl}\`)`,
                )
            })
            lines.push(
                zh
                    ? '\n发送 `/thinking <档位|序号>`（如 `/thinking high` 或 `/thinking default`）切换。'
                    : '\nSend `/thinking <level|number>` (e.g. `/thinking high` or `/thinking default`) to switch.',
            )
            return { text: lines.join('\n') }
        }
        case 'thinking': {
            const snap = await loadControlSnapshot(a, j.scope, access, zh)
            const raw = cmd.target.trim()
            const idx = /^\d+$/.test(raw) ? Number(raw) - 1 : -1
            let resolved: KnownThinkingLevel | '__default__' | null = null
            if (raw === '0') {
                resolved = '__default__'
            } else if (idx >= 0 && idx < snap.supportedThinkingLevels.length) {
                const pick = snap.supportedThinkingLevels[idx]
                if (isKnownThinkingLevel(pick)) resolved = pick
            } else {
                resolved = normalizeThinkingInput(raw)
            }
            if (!resolved) {
                return {
                    text: zh
                        ? `未识别的思考强度「${raw}」，请发 \`/thinking\` 查看可用档位。`
                        : `Unknown thinking level "${raw}". Send \`/thinking\` to list available levels.`,
                }
            }
            if (
                resolved !== '__default__' &&
                snap.supportedThinkingLevels.length > 0 &&
                !snap.supportedThinkingLevels.includes(resolved)
            ) {
                return {
                    text: zh
                        ? `当前模型不支持思考强度「${formatThinkingLabel(resolved, true)}」，支持：${snap.supportedThinkingLevels.map((l) => `\`${l}\``).join(' / ')}。`
                        : `Thinking level "${resolved}" is not supported by the active model. Supported: ${snap.supportedThinkingLevels.map((l) => `\`${l}\``).join(' / ')}.`,
                }
            }
            const nextVal = resolved === '__default__' ? '' : resolved
            const res = await switchThinkingForScope(
                a,
                j.scope,
                access,
                nextVal,
            )
            const label =
                resolved === '__default__'
                    ? zh
                        ? '跟随默认'
                        : 'Follow default'
                    : formatThinkingLabel(resolved, zh)
            const suffix = res.appliedInPlace
                ? zh
                    ? '（当前会话已同步切换）'
                    : ' (active session updated)'
                : res.busy
                  ? zh
                      ? '（当前会话运行中，已保存并将对新会话生效）'
                      : ' (session busy; saved for new chats)'
                  : zh
                    ? '（对新会话生效）'
                    : ' (applies to new chats)'
            return {
                text: zh
                    ? `💡 已将思考强度设为 **${label}**${suffix}。`
                    : `💡 Thinking level set to **${label}**${suffix}.`,
            }
        }
        case 'scopes': {
            if (j.bot || j.sender !== a.owner) {
                return {
                    text: zh
                        ? '⚠️ 仅机器人绑定者本人可发起飞书权限补全，请联系绑定者操作。'
                        : '⚠️ Only the linked bot owner can authorize additional Feishu scopes.',
                }
            }
            const anchor = j.thread ? j.scope.split(':')[2] || j.id : j.id
            const { url, consoleUrl } = await startScopeUpgradeFlow(
                a,
                async () => {
                    if (typeof api.reply === 'function') {
                        await api.reply(
                            anchor,
                            zh
                                ? '✅ 飞书机器人权限已补全生效。'
                                : '✅ Feishu bot permissions updated.',
                            j.thread,
                            'scopes-done-' + Date.now().toString(36),
                        )
                    }
                },
            )
            return {
                text: zh
                    ? `🔧 **一键补全飞书机器人权限**\n1. 在飞书中点击打开确认页并授权：\n${url}\n2. 若企业需手动审核，也可在飞书开放平台开启权限并发布版本：\n${consoleUrl}`
                    : `🔧 **Add Feishu Bot Scopes**\n1. Open the confirmation link in Feishu to authorize:\n${url}\n2. Or manage scopes manually in Feishu Open Platform:\n${consoleUrl}`,
            }
        }
    }
}

const recentCardEvents = new Map<string, number>()

function parseActionValue(raw: unknown): Record<string, any> {
    if (!raw) return {}
    if (typeof raw === 'string') {
        try {
            const parsed = JSON.parse(raw)
            return parsed && typeof parsed === 'object' ? parsed : {}
        } catch {
            return {}
        }
    }
    return typeof raw === 'object' ? (raw as Record<string, any>) : {}
}

export function isCardCallbackEvent(
    headersType: string,
    payloadObj: any,
): boolean {
    if (headersType === 'card') return true
    return payloadObj?.header?.event_type === 'card.action.trigger'
}

export async function handleCardAction(
    a: Account,
    payloadObj: any,
    api: ReturnType<typeof provider>,
): Promise<{ openMessageId: string; response: CardCallbackResponse } | null> {
    const appId = payloadObj?.header?.app_id || payloadObj?.app_id || ''
    if (appId && appId !== a.app) return null

    const eventId = payloadObj?.header?.event_id || payloadObj?.uuid || ''
    if (eventId) {
        const now = Date.now()
        for (const [id, ts] of recentCardEvents) {
            if (now - ts > 60_000) recentCardEvents.delete(id)
        }
        if (recentCardEvents.has(eventId)) {
            return { openMessageId: '', response: {} }
        }
        recentCardEvents.set(eventId, now)
    }

    const ev = payloadObj?.event ?? payloadObj
    const operator = ev?.operator?.open_id || payloadObj?.open_id || ''
    const openMessageId =
        ev?.context?.open_message_id || payloadObj?.open_message_id || ''
    const openChatId =
        ev?.context?.open_chat_id || payloadObj?.open_chat_id || ''
    const action = ev?.action || payloadObj?.action || {}
    const val = parseActionValue(action?.value)
    const option = typeof action?.option === 'string' ? action.option : ''

    if (!openId.test(operator)) return null

    const localeGetter = getRuntime().config.getLocale
    let locale = ''
    try {
        if (typeof localeGetter === 'function') {
            locale = String((await localeGetter()) || '')
        }
    } catch {
        locale = ''
    }
    const zh = locale.toLowerCase().startsWith('zh')
    const stored = openMessageId
        ? await findStoredControlCard(a, openMessageId)
        : null

    const scope: string =
        stored?.scope || (typeof val.scope === 'string' ? val.scope : '')
    const chat: string =
        stored?.chat ||
        (typeof val.chat === 'string' && chatId.test(val.chat)
            ? val.chat
            : chatId.test(openChatId)
              ? openChatId
              : '')
    if (!scope || !chat) return null
    if (openChatId && chatId.test(openChatId) && openChatId !== chat) {
        return null
    }

    const group =
        stored?.group ??
        (typeof val.group === 'boolean' ? val.group : !scope.startsWith('dm:'))
    const thread =
        stored?.thread ??
        (typeof val.thread === 'boolean'
            ? val.thread
            : scope.startsWith('topic:'))
    const cardAccess: WhitelistAccess =
        (stored?.access || val.access) === 'read' ? 'read' : 'build'

    const policy = await load(key(a, 'policy'), emptyPolicy)
    if (!allowed(a, policy, { group, chat, bot: false, sender: operator })) {
        return {
            openMessageId,
            response: {
                toast: {
                    type: 'warning',
                    content: zh
                        ? '暂无操作权限，请联系绑定者授权'
                        : 'Permission denied',
                },
            },
        }
    }

    const opAccess = senderAccess(a, policy, operator, false)
    let act: string = typeof val.act === 'string' ? val.act : ''
    if (!act && option) {
        if (option.startsWith('sess:')) act = 'select_session'
        else if (option.startsWith('dir:')) act = 'select_folder'
        else if (option.startsWith('mdl:')) act = 'select_model'
        else if (option.startsWith('thk:')) act = 'select_thinking'
    }
    if (!act) return null

    if (
        cardAccess === 'build' &&
        opAccess === 'read' &&
        act !== 'status' &&
        act !== 'help'
    ) {
        return {
            openMessageId,
            response: {
                toast: {
                    type: 'warning',
                    content: zh
                        ? '当前为只读权限，无法修改完整权限会话配置'
                        : 'Read-only members cannot modify Build session settings',
                },
            },
        }
    }

    const ctx: ControlScopeContext = {
        scope,
        chat,
        group,
        thread,
        access: cardAccess,
        rootTitle: stored?.rootTitle,
    }

    const resolveTitle = async () => {
        if (!thread) return ''
        const anchor = scope.split(':')[2] || ''
        if (anchor && typeof api.rootTitle === 'function') {
            return (
                (await api.rootTitle(chat, anchor).catch(() => '')) ||
                stored?.rootTitle ||
                ''
            )
        }
        return stored?.rootTitle || ''
    }

    let toast: CardCallbackToast = {
        type: 'success',
        content: zh ? '已更新' : 'Updated',
    }
    let callout: CardCallout | undefined

    switch (act) {
        case 'new': {
            const newId = await createFreshSession(a, scope, {
                title: resolveTitle,
                access: cardAccess,
            })
            toast = {
                type: 'success',
                content: zh
                    ? `已开启新会话 (${shortId(newId)})`
                    : `New session (${shortId(newId)})`,
            }
            break
        }
        case 'clear': {
            await stopScopeSession(a, scope, cardAccess)
            const newId = await createFreshSession(a, scope, {
                title: resolveTitle,
                access: cardAccess,
                archiveCurrent: true,
            })
            toast = {
                type: 'success',
                content: zh
                    ? `已清空上下文 (${shortId(newId)})`
                    : `Context cleared (${shortId(newId)})`,
            }
            break
        }
        case 'compact': {
            const res = await compactScopeSession(a, scope, cardAccess)
            if (!res.ok) {
                toast = {
                    type: res.reason === 'busy' ? 'warning' : 'info',
                    content:
                        res.reason === 'no_session'
                            ? zh
                                ? '当前暂无可压缩的会话'
                                : 'No session to compact'
                            : res.reason === 'unsupported'
                              ? zh
                                  ? `当前 ${(hasRuntime() ? getRuntime().config.hostName : '') || 'Feishu Agent Bridge'} 版本暂不支持压缩`
                                  : 'Host does not support compact yet'
                              : res.reason === 'busy'
                                ? zh
                                    ? '会话正在运行或压缩中，请稍后再试'
                                    : 'Session is busy or compacting'
                                : res.reason === 'limit'
                                  ? zh
                                      ? '并发会话已达上限，请稍后再试'
                                      : 'Concurrency limit reached'
                                  : zh
                                    ? '压缩上下文失败'
                                    : 'Failed to compact',
                }
            } else {
                toast = {
                    type: res.status === 'compacting' ? 'success' : 'info',
                    content:
                        res.status === 'compacting'
                            ? zh
                                ? '📐 已开始压缩上下文'
                                : '📐 Context compaction started'
                            : zh
                              ? '当前会话暂无可压缩内容'
                              : 'Nothing to compact',
                }
            }
            break
        }
        case 'stop': {
            const res = await stopScopeSession(a, scope, cardAccess)
            toast = res.stopped
                ? {
                      type: 'info',
                      content: zh ? '已发送停止指令' : 'Stop requested',
                  }
                : {
                      type: 'info',
                      content: zh
                          ? '当前会话未在运行中'
                          : 'No running task to stop',
                  }
            break
        }
        case 'toggle_archive': {
            const cur = await load<boolean>(
                scopeShowArchivedKey(a, scope, cardAccess),
                false,
            )
            const next = !cur
            await save(scopeShowArchivedKey(a, scope, cardAccess), next)
            toast = {
                type: 'info',
                content: zh
                    ? next
                        ? '已显示归档会话'
                        : '已隐藏归档会话'
                    : next
                      ? 'Archived sessions shown'
                      : 'Archived sessions hidden',
            }
            break
        }
        case 'select_session': {
            const targetId = option.startsWith('sess:')
                ? option.slice(5)
                : option
            if (!targetId || targetId === '__none__') {
                const newId = await createFreshSession(a, scope, {
                    title: resolveTitle,
                    access: cardAccess,
                })
                toast = {
                    type: 'success',
                    content: zh
                        ? `已创建会话 (${shortId(newId)})`
                        : `Created session (${shortId(newId)})`,
                }
                break
            }
            const preSnap = await loadControlSnapshot(a, scope, cardAccess, zh)
            const target = preSnap.sessions.find((s) => s.id === targetId)
            if (!target) {
                return {
                    openMessageId,
                    response: {
                        toast: {
                            type: 'warning',
                            content: zh
                                ? '该会话不存在或无权访问'
                                : 'Session unavailable',
                        },
                    },
                }
            }
            await save(sessionKey(a, scope, cardAccess), target.id)
            if (target.workspaceId) {
                await save(folderKey(a, scope, cardAccess), target.workspaceId)
            }
            await rememberScopeSession(a, scope, cardAccess, target.id)
            toast = {
                type: 'success',
                content: zh
                    ? `已切换会话 (${shortId(target.id)})`
                    : `Switched to ${shortId(target.id)}`,
            }
            break
        }
        case 'select_folder': {
            if (operator !== a.owner) {
                return {
                    openMessageId,
                    response: {
                        toast: {
                            type: 'warning',
                            content: zh
                                ? '仅机器人绑定者本人可切换工作目录'
                                : 'Only the linked bot owner can switch workspaces',
                        },
                    },
                }
            }
            const folderVal = option.startsWith('dir:')
                ? option.slice(4)
                : option
            const preSnap = await loadControlSnapshot(a, scope, cardAccess, zh)
            const target = preSnap.folders.find((f) => f.id === folderVal)
            if (!target) {
                return {
                    openMessageId,
                    response: {
                        toast: {
                            type: 'warning',
                            content: zh
                                ? '所选工作目录不可用'
                                : 'Workspace unavailable',
                        },
                    },
                }
            }
            const resolvedFolderId =
                target.id === '__default__'
                    ? await ensureScopeFolder(a, scope, cardAccess)
                    : target.id
            await save(folderKey(a, scope, cardAccess), resolvedFolderId)
            toast = {
                type: 'success',
                content: zh
                    ? `已选目录 ${target.label}（新会话生效）`
                    : `Selected ${target.label} (for new chats)`,
            }
            break
        }
        case 'select_model': {
            const modelVal = option.startsWith('mdl:')
                ? option.slice(4)
                : option
            const nextRef = modelVal === '__default__' ? '' : modelVal
            const { appliedInPlace } = await switchModelForScope(
                a,
                scope,
                cardAccess,
                nextRef,
            )
            toast = {
                type: 'success',
                content: zh
                    ? appliedInPlace
                        ? '已同步切换当前会话模型'
                        : '模型已更新（对新会话生效）'
                    : appliedInPlace
                      ? 'Model updated for active session'
                      : 'Model updated (for new chats)',
            }
            break
        }
        case 'select_thinking': {
            const rawVal = option.startsWith('thk:') ? option.slice(4) : option
            if (!rawVal || rawVal === '__unsupported__') {
                toast = {
                    type: 'info',
                    content: zh
                        ? '当前模型不支持调节思考强度'
                        : 'Thinking level not adjustable for this model',
                }
                break
            }
            const nextVal = rawVal === '__default__' ? '' : rawVal
            if (nextVal && !isKnownThinkingLevel(nextVal)) {
                toast = {
                    type: 'warning',
                    content: zh ? '不支持的思考强度' : 'Invalid thinking level',
                }
                break
            }
            const res = await switchThinkingForScope(
                a,
                scope,
                cardAccess,
                nextVal,
            )
            const label = nextVal
                ? formatThinkingLabel(nextVal, zh)
                : zh
                  ? '跟随默认'
                  : 'Default'
            toast = {
                type: 'success',
                content: zh
                    ? res.appliedInPlace
                        ? `思考强度已切换为 ${label}`
                        : res.busy
                          ? `会话运行中，思考强度已设为 ${label}（新会话生效）`
                          : `思考强度已设为 ${label}（新会话生效）`
                    : res.appliedInPlace
                      ? `Thinking set to ${label}`
                      : `Thinking set to ${label} (for new chats)`,
            }
            break
        }
        case 'status': {
            const snap = await loadControlSnapshot(a, scope, cardAccess, zh, {
                includeUsage: true,
            })
            callout = {
                tone: 'grey',
                markdown: formatStatusMarkdown(a, ctx, snap, zh),
            }
            toast = {
                type: 'info',
                content: zh ? '已刷新当前会话状态' : 'Status refreshed',
            }
            return {
                openMessageId,
                response: {
                    toast,
                    card: {
                        type: 'raw',
                        data: buildAssistantCenterCard(
                            a,
                            ctx,
                            snap,
                            zh,
                            callout,
                        ),
                    },
                },
            }
        }
        case 'help': {
            const snap = await loadControlSnapshot(a, scope, cardAccess, zh)
            callout = {
                tone: 'grey',
                markdown: formatHelpMarkdown(zh),
            }
            toast = {
                type: 'info',
                content: zh ? '已展开指令说明' : 'Showing help guide',
            }
            return {
                openMessageId,
                response: {
                    toast,
                    card: {
                        type: 'raw',
                        data: buildAssistantCenterCard(
                            a,
                            ctx,
                            snap,
                            zh,
                            callout,
                        ),
                    },
                },
            }
        }
        case 'scopes': {
            if (operator !== a.owner) {
                return {
                    openMessageId,
                    response: {
                        toast: {
                            type: 'warning',
                            content: zh
                                ? '仅机器人绑定者本人可发起补全权限'
                                : 'Only the bot owner can authorize scopes',
                        },
                    },
                }
            }
            const { url, consoleUrl } = await startScopeUpgradeFlow(
                a,
                async () => {
                    if (openMessageId && typeof api.patchCard === 'function') {
                        const refreshed = await loadControlSnapshot(
                            a,
                            scope,
                            cardAccess,
                            zh,
                        )
                        await api.patchCard(
                            openMessageId,
                            buildAssistantCenterCard(a, ctx, refreshed, zh, {
                                tone: 'green',
                                markdown: zh
                                    ? '✅ **飞书机器人权限已补全生效**'
                                    : '✅ **Feishu bot scopes updated**',
                            }),
                        )
                    }
                },
            )
            const snap = await loadControlSnapshot(a, scope, cardAccess, zh)
            callout = {
                tone: 'blue',
                markdown: zh
                    ? `**🔧 补充飞书权限**\n点击下方按钮直接授权最新权限（表情回执、卡片交互、群成员与历史消息），或访问 [飞书开放平台](${consoleUrl})。`
                    : `**🔧 Add Feishu Scopes**\nTap below to authorize the latest scopes (reactions, card callbacks, group directory & history), or open [Feishu Console](${consoleUrl}).`,
                openUrl: {
                    label: zh
                        ? '🔗 打开飞书授权确认页'
                        : '🔗 Authorize in Feishu',
                    url,
                },
            }
            toast = {
                type: 'info',
                content: zh
                    ? '请点击卡片下方授权按钮确认'
                    : 'Tap the authorize button on card',
            }
            return {
                openMessageId,
                response: {
                    toast,
                    card: {
                        type: 'raw',
                        data: buildAssistantCenterCard(
                            a,
                            ctx,
                            snap,
                            zh,
                            callout,
                        ),
                    },
                },
            }
        }
        default:
            return null
    }

    const nextSnap = await loadControlSnapshot(a, scope, cardAccess, zh)
    return {
        openMessageId,
        response: {
            toast,
            card: {
                type: 'raw',
                data: buildAssistantCenterCard(a, ctx, nextSnap, zh, callout),
            },
        },
    }
}
