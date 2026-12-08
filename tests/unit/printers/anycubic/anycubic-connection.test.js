import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'events'

// Mock do cliente LAN
const mockLanClientEmitter = new EventEmitter()
const mockLanClient = {
    emitter: mockLanClientEmitter,
    connect: vi.fn().mockResolvedValue(),
    disconnect: vi.fn(),
    isConnected: vi.fn().mockReturnValue(true),
    queryPrinterInfo: vi.fn(),
    queryMultiColorBox: vi.fn(),
}

// Mock das dependencias
vi.mock('../../../../src/printers/anycubic/anycubic-lan-client.js', () => ({
    createAnycubicLanClient: vi.fn(() => mockLanClient),
    findPrinterCredentials: vi.fn(),
    discoverPrinters: vi.fn().mockResolvedValue([]),
}))

vi.mock('../../../../src/printers/anycubic/anycubic-cloud-client.js', () => ({
    createAnycubicCloudClient: vi.fn(),
}))

vi.mock('../../../../src/printers/anycubic/anycubic-mqtt-client.js', () => ({
    createAnycubicMqttClient: vi.fn(),
    mapPrintStatus: vi.fn((status) => {
        const map = { 0: 'IDLE', 1: 'PRINTING', 2: 'PAUSED' }
        return map[status] || 'UNKNOWN'
    }),
}))

vi.mock('../../../../src/utils/reconnect-manager.js', () => ({
    createReconnectManager: vi.fn(() => ({
        resetAttempts: vi.fn(),
        scheduleReconnect: vi.fn(),
        stop: vi.fn(),
    })),
}))

import {
    connectToAnycubicPrinterLan,
    disconnectAnycubicPrinterLan,
    getAnycubicLanClient,
    normalizeColor,
    processAceState,
} from '../../../../src/printers/anycubic/anycubic-connection.js'

import { createAnycubicLanClient } from '../../../../src/printers/anycubic/anycubic-lan-client.js'

