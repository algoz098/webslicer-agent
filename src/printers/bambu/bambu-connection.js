/**
 * Gerenciador de conexao para impressoras Bambu Lab
 */

import { createBambuClient } from '../../bambu-client.js'
import { createReconnectManager } from '../../utils/reconnect-manager.js'
import { startBambuSnapshotCapture, stopSnapshotCapture } from './bambu-snapshot.js'
import { addPrinterMessage, MESSAGE_TYPES, MESSAGE_SEVERITY } from '../../services/printer-messages.js'

// Armazena ultimos erros HMS processados para evitar duplicatas
const lastProcessedHmsErrors = new Map()

/**
 * Converte codigo de erro numerico para formato hexadecimal XXXX-XXXX
 * @param {number} errorCode - Codigo de erro numerico
 * @returns {string} Codigo formatado (ex: "0701-8004")
 */
function formatBambuErrorCode(errorCode) {
    if (typeof errorCode !== 'number' || errorCode === 0) return null
    const hex = errorCode.toString(16).toUpperCase().padStart(8, '0')
    return `${hex.slice(0, 4)}-${hex.slice(4)}`
}

/**
 * Mapeamento de codigos de erro Bambu para mensagens legiveis
 * Baseado na documentacao do OrcaSlicer e Bambu Lab
 */
const BAMBU_ERROR_MESSAGES = {
    // Erros de extrusao (07XX)
    '0701-8004': 'Extrusion error: Filament may be tangled or stuck',
    '0701-8005': 'Extrusion error: Filament may be broken',
    '0701-8007': 'Extrusion error: Nozzle may be clogged',
    '0701-8012': 'Extrusion error: Failed to extrude filament',
    '0702-8012': 'Extrusion error: AMS filament feed failed',
    '0703-8012': 'Extrusion error: External spool feed failed',
    '07FF-8012': 'Extrusion error: General extrusion failure',
    '07FF-8013': 'Extrusion error: Filament runout detected',
    // Erros de camera (03XX)
    '0300-8002': 'Camera error: Failed to capture image',
    '0300-8003': 'Camera error: Camera disconnected',
    '0300-800A': 'Camera error: Camera initialization failed',
    // Erros de AMS (02XX)
    '0200-8001': 'AMS error: Filament slot empty',
    '0200-8002': 'AMS error: Filament tangled',
    '0200-8003': 'AMS error: Filament broken',
    // Erros de temperatura (05XX)
    '0500-8001': 'Temperature error: Nozzle heating failed',
    '0500-8002': 'Temperature error: Bed heating failed',
    '0500-8003': 'Temperature error: Thermal runaway detected',
    // Erros de movimento (04XX)
    '0400-8001': 'Motion error: X-axis homing failed',
    '0400-8002': 'Motion error: Y-axis homing failed',
    '0400-8003': 'Motion error: Z-axis homing failed',
    // Erro generico de extrusao A1 Mini
    '1201-0007': 'Extrusion error: Failed to extrude, please check filament and nozzle',
}

/**
 * Obtem mensagem legivel para codigo de erro Bambu
 * @param {number|string} errorCode - Codigo de erro
 * @returns {string} Mensagem de erro legivel
 */
function getBambuErrorMessage(errorCode) {
    const formattedCode = typeof errorCode === 'number'
        ? formatBambuErrorCode(errorCode)
        : errorCode

    if (!formattedCode) return null

    // Tentar encontrar mensagem exata
    if (BAMBU_ERROR_MESSAGES[formattedCode]) {
        return BAMBU_ERROR_MESSAGES[formattedCode]
    }

    // Tentar encontrar por prefixo do modulo
    const modulePrefix = formattedCode.slice(0, 2)
    const moduleMessages = {
        '07': 'Extrusion error',
        '03': 'Camera error',
        '02': 'AMS error',
        '05': 'Temperature error',
        '04': 'Motion error',
        '12': 'Extrusion error',
        '01': 'System error',
    }

    const moduleMsg = moduleMessages[modulePrefix] || 'Printer error'
    return `${moduleMsg} (code: ${formattedCode})`
}

/**
 * Mapeia o tipo de impressora para o deviceType do Bambu
 * @param {Object} printer - Dados da impressora
 * @returns {string}
 */
function mapDeviceType(printer) {
    if (printer.type === 'a1 mini 0.4') {
        return 'A1MINI'
    }
    if (printer.type === 'a1 0.4') {
        return 'A1'
    }
    if (printer.model) {
        return printer.model.toUpperCase().split(' ').join('')
    }
    return 'A1'
}

