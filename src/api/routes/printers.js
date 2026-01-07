/**
 * Rotas relacionadas a impressoras
 */

import { Router } from 'express'
import http from 'http'
import { getPrinters, getPrinterByHost, getPrinterSnapshot, isSnapshotValid } from '../../services/printer-manager.js'
import { isBambuPrinter, isK1NativePrinter, isCrealityKlipperPrinter, isAnycubicLanPrinter, TIMEOUTS } from '../../config/constants.js'
import { cameraHttpAgent } from '../../utils/http-agents.js'
import { getAnycubicLanClient } from '../../printers/anycubic/anycubic-connection.js'

const router = Router()

/**
 * GET /printers - Lista todas as impressoras
 */
router.get('/', (_req, res) => {
    const printers = getPrinters()
    if (!printers || !Array.isArray(printers)) {
        return res.status(503).send('Printers not loaded yet')
    }
    res.send(printers)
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
router.post('/execute', (req, res) => {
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
            const commandData = {
                [command]: {
                    sequence_id: String(Date.now()),
                    command: command,
                    ...parameters,
                },
            }
            printer.connection.sendCommand(commandData)
            return res.send('ok')
        } catch (error) {
            console.error('Error sending command:', error)
            return res.status(500).send('Error sending command')
        }
    }

    if (isK1NativePrinter(printer.type) || isCrealityKlipperPrinter(printer.type)) {
        if (!printer.ws) {
            return res.status(503).send('Printer WebSocket not connected')
        }
        printer.ws.send(JSON.stringify({
            method: command,
            params: parameters,
            jsonrpc: '2.0',
            id: Date.now(),
        }))
        return res.send('ok')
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
            console.log(`>> Anycubic command: ${command}, parameters:`, JSON.stringify(parameters))
            // Mapear comandos para metodos do lanClient
            if (typeof lanClient[command] === 'function') {
                // Chamar metodo diretamente se existir (ex: setSlot, pausePrint, etc)
                const args = Array.isArray(parameters) ? parameters : (parameters ? [parameters] : [])
                const result = lanClient[command](...args)
                return res.send({ success: true, msgid: result })
            }
            // Fallback: enviar comando generico
            const msgid = lanClient.sendCommand(command, parameters || {})
            return res.send({ success: true, msgid })
        } catch (error) {
            console.error('Error sending Anycubic command:', error)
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
        if (isK1NativePrinter(printer.type) || (isCrealityKlipperPrinter(printer.type) && printer.type !== 'k2')) {
            // K1 nativo e K1 Klipper via HTTP MJPEG com agent reutilizavel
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
        } else if (printer.type === 'k2' || isBambuPrinter(printer.type)) {
            // K2 e Bambu via cache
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
        } else {
            return res.status(400).send('Camera not supported for this printer type')
        }
    } catch (error) {
        console.error('Error capturing camera image:', error)
        return res.status(500).send('Error capturing camera image')
    }
})

export default router

