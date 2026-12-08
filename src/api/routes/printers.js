/**
 * Rotas relacionadas a impressoras
 */

import { Router } from 'express'
import http from 'http'
import axios from 'axios'
import {
    getPrinters,
    getPrinterByHost,
    getPrinterSnapshot,
    getPrinterSnapshotStatus,
    isSnapshotValid,
} from '../../services/printer-manager.js'
import { scanLocalPrinters } from '../../services/network-scanner.js'
import { capturePrinterSnapshot } from '../../services/camera-service.js'
import { queryMoonrakerState, queryOctoprintState } from '../../printers/moonraker/moonraker-connection.js'
import {
    queryBambuState,
    sendBambuGcode,
    sendBambuControl,
    sendBambuFilamentSetting,
    normalizeGcodeLines,
} from '../../printers/bambu/bambu-connection.js'
import net from 'node:net'
import { isBambuPrinter, isK1NativePrinter, isCrealityKlipperPrinter, isAnycubicPrinter, isAnycubicLanPrinter, TIMEOUTS } from '../../config/constants.js'
import { cameraHttpAgent } from '../../utils/http-agents.js'
import { getAnycubicLanClient, setAnycubicFilamentSlot } from '../../printers/anycubic/anycubic-connection.js'
import {
    EXTERNAL_SPOOL_SLOT_INDEX,
    buildPrinterFilamentSlots,
    clearFilamentOverride,
    getBambuMaterialProfile,
    mergeFilamentOverridesIntoState,
    normalizeHexColor,
    normalizeMaterialType,
    resolvePrinterFilamentSystem,
    setFilamentOverride,
} from '../../services/filament-store.js'
import { pauseK1NativePrint, resumeK1NativePrint, cancelK1NativePrint } from '../../printers/creality/k1-native-connection.js'
import {
    getPrinterMessages,
    getAllMessages,
    removeMessage,
    clearPrinterMessages,
    acknowledgeMessage,
    getUnacknowledgedCount,
    getTotalUnacknowledgedCount,
} from '../../services/printer-messages.js'

const router = Router()

/**
 * GET /printers - Lista todas as impressoras
 */
router.get('/', (_req, res) => {
    const printers = getPrinters()
    if (!printers || !Array.isArray(printers)) {
        return res.status(503).send('Printers not loaded yet')
    }
    // Sanitizar dados para evitar referencias circulares (ws, reconnectManager, etc)
    const sanitizedPrinters = printers.map(printer => ({
        type: printer.type,
        model: printer.model,
        name: printer.name,
        host: printer.host,
        serial: printer.serial,
        state: printer.state,
        _id: printer._id,
    }))
    res.send(sanitizedPrinters)
})

/**
 * GET /printers/status - Status de uma impressora
 */
router.get('/status', (req, res) => {
    const printers = getPrinters()
    if (!printers || !Array.isArray(printers)) {
        return res.status(503).send('Printers not loaded yet')
    }

    const { host: printerHost } = req.query
    if (!printerHost) return res.status(400).send('Bad request')

    const printer = getPrinterByHost(printerHost)
    if (!printer) return res.status(400).send('Bad request')

    const data = {
        type: printer.type,
        model: printer.model,
        name: printer.name,
        host: printer.host,
        serial: printer.serial,
        state: printer.state,
    }

    res.send(data)
})

/**
 * POST /printers/execute - Executa comando em uma impressora
 */
