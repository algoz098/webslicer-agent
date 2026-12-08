/**
 * Executa jobs de impressao tanto via tunel Cloud->LAN (print-jobs)
 * quanto via requisicoes diretas locais (/print/direct).
 */

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import {
    isBambuPrinter,
    isMoonrakerPrinter,
    isOctoprintPrinter,
    isK1NativePrinter,
    isCrealityKlipperPrinter,
    isAnycubicLanPrinter,
} from '../config/constants.js'
import { sendAndPrintBambu } from '../printers/bambu/bambu-print.js'
import {
    createTempFilePath,
    deleteTempFile,
    downloadMedia,
    downloadFromUrl,
    uploadToCrealityPrinter,
    uploadToK1Native,
    uploadToMoonraker,
    uploadToOctoprint,
} from './file-service.js'
import { getPrinterById } from './printer-manager.js'
import { remoteApi } from './remote-api.js'
import { startK1NativePrint } from '../printers/creality/k1-native-connection.js'
import { getAnycubicLanClient } from '../printers/anycubic/anycubic-connection.js'

const activeJobIds = new Set()

function parseOptions(raw) {
    if (!raw) return {}
    if (typeof raw === 'object') return raw
    try {
        return JSON.parse(raw)
    } catch {
        return {}
    }
}

/**
 * If a sliced .3mf archive was passed to a G-code-only printer (Moonraker/OctoPrint/K1),
 * extract Metadata/plate_N.gcode to a temporary .gcode file if needed.
 */
function ensureGcodeFileForNon3mfPrinter(filePath, filename, plateIndex = 1) {
    const lower = (filename || filePath).toLowerCase()
    if (!lower.endsWith('.3mf') || lower.endsWith('.gcode.3mf')) {
        return { uploadPath: filePath, uploadName: filename, cleanupPath: null }
    }
    const buf = fs.readFileSync(filePath)
    if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
        return { uploadPath: filePath, uploadName: filename, cleanupPath: null }
    }
    // Locate EOCD & extract Metadata/plate_<N>.gcode
    let eocd = -1
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
    }
    if (eocd === -1) return { uploadPath: filePath, uploadName: filename, cleanupPath: null }
    const total = buf.readUInt16LE(eocd + 10)
    let cursor = buf.readUInt32LE(eocd + 16)
    const entries = []
    for (let i = 0; i < total && cursor + 46 <= buf.length; i++) {
        if (buf.readUInt32LE(cursor) !== 0x02014b50) break
        const compression = buf.readUInt16LE(cursor + 10)
        const compressedSize = buf.readUInt32LE(cursor + 20)
        const fnLen = buf.readUInt16LE(cursor + 28)
        const exLen = buf.readUInt16LE(cursor + 30)
        const cmLen = buf.readUInt16LE(cursor + 32)
        const lhOffset = buf.readUInt32LE(cursor + 42)
        const name = buf.toString('utf8', cursor + 46, cursor + 46 + fnLen)
        cursor += 46 + fnLen + exLen + cmLen
        entries.push({ name, compression, compressedSize, lhOffset })
    }
    const target =
        entries.find((e) => e.name === `Metadata/plate_${plateIndex}.gcode`) ||
        entries.find((e) => e.name === 'Metadata/plate_1.gcode') ||
        entries.find((e) => e.name.toLowerCase().endsWith('.gcode'))
    if (!target) return { uploadPath: filePath, uploadName: filename, cleanupPath: null }

    const lh = target.lhOffset
    const dataStart = lh + 30 + buf.readUInt16LE(lh + 26) + buf.readUInt16LE(lh + 28)
    const slice = buf.subarray(dataStart, dataStart + target.compressedSize)
    const content = target.compression === 8 ? zlib.inflateRawSync(slice) : slice

    const gcodeName = `${path.basename(filename, '.3mf')}.gcode`
    const cleanupPath = createTempFilePath('extracted', gcodeName)
    fs.writeFileSync(cleanupPath, content)
    return { uploadPath: cleanupPath, uploadName: gcodeName, cleanupPath }
}

/**
 * Despacha um arquivo local (tempFilePath) para qualquer driver de impressora suportado.
 */
