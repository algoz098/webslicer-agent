/**
 * Servico de deteccao de espagueti/falhas de impressao via ONNX Runtime (N-API)
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSemaphore } from '../utils/semaphore.js'
import {
    getPrinters as defaultGetPrinters,
    getPrinterSnapshot as defaultGetPrinterSnapshot,
    isSnapshotValid as defaultIsSnapshotValid,
} from './printer-manager.js'
import { capturePrinterSnapshot as defaultCapturePrinterSnapshot } from './camera-service.js'
import { sendMacNotification as defaultSendMacNotification } from './macos-notifier.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_MODEL_DIR = path.resolve(__dirname, '../../models/printguard-light')

const DEFAULT_PREPROCESSING = {
    resize_shortest_edge_px: 293,
    center_crop_px: 256,
    normalise_mean: [0.485, 0.456, 0.406],
    normalise_std: [0.229, 0.224, 0.225],
}

export const DEFAULT_MONITOR_CONFIG = {
    enabled: true,
    thresholdPct: 50,
    intervalMs: 5000,
    onlyWhenPrinting: false,
    consecutiveRequired: 1,
    alertCooldownMs: 60000,
}

export function isPrinterPrinting(printer) {
    const status = String(printer?.state?.status || '').toUpperCase()
    return status === 'PRINTING' || status === 'RUNNING'
}

export function clampProbability(value) {
    const num = Number(value)
    if (!Number.isFinite(num)) return 0
    return Math.min(1, Math.max(0, num))
}

export function computeResizeDimensions(width, height, resizeShortest = 293, cropSize = 256) {
    if (!width || !height || width <= 0 || height <= 0) {
        return { width: cropSize, height: cropSize }
    }
    const short = Math.min(width, height)
    const scale = resizeShortest / short
    return {
        width: Math.max(cropSize, Math.round(width * scale)),
        height: Math.max(cropSize, Math.round(height * scale)),
    }
}

export async function preprocessJpegToNchw(jpegBuffer, sharpLib, meta = {}) {
    const pre = meta?.preprocessing || DEFAULT_PREPROCESSING
    const resizeShortest = Number(pre.resize_shortest_edge_px || 293)
    const cropSize = Number(pre.center_crop_px || 256)
    const mean = pre.normalise_mean || DEFAULT_PREPROCESSING.normalise_mean
    const std = pre.normalise_std || DEFAULT_PREPROCESSING.normalise_std

    const image = sharpLib(jpegBuffer).rotate()
    const imgMeta = await image.metadata()
    const target = computeResizeDimensions(imgMeta.width, imgMeta.height, resizeShortest, cropSize)

    const left = Math.max(0, Math.floor((target.width - cropSize) / 2))
    const top = Math.max(0, Math.floor((target.height - cropSize) / 2))

    const raw = await image
        .resize(target.width, target.height, { kernel: 'linear', fit: 'fill' })
        .extract({ left, top, width: cropSize, height: cropSize })
        .removeAlpha()
        .raw()
        .toBuffer()

    const planeSize = cropSize * cropSize
    const floatData = new Float32Array(3 * planeSize)
    for (let i = 0; i < planeSize; i++) {
        const base = i * 3
        floatData[i] = (raw[base] / 255 - mean[0]) / std[0]
        floatData[planeSize + i] = (raw[base + 1] / 255 - mean[1]) / std[1]
        floatData[2 * planeSize + i] = (raw[base + 2] / 255 - mean[2]) / std[2]
    }

    return {
        data: floatData,
        dims: [1, 3, cropSize, cropSize],
    }
}

export function createSpaghettiDetector(deps = {}) {
    const getPrinters = deps.getPrinters || defaultGetPrinters
    const getPrinterSnapshot = deps.getPrinterSnapshot || defaultGetPrinterSnapshot
    const isSnapshotValid = deps.isSnapshotValid || defaultIsSnapshotValid
    const capturePrinterSnapshot = deps.capturePrinterSnapshot || defaultCapturePrinterSnapshot
    const notify = deps.notify || defaultSendMacNotification
    const modelDir = deps.modelDir || process.env.SPAGHETTI_MODEL_DIR || DEFAULT_MODEL_DIR

    const inferenceSemaphore = createSemaphore(1)

    let ortLib = deps.ort || null
    let sharpLib = deps.sharp || null
    let session = null
    let modelMeta = null
    let modelError = null
    let inputName = null
    let outputName = null
    let initPromise = null

    let config = { ...DEFAULT_MONITOR_CONFIG }
    let timerId = null
    let cycleRunning = false
    let lastCycleAt = null

    const printerResults = new Map()
    const recentAlerts = []

    async function ensureRuntimeDeps() {
        if (!ortLib) {
            const mod = await import('onnxruntime-node')
            ortLib = mod.default || mod
        }
        if (!sharpLib) {
            const mod = await import('sharp')
            sharpLib = mod.default || mod
        }
    }

    async function initModel() {
        if (session) return getModelInfo()
        if (initPromise) return initPromise

        initPromise = (async () => {
            try {
                const modelPath = path.join(modelDir, 'model.onnx')
                const metaPath = path.join(modelDir, 'metadata.json')

                if (!fs.existsSync(modelPath)) {
                    throw new Error(`ONNX model not found at ${modelPath}`)
                }

                modelMeta = fs.existsSync(metaPath)
                    ? JSON.parse(fs.readFileSync(metaPath, 'utf8'))
                    : { name: 'ONNX Spaghetti Model', preprocessing: DEFAULT_PREPROCESSING }

                await ensureRuntimeDeps()

                session = await ortLib.InferenceSession.create(modelPath, {
                    executionProviders: ['cpu'],
                    intraOpNumThreads: 2,
                    interOpNumThreads: 1,
                })
                inputName = session.inputNames?.[0] || 'input'
                outputName = session.outputNames?.[0] || 'output'
                modelError = null
                console.log(`[SpaghettiDetector] Model loaded: ${modelMeta.name || 'ONNX'} (${modelPath})`)
            } catch (err) {
                modelError = err?.message || String(err)
                console.error('[SpaghettiDetector] Failed to initialize model:', modelError)
            } finally {
                initPromise = null
            }
            return getModelInfo()
        })()

        return initPromise
    }

    function getModelInfo() {
        return {
            loaded: Boolean(session),
            error: modelError,
            name: modelMeta?.name || 'PrintGuard Light',
            architecture: modelMeta?.architecture || 'MobileNetV4-Conv-Small',
            inputShape: modelMeta?.input?.shape || [1, 3, 256, 256],
            modelDir,
        }
    }

    async function detectBuffer(jpegBuffer) {
        if (!Buffer.isBuffer(jpegBuffer) || jpegBuffer.length === 0) {
            throw new Error('Invalid JPEG buffer')
        }

        await initModel()
        if (!session) {
            throw new Error(modelError || 'Spaghetti detection model is not loaded')
        }

        return inferenceSemaphore.run(async () => {
            const startedAt = performance.now()
            const { data, dims } = await preprocessJpegToNchw(jpegBuffer, sharpLib, modelMeta)
            const tensor = new ortLib.Tensor('float32', data, dims)
            const outputs = await session.run({ [inputName]: tensor })
            const outputTensor = outputs[outputName] || Object.values(outputs)[0]
            const probability = clampProbability(outputTensor?.data?.[0])
            const percentage = Number((probability * 100).toFixed(1))
            const inferenceMs = Math.round(performance.now() - startedAt)

            return {
                probability,
                percentage,
                inferenceMs,
            }
        })
    }

    function recordAlert(entry) {
        recentAlerts.unshift(entry)
        if (recentAlerts.length > 20) {
            recentAlerts.length = 20
        }
    }

    async function maybeNotifySpaghetti(printer, result, prevEntry) {
        const now = Date.now()
        const lastAlertAt = prevEntry?.lastAlertAt || 0
        if (now - lastAlertAt < config.alertCooldownMs) {
            return { sent: false, reason: 'cooldown', lastAlertAt }
        }

        const printerLabel = printer.name || printer.host
        const notifResult = await notify({
            title: 'WebSlicer Agent: Espagueti Detectado!',
            subtitle: `${printerLabel} (${result.percentage.toFixed(1)}%)`,
            message: `Possivel falha na impressao detectada (threshold ${config.thresholdPct}%).`,
            sound: 'Glass',
        })

        const alertTimestamp = now
        recordAlert({
            id: `${printer.host}:${alertTimestamp}`,
            host: printer.host,
            printerName: printerLabel,
            percentage: result.percentage,
            thresholdPct: config.thresholdPct,
            inferenceMs: result.inferenceMs,
            notificationSent: notifResult.sent,
            notificationError: notifResult.error || notifResult.reason || null,
            timestamp: new Date(alertTimestamp).toISOString(),
        })

        return { ...notifResult, lastAlertAt: alertTimestamp }
    }

    async function resolvePrinterSnapshot(printer) {
        const cached = getPrinterSnapshot(printer)
        if (cached && isSnapshotValid(cached) && Buffer.isBuffer(cached.data)) {
            return cached.data
        }
        // Printers with an active background snapshot loop shouldn't be stalled by a second contending capture
        if (printer.snapshotTimeoutId || printer.state?.online === false || printer.camera === false) {
            return null
        }
        try {
            const onDemand = await capturePrinterSnapshot(printer)
            return Buffer.isBuffer(onDemand?.data) ? onDemand.data : null
        } catch {
            return null
        }
    }

    async function analyzePrinter(printer) {
        const key = String(printer.host || printer.id || printer._id || printer.name)
        const prev = printerResults.get(key) || {}
        const online = printer.state?.online !== false
        const printing = isPrinterPrinting(printer)

        const baseEntry = {
            host: printer.host,
            name: printer.name || printer.host,
            type: printer.type,
            model: printer.model || printer.type,
            online,
            printing,
            status: printer.state?.status || (online ? 'IDLE' : 'OFFLINE'),
            cameraEnabled: printer.camera !== false,
            lastCheckedAt: prev.lastCheckedAt || null,
            lastInferenceMs: prev.lastInferenceMs ?? null,
            probability: prev.probability ?? 0,
            percentage: prev.percentage ?? 0,
            detected: false,
            consecutiveDetections: prev.consecutiveDetections || 0,
            lastAlertAt: prev.lastAlertAt || null,
            error: null,
        }

        if (!online) {
            baseEntry.consecutiveDetections = 0
            baseEntry.error = 'Impressora offline'
            printerResults.set(key, baseEntry)
            return baseEntry
        }

        if (printer.camera === false) {
            baseEntry.consecutiveDetections = 0
            baseEntry.error = 'Camera desabilitada'
            printerResults.set(key, baseEntry)
            return baseEntry
        }

        if (config.onlyWhenPrinting && !printing) {
            baseEntry.consecutiveDetections = 0
            baseEntry.error = 'Aguardando impressao'
            printerResults.set(key, baseEntry)
            return baseEntry
        }

        const jpegBuffer = await resolvePrinterSnapshot(printer)
        if (!jpegBuffer) {
            baseEntry.consecutiveDetections = 0
            baseEntry.error = 'Snapshot indisponivel'
            printerResults.set(key, baseEntry)
            return baseEntry
        }

        try {
            const result = await detectBuffer(jpegBuffer)
            const overThreshold = result.percentage >= config.thresholdPct
            const consecutive = overThreshold ? (prev.consecutiveDetections || 0) + 1 : 0
            const detected = overThreshold && consecutive >= config.consecutiveRequired

            let lastAlertAt = prev.lastAlertAt || null
            if (detected) {
                const notif = await maybeNotifySpaghetti(printer, result, prev)
                if (notif.lastAlertAt) {
                    lastAlertAt = notif.lastAlertAt
                }
            }

            const updated = {
                ...baseEntry,
                lastCheckedAt: new Date().toISOString(),
                lastInferenceMs: result.inferenceMs,
                probability: result.probability,
                percentage: result.percentage,
                overThreshold,
                detected,
                consecutiveDetections: consecutive,
                lastAlertAt,
                error: null,
            }
            printerResults.set(key, updated)
            return updated
        } catch (err) {
            const updated = {
                ...baseEntry,
                lastCheckedAt: new Date().toISOString(),
                error: err?.message || 'Erro na inferencia',
            }
            printerResults.set(key, updated)
            return updated
        }
    }

    async function runDetectionCycle({ force = false } = {}) {
        if (cycleRunning) return getState()
        if (!config.enabled && !force) return getState()

        cycleRunning = true
        try {
            const printers = getPrinters() || []
            const activeHosts = new Set(printers.map((p) => String(p.host || p.id || p._id || p.name)))
            for (const existingKey of printerResults.keys()) {
                if (!activeHosts.has(existingKey)) {
                    printerResults.delete(existingKey)
                }
            }

            for (const printer of printers) {
                await analyzePrinter(printer)
            }
            lastCycleAt = new Date().toISOString()
        } finally {
            cycleRunning = false
        }

        return getState()
    }

    function scheduleNextCycle() {
        if (timerId) {
            clearTimeout(timerId)
            timerId = null
        }
        if (!config.enabled) return

        timerId = setTimeout(async () => {
            try {
                await runDetectionCycle()
            } finally {
                scheduleNextCycle()
            }
        }, config.intervalMs)
    }

    async function start() {
        await initModel()
        if (config.enabled) {
            void runDetectionCycle().finally(() => scheduleNextCycle())
        }
        return getState()
    }

    function stop() {
        if (timerId) {
            clearTimeout(timerId)
            timerId = null
        }
    }

    function updateConfig(next = {}) {
        const updated = { ...config }
        if (typeof next.enabled === 'boolean') updated.enabled = next.enabled
        if (next.thresholdPct !== undefined) {
            const val = Number(next.thresholdPct)
            if (Number.isFinite(val)) updated.thresholdPct = Math.min(99, Math.max(1, val))
        }
        if (next.intervalMs !== undefined) {
            const val = Number(next.intervalMs)
            if (Number.isFinite(val)) updated.intervalMs = Math.min(120000, Math.max(1000, val))
        }
        if (typeof next.onlyWhenPrinting === 'boolean') updated.onlyWhenPrinting = next.onlyWhenPrinting
        if (next.consecutiveRequired !== undefined) {
            const val = Number(next.consecutiveRequired)
            if (Number.isFinite(val)) updated.consecutiveRequired = Math.min(10, Math.max(1, Math.round(val)))
        }
        if (next.alertCooldownMs !== undefined) {
            const val = Number(next.alertCooldownMs)
            if (Number.isFinite(val)) updated.alertCooldownMs = Math.min(3600000, Math.max(5000, val))
        }

        config = updated

        for (const [key, entry] of printerResults.entries()) {
            const overThreshold = entry.percentage >= config.thresholdPct
            const detected = overThreshold && (entry.consecutiveDetections || 0) >= config.consecutiveRequired
            printerResults.set(key, { ...entry, overThreshold, detected })
        }

        if (config.enabled) {
            scheduleNextCycle()
        } else {
            stop()
        }

        return config
    }

    async function triggerTestAlert(host = null) {
        const printers = getPrinters() || []
        const target = host
            ? printers.find((p) => p.host === host)
            : printers[0]
        const label = target?.name || target?.host || 'Impressora Teste'
        const result = await notify({
            title: 'WebSlicer Agent: Alerta de Teste (Espagueti)',
            subtitle: label,
            message: `Notificacao macOS funcionando! Threshold atual: ${config.thresholdPct}%.`,
            sound: 'Glass',
        })
        recordAlert({
            id: `test:${Date.now()}`,
            host: target?.host || 'test',
            printerName: `${label} (Teste)`,
            percentage: config.thresholdPct,
            thresholdPct: config.thresholdPct,
            inferenceMs: 0,
            notificationSent: result.sent,
            notificationError: result.error || result.reason || null,
            timestamp: new Date().toISOString(),
        })
        return result
    }

    function getState() {
        const printers = getPrinters() || []
        const items = printers.map((p) => {
            const key = String(p.host || p.id || p._id || p.name)
            return printerResults.get(key) || {
                host: p.host,
                name: p.name || p.host,
                type: p.type,
                model: p.model || p.type,
                online: p.state?.online !== false,
                printing: isPrinterPrinting(p),
                status: p.state?.status || 'UNKNOWN',
                cameraEnabled: p.camera !== false,
                lastCheckedAt: null,
                lastInferenceMs: null,
                probability: 0,
                percentage: 0,
                overThreshold: false,
                detected: false,
                consecutiveDetections: 0,
                lastAlertAt: null,
                error: 'Aguardando primeira analise',
            }
        })

        return {
            config: { ...config },
            model: getModelInfo(),
            platform: process.platform,
            cycleRunning,
            lastCycleAt,
            memoryMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
            printers: items,
            recentAlerts: [...recentAlerts],
        }
    }

    return {
        initModel,
        detectBuffer,
        runDetectionCycle,
        start,
        stop,
        updateConfig,
        triggerTestAlert,
        getState,
        getModelInfo,
    }
}

export const spaghettiDetector = createSpaghettiDetector()
