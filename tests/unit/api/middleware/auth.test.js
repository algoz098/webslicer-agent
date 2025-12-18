import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createAuthMiddleware } from '../../../../src/api/middleware/auth.js'

describe('createAuthMiddleware', () => {
    let mockReq
    let mockRes
    let mockNext

    beforeEach(() => {
        mockReq = {
            query: {},
        }
        mockRes = {
            status: vi.fn().mockReturnThis(),
            send: vi.fn().mockReturnThis(),
        }
        mockNext = vi.fn()
    })

    it('should create a middleware function', () => {
        const middleware = createAuthMiddleware('test-token')
        expect(typeof middleware).toBe('function')
    })

    describe('token validation', () => {
        it('should call next() when token is valid', () => {
            const validToken = 'my-secret-token'
            const middleware = createAuthMiddleware(validToken)

            mockReq.query.token = validToken
            middleware(mockReq, mockRes, mockNext)

            expect(mockNext).toHaveBeenCalledTimes(1)
            expect(mockRes.status).not.toHaveBeenCalled()
            expect(mockRes.send).not.toHaveBeenCalled()
        })

        it('should return 401 when token is missing', () => {
            const middleware = createAuthMiddleware('valid-token')

            mockReq.query = {}
            middleware(mockReq, mockRes, mockNext)

            expect(mockRes.status).toHaveBeenCalledWith(401)
            expect(mockRes.send).toHaveBeenCalledWith('Unauthorized')
            expect(mockNext).not.toHaveBeenCalled()
        })

        it('should return 401 when token is invalid', () => {
            const middleware = createAuthMiddleware('valid-token')

            mockReq.query.token = 'wrong-token'
            middleware(mockReq, mockRes, mockNext)

            expect(mockRes.status).toHaveBeenCalledWith(401)
            expect(mockRes.send).toHaveBeenCalledWith('Unauthorized')
            expect(mockNext).not.toHaveBeenCalled()
        })

        it('should return 401 when token is empty string', () => {
            const middleware = createAuthMiddleware('valid-token')

            mockReq.query.token = ''
            middleware(mockReq, mockRes, mockNext)

            expect(mockRes.status).toHaveBeenCalledWith(401)
            expect(mockRes.send).toHaveBeenCalledWith('Unauthorized')
            expect(mockNext).not.toHaveBeenCalled()
        })

        it('should return 401 when token is undefined', () => {
            const middleware = createAuthMiddleware('valid-token')

            mockReq.query.token = undefined
            middleware(mockReq, mockRes, mockNext)

            expect(mockRes.status).toHaveBeenCalledWith(401)
            expect(mockRes.send).toHaveBeenCalledWith('Unauthorized')
            expect(mockNext).not.toHaveBeenCalled()
        })

        it('should return 401 when token is null', () => {
            const middleware = createAuthMiddleware('valid-token')

            mockReq.query.token = null
            middleware(mockReq, mockRes, mockNext)

            expect(mockRes.status).toHaveBeenCalledWith(401)
            expect(mockRes.send).toHaveBeenCalledWith('Unauthorized')
            expect(mockNext).not.toHaveBeenCalled()
        })
    })

    describe('edge cases', () => {
        it('should handle tokens with special characters', () => {
            const specialToken = 'token-with-!@#$%^&*()_+'
            const middleware = createAuthMiddleware(specialToken)

            mockReq.query.token = specialToken
            middleware(mockReq, mockRes, mockNext)

            expect(mockNext).toHaveBeenCalledTimes(1)
        })

        it('should handle very long tokens', () => {
            const longToken = 'a'.repeat(1000)
            const middleware = createAuthMiddleware(longToken)

            mockReq.query.token = longToken
            middleware(mockReq, mockRes, mockNext)

            expect(mockNext).toHaveBeenCalledTimes(1)
        })

        it('should be case sensitive for tokens', () => {
            const middleware = createAuthMiddleware('Token123')

            mockReq.query.token = 'token123'
            middleware(mockReq, mockRes, mockNext)

            expect(mockRes.status).toHaveBeenCalledWith(401)
            expect(mockNext).not.toHaveBeenCalled()
        })

        it('should handle whitespace in tokens', () => {
            const middleware = createAuthMiddleware('token with spaces')

            mockReq.query.token = 'token with spaces'
            middleware(mockReq, mockRes, mockNext)

            expect(mockNext).toHaveBeenCalledTimes(1)
        })
    })
})

