/**
 * Gerenciador de conexao nativa para impressoras Creality K1 (sem Klipper)
 * Usa WebSocket na porta 9999 (protocolo nativo da Creality)
 */

import path from 'node:path'
import WebSocket from 'ws'
import { createReconnectManager } from '../../utils/reconnect-manager.js'
import { addPrinterMessage, MESSAGE_TYPES, MESSAGE_SEVERITY } from '../../services/printer-messages.js'
import { startK1SnapshotCapture, stopK1SnapshotCapture, invalidateK1Snapshot } from './k1-snapshot.js'
import { startK2SnapshotCapture, stopSnapshotCapture as stopK2SnapshotCapture, invalidateK2Snapshot } from './creality-snapshot.js'
import { publishCameraError, isSocketConnected } from '../../services/backend-socket.js'
import {
    getCrealityTlsOptions,
    isCertTimeError,
    parseValidPort,
    probeCrealityDeviceInfo,
    verifyPeerWithCrealityCa,
} from './creality-tls.js'

const VIDEO_ENCRYPTION_FEATURE = 'videoInfo.videoEncryption'

export function normalizeCrealityFeatures(rawFeatures) {
    if (Array.isArray(rawFeatures)) {
        return rawFeatures.map((item) => String(item || '').trim()).filter(Boolean)
    }
    if (typeof rawFeatures === 'string') {
        const trimmed = rawFeatures.trim()
        if (!trimmed) return []
        if (trimmed.startsWith('[')) {
            try {
                const parsed = JSON.parse(trimmed)
                if (Array.isArray(parsed)) {
                    return parsed.map((item) => String(item || '').trim()).filter(Boolean)
                }
            } catch {
                // fall through
            }
        }
        return trimmed.split(/[,\s]+/).map((item) => item.trim()).filter(Boolean)
    }
    return []
}

export function applyCrealityVideoMetadata(target, data) {
    if (!target || !data || typeof data !== 'object') return target

    if (typeof data.secureConnection === 'boolean') {
        target.secureConnection = data.secureConnection
    }
    if (data.wssPort !== undefined) {
        const wssPort = parseValidPort(data.wssPort)
        if (wssPort > 0 || data.wssPort === 0) target.wssPort = wssPort
    }
    if (data.videoPort !== undefined) {
        const videoPort = parseValidPort(data.videoPort)
        if (videoPort > 0 || data.videoPort === 0) target.videoPort = videoPort
    }
    if (data.features !== undefined) {
        target.features = normalizeCrealityFeatures(data.features)
    }
    if (typeof data.videoToken === 'string' && data.videoToken.trim()) {
        target.videoToken = data.videoToken.trim()
    }
    if (data.webrtcSupport !== undefined) {
        target.webrtcSupport = data.webrtcSupport
    }

    const features = Array.isArray(target.features) ? target.features : []
    target.videoEncryption = features.includes(VIDEO_ENCRYPTION_FEATURE)
    return target
}

function connectWsEndpoint(url, wsOptions = {}) {
    return new Promise((resolve, reject) => {
        let settled = false
        let ws = null
        try {
            ws = new WebSocket(url, wsOptions)
        } catch (err) {
            reject(err)
            return
        }

        const onOpen = () => {
            if (settled) return
            settled = true
            ws.off('error', onError)
            resolve(ws)
        }
        const onError = (err) => {
            if (settled) return
            settled = true
            ws.off('open', onOpen)
            try {
                ws.close()
            } catch {
                // ignore
            }
            reject(err)
        }

        ws.once('open', onOpen)
        ws.once('error', onError)
    })
}

export async function openCrealityNativeWebSocket(host, options = {}) {
    const {
        secureConnection = false,
        wssPort = 0,
        handshakeTimeout = 3000,
    } = options

    const validWssPort = parseValidPort(wssPort)
    if (secureConnection && validWssPort > 0) {
        const wssUrl = `wss://${host}:${validWssPort}`
        try {
            return await connectWsEndpoint(wssUrl, {
                handshakeTimeout,
                ...getCrealityTlsOptions({ ignoreTimeVerification: false }),
            })
        } catch (wssErr) {
            if (isCertTimeError(wssErr)) {
                const trustedByCa = await verifyPeerWithCrealityCa(host, validWssPort, Math.min(handshakeTimeout, 4000))
                if (trustedByCa) {
                    try {
                        return await connectWsEndpoint(wssUrl, {
                            handshakeTimeout,
                            ...getCrealityTlsOptions({ ignoreTimeVerification: true }),
                        })
                    } catch {
                        // fallback to plaintext :9999
                    }
                }
            }
            console.warn(`> [Creality] WSS ${wssUrl} failed (${wssErr.message}), falling back to ws://${host}:9999`)
        }
    }

    return connectWsEndpoint(`ws://${host}:9999`, { handshakeTimeout })
}

