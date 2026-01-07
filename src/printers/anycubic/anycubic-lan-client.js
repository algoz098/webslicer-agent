/**
 * Cliente LAN para Anycubic Kobra 3 Max e serie Kobra
 * Permite descoberta e comunicacao local via SSDP + MQTT
 *
 * Baseado na engenharia reversa do Anycubic Slicer Next:
 * - SSDP Discovery: libssdplib.dylib
 * - MQTT Local: libmach_mqtt.dylib, libMachMQTT.dylib
 *
 * Modelos suportados:
 * - Kobra 3 Max
 * - Kobra 3
 * - Kobra 3 V2
 * - Kobra S1
 * - Kobra 2 Pro
 */

import dgram from 'dgram'
import mqtt from 'mqtt'
import { EventEmitter } from 'events'
import { v4 as uuidv4 } from 'uuid'
import fs from 'fs'
import path from 'path'
import os from 'os'

// SSDP Discovery Config (extraido do libssdplib.dylib)
const SSDP_MULTICAST_IP = '239.255.255.250'
const SSDP_PORT = 1900
const SSDP_SERVICE_TYPE = 'ac:3dprinter'

// MQTT Config (extraido do libmach_mqtt.dylib e libmqtt_client.dylib)
// Nota: porta 9883 e usada para MQTT local, 8883 e para cloud
const MQTT_LOCAL_PORT = 9883
const MQTT_PROTOCOL = 'mqtts'

// Mensagem SSDP M-SEARCH
const SSDP_MSEARCH = [
    'M-SEARCH * HTTP/1.1',
    `Host: ${SSDP_MULTICAST_IP}:${SSDP_PORT}`,
    `ST: ${SSDP_SERVICE_TYPE}`,
    'Man: "ssdp:discover"',
    'MX: 5',
    '',
    ''
].join('\r\n')

/**
 * Comandos MQTT LAN suportados (extraidos do libmach_mqtt.dylib)
 */
export const AnycubicLanCommand = {
    // Controle de impressao
    PRINT: 'print',
    PAUSE: 'pause',
    RESUME: 'resume',
    STOP: 'stop',
    CANCEL: 'cancel',

    // Consultas
    QUERY: 'query',
    QUERY_INFO: 'queryInfo',
    REPORT_STATUS: 'reportStatus',
    REPORT_INFO: 'reportInfo',
    REPORT_VERSION: 'reportVersion',
    ONLINE_REPORT: 'onlineReport',
    WORK_REPORT: 'workReport',

    // Movimento
    AXIS: 'axis',
    MOVE: 'move',
    MOVE_TO_COORDINATES: 'moveToCoordinates',
    ZOFF: 'zoff',

    // Temperatura
    TEMPERATURE: 'tempature', // Nota: typo no protocolo original
    PREHEATING: 'preheating',

    // Arquivos
    LIST_UDISK: 'listUdisk',
    LIST_LOCAL: 'listLocal',
    DELETE_UDISK: 'deleteUdisk',
    DELETE_LOCAL: 'deleteLocal',

    // Filamento/ACE
    FILAMENT: 'filament',
    FEED_FILAMENT: 'feedFilament',
    FINISH_FEED_FILAMENT: 'finishFeedFilament',
    SET_AUTO_FEED: 'setAutoFeed',
    MULTI_COLOR_BOX: 'multiColorBox',
    SET_SLOT: 'setSlot',

    // Calibracao
    LEVELLING: 'levelling',

    // Camera/Video
    VIDEO: 'video',
    START_CAPTURE: 'startCapture',
    STOP_CAPTURE: 'stopCapture',

    // Outros
    UPDATE: 'update',
    NETWORK: 'network',
    WIFI: 'wifi',
    LIGHT: 'light',
    SCREEN_SAVER: 'screenSaver',
    INFO: 'info',
    RESET: 'reset',

    // Sistema (descoberto via engenharia reversa)
    GET_ACCESS_CODE: 'get_access_code',
}

// NOTA: Certificados do Anycubic Root CA e do Slicer Client NAO sao necessarios
// para conexao LAN. A conexao usa TLS sem verificacao de certificado (CERT_NONE).
// Os certificados foram mantidos comentados para referencia futura.
//
// O protocolo real usa credenciais dinamicas (username/password) geradas pela
// impressora durante o pareamento, NAO mTLS com certificados do cliente.

/**
 * Descriptografa dados do machine_list_of_LAN do AnycubicSlicerNext
 *
 * Algoritmo descoberto via engenharia reversa (ver docs/ANYCUBIC_REVERSE_ENGINEERING.md secao 14):
 * 1. Decode Base64 (primeiro nivel)
 * 2. Subtrair 5 de cada byte (mod 256)
 * 3. Adicionar padding '=' se necessario
 * 4. Decode Base64 (segundo nivel)
 * 5. Subtrair 5 de cada byte (mod 256)
 * 6. Resultado: JSON em texto plano
 *
 * @param {string} encryptedData - String criptografada do config
 * @returns {Array} Lista de objetos com dados das impressoras
 */
