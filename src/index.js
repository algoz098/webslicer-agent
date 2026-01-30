/**
 * Ponto de entrada da aplicacao
 * Bootstrap e inicializacao dos servicos
 */

import { loadConfiguration } from './services/remote-api.js'
import { initializePrinters, startPrinterSync, stopPrinterSync, disconnectAllPrinters } from './services/printer-manager.js'
import { createServer } from './api/server.js'
import { destroyAllAgents } from './utils/http-agents.js'
import { initializeSocket, disconnectSocket } from './services/backend-socket.js'

/**
 * Funcao principal de inicializacao
 */
async function main() {
    console.log('> Starting application...')

    // Carregar configuracao da API remota
    const config = await loadConfiguration()
    console.log(`> Loaded ${config.printers.length} printers`)

    // Inicializar conexao Socket.io com backend para streaming em tempo real
    try {
        await initializeSocket(config.token)
        console.log('> Socket.io connection established')
    } catch (error) {
        console.error('> Failed to initialize Socket.io:', error.message)
        console.log('> Continuing without real-time updates...')
    }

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
    disconnectSocket()
    destroyAllAgents()
    process.exit(0)
}

process.on('SIGTERM', gracefulShutdown)
process.on('SIGINT', gracefulShutdown)