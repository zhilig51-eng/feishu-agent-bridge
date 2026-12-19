import { type Account, chatId, load, openId, provider } from './api'
import { type Mention } from './mentions'
import { type DiscoveredGroup, inbox, key } from './routing'

export type DirectoryMember = {
    id: string
    name: string
    bot: boolean
    groupIds: string[]
    groupNames: string[]
}

type DirectoryApi = Pick<
    ReturnType<typeof provider>,
    'listGroups' | 'groupMembers'
> &
    Partial<Pick<ReturnType<typeof provider>, 'listMessages' | 'self'>>

function isPermissionError(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err || '')
    return /99991672|99991668|99991663|scope|permission|authority|forbidden|http 403/i.test(
        msg,
    )
}

export function shortOpenId(id: string): string {
    if (id.length <= 16) return id
    return `${id.slice(0, 8)}…${id.slice(-4)}`
}

export async function loadDirectoryGroups(
    discovered: DiscoveredGroup[],
    policyGroups: string[],
    api: DirectoryApi,
): Promise<{
    groups: DiscoveredGroup[]
    partialError: boolean
    permissionError: boolean
}> {
    let partialError = false
    let permissionError = false
    const byId = new Map<string, string>()
    for (const g of discovered) {
        if (chatId.test(g.id)) byId.set(g.id, g.name || '')
    }
    for (const id of policyGroups) {
        if (chatId.test(id) && !byId.has(id)) byId.set(id, '')
    }
    try {
        const fetched = await api.listGroups()
        for (const g of fetched) {
            if (!chatId.test(g.id)) continue
            byId.set(g.id, g.name || byId.get(g.id) || '')
        }
    } catch (err) {
        partialError = true
        if (isPermissionError(err)) permissionError = true
    }
    const groups = [...byId.entries()]
        .map(([id, name]) => ({ id, name: name || id }))
        .sort((a, b) => a.name.localeCompare(b.name))
    return { groups, partialError, permissionError }
}

export async function loadDirectoryMembers(
    a: Account,
    groups: DiscoveredGroup[],
    selectedGroupId: string,
    api: DirectoryApi,
): Promise<{
    members: DirectoryMember[]
    partialError: boolean
    permissionError: boolean
}> {
    let partialError = false
    let permissionError = false
    const groupNameById = new Map<string, string>()
    for (const g of groups) groupNameById.set(g.id, g.name || g.id)

    let selfId = ''
    if (typeof api.self === 'function') {
        selfId = await api.self().catch(() => '')
    }

    const map = new Map<string, DirectoryMember>()
    const upsert = (
        id: string,
        name: string,
        bot: boolean,
        groupId?: string,
    ) => {
        if (!openId.test(id) || id === a.owner || (selfId && id === selfId))
            return
        const cleanName = name
            .replace(/[<>&\r\n]/g, '')
            .trim()
            .slice(0, 80)
        const existing = map.get(id)
        if (!existing) {
            const gIds = groupId && chatId.test(groupId) ? [groupId] : []
            const gNames = gIds.map((gid) => groupNameById.get(gid) || gid)
            map.set(id, {
                id,
                name: cleanName && cleanName !== id ? cleanName : '',
                bot,
                groupIds: gIds,
                groupNames: gNames,
            })
            return
        }
        if (!existing.name && cleanName && cleanName !== id)
            existing.name = cleanName
        if (bot) existing.bot = true
        if (
            groupId &&
            chatId.test(groupId) &&
            !existing.groupIds.includes(groupId)
        ) {
            existing.groupIds.push(groupId)
            existing.groupNames.push(groupNameById.get(groupId) || groupId)
        }
    }

    const targets =
        selectedGroupId && selectedGroupId !== 'all'
            ? groups.filter((g) => g.id === selectedGroupId)
            : groups.slice(0, 12)

    await Promise.all(
        targets.map(async (g) => {
            const humanIds = new Set<string>()
            let humansLoaded = false
            try {
                const members = await api.groupMembers(g.id)
                humansLoaded = true
                for (const m of members) {
                    humanIds.add(m.id)
                    upsert(m.id, m.name, false, g.id)
                }
            } catch (err) {
                partialError = true
                if (isPermissionError(err)) permissionError = true
            }
            if (typeof api.listMessages === 'function') {
                const hist = await api
                    .listMessages({
                        containerIdType: 'chat',
                        containerId: g.id,
                        pageSize: 50,
                        sortType: 'ByCreateTimeDesc',
                    })
                    .catch(() => null)
                for (const raw of hist?.items || []) {
                    if (!raw || raw.deleted || !Array.isArray(raw.mentions))
                        continue
                    for (const m of raw.mentions) {
                        if (!m || typeof m !== 'object') continue
                        const id =
                            typeof m.id === 'string'
                                ? m.id
                                : typeof m.id?.open_id === 'string'
                                  ? m.id.open_id
                                  : ''
                        if (!openId.test(id)) continue
                        const name = typeof m.name === 'string' ? m.name : ''
                        const isBot =
                            m.mentioned_type === 'bot' ||
                            (humansLoaded && !humanIds.has(id))
                        upsert(id, name, isBot, g.id)
                    }
                }
            }
            const knownBots = await load<Mention[]>(
                key(a, 'knownBots', g.id),
                [],
            )
            for (const b of knownBots) {
                upsert(b.id, b.name, true, g.id)
            }
        }),
    )

    const q = await inbox(a)
    for (const s of q.scopes) {
        const parts = s.split(':')
        const scopeChat = parts[1] && chatId.test(parts[1]) ? parts[1] : ''
        if (
            selectedGroupId &&
            selectedGroupId !== 'all' &&
            scopeChat !== selectedGroupId
        )
            continue
        const mentions = await load<Mention[]>(key(a, 'mentions', s), [])
        for (const m of mentions) {
            upsert(m.id, m.name, !!m.bot, scopeChat || undefined)
        }
    }

    const members = [...map.values()].sort((x, y) => {
        if (x.bot !== y.bot) return x.bot ? 1 : -1
        const xn = (x.name || x.id).toLowerCase()
        const yn = (y.name || y.id).toLowerCase()
        return xn.localeCompare(yn) || x.id.localeCompare(y.id)
    })
    return { members, partialError, permissionError }
}

export function filterDirectoryMembers(
    members: DirectoryMember[],
    query: string,
    selectedGroupId: string,
): DirectoryMember[] {
    const q = query.trim().toLowerCase()
    return members.filter((m) => {
        if (
            selectedGroupId &&
            selectedGroupId !== 'all' &&
            !m.groupIds.includes(selectedGroupId)
        )
            return false
        if (!q) return true
        return (
            m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q)
        )
    })
}