export function anycubicDecode(encryptedData) {
    function decodeStep(data) {
        // 1. Decode base64
        const decoded = Buffer.from(data, 'base64')
        // 2. Subtrair 5 de cada byte (mod 256)
        return Buffer.from([...decoded].map(b => (b - 5 + 256) % 256))
    }

    // Primeiro passo
    let result = decodeStep(encryptedData)

    // Converter para string e adicionar padding se necessario
    let resultStr = result.toString('ascii')
    const missingPadding = resultStr.length % 4
    if (missingPadding) {
        resultStr = resultStr + '='.repeat(4 - missingPadding)
    }

    // Segundo passo
    result = decodeStep(resultStr)

    // Parsear JSON
    return JSON.parse(result.toString('utf-8'))
}

/**
 * Criptografa dados para salvar no config do AnycubicSlicerNext
 *
 * Algoritmo inverso (ver docs/ANYCUBIC_REVERSE_ENGINEERING.md secao 14):
 * 1. Adicionar 5 a cada byte do JSON (mod 256)
 * 2. Encode Base64
 * 3. Adicionar 5 a cada byte (mod 256)
 * 4. Encode Base64
 * 5. Resultado: String criptografada para machine_list_of_LAN
 *
 * @param {Array} data - Lista de objetos com dados das impressoras
 * @returns {string} String criptografada para machine_list_of_LAN
 */
export function anycubicEncode(data) {
    function encodeStep(buffer) {
        // 1. Adicionar 5 a cada byte (mod 256)
        const transformed = Buffer.from(buffer.map(b => (b + 5) % 256))
        // 2. Encode base64
        return Buffer.from(transformed.toString('base64'))
    }

    // Serializar JSON
    const jsonBytes = Buffer.from(JSON.stringify(data))

    // Primeiro passo
    let result = encodeStep(jsonBytes)

    // Segundo passo
    result = encodeStep(result)

    return result.toString('ascii')
}

/**
 * Caminho do arquivo de configuracao do AnycubicSlicerNext
 * Contem as credenciais MQTT das impressoras pareadas
 */
function getSlicerConfigPath() {
    const homeDir = os.homedir()
    const platform = os.platform()

    if (platform === 'darwin') {
        return path.join(homeDir, 'Library', 'Application Support', 'AnycubicSlicerNext', 'AnycubicSlicerNext.conf')
    } else if (platform === 'win32') {
        return path.join(homeDir, 'AppData', 'Roaming', 'AnycubicSlicerNext', 'AnycubicSlicerNext.conf')
    } else {
        // Linux
        return path.join(homeDir, '.config', 'AnycubicSlicerNext', 'AnycubicSlicerNext.conf')
    }
}

/**
 * Le as credenciais das impressoras pareadas do arquivo de configuracao do AnycubicSlicerNext
 *
 * O arquivo contem uma chave "machine_list_of_LAN" com um JSON array de impressoras.
 * Existem dois formatos possiveis:
 *
 * Formato 1 (antigo - config file):
 * [
 *   {
 *     "dev_id": "hash de 32 caracteres",
 *     "dev_ip": "192.168.x.x",
 *     "mode_id": "20026",
 *     "mqtt_password": "senha dinamica",
 *     "mqtt_username": "usuario dinamico",
 *     "name": "Nome da impressora"
 *   }
 * ]
 *
 * Formato 2 (novo - descoberto via logs 2026-01-04):
 * [
 *   {
 *     "deviceType": "fdm",
 *     "broker": "mqtts://192.168.0.171:9883",
 *     "deviceId": "4333d2cb625a1ec7099b521ec69e10c6",
 *     "username": "user3HtOknyU",
 *     "password": "uoyASSNmUViUlnK",
 *     "devicecrt": "-----BEGIN CERTIFICATE-----\n...",
 *     "devicepk": "-----BEGIN RSA PRIVATE KEY-----\n...",
 *     "modeId": "20026",
 *     "modelName": "Anycubic Kobra 3 Max",
 *     "ip": "192.168.0.171",
 *     "uuid": "uuid:fdm:70-68-71-F1-B3-C6",
 *     "name": "Zeta"
 *   }
 * ]
 *
 * @returns {Array} Lista de impressoras com credenciais
 */
