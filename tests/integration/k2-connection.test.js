/**
 * Teste de integracao para conexao K2
 * Busca impressoras do backend e tenta conectar a K2
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { fetchPrintersData } from '../../src/services/remote-api.js'
import { isCrealityKlipperPrinter, isK1NativePrinter, PRINTER_TYPES } from '../../src/config/constants.js'
import { connectToCrealityPrinter, disconnectCrealityPrinter } from '../../src/printers/creality/creality-connection.js'

describe('K2 Connection Integration Test', () => {
    let printers = []
    let k2Printer = null

    beforeAll(async () => {
        // Buscar impressoras (autentica automaticamente)
        console.log('> Fetching printers from backend...')
        printers = await fetchPrintersData()
        console.log(`> Found ${printers.length} printers`)

        // Listar todas as impressoras com seus tipos
        for (const printer of printers) {
            console.log(`  - ${printer.name}: type="${printer.type}", model="${printer.model}", host="${printer.host}"`)
            console.log(`    isCrealityKlipperPrinter: ${isCrealityKlipperPrinter(printer.type)}`)
            console.log(`    isK1NativePrinter: ${isK1NativePrinter(printer.type)}`)
        }

        // Encontrar K2 Plus
        k2Printer = printers.find(p => 
            p.model === 'k2 plus' || 
            p.type === 'k2' || 
            p.type === PRINTER_TYPES.K2 ||
            p.name.toLowerCase().includes('k2')
        )

        if (k2Printer) {
            console.log(`> Found K2 printer: ${k2Printer.name} (type: ${k2Printer.type}, host: ${k2Printer.host})`)
        } else {
            console.log('> No K2 printer found')
        }
    }, 30000)

    afterAll(async () => {
        if (k2Printer) {
            disconnectCrealityPrinter(k2Printer)
        }
    })

    it('should find printers from backend', () => {
        expect(printers.length).toBeGreaterThan(0)
    })

    it('should have K2 printer with correct type', () => {
        expect(k2Printer).toBeDefined()
        console.log(`> K2 printer type: "${k2Printer.type}"`)
        console.log(`> Expected type: "${PRINTER_TYPES.K2}" (k2)`)
        console.log(`> isCrealityKlipperPrinter(${k2Printer.type}): ${isCrealityKlipperPrinter(k2Printer.type)}`)
        
        // Este teste vai falhar se o tipo nao for 'k2'
        expect(isCrealityKlipperPrinter(k2Printer.type)).toBe(true)
    })

    it('should connect to K2 via Klipper/Moonraker', async () => {
        expect(k2Printer).toBeDefined()
        expect(isCrealityKlipperPrinter(k2Printer.type)).toBe(true)

        console.log(`> Connecting to K2 at ${k2Printer.host}...`)
        
        // Tentar conectar
        await connectToCrealityPrinter(k2Printer)
        
        console.log('> Connected successfully!')
        expect(k2Printer.ws).toBeDefined()
    }, 30000)
})