/**
 * Processa dados recebidos do Bambu e atualiza estado da impressora
 * @param {Object} printer - Referencia da impressora
 * @param {Object} data - Dados do dispositivo
 */
function processDeviceData(printer, data) {
    const rawStartTime = data.printJob.startTime
    let timeElapsed = 0

    if (rawStartTime) {
        const ts = Number.parseInt(rawStartTime, 10)
        if (!Number.isNaN(ts) && ts > 0) {
            const startMs = ts < 10_000_000_000 ? ts * 1000 : ts
            timeElapsed = Math.floor((Date.now() - startMs) / 1000)
        }
    }

    const rawGcodeState = data.printJob.gcodeState || 'unknown'
    const normalizedGcodeState = typeof rawGcodeState === 'string'
        ? rawGcodeState.toUpperCase()
        : String(rawGcodeState)

    const rawPrintStage = data.printJob.printStage
    const normalizedPrintStage = rawPrintStage !== undefined && rawPrintStage !== null
        ? String(rawPrintStage)
        : undefined

    let mappedStatus = 'UNKNOWN'
    const isPrintingByGcode = normalizedGcodeState === 'RUNNING' || normalizedGcodeState === 'PREPARE'
    const isPrintingByStage = normalizedPrintStage === '2'

    if (isPrintingByGcode || isPrintingByStage) {
        mappedStatus = 'PRINTING'
    } else {
        switch (normalizedGcodeState) {
            case 'PAUSE':
                mappedStatus = 'PAUSED'
                break
            case 'FINISH':
                mappedStatus = 'COMPLETED'
                break
            case 'FAILED':
                mappedStatus = 'ERROR'
                break
            case 'IDLE':
                mappedStatus = 'IDLE'
                break
            default:
                mappedStatus = normalizedGcodeState || 'UNKNOWN'
                break
        }
    }

    printer.state = {
        online: data?.info?.online || false,
        status: mappedStatus,
        progress: data.printJob.printPercentage,
        file: data.printJob.subtaskName,
        timeRemaining: data.printJob.remainingTime,
        timeElapsed,
        hotendTemp: data.temperature?.nozzleTemp,
        bedTemp: data.temperature?.bedTemp,
        hotendTempTarget: data.temperature?.nozzleTargetTemp,
        bedTempTarget: data.temperature?.bedTargetTemp,
        chamberTemp: data.temperature?.chamberTemp,
        fanSpeed: data.fans?.partCooling,
        fanHeatSpeed: data.fans?.heatbreak,
        currentLayer: data.printJob.currentLayer,
        totalLayers: data.printJob.totalLayers,
    }

    // Processar dados do AMS e external spool (filamentos carregados)
    const trayNow = data.ams?.trayNow
    const amsData = data.ams?.data || []
    const externalSpool = data.externalSpool?.[0]

    // Debug log para verificar dados recebidos
    console.log(`> [BAMBU PROCESS] trayNow=${trayNow}, amsData.length=${amsData.length}, hasExternalSpool=${!!externalSpool}`)
    if (amsData.length > 0) {
        console.log(`> [BAMBU PROCESS] AMS units:`, JSON.stringify(amsData.map(a => ({ id: a.id, trayCount: a.tray?.length }))))
    }

    printer.filaments = processAmsFilaments(amsData, externalSpool, trayNow)

    // Processar erros HMS e print errors
    processBambuHmsErrors(printer, data)
}

/**
 * Processa e captura erros HMS (Health Management System) da Bambu
 * @param {Object} printer - Referencia da impressora
 * @param {Object} data - Dados do dispositivo Bambu
 */
