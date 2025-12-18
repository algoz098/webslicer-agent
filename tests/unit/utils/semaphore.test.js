import { describe, it, expect, beforeEach } from 'vitest'
import { createSemaphore } from '../../../src/utils/semaphore.js'

describe('createSemaphore', () => {
    describe('basic functionality', () => {
        it('should create a semaphore with the specified max concurrent limit', () => {
            const semaphore = createSemaphore(3)
            const stats = semaphore.getStats()

            expect(stats.max).toBe(3)
            expect(stats.current).toBe(0)
            expect(stats.waiting).toBe(0)
        })

        it('should allow acquiring up to max concurrent permits', async () => {
            const semaphore = createSemaphore(2)

            await semaphore.acquire()
            await semaphore.acquire()

            const stats = semaphore.getStats()
            expect(stats.current).toBe(2)
            expect(stats.waiting).toBe(0)
        })

        it('should queue requests when max concurrent is reached', async () => {
            const semaphore = createSemaphore(1)

            await semaphore.acquire()

            // Start a second acquire that should be queued
            let secondAcquireResolved = false
            const secondAcquirePromise = semaphore.acquire().then(() => {
                secondAcquireResolved = true
            })

            // Give it a tick to ensure it's queued
            await new Promise(resolve => setTimeout(resolve, 10))

            const stats = semaphore.getStats()
            expect(stats.current).toBe(1)
            expect(stats.waiting).toBe(1)
            expect(secondAcquireResolved).toBe(false)

            // Release the first permit
            semaphore.release()

            // Wait for the second acquire to resolve
            await secondAcquirePromise
            expect(secondAcquireResolved).toBe(true)
        })
    })

    describe('release', () => {
        it('should decrement current count when no waiting requests', async () => {
            const semaphore = createSemaphore(2)

            await semaphore.acquire()
            expect(semaphore.getStats().current).toBe(1)

            semaphore.release()
            expect(semaphore.getStats().current).toBe(0)
        })

        it('should process waiting requests in FIFO order', async () => {
            const semaphore = createSemaphore(1)
            const order = []

            await semaphore.acquire()

            // Queue multiple requests
            const promise1 = semaphore.acquire().then(() => order.push(1))
            const promise2 = semaphore.acquire().then(() => order.push(2))
            const promise3 = semaphore.acquire().then(() => order.push(3))

            await new Promise(resolve => setTimeout(resolve, 10))
            expect(semaphore.getStats().waiting).toBe(3)

            // Release all
            semaphore.release()
            await promise1
            semaphore.release()
            await promise2
            semaphore.release()
            await promise3

            expect(order).toEqual([1, 2, 3])
        })
    })

    describe('run', () => {
        it('should execute function with concurrency control', async () => {
            const semaphore = createSemaphore(1)

            const result = await semaphore.run(async () => {
                return 'test-result'
            })

            expect(result).toBe('test-result')
            expect(semaphore.getStats().current).toBe(0)
        })

        it('should release permit even if function throws', async () => {
            const semaphore = createSemaphore(1)

            await expect(
                semaphore.run(async () => {
                    throw new Error('Test error')
                })
            ).rejects.toThrow('Test error')

            expect(semaphore.getStats().current).toBe(0)
        })

        it('should limit concurrent executions', async () => {
            const semaphore = createSemaphore(2)
            let currentlyRunning = 0
            let maxConcurrent = 0

            const tasks = Array.from({ length: 5 }, () =>
                semaphore.run(async () => {
                    currentlyRunning++
                    maxConcurrent = Math.max(maxConcurrent, currentlyRunning)
                    await new Promise(resolve => setTimeout(resolve, 50))
                    currentlyRunning--
                })
            )

            await Promise.all(tasks)

            expect(maxConcurrent).toBe(2)
        })
    })

    describe('getStats', () => {
        it('should return accurate statistics', async () => {
            const semaphore = createSemaphore(3)

            await semaphore.acquire()
            await semaphore.acquire()

            const stats = semaphore.getStats()
            expect(stats).toEqual({
                current: 2,
                max: 3,
                waiting: 0,
            })
        })
    })
})

