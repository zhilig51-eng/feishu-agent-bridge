// Optional terminal QR renderer with graceful fallback to a clean confirmation box.
// Keeps the monorepo zero-dependency out of the box; if `qrcode-terminal` is installed,
// it renders a compact Unicode QR code directly in the terminal.

export async function renderTerminalQr(url: string): Promise<string> {
    try {
        const modName = 'qrcode-terminal'
        const qr = (await import(modName)) as {
            default?: {
                generate?: (
                    text: string,
                    opts: { small: boolean },
                    cb: (out: string) => void,
                ) => void
            }
            generate?: (
                text: string,
                opts: { small: boolean },
                cb: (out: string) => void,
            ) => void
        }
        const gen = qr.default?.generate || qr.generate
        if (typeof gen === 'function') {
            return await new Promise<string>((resolve) => {
                gen(url, { small: true }, (output) => resolve(output))
            })
        }
    } catch {
        // Optional dependency not installed; fall through to URL-only banner.
    }
    return ''
}
