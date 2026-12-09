/**
 * Cliente Socket.io para comunicacao em tempo real com o backend
 * Suporta modo Agent (arcode3d-slicer: auth strategy 'agent' + print-jobs tunnel)
 * e modo Legacy (realtime-channels)
 */

import { io } from 'socket.io-client'
import { AGENT_VERSION, API_CONFIG } from '../config/constants.js'
import { isAgentMode, remoteApi } from './remote-api.js'

let socket = null
let isConnected = false
let systemToken = null
let reconnectAttempts = 0
const MAX_RECONNECT_ATTEMPTS = 10
const RECONNECT_DELAY_MS = 5000

const handlers = {
    onPrintJobCreated: null,
    onPrintersChanged: null,
}

export function registerSocketHandlers(nextHandlers = {}) {
    if (nextHandlers.onPrintJobCreated !== undefined) {
        handlers.onPrintJobCreated = nextHandlers.onPrintJobCreated
    }
    if (nextHandlers.onPrintersChanged !== undefined) {
        handlers.onPrintersChanged = nextHandlers.onPrintersChanged
    }
}

/**
 * Inicializa a conexao Socket.io com o backend
 * @param {string} token - Token de autenticacao (agent key ou legacy systemToken)
 * @param {Object} agentMeta - Metadados opcionais do agente ({ agentId, localUrl, version })
 */
export async function initializeSocket(token, agentMeta = {}) {
    if (socket) {
        console.log('[Socket] Already initialized, skipping...')
        return
    }

    systemToken = token
    const host = API_CONFIG.HOST

    console.log(`[Socket] Connecting to ${host}...`)

    socket = io(host, {
        transports: ['websocket'],
        reconnection: true,
        reconnectionAttempts: MAX_RECONNECT_ATTEMPTS,
        reconnectionDelay: RECONNECT_DELAY_MS,
        reconnectionDelayMax: 30000,
    })

    const authenticateAgentSocket = () => {
        if (!isAgentMode()) return
        socket.emit('create', 'authentication', {
            strategy: 'agent',
            token: systemToken,
        }, async (error, authRes) => {
            if (error) {
                console.error('[Socket] Agent authentication failed:', error.message || error)
                return
            }
            const agentId = authRes?.authentication?.agentId ?? agentMeta.agentId
            console.log(`[Socket] Authenticated as printer agent (id=${agentId})`)
            if (agentId) {
                await remoteApi('PATCH', `printer-agents/${agentId}`, null, {
                    is_online: true,
                    local_url: agentMeta.localUrl || null,
                    agent_version: agentMeta.version || AGENT_VERSION,
                    last_seen_at: new Date().toISOString(),
                }).catch((err) => {
                    console.warn('[Socket] Could not update agent metadata:', err.message)
                })
            }
        })
    }

    socket.on('connect', () => {
        isConnected = true
        reconnectAttempts = 0
        console.log(`[Socket] Connected to ${host} (id: ${socket.id})`)
        authenticateAgentSocket()
    })

    socket.on('disconnect', (reason) => {
        isConnected = false
        console.log(`[Socket] Disconnected: ${reason}`)
    })

    socket.on('connect_error', (error) => {
        isConnected = false
        reconnectAttempts++
        console.error(`[Socket] Connection error (${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}):`, error.message)
    })

    socket.on('print-jobs created', (job) => {
        if (typeof handlers.onPrintJobCreated === 'function') {
            Promise.resolve(handlers.onPrintJobCreated(job)).catch((err) => {
                console.error('[Socket] Error handling print-jobs created:', err)
            })
        }
    })

    for (const evt of ['printers created', 'printers patched', 'printers removed']) {
        socket.on(evt, (printer) => {
            if (typeof handlers.onPrintersChanged === 'function') {
                Promise.resolve(handlers.onPrintersChanged(evt, printer)).catch((err) => {
                    console.error(`[Socket] Error handling ${evt}:`, err)
                })
            }
        })
    }

    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            if (!isConnected) {
                reject(new Error('Socket connection timeout'))
            }
        }, 15000)

        socket.once('connect', () => {
            clearTimeout(timeout)
            resolve()
        })

        socket.once('connect_error', (error) => {
            clearTimeout(timeout)
            reject(error)
        })
    })
}

export function isSocketConnected() {
    return isConnected && socket?.connected
}

export async function publishToChannel(channel, event, data) {
    if (!isConnected || !socket) {
        throw new Error('Socket not connected')
    }
    if (isAgentMode()) {
        // In new arcode3d-slicer backend, telemetry is synced via PATCH /printers/:id
        return { skipped: true }
    }

    return new Promise((resolve, reject) => {
        socket.emit('create', 'realtime-channels', {
            channel,
            event,
            data,
            token: systemToken,
        }, (error, result) => {
            if (error) {
                reject(error)
            } else {
                resolve(result)
            }
        })
    })
}

export async function publishCameraFrame(printerHost, frameData, metadata = {}) {
    if (isAgentMode()) return { skipped: true }
    const base64Data = Buffer.isBuffer(frameData)
        ? frameData.toString('base64')
        : frameData

    return publishToChannel(`camera:${printerHost}`, 'frame', {
        frame: base64Data,
        timestamp: Date.now(),
        ...metadata,
    })
}

export async function publishCameraError(printerHost, errorInfo = {}) {
    if (isAgentMode()) return { skipped: true }
    if (!isConnected || !socket) return { skipped: true }

    return publishToChannel(`camera:${printerHost}`, 'error', {
        error: errorInfo.message || 'Camera unavailable',
        code: errorInfo.code || 'CAMERA_UNAVAILABLE',
        printerOnline: errorInfo.printerOnline ?? null,
        timestamp: Date.now(),
        ...errorInfo,
    })
}

export async function publishPrinterStatus(printerId, status) {
    if (isAgentMode()) return { skipped: true }
    return publishToChannel(`printer:${printerId}:status`, 'update', {
        ...status,
        timestamp: Date.now(),
    })
}

export function disconnectSocket() {
    if (socket) {
        socket.disconnect()
        socket = null
        isConnected = false
        console.log('[Socket] Disconnected')
    }
}