export async function dispatchFileToPrinter(printer, tempFilePath, filename, options = {}) {
    const startPrint = options.startPrint !== false
    const plateIndex = Number(options.plateIndex || options.plate_index || 1)

    if (isBambuPrinter(printer.type)) {
        return await sendAndPrintBambu(printer, tempFilePath, filename, {
            ...options,
            plateIndex,
            startPrint,
        })
    }

    const prepared = ensureGcodeFileForNon3mfPrinter(tempFilePath, filename, plateIndex)
    try {
        if (isMoonrakerPrinter(printer.type)) {
            if (printer._transportMode === 'creality-native' && printer.ws) {
                const data = await uploadToMoonraker(
                    printer.host,
                    printer.port || 7125,
                    printer.apiKey || printer.api_key,
                    prepared.uploadPath,
                    prepared.uploadName,
                    false
                )
                if (startPrint) await startK1NativePrint(printer, prepared.uploadName, '/mnt/UDISK/printer_data/gcodes')
                return { success: true, started: startPrint, data }
            }
            try {
                const data = await uploadToMoonraker(
                    printer.host,
                    printer.port || 7125,
                    printer.apiKey || printer.api_key,
                    prepared.uploadPath,
                    prepared.uploadName,
                    startPrint
                )
                return { success: true, started: startPrint, data }
            } catch (err) {
                if (startPrint && err?.response?.status === 503 && printer.ws) {
                    const data = await uploadToMoonraker(
                        printer.host,
                        printer.port || 7125,
                        printer.apiKey || printer.api_key,
                        prepared.uploadPath,
                        prepared.uploadName,
                        false
                    )
                    await startK1NativePrint(printer, prepared.uploadName, '/mnt/UDISK/printer_data/gcodes')
                    return { success: true, started: startPrint, data }
                }
                throw err
            }
        }

        if (isOctoprintPrinter(printer.type)) {
            const data = await uploadToOctoprint(
                printer.host,
                printer.port || 5000,
                printer.apiKey || printer.api_key,
                prepared.uploadPath,
                prepared.uploadName,
                startPrint
            )
            return { success: true, started: startPrint, data }
        }

        if (isK1NativePrinter(printer.type)) {
            const data = await uploadToK1Native(printer.host, prepared.uploadPath, prepared.uploadName)
            if (startPrint) await startK1NativePrint(printer, prepared.uploadName)
            return { success: true, started: startPrint, data }
        }

        if (isCrealityKlipperPrinter(printer.type)) {
            if (printer._transportMode === 'creality-native' && printer.ws) {
                const data = await uploadToMoonraker(
                    printer.host,
                    printer.port || 7125,
                    printer.apiKey || printer.api_key,
                    prepared.uploadPath,
                    prepared.uploadName,
                    false
                )
                if (startPrint) await startK1NativePrint(printer, prepared.uploadName, '/mnt/UDISK/printer_data/gcodes')
                return { success: true, started: startPrint, data }
            }
            const data = await uploadToCrealityPrinter(printer.host, prepared.uploadPath, prepared.uploadName)
            return { success: true, started: startPrint, data }
        }

        if (isAnycubicLanPrinter(printer.type)) {
            const lanClient = getAnycubicLanClient(printer.host)
            if (!lanClient) throw new Error('Anycubic LAN client not initialized')
            await lanClient.uploadAndPrint(prepared.uploadPath, prepared.uploadName, { startPrint })
            return { success: true, started: startPrint }
        }

        throw new Error(`Unsupported printer type: ${printer.type}`)
    } finally {
        if (prepared.cleanupPath) {
            deleteTempFile(prepared.cleanupPath)
        }
    }
}

/**
 * Executa um print-job vindo do backend arcode3d-slicer via Socket.io
 */
export async function handleRemotePrintJob(job) {
    if (!job || !job.id || job.status !== 'pending') return
    if (activeJobIds.has(job.id)) return
    activeJobIds.add(job.id)

    let printer = getPrinterById(job.printer_id)
    if (!printer) {
        try {
            const res = await remoteApi('GET', `printers/${job.printer_id}`)
            printer = res
        } catch {
            activeJobIds.delete(job.id)
            return
        }
    }

    const options = parseOptions(job.options)
    const tempFilePath = createTempFilePath(String(job.media_id), job.filename || `plate_${job.plate_index || 1}.3mf`)

    try {
        await remoteApi('PATCH', `print-jobs/${job.id}`, null, { status: 'uploading', progress: 10 }).catch(() => {})
        await downloadMedia(job.media_id, tempFilePath)
        await remoteApi('PATCH', `print-jobs/${job.id}`, null, { status: 'uploading', progress: 50 }).catch(() => {})

        await dispatchFileToPrinter(printer, tempFilePath, job.filename, {
            ...options,
            plateIndex: job.plate_index || 1,
        })

        await remoteApi('PATCH', `print-jobs/${job.id}`, null, {
            status: 'printing',
            progress: 100,
        }).catch(() => {})
    } catch (error) {
        console.error(`[JobRunner] Print job #${job.id} failed:`, error)
        await remoteApi('PATCH', `print-jobs/${job.id}`, null, {
            status: 'failed',
            error_message: String(error?.message || error).slice(0, 900),
        }).catch(() => {})
    } finally {
        deleteTempFile(tempFilePath)
        activeJobIds.delete(job.id)
    }
}

/**
 * Baixa um arquivo via mediaUrl ou buffer base64 e envia direto para impressora (rota /print/direct)
 */
export async function handleDirectPrintPayload(payload) {
    const {
        fileBase64,
        mediaUrl,
        authToken,
        filename,
        plateIndex,
        printer,
        options,
        amsMapping,
        ams_mapping,
        useAms,
        use_ams,
    } = payload
    if (!printer || !printer.type || !printer.host) {
        throw new Error('printer.type and printer.host are required')
    }

    const safeName = filename || `plate_${plateIndex || 1}.3mf`
    const tempFilePath = createTempFilePath('direct', safeName)

    try {
        if (fileBase64) {
            fs.writeFileSync(tempFilePath, Buffer.from(fileBase64, 'base64'))
        } else if (mediaUrl) {
            await downloadFromUrl(mediaUrl, authToken, tempFilePath)
        } else {
            throw new Error('Either fileBase64 or mediaUrl is required')
        }

        return await dispatchFileToPrinter(printer, tempFilePath, safeName, {
            ...(amsMapping !== undefined ? { amsMapping } : {}),
            ...(ams_mapping !== undefined ? { ams_mapping } : {}),
            ...(useAms !== undefined ? { useAms } : {}),
            ...(use_ams !== undefined ? { use_ams } : {}),
            ...(options || {}),
            plateIndex: plateIndex || 1,
        })
    } finally {
        deleteTempFile(tempFilePath)
    }
}
