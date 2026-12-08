import fs from 'node:fs'
import path from 'node:path'
import {
    isAnycubicLanPrinter,
    isAnycubicPrinter,
    isBambuPrinter,
    isCrealityKlipperPrinter,
    isMoonrakerPrinter,
} from '../config/constants.js'
import { getAgentConfigPath } from './agent-config.js'

export const EXTERNAL_SPOOL_SLOT_INDEX = 254

export const SUPPORTED_FILAMENT_MATERIALS = [
    'PLA',
    'PLA-CF',
    'PETG',
    'PETG-CF',
    'ABS',
    'ASA',
    'TPU',
    'PA',
    'PA-CF',
    'PA6-CF',
    'PA12-CF',
    'PC',
    'PVA',
    'HIPS',
    'PEEK',
    'PET-CF',
]

export const BAMBU_MATERIAL_PROFILE_MAP = {
    PLA: { trayInfoIdx: 'GFL99', nozzleTempMin: 190, nozzleTempMax: 240 },
    'PLA-CF': { trayInfoIdx: 'GFL98', nozzleTempMin: 210, nozzleTempMax: 250 },
    PETG: { trayInfoIdx: 'GFG99', nozzleTempMin: 220, nozzleTempMax: 270 },
    'PETG-CF': { trayInfoIdx: 'GFG98', nozzleTempMin: 240, nozzleTempMax: 270 },
    ABS: { trayInfoIdx: 'GFB99', nozzleTempMin: 240, nozzleTempMax: 280 },
    ASA: { trayInfoIdx: 'GFB98', nozzleTempMin: 240, nozzleTempMax: 280 },
    TPU: { trayInfoIdx: 'GFU99', nozzleTempMin: 200, nozzleTempMax: 250 },
    PA: { trayInfoIdx: 'GFN99', nozzleTempMin: 250, nozzleTempMax: 300 },
    'PA-CF': { trayInfoIdx: 'GFN98', nozzleTempMin: 260, nozzleTempMax: 300 },
    'PA6-CF': { trayInfoIdx: 'GFN98', nozzleTempMin: 260, nozzleTempMax: 300 },
    'PA12-CF': { trayInfoIdx: 'GFN97', nozzleTempMin: 260, nozzleTempMax: 300 },
    PC: { trayInfoIdx: 'GFC99', nozzleTempMin: 250, nozzleTempMax: 300 },
    PVA: { trayInfoIdx: 'GFS99', nozzleTempMin: 190, nozzleTempMax: 230 },
    HIPS: { trayInfoIdx: 'GFB99', nozzleTempMin: 220, nozzleTempMax: 260 },
    'PET-CF': { trayInfoIdx: 'GFG97', nozzleTempMin: 260, nozzleTempMax: 300 },
    SUPPORT: { trayInfoIdx: 'GFS99', nozzleTempMin: 190, nozzleTempMax: 230 },
}

const CREALITY_MATERIAL_PREFIXES = [
    [/^(?:0*1\d{3}|001|000001)$/, 'PLA'],
    [/^(?:0*2\d{3}|002|000003)$/, 'PETG'],
    [/^(?:0*3\d{3}|003|000002)$/, 'ABS'],
    [/^(?:0*4\d{3}|004|000004)$/, 'TPU'],
    [/^(?:0*5\d{3}|005|000005)$/, 'PA'],
    [/^(?:0*6\d{3}|006|000007)$/, 'ASA'],
    [/^(?:0*7\d{3}|007|000006)$/, 'PC'],
    [/^(?:000008)$/, 'PLA-CF'],
    [/^(?:000009)$/, 'PA-CF'],
    [/^(?:000010)$/, 'PET-CF'],
]

export function getFilamentStorePath() {
    if (process.env.WEBSLICER_FILAMENTS_PATH) {
        return process.env.WEBSLICER_FILAMENTS_PATH
    }
    if (process.env.ARCODE_FILAMENTS_PATH) {
        return process.env.ARCODE_FILAMENTS_PATH
    }
    return path.join(path.dirname(getAgentConfigPath()), 'printer-filaments.json')
}

