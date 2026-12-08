/**
 * Gerenciador de conexao para impressoras Creality (K1/K2)
 */

import WebSocket from 'ws'
import axios from 'axios'
import { createReconnectManager } from '../../utils/reconnect-manager.js'
import { startK2SnapshotCapture, stopSnapshotCapture, invalidateK2Snapshot } from './creality-snapshot.js'
import { connectCrealityNativeFallback, fetchCrealityVideoConfig, applyCrealityVideoMetadata } from './k1-native-connection.js'
import { TIMEOUTS } from '../../config/constants.js'
import { addPrinterMessage, MESSAGE_TYPES, MESSAGE_SEVERITY } from '../../services/printer-messages.js'
import { publishCameraError, isSocketConnected } from '../../services/backend-socket.js'

/**
 * Busca estado inicial da impressora via HTTP
 * @param {string} host - IP da impressora
 * @param {string} token - Token de acesso
 * @returns {Promise<Object>}
 */
async function fetchInitialState(host, token) {
    const response = await axios.get(
        `http://${host}:7125/printer/objects/query?print_stats&extruder&heater_bed&fan&heater_fan&temperature_sensor&display_status&output_pin&virtual_sdcard&webhooks&idle_timeout&pause_resume&gcode&custom_macro&fan_feedback&motor_control&prtouch_v3&filament_switch_sensor&box`,
        { params: { token }, timeout: TIMEOUTS.HTTP_REQUEST_MS }
    )
    return response.data
}

/**
 * Calcula progresso e tempo restante
 * @param {Object} printStats - Estatisticas de impressao
 * @param {number} virtualSdProgress - Progresso do SD virtual
 * @param {Object} currentState - Estado atual
 * @returns {Object}
 */
function calculateProgressAndTime(printStats, virtualSdProgress, currentState) {
    let progress = currentState?.progress ?? 0
    let timeRemaining = currentState?.timeRemaining ?? undefined

    // Tentar progress de multiplas fontes
    if (virtualSdProgress !== undefined && virtualSdProgress !== null) {
        progress = virtualSdProgress * 100
    } else if (printStats.progress !== undefined && printStats.progress !== null) {
        // Alguns forks do Klipper reportam progress diretamente no print_stats
        progress = printStats.progress * 100
    }

    // Calcular time remaining se estiver imprimindo OU pausado (manter estimativa)
    const isActive = printStats.state === 'PRINTING' || printStats.state === 'PAUSED'
    if (isActive && progress > 0 && printStats.print_duration > 0) {
        const progressFraction = progress / 100
        if (progressFraction < 1) {
            const estimatedTotalTime = printStats.print_duration / progressFraction
            timeRemaining = Math.round((estimatedTotalTime - printStats.print_duration) / 60)
        } else {
            timeRemaining = 0
        }
    }

    // Usar tempo estimado do metadata como fallback se disponivel
    if (timeRemaining === undefined && currentState?._metadata?.estimatedTime) {
        const elapsed = printStats.print_duration || 0
        timeRemaining = Math.round((currentState._metadata.estimatedTime - elapsed) / 60)
        if (timeRemaining < 0) timeRemaining = 0
    }

    return { progress, timeRemaining }
}

/**
 * Busca metadata do arquivo GCODE via Moonraker
 * Fornece numero total de camadas e tempo estimado
 * @param {string} host - IP da impressora
 * @param {string} token - Token de acesso
 * @param {string} filename - Nome do arquivo
 * @returns {Promise<Object|null>}
 */