const STATUS_MAP = {
    0: 'IDLE',
    1: 'PRINTING',
    2: 'PAUSED',
    3: 'COMPLETED',
    4: 'ERROR',
    5: 'CANCELLED',
}

function toFiniteNumber(val) {
    if (typeof val === 'number') return Number.isFinite(val) ? val : undefined
    if (typeof val === 'string' && val.trim() !== '') {
        const parsed = Number.parseFloat(val)
        return Number.isFinite(parsed) ? parsed : undefined
    }
    return undefined
}

export function parseCrealityNativeState(data, currentState = {}, { defaultIdleStatus = 'IDLE' } = {}) {
    const next = {
        online: true,
        status: currentState?.status || defaultIdleStatus,
        progress: currentState?.progress ?? 0,
        ...currentState,
    }

    const nozzleTemp = toFiniteNumber(data.nozzleTemp)
    if (nozzleTemp !== undefined) next.hotendTemp = nozzleTemp

    const targetNozzleTemp = toFiniteNumber(data.targetNozzleTemp)
    if (targetNozzleTemp !== undefined) next.hotendTempTarget = targetNozzleTemp

    const bedTemp = toFiniteNumber(data.bedTemp0)
    if (bedTemp !== undefined) next.bedTemp = bedTemp

    const targetBedTemp = toFiniteNumber(data.targetBedTemp0)
    if (targetBedTemp !== undefined) next.bedTempTarget = targetBedTemp

    const chamberTemp = toFiniteNumber(data.boxTemp)
    if (chamberTemp !== undefined) next.chamberTemp = chamberTemp

    const targetChamberTemp = toFiniteNumber(data.targetBoxTemp)
    if (targetChamberTemp !== undefined) next.chamberTempTarget = targetChamberTemp

    if (data.printStatus !== undefined) {
        next.status = data.printStatus === 0 ? defaultIdleStatus : (STATUS_MAP[data.printStatus] || 'UNKNOWN')
    }
    if (data.state !== undefined) {
        if (typeof data.state === 'number') {
            next.status = data.state === 0 ? defaultIdleStatus : (STATUS_MAP[data.state] || 'UNKNOWN')
        } else {
            next.status = String(data.state).toUpperCase() || 'UNKNOWN'
        }
    }

    const printProgress = toFiniteNumber(data.printProgress) ?? toFiniteNumber(data.progress)
    if (printProgress !== undefined) next.progress = printProgress

    const timeElapsed = toFiniteNumber(data.printJobTime)
    if (timeElapsed !== undefined) next.timeElapsed = timeElapsed

    const printLeftTime = toFiniteNumber(data.printLeftTime)
    if (printLeftTime !== undefined) next.timeRemaining = Math.round(printLeftTime / 60)

    const currentLayer = toFiniteNumber(data.layer)
    if (currentLayer !== undefined) next.currentLayer = currentLayer

    const totalLayers = toFiniteNumber(data.TotalLayer)
    if (totalLayers !== undefined) next.totalLayers = totalLayers

    const filamentUsed = toFiniteNumber(data.usedMaterialLength)
    if (filamentUsed !== undefined) next.filamentUsed = filamentUsed

    const rawFile = data.printFileName ?? data.filename
    if (typeof rawFile === 'string' && rawFile.trim()) {
        next.file = path.posix.basename(rawFile.trim())
    }

    const fanPct = toFiniteNumber(data.modelFanPct) ?? toFiniteNumber(data.fanSpeed)
    if (fanPct !== undefined) {
        next.fanSpeed = fanPct / 100
    }

    return next
}

// Armazena ultimo erro processado para evitar duplicatas
const lastProcessedK1NativeError = new Map()

/**
 * Processa mensagem de status do WebSocket nativo
 * @param {Object} printer - Referencia da impressora
 * @param {Object} data - Dados recebidos
 * @param {Object} [options]
 */
