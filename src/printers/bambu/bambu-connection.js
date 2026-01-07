/**
 * Gerenciador de conexao para impressoras Bambu Lab
 */

import { createBambuClient } from '../../bambu-client.js'
import { createReconnectManager } from '../../utils/reconnect-manager.js'
import { startBambuSnapshotCapture, stopSnapshotCapture } from './bambu-snapshot.js'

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
            printer.reconnectManager.scheduleReconnect()
            return
        }

        const printerHost = printer.host
        const connected = await client.connect(() => {
            if (!client.isConnected()) {
                console.log(`> ${printer.name}: Conexao MQTT perdida. Agendando reconexao...`)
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

