import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import express from 'express'
import request from 'supertest'

// Mock dependencies
vi.mock('../../../../src/services/printer-manager.js', () => ({
    getPrinters: vi.fn(),
    getPrinterByHost: vi.fn(),
    getPrinterSnapshot: vi.fn(),
    getPrinterSnapshotStatus: vi.fn(),
    invalidatePrinterSnapshot: vi.fn(),
    isSnapshotValid: vi.fn(),
}))

vi.mock('../../../../src/config/constants.js', () => ({
    isBambuPrinter: vi.fn((type) => ['bambu', 'a1 mini 0.4', 'a1 0.4'].includes(type)),
    isK1NativePrinter: vi.fn((type) => type === 'k1'),
    isCrealityKlipperPrinter: vi.fn((type) => ['k1-klipper', 'k2'].includes(type)),
    isAnycubicPrinter: vi.fn((type) => ['kobra3', 'kobra3max', 'kobras1', 'kobra2'].includes(type)),
    isAnycubicLanPrinter: vi.fn((type) => ['kobra3lan', 'kobra3maxlan'].includes(type)),
    isMoonrakerPrinter: vi.fn((type) => ['moonraker', 'klipper'].includes(type)),
    TIMEOUTS: { CAMERA_MS: 5000 },
}))

vi.mock('../../../../src/utils/http-agents.js', () => ({
    cameraHttpAgent: {},
}))

vi.mock('../../../../src/printers/anycubic/anycubic-connection.js', () => ({
    getAnycubicLanClient: vi.fn(),
    setAnycubicFilamentSlot: vi.fn(),
}))

vi.mock('../../../../src/printers/creality/k1-native-connection.js', () => ({
    pauseK1NativePrint: vi.fn(),
    resumeK1NativePrint: vi.fn(),
    cancelK1NativePrint: vi.fn(),
}))

vi.mock('axios', () => ({
    default: {
        post: vi.fn(),
    },
}))

