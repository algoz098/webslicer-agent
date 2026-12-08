/**
 * Captura de keyframes H264 nativa para Creality K2 / K2 Plus via WebRTC (werift), sem ffmpeg.
 * Suporta sinalizacao HTTP (:8000) e HTTPS criptografada (:videoPort / :443) com videoToken,
 * solicitacao ativa de keyframe via RTCP PLI e auto-descoberta/refresh de configuracao.
 */

import { K2WebRTCClient } from './k2-webrtc-client.js'
import { K2FrameDecoder } from './k2-frame-decoder.js'
import { fetchCrealityVideoConfig } from './k1-native-connection.js'

const CONNECTION_STABILIZE_MS = 400
const PLI_RETRY_DELAY_MS = 450
const activeConnections = new Map()
const decoder = new K2FrameDecoder()

function extractSpsPpsFromPayload(payload) {
    const found = []
    if (!payload || payload.length < 2) return found
    const nalType = payload[0] & 0x1f
    if (nalType === 7 || nalType === 8) {
        found.push({ type: nalType, nal: payload })
    } else if (nalType === 24) {
        let offset = 1
        while (offset + 2 <= payload.length) {
            const size = payload.readUInt16BE(offset)
            offset += 2
            if (size > 0 && offset + size <= payload.length) {
                const sub = payload.subarray(offset, offset + size)
                const subType = sub[0] & 0x1f
                if (subType === 7 || subType === 8) {
                    found.push({ type: subType, nal: sub })
                }
            }
            offset += size
        }
    }
    return found
}

function collectCompleteKeyframe(client, timeout) {
    return new Promise((resolve, reject) => {
        const idrPayloads = []
        let latestSps = client._lastSps || null
        let latestPps = client._lastPps || null
        let collectingIdr = false
        let settled = false
        let timer = null
        let pliRetryTimer = null

        const cleanup = () => {
            client.onFrame = null
            client.onDisconnect = null
            if (timer) clearTimeout(timer)
            if (pliRetryTimer) clearTimeout(pliRetryTimer)
        }

        const finishSuccess = () => {
            if (settled) return
            settled = true
            cleanup()

            if (latestSps) client._lastSps = latestSps
            if (latestPps) client._lastPps = latestPps

            const nals = []
            if (latestSps) nals.push(latestSps)
            if (latestPps) nals.push(latestPps)
            const body = decoder.createAnnexBStream(nals)
            const idrAnnexB = decoder.reassembleToAnnexB(idrPayloads)
            resolve(Buffer.concat([body, idrAnnexB]))
        }

        timer = setTimeout(() => {
            if (settled) return
            settled = true
            cleanup()
            if (idrPayloads.length > 0 && (latestSps || latestPps)) {
                try {
                    const nals = []
                    if (latestSps) nals.push(latestSps)
                    if (latestPps) nals.push(latestPps)
                    resolve(Buffer.concat([decoder.createAnnexBStream(nals), decoder.reassembleToAnnexB(idrPayloads)]))
                    return
                } catch {
                    // fall through
                }
            }
            const err = new Error('Timeout waiting for H264 keyframe from K2 WebRTC')
            err.code = 'CAMERA_TIMEOUT'
            reject(err)
        }, timeout)

        client.onDisconnect = (state) => {
            if (settled) return
            settled = true
            cleanup()
            const err = new Error(`K2 WebRTC connection lost (state: ${state})`)
            err.code = 'CAMERA_DISCONNECTED'
            reject(err)
        }

        client.onFrame = (payload) => {
            if (settled || !payload || payload.length < 2) return

            for (const item of extractSpsPpsFromPayload(payload)) {
                if (item.type === 7) {
                    latestSps = item.nal
                    client._lastSps = item.nal
                }
                if (item.type === 8) {
                    latestPps = item.nal
                    client._lastPps = item.nal
                }
            }

            const nalType = payload[0] & 0x1f

            if (nalType === 5) {
                // Single-packet IDR frame
                idrPayloads.length = 0
                idrPayloads.push(payload)
                if (latestSps && latestPps) {
                    finishSuccess()
                }
                return
            }

            if (nalType === 28) {
                const fuHeader = payload[1]
                const fragmentNalType = fuHeader & 0x1f
                const isStart = (fuHeader & 0x80) !== 0
                const isEnd = (fuHeader & 0x40) !== 0

                if (fragmentNalType === 5) {
                    if (isStart) {
                        idrPayloads.length = 0
                        collectingIdr = true
                    }
                    if (collectingIdr) {
                        idrPayloads.push(payload)
                        if (isEnd && latestSps && latestPps) {
                            finishSuccess()
                        }
                    }
                }
            }
        }

        // Solicitar keyframe ativamente via RTCP PLI (fundamental para conexoes reutilizadas)
        client.requestKeyframe?.().catch(() => {})
        pliRetryTimer = setTimeout(() => {
            if (!settled && idrPayloads.length === 0) {
                client.requestKeyframe?.().catch(() => {})
            }
        }, PLI_RETRY_DELAY_MS)
    })
}