export function normalizeHexColor(raw, fallback = '#888888') {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const r = clampByte(raw.r)
        const g = clampByte(raw.g)
        const b = clampByte(raw.b)
        return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`
    }
    if (Array.isArray(raw) && raw.length >= 3) {
        return `#${toHexByte(clampByte(raw[0]))}${toHexByte(clampByte(raw[1]))}${toHexByte(clampByte(raw[2]))}`
    }
    if (typeof raw !== 'string') return fallback
    const trimmed = raw.trim()
    if (!trimmed || trimmed === '-1' || /^none$/i.test(trimmed)) return fallback

    const rgbMatch = trimmed.match(/^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/i)
    if (rgbMatch) {
        return `#${toHexByte(clampByte(rgbMatch[1]))}${toHexByte(clampByte(rgbMatch[2]))}${toHexByte(clampByte(rgbMatch[3]))}`
    }

    const cleaned = trimmed.replace(/^#/, '')
    if (/^0[0-9a-fA-F]{6}$/.test(cleaned)) {
        return `#${cleaned.slice(1).toUpperCase()}`
    }
    if (/^[0-9a-fA-F]{8}$/.test(cleaned)) {
        return `#${cleaned.slice(0, 6).toUpperCase()}`
    }
    if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
        return `#${cleaned.toUpperCase()}`
    }
    return fallback
}

export function hexToRgb(hexColor) {
    const hex = normalizeHexColor(hexColor, '#888888').slice(1)
    return {
        r: Number.parseInt(hex.slice(0, 2), 16),
        g: Number.parseInt(hex.slice(2, 4), 16),
        b: Number.parseInt(hex.slice(4, 6), 16),
    }
}

export function normalizeMaterialType(raw) {
    if (typeof raw !== 'string') return ''
    const trimmed = raw.trim()
    if (!trimmed || trimmed === '-1' || /^(empty|none|unknown)$/i.test(trimmed)) return ''
    for (const [re, mat] of CREALITY_MATERIAL_PREFIXES) {
        if (re.test(trimmed)) return mat
    }
    return trimmed.toUpperCase()
}

function clampByte(v) {
    const n = Number(v)
    if (!Number.isFinite(n)) return 0
    return Math.max(0, Math.min(255, Math.round(n)))
}

function toHexByte(n) {
    return clampByte(n).toString(16).padStart(2, '0').toUpperCase()
}

export function resolvePrinterFilamentSystem(printer) {
    const type = String(printer?.type || '').trim()
    const modelHint = `${type} ${printer?.model || ''} ${printer?.name || ''}`.toLowerCase()
    if (isBambuPrinter(type)) return 'ams'
    if (isAnycubicPrinter(type) || isAnycubicLanPrinter(type) || modelHint.includes('anycubic') || modelHint.includes('kobra')) {
        return 'ace'
    }
    const hasBox = Boolean(printer?.hasCfs || printer?.cfsData || printer?.cfsBoxes || printer?.state?.box)
    if (isCrealityKlipperPrinter(type) || type === 'k2' || modelHint.includes('k2') || (isMoonrakerPrinter(type) && hasBox)) {
        return 'cfs'
    }
    return 'external'
}

export function getBambuMaterialProfile(materialType) {
    const mat = normalizeMaterialType(materialType) || 'PLA'
    return BAMBU_MATERIAL_PROFILE_MAP[mat] || {
        trayInfoIdx: '',
        nozzleTempMin: 190,
        nozzleTempMax: 240,
    }
}

function readStoreFile() {
    const filePath = getFilamentStorePath()
    try {
        if (!fs.existsSync(filePath)) return { printers: {} }
        const raw = fs.readFileSync(filePath, 'utf8')
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && parsed.printers && typeof parsed.printers === 'object') {
            return parsed
        }
        return { printers: {} }
    } catch {
        return { printers: {} }
    }
}

function writeStoreFile(store) {
    const filePath = getFilamentStorePath()
    const dir = path.dirname(filePath)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(filePath, JSON.stringify(store, null, 2), 'utf8')
}

function getPrinterKeys(printer) {
    const keys = []
    const id = printer?.id ?? printer?._id
    if (id !== undefined && id !== null && String(id).trim() !== '') {
        keys.push(`id:${String(id).trim()}`)
    }
    const serial = String(printer?.serial || '').trim()
    if (serial) {
        keys.push(`serial:${serial}`)
    }
    const host = String(printer?.host || '').trim()
    if (host) {
        keys.push(`host:${host}`)
    }
    return keys
}

