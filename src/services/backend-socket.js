/**
 * Cliente Socket.io para comunicacao em tempo real com o backend
 * Gerencia conexao, autenticacao e publicacao de eventos em canais
 */

import { io } from 'socket.io-client'
import { API_CONFIG } from '../config/constants.js'

let socket = null
let isConnected = false
let systemToken = null
let reconnectAttempts = 0
const MAX_RECONNECT_ATTEMPTS = 10
const RECONNECT_DELAY_MS = 5000

/**
 * Inicializa a conexao Socket.io com o backend
 * @param {string} token - Token de autenticacao (remotePrinterSystemToken)
 * @returns {Promise<void>}
 */
export async function initializeSocket(token) {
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
        timeout: 10000,
        // Enviar token no handshake para autenticacao futura
        auth: {
            token: systemToken
        }
    })

    // Event handlers
    socket.on('connect', () => {
        isConnected = true
        reconnectAttempts = 0
        console.log('[Socket] Connected to backend')
    })

    socket.on('disconnect', (reason) => {
        isConnected = false
        console.log(`[Socket] Disconnected: ${reason}`)
    })

    socket.on('connect_error', (error) => {
        reconnectAttempts++
        console.error(`[Socket] Connection error (attempt ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}):`, error.message)
    })

    socket.on('error', (error) => {
        console.error('[Socket] Error:', error)
    })

    // Aguardar conexao inicial
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            reject(new Error('Socket connection timeout'))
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

/**
 * Verifica se o socket esta conectado
 * @returns {boolean}
 */
export function isSocketConnected() {
    return isConnected && socket?.connected
}

/**
 * Publica um evento em um canal via servico REST
 * @param {string} channel - Nome do canal (ex: 'camera:192.168.1.100')
 * @param {string} event - Nome do evento (ex: 'frame')
 * @param {any} data - Dados do evento
 * @returns {Promise<Object>} - Resultado da publicacao
 */
export async function publishToChannel(channel, event, data) {
    if (!socket || !isConnected) {
        console.warn(`[Socket] Cannot publish to ${channel}: not connected`)
        throw new Error('Socket not connected')
    }

    console.log(`[Socket] Publishing to channel: ${channel}, event: ${event}`)

    // Usar o servico realtime-channels via Socket.io
    return new Promise((resolve, reject) => {
        socket.emit('create', 'realtime-channels', {
            channel,
            event,
            data,
            token: systemToken
        }, (error, result) => {
            if (error) {
                console.error(`[Socket] Publish error for ${channel}:`, error)
                reject(error)
            } else {
                console.log(`[Socket] Published to ${channel}: ${result?.subscribers || 0} subscribers`)
                resolve(result)
            }
        })
    })
}

/**
 * Publica um frame de camera
 * @param {string} printerHost - IP da impressora
 * @param {Buffer|string} frameData - Dados do frame (Buffer ou base64)
 * @param {Object} metadata - Metadados adicionais
 * @returns {Promise<Object>}
 */
export async function publishCameraFrame(printerHost, frameData, metadata = {}) {
    // Converter Buffer para base64 se necessario
    const base64Data = Buffer.isBuffer(frameData)
        ? frameData.toString('base64')
        : frameData

    const frameSize = base64Data.length
    console.log(`[Socket] Publishing camera frame for ${printerHost} (${Math.round(frameSize / 1024)}KB)`)

    return publishToChannel(`camera:${printerHost}`, 'frame', {
        frame: base64Data,
        timestamp: Date.now(),
        ...metadata
    })
}

/**
 * Publica status da impressora
 * @param {string} printerId - ID da impressora
 * @param {Object} status - Status da impressora
 * @returns {Promise<Object>}
 */
export async function publishPrinterStatus(printerId, status) {
    return publishToChannel(`printer:${printerId}:status`, 'update', {
        ...status,
        timestamp: Date.now()
    })
}

/**
 * Desconecta o socket
 */
export function disconnectSocket() {
    if (socket) {
        socket.disconnect()
        socket = null
        isConnected = false
        console.log('[Socket] Disconnected')
    }
}

