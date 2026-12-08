import axios from 'axios'
import {
    connectCrealityNativeFallback,
    disconnectK1Native,
    queryCrealityNativeState,
} from '../creality/k1-native-connection.js'
import { startK2SnapshotCapture, stopSnapshotCapture as stopK2SnapshotCapture, invalidateK2Snapshot } from '../creality/creality-snapshot.js'
import { publishCameraError, isSocketConnected } from '../../services/backend-socket.js'

const pollIntervals = new Map()

function isK2PrinterHint(printer) {
    const hint = `${printer?.type || ''} ${printer?.model || ''} ${printer?.name || ''}`.toLowerCase()
    return printer?.type === 'k2' || hint.includes('k2')
}

function mapKlipperState(printStatsState, webhooksState) {
    if (webhooksState && webhooksState !== 'ready') {
        return webhooksState.toUpperCase()
    }
    const s = String(printStatsState || 'standby').toLowerCase()
    if (s === 'printing') return 'PRINTING'
    if (s === 'paused') return 'PAUSED'
    if (s === 'complete') return 'COMPLETED'
    if (s === 'error') return 'ERROR'
    if (s === 'cancelled') return 'CANCELLED'
    return 'IDLE'
}

export async function queryMoonrakerState(printer) {
    const port = printer.port || 7125
    const apiKey = printer.apiKey || printer.api_key
    const headers = apiKey ? { 'X-Api-Key': apiKey } : {}

    try {
        const url = `http://${printer.host}:${port}/printer/objects/query?print_stats&extruder&heater_bed&display_status&virtual_sdcard&webhooks&box`
        const res = await axios.get(url, { headers, timeout: 2500 })
        const status = res.data?.result?.status || {}
        const printStats = status.print_stats || {}
        const extruder = status.extruder || {}
        const bed = status.heater_bed || {}
        const displayStatus = status.display_status || {}
        const virtualSd = status.virtual_sdcard || {}
        const webhooks = status.webhooks || {}

        const rawProgress = virtualSd.progress ?? displayStatus.progress
        const progress = typeof rawProgress === 'number' ? Math.round(rawProgress * 100) : 0

        return {
            online: true,
            status: mapKlipperState(printStats.state, webhooks.state),
            file: printStats.filename || undefined,
            progress: printStats.state === 'printing' || printStats.state === 'paused' ? progress : undefined,
            hotendTemp: typeof extruder.temperature === 'number' ? extruder.temperature : undefined,
            hotendTempTarget: typeof extruder.target === 'number' ? extruder.target : undefined,
            bedTemp: typeof bed.temperature === 'number' ? bed.temperature : undefined,
            bedTempTarget: typeof bed.target === 'number' ? bed.target : undefined,
            ...(status.box && typeof status.box === 'object' ? { box: status.box } : {}),
        }
    } catch (err) {
        // Creality K2 Plus (F008) / K1 stock firmware retorna 503 ("Klippy Host not connected") no Moonraker
        // enquanto a interface nativa WebSocket na porta 9999 esta online e transmitindo telemetria completa.
        const native = await queryCrealityNativeState(printer.host, {
            timeoutMs: 2000,
            defaultIdleStatus: 'IDLE',
        }).catch(() => null)

        if (native?.state) {
            return native.state
        }
        throw err
    }
}

export async function queryOctoprintState(printer) {
    const port = printer.port || 5000
    const apiKey = printer.apiKey || printer.api_key
    const headers = apiKey ? { 'X-Api-Key': apiKey } : {}

    try {
        const res = await axios.get(`http://${printer.host}:${port}/api/printer`, { headers, timeout: 2500 })
        const data = res.data || {}
        const flags = data.state?.flags || {}
        let status = 'IDLE'
        if (flags.printing) status = 'PRINTING'
        else if (flags.paused) status = 'PAUSED'
        else if (flags.error) status = 'ERROR'

        return {
            online: true,
            status,
            hotendTemp: data.temperature?.tool0?.actual,
            hotendTempTarget: data.temperature?.tool0?.target,
            bedTemp: data.temperature?.bed?.actual,
            bedTempTarget: data.temperature?.bed?.target,
        }
    } catch (err) {
        if (err.response?.status === 409) {
            // OctoPrint returns 409 when printer serial is disconnected from OctoPrint host
            return { online: true, status: 'IDLE' }
        }
        if (err.response?.status === 401 || err.response?.status === 403) {
            return { online: true, status: 'AUTH_REQUIRED' }
        }
        throw err
    }
}

