import { describe, it, expect } from 'vitest'

/**
 * Note: The remote-api module maintains internal state (remoteToken) and uses
 * axios directly, making it difficult to mock in isolation with vitest hoisting.
 *
 * For comprehensive testing of this module, integration tests with a test server
 * or manual verification are recommended.
 *
 * These tests verify the module exports are correctly defined.
 */

import { remoteApi, getRemoteToken, fetchPrintersData, fetchToken, fetchPort, fetchSlicerUrl, loadConfiguration } from '../../../src/services/remote-api.js'

describe('remote-api module exports', () => {
    it('should export remoteApi function', () => {
        expect(typeof remoteApi).toBe('function')
    })

    it('should export getRemoteToken function', () => {
        expect(typeof getRemoteToken).toBe('function')
    })

    it('should export fetchPrintersData function', () => {
        expect(typeof fetchPrintersData).toBe('function')
    })

    it('should export fetchToken function', () => {
        expect(typeof fetchToken).toBe('function')
    })

    it('should export fetchPort function', () => {
        expect(typeof fetchPort).toBe('function')
    })

    it('should export fetchSlicerUrl function', () => {
        expect(typeof fetchSlicerUrl).toBe('function')
    })

    it('should export loadConfiguration function', () => {
        expect(typeof loadConfiguration).toBe('function')
    })
})

