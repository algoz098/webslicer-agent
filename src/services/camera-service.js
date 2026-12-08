import axios from 'axios'
import {
    isBambuPrinter,
    isCrealityKlipperPrinter,
    isK1NativePrinter,
    isMoonrakerPrinter,
    isOctoprintPrinter,
    isAnycubicPrinter,
    isAnycubicLanPrinter,
} from '../config/constants.js'
import { captureBambuSnapshot } from '../bambu-camera.js'
import { captureK2Snapshot } from '../printers/creality/k2-snapshot-native.js'
import {
    getPrinterSnapshot,
    getPrinterSnapshotStatus,
    invalidatePrinterSnapshot,
    isSnapshotValid,
} from './printer-manager.js'

const SNAPSHOT_TTL_MS = 900
const onDemandCache = new Map()
const inFlightCaptures = new Map()

export function createCameraError(message, {
    code = 'CAMERA_UNAVAILABLE',
    statusCode = 502,
    details = null,
    printerOnline = null,
    disconnectedAt = null,
} = {}) {
    const err = new Error(message)
    err.code = code
    err.statusCode = statusCode
    if (details !== null) err.details = details
    if (printerOnline !== null) err.printerOnline = printerOnline
    if (disconnectedAt !== null) err.disconnectedAt = disconnectedAt
    return err
}

