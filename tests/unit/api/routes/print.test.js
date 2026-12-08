import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import express from 'express'
import request from 'supertest'

// Mock dependencies
vi.mock('bambu-js', () => ({
    BambuPrinter: vi.fn().mockImplementation(() => ({
        connect: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined),
        manipulateFiles: vi.fn().mockResolvedValue(undefined),
    })),
}))

vi.mock('../../../../src/services/printer-manager.js', () => ({
    getPrinterByHost: vi.fn(),
}))

vi.mock('../../../../src/config/constants.js', () => ({
    isBambuPrinter: vi.fn((type) => ['bambu', 'a1 mini 0.4', 'a1 0.4'].includes(type)),
    isK1NativePrinter: vi.fn((type) => type === 'k1'),
    isCrealityKlipperPrinter: vi.fn((type) => ['k1-klipper', 'k2'].includes(type)),
    isAnycubicLanPrinter: vi.fn((type) => type === 'kobra3maxlan'),
}))

vi.mock('../../../../src/services/file-service.js', () => ({
    fetchMediaInfo: vi.fn(),
    createTempFilePath: vi.fn(),
    downloadMedia: vi.fn(),
    deleteTempFile: vi.fn(),
    uploadToCrealityPrinter: vi.fn(),
    uploadToK1Native: vi.fn(),
}))

vi.mock('../../../../src/printers/creality/k1-native-connection.js', () => ({
    startK1NativePrint: vi.fn(),
}))

vi.mock('../../../../src/printers/anycubic/anycubic-connection.js', () => ({
    getAnycubicLanClient: vi.fn(),
}))

vi.mock('../../../../src/printers/bambu/bambu-tls.js', () => ({
    resolveBambuSerialFromTls: vi.fn(),
}))

vi.mock('../../../../src/services/job-runner.js', () => ({
    handleDirectPrintPayload: vi.fn(),
}))

import { getPrinterByHost } from '../../../../src/services/printer-manager.js'
import {
    fetchMediaInfo,
    createTempFilePath,
    downloadMedia,
    deleteTempFile,
    uploadToCrealityPrinter,
    uploadToK1Native,
} from '../../../../src/services/file-service.js'
import { startK1NativePrint } from '../../../../src/printers/creality/k1-native-connection.js'
import { resolveBambuSerialFromTls } from '../../../../src/printers/bambu/bambu-tls.js'
import { handleDirectPrintPayload } from '../../../../src/services/job-runner.js'
import printRouter from '../../../../src/api/routes/print.js'

