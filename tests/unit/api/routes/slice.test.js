import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import express from 'express'
import request from 'supertest'
import { Readable } from 'stream'

// Mock dependencies
vi.mock('../../../../src/services/file-service.js', () => ({
    fetchMediaInfo: vi.fn(),
    createTempFilePath: vi.fn(),
    downloadMedia: vi.fn(),
    deleteTempFile: vi.fn(),
    sendToSlicer: vi.fn(),
    proxyGcodeDownload: vi.fn(),
}))

import {
    fetchMediaInfo,
    createTempFilePath,
    downloadMedia,
    deleteTempFile,
    sendToSlicer,
    proxyGcodeDownload,
} from '../../../../src/services/file-service.js'
import { createSliceRouter } from '../../../../src/api/routes/slice.js'

describe('slice routes', () => {
    let app
    const slicerUrl = 'http://slicer.example.com'

    beforeEach(() => {
        vi.clearAllMocks()
        vi.spyOn(console, 'log').mockImplementation(() => {})
        vi.spyOn(console, 'error').mockImplementation(() => {})

        app = express()
        app.use(express.json())
        app.use('/slice', createSliceRouter(slicerUrl))
    })

    afterEach(() => {
        vi.restoreAllMocks()
    })

    describe('POST /slice/:mediaId', () => {
        it('should slice a valid STL file', async () => {
            const mediaInfo = { name: 'model.stl', id: 'media123' }
            fetchMediaInfo.mockResolvedValue(mediaInfo)
            createTempFilePath.mockReturnValue('/tmp/media123_model.stl')
            downloadMedia.mockResolvedValue()
            sendToSlicer.mockResolvedValue({ success: true, gcode: 'model.gcode' })

            const response = await request(app)
                .post('/slice/media123')
                .send({ printer: 'P1S', filament: 'PLA' })

            expect(response.status).toBe(200)
            expect(response.body.success).toBe(true)
            expect(fetchMediaInfo).toHaveBeenCalledWith('media123')
            expect(sendToSlicer).toHaveBeenCalledWith(
                slicerUrl,
                '/tmp/media123_model.stl',
                { printer: 'P1S', filament: 'PLA' }
            )
            expect(deleteTempFile).toHaveBeenCalled()
        })

        it('should slice a valid 3MF file', async () => {
            const mediaInfo = { name: 'model.3mf', id: 'media456' }
            fetchMediaInfo.mockResolvedValue(mediaInfo)
            createTempFilePath.mockReturnValue('/tmp/media456_model.3mf')
            downloadMedia.mockResolvedValue()
            sendToSlicer.mockResolvedValue({ success: true })

            const response = await request(app)
                .post('/slice/media456')
                .send({})

            expect(response.status).toBe(200)
        })

        it('should return 400 for invalid file type', async () => {
            fetchMediaInfo.mockResolvedValue({ name: 'document.pdf' })

            const response = await request(app)
                .post('/slice/media789')
                .send({})

            expect(response.status).toBe(400)
            expect(response.text).toBe('Invalid media type')
        })

        it('should return 400 for missing media info', async () => {
            fetchMediaInfo.mockResolvedValue(null)

            const response = await request(app)
                .post('/slice/missing')
                .send({})

            expect(response.status).toBe(400)
            expect(response.text).toBe('Media not found or invalid')
        })

        it('should return 500 on fetch error', async () => {
            fetchMediaInfo.mockRejectedValue(new Error('API error'))

            const response = await request(app)
                .post('/slice/error')
                .send({})

            expect(response.status).toBe(500)
            expect(response.text).toBe('Error fetching media information')
        })

        it('should return 500 on slice error', async () => {
            fetchMediaInfo.mockResolvedValue({ name: 'model.stl' })
            createTempFilePath.mockReturnValue('/tmp/model.stl')
            downloadMedia.mockResolvedValue()
            sendToSlicer.mockRejectedValue(new Error('Slicer error'))

            const response = await request(app)
                .post('/slice/error')
                .send({})

            expect(response.status).toBe(500)
            expect(deleteTempFile).toHaveBeenCalled()
        })
    })

    describe('GET /slice/gcode/:name', () => {
        it('should proxy gcode download', async () => {
            const mockStream = new Readable({
                read() {
                    this.push('G28 ; Home\nG1 X10 Y10\n')
                    this.push(null)
                },
            })
            proxyGcodeDownload.mockResolvedValue({ data: mockStream })

            const response = await request(app).get('/slice/gcode/model.gcode')

            expect(response.status).toBe(200)
            expect(response.headers['content-type']).toBe('application/octet-stream')
            expect(response.headers['content-disposition']).toContain('model.gcode')
        })

        it('should return 500 on proxy error', async () => {
            proxyGcodeDownload.mockRejectedValue(new Error('Connection error'))

            const response = await request(app).get('/slice/gcode/error.gcode')

            expect(response.status).toBe(500)
            expect(response.text).toBe('Error requesting gcode file')
        })
    })

    describe('slicer URL not configured', () => {
        it('should return 500 when slicerUrl is not set', async () => {
            const appNoSlicer = express()
            appNoSlicer.use(express.json())
            appNoSlicer.use('/slice', createSliceRouter(null))

            const response = await request(appNoSlicer)
                .post('/slice/media123')
                .send({})

            expect(response.status).toBe(500)
            expect(response.text).toBe('Slicer URL not loaded')
        })
    })
})

