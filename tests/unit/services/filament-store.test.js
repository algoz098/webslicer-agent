import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
    EXTERNAL_SPOOL_SLOT_INDEX,
    buildPrinterFilamentSlots,
    clearFilamentOverride,
    getFilamentOverrides,
    mergeFilamentOverridesIntoState,
    normalizeHexColor,
    normalizeMaterialType,
    resolvePrinterFilamentSystem,
    setFilamentOverride,
} from '../../../src/services/filament-store.js'

describe('filament-store', () => {
    let tempDir
    let tempFile

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcode-filaments-'))
        tempFile = path.join(tempDir, 'printer-filaments.json')
        process.env.ARCODE_FILAMENTS_PATH = tempFile
    })

    afterEach(() => {
        delete process.env.ARCODE_FILAMENTS_PATH
        fs.rmSync(tempDir, { recursive: true, force: true })
    })

    it('normalizes hex colors and material labels across formats', () => {
        expect(normalizeHexColor({ r: 224, g: 123, b: 52 })).toBe('#E07B34')
        expect(normalizeHexColor('rgb(0, 255, 16)')).toBe('#00FF10')
        expect(normalizeHexColor('0FF1E1E')).toBe('#FF1E1E')
        expect(normalizeHexColor('112233FF')).toBe('#112233')
        expect(normalizeMaterialType('002001')).toBe('PETG')
        expect(normalizeMaterialType('000008')).toBe('PLA-CF')
        expect(normalizeMaterialType('petg-cf')).toBe('PETG-CF')
    })

    it('resolves filament systems for all supported printer families', () => {
        expect(resolvePrinterFilamentSystem({ type: 'a1 mini 0.4' })).toBe('ams')
        expect(resolvePrinterFilamentSystem({ type: 'bambu' })).toBe('ams')
        expect(resolvePrinterFilamentSystem({ type: 'k2' })).toBe('cfs')
        expect(resolvePrinterFilamentSystem({ type: 'moonraker', state: { box: { T1: {} } } })).toBe('cfs')
        expect(resolvePrinterFilamentSystem({ type: 'kobra3lan' })).toBe('ace')
        expect(resolvePrinterFilamentSystem({ type: 'kobra3' })).toBe('ace')
        expect(resolvePrinterFilamentSystem({ type: 'moonraker' })).toBe('external')
        expect(resolvePrinterFilamentSystem({ type: 'octoprint' })).toBe('external')
        expect(resolvePrinterFilamentSystem({ type: 'k1' })).toBe('external')
    })

    it('persists and merges overrides for external spools and multi-material slots', () => {
        const octoPrinter = { id: 12, host: '192.168.1.190', type: 'octoprint', name: 'Prusa Octo' }
        setFilamentOverride(octoPrinter, {
            slotIndex: EXTERNAL_SPOOL_SLOT_INDEX,
            color: '#E07B34',
            materialType: 'PETG',
        })

        const overrides = getFilamentOverrides({ host: '192.168.1.190' })
        expect(overrides['254']).toMatchObject({ color: '#E07B34', material: 'PETG' })

        const slots = buildPrinterFilamentSlots(octoPrinter)
        expect(slots).toHaveLength(1)
        expect(slots[0]).toMatchObject({
            system: 'external',
            slotIndex: 254,
            slotCode: 'EXT',
            color: '#E07B34',
            material: 'PETG',
            isExternal: true,
            source: 'override',
        })

        const mergedState = mergeFilamentOverridesIntoState(octoPrinter, { online: true, status: 'IDLE' })
        expect(mergedState.external_spool).toMatchObject({
            slot: 254,
            color: '#E07B34',
            materialType: 'PETG',
        })
        expect(mergedState.filaments).toHaveLength(1)

        clearFilamentOverride(octoPrinter, EXTERNAL_SPOOL_SLOT_INDEX)
        expect(getFilamentOverrides(octoPrinter)).toEqual({})
    })

    it('builds Anycubic ACE bays plus external spool and merges overrides', () => {
        const kobra = {
            id: 9,
            host: '192.168.1.171',
            type: 'kobra3lan',
            aceState: [
                {
                    id: 0,
                    connected: true,
                    slots: [
                        { index: 0, color: { r: 255, g: 0, b: 0 }, materialType: 'PLA', status: 5 },
                        { index: 1, color: { r: 0, g: 0, b: 255 }, materialType: 'PETG', status: 5 },
                    ],
                },
            ],
        }
        setFilamentOverride(kobra, {
            slotIndex: EXTERNAL_SPOOL_SLOT_INDEX,
            color: '#112233',
            materialType: 'TPU',
        })

        const slots = buildPrinterFilamentSlots(kobra)
        expect(slots.find(s => s.slotIndex === 0)).toMatchObject({
            system: 'ace',
            slotCode: 'ACE1-1',
            color: '#FF0000',
            material: 'PLA',
            source: 'hardware',
        })
        expect(slots.find(s => s.slotIndex === 254)).toMatchObject({
            slotCode: 'EXT',
            color: '#112233',
            material: 'TPU',
            isExternal: true,
            source: 'override',
        })
    })
})
