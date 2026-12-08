/**
 * Cliente WebRTC nativo para Creality K2 / K2 Plus
 * Implementacao pura em JavaScript usando werift, eliminando dependencia do go2rtc.
 * Suporta sinalizacao HTTP (:8000) e HTTPS criptografada (:videoPort / :443) com videoToken,
 * substituicao de candidatos mDNS no offer SDP e envio de RTCP PLI para keyframes.
 */

import dgram from 'node:dgram'
import net from 'node:net'
import { RTCPeerConnection, RTCRtpCodecParameters } from 'werift'
import axios from 'axios'
import { parseValidPort, requestCrealityHttps } from './creality-tls.js'

const WEBRTC_ENDPOINT = '/call/webrtc_local'
const WEBRTC_PORT = 8000
const HTTPS_WEBRTC_PORT = 443
const HTTP_CONNECTION_TIMEOUT_MS = 20000
const HTTPS_CONNECTION_TIMEOUT_MS = 40000
const ICE_GATHERING_TIMEOUT_MS = 5000
const TRACK_TIMEOUT_MS = 10000

/**
 * Descobre o IP local da interface que roteia ate o host remoto (espelha Boost.Asio UDP connect do Creality Print)
 * @param {string} remoteIp
 * @param {number} [timeoutMs=800]
 * @returns {Promise<string>}
 */
export function resolveLocalRoutingIp(remoteIp, timeoutMs = 800) {
    if (!remoteIp || !net.isIPv4(remoteIp)) return Promise.resolve('')

    return new Promise((resolve) => {
        let settled = false
        const sock = dgram.createSocket('udp4')
        const finish = (ip) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            try {
                sock.close()
            } catch {
                // ignore
            }
            resolve(ip || '')
        }

        const timer = setTimeout(() => finish(''), timeoutMs)
        sock.once('error', () => finish(''))
        try {
            sock.connect(80, remoteIp, () => {
                try {
                    const addr = sock.address()?.address || ''
                    finish(net.isIPv4(addr) ? addr : '')
                } catch {
                    finish('')
                }
            })
        } catch {
            finish('')
        }
    })
}

/**
 * Substitui endereco mDNS (.local ou nao-IP) na primeira linha a=candidate pelo IPv4 local real,
 * espelhando DeviceMgrRoutes.cpp / SendToPrinter.cpp do Creality Print.
 * @param {string} sdp
 * @param {string} localIp
 * @returns {string}
 */
export function replaceMdnsCandidatesInSdp(sdp, localIp) {
    if (!sdp || !localIp) return sdp
    const lines = sdp.split('\n')
    let mdnsAddr = ''
    for (const line of lines) {
        if (!line.includes('a=candidate')) continue
        const tokens = line.trim().split(/\s+/)
        if (tokens.length > 4 && tokens[4] && !net.isIP(tokens[4])) {
            mdnsAddr = tokens[4]
            break
        }
    }
    if (!mdnsAddr) return sdp
    return sdp.split(mdnsAddr).join(localIp)
}

/**
 * Constroi payload Base64 JSON para /call/webrtc_local
 * @param {string} offerSdp
 * @param {Object} [options]
 * @param {string} [options.token]
 * @returns {string}
 */
export function buildOfferPayload(offerSdp, { token = '' } = {}) {
    const offerJson = {
        type: 'offer',
        sdp: offerSdp,
    }
    const cleanToken = typeof token === 'string' ? token.trim() : ''
    if (cleanToken) {
        offerJson.token = cleanToken
    }
    return Buffer.from(JSON.stringify(offerJson)).toString('base64')
}

/**
 * Decodifica resposta de /call/webrtc_local (Base64 de JSON { type: "answer", sdp })
 * @param {string} rawResponse
 * @returns {string} SDP da answer
 */
