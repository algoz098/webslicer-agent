/**
 * Cliente MQTT para Anycubic Cloud
 * Permite receber updates em tempo real das impressoras
 * Baseado no hass-anycubic_cloud: https://github.com/WaresWichall/hass-anycubic_cloud
 */

import mqtt from 'mqtt'
import { EventEmitter } from 'events'

const MQTT_BROKER_URL = 'mqtts://mqtt-universe.anycubic.com:8883'

/**
 * Estados de impressao (baseado no AnycubicPrintStatus)
 */
export const AnycubicPrintStatus = {
    UNKNOWN: -1,
    IDLE: 0,
    PRINTING: 1,
    PAUSED: 2,
    COMPLETE: 3,
    STOPPED: 4,
    FAILED: 5,
    DOWNLOADING: 6,
    CHECKING: 7,
    PREHEATING: 8,
}

/**
 * Mapeia status numerico para string
 */
export function mapPrintStatus(status) {
    const statusMap = {
        [AnycubicPrintStatus.IDLE]: 'IDLE',
        [AnycubicPrintStatus.PRINTING]: 'PRINTING',
        [AnycubicPrintStatus.PAUSED]: 'PAUSED',
        [AnycubicPrintStatus.COMPLETE]: 'COMPLETE',
        [AnycubicPrintStatus.STOPPED]: 'STOPPED',
        [AnycubicPrintStatus.FAILED]: 'ERROR',
        [AnycubicPrintStatus.DOWNLOADING]: 'DOWNLOADING',
        [AnycubicPrintStatus.CHECKING]: 'CHECKING',
        [AnycubicPrintStatus.PREHEATING]: 'PREHEATING',
    }
    return statusMap[status] || 'UNKNOWN'
}

/**
 * Cria cliente MQTT para Anycubic
 * @param {Object} options - Opcoes de conexao
 * @param {string} options.userId - ID do usuario Anycubic
 * @param {string} options.token - Token de autenticacao
 * @returns {Object} Cliente MQTT com EventEmitter
 */
export function createAnycubicMqttClient(options) {
    const { userId, token } = options
    const emitter = new EventEmitter()
    let client = null
    let isConnected = false

    const clientId = `anycubic_${userId}_${Date.now()}`
    const topic = `anycubicCloud/v2/printer/public/${userId}`

    /**
     * Processa mensagem MQTT recebida
     */
    function processMessage(message) {
        try {
            const data = JSON.parse(message.toString())
            
            // Extrair dados da impressora
            if (data.printer) {
                const printerState = parsePrinterData(data.printer)
                emitter.emit('printerUpdate', printerState)
            }

            // Extrair dados do projeto/impressao atual
            if (data.project) {
                const projectState = parseProjectData(data.project)
                emitter.emit('projectUpdate', projectState)
            }

            // Extrair dados do ACE/Multi Color Box
            if (data.multi_color_box) {
                const aceState = parseAceData(data.multi_color_box)
                emitter.emit('aceUpdate', aceState)
            }

            // Emitir dados brutos para debug
            emitter.emit('rawMessage', data)
        } catch (error) {
            console.error('Failed to parse MQTT message:', error.message)
        }
    }

    /**
     * Parseia dados da impressora
     */
    function parsePrinterData(printer) {
        return {
            id: printer.id,
            name: printer.name,
            model: printer.machine_type,
            online: printer.status === 1,
            status: mapPrintStatus(printer.print_status ?? AnycubicPrintStatus.IDLE),
            firmware: printer.fw_version,
            ip: printer.ip,
            wifiSignal: printer.wifi_signal,
            hotendTemp: printer.curr_nozzle_temp,
            hotendTempTarget: printer.target_nozzle_temp,
            bedTemp: printer.curr_hotbed_temp,
            bedTempTarget: printer.target_hotbed_temp,
            fanSpeed: printer.fan_speed_pct,
            printSpeedPct: printer.print_speed_pct,
            speedMode: printer.speed_mode,
        }
    }

    /**
     * Parseia dados do projeto/impressao
     */
    function parseProjectData(project) {
        return {
            id: project.id,
            name: project.name,
            gcodeId: project.gcode_id,
            progress: project.progress ?? 0,
            printTime: project.print_time,
            remainingTime: project.remain_time,
            totalTime: project.total_time,
            currentLayer: project.curr_layer,
            totalLayers: project.total_layer,
            status: mapPrintStatus(project.print_status ?? AnycubicPrintStatus.IDLE),
            pauseReason: project.pause_reason,
            errorCode: project.error_code,
        }
    }

    /**
     * Parseia dados do ACE (Multi Color Box)
     */
    function parseAceData(aceList) {
        return aceList.map(ace => ({
            id: ace.id,
            connected: ace.status === 1,
            drying: ace.drying_status?.status === 1,
            dryingTemp: ace.drying_status?.target_temp,
            dryingRemaining: ace.drying_status?.remain_time,
            humidity: ace.humidity,
            temperature: ace.temp,
            slots: ace.slots?.map(slot => ({
                index: slot.index,
                color: slot.color ? { r: slot.color[0], g: slot.color[1], b: slot.color[2] } : null,
                materialType: slot.type,
                status: slot.status,
            })) || [],
        }))
    }

    return {
        emitter,

        /**
         * Conecta ao broker MQTT
         */
        async connect() {
            if (client && isConnected) {
                return
            }

            return new Promise((resolve, reject) => {
                client = mqtt.connect(MQTT_BROKER_URL, {
                    clientId,
                    username: userId,
                    password: token,
                    rejectUnauthorized: false,
                    reconnectPeriod: 5000,
                    keepalive: 60,
                })

                client.on('connect', () => {
                    isConnected = true
                    console.log(`MQTT connected to Anycubic Cloud for user ${userId}`)

                    client.subscribe(topic, (err) => {
                        if (err) {
                            console.error('Failed to subscribe to MQTT topic:', err.message)
                            reject(err)
                        } else {
                            console.log(`Subscribed to MQTT topic: ${topic}`)
                            emitter.emit('connected')
                            resolve()
                        }
                    })
                })

                client.on('message', (receivedTopic, message) => {
                    if (receivedTopic === topic) {
                        processMessage(message)
                    }
                })

                client.on('error', (error) => {
                    console.error('MQTT error:', error.message)
                    emitter.emit('error', error)
                    if (!isConnected) {
                        reject(error)
                    }
                })

                client.on('close', () => {
                    isConnected = false
                    emitter.emit('disconnected')
                })

                client.on('reconnect', () => {
                    console.log('MQTT reconnecting to Anycubic Cloud...')
                    emitter.emit('reconnecting')
                })
            })
        },

        /**
         * Desconecta do broker MQTT
         */
        disconnect() {
            if (client) {
                client.end(true)
                client = null
                isConnected = false
                console.log('MQTT disconnected from Anycubic Cloud')
            }
        },

        /**
         * Verifica se esta conectado
         */
        isConnected() {
            return isConnected
        },
    }
}