describe('Anycubic LAN Connection', () => {
    let printer

    beforeEach(() => {
        vi.clearAllMocks()
        mockLanClientEmitter.removeAllListeners()

        printer = {
            name: 'Test Printer',
            ip: '192.168.1.100',
            deviceId: 'abc123',
            modelId: '20026',
            username: 'testuser',
            password: 'testpass',
        }
    })

    afterEach(() => {
        if (printer.pollingInterval) {
            clearInterval(printer.pollingInterval)
        }
    })

    describe('connectToAnycubicPrinterLan', () => {
        it('should throw error if IP is missing', async () => {
            delete printer.ip
            delete printer.host

            await expect(connectToAnycubicPrinterLan(printer))
                .rejects.toThrow('requires IP address')
        })

        it('should use host as fallback for ip', async () => {
            delete printer.ip
            printer.host = '192.168.1.200'

            await connectToAnycubicPrinterLan(printer)

            expect(printer.ip).toBe('192.168.1.200')
        })

        it('should throw error if credentials are missing', async () => {
            delete printer.username

            await expect(connectToAnycubicPrinterLan(printer))
                .rejects.toThrow('Credenciais MQTT nao encontradas')
        })

        it('should connect successfully with valid credentials', async () => {
            await connectToAnycubicPrinterLan(printer)

            expect(createAnycubicLanClient).toHaveBeenCalledWith({
                ip: '192.168.1.100',
                username: 'testuser',
                password: 'testpass',
                deviceId: 'abc123',
                modeId: '20026',
                name: 'Test Printer',
            })
            expect(mockLanClient.connect).toHaveBeenCalled()
            expect(printer.lanEnabled).toBe(true)
            expect(printer.connectionMode).toBe('lan')
        })

        it('should set printer online when receiving printerInfo event', async () => {
            await connectToAnycubicPrinterLan(printer)

            mockLanClientEmitter.emit('printerInfo', {
                state: 'printing',
                online: true,
                progress: 50,
            })

            expect(printer.state.online).toBe(true)
            expect(printer.state.status).toBe('PRINTING')
            expect(printer.state.progress).toBe(50)
        })

        it('should set printer online when receiving statusUpdate event', async () => {
            await connectToAnycubicPrinterLan(printer)

            mockLanClientEmitter.emit('statusUpdate', {
                state: 'idle',
                online: true,
                progress: 0,
            })

            expect(printer.state.online).toBe(true)
            expect(printer.state.status).toBe('IDLE')
        })

        it('should update progress from workReport event', async () => {
            await connectToAnycubicPrinterLan(printer)

            mockLanClientEmitter.emit('workReport', {
                filename: 'test.gcode',
                progress: 75,
                currentLayer: 50,
                totalLayers: 100,
                state: 'printing',
            })

            expect(printer.state.file).toBe('test.gcode')
            expect(printer.state.progress).toBe(75)
            expect(printer.state.currentLayer).toBe(50)
            expect(printer.state.totalLayers).toBe(100)
            expect(printer.state.status).toBe('PRINTING')
        })

        it('should set offline on disconnect event', async () => {
            await connectToAnycubicPrinterLan(printer)
            printer.state = { online: true }

            mockLanClientEmitter.emit('disconnected')

            expect(printer.state.online).toBe(false)
        })

        it('should convert state to uppercase STATUS', async () => {
            await connectToAnycubicPrinterLan(printer)

            // Teste com diferentes estados
            mockLanClientEmitter.emit('printerInfo', { state: 'printing' })
            expect(printer.state.status).toBe('PRINTING')

            mockLanClientEmitter.emit('statusUpdate', { state: 'paused' })
            expect(printer.state.status).toBe('PAUSED')

            mockLanClientEmitter.emit('workReport', { state: 'idle' })
            expect(printer.state.status).toBe('IDLE')
        })
    })

    describe('disconnectAnycubicPrinterLan', () => {
        it('should disconnect and cleanup', async () => {
            await connectToAnycubicPrinterLan(printer)

            disconnectAnycubicPrinterLan(printer)

            expect(mockLanClient.disconnect).toHaveBeenCalled()
            expect(printer.lanClient).toBeNull()
            expect(printer.lanEnabled).toBe(false)
        })

        it('should clear polling interval', async () => {
            await connectToAnycubicPrinterLan(printer)
            const intervalId = printer.pollingInterval

            disconnectAnycubicPrinterLan(printer)

            expect(printer.pollingInterval).toBeNull()
        })
    })

    describe('getAnycubicLanClient', () => {
        it('should return lanClient when connected', async () => {
            await connectToAnycubicPrinterLan(printer)

            const client = getAnycubicLanClient(printer)

            expect(client).toBe(mockLanClient)
        })

        it('should throw error when not connected', () => {
            expect(() => getAnycubicLanClient(printer))
                .toThrow('not connected via LAN')
        })
    })
})

describe('normalizeColor', () => {
    it('should return null for null input', () => {
        expect(normalizeColor(null)).toBeNull()
    })

    it('should return null for undefined input', () => {
        expect(normalizeColor(undefined)).toBeNull()
    })

    it('should convert array [r, g, b] to object {r, g, b}', () => {
        const result = normalizeColor([255, 128, 0])
        expect(result).toEqual({ r: 255, g: 128, b: 0 })
    })

    it('should pass through object {r, g, b} unchanged', () => {
        const color = { r: 100, g: 200, b: 50 }
        const result = normalizeColor(color)
        expect(result).toEqual({ r: 100, g: 200, b: 50 })
    })

    it('should handle black color [0, 0, 0]', () => {
        const result = normalizeColor([0, 0, 0])
        expect(result).toEqual({ r: 0, g: 0, b: 0 })
    })

    it('should handle white color [255, 255, 255]', () => {
        const result = normalizeColor([255, 255, 255])
        expect(result).toEqual({ r: 255, g: 255, b: 255 })
    })

    it('should return null for invalid object without r property', () => {
        const result = normalizeColor({ x: 1, y: 2 })
        expect(result).toBeNull()
    })

    it('should return null for string input', () => {
        const result = normalizeColor('#FF0000')
        expect(result).toBeNull()
    })
})