async function fetchPrintMetadata(host, token, filename) {
    if (!filename) return null
    try {
        const encodedPath = encodeURIComponent(filename)
        const response = await axios.get(
            `http://${host}:7125/server/files/metadata?filename=${encodedPath}`,
            { params: { token }, timeout: TIMEOUTS.HTTP_REQUEST_MS }
        )
        const meta = response.data?.result
        if (!meta) return null
        return {
            totalLayer: meta.total_layer || meta.objects?.total_layer || undefined,
            estimatedTime: meta.estimated_time || meta.estimatedTime || undefined,
            filamentTotal: meta.filament_total || meta.filamentTotal || undefined,
            filamentName: meta.filament_name || undefined,
        }
    } catch (error) {
        // Metadata pode falhar se arquivo foi excluido ou nao e acessivel
        return null
    }
}

// Armazena ultimo erro processado para evitar duplicatas
const lastProcessedError = new Map()

/**
 * Processa e captura erros de status da impressora Klipper
 * @param {Object} printer - Referencia da impressora
 * @param {Object} status - Status recebido (print_stats, webhooks, etc)
 */
function processKlipperErrors(printer, status) {
    const printStats = status.print_stats
    const webhooks = status.webhooks

    // Verificar erro no print_stats.message
    if (printStats?.message && printStats.message.trim()) {
        const errorKey = `print_stats:${printStats.message}`
        const lastError = lastProcessedError.get(printer.host)

        if (lastError !== errorKey) {
            lastProcessedError.set(printer.host, errorKey)
            addPrinterMessage(printer, {
                type: MESSAGE_TYPES.ERROR,
                severity: MESSAGE_SEVERITY.HIGH,
                code: 'PRINT_ERROR',
                message: printStats.message,
                source: 'print_stats',
            })
        }
    }

    // Verificar estado de erro no webhooks
    if (webhooks?.state === 'error' || webhooks?.state === 'shutdown') {
        const errorKey = `webhooks:${webhooks.state}:${webhooks.state_message || ''}`
        const lastError = lastProcessedError.get(printer.host)

        if (lastError !== errorKey) {
            lastProcessedError.set(printer.host, errorKey)
            addPrinterMessage(printer, {
                type: MESSAGE_TYPES.ERROR,
                severity: webhooks.state === 'shutdown' ? MESSAGE_SEVERITY.CRITICAL : MESSAGE_SEVERITY.HIGH,
                code: webhooks.state.toUpperCase(),
                message: webhooks.state_message || `Printer in ${webhooks.state} state`,
                source: 'webhooks',
            })
        }
    }

    // Verificar se print_stats.state e ERROR
    if (printStats?.state?.toUpperCase() === 'ERROR') {
        const errorKey = `state:ERROR:${printStats.message || ''}`
        const lastError = lastProcessedError.get(printer.host)

        if (lastError !== errorKey) {
            lastProcessedError.set(printer.host, errorKey)
            addPrinterMessage(printer, {
                type: MESSAGE_TYPES.ERROR,
                severity: MESSAGE_SEVERITY.HIGH,
                code: 'PRINT_STATE_ERROR',
                message: printStats.message || 'Print failed with error',
                source: 'print_stats',
            })
        }
    }

    // Verificar erro no motor_control (K2 Plus)
    const motorControl = status.motor_control
    if (motorControl?.motor_ready === false) {
        const errorKey = 'motor_control:motor_not_ready'
        const lastError = lastProcessedError.get(printer.host)

        if (lastError !== errorKey) {
            lastProcessedError.set(printer.host, errorKey)
            addPrinterMessage(printer, {
                type: MESSAGE_TYPES.ERROR,
                severity: MESSAGE_SEVERITY.HIGH,
                code: 'MOTOR_NOT_READY',
                message: 'Motor is not ready - check for mechanical issues',
                source: 'motor_control',
            })
        }
    }

    // Verificar erro no sistema de corte (K2 Plus CFS)
    if (motorControl?.cut?.state === false) {
        const errorKey = 'motor_control:cut_error'
        const lastError = lastProcessedError.get(printer.host)

        if (lastError !== errorKey) {
            lastProcessedError.set(printer.host, errorKey)
            addPrinterMessage(printer, {
                type: MESSAGE_TYPES.ERROR,
                severity: MESSAGE_SEVERITY.HIGH,
                code: 'CUT_SYSTEM_ERROR',
                message: 'Cutting system error - check CFS cutter mechanism',
                source: 'motor_control',
            })
        }
    }

    // Verificar erro de conexao do CFS box
    const box = status.box
    if (box?.state && box.state !== 'connect' && box.state !== 'None') {
        const errorKey = `box:state:${box.state}`
        const lastError = lastProcessedError.get(printer.host)

        if (lastError !== errorKey) {
            lastProcessedError.set(printer.host, errorKey)
            addPrinterMessage(printer, {
                type: MESSAGE_TYPES.WARNING,
                severity: MESSAGE_SEVERITY.MEDIUM,
                code: 'CFS_BOX_STATE',
                message: `CFS box state: ${box.state}`,
                source: 'box',
            })
        }
    }

    // Verificar erro de retomada de impressao
    const pauseResume = status.pause_resume
    if (pauseResume?.resume_err === true) {
        const errorKey = 'pause_resume:resume_err'
        const lastError = lastProcessedError.get(printer.host)

        if (lastError !== errorKey) {
            lastProcessedError.set(printer.host, errorKey)
            addPrinterMessage(printer, {
                type: MESSAGE_TYPES.ERROR,
                severity: MESSAGE_SEVERITY.HIGH,
                code: 'RESUME_ERROR',
                message: 'Error resuming print - manual intervention required',
                source: 'pause_resume',
            })
        }
    }
}

