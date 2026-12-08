import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import http from 'node:http'

import {
    prepareBambu3mfArchive,
    normalizeBambuRemoteFilename,
    resolveBambuAmsConfig,
} from '../src/printers/bambu/bambu-print.js'
import { createServer } from '../src/api/server.js'

// Minimal valid ZIP builder (deflate) so the test has zero external deps
function createZipBuffer(files) {
    const localParts = []
    const cdParts = []
    let offset = 0

    for (const { name, content } of files) {
        const nameBuf = Buffer.from(name, 'utf8')
        const rawBuf = Buffer.from(content, 'utf8')
        const compressed = zlib.deflateRawSync(rawBuf)

        const lh = Buffer.alloc(30)
        lh.writeUInt32LE(0x04034b50, 0)
        lh.writeUInt16LE(20, 4)
        lh.writeUInt16LE(0, 6)
        lh.writeUInt16LE(8, 8) // deflate
        lh.writeUInt32LE(compressed.length, 18)
        lh.writeUInt32LE(rawBuf.length, 22)
        lh.writeUInt16LE(nameBuf.length, 26)
        lh.writeUInt16LE(0, 28)

        localParts.push(lh, nameBuf, compressed)

        const cd = Buffer.alloc(46)
        cd.writeUInt32LE(0x02014b50, 0)
        cd.writeUInt16LE(20, 4)
        cd.writeUInt16LE(20, 6)
        cd.writeUInt16LE(0, 8)
        cd.writeUInt16LE(8, 10)
        cd.writeUInt32LE(compressed.length, 20)
        cd.writeUInt32LE(rawBuf.length, 24)
        cd.writeUInt16LE(nameBuf.length, 28)
        cd.writeUInt16LE(0, 30)
        cd.writeUInt16LE(0, 32)
        cd.writeUInt32LE(offset, 42)

        cdParts.push(cd, nameBuf)
        offset += lh.length + nameBuf.length + compressed.length
    }

    const cdBuf = Buffer.concat(cdParts)
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(files.length, 8)
    eocd.writeUInt16LE(files.length, 10)
    eocd.writeUInt32LE(cdBuf.length, 12)
    eocd.writeUInt32LE(offset, 16)

    return Buffer.concat([...localParts, cdBuf, eocd])
}

test('prepareBambu3mfArchive extracts Metadata/plate_1.gcode and computes MD5', async () => {
    const gcodeText = '; Bambu Lab A1 mini\nG28\nG1 X10 Y10 F1200\n'
    const expectedMd5 = crypto.createHash('md5').update(gcodeText, 'utf8').digest('hex')
    const zipBuf = createZipBuffer([
        { name: '3D/3dmodel.model', content: '<model />' },
        { name: 'Metadata/plate_1.gcode', content: gcodeText },
    ])

    const tmpFile = path.join(os.tmpdir(), `test_bambu_${Date.now()}.3mf`)
    fs.writeFileSync(tmpFile, zipBuf)

    try {
        const result = await prepareBambu3mfArchive(tmpFile, 1)
        assert.equal(result.gcodeKey, 'Metadata/plate_1.gcode')
        assert.equal(result.gcodeSubpath, 'plate_1.gcode')
        assert.equal(result.md5, expectedMd5)
    } finally {
        fs.unlinkSync(tmpFile)
    }
})

test('normalizeBambuRemoteFilename ensures .gcode.3mf extension', () => {
    assert.equal(normalizeBambuRemoteFilename('benchy.3mf', 1), 'benchy.gcode.3mf')
    assert.equal(normalizeBambuRemoteFilename('benchy.gcode.3mf', 1), 'benchy.gcode.3mf')
    assert.equal(normalizeBambuRemoteFilename('benchy', 2), 'benchy.gcode.3mf')
})

test('server exposes public /health and CORS/PNA headers on OPTIONS', async () => {
    const { app } = createServer({ token: 'secret', port: 0, slicerUrl: '', mode: 'agent' })
    const server = http.createServer(app)
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    try {
        const optRes = await fetch(`http://127.0.0.1:${port}/print/direct`, {
            method: 'OPTIONS',
            headers: { Origin: 'https://slicer.arcode.online' },
        })
        assert.equal(optRes.status, 204)
        assert.equal(optRes.headers.get('access-control-allow-origin'), 'https://slicer.arcode.online')
        assert.equal(optRes.headers.get('access-control-allow-private-network'), 'true')

        const healthRes = await fetch(`http://127.0.0.1:${port}/health`)
        assert.equal(healthRes.status, 200)
        const healthBody = await healthRes.json()
        assert.equal(healthBody.status, 'ok')
        assert.equal(healthBody.mode, 'agent')
    } finally {
        await new Promise((resolve) => server.close(resolve))
    }
})

import { createOAuthSession } from '../src/services/oauth-login.js'
import { clearAgentAuth, readAgentConfig } from '../src/services/agent-config.js'
import { createTrayController } from '../src/tray/tray-app.js'

