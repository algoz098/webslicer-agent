/**
 * Gerenciador central de impressoras
 * Coordena conexoes e sincronizacao de estado
 */

import { isBambuPrinter, isCrealityKlipperPrinter, isK1NativePrinter, isAnycubicPrinter, isAnycubicLanPrinter, isMoonrakerPrinter, isOctoprintPrinter, SYNC, SNAPSHOT } from '../config/constants.js'
import { connectToMoonrakerPrinter, connectToOctoprintPrinter, disconnectMoonrakerPrinter } from '../printers/moonraker/moonraker-connection.js'
import { connectToBambuPrinter, disconnectBambuPrinter } from '../printers/bambu/bambu-connection.js'
import * as bambuSnapshot from '../printers/bambu/bambu-snapshot.js'
import { connectToCrealityPrinter, disconnectCrealityPrinter } from '../printers/creality/creality-connection.js'
import { connectToK1Native, disconnectK1Native } from '../printers/creality/k1-native-connection.js'
import * as crealitySnapshot from '../printers/creality/creality-snapshot.js'
import * as k1Snapshot from '../printers/creality/k1-snapshot.js'
import * as anycubicModule from '../printers/anycubic/index.js'
import { isAgentMode, normalizePrinterRecord, remoteApi } from './remote-api.js'
import { mergeFilamentOverridesIntoState } from './filament-store.js'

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

    // Campos opcionais de string e estruturas complexas (ex: Bambu serial / AMS / vt_tray)
    if (state.file) result.file = state.file
    if (state.serial) result.serial = state.serial
    if (state.ams && typeof state.ams === 'object') result.ams = state.ams
    if (state.vt_tray && typeof state.vt_tray === 'object') result.vt_tray = state.vt_tray
    if (state.box && typeof state.box === 'object') result.box = state.box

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

export function getPrinterById(id) {
    const numId = Number(id)
    return printers.find(p => Number(p.id) === numId || String(p._id) === String(id))
}

export async function reloadPrinters(newPrintersList) {
    disconnectAllPrinters()
    await initializePrinters((newPrintersList || []).map(normalizePrinterRecord))
}

/**
 * Inicializa as impressoras e inicia conexoes
 * @param {Array} printersList - Lista de impressoras
 */