export async function connectToMoonrakerPrinter(printer) {
    disconnectMoonrakerPrinter(printer)
    const key = String(printer.id || printer._id || `${printer.host}:${printer.port || 7125}`)

    let moonrakerDirectOk = false
    try {
        const port = printer.port || 7125
        const apiKey = printer.apiKey || printer.api_key
        const headers = apiKey ? { 'X-Api-Key': apiKey } : {}
        await axios.get(`http://${printer.host}:${port}/printer/objects/query?print_stats`, { headers, timeout: 1500 })
        moonrakerDirectOk = true
    } catch {
        moonrakerDirectOk = false
    }

    if (!moonrakerDirectOk) {
        // Se Moonraker responder 503 (Klippy desconectado) mas porta 9999 nativa Creality estiver ativa (ex: K2 Plus F008),
        // usa WebSocket nativo persistente em vez de polling HTTP que falharia.
        const nativeProbe = await queryCrealityNativeState(printer.host, {
            timeoutMs: 1800,
            defaultIdleStatus: 'IDLE',
        }).catch(() => null)

        if (nativeProbe?.state) {
            const isK2 = isK2PrinterHint(printer) || /f008|k2/i.test(`${nativeProbe.model || ''} ${nativeProbe.hostname || ''}`)
            return connectCrealityNativeFallback(printer, {
                snapshotType: isK2 ? 'k2' : 'k1',
                defaultIdleStatus: 'IDLE',
                connectFn: () => connectToMoonrakerPrinter(printer),
            })
        }
    }

    if (isK2PrinterHint(printer)) {
        startK2SnapshotCapture(printer)
    }

    const pollOnce = async () => {
        const wasOnline = printer.state?.online !== false
        try {
            printer.state = await queryMoonrakerState(printer)
            printer._disconnectedAt = null
            printer._disconnectReason = null
        } catch (err) {
            const reason = err?.message || 'Printer unreachable'
            printer.state = { online: false, status: 'OFFLINE' }
            printer._disconnectedAt = printer._disconnectedAt || Date.now()
            printer._disconnectReason = reason
            if (isK2PrinterHint(printer)) {
                invalidateK2Snapshot(printer.host, reason, 'PRINTER_DISCONNECTED')
            }
            if (wasOnline && isSocketConnected()) {
                publishCameraError(printer.host, {
                    printerName: printer.name,
                    code: 'PRINTER_DISCONNECTED',
                    message: reason,
                    printerOnline: false,
                }).catch(() => {})
            }
        }
    }

    await pollOnce()
    const timer = setInterval(() => {
        void pollOnce()
    }, 3000)
    pollIntervals.set(key, timer)
}

export async function connectToOctoprintPrinter(printer) {
    disconnectMoonrakerPrinter(printer)
    const key = String(printer.id || printer._id || `${printer.host}:${printer.port || 5000}`)

    const pollOnce = async () => {
        const wasOnline = printer.state?.online !== false
        try {
            printer.state = await queryOctoprintState(printer)
            printer._disconnectedAt = null
            printer._disconnectReason = null
        } catch (err) {
            const reason = err?.message || 'Printer unreachable'
            printer.state = { online: false, status: 'OFFLINE' }
            printer._disconnectedAt = printer._disconnectedAt || Date.now()
            printer._disconnectReason = reason
            if (wasOnline && isSocketConnected()) {
                publishCameraError(printer.host, {
                    printerName: printer.name,
                    code: 'PRINTER_DISCONNECTED',
                    message: reason,
                    printerOnline: false,
                }).catch(() => {})
            }
        }
    }

    await pollOnce()
    const timer = setInterval(() => {
        void pollOnce()
    }, 3000)
    pollIntervals.set(key, timer)
}

export function disconnectMoonrakerPrinter(printer) {
    const key = String(printer.id || printer._id || `${printer.host}:${printer.port || 7125}`)
    const existing = pollIntervals.get(key)
    if (existing) {
        clearInterval(existing)
        pollIntervals.delete(key)
    }
    if (printer._transportMode === 'creality-native' || printer.ws) {
        disconnectK1Native(printer)
    } else if (isK2PrinterHint(printer)) {
        stopK2SnapshotCapture(printer)
    }
}
