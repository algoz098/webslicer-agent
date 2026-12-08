import { describe, it, expect, vi } from 'vitest'
import sharp from 'sharp'
import {
    escapeAppleScriptString,
    buildMacNotificationScript,
} from '../../../src/services/macos-notifier.js'
import {
    isPrinterPrinting,
    clampProbability,
    computeResizeDimensions,
    createSpaghettiDetector,
} from '../../../src/services/spaghetti-detector.js'

describe('macos-notifier', () => {
    it('escapes quotes, backslashes and newlines for AppleScript', () => {
        const escaped = escapeAppleScriptString('Alerta "A1"\nlinha\\2')
        expect(escaped).toBe('Alerta \\"A1\\" linha\\\\2')
    })

    it('builds display notification AppleScript with title, subtitle and sound', () => {
        const script = buildMacNotificationScript({
            title: 'Arcode3D',
            subtitle: 'Bambu A1',
            message: 'Espagueti 82%',
            sound: 'Glass',
        })
        expect(script).toContain('display notification "Espagueti 82%"')
        expect(script).toContain('with title "Arcode3D"')
        expect(script).toContain('subtitle "Bambu A1"')
        expect(script).toContain('sound name "Glass"')
    })
})

describe('spaghetti-detector helpers', () => {
    it('detects printing status across printer dialects', () => {
        expect(isPrinterPrinting({ state: { status: 'PRINTING' } })).toBe(true)
        expect(isPrinterPrinting({ state: { status: 'running' } })).toBe(true)
        expect(isPrinterPrinting({ state: { status: 'IDLE' } })).toBe(false)
        expect(isPrinterPrinting({})).toBe(false)
    })

    it('clamps probability safely', () => {
        expect(clampProbability(0.75)).toBe(0.75)
        expect(clampProbability(1.5)).toBe(1)
        expect(clampProbability(-0.2)).toBe(0)
        expect(clampProbability(Number.NaN)).toBe(0)
    })

    it('computes resize dimensions keeping shortest side >= cropSize', () => {
        expect(computeResizeDimensions(1280, 720, 293, 256)).toEqual({ width: 521, height: 293 })
        expect(computeResizeDimensions(100, 100, 293, 256)).toEqual({ width: 293, height: 293 })
    })
})

describe('createSpaghettiDetector', () => {
    it('runs detection cycle, triggers notification over threshold, and respects cooldown', async () => {
        const sampleJpeg = await sharp({
            create: { width: 320, height: 240, channels: 3, background: { r: 120, g: 120, b: 120 } },
        }).jpeg().toBuffer()

        const notify = vi.fn().mockResolvedValue({ sent: true })
        const mockSession = {
            inputNames: ['input'],
            outputNames: ['output'],
            run: vi.fn().mockResolvedValue({ output: { data: new Float32Array([0.82]) } }),
        }
        const mockOrt = {
            InferenceSession: { create: vi.fn().mockResolvedValue(mockSession) },
            Tensor: class MockTensor {
                constructor(type, data, dims) {
                    this.type = type
                    this.data = data
                    this.dims = dims
                }
            },
        }

        const printer = {
            host: '192.168.1.50',
            name: 'Bambu A1',
            type: 'a1 0.4',
            model: 'A1',
            state: { online: true, status: 'PRINTING' },
        }

        const detector = createSpaghettiDetector({
            ort: mockOrt,
            sharp,
            getPrinters: () => [printer],
            getPrinterSnapshot: () => ({ data: sampleJpeg, timestamp: Date.now() }),
            isSnapshotValid: () => true,
            notify,
        })

        detector.updateConfig({ thresholdPct: 75, consecutiveRequired: 1, alertCooldownMs: 60000 })
        const state1 = await detector.runDetectionCycle({ force: true })

        expect(state1.printers).toHaveLength(1)
        expect(state1.printers[0].percentage).toBe(82)
        expect(state1.printers[0].detected).toBe(true)
        expect(notify).toHaveBeenCalledTimes(1)
        expect(state1.recentAlerts).toHaveLength(1)

        // Second cycle immediately after should respect alertCooldownMs
        await detector.runDetectionCycle({ force: true })
        expect(notify).toHaveBeenCalledTimes(1)

        // Raising threshold above 82% updates detected flag immediately
        detector.updateConfig({ thresholdPct: 90 })
        const state2 = detector.getState()
        expect(state2.printers[0].detected).toBe(false)
    })
})
