/**
 * Rotas relacionadas a impressao
 */

import { Router } from 'express'
import { BambuPrinter } from 'bambu-js'
import { sendAndPrintBambu } from '../../printers/bambu/bambu-print.js'
import { resolveBambuSerialFromTls } from '../../printers/bambu/bambu-tls.js'
import { handleDirectPrintPayload } from '../../services/job-runner.js'
import { getPrinterByHost } from '../../services/printer-manager.js'
import { isBambuPrinter, isK1NativePrinter, isCrealityKlipperPrinter, isAnycubicLanPrinter } from '../../config/constants.js'
import {
    fetchMediaInfo,
    createTempFilePath,
    downloadMedia,
    deleteTempFile,
    uploadToCrealityPrinter,
    uploadToK1Native,
} from '../../services/file-service.js'
import { startK1NativePrint } from '../../printers/creality/k1-native-connection.js'
import { getAnycubicLanClient } from '../../printers/anycubic/anycubic-connection.js'

const router = Router()

/**
 * GET /print/gcode/:mediaId/:printerHost - Envia gcode para impressora
 */
router.get('/gcode/:mediaId/:printerHost', async (req, res) => {
    const { mediaId, printerHost } = req.params

    const printer = getPrinterByHost(printerHost)

    if (!printer) {
        return res.status(400).send('Printer not found')
    }

    console.log(`> printing mediaId: ${mediaId} on ${printerHost}`)

    let mediaInfo
    try {
        mediaInfo = await fetchMediaInfo(mediaId)
    } catch (error) {
        console.error('Error fetching media info:', error.message)
        return res.status(500).send('Error fetching media information')
    }

    console.log(JSON.stringify(mediaInfo, null, 2))

    const fileName = (mediaInfo?.name || mediaInfo?.originalname || '').toLowerCase()
    const isGcode3mf = fileName.endsWith('.gcode.3mf')
    const isGcode = fileName.endsWith('.gcode') && !isGcode3mf
    const is3mf = fileName.endsWith('.3mf') && !isGcode3mf
    const isCrealityPrinter = isK1NativePrinter(printer.type) || isCrealityKlipperPrinter(printer.type)
    const isAnycubicLan = isAnycubicLanPrinter(printer.type)

    // Validar tipo de arquivo
    // K1/K1 Max aceitam .gcode e .gcode.3mf diretamente
    // Anycubic aceita .gcode
    if (isCrealityPrinter || isAnycubicLan) {
        if (!isGcode && !isGcode3mf) {
            return res.status(400).send('Invalid media type: This printer requires .gcode or .gcode.3mf files')
        }
    } else if (isBambuPrinter(printer.type)) {
        if (!is3mf && !isGcode3mf) {
            return res.status(400).send('Invalid media type: Bambu printers require .3mf or .gcode.3mf files')
        }
    } else {
        return res.status(400).send('Unsupported printer type')
    }

    const tempFilePath = createTempFilePath(mediaId, mediaInfo.name)

    try {
        await downloadMedia(mediaId, tempFilePath)
        console.log('> media data:', mediaInfo)

        // Impressoras K1/K1 Max aceitam .gcode e .gcode.3mf diretamente
        if (isK1NativePrinter(printer.type)) {
            await handleK1NativePrint(printer, mediaInfo, tempFilePath, res)
        } else if (isCrealityKlipperPrinter(printer.type)) {
            await handleCrealityPrint(printer, mediaInfo, tempFilePath, res)
        } else if (isAnycubicLan) {
            await handleAnycubicLanPrint(printer, mediaInfo, tempFilePath, res)
        } else {
            await handleBambuPrint(printer, mediaInfo, tempFilePath, res)
        }
    } catch (error) {
        console.error('Error downloading media:', error)
        deleteTempFile(tempFilePath)
        return res.status(500).send('Error downloading media file')
    }
})

/**
 * Processa impressao em impressora K1 nativa (sem Klipper)
 */
