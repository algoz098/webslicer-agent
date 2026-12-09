/**
 * Constantes e configuracoes do sistema
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url))

// Servidores de producao (usados quando nada mais esta configurado)
export const DEFAULT_API_URL = 'https://slicer.arcode.online'
export const DEFAULT_WEBSLICER_URL = 'https://webslicer.arcode.online'

// Hosts que apontam para a propria maquina (loopback)
const LOOPBACK_HOSTS = new Set([
    'localhost',
    '127.0.0.1',
    '0.0.0.0',
    '::1',
    '::ffff:127.0.0.1',
])

/**
 * Le a versao declarada no package.json do pacote
 * @returns {string}
 */
function readPackageVersion() {
    try {
        const raw = readFileSync(path.join(CURRENT_DIR, '..', '..', 'package.json'), 'utf8')
        return JSON.parse(raw)?.version || '0.0.0'
    } catch {
        return '0.0.0'
    }
}

/**
 * Extrai o host de uma URL (aceita URLs sem esquema, como 'localhost:3032')
 * @param {string} url
 * @returns {string}
 */
function extractHost(url) {
    const raw = String(url || '').trim()
    if (!raw) return ''
    try {
        const parsed = new URL(raw)
        if (parsed.hostname) return parsed.hostname
    } catch {
        // URL sem esquema valido: extracao manual abaixo
    }
    const withoutScheme = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    const authority = (withoutScheme.split('@').pop() || '').split(/[/?#]/)[0]
    if (authority.startsWith('[')) {
        const end = authority.indexOf(']')
        return end > 0 ? authority.slice(0, end + 1) : authority
    }
    return authority.split(':')[0]
}

/**
 * Verifica se a URL aponta para a propria maquina (loopback)
 * @param {string} url
 * @returns {boolean}
 */
export function isLoopbackUrl(url) {
    const host = extractHost(url).toLowerCase().replace(/^\[|\]$/g, '')
    if (!host) return false
    if (LOOPBACK_HOSTS.has(host)) return true
    // Faixa completa 127.0.0.0/8
    return /^127(?:\.\d{1,3}){3}$/.test(host)
}

/**
 * Resolve a URL de servidor recusando enderecos de loopback.
 * URLs de loopback (localhost, 127.0.0.1, [::1], 0.0.0.0) sao substituidas
 * pelo fallback de producao, a menos que WEBSLICER_ALLOW_LOCAL=true.
 * @param {string} candidate - URL candidata (env, config salva ou corpo da requisicao)
 * @param {string} fallback - URL de producao usada quando a candidata for loopback
 * @returns {string}
 */
export function resolveServerUrl(candidate, fallback) {
    const safeFallback = String(fallback || '').trim()
    const value = String(candidate || '').trim()
    if (!value) return safeFallback
    if (process.env.WEBSLICER_ALLOW_LOCAL === 'true') return value
    if (isLoopbackUrl(value)) return safeFallback
    return value
}

/**
 * URL efetiva da API (env > padrao de producao), protegida contra loopback
 * @returns {string}
 */
export function getDefaultApiUrl() {
    return resolveServerUrl(process.env.WEBSLICER_API_URL || process.env.ARCODE_API_URL, DEFAULT_API_URL)
}

/**
 * URL efetiva do WebSlicer (env > padrao de producao), protegida contra loopback
 * @returns {string}
 */
export function getDefaultWebslicerUrl() {
    return resolveServerUrl(process.env.WEBSLICER_URL || process.env.ARCODE_WEBSLICER_URL, DEFAULT_WEBSLICER_URL)
}

const ENV_API_URL = process.env.WEBSLICER_API_URL || process.env.ARCODE_API_URL
const ENV_WEBSLICER_URL = process.env.WEBSLICER_URL || process.env.ARCODE_WEBSLICER_URL
const ENV_AGENT_KEY = process.env.WEBSLICER_AGENT_KEY || process.env.ARCODE_AGENT_KEY

// Versao do agente (fonte unica: package.json)
export const AGENT_VERSION = readPackageVersion()

// Configuracoes de API remota
export const API_CONFIG = {
    HOST: resolveServerUrl(ENV_API_URL || process.env.HOST, ENV_AGENT_KEY ? DEFAULT_API_URL : 'https://3d-api.arcode.online'),
    WEBSLICER_URL: resolveServerUrl(ENV_WEBSLICER_URL, DEFAULT_WEBSLICER_URL),
    USER: 'system@arcode.online',
    PASSWORD: process.env.PASSWORD || '',
    AGENT_KEY: ENV_AGENT_KEY || '',
    DEFAULT_PORT: Number(process.env.PORT || 31337),
    LOCAL_ONLY: process.env.LOCAL_ONLY === 'true' || (!ENV_AGENT_KEY && !process.env.PASSWORD),
}

export function applyRuntimeAgentCredentials({ apiUrl, webslicerUrl, agentKey }) {
    if (apiUrl) API_CONFIG.HOST = resolveServerUrl(apiUrl, DEFAULT_API_URL)
    if (webslicerUrl) API_CONFIG.WEBSLICER_URL = resolveServerUrl(webslicerUrl, DEFAULT_WEBSLICER_URL)
    API_CONFIG.AGENT_KEY = agentKey || ''
    API_CONFIG.LOCAL_ONLY = !API_CONFIG.AGENT_KEY && !API_CONFIG.PASSWORD
}

// Configuracoes de reconexao
export const RECONNECT = {
    MAX_ATTEMPTS: 10,
    BASE_DELAY_MS: 5000,
    MAX_DELAY_MS: 300000, // 5 minutos
}

// Configuracoes de snapshot
export const SNAPSHOT = {
    MAX_CONSECUTIVE_FAILURES: 6,
    COOLDOWN_PERIOD_MINUTES: 3,
    MAX_AGE_MS: 10000, // 10 segundos
    CAPTURE_INTERVAL_MS: 2000, // 2 segundos - reduzido para evitar esgotamento de conexoes
    CAPTURE_INTERVAL_FAILURE_MS: 5000, // 5 segundos apos falhas
    CAPTURE_INTERVAL_COOLDOWN_MS: 30000, // 30 segundos durante cooldown
}

// Configuracoes de concorrencia
export const CONCURRENCY = {
    MAX_CAMERA_CAPTURES: 5, // maximo de capturas simultaneas
    MAX_TLS_CONNECTIONS: 3, // maximo de conexoes TLS simultaneas (Bambu)
    MAX_HTTP_SOCKETS_PER_HOST: 5, // maximo de sockets HTTP por host
    MAX_HTTP_SOCKETS_TOTAL: 20, // maximo total de sockets HTTP
}

// Timeouts para operacoes
export const TIMEOUTS = {
    DOWNLOAD_MS: 5 * 60 * 1000, // 5 minutos
    UPLOAD_MS: 10 * 60 * 1000, // 10 minutos
    SLICE_MS: 30 * 60 * 1000, // 30 minutos
    GCODE_MS: 5 * 60 * 1000, // 5 minutos
    CAMERA_MS: 30000, // 30 segundos
    HTTP_REQUEST_MS: 10000, // 10 segundos
    AUTH_MS: 30000, // 30 segundos
}

// Intervalos de sincronizacao
export const SYNC = {
    REMOTE_PRINTERS_INTERVAL_MS: 3000, // 3 segundos
}

// Tipos de impressoras
export const PRINTER_TYPES = {
    BAMBU: 'bambu',
    A1_MINI: 'a1 mini 0.4',
    A1: 'a1 0.4',
    K1: 'k1',           // K1 nativo (sem Klipper) - padrao
    K1_KLIPPER: 'k1-klipper', // K1 com Klipper/Moonraker
    K2: 'k2',
    // Anycubic Cloud
    ANYCUBIC_KOBRA_3: 'kobra3',
    ANYCUBIC_KOBRA_3_MAX: 'kobra3max',
    ANYCUBIC_KOBRA_S1: 'kobras1',
    ANYCUBIC_KOBRA_2: 'kobra2',
    // Anycubic LAN (conexao local via SSDP/MQTT)
    ANYCUBIC_KOBRA_3_LAN: 'kobra3lan',
    ANYCUBIC_KOBRA_3_MAX_LAN: 'kobra3maxlan',
    ANYCUBIC_KOBRA_S1_LAN: 'kobras1lan',
    ANYCUBIC_KOBRA_2_LAN: 'kobra2lan',
}

/**
 * Verifica se o tipo e de impressora Bambu
 * @param {string} type - Tipo da impressora
 * @returns {boolean}
 */
export function isBambuPrinter(type) {
    const t = String(type || '').toLowerCase()
    return t === PRINTER_TYPES.BAMBU ||
           t === 'bambulab' ||
           t === 'bambu_lab' ||
           t === PRINTER_TYPES.A1_MINI ||
           t === PRINTER_TYPES.A1 ||
           t.startsWith('a1') ||
           t.startsWith('p1') ||
           t.startsWith('x1') ||
           t.startsWith('h2')
}

export function isMoonrakerPrinter(type) {
    const t = String(type || '').toLowerCase()
    return t === 'moonraker' || t === 'klipper'
}

export function isOctoprintPrinter(type) {
    return String(type || '').toLowerCase() === 'octoprint'
}

/**
 * Verifica se o tipo e de impressora Creality com Klipper/Moonraker
 * @param {string} type - Tipo da impressora
 * @returns {boolean}
 */
export function isCrealityKlipperPrinter(type) {
    return type === PRINTER_TYPES.K1_KLIPPER || type === PRINTER_TYPES.K2
}

/**
 * Verifica se o tipo e de impressora K1 nativa (sem Klipper) - padrao
 * @param {string} type - Tipo da impressora
 * @returns {boolean}
 */
export function isK1NativePrinter(type) {
    return type === PRINTER_TYPES.K1
}

/**
 * Verifica se o tipo e de impressora Anycubic (Cloud)
 * @param {string} type - Tipo da impressora
 * @returns {boolean}
 */
export function isAnycubicPrinter(type) {
    return type === PRINTER_TYPES.ANYCUBIC_KOBRA_3 ||
           type === PRINTER_TYPES.ANYCUBIC_KOBRA_3_MAX ||
           type === PRINTER_TYPES.ANYCUBIC_KOBRA_S1 ||
           type === PRINTER_TYPES.ANYCUBIC_KOBRA_2
}

/**
 * Verifica se o tipo e de impressora Anycubic LAN (conexao local)
 * @param {string} type - Tipo da impressora
 * @returns {boolean}
 */
export function isAnycubicLanPrinter(type) {
    return type === PRINTER_TYPES.ANYCUBIC_KOBRA_3_LAN ||
           type === PRINTER_TYPES.ANYCUBIC_KOBRA_3_MAX_LAN ||
           type === PRINTER_TYPES.ANYCUBIC_KOBRA_S1_LAN ||
           type === PRINTER_TYPES.ANYCUBIC_KOBRA_2_LAN
}