test('createOAuthSession generates PKCE challenge and authorizeUrl', () => {
    const session = createOAuthSession({
        port: 31337,
        apiUrl: 'https://slicer.arcode.online',
        webslicerUrl: 'https://slicer.arcode.online',
        agentName: 'Test-Mac',
    })
    assert.ok(session.state.length === 32)
    assert.ok(session.codeChallenge.length >= 43)
    const parsed = new URL(session.authorizeUrl)
    const [hashPath, hashQuery] = parsed.hash.slice(1).split('?')
    const hashParams = new URLSearchParams(hashQuery)
    assert.equal(hashPath, '/agent-authorize')
    assert.equal(hashParams.get('port'), '31337')
    assert.equal(hashParams.get('state'), session.state)
    assert.equal(hashParams.get('code_challenge'), session.codeChallenge)
    assert.equal(hashParams.get('agent_name'), 'Test-Mac')
})

test('OAuth callback exchanges PKCE code against mock backend and persists agent config', async () => {
    const tmpConfig = path.join(os.tmpdir(), `arcode_agent_cfg_${Date.now()}.json`)
    process.env.ARCODE_CONFIG_PATH = tmpConfig

    // Mock backend /printer-agent-token
    let capturedBody = null
    const mockBackend = http.createServer(async (req, res) => {
        if (req.method === 'POST' && req.url === '/printer-agent-token') {
            const chunks = []
            for await (const c of req) chunks.push(c)
            capturedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            res.writeHead(201, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
                agent: { id: 9, name: 'Lab-PC' },
                apiKey: 'arc_agent_mocked123456',
                user: { id: 1, email: 'artur@arcode.online' },
            }))
            return
        }
        res.writeHead(404)
        res.end()
    })

    await new Promise((resolve) => mockBackend.listen(0, '127.0.0.1', resolve))
    const backendPort = mockBackend.address().port

    let authorizedCfg = null
    const { app } = createServer({
        token: '',
        port: 31337,
        slicerUrl: '',
        mode: 'local',
        onOAuthAuthorized: async (cfg) => { authorizedCfg = cfg },
    })
    const agentServer = http.createServer(app)
    await new Promise((resolve) => agentServer.listen(0, '127.0.0.1', resolve))
    const agentPort = agentServer.address().port

    try {
        const session = createOAuthSession({
            port: agentPort,
            apiUrl: `http://127.0.0.1:${backendPort}`,
            webslicerUrl: 'https://slicer.arcode.online',
            agentName: 'Lab-PC',
        })

        const expectedChallenge = crypto
            .createHash('sha256')
            .update(
                // code_verifier is exchanged on callback; verify backend receives matching verifier
                'placeholder',
            )

        const cbRes = await fetch(
            `http://127.0.0.1:${agentPort}/oauth/callback?code=arc_code_abc&state=${session.state}`,
        )
        assert.equal(cbRes.status, 200)
        const html = await cbRes.text()
        assert.ok(html.includes('artur@arcode.online'))

        assert.equal(capturedBody.code, 'arc_code_abc')
        assert.equal(
            crypto.createHash('sha256').update(capturedBody.code_verifier, 'ascii').digest('base64url'),
            session.codeChallenge,
        )
        assert.equal(authorizedCfg.agentKey, 'arc_agent_mocked123456')
        assert.equal(readAgentConfig().userEmail, 'artur@arcode.online')

        const statusRes = await fetch(`http://127.0.0.1:${agentPort}/oauth/status`)
        const statusJson = await statusRes.json()
        assert.equal(statusJson.authenticated, true)
        assert.equal(statusJson.userEmail, 'artur@arcode.online')

        clearAgentAuth()
        assert.equal(readAgentConfig().agentKey, '')
    } finally {
        delete process.env.ARCODE_CONFIG_PATH
        fs.rmSync(tmpConfig, { force: true })
        await new Promise((resolve) => agentServer.close(resolve))
        await new Promise((resolve) => mockBackend.close(resolve))
    }
})

test('createTrayController safely skips tray when HEADLESS=true', async () => {
    const prev = process.env.HEADLESS
    process.env.HEADLESS = 'true'
    try {
        const ctrl = await createTrayController({ port: 31337 })
        assert.equal(ctrl.enabled, false)
        await ctrl.destroy()
    } finally {
        if (prev === undefined) delete process.env.HEADLESS
        else process.env.HEADLESS = prev
    }
})

import {
    parseSsdpMessage,
    mapBambuModelCode,
    getLocalSubnets,
} from '../src/services/network-scanner.js'
import {
    inferBambuModelFromSerial,
    extractSerialFromCertificate,
    resolveBambuSerialFromTls,
} from '../src/printers/bambu/bambu-tls.js'
import {
    queryBambuState,
    sendBambuGcode,
    sendBambuControl,
    normalizeGcodeLines,
} from '../src/printers/bambu/bambu-connection.js'
import {
    recordLastBambuPrintJob,
    clearLastBambuPrintJobs,
} from '../src/printers/bambu/bambu-job-store.js'
import { sanitizeStateForApi } from '../src/services/printer-manager.js'
import { parseCrealityNativeState } from '../src/printers/creality/k1-native-connection.js'
import { EventEmitter } from 'node:events'
import tls from 'node:tls'
import { execFileSync } from 'node:child_process'