function classifyCameraError(error, contextLabel = 'Camera') {
    if (error?.statusCode && error?.code) {
        return error
    }

    const rawMessage = error?.message || String(error || 'Unknown camera error')
    const rawCode = error?.code || null

    if (rawCode === 'ECONNABORTED' || rawCode === 'ETIMEDOUT' || rawCode === 'CAMERA_TIMEOUT' || /timeout/i.test(rawMessage)) {
        return createCameraError(`${contextLabel} timed out: ${rawMessage}`, {
            code: 'CAMERA_TIMEOUT',
            statusCode: 504,
            details: rawMessage,
        })
    }

    if (['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'ECONNRESET', 'CAMERA_CONNECTION_REJECTED', 'CAMERA_CONNECTION_CLOSED', 'CAMERA_DISCONNECTED'].includes(rawCode)) {
        return createCameraError(`${contextLabel} connection failed: ${rawMessage}`, {
            code: rawCode,
            statusCode: 502,
            details: rawMessage,
        })
    }

    if (error?.response?.status) {
        return createCameraError(`${contextLabel} returned HTTP ${error.response.status}`, {
            code: `HTTP_${error.response.status}`,
            statusCode: 502,
            details: rawMessage,
        })
    }

    return createCameraError(`${contextLabel} failed: ${rawMessage}`, {
        code: rawCode || 'CAMERA_CAPTURE_FAILED',
        statusCode: 502,
        details: rawMessage,
    })
}

export function invalidateOnDemandSnapshot(host) {
    if (!host) return
    const suffix = `:${host}`
    for (const key of onDemandCache.keys()) {
        if (key.endsWith(suffix)) {
            onDemandCache.delete(key)
        }
    }
}

export function clearOnDemandCache() {
    onDemandCache.clear()
}

export function isValidJpegBuffer(buf) {
    return Buffer.isBuffer(buf) && buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
}

export function resolveSnapshotUrl(rawUrl, host) {
    if (!rawUrl || typeof rawUrl !== 'string') return null
    const trimmed = rawUrl.trim()
    if (!trimmed) return null
    if (/^https?:\/\//i.test(trimmed)) return trimmed
    if (trimmed.startsWith('/')) return `http://${host}${trimmed}`
    return `http://${host}/${trimmed}`
}

async function fetchHttpJpeg(url, headers = {}, timeout = 3500) {
    const res = await axios.get(url, {
        headers,
        responseType: 'arraybuffer',
        timeout,
    })
    const buf = Buffer.from(res.data)
    if (!isValidJpegBuffer(buf)) {
        const err = new Error(`Invalid JPEG from ${url}`)
        err.code = 'INVALID_CAMERA_DATA'
        throw err
    }
    return buf
}

async function captureMoonrakerOrK2Snapshot(printer) {
    const host = printer.host
    const port = printer.port || 7125
    const apiKey = printer.apiKey || printer.api_key
    const headers = apiKey ? { 'X-Api-Key': apiKey } : {}
    const candidates = []

    // 1. Check Moonraker webcams API
    try {
        const res = await axios.get(`http://${host}:${port}/server/webcams/list`, {
            headers,
            timeout: 2000,
        })
        const webcams = res.data?.result?.webcams || []
        for (const cam of webcams) {
            if (cam?.enabled === false) continue
            const resolved = resolveSnapshotUrl(cam?.snapshot_url, host)
            if (resolved) candidates.push(resolved)
        }
    } catch {
        // Fallback to standard snapshot URLs
    }

    // 2. Standard Moonraker / Mainsail / Fluidd / Creality snapshot endpoints
    candidates.push(
        `http://${host}:8080/?action=snapshot`,
        `http://${host}/webcam/?action=snapshot`,
        `http://${host}:8080/snapshot`,
    )

    let lastHttpError = null
    for (const url of candidates) {
        try {
            const buf = await fetchHttpJpeg(url, headers, 3000)
            return { data: buf, contentType: 'image/jpeg', format: 'jpeg', source: 'http-snapshot' }
        } catch (err) {
            lastHttpError = err
            if (err?.code === 'EHOSTUNREACH' || err?.code === 'ENETUNREACH') {
                break
            }
        }
    }

    // 3. Creality K2 / K2 Plus WebRTC H264 Annex-B fallback (zero ffmpeg)
    const hint = `${printer.type || ''} ${printer.model || ''} ${printer.name || ''}`.toLowerCase()
    if (printer.type === 'k2' || hint.includes('k2')) {
        try {
            const buf = await captureK2Snapshot(host, {
                reuseConnection: true,
                timeout: 8000,
                videoEncryption: printer.videoEncryption,
                videoPort: printer.videoPort,
                videoToken: printer.videoToken,
                features: printer.features,
                secureConnection: printer.secureConnection,
                resolveConfig: printer._refreshVideoConfig,
            })
            return { data: buf, contentType: 'video/h264', format: 'h264-annexb', source: 'k2-webrtc' }
        } catch (err) {
            throw classifyCameraError(err, 'K2 WebRTC camera')
        }
    }

    throw classifyCameraError(
        lastHttpError || new Error('No snapshot endpoint responded with a valid JPEG'),
        'Camera snapshot',
    )
}

async function captureOctoprintSnapshot(printer) {
    const host = printer.host
    const port = printer.port || 5000
    const apiKey = printer.apiKey || printer.api_key
    const headers = apiKey ? { 'X-Api-Key': apiKey } : {}
    const candidates = []

    try {
        const res = await axios.get(`http://${host}:${port}/api/settings`, {
            headers,
            timeout: 2000,
        })
        const rawUrl = res.data?.webcam?.snapshotUrl
        const resolved = resolveSnapshotUrl(rawUrl, host)
        if (resolved) candidates.push(resolved)
    } catch {
        // Fallback to common endpoints
    }

    candidates.push(
        `http://${host}/webcam/?action=snapshot`,
        `http://${host}:8080/?action=snapshot`,
    )

    let lastHttpError = null
    for (const url of candidates) {
        try {
            const buf = await fetchHttpJpeg(url, headers, 3000)
            return { data: buf, contentType: 'image/jpeg', format: 'jpeg', source: 'octoprint-snapshot' }
        } catch (err) {
            lastHttpError = err
            if (err?.code === 'EHOSTUNREACH' || err?.code === 'ENETUNREACH') {
                break
            }
        }
    }

    throw classifyCameraError(
        lastHttpError || new Error('No OctoPrint snapshot endpoint responded'),
        'OctoPrint camera',
    )
}

async function performCapture(printer) {
    if (!printer?.host) {
        throw createCameraError('Printer host is required', { code: 'MISSING_HOST', statusCode: 400 })
    }

    if (printer.camera === false) {
        throw createCameraError('Camera is disabled for this printer', {
            code: 'CAMERA_DISABLED',
            statusCode: 400,
            printerOnline: printer.state?.online !== false,
        })
    }

    if (printer.state?.online === false) {
        throw createCameraError(printer._disconnectReason || 'Printer is disconnected from client', {
            code: 'PRINTER_DISCONNECTED',
            statusCode: 503,
            printerOnline: false,
            disconnectedAt: printer._disconnectedAt || null,
        })
    }

    // Reuse fresh background cache ONLY if printer is online and background capture has no recent failure
    const bgCached = getPrinterSnapshot(printer)
    const bgStatus = typeof getPrinterSnapshotStatus === 'function' ? getPrinterSnapshotStatus(printer) : null
    if (
        bgCached &&
        !bgStatus?.lastError &&
        !bgStatus?.isInCooldown &&
        isSnapshotValid(bgCached) &&
        isValidJpegBuffer(bgCached.data)
    ) {
        return { data: bgCached.data, source: 'background-cache', capturedAt: bgCached.timestamp }
    }

    if (isBambuPrinter(printer.type)) {
        const accessCode = printer.accessCode || printer.access_code
        if (!accessCode) {
            throw createCameraError('Bambu Lab camera requires LAN access code', {
                code: 'MISSING_ACCESS_CODE',
                statusCode: 400,
            })
        }
        let data
        try {
            data = await captureBambuSnapshot(printer.host, accessCode)
        } catch (err) {
            throw classifyCameraError(err, 'Bambu camera')
        }
        if (!isValidJpegBuffer(data)) {
            throw createCameraError('Invalid JPEG from Bambu camera', {
                code: 'INVALID_CAMERA_DATA',
                statusCode: 502,
            })
        }
        return { data, contentType: 'image/jpeg', format: 'jpeg', source: 'bambu-tls', capturedAt: Date.now() }
    }

    if (printer.type === 'k2' || isMoonrakerPrinter(printer.type) || isCrealityKlipperPrinter(printer.type)) {
        const res = await captureMoonrakerOrK2Snapshot(printer)
        return { ...res, capturedAt: Date.now() }
    }

    if (isK1NativePrinter(printer.type)) {
        try {
            const data = await fetchHttpJpeg(`http://${printer.host}:8080/?action=snapshot`, {}, 4000)
            return { data, contentType: 'image/jpeg', format: 'jpeg', source: 'k1-mjpeg', capturedAt: Date.now() }
        } catch (err) {
            throw classifyCameraError(err, 'K1 camera')
        }
    }

    if (isOctoprintPrinter(printer.type)) {
        const res = await captureOctoprintSnapshot(printer)
        return { ...res, capturedAt: Date.now() }
    }

    if (isAnycubicPrinter(printer.type) || isAnycubicLanPrinter(printer.type)) {
        throw createCameraError('Anycubic LAN camera streaming is not available over local snapshot', {
            code: 'CAMERA_UNSUPPORTED',
            statusCode: 400,
        })
    }

    throw createCameraError(`Camera snapshot not supported for type: ${printer.type}`, {
        code: 'CAMERA_UNSUPPORTED',
        statusCode: 400,
    })
}

/**
 * Captura um frame JPEG sob demanda com cache curto (~900ms) e deduplicacao in-flight.
 * Nunca retorna imagem antiga se a impressora desconectou ou se houve falha recente.
 */
export async function capturePrinterSnapshot(printer) {
    if (!printer?.host) {
        throw createCameraError('Printer host is required', { code: 'MISSING_HOST', statusCode: 400 })
    }

    const cacheKey = `${printer.type || ''}:${printer.host || ''}`

    if (printer.camera === false) {
        onDemandCache.delete(cacheKey)
        throw createCameraError('Camera is disabled for this printer', {
            code: 'CAMERA_DISABLED',
            statusCode: 400,
            printerOnline: printer.state?.online !== false,
        })
    }

    if (printer.state?.online === false) {
        onDemandCache.delete(cacheKey)
        if (typeof invalidatePrinterSnapshot === 'function') {
            invalidatePrinterSnapshot(
                printer,
                printer._disconnectReason || 'Printer is disconnected from client',
                'PRINTER_DISCONNECTED',
            )
        }
        throw createCameraError(printer._disconnectReason || 'Printer is disconnected from client', {
            code: 'PRINTER_DISCONNECTED',
            statusCode: 503,
            printerOnline: false,
            disconnectedAt: printer._disconnectedAt || null,
        })
    }

    const bgStatus = typeof getPrinterSnapshotStatus === 'function' ? getPrinterSnapshotStatus(printer) : null
    const cached = onDemandCache.get(cacheKey)
    if (cached) {
        const invalidatedByDisconnect = Boolean(printer._disconnectedAt && cached.capturedAt <= printer._disconnectedAt)
        const invalidatedByFailure = Boolean(bgStatus?.failedAt && cached.capturedAt <= bgStatus.failedAt)
        const expired = Date.now() - cached.capturedAt >= SNAPSHOT_TTL_MS
        if (invalidatedByDisconnect || invalidatedByFailure || expired) {
            onDemandCache.delete(cacheKey)
        } else {
            return cached
        }
    }

    if (inFlightCaptures.has(cacheKey)) {
        return inFlightCaptures.get(cacheKey)
    }

    const promise = performCapture(printer)
        .then((result) => {
            if (printer.state?.online === false) {
                onDemandCache.delete(cacheKey)
                throw createCameraError(printer._disconnectReason || 'Printer is disconnected from client', {
                    code: 'PRINTER_DISCONNECTED',
                    statusCode: 503,
                    printerOnline: false,
                    disconnectedAt: printer._disconnectedAt || null,
                })
            }
            onDemandCache.set(cacheKey, result)
            return result
        })
        .catch((err) => {
            onDemandCache.delete(cacheKey)
            throw err
        })
        .finally(() => {
            inFlightCaptures.delete(cacheKey)
        })

    inFlightCaptures.set(cacheKey, promise)
    return promise
}