export function decodeCrealityAnswerResponse(rawResponse) {
    const rawText = typeof rawResponse === 'string' ? rawResponse.trim() : ''
    if (!rawText) {
        const err = new Error('Empty response from Creality WebRTC signaling')
        err.code = 'CAMERA_SIGNALING_ERROR'
        throw err
    }

    // Alguns firmwares retornam JSON direto em caso de erro de token/autorizacao
    if (rawText.startsWith('{')) {
        let parsedErr = null
        try {
            parsedErr = JSON.parse(rawText)
        } catch {
            // fall through
        }
        if (parsedErr && !parsedErr.sdp) {
            const detail = parsedErr.msg || parsedErr.message || parsedErr.error || rawText
            const err = new Error(`Creality WebRTC signaling rejected: ${detail}`)
            err.code = /token|auth|unauthoriz|forbid|401|403/i.test(rawText)
                ? 'CAMERA_AUTH_FAILED'
                : 'CAMERA_SIGNALING_ERROR'
            throw err
        }
        if (parsedErr?.sdp) {
            return parsedErr.sdp
        }
    }

    let decodedJson = ''
    try {
        decodedJson = Buffer.from(rawText, 'base64').toString('utf8')
    } catch (e) {
        const err = new Error(`Failed to base64-decode WebRTC answer: ${e.message}`)
        err.code = 'CAMERA_SIGNALING_ERROR'
        throw err
    }

    let answerObj = null
    try {
        answerObj = JSON.parse(decodedJson)
    } catch {
        const err = new Error(`Invalid JSON in WebRTC answer: ${decodedJson.slice(0, 120)}`)
        err.code = /token|auth|unauthoriz|forbid/i.test(decodedJson)
            ? 'CAMERA_AUTH_FAILED'
            : 'CAMERA_SIGNALING_ERROR'
        throw err
    }

    if (!answerObj || typeof answerObj.sdp !== 'string' || !answerObj.sdp.trim()) {
        const detail = answerObj?.msg || answerObj?.message || answerObj?.error || 'missing sdp'
        const err = new Error(`Creality WebRTC signaling error: ${detail}`)
        err.code = /token|auth|unauthoriz|forbid|401|403/i.test(JSON.stringify(answerObj))
            ? 'CAMERA_AUTH_FAILED'
            : 'CAMERA_SIGNALING_ERROR'
        throw err
    }

    return answerObj.sdp
}

/**
 * Classe para gerenciar conexao WebRTC com impressora Creality K2
 */
export class K2WebRTCClient {
    constructor(ip, options = {}) {
        this.ip = ip
        this.options = options
        const features = Array.isArray(options.features) ? options.features : []
        this.videoEncryption = Boolean(
            options.videoEncryption || features.includes('videoInfo.videoEncryption'),
        )
        const configuredPort = parseValidPort(options.videoPort)
        this.videoPort = this.videoEncryption
            ? (configuredPort || HTTPS_WEBRTC_PORT)
            : (configuredPort || WEBRTC_PORT)
        this.videoToken = typeof options.videoToken === 'string' ? options.videoToken.trim() : ''
        this.fallbackToHttp = options.fallbackToHttp !== false
        this.iceGatheringTimeoutMs = options.iceGatheringTimeoutMs ?? ICE_GATHERING_TIMEOUT_MS
        this.trackTimeoutMs = options.trackTimeoutMs ?? TRACK_TIMEOUT_MS
        this.answerTimeoutMs = options.answerTimeoutMs ?? options.timeout ?? (
            this.videoEncryption ? HTTPS_CONNECTION_TIMEOUT_MS : HTTP_CONNECTION_TIMEOUT_MS
        )

        this.pc = null
        this.connected = false
        this.videoTrack = null
        this.videoTransceiver = null
        this.lastFrame = null
        this.lastFrameTime = 0
        this.packetsReceived = 0
        this.onFrame = null
        this.onDisconnect = null
        this._trackPromise = null
    }

