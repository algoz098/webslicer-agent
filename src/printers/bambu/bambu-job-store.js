import path from 'node:path'

const lastBambuJobsByKey = new Map()

/**
 * Normalizes remote filename so Bambu firmware accepts it on SD card root (.gcode.3mf).
 */
export function normalizeBambuRemoteFilename(filename, plateIndex = 1) {
    const base = path.basename(filename || `plate_${plateIndex}.gcode.3mf`).replace(/[^a-zA-Z0-9._-]/g, '_')
    if (base.toLowerCase().endsWith('.gcode.3mf')) return base
    if (base.toLowerCase().endsWith('.3mf')) return `${base.slice(0, -4)}.gcode.3mf`
    return `${base}.gcode.3mf`
}

export function recordLastBambuPrintJob(job) {
    if (!job) return
    const record = { ...job, recordedAt: Date.now() }
    if (job.serial) {
        lastBambuJobsByKey.set(`serial:${String(job.serial).trim().toUpperCase()}`, record)
    }
    if (job.host) {
        lastBambuJobsByKey.set(`host:${String(job.host).trim()}`, record)
    }
}

export function getLastBambuPrintJob({ serial, host } = {}) {
    if (serial) {
        const bySerial = lastBambuJobsByKey.get(`serial:${String(serial).trim().toUpperCase()}`)
        if (bySerial) return bySerial
    }
    if (host) {
        const byHost = lastBambuJobsByKey.get(`host:${String(host).trim()}`)
        if (byHost) return byHost
    }
    return null
}

export function clearLastBambuPrintJobs() {
    lastBambuJobsByKey.clear()
}
