import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { BambuPrinter } from 'bambu-js'
import { resolveBambuSerialFromTls } from './bambu-tls.js'
import { getPrinterByHost } from '../../services/printer-manager.js'
import { normalizeBambuRemoteFilename, recordLastBambuPrintJob } from './bambu-job-store.js'

export { normalizeBambuRemoteFilename }

/**
 * Lightweight zero-dependency ZIP reader to extract a specific entry from a .3mf buffer.
 */
function readZipEntryBuffer(zipBuf, matchFn) {
    // Find End of Central Directory (EOCD) signature 0x06054b50
    let eocdOffset = -1
    const minOffset = Math.max(0, zipBuf.length - 65557)
    for (let i = zipBuf.length - 22; i >= minOffset; i--) {
        if (zipBuf.readUInt32LE(i) === 0x06054b50) {
            eocdOffset = i
            break
        }
    }
    if (eocdOffset === -1) {
        throw new Error('Invalid .3mf archive: EOCD header not found')
    }

    const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10)
    const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16)
    let cursor = cdOffset

    const entries = []
    for (let i = 0; i < totalEntries && cursor + 46 <= zipBuf.length; i++) {
        if (zipBuf.readUInt32LE(cursor) !== 0x02014b50) break
        const compression = zipBuf.readUInt16LE(cursor + 10)
        const compressedSize = zipBuf.readUInt32LE(cursor + 20)
        const fileNameLen = zipBuf.readUInt16LE(cursor + 28)
        const extraLen = zipBuf.readUInt16LE(cursor + 30)
        const commentLen = zipBuf.readUInt16LE(cursor + 32)
        const localHeaderOffset = zipBuf.readUInt32LE(cursor + 42)
        const name = zipBuf.toString('utf8', cursor + 46, cursor + 46 + fileNameLen)
        cursor += 46 + fileNameLen + extraLen + commentLen
        entries.push({ name, compression, compressedSize, localHeaderOffset })
    }

    const matched = matchFn(entries)
    if (!matched) return null

    const lh = matched.localHeaderOffset
    if (lh + 30 > zipBuf.length || zipBuf.readUInt32LE(lh) !== 0x04034b50) {
        throw new Error(`Invalid local header for ${matched.name}`)
    }
    const lhNameLen = zipBuf.readUInt16LE(lh + 26)
    const lhExtraLen = zipBuf.readUInt16LE(lh + 28)
    const dataStart = lh + 30 + lhNameLen + lhExtraLen
    const slice = zipBuf.subarray(dataStart, dataStart + matched.compressedSize)

    let content
    if (matched.compression === 0) {
        content = slice
    } else if (matched.compression === 8) {
        content = zlib.inflateRawSync(slice)
    } else {
        throw new Error(`Unsupported ZIP compression method ${matched.compression} for ${matched.name}`)
    }

    return { name: matched.name, content }
}

function normalizeMaterialType(raw) {
    return String(raw || '').trim().toUpperCase()
}

function parseHexRgb(raw) {
    const clean = String(raw || '').trim().replace(/^#/, '')
    if (clean.length < 6) return null
    const r = Number.parseInt(clean.slice(0, 2), 16)
    const g = Number.parseInt(clean.slice(2, 4), 16)
    const b = Number.parseInt(clean.slice(4, 6), 16)
    if (![r, g, b].every(Number.isFinite)) return null
    return { r, g, b }
}

function colorDistance(hexA, hexB) {
    const a = parseHexRgb(hexA)
    const b = parseHexRgb(hexB)
    if (!a || !b) return Number.MAX_SAFE_INTEGER
    return Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b)
}

function mapBedTypeName(rawBedType) {
    const v = String(rawBedType || '').trim().toLowerCase()
    if (!v) return null
    if (v === 'textured_plate' || v.includes('textured')) return 'textured_plate'
    if (v === 'cool_plate' || v.includes('cool')) return 'cool_plate'
    if (v === 'eng_plate' || v.includes('engineering')) return 'eng_plate'
    if (v === 'hot_plate' || v.includes('high temp') || v.includes('smooth')) return 'hot_plate'
    return null
}

