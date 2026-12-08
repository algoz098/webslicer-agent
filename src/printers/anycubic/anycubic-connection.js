/**
 * Gerenciador de conexao para impressoras Anycubic
 * Suporta 3 modos:
 * - Cloud API + MQTT Cloud: Conexao via cloud Anycubic
 * - LAN Mode: Conexao direta via rede local (SSDP + MQTT local)
 * - Hybrid: Cloud + LAN como fallback
 *
 * Baseado no hass-anycubic_cloud: https://github.com/WaresWichall/hass-anycubic_cloud
 */

import { createAnycubicCloudClient } from './anycubic-cloud-client.js'
import { createAnycubicMqttClient, mapPrintStatus } from './anycubic-mqtt-client.js'
import { discoverPrinters, createAnycubicLanClient, findPrinterCredentials } from './anycubic-lan-client.js'
import { invalidateAnycubicSnapshot } from './anycubic-snapshot.js'
import { createReconnectManager } from '../../utils/reconnect-manager.js'
import { addPrinterMessage, MESSAGE_TYPES, MESSAGE_SEVERITY } from '../../services/printer-messages.js'
import { hexToRgb, normalizeHexColor, normalizeMaterialType } from '../../services/filament-store.js'
import { publishCameraError, isSocketConnected } from '../../services/backend-socket.js'

// Intervalo de polling em ms (5 minutos - usado como fallback quando MQTT ativo)
const POLLING_INTERVAL_MS = 300000
// Intervalo de polling sem MQTT (1 minuto)
const POLLING_INTERVAL_NO_MQTT_MS = 60000
// Intervalo de polling LAN (30 segundos)
const POLLING_INTERVAL_LAN_MS = 30000

// Cache de clientes por token
const clients = new Map()
// Cache de clientes MQTT por userId
const mqttClients = new Map()
// Cache de clientes LAN por IP
const lanClients = new Map()

/**
 * Obtem ou cria cliente para o token
 * @param {string} token - Token de autenticacao
 * @returns {Object} Cliente Anycubic
 */
function getClient(token) {
    if (!clients.has(token)) {
        clients.set(token, createAnycubicCloudClient(token))
    }
    return clients.get(token)
}

/**
 * Processa dados da impressora para formato interno
 * @param {Object} printerData - Dados da API
 * @returns {Object} Estado normalizado
 */
function processAnycubicState(printerData) {
    // Determinar status - pode vir como numero ou string
    let status
    if (typeof printerData.print_status === 'number') {
        status = mapPrintStatus(printerData.print_status)
    } else if (typeof printerData.status === 'number') {
        status = printerData.status === 1 ? 'IDLE' : 'OFFLINE'
    } else {
        status = printerData.status?.toUpperCase() || 'UNKNOWN'
    }

    const state = {
        online: printerData.status === 1 || printerData.online === true,
        status,
        progress: printerData.progress ?? 0,
        file: printerData.current_file || printerData.gcode_name || undefined,
        timeRemaining: printerData.remain_time ?? printerData.remaining_time ?? undefined,
        timeElapsed: printerData.print_time ?? undefined,
        totalTime: printerData.total_time ?? undefined,
        hotendTemp: printerData.curr_nozzle_temp ?? printerData.nozzle_temp ?? undefined,
        bedTemp: printerData.curr_hotbed_temp ?? printerData.bed_temp ?? undefined,
        hotendTempTarget: printerData.target_nozzle_temp ?? printerData.nozzle_target ?? undefined,
        bedTempTarget: printerData.target_hotbed_temp ?? printerData.bed_target ?? undefined,
        currentLayer: printerData.curr_layer ?? printerData.current_layer ?? undefined,
        totalLayers: printerData.total_layer ?? printerData.total_layers ?? undefined,
        // Novos campos
        firmware: printerData.fw_version ?? undefined,
        model: printerData.machine_type ?? printerData.model ?? undefined,
        ip: printerData.ip ?? undefined,
        wifiSignal: printerData.wifi_signal ?? undefined,
        fanSpeed: printerData.fan_speed_pct ?? undefined,
        printSpeedPct: printerData.print_speed_pct ?? undefined,
        speedMode: printerData.speed_mode ?? undefined,
        // Projeto atual
        projectId: printerData.project_id ?? undefined,
        gcodeId: printerData.gcode_id ?? undefined,
        pauseReason: printerData.pause_reason ?? undefined,
        errorCode: printerData.error_code ?? undefined,
    }

    return state
}

