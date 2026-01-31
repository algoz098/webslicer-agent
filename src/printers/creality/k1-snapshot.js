/**
 * Captura de snapshots para impressoras Creality K1/K1 Max
 * Usa endpoint MJPEG para captura de frames
 */

import http from 'http'
import { createSnapshotCache } from '../../utils/snapshot-cache.js'
import { SNAPSHOT } from '../../config/constants.js'
import { publishCameraFrame, isSocketConnected } from '../../services/backend-socket.js'

// Cache de snapshots K1
const k1Cache = createSnapshotCache('K1')

// HTTP Agent reutilizavel para conexoes K1
const k1HttpAgent = new http.Agent({
    keepAlive: true,
    maxSockets: 10,
    timeout: 10000,
})

/**
 * Captura snapshot da camera K1 via MJPEG endpoint
 * @param {string} host - IP da impressora
 * @param {number} timeout - Timeout em ms
 * @returns {Promise<Buffer>} - Buffer da imagem JPEG
 */
function captureK1Snapshot(host, timeout = 10000) {
    return new Promise((resolve, reject) => {
        const url = `http://${host}:8080/?action=snapshot&timestamp=${Date.now()}`

        const req = http.get(url, { agent: k1HttpAgent, timeout }, (res) => {
            if (res.statusCode !== 200) {
                reject(new Error(`HTTP ${res.statusCode}: ${res.statusMessage}`))
                return
            }

            const chunks = []
            res.on('data', chunk => chunks.push(chunk))
            res.on('end', () => {
                const buffer = Buffer.concat(chunks)

                // Verificar magic bytes JPEG (FFD8FF)
                if (buffer.length < 3 || buffer[0] !== 0xFF || buffer[1] !== 0xD8 || buffer[2] !== 0xFF) {
                    reject(new Error('Invalid JPEG data received'))
                    return
                }

                resolve(buffer)
            })
            res.on('error', reject)
        })

        req.on('timeout', () => {
            req.destroy()
            reject(new Error('Request timeout'))
        })

        req.on('error', reject)
    })
}

/**
 * Para a captura de snapshots de uma impressora K1
 * @param {Object} printer - Dados da impressora
 */
export function stopK1SnapshotCapture(printer) {
    if (printer.snapshotTimeoutId) {
        clearTimeout(printer.snapshotTimeoutId)
        printer.snapshotTimeoutId = null
    }
}

/**
 * Inicia captura automatica de snapshots para impressora K1
 * @param {Object} printer - Dados da impressora
 */
export function startK1SnapshotCapture(printer) {
    // Limpar timeout anterior
    stopK1SnapshotCapture(printer)

    // Verificar se a camera esta habilitada para esta impressora
    if (printer.camera === false) {
        console.log(`> Skipping snapshot capture for K1 printer ${printer.name}: camera disabled`)
        return
    }

    console.log(`> Starting automatic snapshot capture for K1 printer: ${printer.name}`)

    const captureSnapshot = async () => {
        if (!k1Cache.canCapture(printer.host, printer.name)) {
            return
        }

        try {
            const imageData = await captureK1Snapshot(printer.host)
            k1Cache.recordSuccess(printer.host, imageData, printer.name)

            // Publicar frame via Socket.io para subscribers
            const socketConnected = isSocketConnected()
            if (socketConnected) {
                publishCameraFrame(printer.host, imageData, { printerName: printer.name }).catch(error => {
                    console.error(`[K1] Failed to publish frame for ${printer.name}:`, error.message)
                })
            }
        } catch (error) {
            k1Cache.recordFailure(printer.host, printer.name, error)
        }
    }

    // Funcao recursiva para agendar proxima captura com intervalo dinamico
    const scheduleNextCapture = async () => {
        await captureSnapshot()

        const failureInfo = k1Cache.getFailureInfo(printer.host)
        let nextInterval = SNAPSHOT.CAPTURE_INTERVAL_MS

        if (failureInfo.isInCooldown) {
            nextInterval = SNAPSHOT.CAPTURE_INTERVAL_COOLDOWN_MS
        } else if (failureInfo.count >= 1) {
            nextInterval = SNAPSHOT.CAPTURE_INTERVAL_FAILURE_MS
        }

        printer.snapshotTimeoutId = setTimeout(scheduleNextCapture, nextInterval)
    }

    // Iniciar ciclo de capturas
    scheduleNextCapture()
}

/**
 * Obtem snapshot do cache
 * @param {string} host - IP da impressora
 * @returns {Object|null}
 */
export function getK1Snapshot(host) {
    return k1Cache.get(host)
}