router.post('/execute', async (req, res) => {
    const { host: printerHost } = req.query
    if (!printerHost) return res.status(400).send('Bad request')

    const printers = getPrinters()
    if (!printers || !Array.isArray(printers)) {
        return res.status(503).send('Printers not loaded yet')
    }

    const printer = getPrinterByHost(printerHost)
    if (!printer) return res.status(400).send('Bad request')

    const { command, parameters } = req.body
    if (!command) return res.status(400).send('Bad request')

    console.log(`>> sending command: ${command} to ${printer.name} (type: ${printer.type})`)
    console.log('>> parameters:', parameters)
    console.log('>> isAnycubicLanPrinter:', isAnycubicLanPrinter(printer.type))

    if (isBambuPrinter(printer.type)) {
        if (!printer.connection) {
            return res.status(503).send('Printer not connected')
        }
        try {
            let commandData

            // Tratamento especial para setSlot (AMS filament setting)
            if (command === 'setSlot') {
                // parameters: [slotIndex, color, materialType, boxId]
                const [slotIndex, color, materialType] = parameters

                // Calcular ams_id e slot_id a partir do slotIndex
                // Para A1/A1 Mini: slot 254 = external spool, slots 0-3 = AMS Lite (ams_id=0)
                let amsId = 0
                let slotId = slotIndex

                if (slotIndex === 254) {
                    // External spool
                    amsId = 255
                    slotId = 0
                } else if (slotIndex >= 4) {
                    // Multiplos AMS: slot 0-3 = AMS 0, slot 4-7 = AMS 1, etc
                    amsId = Math.floor(slotIndex / 4)
                    slotId = slotIndex % 4
                }

                const hexColor = normalizeHexColor(color, '#888888')
                const colorHex = `${hexColor.slice(1)}FF`.toUpperCase()
                const normalizedMat = normalizeMaterialType(materialType) || 'PLA'
                const profile = getBambuMaterialProfile(normalizedMat)

                commandData = {
                    print: {
                        command: 'ams_filament_setting',
                        sequence_id: String(Date.now()),
                        ams_id: amsId,
                        slot_id: slotId,
                        tray_id: slotId,
                        tray_info_idx: profile.trayInfoIdx,
                        setting_id: '',
                        tray_color: colorHex,
                        tray_type: normalizedMat,
                        nozzle_temp_min: profile.nozzleTempMin,
                        nozzle_temp_max: profile.nozzleTempMax,
                    },
                }
            } else {
                // Comandos genericos
                commandData = {
                    [command]: {
                        sequence_id: String(Date.now()),
                        command: command,
                        ...(typeof parameters === 'object' && !Array.isArray(parameters) ? parameters : {}),
                    },
                }
            }

            printer.connection.sendCommand(commandData)
            return res.send({ success: true, command: command })
        } catch (error) {
            console.error('Error sending command:', error)
            return res.status(500).send('Error sending command')
        }
    }

    if (isK1NativePrinter(printer.type)) {
        if (!printer.ws) {
            return res.status(503).send('Printer WebSocket not connected')
        }

        try {
            // K1 Native usa protocolo proprio, nao JSON-RPC
            if (command === 'printer.print.pause') {
                await pauseK1NativePrint(printer)
                return res.send({ success: true, command: 'pause' })
            } else if (command === 'printer.print.resume') {
                await resumeK1NativePrint(printer)
                return res.send({ success: true, command: 'resume' })
            } else if (command === 'printer.print.cancel') {
                await cancelK1NativePrint(printer)
                return res.send({ success: true, command: 'cancel' })
            } else {
                return res.status(400).send({ error: 'Unsupported command for K1 Native', command })
            }
        } catch (error) {
            console.error('Error sending K1 Native command:', error)
            return res.status(500).send({ error: error.message || 'Error sending command' })
        }
    }

    if (isCrealityKlipperPrinter(printer.type) || ['moonraker', 'klipper'].includes(String(printer.type || '').toLowerCase())) {
        if (printer._transportMode === 'creality-native') {
            if (!printer.ws) {
                return res.status(503).send('Printer WebSocket not connected')
            }
            try {
                if (command === 'printer.print.pause') {
                    await pauseK1NativePrint(printer)
                    return res.send({ success: true, command: 'pause' })
                }
                if (command === 'printer.print.resume') {
                    await resumeK1NativePrint(printer)
                    return res.send({ success: true, command: 'resume' })
                }
                if (command === 'printer.print.cancel') {
                    await cancelK1NativePrint(printer)
                    return res.send({ success: true, command: 'cancel' })
                }
                return res.status(400).send({ error: 'Unsupported command for Creality native mode', command })
            } catch (error) {
                console.error('Error sending Creality native command:', error)
                return res.status(500).send({ error: error.message || 'Error sending command' })
            }
        }

        if (isCrealityKlipperPrinter(printer.type)) {
            if (!printer.ws) {
                return res.status(503).send('Printer WebSocket not connected')
            }

            if (command === 'setSlot') {
                const [slotIndex = EXTERNAL_SPOOL_SLOT_INDEX, color, materialType] = Array.isArray(parameters) ? parameters : []
                const saved = setFilamentOverride(printer, { slotIndex, color, materialType })
                return res.send({ success: true, command: 'setSlot', mode: 'local_override', slot: saved })
            }

            printer.ws.send(JSON.stringify({
                method: command,
                params: parameters,
                jsonrpc: '2.0',
                id: Date.now(),
            }))
            return res.send({ success: true, command: command })
        }

        const moonrakerPort = printer.port || 7125
        const apiKey = printer.apiKey || printer.api_key
        const headers = apiKey ? { 'X-Api-Key': apiKey } : {}
        const MOONRAKER_ENDPOINTS = {
            'printer.print.pause': `http://${printer.host}:${moonrakerPort}/printer/print/pause`,
            'printer.print.resume': `http://${printer.host}:${moonrakerPort}/printer/print/resume`,
            'printer.print.cancel': `http://${printer.host}:${moonrakerPort}/printer/print/cancel`,
        }
        const endpoint = MOONRAKER_ENDPOINTS[command]
        if (!endpoint) {
            return res.status(400).send({ error: 'Unsupported command for Moonraker', command })
        }
        try {
            await axios.post(endpoint, parameters || {}, { headers, timeout: TIMEOUTS.HTTP_REQUEST_MS || 5000 })
            return res.send({ success: true, command })
        } catch (error) {
            return res.status(500).send({ error: error.message || 'Error sending Moonraker command' })
        }
    }

    if (isAnycubicLanPrinter(printer.type)) {
        let lanClient
        try {
            lanClient = getAnycubicLanClient(printer)
        } catch (error) {
            console.error('Error getting Anycubic LAN client:', error.message)
            return res.status(503).send({ error: error.message || 'Printer LAN client not connected' })
        }

        try {
            console.log(`>> Anycubic LAN command: ${command}, parameters:`, JSON.stringify(parameters))

            // Mapeamento explicito de comandos padrao
            const COMMAND_MAP = {
                'printer.print.pause': 'pausePrint',
                'printer.print.resume': 'resumePrint',
                'printer.print.cancel': 'stopPrint',
            }
            const mappedMethod = COMMAND_MAP[command]
            if (mappedMethod) {
                if (typeof lanClient[mappedMethod] !== 'function') {
                    return res.status(400).send({ error: `Method ${mappedMethod} not available on LAN client` })
                }
                const result = lanClient[mappedMethod]()
                return res.send({ success: true, msgid: result })
            }

            // Comandos especificos do Anycubic (ex: setSlot)
            if (typeof lanClient[command] === 'function') {
                const args = Array.isArray(parameters) ? parameters : (parameters ? [parameters] : [])
                const result = lanClient[command](...args)
                return res.send({ success: true, msgid: result })
            }
            // Fallback: enviar comando generico
            const msgid = lanClient.sendCommand(command, parameters || {})
            return res.send({ success: true, msgid })
        } catch (error) {
            console.error('Error sending Anycubic LAN command:', error)
            return res.status(500).send({ error: error.message || 'Error sending command' })
        }
    }

    return res.status(400).send('Unsupported printer type')
})