// Armazena ultimo erro processado para evitar duplicatas
const lastProcessedAnycubicError = new Map()

/**
 * Processa e captura erros de status da impressora Anycubic
 * @param {Object} printer - Referencia da impressora
 * @param {Object} state - Estado processado da impressora
 */
function processAnycubicErrors(printer, state) {
    // Verificar error_code
    if (state.errorCode !== undefined && state.errorCode !== null && state.errorCode !== 0) {
        const errorKey = `error:${state.errorCode}`
        const lastError = lastProcessedAnycubicError.get(printer.host)

        if (lastError !== errorKey) {
            lastProcessedAnycubicError.set(printer.host, errorKey)
            addPrinterMessage(printer, {
                type: MESSAGE_TYPES.ERROR,
                severity: MESSAGE_SEVERITY.HIGH,
                code: `ERROR_${state.errorCode}`,
                message: `Printer error code: ${state.errorCode}`,
                source: 'error_code',
            })
        }
    }

    // Verificar pause_reason (pode indicar erro ou problema)
    if (state.pauseReason !== undefined && state.pauseReason !== null && state.pauseReason !== 0) {
        const pauseKey = `pause:${state.pauseReason}`
        const lastError = lastProcessedAnycubicError.get(printer.host)

        // So reportar se for diferente do erro atual
        if (lastError !== pauseKey) {
            lastProcessedAnycubicError.set(printer.host, pauseKey)
            addPrinterMessage(printer, {
                type: MESSAGE_TYPES.WARNING,
                severity: MESSAGE_SEVERITY.MEDIUM,
                code: `PAUSE_${state.pauseReason}`,
                message: `Print paused: reason code ${state.pauseReason}`,
                source: 'pause_reason',
            })
        }
    }

    // Verificar status ERROR
    if (state.status === 'ERROR') {
        const errorKey = `status:ERROR:${state.errorCode || ''}`
        const lastError = lastProcessedAnycubicError.get(printer.host)

        if (lastError !== errorKey) {
            lastProcessedAnycubicError.set(printer.host, errorKey)
            addPrinterMessage(printer, {
                type: MESSAGE_TYPES.ERROR,
                severity: MESSAGE_SEVERITY.HIGH,
                code: 'PRINT_ERROR',
                message: state.errorCode ? `Print error (code: ${state.errorCode})` : 'Print error occurred',
                source: 'status',
            })
        }
    }
}

/**
 * Limpa o cache de erros processados para uma impressora Anycubic
 * @param {string} host - Host da impressora
 */
export function clearAnycubicErrorCache(host) {
    lastProcessedAnycubicError.delete(host)
}

/**
 * Processa dados do ACE (Multi Color Box)
 * @param {Array} aceData - Dados do ACE
 * @returns {Object} Estado do ACE normalizado
 */
/**
 * Normaliza cor para formato {r, g, b}
 * Aceita tanto array [r, g, b] quanto objeto {r, g, b}
 */
export function normalizeColor(color) {
    if (!color) return null
    // Se for array, converter para objeto
    if (Array.isArray(color)) {
        return { r: color[0], g: color[1], b: color[2] }
    }
    // Se ja for objeto com r, g, b, retornar como esta
    if (typeof color === 'object' && 'r' in color) {
        return color
    }
    return null
}

export function processAceState(aceData) {
    if (!aceData || !Array.isArray(aceData)) {
        return null
    }

    return aceData.map(ace => ({
        id: ace.id,
        connected: ace.status === 1 || ace.connected === true,
        drying: ace.drying_status?.status === 1 || ace.drying === true,
        dryingTemp: ace.drying_status?.target_temp ?? ace.dryingTemp ?? undefined,
        dryingRemaining: ace.drying_status?.remain_time ?? ace.dryingRemaining ?? undefined,
        humidity: ace.humidity ?? undefined,
        temperature: ace.temp ?? ace.temperature ?? undefined,
        slots: ace.slots?.map(slot => ({
            index: slot.index,
            color: normalizeColor(slot.color),
            materialType: slot.type ?? slot.materialType ?? undefined,
            status: slot.status ?? undefined,
        })) || [],
    }))
}

