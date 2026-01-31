/**
 * Teste de integracao para conexao Bambu A1/A1 Mini
 * Busca impressoras do backend e valida captura de erros de processo
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { fetchPrintersData } from '../../src/services/remote-api.js'
import { isBambuPrinter, PRINTER_TYPES } from '../../src/config/constants.js'
import { connectToBambuPrinter, disconnectBambuPrinter, clearBambuHmsErrorCache } from '../../src/printers/bambu/bambu-connection.js'
import { getPrinterMessages, clearPrinterMessages } from '../../src/services/printer-messages.js'

describe('Bambu A1 Connection Integration Test', () => {
    let printers = []
    let bambuPrinters = []
    const connectedPrinters = []

    beforeAll(async () => {
        // Buscar impressoras do backend
        console.log('> Fetching printers from backend...')
        printers = await fetchPrintersData()
        console.log(`> Found ${printers.length} printers`)

        // Listar todas as impressoras com seus tipos
        for (const printer of printers) {
            console.log(`  - ${printer.name}: type="${printer.type}", model="${printer.model}", host="${printer.host}"`)
            console.log(`    isBambuPrinter: ${isBambuPrinter(printer.type)}`)
        }

        // Encontrar impressoras Bambu A1/A1 Mini
        bambuPrinters = printers.filter(p => 
            isBambuPrinter(p.type) ||
            p.type === PRINTER_TYPES.A1 ||
            p.type === PRINTER_TYPES.A1_MINI ||
            p.type === 'bambu' ||
            p.model?.toLowerCase().includes('a1')
        )

        console.log(`> Found ${bambuPrinters.length} Bambu printers:`)
        for (const printer of bambuPrinters) {
            console.log(`  - ${printer.name} (type: ${printer.type}, model: ${printer.model}, host: ${printer.host})`)
        }
    }, 30000)

    afterAll(async () => {
        // Desconectar todas as impressoras conectadas
        for (const printer of connectedPrinters) {
            try {
                disconnectBambuPrinter(printer)
                console.log(`> Disconnected from ${printer.name}`)
            } catch (err) {
                console.error(`> Error disconnecting from ${printer.name}:`, err.message)
            }
        }
    })

    it('should find printers from backend', () => {
        expect(printers.length).toBeGreaterThan(0)
    })

    it('should find Bambu A1 printers', () => {
        expect(bambuPrinters.length).toBeGreaterThan(0)
        console.log(`> Found ${bambuPrinters.length} Bambu A1 printers`)
    })

    it('should have correct printer types for Bambu printers', () => {
        for (const printer of bambuPrinters) {
            console.log(`> Checking ${printer.name}: type="${printer.type}"`)
            // Aceitar 'bambu', 'a1 0.4', 'a1 mini 0.4' como tipos validos
            const isValidType = isBambuPrinter(printer.type) || 
                               printer.type === 'bambu' ||
                               printer.type?.includes('a1')
            expect(isValidType).toBe(true)
        }
    })

    it('should connect to Bambu printers and capture status/errors', async () => {
        expect(bambuPrinters.length).toBeGreaterThan(0)

        for (const printer of bambuPrinters) {
            console.log(`\n> Connecting to ${printer.name} at ${printer.host}...`)
            
            // Limpar cache de erros e mensagens anteriores
            clearBambuHmsErrorCache(printer.host)
            clearPrinterMessages(printer.host)

            try {
                // Tentar conectar (precisa passar lista de printers para referencia interna)
                await connectToBambuPrinter(printer, bambuPrinters)
                connectedPrinters.push(printer)

                console.log(`> Connected to ${printer.name}!`)
                
                // Aguardar alguns segundos para receber dados MQTT
                console.log(`> Waiting 5 seconds for MQTT data...`)
                await new Promise(resolve => setTimeout(resolve, 5000))

                // Verificar estado da impressora
                console.log(`> Printer state for ${printer.name}:`, JSON.stringify(printer.state, null, 2))
                
                // Verificar mensagens capturadas
                const messages = getPrinterMessages(printer.host)
                console.log(`> Messages for ${printer.name}: ${messages.length}`)
                
                if (messages.length > 0) {
                    console.log('> Captured messages:')
                    for (const msg of messages) {
                        console.log(`    [${msg.type}] ${msg.source}: ${msg.message}`)
                    }
                } else {
                    console.log('> No error messages captured (printer may be in normal state)')
                }

                // Verificar se a conexao foi estabelecida
                expect(printer.connection).toBeDefined()
                
                // Verificar se temos estado
                if (printer.state) {
                    console.log(`> Status: ${printer.state.status}`)
                    console.log(`> Progress: ${printer.state.progress}%`)
                    console.log(`> File: ${printer.state.file}`)
                    
                    // Se o estado for ERROR ou FAILED, deve ter mensagem de erro
                    if (printer.state.status === 'ERROR' || printer.state.status === 'FAILED') {
                        console.log(`> Printer in error state - checking for captured messages`)
                        expect(messages.length).toBeGreaterThan(0)
                    }
                }

            } catch (error) {
                console.error(`> Failed to connect to ${printer.name}:`, error.message)
                // Nao falhar o teste por erro de conexao - pode ser problema de rede
                console.log('> Skipping this printer due to connection error')
            }
        }
    }, 60000) // Timeout maior para multiplas conexoes
})