/**
 * GET /printers/camera - Snapshot da camera de uma impressora
 */
router.get('/camera', async (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
    res.setHeader('Pragma', 'no-cache')
    res.setHeader('Expires', '0')
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
    res.setHeader('Access-Control-Allow-Credentials', 'true')

    const printers = getPrinters()
    if (!printers || !Array.isArray(printers)) {
        return res.status(503).json({
            ok: false,
            error: 'Printers not loaded yet',
            code: 'PRINTERS_NOT_LOADED',
        })
    }

    const { host: printerHost } = req.query
    if (!printerHost) {
        return res.status(400).json({
            ok: false,
            error: 'host query parameter is required',
            code: 'MISSING_HOST',
        })
    }

    const printer = getPrinterByHost(printerHost)
    if (!printer) {
        return res.status(404).json({
            ok: false,
            error: 'Printer not found',
            code: 'PRINTER_NOT_FOUND',
            host: printerHost,
        })
    }

    if (printer.camera === false) {
        res.setHeader('X-Camera-Error-Code', 'CAMERA_DISABLED')
        return res.status(400).json({
            ok: false,
            error: 'Camera is disabled for this printer',
            code: 'CAMERA_DISABLED',
            printerOnline: printer.state?.online !== false,
            host: printer.host,
            printerName: printer.name,
        })
    }

    if (printer.state?.online === false) {
        res.setHeader('X-Camera-Error-Code', 'PRINTER_DISCONNECTED')
        res.setHeader('X-Printer-Online', 'false')
        return res.status(503).json({
            ok: false,
            error: printer._disconnectReason || 'Printer is disconnected from client',
            code: 'PRINTER_DISCONNECTED',
            printerOnline: false,
            printerStatus: printer.state?.status || 'OFFLINE',
            disconnectedAt: printer._disconnectedAt || null,
            host: printer.host,
            printerName: printer.name,
        })
    }

    try {
        if (isK1NativePrinter(printer.type) || printer.type === 'k2' || isBambuPrinter(printer.type)) {
            // K1, K2 e Bambu via cache de snapshots
            const cachedSnapshot = getPrinterSnapshot(printer)
            const snapshotStatus = typeof getPrinterSnapshotStatus === 'function'
                ? getPrinterSnapshotStatus(printer)
                : null

            if (!cachedSnapshot || !isSnapshotValid(cachedSnapshot)) {
                const errorCode = snapshotStatus?.lastErrorCode || (cachedSnapshot ? 'SNAPSHOT_EXPIRED' : 'SNAPSHOT_NOT_READY')
                const statusCode = errorCode === 'CAMERA_TIMEOUT' ? 504 : 503
                const errorMessage = snapshotStatus?.lastError
                    ? `Camera snapshot failed: ${snapshotStatus.lastError}`
                    : (cachedSnapshot
                        ? 'Snapshot expired - camera stream is no longer updating'
                        : 'No recent snapshot available yet for this printer')

                res.setHeader('X-Camera-Error-Code', errorCode)
                res.setHeader('X-Printer-Online', String(snapshotStatus?.printerOnline ?? true))
                return res.status(statusCode).json({
                    ok: false,
                    error: errorMessage,
                    code: errorCode,
                    printerOnline: snapshotStatus?.printerOnline ?? true,
                    isInCooldown: snapshotStatus?.isInCooldown ?? false,
                    failureCount: snapshotStatus?.failureCount ?? 0,
                    failedAt: snapshotStatus?.failedAt ?? null,
                    lastSuccessAt: snapshotStatus?.lastSuccessTime ?? null,
                    host: printer.host,
                    printerName: printer.name,
                })
            }

            const snapshotAge = Date.now() - cachedSnapshot.timestamp
            const isH264AnnexB = Buffer.isBuffer(cachedSnapshot.data) &&
                cachedSnapshot.data.length >= 4 &&
                cachedSnapshot.data[0] === 0x00 &&
                cachedSnapshot.data[1] === 0x00 &&
                (cachedSnapshot.data[2] === 0x01 || (cachedSnapshot.data[2] === 0x00 && cachedSnapshot.data[3] === 0x01))
            res.setHeader('Content-Type', isH264AnnexB ? 'video/h264' : 'image/jpeg')
            if (isH264AnnexB) {
                res.setHeader('X-Snapshot-Format', 'h264-annexb')
            }
            res.setHeader('X-Printer-Online', 'true')
            res.setHeader('X-Snapshot-Age-Ms', snapshotAge)
            res.setHeader('X-Snapshot-Age-Seconds', Math.round(snapshotAge / 1000))
            res.setHeader('X-Snapshot-Timestamp', cachedSnapshot.timestamp)
            res.setHeader('X-Printer-Name', cachedSnapshot.printerName)

            return res.send(cachedSnapshot.data)
        } else if (isCrealityKlipperPrinter(printer.type) && printer.type !== 'k2') {
            // K1 Klipper via HTTP MJPEG com agent reutilizavel (fallback)
            const url = `http://${printer.host}:8080/?action=snapshot&timestamp=${Date.now()}`
            const proxy = http.get(url, {
                agent: cameraHttpAgent,
                timeout: TIMEOUTS.CAMERA_MS,
            }, (proxyRes) => {
                if (proxyRes.statusCode >= 400) {
                    proxyRes.resume()
                    if (!res.headersSent) {
                        res.setHeader('X-Camera-Error-Code', 'CAMERA_UPSTREAM_ERROR')
                        res.status(502).json({
                            ok: false,
                            error: `Camera endpoint returned HTTP ${proxyRes.statusCode}`,
                            code: 'CAMERA_UPSTREAM_ERROR',
                            upstreamStatus: proxyRes.statusCode,
                            printerOnline: true,
                            host: printer.host,
                        })
                    }
                    return
                }
                res.setHeader('Content-Type', proxyRes.headers['content-type'] || 'image/jpeg')
                res.setHeader('X-Printer-Online', 'true')
                proxyRes.pipe(res)
            })

            proxy.on('timeout', () => {
                proxy.destroy()
                if (!res.headersSent) {
                    res.setHeader('X-Camera-Error-Code', 'CAMERA_TIMEOUT')
                    res.status(504).json({
                        ok: false,
                        error: 'Camera snapshot request timed out',
                        code: 'CAMERA_TIMEOUT',
                        printerOnline: true,
                        host: printer.host,
                    })
                }
            })

            proxy.on('error', (error) => {
                console.error(`> Error fetching K1 camera snapshot from ${printer.host}:`, error.message)
                if (!res.headersSent) {
                    const errCode = error.code || 'CAMERA_CONNECTION_ERROR'
                    res.setHeader('X-Camera-Error-Code', errCode)
                    res.status(502).json({
                        ok: false,
                        error: `Error fetching camera snapshot: ${error.message}`,
                        code: errCode,
                        printerOnline: true,
                        host: printer.host,
                    })
                }
            })

            req.on('close', () => {
                proxy.destroy()
            })
        } else {
            res.setHeader('X-Camera-Error-Code', 'CAMERA_UNSUPPORTED')
            return res.status(400).json({
                ok: false,
                error: `Camera not supported for printer type: ${printer.type}`,
                code: 'CAMERA_UNSUPPORTED',
                host: printer.host,
            })
        }
    } catch (error) {
        console.error('Error capturing camera image:', error)
        res.setHeader('X-Camera-Error-Code', error?.code || 'CAMERA_CAPTURE_FAILED')
        return res.status(error?.statusCode || 500).json({
            ok: false,
            error: error?.message || 'Error capturing camera image',
            code: error?.code || 'CAMERA_CAPTURE_FAILED',
            host: printer.host,
        })
    }
})

