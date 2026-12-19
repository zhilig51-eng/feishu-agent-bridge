import { randomBytes } from 'node:crypto'
import {
    access,
    constants,
    mkdir,
    readFile,
    rename,
    writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
    DSH_PLUGIN_CORDIS_PATCH,
    DSH_PLUGIN_INDEX_JS,
    DSH_PLUGIN_NAME,
    DSH_PLUGIN_PACKAGE_JSON,
    DSH_PLUGIN_VERSION,
} from './dsh-plugin-embedded'

export const DSH_BRIDGE_DISCOVERY_FILENAME = 'feishu-agent-bridge-acp.json'

export interface DshBridgeDiscovery {
    host: string
    port: number
    token: string
    pid: number
    version: string
    startedAt: number
}

export interface DshDesktopPluginStatus {
    installed: boolean
    installedVersion?: string
    latestVersion: string
    needsUpdate: boolean
    desktopProfileExists: boolean
    desktopBridgeReady: boolean
    bridgePort?: number
}

export function defaultDshHome(): string {
    return (process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh')
}

function isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try {
        process.kill(pid, 0)
        return true
    } catch (err) {
        return (err as NodeJS.ErrnoException)?.code === 'EPERM'
    }
}

export async function readLiveDshDesktopDiscovery(
    dshHome = defaultDshHome(),
): Promise<DshBridgeDiscovery | null> {
    const filePath = join(dshHome, DSH_BRIDGE_DISCOVERY_FILENAME)
    try {
        const raw = await readFile(filePath, 'utf8')
        const parsed = JSON.parse(raw)
        if (
            !parsed ||
            typeof parsed !== 'object' ||
            parsed.host !== '127.0.0.1' ||
            typeof parsed.port !== 'number' ||
            parsed.port <= 0 ||
            parsed.port > 65535 ||
            typeof parsed.token !== 'string' ||
            parsed.token.length < 16 ||
            typeof parsed.pid !== 'number'
        ) {
            return null
        }
        if (!isProcessAlive(parsed.pid)) {
            return null
        }
        return parsed as DshBridgeDiscovery
    } catch {
        return null
    }
}

async function writeTextAtomically(
    filePath: string,
    content: string,
    mode = 0o644,
): Promise<void> {
    await mkdir(dirname(filePath), { recursive: true })
    const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    await writeFile(tmp, content, { encoding: 'utf8', mode })
    await rename(tmp, filePath)
}

async function writePluginTree(rootDir: string): Promise<void> {
    await mkdir(join(rootDir, 'dist'), { recursive: true })
    await Promise.all([
        writeTextAtomically(
            join(rootDir, 'package.json'),
            DSH_PLUGIN_PACKAGE_JSON,
        ),
        writeTextAtomically(
            join(rootDir, 'cordis.patch.yml'),
            DSH_PLUGIN_CORDIS_PATCH,
        ),
        writeTextAtomically(
            join(rootDir, 'dist/index.js'),
            DSH_PLUGIN_INDEX_JS,
        ),
    ])
}

export async function getDshDesktopPluginStatus(
    dshHome = defaultDshHome(),
): Promise<DshDesktopPluginStatus> {
    const desktopPkgPath = join(dshHome, 'profiles/desktop/package.json')
    const installedPkgPath = join(
        dshHome,
        'profiles/desktop/node_modules/@feishu-agent-bridge/dsh-plugin/package.json',
    )

    let desktopProfileExists = false
    let listedInBundles = false
    try {
        const raw = await readFile(desktopPkgPath, 'utf8')
        desktopProfileExists = true
        const parsed = JSON.parse(raw)
        const bundles = parsed?.dsh?.profile?.bundles
        listedInBundles =
            Array.isArray(bundles) && bundles.includes(DSH_PLUGIN_NAME)
    } catch {}

    let installedVersion: string | undefined
    let filesPresent = false
    try {
        const raw = await readFile(installedPkgPath, 'utf8')
        const parsed = JSON.parse(raw)
        installedVersion =
            typeof parsed?.version === 'string' ? parsed.version : undefined
        await access(
            join(
                dshHome,
                'profiles/desktop/node_modules/@feishu-agent-bridge/dsh-plugin/dist/index.js',
            ),
            constants.R_OK,
        )
        filesPresent = true
    } catch {}

    const installed = Boolean(listedInBundles && filesPresent)
    const discovery = await readLiveDshDesktopDiscovery(dshHome)

    return {
        installed,
        ...(installedVersion ? { installedVersion } : {}),
        latestVersion: DSH_PLUGIN_VERSION,
        needsUpdate: installed && installedVersion !== DSH_PLUGIN_VERSION,
        desktopProfileExists,
        desktopBridgeReady: Boolean(discovery),
        ...(discovery ? { bridgePort: discovery.port } : {}),
    }
}

export async function installDshDesktopPlugin(
    dshHome = defaultDshHome(),
): Promise<DshDesktopPluginStatus> {
    const profileDir = join(dshHome, 'profiles/desktop')
    const desktopPkgPath = join(profileDir, 'package.json')

    let desktopPkg: any
    try {
        desktopPkg = JSON.parse(await readFile(desktopPkgPath, 'utf8'))
    } catch {
        throw Error(
            '未找到 DeepSeek Harness 桌面配置目录（~/.dsh/profiles/desktop）。请先打开一次 DeepSeek Harness 应用后再重试。',
        )
    }

    // Store durable local package copy so `pnpm` preserves it across future plugin installs
    const durableDir = join(dshHome, 'feishu-agent-bridge-plugin')
    const nodeModulesDir = join(
        profileDir,
        'node_modules/@feishu-agent-bridge/dsh-plugin',
    )
    await writePluginTree(durableDir)
    await writePluginTree(nodeModulesDir)

    // Register in desktop profile's dependencies & dsh.profile.bundles
    if (
        !desktopPkg.dependencies ||
        typeof desktopPkg.dependencies !== 'object'
    ) {
        desktopPkg.dependencies = {}
    }
    desktopPkg.dependencies[DSH_PLUGIN_NAME] =
        'file:../../feishu-agent-bridge-plugin'

    if (!desktopPkg.dsh || typeof desktopPkg.dsh !== 'object') {
        desktopPkg.dsh = {}
    }
    if (!desktopPkg.dsh.profile || typeof desktopPkg.dsh.profile !== 'object') {
        desktopPkg.dsh.profile = {}
    }
    const bundles: string[] = Array.isArray(desktopPkg.dsh.profile.bundles)
        ? [...desktopPkg.dsh.profile.bundles]
        : []
    if (!bundles.includes(DSH_PLUGIN_NAME)) {
        bundles.push(DSH_PLUGIN_NAME)
    }
    desktopPkg.dsh.profile.bundles = bundles

    await writeTextAtomically(
        desktopPkgPath,
        JSON.stringify(desktopPkg, null, 2) + '\n',
        0o600,
    )

    return getDshDesktopPluginStatus(dshHome)
}
