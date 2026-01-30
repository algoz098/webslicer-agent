/**
 * Gerenciador de snapshots para impressoras Anycubic
 * Captura frames da camera via Cloud API
 */

import { createAnycubicCloudClient } from './anycubic-cloud-client.js'
import { SNAPSHOT } from '../../config/constants.js'

// Cache de snapshots por printerId
const snapshots = new Map()

// Intervalos de captura ativos
const captureIntervals = new Map()

/**
 * Obtem snapshot atual de uma impressora
 * @param {string} printerId - ID da impressora Anycubic
 * @returns {Object|null} Dados do snapshot ou null
 */
export function getAnycubicSnapshot(printerId) {
    return snapshots.get(printerId) || null
}

/**
 * Captura snapshot da camera via Cloud
 * @param {Object} printer - Dados da impressora
 */
async function captureSnapshot(printer) {
    const meta = printer.meta || {}
    if (!meta.anycubicToken || !meta.anycubicPrinterId) {
        return
    }

    try {
        const client = createAnycubicCloudClient(meta.anycubicToken)
        const response = await client.getVideoUrl(meta.anycubicPrinterId)

        if (response?.data?.url) {
            snapshots.set(meta.anycubicPrinterId, {
                url: response.data.url,
                timestamp: Date.now(),
                type: 'stream', // Anycubic retorna URL de stream, nao imagem
            })
        }
    } catch (error) {
        console.error(`Failed to get Anycubic snapshot for ${printer.name}:`, error.message)
    }
}

/**
 * Inicia captura periodica de snapshots
 * @param {Object} printer - Dados da impressora
 */
export function startAnycubicSnapshotCapture(printer) {
    const meta = printer.meta || {}
    if (!meta.anycubicPrinterId) {
        return
    }

    // Limpar intervalo anterior
    stopAnycubicSnapshotCapture(printer)

    // Verificar se a camera esta habilitada para esta impressora
    if (printer.camera === false) {
        console.log(`> Skipping snapshot capture for Anycubic printer ${printer.name}: camera disabled`)
        return
    }

    // Captura inicial
    captureSnapshot(printer)

    // Iniciar captura periodica
    const intervalId = setInterval(
        () => captureSnapshot(printer),
        SNAPSHOT.CAPTURE_INTERVAL_MS * 30 // 60s para Anycubic (limite da API)
    )

    captureIntervals.set(meta.anycubicPrinterId, intervalId)
}

/**
 * Para captura de snapshots
 * @param {Object} printer - Dados da impressora
 */
export function stopAnycubicSnapshotCapture(printer) {
    const meta = printer.meta || {}
    if (!meta.anycubicPrinterId) {
        return
    }

    const intervalId = captureIntervals.get(meta.anycubicPrinterId)
    if (intervalId) {
        clearInterval(intervalId)
        captureIntervals.delete(meta.anycubicPrinterId)
    }

    // Limpar snapshot
    snapshots.delete(meta.anycubicPrinterId)
}

