import { describe, it, expect } from 'vitest'
import {
    httpAgent,
    httpsAgent,
    cameraHttpAgent,
    getAgentStats,
    destroyAllAgents,
} from '../../../src/utils/http-agents.js'

describe('http-agents', () => {
    describe('httpAgent', () => {
        it('should be an HTTP Agent instance', () => {
            expect(httpAgent).toBeDefined()
            expect(httpAgent.constructor.name).toBe('Agent')
        })

        it('should have keepAlive enabled', () => {
            expect(httpAgent.keepAlive).toBe(true)
        })

        it('should have correct maxSockets configuration', () => {
            expect(httpAgent.maxSockets).toBe(10)
        })

        it('should have correct maxTotalSockets configuration', () => {
            expect(httpAgent.maxTotalSockets).toBe(50)
        })
    })

    describe('httpsAgent', () => {
        it('should be an HTTPS Agent instance', () => {
            expect(httpsAgent).toBeDefined()
            expect(httpsAgent.constructor.name).toBe('Agent')
        })

        it('should have keepAlive enabled', () => {
            expect(httpsAgent.keepAlive).toBe(true)
        })

        it('should have rejectUnauthorized disabled', () => {
            expect(httpsAgent.options.rejectUnauthorized).toBe(false)
        })
    })

    describe('cameraHttpAgent', () => {
        it('should be an HTTP Agent instance', () => {
            expect(cameraHttpAgent).toBeDefined()
            expect(cameraHttpAgent.constructor.name).toBe('Agent')
        })

        it('should have keepAlive enabled', () => {
            expect(cameraHttpAgent.keepAlive).toBe(true)
        })

        it('should have lower maxSockets than main agent', () => {
            expect(cameraHttpAgent.maxSockets).toBe(5)
            expect(cameraHttpAgent.maxSockets).toBeLessThan(httpAgent.maxSockets)
        })

        it('should have shorter timeout', () => {
            // Camera has 15000ms timeout vs 30000ms for main agent
            expect(cameraHttpAgent.options.timeout).toBe(15000)
        })
    })

    describe('getAgentStats', () => {
        it('should return stats for all agents', () => {
            const stats = getAgentStats()

            expect(stats).toHaveProperty('http')
            expect(stats).toHaveProperty('https')
            expect(stats).toHaveProperty('camera')
        })

        it('should return socket counts', () => {
            const stats = getAgentStats()

            expect(stats.http).toHaveProperty('sockets')
            expect(stats.http).toHaveProperty('freeSockets')
            expect(stats.http).toHaveProperty('requests')
        })

        it('should return numeric values', () => {
            const stats = getAgentStats()

            expect(typeof stats.http.sockets).toBe('number')
            expect(typeof stats.http.freeSockets).toBe('number')
            expect(typeof stats.http.requests).toBe('number')
        })

        it('should initially have zero active sockets', () => {
            const stats = getAgentStats()

            expect(stats.http.sockets).toBe(0)
            expect(stats.https.sockets).toBe(0)
            expect(stats.camera.sockets).toBe(0)
        })
    })

    describe('destroyAllAgents', () => {
        it('should be a function', () => {
            expect(typeof destroyAllAgents).toBe('function')
        })

        // Note: We don't actually call destroyAllAgents in tests
        // as it would destroy the agents for other tests
    })
})