export function readSlicerCredentials() {
    const configPath = getSlicerConfigPath()

    if (!fs.existsSync(configPath)) {
        console.warn(`AnycubicSlicerNext config not found at: ${configPath}`)
        return []
    }

    try {
        const content = fs.readFileSync(configPath, 'utf-8')

        let rawValue = null

        // Tenta parsear como JSON primeiro (formato mais recente do config)
        try {
            const jsonConfig = JSON.parse(content)
            // Chave pode estar em diferentes locais dependendo da versao do slicer
            if (jsonConfig.anycubic_remote_printing?.machine_list_of_LAN) {
                rawValue = jsonConfig.anycubic_remote_printing.machine_list_of_LAN
            } else if (jsonConfig.machine_list_of_LAN) {
                rawValue = jsonConfig.machine_list_of_LAN
            }
        } catch {
            // Nao e JSON, tenta formato INI
            const lines = content.split('\n')
            for (const line of lines) {
                if (line.startsWith('machine_list_of_LAN')) {
                    const eqIndex = line.indexOf('=')
                    if (eqIndex !== -1) {
                        rawValue = line.substring(eqIndex + 1).trim()
                        break
                    }
                }
            }
        }

        if (!rawValue) {
            return []
        }

        let machines
        // Detecta se os dados estao criptografados ou em texto plano
        if (rawValue.startsWith('[')) {
            // Formato antigo: JSON em texto plano
            machines = JSON.parse(rawValue)
        } else {
            // Formato novo: dados criptografados (Base64 duplo + transformacao)
            // Ver docs/ANYCUBIC_REVERSE_ENGINEERING.md secao 14
            machines = anycubicDecode(rawValue)
        }

        return machines.map(m => {
            // Detecta formato baseado nos campos presentes
            if (m.broker) {
                // Formato 2 (novo - dados criptografados)
                return {
                    deviceId: m.deviceId,
                    ip: m.ip,
                    modeId: m.modeId,
                    username: m.username,
                    password: m.password,
                    name: m.name,
                    broker: m.broker,
                    uuid: m.uuid,
                    modelName: m.modelName,
                    deviceCert: m.devicecrt,
                    deviceKey: m.devicepk,
                    token: m.token,
                    cn: m.cn,
                    port: m.port,
                    status: m.status,
                    version: m.version?.firmware_version,
                }
            } else {
                // Formato 1 (antigo - texto plano)
                return {
                    deviceId: m.dev_id,
                    ip: m.dev_ip,
                    modeId: m.mode_id,
                    username: m.mqtt_username,
                    password: m.mqtt_password,
                    name: m.name,
                }
            }
        })
    } catch (error) {
        console.error('Failed to read AnycubicSlicerNext config:', error.message)
        return []
    }
}

/**
 * Encontra credenciais para uma impressora especifica pelo IP ou deviceId
 *
 * @param {Object} options - Opcoes de busca
 * @param {string} options.ip - IP da impressora (opcional)
 * @param {string} options.deviceId - Device ID da impressora (opcional)
 * @returns {Object|null} Credenciais da impressora ou null se nao encontrada
 */
export function findPrinterCredentials(options) {
    const { ip, deviceId } = options
    const credentials = readSlicerCredentials()

    for (const cred of credentials) {
        if (ip && cred.ip === ip) {
            return cred
        }
        if (deviceId && cred.deviceId === deviceId) {
            return cred
        }
    }

    return null
}

/**
 * Descobre impressoras Anycubic na rede local via SSDP
 * @param {number} timeout - Timeout em ms (default: 5000)
 * @returns {Promise<Array>} Lista de impressoras encontradas
 */
export async function discoverPrinters(timeout = 5000) {
    return new Promise((resolve) => {
        const printers = []
        const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })

        socket.on('message', (msg, rinfo) => {
            const response = msg.toString()
            const printer = parseSsdpResponse(response, rinfo.address)
            if (printer) {
                printers.push(printer)
            }
        })

        socket.on('error', (err) => {
            console.error('SSDP socket error:', err.message)
        })

        socket.bind(() => {
            socket.setBroadcast(true)
            socket.setMulticastTTL(4)
            socket.send(SSDP_MSEARCH, 0, SSDP_MSEARCH.length, SSDP_PORT, SSDP_MULTICAST_IP)
        })

        setTimeout(() => {
            socket.close()
            resolve(printers)
        }, timeout)
    })
}

/**
 * Parseia resposta SSDP
 */
/**
 * Parseia query string no formato key=value&key2=value2
 * (descoberto via engenharia reversa do parse_query em libssdplib.dylib)
 */
function parseQueryString(queryString) {
    const params = {}
    if (!queryString) return params

    // Remover '?' inicial se existir
    const query = queryString.startsWith('?') ? queryString.substring(1) : queryString

    for (const pair of query.split('&')) {
        const [key, value] = pair.split('=')
        if (key) {
            params[key.trim()] = value ? value.trim() : ''
        }
    }
    return params
}

