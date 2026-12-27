import { invoke } from '@tauri-apps/api/core'
import {
    disable as disableAutostart,
    enable as enableAutostart,
    isEnabled as isAutostartEnabled,
} from '@tauri-apps/plugin-autostart'
import { open as openDialog } from '@tauri-apps/plugin-dialog'
import { openUrl } from '@tauri-apps/plugin-opener'

interface BridgeConnection {
    port: number
    token: string
    baseUrl: string
}

interface DetectedAgent {
    id: string
    name: string
    command: string
    installed: boolean
    binaryPath?: string
    hint: string
    custom?: boolean
}

interface CustomAgentPreset {
    id: string
    name: string
    command: string
    hint?: string
}

interface DesktopConfig {
    acpCommand: string
    workspaces: string[]
    customAgents?: CustomAgentPreset[]
    brandName: string
    locale: 'zh-Hans' | 'en'
    permissionPolicy: 'by-access' | 'auto-allow' | 'deny-all'
    allowAll: boolean
    isolatedWorkspaces: boolean
    autoStartDaemon: boolean
}

interface LogEntry {
    id: number
    ts: number
    level: 'info' | 'warn' | 'error'
    message: string
}

interface DirectoryGroup {
    id: string
    name: string
}

interface DirectoryMember {
    id: string
    name: string
    groups: string[]
    bot?: boolean
}

interface WhitelistEntry {
    id: string
    name?: string
    access: 'read' | 'build'
}

interface DshDesktopPluginStatus {
    installed: boolean
    installedVersion?: string
    latestVersion: string
    needsUpdate: boolean
    desktopProfileExists: boolean
    desktopBridgeReady: boolean
    bridgePort?: number
}

interface PaseoDaemonStatus {
    installed: boolean
    binaryPath?: string
    daemonRunning: boolean
    daemonVersion?: string
    serverId?: string
    listen?: string
    hostname?: string
    availableProviders: string[]
    error?: string
}

interface BridgeSnapshot {
    account: {
        app: string
        owner: string
        region: 'feishu' | 'lark'
        authMode: string
    } | null
    daemon: {
        status: 'stopped' | 'starting' | 'running' | 'error'
        connection: string
        startedAt: number | null
        error: string | null
    }
    config: DesktopConfig
    detectedAgents: DetectedAgent[]
    dshDesktopPlugin?: DshDesktopPluginStatus
    paseoStatus?: PaseoDaemonStatus
    policy: {
        groups: string[]
        groupWide: string[]
        whitelistEnabled: boolean
        whitelistEntries: WhitelistEntry[]
        bots: boolean
        allowBotMentions: boolean
        discoveredGroups: { id: string; name: string }[]
    }
    dataDir: string
    logs: LogEntry[]
}

type TabId = 'overview' | 'account' | 'agent' | 'logs'

let conn: BridgeConnection | null = null
let state: BridgeSnapshot | null = null
let activeTab: TabId = 'overview'
let loginMode: 'qr' | 'manual' = 'qr'
let qrSession: { url: string; qrDataUrl: string; expires: number } | null = null
let qrPollTimer: ReturnType<typeof setTimeout> | null = null
let autostartOn = false
let mcpSnippetText = ''
let busyAction = false
let pickerOpen = false
let pickerLoading = false
let pickerGroups: DirectoryGroup[] = []
let pickerMembers: DirectoryMember[] = []
let pickerGroupFilter = 'all'
let pickerQuery = ''
let pickerDefaultAccess: 'read' | 'build' = 'read'
let pickerPermissionError = false
let pickerPartialError = false
let addAgentModalOpen = false
let addAgentDraft: {
    id?: string
    name: string
    command: string
    hint: string
} = { name: '', command: '', hint: '' }

const viewRoot = document.getElementById('view-root')!
const sidebarStatus = document.getElementById('sidebar-status')!
const toastEl = document.getElementById('toast')!
let toastTimer: ReturnType<typeof setTimeout> | null = null

function esc(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
}

function showToast(message: string): void {
    toastEl.textContent = message
    toastEl.classList.remove('hidden')
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => {
        toastEl.classList.add('hidden')
    }, 2400)
}