export function getFilamentOverrides(printer) {
    const keys = getPrinterKeys(printer)
    if (keys.length === 0) return {}
    const store = readStoreFile()
    const merged = {}
    // Apply from lowest-specificity (host) to highest (id)
    for (const key of [...keys].reverse()) {
        const entry = store.printers[key]
        if (entry && typeof entry === 'object' && entry.slots && typeof entry.slots === 'object') {
            Object.assign(merged, entry.slots)
        }
    }
    return merged
}

export function setFilamentOverride(printer, { slotIndex, color, materialType, name }) {
    const idx = Number(slotIndex)
    if (!Number.isInteger(idx) || (idx < 0 || (idx > 15 && idx !== EXTERNAL_SPOOL_SLOT_INDEX))) {
        throw new Error(`Invalid slotIndex: ${slotIndex}. Expected 0..15 or ${EXTERNAL_SPOOL_SLOT_INDEX} (external)`)
    }
    const normalizedColor = normalizeHexColor(color, '#888888')
    const normalizedMaterial = normalizeMaterialType(materialType) || 'PLA'
    const normalizedName = typeof name === 'string' && name.trim() ? name.trim() : undefined

    const keys = getPrinterKeys(printer)
    if (keys.length === 0) {
        throw new Error('Printer identifier (id, serial, or host) is required')
    }

    const store = readStoreFile()
    const primaryKey = keys[0]
    const existingEntry = store.printers[primaryKey] && typeof store.printers[primaryKey] === 'object'
        ? store.printers[primaryKey]
        : { slots: {} }

    const slotRecord = {
        slotIndex: idx,
        color: normalizedColor,
        material: normalizedMaterial,
        ...(normalizedName ? { name: normalizedName } : {}),
        updatedAt: new Date().toISOString(),
    }

    // Keep all matching keys updated so lookups by host or id stay consistent
    for (const key of keys) {
        const current = store.printers[key] && typeof store.printers[key] === 'object'
            ? store.printers[key]
            : { ...existingEntry, slots: { ...(existingEntry.slots || {}) } }
        current.slots = {
            ...(current.slots || {}),
            [String(idx)]: slotRecord,
        }
        current.updatedAt = slotRecord.updatedAt
        store.printers[key] = current
    }

    writeStoreFile(store)
    return slotRecord
}

export function clearFilamentOverride(printer, slotIndex) {
    const keys = getPrinterKeys(printer)
    if (keys.length === 0) return
    const store = readStoreFile()
    let changed = false
    for (const key of keys) {
        const entry = store.printers[key]
        if (entry?.slots && Object.prototype.hasOwnProperty.call(entry.slots, String(slotIndex))) {
            delete entry.slots[String(slotIndex)]
            changed = true
        }
    }
    if (changed) writeStoreFile(store)
}

function buildDefaultSlots(system) {
    if (system === 'ams') {
        return [
            ...[0, 1, 2, 3].map(i => ({
                system: 'ams',
                slotIndex: i,
                slotCode: `A${i + 1}`,
                unitIndex: 0,
                label: `AMS A${i + 1}`,
                material: '',
                color: '#888888',
                empty: false,
                isExternal: false,
            })),
            {
                system: 'ams',
                slotIndex: EXTERNAL_SPOOL_SLOT_INDEX,
                slotCode: 'EXT',
                unitIndex: EXTERNAL_SPOOL_SLOT_INDEX,
                label: 'Carretel Externo',
                material: '',
                color: '#999999',
                empty: false,
                isExternal: true,
            },
        ]
    }
    if (system === 'cfs') {
        const letters = ['A', 'B', 'C', 'D']
        return [
            ...[0, 1, 2, 3].map(i => ({
                system: 'cfs',
                slotIndex: i,
                slotCode: `T1${letters[i]}`,
                unitIndex: 0,
                label: `CFS T1${letters[i]}`,
                material: '',
                color: '#888888',
                empty: false,
                isExternal: false,
            })),
            {
                system: 'cfs',
                slotIndex: EXTERNAL_SPOOL_SLOT_INDEX,
                slotCode: 'EXT',
                unitIndex: EXTERNAL_SPOOL_SLOT_INDEX,
                label: 'Carretel Externo',
                material: '',
                color: '#999999',
                empty: false,
                isExternal: true,
            },
        ]
    }
    if (system === 'ace') {
        return [
            ...[0, 1, 2, 3].map(i => ({
                system: 'ace',
                slotIndex: i,
                slotCode: `ACE1-${i + 1}`,
                unitIndex: 0,
                label: `ACE 1-${i + 1}`,
                material: '',
                color: '#888888',
                empty: false,
                isExternal: false,
            })),
            {
                system: 'ace',
                slotIndex: EXTERNAL_SPOOL_SLOT_INDEX,
                slotCode: 'EXT',
                unitIndex: EXTERNAL_SPOOL_SLOT_INDEX,
                label: 'Carretel Externo',
                material: '',
                color: '#999999',
                empty: false,
                isExternal: true,
            },
        ]
    }
    return [
        {
            system: 'external',
            slotIndex: EXTERNAL_SPOOL_SLOT_INDEX,
            slotCode: 'EXT',
            unitIndex: EXTERNAL_SPOOL_SLOT_INDEX,
            label: 'Carretel Externo',
            material: '',
            color: '#999999',
            empty: false,
            isExternal: true,
        },
    ]
}

