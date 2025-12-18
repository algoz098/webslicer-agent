import { describe, it, expect } from 'vitest'
import {
    isBambuPrinter,
    isCrealityKlipperPrinter,
    isK1NativePrinter,
    PRINTER_TYPES,
    API_CONFIG,
    RECONNECT,
    SNAPSHOT,
    TIMEOUTS,
    SYNC,
    CONCURRENCY,
} from '../../../src/config/constants.js'

describe('Printer Type Functions', () => {
    describe('isBambuPrinter', () => {
        it('should return true for bambu type', () => {
            expect(isBambuPrinter('bambu')).toBe(true)
        })

        it('should return true for a1 mini 0.4 type', () => {
            expect(isBambuPrinter('a1 mini 0.4')).toBe(true)
        })

        it('should return true for a1 0.4 type', () => {
            expect(isBambuPrinter('a1 0.4')).toBe(true)
        })

        it('should return false for creality types', () => {
            expect(isBambuPrinter('k1')).toBe(false)
            expect(isBambuPrinter('k1-klipper')).toBe(false)
            expect(isBambuPrinter('k2')).toBe(false)
        })

        it('should return false for unknown types', () => {
            expect(isBambuPrinter('unknown')).toBe(false)
            expect(isBambuPrinter('')).toBe(false)
            expect(isBambuPrinter(null)).toBe(false)
            expect(isBambuPrinter(undefined)).toBe(false)
        })
    })

    describe('isCrealityKlipperPrinter', () => {
        it('should return true for k1-klipper type', () => {
            expect(isCrealityKlipperPrinter('k1-klipper')).toBe(true)
        })

        it('should return true for k2 type', () => {
            expect(isCrealityKlipperPrinter('k2')).toBe(true)
        })

        it('should return false for k1 native type', () => {
            expect(isCrealityKlipperPrinter('k1')).toBe(false)
        })

        it('should return false for bambu types', () => {
            expect(isCrealityKlipperPrinter('bambu')).toBe(false)
            expect(isCrealityKlipperPrinter('a1 mini 0.4')).toBe(false)
            expect(isCrealityKlipperPrinter('a1 0.4')).toBe(false)
        })

        it('should return false for unknown types', () => {
            expect(isCrealityKlipperPrinter('unknown')).toBe(false)
            expect(isCrealityKlipperPrinter('')).toBe(false)
        })
    })

    describe('isK1NativePrinter', () => {
        it('should return true for k1 type', () => {
            expect(isK1NativePrinter('k1')).toBe(true)
        })

        it('should return false for k1-klipper type', () => {
            expect(isK1NativePrinter('k1-klipper')).toBe(false)
        })

        it('should return false for other creality types', () => {
            expect(isK1NativePrinter('k2')).toBe(false)
        })

        it('should return false for bambu types', () => {
            expect(isK1NativePrinter('bambu')).toBe(false)
            expect(isK1NativePrinter('a1 mini 0.4')).toBe(false)
        })

        it('should return false for unknown types', () => {
            expect(isK1NativePrinter('unknown')).toBe(false)
        })
    })
})

describe('PRINTER_TYPES constant', () => {
    it('should have all expected printer types defined', () => {
        expect(PRINTER_TYPES.BAMBU).toBe('bambu')
        expect(PRINTER_TYPES.A1_MINI).toBe('a1 mini 0.4')
        expect(PRINTER_TYPES.A1).toBe('a1 0.4')
        expect(PRINTER_TYPES.K1).toBe('k1')
        expect(PRINTER_TYPES.K1_KLIPPER).toBe('k1-klipper')
        expect(PRINTER_TYPES.K2).toBe('k2')
    })
})

describe('Configuration Constants', () => {
    describe('API_CONFIG', () => {
        it('should have required properties', () => {
            expect(API_CONFIG).toHaveProperty('HOST')
            expect(API_CONFIG).toHaveProperty('USER')
            expect(API_CONFIG).toHaveProperty('PASSWORD')
        })
    })

    describe('RECONNECT', () => {
        it('should have valid reconnection settings', () => {
            expect(RECONNECT.MAX_ATTEMPTS).toBeGreaterThan(0)
            expect(RECONNECT.BASE_DELAY_MS).toBeGreaterThan(0)
            expect(RECONNECT.MAX_DELAY_MS).toBeGreaterThan(RECONNECT.BASE_DELAY_MS)
        })
    })

    describe('SNAPSHOT', () => {
        it('should have valid snapshot settings', () => {
            expect(SNAPSHOT.MAX_CONSECUTIVE_FAILURES).toBeGreaterThan(0)
            expect(SNAPSHOT.COOLDOWN_PERIOD_MINUTES).toBeGreaterThan(0)
            expect(SNAPSHOT.MAX_AGE_MS).toBeGreaterThan(0)
            expect(SNAPSHOT.CAPTURE_INTERVAL_MS).toBeGreaterThan(0)
        })
    })

    describe('TIMEOUTS', () => {
        it('should have all timeout values defined', () => {
            expect(TIMEOUTS.DOWNLOAD_MS).toBeGreaterThan(0)
            expect(TIMEOUTS.UPLOAD_MS).toBeGreaterThan(0)
            expect(TIMEOUTS.SLICE_MS).toBeGreaterThan(0)
            expect(TIMEOUTS.CAMERA_MS).toBeGreaterThan(0)
        })
    })

    describe('SYNC', () => {
        it('should have sync interval defined', () => {
            expect(SYNC.REMOTE_PRINTERS_INTERVAL_MS).toBeGreaterThan(0)
        })
    })

    describe('CONCURRENCY', () => {
        it('should have concurrency limits defined', () => {
            expect(CONCURRENCY.MAX_CAMERA_CAPTURES).toBeGreaterThan(0)
            expect(CONCURRENCY.MAX_TLS_CONNECTIONS).toBeGreaterThan(0)
        })
    })
})