/**
 * Busca status da impressora via polling
 * @param {Object} printer - Referencia da impressora
 */
async function pollPrinterStatus(printer) {
    const meta = printer.meta || {}
    if (!meta.anycubicToken || !meta.anycubicPrinterId) {
        console.error(`Anycubic printer ${printer.name} missing token or printerId in meta`)
        return
    }

    try {
        const client = getClient(meta.anycubicToken)
        const response = await client.getPrinterInfo(meta.anycubicPrinterId)

        if (response?.data) {
            const newState = processAnycubicState(response.data)
            // Mesclar com estado existente para nao perder dados do MQTT
            printer.state = { ...printer.state, ...newState }

            // Processar erros de status
            processAnycubicErrors(printer, newState)

            // Processar ACE se presente
            if (response.data.multi_color_box) {
                printer.aceState = processAceState(response.data.multi_color_box)
            }

            printer._disconnectedAt = null
            printer._disconnectReason = null
            printer.reconnectManager?.resetAttempts()
        }
    } catch (error) {
        console.error(`Failed to poll Anycubic printer ${printer.name}:`, error.message)
        addPrinterMessage(printer, {
            type: MESSAGE_TYPES.ERROR,
            severity: MESSAGE_SEVERITY.MEDIUM,
            message: `Failed to poll printer status: ${error.message}`,
            source: 'polling',
        })
        if (printer.state) {
            printer.state.online = false
        }
        printer._disconnectedAt = Date.now()
        printer._disconnectReason = `Failed to poll printer status: ${error.message}`
        invalidateAnycubicSnapshot(meta.anycubicPrinterId, printer._disconnectReason, 'PRINTER_DISCONNECTED')
        printer.reconnectManager?.scheduleReconnect()
    }
}

/**
 * Configura cliente MQTT para updates em tempo real
 * @param {Object} printer - Referencia da impressora
 * @param {string} userId - ID do usuario Anycubic
 */
async function setupMqttClient(printer, userId) {
    // Verificar se ja existe cliente MQTT para este usuario
    if (mqttClients.has(userId)) {
        const existingClient = mqttClients.get(userId)
        // Adicionar listener para esta impressora
        setupMqttListeners(printer, existingClient)
        return existingClient
    }

    try {
        const meta = printer.meta || {}
        const mqttClient = createAnycubicMqttClient({
            userId,
            token: meta.anycubicToken,
        })

        // Configurar listeners
        setupMqttListeners(printer, mqttClient)

        // Conectar
        await mqttClient.connect()

        mqttClients.set(userId, mqttClient)
        printer.mqttClient = mqttClient
        printer.mqttEnabled = true

        console.log(`MQTT enabled for Anycubic printer ${printer.name}`)
        return mqttClient
    } catch (error) {
        console.warn(`Failed to setup MQTT for ${printer.name}, using polling only:`, error.message)
        printer.mqttEnabled = false
        return null
    }
}

/**
 * Configura listeners MQTT para uma impressora
 * @param {Object} printer - Referencia da impressora
 * @param {Object} mqttClient - Cliente MQTT
 */
function setupMqttListeners(printer, mqttClient) {
    mqttClient.emitter.on('printerUpdate', (printerState) => {
        // Verificar se e para esta impressora
        const meta = printer.meta || {}
        if (printerState.id === meta.anycubicPrinterId) {
            printer.state = { ...printer.state, ...printerState }
            // Processar erros de status em tempo real
            processAnycubicErrors(printer, printerState)
        }
    })

    mqttClient.emitter.on('projectUpdate', (projectState) => {
        // Atualizar dados do projeto atual
        if (printer.state) {
            printer.state.projectId = projectState.id
            printer.state.progress = projectState.progress
            printer.state.timeRemaining = projectState.remainingTime
            printer.state.timeElapsed = projectState.printTime
            printer.state.currentLayer = projectState.currentLayer
            printer.state.totalLayers = projectState.totalLayers
            printer.state.status = projectState.status
            // Processar erros de status em tempo real
            processAnycubicErrors(printer, printer.state)
        }
    })

    mqttClient.emitter.on('aceUpdate', (aceState) => {
        printer.aceState = aceState
    })

    mqttClient.emitter.on('disconnected', () => {
        console.warn(`MQTT disconnected for ${printer.name}`)
    })

    mqttClient.emitter.on('error', (error) => {
        console.error(`MQTT error for ${printer.name}:`, error.message)
        addPrinterMessage(printer, {
            type: MESSAGE_TYPES.ERROR,
            severity: MESSAGE_SEVERITY.MEDIUM,
            message: `Cloud MQTT error: ${error.message}`,
            source: 'mqtt',
        })
    })
}

