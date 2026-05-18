/**
 * Gerenciador central de impressoras
 * Coordena conexoes e sincronizacao de estado
 */

import { isBambuPrinter, isCrealityKlipperPrinter, isK1NativePrinter, isAnycubicPrinter, isAnycubicLanPrinter, SYNC, SNAPSHOT } from '../config/constants.js'
import { connectToBambuPrinter, disconnectBambuPrinter } from '../printers/bambu/bambu-connection.js'
import { getBambuSnapshot } from '../printers/bambu/bambu-snapshot.js'
import { connectToCrealityPrinter, disconnectCrealityPrinter } from '../printers/creality/creality-connection.js'
import { connectToK1Native, disconnectK1Native } from '../printers/creality/k1-native-connection.js'
import { getK2Snapshot } from '../printers/creality/creality-snapshot.js'
import { getK1Snapshot } from '../printers/creality/k1-snapshot.js'
import { connectToAnycubicPrinter, disconnectAnycubicPrinter, getAnycubicSnapshot, connectToAnycubicPrinterLan, disconnectAnycubicPrinterLan } from '../printers/anycubic/index.js'
import { remoteApi } from './remote-api.js'

// Estado global das impressoras
let printers = []
let updating = false
let syncIntervalId = null

/**
 * Verifica se um valor e um numero finito valido
 * @param {*} value - Valor a verificar
 * @returns {boolean}
 */
