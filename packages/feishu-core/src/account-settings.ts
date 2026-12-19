import { getRuntime } from './ports'
import { type Account, accountKey, getAccount, load, openId, save } from './api'
import {
    key,
    emptyPolicy,
    type WhitelistAccess,
    type WhitelistEntry,
} from './routing'

export type { WhitelistAccess, WhitelistEntry }
export type AccessPolicy = typeof emptyPolicy & {
    groupWide?: string[]
    allowBotMentions?: boolean
    whitelistEnabled?: boolean
    whitelist?: string[]
    whitelistEntries?: WhitelistEntry[]
}
export function setWhitelistEntries(
    p: AccessPolicy,
    entries: WhitelistEntry[],
): AccessPolicy {
    const seen = new Set<string>()
    const normalized: WhitelistEntry[] = []
    for (const item of entries) {
        if (!item || !openId.test(item.id || '') || seen.has(item.id)) continue
        seen.add(item.id)
        const name =
            typeof item.name === 'string' ? item.name.trim().slice(0, 80) : ''
        normalized.push({
            id: item.id,
            ...(name ? { name } : {}),
            access: item.access === 'build' ? 'build' : 'read',
        })
    }
    return {
        ...p,
        whitelistEntries: normalized,
        whitelist: normalized.map((item) => item.id),
    }
}
export type Group = { id: string; name: string }
export async function current(a: Account) {
    const active = await getAccount()
    if (
        !active ||
        accountKey(a) !== accountKey(active) ||
        a.secret !== active.secret ||
        a.binding !== active.binding
    )
        throw Error('account changed')
}
export const profile = (a: Account) =>
    load(key(a, 'profile'), { name: '', receipt: '' })
export async function saveProfile(a: Account, name: string, receipt: string) {
    await current(a)
    await save(key(a, 'profile'), {
        name: name.trim(),
        receipt: receipt.trim(),
    })
}
export async function access(a: Account): Promise<AccessPolicy> {
    return load(key(a, 'policy'), emptyPolicy)
}
export async function changeAccess(
    a: Account,
    update: (p: AccessPolicy) => AccessPolicy,
) {
    await current(a)
    await save(key(a, 'policy'), update(await access(a)))
}
export function groupAccess(
    p: AccessPolicy,
    id: string,
    enabled: boolean,
): AccessPolicy {
    const groups = p.groups.filter((g) => g !== id)
    const groupWide = (p.groupWide || []).filter((g) => g !== id)
    if (enabled) {
        groups.push(id)
        groupWide.push(id)
    }
    return {
        ...p,
        groups,
        groupWide,
        grants: enabled
            ? p.grants
            : p.grants.filter((g) => !g.startsWith(id + '/')),
    }
}
export async function receive(a: Account, enabled: boolean) {
    await current(a)
    await save(key(a, 'receiveEnabled'), enabled)
}
export async function reconnect(a: Account) {
    await current(a)
    await save(key(a, 'reconnect'), (await load(key(a, 'reconnect'), 0)) + 1)
}
export async function unbind(a: Account) {
    await current(a)
    await getRuntime().store.secrets.delete('account')
}
export async function selectModel(a: Account, ref: string) {
    await current(a)
    await save(key(a, 'model'), ref)
}