function processNativeStatus(printer, data, options = {}) {
    printer.state = parseCrealityNativeState(data, printer.state || {}, options)
    applyCrealityVideoMetadata(printer, data)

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

    // Verificar campo err.errcode (K2 Plus / F008)
    if (data.err && typeof data.err === 'object' && data.err.errcode && data.err.errcode !== 0) {
        const errorKey = `err:${data.err.errcode}:${data.err.key || ''}`
        const lastError = lastProcessedK1NativeError.get(printer.host)

        if (lastError !== errorKey) {
            lastProcessedK1NativeError.set(printer.host, errorKey)
            addPrinterMessage(printer, {
                type: MESSAGE_TYPES.ERROR,
                severity: MESSAGE_SEVERITY.HIGH,
                code: `ERROR_${data.err.errcode}`,
                message: data.err.value || `Printer error code: ${data.err.errcode}`,
                source: 'native_error',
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
 * Consulta /info e WebSocket nativo (wss://<wssPort> ou ws://:9999) para obter
 * capacidades e token de video da impressora Creality:
 * secureConnection, wssPort, videoPort, features, videoEncryption, videoToken, webrtcSupport.
 */
export async function fetchCrealityVideoConfig(host, options = {}) {
    if (!host) throw new Error('host is required')
    const {
        timeoutMs = 2500,
        deviceInfo = null,
        secureConnection,
        wssPort,
        videoPort,
    } = options

    let resolvedInfo = deviceInfo
    if (!resolvedInfo && secureConnection === undefined) {
        resolvedInfo = await probeCrealityDeviceInfo(host, {
            timeoutMs: Math.min(timeoutMs, 1800),
            preflightPorts: true,
        }).catch(() => null)
    }

    const config = {
        host,
        secureConnection: Boolean(resolvedInfo?.secureConnection ?? secureConnection ?? false),
        wssPort: parseValidPort(resolvedInfo?.wssPort ?? wssPort),
        videoPort: parseValidPort(resolvedInfo?.videoPort ?? videoPort),
        features: [],
        videoEncryption: false,
        videoToken: '',
        webrtcSupport: undefined,
        model: resolvedInfo?.model || null,
        mac: resolvedInfo?.mac || null,
    }

    let ws = null
    try {
        ws = await openCrealityNativeWebSocket(host, {
            secureConnection: config.secureConnection,
            wssPort: config.wssPort,
            handshakeTimeout: Math.min(timeoutMs, 2000),
        })
    } catch {
        return config
    }

    return new Promise((resolve) => {
        let settled = false
        let settleSoonTimer = null

        const finish = () => {
            if (settled) return
            settled = true
            clearTimeout(overallTimer)
            if (settleSoonTimer) clearTimeout(settleSoonTimer)
            try {
                ws.removeAllListeners()
                ws.on('error', () => {})
                ws.close()
            } catch {
                // ignore
            }
            resolve(config)
        }

        const overallTimer = setTimeout(finish, timeoutMs)

        ws.on('message', (rawData) => {
            try {
                const msg = JSON.parse(rawData.toString())
                if (!msg || typeof msg !== 'object') return

                applyCrealityVideoMetadata(config, msg)
                if (!config.model && msg.model) config.model = msg.model

                const hasFeatures = Array.isArray(config.features) && config.features.length > 0
                const hasToken = Boolean(config.videoToken)
                const needsToken = config.videoEncryption || config.secureConnection

                if (hasToken && (hasFeatures || !needsToken)) {
                    finish()
                    return
                }

                // Se ja recebeu features sem criptografia ou dados basicos, aguardar brevemente por token
                if ((hasFeatures && !config.videoEncryption) || msg.webrtcSupport !== undefined) {
                    if (!settleSoonTimer) {
                        settleSoonTimer = setTimeout(finish, 350)
                    }
                }
            } catch {
                // ignore malformed frames
            }
        })

        ws.once('error', finish)
        ws.once('close', finish)

        try {
            ws.send(JSON.stringify({ method: 'get', params: { ReqStatus: 1, getToken: 1 } }))
        } catch {
            finish()
        }
    })
}

/**
 * Consulta pontual do estado via WebSocket nativo Creality (porta wssPort ou 9999).
 * Usado em /printers/probe, scanner e fallback quando Moonraker retorna 503 (Klippy desconectado).
 */
export async function queryCrealityNativeState(host, {
    timeoutMs = 2500,
    defaultIdleStatus = 'IDLE',
    secureConnection,
    wssPort,
} = {}) {
    if (!host) throw new Error('host is required')

    let resolvedInfo = null
    if (secureConnection === undefined) {
        resolvedInfo = await probeCrealityDeviceInfo(host, {
            timeoutMs: Math.min(timeoutMs, 1200),
            preflightPorts: true,
        }).catch(() => null)
    }

    const useSecure = Boolean(resolvedInfo?.secureConnection ?? secureConnection ?? false)
    const useWssPort = parseValidPort(resolvedInfo?.wssPort ?? wssPort)

    return new Promise((resolve, reject) => {
        let settled = false
        let ws = null
        let merged = {}

        const finish = (err, value) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            if (ws) {
                try {
                    ws.removeAllListeners()
                    ws.on('error', () => {})
                    ws.close()
                } catch {
                    // ignore
                }
                ws = null
            }
            if (err) reject(err)
            else resolve(value)
        }

        const buildResult = () => {
            const state = parseCrealityNativeState(merged, {}, { defaultIdleStatus })
            const meta = applyCrealityVideoMetadata(
                {
                    secureConnection: useSecure,
                    wssPort: useWssPort,
                    videoPort: resolvedInfo?.videoPort || 0,
                },
                merged,
            )
            return {
                state,
                model: merged.model || resolvedInfo?.model || null,
                hostname: merged.hostname || null,
                mac: resolvedInfo?.mac || null,
                cfsConnect: merged.cfsConnect,
                ...meta,
            }
        }

        const timer = setTimeout(() => {
            if (Object.keys(merged).length > 0) {
                finish(null, buildResult())
            } else {
                finish(new Error(`Timeout querying Creality native WS at ${host}`))
            }
        }, timeoutMs)

        openCrealityNativeWebSocket(host, {
            secureConnection: useSecure,
            wssPort: useWssPort,
            handshakeTimeout: Math.min(timeoutMs, 2000),
        })
            .then((socket) => {
                if (settled) {
                    try {
                        socket.close()
                    } catch {
                        // ignore
                    }
                    return
                }
                ws = socket
                ws.on('message', (rawData) => {
                    try {
                        const msg = JSON.parse(rawData.toString())
                        if (msg && typeof msg === 'object') {
                            merged = { ...merged, ...msg }
                            if (msg.nozzleTemp !== undefined || msg.state !== undefined || msg.printStatus !== undefined || msg.model !== undefined) {
                                finish(null, buildResult())
                            }
                        }
                    } catch {
                        // ignore malformed frames
                    }
                })
                ws.on('error', (err) => finish(err))
                ws.send(JSON.stringify({ method: 'get', params: { ReqStatus: 1, getToken: 1 } }))
            })
            .catch((err) => finish(err))
    })
}

/**
 * Conecta persistentemente via WebSocket nativo Creality (porta 9999).
 * Suporta K1 nativa (snapshot K1) e K2 Plus quando Klippy nao esta conectado ao Moonraker (snapshot K2).
 */
export async function connectCrealityNativeFallback(printer, {
    snapshotType = 'k1',
    defaultIdleStatus = 'IDLE',
    connectFn = null,
} = {}) {
    if (!printer.reconnectManager) {
        printer.reconnectManager = createReconnectManager({
            printerName: printer.name,
            connectFn: connectFn || (() => connectCrealityNativeFallback(printer, { snapshotType, defaultIdleStatus, connectFn })),
        })
    }

    if (printer.ws) {
        try {
            printer.ws.removeAllListeners()
            printer.ws.close()
        } catch {
            // Ignorar
        }
        printer.ws = null
    }

    printer._transportMode = 'creality-native'
    printer.state = {
        online: false,
        status: 'OFFLINE',
        progress: 0,
    }

    if (printer.secureConnection === undefined) {
        const probed = await probeCrealityDeviceInfo(printer.host, { timeoutMs: 1800 }).catch(() => null)
        if (probed) {
            applyCrealityVideoMetadata(printer, probed)
        }
    }

    return new Promise((resolve, reject) => {
        let settled = false
        let tokenWaitTimer = null

        openCrealityNativeWebSocket(printer.host, {
            secureConnection: Boolean(printer.secureConnection),
            wssPort: printer.wssPort,
            handshakeTimeout: 5000,
        }).then((ws) => {
            const wsProtocolLabel = printer.secureConnection && printer.wssPort ? `wss:${printer.wssPort}` : 'ws:9999'
            console.log(`Connected to Creality native WS at ${printer.host} (${wsProtocolLabel}, ${snapshotType})`)
            printer.reconnectManager.resetAttempts()
            printer.ws = ws
            printer._transportMode = 'creality-native'
            printer._disconnectedAt = null
            printer._disconnectReason = null
            printer.state = {
                ...printer.state,
                online: true,
                status: printer.state?.status === 'OFFLINE' ? defaultIdleStatus : (printer.state?.status || defaultIdleStatus),
            }

            ws.send(JSON.stringify({ method: 'get', params: { ReqStatus: 1, getToken: 1 } }))

            const startCaptureIfNeeded = () => {
                if (tokenWaitTimer) {
                    clearTimeout(tokenWaitTimer)
                    tokenWaitTimer = null
                }
                if (snapshotType === 'k2' && !printer.snapshotTimeoutId) {
                    startK2SnapshotCapture(printer)
                } else if (snapshotType !== 'k2' && !printer.snapshotTimeoutId) {
                    startK1SnapshotCapture(printer)
                }
            }

            // Aguardar brevemente por features/videoToken antes de iniciar a primeira captura K2
            if (snapshotType === 'k2') {
                tokenWaitTimer = setTimeout(startCaptureIfNeeded, 800)
            } else {
                startCaptureIfNeeded()
            }

            settled = true
            resolve(printer)

            ws.on('message', (rawData) => {
                try {
                    const message = JSON.parse(rawData.toString())
                    processNativeStatus(printer, message, { defaultIdleStatus })
                    if (snapshotType === 'k2' && tokenWaitTimer && (printer.videoToken || (Array.isArray(printer.features) && !printer.videoEncryption))) {
                        startCaptureIfNeeded()
                    }
                } catch (error) {
                    console.error('Error parsing Creality native message:', error)
                }
            })

            ws.on('error', (error) => {
                console.error(`Creality native WebSocket error for ${printer.name}:`, error.message)
                if (tokenWaitTimer) {
                    clearTimeout(tokenWaitTimer)
                    tokenWaitTimer = null
                }
                if (printer.state) {
                    printer.state.online = false
                }
                printer._disconnectedAt = Date.now()
                printer._disconnectReason = `WebSocket connection error: ${error.message}`
                if (snapshotType === 'k2') {
                    invalidateK2Snapshot(printer.host, printer._disconnectReason, 'PRINTER_DISCONNECTED')
                } else {
                    invalidateK1Snapshot(printer.host, printer._disconnectReason, 'PRINTER_DISCONNECTED')
                }
                addPrinterMessage(printer, {
                    type: MESSAGE_TYPES.ERROR,
                    severity: MESSAGE_SEVERITY.HIGH,
                    message: `WebSocket connection error: ${error.message}`,
                    source: 'connection',
                    details: { errorCode: error.code },
                })
                if (!settled) {
                    settled = true
                    reject(error)
                }
            })

            ws.on('close', () => {
                console.log(`Disconnected from Creality native ${printer.name}`)
                if (tokenWaitTimer) {
                    clearTimeout(tokenWaitTimer)
                    tokenWaitTimer = null
                }
                if (printer.state) {
                    printer.state.online = false
                }
                printer._disconnectedAt = Date.now()
                printer._disconnectReason = 'Printer WebSocket disconnected'
                if (snapshotType === 'k2') {
                    stopK2SnapshotCapture(printer)
                    invalidateK2Snapshot(printer.host, printer._disconnectReason, 'PRINTER_DISCONNECTED')
                } else {
                    stopK1SnapshotCapture(printer)
                    invalidateK1Snapshot(printer.host, printer._disconnectReason, 'PRINTER_DISCONNECTED')
                }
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
        }).catch((error) => {
            if (printer.state) {
                printer.state.online = false
            }
            printer._disconnectedAt = Date.now()
            printer._disconnectReason = `WebSocket connection error: ${error.message}`
            if (!settled) {
                settled = true
                reject(error)
            }
        })
    })
}

/**
 * Conecta a uma impressora K1 via protocolo nativo
 * @param {Object} printer - Dados da impressora
 * @returns {Promise<Object>}
 */
export async function connectToK1Native(printer) {
    return connectCrealityNativeFallback(printer, {
        snapshotType: 'k1',
        defaultIdleStatus: 'STANDBY',
        connectFn: () => connectToK1Native(printer),
    })
}

/**
 * Desconecta de uma impressora K1 nativa
 * @param {Object} printer - Dados da impressora
 */
export function disconnectK1Native(printer) {
    stopK1SnapshotCapture(printer)
    stopK2SnapshotCapture(printer)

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
    printer._transportMode = null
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
export async function startK1NativePrint(printer, filename, baseDir = '/usr/data/printer_data/gcodes') {
    const cleanName = path.posix.basename(String(filename || ''))
    const filepath = `${baseDir.replace(/\/+$/, '')}/${cleanName}`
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