export function isValidNumber(value) {
    return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Sanitiza o estado da impressora para envio a API remota
 * Remove campos numericos invalidos (undefined, NaN, Infinity)
 * A API requer que campos numericos sejam numeros, nao aceita null
 * @param {Object} state - Estado da impressora
 * @returns {Object|null} Estado sanitizado ou null se vazio
 */
export function sanitizeStateForApi(state) {
    if (!state) return null

    let status = (state.status ?? 'UNKNOWN').toUpperCase()
    if (status === 'COMPLETE') status = 'COMPLETED'

    const result = {
        online: state.online ?? false,
        status,
    }

    // Campos opcionais de string
    if (state.file) result.file = state.file

    // Campos numericos - so incluir se forem numeros validos
    if (isValidNumber(state.progress)) result.progress = state.progress
    if (isValidNumber(state.timeRemaining)) result.timeRemaining = state.timeRemaining
    if (isValidNumber(state.timeElapsed)) result.timeElapsed = state.timeElapsed
    if (isValidNumber(state.hotendTemp)) result.hotendTemp = state.hotendTemp
    if (isValidNumber(state.bedTemp)) result.bedTemp = state.bedTemp
    if (isValidNumber(state.hotendTempTarget)) result.hotendTempTarget = state.hotendTempTarget
    if (isValidNumber(state.bedTempTarget)) result.bedTempTarget = state.bedTempTarget
    if (isValidNumber(state.chamberTemp)) result.chamberTemp = state.chamberTemp
    if (isValidNumber(state.chamberTempTarget)) result.chamberTempTarget = state.chamberTempTarget
    if (isValidNumber(state.currentLayer)) result.currentLayer = state.currentLayer
    if (isValidNumber(state.totalLayers)) result.totalLayers = state.totalLayers
    if (isValidNumber(state.fanSpeed)) result.fanSpeed = state.fanSpeed
    if (isValidNumber(state.fanHeatSpeed)) result.fanHeatSpeed = state.fanHeatSpeed
    if (isValidNumber(state.filamentUsed)) result.filamentUsed = state.filamentUsed

    return result
}

/**
 * Obtem a lista de impressoras
 * @returns {Array}
 */
export function getPrinters() {
    return printers
}

/**
 * Busca uma impressora pelo host
 * @param {string} host - IP da impressora
 * @returns {Object|undefined}
 */
export function getPrinterByHost(host) {
    return printers.find(p => p.host === host)
}

/**
 * Inicializa as impressoras e inicia conexoes
 * @param {Array} printersList - Lista de impressoras
 */
export async function initializePrinters(printersList) {
    printers = printersList
    console.log('> connecting to printers...')

    for (const printer of printers) {
        if (isK1NativePrinter(printer.type)) {
            connectToK1Native(printer).catch(error => {
                console.error(`> Failed to connect to K1 ${printer.name} (${printer.host}):`, error.message)
            })
        } else if (isCrealityKlipperPrinter(printer.type)) {
            connectToCrealityPrinter(printer).catch(error => {
                console.error(`> Failed to connect to Creality Klipper ${printer.name} (${printer.host}):`, error.message)
            })
        } else if (isAnycubicLanPrinter(printer.type)) {
            // Anycubic LAN - conexao local via SSDP/MQTT
            connectToAnycubicPrinterLan(printer, { autoDiscover: !printer.host }).catch(error => {
                console.error(`> Failed to connect to Anycubic LAN ${printer.name}:`, error.message)
            })
        } else if (isAnycubicPrinter(printer.type)) {
            // Anycubic Cloud
            connectToAnycubicPrinter(printer).catch(error => {
                console.error(`> Failed to connect to Anycubic ${printer.name}:`, error.message)
            })
        }

        if (isBambuPrinter(printer.type)) {
            connectToBambuPrinter(printer, printers).catch(error => {
                console.error(`> Failed to connect to Bambu printer ${printer.name} (${printer.host}):`, error.message)
            })
        }
    }
}

/**
 * Atualiza o estado das impressoras na API remota
 */
async function updateRemotePrinters() {
    if (updating) return
    if (!printers || printers.length === 0) return

    updating = true

    try {
        const promises = printers.map(printer => {
            const sanitizedState = sanitizeStateForApi(printer.state)
            // Incluir filaments do AMS/ACE se disponiveis
            let filaments = printer.filaments || []

            // Processar ACE (Anycubic) se disponivel
            if (!filaments.length && printer.aceState && Array.isArray(printer.aceState)) {
                filaments = printer.aceState.flatMap(ace => {
                    if (!ace.slots || !Array.isArray(ace.slots)) return []
                    return ace.slots
                        .filter(slot => {
                            // Filtrar slots vazios: status 4 = vazio, 5 = com filamento
                            // Tambem verificar se tem materialType valido (nao vazio)
                            if (slot.status === 4) return false
                            if (!slot.materialType || slot.materialType === '') return false
                            return true
                        })
                        .map(slot => ({
                            amsId: ace.id ?? 0,
                            slot: slot.index ?? 0,
                            color: slot.color ? `rgb(${slot.color.r},${slot.color.g},${slot.color.b})` : null,
                            materialType: slot.materialType,
                        }))
                })
            }
            return remoteApi('PATCH', `printers/${printer._id}`, null, {
                data: sanitizedState,
                state: sanitizedState,
                meta: printer.meta,
                filaments: filaments.length > 0 ? filaments : undefined,
            }).catch(error => {
                console.log('--- error updating state of printer ----')
                console.log(JSON.stringify(printer.state, null, 2))
                console.log('>>>> ', printer.name)
                if (error.response?.data) {
                    console.error(JSON.stringify(error.response.data, null, 2))
                } else {
                    console.error(error.message || error)
                }
                console.log('---- ')
            })
        })

        await Promise.all(promises)
    } finally {
        updating = false
    }
}

/**
 * Inicia sincronizacao periodica com API remota
 */
export function startPrinterSync() {
    console.log('> starting job to update remote printers...')
    syncIntervalId = setInterval(updateRemotePrinters, SYNC.REMOTE_PRINTERS_INTERVAL_MS)
}

/**
 * Para sincronizacao periodica
 */
export function stopPrinterSync() {
    if (syncIntervalId) {
        clearInterval(syncIntervalId)
        syncIntervalId = null
    }
}

/**
 * Desconecta todas as impressoras
 */
export function disconnectAllPrinters() {
    for (const printer of printers) {
        if (isK1NativePrinter(printer.type)) {
            disconnectK1Native(printer)
        } else if (isCrealityKlipperPrinter(printer.type)) {
            disconnectCrealityPrinter(printer)
        } else if (isAnycubicLanPrinter(printer.type)) {
            disconnectAnycubicPrinterLan(printer)
        } else if (isAnycubicPrinter(printer.type)) {
            disconnectAnycubicPrinter(printer)
        }
        if (isBambuPrinter(printer.type)) {
            disconnectBambuPrinter(printer)
        }
    }
}

/**
 * Obtem snapshot de uma impressora
 * @param {Object} printer - Dados da impressora
 * @returns {Object|null} - Dados do snapshot ou null
 */
export function getPrinterSnapshot(printer) {
    if (isBambuPrinter(printer.type)) {
        return getBambuSnapshot(printer.host)
    }
    if (printer.type === 'k2') {
        return getK2Snapshot(printer.host)
    }
    if (isK1NativePrinter(printer.type)) {
        return getK1Snapshot(printer.host)
    }
    if (isAnycubicPrinter(printer.type)) {
        return getAnycubicSnapshot(printer.meta?.anycubicPrinterId)
    }
    return null
}

/**
 * Verifica se o snapshot esta valido (nao muito antigo)
 * @param {Object} snapshot - Dados do snapshot
 * @returns {boolean}
 */
export function isSnapshotValid(snapshot) {
    if (!snapshot) return false
    const age = Date.now() - snapshot.timestamp
    return age <= SNAPSHOT.MAX_AGE_MS
}