function parseSliceInfoXml(xmlText, targetPlateIndex) {
    const plates = [...String(xmlText || '').matchAll(/<plate>([\s\S]*?)<\/plate>/gi)].map((m) => m[1])
    if (plates.length === 0) return { filaments: [], bedType: null }

    const matchedPlate = plates.find((block) => {
        const m = block.match(/<metadata\s+key=["']index["']\s+value=["'](\d+)["']/i)
        return m && Number.parseInt(m[1], 10) === targetPlateIndex
    }) || plates[0]

    const bedMeta = matchedPlate.match(/<metadata\s+key=["']bed_type["']\s+value=["']([^"']+)["']/i)
    const bedType = bedMeta ? mapBedTypeName(bedMeta[1]) : null

    const rawFilaments = []
    for (const match of matchedPlate.matchAll(/<filament\s+([^>]*?)\/?>(?:<\/filament>)?/gi)) {
        const attrs = match[1]
        const getAttr = (name) => {
            const m = attrs.match(new RegExp(`${name}=["']([^"']*)["']`, 'i'))
            return m ? m[1] : ''
        }
        const type = normalizeMaterialType(getAttr('type'))
        const color = getAttr('color')
        const id = Number.parseInt(getAttr('id'), 10)
        const usedG = Number.parseFloat(getAttr('used_g'))
        const usedM = Number.parseFloat(getAttr('used_m'))
        if (type) {
            rawFilaments.push({
                id: Number.isFinite(id) ? id : rawFilaments.length + 1,
                type,
                color: color || null,
                used: (Number.isFinite(usedG) && usedG > 0) || (Number.isFinite(usedM) && usedM > 0),
            })
        }
    }

    const hasExplicitUsage = rawFilaments.some((f) => f.used)
    const filaments = (hasExplicitUsage ? rawFilaments.filter((f) => f.used) : rawFilaments)
        .map(({ id, type, color }) => ({ id, type, color }))

    return { filaments, bedType }
}

function parseGcodeFilamentHeader(gcodeBuf) {
    // Ler inicio e fim (Bambu Studio pode colocar metadados no cabecalho ou rodape)
    const head = gcodeBuf.subarray(0, Math.min(gcodeBuf.length, 32768)).toString('utf8')
    const tail = gcodeBuf.length > 32768
        ? gcodeBuf.subarray(Math.max(0, gcodeBuf.length - 32768)).toString('utf8')
        : ''
    const sample = `${head}\n${tail}`

    const typeMatch = sample.match(/^;\s*filament_type\s*=\s*(.+)$/im)
    const colorMatch = sample.match(/^;\s*filament_colour\s*=\s*(.+)$/im)
    const bedMatch = sample.match(/^;\s*curr_bed_type\s*=\s*(.+)$/im)

    const types = typeMatch
        ? typeMatch[1].split(/[;,]/).map((s) => normalizeMaterialType(s)).filter(Boolean)
        : []
    const colors = colorMatch
        ? colorMatch[1].split(/[;,]/).map((s) => s.trim()).filter(Boolean)
        : []

    const filaments = types.map((type, idx) => ({
        id: idx + 1,
        type,
        color: colors[idx] || null,
    }))

    return {
        filaments,
        bedType: bedMatch ? mapBedTypeName(bedMatch[1]) : null,
    }
}

/**
 * Extracts Metadata/plate_<N>.gcode MD5 and filament metadata from a sliced .3mf/.gcode.3mf archive.
 */
export async function prepareBambu3mfArchive(filePath, plateIndex = 1) {
    const rawBuf = fs.readFileSync(filePath)
    const entry = readZipEntryBuffer(rawBuf, (entries) => {
        const preferred = entries.find((e) => e.name === `Metadata/plate_${plateIndex}.gcode`)
        if (preferred) return preferred
        const plate1 = entries.find((e) => e.name === 'Metadata/plate_1.gcode')
        if (plate1) return plate1
        return entries.find((e) => /^Metadata\/plate_\d+\.gcode$/i.test(e.name))
    })

    if (!entry) {
        throw new Error('Invalid Bambu .3mf: missing Metadata/plate_*.gcode inside archive')
    }

    const plateNumMatch = entry.name.match(/Metadata\/plate_(\d+)\.gcode$/i)
    const resolvedPlateIndex = plateNumMatch ? Number.parseInt(plateNumMatch[1], 10) : plateIndex

    let sliceInfo = { filaments: [], bedType: null }
    try {
        const sliceEntry = readZipEntryBuffer(rawBuf, (entries) =>
            entries.find((e) => e.name.toLowerCase() === 'metadata/slice_info.config'),
        )
        if (sliceEntry) {
            sliceInfo = parseSliceInfoXml(sliceEntry.content.toString('utf8'), resolvedPlateIndex)
        }
    } catch {
        // ignore slice_info parse errors
    }

    const gcodeMeta = parseGcodeFilamentHeader(entry.content)
    const filaments = sliceInfo.filaments.length > 0 ? sliceInfo.filaments : gcodeMeta.filaments
    const bedType = sliceInfo.bedType || gcodeMeta.bedType || null

    const md5 = crypto.createHash('md5').update(entry.content).digest('hex')
    const gcodeSubpath = path.posix.basename(entry.name)
    return {
        gcodeKey: entry.name,
        gcodeSubpath,
        md5,
        uploadPath: filePath,
        filaments,
        bedType,
    }
}

function collectPrinterTrays(printerState) {
    const amsSlots = []
    const amsUnits = printerState?.ams?.ams || []
    for (const unit of amsUnits) {
        const amsId = Number.parseInt(unit?.id, 10)
        if (!Number.isFinite(amsId)) continue
        for (const tray of unit?.tray || []) {
            const trayId = Number.parseInt(tray?.id, 10)
            const matType = normalizeMaterialType(tray?.tray_type)
            if (!Number.isFinite(trayId) || !matType || matType === 'EMPTY') continue
            amsSlots.push({
                slot: amsId * 4 + trayId,
                type: matType,
                color: tray?.tray_color || null,
            })
        }
    }

    const vt = printerState?.vt_tray
    const vtType = normalizeMaterialType(vt?.tray_type)
    const externalTray = vt && vtType && vtType !== 'EMPTY'
        ? { slot: 254, type: vtType, color: vt?.tray_color || null }
        : null

    return { amsSlots, externalTray }
}

function parseExplicitMapping(raw) {
    if (raw === undefined || raw === null) return null
    let arr = raw
    if (typeof arr === 'string') {
        try {
            arr = JSON.parse(arr)
        } catch {
            arr = arr.split(',').map((s) => s.trim()).filter(Boolean)
        }
    }
    if (!Array.isArray(arr) || arr.length === 0) return null
    const parsed = arr.map((v) => Number.parseInt(v, 10)).filter((n) => Number.isFinite(n))
    return parsed.length > 0 ? parsed : null
}

/**
 * Resolve `use_ams` e `ams_mapping` a partir das opcoes explicitas ou do match entre os filamentos do 3MF e o AMS/vt_tray.
 */
export function resolveBambuAmsConfig({ options = {}, fileFilaments = [], printerState = null } = {}) {
    const explicitUseAms = options.useAms ?? options.use_ams
    const explicitMapping = parseExplicitMapping(options.amsMapping ?? options.ams_mapping)

    if (explicitUseAms === false) {
        return {
            useAms: false,
            amsMapping: explicitMapping || [254],
            source: 'explicit-external',
        }
    }

    if (explicitMapping) {
        const allExternal = explicitMapping.every((slot) => slot === 254)
        return {
            useAms: allExternal ? false : (explicitUseAms ?? true),
            amsMapping: explicitMapping,
            source: 'explicit-mapping',
        }
    }

    if (options.slot !== undefined && options.slot !== null && options.slot !== '') {
        const slot = Number.parseInt(options.slot, 10)
        if (Number.isFinite(slot)) {
            if (slot === 254) {
                return { useAms: false, amsMapping: [254], source: 'explicit-slot' }
            }
            if (slot >= 0) {
                return { useAms: true, amsMapping: [slot], source: 'explicit-slot' }
            }
        }
    }

    if (!Array.isArray(fileFilaments) || fileFilaments.length === 0) {
        return { useAms: explicitUseAms ?? true, amsMapping: null, source: 'default' }
    }

    const { amsSlots, externalTray } = collectPrinterTrays(printerState)
    if (amsSlots.length === 0 && !externalTray) {
        return { useAms: explicitUseAms ?? true, amsMapping: null, source: 'no-tray-state' }
    }

    const mappedSlots = []
    let usedAmsCount = 0
    let usedExternalCount = 0

    for (const req of fileFilaments) {
        const reqType = normalizeMaterialType(req.type)
        const matchingAms = amsSlots
            .filter((s) => s.type === reqType)
            .sort((a, b) => colorDistance(req.color, a.color) - colorDistance(req.color, b.color))

        if (matchingAms.length > 0) {
            mappedSlots.push(matchingAms[0].slot)
            usedAmsCount++
        } else if (externalTray && externalTray.type === reqType) {
            mappedSlots.push(254)
            usedExternalCount++
        } else {
            mappedSlots.push(null)
        }
    }

    if (usedAmsCount > 0 && mappedSlots.every((s) => s !== null && s !== 254)) {
        return { useAms: true, amsMapping: mappedSlots, source: 'auto-ams-match' }
    }

    // Se nenhum slot do AMS tem o material exigido pelo G-code (ex: G-code PETG e AMS so tem PLA),
    // evita que a impressora puxe PLA do slot 0 do AMS direcionando para o carretel externo (use_ams: false).
    if (usedAmsCount === 0 && (usedExternalCount > 0 || (fileFilaments.length === 1 && amsSlots.length > 0))) {
        return { useAms: false, amsMapping: [254], source: 'auto-external-fallback' }
    }

    if (mappedSlots.some((s) => s !== null)) {
        const normalized = mappedSlots.map((s) => (s === null ? -1 : s))
        return {
            useAms: usedAmsCount > 0,
            amsMapping: normalized,
            source: 'auto-partial-match',
        }
    }

    return { useAms: explicitUseAms ?? true, amsMapping: null, source: 'default' }
}

// normalizeBambuRemoteFilename is imported & re-exported from ./bambu-job-store.js

/**
 * Uploads a sliced .3mf/.gcode.3mf to a Bambu Lab printer over FTPS and starts the print via MQTT.
 */
export async function sendAndPrintBambu(printer, filePath, filename, options = {}) {
    const host = printer.host
    const accessCode = printer.accessCode || printer.access_code
    let serial = String(printer.serial || '').trim()

    if (!host || !accessCode) {
        throw new Error('Bambu Lab printer requires host and accessCode')
    }

    let resolvedSerial = null
    if (!serial) {
        resolvedSerial = await resolveBambuSerialFromTls(host, { ports: [8883, 990, 6000] })
        if (!resolvedSerial) {
            throw new Error(`Could not resolve Bambu serial from TLS certificate at ${host}:8883`)
        }
        serial = resolvedSerial
    }

    const plateIndex = Number(options.plateIndex || options.plate_index || 1)
    const startPrint = options.startPrint !== false
    const remoteName = normalizeBambuRemoteFilename(filename, plateIndex)

    const prepared = await prepareBambu3mfArchive(filePath, plateIndex)
    const connection = new BambuPrinter(host, serial, accessCode)

    try {
        await connection.connect()

        await connection.manipulateFiles(async (context) => {
            await context.sendFile(prepared.uploadPath, remoteName, (progress) => {
                if (typeof options.onProgress === 'function') {
                    options.onProgress(progress)
                }
            })
        })

        let amsConfig = { useAms: true, amsMapping: null, source: 'not-started' }

        if (startPrint) {
            let printerState = printer.state || getPrinterByHost(host)?.state || null
            if (!printerState?.ams && !printerState?.vt_tray) {
                await connection.awaitInitialState(2500).catch(() => null)
                const raw = connection.getRawState?.()
                if (raw?.print?.ams || raw?.print?.vt_tray) {
                    printerState = {
                        ams: raw.print.ams,
                        vt_tray: raw.print.vt_tray,
                    }
                }
            }

            amsConfig = resolveBambuAmsConfig({
                options,
                fileFilaments: prepared.filaments,
                printerState,
            })

            const jobName = path.basename(remoteName, '.gcode.3mf')
            const bedType = options.bedType ?? prepared.bedType ?? 'textured_plate'
            console.log(
                `> [Bambu Print] ${remoteName} | fileFilaments=${JSON.stringify(prepared.filaments)} | ` +
                `use_ams=${amsConfig.useAms} ams_mapping=${JSON.stringify(amsConfig.amsMapping)} (${amsConfig.source})`,
            )

            const projectPayload = {
                print: {
                    command: 'project_file',
                    param: path.posix.join('Metadata', prepared.gcodeSubpath),
                    url: `file:///sdcard/${remoteName}`,
                    subtask_name: jobName,
                    md5: prepared.md5,
                    flow_cali: options.flowCalibration ?? true,
                    layer_inspect: options.layerInspect ?? true,
                    timelapse: options.timelapse ?? false,
                    vibration_cali: options.vibrationCalibration ?? true,
                    bed_leveling: options.bedLeveling ?? true,
                    bed_type: bedType,
                    use_ams: amsConfig.useAms,
                    ...(amsConfig.amsMapping ? { ams_mapping: amsConfig.amsMapping } : {}),
                    profile_id: '0',
                    project_id: '0',
                    sequence_id: '0',
                    subtask_id: '0',
                    task_id: '0',
                },
            }

            if (connection.mqtt && typeof connection.mqtt.sendRequest === 'function') {
                connection.mqtt.sendRequest(projectPayload)
            } else {
                connection.printProjectFile(remoteName, prepared.gcodeSubpath, jobName, prepared.md5, {
                    bedLeveling: options.bedLeveling ?? true,
                    flowCalibration: options.flowCalibration ?? true,
                    vibrationCalibration: options.vibrationCalibration ?? true,
                    layerInspect: options.layerInspect ?? true,
                    timelaspe: options.timelapse ?? false,
                    bedType,
                })
            }

            recordLastBambuPrintJob({
                serial,
                host,
                remoteName,
                archivePlatePath: path.posix.join('Metadata', prepared.gcodeSubpath),
                subtaskName: jobName,
                md5: prepared.md5,
                bedType,
                useAms: amsConfig.useAms,
                amsMapping: amsConfig.amsMapping,
                flowCalibration: options.flowCalibration ?? true,
                layerInspect: options.layerInspect ?? true,
                timelapse: options.timelapse ?? false,
                vibrationCalibration: options.vibrationCalibration ?? true,
                bedLeveling: options.bedLeveling ?? true,
            })

            await new Promise((resolve) => setTimeout(resolve, 500))
        }

        return {
            success: true,
            remoteName,
            gcodePath: prepared.gcodeKey,
            md5: prepared.md5,
            started: startPrint,
            resolvedSerial: resolvedSerial || serial,
            useAms: amsConfig.useAms,
            amsMapping: amsConfig.amsMapping,
            detectedFilaments: prepared.filaments,
        }
    } finally {
        try {
            await connection.disconnect()
        } catch {
            // ignore disconnect errors
        }
    }
}