/**
 * Limpa o cache de erros processados para uma impressora
 * @param {string} host - Host da impressora
 */
export function clearKlipperErrorCache(host) {
    lastProcessedError.delete(host)
}

/**
 * Processa estado inicial da impressora
 * @param {Object} printer - Referencia da impressora
 * @param {Object} data - Dados recebidos
 */
function processInitialState(printer, data) {
    const status = data?.result?.status
    if (!status) {
        throw new Error(`Invalid response: missing status`)
    }

    const printStats = status.print_stats
    if (!printStats) {
        throw new Error(`Invalid response: missing print_stats`)
    }

    const { progress, timeRemaining } = calculateProgressAndTime(
        printStats,
        status.virtual_sdcard?.progress,
        printer.state
    )

    printer.state = {
        online: true,
        status: (printStats.state || 'UNKNOWN').toUpperCase(),
        progress,
        file: printStats.filename || printer.state?.file || undefined,
        timeRemaining,
        timeElapsed: printStats.print_duration || 0,
        hotendTemp: status.extruder?.temperature || undefined,
        bedTemp: status.heater_bed?.temperature || undefined,
        fanSpeed: status.output_pin?.fan0?.value || undefined,
        fanHeatSpeed: status.output_pin?.fan1?.value || undefined,
        chamberTemp: status.temperature_sensor?.chamber_temp?.temperature || undefined,
        filamentUsed: printStats.filament_used || undefined,
        chamberTempTarget: status.temperature_sensor?.chamber_temp?.target || undefined,
        hotendTempTarget: status.extruder?.target || undefined,
        bedTempTarget: status.heater_bed?.target || undefined,
        fanSpeedTarget: undefined,
        chamberFanSpeedTarget: undefined,
        currentLayer: status.display_status?.current_layer || printStats.current_layer || undefined,
        totalLayers: status.display_status?.total_layer || printStats.total_layer || undefined,
    }

    // Processar erros de status na conexao inicial
    processKlipperErrors(printer, status)
}

// Armazena ultimas respostas de gcode processadas para evitar duplicatas
const lastGcodeResponse = new Map()

// Padroes de erro comuns em respostas de gcode
const GCODE_ERROR_PATTERNS = [
    /error/i,
    /failed/i,
    /fault/i,
    /blocked/i,
    /shutter/i,
    /bucket/i,
    /jam/i,
    /stuck/i,
    /timeout/i,
    /abort/i,
    /emergency/i,
    /thermal/i,
    /runaway/i,
]