/**
 * Conecta a uma impressora Anycubic via Cloud API + MQTT
 * @param {Object} printer - Dados da impressora
 * @param {string} printer.anycubicToken - Token de autenticacao Cloud
 * @param {string} printer.anycubicPrinterId - ID da impressora na Cloud (opcional)
 * @param {string} printer.anycubicUserId - ID do usuario (opcional, descoberto automaticamente)
 * @param {Object} options - Opcoes de conexao
 * @param {boolean} options.useMqtt - Usar MQTT para updates em tempo real (default: true)
 * @returns {Promise<Object>}
 */
export async function connectToAnycubicPrinter(printer, options = {}) {
    const { useMqtt = true } = options

    // Garantir que meta existe
    if (!printer.meta) {
        printer.meta = {}
    }
    const meta = printer.meta

    if (!meta.anycubicToken) {
        throw new Error(`Anycubic printer ${printer.name} requires anycubicToken in meta`)
    }

    // Criar gerenciador de reconexao
    if (!printer.reconnectManager) {
        printer.reconnectManager = createReconnectManager({
            printerName: printer.name,
            connectFn: () => connectToAnycubicPrinter(printer, options),
        })
    }

    // Limpar polling anterior
    if (printer.pollingInterval) {
        clearInterval(printer.pollingInterval)
        printer.pollingInterval = null
    }

    console.log(`Connecting to Anycubic printer ${printer.name} via Cloud API...`)

    const client = getClient(meta.anycubicToken)

    // Buscar informacoes do usuario para obter userId (necessario para MQTT)
    let userId = meta.anycubicUserId
    if (!userId && useMqtt) {
        try {
            const userInfo = await client.getUserInfo()
            userId = userInfo?.data?.id
            meta.anycubicUserId = userId
        } catch (error) {
            console.warn(`Failed to get user info for MQTT:`, error.message)
        }
    }

    // Buscar lista de impressoras se printerId nao fornecido
    if (!meta.anycubicPrinterId) {
        const response = await client.getPrinters()

        if (!response?.data?.length) {
            throw new Error(`No printers found in Anycubic Cloud account`)
        }

        // Buscar por nome ou usar primeira
        const found = response.data.find(p =>
            p.name?.toLowerCase() === printer.name?.toLowerCase()
        ) || response.data[0]

        meta.anycubicPrinterId = found.id
        console.log(`Found Anycubic printer: ${found.name} (${found.id})`)
    }

    // Buscar status inicial
    await pollPrinterStatus(printer)

    // Tentar configurar MQTT para updates em tempo real
    if (useMqtt && userId) {
        await setupMqttClient(printer, userId)
    }

    // Determinar intervalo de polling baseado no MQTT
    const pollingInterval = printer.mqttEnabled ? POLLING_INTERVAL_MS : POLLING_INTERVAL_NO_MQTT_MS

    // Iniciar polling periodico (como fallback ou principal)
    printer.pollingInterval = setInterval(
        () => pollPrinterStatus(printer),
        pollingInterval
    )

    console.log(`Connected to Anycubic printer ${printer.name} (MQTT: ${printer.mqttEnabled ? 'enabled' : 'disabled'})`)
    return printer
}

/**
 * Desconecta de uma impressora Anycubic
 * @param {Object} printer - Dados da impressora
 */
