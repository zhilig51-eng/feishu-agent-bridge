import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const desktopRoot = join(import.meta.dir, '..')
const dshPluginBuild = join(desktopRoot, '../dsh-plugin/scripts/build.ts')
const entry = join(desktopRoot, '../cli-daemon/src/control-server.ts')
const binDir = join(desktopRoot, 'src-tauri/binaries')

// Ensure the embedded DeepSeek Harness Desktop plugin bundle is fresh before compiling sidecar
execFileSync(process.execPath, ['run', dshPluginBuild], {
    cwd: join(desktopRoot, '../..'),
    stdio: 'inherit',
})

function detectHostTriple(): string {
    const out = execFileSync('rustc', ['-vV'], { encoding: 'utf8' })
    const match = /^host:\s+(\S+)/m.exec(out)
    if (!match) {
        throw Error('Unable to detect Rust host target triple via `rustc -vV`')
    }
    return match[1]
}

const BUN_TARGETS: Record<string, string> = {
    'aarch64-apple-darwin': 'bun-darwin-arm64',
    'x86_64-apple-darwin': 'bun-darwin-x64',
    'x86_64-pc-windows-msvc': 'bun-windows-x64',
    'x86_64-unknown-linux-gnu': 'bun-linux-x64',
    'aarch64-unknown-linux-gnu': 'bun-linux-arm64',
}

const hostTriple = detectHostTriple()
const triple = process.env.TAURI_ENV_TARGET_TRIPLE || hostTriple
const ext = triple.includes('windows') ? '.exe' : ''
const outfile = join(binDir, `feishu-bridge-sidecar-${triple}${ext}`)

mkdirSync(binDir, { recursive: true })

const args = ['build', '--compile', entry, '--outfile', outfile]
if (triple !== hostTriple && BUN_TARGETS[triple]) {
    args.push(`--target=${BUN_TARGETS[triple]}`)
}

console.log(`Compiling sidecar for ${triple} -> ${outfile}`)
execFileSync(process.execPath, args, {
    cwd: join(desktopRoot, '../..'),
    stdio: 'inherit',
})
if (!ext) {
    chmodSync(outfile, 0o755)
}
console.log(`Compiled sidecar successfully: ${outfile}`)
