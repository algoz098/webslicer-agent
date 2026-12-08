/**
 * Gerenciador de conexao para impressoras Bambu Lab
 */

import path from 'node:path'
import mqtt from 'mqtt'
import { createBambuClient } from '../../bambu-client.js'
import { createReconnectManager } from '../../utils/reconnect-manager.js'
import { startBambuSnapshotCapture, stopSnapshotCapture, invalidateBambuSnapshot } from './bambu-snapshot.js'
import { resolveBambuSerialFromTls } from './bambu-tls.js'
import { getLastBambuPrintJob, normalizeBambuRemoteFilename } from './bambu-job-store.js'
import { addPrinterMessage, MESSAGE_TYPES, MESSAGE_SEVERITY } from '../../services/printer-messages.js'
import { getBambuMaterialProfile, normalizeHexColor, normalizeMaterialType, EXTERNAL_SPOOL_SLOT_INDEX } from '../../services/filament-store.js'
import { publishCameraError, isSocketConnected } from '../../services/backend-socket.js'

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
    const combined = `${printer.type || ''} ${printer.model || ''} ${printer.name || ''}`.toLowerCase()
    if (combined.includes('mini')) {
        return 'A1MINI'
    }
    if (combined.includes('a1')) {
        return 'A1'
    }
    if (combined.includes('p1s')) return 'P1S'
    if (combined.includes('p1p')) return 'P1P'
    if (combined.includes('x1c')) return 'X1C'
    if (combined.includes('x1e')) return 'X1E'
    return 'A1'
}