async function api<T = any>(
    path: string,
    init: { method?: string; body?: unknown } = {},
): Promise<T> {
    if (!conn) throw Error('桥接服务尚未就绪')
    const res = await fetch(`${conn.baseUrl}${path}`, {
        method: init.method || 'GET',
        headers: {
            Authorization: `Bearer ${conn.token}`,
            ...(init.body !== undefined
                ? { 'Content-Type': 'application/json' }
                : {}),
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
        throw Error(data?.error || `HTTP ${res.status}`)
    }
    return data as T
}

function formatTime(ts: number): string {
    const d = new Date(ts)
    return [d.getHours(), d.getMinutes(), d.getSeconds()]
        .map((n) => String(n).padStart(2, '0'))
        .join(':')
}

function basename(path: string): string {
    const trimmed = path.replace(/[\\/]+$/, '')
    const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
    return idx >= 0 ? trimmed.slice(idx + 1) : trimmed
}

function updateSidebarStatus(): void {
    if (!state) return
    const { status, connection } = state.daemon
    let dotClass = 'dot-muted'
    let label = '未启动'
    if (status === 'running') {
        if (connection === 'connected') {
            dotClass = 'dot-success'
            label = '运行中 · 已连接'
        } else {
            dotClass = 'dot-warning'
            label = '运行中 · 连接中'
        }
    } else if (status === 'starting') {
        dotClass = 'dot-warning'
        label = '正在启动…'
    } else if (status === 'error') {
        dotClass = 'dot-danger'
        label = '启动失败'
    }
    sidebarStatus.innerHTML = `<span class="dot ${dotClass}"></span><span>${esc(label)}</span>`
}

function stopQrPolling(): void {
    if (qrPollTimer) {
        clearTimeout(qrPollTimer)
        qrPollTimer = null
    }
}

async function pollQrLoop(): Promise<void> {
    if (!qrSession) return
    try {
        const res = await api<{
            status: string
            interval?: number
            error?: string
            state?: BridgeSnapshot
        }>('/api/login/qr/status')
        if (res.status === 'done') {
            qrSession = null
            stopQrPolling()
            if (res.state) state = res.state
            showToast('飞书机器人绑定成功')
            render()
            return
        }
        if (res.status === 'expired' || res.status === 'error') {
            qrSession = null
            stopQrPolling()
            showToast(res.error || '二维码已过期，请重新生成')
            render()
            return
        }
        if (res.status === 'pending') {
            qrPollTimer = setTimeout(
                () => void pollQrLoop(),
                Math.max(1500, res.interval || 3000),
            )
        }
    } catch {
        qrPollTimer = setTimeout(() => void pollQrLoop(), 3000)
    }
}

async function pickWorkspaceFolder(): Promise<void> {
    if (!state) return
    try {
        const picked = await openDialog({
            directory: true,
            multiple: false,
            title: '选择项目工作区目录',
        })
        if (!picked || Array.isArray(picked)) return
        const next = [...state.config.workspaces]
        if (!next.includes(picked)) next.push(picked)
        await api('/api/config', {
            method: 'POST',
            body: { workspaces: next },
        })
        await refreshState()
        showToast('已添加工作区目录')
    } catch (err) {
        showToast(err instanceof Error ? err.message : String(err))
    }
}

async function refreshState(): Promise<void> {
    state = await api<BridgeSnapshot>('/api/state')
    updateSidebarStatus()
    render()
}

async function ensureMcpSnippet(): Promise<void> {
    try {
        const res = await api<{ text: string }>('/api/mcp-config')
        mcpSnippetText = res.text
    } catch {}
}

async function loadDirectory(): Promise<void> {
    pickerLoading = true
    render()
    try {
        const res = await api<{
            groups: DirectoryGroup[]
            members: DirectoryMember[]
            partialError: boolean
            permissionError: boolean
        }>('/api/directory')
        pickerGroups = res.groups || []
        pickerMembers = res.members || []
        pickerPartialError = Boolean(res.partialError)
        pickerPermissionError = Boolean(res.permissionError)
    } catch (err) {
        showToast(err instanceof Error ? err.message : String(err))
    } finally {
        pickerLoading = false
        render()
    }
}

async function saveWhitelist(entries: WhitelistEntry[]): Promise<void> {
    const res = await api<{ ok: boolean; state?: BridgeSnapshot }>(
        '/api/policy',
        {
            method: 'POST',
            body: { whitelistEntries: entries },
        },
    )
    if (res.state) {
        state = res.state
        render()
    } else {
        await refreshState()
    }
}

const trashIconSvg = `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.2h11M6 4.2V2.8a.8.8 0 0 1 .8-.8h2.4a.8.8 0 0 1 .8.8v1.4M4.2 4.2l.6 8.8a1 1 0 0 0 1 .9h4.4a1 1 0 0 0 1-.9l.6-8.8"/><path d="M6.7 7v4.2M9.3 7v4.2"/></svg>`
const editIconSvg = `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.3 2.5a1.5 1.5 0 0 1 2.1 2.1L6.2 11.8l-3 .9.9-3 7.2-7.2Z"/><path d="M9.8 4l2.2 2.2"/></svg>`

function renderWhitelistPickerModal(s: BridgeSnapshot): string {
    if (!pickerOpen) return ''
    const existingIds = new Set(s.policy.whitelistEntries.map((e) => e.id))
    const q = pickerQuery.trim().toLowerCase()
    const filtered = pickerMembers.filter((m) => {
        if (
            pickerGroupFilter !== 'all' &&
            !m.groups.includes(pickerGroupFilter)
        ) {
            return false
        }
        if (!q) return true
        return (
            m.id.toLowerCase().includes(q) ||
            (m.name || '').toLowerCase().includes(q)
        )
    })

    const groupOpts = [
        `<option value="all" ${pickerGroupFilter === 'all' ? 'selected' : ''}>全部群聊</option>`,
        ...pickerGroups.map(
            (g) =>
                `<option value="${esc(g.id)}" ${pickerGroupFilter === g.id ? 'selected' : ''}>${esc(g.name || g.id)}</option>`,
        ),
    ].join('')

    let bodyList = ''
    if (pickerLoading) {
        bodyList = `<div class="empty-hint">正在从飞书拉取群成员列表…</div>`
    } else if (filtered.length) {
        bodyList = filtered
            .map((m) => {
                const added = existingIds.has(m.id)
                return `
                    <div class="list-row">
                        <div class="row-main">
                            <div class="row-title">
                                <span>${esc(m.name || m.id)}</span>
                                ${m.bot ? '<span class="tag tag-muted">机器人</span>' : ''}
                            </div>
                            <div class="row-sub mono">${esc(m.id)}</div>
                        </div>
                        <div class="row-actions">
                            ${
                                added
                                    ? `<button class="btn btn-sm" data-action="picker-remove-member" data-member-id="${esc(m.id)}">已添加 · 移除</button>`
                                    : `<button class="btn btn-primary btn-sm" data-action="picker-add-member" data-member-id="${esc(m.id)}" data-member-name="${esc(m.name || '')}">+ 添加</button>`
                            }
                        </div>
                    </div>
                `
            })
            .join('')
    } else {
        bodyList = `<div class="empty-hint">${
            pickerPermissionError
                ? '当前应用缺少读取群成员权限，可直接在下方手动输入成员 open_id 添加。'
                : '未找到匹配的群成员，可在下方手动输入成员 open_id 添加。'
        }</div>`
    }

    return `
        <div class="modal-backdrop" data-action="close-picker-backdrop">
            <div class="modal" role="dialog" aria-label="添加与管理白名单成员">
                <div class="modal-header">
                    <h3 class="modal-title">添加 / 管理白名单成员</h3>
                    <div class="row-actions">
                        <button class="btn btn-sm" data-action="reload-directory" ${pickerLoading ? 'disabled' : ''}>刷新列表</button>
                        <button class="btn btn-sm" data-action="close-picker">关闭</button>
                    </div>
                </div>
                <div class="modal-body">
                    ${
                        pickerPartialError
                            ? `<div class="row-sub" style="color:var(--warning)">部分群聊成员未能读取，已展示可用群与本地记录的成员。</div>`
                            : ''
                    }
                    <div class="modal-filters">
                        <select class="select" id="picker-group">${groupOpts}</select>
                        <input class="input" id="picker-query" value="${esc(pickerQuery)}" placeholder="搜索姓名或 open_id…" />
                        <select class="select" id="picker-default-access">
                            <option value="read" ${pickerDefaultAccess === 'read' ? 'selected' : ''}>默认：只读问答</option>
                            <option value="build" ${pickerDefaultAccess === 'build' ? 'selected' : ''}>默认：完整权限</option>
                        </select>
                    </div>
                    <div class="picker-list">${bodyList}</div>
                    <div class="manual-add-row">
                        <input class="input mono" id="manual-wl-id" placeholder="手动输入 open_id（ou_...）" />
                        <input class="input" id="manual-wl-name" placeholder="备注名称（可选）" />
                        <button class="btn btn-primary btn-sm" data-action="manual-add-wl">添加</button>
                    </div>
                </div>
            </div>
        </div>
    `
}

function renderOverview(s: BridgeSnapshot): string {
    const running = s.daemon.status === 'running'
    const starting = s.daemon.status === 'starting'
    const hasAccount = Boolean(s.account)
    const hasAgent = Boolean(s.config.acpCommand.trim())
    const hasWorkspace = s.config.workspaces.length > 0
    const canStart = hasAccount && hasAgent

    let badgeClass = 'badge-muted'
    let badgeText = '未启动'
    if (running && s.daemon.connection === 'connected') {
        badgeClass = 'badge-success'
        badgeText = '飞书长连接已就绪'
    } else if (running) {
        badgeClass = 'badge-warning'
        badgeText = '正在连接飞书…'
    } else if (starting) {
        badgeClass = 'badge-warning'
        badgeText = '正在启动 Agent…'
    } else if (s.daemon.status === 'error') {
        badgeClass = 'badge-danger'
        badgeText = '启动异常'
    }

    const wsRows = s.config.workspaces.length
        ? s.config.workspaces
              .map(
                  (dir, idx) => `
                <div class="list-row">
                    <div class="row-main">
                        <div class="row-title">
                            <span>${esc(basename(dir))}</span>
                            ${idx === 0 ? '<span class="tag">默认</span>' : ''}
                        </div>
                        <div class="row-sub mono">${esc(dir)}</div>
                    </div>
                    <div class="row-actions">
                        ${
                            idx > 0
                                ? `<button class="btn btn-sm" data-action="set-default-ws" data-idx="${idx}">设为默认</button>`
                                : ''
                        }
                        <button class="btn btn-sm" data-action="remove-ws" data-idx="${idx}">移除</button>
                    </div>
                </div>
            `,
              )
              .join('')
        : `<div class="empty-hint">尚未添加项目目录，点击右上角「选择文件夹」即可一键关联 OpenCode / Claude Code 项目。</div>`

    return `
        <div class="page-header">
            <h1 class="page-title">运行总览</h1>
        </div>

        <section class="card hero-card">
            <div class="hero-left">
                <div class="status-badge ${badgeClass}">
                    <span class="dot ${running ? 'dot-success' : starting ? 'dot-warning' : s.daemon.status === 'error' ? 'dot-danger' : 'dot-muted'}"></span>
                    <span>${esc(badgeText)}</span>
                </div>
                <div class="hero-meta">
                    <span>飞书：${s.account ? `<code class="mono">${esc(s.account.app)}</code>` : '未绑定'}</span>
                    <span>Agent：<code class="mono">${esc(s.config.acpCommand || '未配置')}</code></span>
                </div>
            </div>
            <div>
                ${
                    running || starting
                        ? `<button class="btn btn-danger" data-action="stop-daemon" ${busyAction ? 'disabled' : ''}>停止桥接</button>`
                        : `<button class="btn btn-primary" data-action="start-daemon" ${busyAction || !canStart ? 'disabled' : ''}>启动桥接</button>`
                }
            </div>
        </section>

        ${s.daemon.error ? `<div class="error-banner">${esc(s.daemon.error)}</div>` : ''}

        <div class="steps-strip">
            <button class="step-pill ${hasAccount ? 'done' : ''}" data-jump="account">
                <span class="step-label">1. 绑定飞书</span>
                <span class="step-state">${hasAccount ? '已完成' : '去绑定 →'}</span>
            </button>
            <button class="step-pill ${hasAgent ? 'done' : ''}" data-jump="agent">
                <span class="step-label">2. 选择 Agent</span>
                <span class="step-state">${hasAgent ? '已就绪' : '去选择 →'}</span>
            </button>
            <button class="step-pill ${hasWorkspace ? 'done' : ''}" data-action="add-ws">
                <span class="step-label">3. 项目目录</span>
                <span class="step-state">${hasWorkspace ? `${s.config.workspaces.length} 个` : '去选择 →'}</span>
            </button>
        </div>

        <section class="card">
            <div class="card-head">
                <h2 class="card-title">项目工作区</h2>
                <button class="btn btn-sm" data-action="add-ws">+ 选择文件夹…</button>
            </div>
            <div class="list">${wsRows}</div>
        </section>
    `
}

function renderAccount(s: BridgeSnapshot): string {
    if (!s.account) {
        const qrBlock = qrSession
            ? `
                <div class="qr-panel">
                    <div class="qr-box"><img class="qr-img" src="${esc(qrSession.qrDataUrl)}" alt="Feishu QR Code" /></div>
                    <div class="qr-info">
                        <div style="font-weight:600">用手机飞书扫一扫完成授权</div>
                        <div class="row-sub">自动创建机器人并配置长连接与卡片回调权限，无需手动配置后台。</div>
                        <div class="row-actions">
                            <button class="btn btn-sm" data-action="open-qr-url">在浏览器打开</button>
                            <button class="btn btn-sm" data-action="start-qr">刷新二维码</button>
                        </div>
                    </div>
                </div>
            `
            : `
                <div class="empty-hint" style="display:flex;flex-direction:column;align-items:center;gap:12px;padding:24px;">
                    <div>扫码即可一键创建并授权飞书机器人（支持飞书国内版与 Lark 国际版）。</div>
                    <button class="btn btn-primary" data-action="start-qr" ${busyAction ? 'disabled' : ''}>生成飞书二维码</button>
                </div>
            `

        const manualBlock = `
            <div class="field-grid">
                <div class="field">
                    <label for="m-app">App ID</label>
                    <input id="m-app" class="input mono" placeholder="cli_xxxxxxxxxxxx" />
                </div>
                <div class="field">
                    <label for="m-region">服务区域</label>
                    <select id="m-region" class="select">
                        <option value="feishu">飞书国内版 (open.feishu.cn)</option>
                        <option value="lark">Lark 国际版 (open.larksuite.com)</option>
                    </select>
                </div>
            </div>
            <div class="field">
                <label for="m-secret">App Secret</label>
                <input id="m-secret" class="input mono" type="password" placeholder="填写应用凭证 App Secret" />
            </div>
            <div class="field">
                <label for="m-owner">管理员 Open ID</label>
                <input id="m-owner" class="input mono" placeholder="ou_xxxxxxxxxxxx" />
            </div>
            <div>
                <button class="btn btn-primary" data-action="submit-manual" ${busyAction ? 'disabled' : ''}>验证并绑定</button>
            </div>
        `

        return `
            <div class="page-header">
                <h1 class="page-title">飞书账号</h1>
                <div class="segmented">
                    <button class="${loginMode === 'qr' ? 'active' : ''}" data-login-mode="qr">扫码一键绑定</button>
                    <button class="${loginMode === 'manual' ? 'active' : ''}" data-login-mode="manual">手动凭据</button>
                </div>
            </div>
            <section class="card">
                ${loginMode === 'qr' ? qrBlock : manualBlock}
            </section>
        `
    }

    const groups = s.policy.discoveredGroups
    const groupRows = groups.length
        ? groups
              .map((g) => {
                  const enabled = s.policy.groups.includes(g.id)
                  return `
                    <div class="list-row">
                        <div class="row-main">
                            <div class="row-title">${esc(g.name || g.id)}</div>
                            <div class="row-sub mono">${esc(g.id)}</div>
                        </div>
                        <label class="switch">
                            <input type="checkbox" data-toggle-group="${esc(g.id)}" ${enabled ? 'checked' : ''} />
                            <span class="slider"></span>
                        </label>
                    </div>
                  `
              })
              .join('')
        : `<div class="empty-hint">把机器人拉进群并 @ 它一次后，该群会自动出现在这里供你一键授权。</div>`

    const wlEntries = s.policy.whitelistEntries || []
    const whitelistRows = wlEntries.length
        ? wlEntries
              .map(
                  (entry) => `
                    <div class="whitelist-row">
                        <div class="row-main">
                            <div class="row-title">${esc(entry.name || entry.id)}</div>
                            <div class="row-sub mono">${esc(entry.id)}</div>
                        </div>
                        <div class="row-actions">
                            <select class="select access-select" data-wl-access="${esc(entry.id)}">
                                <option value="build" ${entry.access === 'build' ? 'selected' : ''}>完整权限 (Build)</option>
                                <option value="read" ${entry.access === 'read' ? 'selected' : ''}>只读问答 (Read)</option>
                            </select>
                            <button class="icon-btn" title="移除成员" aria-label="移除成员" data-action="remove-wl" data-member-id="${esc(entry.id)}">
                                ${trashIconSvg}
                            </button>
                        </div>
                    </div>
                `,
              )
              .join('')
        : `<div class="empty-hint">暂未添加白名单成员（管理员本人始终拥有完整权限）。</div>`

    return `
        <div class="page-header">
            <h1 class="page-title">飞书账号</h1>
            <button class="btn btn-danger btn-sm" data-action="logout">解除绑定</button>
        </div>

        <section class="card">
            <div class="list-row" style="background:transparent">
                <div class="row-main">
                    <div class="row-title">
                        <span>已绑定机器人</span>
                        <span class="tag tag-ok">${esc(s.account.region === 'lark' ? 'Lark' : '飞书')}</span>
                    </div>
                    <div class="row-sub mono">App: ${esc(s.account.app)} · Owner: ${esc(s.account.owner)}</div>
                </div>
            </div>
        </section>

        <section class="card">
            <h2 class="card-title">访问白名单</h2>
            <div class="toggle-row">
                <div class="toggle-label">启用白名单</div>
                <label class="switch">
                    <input type="checkbox" data-policy-toggle="whitelistEnabled" ${s.policy.whitelistEnabled ? 'checked' : ''} />
                    <span class="slider"></span>
                </label>
            </div>
            <div class="whitelist-divider"></div>
            <div class="whitelist-head">
                <div class="whitelist-count">
                    <span>白名单成员</span>
                    <span class="tag">${wlEntries.length} 人</span>
                </div>
                <button class="btn btn-sm" data-action="open-picker">+ 添加 / 管理成员</button>
            </div>
            <div>${whitelistRows}</div>
            <div class="whitelist-foot">
                开启后，仅已关联账号本人（始终拥有完整权限）及白名单成员可触发助手；可按成员分别设置「只读问答 (Read)」或「完整权限 (Build)」。
            </div>
        </section>

        <section class="card">
            <h2 class="card-title">机器人协作</h2>
            <div class="toggle-row">
                <div>
                    <div class="toggle-label">允许响应其他机器人 @</div>
                    <div class="toggle-sub">开启后支持多机器人 A2A 协作（内置防死循环上限）</div>
                </div>
                <label class="switch">
                    <input type="checkbox" data-policy-toggle="bots" ${s.policy.bots ? 'checked' : ''} />
                    <span class="slider"></span>
                </label>
            </div>
            <div class="toggle-row">
                <div>
                    <div class="toggle-label">允许回复中 @ 其他机器人</div>
                    <div class="toggle-sub">开启后助手可在群聊回复中主动触发其他飞书机器人</div>
                </div>
                <label class="switch">
                    <input type="checkbox" data-policy-toggle="allowBotMentions" ${s.policy.allowBotMentions ? 'checked' : ''} />
                    <span class="slider"></span>
                </label>
            </div>
        </section>

        <section class="card">
            <h2 class="card-title">群聊授权</h2>
            <div class="list">${groupRows}</div>
        </section>

        ${renderWhitelistPickerModal(s)}
    `
}

function renderAddAgentModal(): string {
    if (!addAgentModalOpen) return ''
    const isEdit = Boolean(addAgentDraft.id)
    const modalTitle = isEdit ? '编辑自定义 Agent' : '手动添加 ACP Agent'
    const submitLabel = isEdit ? '保存修改' : '添加并选用'
    return `
        <div class="modal-backdrop" data-backdrop="add-agent">
            <div class="modal modal-sm" role="dialog" aria-modal="true" aria-label="${modalTitle}">
                <div class="modal-header">
                    <h2 class="modal-title">${modalTitle}</h2>
                    <button class="icon-btn" type="button" title="关闭" aria-label="关闭" data-action="close-add-agent-modal">✕</button>
                </div>
                <div class="modal-body-form">
                    <div class="field">
                        <label for="custom-agent-name">Agent 名称</label>
                        <input id="custom-agent-name" class="input" value="${esc(addAgentDraft.name)}" placeholder="例如：DeepSeek Harness (D盘) 或 Qwen Code" />
                    </div>
                    <div class="field">
                        <label for="custom-agent-cmd">ACP 启动命令或程序路径</label>
                        <div class="input-with-btn">
                            <input id="custom-agent-cmd" class="input mono" value="${esc(addAgentDraft.command)}" placeholder="例如：&quot;D:\\Tools\\dsh.cmd&quot; --profile acp" />
                            <button class="btn btn-sm" type="button" data-action="browse-agent-bin">浏览程序…</button>
                        </div>
                        <div class="row-sub">可直接点击「浏览程序…」选择 .exe / .cmd / 可执行文件，再补充启动参数（如 acp 或 --profile acp）。</div>
                    </div>
                    <div class="field">
                        <label for="custom-agent-hint">备注说明（可选）</label>
                        <input id="custom-agent-hint" class="input" value="${esc(addAgentDraft.hint)}" placeholder="例如：本地自定义安装的 ACP Agent" />
                    </div>
                </div>
                <div class="modal-foot">
                    <button class="btn" type="button" data-action="close-add-agent-modal">取消</button>
                    <button class="btn btn-primary" type="button" data-action="submit-custom-agent" ${busyAction ? 'disabled' : ''}>${submitLabel}</button>
                </div>
            </div>
        </div>
    `
}

function renderAgent(s: BridgeSnapshot): string {
    const cards = s.detectedAgents
        .map((a) => {
            const selected = s.config.acpCommand.trim() === a.command
            const badgeClass = a.installed ? 'tag-ok' : 'tag-muted'
            const badgeText = a.installed
                ? '已检测'
                : a.custom
                  ? '自定义'
                  : '未安装'
            const customBtns = a.custom
                ? `<button class="icon-btn agent-edit-btn" type="button" title="编辑自定义 Agent" aria-label="编辑自定义 Agent" data-action="edit-custom-agent" data-agent-id="${esc(a.id)}">${editIconSvg}</button><button class="icon-btn agent-del-btn" type="button" title="删除自定义 Agent" aria-label="删除自定义 Agent" data-action="delete-custom-agent" data-agent-id="${esc(a.id)}">${trashIconSvg}</button>`
                : ''
            return `
                <div class="agent-card ${selected ? 'selected' : ''}" role="button" tabindex="0" data-pick-agent="${esc(a.command)}">
                    <div class="agent-card-top">
                        <span class="agent-card-name">${esc(a.name)}</span>
                        <div class="agent-card-badges">
                            <span class="tag ${badgeClass}">${badgeText}</span>
                            ${customBtns}
                        </div>
                    </div>
                    <div class="row-sub">${esc(a.hint)}</div>
                </div>
            `
        })
        .join('')

    const dshAgent = s.detectedAgents.find((a) => a.id === 'deepseek-harness')
    const isDshSelected = /^dsh\b/i.test(s.config.acpCommand.trim())
    const dshPlugin = s.dshDesktopPlugin
    const dshSyncBanner =
        (dshAgent?.installed || isDshSelected) && dshPlugin
            ? (() => {
                  let badge = `<span class="tag tag-muted">未安装</span>`
                  let desc =
                      '安装后，在飞书 @ 机器人会自动在 DeepSeek Harness 侧栏实时创建 `<话题名>(飞书)` 会话并同步流式对话。'
                  let btnLabel = '一键安装桌面同步插件'
                  let showBtn = true
                  if (dshPlugin.desktopBridgeReady) {
                      badge = `<span class="tag tag-ok">实时同步已就绪</span>`
                      desc = dshPlugin.needsUpdate
                          ? `已连接 DeepSeek Harness 桌面端（端口 ${dshPlugin.bridgePort}），有新版本 v${dshPlugin.latestVersion} 可更新。`
                          : `已连接 DeepSeek Harness 桌面端（端口 ${dshPlugin.bridgePort}），飞书会话将实时同步显示在桌面侧栏。`
                      btnLabel = '更新同步插件'
                      showBtn = dshPlugin.needsUpdate
                  } else if (dshPlugin.installed) {
                      badge = `<span class="tag tag-warn">待重启 DeepSeek Harness</span>`
                      desc =
                          '桌面同步插件已安装。打开或重启 DeepSeek Harness 后即可启用实时同步（未打开时自动回退后台 ACP）。'
                      btnLabel = dshPlugin.needsUpdate
                          ? '更新同步插件'
                          : '重新安装插件'
                  }
                  return `
                    <div class="dsh-sync-box">
                        <div class="row-main">
                            <div class="dsh-sync-title">
                                <span>DeepSeek Harness 桌面实时同步插件</span>
                                ${badge}
                            </div>
                            <div class="row-sub">${esc(desc)}</div>
                        </div>
                        ${
                            showBtn
                                ? `<button class="btn btn-sm" data-action="install-dsh-plugin" ${busyAction ? 'disabled' : ''}>${btnLabel}</button>`
                                : ''
                        }
                    </div>
                  `
              })()
            : ''

    const isPaseoSelected =
        /^(?:".*paseo[^"]*"|\S*paseo(?:\.(?:cmd|exe|bat))?)(?:\s|$)/i.test(
            s.config.acpCommand.trim(),
        )
    const paseo = s.paseoStatus
    const paseoBanner =
        isPaseoSelected && paseo
            ? (() => {
                  let badge = `<span class="tag tag-muted">未安装</span>`
                  let desc =
                      '未检测到 Paseo CLI，请先安装 Paseo 桌面端或在终端安装 paseo。'
                  if (paseo.daemonRunning) {
                      badge = `<span class="tag tag-ok">Daemon 已连接</span>`
                      const ver = paseo.daemonVersion
                          ? `v${paseo.daemonVersion}`
                          : ''
                      const provText = paseo.availableProviders.length
                          ? `可用 Provider：${paseo.availableProviders.join(' / ')}`
                          : '暂未启用 Provider，请在 Paseo 设置中启用至少一个 Provider'
                      desc = `${ver ? `Paseo ${ver} · ` : ''}${provText}。飞书会话将直接创建在 Paseo 对应工作区并实时同步；如需连远端主机可在下方命令添加 --host <地址>。`
                  } else if (paseo.installed) {
                      badge = `<span class="tag tag-warn">未运行</span>`
                      desc =
                          '已检测到 Paseo CLI，但本地 Daemon 尚未启动。请打开 Paseo 桌面端或执行 `paseo start` 后再启动桥接。'
                  }
                  return `
                    <div class="dsh-sync-box">
                        <div class="row-main">
                            <div class="dsh-sync-title">
                                <span>Paseo 连接状态</span>
                                ${badge}
                            </div>
                            <div class="row-sub">${esc(desc)}</div>
                        </div>
                        <button class="btn btn-sm" data-action="rescan-agents" ${busyAction ? 'disabled' : ''}>刷新状态</button>
                    </div>
                  `
              })()
            : ''

    return `
        <div class="page-header">
            <h1 class="page-title">Agent 与 MCP</h1>
            <button class="btn btn-sm" data-action="rescan-agents">重新检测本机</button>
        </div>

        <section class="card">
            <div class="card-head">
                <h2 class="card-title">选择 Agent 渠道</h2>
                <button class="btn btn-sm" type="button" data-action="open-add-agent-modal">+ 手动添加</button>
            </div>
            <div class="agent-grid">${cards}</div>
            ${dshSyncBanner}
            ${paseoBanner}
            <div class="field">
                <label for="cfg-acp">自定义启动命令（ACP / Paseo）</label>
                <input id="cfg-acp" class="input mono" value="${esc(s.config.acpCommand)}" placeholder="例如：opencode acp 或 paseo --host 127.0.0.1:6767" />
            </div>
            <div class="field-grid">
                <div class="field">
                    <label for="cfg-brand">助手显示名</label>
                    <input id="cfg-brand" class="input" value="${esc(s.config.brandName)}" />
                </div>
                <div class="field">
                    <label for="cfg-perm">工具执行权限策略</label>
                    <select id="cfg-perm" class="select">
                        <option value="by-access" ${s.config.permissionPolicy === 'by-access' ? 'selected' : ''}>按会话权限（推荐）</option>
                        <option value="auto-allow" ${s.config.permissionPolicy === 'auto-allow' ? 'selected' : ''}>全部自动允许</option>
                        <option value="deny-all" ${s.config.permissionPolicy === 'deny-all' ? 'selected' : ''}>全部拒绝（纯只读）</option>
                    </select>
                </div>
            </div>
            <div class="toggle-row">
                <div>
                    <div class="toggle-label">开机自动启动应用</div>
                    <div class="toggle-sub">登录系统后自动常驻菜单栏</div>
                </div>
                <label class="switch">
                    <input type="checkbox" id="cfg-autostart" ${autostartOn ? 'checked' : ''} />
                    <span class="slider"></span>
                </label>
            </div>
            <div class="toggle-row">
                <div>
                    <div class="toggle-label">打开应用时自动启动桥接</div>
                    <div class="toggle-sub">已绑定账号时自动连接飞书长连接</div>
                </div>
                <label class="switch">
                    <input type="checkbox" id="cfg-autodaemon" ${s.config.autoStartDaemon ? 'checked' : ''} />
                    <span class="slider"></span>
                </label>
            </div>
            <div>
                <button class="btn btn-primary" data-action="save-agent-cfg">保存配置</button>
            </div>
        </section>

        <section class="card">
            <div class="card-head">
                <h2 class="card-title">MCP Server 接入配置</h2>
                <button class="btn btn-sm" data-action="copy-mcp">复制 JSON</button>
            </div>
            <div class="row-sub">粘贴到 Claude Code / Cursor / Codex 的 MCP 配置中，即可直接调用 5 个飞书工具。</div>
            <pre class="code-block">${esc(mcpSnippetText || '正在加载…')}</pre>
        </section>

        ${renderAddAgentModal()}
    `
}

function renderLogs(s: BridgeSnapshot): string {
    const lines = s.logs.length
        ? s.logs
              .map(
                  (l) => `
                <div class="log-line">
                    <span class="log-ts">${formatTime(l.ts)}</span>
                    <span class="log-lvl-${l.level}">[${l.level.toUpperCase()}]</span>
                    <span class="selectable">${esc(l.message)}</span>
                </div>
            `,
              )
              .join('')
        : `<div class="empty-hint" style="border:none">暂无运行日志</div>`

    return `
        <div class="page-header">
            <h1 class="page-title">运行日志</h1>
            <div class="row-actions">
                <button class="btn btn-sm" data-action="copy-logs">复制全部</button>
                <button class="btn btn-sm" data-action="clear-logs">清空</button>
            </div>
        </div>
        <div class="log-box" id="log-box">${lines}</div>
    `
}

function render(): void {
    if (!state) return
    updateSidebarStatus()
    document.querySelectorAll<HTMLButtonElement>('.nav-item').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.tab === activeTab)
    })

    if (activeTab === 'overview') viewRoot.innerHTML = renderOverview(state)
    else if (activeTab === 'account') viewRoot.innerHTML = renderAccount(state)
    else if (activeTab === 'agent') viewRoot.innerHTML = renderAgent(state)
    else viewRoot.innerHTML = renderLogs(state)

    if (activeTab === 'logs') {
        const box = document.getElementById('log-box')
        if (box) box.scrollTop = box.scrollHeight
    }
}

