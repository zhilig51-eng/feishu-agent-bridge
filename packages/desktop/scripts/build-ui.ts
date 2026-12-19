import { copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dir, '..')
const uiDir = join(root, 'ui')
const distDir = join(root, 'dist')

mkdirSync(distDir, { recursive: true })

const built = await Bun.build({
    entrypoints: [join(uiDir, 'app.ts')],
    outdir: distDir,
    target: 'browser',
    format: 'esm',
    minify: process.env.NODE_ENV === 'production',
    sourcemap: 'none',
})

if (!built.success) {
    for (const log of built.logs) {
        console.error(log)
    }
    process.exit(1)
}

copyFileSync(join(uiDir, 'index.html'), join(distDir, 'index.html'))
copyFileSync(join(uiDir, 'styles.css'), join(distDir, 'styles.css'))

console.log(`Built desktop UI -> ${distDir}`)
