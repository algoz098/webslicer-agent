import { describe, it, expect, afterEach } from 'vitest'
import { createOAuthSession } from '../../../src/services/oauth-login.js'
import { DEFAULT_API_URL, DEFAULT_WEBSLICER_URL } from '../../../src/config/constants.js'

describe('createOAuthSession', () => {
    afterEach(() => {
        delete process.env.WEBSLICER_ALLOW_LOCAL
        delete process.env.WEBSLICER_API_URL
        delete process.env.WEBSLICER_URL
    })

    it('should use the production defaults', () => {
        const session = createOAuthSession({ port: 31337 })
        expect(session.authorizeUrl.startsWith(`${DEFAULT_WEBSLICER_URL}/#/agent-authorize`)).toBe(true)
        expect(session.authorizeUrl).toContain(`api_url=${encodeURIComponent(DEFAULT_API_URL)}`)
    })

    it('should ignore loopback URLs sent by the client', () => {
        const session = createOAuthSession({
            port: 31337,
            apiUrl: 'http://localhost:3032',
            webslicerUrl: 'http://localhost:9000',
        })
        expect(session.authorizeUrl.startsWith(DEFAULT_WEBSLICER_URL)).toBe(true)
        expect(session.authorizeUrl).toContain(`api_url=${encodeURIComponent(DEFAULT_API_URL)}`)
        expect(session.authorizeUrl).not.toContain('localhost')
    })

    it('should keep production URLs sent by the client', () => {
        const session = createOAuthSession({
            port: 31337,
            apiUrl: 'https://api.example.com',
            webslicerUrl: 'https://web.example.com',
        })
        expect(session.authorizeUrl.startsWith('https://web.example.com/#/agent-authorize')).toBe(true)
        expect(session.authorizeUrl).toContain(`api_url=${encodeURIComponent('https://api.example.com')}`)
    })

    it('should allow loopback URLs when WEBSLICER_ALLOW_LOCAL is true', () => {
        process.env.WEBSLICER_ALLOW_LOCAL = 'true'
        const session = createOAuthSession({
            port: 31337,
            apiUrl: 'http://localhost:3032',
            webslicerUrl: 'http://localhost:9000',
        })
        expect(session.authorizeUrl.startsWith('http://localhost:9000/#/agent-authorize')).toBe(true)
        expect(session.authorizeUrl).toContain(`api_url=${encodeURIComponent('http://localhost:3032')}`)
    })
})
