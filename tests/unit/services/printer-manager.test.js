import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Mock dependencies before importing the module
vi.mock('../../../src/config/constants.js', () => ({
    isBambuPrinter: vi.fn((type) => ['bambu', 'a1 mini 0.4', 'a1 0.4'].includes(type)),
    isCrealityKlipperPrinter: vi.fn((type) => ['k1-klipper', 'k2'].includes(type)),
    isK1NativePrinter: vi.fn((type) => type === 'k1'),
    SYNC: { REMOTE_PRINTERS_INTERVAL_MS: 3000 },
    SNAPSHOT: { MAX_AGE_MS: 10000 },
}))

vi.mock('../../../src/printers/bambu/bambu-connection.js', () => ({
    connectToBambuPrinter: vi.fn(),
    disconnectBambuPrinter: vi.fn(),
}))

vi.mock('../../../src/printers/bambu/bambu-snapshot.js', () => ({
    getBambuSnapshot: vi.fn(),
    getBambuSnapshotStatus: vi.fn(),
    invalidateBambuSnapshot: vi.fn(),
}))

vi.mock('../../../src/printers/creality/creality-connection.js', () => ({
    connectToCrealityPrinter: vi.fn(),
    disconnectCrealityPrinter: vi.fn(),
}))

vi.mock('../../../src/printers/creality/k1-native-connection.js', () => ({
    connectToK1Native: vi.fn(),
    disconnectK1Native: vi.fn(),
}))

vi.mock('../../../src/printers/creality/creality-snapshot.js', () => ({
    getK2Snapshot: vi.fn(),
    getK2SnapshotStatus: vi.fn(),
    invalidateK2Snapshot: vi.fn(),
}))

vi.mock('../../../src/services/remote-api.js', () => ({
    remoteApi: vi.fn(),
}))

import {
    isValidNumber,
    sanitizeStateForApi,
    getPrinters,
    getPrinterByHost,
    getPrinterSnapshot,
    getPrinterSnapshotStatus,
    isSnapshotValid,
} from '../../../src/services/printer-manager.js'
import { getBambuSnapshot, getBambuSnapshotStatus } from '../../../src/printers/bambu/bambu-snapshot.js'

describe('isValidNumber', () => {
    it('should return true for valid integers', () => {
        expect(isValidNumber(0)).toBe(true)
        expect(isValidNumber(42)).toBe(true)
        expect(isValidNumber(-10)).toBe(true)
    })

    it('should return true for valid floats', () => {
        expect(isValidNumber(3.14)).toBe(true)
        expect(isValidNumber(-0.5)).toBe(true)
    })

    it('should return false for NaN', () => {
        expect(isValidNumber(NaN)).toBe(false)
    })

    it('should return false for Infinity', () => {
        expect(isValidNumber(Infinity)).toBe(false)
        expect(isValidNumber(-Infinity)).toBe(false)
    })

    it('should return false for non-numbers', () => {
        expect(isValidNumber('42')).toBe(false)
        expect(isValidNumber(null)).toBe(false)
        expect(isValidNumber(undefined)).toBe(false)
        expect(isValidNumber({})).toBe(false)
        expect(isValidNumber([])).toBe(false)
    })
})