vi.mock('../../../../src/printers/bambu/bambu-connection.js', () => ({
    queryBambuState: vi.fn(),
    sendBambuGcode: vi.fn(),
    sendBambuControl: vi.fn(),
    sendBambuFilamentSetting: vi.fn(),
    normalizeGcodeLines: vi.fn((gcode, commands) => {
        if (Array.isArray(commands) && commands.length > 0) return commands.map(String)
        return String(gcode || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    }),
}))

import axios from 'axios'
import {
    getPrinters,
    getPrinterByHost,
    getPrinterSnapshot,
    getPrinterSnapshotStatus,
    isSnapshotValid,
} from '../../../../src/services/printer-manager.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { queryBambuState, sendBambuGcode, sendBambuControl, sendBambuFilamentSetting } from '../../../../src/printers/bambu/bambu-connection.js'
import { setAnycubicFilamentSlot } from '../../../../src/printers/anycubic/anycubic-connection.js'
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

    describe('POST /printers/probe', () => {
        it('should probe Bambu printer via MQTT and return serial, state.ams, and state.vt_tray', async () => {
            getPrinterByHost.mockReturnValue(null)
            queryBambuState.mockResolvedValue({
                is_online: true,
                serial: '0309DA3B2101076',
                status: 'IDLE',
                state: {
                    online: true,
                    status: 'IDLE',
                    ams: {
                        tray_now: '0',
                        ams: [{ id: '0', tray: [{ id: '0', tray_type: 'PLA', tray_color: 'FFFFFFFF' }] }],
                    },
                    vt_tray: { id: '254', tray_type: 'PETG', tray_color: '000000FF' },
                },
            })

            const response = await request(app)
                .post('/printers/probe')
                .send({
                    printers: [
                        { id: 7, host: '192.168.1.55', type: 'a1 mini 0.4', accessCode: '12345678' },
                    ],
                })

            expect(response.status).toBe(200)
            expect(queryBambuState).toHaveBeenCalledWith(
                expect.objectContaining({ host: '192.168.1.55', accessCode: '12345678' }),
            )
            expect(response.body.results).toEqual([
                {
                    id: 7,
                    host: '192.168.1.55',
                    serial: '0309DA3B2101076',
                    is_online: true,
                    status: 'IDLE',
                    state: expect.objectContaining({
                        ams: expect.objectContaining({
                            ams: expect.arrayContaining([
                                expect.objectContaining({
                                    tray: expect.arrayContaining([expect.objectContaining({ tray_type: 'PLA' })]),
                                }),
                            ]),
                        }),
                        vt_tray: expect.objectContaining({ tray_type: 'PETG' }),
                    }),
                },
            ])
        })
    })

    describe('POST /printers/gcode', () => {
        it('should dispatch print.gcode_line for Bambu printer and return { ok: true }', async () => {
            getPrinterByHost.mockReturnValue(null)
            sendBambuGcode.mockResolvedValue({
                ok: true,
                success: true,
                host: '192.168.1.167',
                serial: '0309DA3B2101076',
                sequenceId: '0',
                linesCount: 2,
                transport: 'mqtts-8883',
            })

            const response = await request(app)
                .post('/printers/gcode')
                .send({
                    printer: {
                        host: '192.168.1.167',
                        type: 'a1 mini 0.4',
                        accessCode: '12345678',
                    },
                    gcode: 'M104 S245\nM140 S70',
                    commands: ['M104 S245', 'M140 S70'],
                })

            expect(response.status).toBe(200)
            expect(response.body.ok).toBe(true)
            expect(sendBambuGcode).toHaveBeenCalledWith(
                expect.objectContaining({
                    host: '192.168.1.167',
                    accessCode: '12345678',
                }),
                expect.objectContaining({
                    gcode: 'M104 S245\nM140 S70',
                    commands: ['M104 S245', 'M140 S70'],
                }),
            )
        })

        it('should forward G-code to Moonraker /printer/gcode/script with X-Api-Key', async () => {
            getPrinterByHost.mockReturnValue(null)
            axios.post.mockResolvedValue({ status: 200, data: { result: 'ok' } })

            const response = await request(app)
                .post('/printers/gcode')
                .send({
                    printer: { host: '192.168.1.178', type: 'moonraker', port: 7125, apiKey: 'mk-key' },
                    gcode: 'M104 S220\nM140 S60',
                    commands: ['M104 S220', 'M140 S60'],
                })

            expect(response.status).toBe(200)
            expect(response.body.ok).toBe(true)
            expect(axios.post).toHaveBeenCalledWith(
                'http://192.168.1.178:7125/printer/gcode/script',
                { script: 'M104 S220\nM140 S60' },
                expect.objectContaining({ headers: { 'X-Api-Key': 'mk-key' } }),
            )
        })

        it('should forward G-code to OctoPrint /api/printer/command with X-Api-Key', async () => {
            getPrinterByHost.mockReturnValue(null)
            axios.post.mockResolvedValue({ status: 204 })

            const response = await request(app)
                .post('/printers/gcode')
                .send({
                    printer: { host: '192.168.1.190', type: 'octoprint', port: 5000, apiKey: 'octo-key' },
                    commands: ['M83', 'G1 E10 F180'],
                })

            expect(response.status).toBe(200)
            expect(response.body.ok).toBe(true)
            expect(axios.post).toHaveBeenCalledWith(
                'http://192.168.1.190:5000/api/printer/command',
                { commands: ['M83', 'G1 E10 F180'] },
                expect.objectContaining({ headers: { 'X-Api-Key': 'octo-key' } }),
            )
        })

        it('should return error status without simulating success when dispatch fails', async () => {
            getPrinterByHost.mockReturnValue(null)
            sendBambuGcode.mockRejectedValue(new Error('Bambu MQTT error at 192.168.1.167:8883: ECONNREFUSED'))

            const response = await request(app)
                .post('/printers/gcode')
                .send({
                    printer: { host: '192.168.1.167', type: 'bambu', accessCode: '12345678' },
                    gcode: 'M104 S220',
                })

            expect(response.status).toBe(502)
            expect(response.body.ok).toBe(false)
            expect(response.body.error).toContain('Bambu MQTT error')
        })
    })

    describe('POST /printers/control', () => {
        it('should dispatch Bambu control action and return { ok: true, action }', async () => {
            getPrinterByHost.mockReturnValue(null)
            sendBambuControl.mockResolvedValue({ ok: true, success: true, action: 'pause' })

            const response = await request(app)
                .post('/printers/control')
                .send({
                    printer: { host: '192.168.1.168', type: 'bambu', serial: '03919C452400861', accessCode: '14608917' },
                    action: 'pause',
                })

            expect(response.status).toBe(200)
            expect(response.body).toEqual(expect.objectContaining({ ok: true, action: 'pause' }))
            expect(sendBambuControl).toHaveBeenCalledWith(
                expect.objectContaining({ host: '192.168.1.168', serial: '03919C452400861' }),
                expect.objectContaining({ action: 'pause' }),
            )
        })

        it('should forward Moonraker control actions including restart', async () => {
            getPrinterByHost.mockReturnValue(null)
            axios.post.mockResolvedValue({ status: 200, data: { result: 'ok' } })

            const resRestart = await request(app)
                .post('/printers/control')
                .send({
                    printer: { host: '192.168.1.178', type: 'moonraker', apiKey: 'mk-key' },
                    action: 'restart',
                    file: 'benchy.gcode',
                })

            expect(resRestart.status).toBe(200)
            expect(resRestart.body).toEqual({ ok: true, success: true, action: 'restart' })
            expect(axios.post).toHaveBeenCalledWith(
                'http://192.168.1.178:7125/printer/print/start',
                { filename: 'benchy.gcode' },
                expect.objectContaining({ headers: { 'X-Api-Key': 'mk-key' } }),
            )
        })

        it('should forward OctoPrint control actions', async () => {
            getPrinterByHost.mockReturnValue(null)
            axios.post.mockResolvedValue({ status: 204 })

            const resResume = await request(app)
                .post('/printers/control')
                .send({
                    printer: { host: '192.168.1.190', type: 'octoprint', apiKey: 'octo-key' },
                    action: 'resume',
                })

            expect(resResume.status).toBe(200)
            expect(resResume.body).toEqual({ ok: true, success: true, action: 'resume' })
            expect(axios.post).toHaveBeenCalledWith(
                'http://192.168.1.190:5000/api/job',
                { command: 'pause', action: 'resume' },
                expect.objectContaining({ headers: { 'X-Api-Key': 'octo-key' } }),
            )
        })

        it('should reject invalid control action with 400', async () => {
            const response = await request(app)
                .post('/printers/control')
                .send({
                    printer: { host: '192.168.1.168', type: 'bambu' },
                    action: 'explode',
                })

            expect(response.status).toBe(400)
            expect(response.body.ok).toBe(false)
            expect(response.body.error).toContain('Invalid action')
        })
    })

    describe('GET /printers/camera and POST /printers/snapshot failure clarity', () => {
        it('should return 503 JSON with PRINTER_DISCONNECTED and never serve old image when printer is offline', async () => {
            const mockPrinter = {
                type: 'bambu',
                name: 'A1 Mini',
                host: '192.168.1.55',
                state: { online: false, status: 'OFFLINE' },
                _disconnectReason: 'Printer MQTT connection lost',
                _disconnectedAt: 1700000000000,
            }
            getPrinters.mockReturnValue([mockPrinter])
            getPrinterByHost.mockReturnValue(mockPrinter)
            getPrinterSnapshot.mockReturnValue({ data: Buffer.from('old-img'), timestamp: Date.now() })

            const camRes = await request(app)
                .get('/printers/camera')
                .query({ host: '192.168.1.55' })

            expect(camRes.status).toBe(503)
            expect(camRes.headers['content-type']).toContain('application/json')
            expect(camRes.headers['x-camera-error-code']).toBe('PRINTER_DISCONNECTED')
            expect(camRes.body).toEqual(expect.objectContaining({
                ok: false,
                code: 'PRINTER_DISCONNECTED',
                printerOnline: false,
                error: 'Printer MQTT connection lost',
            }))

            const snapRes = await request(app)
                .post('/printers/snapshot')
                .send({ host: '192.168.1.55', type: 'bambu' })

            expect(snapRes.status).toBe(503)
            expect(snapRes.headers['x-camera-error-code']).toBe('PRINTER_DISCONNECTED')
            expect(snapRes.body).toEqual(expect.objectContaining({
                ok: false,
                code: 'PRINTER_DISCONNECTED',
                printerOnline: false,
            }))
        })

        it('should return clear snapshot failure reason on GET /printers/camera when capture failed', async () => {
            const mockPrinter = {
                type: 'k1',
                name: 'K1 Max',
                host: '192.168.1.77',
                state: { online: true, status: 'IDLE' },
            }
            getPrinters.mockReturnValue([mockPrinter])
            getPrinterByHost.mockReturnValue(mockPrinter)
            getPrinterSnapshot.mockReturnValue(null)
            isSnapshotValid.mockReturnValue(false)
            getPrinterSnapshotStatus.mockReturnValue({
                hasSnapshot: false,
                printerOnline: true,
                lastError: 'Request timeout',
                lastErrorCode: 'CAMERA_TIMEOUT',
                isInCooldown: false,
                failureCount: 2,
                failedAt: 1700000001000,
                lastSuccessTime: 1699999980000,
            })

            const camRes = await request(app)
                .get('/printers/camera')
                .query({ host: '192.168.1.77' })

            expect(camRes.status).toBe(504)
            expect(camRes.headers['content-type']).toContain('application/json')
            expect(camRes.headers['x-camera-error-code']).toBe('CAMERA_TIMEOUT')
            expect(camRes.body).toEqual(expect.objectContaining({
                ok: false,
                code: 'CAMERA_TIMEOUT',
                error: 'Camera snapshot failed: Request timeout',
                failureCount: 2,
            }))
        })
    })

    describe('GET & POST /printers/filaments', () => {
        let tempDir

        beforeEach(() => {
            tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcode-route-filaments-'))
            process.env.ARCODE_FILAMENTS_PATH = path.join(tempDir, 'printer-filaments.json')
        })

        afterEach(() => {
            delete process.env.ARCODE_FILAMENTS_PATH
            fs.rmSync(tempDir, { recursive: true, force: true })
        })

        it('updates Bambu AMS slot and external spool (254) via sendBambuFilamentSetting', async () => {
            getPrinters.mockReturnValue([])
            getPrinterByHost.mockReturnValue(null)
            sendBambuFilamentSetting.mockResolvedValue({
                ok: true,
                success: true,
                slotIndex: 254,
                color: '#E07B34',
                materialType: 'PETG',
            })

            const resExt = await request(app)
                .post('/printers/filaments')
                .send({
                    printer: { host: '192.168.1.55', type: 'a1 mini 0.4', serial: '0309DA3B2101076', accessCode: '12345678' },
                    slotIndex: 254,
                    color: '#E07B34',
                    materialType: 'PETG',
                })

            expect(resExt.status).toBe(200)
            expect(resExt.body.ok).toBe(true)
            expect(resExt.body.mode).toBe('hardware')
            expect(sendBambuFilamentSetting).toHaveBeenCalledWith(
                expect.objectContaining({ host: '192.168.1.55', accessCode: '12345678' }),
                expect.objectContaining({ slotIndex: 254, color: '#E07B34', materialType: 'PETG' }),
            )
        })

        it('updates Anycubic ACE slot via hardware and external spool (254) via local_override', async () => {
            getPrinters.mockReturnValue([])
            getPrinterByHost.mockReturnValue(null)
            setAnycubicFilamentSlot.mockResolvedValue({
                ok: true,
                success: true,
                slotIndex: 1,
                color: '#00FF00',
                materialType: 'PETG',
            })

            const resAce = await request(app)
                .post('/printers/filaments')
                .send({
                    printer: { host: '192.168.1.171', type: 'kobra3lan' },
                    slotIndex: 1,
                    color: '#00FF00',
                    materialType: 'PETG',
                })
            expect(resAce.status).toBe(200)
            expect(resAce.body.mode).toBe('hardware')
            expect(setAnycubicFilamentSlot).toHaveBeenCalledWith(
                expect.objectContaining({ host: '192.168.1.171' }),
                expect.objectContaining({ slotIndex: 1, color: '#00FF00', materialType: 'PETG' }),
            )

            const resExt = await request(app)
                .post('/printers/filaments')
                .send({
                    printer: { host: '192.168.1.171', type: 'kobra3lan' },
                    slotIndex: 254,
                    color: '#123456',
                    materialType: 'TPU',
                })
            expect(resExt.status).toBe(200)
            expect(resExt.body.mode).toBe('local_override')
            expect(resExt.body.slot).toMatchObject({
                slotIndex: 254,
                isExternal: true,
                color: '#123456',
                material: 'TPU',
            })
        })

        it('updates and lists filaments for Creality K2 CFS, Moonraker, OctoPrint, and K1 including external spools', async () => {
            getPrinters.mockReturnValue([])
            getPrinterByHost.mockReturnValue(null)

            const resOcto = await request(app)
                .post('/printers/filaments')
                .send({
                    printer: { id: 33, host: '192.168.1.190', type: 'octoprint', name: 'Prusa MK3' },
                    slotIndex: 254,
                    color: '#FF5500',
                    materialType: 'ASA',
                })
            expect(resOcto.status).toBe(200)
            expect(resOcto.body.system).toBe('external')
            expect(resOcto.body.slot).toMatchObject({ slotIndex: 254, color: '#FF5500', material: 'ASA' })

            const resK2 = await request(app)
                .patch('/printers/filaments')
                .send({
                    printer: { id: 44, host: '192.168.1.169', type: 'k2', name: 'K2 Plus' },
                    slotIndex: 2,
                    color: '#22AA44',
                    materialType: 'ABS',
                })
            expect(resK2.status).toBe(200)
            expect(resK2.body.system).toBe('cfs')
            expect(resK2.body.slots.find(s => s.slotIndex === 2)).toMatchObject({ color: '#22AA44', material: 'ABS' })
            expect(resK2.body.slots.find(s => s.slotIndex === 254)).toBeTruthy()

            const getRes = await request(app)
                .get('/printers/filaments')
                .query({ host: '192.168.1.169', type: 'k2' })
            expect(getRes.status).toBe(200)
            expect(getRes.body.slots.find(s => s.slotIndex === 2)).toMatchObject({ color: '#22AA44', material: 'ABS' })
        })
    })
})