async function handleK1NativePrint(printer, mediaInfo, tempFilePath, res) {
    if (!printer.ws) {
        deleteTempFile(tempFilePath)
        return res.status(503).send('WebSocket not connected to printer')
    }

    try {
        const uploadRes = await uploadToK1Native(printer.host, tempFilePath, mediaInfo.name)
        console.log('> Response from K1 native:', uploadRes)

        await startK1NativePrint(printer, mediaInfo.name)
        deleteTempFile(tempFilePath)
        return res.status(200).send({ success: true, message: 'print start requested', data: uploadRes })
    } catch (error) {
        console.error('Error uploading to K1 native:', error)
        deleteTempFile(tempFilePath)
        return res.status(500).send('Error uploading file to printer')
    }
}

/**
 * Processa impressao em impressora Creality (com Klipper)
 */
async function handleCrealityPrint(printer, mediaInfo, tempFilePath, res) {
    if (!printer.ws) {
        deleteTempFile(tempFilePath)
        return res.status(503).send('WebSocket not connected to printer')
    }

    try {
        const uploadRes = await uploadToCrealityPrinter(printer.host, tempFilePath, mediaInfo.name)
        console.log('> Response from printer:', uploadRes)

        const message = {
            jsonrpc: '2.0',
            method: 'printer.print.start',
            params: {
                filename: mediaInfo.name,
            },
            id: 1,
        }

        printer.ws.send(JSON.stringify(message))
        deleteTempFile(tempFilePath)
        return res.status(200).send({ success: true, message: 'print start requested', data: uploadRes })
    } catch (error) {
        console.error('Error uploading to Creality printer:', error)
        deleteTempFile(tempFilePath)
        return res.status(500).send('Error uploading file to printer')
    }
}

/**
 * Processa impressao em impressora Anycubic LAN
 */
async function handleAnycubicLanPrint(printer, mediaInfo, tempFilePath, res) {
    let lanClient
    try {
        lanClient = getAnycubicLanClient(printer)
    } catch (error) {
        console.error('Error getting Anycubic LAN client:', error.message)
        deleteTempFile(tempFilePath)
        return res.status(503).send({ error: error.message || 'Printer LAN client not connected' })
    }

    try {
        console.log(`> Uploading file to Anycubic LAN: ${mediaInfo.name}`)
        await lanClient.uploadAndPrint(tempFilePath, mediaInfo.name, { startPrint: true })
        deleteTempFile(tempFilePath)
        return res.status(200).send({ success: true, message: 'print start requested' })
    } catch (error) {
        console.error('Error uploading to Anycubic LAN:', error)
        deleteTempFile(tempFilePath)
        return res.status(500).send({ error: error.message || 'Error uploading file to printer' })
    }
}

/**
 * Processa impressao em impressora Bambu
 */
/**
 * POST /print/direct - Recebe arquivo/URL e config de impressora direto do WebSlicer (127.0.0.1)
 */
router.post('/direct', async (req, res) => {
    try {
        const payload = req.body ? { ...req.body } : {}
        const printer = payload.printer ? { ...payload.printer } : null
        let resolvedSerial = null

        if (printer && isBambuPrinter(printer.type) && printer.host) {
            const existingSerial = String(printer.serial || '').trim()
            const accessCode = printer.accessCode || printer.access_code
            if (!existingSerial && accessCode) {
                resolvedSerial = await resolveBambuSerialFromTls(printer.host, { ports: [8883, 990, 6000] })
                if (!resolvedSerial) {
                    throw new Error(`Could not resolve Bambu serial from TLS certificate at ${printer.host}:8883`)
                }
                printer.serial = resolvedSerial
                payload.printer = printer
            }
        }

        const result = await handleDirectPrintPayload(payload)
        return res.status(200).send({
            ...result,
            ...(resolvedSerial ? { resolvedSerial } : {}),
        })
    } catch (error) {
        console.error('Error in POST /print/direct:', error)
        return res.status(400).send({ success: false, error: error?.message || 'Print failed' })
    }
})

async function handleBambuPrint(printer, mediaInfo, tempFilePath, res) {
    try {
        const result = await sendAndPrintBambu(printer, tempFilePath, mediaInfo.name, { startPrint: true })
        res.status(200).send({ success: true, message: 'print file sent', ...result })
    } catch (error) {
        console.error('Error starting print:', error)
        res.status(500).send('Error starting print')
    } finally {
        deleteTempFile(tempFilePath)
    }
}

export default router

