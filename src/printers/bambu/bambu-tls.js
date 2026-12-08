import tls from 'node:tls'

const SERIAL_PREFIX_MAP = [
    { prefix: '030', type: 'a1 mini 0.4', model: 'Bambu Lab A1 mini' },
    { prefix: '039', type: 'a1 0.4', model: 'Bambu Lab A1' },
    { prefix: '01P', type: 'bambu', model: 'Bambu Lab P1S' },
    { prefix: '01S', type: 'bambu', model: 'Bambu Lab P1P' },
    { prefix: '00M', type: 'bambu', model: 'Bambu Lab X1C' },
    { prefix: '03W', type: 'bambu', model: 'Bambu Lab X1E' },
]

/**
 * Infere tipo e modelo Bambu Lab a partir do prefixo do numero de serie.
 * @param {string} serial
 * @returns {{ type: string, model: string } | null}
 */
export function inferBambuModelFromSerial(serial) {
    const normalized = String(serial || '').trim().toUpperCase()
    if (!normalized) return null

    for (const entry of SERIAL_PREFIX_MAP) {
        if (normalized.startsWith(entry.prefix)) {
            return { type: entry.type, model: entry.model }
        }
    }
    return null
}

/**
 * Extrai um numero de serie valido a partir do subject.CN de um certificado TLS.
 * @param {object} cert
 * @returns {string | null}
 */
export function extractSerialFromCertificate(cert) {
    const rawCn = Array.isArray(cert?.subject?.CN) ? cert.subject.CN[0] : cert?.subject?.CN
    const cn = String(rawCn || '').trim()
    if (!cn) return null
    if (/^localhost$/i.test(cn) || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(cn)) return null
    if (!/^[A-Za-z0-9_-]{6,64}$/.test(cn)) return null
    return cn
}

/**
 * Conecta via TLS em uma porta especifica e le subject.CN do certificado apresentado pela impressora.
 * @param {string} host
 * @param {number} port
 * @param {number} [timeoutMs=1500]
 * @returns {Promise<string | null>}
 */
export function readTlsCertificateCN(host, port, timeoutMs = 1500) {
    if (!host || !port) return Promise.resolve(null)

    return new Promise((resolve) => {
        let settled = false
        let socket = null

        const finish = (value) => {
            if (settled) return
            settled = true
            if (socket && !socket.destroyed) {
                socket.removeAllListeners()
                socket.destroy()
            }
            resolve(value)
        }

        try {
            socket = tls.connect({
                host,
                port,
                rejectUnauthorized: false,
                checkServerIdentity: () => undefined,
            })

            socket.setTimeout(timeoutMs)

            socket.once('secureConnect', () => {
                try {
                    const cert = socket.getPeerCertificate()
                    finish(extractSerialFromCertificate(cert))
                } catch {
                    finish(null)
                }
            })

            socket.once('timeout', () => finish(null))
            socket.once('error', () => finish(null))
            socket.once('close', () => finish(null))
        } catch {
            finish(null)
        }
    })
}

/**
 * Resolve o serial da impressora Bambu Lab lendo subject.CN do certificado TLS nas portas informadas.
 * @param {string} host
 * @param {object} [options]
 * @param {number[]} [options.ports=[8883]]
 * @param {number} [options.timeoutMs=1500]
 * @returns {Promise<string | null>}
 */
export async function resolveBambuSerialFromTls(host, { ports = [8883, 990, 6000], timeoutMs = 1500 } = {}) {
    const cleanHost = String(host || '').trim()
    if (!cleanHost) return null

    for (const port of ports) {
        const cn = await readTlsCertificateCN(cleanHost, port, timeoutMs)
        if (cn) return cn
    }

    return null
}