function buildWebRtcOptions(options = {}) {
    return {
        videoEncryption: options.videoEncryption,
        videoPort: options.videoPort,
        videoToken: options.videoToken,
        features: options.features,
        secureConnection: options.secureConnection,
        fallbackToHttp: options.fallbackToHttp,
        timeout: options.timeout,
    }
}

function shouldAttemptConfigRefresh(error, options) {
    if (options.autoResolveConfig === false && typeof options.resolveConfig !== 'function') {
        return false
    }
    if (error?.code === 'CAMERA_AUTH_FAILED') return true
    const status = error?.response?.status
    if (status === 401 || status === 403) return true
    // Se nao tinhamos config criptografada e HTTP :8000 foi recusado, tentar descobrir /info + getToken
    if (!options.videoEncryption && (error?.code === 'ECONNREFUSED' || error?.code === 'ECONNRESET')) {
        return true
    }
    return false
}

/**
 * Captura um keyframe H264 Annex-B completo (SPS + PPS + IDR) da camera K2 via WebRTC nativo.
 */
export async function captureK2Snapshot(ip, options = {}, _retried = false) {
    const {
        reuseConnection = true,
        timeout = 10000,
        resolveConfig = null,
    } = options

    const webrtcOptions = buildWebRtcOptions(options)
    let client = null
    let shouldDisconnect = false

    try {
        if (reuseConnection && activeConnections.has(ip)) {
            client = activeConnections.get(ip)
            if (!client.isConnected() || client.hasConfigChanged?.(webrtcOptions)) {
                client.disconnect()
                activeConnections.delete(ip)
                client = null
            }
        }

        if (!client) {
            client = new K2WebRTCClient(ip, webrtcOptions)
            await client.connect()
            if (reuseConnection) {
                activeConnections.set(ip, client)
            } else {
                shouldDisconnect = true
            }
            await new Promise((r) => setTimeout(r, CONNECTION_STABILIZE_MS))
        }

        const annexB = await collectCompleteKeyframe(client, timeout)
        console.log(`> K2 H264 Keyframe: Capturado ${annexB.length} bytes de ${ip}`)
        return annexB
    } catch (error) {
        if (reuseConnection && client) {
            if (activeConnections.get(ip) === client) {
                activeConnections.delete(ip)
            }
            shouldDisconnect = true
        }

        if (!_retried && shouldAttemptConfigRefresh(error, options)) {
            const resolver = typeof resolveConfig === 'function'
                ? resolveConfig
                : () => fetchCrealityVideoConfig(ip, { timeoutMs: 2500 })
            try {
                const resolved = await resolver()
                if (resolved && (resolved.videoToken || resolved.videoEncryption || resolved.videoPort)) {
                    return await captureK2Snapshot(
                        ip,
                        {
                            ...options,
                            videoEncryption: resolved.videoEncryption,
                            videoPort: resolved.videoPort,
                            videoToken: resolved.videoToken,
                            features: resolved.features,
                            secureConnection: resolved.secureConnection,
                        },
                        true,
                    )
                }
            } catch {
                // manter erro original caso refresh falhe
            }
        }

        throw error
    } finally {
        if (shouldDisconnect && client) {
            client.disconnect()
        }
    }
}

export function disconnectAll() {
    for (const [, client] of activeConnections) {
        client.disconnect()
    }
    activeConnections.clear()
}

export function disconnect(ip) {
    if (activeConnections.has(ip)) {
        activeConnections.get(ip).disconnect()
        activeConnections.delete(ip)
    }
}

export default { captureK2Snapshot, disconnect, disconnectAll }
