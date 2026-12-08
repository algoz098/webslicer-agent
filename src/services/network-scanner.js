/**
 * Scanner de rede local para impressoras 3D
 * Combina SSDP (Bambu Lab / Anycubic) + probe TCP/HTTP paralelo na sub-rede /24 (Moonraker, OctoPrint, Creality, Bambu)
 */

import dgram from 'node:dgram'
import net from 'node:net'
import os from 'node:os'
import axios from 'axios'
import { isBambuPrinter } from '../config/constants.js'
import { inferBambuModelFromSerial, resolveBambuSerialFromTls } from '../printers/bambu/bambu-tls.js'
import { queryCrealityNativeState } from '../printers/creality/k1-native-connection.js'
import { probeCrealityDeviceInfo } from '../printers/creality/creality-tls.js'

const SSDP_MULTICAST_IP = '239.255.255.250'
const BAMBU_SSDP_PORT = 2021
const STANDARD_SSDP_PORT = 1900
const BAMBU_TLS_FALLBACK_PORTS = [8883, 990, 6000]

const BAMBU_MODEL_MAP = {
    N1: { type: 'a1 mini 0.4', model: 'Bambu Lab A1 mini' },
    N2S: { type: 'a1 0.4', model: 'Bambu Lab A1' },
    C11: { type: 'bambu', model: 'Bambu Lab P1P' },
    C12: { type: 'bambu', model: 'Bambu Lab P1S' },
    C13: { type: 'bambu', model: 'Bambu Lab X1E' },
    'BL-P001': { type: 'bambu', model: 'Bambu Lab X1C' },
    'BL-P002': { type: 'bambu', model: 'Bambu Lab X1' },
    O1D: { type: 'bambu', model: 'Bambu Lab H2D' },
}

export function mapBambuModelCode(devModel) {
    const key = String(devModel || '').trim().toUpperCase()
    if (BAMBU_MODEL_MAP[key]) {
        return BAMBU_MODEL_MAP[key]
    }
    return {
        type: 'bambu',
        model: key ? `Bambu Lab ${key}` : 'Bambu Lab',
    }
}

export function parseSsdpHeaders(rawText) {
    const headers = {}
    const lines = String(rawText || '').split(/\r?\n/)
    for (const line of lines) {
        const idx = line.indexOf(':')
        if (idx <= 0) continue
        const key = line.slice(0, idx).trim().toLowerCase()
        const value = line.slice(idx + 1).trim()
        headers[key] = value
    }
    return headers
}

export function getLocalIpAddresses(interfacesMap = os.networkInterfaces()) {
    const ips = new Set(['127.0.0.1', '0.0.0.0', '::1'])
    for (const entries of Object.values(interfacesMap || {})) {
        if (!Array.isArray(entries)) continue
        for (const info of entries) {
            if (info?.address) ips.add(info.address)
        }
    }
    return ips
}