export function disconnectAnycubicPrinter(printer) {
    if (printer.reconnectManager) {
        printer.reconnectManager.stop()
    }

    if (printer.pollingInterval) {
        clearInterval(printer.pollingInterval)
        printer.pollingInterval = null
    }

    // Desconectar MQTT se for o unico usando
    const meta = printer.meta || {}
    if (printer.mqttClient && meta.anycubicUserId) {
        // Verificar se outros printers usam este cliente MQTT
        // Por simplicidade, nao desconectamos o MQTT aqui
        // O cliente MQTT e compartilhado por userId
        printer.mqttClient = null
    }

    console.log(`Disconnected from Anycubic printer ${printer.name}`)
}

/**
 * Obtem cliente Cloud API para uma impressora
 * @param {Object} printer - Dados da impressora
 * @returns {Object} Cliente Anycubic Cloud
 */
export function getAnycubicClient(printer) {
    const meta = printer.meta || {}
    if (!meta.anycubicToken) {
        throw new Error(`Anycubic printer ${printer.name} requires anycubicToken in meta`)
    }
    return getClient(meta.anycubicToken)
}

// ============================================================================
// CONEXAO LAN (Modo Local) - Kobra 3 Max e serie Kobra
// ============================================================================

/**
 * Descobre impressoras Anycubic na rede local
 * @param {number} timeout - Timeout em ms (default: 5000)
 * @returns {Promise<Array>} Lista de impressoras encontradas
 */
export async function discoverAnycubicPrintersOnLan(timeout = 5000) {
    console.log('Discovering Anycubic printers on LAN...')
    const printers = await discoverPrinters(timeout)
    console.log(`Found ${printers.length} Anycubic printer(s) on LAN`)
    return printers
}

/**
 * Conecta a uma impressora Anycubic via LAN (modo local)
 * Nao requer conexao com cloud, usa MQTT local
 *
 * @param {Object} printer - Dados da impressora
 * @param {string} printer.name - Nome da impressora
 * @param {string} printer.ip - IP da impressora (ou usar host)
 * @param {string} [printer.host] - Host da impressora (fallback para ip)
 * @param {string} printer.deviceId - Device ID da impressora
 * @param {string} printer.modelId - Model ID (modelo)
 * @param {string} printer.username - Username para conexao
 * @param {string} printer.password - Password para conexao
 * @param {Object} [options] - Opcoes de conexao
 * @returns {Promise<Object>}
 */
