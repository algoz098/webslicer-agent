#!/usr/bin/env node
/**
 * Script CLI para descoberta do CFS (Creality Filament System)
 *
 * Uso: node src/cli/cfs-discovery.js <IP_DA_K2>
 * Exemplo: node src/cli/cfs-discovery.js 192.168.1.100
 */

import axios from 'axios'

const host = process.argv[2]

if (!host) {
    console.error('Uso: node src/cli/cfs-discovery.js <IP_DA_K2>')
    console.error('Exemplo: node src/cli/cfs-discovery.js 192.168.1.100')
    process.exit(1)
}

async function discover() {
    console.log(`\n=== CFS Discovery para ${host} ===\n`)

    // 1. Verificar conexão
    console.log('1. Verificando conexão...')
    try {
        const info = await axios.get(`http://${host}:7125/printer/info`, { timeout: 5000 })
        console.log('   Status:', info.data?.result?.state)
        console.log('   Info:', JSON.stringify(info.data?.result, null, 2))
    } catch (error) {
        console.error('   ERRO:', error.message)
        process.exit(1)
    }

    // 2. Listar objetos disponíveis
    console.log('\n2. Listando objetos disponíveis...')
    let objects = []
    try {
        const list = await axios.get(`http://${host}:7125/printer/objects/list`, { timeout: 5000 })
        objects = list.data?.result?.objects || []
        console.log('   Total:', objects.length)

        // Filtrar objetos relacionados a filamentos/CFS
        const cfsRelated = objects.filter(
            (obj) =>
                obj.includes('box') ||
                obj.includes('cfs') ||
                obj.includes('filament') ||
                obj.includes('multi') ||
                obj.includes('color') ||
                obj.includes('ams') ||
                obj.includes('mmu') ||
                obj.includes('tool')
        )
        console.log('   CFS-related:', cfsRelated.join(', ') || 'Nenhum encontrado')
    } catch (error) {
        console.error('   ERRO:', error.message)
    }

    // 3. Query no objeto 'box'
    console.log('\n3. Consultando objeto "box"...')
    try {
        const box = await axios.get(`http://${host}:7125/printer/objects/query?box`, {
            timeout: 5000,
        })
        const boxData = box.data?.result?.status?.box
        if (boxData) {
            console.log('   BOX DATA:')
            console.log(JSON.stringify(boxData, null, 2))
        } else {
            console.log('   Objeto "box" não encontrado ou vazio')
        }
    } catch (error) {
        console.error('   ERRO:', error.message)
    }

    // 4. Tentar outros objetos potenciais
    const potentialObjects = [
        'cfs',
        'multi_color',
        'filament_rack',
        'filament_box',
        'mmu',
        'toolhead',
        'extruder',
        'fan_feedback',
        'custom_macro',
    ]

    console.log('\n4. Consultando outros objetos potenciais...')
    for (const objName of potentialObjects) {
        if (!objects.includes(objName)) continue

        try {
            const resp = await axios.get(`http://${host}:7125/printer/objects/query?${objName}`, {
                timeout: 3000,
            })
            const data = resp.data?.result?.status?.[objName]
            if (data && Object.keys(data).length > 0) {
                console.log(`\n   ${objName}:`)
                const str = JSON.stringify(data, null, 2)
                console.log(str.substring(0, 1000) + (str.length > 1000 ? '...' : ''))
            }
        } catch {
            // Ignorar
        }
    }

    // 5. Query completo para ver todos os dados
    console.log('\n5. Query completo (todos os objetos)...')
    try {
        // Montar query com todos os objetos
        const queryStr = objects.slice(0, 20).join('&') // Limitar a 20 para não sobrecarregar
        const full = await axios.get(`http://${host}:7125/printer/objects/query?${queryStr}`, {
            timeout: 10000,
        })

        const status = full.data?.result?.status || {}
        console.log('   Objetos com dados:')

        for (const [key, value] of Object.entries(status)) {
            if (value && typeof value === 'object' && Object.keys(value).length > 0) {
                // Mostrar apenas objetos que parecem ter dados de filamento
                const str = JSON.stringify(value)
                if (
                    str.includes('color') ||
                    str.includes('filament') ||
                    str.includes('slot') ||
                    str.includes('material')
                ) {
                    console.log(`\n   ${key}:`)
                    console.log(JSON.stringify(value, null, 2).substring(0, 500))
                }
            }
        }
    } catch (error) {
        console.error('   ERRO:', error.message)
    }

    console.log('\n=== Fim da descoberta ===\n')
}

discover().catch(console.error)

