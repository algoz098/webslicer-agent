/**
 * Módulo para capturar imagem da câmera de impressoras Bambu Lab A1/A1 Mini
 * Executa conexão local TCP com SSL na porta 6000
 *
 * Autor: Baseado na integração ha-bambulab
 * Data: 2025
 */

import tls from 'tls'
import { tlsSemaphore } from './utils/semaphore.js'

// ==========================================
// CONSTANTES DO PROTOCOLO
// ==========================================

const USERNAME = 'bblp'
const PORT = 6000
const CONNECTION_TIMEOUT = 10 // Timeout em segundos para conexão com a câmera

// Magic bytes para identificar início e fim do JPEG
const JPEG_START = Buffer.from([0xff, 0xd8, 0xff, 0xe0])
const JPEG_END = Buffer.from([0xff, 0xd9])

/**
 * Cria opções TLS para conexão segura
 */
function createTlsOptions(ipAddress) {
    return {
        host: ipAddress,
        port: PORT,
        rejectUnauthorized: false,
        checkServerIdentity: () => undefined,
    }
}

/**
 * Prepara os dados de autenticação no formato esperado pela impressora
 */
function prepareAuthData(accessCode) {
    const authData = Buffer.alloc(80) // 16 + 32 + 32 bytes
    let offset = 0

    // Cabeçalho do protocolo (16 bytes)
    authData.writeUInt32LE(0x40, offset) // Magic number '@'
    offset += 4
    authData.writeUInt32LE(0x3000, offset) // Protocol version
    offset += 4
    authData.writeUInt32LE(0, offset) // Reserved
    offset += 4
    authData.writeUInt32LE(0, offset) // Reserved
    offset += 4

    // Username "bblp" (32 bytes com padding)
    const usernameBuffer = Buffer.from(USERNAME, 'ascii')
    usernameBuffer.copy(authData, offset)
    offset += 32

    // Access code (32 bytes com padding)
    const accessCodeBuffer = Buffer.from(accessCode, 'ascii')
    accessCodeBuffer.copy(authData, offset)

    return authData
}

/**
 * Valida se os dados recebidos são um JPEG válido
 */
function validateJpegData(data) {
    if (data.length < 4) {
        return false
    }

    // Verifica magic bytes do início
    if (!data.subarray(0, 4).equals(JPEG_START)) {
        return false
    }

    // Verifica magic bytes do final
    if (!data.subarray(-2).equals(JPEG_END)) {
        return false
    }

    return true
}

/**
 * Captura uma imagem da câmera da impressora (interno)
 * Usa pre-alocacao de buffer para evitar fragmentacao de memoria
 *
 * @param {string} ipAddress - IP da impressora
 * @param {string} accessCode - Código de acesso da impressora
 * @returns {Promise<Buffer>} - Dados da imagem JPEG
 */
function captureImageInternal(ipAddress, accessCode) {
    const authData = prepareAuthData(accessCode)
    const tlsOptions = createTlsOptions(ipAddress)

    return new Promise((resolve, reject) => {
        let settled = false
        let socket = null

        const cleanup = () => {
            if (socket && !socket.destroyed) {
                socket.removeAllListeners()
                socket.destroy()
            }
            socket = null
        }

        const safeResolve = (value) => {
            if (!settled) {
                settled = true
                cleanup()
                resolve(value)
            }
        }

        const safeReject = (error) => {
            if (!settled) {
                settled = true
                cleanup()
                reject(error)
            }
        }

        socket = tls.connect(tlsOptions, () => {
            socket.write(authData)
        })

        socket.setTimeout(CONNECTION_TIMEOUT * 1000)

        // Pre-alocar buffer com tamanho estimado para evitar realocacoes
        const chunks = []
        let totalLength = 0
        let expectedPayloadSize = 0
        let headerParsed = false

        socket.on('data', (data) => {
            if (settled) return

            chunks.push(data)
            totalLength += data.length

            // Parsear header quando temos dados suficientes
            if (!headerParsed && totalLength >= 16) {
                const headerBuffer = Buffer.concat(chunks)
                // Ler apenas 3 bytes para o tamanho do payload (alinhado com ha-bambulab)
                // O header de 16 bytes tem: bytes 0-2 = tamanho, bytes 3-15 = reservado/flags
                expectedPayloadSize = headerBuffer.readUIntLE(0, 3)

                // Limpar chunks e adicionar dados apos header
                chunks.length = 0
                const remaining = headerBuffer.subarray(16)
                if (remaining.length > 0) {
                    chunks.push(remaining)
                    totalLength = remaining.length
                } else {
                    totalLength = 0
                }
                headerParsed = true
            }

            // Verificar se temos a imagem completa
            if (headerParsed && totalLength >= expectedPayloadSize) {
                const imageBuffer = Buffer.concat(chunks, expectedPayloadSize)

                if (totalLength > expectedPayloadSize) {
                    safeReject(new Error(`Dados inesperados: ${totalLength} > ${expectedPayloadSize}`))
                    return
                }

                if (validateJpegData(imageBuffer)) {
                    safeResolve(imageBuffer)
                } else {
                    safeReject(new Error('Dados JPEG inválidos recebidos'))
                }
            }
        })

        socket.on('timeout', () => {
            const err = new Error(`Timeout na conexão com ${ipAddress}:${PORT}`)
            err.code = 'CAMERA_TIMEOUT'
            safeReject(err)
        })

        socket.on('error', (err) => {
            if (err.code === 'ECONNREFUSED') {
                const wrapped = new Error(`Conexão recusada por ${ipAddress}:${PORT}`)
                wrapped.code = 'ECONNREFUSED'
                safeReject(wrapped)
            } else if (err.code === 'ENOTFOUND') {
                const wrapped = new Error(`Não foi possível resolver o endereço ${ipAddress}`)
                wrapped.code = 'ENOTFOUND'
                safeReject(wrapped)
            } else {
                safeReject(err)
            }
        })

        socket.on('close', () => {
            if (!headerParsed) {
                const err = new Error('Conexão rejeitada pela impressora. Verifique o código de acesso.')
                err.code = 'CAMERA_CONNECTION_REJECTED'
                safeReject(err)
            } else if (!settled) {
                const err = new Error('Conexão encerrada pela impressora antes de concluir o envio da imagem.')
                err.code = 'CAMERA_CONNECTION_CLOSED'
                safeReject(err)
            }
        })
    })
}

/**
 * Captura uma imagem da câmera da impressora com controle de concorrencia
 *
 * @param {string} ipAddress - IP da impressora
 * @param {string} accessCode - Código de acesso da impressora
 * @returns {Promise<Buffer>} - Dados da imagem JPEG
 */
async function captureImage(ipAddress, accessCode) {
    return tlsSemaphore.run(() => captureImageInternal(ipAddress, accessCode))
}

/**
 * Exporta a função principal para capturar imagem da câmera Bambu
 *
 * @param {string} ipAddress - IP da impressora
 * @param {string} accessCode - Código de acesso da impressora
 * @returns {Promise<Buffer>} - Dados da imagem JPEG
 */
async function captureBambuSnapshot(ipAddress, accessCode) {
    return captureImage(ipAddress, accessCode)
}

export { captureBambuSnapshot }
