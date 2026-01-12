/**
 * Cliente WebRTC nativo para Creality K2
 * Implementacao pura em JavaScript usando werift, eliminando dependencia do go2rtc
 */

import { RTCPeerConnection, RTCRtpCodecParameters } from 'werift'
import axios from 'axios'

// Configuracoes
const WEBRTC_ENDPOINT = '/call/webrtc_local'
const WEBRTC_PORT = 8000
const CONNECTION_TIMEOUT_MS = 10000
const ICE_GATHERING_TIMEOUT_MS = 5000

/**
 * Classe para gerenciar conexao WebRTC com impressora Creality K2
 */
export class K2WebRTCClient {
    constructor(ip) {
        this.ip = ip
        this.pc = null
        this.connected = false
        this.videoTrack = null
        this.videoTransceiver = null
        this.lastFrame = null
        this.lastFrameTime = 0
        this.onFrame = null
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
                console.log(`> K2 WebRTC: Estado da conexao - ${this.pc.connectionState}`)
                this.connected = this.pc.connectionState === 'connected'
            })

            // Adicionar transceiver para receber video (sendrecv como a K2 espera)
            this.videoTransceiver = this.pc.addTransceiver('video', {
                direction: 'sendrecv',
            })

            // Usar transceiver.onTrack para receber a track (mais confiavel que pc.ontrack)
            this.videoTransceiver.onTrack.subscribe((track) => {
                console.log(`> K2 WebRTC: Track recebida - ${track.kind}`)
                this.videoTrack = track
                this.setupVideoHandler()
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

            console.log(`> K2 WebRTC: Conectado a ${this.ip}`)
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
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                // Nao rejeitar, apenas resolver - ICE pode funcionar mesmo sem gathering completo
                resolve()
            }, ICE_GATHERING_TIMEOUT_MS)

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
     * @param {string} offerSdp - SDP da offer
     * @returns {Promise<string>} SDP da answer
     */
    async sendOfferToK2(offerSdp) {
        const url = `http://${this.ip}:${WEBRTC_PORT}${WEBRTC_ENDPOINT}`

        // Creality usa formato especial: Base64 de JSON
        const offerJson = JSON.stringify({
            type: 'offer',
            sdp: offerSdp,
        })
        const offerBase64 = Buffer.from(offerJson).toString('base64')

        const response = await axios.post(url, offerBase64, {
            headers: {
                'Content-Type': 'plain/text',
            },
            timeout: CONNECTION_TIMEOUT_MS,
            responseType: 'text',
        })

        // Decodificar resposta Base64
        const answerJson = Buffer.from(response.data, 'base64').toString('utf-8')
        const answerObj = JSON.parse(answerJson)

        return answerObj.sdp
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
                        const n = parseInt(pt)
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
            this.lastFrame = null
            console.log(`> K2 WebRTC: Desconectado de ${this.ip}`)
        } catch (error) {
            console.error(`> K2 WebRTC: Erro ao desconectar - ${error.message}`)
        }
    }
}

export default K2WebRTCClient

