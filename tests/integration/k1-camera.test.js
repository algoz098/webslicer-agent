/**
 * Teste de integracao para captura de camera das impressoras K1/K1 Max
 * Valida que o endpoint MJPEG esta acessivel e retorna imagens validas
 * Valida tambem o sistema de cache e publicacao via WebSocket
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { fetchPrintersData } from '../../src/services/remote-api.js'
import { isK1NativePrinter, isCrealityKlipperPrinter, PRINTER_TYPES } from '../../src/config/constants.js'
import { startK1SnapshotCapture, stopK1SnapshotCapture, getK1Snapshot } from '../../src/printers/creality/k1-snapshot.js'
import http from 'http'

describe('K1 Camera Integration Test', () => {
    let printers = []
    let k1Printers = []

    beforeAll(async () => {
        // Buscar impressoras do backend
        console.log('> Fetching printers from backend...')
        printers = await fetchPrintersData()
        console.log(`> Found ${printers.length} printers`)

        // Encontrar impressoras K1/K1 Max
        k1Printers = printers.filter(p => 
            isK1NativePrinter(p.type) ||
            p.type === PRINTER_TYPES.K1 ||
            p.type === PRINTER_TYPES.K1_KLIPPER ||
            p.model?.toLowerCase().includes('k1')
        )

        console.log(`> Found ${k1Printers.length} K1 printers:`)
        for (const printer of k1Printers) {
            console.log(`  - ${printer.name}: type="${printer.type}", model="${printer.model}", host="${printer.host}"`)
        }
    }, 30000)

    it('should find printers from backend', () => {
        expect(printers.length).toBeGreaterThan(0)
    })

    it('should find K1 printers', () => {
        expect(k1Printers.length).toBeGreaterThan(0)
        console.log(`> Found ${k1Printers.length} K1 printers`)
    })

    it('should have correct printer types for K1 printers', () => {
        for (const printer of k1Printers) {
            console.log(`> Checking ${printer.name}: type="${printer.type}"`)
            const isValidType = isK1NativePrinter(printer.type) || 
                               isCrealityKlipperPrinter(printer.type) ||
                               printer.type === 'k1' ||
                               printer.type === 'k1-klipper'
            expect(isValidType).toBe(true)
        }
    })

    it('should capture camera snapshot from K1 printers via MJPEG endpoint', async () => {
        expect(k1Printers.length).toBeGreaterThan(0)

        const results = []

        for (const printer of k1Printers) {
            console.log(`\n> Testing camera for ${printer.name} at ${printer.host}...`)

            try {
                const snapshot = await captureK1Snapshot(printer.host, 10000)
                
                console.log(`  - Snapshot captured: ${snapshot.size} bytes`)
                console.log(`  - Content-Type: ${snapshot.contentType}`)
                console.log(`  - Is JPEG: ${snapshot.isJpeg}`)

                results.push({
                    name: printer.name,
                    host: printer.host,
                    success: true,
                    size: snapshot.size,
                    isJpeg: snapshot.isJpeg,
                })

                // Validar que e uma imagem JPEG valida
                expect(snapshot.size).toBeGreaterThan(1000) // Minimo 1KB
                expect(snapshot.isJpeg).toBe(true)
                expect(snapshot.contentType).toContain('image/jpeg')

            } catch (error) {
                console.error(`  - Error: ${error.message}`)
                results.push({
                    name: printer.name,
                    host: printer.host,
                    success: false,
                    error: error.message,
                })
            }
        }

        // Resumo
        console.log('\n=== Camera Test Results ===')
        for (const result of results) {
            if (result.success) {
                console.log(`  [OK] ${result.name}: ${result.size} bytes (JPEG: ${result.isJpeg})`)
            } else {
                console.log(`  [FAIL] ${result.name}: ${result.error}`)
            }
        }

        // Pelo menos uma camera deve funcionar
        const successCount = results.filter(r => r.success).length
        console.log(`\n> ${successCount}/${results.length} cameras working`)
        expect(successCount).toBeGreaterThan(0)
    }, 60000)

    it('should capture and cache snapshots via K1 snapshot system', async () => {
        expect(k1Printers.length).toBeGreaterThan(0)

        const printer = k1Printers[0]
        console.log(`\n> Testing snapshot cache for ${printer.name} at ${printer.host}...`)

        // Iniciar captura automatica
        startK1SnapshotCapture(printer)

        // Aguardar captura inicial (3 segundos)
        await new Promise(resolve => setTimeout(resolve, 3000))

        // Verificar cache
        const cachedSnapshot = getK1Snapshot(printer.host)

        console.log(`  - Cache exists: ${!!cachedSnapshot}`)
        if (cachedSnapshot) {
            console.log(`  - Cache size: ${cachedSnapshot.data?.length || 0} bytes`)
            console.log(`  - Cache timestamp: ${cachedSnapshot.timestamp}`)
            console.log(`  - Cache age: ${Date.now() - cachedSnapshot.timestamp}ms`)
        }

        // Parar captura
        stopK1SnapshotCapture(printer)

        // Validar cache
        expect(cachedSnapshot).not.toBeNull()
        expect(cachedSnapshot.data).toBeDefined()
        expect(cachedSnapshot.data.length).toBeGreaterThan(1000)
        expect(cachedSnapshot.timestamp).toBeGreaterThan(0)

        // Verificar que e JPEG valido
        const buffer = cachedSnapshot.data
        const isJpeg = buffer.length >= 3 &&
                      buffer[0] === 0xFF &&
                      buffer[1] === 0xD8 &&
                      buffer[2] === 0xFF
        expect(isJpeg).toBe(true)

        console.log(`  - [OK] Snapshot cached successfully`)
    }, 30000)
})

/**
 * Captura snapshot da camera K1 via MJPEG endpoint
 * @param {string} host - IP da impressora
 * @param {number} timeout - Timeout em ms
 * @returns {Promise<Object>} - Dados do snapshot
 */
function captureK1Snapshot(host, timeout = 10000) {
    return new Promise((resolve, reject) => {
        const url = `http://${host}:8080/?action=snapshot`
        
        const req = http.get(url, { timeout }, (res) => {
            if (res.statusCode !== 200) {
                reject(new Error(`HTTP ${res.statusCode}: ${res.statusMessage}`))
                return
            }

            const chunks = []
            res.on('data', chunk => chunks.push(chunk))
            res.on('end', () => {
                const buffer = Buffer.concat(chunks)
                const contentType = res.headers['content-type'] || ''
                
                // Verificar magic bytes JPEG (FFD8FF)
                const isJpeg = buffer.length >= 3 && 
                              buffer[0] === 0xFF && 
                              buffer[1] === 0xD8 && 
                              buffer[2] === 0xFF

                resolve({
                    size: buffer.length,
                    contentType,
                    isJpeg,
                    buffer,
                })
            })
            res.on('error', reject)
        })

        req.on('timeout', () => {
            req.destroy()
            reject(new Error('Request timeout'))
        })

        req.on('error', reject)
    })
}

