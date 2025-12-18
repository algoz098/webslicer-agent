/**
 * Servidor Express
 */

import express from 'express'
import { createAuthMiddleware } from './middleware/auth.js'
import printersRouter from './routes/printers.js'
import printRouter from './routes/print.js'
import { createSliceRouter } from './routes/slice.js'

/**
 * Cria e configura o servidor Express
 * @param {Object} config - Configuracao do servidor
 * @param {string} config.token - Token de autenticacao
 * @param {number} config.port - Porta do servidor
 * @param {string} config.slicerUrl - URL do servidor de slicing
 * @returns {Object} - Instancia do servidor
 */
export function createServer(config) {
    const { token, port, slicerUrl } = config

    const app = express()

    // Middlewares globais
    app.use(express.json())
    app.use(express.urlencoded({ extended: true }))

    // Middleware de autenticacao
    const authMiddleware = createAuthMiddleware(token)
    app.use(authMiddleware)

    // Rotas
    app.use('/printers', printersRouter)
    app.use('/print', printRouter)
    app.use('/slice', createSliceRouter(slicerUrl))

    // Health check
    app.get('/health', (_req, res) => {
        res.send({ status: 'ok', timestamp: new Date().toISOString() })
    })

    /**
     * Inicia o servidor
     * @returns {Promise<Object>}
     */
    function start() {
        return new Promise((resolve, reject) => {
            const server = app.listen(port, () => {
                console.log(`> API server listening on port ${port}`)
                resolve(server)
            })

            server.on('error', reject)
        })
    }

    return {
        app,
        start,
    }
}

export default createServer