export function parseSsdpMessage(rawInput, rinfo = {}, options = {}) {
    const text = Buffer.isBuffer(rawInput) ? rawInput.toString('utf8') : String(rawInput || '')

    // Ignorar pacotes SSDP M-SEARCH (ex: consultas enviadas pela propria maquina ou terceiros)
    if (/^\s*M-SEARCH\b/i.test(text)) {
        return null
    }

    const localIps = options.localIps ?? getLocalIpAddresses()
    if (rinfo?.address && localIps.has(rinfo.address)) {
        return null
    }

    const headers = parseSsdpHeaders(text)
    const stOrNt = `${headers.st || ''} ${headers.nt || ''}`.toLowerCase()

    const isBambu =
        stOrNt.includes('bambulab-com') ||
        Boolean(headers['devname.bambu.com']) ||
        Boolean(headers['devmodel.bambu.com']) ||
        rinfo.port === BAMBU_SSDP_PORT

    if (isBambu && (headers.usn || headers.location || headers['devmodel.bambu.com'] || headers['devname.bambu.com'])) {
        const rawLocation = headers.location || rinfo.address || ''
        const host = rawLocation.replace(/^https?:\/\//i, '').split(/[/:]/)[0] || rinfo.address
        if (!host || localIps.has(host)) return null

        const serial = (headers.usn || '').replace(/^uuid:/i, '').split(':')[0].trim() || null
        let mapped = mapBambuModelCode(headers['devmodel.bambu.com'])
        if (!headers['devmodel.bambu.com'] || mapped.type === 'bambu') {
            const inferred = inferBambuModelFromSerial(serial)
            if (inferred) mapped = inferred
        }
        const name = headers['devname.bambu.com'] || mapped.model

        return {
            host,
            port: null,
            name,
            type: mapped.type,
            model: mapped.model,
            serial,
            discoverySource: 'ssdp',
            requiresAccessCode: true,
        }
    }

    if (stOrNt.includes('ac:3dprinter')) {
        const host = rinfo.address || headers.location?.replace(/^https?:\/\//i, '').split(/[/:]/)[0]
        if (!host || localIps.has(host)) return null
        return {
            host,
            port: null,
            name: headers['dev-name'] || headers.model || 'Anycubic Kobra',
            type: 'kobra3lan',
            model: headers.model || 'Anycubic LAN',
            serial: headers.id || null,
            discoverySource: 'ssdp',
            requiresAccessCode: false,
        }
    }

    return null
}

export function getLocalSubnets(interfacesMap = os.networkInterfaces()) {
    const subnets = []
    const seen = new Set()

    for (const [ifName, entries] of Object.entries(interfacesMap || {})) {
        if (!Array.isArray(entries)) continue
        for (const info of entries) {
            if (!info || info.family !== 'IPv4' || info.internal) continue
            const ip = info.address
            if (!ip || ip.startsWith('169.254.') || ip.startsWith('127.')) continue
            // Skip common docker/bridge virtual interfaces when enumerating LAN subnets
            if (/^(docker|veth|br-|virbr|utun|tun|tap)/i.test(ifName)) continue

            const parts = ip.split('.')
            if (parts.length !== 4) continue
            const prefix = `${parts[0]}.${parts[1]}.${parts[2]}`
            if (!seen.has(prefix)) {
                seen.add(prefix)
                subnets.push({ prefix, selfIp: ip, interfaceName: ifName })
            }
        }
    }

    return subnets.slice(0, 2)
}

function checkTcpPort(host, port, timeoutMs = 300) {
    return new Promise((resolve) => {
        const socket = new net.Socket()
        let settled = false

        const finish = (isOpen) => {
            if (settled) return
            settled = true
            socket.destroy()
            resolve(isOpen)
        }

        socket.setTimeout(timeoutMs)
        socket.once('connect', () => finish(true))
        socket.once('timeout', () => finish(false))
        socket.once('error', () => finish(false))
        socket.connect(port, host)
    })
}

async function runWithConcurrency(tasks, concurrency = 64) {
    const results = []
    let idx = 0

    async function worker() {
        while (idx < tasks.length) {
            const current = idx++
            results[current] = await tasks[current]()
        }
    }

    const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker())
    await Promise.all(workers)
    return results
}

function mergeDiscoveredPrinter(prev, next) {
    if (!prev) return next
    if (!next) return prev

    const hasSpecificType = (p) => Boolean(p?.type && p.type !== 'bambu')
    const resolvedType = hasSpecificType(next) ? next.type : (hasSpecificType(prev) ? prev.type : (next.type || prev.type))
    const resolvedModel = hasSpecificType(next)
        ? next.model
        : (hasSpecificType(prev) ? prev.model : (next.model || prev.model))

    const isGenericName = (p) => !p?.name || /^Bambu Lab \(/i.test(p.name) || p.name === 'Bambu Lab'
    const resolvedName = !isGenericName(next) ? next.name : (!isGenericName(prev) ? prev.name : (next.name || prev.name))

    return {
        ...prev,
        ...next,
        type: resolvedType,
        model: resolvedModel,
        name: resolvedName,
        serial: next.serial || prev.serial || null,
    }
}

async function enrichBambuPrinterWithTls(printer, ports = BAMBU_TLS_FALLBACK_PORTS) {
    if (!printer || !isBambuPrinter(printer.type)) return printer
    if (printer.serial && printer.type !== 'bambu') return printer

    const serial = printer.serial || await resolveBambuSerialFromTls(printer.host, { ports })
    if (!serial) return printer

    const inferred = inferBambuModelFromSerial(serial)
    const next = { ...printer, serial }
    if (inferred && (!next.type || next.type === 'bambu')) {
        next.type = inferred.type
        next.model = inferred.model
        if (!next.name || /^Bambu Lab \(/i.test(next.name) || next.name === 'Bambu Lab') {
            next.name = `${inferred.model} (${printer.host})`
        }
    }
    return next
}

async function probeSsdpDiscovery(durationMs = 1800) {
    const found = new Map()
    const sockets = []
    const localIps = getLocalIpAddresses()
    const lanIps = Array.from(localIps).filter(
        (ip) => ip && !ip.startsWith('127.') && ip !== '0.0.0.0' && ip !== '::1',
    )

    const listenPort = (bindPort, searchPorts, searchTargets) =>
        new Promise((resolve) => {
            const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
            sockets.push(sock)

            sock.on('error', () => {
                // Ignore bind errors (e.g. port 2021/1900 in use)
            })

            sock.on('message', (msg, rinfo) => {
                if (rinfo?.address && localIps.has(rinfo.address)) return
                const parsed = parseSsdpMessage(msg, rinfo, { localIps })
                if (parsed && !localIps.has(parsed.host)) {
                    const existing = found.get(parsed.host)
                    found.set(parsed.host, mergeDiscoveredPrinter(existing, parsed))
                }
            })

            sock.bind(bindPort, () => {
                try {
                    sock.addMembership(SSDP_MULTICAST_IP)
                } catch {
                    // Multicast membership optional
                }
                for (const ip of lanIps) {
                    try {
                        sock.addMembership(SSDP_MULTICAST_IP, ip)
                    } catch {
                        // ignore interface-specific multicast failure
                    }
                }
                for (const targetPort of searchPorts) {
                    for (const st of searchTargets) {
                        const pkt = Buffer.from(
                            [
                                'M-SEARCH * HTTP/1.1',
                                `HOST: ${SSDP_MULTICAST_IP}:${targetPort}`,
                                'MAN: "ssdp:discover"',
                                'MX: 2',
                                `ST: ${st}`,
                                '',
                                '',
                            ].join('\r\n'),
                        )
                        sock.send(pkt, 0, pkt.length, targetPort, SSDP_MULTICAST_IP, () => {})
                    }
                }
            })

            setTimeout(resolve, durationMs)
        })

    // Listen on ephemeral socket (always succeeds) + Bambu 2021 (best effort for unsolicited NOTIFY)
    await Promise.all([
        listenPort(0, [BAMBU_SSDP_PORT, STANDARD_SSDP_PORT], [
            'urn:bambulab-com:device:3dprinter:1',
            'ac:3dprinter',
        ]),
        listenPort(BAMBU_SSDP_PORT, [], []),
    ])

    for (const sock of sockets) {
        try {
            sock.close()
        } catch {
            // ignore
        }
    }

    return Array.from(found.values())
}

async function fingerprintHttpPrinter(ip, openPorts) {
    if (openPorts.includes(7125)) {
        try {
            const res = await axios.get(`http://${ip}:7125/printer/info`, { timeout: 900 })
            const info = res.data?.result
            if (info && (info.hostname || info.klipper_path || info.state)) {
                const hostLabel = info.hostname || `Klipper (${ip})`
                const isK2 = /k2/i.test(`${info.hostname || ''} ${info.cpu_info || ''}`) || openPorts.includes(4408)
                const deviceInfo = isK2 ? await probeCrealityDeviceInfo(ip, { timeoutMs: 1000 }).catch(() => null) : null
                return {
                    host: ip,
                    port: 7125,
                    name: hostLabel,
                    type: isK2 ? 'k2' : 'moonraker',
                    model: isK2 ? 'Creality K2 / Klipper' : (info.cpu_info ? `Moonraker (${info.hostname || ip})` : 'Moonraker / Klipper'),
                    serial: deviceInfo?.mac || null,
                    secureConnection: deviceInfo?.secureConnection ?? false,
                    wssPort: deviceInfo?.wssPort ?? 0,
                    videoPort: deviceInfo?.videoPort ?? 0,
                    discoverySource: 'moonraker',
                    requiresAccessCode: false,
                }
            }
        } catch {
            // Not Moonraker or Klippy not connected (503)
        }
    }

    if (openPorts.includes(4408)) {
        try {
            const res = await axios.get(`http://${ip}:4408/printer/info`, { timeout: 900 })
            const info = res.data?.result
            if (info && (info.hostname || info.state)) {
                const deviceInfo = await probeCrealityDeviceInfo(ip, { timeoutMs: 1000 }).catch(() => null)
                return {
                    host: ip,
                    port: 4408,
                    name: info.hostname || `Creality Klipper (${ip})`,
                    type: 'k2',
                    model: 'Creality K2 / Klipper',
                    serial: deviceInfo?.mac || null,
                    secureConnection: deviceInfo?.secureConnection ?? false,
                    wssPort: deviceInfo?.wssPort ?? 0,
                    videoPort: deviceInfo?.videoPort ?? 0,
                    discoverySource: 'moonraker',
                    requiresAccessCode: false,
                }
            }
        } catch {
            // ignore
        }
    }

    if (openPorts.includes(5000)) {
        try {
            const res = await axios.get(`http://${ip}:5000/api/version`, {
                timeout: 900,
                validateStatus: () => true,
            })
            const bodyText = typeof res.data === 'string' ? res.data : JSON.stringify(res.data || '')
            const isOctoprint =
                (res.status === 200 && Boolean(res.data?.server || res.data?.api)) ||
                ((res.status === 401 || res.status === 403) && /octoprint|invalid api key|missing api key/i.test(bodyText))
            if (isOctoprint) {
                return {
                    host: ip,
                    port: 5000,
                    name: `OctoPrint (${ip})`,
                    type: 'octoprint',
                    model: res.data?.server ? `OctoPrint ${res.data.server}` : 'OctoPrint',
                    serial: null,
                    discoverySource: 'octoprint',
                    requiresAccessCode: false,
                }
            }
        } catch {
            // Ignore non-OctoPrint services on port 5000 (e.g. macOS AirPlay)
        }
    }

    const bambuPorts = BAMBU_TLS_FALLBACK_PORTS.filter((p) => openPorts.includes(p))
    if (bambuPorts.length > 0) {
        const hasMqttAndFtp = openPorts.includes(8883) && openPorts.includes(990)
        const baseBambu = {
            host: ip,
            port: null,
            name: `Bambu Lab (${ip})`,
            type: 'bambu',
            model: 'Bambu Lab (LAN)',
            serial: null,
            discoverySource: 'tcp',
            requiresAccessCode: true,
        }
        const enriched = await enrichBambuPrinterWithTls(baseBambu, bambuPorts)
        if (enriched.serial || hasMqttAndFtp) {
            return enriched
        }
    }

    if (openPorts.includes(9999) || openPorts.includes(443)) {
        const deviceInfo = await probeCrealityDeviceInfo(ip, {
            timeoutMs: 1200,
            preflightPorts: !openPorts.includes(443),
        }).catch(() => null)
        const native = await queryCrealityNativeState(ip, {
            timeoutMs: 1200,
            secureConnection: deviceInfo?.secureConnection,
            wssPort: deviceInfo?.wssPort,
        }).catch(() => null)

        if (!native && !deviceInfo) {
            return null
        }

        const modelHint = `${deviceInfo?.model || ''} ${native?.model || ''} ${native?.hostname || ''}`
        const isK2 =
            openPorts.includes(4408) ||
            /f008|k2/i.test(modelHint)

        if (isK2) {
            return {
                host: ip,
                port: openPorts.includes(7125) ? 7125 : null,
                name: native?.hostname ? `Creality K2 (${native.hostname})` : `Creality K2 (${ip})`,
                type: 'k2',
                model: (deviceInfo?.model || native?.model) === 'F008' ? 'Creality K2 Plus' : 'Creality K2 / Klipper',
                serial: deviceInfo?.mac || null,
                secureConnection: deviceInfo?.secureConnection ?? false,
                wssPort: deviceInfo?.wssPort ?? 0,
                videoPort: deviceInfo?.videoPort ?? 0,
                discoverySource: deviceInfo?.source === 'https' ? 'creality-https' : 'tcp',
                requiresAccessCode: false,
            }
        }

        if (openPorts.includes(9999) || deviceInfo) {
            return {
                host: ip,
                port: null,
                name: `Creality K1 (${ip})`,
                type: 'k1',
                model: 'Creality K1 Native',
                serial: deviceInfo?.mac || null,
                secureConnection: deviceInfo?.secureConnection ?? false,
                wssPort: deviceInfo?.wssPort ?? 0,
                videoPort: deviceInfo?.videoPort ?? 0,
                discoverySource: deviceInfo?.source === 'https' ? 'creality-https' : 'tcp',
                requiresAccessCode: false,
            }
        }
    }

    return null
}

async function scanSubnetsTcp(subnets, tcpTimeoutMs = 300) {
    const probePorts = [7125, 5000, 8883, 990, 6000, 4408, 9999, 443]
    const hostPortsMap = new Map()
    const tasks = []

    for (const subnet of subnets) {
        for (let lastOctet = 1; lastOctet <= 254; lastOctet++) {
            const ip = `${subnet.prefix}.${lastOctet}`
            if (ip === subnet.selfIp) continue

            for (const port of probePorts) {
                tasks.push(async () => {
                    const isOpen = await checkTcpPort(ip, port, tcpTimeoutMs)
                    if (isOpen) {
                        const existing = hostPortsMap.get(ip) || []
                        existing.push(port)
                        hostPortsMap.set(ip, existing)
                    }
                })
            }
        }
    }

    await runWithConcurrency(tasks, 72)

    const discovered = []
    for (const [ip, openPorts] of hostPortsMap.entries()) {
        const fp = await fingerprintHttpPrinter(ip, openPorts)
        if (fp) discovered.push(fp)
    }

    return discovered
}

/**
 * Executa descoberta na LAN combinando SSDP e TCP/HTTP fingerprint.
 */
export async function scanLocalPrinters({
    ssdpTimeoutMs = 1800,
    tcpTimeoutMs = 300,
    includeSubnetScan = true,
} = {}) {
    const startedAt = Date.now()
    const subnets = includeSubnetScan ? getLocalSubnets() : []
    const localIps = getLocalIpAddresses()

    const [ssdpResults, tcpResults] = await Promise.all([
        probeSsdpDiscovery(ssdpTimeoutMs),
        subnets.length > 0 ? scanSubnetsTcp(subnets, tcpTimeoutMs) : Promise.resolve([]),
    ])

    const byHost = new Map()
    for (const item of tcpResults) {
        if (item?.host && !localIps.has(item.host)) {
            byHost.set(item.host, item)
        }
    }
    for (const item of ssdpResults) {
        if (!item?.host || localIps.has(item.host)) continue
        const prev = byHost.get(item.host)
        byHost.set(item.host, mergeDiscoveredPrinter(prev, item))
    }

    const printers = await Promise.all(
        Array.from(byHost.values()).map((printer) => enrichBambuPrinterWithTls(printer)),
    )

    return {
        printers,
        subnetsScanned: subnets.map((s) => `${s.prefix}.0/24`),
        durationMs: Date.now() - startedAt,
    }
}
