/**
 * Captura de snapshots para impressoras Creality K2 via go2rtc
 */

import axios from 'axios'
import { registerGo2rtcStream } from '../../go2rtc-manager.js'
import { createSnapshotCache } from '../../utils/snapshot-cache.js'
import { SNAPSHOT } from '../../config/constants.js'
import { cameraSemaphore } from '../../utils/semaphore.js'
import { cameraHttpAgent } from '../../utils/http-agents.js'

// Cache de snapshots K2
const k2Cache = createSnapshotCache('K2')

// Instancia axios com agent HTTP reutilizavel
const axiosInstance = axios.create({
    httpAgent: cameraHttpAgent,
    timeout: 15000,
    maxRedirects: 0,
})

/**
 * Obtem a URL base do go2rtc
 * @returns {string}
 */
function getGo2rtcBaseUrl() {
    const baseUrl = process.env.GO2RTC_BASE_URL
    if (!baseUrl) {
        throw new Error('GO2RTC_BASE_URL nao configurada.')
    }
    return baseUrl.replace(/\/$/, '')
}

/**
 * Monta a especificacao de stream WebRTC da K2
 * @param {string} ip - IP da impressora
 * @returns {string}
 */
function buildK2Go2rtcSource(ip) {
    return `webrtc:http://${ip}:8000/call/webrtc_local#format=creality`
}

/**
 * Gera nome de stream unico para a impressora K2
 * @param {Object} printer - Dados da impressora
 * @returns {string}
 */
export function getK2StreamName(printer) {
    const sanitizedIp = printer.host.replace(/\./g, '_')
    return `k2_${sanitizedIp}`
}

/**
 * Para a captura de snapshots de uma impressora
 * @param {Object} printer - Dados da impressora
 */
export function stopSnapshotCapture(printer) {
    if (printer.snapshotTimeoutId) {
        clearTimeout(printer.snapshotTimeoutId)
        printer.snapshotTimeoutId = null
    }
}

/**
 * Captura snapshot via go2rtc (interno)
 * @param {Object} printer - Dados da impressora
 * @returns {Promise<Buffer>}
 */
async function captureK2SnapshotInternal(printer) {
    const baseUrl = getGo2rtcBaseUrl()
    const streamName = getK2StreamName(printer)
    const useRegisteredStream = printer.k2StreamRegistered === true

    let url
    let timeout

    if (useRegisteredStream) {
        url = `${baseUrl}/api/frame.jpeg?src=${encodeURIComponent(streamName)}`
        timeout = 5000
    } else {
        const dynamicSource = buildK2Go2rtcSource(printer.host)
        url = `${baseUrl}/api/frame.jpeg?src=${encodeURIComponent(dynamicSource)}`
        timeout = 15000
    }

    try {
        const response = await axiosInstance.get(url, {
            responseType: 'arraybuffer',
            timeout,
            validateStatus: (status) => status === 200,
        })

        if (!response.data || response.data.byteLength === 0) {
            throw new Error('go2rtc retornou resposta vazia')
        }

        return Buffer.from(response.data)
    } catch (error) {
        // Fallback para source dinamico
        if (useRegisteredStream && (error.response?.status === 404 || error.response?.status === 500)) {
            console.warn(`> Stream ${streamName} falhou, usando source dinamico como fallback...`)
            printer.k2StreamRegistered = false

            const dynamicSource = buildK2Go2rtcSource(printer.host)
            const fallbackUrl = `${baseUrl}/api/frame.jpeg?src=${encodeURIComponent(dynamicSource)}`

            const retryResponse = await axiosInstance.get(fallbackUrl, {
                responseType: 'arraybuffer',
                timeout: 15000,
                validateStatus: (status) => status === 200,
            })

            if (!retryResponse.data || retryResponse.data.byteLength === 0) {
                throw new Error('go2rtc retornou resposta vazia (fallback)')
            }

            return Buffer.from(retryResponse.data)
        }

        if (error.code === 'ECONNRESET') {
            throw new Error('Conexao resetada - WebRTC handshake pode ter falhado')
        } else if (error.code === 'ETIMEDOUT' || error.code === 'ECONNABORTED') {
            throw new Error('Timeout ao capturar snapshot - K2 pode estar offline')
        } else if (error.response) {
            throw new Error(`go2rtc respondeu status ${error.response.status}: ${error.response.statusText}`)
        } else {
            throw new Error(`Erro ao capturar snapshot: ${error.message}`)
        }
    }
}

/**
 * Captura snapshot via go2rtc com controle de concorrencia
 * @param {Object} printer - Dados da impressora
 * @returns {Promise<Buffer>}
 */
async function captureK2SnapshotViaGo2rtc(printer) {
    return cameraSemaphore.run(() => captureK2SnapshotInternal(printer))
}

/**
 * Inicia captura automatica de snapshots para impressora K2
 * @param {Object} printer - Dados da impressora
 */
export async function startK2SnapshotCapture(printer) {
    stopSnapshotCapture(printer)

    console.log(`> Starting automatic snapshot capture for K2 printer: ${printer.name}`)

    // Registrar stream no go2rtc
    const streamName = getK2StreamName(printer)
    const streamSource = buildK2Go2rtcSource(printer.host)

    console.log(`> Tentando registrar stream no go2rtc:`)
    console.log(`  - Nome: ${streamName}`)
    console.log(`  - Source: ${streamSource}`)

    const registered = await registerGo2rtcStream(streamName, streamSource)
    if (!registered) {
        console.error(`> Falha ao registrar stream ${streamName} no go2rtc.`)
        printer.k2StreamRegistered = false
    } else {
        console.log(`> Stream ${streamName} registrado com sucesso!`)
        printer.k2StreamRegistered = true
    }

    const captureSnapshot = async () => {
        if (!k2Cache.canCapture(printer.host, printer.name)) {
            return
        }

        if (printer.k2CapturePromise) {
            try {
                await printer.k2CapturePromise
            } catch {
                // Ignorar
            }
            if (printer.k2CapturePromise) {
                return
            }
        }

        const capturePromise = (async () => {
            try {
                const imageData = await captureK2SnapshotViaGo2rtc(printer)
                k2Cache.recordSuccess(printer.host, imageData, printer.name)

                const failureInfo = k2Cache.getFailureInfo(printer.host)
                if (failureInfo.count > 0) {
                    console.log(`> K2 ${printer.name}: Snapshot capturado com sucesso apos ${failureInfo.count} falha(s)`)
                }
            } catch (error) {
                k2Cache.recordFailure(printer.host, printer.name, error)
            }
        })()

        printer.k2CapturePromise = capturePromise
        try {
            await capturePromise
        } finally {
            if (printer.k2CapturePromise === capturePromise) {
                printer.k2CapturePromise = null
            }
        }
    }

    const scheduleNextCapture = async () => {
        await captureSnapshot()

        const failureInfo = k2Cache.getFailureInfo(printer.host)
        let nextInterval = SNAPSHOT.CAPTURE_INTERVAL_MS

        if (failureInfo.isInCooldown) {
            nextInterval = SNAPSHOT.CAPTURE_INTERVAL_COOLDOWN_MS
        } else if (failureInfo.count >= 1) {
            nextInterval = SNAPSHOT.CAPTURE_INTERVAL_FAILURE_MS
        }

        printer.snapshotTimeoutId = setTimeout(scheduleNextCapture, nextInterval)
    }

    scheduleNextCapture()
}

/**
 * Obtem snapshot do cache
 * @param {string} host - IP da impressora
 * @returns {Object|null}
 */
export function getK2Snapshot(host) {
    return k2Cache.get(host)
}