test('parseSsdpMessage ignores M-SEARCH packets (no Anycubic Kobra false positive)', () => {
    const mSearchAnycubic = [
        'M-SEARCH * HTTP/1.1',
        'HOST: 239.255.255.250:1900',
        'MAN: "ssdp:discover"',
        'MX: 2',
        'ST: ac:3dprinter',
        '',
    ].join('\r\n')

    const mSearchBambu = [
        'M-SEARCH * HTTP/1.1',
        'HOST: 239.255.255.250:2021',
        'MAN: "ssdp:discover"',
        'MX: 2',
        'ST: urn:bambulab-com:device:3dprinter:1',
        '',
    ].join('\r\n')

    assert.equal(parseSsdpMessage(mSearchAnycubic, { address: '192.168.1.50', port: 1900 }), null)
    assert.equal(parseSsdpMessage(mSearchBambu, { address: '192.168.1.50', port: 2021 }), null)
})

test('parseSsdpMessage ignores local machine IPs', () => {
    const ssdp = [
        'NOTIFY * HTTP/1.1',
        'HOST: 239.255.255.250:1900',
        'NT: ac:3dprinter',
        'Location: 192.168.1.20',
        '',
    ].join('\r\n')

    const parsed = parseSsdpMessage(
        ssdp,
        { address: '192.168.1.20', port: 1900 },
        { localIps: new Set(['192.168.1.20', '127.0.0.1']) },
    )
    assert.equal(parsed, null)
})

test('parseSsdpMessage maps Bambu N2S and infers Series A model from serial', () => {
    const ssdpN2S = [
        'NOTIFY * HTTP/1.1',
        'HOST: 239.255.255.250:2021',
        'NT: urn:bambulab-com:device:3dprinter:1',
        'USN: 03919C452400861',
        'Location: 192.168.1.73',
        'DevName.bambu.com: A1 Bancada',
        'DevModel.bambu.com: N2S',
        '',
    ].join('\r\n')

    const parsed = parseSsdpMessage(ssdpN2S, { address: '192.168.1.73', port: 2021 })
    assert.equal(parsed.type, 'a1 0.4')
    assert.equal(parsed.serial, '03919C452400861')

    assert.deepEqual(inferBambuModelFromSerial('0309DA3B2101076'), {
        type: 'a1 mini 0.4',
        model: 'Bambu Lab A1 mini',
    })
    assert.deepEqual(inferBambuModelFromSerial('03919c452400861'), {
        type: 'a1 0.4',
        model: 'Bambu Lab A1',
    })
    assert.equal(extractSerialFromCertificate({ subject: { CN: '0309DA3B2101076' } }), '0309DA3B2101076')
    assert.equal(extractSerialFromCertificate({ subject: { CN: 'localhost' } }), null)
})

test('queryBambuState connects mqtts://host:8883, sends pushall seq 0, and returns serial + ams + vt_tray', async () => {
    let capturedUrl = null
    let capturedOpts = null
    const subscribed = []
    const published = []

    const mockMqttConnect = (url, opts) => {
        capturedUrl = url
        capturedOpts = opts
        const emitter = new EventEmitter()
        emitter.subscribe = (topic, cb) => {
            subscribed.push(topic)
            cb?.(null)
        }
        emitter.publish = (topic, payload) => {
            published.push({ topic, payload: JSON.parse(payload) })
            setImmediate(() => {
                emitter.emit('message', 'device/0309DA3B2101076/report', Buffer.from(JSON.stringify({
                    print: {
                        gcode_state: 'IDLE',
                        nozzle_temper: 28.5,
                        bed_temper: 25.0,
                        ams: {
                            tray_now: '0',
                            ams: [
                                {
                                    id: '0',
                                    tray: [{ id: '0', tray_type: 'PLA', tray_color: 'FFFFFFFF' }],
                                },
                            ],
                        },
                        vt_tray: {
                            id: '254',
                            tray_type: 'PETG',
                            tray_color: '000000FF',
                        },
                    },
                })))
            })
        }
        emitter.end = () => {}
        setImmediate(() => emitter.emit('connect'))
        return emitter
    }

    const res = await queryBambuState(
        { host: '192.168.1.55', serial: '0309DA3B2101076', accessCode: '12345678' },
        { mqttConnect: mockMqttConnect },
    )

    assert.equal(capturedUrl, 'mqtts://192.168.1.55:8883')
    assert.equal(capturedOpts.username, 'bblp')
    assert.equal(capturedOpts.password, '12345678')
    assert.equal(capturedOpts.rejectUnauthorized, false)
    assert.deepEqual(subscribed, ['device/0309DA3B2101076/report'])
    assert.deepEqual(published, [{
        topic: 'device/0309DA3B2101076/request',
        payload: { pushing: { sequence_id: '0', command: 'pushall' } },
    }])
    assert.equal(res.is_online, true)
    assert.equal(res.serial, '0309DA3B2101076')
    assert.equal(res.state.ams.ams[0].tray[0].tray_type, 'PLA')
    assert.equal(res.state.vt_tray.tray_type, 'PETG')
})

