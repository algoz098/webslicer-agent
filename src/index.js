/**
 * Ponto de entrada da aplicacao
 * Bootstrap e inicializacao dos servicos
 */

import { initGo2rtcIfManaged } from './go2rtc-manager.js'
import { loadConfiguration } from './services/remote-api.js'
import { initializePrinters, startPrinterSync, stopPrinterSync, disconnectAllPrinters } from './services/printer-manager.js'
import { createServer } from './api/server.js'
import { destroyAllAgents } from './utils/http-agents.js'

/**
 * Funcao principal de inicializacao
 */
async function main() {
    console.log('> Starting application...')

    // Inicializar go2rtc se gerenciado
    await initGo2rtcIfManaged()

    // Carregar configuracao da API remota
    const config = await loadConfiguration()
    console.log(`> Loaded ${config.printers.length} printers`)

    // Inicializar conexoes com impressoras
    await initializePrinters(config.printers)

    // Criar e iniciar servidor HTTP
    const server = createServer({
        token: config.token,
        port: config.port,
        slicerUrl: config.slicerUrl,
    })
    await server.start()

    // Iniciar sincronizacao periodica com API remota
    startPrinterSync()

    console.log('> Application ready.')
}

// Executar aplicacao
main().catch((error) => {
    console.error('> Fatal error:', error)
    process.exit(1)
})

// Tratamento de erros nao capturados
process.on('uncaughtException', (error) => {
    console.error('Unhandled Exception:', error)
})

process.on('unhandledRejection', (reason, promise) => {
    console.error('Unhandled Rejection at:', promise, 'reason:', reason)
})

// Cleanup gracioso no shutdown
const gracefulShutdown = () => {
    console.log('> Shutting down gracefully...')
    stopPrinterSync()
    disconnectAllPrinters()
    destroyAllAgents()
    process.exit(0)
}

process.on('SIGTERM', gracefulShutdown)
process.on('SIGINT', gracefulShutdown)