function parseBambuStateSlots(printer) {
    const state = printer?.state
    if (!state || typeof state !== 'object') return []
    const amsContainer = state.ams
    const amsUnits = Array.isArray(amsContainer?.ams) ? amsContainer.ams : []
    const slots = []

    for (let u = 0; u < amsUnits.length; u++) {
        const unit = amsUnits[u]
        const unitId = Number(unit?.id ?? u)
        const unitLetter = String.fromCharCode(65 + (Number.isFinite(unitId) ? unitId : u))
        const trays = Array.isArray(unit?.tray) ? unit.tray : []
        for (let t = 0; t < trays.length; t++) {
            const tray = trays[t] || {}
            const localId = Number(tray.id ?? t)
            const slotIndex = (Number.isFinite(unitId) ? unitId : u) * 4 + (Number.isFinite(localId) ? localId : t)
            const material = normalizeMaterialType(tray.tray_type)
            const rawColor = typeof tray.tray_color === 'string' ? tray.tray_color.trim() : ''
            const hasColor = Boolean(rawColor && !/^0{6,8}$/i.test(rawColor))
            const empty = !material && !hasColor
            const slotCode = `${unitLetter}${localId + 1}`
            slots.push({
                system: 'ams',
                slotIndex,
                slotCode,
                unitIndex: Number.isFinite(unitId) ? unitId : u,
                label: empty ? `AMS ${slotCode} (Vazio)` : `AMS ${slotCode} · ${material || 'Filamento'}`,
                material,
                color: hasColor ? normalizeHexColor(rawColor) : '#888888',
                ...(tray.tray_sub_brands ? { name: tray.tray_sub_brands } : {}),
                ...(typeof tray.remain === 'number' && tray.remain >= 0 ? { remainPercent: tray.remain } : {}),
                empty,
                isExternal: false,
                source: 'hardware',
            })
        }
    }

    const vt = state.vt_tray
    if (vt && typeof vt === 'object') {
        const vtMaterial = normalizeMaterialType(vt.tray_type)
        const vtColor = typeof vt.tray_color === 'string' && !/^0{6,8}$/i.test(vt.tray_color)
            ? normalizeHexColor(vt.tray_color, '#999999')
            : '#999999'
        slots.push({
            system: 'ams',
            slotIndex: EXTERNAL_SPOOL_SLOT_INDEX,
            slotCode: 'EXT',
            unitIndex: EXTERNAL_SPOOL_SLOT_INDEX,
            label: vtMaterial ? `Carretel Externo · ${vtMaterial}` : 'Carretel Externo',
            material: vtMaterial,
            color: vtColor,
            empty: false,
            isExternal: true,
            source: vtMaterial || vt.tray_color ? 'hardware' : 'default',
        })
    }

    return slots
}