/**
 * Processa respostas de gcode recebidas via WebSocket
 * Captura mensagens de erro que podem conter informacoes importantes
 * @param {Object} printer - Referencia da impressora
 * @param {Array} params - Parametros da notificacao
 */
function processGcodeResponse(printer, params) {
    if (!params || !Array.isArray(params)) return

    for (const response of params) {
        if (typeof response !== 'string') continue

        // Verificar se a resposta contem algum padrao de erro
        const isError = GCODE_ERROR_PATTERNS.some((pattern) => pattern.test(response))

        if (isError) {
            const errorKey = `gcode:${response.substring(0, 100)}`
            const lastError = lastGcodeResponse.get(printer.host)

            if (lastError !== errorKey) {
                lastGcodeResponse.set(printer.host, errorKey)
                console.log(`[K2] Gcode error detected for ${printer.name}: ${response}`)
                addPrinterMessage(printer, {
                    type: MESSAGE_TYPES.ERROR,
                    severity: MESSAGE_SEVERITY.HIGH,
                    code: 'GCODE_ERROR',
                    message: response,
                    source: 'gcode_response',
                })
            }
        }
    }
}

/**
 * Limpa o cache de respostas gcode processadas
 * @param {string} host - Host da impressora
 */
export function clearGcodeResponseCache(host) {
    lastGcodeResponse.delete(host)
}

/**
 * Processa atualizacao de status via WebSocket
 * @param {Object} printer - Referencia da impressora
 * @param {Object} status - Status recebido
 */
// Guarda ultimo filename para detectar nova impressao
const lastFilename = new Map()

function processStatusUpdate(printer, status) {
    if (!printer.state) {
        printer.state = {
            online: true,
            status: 'UNKNOWN',
            progress: 0,
        }
    }

    if (status.print_stats) {
        const printStats = status.print_stats
        printer.state.status = (printStats.state || printer.state.status).toUpperCase()
        printer.state.timeElapsed = printStats.print_duration ?? printer.state.timeElapsed
        printer.state.filamentUsed = printStats.filament_used ?? printer.state.filamentUsed

        // Detectar nova impressao para buscar metadata
        const newFile = printStats.filename
        const prevFile = lastFilename.get(printer.host)
        if (newFile && newFile !== prevFile && printStats.state === 'PRINTING') {
            lastFilename.set(printer.host, newFile)
            printer.state.file = newFile
            // Buscar metadata do arquivo em segundo plano
            const token = printer._oneshotToken
            if (token) {
                fetchPrintMetadata(printer.host, token, newFile).then(meta => {
                    if (meta) {
                        printer.state._metadata = meta
                        if (meta.totalLayer) printer.state.totalLayers = meta.totalLayer
                    }
                }).catch(() => {})
            }
        } else if (newFile) {
            printer.state.file = newFile
        }

        // Progresso de multiplas fontes
        let rawProgress = null
        if (status.virtual_sdcard?.progress !== undefined) {
            rawProgress = status.virtual_sdcard.progress
        } else if (printStats.progress !== undefined) {
            rawProgress = printStats.progress
        }
        if (rawProgress !== null) {
            printer.state.progress = rawProgress * 100
        }

        // Calcular tempo restante (funciona tambem quando pausado)
        const { timeRemaining } = calculateProgressAndTime(printStats, rawProgress, printer.state)
        if (timeRemaining !== undefined) {
            printer.state.timeRemaining = timeRemaining
        }

        // Camadas: fallback para metadata quando display_status nao disponivel
        if (printStats.current_layer !== undefined) {
            printer.state.currentLayer = printStats.current_layer
        }
        if (printStats.total_layer !== undefined) {
            printer.state.totalLayers = printStats.total_layer
        } else if (printer.state._metadata?.totalLayer && !printer.state.totalLayers) {
            printer.state.totalLayers = printer.state._metadata.totalLayer
        }
    }

    if (status.extruder) {
        printer.state.hotendTemp = status.extruder.temperature ?? printer.state.hotendTemp
        printer.state.hotendTempTarget = status.extruder.target ?? printer.state.hotendTempTarget
    }

    if (status.heater_bed) {
        printer.state.bedTemp = status.heater_bed.temperature ?? printer.state.bedTemp
        printer.state.bedTempTarget = status.heater_bed.target ?? printer.state.bedTempTarget
    }

    if (status.output_pin) {
        if (status.output_pin.fan0?.value !== undefined) {
            printer.state.fanSpeed = status.output_pin.fan0.value
        }
        if (status.output_pin.fan1?.value !== undefined) {
            printer.state.fanHeatSpeed = status.output_pin.fan1.value
        }
    }

    if (status.virtual_sdcard?.progress !== undefined) {
        printer.state.progress = status.virtual_sdcard.progress * 100
    }

    if (status.display_status) {
        printer.state.currentLayer = status.display_status.current_layer ?? printer.state.currentLayer
        printer.state.totalLayers = status.display_status.total_layer ?? printer.state.totalLayers
    }

    if (status.temperature_sensor?.chamber_temp) {
        printer.state.chamberTemp = status.temperature_sensor.chamber_temp.temperature ?? printer.state.chamberTemp
        printer.state.chamberTempTarget = status.temperature_sensor.chamber_temp.target ?? printer.state.chamberTempTarget
    }

    // CFS (Creality Filament System) - Processa dados do box
    if (status.box) {
        processCfsData(printer, status.box)
    }

    // Processar erros de status em tempo real
    processKlipperErrors(printer, status)
}