test('resolveBambuSerialFromTls extracts subject.CN from TLS server certificate', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bambu-tls-test-'))
    const keyPath = path.join(tmpDir, 'key.pem')
    const certPath = path.join(tmpDir, 'cert.pem')

    execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', keyPath, '-out', certPath,
        '-days', '1', '-subj', '/CN=0309DA3B2101076',
    ], { stdio: 'ignore' })

    const server = tls.createServer({
        key: fs.readFileSync(keyPath),
        cert: fs.readFileSync(certPath),
    }, (socket) => socket.end())

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    try {
        const serial = await resolveBambuSerialFromTls('127.0.0.1', { ports: [port], timeoutMs: 1500 })
        assert.equal(serial, '0309DA3B2101076')
    } finally {
        await new Promise((resolve) => server.close(resolve))
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('sanitizeStateForApi preserves serial, ams (ams.ams[].tray[]), and vt_tray for last_state', () => {
    const sanitized = sanitizeStateForApi({
        online: true,
        status: 'IDLE',
        serial: '03919C452400861',
        ams: {
            tray_now: '1',
            ams: [
                {
                    id: '0',
                    tray: [{ id: '1', tray_type: 'PETG', tray_color: 'FF0000FF' }],
                },
            ],
        },
        vt_tray: {
            id: '254',
            tray_type: 'PLA',
            tray_color: '00FF00FF',
        },
    })

    assert.equal(sanitized.serial, '03919C452400861')
    assert.equal(sanitized.ams.ams[0].tray[0].tray_type, 'PETG')
    assert.equal(sanitized.vt_tray.tray_type, 'PLA')
})

test('parseCrealityNativeState parses K2 Plus F008 string temperatures, layers, progress, and filename', () => {
    const state = parseCrealityNativeState({
        state: 1,
        nozzleTemp: '251.160000',
        targetNozzleTemp: 250,
        bedTemp0: '70.120000',
        targetBedTemp0: 70,
        boxTemp: 34,
        targetBoxTemp: 0,
        printProgress: 26,
        layer: 11,
        TotalLayer: 60,
        printJobTime: 2079,
        printLeftTime: 3060,
        modelFanPct: 40,
        usedMaterialLength: 7807,
        printFileName: '/mnt/UDISK/printer_data/gcodes/05_funil_PETG_1h26m.gcode',
    })

    assert.equal(state.online, true)
    assert.equal(state.status, 'PRINTING')
    assert.equal(state.hotendTemp, 251.16)
    assert.equal(state.hotendTempTarget, 250)
    assert.equal(state.bedTemp, 70.12)
    assert.equal(state.bedTempTarget, 70)
    assert.equal(state.chamberTemp, 34)
    assert.equal(state.progress, 26)
    assert.equal(state.currentLayer, 11)
    assert.equal(state.totalLayers, 60)
    assert.equal(state.timeElapsed, 2079)
    assert.equal(state.timeRemaining, 51)
    assert.equal(state.fanSpeed, 0.4)
    assert.equal(state.filamentUsed, 7807)
    assert.equal(state.file, '05_funil_PETG_1h26m.gcode')
})

test('prepareBambu3mfArchive extracts filament metadata and resolveBambuAmsConfig selects PETG instead of PLA', async () => {
    const gcodeText = '; filament_type = PETG\n; curr_bed_type = Cool Plate\nG28\n'
    const sliceXml = [
        '<config>',
        '  <plate>',
        '    <metadata key="index" value="5"/>',
        '    <filament id="1" type="PETG" color="#000000" used_m="5.2" used_g="15.4"/>',
        '  </plate>',
        '</config>',
    ].join('\n')
    const zipBuf = createZipBuffer([
        { name: 'Metadata/plate_5.gcode', content: gcodeText },
        { name: 'Metadata/slice_info.config', content: sliceXml },
    ])

    const tmpFile = path.join(os.tmpdir(), `test_bambu_petg_${Date.now()}.gcode.3mf`)
    fs.writeFileSync(tmpFile, zipBuf)

    try {
        const prepared = await prepareBambu3mfArchive(tmpFile, 5)
        assert.equal(prepared.gcodeKey, 'Metadata/plate_5.gcode')
        assert.equal(prepared.bedType, 'cool_plate')
        assert.deepEqual(prepared.filaments, [{ id: 1, type: 'PETG', color: '#000000' }])

        // Caso 1: AMS tem PLA nos slots 0-1 e PETG no slot 2 -> deve escolher slot 2
        const amsWithPetg = {
            ams: {
                ams: [{
                    id: '0',
                    tray: [
                        { id: '0', tray_type: 'PLA', tray_color: 'F7D959FF' },
                        { id: '1', tray_type: 'PLA', tray_color: 'FFFFFFFF' },
                        { id: '2', tray_type: 'PETG', tray_color: '000000FF' },
                    ],
                }],
            },
            vt_tray: { id: '254', tray_type: 'PLA', tray_color: '000000FF' },
        }
        const resAms = resolveBambuAmsConfig({ fileFilaments: prepared.filaments, printerState: amsWithPetg })
        assert.equal(resAms.useAms, true)
        assert.deepEqual(resAms.amsMapping, [2])

        // Caso 2: AMS so tem PLA e PETG esta no carretel externo (vt_tray) -> deve desabilitar AMS e usar 254
        const amsOnlyPla = {
            ams: {
                ams: [{
                    id: '0',
                    tray: [
                        { id: '0', tray_type: 'PLA', tray_color: 'F7D959FF' },
                        { id: '1', tray_type: 'PLA', tray_color: 'FFFFFFFF' },
                    ],
                }],
            },
            vt_tray: { id: '254', tray_type: 'PETG', tray_color: '000000FF' },
        }
        const resExt = resolveBambuAmsConfig({ fileFilaments: prepared.filaments, printerState: amsOnlyPla })
        assert.equal(resExt.useAms, false)
        assert.deepEqual(resExt.amsMapping, [254])

        // Caso 3: Opcao explicita externa (254) ou amsMapping [1] sempre prevalece
        const resExplicit = resolveBambuAmsConfig({
            options: { amsMapping: [254] },
            fileFilaments: prepared.filaments,
            printerState: amsWithPetg,
        })
        assert.equal(resExplicit.useAms, false)
        assert.deepEqual(resExplicit.amsMapping, [254])
    } finally {
        fs.unlinkSync(tmpFile)
    }
})

test('sendBambuGcode connects mqtts://host:8883 and dispatches print.gcode_line via MQTT without duplicating gcode+commands', async () => {
    assert.deepEqual(
        normalizeGcodeLines('M104 S245\nM140 S70', ['M104 S245', 'M140 S70']),
        ['M104 S245', 'M140 S70'],
    )
    assert.deepEqual(
        normalizeGcodeLines('M83\n\nG1 E10 F180', []),
        ['M83', 'G1 E10 F180'],
    )

    let capturedUrl = null
    let capturedOpts = null
    const subscribed = []
    const published = []

    const mockMqttConnect = (url, opts) => {
        capturedUrl = url
        capturedOpts = opts
        const emitter = new EventEmitter()
        emitter.subscribe = (topic, cb) => {
            subscribed.push(topic)
            cb?.(null)
        }
        emitter.publish = (topic, rawPayload, cb) => {
            const parsed = JSON.parse(rawPayload)
            published.push({ topic, payload: parsed })
            cb?.(null)
            setImmediate(() => {
                emitter.emit('message', 'device/0309DA3B2101076/report', Buffer.from(JSON.stringify({
                    print: {
                        command: 'gcode_line',
                        sequence_id: parsed.print.sequence_id,
                        result: 'success',
                    },
                })))
            })
        }
        emitter.end = () => {}
        setImmediate(() => emitter.emit('connect'))
        return emitter
    }

    const res = await sendBambuGcode(
        { host: '192.168.1.167', serial: '0309DA3B2101076', accessCode: '12345678' },
        { gcode: 'M104 S245\nM140 S70', commands: ['M104 S245', 'M140 S70'] },
        { mqttConnect: mockMqttConnect },
    )

    assert.equal(capturedUrl, 'mqtts://192.168.1.167:8883')
    assert.equal(capturedOpts.username, 'bblp')
    assert.equal(capturedOpts.password, '12345678')
    assert.equal(capturedOpts.rejectUnauthorized, false)
    assert.deepEqual(subscribed, ['device/0309DA3B2101076/report'])
    assert.equal(published[0].topic, 'device/0309DA3B2101076/request')
    assert.deepEqual(published[0].payload, {
        print: {
            sequence_id: '0',
            command: 'gcode_line',
            param: 'M104 S245\nM140 S70\n',
        },
    })
    assert.equal(res.ok, true)
    assert.equal(res.linesCount, 2)
})

test('sendBambuControl dispatches pause, resume, cancel (stop), and restart (preserving last job metadata or ftp fallback)', async () => {
    clearLastBambuPrintJobs()
    const published = []

    const mockMqttConnect = () => {
        const emitter = new EventEmitter()
        emitter.subscribe = (_topic, cb) => cb?.(null)
        emitter.publish = (topic, rawPayload, cb) => {
            const parsed = JSON.parse(rawPayload)
            published.push({ topic, payload: parsed })
            cb?.(null)
            setImmediate(() => {
                emitter.emit('message', 'device/03919C452400861/report', Buffer.from(JSON.stringify({
                    print: {
                        command: parsed.print.command,
                        sequence_id: '0',
                        result: 'success',
                    },
                })))
            })
        }
        emitter.end = () => {}
        setImmediate(() => emitter.emit('connect'))
        return emitter
    }

    const printer = { host: '192.168.1.168', serial: '03919C452400861', accessCode: '14608917' }

    const pauseRes = await sendBambuControl(printer, { action: 'pause' }, { mqttConnect: mockMqttConnect })
    assert.equal(pauseRes.ok, true)
    assert.equal(pauseRes.action, 'pause')
    assert.deepEqual(published[0].payload, { print: { sequence_id: '0', command: 'pause' } })

    const resumeRes = await sendBambuControl(printer, { action: 'resume' }, { mqttConnect: mockMqttConnect })
    assert.equal(resumeRes.ok, true)
    assert.deepEqual(published[1].payload, { print: { sequence_id: '0', command: 'resume' } })

    const cancelRes = await sendBambuControl(printer, { action: 'cancel' }, { mqttConnect: mockMqttConnect })
    assert.equal(cancelRes.ok, true)
    assert.deepEqual(published[2].payload, { print: { sequence_id: '0', command: 'stop' } })

    // Restart sem historico e sem arquivo deve rejeitar com erro
    await assert.rejects(
        () => sendBambuControl(printer, { action: 'restart' }, { mqttConnect: mockMqttConnect }),
        /required/i,
    )

    // Restart com historico salvo de /print/direct preserva ams_mapping, use_ams, archivePlatePath e bed_type
    recordLastBambuPrintJob({
        serial: '03919C452400861',
        host: '192.168.1.168',
        remoteName: 'plate_5.gcode.3mf',
        archivePlatePath: 'Metadata/plate_5.gcode',
        subtaskName: 'plate_5',
        md5: 'deadbeef1234',
        bedType: 'cool_plate',
        useAms: false,
        amsMapping: [254],
    })
    const restartSaved = await sendBambuControl(
        printer,
        { action: 'restart', file: 'plate_5.gcode.3mf' },
        { mqttConnect: mockMqttConnect },
    )
    assert.equal(restartSaved.ok, true)
    assert.equal(published[3].payload.print.command, 'project_file')
    assert.equal(published[3].payload.print.param, 'Metadata/plate_5.gcode')
    assert.equal(published[3].payload.print.bed_type, 'cool_plate')
    assert.equal(published[3].payload.print.use_ams, false)
    assert.deepEqual(published[3].payload.print.ams_mapping, [254])

    // Restart com arquivo diferente do historico usa ftp://
    const restartFtp = await sendBambuControl(
        printer,
        { action: 'restart', filename: 'other_model.3mf' },
        { mqttConnect: mockMqttConnect },
    )
    assert.equal(restartFtp.ok, true)
    assert.equal(published[4].payload.print.url, 'ftp://other_model.gcode.3mf')
    clearLastBambuPrintJobs()
})

test('POST /printers/gcode and /printers/control support CORS/PNA preflight, loopback without token, Moonraker, and OctoPrint', async () => {
    const { app } = createServer({ token: 'secret', port: 31337, slicerUrl: '', mode: 'agent' })
    const server = http.createServer(app)
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    // Mock Moonraker + OctoPrint local HTTP targets
    const targetCalls = []
    const targetMock = http.createServer(async (req, res) => {
        const chunks = []
        for await (const c of req) chunks.push(c)
        const bodyText = Buffer.concat(chunks).toString('utf8')
        targetCalls.push({
            method: req.method,
            url: req.url,
            apiKey: req.headers['x-api-key'] || null,
            body: bodyText ? JSON.parse(bodyText) : null,
        })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ result: 'ok' }))
    })
    await new Promise((resolve) => targetMock.listen(0, '127.0.0.1', resolve))
    const targetPort = targetMock.address().port

    try {
        for (const route of ['/printers/gcode', '/printers/control']) {
            const optRes = await fetch(`http://127.0.0.1:${port}${route}`, {
                method: 'OPTIONS',
                headers: { Origin: 'http://localhost:9000' },
            })
            assert.equal(optRes.status, 204)
            assert.equal(optRes.headers.get('access-control-allow-origin'), 'http://localhost:9000')
            assert.equal(optRes.headers.get('access-control-allow-private-network'), 'true')
        }

        const moonGcode = await fetch(`http://127.0.0.1:${port}/printers/gcode`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                printer: { host: '127.0.0.1', port: targetPort, type: 'moonraker', apiKey: 'mk-1' },
                gcode: 'M104 S245\nM140 S70',
                commands: ['M104 S245', 'M140 S70'],
            }),
        })
        assert.equal(moonGcode.status, 200)
        assert.equal((await moonGcode.json()).ok, true)

        const moonCtrl = await fetch(`http://127.0.0.1:${port}/printers/control`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                printer: { host: '127.0.0.1', port: targetPort, type: 'moonraker', apiKey: 'mk-1' },
                action: 'restart',
                file: 'model.gcode',
            }),
        })
        assert.equal(moonCtrl.status, 200)
        assert.equal((await moonCtrl.json()).action, 'restart')

        const octoGcode = await fetch(`http://127.0.0.1:${port}/printers/gcode`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                printer: { host: '127.0.0.1', port: targetPort, type: 'octoprint', apiKey: 'op-1' },
                commands: ['M83', 'G1 E10 F180'],
            }),
        })
        assert.equal(octoGcode.status, 200)
        assert.equal((await octoGcode.json()).ok, true)

        const octoCtrl = await fetch(`http://127.0.0.1:${port}/printers/control`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                printer: { host: '127.0.0.1', port: targetPort, type: 'octoprint', apiKey: 'op-1' },
                action: 'pause',
            }),
        })
        assert.equal(octoCtrl.status, 200)
        assert.equal((await octoCtrl.json()).action, 'pause')

        assert.deepEqual(targetCalls, [
            { method: 'POST', url: '/printer/gcode/script', apiKey: 'mk-1', body: { script: 'M104 S245\nM140 S70' } },
            { method: 'POST', url: '/printer/print/start', apiKey: 'mk-1', body: { filename: 'model.gcode' } },
            { method: 'POST', url: '/api/printer/command', apiKey: 'op-1', body: { commands: ['M83', 'G1 E10 F180'] } },
            { method: 'POST', url: '/api/job', apiKey: 'op-1', body: { command: 'pause', action: 'pause' } },
        ])

        const invalidRes = await fetch(`http://127.0.0.1:${port}/printers/control`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ printer: { host: '127.0.0.1', type: 'bambu' }, action: 'unknown' }),
        })
        assert.equal(invalidRes.status, 400)
        assert.equal((await invalidRes.json()).ok, false)
    } finally {
        await new Promise((resolve) => server.close(resolve))
        await new Promise((resolve) => targetMock.close(resolve))
    }
})