describe('print routes', () => {
    let app

    beforeEach(() => {
        vi.clearAllMocks()
        vi.spyOn(console, 'log').mockImplementation(() => {})
        vi.spyOn(console, 'error').mockImplementation(() => {})

        app = express()
        app.use(express.json())
        app.use('/print', printRouter)
    })

    afterEach(() => {
        vi.restoreAllMocks()
    })

    describe('GET /print/gcode/:mediaId/:printerHost', () => {
        it('should return 400 if printer not found', async () => {
            getPrinterByHost.mockReturnValue(null)

            const response = await request(app).get('/print/gcode/media123/unknown-host')

            expect(response.status).toBe(400)
            expect(response.text).toBe('Printer not found')
        })

        it('should return 500 if media info fetch fails', async () => {
            getPrinterByHost.mockReturnValue({ type: 'k1', host: '192.168.1.100' })
            fetchMediaInfo.mockRejectedValue(new Error('API error'))

            const response = await request(app).get('/print/gcode/media123/192.168.1.100')

            expect(response.status).toBe(500)
            expect(response.text).toBe('Error fetching media information')
        })

        it('should return 400 for invalid file type on Creality printer', async () => {
            getPrinterByHost.mockReturnValue({ type: 'k1', host: '192.168.1.100' })
            fetchMediaInfo.mockResolvedValue({ name: 'model.3mf' })

            const response = await request(app).get('/print/gcode/media123/192.168.1.100')

            expect(response.status).toBe(400)
            expect(response.text).toContain('This printer requires .gcode or .gcode.3mf files')
        })

        it('should return 400 for invalid file type on Bambu printer', async () => {
            getPrinterByHost.mockReturnValue({ type: 'bambu', host: '192.168.1.100' })
            fetchMediaInfo.mockResolvedValue({ name: 'model.gcode' })

            const response = await request(app).get('/print/gcode/media123/192.168.1.100')

            expect(response.status).toBe(400)
            expect(response.text).toContain('Bambu printers require .3mf or .gcode.3mf files')
        })

        it('should handle K1 native print successfully', async () => {
            const mockWs = { send: vi.fn() }
            getPrinterByHost.mockReturnValue({ type: 'k1', host: '192.168.1.100', ws: mockWs })
            fetchMediaInfo.mockResolvedValue({ name: 'test.gcode' })
            createTempFilePath.mockReturnValue('/tmp/test.gcode')
            downloadMedia.mockResolvedValue()
            uploadToK1Native.mockResolvedValue({ success: true })
            startK1NativePrint.mockResolvedValue()

            const response = await request(app).get('/print/gcode/media123/192.168.1.100')

            expect(response.status).toBe(200)
            expect(response.body.success).toBe(true)
            expect(uploadToK1Native).toHaveBeenCalled()
            expect(startK1NativePrint).toHaveBeenCalled()
            expect(deleteTempFile).toHaveBeenCalled()
        })

        it('should handle Creality Klipper print successfully', async () => {
            const mockWs = { send: vi.fn() }
            getPrinterByHost.mockReturnValue({ type: 'k1-klipper', host: '192.168.1.100', ws: mockWs })
            fetchMediaInfo.mockResolvedValue({ name: 'test.gcode' })
            createTempFilePath.mockReturnValue('/tmp/test.gcode')
            downloadMedia.mockResolvedValue()
            uploadToCrealityPrinter.mockResolvedValue({ success: true })

            const response = await request(app).get('/print/gcode/media123/192.168.1.100')

            expect(response.status).toBe(200)
            expect(response.body.success).toBe(true)
            expect(uploadToCrealityPrinter).toHaveBeenCalled()
            expect(mockWs.send).toHaveBeenCalled()
        })

        it('should return 503 if WebSocket not connected for Creality', async () => {
            getPrinterByHost.mockReturnValue({ type: 'k1-klipper', host: '192.168.1.100', ws: null })
            fetchMediaInfo.mockResolvedValue({ name: 'test.gcode' })
            createTempFilePath.mockReturnValue('/tmp/test.gcode')
            downloadMedia.mockResolvedValue()
            uploadToCrealityPrinter.mockResolvedValue({ success: true })

            const response = await request(app).get('/print/gcode/media123/192.168.1.100')

            expect(response.status).toBe(503)
            expect(response.text).toBe('WebSocket not connected to printer')
        })
    })

    describe('POST /print/direct', () => {
        it('should resolve Bambu serial from TLS port 8883 when printer.serial is empty and return resolvedSerial', async () => {
            resolveBambuSerialFromTls.mockResolvedValue('0309DA3B2101076')
            handleDirectPrintPayload.mockResolvedValue({
                success: true,
                remoteName: 'model.gcode.3mf',
                started: true,
                resolvedSerial: '0309DA3B2101076',
            })

            const response = await request(app)
                .post('/print/direct')
                .send({
                    fileBase64: Buffer.from('test').toString('base64'),
                    filename: 'model.3mf',
                    printer: {
                        type: 'a1 mini 0.4',
                        host: '192.168.1.55',
                        accessCode: '12345678',
                        serial: '',
                    },
                })

            expect(response.status).toBe(200)
            expect(resolveBambuSerialFromTls).toHaveBeenCalledWith('192.168.1.55', { ports: [8883, 990, 6000] })
            expect(handleDirectPrintPayload).toHaveBeenCalledWith(
                expect.objectContaining({
                    printer: expect.objectContaining({
                        host: '192.168.1.55',
                        accessCode: '12345678',
                        serial: '0309DA3B2101076',
                    }),
                }),
            )
            expect(response.body.resolvedSerial).toBe('0309DA3B2101076')
        })

        it('should return 400 when Bambu serial cannot be resolved from TLS', async () => {
            resolveBambuSerialFromTls.mockResolvedValue(null)

            const response = await request(app)
                .post('/print/direct')
                .send({
                    fileBase64: Buffer.from('test').toString('base64'),
                    filename: 'model.3mf',
                    printer: {
                        type: 'a1 mini 0.4',
                        host: '192.168.1.55',
                        accessCode: '12345678',
                    },
                })

            expect(response.status).toBe(400)
            expect(response.body.success).toBe(false)
            expect(response.body.error).toContain('Could not resolve Bambu serial')
        })
    })
})

