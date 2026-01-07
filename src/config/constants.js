/**
 * Constantes e configuracoes do sistema
 */

// Configuracoes de API remota
export const API_CONFIG = {
    HOST: process.env.HOST || 'https://3d-api.arcode.online',
    USER: 'system@arcode.online',
    PASSWORD: process.env.PASSWORD || '@83421!artur',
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
    return type === PRINTER_TYPES.BAMBU ||
           type === PRINTER_TYPES.A1_MINI ||
           type === PRINTER_TYPES.A1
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