/**
 * Mapa de tipos de material do CFS Creality
 * Baseado nos codigos retornados pelo firmware
 */
const CFS_MATERIAL_TYPES = {
    '000001': 'PLA',
    '000002': 'ABS',
    '000003': 'PETG',
    '000004': 'TPU',
    '000005': 'PA',
    '000006': 'PC',
    '000007': 'ASA',
    '000008': 'PLA-CF',
    '000009': 'PA-CF',
    '000010': 'PET-CF',
}

/**
 * Converte cor hex do CFS (formato "0RRGGBB" ou "RRGGBB") para CSS
 * @param {string} hexColor - Cor em formato hex do CFS
 * @returns {string|null} - Cor em formato CSS (#RRGGBB) ou null
 */
function parseCfsColor(hexColor) {
    if (!hexColor || hexColor === '-1' || hexColor === 'None') return null

    // Remove o '0' inicial se presente (formato "0RRGGBB")
    let hex = hexColor.startsWith('0') ? hexColor.substring(1) : hexColor

    // Garante 6 caracteres
    hex = hex.padStart(6, '0')

    return `#${hex.toUpperCase()}`
}

/**
 * Processa dados do CFS (Creality Filament System)
 * Estrutura real: T1, T2, T3, T4 sao os boxes, cada um com 4 slots (A, B, C, D)
 * Cada box tem arrays: color_value, material_type, remain_len (4 elementos cada)
 * O slot externo (external) sempre deve ser mostrado pois nao e detectado automaticamente
 * @param {Object} printer - Referencia da impressora
 * @param {Object} boxData - Dados do CFS
 */