function parseSsdpResponse(response, ip) {
    const info = { ip }
    const lines = response.split('\r\n')

    for (const line of lines) {
        const colonIndex = line.indexOf(':')
        if (colonIndex > 0) {
            const key = line.substring(0, colonIndex).trim().toLowerCase()
            const value = line.substring(colonIndex + 1).trim()
            info[key] = value
        }
    }

    // Verifica se e resposta de impressora Anycubic
    if (info.st && info.st.includes('ac:3dprinter')) {
        // Extrai parametros da query string no ST ou LOCATION
        // Formato: ac:3dprinter:XXX?modelId=YYY&cn=ZZZZ&ctrlType=lan
        // (descoberto via engenharia reversa - ver docs/ANYCUBIC_REVERSE_ENGINEERING.md)
        const stValue = info.st
        const queryStart = stValue.indexOf('?')
        if (queryStart !== -1) {
            const queryParams = parseQueryString(stValue.substring(queryStart))
            if (queryParams.modelId) info.modelId = queryParams.modelId
            if (queryParams.cn) info.cn = queryParams.cn // Access Code!
            if (queryParams.ctrlType) info.ctrlType = queryParams.ctrlType
        }

        // Tambem verifica LOCATION para query params
        if (info.location) {
            const locQueryStart = info.location.indexOf('?')
            if (locQueryStart !== -1) {
                const locParams = parseQueryString(info.location.substring(locQueryStart))
                if (locParams.modelId && !info.modelId) info.modelId = locParams.modelId
                if (locParams.cn && !info.cn) info.cn = locParams.cn
                if (locParams.ctrlType && !info.ctrlType) info.ctrlType = locParams.ctrlType
            }
        }

        return info
    }

    return null
}

/**
 * Estados de impressao normalizados
 */
export const PrinterState = {
    IDLE: 'idle',
    PRINTING: 'printing',
    PAUSED: 'paused',
    COMPLETE: 'complete',
    ERROR: 'error',
    PREPARING: 'preparing',
    PREHEATING: 'preheating',
    OFFLINE: 'offline',
}

/**
 * Parseia dados de resposta info/report e emite eventos tipados
 *
 * @param {EventEmitter} emitter - EventEmitter para emitir eventos
 * @param {string} topic - Topic MQTT
 * @param {Object} data - Dados da mensagem
 */
function parseAndEmitTypedEvents(emitter, topic, data) {
    // Resposta de info/report contendo estado completo da impressora
    if (data.type === 'info' && data.action === 'report' && data.data) {
        const info = data.data
        const project = info.project || {}

        // Determinar estado: priorizar project.print_status se existir
        let state = PrinterState.IDLE
        if (project.print_status !== undefined) {
            // print_status: 0=idle, 1=printing, 2=paused, 3=complete
            state = mapPrinterState(String(project.print_status))
        } else if (info.state) {
            state = mapPrinterState(info.state)
        }

        const printerInfo = {
            // Identificacao
            name: info.printerName || info.name,
            model: info.model,
            ip: info.ip,
            firmware: info.version,

            // Estado
            state: state,
            online: true,

            // Temperaturas
            hotendTemp: info.temp?.curr_nozzle_temp,
            hotendTempTarget: info.temp?.target_nozzle_temp,
            bedTemp: info.temp?.curr_hotbed_temp,
            bedTempTarget: info.temp?.target_hotbed_temp,

            // Progresso de impressao (priorizar dados do project)
            progress: project.progress ?? info.progress ?? 0,
            currentLayer: project.curr_layer ?? info.layer?.curr_layer,
            totalLayers: project.total_layers ?? info.layer?.total_layers,
            printTime: project.print_time ?? info.print_time,
            remainingTime: project.remain_time ?? info.remain_time,

            // Arquivo atual
            filename: project.filename || info.filename || info.gcode_name,

            // Fan e velocidade
            fanSpeed: info.fan_speed_pct,
            printSpeedPct: info.print_speed_pct,
            speedMode: info.speed_mode ?? project.print_speed_mode,

            // URLs
            uploadUrl: info.urls?.fileUploadurl,
            videoUrl: info.urls?.rtspUrl,

            // Dados brutos
            raw: info,
        }

        emitter.emit('printerInfo', printerInfo)

        // Emitir dados do ACE se presentes na resposta info
        if (info.multi_color_box) {
            const aceData = info.multi_color_box
            const aceInfo = Array.isArray(aceData) ? aceData.map(parseAceData) : [parseAceData(aceData)]
            emitter.emit('aceUpdate', aceInfo)
        }
    }

    // Report periodico de status
    if (data.type === 'status' || data.action === 'reportStatus') {
        const status = {
            state: mapPrinterState(data.state || data.data?.state),
            online: true,
            progress: data.progress ?? data.data?.progress ?? 0,
            hotendTemp: data.curr_nozzle_temp ?? data.data?.curr_nozzle_temp,
            bedTemp: data.curr_hotbed_temp ?? data.data?.curr_hotbed_temp,
        }
        emitter.emit('statusUpdate', status)
    }

    // Report de trabalho/impressao
    if (data.action === 'workReport' || data.type === 'work') {
        const work = data.data || data
        const workInfo = {
            filename: work.filename || work.gcode_name,
            progress: work.progress,
            currentLayer: work.curr_layer,
            totalLayers: work.total_layers,
            printTime: work.print_time,
            remainingTime: work.remain_time,
            state: mapPrinterState(work.state),
        }
        emitter.emit('workReport', workInfo)
    }

    // Report do ACE/Multi Color Box
    if (data.multi_color_box || data.data?.multi_color_box) {
        const aceData = data.multi_color_box || data.data.multi_color_box
        const aceInfo = Array.isArray(aceData) ? aceData.map(parseAceData) : [parseAceData(aceData)]
        emitter.emit('aceUpdate', aceInfo)
    }

    // Resposta de lista de arquivos
    if (data.action === 'listLocal' || data.action === 'listUdisk') {
        const files = data.data?.files || data.files || []
        emitter.emit('fileList', {
            location: data.action === 'listLocal' ? 'local' : 'usb',
            files: files.map(f => ({
                name: f.filename || f.name,
                size: f.size,
                time: f.time,
            })),
        })
    }

    // Erro
    if (data.code && data.code !== 200) {
        emitter.emit('commandError', {
            code: data.code,
            message: data.msg || data.message,
            msgid: data.msgid,
        })
    }
}

