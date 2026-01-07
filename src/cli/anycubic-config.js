#!/usr/bin/env node
/**
 * CLI para extrair dados do arquivo de configuracao do AnycubicSlicerNext
 *
 * Uso:
 *   node src/cli/anycubic-config.js                    # Lista todas as impressoras
 *   node src/cli/anycubic-config.js --ip 192.168.0.171 # Filtra por IP
 *   node src/cli/anycubic-config.js --json             # Saida em JSON
 *   node src/cli/anycubic-config.js --raw              # Mostra dados brutos (incluindo certificados)
 *   node src/cli/anycubic-config.js --decode <string>  # Decodifica string criptografada
 *   node src/cli/anycubic-config.js --encode <json>    # Codifica JSON para salvar no config
 */

import {
    readSlicerCredentials,
    anycubicDecode,
    anycubicEncode,
} from '../printers/anycubic/anycubic-lan-client.js'
import fs from 'fs'
import os from 'os'
import path from 'path'

function getSlicerConfigPath() {
    const homeDir = os.homedir()
    const platform = os.platform()

    if (platform === 'darwin') {
        return path.join(homeDir, 'Library', 'Application Support', 'AnycubicSlicerNext', 'AnycubicSlicerNext.conf')
    } else if (platform === 'win32') {
        return path.join(homeDir, 'AppData', 'Roaming', 'AnycubicSlicerNext', 'AnycubicSlicerNext.conf')
    } else {
        return path.join(homeDir, '.config', 'AnycubicSlicerNext', 'AnycubicSlicerNext.conf')
    }
}

function parseArgs() {
    const args = process.argv.slice(2)
    const options = {
        json: false,
        raw: false,
        ip: null,
        decode: null,
        encode: null,
        help: false,
    }

    for (let i = 0; i < args.length; i++) {
        const arg = args[i]
        if (arg === '--json' || arg === '-j') {
            options.json = true
        } else if (arg === '--raw' || arg === '-r') {
            options.raw = true
        } else if (arg === '--ip') {
            options.ip = args[++i]
        } else if (arg === '--decode' || arg === '-d') {
            options.decode = args[++i]
        } else if (arg === '--encode' || arg === '-e') {
            options.encode = args[++i]
        } else if (arg === '--help' || arg === '-h') {
            options.help = true
        }
    }

    return options
}

function printHelp() {
    console.log(`
Anycubic Config Extractor - Extrai credenciais do AnycubicSlicerNext

Uso:
  node src/cli/anycubic-config.js [opcoes]

Opcoes:
  --json, -j              Saida em formato JSON
  --raw, -r               Inclui dados brutos (certificados, chaves)
  --ip <endereco>         Filtra por IP especifico
  --decode, -d <string>   Decodifica string criptografada do config
  --encode, -e <json>     Codifica JSON para formato do config
  --help, -h              Mostra esta ajuda

Exemplos:
  # Listar todas as impressoras pareadas
  node src/cli/anycubic-config.js

  # Buscar impressora por IP
  node src/cli/anycubic-config.js --ip 192.168.0.171

  # Exportar como JSON
  node src/cli/anycubic-config.js --json > impressoras.json

  # Decodificar dados criptografados
  node src/cli/anycubic-config.js --decode "Xk5Gc2ZcdTxn..."

  # Codificar JSON para o config
  node src/cli/anycubic-config.js --encode '[{"deviceType":"fdm",...}]'

Localizacao do arquivo de config:
  macOS:   ~/Library/Application Support/AnycubicSlicerNext/AnycubicSlicerNext.conf
  Windows: %APPDATA%/AnycubicSlicerNext/AnycubicSlicerNext.conf
  Linux:   ~/.config/AnycubicSlicerNext/AnycubicSlicerNext.conf
`)
}

function printPrinter(printer, raw = false) {
    console.log(`\n--- ${printer.name || 'Impressora'} ---`)
    console.log(`  IP:        ${printer.ip}`)
    console.log(`  Modelo:    ${printer.modelName || 'N/A'}`)
    console.log(`  Mode ID:   ${printer.modeId}`)
    console.log(`  Device ID: ${printer.deviceId}`)
    console.log(`  Username:  ${printer.username}`)
    console.log(`  Password:  ${printer.password}`)
    console.log(`  Broker:    ${printer.broker || `mqtts://${printer.ip}:9883`}`)
    if (printer.uuid) console.log(`  UUID:      ${printer.uuid}`)
    if (printer.token) console.log(`  Token:     ${printer.token}`)
    if (printer.cn) console.log(`  CN:        ${printer.cn}`)

    if (raw) {
        if (printer.deviceCert) {
            console.log(`  Certificado:`)
            console.log(`    ${printer.deviceCert.substring(0, 80)}...`)
        }
        if (printer.deviceKey) {
            console.log(`  Chave Privada:`)
            console.log(`    ${printer.deviceKey.substring(0, 80)}...`)
        }
    }
}

async function main() {
    const options = parseArgs()

    if (options.help) {
        printHelp()
        process.exit(0)
    }

    // Modo decode
    if (options.decode) {
        try {
            const decoded = anycubicDecode(options.decode)
            console.log(JSON.stringify(decoded, null, 2))
        } catch (error) {
            console.error('Erro ao decodificar:', error.message)
            process.exit(1)
        }
        return
    }

    // Modo encode
    if (options.encode) {
        try {
            const data = JSON.parse(options.encode)
            const encoded = anycubicEncode(data)
            console.log(encoded)
        } catch (error) {
            console.error('Erro ao codificar:', error.message)
            process.exit(1)
        }
        return
    }

    // Modo listar impressoras
    const configPath = getSlicerConfigPath()
    console.log(`Config: ${configPath}`)

    if (!fs.existsSync(configPath)) {
        console.error('Arquivo de configuracao nao encontrado.')
        console.error('Certifique-se de que o AnycubicSlicerNext esta instalado e possui impressoras pareadas.')
        process.exit(1)
    }

    const printers = readSlicerCredentials()

    if (printers.length === 0) {
        console.log('Nenhuma impressora encontrada no arquivo de configuracao.')
        process.exit(0)
    }

    // Filtrar por IP se especificado
    let filtered = printers
    if (options.ip) {
        filtered = printers.filter(p => p.ip === options.ip)
        if (filtered.length === 0) {
            console.error(`Nenhuma impressora encontrada com IP: ${options.ip}`)
            process.exit(1)
        }
    }

    // Saida JSON
    if (options.json) {
        const output = options.raw ? filtered : filtered.map(p => ({
            name: p.name,
            ip: p.ip,
            modelName: p.modelName,
            modeId: p.modeId,
            deviceId: p.deviceId,
            username: p.username,
            password: p.password,
            broker: p.broker,
            uuid: p.uuid,
            token: p.token,
            cn: p.cn,
        }))
        console.log(JSON.stringify(output, null, 2))
        return
    }

    // Saida formatada
    console.log(`\nEncontradas ${filtered.length} impressora(s):`)
    for (const printer of filtered) {
        printPrinter(printer, options.raw)
    }
}

main().catch(error => {
    console.error('Erro:', error.message)
    process.exit(1)
})