function processCfsData(printer, boxData) {
    // Inicializar array de filamentos se nao existir
    if (!printer.filaments) {
        printer.filaments = []
    }

    const filaments = []
    const slotNames = ['A', 'B', 'C', 'D']
    const boxNames = ['T1', 'T2', 'T3', 'T4']

    // Primeiro, adicionar o slot externo (sempre visivel)
    // O slot externo nao e detectado automaticamente pelo CFS
    // filament_rack contem info do filamento atualmente carregado
    // Nota: nao incluir campos com null pois o schema espera string ou undefined
    const externalSlot = {
        slot: 254, // ID do slot virtual/externo
        slotLabel: 'External',
        boxId: -1,
        boxName: 'External',
        slotIndex: 0,
        slotName: 'External',
        status: 'unknown', // Status desconhecido - precisa ser configurado manualmente
        isExternal: true,
    }
    filaments.push(externalSlot)

    // Iterar sobre os boxes T1, T2, T3, T4
    for (let boxIndex = 0; boxIndex < boxNames.length; boxIndex++) {
        const boxName = boxNames[boxIndex]
        const box = boxData[boxName]

        if (!box || box.state === 'None' || box.version === '-1') {
            // Box nao conectado
            continue
        }

        // Cada box tem 4 slots (A, B, C, D)
        for (let slotIndex = 0; slotIndex < 4; slotIndex++) {
            const colorValue = box.color_value?.[slotIndex]
            const materialCode = box.material_type?.[slotIndex]
            const remainLen = box.remain_len?.[slotIndex]
            const vender = box.vender?.[slotIndex]
            const slotName = slotNames[slotIndex]

            // Pular slots invalidos (box nao conectado)
            if (colorValue === '-1' || materialCode === '-1') continue

            const globalSlot = boxIndex * 4 + slotIndex // 0-15
            const slotLabel = `${boxName}${slotName}` // T1A, T1B, etc.

            // Determinar status do slot:
            // - 'loaded': filamento esta atualmente carregado na extrusora
            // - 'ready': slot tem filamento detectado e pronto para uso
            // - 'empty': slot sem filamento detectado (vender === "none" ou "-1")
            //
            // O campo 'vender' indica se há filamento detectado no slot:
            // - "none" ou "-1": sem filamento detectado
            // - "unknown" ou outro valor: filamento detectado (mesmo sem RFID válido)
            const isActiveSlot = box.filament === slotName
            const hasNoFilament = vender === 'none' || vender === '-1'

            let status
            if (isActiveSlot) {
                status = 'loaded'
            } else if (hasNoFilament) {
                status = 'empty'
            } else {
                status = 'ready'
            }

            // Para slots vazios, não mostrar cor/material configurado (pode ser configuração antiga)
            const isEmptySlot = status === 'empty'

            // Construir objeto filamento
            // Omitir campos com null para evitar erros de validacao no schema
            const filamentData = {
                slot: globalSlot,
                slotLabel,
                boxId: boxIndex,
                boxName,
                slotIndex,
                slotName,
                status,
                isExternal: false,
            }

            // Adicionar campos opcionais apenas quando tiverem valor valido
            if (!isEmptySlot) {
                const color = parseCfsColor(colorValue)
                if (color) filamentData.color = color
                filamentData.materialType = CFS_MATERIAL_TYPES[materialCode] || 'Unknown'
                filamentData.materialCode = materialCode
            }

            if (remainLen !== '-1') {
                filamentData.remainPercent = parseInt(remainLen, 10)
            }

            filaments.push(filamentData)
        }

        // Atualizar dados do box
        if (!printer.cfsBoxes) printer.cfsBoxes = {}
        printer.cfsBoxes[boxName] = {
            state: box.state,
            temperature: box.temperature !== 'None' ? parseFloat(box.temperature) : null,
            humidity: box.dry_and_humidity !== 'None' ? parseFloat(box.dry_and_humidity) : null,
            activeSlot: box.filament,
            version: box.version,
            sn: box.sn,
        }
    }

    // Atualizar dados gerais do CFS
    if (filaments.length > 0) {
        printer.filaments = filaments
        printer.hasCfs = true
        printer.cfsData = {
            state: boxData.state,
            autoRefill: boxData.auto_refill === 1,
            enable: boxData.enable === 1,
            activeFilament: boxData.filament,
            map: boxData.map,
        }

        // Log para debug (apenas na primeira vez)
        if (!printer._cfsLogged) {
            console.log(`> CFS detected for ${printer.name}: ${filaments.length} filaments`)
            printer._cfsLogged = true
        }
    }
}