    /**
     * Atualiza configuracao de sinalizacao (ex: novo videoToken)
     * @param {Object} next
     */
    updateSignalingConfig(next = {}) {
        const features = Array.isArray(next.features) ? next.features : []
        if (next.videoEncryption !== undefined || features.length > 0) {
            this.videoEncryption = Boolean(
                next.videoEncryption || features.includes('videoInfo.videoEncryption'),
            )
        }
        const nextPort = parseValidPort(next.videoPort)
        if (nextPort) {
            this.videoPort = nextPort
        } else if (this.videoEncryption && !parseValidPort(this.options.videoPort)) {
            this.videoPort = HTTPS_WEBRTC_PORT
        }
        if (typeof next.videoToken === 'string') {
            this.videoToken = next.videoToken.trim()
        }
    }

    /**
     * Verifica se a configuracao atual diverge da informada
     * @param {Object} next
     * @returns {boolean}
     */
    hasConfigChanged(next = {}) {
        const features = Array.isArray(next.features) ? next.features : []
        const nextEnc = Boolean(next.videoEncryption || features.includes('videoInfo.videoEncryption'))
        const nextPort = parseValidPort(next.videoPort) || (nextEnc ? HTTPS_WEBRTC_PORT : WEBRTC_PORT)
        const nextToken = typeof next.videoToken === 'string' ? next.videoToken.trim() : ''
        return nextEnc !== this.videoEncryption || nextPort !== this.videoPort || (nextToken && nextToken !== this.videoToken)
    }

    /**
     * Conecta a camera da K2 via WebRTC
     * @returns {Promise<boolean>} true se conectou com sucesso
     */
    async connect() {
        try {
            // Criar PeerConnection com codec H264 configurado corretamente
            this.pc = new RTCPeerConnection({
                codecs: {
                    video: [
                        new RTCRtpCodecParameters({
                            mimeType: 'video/H264',
                            clockRate: 90000,
                            rtcpFeedback: [
                                { type: 'ccm', parameter: 'fir' },
                                { type: 'nack' },
                                { type: 'nack', parameter: 'pli' },
                                { type: 'goog-remb' },
                            ],
                            parameters: 'packetization-mode=1;profile-level-id=42001f;level-asymmetry-allowed=1',
                        }),
                    ],
                },
                // Conexao local direta, sem ICE servers
                iceServers: [],
                bundlePolicy: 'max-bundle',
            })

            // Handler para mudancas de estado
            this.pc.connectionStateChange.subscribe(() => {
                const state = this.pc?.connectionState
                console.log(`> K2 WebRTC: Estado da conexao - ${state}`)
                this.connected = state === 'connected'
                if (state === 'disconnected' || state === 'failed' || state === 'closed') {
                    this.lastFrame = null
                    this.onDisconnect?.(state)
                }
            })

            // Adicionar transceiver para receber video (sendrecv como a K2 espera)
            this.videoTransceiver = this.pc.addTransceiver('video', {
                direction: 'sendrecv',
            })

            // Registrar espera da track antes de setRemoteDescription para nao perder o evento
            this._trackPromise = new Promise((resolve, reject) => {
                let settled = false
                const timer = setTimeout(() => {
                    if (settled) return
                    settled = true
                    const err = new Error('Timeout waiting for video track from K2 WebRTC')
                    err.code = 'CAMERA_TIMEOUT'
                    reject(err)
                }, this.trackTimeoutMs)

                this.videoTransceiver.onTrack.subscribe((track) => {
                    console.log(`> K2 WebRTC: Track recebida - ${track.kind}`)
                    this.videoTrack = track
                    this.setupVideoHandler()
                    if (!settled) {
                        settled = true
                        clearTimeout(timer)
                        resolve(track)
                    }
                })
            })

            // Criar offer
            const offer = await this.pc.createOffer()
            await this.pc.setLocalDescription(offer)

            // Aguardar ICE gathering
            await this.waitForIceGathering()

            const localSdp = this.pc.localDescription.sdp

            // Enviar offer para a K2 e receber answer
            const answerSdp = await this.sendOfferToK2(localSdp)

            // Aplicar fix do SDP da Creality
            const fixedAnswerSdp = this.fixCrealitySdp(answerSdp)

            // Setar remote description
            await this.pc.setRemoteDescription({
                type: 'answer',
                sdp: fixedAnswerSdp,
            })

            await this._trackPromise

            console.log(`> K2 WebRTC: Conectado a ${this.ip} (${this.videoEncryption ? `https:${this.videoPort}` : `http:${this.videoPort}`})`)
            return true
        } catch (error) {
            console.error(`> K2 WebRTC: Erro ao conectar - ${error.message}`)
            this.disconnect()
            throw error
        }
    }

