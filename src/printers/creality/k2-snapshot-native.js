/**
 * Captura de snapshots nativa para Creality K2
 * Integra cliente WebRTC e decoder de frames
 * Substitui a dependencia do go2rtc
 */

import { K2WebRTCClient } from './k2-webrtc-client.js'
import { K2FrameDecoder } from './k2-frame-decoder.js'

// Timeout para esperar um keyframe completo (IDR)
const KEYFRAME_WAIT_TIMEOUT_MS = 5000
// Intervalo de polling para verificar keyframe
const KEYFRAME_POLL_INTERVAL_MS = 50
// Tempo minimo de conexao antes de capturar (para estabilizar)
const CONNECTION_STABILIZE_MS = 500

// Cache de conexoes ativas para reutilizacao
const activeConnections = new Map()

// Decoder compartilhado
const decoder = new K2FrameDecoder()

/**
 * Captura um snapshot da camera K2 via WebRTC nativo
 * @param {string} ip - IP da impressora K2
 * @param {Object} options - Opcoes de captura
 * @param {boolean} options.reuseConnection - Reutilizar conexao existente (default: true)
 * @param {number} options.timeout - Timeout em ms (default: 10000)
 * @returns {Promise<Buffer>} Buffer com imagem JPEG
 */
export async function captureK2Snapshot(ip, options = {}) {
    const {
        reuseConnection = true,
        timeout = 10000,
    } = options

    let client = null
    let shouldDisconnect = false

    try {
        // Verificar se ja existe conexao ativa
        if (reuseConnection && activeConnections.has(ip)) {
            client = activeConnections.get(ip)
            if (!client.isConnected()) {
                // Conexao inativa, remover e criar nova
                client.disconnect()
                activeConnections.delete(ip)
                client = null
            }
        }

        // Criar nova conexao se necessario
        if (!client) {
            client = new K2WebRTCClient(ip)
            await client.connect()

            if (reuseConnection) {
                activeConnections.set(ip, client)
            } else {
                shouldDisconnect = true
            }

            // Aguardar conexao estabilizar
            await sleep(CONNECTION_STABILIZE_MS)
        }

        // Coletar NAL units ate formar um frame completo
        const nalUnits = await collectKeyframe(client, timeout)

        // Decodificar para JPEG
        const jpegBuffer = await decoder.decodeRtpPayloads(nalUnits)

        console.log(`> K2 Snapshot: Capturado ${jpegBuffer.length} bytes de ${ip}`)
        return jpegBuffer
    } finally {
        if (shouldDisconnect && client) {
            client.disconnect()
        }
    }
}

/**
 * Coleta NAL units ate formar um keyframe completo
 * @param {K2WebRTCClient} client - Cliente WebRTC
 * @param {number} timeout - Timeout em ms
 * @returns {Promise<Buffer[]>} Array de NAL units
 */
async function collectKeyframe(client, timeout) {
    return new Promise((resolve, reject) => {
        const nalUnits = []
        let hasKeyframe = false
        let frameComplete = false
        const startTime = Date.now()

        const checkTimeout = () => {
            if (Date.now() - startTime > timeout) {
                client.onFrame = null
                reject(new Error('Timeout waiting for keyframe'))
                return true
            }
            return false
        }

        // Handler para receber frames
        client.onFrame = (payload, timestamp) => {
            if (checkTimeout()) return
            if (frameComplete) return

            nalUnits.push(payload)

            // Verificar se e um IDR frame (keyframe)
            if (payload.length > 0) {
                const nalType = payload[0] & 0x1f
                if (nalType === 5) { // IDR
                    hasKeyframe = true
                }
            }

            // Se ja temos keyframe e recebemos packets suficientes
            // assumir que o frame esta completo
            if (hasKeyframe && nalUnits.length >= 10) {
                frameComplete = true
                client.onFrame = null
                resolve([...nalUnits])
            }
        }

        // Fallback timeout
        setTimeout(() => {
            if (!frameComplete) {
                client.onFrame = null
                if (nalUnits.length > 0) {
                    resolve([...nalUnits])
                } else {
                    reject(new Error('No frames received'))
                }
            }
        }, timeout)
    })
}

/**
 * Desconecta todas as conexoes ativas
 */
export function disconnectAll() {
    for (const [ip, client] of activeConnections) {
        client.disconnect()
    }
    activeConnections.clear()
    decoder.cleanup()
}

/**
 * Desconecta uma conexao especifica
 * @param {string} ip - IP da impressora
 */
export function disconnect(ip) {
    if (activeConnections.has(ip)) {
        activeConnections.get(ip).disconnect()
        activeConnections.delete(ip)
    }
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms))
}

export default { captureK2Snapshot, disconnect, disconnectAll }

