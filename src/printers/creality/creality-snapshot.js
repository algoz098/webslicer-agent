/**
 * Captura de snapshots para impressoras Creality K2
 * Usa cliente WebRTC nativo (werift) para conexao direta
 */

import { createSnapshotCache } from '../../utils/snapshot-cache.js'
import { SNAPSHOT } from '../../config/constants.js'
import { cameraSemaphore } from '../../utils/semaphore.js'
import { captureK2Snapshot as captureK2SnapshotNative, disconnect as disconnectNative } from './k2-snapshot-native.js'
import { publishCameraFrame, isSocketConnected } from '../../services/backend-socket.js'

// Cache de snapshots K2
const k2Cache = createSnapshotCache('K2')

/**
 * Para a captura de snapshots de uma impressora
 * @param {Object} printer - Dados da impressora
 */
export function stopSnapshotCapture(printer) {
    if (printer.snapshotTimeoutId) {
        clearTimeout(printer.snapshotTimeoutId)
        printer.snapshotTimeoutId = null
    }
    disconnectNative(printer.host)
}

/**
 * Captura snapshot via WebRTC nativo (werift) com controle de concorrencia
 * @param {Object} printer - Dados da impressora
 * @returns {Promise<Buffer>}
 */
async function captureSnapshot(printer) {
    return cameraSemaphore.run(() => captureK2SnapshotNative(printer.host, {
        reuseConnection: true,
        timeout: 10000,
    }))
}

/**
 * Inicia captura automatica de snapshots para impressora K2
 * @param {Object} printer - Dados da impressora
 */
export async function startK2SnapshotCapture(printer) {
    stopSnapshotCapture(printer)

    // Verificar se a camera esta habilitada para esta impressora
    if (printer.camera === false) {
        console.log(`> Skipping snapshot capture for K2 printer ${printer.name}: camera disabled`)
        return
    }

    console.log(`> Starting automatic snapshot capture for K2 printer: ${printer.name}`)
    console.log(`> Usando WebRTC nativo (werift)`)

    const captureSnapshotLoop = async () => {
        if (!k2Cache.canCapture(printer.host, printer.name)) {
            return
        }

        if (printer.k2CapturePromise) {
            try {
                await printer.k2CapturePromise
            } catch {
                // Ignorar
            }
            if (printer.k2CapturePromise) {
                return
            }
        }

        const capturePromise = (async () => {
            try {
                const imageData = await captureSnapshot(printer)
                k2Cache.recordSuccess(printer.host, imageData, printer.name)

                // Publicar frame via Socket.io para subscribers
                const socketConnected = isSocketConnected()
                console.log(`[K2] Snapshot captured for ${printer.name}, socket connected: ${socketConnected}`)
                if (socketConnected) {
                    publishCameraFrame(printer.host, imageData, { printerName: printer.name }).catch(error => {
                        console.error(`[K2] Failed to publish frame for ${printer.name}:`, error.message)
                    })
                } else {
                    console.log(`[K2] Skipping publish - socket not connected`)
                }

                const failureInfo = k2Cache.getFailureInfo(printer.host)
                if (failureInfo.count > 0) {
                    console.log(`> K2 ${printer.name}: Snapshot capturado com sucesso apos ${failureInfo.count} falha(s)`)
                }
            } catch (error) {
                k2Cache.recordFailure(printer.host, printer.name, error)
            }
        })()

        printer.k2CapturePromise = capturePromise
        try {
            await capturePromise
        } finally {
            if (printer.k2CapturePromise === capturePromise) {
                printer.k2CapturePromise = null
            }
        }
    }

    const scheduleNextCapture = async () => {
        await captureSnapshotLoop()

        const failureInfo = k2Cache.getFailureInfo(printer.host)
        let nextInterval = SNAPSHOT.CAPTURE_INTERVAL_MS

        if (failureInfo.isInCooldown) {
            nextInterval = SNAPSHOT.CAPTURE_INTERVAL_COOLDOWN_MS
        } else if (failureInfo.count >= 1) {
            nextInterval = SNAPSHOT.CAPTURE_INTERVAL_FAILURE_MS
        }

        printer.snapshotTimeoutId = setTimeout(scheduleNextCapture, nextInterval)
    }

    scheduleNextCapture()
}

/**
 * Obtem snapshot do cache
 * @param {string} host - IP da impressora
 * @returns {Object|null}
 */
export function getK2Snapshot(host) {
    return k2Cache.get(host)
}