/**
 * Mapeia estado da impressora para formato normalizado
 */
function mapPrinterState(state) {
    if (!state) return PrinterState.IDLE

    const stateStr = String(state).toLowerCase()
    switch (stateStr) {
    case 'free':
    case 'idle':
    case '0':
        return PrinterState.IDLE
    case 'printing':
    case 'print':
    case 'busy':
    case '1':
        return PrinterState.PRINTING
    case 'paused':
    case 'pause':
    case '2':
        return PrinterState.PAUSED
    case 'complete':
    case 'finished':
    case '3':
        return PrinterState.COMPLETE
    case 'error':
    case 'failed':
    case '5':
        return PrinterState.ERROR
    case 'preparing':
    case '6':
    case '7':
        return PrinterState.PREPARING
    case 'preheating':
    case '8':
        return PrinterState.PREHEATING
    default:
        return PrinterState.IDLE
    }
}

/**
 * Parseia dados do ACE/Multi Color Box
 */
function parseAceData(ace) {
    return {
        id: ace.id ?? 0,
        connected: ace.status === 1,
        drying: ace.drying_status?.status === 1,
        dryingTemp: ace.drying_status?.target_temp,
        dryingRemaining: ace.drying_status?.remain_time,
        humidity: ace.humidity,
        temperature: ace.temp,
        slots: (ace.slots || []).map(slot => ({
            index: slot.index,
            color: slot.color ? {
                r: slot.color[0],
                g: slot.color[1],
                b: slot.color[2],
            } : null,
            materialType: slot.type,
            status: slot.status,
        })),
    }
}

/**
 * Cria cliente MQTT LAN para Anycubic
 *
 * IMPORTANTE: As credenciais MQTT sao DINAMICAS e geradas pela impressora durante o pareamento.
 * Elas NAO sao fixas como "bblp"/access_code que e usado no BambuLab.
 *
 * As credenciais podem ser obtidas de:
 * 1. Arquivo de config do AnycubicSlicerNext: ~/Library/Application Support/AnycubicSlicerNext/AnycubicSlicerNext.conf
 *    Chave: machine_list_of_LAN (JSON array com todas as impressoras pareadas)
 * 2. Resposta SSDP durante descoberta (quando a impressora envia as credenciais)
 *
 * @param {Object} options - Opcoes de conexao
 * @param {string} options.ip - IP da impressora
 * @param {string} options.username - Username MQTT dinamico (ex: "user3HtOknyU")
 * @param {string} options.password - Password MQTT dinamico (ex: "uoyASSNmUViUlnK")
 * @param {string} options.deviceId - Device ID da impressora (hash de 32 chars)
 * @param {string} options.modeId - Mode ID (modelo da impressora, ex: "20026" para Kobra 3 Max)
 * @returns {Object} Cliente MQTT LAN
 */