test('parseSsdpMessage parses Bambu Lab SSDP packet with model, serial, and IP', () => {
    const ssdp = [
        'NOTIFY * HTTP/1.1',
        'HOST: 239.255.255.250:2021',
        'NT: urn:bambulab-com:device:3dprinter:1',
        'USN: 0309DA3B2101076',
        'Location: 192.168.1.55',
        'DevName.bambu.com: A1 Mini Bancada',
        'DevModel.bambu.com: N1',
        'DevConnect.bambu.com: lan',
        '',
    ].join('\r\n')

    const parsed = parseSsdpMessage(ssdp, { address: '192.168.1.55', port: 2021 })
    assert.equal(parsed.host, '192.168.1.55')
    assert.equal(parsed.serial, '0309DA3B2101076')
    assert.equal(parsed.name, 'A1 Mini Bancada')
    assert.equal(parsed.type, 'a1 mini 0.4')
    assert.equal(parsed.model, 'Bambu Lab A1 mini')
    assert.equal(parsed.requiresAccessCode, true)
})

test('mapBambuModelCode maps N2S, C12, and BL-P001 accurately', () => {
    assert.equal(mapBambuModelCode('N2S').type, 'a1 0.4')
    assert.equal(mapBambuModelCode('C12').model, 'Bambu Lab P1S')
    assert.equal(mapBambuModelCode('BL-P001').model, 'Bambu Lab X1C')
})