function processBambuHmsErrors(printer, data) {
    const hms = data.hms
    const printError = data.printError

    // Gerar chave unica para o conjunto atual de erros
    const currentErrorsKey = JSON.stringify({
        hmsErrors: hms?.errors || [],
        printError: printError?.on ? printError.error : null,
    })

    const lastErrors = lastProcessedHmsErrors.get(printer.host)

    // So processar se os erros mudaram
    if (lastErrors === currentErrorsKey) {
        return
    }

    lastProcessedHmsErrors.set(printer.host, currentErrorsKey)

    // Processar erros HMS
    if (hms?.errors && Array.isArray(hms.errors) && hms.errors.length > 0) {
        for (const hmsError of hms.errors) {
            // HMS errors podem vir como objetos com attr, code, ou como strings
            const errorCode = hmsError.code || hmsError.attr || String(hmsError)
            const errorMessage = hmsError.msg || hmsError.message || getBambuErrorMessage(errorCode) || `HMS Error: ${errorCode}`

            addPrinterMessage(printer, {
                type: MESSAGE_TYPES.ERROR,
                severity: MESSAGE_SEVERITY.HIGH,
                code: `HMS_${errorCode}`,
                message: errorMessage,
                source: 'hms',
            })
        }
    }

    // Processar print error (codigo numerico de erro)
    if (printError?.on && printError.error) {
        const errorCode = printError.error
        const formattedCode = formatBambuErrorCode(errorCode)
        const errorMessage = getBambuErrorMessage(errorCode) || `Print error: ${formattedCode || errorCode}`

        addPrinterMessage(printer, {
            type: MESSAGE_TYPES.ERROR,
            severity: MESSAGE_SEVERITY.HIGH,
            code: formattedCode || `PRINT_ERROR_${errorCode}`,
            message: errorMessage,
            source: 'print_error',
        })
    }

    // Verificar se o estado e FAILED (equivalente a ERROR)
    if (data.printJob?.gcodeState === 'FAILED') {
        addPrinterMessage(printer, {
            type: MESSAGE_TYPES.ERROR,
            severity: MESSAGE_SEVERITY.HIGH,
            code: 'PRINT_FAILED',
            message: 'Print job failed',
            source: 'gcode_state',
        })
    }
}

/**
 * Limpa o cache de erros HMS processados para uma impressora
 * @param {string} host - Host da impressora
 */
export function clearBambuHmsErrorCache(host) {
    lastProcessedHmsErrors.delete(host)
}

/**
 * Processa dados do AMS para extrair informacoes de filamentos
 * @param {Array} amsData - Dados do AMS
 * @param {Object} externalSpool - Dados do spool externo (vt_tray)
 * @param {string|number} trayNow - Indice do tray ativo (254=external, 255=nenhum, 0-15=AMS)
 * @returns {Array} Lista de filamentos
 */
function processAmsFilaments(amsData, externalSpool, trayNow) {
    const filaments = []

    // trayNow: 254 = external spool, 255 = nenhum, 0-15 = tray do AMS
    const activeTray = trayNow !== undefined ? parseInt(trayNow, 10) : 255

    // Primeiro, adicionar o external spool (slot 254)
    // O external spool sempre existe nas impressoras A1/A1 Mini
    const externalSlotData = {
        slot: 254,
        slotLabel: 'External',
        boxId: -1,
        boxName: 'External',
        slotIndex: 0,
        slotName: 'External',
        status: activeTray === 254 ? 'loaded' : 'ready',
        isExternal: true,
    }

    // Se temos dados do vt_tray, adicionar cor e material
    if (externalSpool && externalSpool.tray_type && externalSpool.tray_type !== 'Empty') {
        if (externalSpool.tray_color) {
            const colorHex = externalSpool.tray_color.substring(0, 6)
            externalSlotData.color = `#${colorHex}`
        }
        externalSlotData.materialType = externalSpool.tray_type
        externalSlotData.materialName = externalSpool.tray_sub_brands || externalSpool.tray_type
        if (externalSpool.remain !== undefined && externalSpool.remain >= 0) {
            externalSlotData.remainPercent = externalSpool.remain
        }
    } else {
        // Sem dados configurados, status desconhecido
        externalSlotData.status = 'unknown'
    }

    filaments.push(externalSlotData)

    // Processar AMS trays
    for (const ams of amsData) {
        if (!ams.tray) continue
        const amsId = parseInt(ams.id, 10)

        for (const tray of ams.tray) {
            const trayId = parseInt(tray.id, 10)
            // Calcular slot global: AMS 0 tem slots 0-3, AMS 1 tem slots 4-7, etc.
            const globalSlot = amsId * 4 + trayId

            // Slot vazio nao tem tray_color ou tem tray_type vazio/Empty
            const isEmpty = !tray.tray_color || tray.tray_type === 'Empty' || !tray.tray_type

            // Determinar status
            let status = 'empty'
            if (!isEmpty) {
                status = activeTray === globalSlot ? 'loaded' : 'ready'
            }

            const slotData = {
                slot: globalSlot,
                slotLabel: `AMS${amsId + 1}-${trayId + 1}`,
                boxId: amsId,
                boxName: `AMS${amsId + 1}`,
                slotIndex: trayId,
                slotName: `${trayId + 1}`,
                status,
                isExternal: false,
            }

            // Adicionar dados do filamento se nao estiver vazio
            if (!isEmpty) {
                const colorHex = tray.tray_color.substring(0, 6)
                slotData.color = `#${colorHex}`
                slotData.materialType = tray.tray_type || 'Unknown'
                slotData.materialName = tray.tray_sub_brands || tray.tray_type || 'Unknown'
                if (tray.remain !== undefined && tray.remain >= 0) {
                    slotData.remainPercent = tray.remain
                }
            }

            filaments.push(slotData)
        }
    }

    return filaments
}