export function createAnycubicLanClient(options) {
    const { ip, username, password, deviceId, modeId, name } = options
    const printerName = name || ip // Nome para logs
    const emitter = new EventEmitter()
    let client = null
    let isConnected = false

    const clientId = `anycubic_lan_${Date.now()}`

    // Topics MQTT (descobertos via teste real - 2026-01-04)
    // Request: anycubic/anycubicCloud/v1/slicer/printer/{modeId}/{deviceId}/info
    // Response: anycubic/anycubicCloud/v1/printer/public/{modeId}/{deviceId}/response
    // Report: anycubic/anycubicCloud/v1/printer/public/{modeId}/{deviceId}/info/report
    const publishTopic = `anycubic/anycubicCloud/v1/slicer/printer/${modeId}/${deviceId}`
    const subscribeTopic = `anycubic/anycubicCloud/v1/printer/public/${modeId}/${deviceId}/#`

    return {
        emitter,

        /**
         * Conecta via MQTT local
         */
        async connect() {
            if (client && isConnected) return

            const brokerUrl = `${MQTT_PROTOCOL}://${ip}:${MQTT_LOCAL_PORT}`

            return new Promise((resolve, reject) => {
                // Configuracao TLS sem verificacao de certificado
                // Username/Password dinamicos gerados pela impressora
                client = mqtt.connect(brokerUrl, {
                    clientId,
                    username,
                    password,
                    rejectUnauthorized: false,
                    reconnectPeriod: 5000,
                    keepalive: 60,
                })

                client.on('connect', () => {
                    isConnected = true
                    console.log(`MQTT LAN connected to ${ip}`)

                    client.subscribe(subscribeTopic, (err) => {
                        if (err) {
                            reject(err)
                        } else {
                            emitter.emit('connected')
                            resolve()
                        }
                    })
                })

                client.on('message', (topic, message) => {
                    try {
                        const data = JSON.parse(message.toString())
                        // Log de todas as mensagens recebidas
                        console.log(`[MQTT-RX] ${printerName} topic=${topic}`)
                        console.log(JSON.stringify(data, null, 2))
                        // Emitir evento generico
                        emitter.emit('message', { topic, data })

                        // Parsear e emitir eventos especificos baseado no tipo de resposta
                        parseAndEmitTypedEvents(emitter, topic, data)
                    } catch (error) {
                        emitter.emit('rawMessage', { topic, message: message.toString() })
                    }
                })

                client.on('error', (error) => {
                    emitter.emit('error', error)
                    if (!isConnected) reject(error)
                })

                client.on('close', () => {
                    isConnected = false
                    emitter.emit('disconnected')
                })
            })
        },

        /**
         * Desconecta
         */
        disconnect() {
            if (client) {
                client.end(true)
                client = null
                isConnected = false
            }
        },

        /**
         * Envia comando para a impressora
         * @param {string} action - Tipo de acao
         * @param {Object} data - Dados do comando
         */
        sendCommand(action, data = {}) {
            if (!client || !isConnected) {
                throw new Error('Not connected')
            }

            const message = {
                action,
                msgid: uuidv4(),
                timestamp: Math.floor(Date.now() / 1000),
                data,
            }

            const topic = `${publishTopic}/${action}`
            console.log(`[MQTT-TX] ${printerName} topic=${topic}`)
            console.log(JSON.stringify(message, null, 2))
            client.publish(topic, JSON.stringify(message))
            return message.msgid
        },

        /**
         * Envia comando de sistema para a impressora
         * Formato especial usado para comandos como get_access_code
         * (descoberto via engenharia reversa - ver docs/ANYCUBIC_REVERSE_ENGINEERING.md)
         * @param {string} command - Nome do comando
         */
        sendSystemCommand(command) {
            if (!client || !isConnected) {
                throw new Error('Not connected')
            }

            // Formato descoberto via engenharia reversa do MachineObject::command_get_access_code
            const sequenceId = Date.now().toString()
            const message = {
                system: {
                    sequence_id: sequenceId,
                    command,
                },
            }

            const topic = `${publishTopic}/system`
            client.publish(topic, JSON.stringify(message))
            return sequenceId
        },

        /**
         * Solicita informacoes da impressora (formato TESTADO e FUNCIONANDO)
         * Este e o formato real descoberto via teste com a impressora em 2026-01-04
         *
         * @returns {string} msgid para correlacionar resposta
         */
        queryPrinterInfo() {
            if (!client || !isConnected) {
                throw new Error('Not connected')
            }

            const message = {
                type: 'info',
                action: 'query',
                msgid: uuidv4(),
                timestamp: Date.now(),
            }

            const topic = `${publishTopic}/info`
            client.publish(topic, JSON.stringify(message))
            return message.msgid
        },

        /**
         * Solicita status da impressora (formato antigo - pode nao funcionar)
         * @deprecated Use queryPrinterInfo() ao inves
         */
        queryStatus() {
            return this.sendCommand(AnycubicLanCommand.QUERY, {})
        },

        /**
         * Solicita info da impressora (formato antigo - pode nao funcionar)
         * @deprecated Use queryPrinterInfo() ao inves
         */
        queryInfo() {
            return this.sendCommand(AnycubicLanCommand.QUERY_INFO, {})
        },

        /**
         * Solicita report de status
         */
        requestStatusReport() {
            return this.sendCommand(AnycubicLanCommand.REPORT_STATUS, {})
        },

        /**
         * Solicita versao do firmware
         */
        requestVersion() {
            return this.sendCommand(AnycubicLanCommand.REPORT_VERSION, {})
        },

        /**
         * Solicita dados do ACE/Multi Color Box
         * @returns {string} msgid para correlacionar resposta
         */
        queryMultiColorBox() {
            return this.sendCommand(AnycubicLanCommand.MULTI_COLOR_BOX, {})
        },

        /**
         * Solicita o access_code da impressora
         * A resposta vem em: { system: { access_code: "XXXX-XXXX-XXXX-XXXX" } }
         * (descoberto via engenharia reversa - ver docs/ANYCUBIC_REVERSE_ENGINEERING.md)
         */
        requestAccessCode() {
            return this.sendSystemCommand(AnycubicLanCommand.GET_ACCESS_CODE)
        },

        // ========== Controle de Impressao ==========

        /**
         * Pausa a impressao atual
         */
        pausePrint() {
            return this.sendCommand(AnycubicLanCommand.PAUSE, {})
        },

        /**
         * Retoma a impressao pausada
         */
        resumePrint() {
            return this.sendCommand(AnycubicLanCommand.RESUME, {})
        },

        /**
         * Para a impressao atual
         */
        stopPrint() {
            return this.sendCommand(AnycubicLanCommand.STOP, {})
        },

        /**
         * Cancela a impressao atual
         */
        cancelPrint() {
            return this.sendCommand(AnycubicLanCommand.CANCEL, {})
        },

        // ========== Controle de Movimento ==========

        /**
         * Move eixo para posicao relativa
         * @param {string} axis - Eixo (X, Y, Z)
         * @param {number} distance - Distancia em mm
         * @param {number} speed - Velocidade em mm/s (opcional)
         */
        moveAxis(axis, distance, speed = 50) {
            return this.sendCommand(AnycubicLanCommand.MOVE, {
                axis: axis.toUpperCase(),
                distance,
                speed,
            })
        },

        /**
         * Move para coordenadas absolutas
         * @param {Object} coords - Coordenadas {x, y, z}
         * @param {number} speed - Velocidade em mm/s
         */
        moveToPosition(coords, speed = 50) {
            return this.sendCommand(AnycubicLanCommand.MOVE_TO_COORDINATES, {
                ...coords,
                speed,
            })
        },

        /**
         * Home dos eixos
         * @param {Array} axes - Eixos para home ['X', 'Y', 'Z'] ou vazio para todos
         */
        homeAxes(axes = []) {
            return this.sendCommand(AnycubicLanCommand.AXIS, {
                action: 'home',
                axes: axes.length ? axes : ['X', 'Y', 'Z'],
            })
        },

        /**
         * Ajusta Z-offset
         * @param {number} offset - Offset em mm
         */
        setZOffset(offset) {
            return this.sendCommand(AnycubicLanCommand.ZOFF, { offset })
        },

        // ========== Controle de Temperatura ==========

        /**
         * Define temperatura do hotend
         * @param {number} temp - Temperatura alvo em C
         */
        setHotendTemp(temp) {
            return this.sendCommand(AnycubicLanCommand.TEMPERATURE, {
                target: 'nozzle',
                temp,
            })
        },

        /**
         * Define temperatura da mesa
         * @param {number} temp - Temperatura alvo em C
         */
        setBedTemp(temp) {
            return this.sendCommand(AnycubicLanCommand.TEMPERATURE, {
                target: 'bed',
                temp,
            })
        },

        /**
         * Inicia pre-aquecimento
         * @param {number} hotendTemp - Temperatura do hotend
         * @param {number} bedTemp - Temperatura da mesa
         */
        preheat(hotendTemp, bedTemp) {
            return this.sendCommand(AnycubicLanCommand.PREHEATING, {
                nozzle_temp: hotendTemp,
                bed_temp: bedTemp,
            })
        },

        /**
         * Desliga aquecedores (cooldown)
         */
        cooldown() {
            return this.sendCommand(AnycubicLanCommand.TEMPERATURE, {
                target: 'all',
                temp: 0,
            })
        },

        // ========== Controle de Arquivos ==========

        /**
         * Lista arquivos locais
         */
        listLocalFiles() {
            return this.sendCommand(AnycubicLanCommand.LIST_LOCAL, {})
        },

        /**
         * Lista arquivos no USB
         */
        listUsbFiles() {
            return this.sendCommand(AnycubicLanCommand.LIST_UDISK, {})
        },

        /**
         * Deleta arquivo local
         * @param {string} filename - Nome do arquivo
         */
        deleteLocalFile(filename) {
            return this.sendCommand(AnycubicLanCommand.DELETE_LOCAL, { filename })
        },

        /**
         * Deleta arquivo do USB
         * @param {string} filename - Nome do arquivo
         */
        deleteUsbFile(filename) {
            return this.sendCommand(AnycubicLanCommand.DELETE_UDISK, { filename })
        },

        // ========== Controle de Filamento/ACE ==========

        /**
         * Alimenta filamento do ACE
         * @param {number} slotIndex - Indice do slot (0-3)
         */
        feedFilament(slotIndex) {
            return this.sendCommand(AnycubicLanCommand.FEED_FILAMENT, {
                slot_index: slotIndex,
            })
        },

        /**
         * Finaliza alimentacao de filamento
         */
        finishFeedFilament() {
            return this.sendCommand(AnycubicLanCommand.FINISH_FEED_FILAMENT, {})
        },

        /**
         * Configura auto-feed do ACE
         * @param {boolean} enabled - Habilitar auto-feed
         */
        setAutoFeed(enabled) {
            return this.sendCommand(AnycubicLanCommand.SET_AUTO_FEED, {
                enabled: enabled ? 1 : 0,
            })
        },

        /**
         * Configura slot do ACE (cor e tipo de material)
         * @param {number} slotIndex - Indice do slot (0-3)
         * @param {Object} color - Cor {r, g, b}
         * @param {string} materialType - Tipo do material (PLA, PETG, ABS, etc)
         * @param {number} boxId - ID do box (0 por padrao)
         */
        setSlot(slotIndex, color, materialType = 'PLA', boxId = 0) {
            return this.sendCommand(AnycubicLanCommand.MULTI_COLOR_BOX, {
                action: 'setSlot',
                multi_color_box: [{
                    id: boxId,
                    slots: [{
                        index: slotIndex,
                        color: [color.r, color.g, color.b],
                        type: materialType,
                    }],
                }],
            })
        },

        // ========== Calibracao ==========

        /**
         * Inicia auto-nivelamento
         */
        startAutoLevel() {
            return this.sendCommand(AnycubicLanCommand.LEVELLING, {
                action: 'start',
            })
        },

        // ========== Camera/Video ==========

        /**
         * Inicia captura de video
         */
        startVideoCapture() {
            return this.sendCommand(AnycubicLanCommand.START_CAPTURE, {})
        },

        /**
         * Para captura de video
         */
        stopVideoCapture() {
            return this.sendCommand(AnycubicLanCommand.STOP_CAPTURE, {})
        },

        // ========== Outros ==========

        /**
         * Controla LED da impressora
         * @param {boolean} on - Ligar ou desligar
         * @param {number} brightness - Brilho (0-100)
         */
        setLight(on, brightness = 100) {
            return this.sendCommand(AnycubicLanCommand.LIGHT, {
                status: on ? 1 : 0,
                brightness: on ? brightness : 0,
            })
        },

        /**
         * Verifica conexao
         */
        isConnected() {
            return isConnected
        },

        /**
         * Obtem IP da impressora
         */
        getIp() {
            return ip
        },

        /**
         * Obtem ID da impressora
         */
        getPrinterId() {
            return printerId
        },

        // ========== Upload de Arquivos ==========

        /**
         * Faz upload de arquivo GCode para a impressora via HTTP
         * A impressora Kobra 3 Max aceita uploads na porta 8888
         *
         * @param {Buffer|string} fileData - Conteudo do arquivo ou caminho
         * @param {string} filename - Nome do arquivo
         * @param {Object} options - Opcoes de upload
         * @param {function} options.onProgress - Callback de progresso (percent)
         * @returns {Promise<Object>} Resultado do upload
         */
        async uploadFile(fileData, filename, options = {}) {
            const { onProgress } = options

            // Ler arquivo se for path
            let buffer = fileData
            if (typeof fileData === 'string') {
                buffer = fs.readFileSync(fileData)
                if (!filename) {
                    filename = path.basename(fileData)
                }
            }

            const uploadUrl = `http://${ip}:8888/uploadGcode`

            const FormData = (await import('form-data')).default
            const form = new FormData()
            form.append('file', buffer, {
                filename: filename,
                contentType: 'application/octet-stream',
            })

            const axios = (await import('axios')).default

            const response = await axios.post(uploadUrl, form, {
                headers: form.getHeaders(),
                maxContentLength: Infinity,
                maxBodyLength: Infinity,
                timeout: 600000, // 10 minutos
                onUploadProgress: (progressEvent) => {
                    if (onProgress && progressEvent.total) {
                        const percent = Math.round((progressEvent.loaded * 100) / progressEvent.total)
                        onProgress(percent)
                    }
                },
            })

            return response.data
        },

        /**
         * Inicia impressao de arquivo local (ja na impressora)
         * @param {string} filename - Nome do arquivo
         * @param {Object} options - Opcoes de impressao
         * @param {string} options.location - 'local' ou 'usb'
         */
        printLocalFile(filename, options = {}) {
            const { location = 'local' } = options
            return this.sendCommand(AnycubicLanCommand.START_PRINT, {
                filename,
                location: location === 'usb' ? 1 : 0,
            })
        },

        /**
         * Upload e inicia impressao de arquivo
         * @param {Buffer|string} fileData - Conteudo do arquivo ou caminho
         * @param {string} filename - Nome do arquivo
         * @param {Object} options - Opcoes
         * @param {boolean} options.startPrint - Iniciar impressao apos upload (default: true)
         * @param {function} options.onProgress - Callback de progresso
         */
        async uploadAndPrint(fileData, filename, options = {}) {
            const { startPrint = true, onProgress } = options

            // Upload do arquivo
            await this.uploadFile(fileData, filename, { onProgress })

            // Iniciar impressao se solicitado
            if (startPrint) {
                // Aguardar um pouco para o arquivo ser processado
                await new Promise(resolve => setTimeout(resolve, 1000))
                return this.printLocalFile(filename)
            }

            return { success: true, filename }
        },
    }
}