test('getLocalSubnets filters virtual interfaces and extracts /24 prefix', () => {
    const subnets = getLocalSubnets({
        lo0: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
        docker0: [{ family: 'IPv4', internal: false, address: '172.17.0.1' }],
        en0: [{ family: 'IPv4', internal: false, address: '192.168.1.20' }],
    })
    assert.deepEqual(subnets, [{ prefix: '192.168.1', selfIp: '192.168.1.20', interfaceName: 'en0' }])
})

test('GET /printers/scan is accessible on loopback without bearer token', async () => {
    const { app } = createServer({ token: 'secret', port: 31337, slicerUrl: '', mode: 'agent' })
    const server = http.createServer(app)
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    try {
        const res = await fetch(`http://127.0.0.1:${port}/printers/scan?subnet=false`)
        assert.equal(res.status, 200)
        const body = await res.json()
        assert.ok(Array.isArray(body.printers))
        assert.ok(typeof body.durationMs === 'number')
    } finally {
        await new Promise((resolve) => server.close(resolve))
    }
})

import {
    isValidJpegBuffer,
    resolveSnapshotUrl,
    capturePrinterSnapshot,
    clearOnDemandCache,
} from '../src/services/camera-service.js'
import { createSnapshotCache } from '../src/utils/snapshot-cache.js'
import { initializePrinters, disconnectAllPrinters, getPrinterByHost } from '../src/services/printer-manager.js'

