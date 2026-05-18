/**
 * Rotas relacionadas a impressoras
 */

import { Router } from 'express'
import http from 'http'
import { getPrinters, getPrinterByHost, getPrinterSnapshot, isSnapshotValid } from '../../services/printer-manager.js'
import { isBambuPrinter, isK1NativePrinter, isCrealityKlipperPrinter, isAnycubicLanPrinter, TIMEOUTS } from '../../config/constants.js'
import { cameraHttpAgent } from '../../utils/http-agents.js'
import { getAnycubicLanClient } from '../../printers/anycubic/anycubic-connection.js'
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

                // Converter cor RGB para formato hex RRGGBBAA
                const r = (color.r || 0).toString(16).padStart(2, '0')
                const g = (color.g || 0).toString(16).padStart(2, '0')
                const b = (color.b || 0).toString(16).padStart(2, '0')
                const colorHex = `${r}${g}${b}FF`.toUpperCase()

                commandData = {
                    print: {
                        command: 'ams_filament_setting',
                        sequence_id: String(Date.now()),
                        ams_id: amsId,
                        slot_id: slotId,
                        tray_id: slotId,
                        tray_info_idx: '',
                        setting_id: '',
                        tray_color: colorHex,
                        tray_type: materialType || 'PLA',
                        nozzle_temp_min: 190,
                        nozzle_temp_max: 230,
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

    if (isCrealityKlipperPrinter(printer.type)) {
        if (!printer.ws) {
            return res.status(503).send('Printer WebSocket not connected')
        }

        // K2 CFS nao suporta configuracao de slots via software
        // Os slots sao detectados automaticamente pelo hardware RFID
        if (command === 'setSlot' && printer.type === 'k2') {
            return res.status(400).send({
                error: 'CFS slot configuration not supported',
                message: 'K2 CFS slots are configured automatically via RFID detection. Manual configuration is not available.',
            })
        }

        printer.ws.send(JSON.stringify({
            method: command,
            params: parameters,
            jsonrpc: '2.0',
            id: Date.now(),
        }))
        return res.send({ success: true, command: command })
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
    const printers = getPrinters()
    if (!printers || !Array.isArray(printers)) {
        return res.status(503).send('Printers not loaded yet')
    }

    const { host: printerHost } = req.query
    if (!printerHost) return res.status(400).send('Bad request')

    const printer = getPrinterByHost(printerHost)
    if (!printer) return res.status(400).send('Bad request')

    res.setHeader('Content-Type', 'image/jpeg')
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
    res.setHeader('Pragma', 'no-cache')
    res.setHeader('Expires', '0')
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
    res.setHeader('Access-Control-Allow-Credentials', 'true')

    try {
        if (isK1NativePrinter(printer.type) || printer.type === 'k2' || isBambuPrinter(printer.type)) {
            // K1, K2 e Bambu via cache de snapshots
            const cachedSnapshot = getPrinterSnapshot(printer)

            if (!cachedSnapshot) {
                return res.status(404).send('No snapshot available for this printer')
            }

            if (!isSnapshotValid(cachedSnapshot)) {
                return res.status(404).send('Snapshot too old - camera may be offline')
            }

            const snapshotAge = Date.now() - cachedSnapshot.timestamp
            res.setHeader('X-Snapshot-Age-Ms', snapshotAge)
            res.setHeader('X-Snapshot-Age-Seconds', Math.round(snapshotAge / 1000))
            res.setHeader('X-Snapshot-Timestamp', cachedSnapshot.timestamp)
            res.setHeader('X-Printer-Name', cachedSnapshot.printerName)

            res.send(cachedSnapshot.data)
        } else if (isCrealityKlipperPrinter(printer.type) && printer.type !== 'k2') {
            // K1 Klipper via HTTP MJPEG com agent reutilizavel (fallback)
            const url = `http://${printer.host}:8080/?action=snapshot&timestamp=${Date.now()}`
            const proxy = http.get(url, {
                agent: cameraHttpAgent,
                timeout: TIMEOUTS.CAMERA_MS,
            }, (proxyRes) => {
                proxyRes.pipe(res)
            })

            proxy.on('timeout', () => {
                proxy.destroy()
                if (!res.headersSent) {
                    res.status(504).send('Camera snapshot request timed out')
                }
            })

            proxy.on('error', (error) => {
                console.error(`> Error fetching K1 camera snapshot from ${printer.host}:`, error.message)
                if (!res.headersSent) {
                    res.status(500).send('Error fetching camera snapshot')
                }
            })

            req.on('close', () => {
                proxy.destroy()
            })
        } else {
            return res.status(400).send('Camera not supported for this printer type')
        }
    } catch (error) {
        console.error('Error capturing camera image:', error)
        return res.status(500).send('Error capturing camera image')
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

export default router
