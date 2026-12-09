import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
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
    AGENT_VERSION,
    DEFAULT_API_URL,
    DEFAULT_WEBSLICER_URL,
    applyRuntimeAgentCredentials,
    getDefaultApiUrl,
    getDefaultWebslicerUrl,
    isLoopbackUrl,
    resolveServerUrl,
} from '../../../src/config/constants.js'

const packageJson = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'))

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

describe('Server URL resolution', () => {
    afterEach(() => {
        delete process.env.WEBSLICER_ALLOW_LOCAL
    })

    describe('isLoopbackUrl', () => {
        it('should detect loopback hosts', () => {
            expect(isLoopbackUrl('http://localhost:3032')).toBe(true)
            expect(isLoopbackUrl('http://127.0.0.1:9000')).toBe(true)
            expect(isLoopbackUrl('http://[::1]:9000')).toBe(true)
            expect(isLoopbackUrl('http://0.0.0.0:31337')).toBe(true)
            expect(isLoopbackUrl('localhost:3032')).toBe(true)
        })

        it('should not detect production hosts', () => {
            expect(isLoopbackUrl('https://slicer.arcode.online')).toBe(false)
            expect(isLoopbackUrl('https://webslicer.arcode.online')).toBe(false)
            expect(isLoopbackUrl('')).toBe(false)
            expect(isLoopbackUrl(null)).toBe(false)
        })
    })

    describe('resolveServerUrl', () => {
        it('should return the fallback for loopback URLs', () => {
            expect(resolveServerUrl('http://localhost:3032', DEFAULT_API_URL)).toBe(DEFAULT_API_URL)
            expect(resolveServerUrl('http://127.0.0.1:9000', DEFAULT_WEBSLICER_URL)).toBe(DEFAULT_WEBSLICER_URL)
            expect(resolveServerUrl('http://[::1]:9000', DEFAULT_WEBSLICER_URL)).toBe(DEFAULT_WEBSLICER_URL)
            expect(resolveServerUrl('http://0.0.0.0:31337', DEFAULT_API_URL)).toBe(DEFAULT_API_URL)
        })

        it('should keep production URLs', () => {
            expect(resolveServerUrl('https://slicer.arcode.online', DEFAULT_API_URL)).toBe('https://slicer.arcode.online')
            expect(resolveServerUrl('https://webslicer.arcode.online', DEFAULT_WEBSLICER_URL)).toBe('https://webslicer.arcode.online')
        })

        it('should return the fallback when no URL is provided', () => {
            expect(resolveServerUrl('', DEFAULT_API_URL)).toBe(DEFAULT_API_URL)
            expect(resolveServerUrl(undefined, DEFAULT_API_URL)).toBe(DEFAULT_API_URL)
        })

        it('should allow loopback URLs when WEBSLICER_ALLOW_LOCAL is true', () => {
            process.env.WEBSLICER_ALLOW_LOCAL = 'true'
            expect(resolveServerUrl('http://localhost:3032', DEFAULT_API_URL)).toBe('http://localhost:3032')
        })
    })

    describe('production defaults', () => {
        it('should point to the production servers', () => {
            expect(DEFAULT_API_URL).toBe('https://slicer.arcode.online')
            expect(DEFAULT_WEBSLICER_URL).toBe('https://webslicer.arcode.online')
        })

        it('should expose env aware defaults', () => {
            expect(getDefaultApiUrl()).toBe(DEFAULT_API_URL)
            expect(getDefaultWebslicerUrl()).toBe(DEFAULT_WEBSLICER_URL)
        })
    })

    describe('applyRuntimeAgentCredentials', () => {
        const originalHost = API_CONFIG.HOST
        const originalWebslicerUrl = API_CONFIG.WEBSLICER_URL

        afterEach(() => {
            API_CONFIG.HOST = originalHost
            API_CONFIG.WEBSLICER_URL = originalWebslicerUrl
        })

        it('should not apply loopback URLs', () => {
            applyRuntimeAgentCredentials({
                apiUrl: 'http://localhost:3032',
                webslicerUrl: 'http://localhost:9000',
                agentKey: 'test-key',
            })
            expect(API_CONFIG.HOST).toBe(DEFAULT_API_URL)
            expect(API_CONFIG.WEBSLICER_URL).toBe(DEFAULT_WEBSLICER_URL)
        })

        it('should apply production URLs', () => {
            applyRuntimeAgentCredentials({
                apiUrl: 'https://slicer.arcode.online',
                webslicerUrl: 'https://webslicer.arcode.online',
                agentKey: 'test-key',
            })
            expect(API_CONFIG.HOST).toBe('https://slicer.arcode.online')
            expect(API_CONFIG.WEBSLICER_URL).toBe('https://webslicer.arcode.online')
        })
    })

    describe('AGENT_VERSION', () => {
        it('should be read from package.json', () => {
            expect(AGENT_VERSION).toBe(packageJson.version)
        })
    })
})

