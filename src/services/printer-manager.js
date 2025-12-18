/**
 * Gerenciador central de impressoras
 * Coordena conexoes e sincronizacao de estado
 */

import { isBambuPrinter, isCrealityKlipperPrinter, isK1NativePrinter, SYNC, SNAPSHOT } from '../config/constants.js'
import { connectToBambuPrinter, disconnectBambuPrinter } from '../printers/bambu/bambu-connection.js'
import { getBambuSnapshot } from '../printers/bambu/bambu-snapshot.js'
import { connectToCrealityPrinter, disconnectCrealityPrinter } from '../printers/creality/creality-connection.js'
import { connectToK1Native, disconnectK1Native } from '../printers/creality/k1-native-connection.js'
import { getK2Snapshot } from '../printers/creality/creality-snapshot.js'
import { remoteApi } from './remote-api.js'

// Estado global das impressoras
let printers = []
let updating = false
let syncIntervalId = null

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

    const promises = printers.map(printer =>
        remoteApi('PATCH', `printers/${printer._id}`, null, {
            data: printer.state,
            state: printer.state,
            meta: printer.meta,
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
    )

    await Promise.all(promises)
    updating = false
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

