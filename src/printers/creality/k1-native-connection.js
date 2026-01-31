/**
 * Gerenciador de conexao nativa para impressoras Creality K1 (sem Klipper)
 * Usa WebSocket na porta 9999 (protocolo nativo da Creality)
 */

import WebSocket from 'ws'
import { createReconnectManager } from '../../utils/reconnect-manager.js'
import { addPrinterMessage, MESSAGE_TYPES, MESSAGE_SEVERITY } from '../../services/printer-messages.js'
import { startK1SnapshotCapture, stopK1SnapshotCapture } from './k1-snapshot.js'

// Estados mapeados do protocolo nativo para o formato padrao
const STATUS_MAP = {
    0: 'STANDBY',
    1: 'PRINTING',
    2: 'PAUSED',
    3: 'COMPLETED',
    4: 'ERROR',
    5: 'CANCELLED',
}

// Armazena ultimo erro processado para evitar duplicatas
const lastProcessedK1NativeError = new Map()

/**
 * Processa mensagem de status do WebSocket nativo
 * @param {Object} printer - Referencia da impressora
 * @param {Object} data - Dados recebidos
 */
function processNativeStatus(printer, data) {
    if (!printer.state) {
        printer.state = {
            online: true,
            status: 'STANDBY',
            progress: 0,
        }
    }

    // Temperatura do hotend (nozzle)
    if (data.nozzleTemp !== undefined) {
        printer.state.hotendTemp = data.nozzleTemp
    }
    if (data.targetNozzleTemp !== undefined) {
        printer.state.hotendTempTarget = data.targetNozzleTemp
    }

    // Temperatura da cama (bed) - protocolo K1 usa bedTemp0 e targetBedTemp0
    if (data.bedTemp0 !== undefined) {
        printer.state.bedTemp = data.bedTemp0
    }
    if (data.targetBedTemp0 !== undefined) {
        printer.state.bedTempTarget = data.targetBedTemp0
    }

    // Temperatura da camara (chamber) - protocolo K1 usa boxTemp e targetBoxTemp
    if (data.boxTemp !== undefined) {
        printer.state.chamberTemp = data.boxTemp
    }
    if (data.targetBoxTemp !== undefined) {
        printer.state.chamberTempTarget = data.targetBoxTemp
    }

    // Status de impressao
    if (data.printStatus !== undefined) {
        printer.state.status = STATUS_MAP[data.printStatus] || 'UNKNOWN'
    }
    if (data.state !== undefined) {
        printer.state.status = STATUS_MAP[data.state] || data.state?.toUpperCase() || 'UNKNOWN'
    }

    // Progresso
    if (data.printProgress !== undefined) {
        printer.state.progress = data.printProgress
    }
    if (data.progress !== undefined) {
        printer.state.progress = data.progress
    }

    // Tempo
    if (data.printJobTime !== undefined) {
        printer.state.timeElapsed = data.printJobTime
    }
    if (data.printLeftTime !== undefined) {
        printer.state.timeRemaining = Math.round(data.printLeftTime / 60)
    }

    // Camadas
    if (data.layer !== undefined) {
        printer.state.currentLayer = data.layer
    }
    if (data.totalLayer !== undefined) {
        printer.state.totalLayers = data.totalLayer
    }

    // Arquivo
    if (data.filename !== undefined) {
        printer.state.file = data.filename
    }
    if (data.printFileName !== undefined) {
        printer.state.file = data.printFileName
    }

    // Velocidade do fan
    if (data.fanSpeed !== undefined) {
        printer.state.fanSpeed = data.fanSpeed / 100
    }

    // Processar erros de status
    processK1NativeErrors(printer, data)
}

/**
 * Processa e captura erros de status da impressora K1 Native
 * @param {Object} printer - Referencia da impressora
 * @param {Object} data - Dados recebidos do WebSocket
 */
function processK1NativeErrors(printer, data) {
    // Verificar erro pelo status (printStatus ou state = 4 significa ERROR)
    const errorStatus = data.printStatus === 4 || data.state === 4

    if (errorStatus) {
        const errorKey = `status:ERROR:${data.errorCode || ''}`
        const lastError = lastProcessedK1NativeError.get(printer.host)

        if (lastError !== errorKey) {
            lastProcessedK1NativeError.set(printer.host, errorKey)
            addPrinterMessage(printer, {
                type: MESSAGE_TYPES.ERROR,
                severity: MESSAGE_SEVERITY.HIGH,
                code: data.errorCode ? `ERROR_${data.errorCode}` : 'PRINT_ERROR',
                message: data.errorMessage || data.error || 'Print error occurred',
                source: 'native_status',
            })
        }
    }

    // Verificar campo errorCode diretamente
    if (data.errorCode !== undefined && data.errorCode !== 0) {
        const errorKey = `errorCode:${data.errorCode}`
        const lastError = lastProcessedK1NativeError.get(printer.host)

        if (lastError !== errorKey) {
            lastProcessedK1NativeError.set(printer.host, errorKey)
            addPrinterMessage(printer, {
                type: MESSAGE_TYPES.ERROR,
                severity: MESSAGE_SEVERITY.HIGH,
                code: `ERROR_${data.errorCode}`,
                message: data.errorMessage || data.error || `Printer error code: ${data.errorCode}`,
                source: 'native_error',
            })
        }
    }

    // Verificar campo error ou errorMessage diretamente
    if (data.error && typeof data.error === 'string' && data.error.trim()) {
        const errorKey = `error:${data.error}`
        const lastError = lastProcessedK1NativeError.get(printer.host)

        if (lastError !== errorKey) {
            lastProcessedK1NativeError.set(printer.host, errorKey)
            addPrinterMessage(printer, {
                type: MESSAGE_TYPES.ERROR,
                severity: MESSAGE_SEVERITY.HIGH,
                code: 'NATIVE_ERROR',
                message: data.error,
                source: 'native_message',
            })
        }
    }
}