/**
 * Conecta a uma impressora Bambu
 * @param {Object} printer - Dados da impressora
 * @param {Array} printers - Lista de impressoras para referencia
 * @returns {Promise<void>}
 */
export async function connectToBambuPrinter(printer, printers) {
    // Criar gerenciador de reconexao se nao existir
    if (!printer.reconnectManager) {
        printer.reconnectManager = createReconnectManager({
            printerName: printer.name,
            connectFn: () => connectToBambuPrinter(printer, printers),
        })
    }

    try {
        // Limpar conexao anterior
        if (printer.connection) {
            try {
                printer.connection.disconnect()
            } catch (err) {
                // Ignorar erros ao desconectar
            }
            printer.connection = null
        }

        const config = {
            deviceType: mapDeviceType(printer),
            serial: printer.serial,
            host: printer.host,
            accessCode: printer.accessCode,
        }

        const client = createBambuClient(config)
        const canConnect = await client.tryConnection()

        if (!canConnect) {
            console.error(`> ${printer.name}: Nao foi possivel conectar ao Bambu MQTT. Agendando reconexao...`)
            addPrinterMessage(printer, {
                type: MESSAGE_TYPES.ERROR,
                severity: MESSAGE_SEVERITY.HIGH,
                message: 'Failed to establish MQTT connection to printer',
                source: 'connection',
            })
            printer.reconnectManager.scheduleReconnect()
            return
        }

        const printerHost = printer.host
        const connected = await client.connect(() => {
            if (!client.isConnected()) {
                console.log(`> ${printer.name}: Conexao MQTT perdida. Agendando reconexao...`)
                addPrinterMessage(printer, {
                    type: MESSAGE_TYPES.WARNING,
                    severity: MESSAGE_SEVERITY.MEDIUM,
                    message: 'MQTT connection lost, reconnecting...',
                    source: 'connection',
                })
                printer.reconnectManager.scheduleReconnect()
                return
            }

            const data = client.getDevice()
            const currentPrinter = printers.find(p => p.host === printerHost)
            if (!currentPrinter) {
                console.warn(`> Printer with host ${printerHost} not found`)
                return
            }

            processDeviceData(currentPrinter, data)
        })

        if (!connected) {
            console.error(`> ${printer.name}: Falha ao conectar ao Bambu MQTT. Agendando reconexao...`)
            addPrinterMessage(printer, {
                type: MESSAGE_TYPES.ERROR,
                severity: MESSAGE_SEVERITY.HIGH,
                message: 'Failed to connect to Bambu MQTT broker',
                source: 'connection',
            })
            printer.reconnectManager.scheduleReconnect()
            return
        }

        // Conexao bem-sucedida
        printer.reconnectManager.resetAttempts()
        console.log(`> ${printer.name}: Conectado ao Bambu MQTT com sucesso`)

        startBambuSnapshotCapture(printer)
        await client.refresh()

        printer.connection = client
    } catch (error) {
        console.error('> printer:', printer.name, 'Error starting service:', error)
        addPrinterMessage(printer, {
            type: MESSAGE_TYPES.ERROR,
            severity: MESSAGE_SEVERITY.HIGH,
            message: `Connection error: ${error.message}`,
            source: 'connection',
            details: { stack: error.stack },
        })
        printer.reconnectManager.scheduleReconnect()
    }
}

/**
 * Desconecta de uma impressora Bambu
 * @param {Object} printer - Dados da impressora
 */
export function disconnectBambuPrinter(printer) {
    stopSnapshotCapture(printer)

    if (printer.reconnectManager) {
        printer.reconnectManager.stop()
    }

    if (printer.connection) {
        try {
            printer.connection.disconnect()
        } catch (err) {
            // Ignorar
        }
        printer.connection = null
    }
}