// ============================================================================
// Rotas de mensagens de erro
// ============================================================================

/**
 * GET /printers/messages - Lista mensagens de erro
 * Query params:
 *   - host: IP da impressora (opcional, se nao informado retorna todas)
 */
router.get('/messages', (req, res) => {
    const { host } = req.query

    if (host) {
        const messages = getPrinterMessages(host)
        return res.json({
            host,
            messages,
            unacknowledgedCount: getUnacknowledgedCount(host),
        })
    }

    const messages = getAllMessages()
    return res.json({
        messages,
        totalUnacknowledgedCount: getTotalUnacknowledgedCount(),
    })
})

/**
 * DELETE /printers/messages/:messageId - Remove uma mensagem
 * Query params:
 *   - host: IP da impressora (obrigatorio)
 */
router.delete('/messages/:messageId', (req, res) => {
    const { messageId } = req.params
    const { host } = req.query

    if (!host) {
        return res.status(400).json({ error: 'host query param is required' })
    }

    const removed = removeMessage(host, messageId)
    if (!removed) {
        return res.status(404).json({ error: 'Message not found' })
    }

    return res.json({ success: true, messageId })
})

/**
 * DELETE /printers/messages - Limpa todas as mensagens de uma impressora
 * Query params:
 *   - host: IP da impressora (obrigatorio)
 */
