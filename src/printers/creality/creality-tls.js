/**
 * Politica TLS e probe de dispositivo Creality (/info em :443 e :80)
 * Espelha LanDeviceProbe.cpp e DeviceTlsPolicy.cpp do Creality Print:
 * - Verifica cadeia contra a CA privada da Creality (ca.crt)
 * - Ignora hostname mismatch (ssl_verify_host = false)
 * - Ignora validade temporal do certificado caso o relogio da impressora esteja dessincronizado
 */

import fs from 'node:fs'
import https from 'node:https'
import tls from 'node:tls'
import net from 'node:net'
import crypto from 'node:crypto'
import axios from 'axios'

const CA_PATH = new URL('./ca.crt', import.meta.url)
export const CREALITY_CA_PEM = fs.readFileSync(CA_PATH, 'utf8')
const crealityCaCert = new crypto.X509Certificate(CREALITY_CA_PEM)

const CERT_TIME_ERROR_CODES = new Set(['CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID'])

/**
 * Faz parse e valida um numero de porta TCP/HTTP (1..65535)
 * @param {*} value
 * @returns {number} Porta valida ou 0 se invalida
 */
export function parseValidPort(value) {
    if (typeof value === 'number') {
        return Number.isInteger(value) && value > 0 && value <= 65535 ? value : 0
    }
    if (typeof value === 'string') {
        const trimmed = value.trim()
        if (!/^\d+$/.test(trimmed)) return 0
        const parsed = Number.parseInt(trimmed, 10)
        return parsed > 0 && parsed <= 65535 ? parsed : 0
    }
    return 0
}

/**
 * Normaliza resposta JSON de /info (HTTPS :443 ou HTTP :80)
 * @param {string} host
 * @param {Object} info
 * @param {'https'|'http'} source
 * @returns {Object|null}
 */
export function parseCrealityDeviceInfo(host, info, source = 'http') {
    if (!info || typeof info !== 'object') return null
    const model = typeof info.model === 'string' ? info.model.trim() : ''
    const mac = typeof info.mac === 'string' ? info.mac.trim() : ''
    if (!model || !mac) return null

    const profile = {
        host,
        model,
        mac,
        secureConnection: false,
        wssPort: 0,
        videoPort: 0,
        source,
        rawInfo: info,
    }

    if (source === 'https') {
        const wssPort = parseValidPort(info.wssPort)
        const videoPort = parseValidPort(info.videoPort)
        if (!wssPort || !videoPort) {
            return null
        }
        profile.secureConnection = true
        profile.wssPort = wssPort
        profile.videoPort = videoPort
    }

    return profile
}

/**
 * Verifica se um erro TLS e causado apenas por data/validade do certificado
 * @param {Error} error
 * @returns {boolean}
 */
export function isCertTimeError(error) {
    if (!error) return false
    if (CERT_TIME_ERROR_CODES.has(error.code)) return true
    const msg = String(error.message || '').toLowerCase()
    return msg.includes('certificate has expired') || msg.includes('certificate is not yet valid')
}

/**
 * Verifica criptograficamente uma cadeia de certificados PEM/DER contra a CA da Creality,
 * ignorando datas notBefore/notAfter (equivalente ao X509_V_FLAG_NO_CHECK_TIME)
 * @param {Buffer[]} derChain - Cadeia de certificados em DER (folha -> intermediarios -> raiz)
 * @returns {boolean}
 */
export function verifyDerChainAgainstCrealityCa(derChain) {
    if (!Array.isArray(derChain) || derChain.length === 0) return false

    const certs = []
    for (const der of derChain) {
        if (!der) continue
        try {
            certs.push(new crypto.X509Certificate(der))
        } catch {
            return false
        }
    }
    if (certs.length === 0) return false

    // Verificar assinatura em cada elo da cadeia ate a CA Creality
    for (let i = 0; i < certs.length; i++) {
        const current = certs[i]
        if (current.fingerprint256 === crealityCaCert.fingerprint256) {
            return true
        }
        if (current.checkIssued(crealityCaCert) && current.verify(crealityCaCert.publicKey)) {
            return true
        }
        const next = certs[i + 1]
        if (!next) return false
        if (!current.checkIssued(next) || !current.verify(next.publicKey)) {
            return false
        }
    }

    return false
}

/**
 * Extrai a cadeia DER de getPeerCertificate(true) do Node TLS
 * @param {Object} peerCert
 * @returns {Buffer[]}
 */
function extractDerChain(peerCert) {
    const chain = []
    const seen = new Set()
    let current = peerCert
    while (current && current.raw && !seen.has(current.fingerprint256)) {
        seen.add(current.fingerprint256)
        chain.push(current.raw)
        current = current.issuerCertificate && current.issuerCertificate !== current
            ? current.issuerCertificate
            : null
    }
    return chain
}

