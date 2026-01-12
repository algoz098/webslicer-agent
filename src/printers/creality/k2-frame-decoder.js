/**
 * Decoder de frames H264 para JPEG
 * Usa ffmpeg-static (binario pre-compilado via npm) para converter frames H264 em snapshots JPEG
 * Nao requer instalacao manual do ffmpeg no sistema
 */

import { spawn } from 'child_process'
import ffmpegPath from 'ffmpeg-static'

/**
 * Classe para decodificar frames H264 em JPEG
 */
export class K2FrameDecoder {
    constructor() {
        this.initialized = false
    }

    /**
     * Inicializa o decoder
     */
    async init() {
        if (this.initialized) return

        if (!ffmpegPath) {
            throw new Error('ffmpeg-static nao encontrado')
        }

        this.initialized = true
        console.log(`> K2 Frame Decoder: Usando ffmpeg de ${ffmpegPath}`)
    }

    /**
     * Decodifica um frame H264 para JPEG usando ffmpeg-static
     * @param {Buffer} h264Data - Dados do frame H264 (NAL units)
     * @returns {Promise<Buffer>} Buffer com imagem JPEG
     */
    async decodeFrame(h264Data) {
        await this.init()

        return new Promise((resolve, reject) => {
            const jpegChunks = []
            const stderrChunks = []
            let rejected = false

            // Usar ffmpeg para converter H264 -> JPEG
            const ffmpeg = spawn(ffmpegPath, [
                '-f', 'h264',
                '-i', 'pipe:0',
                '-frames:v', '1',
                '-f', 'image2pipe',
                '-vcodec', 'mjpeg',
                '-q:v', '2',
                '-y',
                'pipe:1',
            ], {
                stdio: ['pipe', 'pipe', 'pipe'],
            })

            ffmpeg.stdout.on('data', (chunk) => {
                jpegChunks.push(chunk)
            })

            ffmpeg.stderr.on('data', (data) => {
                stderrChunks.push(data)
            })

            ffmpeg.on('close', (code) => {
                if (rejected) return
                if (code === 0 && jpegChunks.length > 0) {
                    resolve(Buffer.concat(jpegChunks))
                } else {
                    const stderr = Buffer.concat(stderrChunks).toString()
                    reject(new Error(`ffmpeg exited with code ${code}: ${stderr.slice(-200)}`))
                }
            })

            ffmpeg.on('error', (error) => {
                if (rejected) return
                rejected = true
                reject(error)
            })

            // Tratar erro no stdin (EPIPE)
            ffmpeg.stdin.on('error', (error) => {
                if (error.code === 'EPIPE') {
                    // ffmpeg fechou antes de ler tudo, normal se dados invalidos
                    return
                }
                if (rejected) return
                rejected = true
                reject(error)
            })

            // Enviar dados H264 para ffmpeg
            ffmpeg.stdin.write(h264Data)
            ffmpeg.stdin.end()
        })
    }

    /**
     * Decodifica multiplos RTP packets H264 acumulados em um frame JPEG
     * @param {Buffer[]} rtpPayloads - Array de payloads RTP H264
     * @returns {Promise<Buffer>} Buffer com imagem JPEG
     */
    async decodeRtpPayloads(rtpPayloads) {
        // H264 RTP usa NAL units fragmentados
        // Precisamos reassemblar antes de decodificar
        const nalUnits = this.reassembleNalUnits(rtpPayloads)
        
        if (nalUnits.length === 0) {
            throw new Error('No NAL units found')
        }

        // Criar stream H264 Annex B (com start codes)
        const h264Stream = this.createAnnexBStream(nalUnits)
        
        return this.decodeFrame(h264Stream)
    }

    /**
     * Reassembla NAL units de payloads RTP H264
     * @param {Buffer[]} payloads - Payloads RTP
     * @returns {Buffer[]} NAL units reassemblados
     */
    reassembleNalUnits(payloads) {
        const nalUnits = []
        let fragmentBuffer = null

        for (const payload of payloads) {
            if (payload.length < 2) continue

            const nalHeader = payload[0]
            const nalType = nalHeader & 0x1f

            if (nalType >= 1 && nalType <= 23) {
                // NAL unit simples
                nalUnits.push(payload)
            } else if (nalType === 28) {
                // FU-A (Fragmented NAL unit)
                const fuHeader = payload[1]
                const isStart = (fuHeader & 0x80) !== 0
                const isEnd = (fuHeader & 0x40) !== 0
                const fragmentNalType = fuHeader & 0x1f
                const fragmentData = payload.slice(2)

                if (isStart) {
                    // Inicio do fragmento
                    const reconstructedHeader = Buffer.from([(nalHeader & 0xe0) | fragmentNalType])
                    fragmentBuffer = Buffer.concat([reconstructedHeader, fragmentData])
                } else if (fragmentBuffer) {
                    // Continuacao do fragmento
                    fragmentBuffer = Buffer.concat([fragmentBuffer, fragmentData])
                }

                if (isEnd && fragmentBuffer) {
                    nalUnits.push(fragmentBuffer)
                    fragmentBuffer = null
                }
            }
        }

        return nalUnits
    }

    /**
     * Cria stream H264 Annex B com start codes
     * @param {Buffer[]} nalUnits - NAL units
     * @returns {Buffer} Stream H264 Annex B
     */
    createAnnexBStream(nalUnits) {
        const startCode = Buffer.from([0x00, 0x00, 0x00, 0x01])
        const parts = []

        for (const nal of nalUnits) {
            parts.push(startCode)
            parts.push(nal)
        }

        return Buffer.concat(parts)
    }

    /**
     * Limpa recursos
     */
    async cleanup() {
        this.initialized = false
    }
}

export default K2FrameDecoder