router.delete('/messages', (req, res) => {
    const { host } = req.query

    if (!host) {
        return res.status(400).json({ error: 'host query param is required' })
    }

    const count = clearPrinterMessages(host)
    return res.json({ success: true, clearedCount: count })
})

/**
 * PATCH /printers/messages/:messageId/acknowledge - Marca mensagem como lida
 * Query params:
 *   - host: IP da impressora (obrigatorio)
 */
router.patch('/messages/:messageId/acknowledge', (req, res) => {
    const { messageId } = req.params
    const { host } = req.query

    if (!host) {
        return res.status(400).json({ error: 'host query param is required' })
    }

    const acknowledged = acknowledgeMessage(host, messageId)
    if (!acknowledged) {
        return res.status(404).json({ error: 'Message not found' })
    }

    return res.json({ success: true, messageId })
})

/**
 * GET /printers/scan - Escaneia a rede local atras de impressoras 3D
 */
router.get('/scan', async (req, res) => {
    try {
        const includeSubnetScan = req.query.subnet !== 'false'
        const result = await scanLocalPrinters({ includeSubnetScan })
        return res.json(result)
    } catch (error) {
        console.error('Error scanning local network:', error)
        return res.status(500).json({ error: error?.message || 'Network scan failed' })
    }
})

async function probeTcpQuick(host, port, timeoutMs = 800) {
    return new Promise((resolve) => {
        const s = new net.Socket()
        let done = false
        const fin = (ok) => { if (!done) { done = true; s.destroy(); resolve(ok) } }
        s.setTimeout(timeoutMs)
        s.once('connect', () => fin(true))
        s.once('timeout', () => fin(false))
        s.once('error', () => fin(false))
        s.connect(port, host)
    })
}

router.post('/probe', async (req, res) => {
    const list = Array.isArray(req.body?.printers) ? req.body.printers : []
    const results = await Promise.all(
        list.map(async (p) => {
            const existing = getPrinterByHost(p.host)
            const isBambu = isBambuPrinter(p.type)
            const hasBambuTrayState = Boolean(
                existing?.state &&
                (existing.state.ams !== undefined || existing.state.vt_tray !== undefined),
            )

            const probeTarget = existing ? { ...p, ...existing } : p
            if (existing?.state?.online && (!isBambu || hasBambuTrayState)) {
                return {
                    id: p.id,
                    host: p.host,
                    ...(isBambu || existing.serial || p.serial
                        ? { serial: existing.serial || p.serial || null }
                        : {}),
                    is_online: true,
                    status: existing.state.status || 'IDLE',
                    state: mergeFilamentOverridesIntoState(existing, existing.state),
                }
            }

            const t = String(p.type || '').toLowerCase()
            try {
                if (t === 'moonraker' || t === 'klipper' || t === 'k2') {
                    const state = mergeFilamentOverridesIntoState(probeTarget, await queryMoonrakerState(p))
                    return { id: p.id, host: p.host, is_online: true, status: state.status, state }
                }
                if (t === 'octoprint') {
                    const state = mergeFilamentOverridesIntoState(probeTarget, await queryOctoprintState(p))
                    return { id: p.id, host: p.host, is_online: true, status: state.status, state }
                }
                if (isBambu) {
                    const bambuRes = await queryBambuState({
                        ...p,
                        serial: p.serial || existing?.serial,
                        accessCode: p.accessCode || p.access_code || existing?.accessCode || existing?.access_code,
                    })
                    if (bambuRes.is_online) {
                        return {
                            id: p.id,
                            host: p.host,
                            serial: bambuRes.serial,
                            is_online: true,
                            status: bambuRes.status,
                            state: mergeFilamentOverridesIntoState(probeTarget, bambuRes.state),
                        }
                    }
                    if (bambuRes.needsTcpFallback) {
                        const ok = await probeTcpQuick(p.host, 8883)
                        return {
                            id: p.id,
                            host: p.host,
                            serial: bambuRes.serial || p.serial || existing?.serial || null,
                            is_online: ok,
                            status: ok ? 'ONLINE' : 'OFFLINE',
                            state: existing?.state?.online ? existing.state : null,
                        }
                    }
                    return {
                        id: p.id,
                        host: p.host,
                        serial: bambuRes.serial || p.serial || existing?.serial || null,
                        is_online: false,
                        status: 'OFFLINE',
                        state: null,
                    }
                }
                const port = p.port || 80
                const ok = await probeTcpQuick(p.host, port)
                const mergedOfflineState = mergeFilamentOverridesIntoState(probeTarget, ok ? { online: true, status: 'ONLINE' } : null)
                return { id: p.id, host: p.host, is_online: ok, status: ok ? 'ONLINE' : 'OFFLINE', state: mergedOfflineState }
            } catch {
                return { id: p.id, host: p.host, is_online: false, status: 'OFFLINE', state: null }
            }
        })
    )
    return res.json({ results })
})