function parseAnycubicStateSlots(printer) {
    const aceList = Array.isArray(printer?.aceState)
        ? printer.aceState
        : Array.isArray(printer?.state?.aceState)
            ? printer.state.aceState
            : Array.isArray(printer?.state?.multi_color_box)
                ? printer.state.multi_color_box
                : []
    const slots = []
    for (let u = 0; u < aceList.length; u++) {
        const ace = aceList[u]
        const boxId = Number(ace?.id ?? u)
        const boxSlots = Array.isArray(ace?.slots) ? ace.slots : []
        for (let i = 0; i < boxSlots.length; i++) {
            const s = boxSlots[i] || {}
            const localIdx = Number(s.index ?? i)
            const globalIdx = boxId * 4 + localIdx
            const material = normalizeMaterialType(s.materialType ?? s.type)
            const empty = s.status === 4 || (!material && !s.color)
            const slotCode = `ACE${boxId + 1}-${localIdx + 1}`
            slots.push({
                system: 'ace',
                slotIndex: globalIdx,
                slotCode,
                unitIndex: boxId,
                label: empty ? `ACE ${boxId + 1}-${localIdx + 1} (Vazio)` : `ACE ${boxId + 1}-${localIdx + 1} · ${material || 'Filamento'}`,
                material,
                color: s.color ? normalizeHexColor(s.color) : '#888888',
                empty,
                isExternal: false,
                source: 'hardware',
            })
        }
    }
    return slots
}

function parseCrealityStateSlots(printer) {
    const box = printer?.state?.box
    if (box && typeof box === 'object') {
        const boxSlots = []
        const letters = ['A', 'B', 'C', 'D']
        const unitKeys = Object.keys(box).filter(k => /^T[1-4]$/i.test(k)).sort()
        for (const unitKey of unitKeys) {
            const unitNum = Number(unitKey.slice(1)) - 1
            const unitObj = box[unitKey]
            if (!unitObj || typeof unitObj !== 'object' || unitObj.state === 'None' || unitObj.version === '-1') continue
            const colors = Array.isArray(unitObj.color_value) ? unitObj.color_value : []
            const mats = Array.isArray(unitObj.material_type) ? unitObj.material_type : []
            const remains = Array.isArray(unitObj.remain_len) ? unitObj.remain_len : []
            const venders = Array.isArray(unitObj.vender) ? unitObj.vender : []
            const count = Math.max(4, colors.length, mats.length)
            for (let i = 0; i < count; i++) {
                const rawMat = mats[i]
                const rawCol = colors[i]
                if (rawCol === '-1' && rawMat === '-1') continue
                const mat = normalizeMaterialType(rawMat)
                const empty = venders[i] === 'none' || venders[i] === '-1' || rawMat === '-1' || rawCol === '-1' || (!mat && !rawCol)
                const slotCode = `T${unitNum + 1}${letters[i % 4]}`
                const slotIndex = unitNum * 4 + i
                boxSlots.push({
                    system: 'cfs',
                    slotIndex,
                    slotCode,
                    unitIndex: unitNum,
                    label: empty ? `CFS ${slotCode} (Vazio)` : `CFS ${slotCode} · ${mat || 'Filamento'}`,
                    material: empty ? '' : mat,
                    color: empty ? '#555555' : normalizeHexColor(rawCol),
                    ...(typeof remains[i] === 'number' && remains[i] >= 0 ? { remainPercent: remains[i] } : {}),
                    empty,
                    isExternal: false,
                    source: 'hardware',
                })
            }
        }
        if (boxSlots.length > 0) return boxSlots
    }
    const list = Array.isArray(printer?.filaments) ? printer.filaments : []
    const slots = []
    for (const f of list) {
        if (!f || f.isExternal || f.slot === EXTERNAL_SPOOL_SLOT_INDEX) continue
        const slotIdx = Number(f.slot)
        if (!Number.isFinite(slotIdx)) continue
        const material = normalizeMaterialType(f.materialType || f.materialCode)
        const empty = f.status === 'empty'
        const slotCode = f.slotLabel || `T${Math.floor(slotIdx / 4) + 1}${String.fromCharCode(65 + (slotIdx % 4))}`
        slots.push({
            system: 'cfs',
            slotIndex: slotIdx,
            slotCode,
            unitIndex: Number.isFinite(f.boxId) ? f.boxId : Math.floor(slotIdx / 4),
            label: empty ? `CFS ${slotCode} (Vazio)` : `CFS ${slotCode} · ${material || 'Filamento'}`,
            material,
            color: empty ? '#555555' : normalizeHexColor(f.color),
            ...(typeof f.remainPercent === 'number' ? { remainPercent: f.remainPercent } : {}),
            empty,
            isExternal: false,
            source: 'hardware',
        })
    }
    return slots
}