export async function connectToAnycubicPrinterLan(printer, options = {}) {
    // Usar host como fallback para ip
    if (!printer.ip && printer.host) {
        printer.ip = printer.host
    }

    if (!printer.ip) {
        throw new Error(`Anycubic printer ${printer.name} requires IP address (ip or host field).`)
    }

    // Criar gerenciador de reconexao
    if (!printer.reconnectManager) {
        printer.reconnectManager = createReconnectManager({
            printerName: printer.name,
            connectFn: () => connectToAnycubicPrinterLan(printer, options),
        })
    }

    // Limpar conexao anterior
    if (printer.lanClient) {
        printer.lanClient.disconnect()
        printer.lanClient = null
    }

    console.log(`Connecting to Anycubic printer ${printer.name} via LAN at ${printer.ip}...`)

    // Buscar credenciais do arquivo de configuracao do AnycubicSlicerNext
    // As credenciais sao dinamicas e geradas pela impressora durante o pareamento
    let credentials = findPrinterCredentials({ ip: printer.ip, deviceId: printer.deviceId })

    // Se nao encontrou credenciais, usar as fornecidas diretamente no objeto printer
    if (!credentials) {
        if (printer.username && printer.password && printer.deviceId && printer.modelId) {
            credentials = {
                ip: printer.ip,
                username: printer.username,
                password: printer.password,
                deviceId: printer.deviceId,
                modeId: printer.modelId,
            }
        } else {
            throw new Error(
                `Credenciais MQTT nao encontradas para ${printer.name}. ` +
                'Parear a impressora no AnycubicSlicerNext primeiro, ou fornecer ' +
                'username, password, deviceId e modelId no objeto printer.'
            )
        }
    }

    // Criar cliente LAN com credenciais dinamicas
    const lanClient = createAnycubicLanClient({
        ip: credentials.ip,
        username: credentials.username,
        password: credentials.password,
        deviceId: credentials.deviceId,
        modeId: credentials.modeId,
        name: printer.name,
    })

    // Configurar listeners para eventos especificos do cliente LAN
    // Debug: logar todas as mensagens recebidas


    lanClient.emitter.on('printerInfo', (info) => {
        if (!printer.state) printer.state = {}
        // Mapear state para status em maiusculo (frontend espera PRINTING, IDLE, etc)
        if (info.state) {
            info.status = info.state.toUpperCase()
        }
        printer.state = { ...printer.state, ...info }
        // Processar erros de status
        processAnycubicErrors(printer, printer.state)
        printer.reconnectManager?.resetAttempts()
    })

    lanClient.emitter.on('statusUpdate', (statusData) => {
        if (!printer.state) printer.state = {}
        // Mapear state para status em maiusculo
        if (statusData.state) {
            statusData.status = statusData.state.toUpperCase()
        }
        printer.state = { ...printer.state, ...statusData }
        // Processar erros de status
        processAnycubicErrors(printer, printer.state)
        printer.reconnectManager?.resetAttempts()
    })

    lanClient.emitter.on('workReport', (work) => {
        if (!printer.state) printer.state = {}
        printer.state.file = work.filename
        printer.state.progress = work.progress
        printer.state.currentLayer = work.currentLayer
        printer.state.totalLayers = work.totalLayers
        printer.state.timeElapsed = work.printTime
        printer.state.timeRemaining = work.remainingTime
        // Mapear state para status em maiusculo
        if (work.state) printer.state.status = work.state.toUpperCase()
        // Processar erros de status
        processAnycubicErrors(printer, printer.state)
        printer.reconnectManager?.resetAttempts()
    })

    lanClient.emitter.on('aceUpdate', (aceInfo) => {
        printer.aceState = processAceState(aceInfo)
    })

    lanClient.emitter.on('error', (error) => {
        console.error(`LAN error for ${printer.name}:`, error.message)
        addPrinterMessage(printer, {
            type: MESSAGE_TYPES.ERROR,
            severity: MESSAGE_SEVERITY.HIGH,
            message: `LAN connection error: ${error.message}`,
            source: 'connection',
            details: { errorCode: error.code },
        })
        printer.reconnectManager?.scheduleReconnect()
    })

    lanClient.emitter.on('disconnected', () => {
        console.warn(`LAN disconnected for ${printer.name}`)
        if (printer.state) {
            printer.state.online = false
        }
        printer._disconnectedAt = Date.now()
        printer._disconnectReason = 'Printer LAN connection lost'
        if (isSocketConnected()) {
            publishCameraError(printer.host || printer.ip, {
                printerName: printer.name,
                code: 'PRINTER_DISCONNECTED',
                message: printer._disconnectReason,
                printerOnline: false,
            }).catch(() => {})
        }
    })

    try {
        await lanClient.connect()

        printer.lanClient = lanClient
        printer.lanEnabled = true
        printer.connectionMode = 'lan'

        lanClients.set(printer.ip, lanClient)

        // Solicitar status inicial usando o formato testado e funcionando
        lanClient.queryPrinterInfo()
        // Solicitar dados do ACE/Multi Color Box
        lanClient.queryMultiColorBox()

        // Iniciar polling periodico como backup
        if (printer.pollingInterval) {
            clearInterval(printer.pollingInterval)
        }
        printer.pollingInterval = setInterval(() => {
            if (printer.lanClient?.isConnected()) {
                printer.lanClient.queryPrinterInfo()
                // Solicitar dados do ACE/Multi Color Box periodicamente
                printer.lanClient.queryMultiColorBox()
            }
        }, POLLING_INTERVAL_LAN_MS)

        console.log(`Connected to Anycubic printer ${printer.name} via LAN`)
        return printer
    } catch (error) {
        console.error(`Failed to connect to ${printer.name} via LAN:`, error.message)
        addPrinterMessage(printer, {
            type: MESSAGE_TYPES.ERROR,
            severity: MESSAGE_SEVERITY.HIGH,
            message: `Failed to connect via LAN: ${error.message}`,
            source: 'connection',
        })
        throw error
    }
}

/**
 * Desconecta de uma impressora Anycubic via LAN
 * @param {Object} printer - Dados da impressora
 */