function resolveRoutePrinterContext(req) {
    const body = req.body || {}
    const printerPayload = body.printer && typeof body.printer === 'object' ? body.printer : {}
    const rawHost = String(
        printerPayload.host || body.host || (typeof body.printer === 'string' ? body.printer : '') || req.query.host || '',
    ).trim()

    let existing = rawHost ? getPrinterByHost(rawHost) : null
    if (!existing && printerPayload.id !== undefined) {
        const list = getPrinters() || []
        existing = list.find((p) => Number(p.id) === Number(printerPayload.id) || String(p._id) === String(printerPayload.id)) || null
    }

    const host = rawHost || String(existing?.host || '').trim()
    const printerType = printerPayload.type || body.type || existing?.type || ''
    const port = printerPayload.port || body.port || existing?.port || null
    const apiKey = printerPayload.apiKey || printerPayload.api_key || body.apiKey || body.api_key || existing?.apiKey || existing?.api_key || null

    const mergedPrinter = {
        ...(existing || {}),
        ...printerPayload,
        host,
        type: printerType,
        port,
        apiKey,
        serial: printerPayload.serial || body.serial || existing?.serial || '',
        accessCode:
            printerPayload.accessCode ||
            printerPayload.access_code ||
            body.accessCode ||
            body.access_code ||
            existing?.accessCode ||
            existing?.access_code ||
            '',
    }

    return { body, existing, host, printerType, port, apiKey, mergedPrinter }
}

function isMoonrakerOrCrealityType(printerType) {
    const lower = String(printerType || '').toLowerCase()
    return (
        lower === 'moonraker' ||
        lower === 'klipper' ||
        lower === 'creality' ||
        isCrealityKlipperPrinter(printerType) ||
        isK1NativePrinter(printerType)
    )
}

function sendRouteError(res, error, fallbackMessage) {
    const statusFromUpstream = error?.response?.status
    const message = error?.response?.data?.error?.message || error?.response?.data?.error || error?.message || fallbackMessage
    const isValidation = /required|invalid|unsupported/i.test(String(message))
    const statusCode = isValidation ? 400 : (statusFromUpstream && statusFromUpstream >= 400 && statusFromUpstream < 500 ? statusFromUpstream : 502)
    return res.status(statusCode).json({
        ok: false,
        success: false,
        error: String(message),
    })
}

/**
 * POST /printers/gcode - Envia comandos G-code (Bambu MQTT gcode_line, Moonraker/Klipper/Creality ou OctoPrint)
 */
router.post('/gcode', async (req, res) => {
    const { body, existing, host, printerType, port, apiKey, mergedPrinter } = resolveRoutePrinterContext(req)
    if (!host) {
        return res.status(400).json({ ok: false, success: false, error: 'printer.host is required' })
    }

    const lines = normalizeGcodeLines(body.gcode, body.commands)
    if (lines.length === 0) {
        return res.status(400).json({ ok: false, success: false, error: 'gcode or commands is required' })
    }
    const gcodeScript = lines.join('\n')

    try {
        if (!printerType || isBambuPrinter(printerType)) {
            if (!printerType && existing && !isBambuPrinter(existing.type)) {
                // fall through to existing non-Bambu handling below
            } else {
                const result = await sendBambuGcode(mergedPrinter, {
                    gcode: body.gcode,
                    commands: body.commands,
                })
                return res.json({ ok: true, ...result })
            }
        }

        const effectiveType = printerType || existing?.type || ''
        if (isMoonrakerOrCrealityType(effectiveType)) {
            const headers = apiKey ? { 'X-Api-Key': apiKey } : {}
            const targetPort = port || 7125
            await axios.post(
                `http://${host}:${targetPort}/printer/gcode/script`,
                { script: gcodeScript },
                { headers, timeout: TIMEOUTS.HTTP_REQUEST_MS || 10000 },
            )
            return res.json({ ok: true, success: true })
        }

        if (String(effectiveType).toLowerCase() === 'octoprint') {
            const headers = apiKey ? { 'X-Api-Key': apiKey } : {}
            const targetPort = port || 5000
            await axios.post(
                `http://${host}:${targetPort}/api/printer/command`,
                { commands: lines },
                { headers, timeout: TIMEOUTS.HTTP_REQUEST_MS || 10000 },
            )
            return res.json({ ok: true, success: true })
        }

        return res.status(400).json({
            ok: false,
            success: false,
            error: `Unsupported printer type for /printers/gcode: ${effectiveType}`,
        })
    } catch (error) {
        console.error('Error in POST /printers/gcode:', error?.message || error)
        return sendRouteError(res, error, 'Failed to dispatch gcode')
    }
})

/**
 * POST /printers/control - Controle de impressao (pause, resume, cancel, restart)
 */
