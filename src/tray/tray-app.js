import zlib from 'node:zlib'

/**
 * Generates a 32x32 PNG icon (WebSlicer orange badge #E07B34 with white 3D cube center)
 * encoded as base64 for systray2 without external image asset dependencies.
 */
function buildTrayIconBase64() {
    const w = 32
    const h = 32
    const raw = Buffer.alloc((w * 4 + 1) * h)

    for (let y = 0; y < h; y++) {
        const rowStart = y * (w * 4 + 1)
        raw[rowStart] = 0 // PNG filter type 0
        for (let x = 0; x < w; x++) {
            const px = rowStart + 1 + x * 4
            const dx = x - 15.5
            const dy = y - 15.5
            const dist = Math.hypot(dx, dy)

            if (dist > 14.5) {
                raw[px] = 0; raw[px + 1] = 0; raw[px + 2] = 0; raw[px + 3] = 0
                continue
            }

            // Inner white nozzle/cube glyph
            const inCube = Math.abs(dx) <= 5.5 && Math.abs(dy) <= 5.5
            const inNozzleTip = dy >= 5.5 && dy <= 9.5 && Math.abs(dx) <= (9.5 - dy)
            if (inCube || inNozzleTip) {
                raw[px] = 255; raw[px + 1] = 255; raw[px + 2] = 255; raw[px + 3] = 255
            } else {
                // WebSlicer #E07B34
                raw[px] = 0xe0; raw[px + 1] = 0x7b; raw[px + 2] = 0x34; raw[px + 3] = 255
            }
        }
    }

    function crc32(buf) {
        let crc = 0xffffffff
        for (let i = 0; i < buf.length; i++) {
            crc ^= buf[i]
            for (let j = 0; j < 8; j++) {
                crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
            }
        }
        return (crc ^ 0xffffffff) >>> 0
    }

    function chunk(type, data) {
        const typeBuf = Buffer.from(type, 'ascii')
        const lenBuf = Buffer.alloc(4)
        lenBuf.writeUInt32BE(data.length, 0)
        const crcBuf = Buffer.alloc(4)
        crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
        return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
    }

    const ihdr = Buffer.alloc(13)
    ihdr.writeUInt32BE(w, 0)
    ihdr.writeUInt32BE(h, 4)
    ihdr[8] = 8 // bit depth
    ihdr[9] = 6 // RGBA

    const png = Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk('IHDR', ihdr),
        chunk('IDAT', zlib.deflateSync(raw)),
        chunk('IEND', Buffer.alloc(0)),
    ])

    return png.toString('base64')
}

export function canStartTray() {
    if (process.env.HEADLESS === 'true' || process.argv.includes('--no-tray')) return false
    if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
        return false
    }
    return true
}

