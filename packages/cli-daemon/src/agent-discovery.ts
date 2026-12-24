import { execFile } from 'node:child_process'
import { access, constants, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface PathEnvOptions {
    platform?: NodeJS.Platform
    env?: Record<string, string | undefined>
    home?: string
}

function getEnvCaseInsensitive(
    env: Record<string, string | undefined>,
    ...keys: string[]
): string {
    for (const k of keys) {
        const direct = env[k]
        if (typeof direct === 'string' && direct.trim()) return direct.trim()
    }
    const lowerTargets = new Set(keys.map((k) => k.toLowerCase()))
    for (const [k, v] of Object.entries(env)) {
        if (
            lowerTargets.has(k.toLowerCase()) &&
            typeof v === 'string' &&
            v.trim()
        ) {
            return v.trim()
        }
    }
    return ''
}

export function splitPathEnv(
    rawPath: string,
    platform: NodeJS.Platform = process.platform,
): string[] {
    const sep = platform === 'win32' ? ';' : ':'
    return rawPath
        .split(sep)
        .map((entry) => entry.trim().replace(/^"+|"+$/g, ''))
        .filter(Boolean)
}

async function listVersionedSubdirs(
    root: string,
    subpath: string,
): Promise<string[]> {
    try {
        const entries = await readdir(root)
        const dirs: string[] = []
        // Reverse sort so higher semver-like folder names (e.g. v22 > v20) are checked first
        for (const entry of entries.sort().reverse()) {
            dirs.push(subpath ? join(root, entry, subpath) : join(root, entry))
        }
        return dirs
    } catch {
        return []
    }
}

function expandWindowsEnvVars(
    raw: string,
    env: Record<string, string | undefined>,
): string {
    return raw.replace(/%([^%]+)%/g, (full, name: string) => {
        const val = getEnvCaseInsensitive(env, name)
        return val || full
    })
}

function queryWindowsRegistryUserPath(): Promise<string> {
    if (process.platform !== 'win32') return Promise.resolve('')
    return new Promise((resolvePath) => {
        execFile(
            'reg.exe',
            ['query', 'HKCU\\Environment', '/v', 'Path'],
            { timeout: 1500 },
            (err, stdout) => {
                if (err || !stdout) {
                    resolvePath('')
                    return
                }
                const match = /Path\s+REG_(?:EXPAND_)?SZ\s+(.+)/i.exec(
                    String(stdout),
                )
                resolvePath(match?.[1]?.trim() || '')
            },
        )
    })
}

export async function collectSearchDirs(
    options: PathEnvOptions = {},
): Promise<string[]> {
    const platform = options.platform ?? process.platform
    const env = options.env ?? process.env
    const home = options.home ?? homedir()
    const rawPath = getEnvCaseInsensitive(env, 'PATH', 'Path')
    const dirs = splitPathEnv(rawPath, platform)

    if (platform === 'win32') {
        if (!options.platform && !options.env) {
            const regPath = await queryWindowsRegistryUserPath()
            if (regPath) {
                dirs.push(
                    ...splitPathEnv(
                        expandWindowsEnvVars(regPath, env),
                        'win32',
                    ),
                )
            }
        }
        const appData = getEnvCaseInsensitive(env, 'APPDATA')
        const localAppData = getEnvCaseInsensitive(env, 'LOCALAPPDATA')
        const programFiles = getEnvCaseInsensitive(env, 'ProgramFiles')
        const programFilesX86 = getEnvCaseInsensitive(env, 'ProgramFiles(x86)')
        const programData = getEnvCaseInsensitive(env, 'ProgramData')
        const pnpmHome = getEnvCaseInsensitive(env, 'PNPM_HOME')
        const nvmSymlink = getEnvCaseInsensitive(env, 'NVM_SYMLINK')
        const nvmHome = getEnvCaseInsensitive(env, 'NVM_HOME')

        const extras = [
            appData ? join(appData, 'npm') : '',
            pnpmHome,
            localAppData ? join(localAppData, 'pnpm') : '',
            join(home, '.bun', 'bin'),
            join(home, '.local', 'bin'),
            join(home, '.opencode', 'bin'),
            join(home, '.cargo', 'bin'),
            join(home, 'scoop', 'shims'),
            programData ? join(programData, 'chocolatey', 'bin') : '',
            localAppData ? join(localAppData, 'Volta', 'bin') : '',
            nvmSymlink,
            programFiles ? join(programFiles, 'nodejs') : '',
            programFilesX86 ? join(programFilesX86, 'nodejs') : '',
            localAppData ? join(localAppData, 'Programs', 'nodejs') : '',
            localAppData
                ? join(localAppData, 'Microsoft', 'WinGet', 'Links')
                : '',
        ].filter(Boolean)
        dirs.push(...extras)

        const nvmRoots = [nvmHome, appData ? join(appData, 'nvm') : ''].filter(
            Boolean,
        )
        for (const root of nvmRoots) {
            dirs.push(...(await listVersionedSubdirs(root, '')))
        }
    } else {
        const pnpmHome = getEnvCaseInsensitive(env, 'PNPM_HOME')
        const extras = [
            join(home, '.local', 'bin'),
            join(home, '.bun', 'bin'),
            join(home, '.opencode', 'bin'),
            join(home, '.volta', 'bin'),
            join(home, '.cargo', 'bin'),
            pnpmHome,
            platform === 'darwin'
                ? join(home, 'Library', 'pnpm')
                : join(home, '.local', 'share', 'pnpm'),
            '/opt/homebrew/bin',
            '/usr/local/bin',
        ].filter(Boolean)
        dirs.push(...extras)

        dirs.push(
            ...(await listVersionedSubdirs(
                join(home, '.nvm', 'versions', 'node'),
                'bin',
            )),
        )
        dirs.push(
            ...(await listVersionedSubdirs(
                join(home, '.fnm', 'node-versions'),
                'installation/bin',
            )),
        )
    }

    const seen = new Set<string>()
    const unique: string[] = []
    for (const d of dirs) {
        const key = platform === 'win32' ? d.toLowerCase() : d
        if (seen.has(key)) continue
        seen.add(key)
        unique.push(d)
    }
    return unique
}

async function scanOpenCodeCliRoot(
    cliRoot: string,
    binaryName: string,
): Promise<string[]> {
    try {
        const entries = await readdir(cliRoot)
        const withMtime: { path: string; mtime: number }[] = []
        for (const entry of entries) {
            const candidate = join(cliRoot, entry, binaryName)
            try {
                const info = await stat(candidate)
                if (info.isFile()) {
                    withMtime.push({ path: candidate, mtime: info.mtimeMs })
                }
            } catch {}
        }
        withMtime.sort((a, b) => b.mtime - a.mtime)
        return withMtime.map((item) => item.path)
    } catch {
        return []
    }
}

export async function findLatestOpenCodeAppCli(
    options: PathEnvOptions = {},
): Promise<string[]> {
    const platform = options.platform ?? process.platform
    const env = options.env ?? process.env
    const home = options.home ?? homedir()
    const candidates: string[] = []

    if (platform === 'darwin') {
        candidates.push(
            ...(await scanOpenCodeCliRoot(
                join(
                    home,
                    'Library/Application Support/rune-opencode.stable/cli',
                ),
                'opencode-cli',
            )),
        )
        candidates.push(
            '/Applications/OpenCode.app/Contents/Resources/opencode-cli',
            join(
                home,
                'Applications/OpenCode.app/Contents/Resources/opencode-cli',
            ),
        )
    } else if (platform === 'win32') {
        const localAppData = getEnvCaseInsensitive(env, 'LOCALAPPDATA')
        const appData = getEnvCaseInsensitive(env, 'APPDATA')
        const programFiles = getEnvCaseInsensitive(env, 'ProgramFiles')
        if (localAppData) {
            candidates.push(
                ...(await scanOpenCodeCliRoot(
                    join(localAppData, 'rune-opencode.stable', 'cli'),
                    'opencode-cli.exe',
                )),
                join(
                    localAppData,
                    'Programs',
                    'OpenCode',
                    'resources',
                    'opencode-cli.exe',
                ),
                join(localAppData, 'Programs', 'OpenCode', 'opencode-cli.exe'),
                join(localAppData, 'OpenCode', 'opencode-cli.exe'),
            )
        }
        if (appData) {
            candidates.push(
                ...(await scanOpenCodeCliRoot(
                    join(appData, 'rune-opencode.stable', 'cli'),
                    'opencode-cli.exe',
                )),
            )
        }
        if (programFiles) {
            candidates.push(
                join(programFiles, 'OpenCode', 'resources', 'opencode-cli.exe'),
                join(programFiles, 'OpenCode', 'opencode-cli.exe'),
            )
        }
        candidates.push(join(home, '.opencode', 'bin', 'opencode.exe'))
    }
    return candidates
}

function queryWindowsDshCommandDir(): Promise<string | null> {
    if (process.platform !== 'win32') return Promise.resolve(null)
    return new Promise((resolveDir) => {
        execFile(
            'reg.exe',
            [
                'query',
                'HKCU\\Software\\DeepSeekHarness\\Command',
                '/v',
                'Directory',
            ],
            { timeout: 1500 },
            (err, stdout) => {
                if (err || !stdout) {
                    resolveDir(null)
                    return
                }
                const match = /Directory\s+REG_(?:EXPAND_)?SZ\s+(.+)/i.exec(
                    String(stdout),
                )
                const dir = match?.[1]?.trim()
                resolveDir(dir || null)
            },
        )
    })
}

export async function findDeepSeekHarnessCliCandidates(
    options: PathEnvOptions = {},
): Promise<string[]> {
    const platform = options.platform ?? process.platform
    const env = options.env ?? process.env
    const home = options.home ?? homedir()
    const candidates: string[] = []

    if (platform === 'darwin') {
        candidates.push(
            '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
            join(
                home,
                'Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
            ),
        )
    } else if (platform === 'win32') {
        if (!options.platform && !options.env) {
            const regDir = await queryWindowsDshCommandDir()
            if (regDir) {
                candidates.push(
                    join(regDir, 'dsh.cmd'),
                    join(regDir, 'dsh.ps1'),
                )
            }
        }
        const localAppData = getEnvCaseInsensitive(env, 'LOCALAPPDATA')
        const programFiles = getEnvCaseInsensitive(env, 'ProgramFiles')
        const programFilesX86 = getEnvCaseInsensitive(env, 'ProgramFiles(x86)')
        const roots = [
            localAppData
                ? join(localAppData, 'Programs', 'DeepSeek Harness')
                : '',
            localAppData
                ? join(localAppData, 'Programs', 'deepseek-harness')
                : '',
            localAppData ? join(localAppData, 'DeepSeek Harness') : '',
            programFiles ? join(programFiles, 'DeepSeek Harness') : '',
            programFilesX86 ? join(programFilesX86, 'DeepSeek Harness') : '',
        ].filter(Boolean)
        for (const root of roots) {
            candidates.push(
                join(root, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'),
                join(root, 'resources', 'runtime', 'cli', 'bin', 'dsh.ps1'),
            )
        }
    }
    return candidates
}

export async function findPaseoCliCandidates(
    options: PathEnvOptions = {},
): Promise<string[]> {
    const platform = options.platform ?? process.platform
    const env = options.env ?? process.env
    const home = options.home ?? homedir()
    const candidates: string[] = []

    if (platform === 'darwin') {
        candidates.push(
            '/Applications/Paseo.app/Contents/Resources/bin/paseo',
            join(home, 'Applications/Paseo.app/Contents/Resources/bin/paseo'),
        )
    } else if (platform === 'win32') {
        const localAppData = getEnvCaseInsensitive(env, 'LOCALAPPDATA')
        const programFiles = getEnvCaseInsensitive(env, 'ProgramFiles')
        const programFilesX86 = getEnvCaseInsensitive(env, 'ProgramFiles(x86)')
        const roots = [
            localAppData ? join(localAppData, 'Programs', 'Paseo') : '',
            localAppData ? join(localAppData, 'Paseo') : '',
            programFiles ? join(programFiles, 'Paseo') : '',
            programFilesX86 ? join(programFilesX86, 'Paseo') : '',
        ].filter(Boolean)
        for (const root of roots) {
            candidates.push(
                join(root, 'resources', 'bin', 'paseo.cmd'),
                join(root, 'resources', 'bin', 'paseo.exe'),
            )
        }
    } else {
        candidates.push(
            '/opt/Paseo/resources/bin/paseo',
            '/usr/local/bin/paseo',
        )
    }
    return candidates
}

async function isRunnableFile(
    candidate: string,
    platform: NodeJS.Platform,
): Promise<boolean> {
    try {
        const info = await stat(candidate)
        if (!info.isFile()) return false
        if (platform !== 'win32') {
            await access(candidate, constants.X_OK)
        }
        return true
    } catch {
        return false
    }
}

function queryWindowsWhere(bin: string): Promise<string | null> {
    if (process.platform !== 'win32') return Promise.resolve(null)
    return new Promise((resolvePath) => {
        execFile('where.exe', [bin], { timeout: 1500 }, (err, stdout) => {
            if (err || !stdout) {
                resolvePath(null)
                return
            }
            const lines = String(stdout)
                .split(/\r?\n/)
                .map((l) => l.trim())
                .filter(Boolean)
            // Prefer .cmd / .exe / .bat over extensionless shims on Windows
            const preferred =
                lines.find((l) => /\.(?:cmd|exe|bat)$/i.test(l)) || lines[0]
            resolvePath(preferred || null)
        })
    })
}

export async function findExecutable(
    bin: string,
    extraPaths: string[] = [],
    options: PathEnvOptions = {},
): Promise<string | null> {
    const platform = options.platform ?? process.platform
    const searchDirs = await collectSearchDirs(options)
    const hasExt = /\.[A-Za-z0-9]{1,8}$/.test(bin)
    const names =
        platform === 'win32'
            ? hasExt
                ? [bin]
                : [`${bin}.cmd`, `${bin}.exe`, `${bin}.bat`, `${bin}.ps1`, bin]
            : [bin]

    const seen = new Set<string>()
    for (const dir of searchDirs) {
        for (const name of names) {
            const candidate = join(dir, name)
            const key =
                platform === 'win32' ? candidate.toLowerCase() : candidate
            if (seen.has(key)) continue
            seen.add(key)
            if (await isRunnableFile(candidate, platform)) {
                return candidate
            }
        }
    }

    for (const extra of extraPaths) {
        if (await isRunnableFile(extra, platform)) {
            return extra
        }
    }

    if (platform === 'win32' && !options.platform && !options.env) {
        const viaWhere = await queryWindowsWhere(bin)
        if (viaWhere && (await isRunnableFile(viaWhere, platform))) {
            return viaWhere
        }
    }

    return null
}

export function buildChildEnvWithBinaryDir(
    resolvedBin: string,
    baseEnv: Record<string, string | undefined> = process.env,
    extraEnv: Record<string, string> = {},
    platform: NodeJS.Platform = process.platform,
): Record<string, string> {
    const merged: Record<string, string> = {}
    for (const [k, v] of Object.entries(baseEnv)) {
        if (typeof v === 'string') merged[k] = v
    }
    for (const [k, v] of Object.entries(extraEnv)) {
        merged[k] = v
    }
    const lastSep = Math.max(
        resolvedBin.lastIndexOf('/'),
        resolvedBin.lastIndexOf('\\'),
    )
    if (lastSep > 0) {
        const binDir = resolvedBin.slice(0, lastSep)
        const sep = platform === 'win32' ? ';' : ':'
        const pathKey =
            Object.keys(merged).find((k) => k.toLowerCase() === 'path') ||
            'PATH'
        const current = merged[pathKey] || ''
        const parts = splitPathEnv(current, platform)
        const already = parts.some((p) =>
            platform === 'win32'
                ? p.toLowerCase() === binDir.toLowerCase()
                : p === binDir,
        )
        if (!already) {
            merged[pathKey] = current ? `${binDir}${sep}${current}` : binDir
        }
    }
    return merged
}