router.post('/control', async (req, res) => {
    const { body, existing, host, printerType, port, apiKey, mergedPrinter } = resolveRoutePrinterContext(req)
    if (!host) {
        return res.status(400).json({ ok: false, success: false, error: 'printer.host is required' })
    }

    const action = String(body.action || '').trim().toLowerCase()
    if (!['pause', 'resume', 'cancel', 'restart'].includes(action)) {
        return res.status(400).json({
            ok: false,
            success: false,
            error: `Invalid action: ${body.action || ''}. Expected pause, resume, cancel, or restart`,
        })
    }

    const effectiveType = printerType || existing?.type || ''
    const fileArg = String(body.file || body.filename || '').trim()

    try {
        if (!effectiveType || isBambuPrinter(effectiveType)) {
            const result = await sendBambuControl(mergedPrinter, {
                action,
                file: body.file,
                filename: body.filename,
            })
            return res.json({ ok: true, ...result, action })
        }

        if (isMoonrakerOrCrealityType(effectiveType)) {
            const targetPort = port || 7125
            const baseUrl = `http://${host}:${targetPort}`
            const headers = apiKey ? { 'X-Api-Key': apiKey } : {}
            const timeout = TIMEOUTS.HTTP_REQUEST_MS || 10000

            if (action === 'restart') {
                const restartFilename = fileArg || String(existing?.state?.file || '').trim()
                if (!restartFilename) {
                    return res.status(400).json({
                        ok: false,
                        success: false,
                        error: 'file or filename is required for restart',
                    })
                }
                await axios.post(`${baseUrl}/printer/print/start`, { filename: restartFilename }, { headers, timeout })
                return res.json({ ok: true, success: true, action })
            }

            const ACTION_PATH = {
                pause: '/printer/print/pause',
                resume: '/printer/print/resume',
                cancel: '/printer/print/cancel',
            }

            try {
                await axios.post(`${baseUrl}${ACTION_PATH[action]}`, {}, { headers, timeout })
                return res.json({ ok: true, success: true, action })
            } catch (err) {
                if (err?.response?.status === 503 && existing?._transportMode === 'creality-native' && existing?.ws) {
                    if (action === 'pause') await pauseK1NativePrint(existing)
                    else if (action === 'resume') await resumeK1NativePrint(existing)
                    else if (action === 'cancel') await cancelK1NativePrint(existing)
                    return res.json({ ok: true, success: true, action })
                }
                throw err
            }
        }

        if (String(effectiveType).toLowerCase() === 'octoprint') {
            const targetPort = port || 5000
            const headers = apiKey ? { 'X-Api-Key': apiKey } : {}
            const timeout = TIMEOUTS.HTTP_REQUEST_MS || 10000
            const OCTO_PAYLOADS = {
                pause: { command: 'pause', action: 'pause' },
                resume: { command: 'pause', action: 'resume' },
                cancel: { command: 'cancel' },
                restart: { command: 'restart' },
            }
            await axios.post(`http://${host}:${targetPort}/api/job`, OCTO_PAYLOADS[action], { headers, timeout })
            return res.json({ ok: true, success: true, action })
        }

        return res.status(400).json({
            ok: false,
            success: false,
            error: `Unsupported printer type for /printers/control: ${effectiveType}`,
        })
    } catch (error) {
        console.error('Error in POST /printers/control:', error?.message || error)
        return sendRouteError(res, error, `Failed to execute control action: ${action}`)
    }
})

router.post('/snapshot', async (req, res) => {
    const body = req.body || {}
    const existing = body.host ? getPrinterByHost(body.host) : null
    const printer = existing ? { ...body, ...existing } : body

    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
    res.setHeader('Pragma', 'no-cache')
    res.setHeader('Expires', '0')

    if (!printer?.host || !printer?.type) {
        return res.status(400).json({
            ok: false,
            error: 'host and type are required',
            code: 'MISSING_PRINTER_INFO',
        })
    }

    try {
        const result = await capturePrinterSnapshot(printer)
        res.setHeader('Content-Type', result.contentType || 'image/jpeg')
        res.setHeader('X-Printer-Online', 'true')
        res.setHeader('X-Snapshot-Format', result.format || 'jpeg')
        res.setHeader('X-Snapshot-Source', result.source || 'unknown')
        res.setHeader('X-Snapshot-Timestamp', String(result.capturedAt || Date.now()))
        return res.send(result.data)
    } catch (error) {
        const statusCode = error?.statusCode || 502
        const code = error?.code || 'CAMERA_UNAVAILABLE'
        const printerOnline = error?.printerOnline ?? (printer?.state?.online !== false)
        res.setHeader('X-Camera-Error-Code', code)
        res.setHeader('X-Printer-Online', String(printerOnline))
        return res.status(statusCode).json({
            ok: false,
            error: error?.message || 'Camera unavailable',
            code,
            printerOnline,
            host: printer.host,
            ...(error?.details ? { details: error.details } : {}),
            ...(error?.disconnectedAt ? { disconnectedAt: error.disconnectedAt } : {}),
        })
    }
})

router.post('/scan', async (req, res) => {
    try {
        const includeSubnetScan = req.body?.includeSubnetScan !== false
        const result = await scanLocalPrinters({ includeSubnetScan })
        return res.json(result)
    } catch (error) {
        console.error('Error scanning local network:', error)
        return res.status(500).json({ error: error?.message || 'Network scan failed' })
    }
})


