/**
 * Ponto de entrada da aplicacao
 * Bootstrap, OAuth loopback login e System Tray
 */

import os from 'node:os'
import {
    AGENT_VERSION,
    API_CONFIG,
    DEFAULT_API_URL,
    DEFAULT_WEBSLICER_URL,
    applyRuntimeAgentCredentials,
    resolveServerUrl,
} from './config/constants.js'
import { loadConfiguration, fetchPrintersData, resetRemoteToken } from './services/remote-api.js'
import {
    getPrinters,
    initializePrinters,
    reloadPrinters,
    startPrinterSync,
    stopPrinterSync,
    disconnectAllPrinters,
} from './services/printer-manager.js'
import { createServer } from './api/server.js'
import { destroyAllAgents } from './utils/http-agents.js'
import { initializeSocket, disconnectSocket, registerSocketHandlers } from './services/backend-socket.js'
import { handleRemotePrintJob } from './services/job-runner.js'
import { clearAgentAuth, readAgentConfig } from './services/agent-config.js'
import { openBrowserUrl, startBrowserOAuthLogin } from './services/oauth-login.js'
import { createTrayController } from './tray/tray-app.js'
import { spaghettiDetector } from './services/spaghetti-detector.js'

let tray = null
let trayStatusInterval = null
let server = null

function refreshTraySummary() {
    if (!tray) return
    const saved = readAgentConfig()
    const printers = getPrinters() || []
    const onlinePrintersCount = printers.filter((p) => p?.state?.online).length
    const authenticated = Boolean(API_CONFIG.AGENT_KEY || API_CONFIG.PASSWORD)
    tray.updateStatus({
        authenticated,
        userEmail: saved?.userEmail || (API_CONFIG.AGENT_KEY ? 'Agent Key' : ''),
        printersCount: printers.length,
        onlinePrintersCount,
    })
}

async function teardownRemoteConnections() {
    stopPrinterSync()
    disconnectAllPrinters()
    disconnectSocket()
}

function hasPrinterConfigChanged(currentPrinters, nextPrinters) {
    if (!Array.isArray(currentPrinters) || !Array.isArray(nextPrinters)) return true
    if (currentPrinters.length !== nextPrinters.length) return true

    const byId = new Map(currentPrinters.map((p) => [String(p.id ?? p._id), p]))
    for (const next of nextPrinters) {
        const cur = byId.get(String(next.id ?? next._id))
        if (!cur) return true
        if (cur.host !== next.host) return true
        if (cur.type !== next.type) return true
        if ((cur.port ?? null) !== (next.port ?? null)) return true
        if ((cur.accessCode ?? null) !== (next.accessCode ?? null)) return true
        if ((cur.apiKey ?? null) !== (next.apiKey ?? null)) return true
        if (next.serial && cur.serial && cur.serial !== next.serial) return true
    }
    return false
}

async function connectRemoteSession(config) {
    await teardownRemoteConnections()

    if (config.mode === 'local') {
        server?.updateAuthState({ token: config.token, mode: 'local' })
        refreshTraySummary()
        return
    }

    server?.updateAuthState({ token: config.token, mode: config.mode })

    registerSocketHandlers({
        onPrintJobCreated: (job) => handleRemotePrintJob(job),
        onPrintersChanged: async (evt) => {
            try {
                const updated = await fetchPrintersData()
                if (evt === 'printers patched' && !hasPrinterConfigChanged(getPrinters(), updated)) {
                    return
                }
                await reloadPrinters(updated)
                refreshTraySummary()
            } catch (err) {
                console.warn('> Failed to reload printers:', err.message)
            }
        },
    })

    try {
        await initializeSocket(config.token, {
            agentId: config.agent?.id,
            localUrl: `http://127.0.0.1:${config.port}`,
            version: AGENT_VERSION,
        })
        console.log('> Socket.io connection established')
    } catch (error) {
        console.error('> Failed to initialize Socket.io:', error.message)
        console.log('> Continuing without real-time updates...')
    }

    await initializePrinters(config.printers)
    startPrinterSync()
    refreshTraySummary()
}