test('isValidJpegBuffer and resolveSnapshotUrl handle valid/invalid inputs', () => {
    assert.equal(isValidJpegBuffer(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), true)
    assert.equal(isValidJpegBuffer(Buffer.from('not-jpeg')), false)
    assert.equal(resolveSnapshotUrl('/webcam/?action=snapshot', '192.168.1.50'), 'http://192.168.1.50/webcam/?action=snapshot')
    assert.equal(resolveSnapshotUrl('http://192.168.1.50:8080/snap', '192.168.1.50'), 'http://192.168.1.50:8080/snap')
    assert.equal(resolveSnapshotUrl('', '192.168.1.50'), null)
})

test('createSnapshotCache clears cached image immediately on failure and disconnect invalidation', () => {
    const cache = createSnapshotCache('TestCam')
    const host = '192.168.1.99'
    cache.recordSuccess(host, Buffer.from([0xff, 0xd8, 0xff, 0xd9]), 'Test Printer')
    assert.ok(cache.get(host))

    const err = new Error('Conexao recusada')
    err.code = 'ECONNREFUSED'
    cache.recordFailure(host, 'Test Printer', err)
    assert.equal(cache.get(host), null)
    assert.equal(cache.getStatus(host).lastError, 'Conexao recusada')
    assert.equal(cache.getStatus(host).lastErrorCode, 'ECONNREFUSED')

    cache.recordSuccess(host, Buffer.from([0xff, 0xd8, 0xff, 0xd9]), 'Test Printer')
    assert.ok(cache.get(host))
    assert.equal(cache.getStatus(host).lastError, null)

    cache.invalidate(host, 'Printer MQTT connection lost', 'PRINTER_DISCONNECTED')
    assert.equal(cache.get(host), null)
    assert.equal(cache.getStatus(host).lastErrorCode, 'PRINTER_DISCONNECTED')
    assert.equal(cache.canCapture(host, 'Test Printer'), true)
})