async function applyFilamentSlotUpdate(printer, existing, rawUpdate) {
    const system = resolvePrinterFilamentSystem(printer)
    const rawSlotIdx = rawUpdate?.slotIndex ?? rawUpdate?.slot ?? (system === 'external' ? EXTERNAL_SPOOL_SLOT_INDEX : undefined)
    const slotIndex = Number(rawSlotIdx)
    if (!Number.isInteger(slotIndex) || (slotIndex < 0 || (slotIndex > 15 && slotIndex !== EXTERNAL_SPOOL_SLOT_INDEX))) {
        throw new Error(`Invalid slotIndex: ${rawSlotIdx}. Expected 0..15 or ${EXTERNAL_SPOOL_SLOT_INDEX} (external)`)
    }

    const color = rawUpdate?.color
    const materialType = normalizeMaterialType(rawUpdate?.materialType ?? rawUpdate?.material ?? rawUpdate?.type)
    if (!materialType) {
        throw new Error('materialType is required')
    }

    const effectiveType = printer?.type || existing?.type || ''
    const isExternal = slotIndex === EXTERNAL_SPOOL_SLOT_INDEX

    if (isBambuPrinter(effectiveType)) {
        const result = await sendBambuFilamentSetting(printer, {
            slotIndex,
            color,
            materialType,
            trayInfoIdx: rawUpdate?.trayInfoIdx,
            settingId: rawUpdate?.settingId,
            nozzleTempMin: rawUpdate?.nozzleTempMin,
            nozzleTempMax: rawUpdate?.nozzleTempMax,
        })
        clearFilamentOverride(printer, slotIndex)
        if (existing && existing !== printer && printer.state) {
            existing.state = { ...(existing.state || {}), ...printer.state }
        }
        return { mode: 'hardware', result }
    }

    if ((isAnycubicLanPrinter(effectiveType) || isAnycubicPrinter(effectiveType) || system === 'ace') && !isExternal) {
        const result = await setAnycubicFilamentSlot(printer, {
            slotIndex,
            color,
            materialType,
            boxId: rawUpdate?.boxId,
        })
        clearFilamentOverride(printer, slotIndex)
        if (existing && existing !== printer && printer.aceState) {
            existing.aceState = printer.aceState
        }
        return { mode: 'hardware', result }
    }

    const saved = setFilamentOverride(printer, {
        slotIndex,
        color,
        materialType,
        name: rawUpdate?.name,
    })
    if (existing) {
        existing.state = mergeFilamentOverridesIntoState(existing, existing.state || {})
    }
    return { mode: 'local_override', result: saved }
}

/**
 * GET /printers/filaments - Lista slots de filamento (AMS/CFS/ACE + externo) de uma ou todas as impressoras
 */
router.get('/filaments', (req, res) => {
    const { host, id, type, model, name } = req.query
    const list = getPrinters() || []

    if (host || id) {
        let existing = host ? getPrinterByHost(String(host)) : null
        if (!existing && id) {
            existing = list.find(p => Number(p.id) === Number(id) || String(p._id) === String(id)) || null
        }
        const target = existing || {
            ...(id ? { id: Number(id) } : {}),
            ...(host ? { host: String(host) } : {}),
            ...(type ? { type: String(type) } : {}),
            ...(model ? { model: String(model) } : {}),
            ...(name ? { name: String(name) } : {}),
        }
        const system = resolvePrinterFilamentSystem(target)
        const slots = buildPrinterFilamentSlots(target)
        return res.json({
            ok: true,
            system,
            slots,
            printer: {
                id: target.id ?? target._id ?? null,
                name: target.name || target.host || null,
                host: target.host || null,
                type: target.type || null,
                model: target.model || null,
                online: Boolean(target.state?.online),
            },
        })
    }

    return res.json({
        ok: true,
        printers: list.map(p => ({
            id: p.id ?? p._id ?? null,
            name: p.name,
            host: p.host,
            type: p.type,
            model: p.model || null,
            online: Boolean(p.state?.online),
            system: resolvePrinterFilamentSystem(p),
            slots: buildPrinterFilamentSlots(p),
        })),
    })
})

async function handleUpdateFilaments(req, res) {
    const { body, existing, host, mergedPrinter } = resolveRoutePrinterContext(req)
    if (!host && mergedPrinter?.id === undefined) {
        return res.status(400).json({ ok: false, success: false, error: 'printer.host or printer.id is required' })
    }

    const updates = Array.isArray(body?.slots) && body.slots.length > 0
        ? body.slots
        : [body]

    try {
        const applied = []
        for (const item of updates) {
            const out = await applyFilamentSlotUpdate(mergedPrinter, existing, item)
            applied.push(out)
        }
        const system = resolvePrinterFilamentSystem(existing || mergedPrinter)
        const slots = buildPrinterFilamentSlots(existing || mergedPrinter)
        const lastMode = applied[applied.length - 1]?.mode || 'local_override'
        const lastSlotIdx = Number(updates[updates.length - 1]?.slotIndex ?? updates[updates.length - 1]?.slot ?? EXTERNAL_SPOOL_SLOT_INDEX)
        const updatedSlot = slots.find(s => s.slotIndex === lastSlotIdx) || null

        return res.json({
            ok: true,
            success: true,
            mode: lastMode,
            system,
            slot: updatedSlot,
            slots,
        })
    } catch (error) {
        console.error('Error in /printers/filaments:', error?.message || error)
        return sendRouteError(res, error, 'Failed to update printer filament')
    }
}

router.post('/filaments', handleUpdateFilaments)
router.patch('/filaments', handleUpdateFilaments)

export default router