export function mapBambuPrintStatus(rawGcodeState, rawPrintStage) {
    const gcodeState = typeof rawGcodeState === 'string'
        ? rawGcodeState.toUpperCase()
        : String(rawGcodeState || 'UNKNOWN').toUpperCase()
    const printStage = rawPrintStage !== undefined && rawPrintStage !== null
        ? String(rawPrintStage)
        : undefined

    if (gcodeState === 'RUNNING' || gcodeState === 'PREPARE' || printStage === '2') {
        return 'PRINTING'
    }
    switch (gcodeState) {
        case 'PAUSE':
            return 'PAUSED'
        case 'FINISH':
            return 'COMPLETED'
        case 'FAILED':
            return 'ERROR'
        case 'IDLE':
            return 'IDLE'
        default:
            return gcodeState || 'UNKNOWN'
    }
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

    const mappedStatus = mapBambuPrintStatus(data.printJob.gcodeState || 'unknown', data.printJob.printStage)
    const amsState = data.amsRaw || (Array.isArray(data.ams?.data) && data.ams.data.length > 0
        ? { ams: data.ams.data, ...(data.ams.trayNow !== undefined ? { tray_now: data.ams.trayNow } : {}) }
        : undefined)
    const vtTrayState = data.vtTray || data.externalSpool?.[0] || undefined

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
        ...(amsState ? { ams: amsState } : {}),
        ...(vtTrayState ? { vt_tray: vtTrayState } : {}),
    }

    // Processar dados do AMS e external spool (filamentos carregados)
    const trayNow = data.ams?.trayNow
    const amsData = data.ams?.data || []
    const externalSpool = vtTrayState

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

        let serial = String(printer.serial || '').trim()
        if (!serial && printer.host) {
            serial = (await resolveBambuSerialFromTls(printer.host, { ports: [8883, 990, 6000] })) || ''
            if (serial) {
                printer.serial = serial
            }
        }

        if (!serial) {
            console.warn(`> ${printer.name}: Serial nao disponivel (impressora offline?). Agendando reconexao...`)
            if (printer.state) printer.state.online = false
            printer._disconnectedAt = Date.now()
            printer._disconnectReason = 'Printer offline or unreachable'
            invalidateBambuSnapshot(printer.host, printer._disconnectReason, 'PRINTER_DISCONNECTED')
            printer.reconnectManager.scheduleReconnect()
            return
        }

        const config = {
            deviceType: mapDeviceType(printer),
            serial,
            host: printer.host,
            accessCode: printer.accessCode || printer.access_code,
        }

        const client = createBambuClient(config)
        const canConnect = await client.tryConnection()

        if (!canConnect) {
            console.error(`> ${printer.name}: Nao foi possivel conectar ao Bambu MQTT. Agendando reconexao...`)
            if (printer.state) printer.state.online = false
            printer._disconnectedAt = Date.now()
            printer._disconnectReason = 'Failed to establish MQTT connection to printer'
            invalidateBambuSnapshot(printer.host, printer._disconnectReason, 'PRINTER_DISCONNECTED')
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
                if (printer.state) {
                    printer.state.online = false
                }
                printer._disconnectedAt = Date.now()
                printer._disconnectReason = 'Printer MQTT connection lost'
                stopSnapshotCapture(printer)
                invalidateBambuSnapshot(printer.host, printer._disconnectReason, 'PRINTER_DISCONNECTED')
                if (isSocketConnected()) {
                    publishCameraError(printer.host, {
                        printerName: printer.name,
                        code: 'PRINTER_DISCONNECTED',
                        message: printer._disconnectReason,
                        printerOnline: false,
                    }).catch(() => {})
                }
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

            currentPrinter._disconnectedAt = null
            currentPrinter._disconnectReason = null
            processDeviceData(currentPrinter, data)
        })

        if (!connected) {
            console.error(`> ${printer.name}: Falha ao conectar ao Bambu MQTT. Agendando reconexao...`)
            if (printer.state) printer.state.online = false
            printer._disconnectedAt = Date.now()
            printer._disconnectReason = 'Failed to connect to Bambu MQTT broker'
            invalidateBambuSnapshot(printer.host, printer._disconnectReason, 'PRINTER_DISCONNECTED')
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
        printer._disconnectedAt = null
        printer._disconnectReason = null
        console.log(`> ${printer.name}: Conectado ao Bambu MQTT com sucesso`)

        startBambuSnapshotCapture(printer)
        await client.refresh()

        printer.connection = client
    } catch (error) {
        console.error('> printer:', printer.name, 'Error starting service:', error)
        if (printer.state) printer.state.online = false
        printer._disconnectedAt = Date.now()
        printer._disconnectReason = error?.message || 'Connection error'
        invalidateBambuSnapshot(printer.host, printer._disconnectReason, 'PRINTER_DISCONNECTED')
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

/**
 * Consulta o estado atual de uma impressora Bambu Lab via MQTT (pushall) para /printers/probe.
 * @param {Object} printer - { host, serial?, accessCode?/access_code? }
 * @param {Object} [options]
 * @returns {Promise<{ is_online: boolean, serial: string | null, status: string, state: Object | null }>}
 */
export async function queryBambuState(printer, { timeoutMs = 4000, mqttConnect = mqtt.connect } = {}) {
    const host = String(printer?.host || '').trim()
    const accessCode = String(printer?.accessCode || printer?.access_code || '').trim()
    let serial = String(printer?.serial || '').trim()

    if (!host) {
        throw new Error('host is required')
    }

    if (!serial) {
        serial = (await resolveBambuSerialFromTls(host, { ports: [8883, 990, 6000] })) || ''
    }

    if (!serial || !accessCode) {
        return {
            is_online: false,
            serial: serial || null,
            status: 'OFFLINE',
            state: null,
            needsTcpFallback: true,
        }
    }

    return new Promise((resolve) => {
        let settled = false
        let client = null
        let overallTimer = null
        let graceTimer = null
        let mergedPrint = {}
        let hasPrintPayload = false
        let scheduledPushallFinish = false

        const buildState = () => {
            const mappedStatus = mergedPrint.gcode_state || mergedPrint.mc_print_stage !== undefined
                ? mapBambuPrintStatus(mergedPrint.gcode_state || 'IDLE', mergedPrint.mc_print_stage)
                : 'IDLE'

            const state = {
                online: true,
                status: mappedStatus,
            }

            if (typeof mergedPrint.mc_percent === 'number') state.progress = mergedPrint.mc_percent
            if (mergedPrint.subtask_name) state.file = mergedPrint.subtask_name
            if (typeof mergedPrint.mc_remaining_time === 'number') state.timeRemaining = mergedPrint.mc_remaining_time
            if (typeof mergedPrint.nozzle_temper === 'number') state.hotendTemp = mergedPrint.nozzle_temper
            if (typeof mergedPrint.nozzle_target_temper === 'number') state.hotendTempTarget = mergedPrint.nozzle_target_temper
            if (typeof mergedPrint.bed_temper === 'number') state.bedTemp = mergedPrint.bed_temper
            if (typeof mergedPrint.bed_target_temper === 'number') state.bedTempTarget = mergedPrint.bed_target_temper
            if (typeof mergedPrint.chamber_temper === 'number') state.chamberTemp = mergedPrint.chamber_temper
            if (typeof mergedPrint.layer_num === 'number') state.currentLayer = mergedPrint.layer_num
            if (typeof mergedPrint.total_layer_num === 'number') state.totalLayers = mergedPrint.total_layer_num
            if (mergedPrint.ams && typeof mergedPrint.ams === 'object') state.ams = mergedPrint.ams
            if (mergedPrint.vt_tray && typeof mergedPrint.vt_tray === 'object') state.vt_tray = mergedPrint.vt_tray

            return state
        }

        const finish = (result) => {
            if (settled) return
            settled = true
            if (overallTimer) clearTimeout(overallTimer)
            if (graceTimer) clearTimeout(graceTimer)
            if (client) {
                try {
                    client.removeAllListeners?.()
                    client.on?.('error', () => {})
                    client.end?.(true)
                } catch {
                    // ignore
                }
                client = null
            }
            resolve(result)
        }

        overallTimer = setTimeout(() => {
            if (hasPrintPayload) {
                const state = buildState()
                finish({ is_online: true, serial, status: state.status, state })
            } else {
                finish({ is_online: false, serial, status: 'OFFLINE', state: null, needsTcpFallback: true })
            }
        }, timeoutMs)

        try {
            client = mqttConnect(`mqtts://${host}:8883`, {
                username: 'bblp',
                password: accessCode,
                clientId: `webslicer_probe_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
                connectTimeout: Math.min(timeoutMs, 3000),
                rejectUnauthorized: false,
                clean: true,
                reconnectPeriod: 0,
            })
        } catch {
            finish({ is_online: false, serial, status: 'OFFLINE', state: null, needsTcpFallback: true })
            return
        }

        client.on('connect', () => {
            const reportTopic = `device/${serial}/report`
            const requestTopic = `device/${serial}/request`
            client.subscribe(reportTopic, (err) => {
                if (err) {
                    finish({ is_online: false, serial, status: 'OFFLINE', state: null, needsTcpFallback: true })
                    return
                }
                client.publish(
                    requestTopic,
                    JSON.stringify({ pushing: { sequence_id: '0', command: 'pushall' } }),
                )
            })
        })

        client.on('message', (_topic, message) => {
            try {
                const data = JSON.parse(message.toString())
                if (data?.print && typeof data.print === 'object') {
                    hasPrintPayload = true
                    const nextAms = data.print.ams
                    const nextVtTray = data.print.vt_tray
                    mergedPrint = {
                        ...mergedPrint,
                        ...data.print,
                    }
                    if (nextAms && typeof nextAms === 'object') {
                        mergedPrint.ams = {
                            ...(mergedPrint.ams || {}),
                            ...nextAms,
                            ...(Array.isArray(nextAms.ams) ? { ams: nextAms.ams } : {}),
                        }
                    }
                    if (nextVtTray && typeof nextVtTray === 'object') {
                        mergedPrint.vt_tray = {
                            ...(mergedPrint.vt_tray || {}),
                            ...nextVtTray,
                        }
                    }

                    const hasPushallDetails = Boolean(mergedPrint.ams || mergedPrint.vt_tray)
                    if (hasPushallDetails && !scheduledPushallFinish) {
                        scheduledPushallFinish = true
                        if (graceTimer) clearTimeout(graceTimer)
                        graceTimer = setTimeout(() => {
                            const state = buildState()
                            finish({ is_online: true, serial, status: state.status, state })
                        }, 80)
                    } else if (!graceTimer) {
                        graceTimer = setTimeout(() => {
                            const state = buildState()
                            finish({ is_online: true, serial, status: state.status, state })
                        }, 600)
                    }
                }
            } catch {
                // ignore malformed MQTT message
            }
        })

        client.on('error', () => {
            finish({ is_online: false, serial, status: 'OFFLINE', state: null, needsTcpFallback: true })
        })
    })
}

/**
 * Normaliza entradas `gcode` (string/array) e `commands` (array/string) para linhas de G-code nao vazias,
 * sem duplicar quando o cliente envia ambos representando o mesmo script.
 */
export function normalizeGcodeLines(gcode, commands) {
    const lines = []
    const pushText = (value) => {
        for (const raw of String(value || '').split(/\r?\n/)) {
            const trimmed = raw.trim()
            if (trimmed) lines.push(trimmed)
        }
    }

    if (Array.isArray(commands) && commands.length > 0) {
        for (const item of commands) {
            if (item !== undefined && item !== null) pushText(item)
        }
        return lines
    }

    if (typeof commands === 'string' && commands.trim()) {
        pushText(commands)
        return lines
    }

    if (Array.isArray(gcode)) {
        for (const item of gcode) {
            if (item !== undefined && item !== null) pushText(item)
        }
    } else if (typeof gcode === 'string') {
        pushText(gcode)
    }

    return lines
}

/**
 * Despacha um payload `print.*` no broker MQTT TLS (8883) da Bambu Lab,
 * reutilizando a conexao ativa ou abrindo uma conexao pontual e validando a resposta.
 */
async function dispatchBambuPrintCommand(printer, payload, {
    timeoutMs = 5000,
    ackWaitMs = 400,
    mqttConnect = mqtt.connect,
} = {}) {
    const host = String(printer?.host || '').trim()
    const accessCode = String(printer?.accessCode || printer?.access_code || '').trim()
    let serial = String(printer?.serial || '').trim()

    if (!host) {
        throw new Error('printer.host is required')
    }

    const commandName = payload?.print?.command || ''
    const sequenceId = String(payload?.print?.sequence_id ?? '0')

    // Reutiliza conexao MQTT ja ativa no monitor quando disponivel
    if (printer?.connection && typeof printer.connection.isConnected === 'function' && printer.connection.isConnected()) {
        const ok = printer.connection.sendCommand(payload)
        if (!ok) {
            throw new Error(`Failed to send ${commandName} over active Bambu MQTT connection`)
        }
        return {
            ok: true,
            success: true,
            host,
            serial: serial || null,
            sequenceId,
            command: commandName,
            transport: 'active-mqtt',
        }
    }

    if (!serial) {
        serial = (await resolveBambuSerialFromTls(host, { ports: [8883, 990, 6000] })) || ''
    }
    if (!serial) {
        throw new Error(`Could not resolve Bambu serial from TLS certificate at ${host}:8883`)
    }
    if (!accessCode) {
        throw new Error('Bambu Lab accessCode is required')
    }

    return new Promise((resolve, reject) => {
        let settled = false
        let client = null
        let overallTimer = null
        let ackTimer = null

        const cleanup = () => {
            if (overallTimer) clearTimeout(overallTimer)
            if (ackTimer) clearTimeout(ackTimer)
            if (client) {
                try {
                    client.removeAllListeners?.()
                    client.on?.('error', () => {})
                    client.end?.(true)
                } catch {
                    // ignore
                }
                client = null
            }
        }

        const succeed = (result) => {
            if (settled) return
            settled = true
            cleanup()
            resolve(result)
        }

        const fail = (err) => {
            if (settled) return
            settled = true
            cleanup()
            reject(err instanceof Error ? err : new Error(String(err)))
        }

        overallTimer = setTimeout(() => {
            fail(new Error(`Timeout connecting to Bambu MQTT broker at ${host}:8883`))
        }, timeoutMs)

        try {
            client = mqttConnect(`mqtts://${host}:8883`, {
                username: 'bblp',
                password: accessCode,
                clientId: `webslicer_cmd_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
                connectTimeout: Math.min(timeoutMs, 3500),
                rejectUnauthorized: false,
                clean: true,
                reconnectPeriod: 0,
            })
        } catch (err) {
            fail(err)
            return
        }

        client.on('connect', () => {
            const reportTopic = `device/${serial}/report`
            const requestTopic = `device/${serial}/request`

            client.subscribe(reportTopic, (subErr) => {
                if (subErr) {
                    fail(new Error(`Failed to subscribe ${reportTopic}: ${subErr.message}`))
                    return
                }
                client.publish(requestTopic, JSON.stringify(payload), (pubErr) => {
                    if (pubErr) {
                        fail(new Error(`Failed to publish ${commandName} to ${requestTopic}: ${pubErr.message}`))
                        return
                    }
                    ackTimer = setTimeout(() => {
                        succeed({
                            ok: true,
                            success: true,
                            host,
                            serial,
                            sequenceId,
                            command: commandName,
                            transport: 'mqtts-8883',
                        })
                    }, ackWaitMs)
                })
            })
        })

        client.on('message', (_topic, message) => {
            try {
                const msg = JSON.parse(message.toString())
                const p = msg?.print
                if (p && p.command === commandName && (!p.sequence_id || String(p.sequence_id) === sequenceId)) {
                    const resultStr = String(p.result || '').toLowerCase()
                    if (resultStr && resultStr !== 'success') {
                        fail(new Error(p.reason || `Printer rejected ${commandName} (${p.result})`))
                        return
                    }
                    succeed({
                        ok: true,
                        success: true,
                        host,
                        serial,
                        sequenceId,
                        command: commandName,
                        result: p.result || 'success',
                        transport: 'mqtts-8883',
                    })
                }
            } catch {
                // ignore unrelated or malformed report messages
            }
        })

        client.on('error', (err) => {
            fail(new Error(`Bambu MQTT error at ${host}:8883: ${err?.message || err}`))
        })
    })
}

/**
 * Despacha linhas G-code via `print.gcode_line` no broker MQTT TLS (8883) da Bambu Lab.
 */
export async function sendBambuGcode(printer, { gcode, commands } = {}, options = {}) {
    const lines = normalizeGcodeLines(gcode, commands)
    if (lines.length === 0) {
        throw new Error('gcode or commands is required')
    }

    const param = `${lines.join('\n')}\n`
    const payload = {
        print: {
            sequence_id: '0',
            command: 'gcode_line',
            param,
        },
    }

    const res = await dispatchBambuPrintCommand(printer, payload, options)
    return {
        ...res,
        linesCount: lines.length,
    }
}

/**
 * Executa controle de impressao Bambu Lab (`pause`, `resume`, `cancel`, `restart`) via MQTT TLS (8883).
 */
export async function sendBambuControl(printer, { action, file, filename } = {}, options = {}) {
    const normalizedAction = String(action || '').trim().toLowerCase()
    const COMMAND_MAP = {
        pause: 'pause',
        resume: 'resume',
        cancel: 'stop',
    }

    let payload
    if (COMMAND_MAP[normalizedAction]) {
        payload = {
            print: {
                sequence_id: '0',
                command: COMMAND_MAP[normalizedAction],
            },
        }
    } else if (normalizedAction === 'restart') {
        const host = String(printer?.host || '').trim()
        let serial = String(printer?.serial || '').trim()
        if (!serial && host && !(printer?.connection?.isConnected?.())) {
            serial = (await resolveBambuSerialFromTls(host, { ports: [8883, 990, 6000] })) || ''
        }

        const requestedFile = String(file || filename || '').trim()
        const lastJob = getLastBambuPrintJob({ serial, host })
        const normalizedRequested = requestedFile ? normalizeBambuRemoteFilename(requestedFile) : ''

        const matchesLastJob = Boolean(
            lastJob && (
                !requestedFile ||
                lastJob.remoteName === requestedFile ||
                lastJob.subtaskName === requestedFile ||
                lastJob.remoteName === normalizedRequested
            ),
        )

        if (matchesLastJob) {
            payload = {
                print: {
                    command: 'project_file',
                    param: lastJob.archivePlatePath || 'Metadata/plate_1.gcode',
                    url: `file:///sdcard/${lastJob.remoteName}`,
                    subtask_name: lastJob.subtaskName || path.posix.basename(lastJob.remoteName, '.gcode.3mf'),
                    md5: lastJob.md5 || '',
                    flow_cali: lastJob.flowCalibration ?? true,
                    layer_inspect: lastJob.layerInspect ?? true,
                    timelapse: lastJob.timelapse ?? false,
                    vibration_cali: lastJob.vibrationCalibration ?? true,
                    bed_leveling: lastJob.bedLeveling ?? true,
                    bed_type: lastJob.bedType || 'textured_plate',
                    use_ams: lastJob.useAms ?? true,
                    ...(lastJob.amsMapping ? { ams_mapping: lastJob.amsMapping } : {}),
                    profile_id: '0',
                    project_id: '0',
                    sequence_id: '0',
                    subtask_id: '0',
                    task_id: '0',
                },
            }
        } else {
            const fallbackFile = requestedFile || String(printer?.state?.file || '').trim()
            if (!fallbackFile) {
                throw new Error('file or filename is required to restart Bambu print')
            }
            const remoteName = normalizeBambuRemoteFilename(fallbackFile)
            const plateMatch = remoteName.match(/plate_(\d+)/i)
            const platePath = plateMatch ? `Metadata/plate_${plateMatch[1]}.gcode` : 'Metadata/plate_1.gcode'

            payload = {
                print: {
                    command: 'project_file',
                    param: platePath,
                    url: `ftp://${remoteName}`,
                    subtask_name: path.posix.basename(remoteName, '.gcode.3mf'),
                    md5: '',
                    flow_cali: true,
                    layer_inspect: true,
                    timelapse: false,
                    vibration_cali: true,
                    bed_leveling: true,
                    bed_type: 'textured_plate',
                    use_ams: true,
                    profile_id: '0',
                    project_id: '0',
                    sequence_id: '0',
                    subtask_id: '0',
                    task_id: '0',
                },
            }
        }

        const effectivePrinter = serial ? { ...printer, serial } : printer
        const res = await dispatchBambuPrintCommand(effectivePrinter, payload, options)
        return {
            ...res,
            action: normalizedAction,
        }
    } else {
        throw new Error(`Invalid control action: ${action}. Expected pause, resume, cancel, or restart`)
    }

    const res = await dispatchBambuPrintCommand(printer, payload, options)
    return {
        ...res,
        action: normalizedAction,
    }
}


/**
 * Configura cor e tipo de filamento em um slot do AMS (0..15) ou no carretel externo (254 / vt_tray) via MQTT TLS (8883).
 */
export async function sendBambuFilamentSetting(printer, {
    slotIndex,
    color,
    materialType,
    trayInfoIdx,
    settingId = '',
    nozzleTempMin,
    nozzleTempMax,
} = {}, options = {}) {
    const idx = Number(slotIndex)
    if (!Number.isInteger(idx) || (idx < 0 || (idx > 15 && idx !== EXTERNAL_SPOOL_SLOT_INDEX))) {
        throw new Error(`Invalid Bambu filament slotIndex: ${slotIndex}. Expected 0..15 or ${EXTERNAL_SPOOL_SLOT_INDEX} (external spool)`)
    }

    const isExternal = idx === EXTERNAL_SPOOL_SLOT_INDEX
    const amsId = isExternal ? 255 : Math.floor(idx / 4)
    const slotId = isExternal ? 0 : (idx % 4)
    const hexColor = normalizeHexColor(color, '#888888')
    const colorRgba = `${hexColor.slice(1)}FF`.toUpperCase()
    const normalizedMaterial = normalizeMaterialType(materialType) || 'PLA'
    const profile = getBambuMaterialProfile(normalizedMaterial)

    const payload = {
        print: {
            command: 'ams_filament_setting',
            sequence_id: String(Date.now()),
            ams_id: amsId,
            slot_id: slotId,
            tray_id: slotId,
            tray_info_idx: trayInfoIdx !== undefined ? String(trayInfoIdx) : profile.trayInfoIdx,
            setting_id: String(settingId || ''),
            tray_color: colorRgba,
            tray_type: normalizedMaterial,
            nozzle_temp_min: Number.isFinite(Number(nozzleTempMin)) ? Number(nozzleTempMin) : profile.nozzleTempMin,
            nozzle_temp_max: Number.isFinite(Number(nozzleTempMax)) ? Number(nozzleTempMax) : profile.nozzleTempMax,
        },
    }

    const res = await dispatchBambuPrintCommand(printer, payload, options)

    // Atualiza estado em memoria imediatamente para probes subsequentes
    if (printer && typeof printer === 'object') {
        if (!printer.state || typeof printer.state !== 'object') {
            printer.state = {}
        }
        if (isExternal) {
            printer.state.vt_tray = {
                ...(printer.state.vt_tray || {}),
                id: '254',
                tray_type: normalizedMaterial,
                tray_color: colorRgba,
            }
        } else {
            if (!printer.state.ams || typeof printer.state.ams !== 'object') {
                printer.state.ams = { ams: [] }
            }
            const units = Array.isArray(printer.state.ams.ams) ? [...printer.state.ams.ams] : []
            let unit = units.find(u => Number(u?.id) === amsId)
            if (!unit) {
                unit = { id: String(amsId), tray: [] }
                units.push(unit)
            }
            const trays = Array.isArray(unit.tray) ? [...unit.tray] : []
            const existingTrayIdx = trays.findIndex(t => Number(t?.id) === slotId)
            const nextTray = {
                ...(existingTrayIdx >= 0 ? trays[existingTrayIdx] : {}),
                id: String(slotId),
                tray_type: normalizedMaterial,
                tray_color: colorRgba,
                cols: [colorRgba],
            }
            if (existingTrayIdx >= 0) trays[existingTrayIdx] = nextTray
            else trays.push(nextTray)
            unit.tray = trays
            printer.state.ams = { ...printer.state.ams, ams: units }
        }
    }

    return {
        ...res,
        slotIndex: idx,
        amsId,
        slotId,
        isExternal,
        color: hexColor,
        materialType: normalizedMaterial,
    }
}