/**
 * Gera payload de subscricao para o Moonraker
 * @returns {Object}
 */
function getSubscriptionPayload() {
    return {
        method: 'printer.objects.subscribe',
        jsonrpc: '2.0',
        params: {
            objects: {
                webhooks: null,
                configfile: null,
                mcu: null,
                gcode_move: null,
                print_stats: null,
                fan_feedback: null,
                custom_macro: null,
                idle_timeout: null,
                virtual_sdcard: null,
                heater_bed: null,
                pause_resume: null,
                'output_pin fan0': null,
                'output_pin fan1': null,
                'output_pin fan2': null,
                'output_pin LED': null,
                'output_pin power': null,
                probe: null,
                bed_mesh: null,
                display_status: null,
                exclude_object: null,
                motion_report: null,
                query_endstops: null,
                system_stats: null,
                manual_probe: null,
                toolhead: null,
                extruder: null,
                'temperature_sensor mcu_temp': null,
                'temperature_sensor chamber_temp': null,
                // CFS (Creality Filament System) - Multi Color Box
                box: null,
                // Motor control status (K2 Plus)
                motor_control: null,
            },
        },
    }
}

/**
 * Conecta a uma impressora Creality
 * @param {Object} printer - Dados da impressora
 * @returns {Promise<Object>}
 */