export function disconnectAnycubicPrinterLan(printer) {
    if (printer.reconnectManager) {
        printer.reconnectManager.stop()
    }

    if (printer.pollingInterval) {
        clearInterval(printer.pollingInterval)
        printer.pollingInterval = null
    }

    if (printer.lanClient) {
        printer.lanClient.disconnect()
        lanClients.delete(printer.ip)
        printer.lanClient = null
        printer.lanEnabled = false
    }

    console.log(`Disconnected from Anycubic printer ${printer.name} (LAN)`)
}

/**
 * Obtem cliente LAN para uma impressora
 * @param {Object} printer - Dados da impressora
 * @returns {Object} Cliente LAN
 */
export function getAnycubicLanClient(printer) {
    if (!printer.lanClient) {
        throw new Error(`Anycubic printer ${printer.name} not connected via LAN`)
    }
    return printer.lanClient
}


/**
 * Configura cor e material de um slot do ACE (Multi-Color Box) via LAN MQTT ou Cloud API.
 */
export async function setAnycubicFilamentSlot(printer, { slotIndex, color, materialType, boxId } = {}) {
    const idx = Number(slotIndex)
    if (!Number.isInteger(idx) || idx < 0 || idx > 15) {
        throw new Error(`Invalid Anycubic ACE slotIndex: ${slotIndex}. Expected 0..15`)
    }
    const resolvedBoxId = Number.isInteger(Number(boxId)) ? Number(boxId) : Math.floor(idx / 4)
    const localSlotIndex = idx % 4
    const hexColor = normalizeHexColor(color, '#888888')
    const rgb = hexToRgb(hexColor)
    const normalizedMaterial = normalizeMaterialType(materialType) || 'PLA'

    let transport = 'lan'
    let msgid = null
    if (printer?.lanClient && typeof printer.lanClient.setSlot === 'function' && printer.lanClient.isConnected?.()) {
        msgid = printer.lanClient.setSlot(localSlotIndex, rgb, normalizedMaterial, resolvedBoxId)
    } else if (printer?.meta?.anycubicToken && printer?.meta?.anycubicPrinterId) {
        transport = 'cloud'
        const cloudClient = getClient(printer.meta.anycubicToken)
        await cloudClient.setAceSlot(printer.meta.anycubicPrinterId, localSlotIndex, rgb, normalizedMaterial, resolvedBoxId)
    } else {
        const creds = findPrinterCredentials({
            ip: printer?.ip || printer?.host,
            deviceId: printer?.deviceId || printer?.serial,
        })
        if (!creds) {
            throw new Error(`Anycubic printer ${printer?.name || printer?.host || ''} is not connected via LAN or Cloud`)
        }
        const tempClient = createAnycubicLanClient({
            ip: creds.ip || printer?.ip || printer?.host,
            username: creds.username,
            password: creds.password,
            deviceId: creds.deviceId,
            modeId: creds.modeId,
            name: printer?.name,
        })
        try {
            await tempClient.connect()
            msgid = tempClient.setSlot(localSlotIndex, rgb, normalizedMaterial, resolvedBoxId)
            await new Promise(r => setTimeout(r, 250))
        } finally {
            tempClient.disconnect?.()
        }
    }

    // Atualiza aceState em memoria imediatamente
    if (printer && typeof printer === 'object') {
        const currentBoxes = Array.isArray(printer.aceState) ? [...printer.aceState] : []
        let box = currentBoxes.find(b => Number(b?.id) === resolvedBoxId)
        if (!box) {
            box = { id: resolvedBoxId, connected: true, slots: [] }
            currentBoxes.push(box)
        }
        const nextSlots = Array.isArray(box.slots) ? [...box.slots] : []
        const existingIdx = nextSlots.findIndex(s => Number(s?.index) === localSlotIndex)
        const updatedSlot = {
            index: localSlotIndex,
            color: rgb,
            materialType: normalizedMaterial,
            status: 5,
        }
        if (existingIdx >= 0) nextSlots[existingIdx] = updatedSlot
        else nextSlots.push(updatedSlot)
        box.slots = nextSlots
        printer.aceState = currentBoxes
    }

    return {
        ok: true,
        success: true,
        transport,
        ...(msgid ? { msgid } : {}),
        slotIndex: idx,
        boxId: resolvedBoxId,
        localSlotIndex,
        color: hexColor,
        materialType: normalizedMaterial,
    }
}
