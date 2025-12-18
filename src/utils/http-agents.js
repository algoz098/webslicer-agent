/**
 * Agents HTTP reutilizaveis com pool de conexoes
 * Evita criacao excessiva de conexoes TCP
 */

import http from 'http'
import https from 'https'

/**
 * Agent HTTP com pool de conexoes
 * Reutiliza conexoes para evitar overhead de handshake TCP
 */
export const httpAgent = new http.Agent({
    keepAlive: true,
    keepAliveMsecs: 30000,
    maxSockets: 10,
    maxTotalSockets: 50,
    maxFreeSockets: 5,
    timeout: 30000,
    scheduling: 'fifo',
})

/**
 * Agent HTTPS com pool de conexoes
 * Reutiliza conexoes TLS para evitar overhead de handshake
 */
export const httpsAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 30000,
    maxSockets: 10,
    maxTotalSockets: 50,
    maxFreeSockets: 5,
    timeout: 30000,
    scheduling: 'fifo',
    rejectUnauthorized: false,
})

/**
 * Agent HTTP especifico para cameras
 * Configuracao mais agressiva para snapshot requests
 */
export const cameraHttpAgent = new http.Agent({
    keepAlive: true,
    keepAliveMsecs: 10000,
    maxSockets: 5,
    maxTotalSockets: 20,
    maxFreeSockets: 2,
    timeout: 15000,
    scheduling: 'fifo',
})

/**
 * Retorna estatisticas dos agents
 * Util para debug e monitoramento
 * @returns {Object}
 */
export function getAgentStats() {
    return {
        http: {
            sockets: Object.keys(httpAgent.sockets).length,
            freeSockets: Object.keys(httpAgent.freeSockets).length,
            requests: Object.keys(httpAgent.requests).length,
        },
        https: {
            sockets: Object.keys(httpsAgent.sockets).length,
            freeSockets: Object.keys(httpsAgent.freeSockets).length,
            requests: Object.keys(httpsAgent.requests).length,
        },
        camera: {
            sockets: Object.keys(cameraHttpAgent.sockets).length,
            freeSockets: Object.keys(cameraHttpAgent.freeSockets).length,
            requests: Object.keys(cameraHttpAgent.requests).length,
        },
    }
}

/**
 * Destroi todas as conexoes abertas
 * Deve ser chamado no shutdown da aplicacao
 */
export function destroyAllAgents() {
    httpAgent.destroy()
    httpsAgent.destroy()
    cameraHttpAgent.destroy()
}