describe('processAceState', () => {
    it('should return null for null input', () => {
        expect(processAceState(null)).toBeNull()
    })

    it('should return null for undefined input', () => {
        expect(processAceState(undefined)).toBeNull()
    })

    it('should return null for non-array input', () => {
        expect(processAceState({})).toBeNull()
        expect(processAceState('string')).toBeNull()
    })

    it('should process ACE data with array color format', () => {
        const aceData = [{
            id: 0,
            status: 1,
            slots: [
                { index: 0, color: [255, 0, 0], type: 'PLA' },
                { index: 1, color: [0, 255, 0], type: 'PETG' },
            ]
        }]

        const result = processAceState(aceData)

        expect(result).toHaveLength(1)
        expect(result[0].id).toBe(0)
        expect(result[0].connected).toBe(true)
        expect(result[0].slots).toHaveLength(2)
        expect(result[0].slots[0].color).toEqual({ r: 255, g: 0, b: 0 })
        expect(result[0].slots[0].materialType).toBe('PLA')
        expect(result[0].slots[1].color).toEqual({ r: 0, g: 255, b: 0 })
        expect(result[0].slots[1].materialType).toBe('PETG')
    })

    it('should process ACE data with object color format (from LAN client)', () => {
        const aceData = [{
            id: 0,
            connected: true,
            slots: [
                { index: 0, color: { r: 255, g: 128, b: 0 }, materialType: 'PLA' },
                { index: 1, color: { r: 0, g: 0, b: 255 }, materialType: 'ABS' },
            ]
        }]

        const result = processAceState(aceData)

        expect(result).toHaveLength(1)
        expect(result[0].connected).toBe(true)
        expect(result[0].slots[0].color).toEqual({ r: 255, g: 128, b: 0 })
        expect(result[0].slots[0].materialType).toBe('PLA')
        expect(result[0].slots[1].color).toEqual({ r: 0, g: 0, b: 255 })
        expect(result[0].slots[1].materialType).toBe('ABS')
    })

    it('should handle empty slots', () => {
        const aceData = [{
            id: 0,
            status: 1,
            slots: [
                { index: 0, color: null, type: null },
                { index: 1, color: [255, 0, 0], type: 'PLA' },
            ]
        }]

        const result = processAceState(aceData)

        expect(result[0].slots[0].color).toBeNull()
        expect(result[0].slots[1].color).toEqual({ r: 255, g: 0, b: 0 })
    })

    it('should handle ACE without slots', () => {
        const aceData = [{
            id: 0,
            status: 1,
        }]

        const result = processAceState(aceData)

        expect(result[0].slots).toEqual([])
    })

    it('should handle multiple ACE units', () => {
        const aceData = [
            { id: 0, status: 1, slots: [{ index: 0, color: [255, 0, 0], type: 'PLA' }] },
            { id: 1, status: 1, slots: [{ index: 0, color: [0, 255, 0], type: 'PETG' }] },
        ]

        const result = processAceState(aceData)

        expect(result).toHaveLength(2)
        expect(result[0].id).toBe(0)
        expect(result[1].id).toBe(1)
    })

    it('should handle drying status', () => {
        const aceData = [{
            id: 0,
            status: 1,
            drying_status: { status: 1, target_temp: 50, remain_time: 3600 },
            humidity: 45,
            temp: 35,
            slots: []
        }]

        const result = processAceState(aceData)

        expect(result[0].drying).toBe(true)
        expect(result[0].dryingTemp).toBe(50)
        expect(result[0].dryingRemaining).toBe(3600)
        expect(result[0].humidity).toBe(45)
        expect(result[0].temperature).toBe(35)
    })
})

