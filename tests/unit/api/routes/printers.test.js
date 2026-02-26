import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import express from 'express'
import request from 'supertest'

// Mock dependencies
vi.mock('../../../../src/services/printer-manager.js', () => ({
    getPrinters: vi.fn(),
    getPrinterByHost: vi.fn(),
    getPrinterSnapshot: vi.fn(),
    isSnapshotValid: vi.fn(),
}))

vi.mock('../../../../src/config/constants.js', () => ({
    isBambuPrinter: vi.fn((type) => ['bambu', 'a1 mini 0.4', 'a1 0.4'].includes(type)),
    isK1NativePrinter: vi.fn((type) => type === 'k1'),
    isCrealityKlipperPrinter: vi.fn((type) => ['k1-klipper', 'k2'].includes(type)),
    isAnycubicLanPrinter: vi.fn((type) => type === 'kobra3maxlan'),
    TIMEOUTS: { CAMERA_MS: 5000 },
}))

vi.mock('../../../../src/utils/http-agents.js', () => ({
    cameraHttpAgent: {},
}))

vi.mock('../../../../src/printers/anycubic/anycubic-connection.js', () => ({
    getAnycubicLanClient: vi.fn(),
}))

vi.mock('../../../../src/printers/creality/k1-native-connection.js', () => ({
    pauseK1NativePrint: vi.fn(),
    resumeK1NativePrint: vi.fn(),
    cancelK1NativePrint: vi.fn(),
}))

import { getPrinters, getPrinterByHost } from '../../../../src/services/printer-manager.js'
import printersRouter from '../../../../src/api/routes/printers.js'

describe('printers routes', () => {
    let app

    beforeEach(() => {
        vi.clearAllMocks()
        vi.spyOn(console, 'log').mockImplementation(() => {})
        vi.spyOn(console, 'error').mockImplementation(() => {})

        app = express()
        app.use(express.json())
        app.use('/printers', printersRouter)
    })

    afterEach(() => {
        vi.restoreAllMocks()
    })

    describe('GET /printers', () => {
        it('should return printers list', async () => {
            const mockPrinters = [
                { _id: '1', name: 'Printer 1', host: '192.168.1.100' },
                { _id: '2', name: 'Printer 2', host: '192.168.1.101' },
            ]
            getPrinters.mockReturnValue(mockPrinters)

            const response = await request(app).get('/printers')

            expect(response.status).toBe(200)
            expect(response.body).toHaveLength(2)
            expect(response.body[0].name).toBe('Printer 1')
        })

        it('should return 503 if printers not loaded', async () => {
            getPrinters.mockReturnValue(null)

            const response = await request(app).get('/printers')

            expect(response.status).toBe(503)
            expect(response.text).toBe('Printers not loaded yet')
        })

        it('should return 503 if printers is not an array', async () => {
            getPrinters.mockReturnValue({})

            const response = await request(app).get('/printers')

            expect(response.status).toBe(503)
        })
    })

    describe('GET /printers/status', () => {
        it('should return printer status', async () => {
            const mockPrinter = {
                type: 'bambu',
                model: 'P1S',
                name: 'Test Printer',
                host: '192.168.1.100',
                serial: 'ABC123',
                state: { online: true, status: 'IDLE' },
            }
            getPrinters.mockReturnValue([mockPrinter])
            getPrinterByHost.mockReturnValue(mockPrinter)

            const response = await request(app)
                .get('/printers/status')
                .query({ host: '192.168.1.100' })

            expect(response.status).toBe(200)
            expect(response.body.name).toBe('Test Printer')
            expect(response.body.state.online).toBe(true)
        })

        it('should return 400 if host not provided', async () => {
            getPrinters.mockReturnValue([])

            const response = await request(app).get('/printers/status')

            expect(response.status).toBe(400)
            expect(response.text).toBe('Bad request')
        })

        it('should return 400 if printer not found', async () => {
            getPrinters.mockReturnValue([])
            getPrinterByHost.mockReturnValue(null)

            const response = await request(app)
                .get('/printers/status')
                .query({ host: 'unknown' })

            expect(response.status).toBe(400)
        })
    })

    describe('POST /printers/execute', () => {
        it('should return 400 if host not provided', async () => {
            const response = await request(app)
                .post('/printers/execute')
                .send({ command: 'pause' })

            expect(response.status).toBe(400)
        })

        it('should return 400 if command not provided', async () => {
            const mockPrinter = { type: 'bambu', host: '192.168.1.100' }
            getPrinters.mockReturnValue([mockPrinter])
            getPrinterByHost.mockReturnValue(mockPrinter)

            const response = await request(app)
                .post('/printers/execute')
                .query({ host: '192.168.1.100' })
                .send({})

            expect(response.status).toBe(400)
        })

        it('should return 503 if bambu printer not connected', async () => {
            const mockPrinter = { type: 'bambu', host: '192.168.1.100', connection: null }
            getPrinters.mockReturnValue([mockPrinter])
            getPrinterByHost.mockReturnValue(mockPrinter)

            const response = await request(app)
                .post('/printers/execute')
                .query({ host: '192.168.1.100' })
                .send({ command: 'print' })

            expect(response.status).toBe(503)
            expect(response.text).toBe('Printer not connected')
        })

        it('should send command to bambu printer', async () => {
            const mockSendCommand = vi.fn()
            const mockPrinter = {
                type: 'bambu',
                name: 'Bambu Printer',
                host: '192.168.1.100',
                connection: { sendCommand: mockSendCommand },
            }
            getPrinters.mockReturnValue([mockPrinter])
            getPrinterByHost.mockReturnValue(mockPrinter)

            const response = await request(app)
                .post('/printers/execute')
                .query({ host: '192.168.1.100' })
                .send({ command: 'print', parameters: { param1: 'value1' } })

            expect(response.status).toBe(200)
            expect(response.body).toEqual({ success: true, command: 'print' })
            expect(mockSendCommand).toHaveBeenCalled()
        })
    })
})