test('capturePrinterSnapshot never returns stale onDemandCache after printer disconnect and reports PRINTER_DISCONNECTED', async () => {
    clearOnDemandCache()
    const validJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9])
    const camServer = http.createServer((req, res) => {
        if (req.url === '/api/settings') {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ webcam: { snapshotUrl: `http://127.0.0.1:${camPort}/snap.jpg` } }))
            return
        }
        if (req.url === '/snap.jpg') {
            res.writeHead(200, { 'Content-Type': 'image/jpeg' })
            res.end(validJpeg)
            return
        }
        res.writeHead(404)
        res.end()
    })
    await new Promise((resolve) => camServer.listen(0, '127.0.0.1', resolve))
    const camPort = camServer.address().port

    try {
        const printer = {
            host: '127.0.0.1',
            port: camPort,
            type: 'octoprint',
            name: 'Mock OctoPrint',
            state: { online: true, status: 'IDLE' },
        }

        // 1. Live capture succeeds and populates onDemandCache (900ms TTL)
        const snap1 = await capturePrinterSnapshot(printer)
        assert.equal(snap1.source, 'octoprint-snapshot')
        assert.deepEqual(snap1.data, validJpeg)

        // 2. Printer disconnects immediately (within 900ms TTL!) -> must NOT return old image
        printer.state = { online: false, status: 'OFFLINE' }
        printer._disconnectedAt = Date.now()
        printer._disconnectReason = 'Printer connection lost'

        await assert.rejects(
            () => capturePrinterSnapshot(printer),
            (err) => err.code === 'PRINTER_DISCONNECTED' && err.statusCode === 503 && err.printerOnline === false,
        )

        // 3. Even if printer state becomes online again with _disconnectedAt >= snap1.capturedAt,
        // old cached entry must NOT be reused if server now fails
        await new Promise((resolve) => camServer.close(resolve))
        printer.state = { online: true, status: 'IDLE' }
        await assert.rejects(
            () => capturePrinterSnapshot(printer),
            (err) => err.statusCode >= 500 && Boolean(err.code),
        )

        // 4. Camera disabled returns CAMERA_DISABLED (400)
        await assert.rejects(
            () => capturePrinterSnapshot({
                host: '127.0.0.1',
                type: 'k1',
                camera: false,
                state: { online: true, status: 'IDLE' },
            }),
            (err) => err.code === 'CAMERA_DISABLED' && err.statusCode === 400,
        )
    } finally {
        clearOnDemandCache()
        if (camServer.listening) {
            await new Promise((resolve) => camServer.close(resolve))
        }
    }
})

test('GET /printers/camera and POST /printers/snapshot return clear JSON error and never serve old image when printer is offline', async () => {
    clearOnDemandCache()
    const { app } = createServer({ token: 'secret', port: 31337, slicerUrl: '', mode: 'agent' })
    const server = http.createServer(app)
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    const offlinePrinter = {
        id: 999,
        _id: '999',
        host: '127.0.0.1',
        type: 'k1',
        name: 'Offline K1',
        state: { online: false, status: 'OFFLINE' },
    }
    await initializePrinters([offlinePrinter])
    const registered = getPrinterByHost('127.0.0.1')
    registered.state = { online: false, status: 'OFFLINE' }
    registered._disconnectReason = 'Printer WebSocket disconnected'

    try {
        const camRes = await fetch(`http://127.0.0.1:${port}/printers/camera?host=127.0.0.1`, {
            headers: { Authorization: 'Bearer secret' },
        })
        assert.equal(camRes.status, 503)
        assert.ok(camRes.headers.get('content-type').includes('application/json'))
        assert.equal(camRes.headers.get('x-camera-error-code'), 'PRINTER_DISCONNECTED')
        const camBody = await camRes.json()
        assert.equal(camBody.ok, false)
        assert.equal(camBody.code, 'PRINTER_DISCONNECTED')
        assert.equal(camBody.printerOnline, false)
        assert.equal(camBody.error, 'Printer WebSocket disconnected')

        const snapRes = await fetch(`http://127.0.0.1:${port}/printers/snapshot`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ host: '127.0.0.1', type: 'k1' }),
        })
        assert.equal(snapRes.status, 503)
        assert.equal(snapRes.headers.get('x-camera-error-code'), 'PRINTER_DISCONNECTED')
        const snapBody = await snapRes.json()
        assert.equal(snapBody.ok, false)
        assert.equal(snapBody.code, 'PRINTER_DISCONNECTED')
        assert.equal(snapBody.printerOnline, false)
    } finally {
        disconnectAllPrinters()
        clearOnDemandCache()
        await new Promise((resolve) => server.close(resolve))
    }
})