export async function initializePrinters(printersList) {
    printers = (printersList || []).map(normalizePrinterRecord)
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
            anycubicModule.connectToAnycubicPrinterLan(printer, { autoDiscover: !printer.host }).catch(error => {
                console.error(`> Failed to connect to Anycubic LAN ${printer.name}:`, error.message)
            })
        } else if (isAnycubicPrinter(printer.type)) {
            // Anycubic Cloud
            anycubicModule.connectToAnycubicPrinter(printer).catch(error => {
                console.error(`> Failed to connect to Anycubic ${printer.name}:`, error.message)
            })
        }

        if (isMoonrakerPrinter(printer.type)) {
            connectToMoonrakerPrinter(printer).catch(error => {
                console.error(`> Failed to connect to Moonraker ${printer.name} (${printer.host}):`, error.message)
            })
        } else if (isOctoprintPrinter(printer.type)) {
            connectToOctoprintPrinter(printer).catch(error => {
                console.error(`> Failed to connect to OctoPrint ${printer.name} (${printer.host}):`, error.message)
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
            if (isAgentMode()) {
                const baseRemoteState = {
                    ...(sanitizedState || {}),
                    serial: printer.serial || sanitizedState?.serial || undefined,
                    ...(filaments.length > 0 ? { filaments } : {}),
                }
                const mergedRemoteState = mergeFilamentOverridesIntoState(printer, baseRemoteState)
                return remoteApi('PATCH', `printers/${printer.id}`, null, {
                    is_online: Boolean(sanitizedState?.online),
                    status: sanitizedState?.status || 'OFFLINE',
                    last_state: JSON.stringify(mergedRemoteState),
                    last_seen_at: new Date().toISOString(),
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
            anycubicModule.disconnectAnycubicPrinterLan(printer)
        } else if (isAnycubicPrinter(printer.type)) {
            anycubicModule.disconnectAnycubicPrinter(printer)
        }
        if (isMoonrakerPrinter(printer.type) || isOctoprintPrinter(printer.type)) {
            disconnectMoonrakerPrinter(printer)
        }
        if (isBambuPrinter(printer.type)) {
            disconnectBambuPrinter(printer)
        }
    }
}

function isK2LikePrinter(printer) {
    return printer?.type === 'k2' || `${printer?.name || ''} ${printer?.model || ''}`.toLowerCase().includes('k2')
}

/**
 * Obtem snapshot de uma impressora (retorna null se impressora estiver desconectada)
 * @param {Object} printer - Dados da impressora
 * @returns {Object|null} - Dados do snapshot ou null
 */
export function getPrinterSnapshot(printer) {
    if (!printer || printer.camera === false || printer.state?.online === false) {
        return null
    }

    let snapshot = null
    if (isBambuPrinter(printer.type)) {
        snapshot = bambuSnapshot.getBambuSnapshot(printer.host)
    } else if (isK2LikePrinter(printer)) {
        snapshot = crealitySnapshot.getK2Snapshot(printer.host)
    } else if (isK1NativePrinter(printer.type)) {
        snapshot = k1Snapshot.getK1Snapshot(printer.host)
    } else if (isAnycubicPrinter(printer.type)) {
        snapshot = anycubicModule.getAnycubicSnapshot(printer.meta?.anycubicPrinterId)
    }

    if (snapshot && printer._disconnectedAt && snapshot.timestamp <= printer._disconnectedAt) {
        return null
    }

    return snapshot
}

/**
 * Obtem status detalhado do snapshot/camera de uma impressora
 * @param {Object} printer - Dados da impressora
 * @returns {Object}
 */
export function getPrinterSnapshotStatus(printer) {
    const printerOnline = printer?.state?.online !== false
    const cameraEnabled = printer?.camera !== false

    let cacheStatus = null
    if (printer?.host && isBambuPrinter(printer.type) && typeof bambuSnapshot.getBambuSnapshotStatus === 'function') {
        cacheStatus = bambuSnapshot.getBambuSnapshotStatus(printer.host)
    } else if (printer?.host && isK2LikePrinter(printer) && typeof crealitySnapshot.getK2SnapshotStatus === 'function') {
        cacheStatus = crealitySnapshot.getK2SnapshotStatus(printer.host)
    } else if (printer?.host && isK1NativePrinter(printer.type) && typeof k1Snapshot.getK1SnapshotStatus === 'function') {
        cacheStatus = k1Snapshot.getK1SnapshotStatus(printer.host)
    } else if (printer && isAnycubicPrinter(printer.type) && typeof anycubicModule.getAnycubicSnapshotStatus === 'function') {
        cacheStatus = anycubicModule.getAnycubicSnapshotStatus(printer.meta?.anycubicPrinterId)
    }

    if (!printerOnline) {
        return {
            ...(cacheStatus || {}),
            hasSnapshot: false,
            printerOnline: false,
            printerStatus: printer?.state?.status || 'OFFLINE',
            cameraEnabled,
            disconnectedAt: printer?._disconnectedAt || null,
            lastError: cacheStatus?.lastError || printer?._disconnectReason || 'Printer is disconnected from client',
            lastErrorCode: cacheStatus?.lastErrorCode || 'PRINTER_DISCONNECTED',
        }
    }

    return {
        ...(cacheStatus || {}),
        hasSnapshot: Boolean(cacheStatus?.hasSnapshot),
        printerOnline: true,
        printerStatus: printer?.state?.status || null,
        cameraEnabled,
        disconnectedAt: null,
    }
}

/**
 * Invalida qualquer snapshot em cache para uma impressora
 * @param {Object} printer - Dados da impressora
 * @param {string} [reason] - Motivo da invalidacao
 * @param {string} [code] - Codigo do erro
 */
export function invalidatePrinterSnapshot(printer, reason = 'Printer disconnected', code = 'PRINTER_DISCONNECTED') {
    if (!printer) return
    if (printer.host && isBambuPrinter(printer.type) && typeof bambuSnapshot.invalidateBambuSnapshot === 'function') {
        bambuSnapshot.invalidateBambuSnapshot(printer.host, reason, code)
    } else if (printer.host && isK2LikePrinter(printer) && typeof crealitySnapshot.invalidateK2Snapshot === 'function') {
        crealitySnapshot.invalidateK2Snapshot(printer.host, reason, code)
    } else if (printer.host && isK1NativePrinter(printer.type) && typeof k1Snapshot.invalidateK1Snapshot === 'function') {
        k1Snapshot.invalidateK1Snapshot(printer.host, reason, code)
    } else if (isAnycubicPrinter(printer.type) && typeof anycubicModule.invalidateAnycubicSnapshot === 'function') {
        anycubicModule.invalidateAnycubicSnapshot(printer.meta?.anycubicPrinterId, reason, code)
    }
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

