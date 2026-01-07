/**
 * Teste de integração para descoberta do CFS (Creality Filament System)
 *
 * Este teste conecta diretamente a uma K2 Plus para:
 * 1. Verificar se o objeto 'box' está disponível no Moonraker
 * 2. Descobrir a estrutura de dados do CFS
 * 3. Validar o parsing dos dados de filamentos
 *
 * Uso: K2_HOST=192.168.x.x npm run test -- tests/integration/cfs-discovery.test.js
 */

import { describe, it, expect, beforeAll } from 'vitest'
import axios from 'axios'

const K2_HOST = process.env.K2_HOST || '192.168.0.185' // IP padrão para testes locais

describe('CFS Discovery - Creality K2 Plus', () => {
    let isOnline = false
    let availableObjects = []

    beforeAll(async () => {
        // Verificar se a impressora está online
        try {
            const response = await axios.get(`http://${K2_HOST}:7125/printer/info`, {
                timeout: 5000,
            })
            isOnline = response.data?.result?.state === 'ready' || response.status === 200
            console.log(`> K2 at ${K2_HOST} is ${isOnline ? 'ONLINE' : 'OFFLINE'}`)
            console.log('> Printer info:', JSON.stringify(response.data?.result, null, 2))
        } catch (error) {
            console.warn(`> Cannot connect to K2 at ${K2_HOST}: ${error.message}`)
            isOnline = false
        }
    })

    it('should connect to K2 Moonraker API', async () => {
        if (!isOnline) {
            console.warn('> SKIPPED: K2 not reachable')
            return
        }

        const response = await axios.get(`http://${K2_HOST}:7125/printer/info`, {
            timeout: 5000,
        })

        expect(response.status).toBe(200)
        expect(response.data).toHaveProperty('result')
    })

    it('should list all available printer objects', async () => {
        if (!isOnline) {
            console.warn('> SKIPPED: K2 not reachable')
            return
        }

        const response = await axios.get(`http://${K2_HOST}:7125/printer/objects/list`, {
            timeout: 5000,
        })

        expect(response.status).toBe(200)
        availableObjects = response.data?.result?.objects || []

        console.log('> Available objects:', availableObjects.length)
        console.log('> Objects:', availableObjects.join(', '))

        // Procurar objetos relacionados ao CFS
        const cfsRelated = availableObjects.filter(
            (obj) =>
                obj.includes('box') ||
                obj.includes('cfs') ||
                obj.includes('filament') ||
                obj.includes('multi') ||
                obj.includes('color') ||
                obj.includes('ams')
        )
        console.log('> CFS-related objects:', cfsRelated)
    })

    it('should query box object for CFS data', async () => {
        if (!isOnline) {
            console.warn('> SKIPPED: K2 not reachable')
            return
        }

        try {
            const response = await axios.get(`http://${K2_HOST}:7125/printer/objects/query?box`, {
                timeout: 5000,
            })

            console.log('> Box query response:', JSON.stringify(response.data, null, 2))

            if (response.data?.result?.status?.box) {
                const boxData = response.data.result.status.box
                console.log('> CFS Box Data Structure:')
                console.log(JSON.stringify(boxData, null, 2))

                // Analisar estrutura
                if (boxData.boxes) {
                    console.log(`> Found ${boxData.boxes.length} CFS boxes`)
                    boxData.boxes.forEach((box, i) => {
                        console.log(`> Box ${i}: ${box.slots?.length || 0} slots`)
                        if (box.slots) {
                            box.slots.forEach((slot, j) => {
                                console.log(`>   Slot ${j}:`, JSON.stringify(slot))
                            })
                        }
                    })
                }

                if (boxData.slots) {
                    console.log(`> Found ${boxData.slots.length} slots directly`)
                    boxData.slots.forEach((slot, i) => {
                        console.log(`>   Slot ${i}:`, JSON.stringify(slot))
                    })
                }
            } else {
                console.log('> No box data found - CFS may not be connected')
            }
        } catch (error) {
            console.warn('> Box query failed:', error.message)
            // Não falhar o teste se box não existir
        }
    })

    it('should query all CFS-related objects', async () => {
        if (!isOnline) {
            console.warn('> SKIPPED: K2 not reachable')
            return
        }

        // Lista de objetos potenciais relacionados ao CFS
        const potentialObjects = [
            'box',
            'cfs',
            'multi_color',
            'filament_rack',
            'filament_box',
            'mmu',
            'ams',
            'toolhead',
            'extruder',
        ]

        for (const objName of potentialObjects) {
            try {
                const response = await axios.get(
                    `http://${K2_HOST}:7125/printer/objects/query?${objName}`,
                    { timeout: 3000 }
                )

                const data = response.data?.result?.status?.[objName]
                if (data) {
                    console.log(`> ${objName}:`, JSON.stringify(data, null, 2).substring(0, 500))
                }
            } catch {
                // Objeto não existe, ignorar
            }
        }
    })

    it('should validate processCfsData function', async () => {
        if (!isOnline) {
            console.warn('> SKIPPED: K2 not reachable')
            return
        }

        // Importar função de processamento
        const { processCfsData } = await import(
            '../../src/printers/creality/creality-connection.js'
        ).catch(() => {
            // Se não conseguir importar, simular
            return {
                processCfsData: null,
            }
        })

        if (!processCfsData) {
            console.warn('> processCfsData not exported, skipping validation')
            return
        }

        // Buscar dados reais
        const response = await axios.get(`http://${K2_HOST}:7125/printer/objects/query?box`, {
            timeout: 5000,
        })

        const boxData = response.data?.result?.status?.box
        if (!boxData) {
            console.warn('> No box data to validate')
            return
        }

        // Criar printer mock e processar
        const mockPrinter = { name: 'Test K2' }
        processCfsData(mockPrinter, boxData)

        console.log('> Processed filaments:', JSON.stringify(mockPrinter.filaments, null, 2))
        console.log('> hasCfs:', mockPrinter.hasCfs)
        console.log('> cfsBoxes:', JSON.stringify(mockPrinter.cfsBoxes, null, 2))
        console.log('> cfsData:', JSON.stringify(mockPrinter.cfsData, null, 2))

        expect(mockPrinter.hasCfs).toBe(true)
        expect(Array.isArray(mockPrinter.filaments)).toBe(true)
        expect(mockPrinter.filaments.length).toBeGreaterThan(0)

        // Validar estrutura dos filamentos
        mockPrinter.filaments.forEach((f, i) => {
            console.log(`> Filament ${i}: slot=${f.slot} label=${f.slotLabel} color=${f.color} type=${f.materialType}`)
            expect(f).toHaveProperty('slot')
            expect(f).toHaveProperty('slotLabel')
            expect(f).toHaveProperty('color')
            expect(f).toHaveProperty('materialType')
            expect(f).toHaveProperty('boxId')
        })
    })
})

