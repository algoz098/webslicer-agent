/**
 * Rotas relacionadas a impressao
 */

import { Router } from 'express'
import { BambuPrinter } from 'bambu-js'
import { getPrinterByHost, getPrinters } from '../../services/printer-manager.js'
import { isBambuPrinter } from '../../config/constants.js'
import {
    fetchMediaInfo,
    createTempFilePath,
    downloadMedia,
    deleteTempFile,
    uploadToCrealityPrinter,
} from '../../services/file-service.js'

const router = Router()

/**
 * GET /print/gcode/:mediaId/:printerHost - Envia gcode para impressora
 */
router.get('/gcode/:mediaId/:printerHost', async (req, res) => {
    const { mediaId, printerHost } = req.params

    const printers = getPrinters()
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
    const isGcode = fileName.endsWith('.gcode')
    const is3mf = fileName.endsWith('.3mf')

    // Validar tipo de arquivo
    if (printer.type === 'k1' || printer.type === 'k2') {
        if (!isGcode) {
            return res.status(400).send('Invalid media type: K1/K2 printers require .gcode files')
        }
    } else if (isBambuPrinter(printer.type)) {
        if (!is3mf) {
            return res.status(400).send('Invalid media type: Bambu printers require .3mf files')
        }
    } else {
        return res.status(400).send('Unsupported printer type')
    }

    const tempFilePath = createTempFilePath(mediaId, mediaInfo.name)

    try {
        await downloadMedia(mediaId, tempFilePath)
        console.log('> media data:', mediaInfo)

        if (printer.type === 'k1' || printer.type === 'k2') {
            await handleCrealityPrint(printer, mediaInfo, tempFilePath, res)
        } else {
            await handleBambuPrint(printer, tempFilePath, res)
        }
    } catch (error) {
        console.error('Error downloading media:', error)
        deleteTempFile(tempFilePath)
        return res.status(500).send('Error downloading media file')
    }
})

/**
 * Processa impressao em impressora Creality
 */
async function handleCrealityPrint(printer, mediaInfo, tempFilePath, res) {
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

        if (!printer.ws) {
            deleteTempFile(tempFilePath)
            return res.status(500).send('WebSocket not connected to printer')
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
 * Processa impressao em impressora Bambu
 */
async function handleBambuPrint(printer, tempFilePath, res) {
    const connection = new BambuPrinter(printer.host, printer.serial, printer.accessCode)

    try {
        await connection.connect()

        await connection?.manipulateFiles(async (context) => {
            await context.sendFile(tempFilePath, 'PROXIMO.3mf')
            console.log(`Arquivo .3mf enviado com sucesso: ${tempFilePath}`)
        })

        res.status(200).send({ success: true, message: 'print file sent' })
    } catch (error) {
        console.error('Error starting print:', error)
        res.status(500).send('Error starting print')
    } finally {
        try {
            await connection?.disconnect()
        } catch (disconnectError) {
            console.error('Error disconnecting from printer:', disconnectError)
        }
        deleteTempFile(tempFilePath)
    }
}

export default router