describe('sanitizeStateForApi', () => {
    it('should return null for null input', () => {
        expect(sanitizeStateForApi(null)).toBeNull()
    })

    it('should return null for undefined input', () => {
        expect(sanitizeStateForApi(undefined)).toBeNull()
    })

    it('should include online and status with defaults', () => {
        const result = sanitizeStateForApi({})

        expect(result).toEqual({
            online: false,
            status: 'UNKNOWN',
        })
    })

    it('should preserve valid string fields', () => {
        const result = sanitizeStateForApi({
            online: true,
            status: 'PRINTING',
            file: 'test.gcode',
        })

        expect(result.file).toBe('test.gcode')
    })

    it('should include valid numeric fields', () => {
        const result = sanitizeStateForApi({
            online: true,
            status: 'PRINTING',
            progress: 50,
            timeRemaining: 120,
            hotendTemp: 200.5,
            bedTemp: 60,
        })

        expect(result.progress).toBe(50)
        expect(result.timeRemaining).toBe(120)
        expect(result.hotendTemp).toBe(200.5)
        expect(result.bedTemp).toBe(60)
    })

    it('should exclude NaN values', () => {
        const result = sanitizeStateForApi({
            online: true,
            status: 'IDLE',
            progress: NaN,
            hotendTemp: NaN,
        })

        expect(result).not.toHaveProperty('progress')
        expect(result).not.toHaveProperty('hotendTemp')
    })

    it('should exclude Infinity values', () => {
        const result = sanitizeStateForApi({
            online: true,
            status: 'IDLE',
            timeRemaining: Infinity,
            bedTemp: -Infinity,
        })

        expect(result).not.toHaveProperty('timeRemaining')
        expect(result).not.toHaveProperty('bedTemp')
    })

    it('should exclude undefined numeric fields', () => {
        const result = sanitizeStateForApi({
            online: true,
            status: 'IDLE',
            progress: undefined,
        })

        expect(result).not.toHaveProperty('progress')
    })

    it('should handle all numeric fields correctly', () => {
        const fullState = {
            online: true,
            status: 'PRINTING',
            progress: 75,
            timeRemaining: 30,
            timeElapsed: 60,
            hotendTemp: 210,
            bedTemp: 65,
            hotendTempTarget: 215,
            bedTempTarget: 70,
            chamberTemp: 40,
            chamberTempTarget: 45,
            currentLayer: 50,
            totalLayers: 100,
            fanSpeed: 100,
            fanHeatSpeed: 50,
            filamentUsed: 1500,
        }

        const result = sanitizeStateForApi(fullState)

        expect(result.progress).toBe(75)
        expect(result.timeRemaining).toBe(30)
        expect(result.timeElapsed).toBe(60)
        expect(result.hotendTemp).toBe(210)
        expect(result.bedTemp).toBe(65)
        expect(result.currentLayer).toBe(50)
        expect(result.totalLayers).toBe(100)
    })

    it('should preserve Bambu serial, ams (with ams.ams[].tray[]), and vt_tray for last_state', () => {
        const result = sanitizeStateForApi({
            online: true,
            status: 'IDLE',
            serial: '0309DA3B2101076',
            ams: {
                tray_now: '0',
                ams: [
                    {
                        id: '0',
                        tray: [{ id: '0', tray_type: 'PLA', tray_color: 'FFFFFFFF' }],
                    },
                ],
            },
            vt_tray: {
                id: '254',
                tray_type: 'PETG',
                tray_color: '000000FF',
            },
        })

        expect(result.serial).toBe('0309DA3B2101076')
        expect(result.ams.ams[0].tray[0].tray_type).toBe('PLA')
        expect(result.vt_tray.tray_type).toBe('PETG')
    })
})

describe('isSnapshotValid', () => {
    it('should return false for null snapshot', () => {
        expect(isSnapshotValid(null)).toBe(false)
    })

    it('should return false for undefined snapshot', () => {
        expect(isSnapshotValid(undefined)).toBe(false)
    })

    it('should return true for recent snapshot', () => {
        const snapshot = {
            data: Buffer.from('test'),
            timestamp: Date.now() - 5000, // 5 seconds ago
        }

        expect(isSnapshotValid(snapshot)).toBe(true)
    })

    it('should return false for old snapshot', () => {
        const snapshot = {
            data: Buffer.from('test'),
            timestamp: Date.now() - 15000, // 15 seconds ago (> MAX_AGE_MS)
        }

        expect(isSnapshotValid(snapshot)).toBe(false)
    })

    it('should return true for snapshot at exactly max age', () => {
        const snapshot = {
            data: Buffer.from('test'),
            timestamp: Date.now() - 10000, // exactly MAX_AGE_MS
        }

        expect(isSnapshotValid(snapshot)).toBe(true)
    })
})

describe('getPrinterSnapshot and getPrinterSnapshotStatus', () => {
    it('should return null for disconnected printer even if cache still holds data', () => {
        getBambuSnapshot.mockReturnValue({
            data: Buffer.from('old-frame'),
            timestamp: Date.now(),
        })

        const printer = {
            type: 'bambu',
            host: '192.168.1.55',
            state: { online: false, status: 'OFFLINE' },
            _disconnectReason: 'Printer MQTT connection lost',
        }

        expect(getPrinterSnapshot(printer)).toBeNull()

        const status = getPrinterSnapshotStatus(printer)
        expect(status.printerOnline).toBe(false)
        expect(status.hasSnapshot).toBe(false)
        expect(status.lastErrorCode).toBe('PRINTER_DISCONNECTED')
        expect(status.lastError).toBe('Printer MQTT connection lost')
    })

    it('should return null if snapshot predates _disconnectedAt', () => {
        const disconnectTime = Date.now()
        getBambuSnapshot.mockReturnValue({
            data: Buffer.from('old-frame'),
            timestamp: disconnectTime - 500,
        })

        const printer = {
            type: 'bambu',
            host: '192.168.1.55',
            state: { online: true, status: 'IDLE' },
            _disconnectedAt: disconnectTime,
        }

        expect(getPrinterSnapshot(printer)).toBeNull()
    })
})

