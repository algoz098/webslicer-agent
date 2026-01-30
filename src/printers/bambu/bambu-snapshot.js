/**
 * Captura de snapshots para impressoras Bambu Lab
 */

import { captureBambuSnapshot } from '../../bambu-camera.js'
import { createSnapshotCache } from '../../utils/snapshot-cache.js'
import { SNAPSHOT } from '../../config/constants.js'
import { publishCameraFrame, isSocketConnected } from '../../services/backend-socket.js'

// Cache de snapshots Bambu
const bambuCache = createSnapshotCache('Bambu')

/**
 * Para a captura de snapshots de uma impressora
 * @param {Object} printer - Dados da impressora
 */
export function stopSnapshotCapture(printer) {
    if (printer.snapshotTimeoutId) {
        clearTimeout(printer.snapshotTimeoutId)
        printer.snapshotTimeoutId = null
    }
}

/**
 * Inicia captura automatica de snapshots para impressora Bambu
 * @param {Object} printer - Dados da impressora
 */
export function startBambuSnapshotCapture(printer) {
    // Limpar timeout anterior
    stopSnapshotCapture(printer)

    // Verificar se a camera esta habilitada para esta impressora
    if (printer.camera === false) {
        console.log(`> Skipping snapshot capture for Bambu printer ${printer.name}: camera disabled`)
        return
    }

    console.log(`> Starting automatic snapshot capture for Bambu printer: ${printer.name}`)

    const captureSnapshot = async () => {
        if (!bambuCache.canCapture(printer.host, printer.name)) {
            return
        }

        try {
            const imageData = await captureBambuSnapshot(printer.host, printer.accessCode)
            bambuCache.recordSuccess(printer.host, imageData, printer.name)

            // Publicar frame via Socket.io para subscribers
            const socketConnected = isSocketConnected()
            console.log(`[Bambu] Snapshot captured for ${printer.name}, socket connected: ${socketConnected}`)
            if (socketConnected) {
                publishCameraFrame(printer.host, imageData, { printerName: printer.name }).catch(error => {
                    console.error(`[Bambu] Failed to publish frame for ${printer.name}:`, error.message)
                })
            } else {
                console.log(`[Bambu] Skipping publish - socket not connected`)
            }
        } catch (error) {
            bambuCache.recordFailure(printer.host, printer.name, error)
        }
    }

    // Funcao recursiva para agendar proxima captura com intervalo dinamico
    const scheduleNextCapture = async () => {
        await captureSnapshot()

        const failureInfo = bambuCache.getFailureInfo(printer.host)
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
export function getBambuSnapshot(host) {
    return bambuCache.get(host)
}