/**
 * Limpa o cache de erros processados para uma impressora K1 Native
 * @param {string} host - Host da impressora
 */
export function clearK1NativeErrorCache(host) {
    lastProcessedK1NativeError.delete(host)
}

/**
 * Conecta a uma impressora K1 via protocolo nativo
 * @param {Object} printer - Dados da impressora
 * @returns {Promise<Object>}
 */
export async function connectToK1Native(printer) {
    if (!printer.reconnectManager) {
        printer.reconnectManager = createReconnectManager({
            printerName: printer.name,
            connectFn: () => connectToK1Native(printer),
        })
    }

    if (printer.ws) {
        try {
            printer.ws.removeAllListeners()
            printer.ws.close()
        } catch (err) {
            // Ignorar
        }
        printer.ws = null
    }

    // Estado inicial
    printer.state = {
        online: true,
        status: 'STANDBY',
        progress: 0,
    }

    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://${printer.host}:9999`)

        ws.on('open', () => {
            console.log(`Connected to K1 native at ${printer.host}:9999`)
            printer.reconnectManager.resetAttempts()
            printer.ws = ws

            // Iniciar captura automatica de snapshots
            startK1SnapshotCapture(printer)

            resolve(printer)
        })

        ws.on('message', (rawData) => {
            try {
                const message = JSON.parse(rawData.toString())
                processNativeStatus(printer, message)
            } catch (error) {
                console.error('Error parsing K1 native message:', error)
            }
        })

        ws.on('error', (error) => {
            console.error(`K1 native WebSocket error for ${printer.name}:`, error.message)
            addPrinterMessage(printer, {
                type: MESSAGE_TYPES.ERROR,
                severity: MESSAGE_SEVERITY.HIGH,
                message: `WebSocket connection error: ${error.message}`,
                source: 'connection',
                details: { errorCode: error.code },
            })
            reject(error)
        })

        ws.on('close', () => {
            console.log(`Disconnected from K1 native ${printer.name}`)
            if (printer.state) {
                printer.state.online = false
            }
            printer.reconnectManager.scheduleReconnect()
        })
    })
}

/**
 * Desconecta de uma impressora K1 nativa
 * @param {Object} printer - Dados da impressora
 */
export function disconnectK1Native(printer) {
    // Parar captura de snapshots
    stopK1SnapshotCapture(printer)

    if (printer.reconnectManager) {
        printer.reconnectManager.stop()
    }

    if (printer.ws) {
        try {
            printer.ws.removeAllListeners()
            printer.ws.close()
        } catch (err) {
            // Ignorar
        }
        printer.ws = null
    }
}

/**
 * Envia comando via WebSocket nativo
 * @param {Object} printer - Dados da impressora
 * @param {string} method - Metodo do comando
 * @param {Object} params - Parametros do comando
 * @returns {Promise<void>}
 */
export function sendK1NativeCommand(printer, method, params) {
    return new Promise((resolve, reject) => {
        if (!printer.ws || printer.ws.readyState !== WebSocket.OPEN) {
            reject(new Error('WebSocket not connected'))
            return
        }

        const message = JSON.stringify({ method, params })
        printer.ws.send(message, (err) => {
            if (err) {
                reject(err)
            } else {
                resolve()
            }
        })
    })
}

/**
 * Inicia impressao de um arquivo na K1 nativa
 * @param {Object} printer - Dados da impressora
 * @param {string} filename - Nome do arquivo
 * @returns {Promise<void>}
 */
export async function startK1NativePrint(printer, filename) {
    const filepath = `/usr/data/printer_data/gcodes/${filename}`
    await sendK1NativeCommand(printer, 'set', {
        opGcodeFile: `printprt:${filepath}`,
    })
}

/**
 * Pausa impressao na K1 nativa
 * @param {Object} printer - Dados da impressora
 * @returns {Promise<void>}
 */
export async function pauseK1NativePrint(printer) {
    await sendK1NativeCommand(printer, 'set', {
        pause: 1,
    })
}

/**
 * Resume impressao na K1 nativa
 * @param {Object} printer - Dados da impressora
 * @returns {Promise<void>}
 */
export async function resumeK1NativePrint(printer) {
    await sendK1NativeCommand(printer, 'set', {
        resume: 1,
    })
}

/**
 * Cancela impressao na K1 nativa
 * @param {Object} printer - Dados da impressora
 * @returns {Promise<void>}
 */
export async function cancelK1NativePrint(printer) {
    await sendK1NativeCommand(printer, 'set', {
        stop: 1,
    })
}

