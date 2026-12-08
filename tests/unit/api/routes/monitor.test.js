import { describe, it, expect, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { createMonitorRouter } from '../../../../src/api/routes/monitor.js'

describe('monitor routes', () => {
    function buildApp(mockDetector) {
        const app = express()
        app.use(express.json())
        app.use('/monitor', createMonitorRouter(mockDetector))
        return app
    }

    it('serves micro-UI HTML at GET /monitor', async () => {
        const app = buildApp({ getState: vi.fn() })
        const res = await request(app).get('/monitor')
        expect(res.status).toBe(200)
        expect(res.type).toContain('html')
        expect(res.text).toContain('Quadro de Threshold')
        expect(res.text).toContain('Filamentos das Impressoras')
    })

    it('returns state, updates config, scans and triggers test alert', async () => {
        const mockState = {
            config: { enabled: true, thresholdPct: 55, intervalMs: 5000, onlyWhenPrinting: false, consecutiveRequired: 1 },
            model: { loaded: true, name: 'Light' },
            printers: [],
            recentAlerts: [],
        }
        const detector = {
            getState: vi.fn().mockReturnValue(mockState),
            updateConfig: vi.fn().mockReturnValue({ ...mockState.config, thresholdPct: 65 }),
            runDetectionCycle: vi.fn().mockResolvedValue(mockState),
            triggerTestAlert: vi.fn().mockResolvedValue({ sent: true }),
        }
        const app = buildApp(detector)

        const stateRes = await request(app).get('/monitor/state')
        expect(stateRes.status).toBe(200)
        expect(stateRes.body.config.thresholdPct).toBe(55)

        const cfgRes = await request(app).post('/monitor/config').send({ thresholdPct: 65 })
        expect(cfgRes.status).toBe(200)
        expect(detector.updateConfig).toHaveBeenCalledWith({ thresholdPct: 65 })

        const scanRes = await request(app).post('/monitor/scan-now')
        expect(scanRes.status).toBe(200)
        expect(detector.runDetectionCycle).toHaveBeenCalledWith({ force: true })

        const alertRes = await request(app).post('/monitor/test-alert')
        expect(alertRes.status).toBe(200)
        expect(alertRes.body.ok).toBe(true)
    })
})