    /**
     * Aguarda o ICE gathering completar
     */
    async waitForIceGathering() {
        return new Promise((resolve) => {
            const timeout = setTimeout(() => {
                // Nao rejeitar, apenas resolver - ICE pode funcionar mesmo sem gathering completo
                resolve()
            }, this.iceGatheringTimeoutMs)

            if (this.pc.iceGatheringState === 'complete') {
                clearTimeout(timeout)
                resolve()
                return
            }

            // Usar API do werift para monitorar ICE gathering
            this.pc.iceGatheringStateChange.subscribe((state) => {
                if (state === 'complete') {
                    clearTimeout(timeout)
                    resolve()
                }
            })
        })
    }

    /**
     * Envia offer SDP para a K2 e recebe answer
     * Suporta HTTPS (:videoPort / :443) com token + fallback para HTTP (:8000)
     * @param {string} offerSdp - SDP da offer
     * @returns {Promise<string>} SDP da answer
     */
    async sendOfferToK2(offerSdp) {
        const localIp = await resolveLocalRoutingIp(this.ip)
        const normalizedOfferSdp = replaceMdnsCandidatesInSdp(offerSdp, localIp)

        if (this.videoEncryption) {
            const port = this.videoPort || HTTPS_WEBRTC_PORT
            const httpsUrl = `https://${this.ip}:${port}${WEBRTC_ENDPOINT}`
            const encryptedPayload = buildOfferPayload(normalizedOfferSdp, {
                token: this.videoToken,
            })

            try {
                const response = await requestCrealityHttps({
                    method: 'POST',
                    url: httpsUrl,
                    data: encryptedPayload,
                    headers: {
                        'Content-Type': 'plain/text',
                    },
                    timeout: this.answerTimeoutMs,
                    responseType: 'text',
                })
                return decodeCrealityAnswerResponse(response.data)
            } catch (httpsError) {
                const status = httpsError?.response?.status
                if (status === 401 || status === 403 || httpsError?.code === 'CAMERA_AUTH_FAILED') {
                    httpsError.code = 'CAMERA_AUTH_FAILED'
                    throw httpsError
                }
                if (!this.fallbackToHttp) {
                    throw httpsError
                }
                console.warn(`> K2 WebRTC: Sinalizacao HTTPS falhou (${httpsError.message}), tentando fallback HTTP :${WEBRTC_PORT}`)
            }
        }

        const httpPort = !this.videoEncryption && this.videoPort ? this.videoPort : WEBRTC_PORT
        const httpUrl = `http://${this.ip}:${httpPort}${WEBRTC_ENDPOINT}`
        const plainPayload = buildOfferPayload(normalizedOfferSdp)

        const response = await axios.post(httpUrl, plainPayload, {
            headers: {
                'Content-Type': 'plain/text',
            },
            timeout: this.answerTimeoutMs,
            responseType: 'text',
        })

        return decodeCrealityAnswerResponse(response.data)
    }

    /**
     * Envia RTCP PLI (Picture Loss Indication) solicitando novo keyframe (SPS+PPS+IDR)
     * @returns {Promise<boolean>}
     */
    async requestKeyframe() {
        try {
            const receiver = this.videoTransceiver?.receiver
            const ssrc = this.videoTrack?.ssrc
            if (receiver && typeof receiver.sendRtcpPLI === 'function' && ssrc) {
                await receiver.sendRtcpPLI(ssrc)
                return true
            }
        } catch {
            // ignorar falha pontual de envio RTCP
        }
        return false
    }