/**
 * Verifica via handshake TLS se o servidor apresenta certificado assinado pela CA da Creality
 * (ignorando validade temporal e hostname).
 * @param {string} host
 * @param {number} port
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
export function verifyPeerWithCrealityCa(host, port, timeoutMs = 4000) {
    return new Promise((resolve) => {
        let settled = false
        const finish = (ok) => {
            if (settled) return
            settled = true
            try {
                socket.destroy()
            } catch {
                // ignore
            }
            resolve(ok)
        }

        const socket = tls.connect(
            {
                host,
                port,
                ca: CREALITY_CA_PEM,
                rejectUnauthorized: false,
                checkServerIdentity: () => undefined,
                servername: undefined,
            },
            () => {
                const peerCert = socket.getPeerCertificate(true)
                const chain = extractDerChain(peerCert)
                finish(verifyDerChainAgainstCrealityCa(chain))
            },
        )

        socket.setTimeout(timeoutMs)
        socket.once('timeout', () => finish(false))
        socket.once('error', () => finish(false))
    })
}

/**
 * Cria opcoes TLS para https.Agent ou WebSocket (ws) contra impressoras Creality
 * @param {Object} [options]
 * @param {boolean} [options.ignoreTimeVerification=false]
 * @returns {Object}
 */
export function getCrealityTlsOptions(options = {}) {
    const { ignoreTimeVerification = false } = options
    return {
        ca: CREALITY_CA_PEM,
        rejectUnauthorized: !ignoreTimeVerification,
        checkServerIdentity: () => undefined,
    }
}

/**
 * Cria um https.Agent configurado com a CA da Creality
 * @param {Object} [options]
 * @returns {https.Agent}
 */
export function createCrealityHttpsAgent(options = {}) {
    const { keepAlive = true, timeout = 15000, ignoreTimeVerification = false } = options
    return new https.Agent({
        ...getCrealityTlsOptions({ ignoreTimeVerification }),
        keepAlive,
        timeout,
    })
}

/**
 * Executa requisicao HTTPS contra impressora Creality usando CA propria e politica TLS
 * com fallback seguro caso o certificado esteja fora da janela temporal do relogio.
 * @param {Object} config - Configuracao axios (url, method, data, headers, timeout, responseType)
 * @returns {Promise<import('axios').AxiosResponse>}
 */
export async function requestCrealityHttps(config) {
    const parsedUrl = new URL(config.url)
    const host = parsedUrl.hostname
    const port = Number(parsedUrl.port) || 443
    const timeout = config.timeout || 10000

    try {
        return await axios({
            ...config,
            httpsAgent: createCrealityHttpsAgent({ keepAlive: false, timeout, ignoreTimeVerification: false }),
        })
    } catch (error) {
        if (!isCertTimeError(error)) {
            throw error
        }
        const trustedByCa = await verifyPeerWithCrealityCa(host, port, Math.min(timeout, 5000))
        if (!trustedByCa) {
            throw error
        }
        return axios({
            ...config,
            httpsAgent: createCrealityHttpsAgent({ keepAlive: false, timeout, ignoreTimeVerification: true }),
        })
    }
}

function checkTcpPortQuick(host, port, timeoutMs = 450) {
    return new Promise((resolve) => {
        const socket = new net.Socket()
        let settled = false
        const finish = (open) => {
            if (settled) return
            settled = true
            socket.destroy()
            resolve(open)
        }
        socket.setTimeout(timeoutMs)
        socket.once('connect', () => finish(true))
        socket.once('timeout', () => finish(false))
        socket.once('error', () => finish(false))
        socket.connect(port, host)
    })
}

/**
 * Consulta /info na impressora Creality (HTTPS :443 primeiro, fallback HTTP :80)
 * para descobrir secureConnection, wssPort, videoPort, model e mac.
 * @param {string} host
 * @param {Object} [options]
 * @param {'prefer_secure'|'secure_only'|'http_only'} [options.policy='prefer_secure']
 * @param {number} [options.timeoutMs=3000]
 * @param {boolean} [options.preflightPorts=true]
 * @returns {Promise<Object|null>}
 */
export async function probeCrealityDeviceInfo(host, options = {}) {
    if (!host || typeof host !== 'string') return null
    const {
        policy = 'prefer_secure',
        timeoutMs = 3000,
        preflightPorts = true,
    } = options

    if (policy !== 'http_only') {
        const httpsOpen = preflightPorts ? await checkTcpPortQuick(host, 443, Math.min(timeoutMs, 500)) : true
        if (httpsOpen) {
            try {
                const res = await requestCrealityHttps({
                    method: 'GET',
                    url: `https://${host}:443/info`,
                    timeout: timeoutMs,
                })
                const parsed = parseCrealityDeviceInfo(host, res.data, 'https')
                if (parsed) return parsed
            } catch {
                // fallback to HTTP :80
            }
        }
    }

    if (policy !== 'secure_only') {
        const httpOpen = preflightPorts ? await checkTcpPortQuick(host, 80, Math.min(timeoutMs, 500)) : true
        if (httpOpen) {
            try {
                const res = await axios.get(`http://${host}:80/info`, { timeout: timeoutMs })
                const parsed = parseCrealityDeviceInfo(host, res.data, 'http')
                if (parsed) return parsed
            } catch {
                // ignore
            }
        }
    }

    return null
}