viewRoot.addEventListener('click', async (ev) => {
    if ((ev.target as HTMLElement)?.dataset?.backdrop === 'add-agent') {
        addAgentModalOpen = false
        render()
        return
    }
    const target = (ev.target as HTMLElement).closest<HTMLElement>(
        '[data-action], [data-jump], [data-login-mode], [data-pick-agent]',
    )
    if (!target || !state) return

    const jump = target.dataset.jump as TabId | undefined
    if (jump) {
        activeTab = jump
        if (jump === 'agent') await ensureMcpSnippet()
        render()
        return
    }

    const mode = target.dataset.loginMode as 'qr' | 'manual' | undefined
    if (mode) {
        loginMode = mode
        render()
        return
    }

    const pickAgent = target.dataset.pickAgent
    const action = target.dataset.action
    if (pickAgent && !action) {
        const input = document.getElementById(
            'cfg-acp',
        ) as HTMLInputElement | null
        if (input) input.value = pickAgent
        await api('/api/config', {
            method: 'POST',
            body: { acpCommand: pickAgent },
        })
        await refreshState()
        showToast('已切换 Agent')
        return
    }

    if (!action) return

    if (action === 'open-add-agent-modal') {
        addAgentDraft = { name: '', command: '', hint: '' }
        addAgentModalOpen = true
        render()
        const nameInput = document.getElementById(
            'custom-agent-name',
        ) as HTMLInputElement | null
        nameInput?.focus()
        return
    }
    if (action === 'edit-custom-agent') {
        const id = target.dataset.agentId || ''
        if (!id) return
        const saved = (state.config.customAgents || []).find((c) => c.id === id)
        const detected = state.detectedAgents.find((a) => a.id === id)
        const source = saved || detected
        if (!source) return
        addAgentDraft = {
            id: source.id,
            name: source.name,
            command: source.command,
            hint: saved?.hint || '',
        }
        addAgentModalOpen = true
        render()
        const nameInput = document.getElementById(
            'custom-agent-name',
        ) as HTMLInputElement | null
        nameInput?.focus()
        return
    }
    if (action === 'close-add-agent-modal') {
        addAgentModalOpen = false
        render()
        return
    }
    if (action === 'browse-agent-bin') {
        const nameInput = document.getElementById(
            'custom-agent-name',
        ) as HTMLInputElement | null
        const cmdInput = document.getElementById(
            'custom-agent-cmd',
        ) as HTMLInputElement | null
        const hintInput = document.getElementById(
            'custom-agent-hint',
        ) as HTMLInputElement | null
        addAgentDraft = {
            ...(addAgentDraft.id ? { id: addAgentDraft.id } : {}),
            name: nameInput?.value || '',
            command: cmdInput?.value || '',
            hint: hintInput?.value || '',
        }
        try {
            const selected = await openDialog({
                directory: false,
                multiple: false,
                title: '选择 ACP Agent 可执行程序',
            })
            if (typeof selected === 'string' && selected.trim()) {
                const filePath = selected.trim()
                const quoted = /\s/.test(filePath) ? `"${filePath}"` : filePath
                const base =
                    filePath
                        .split(/[/\\]/)
                        .pop()
                        ?.replace(/\.[^.]+$/, '') || ''
                const lower = base.toLowerCase()
                let suffix = ''
                if (lower === 'dsh') suffix = ' --profile acp'
                else if (lower === 'opencode' || lower === 'opencode-cli')
                    suffix = ' acp'
                else if (lower === 'gemini') suffix = ' --experimental-acp'
                addAgentDraft.command = `${quoted}${suffix}`
                if (!addAgentDraft.name.trim() && base) {
                    addAgentDraft.name = base
                }
                render()
            }
        } catch (err) {
            showToast(err instanceof Error ? err.message : String(err))
        }
        return
    }

    try {
        if (action === 'add-ws') {
            await pickWorkspaceFolder()
        } else if (action === 'remove-ws') {
            const idx = Number(target.dataset.idx)
            const next = state.config.workspaces.filter((_, i) => i !== idx)
            await api('/api/config', {
                method: 'POST',
                body: { workspaces: next },
            })
            await refreshState()
        } else if (action === 'set-default-ws') {
            const idx = Number(target.dataset.idx)
            const picked = state.config.workspaces[idx]
            if (picked) {
                const next = [
                    picked,
                    ...state.config.workspaces.filter((_, i) => i !== idx),
                ]
                await api('/api/config', {
                    method: 'POST',
                    body: { workspaces: next },
                })
                await refreshState()
                showToast('已设为默认项目目录')
            }
        } else if (action === 'start-daemon') {
            busyAction = true
            render()
            await api('/api/daemon/start', { method: 'POST' })
            showToast('桥接服务已启动')
        } else if (action === 'stop-daemon') {
            busyAction = true
            render()
            await api('/api/daemon/stop', { method: 'POST' })
            showToast('桥接服务已停止')
        } else if (action === 'start-qr') {
            busyAction = true
            render()
            stopQrPolling()
            const res = await api<{
                url: string
                qrDataUrl: string
                expires: number
                interval: number
            }>('/api/login/qr/start', { method: 'POST', body: {} })
            qrSession = {
                url: res.url,
                qrDataUrl: res.qrDataUrl,
                expires: res.expires,
            }
            busyAction = false
            render()
            qrPollTimer = setTimeout(
                () => void pollQrLoop(),
                Math.max(2000, res.interval || 3000),
            )
            return
        } else if (action === 'open-qr-url' && qrSession) {
            await openUrl(qrSession.url)
        } else if (action === 'submit-manual') {
            const appId = (
                document.getElementById('m-app') as HTMLInputElement
            )?.value.trim()
            const appSecret = (
                document.getElementById('m-secret') as HTMLInputElement
            )?.value.trim()
            const ownerOpenId = (
                document.getElementById('m-owner') as HTMLInputElement
            )?.value.trim()
            const region = (
                document.getElementById('m-region') as HTMLSelectElement
            )?.value
            busyAction = true
            render()
            await api('/api/login/manual', {
                method: 'POST',
                body: { appId, appSecret, ownerOpenId, region },
            })
            await refreshState()
            showToast('飞书机器人绑定成功')
        } else if (action === 'logout') {
            await api('/api/logout', { method: 'POST' })
            qrSession = null
            pickerOpen = false
            stopQrPolling()
            await refreshState()
            showToast('已解除绑定')
        } else if (action === 'open-picker') {
            pickerOpen = true
            pickerQuery = ''
            await loadDirectory()
            return
        } else if (action === 'close-picker') {
            pickerOpen = false
            render()
            return
        } else if (action === 'close-picker-backdrop') {
            if (ev.target === target) {
                pickerOpen = false
                render()
            }
            return
        } else if (action === 'reload-directory') {
            await loadDirectory()
            return
        } else if (action === 'picker-add-member') {
            const id = target.dataset.memberId || ''
            const name = target.dataset.memberName || ''
            if (!id) return
            const next: WhitelistEntry[] = [
                ...state.policy.whitelistEntries.filter((e) => e.id !== id),
                {
                    id,
                    ...(name ? { name } : {}),
                    access: pickerDefaultAccess,
                },
            ]
            await saveWhitelist(next)
            showToast(`已添加 ${name || id}`)
            return
        } else if (
            action === 'picker-remove-member' ||
            action === 'remove-wl'
        ) {
            const id = target.dataset.memberId || ''
            if (!id) return
            const next = state.policy.whitelistEntries.filter(
                (e) => e.id !== id,
            )
            await saveWhitelist(next)
            showToast('已移出白名单')
            return
        } else if (action === 'manual-add-wl') {
            const idInput = document.getElementById(
                'manual-wl-id',
            ) as HTMLInputElement | null
            const nameInput = document.getElementById(
                'manual-wl-name',
            ) as HTMLInputElement | null
            const id = (idInput?.value || '').trim()
            const name = (nameInput?.value || '').trim()
            if (!/^ou_[A-Za-z0-9_-]{1,128}$/.test(id)) {
                showToast('请输入有效的 open_id（以 ou_ 开头）')
                return
            }
            const next: WhitelistEntry[] = [
                ...state.policy.whitelistEntries.filter((e) => e.id !== id),
                {
                    id,
                    ...(name ? { name } : {}),
                    access: pickerDefaultAccess,
                },
            ]
            await saveWhitelist(next)
            if (idInput) idInput.value = ''
            if (nameInput) nameInput.value = ''
            showToast(`已添加 ${name || id}`)
            return
        } else if (action === 'submit-custom-agent') {
            const name = (
                document.getElementById(
                    'custom-agent-name',
                ) as HTMLInputElement | null
            )?.value.trim()
            const command = (
                document.getElementById(
                    'custom-agent-cmd',
                ) as HTMLInputElement | null
            )?.value.trim()
            const hint = (
                document.getElementById(
                    'custom-agent-hint',
                ) as HTMLInputElement | null
            )?.value.trim()
            if (!name || !command) {
                showToast('请填写 Agent 名称和启动命令')
                return
            }
            const isEdit = Boolean(addAgentDraft.id)
            const prevEntry = isEdit
                ? (state.config.customAgents || []).find(
                      (c) => c.id === addAgentDraft.id,
                  )
                : undefined
            const wasSelected = Boolean(
                prevEntry &&
                state.config.acpCommand.trim() === prevEntry.command.trim(),
            )
            busyAction = true
            render()
            const res = await api<{ ok: boolean; state: BridgeSnapshot }>(
                '/api/agents/custom',
                {
                    method: 'POST',
                    body: {
                        ...(addAgentDraft.id ? { id: addAgentDraft.id } : {}),
                        name,
                        command,
                        hint,
                        select: !isEdit || wasSelected,
                    },
                },
            )
            state = res.state
            addAgentModalOpen = false
            busyAction = false
            render()
            showToast(isEdit ? `已更新 ${name}` : `已添加并选用 ${name}`)
            return
        } else if (action === 'delete-custom-agent') {
            const id = target.dataset.agentId || ''
            if (!id) return
            const res = await api<{ ok: boolean; state: BridgeSnapshot }>(
                '/api/agents/custom/delete',
                {
                    method: 'POST',
                    body: { id },
                },
            )
            state = res.state
            render()
            showToast('已删除自定义 Agent')
            return
        } else if (action === 'install-dsh-plugin') {
            busyAction = true
            render()
            const res = await api<{
                ok: boolean
                state: BridgeSnapshot
            }>('/api/dsh-plugin/install', { method: 'POST' })
            state = res.state
            busyAction = false
            render()
            showToast('已安装桌面同步插件，请重启 DeepSeek Harness 使其生效')
        } else if (action === 'rescan-agents') {
            await api('/api/agents/rescan', { method: 'POST' })
            await refreshState()
            showToast('已完成本机 Agent 检测')
        } else if (action === 'save-agent-cfg') {
            const acpCommand = (
                document.getElementById('cfg-acp') as HTMLInputElement
            )?.value.trim()
            const brandName = (
                document.getElementById('cfg-brand') as HTMLInputElement
            )?.value.trim()
            const permissionPolicy = (
                document.getElementById('cfg-perm') as HTMLSelectElement
            )?.value
            const autoStartDaemon = (
                document.getElementById('cfg-autodaemon') as HTMLInputElement
            )?.checked
            await api('/api/config', {
                method: 'POST',
                body: {
                    acpCommand,
                    brandName,
                    permissionPolicy,
                    autoStartDaemon,
                },
            })
            await refreshState()
            showToast('配置已保存（重启桥接后生效）')
        } else if (action === 'copy-mcp') {
            await navigator.clipboard.writeText(mcpSnippetText)
            showToast('已复制 MCP 配置 JSON')
        } else if (action === 'copy-logs') {
            const text = state.logs
                .map(
                    (l) =>
                        `${formatTime(l.ts)} [${l.level.toUpperCase()}] ${l.message}`,
                )
                .join('\n')
            await navigator.clipboard.writeText(text)
            showToast('已复制全部日志')
        } else if (action === 'clear-logs') {
            await api('/api/logs/clear', { method: 'POST' })
            await refreshState()
        }
    } catch (err) {
        showToast(err instanceof Error ? err.message : String(err))
    } finally {
        busyAction = false
        await refreshState().catch(() => {})
    }
})

