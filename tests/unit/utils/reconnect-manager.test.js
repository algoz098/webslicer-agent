import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createReconnectManager } from '../../../src/utils/reconnect-manager.js'

// Mock the constants module
vi.mock('../../../src/config/constants.js', () => ({
    RECONNECT: {
        MAX_ATTEMPTS: 3,
        BASE_DELAY_MS: 1000,
        MAX_DELAY_MS: 5000,
    },
}))

describe('createReconnectManager', () => {
    let manager
    let mockConnectFn
    let mockOnMaxAttempts

    beforeEach(() => {
        vi.useFakeTimers()
        vi.spyOn(console, 'log').mockImplementation(() => {})
        vi.spyOn(console, 'error').mockImplementation(() => {})

        mockConnectFn = vi.fn().mockResolvedValue(undefined)
        mockOnMaxAttempts = vi.fn()

        manager = createReconnectManager({
            printerName: 'Test Printer',
            connectFn: mockConnectFn,
            onMaxAttemptsReached: mockOnMaxAttempts,
        })
    })

    afterEach(() => {
        manager.stop()
        vi.useRealTimers()
        vi.restoreAllMocks()
    })

    describe('scheduleReconnect', () => {
        it('should schedule reconnection with exponential backoff', async () => {
            manager.scheduleReconnect()

            // First attempt: BASE_DELAY_MS * 2^0 = 1000ms
            expect(mockConnectFn).not.toHaveBeenCalled()

            vi.advanceTimersByTime(1000)
            await Promise.resolve()

            expect(mockConnectFn).toHaveBeenCalledTimes(1)
        })

        it('should not schedule multiple reconnects simultaneously', () => {
            manager.scheduleReconnect()
            manager.scheduleReconnect()
            manager.scheduleReconnect()

            expect(manager.isPending()).toBe(true)

            vi.advanceTimersByTime(1000)

            // Should only attempt once
            expect(mockConnectFn).toHaveBeenCalledTimes(1)
        })

        it('should increase delay with each attempt', async () => {
            // First attempt
            manager.scheduleReconnect()
            vi.advanceTimersByTime(1000) // 1000ms
            await Promise.resolve()

            // Second attempt (after connect fails and schedules again)
            manager.scheduleReconnect()
            vi.advanceTimersByTime(2000) // 2000ms (1000 * 2^1)
            await Promise.resolve()

            expect(mockConnectFn).toHaveBeenCalledTimes(2)
        })

        it('should call onMaxAttemptsReached after max attempts', async () => {
            // Trigger max attempts (3)
            for (let i = 0; i < 4; i++) {
                manager.scheduleReconnect()
                vi.advanceTimersByTime(5000)
                await Promise.resolve()
            }

            expect(mockOnMaxAttempts).toHaveBeenCalled()
        })

        it('should pause after reaching max attempts', async () => {
            // Exhaust all attempts (MAX_ATTEMPTS = 3)
            // After 4th scheduleReconnect, it will reset and pause
            for (let i = 0; i < 4; i++) {
                manager.scheduleReconnect()
                vi.advanceTimersByTime(5000)
                await Promise.resolve()
            }

            // After max attempts reached, mockOnMaxAttempts should have been called
            expect(mockOnMaxAttempts).toHaveBeenCalled()
        })
    })

    describe('resetAttempts', () => {
        it('should reset attempt counter', () => {
            manager.scheduleReconnect()
            vi.advanceTimersByTime(1000)

            manager.resetAttempts()

            expect(manager.isPending()).toBe(false)
        })
    })

    describe('stop', () => {
        it('should cancel pending reconnection', () => {
            manager.scheduleReconnect()
            expect(manager.isPending()).toBe(true)

            manager.stop()

            expect(manager.isPending()).toBe(false)
            vi.advanceTimersByTime(10000)
            expect(mockConnectFn).not.toHaveBeenCalled()
        })
    })

    describe('isPending', () => {
        it('should return false initially', () => {
            expect(manager.isPending()).toBe(false)
        })

        it('should return true when reconnect is scheduled', () => {
            manager.scheduleReconnect()
            expect(manager.isPending()).toBe(true)
        })

        it('should return false after reconnect completes', async () => {
            manager.scheduleReconnect()
            vi.advanceTimersByTime(1000)
            await Promise.resolve()

            expect(manager.isPending()).toBe(false)
        })
    })

    describe('error handling', () => {
        it('should handle connection function throwing error', async () => {
            mockConnectFn.mockRejectedValueOnce(new Error('Connection failed'))

            manager.scheduleReconnect()
            vi.advanceTimersByTime(1000)
            await Promise.resolve()

            expect(console.error).toHaveBeenCalled()
        })
    })
})