export function buildPrinterFilamentSlots(printer, overridesMap = getFilamentOverrides(printer)) {
    const system = resolvePrinterFilamentSystem(printer)
    const defaults = buildDefaultSlots(system)

    let hardwareSlots = []
    if (system === 'ams') {
        hardwareSlots = parseBambuStateSlots(printer)
    } else if (system === 'ace') {
        hardwareSlots = parseAnycubicStateSlots(printer)
    } else if (system === 'cfs') {
        hardwareSlots = parseCrealityStateSlots(printer)
    }

    const byIndex = new Map()
    for (const slot of defaults) {
        byIndex.set(slot.slotIndex, { ...slot, source: 'default' })
    }
    for (const slot of hardwareSlots) {
        byIndex.set(slot.slotIndex, { ...slot })
    }

    if (overridesMap && typeof overridesMap === 'object') {
        for (const [key, ov] of Object.entries(overridesMap)) {
            const idx = Number(ov?.slotIndex ?? key)
            if (!Number.isFinite(idx)) continue
            const base = byIndex.get(idx)
            const isExt = idx === EXTERNAL_SPOOL_SLOT_INDEX
            const slotCode = base?.slotCode || (isExt ? 'EXT' : `S${idx + 1}`)
            const mat = normalizeMaterialType(ov.material || ov.materialType)
            const col = normalizeHexColor(ov.color, base?.color || '#888888')
            const prefix = isExt
                ? 'Carretel Externo'
                : system === 'ams'
                    ? `AMS ${slotCode}`
                    : system === 'cfs'
                        ? `CFS ${slotCode}`
                        : system === 'ace'
                            ? `ACE ${slotCode.replace(/^ACE/, '')}`
                            : slotCode
            byIndex.set(idx, {
                system: base?.system || system,
                slotIndex: idx,
                slotCode,
                unitIndex: base?.unitIndex ?? (isExt ? EXTERNAL_SPOOL_SLOT_INDEX : Math.floor(idx / 4)),
                label: mat ? `${prefix} · ${mat}` : prefix,
                material: mat,
                color: col,
                ...(ov.name ? { name: ov.name } : (base?.name ? { name: base.name } : {})),
                ...(base?.remainPercent !== undefined ? { remainPercent: base.remainPercent } : {}),
                empty: false,
                isExternal: isExt,
                source: 'override',
            })
        }
    }

    return Array.from(byIndex.values()).sort((a, b) => a.slotIndex - b.slotIndex)
}

export function mergeFilamentOverridesIntoState(printer, baseState) {
    const state = baseState && typeof baseState === 'object' ? { ...baseState } : {}
    const overrides = getFilamentOverrides(printer)
    const hasOverrides = Object.keys(overrides).length > 0
    const system = resolvePrinterFilamentSystem(printer)

    const mergedSlots = buildPrinterFilamentSlots(
        { ...printer, state },
        overrides,
    )

    if (system === 'ace' && Array.isArray(printer?.aceState) && !state.aceState) {
        state.aceState = printer.aceState
    }

    const extSlot = mergedSlots.find(s => s.isExternal || s.slotIndex === EXTERNAL_SPOOL_SLOT_INDEX)
    if (extSlot && (extSlot.material || overrides[String(EXTERNAL_SPOOL_SLOT_INDEX)])) {
        state.external_spool = {
            slot: EXTERNAL_SPOOL_SLOT_INDEX,
            color: extSlot.color,
            materialType: extSlot.material,
            ...(extSlot.name ? { name: extSlot.name } : {}),
        }
        if (system === 'ams' && !state.vt_tray && overrides[String(EXTERNAL_SPOOL_SLOT_INDEX)]) {
            const hexNoHash = extSlot.color.replace(/^#/, '')
            state.vt_tray = {
                id: '254',
                tray_type: extSlot.material || 'PLA',
                tray_color: `${hexNoHash}FF`,
            }
        }
    }

    if (hasOverrides || system === 'ace' || (Array.isArray(printer?.filaments) && printer.filaments.length > 0)) {
        state.filaments = mergedSlots.map(s => ({
            slot: s.slotIndex,
            slotLabel: s.slotCode,
            boxId: s.isExternal ? -1 : s.unitIndex,
            slotIndex: s.isExternal ? 0 : s.slotIndex % 4,
            color: s.color,
            materialType: s.material || '',
            ...(s.name ? { materialName: s.name } : {}),
            ...(s.remainPercent !== undefined ? { remainPercent: s.remainPercent } : {}),
            isExternal: Boolean(s.isExternal),
            empty: Boolean(s.empty),
            source: s.source,
        }))
    }

    return Object.keys(state).length > 0 ? state : baseState
}