viewRoot.addEventListener('change', async (ev) => {
    const el = ev.target as HTMLInputElement | HTMLSelectElement
    if (!el || !state) return

    try {
        if (el.id === 'picker-group') {
            pickerGroupFilter = el.value
            render()
            return
        }
        if (el.id === 'picker-default-access') {
            pickerDefaultAccess = el.value === 'build' ? 'build' : 'read'
            return
        }
        const wlMemberId = el.dataset.wlAccess
        if (wlMemberId) {
            const nextAccess: 'read' | 'build' =
                el.value === 'build' ? 'build' : 'read'
            const next = state.policy.whitelistEntries.map((entry) =>
                entry.id === wlMemberId
                    ? { ...entry, access: nextAccess }
                    : entry,
            )
            await saveWhitelist(next)
            showToast(
                nextAccess === 'build'
                    ? '已设为完整权限 (Build)'
                    : '已设为只读问答 (Read)',
            )
            return
        }
        const input = el as HTMLInputElement
        if (input.id === 'cfg-autostart') {
            if (input.checked) await enableAutostart()
            else await disableAutostart()
            autostartOn = await isAutostartEnabled()
            showToast(autostartOn ? '已开启开机自启动' : '已关闭开机自启动')
            return
        }
        const groupId = input.dataset.toggleGroup
        if (groupId) {
            await api('/api/policy', {
                method: 'POST',
                body: { groupId, groupEnabled: input.checked },
            })
            await refreshState()
            return
        }
        const policyKey = input.dataset.policyToggle
        if (policyKey) {
            await api('/api/policy', {
                method: 'POST',
                body: { [policyKey]: input.checked },
            })
            await refreshState()
        }
    } catch (err) {
        showToast(err instanceof Error ? err.message : String(err))
        await refreshState().catch(() => {})
    }
})