async function main() {
    console.log('> Starting WebSlicer Agent...')

    const config = await loadConfiguration()
    console.log(`> Mode: ${config.mode} | Loaded ${config.printers.length} printers`)

    server = createServer({
        token: config.token,
        port: config.port,
        slicerUrl: config.slicerUrl,
        mode: config.mode,
        onOAuthAuthorized: async (saved) => {
            applyRuntimeAgentCredentials({
                apiUrl: saved.apiUrl,
                webslicerUrl: saved.webslicerUrl,
                agentKey: saved.agentKey,
            })
            resetRemoteToken(saved.agentKey)
            const nextConfig = await loadConfiguration()
            await connectRemoteSession(nextConfig)
        },
    })

    try {
        await server.start()
    } catch (error) {
        if (error?.code === 'EADDRINUSE') {
            console.log(`> WebSlicer Agent already running on port ${config.port}; opening monitor.`)
            openBrowserUrl(`http://127.0.0.1:${config.port}/monitor`)
            process.exit(0)
        }
        throw error
    }
    await connectRemoteSession(config)
    void spaghettiDetector.start()

    const triggerOAuthLogin = () => {
        const saved = readAgentConfig()
        const session = startBrowserOAuthLogin({
            port: config.port,
            apiUrl: resolveServerUrl(
                process.env.WEBSLICER_API_URL || process.env.ARCODE_API_URL || saved?.apiUrl || API_CONFIG.HOST,
                DEFAULT_API_URL
            ),
            webslicerUrl: resolveServerUrl(
                process.env.WEBSLICER_URL || process.env.ARCODE_WEBSLICER_URL || saved?.webslicerUrl || API_CONFIG.WEBSLICER_URL,
                DEFAULT_WEBSLICER_URL
            ),
            agentName: saved?.agentName || os.hostname(),
        })
        console.log(`> OAuth login URL: ${session.authorizeUrl}`)
    }

    tray = await createTrayController({
        port: config.port,
        onLogin: triggerOAuthLogin,
        onLogout: async () => {
            clearAgentAuth()
            applyRuntimeAgentCredentials({ agentKey: '' })
            resetRemoteToken('')
            await teardownRemoteConnections()
            await reloadPrinters([])
            server?.updateAuthState({ token: '', mode: 'local' })
            refreshTraySummary()
        },
        onOpenWeb: () => {
            const saved = readAgentConfig()
            const webBase = resolveServerUrl(
                process.env.WEBSLICER_URL || process.env.ARCODE_WEBSLICER_URL || saved?.webslicerUrl || API_CONFIG.WEBSLICER_URL,
                DEFAULT_WEBSLICER_URL
            ).replace(/\/+$/, '')
            openBrowserUrl(`${webBase}/printers`)
        },
        onOpenMonitor: () => {
            openBrowserUrl(`http://127.0.0.1:${config.port}/monitor`)
        },
        onOpenFilaments: () => {
            openBrowserUrl(`http://127.0.0.1:${config.port}/monitor#filaments`)
        },
        onQuit: () => gracefulShutdown(),
    })

    refreshTraySummary()
    trayStatusInterval = setInterval(refreshTraySummary, 5000)

    if (process.argv.includes('--login')) {
        triggerOAuthLogin()
    }

    console.log('> Application ready.')
}

main().catch((error) => {
    console.error('> Fatal error:', error)
    process.exit(1)
})

process.on('uncaughtException', (error) => {
    console.error('Unhandled Exception:', error)
})

process.on('unhandledRejection', (reason, promise) => {
    console.error('Unhandled Rejection at:', promise, 'reason:', reason)
})

async function gracefulShutdown() {
    console.log('> Shutting down gracefully...')
    if (trayStatusInterval) clearInterval(trayStatusInterval)
    spaghettiDetector.stop()
    await teardownRemoteConnections()
    if (tray) await tray.destroy().catch(() => {})
    destroyAllAgents()
    process.exit(0)
}

process.on('SIGTERM', () => { void gracefulShutdown() })
process.on('SIGINT', () => { void gracefulShutdown() })