export async function createTrayController({
    port = 31337,
    onLogin,
    onLogout,
    onOpenWeb,
    onOpenMonitor,
    onOpenFilaments,
    onQuit,
} = {}) {
    if (!canStartTray()) {
        return {
            enabled: false,
            updateStatus: () => {},
            destroy: async () => {},
        }
    }

    let systray = null
    let currentState = {
        authenticated: false,
        userEmail: '',
        printersCount: 0,
        onlinePrintersCount: 0,
    }

    try {
        const mod = await import('systray2')
        const SysTray = mod.default?.default || mod.default || mod
        // Ensure tray binary is executable on macOS/Linux
        try {
            const fs = await import("node:fs")
            const path = await import("node:path")
            const { createRequire } = await import("node:module")
            const req = createRequire(import.meta.url)
            const binDir = path.join(path.dirname(req.resolve("systray2")), "traybin")
            for (const f of fs.readdirSync(binDir)) {
                fs.chmodSync(path.join(binDir, f), 0o755)
            }
        } catch {}
        const separator = SysTray.separator || { title: '<SEPARATOR>', tooltip: '', enabled: true }
        const iconBase64 = buildTrayIconBase64()

        const statusItem = {
            title: '○ Desconectado (Modo Local)',
            tooltip: 'Status da conta WebSlicer',
            enabled: false,
        }
        const loginItem = {
            title: 'Entrar com Navegador (OAuth)...',
            tooltip: 'Abrir navegador para conectar sua conta WebSlicer',
            enabled: true,
        }
        const logoutItem = {
            title: 'Desconectar Conta',
            tooltip: 'Remover credenciais locais do agente',
            enabled: false,
            hidden: true,
        }
        const printersItem = {
            title: 'Impressoras: 0 configuradas',
            tooltip: 'Resumo de impressoras conectadas',
            enabled: false,
        }
        const openWebItem = {
            title: 'Gerenciar Impressoras no Navegador',
            tooltip: 'Abrir página /printers no WebSlicer',
            enabled: true,
        }
        const openMonitorItem = {
            title: 'Monitor de Detecção (Câmeras)...',
            tooltip: 'Abrir micro-interface de detecção de espagueti',
            enabled: true,
        }
        const openFilamentsItem = {
            title: 'Configurar Filamentos...',
            tooltip: 'Modificar cores e tipos de filamento das impressoras',
            enabled: true,
        }
        const localUrlItem = {
            title: `Ponte Local: http://127.0.0.1:${port}`,
            tooltip: 'Endpoint loopback para o WebSlicer',
            enabled: false,
        }
        const quitItem = {
            title: 'Sair do WebSlicer Agent',
            tooltip: 'Encerrar serviço local',
            enabled: true,
        }

        // seq_id mapping matches array order passed to SysTray
        const SEQ_STATUS = 0
        const SEQ_LOGIN = 1
        const SEQ_LOGOUT = 2
        // seq 3 is separator
        const SEQ_PRINTERS = 4
        const SEQ_OPEN_WEB = 5
        const SEQ_OPEN_MONITOR = 6
        const SEQ_OPEN_FILAMENTS = 7
        const SEQ_LOCAL_URL = 8
        // seq 9 is separator
        const SEQ_QUIT = 10

        systray = new SysTray({
            menu: {
                icon: iconBase64,
                title: '',
                tooltip: 'WebSlicer Agent',
                items: [
                    statusItem,
                    loginItem,
                    logoutItem,
                    separator,
                    printersItem,
                    openWebItem,
                    openMonitorItem,
                    openFilamentsItem,
                    localUrlItem,
                    separator,
                    quitItem,
                ],
            },
            debug: false,
            copyDir: false,
        })

        await systray.ready()

        systray.onError((err) => {
            console.warn('[Tray] System tray error (continuing headless):', err?.message || err)
        })

        systray.onClick(async (action) => {
            const seq = action?.seq_id
            if (seq === SEQ_LOGIN) {
                if (typeof onLogin === 'function') await onLogin()
            } else if (seq === SEQ_LOGOUT) {
                if (typeof onLogout === 'function') await onLogout()
            } else if (seq === SEQ_OPEN_WEB) {
                if (typeof onOpenWeb === 'function') await onOpenWeb()
            } else if (seq === SEQ_OPEN_MONITOR) {
                if (typeof onOpenMonitor === 'function') await onOpenMonitor()
            } else if (seq === SEQ_OPEN_FILAMENTS) {
                if (typeof onOpenFilaments === 'function') await onOpenFilaments()
            } else if (seq === SEQ_QUIT) {
                if (typeof onQuit === 'function') await onQuit()
            }
        })

        const updateStatus = (next = {}) => {
            currentState = { ...currentState, ...next }
            if (!systray || systray.killed) return

            const statusTitle = currentState.authenticated
                ? `● Conectado: ${currentState.userEmail || 'WebSlicer'}`
                : '○ Desconectado (Modo Local)'

            const loginTitle = currentState.authenticated
                ? 'Trocar Conta no Navegador (OAuth)...'
                : 'Entrar com Navegador (OAuth)...'

            const printersTitle = `Impressoras: ${currentState.onlinePrintersCount}/${currentState.printersCount} online`

            void systray.sendAction({
                type: 'update-item',
                seq_id: SEQ_STATUS,
                item: { ...statusItem, title: statusTitle },
            })
            void systray.sendAction({
                type: 'update-item',
                seq_id: SEQ_LOGIN,
                item: { ...loginItem, title: loginTitle },
            })
            void systray.sendAction({
                type: 'update-item',
                seq_id: SEQ_LOGOUT,
                item: {
                    ...logoutItem,
                    enabled: Boolean(currentState.authenticated),
                    hidden: !currentState.authenticated,
                },
            })
            void systray.sendAction({
                type: 'update-item',
                seq_id: SEQ_PRINTERS,
                item: { ...printersItem, title: printersTitle },
            })
        }

        const destroy = async () => {
            if (systray && !systray.killed) {
                await systray.kill(false).catch(() => {})
            }
        }

        console.log('> System tray initialized')
        return { enabled: true, updateStatus, destroy }
    } catch (error) {
        console.warn('[Tray] Could not start system tray (continuing headless):', error?.message || error)
        return {
            enabled: false,
            updateStatus: () => {},
            destroy: async () => {},
        }
    }
}
