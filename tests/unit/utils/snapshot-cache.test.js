import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createSnapshotCache } from '../../../src/utils/snapshot-cache.js'

// Mock the constants module
vi.mock('../../../src/config/constants.js', () => ({
    SNAPSHOT: {
        MAX_CONSECUTIVE_FAILURES: 3,
        COOLDOWN_PERIOD_MINUTES: 1,
        MAX_AGE_MS: 10000,
        CAPTURE_INTERVAL_MS: 2000,
    },
}))

describe('createSnapshotCache', () => {
    let cache
    const testHost = '192.168.1.100'
    const testPrinterName = 'Test Printer'

    beforeEach(() => {
        cache = createSnapshotCache('TestCache')
        vi.spyOn(console, 'log').mockImplementation(() => {})
        vi.spyOn(console, 'error').mockImplementation(() => {})
    })

    afterEach(() => {
        vi.restoreAllMocks()
    })

    describe('canCapture', () => {
        it('should return true for new host', () => {
            expect(cache.canCapture(testHost, testPrinterName)).toBe(true)
        })

        it('should return true after successful captures', () => {
            cache.recordSuccess(testHost, Buffer.from('data'), testPrinterName)
            expect(cache.canCapture(testHost, testPrinterName)).toBe(true)
        })

        it('should return true if failures are below threshold', () => {
            cache.recordFailure(testHost, testPrinterName, new Error('Test'))
            cache.recordFailure(testHost, testPrinterName, new Error('Test'))

            expect(cache.canCapture(testHost, testPrinterName)).toBe(true)
        })

        it('should return false after reaching max consecutive failures', () => {
            for (let i = 0; i < 3; i++) {
                cache.recordFailure(testHost, testPrinterName, new Error('Test'))
            }

            expect(cache.canCapture(testHost, testPrinterName)).toBe(false)
        })

        it('should return true after cooldown period expires', () => {
            vi.useFakeTimers()

            // Record max failures to trigger cooldown
            for (let i = 0; i < 3; i++) {
                cache.recordFailure(testHost, testPrinterName, new Error('Test'))
            }

            expect(cache.canCapture(testHost, testPrinterName)).toBe(false)

            // Advance time past cooldown period (1 minute = 60000ms)
            vi.advanceTimersByTime(60001)

            expect(cache.canCapture(testHost, testPrinterName)).toBe(true)

            vi.useRealTimers()
        })
    })

    describe('recordSuccess', () => {
        it('should store data in cache', () => {
            const data = Buffer.from('image-data')
            cache.recordSuccess(testHost, data, testPrinterName)

            const cached = cache.get(testHost)
            expect(cached).not.toBeNull()
            expect(cached.data).toEqual(data)
            expect(cached.printerName).toBe(testPrinterName)
        })

        it('should reset failure count', () => {
            // Record some failures
            cache.recordFailure(testHost, testPrinterName, new Error('Test'))
            cache.recordFailure(testHost, testPrinterName, new Error('Test'))

            // Record success
            cache.recordSuccess(testHost, Buffer.from('data'), testPrinterName)

            // Should be able to capture
            expect(cache.canCapture(testHost, testPrinterName)).toBe(true)

            const failureInfo = cache.getFailureInfo(testHost)
            expect(failureInfo.count).toBe(0)
            expect(failureInfo.isInCooldown).toBe(false)
        })

        it('should include timestamp', () => {
            const before = Date.now()
            cache.recordSuccess(testHost, Buffer.from('data'), testPrinterName)
            const after = Date.now()

            const cached = cache.get(testHost)
            expect(cached.timestamp).toBeGreaterThanOrEqual(before)
            expect(cached.timestamp).toBeLessThanOrEqual(after)
        })
    })

    describe('recordFailure', () => {
        it('should increment failure count', () => {
            cache.recordFailure(testHost, testPrinterName, new Error('Test'))

            const failureInfo = cache.getFailureInfo(testHost)
            expect(failureInfo.count).toBe(1)
        })

        it('should set cooldown after max failures', () => {
            for (let i = 0; i < 3; i++) {
                cache.recordFailure(testHost, testPrinterName, new Error('Test'))
            }

            const failureInfo = cache.getFailureInfo(testHost)
            expect(failureInfo.isInCooldown).toBe(true)
        })

        it('should log error messages', () => {
            cache.recordFailure(testHost, testPrinterName, new Error('Connection failed'))

            expect(console.error).toHaveBeenCalled()
        })

        it('should immediately evict stale cached snapshot and store error details on failure', () => {
            cache.recordSuccess(testHost, Buffer.from('stale-image'), testPrinterName)
            expect(cache.get(testHost)).not.toBeNull()

            const err = new Error('Camera connection timed out')
            err.code = 'CAMERA_TIMEOUT'
            cache.recordFailure(testHost, testPrinterName, err)

            expect(cache.get(testHost)).toBeNull()
            const errorInfo = cache.getErrorInfo(testHost)
            expect(errorInfo.lastError).toBe('Camera connection timed out')
            expect(errorInfo.lastErrorCode).toBe('CAMERA_TIMEOUT')

            const status = cache.getStatus(testHost)
            expect(status.hasSnapshot).toBe(false)
            expect(status.lastErrorCode).toBe('CAMERA_TIMEOUT')
        })
    })

    describe('invalidate', () => {
        it('should clear cached image and record disconnect reason without triggering cooldown', () => {
            cache.recordSuccess(testHost, Buffer.from('old-frame'), testPrinterName)
            cache.invalidate(testHost, 'Printer MQTT connection lost', 'PRINTER_DISCONNECTED')

            expect(cache.get(testHost)).toBeNull()
            expect(cache.canCapture(testHost, testPrinterName)).toBe(true)
            const status = cache.getStatus(testHost)
            expect(status.hasSnapshot).toBe(false)
            expect(status.lastError).toBe('Printer MQTT connection lost')
            expect(status.lastErrorCode).toBe('PRINTER_DISCONNECTED')
        })
    })

    describe('get', () => {
        it('should return null for non-existent host', () => {
            expect(cache.get('unknown-host')).toBeNull()
        })

        it('should return cached data for existing host', () => {
            const data = Buffer.from('test-data')
            cache.recordSuccess(testHost, data, testPrinterName)

            const cached = cache.get(testHost)
            expect(cached).not.toBeNull()
            expect(cached.data).toEqual(data)
        })
    })

    describe('getFailureInfo', () => {
        it('should initialize failure tracking for new host', () => {
            const failureInfo = cache.getFailureInfo('new-host')

            expect(failureInfo).toEqual({
                count: 0,
                lastFailTime: null,
                isInCooldown: false,
                lastSuccessTime: null,
            })
        })

        it('should return updated failure info after failures', () => {
            cache.recordFailure(testHost, testPrinterName, new Error('Test'))

            const failureInfo = cache.getFailureInfo(testHost)
            expect(failureInfo.count).toBe(1)
            expect(failureInfo.lastFailTime).not.toBeNull()
        })
    })
})

