/**
 * Gerenciador de conexao para impressoras Creality (K1/K2)
 */

import WebSocket from 'ws'
import axios from 'axios'
import { createReconnectManager } from '../../utils/reconnect-manager.js'
import { startK2SnapshotCapture, stopSnapshotCapture } from './creality-snapshot.js'
import { TIMEOUTS } from '../../config/constants.js'

/**
 * Busca estado inicial da impressora via HTTP
 * @param {string} host - IP da impressora
 * @param {string} token - Token de acesso
 * @returns {Promise<Object>}
 */
async function fetchInitialState(host, token) {
    const response = await axios.get(
        `http://${host}:7125/printer/objects/query?print_stats&extruder&heater_bed&fan&heater_fan&temperature_sensor&display_status&output_pin&virtual_sdcard`,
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

    if (virtualSdProgress !== undefined && virtualSdProgress !== null) {
        progress = virtualSdProgress * 100
    }

    if (printStats.state === 'PRINTING' && progress > 0 && printStats.print_duration > 0) {
        const progressFraction = progress / 100
        if (progressFraction < 1) {
            const estimatedTotalTime = printStats.print_duration / progressFraction
            timeRemaining = Math.round((estimatedTotalTime - printStats.print_duration) / 60)
        } else {
            timeRemaining = 0
        }
    }

    return { progress, timeRemaining }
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
}

/**
 * Processa atualizacao de status via WebSocket
 * @param {Object} printer - Referencia da impressora
 * @param {Object} status - Status recebido
 */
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
        printer.state.file = printStats.filename !== undefined ? printStats.filename : printer.state.file
        printer.state.timeElapsed = printStats.print_duration ?? printer.state.timeElapsed
        printer.state.filamentUsed = printStats.filament_used ?? printer.state.filamentUsed
        printer.state.currentLayer = printStats.current_layer ?? printer.state.currentLayer
        printer.state.totalLayers = printStats.total_layer ?? printer.state.totalLayers

        if (status.virtual_sdcard?.progress !== undefined) {
            printer.state.progress = status.virtual_sdcard.progress * 100
        }

        if (printStats.state === 'PRINTING' && printer.state.progress > 0 && printStats.print_duration > 0) {
            const progressFraction = printer.state.progress / 100
            if (progressFraction < 1) {
                const estimatedTotalTime = printStats.print_duration / progressFraction
                printer.state.timeRemaining = Math.round((estimatedTotalTime - printStats.print_duration) / 60)
            } else {
                printer.state.timeRemaining = 0
            }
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

    // Obter token de acesso
    const tokenUrl = `http://${printer.host}:7125/access/oneshot_token`
    let token
    try {
        const tokenResponse = await axios.get(tokenUrl)
        token = tokenResponse.data.result
    } catch (error) {
        throw new Error(`Failed to get oneshot token from ${printer.host}: ${error.message}`)
    }

    // Buscar estado inicial
    let data
    try {
        data = await fetchInitialState(printer.host, token)
    } catch (error) {
        throw new Error(`Failed to query printer objects from ${printer.host}: ${error.message}`)
    }

    processInitialState(printer, data)

    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://${printer.host}:7125/websocket?token=${token}`)

        ws.on('open', () => {
            console.log(`Connected to Creality printer at ${printer.host}`)
            printer.reconnectManager.resetAttempts()

            if (printer.type === 'k2') {
                startK2SnapshotCapture(printer)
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
                }
            } catch (error) {
                console.error('Error parsing message:', error)
            }
        })

        ws.on('error', (error) => {
            console.error(`WebSocket error for ${printer.name}:`, error)
            reject(error)
        })

        ws.on('close', () => {
            console.log(`Disconnected from ${printer.name}`)
            if (printer.state) {
                printer.state.online = false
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