viewRoot.addEventListener('input', (ev) => {
    const el = ev.target as HTMLInputElement
    if (el?.id === 'picker-query') {
        const pos = el.selectionStart
        pickerQuery = el.value
        render()
        const restored = document.getElementById(
            'picker-query',
        ) as HTMLInputElement | null
        if (restored) {
            restored.focus()
            if (pos !== null) restored.setSelectionRange(pos, pos)
        }
    } else if (el?.id === 'custom-agent-name') {
        addAgentDraft.name = el.value
    } else if (el?.id === 'custom-agent-cmd') {
        addAgentDraft.command = el.value
    } else if (el?.id === 'custom-agent-hint') {
        addAgentDraft.hint = el.value
    }
})

document.querySelectorAll<HTMLButtonElement>('.nav-item').forEach((btn) => {
    btn.addEventListener('click', async () => {
        activeTab = (btn.dataset.tab as TabId) || 'overview'
        if (activeTab === 'agent') await ensureMcpSnippet()
        render()
    })
})

function connectEvents(): void {
    if (!conn) return
    const es = new EventSource(
        `${conn.baseUrl}/api/events?token=${encodeURIComponent(conn.token)}`,
    )
    es.addEventListener('state', (ev) => {
        try {
            state = JSON.parse((ev as MessageEvent).data)
            if (addAgentModalOpen) updateSidebarStatus()
            else render()
        } catch {}
    })
    es.addEventListener('log', (ev) => {
        if (!state) return
        try {
            const entry = JSON.parse((ev as MessageEvent).data) as LogEntry
            state.logs.push(entry)
            if (state.logs.length > 250) state.logs.shift()
            if (activeTab === 'logs') render()
        } catch {}
    })
}

async function boot(): Promise<void> {
    try {
        conn = await invoke<BridgeConnection>('get_bridge_connection')
        autostartOn = await isAutostartEnabled().catch(() => false)
        await refreshState()
        await ensureMcpSnippet()
        connectEvents()
    } catch (err) {
        viewRoot.innerHTML = `<div class="error-banner">启动本地桥接服务失败：${esc(err instanceof Error ? err.message : String(err))}</div>`
    }
}

void boot()
