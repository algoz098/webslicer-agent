/**
 * Decoder / Reassembler de frames H264 RTP -> Annex-B em JavaScript puro (sem ffmpeg)
 * O navegador decodifica o Annex-B nativamente via WebCodecs VideoDecoder.
 */

export class K2FrameDecoder {
    async init() {
        return true
    }

    /**
     * Reassembla payloads RTP H264 em stream Annex-B (00 00 00 01 + NAL units)
     * Suporta Single NAL (1-23), STAP-A (24) e FU-A (28).
     */
    reassembleToAnnexB(rtpPayloads) {
        const nalUnits = this.reassembleNalUnits(rtpPayloads)
        if (nalUnits.length === 0) {
            throw new Error('No NAL units found in RTP stream')
        }
        return this.createAnnexBStream(nalUnits)
    }

    reassembleNalUnits(payloads) {
        const nalUnits = []
        let fragmentBuffer = null

        for (const payload of payloads) {
            if (!payload || payload.length < 2) continue

            const nalHeader = payload[0]
            const nalType = nalHeader & 0x1f

            if (nalType >= 1 && nalType <= 23) {
                fragmentBuffer = null
                nalUnits.push(payload)
            } else if (nalType === 24) {
                // STAP-A: aggregation packet [header][2-byte len][nal]...
                fragmentBuffer = null
                let offset = 1
                while (offset + 2 <= payload.length) {
                    const size = payload.readUInt16BE(offset)
                    offset += 2
                    if (size > 0 && offset + size <= payload.length) {
                        nalUnits.push(payload.subarray(offset, offset + size))
                    }
                    offset += size
                }
            } else if (nalType === 28) {
                // FU-A (Fragmented NAL unit)
                const fuHeader = payload[1]
                const isStart = (fuHeader & 0x80) !== 0
                const isEnd = (fuHeader & 0x40) !== 0
                const fragmentNalType = fuHeader & 0x1f
                const fragmentData = payload.subarray(2)

                if (isStart) {
                    const reconstructedHeader = Buffer.from([(nalHeader & 0xe0) | fragmentNalType])
                    fragmentBuffer = Buffer.concat([reconstructedHeader, fragmentData])
                } else if (fragmentBuffer) {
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

    createAnnexBStream(nalUnits) {
        const startCode = Buffer.from([0x00, 0x00, 0x00, 0x01])
        const parts = []
        for (const nal of nalUnits) {
            parts.push(startCode, nal)
        }
        return Buffer.concat(parts)
    }

    async cleanup() {}
}

export default K2FrameDecoder