    /**
     * Aplica fix no SDP da Creality
     * A K2 envia SDP com codecs duplicados e atributos x-google que causam problemas
     * @param {string} sdp - SDP original
     * @returns {string} SDP corrigido
     */
    fixCrealitySdp(sdp) {
        const lines = sdp.split('\r\n')
        const result = []
        const seenRtpmap = new Set()
        const seenFmtp = new Set()

        for (const line of lines) {
            // Remover linhas rtpmap duplicadas (K2 envia a=rtpmap:96 duas vezes)
            if (line.startsWith('a=rtpmap:')) {
                const key = line.split(' ')[0] // a=rtpmap:96
                if (seenRtpmap.has(key)) {
                    continue
                }
                seenRtpmap.add(key)
            }

            // Remover linhas fmtp duplicadas
            if (line.startsWith('a=fmtp:')) {
                const key = line.split(' ')[0] // a=fmtp:96
                if (seenFmtp.has(key)) {
                    continue
                }
                seenFmtp.add(key)
            }

            // Ignorar atributos x-google que causam problemas
            if (line.includes('x-google')) {
                continue
            }

            // Corrigir linha m=video com payload types duplicados
            if (line.startsWith('m=video')) {
                const parts = line.split(' ')
                if (parts.length > 3) {
                    const prefix = parts.slice(0, 3).join(' ')
                    const payloadTypes = parts.slice(3)
                    // Remover duplicados e manter apenas payload types validos (0-127)
                    const uniquePts = [...new Set(payloadTypes)].filter((pt) => {
                        const n = parseInt(pt, 10)
                        return !isNaN(n) && n >= 0 && n <= 127
                    })
                    if (uniquePts.length === 0) {
                        uniquePts.push('96')
                    }
                    result.push(`${prefix} ${uniquePts.join(' ')}`)
                    continue
                }
            }

            result.push(line)
        }

        return result.join('\r\n')
    }

    /**
     * Configura handler para receber frames de video
     */
    setupVideoHandler() {
        if (!this.videoTrack) {
            console.log('> K2 WebRTC: setupVideoHandler chamado mas videoTrack e null')
            return
        }

        console.log(`> K2 WebRTC: Configurando handler para track ${this.videoTrack.kind}`)
        console.log(`> K2 WebRTC: Track SSRC: ${this.videoTrack.ssrc}`)

        // Werift emite RTP packets
        this.videoTrack.onReceiveRtp.subscribe((packet) => {
            this.packetsReceived++
            this.lastFrame = packet.payload
            this.lastFrameTime = Date.now()

            if (this.onFrame) {
                this.onFrame(packet.payload, packet.header.timestamp)
            }
        })

        // Log quando receber primeiro pacote
        this.videoTrack.onReceiveRtp.once(() => {
            console.log('> K2 WebRTC: Primeiro pacote RTP recebido!')
        })
    }

    /**
     * Retorna o ultimo frame H264 recebido
     * @returns {Buffer|null} Frame H264 ou null se nao disponivel
     */
    getLastFrame() {
        return this.lastFrame
    }

    /**
     * Verifica se a conexao esta ativa
     * @returns {boolean}
     */
    isConnected() {
        return this.connected && this.pc && this.pc.connectionState === 'connected'
    }

    /**
     * Desconecta da camera
     */
    disconnect() {
        try {
            if (this.pc) {
                this.pc.close()
                this.pc = null
            }
            this.connected = false
            this.videoTrack = null
            this.videoTransceiver = null
            this._trackPromise = null
            this.lastFrame = null
            console.log(`> K2 WebRTC: Desconectado de ${this.ip}`)
        } catch (error) {
            console.error(`> K2 WebRTC: Erro ao desconectar - ${error.message}`)
        }
    }
}

export default K2WebRTCClient
