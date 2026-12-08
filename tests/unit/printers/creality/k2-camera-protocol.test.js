import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import crypto from 'node:crypto'
import axios from 'axios'

import {
    CREALITY_CA_PEM,
    parseValidPort,
    parseCrealityDeviceInfo,
    isCertTimeError,
    verifyDerChainAgainstCrealityCa,
    requestCrealityHttps,
} from '../../../../src/printers/creality/creality-tls.js'
import {
    normalizeCrealityFeatures,
    applyCrealityVideoMetadata,
} from '../../../../src/printers/creality/k1-native-connection.js'
import {
    K2WebRTCClient,
    replaceMdnsCandidatesInSdp,
    buildOfferPayload,
    decodeCrealityAnswerResponse,
} from '../../../../src/printers/creality/k2-webrtc-client.js'
import {
    captureK2Snapshot,
    disconnectAll,
} from '../../../../src/printers/creality/k2-snapshot-native.js'

vi.mock('axios', () => {
    const mockAxios = vi.fn()
    mockAxios.post = vi.fn()
    mockAxios.get = vi.fn()
    return { default: mockAxios }
})

describe('Creality K2 Plus Camera Protocol', () => {
    beforeEach(() => {
        vi.spyOn(console, 'log').mockImplementation(() => {})
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        vi.spyOn(console, 'error').mockImplementation(() => {})
        axios.mockReset()
        axios.post.mockReset()
        axios.get.mockReset()
        disconnectAll()
    })

    afterEach(() => {
        disconnectAll()
        vi.restoreAllMocks()
    })

    describe('creality-tls', () => {
        it('loads Creality private CA certificate', () => {
            const ca = new crypto.X509Certificate(CREALITY_CA_PEM)
            expect(ca.subject).toContain('My Private CA')
        })

        it('validates TCP port values', () => {
            expect(parseValidPort(443)).toBe(443)
            expect(parseValidPort('8443')).toBe(8443)
            expect(parseValidPort(0)).toBe(0)
            expect(parseValidPort(-1)).toBe(0)
            expect(parseValidPort(70000)).toBe(0)
            expect(parseValidPort('abc')).toBe(0)
        })

        it('parses /info payload for HTTPS and HTTP sources', () => {
            const httpsInfo = parseCrealityDeviceInfo('192.168.1.50', {
                model: 'F008',
                mac: 'AA:BB:CC:DD:EE:FF',
                wssPort: 9998,
                videoPort: 8443,
            }, 'https')
            expect(httpsInfo).toMatchObject({
                host: '192.168.1.50',
                model: 'F008',
                mac: 'AA:BB:CC:DD:EE:FF',
                secureConnection: true,
                wssPort: 9998,
                videoPort: 8443,
                source: 'https',
            })

            const invalidHttps = parseCrealityDeviceInfo('192.168.1.50', {
                model: 'F008',
                mac: 'AA:BB:CC:DD:EE:FF',
                wssPort: 0,
                videoPort: 8443,
            }, 'https')
            expect(invalidHttps).toBeNull()

            const httpInfo = parseCrealityDeviceInfo('192.168.1.50', {
                model: 'F008',
                mac: 'AA:BB:CC:DD:EE:FF',
            }, 'http')
            expect(httpInfo).toMatchObject({
                secureConnection: false,
                wssPort: 0,
                videoPort: 0,
                source: 'http',
            })
        })

        it('detects certificate time errors and verifies CA chain', () => {
            expect(isCertTimeError({ code: 'CERT_HAS_EXPIRED' })).toBe(true)
            expect(isCertTimeError({ code: 'CERT_NOT_YET_VALID' })).toBe(true)
            expect(isCertTimeError({ code: 'ECONNREFUSED' })).toBe(false)

            const ca = new crypto.X509Certificate(CREALITY_CA_PEM)
            expect(verifyDerChainAgainstCrealityCa([ca.raw])).toBe(true)
            expect(verifyDerChainAgainstCrealityCa([])).toBe(false)
            expect(verifyDerChainAgainstCrealityCa([Buffer.from('invalid')])).toBe(false)
        })

        it('passes Creality httpsAgent when making HTTPS requests', async () => {
            axios.mockResolvedValueOnce({ status: 200, data: 'ok' })
            const res = await requestCrealityHttps({
                method: 'GET',
                url: 'https://192.168.1.50:443/info',
                timeout: 2000,
            })
            expect(res.data).toBe('ok')
            expect(axios).toHaveBeenCalledTimes(1)
            const callArg = axios.mock.calls[0][0]
            expect(callArg.url).toBe('https://192.168.1.50:443/info')
            expect(callArg.httpsAgent).toBeDefined()
        })
    })

    describe('k1-native-connection video metadata', () => {
        it('normalizes features from array or string', () => {
            expect(normalizeCrealityFeatures(['videoInfo.videoEncryption', 'printSettings.videoElapse'])).toEqual([
                'videoInfo.videoEncryption',
                'printSettings.videoElapse',
            ])
            expect(normalizeCrealityFeatures('["videoInfo.videoEncryption"]')).toEqual(['videoInfo.videoEncryption'])
            expect(normalizeCrealityFeatures('videoInfo.videoEncryption,printSettings.videoElapse')).toEqual([
                'videoInfo.videoEncryption',
                'printSettings.videoElapse',
            ])
        })

        it('applies features, videoToken, ports, and videoEncryption flag onto printer', () => {
            const printer = { host: '192.168.1.50' }
            applyCrealityVideoMetadata(printer, {
                secureConnection: true,
                wssPort: 9998,
                videoPort: 8443,
                features: ['printSettings.videoElapse', 'videoInfo.videoEncryption'],
                videoToken: '  secret-token-123  ',
                webrtcSupport: 1,
            })

            expect(printer).toMatchObject({
                secureConnection: true,
                wssPort: 9998,
                videoPort: 8443,
                videoToken: 'secret-token-123',
                webrtcSupport: 1,
                videoEncryption: true,
            })
        })
    })

    describe('k2-webrtc-client helpers and signaling', () => {
        it('replaces mDNS .local candidate with local IPv4', () => {
            const sdp = [
                'v=0',
                'm=video 9 UDP/TLS/RTP/SAVPF 96',
                'a=candidate:1 1 udp 2122260223 abcdef-1234.local 51234 typ host',
                'a=rtpmap:96 H264/90000',
            ].join('\r\n')

            const updated = replaceMdnsCandidatesInSdp(sdp, '192.168.1.10')
            expect(updated).toContain('192.168.1.10 51234 typ host')
            expect(updated).not.toContain('abcdef-1234.local')
        })

        it('keeps IPv4 candidates untouched', () => {
            const sdp = 'a=candidate:1 1 udp 2122260223 192.168.1.25 51234 typ host'
            expect(replaceMdnsCandidatesInSdp(sdp, '192.168.1.10')).toBe(sdp)
        })

        it('builds base64 offer payload with optional token', () => {
            const withToken = JSON.parse(
                Buffer.from(buildOfferPayload('v=0\r\n', { token: 'tok-abc' }), 'base64').toString('utf8'),
            )
            expect(withToken).toEqual({ type: 'offer', sdp: 'v=0\r\n', token: 'tok-abc' })

            const withoutToken = JSON.parse(
                Buffer.from(buildOfferPayload('v=0\r\n'), 'base64').toString('utf8'),
            )
            expect(withoutToken).toEqual({ type: 'offer', sdp: 'v=0\r\n' })
        })

        it('decodes valid answer and flags auth rejection errors', () => {
            const validB64 = Buffer.from(JSON.stringify({ type: 'answer', sdp: 'v=0\r\n' })).toString('base64')
            expect(decodeCrealityAnswerResponse(validB64)).toBe('v=0\r\n')

            expect(() => decodeCrealityAnswerResponse(JSON.stringify({ code: 401, msg: 'invalid token' })))
                .toThrow(/rejected/i)

            try {
                decodeCrealityAnswerResponse(JSON.stringify({ code: 401, msg: 'invalid token' }))
            } catch (err) {
                expect(err.code).toBe('CAMERA_AUTH_FAILED')
            }
        })

        it('sends encrypted signaling to https://<ip>:<videoPort>/call/webrtc_local with token', async () => {
            const answerB64 = Buffer.from(JSON.stringify({ type: 'answer', sdp: 'v=0\r\nm=video 9 RTP/AVP 96\r\n' })).toString('base64')
            axios.mockResolvedValueOnce({ status: 200, data: answerB64 })

            const client = new K2WebRTCClient('192.168.1.50', {
                videoEncryption: true,
                videoPort: 8443,
                videoToken: 'k2-token-xyz',
            })

            const answerSdp = await client.sendOfferToK2('v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n')
            expect(answerSdp).toContain('m=video 9 RTP/AVP 96')
            expect(axios).toHaveBeenCalledTimes(1)
            const req = axios.mock.calls[0][0]
            expect(req.url).toBe('https://192.168.1.50:8443/call/webrtc_local')
            const sentOffer = JSON.parse(Buffer.from(req.data, 'base64').toString('utf8'))
            expect(sentOffer.token).toBe('k2-token-xyz')
        })

        it('falls back to http://:8000 when HTTPS fails with network error', async () => {
            const answerB64 = Buffer.from(JSON.stringify({ type: 'answer', sdp: 'v=0\r\n' })).toString('base64')
            const netErr = new Error('connect ECONNREFUSED')
            netErr.code = 'ECONNREFUSED'
            axios.mockRejectedValueOnce(netErr)
            axios.post.mockResolvedValueOnce({ status: 200, data: answerB64 })

            const client = new K2WebRTCClient('192.168.1.50', {
                videoEncryption: true,
                videoPort: 8443,
                videoToken: 'k2-token-xyz',
                fallbackToHttp: true,
            })

            const answerSdp = await client.sendOfferToK2('v=0\r\n')
            expect(answerSdp).toBe('v=0\r\n')
            expect(axios.post).toHaveBeenCalledTimes(1)
            expect(axios.post.mock.calls[0][0]).toBe('http://192.168.1.50:8000/call/webrtc_local')
            const sentFallbackOffer = JSON.parse(Buffer.from(axios.post.mock.calls[0][1], 'base64').toString('utf8'))
            expect(sentFallbackOffer.token).toBeUndefined()
        })

        it('does not fall back to HTTP when HTTPS signaling fails authentication', async () => {
            const authErr = new Error('Request failed with status code 401')
            authErr.response = { status: 401 }
            axios.mockRejectedValueOnce(authErr)

            const client = new K2WebRTCClient('192.168.1.50', {
                videoEncryption: true,
                videoPort: 8443,
                videoToken: 'expired-token',
            })

            await expect(client.sendOfferToK2('v=0\r\n')).rejects.toMatchObject({
                code: 'CAMERA_AUTH_FAILED',
            })
            expect(axios.post).not.toHaveBeenCalled()
        })

        it('sends RTCP PLI for active videoTrack SSRC', async () => {
            const sendRtcpPLI = vi.fn().mockResolvedValue(undefined)
            const client = new K2WebRTCClient('192.168.1.50')
            client.videoTransceiver = { receiver: { sendRtcpPLI } }
            client.videoTrack = { ssrc: 12345678 }

            const sent = await client.requestKeyframe()
            expect(sent).toBe(true)
            expect(sendRtcpPLI).toHaveBeenCalledWith(12345678)
        })
    })

    describe('k2-snapshot-native retry & keyframe request', () => {
        it('refreshes config and retries when initial signaling fails with CAMERA_AUTH_FAILED', async () => {
            const authErr = new Error('Unauthorized')
            authErr.code = 'CAMERA_AUTH_FAILED'

            const sps = Buffer.from([0x67, 0x42, 0x00, 0x1f])
            const pps = Buffer.from([0x68, 0xce, 0x3c, 0x80])
            const idr = Buffer.from([0x65, 0x88, 0x84, 0x21])

            const connectSpy = vi.spyOn(K2WebRTCClient.prototype, 'connect')
                .mockRejectedValueOnce(authErr)
                .mockImplementationOnce(async function () {
                    this.connected = true
                    this.videoTrack = { ssrc: 9876 }
                    this.videoTransceiver = { receiver: { sendRtcpPLI: vi.fn().mockResolvedValue(undefined) } }
                    return true
                })

            const pliSpy = vi.spyOn(K2WebRTCClient.prototype, 'requestKeyframe')
                .mockImplementation(async function () {
                    setImmediate(() => {
                        this.onFrame?.(sps)
                        this.onFrame?.(pps)
                        this.onFrame?.(idr)
                    })
                    return true
                })

            const resolveConfig = vi.fn().mockResolvedValue({
                secureConnection: true,
                videoEncryption: true,
                videoPort: 8443,
                videoToken: 'fresh-token',
                features: ['videoInfo.videoEncryption'],
            })

            const annexB = await captureK2Snapshot('192.168.1.50', {
                reuseConnection: false,
                timeout: 3000,
                videoEncryption: true,
                videoPort: 8443,
                videoToken: 'stale-token',
                resolveConfig,
            })

            expect(resolveConfig).toHaveBeenCalledTimes(1)
            expect(connectSpy).toHaveBeenCalledTimes(2)
            expect(pliSpy).toHaveBeenCalled()
            expect(annexB.subarray(0, 4)).toEqual(Buffer.from([0x00, 0x00, 0x00, 0x01]))
            expect(annexB.includes(sps)).toBe(true)
            expect(annexB.includes(pps)).toBe(true)
            expect(annexB.includes(idr)).toBe(true)
        })
    })
})
