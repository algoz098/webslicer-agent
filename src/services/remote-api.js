/**
 * Servico de comunicacao com API remota
 * Gerencia autenticacao (Agent Key, Legacy System User) e chamadas HTTP
 */

import axios from 'axios'
import {
    API_CONFIG,
    DEFAULT_API_URL,
    DEFAULT_WEBSLICER_URL,
    TIMEOUTS,
    applyRuntimeAgentCredentials,
    resolveServerUrl,
} from '../config/constants.js'
import { readAgentConfig } from './agent-config.js'

let remoteToken = ''

export function isAgentMode() {
    return Boolean(API_CONFIG.AGENT_KEY)
}

export function resetRemoteToken(nextToken = '') {
    remoteToken = nextToken || ''
}

/**
 * Autentica com a API remota
 * @returns {Promise<void>}
 */
async function authenticateRemote() {
    if (API_CONFIG.AGENT_KEY) {
        remoteToken = API_CONFIG.AGENT_KEY
        return
    }

    if (!API_CONFIG.PASSWORD) {
        throw new Error('WEBSLICER_AGENT_KEY (or ARCODE_AGENT_KEY) or PASSWORD environment variable is required for remote API authentication')
    }

    try {
        const { data: resAuth } = await axios.post(
            `${API_CONFIG.HOST}/authentication`,
            {
                strategy: 'local',
                email: API_CONFIG.USER,
                password: API_CONFIG.PASSWORD,
            },
            { timeout: TIMEOUTS.AUTH_MS }
        )
        remoteToken = resAuth.accessToken
    } catch (error) {
        const message = error.response?.data?.message || error.message
        throw new Error(`Failed to authenticate with remote API: ${message}`)
    }
}

/**
 * Faz uma chamada para a API remota
 */
export async function remoteApi(method, service, params, data, isRetry = false) {
    if (!remoteToken) {
        await authenticateRemote()
    }

    try {
        const response = await axios({
            method,
            params,
            url: `${API_CONFIG.HOST}/${service}`,
            data,
            headers: {
                Authorization: `Bearer ${remoteToken}`,
            },
        })
        return response.data
    } catch (error) {
        if (error.response?.status === 401 && !isRetry && !API_CONFIG.AGENT_KEY) {
            console.log('> Token expired, refreshing...')
            remoteToken = ''
            await authenticateRemote()
            return remoteApi(method, service, params, data, true)
        }
        throw error
    }
}

/**
 * Obtem o token atual (para uso em downloads)
 * @returns {Promise<string>}
 */
export async function getRemoteToken() {
    if (!remoteToken) {
        await authenticateRemote()
    }
    return remoteToken
}

/**
 * Normaliza registro de impressora (compatibilidade legacy _id/accessCode e novo id/access_code)
 */
export function normalizePrinterRecord(raw) {
    if (!raw) return raw
    return {
        ...raw,
        id: raw.id ?? raw._id,
        _id: raw._id ?? raw.id,
        accessCode: raw.accessCode ?? raw.access_code ?? null,
        apiKey: raw.apiKey ?? raw.api_key ?? null,
    }
}

/**
 * Busca dados das impressoras
 * @returns {Promise<Array>}
 */
export async function fetchPrintersData() {
    try {
        const res = await remoteApi('GET', 'printers', { $limit: 50 })
        const list = Array.isArray(res) ? res : res?.data
        if (!list || !Array.isArray(list)) {
            throw new Error('Invalid printers data received')
        }
        return list.map(normalizePrinterRecord)
    } catch (error) {
        console.error('> Erro ao buscar info de impressoras:', error.message)
        throw error
    }
}

/**
 * Busca o registro do proprio agente autenticado via ARCODE_AGENT_KEY
 */
export async function fetchMyAgent() {
    const res = await remoteApi('GET', 'printer-agents', { $limit: 1 })
    const list = Array.isArray(res) ? res : res?.data
    return Array.isArray(list) ? list[0] ?? null : null
}

async function fetchSetting(name) {
    const res = await remoteApi('GET', 'settings', {
        $limit: 1,
        name,
        type: 'system',
    })
    const list = Array.isArray(res) ? res : res?.data
    if (!list || !Array.isArray(list) || list.length === 0) {
        throw new Error(`Setting ${name} not found`)
    }
    if (!list[0].value) {
        throw new Error(`Not possible to get ${name}`)
    }
    return list[0].value
}

export async function fetchToken() {
    try {
        return await fetchSetting('remotePrinterSystemToken')
    } catch (error) {
        console.error('> Erro ao buscar token:', error.message)
        throw error
    }
}

export async function fetchPort() {
    try {
        return await fetchSetting('remotePrinterSystemPort')
    } catch (error) {
        console.error('> Erro ao buscar porta:', error.message)
        throw error
    }
}

export async function fetchSlicerUrl() {
    try {
        return await fetchSetting('remotePrinterSystemSlicerUrl')
    } catch (error) {
        console.error('> Erro ao buscar Slicer IP:', error.message)
        throw error
    }
}

/**
 * Carrega toda a configuracao do sistema
 */
export async function loadConfiguration() {
    if (!process.env.WEBSLICER_AGENT_KEY && !process.env.ARCODE_AGENT_KEY && !process.env.PASSWORD && process.env.LOCAL_ONLY !== 'true') {
        const saved = readAgentConfig()
        if (saved?.agentKey) {
            applyRuntimeAgentCredentials({
                apiUrl: resolveServerUrl(
                    process.env.WEBSLICER_API_URL || process.env.ARCODE_API_URL || saved.apiUrl,
                    DEFAULT_API_URL
                ),
                webslicerUrl: resolveServerUrl(
                    process.env.WEBSLICER_URL || process.env.ARCODE_WEBSLICER_URL || saved.webslicerUrl,
                    DEFAULT_WEBSLICER_URL
                ),
                agentKey: saved.agentKey,
            })
            resetRemoteToken(saved.agentKey)
        }
    }
    if (API_CONFIG.LOCAL_ONLY) {
        console.log('> Starting in standalone LOCAL_ONLY mode (no remote backend connection)')
        return {
            mode: 'local',
            printers: [],
            token: process.env.LOCAL_TOKEN || '',
            port: API_CONFIG.DEFAULT_PORT,
            slicerUrl: process.env.SLICER_URL || '',
            agent: null,
        }
    }

    if (API_CONFIG.AGENT_KEY) {
        console.log(`> Connecting in Agent mode to ${API_CONFIG.HOST}...`)
        const [printers, agent] = await Promise.all([
            fetchPrintersData(),
            fetchMyAgent().catch(() => null),
        ])
        return {
            mode: 'agent',
            printers,
            token: API_CONFIG.AGENT_KEY,
            port: API_CONFIG.DEFAULT_PORT,
            slicerUrl: process.env.SLICER_URL || '',
            agent,
        }
    }

    console.log('> requesting legacy configuration...')
    const [printers, token, port, slicerUrl] = await Promise.all([
        fetchPrintersData(),
        fetchToken(),
        fetchPort(),
        fetchSlicerUrl(),
    ])
    console.log('> configuration received')
    return { mode: 'legacy', printers, token, port, slicerUrl, agent: null }
}