export async function connectToCrealityPrinter(printer) {
    // Criar gerenciador de reconexao se nao existir
    if (!printer.reconnectManager) {
        printer.reconnectManager = createReconnectManager({
            printerName: printer.name,
            connectFn: () => connectToCrealityPrinter(printer),
        })
    }

    // Limpar WebSocket anterior
    if (printer.ws) {
        try {
            printer.ws.removeAllListeners()
            printer.ws.close()
        } catch (err) {
            // Ignorar
        }
        printer.ws = null
    }

    const moonrakerPort = printer.port || 7125
    const tokenUrl = `http://${printer.host}:${moonrakerPort}/access/oneshot_token`
    let token = null
    let data = null

    try {
        const tokenResponse = await axios.get(tokenUrl, { timeout: TIMEOUTS.HTTP_REQUEST_MS })
        token = tokenResponse.data?.result
        printer._oneshotToken = token
        data = await fetchInitialState(printer.host, token)
    } catch (moonrakerError) {
        console.warn(`> [Creality] Moonraker unavailable on ${printer.host}:${moonrakerPort} (${moonrakerError.message}), trying Creality native WS :9999...`)
        try {
            const snapshotType = printer.type === 'k2' || /k2/i.test(`${printer.name || ''} ${printer.model || ''}`) ? 'k2' : 'k1'
            return await connectCrealityNativeFallback(printer, {
                snapshotType,
                defaultIdleStatus: 'IDLE',
                connectFn: () => connectToCrealityPrinter(printer),
            })
        } catch (nativeError) {
            if (printer.state) printer.state.online = false
            printer._disconnectedAt = Date.now()
            printer._disconnectReason = `Failed to connect to Creality printer: ${moonrakerError.message}`
            invalidateK2Snapshot(printer.host, printer._disconnectReason, 'PRINTER_DISCONNECTED')
            addPrinterMessage(printer, {
                type: MESSAGE_TYPES.ERROR,
                severity: MESSAGE_SEVERITY.HIGH,
                message: `Failed to connect to Creality printer: ${moonrakerError.message} / ${nativeError.message}`,
                source: 'connection',
            })
            printer.reconnectManager.scheduleReconnect()
            throw new Error(`Failed to connect to ${printer.host}: ${moonrakerError.message}`)
        }
    }

    printer._transportMode = 'moonraker-ws'
    printer._disconnectedAt = null
    printer._disconnectReason = null
    processInitialState(printer, data)

    // Se ja estiver imprimindo, buscar metadata do arquivo atual
    if (printer.state?.file && printer.state?.status === 'PRINTING') {
        fetchPrintMetadata(printer.host, token, printer.state.file).then(meta => {
            if (meta) {
                printer.state._metadata = meta
                if (meta.totalLayer) printer.state.totalLayers = meta.totalLayer
            }
        }).catch(() => {})
    }

    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://${printer.host}:7125/websocket?token=${token}`)

        ws.on('open', () => {
            console.log(`Connected to Creality printer at ${printer.host}`)
            printer.reconnectManager.resetAttempts()
            printer._disconnectedAt = null
            printer._disconnectReason = null

            if (printer.type === 'k2') {
                const syncAndStartCamera = async () => {
                    try {
                        const videoCfg = await fetchCrealityVideoConfig(printer.host, {
                            timeoutMs: 2500,
                            secureConnection: printer.secureConnection,
                            wssPort: printer.wssPort,
                            videoPort: printer.videoPort,
                        })
                        applyCrealityVideoMetadata(printer, videoCfg)
                    } catch {
                        // Fallback para sinalizacao HTTP :8000 caso /info ou WS nativo nao respondam
                    }
                    printer._refreshVideoConfig = async () => {
                        const refreshed = await fetchCrealityVideoConfig(printer.host, { timeoutMs: 2500 })
                        applyCrealityVideoMetadata(printer, refreshed)
                        return refreshed
                    }
                    if (printer.state?.online !== false) {
                        startK2SnapshotCapture(printer)
                    }
                }
                syncAndStartCamera()
            }

            ws.send(JSON.stringify(getSubscriptionPayload()))
            printer.ws = ws
            resolve(printer)
        })

        ws.on('message', (data) => {
            try {
                const message = JSON.parse(data)
                if (message.method === 'notify_status_update' && message.params?.[0]) {
                    processStatusUpdate(printer, message.params[0])
                } else if (message.method === 'notify_gcode_response') {
                    // Processa respostas de gcode que podem conter erros
                    processGcodeResponse(printer, message.params)
                } else if (message.method === 'notify_klippy_shutdown') {
                    // Klipper entrou em shutdown - erro critico
                    addPrinterMessage(printer, {
                        type: MESSAGE_TYPES.ERROR,
                        severity: MESSAGE_SEVERITY.CRITICAL,
                        code: 'KLIPPY_SHUTDOWN',
                        message: message.params?.[0] || 'Klipper has shutdown',
                        source: 'klippy',
                    })
                }
            } catch (error) {
                console.error('Error parsing message:', error)
            }
        })

        ws.on('error', (error) => {
            console.error(`WebSocket error for ${printer.name}:`, error)
            if (printer.state) {
                printer.state.online = false
            }
            printer._disconnectedAt = Date.now()
            printer._disconnectReason = `WebSocket connection error: ${error.message}`
            invalidateK2Snapshot(printer.host, printer._disconnectReason, 'PRINTER_DISCONNECTED')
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
            console.log(`Disconnected from ${printer.name}`)
            if (printer.state) {
                printer.state.online = false
            }
            printer._disconnectedAt = Date.now()
            printer._disconnectReason = 'Printer WebSocket disconnected'
            stopSnapshotCapture(printer)
            invalidateK2Snapshot(printer.host, printer._disconnectReason, 'PRINTER_DISCONNECTED')
            if (isSocketConnected()) {
                publishCameraError(printer.host, {
                    printerName: printer.name,
                    code: 'PRINTER_DISCONNECTED',
                    message: printer._disconnectReason,
                    printerOnline: false,
                }).catch(() => {})
            }
            printer.reconnectManager.scheduleReconnect()
        })
    })
}

/**
 * Desconecta de uma impressora Creality
 * @param {Object} printer - Dados da impressora
 */
export function disconnectCrealityPrinter(printer) {
    stopSnapshotCapture(printer)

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

// Exportar processCfsData para testes
export { processCfsData }
