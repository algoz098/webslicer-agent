/**
 * Servico de comunicacao com API remota
 * Gerencia autenticacao e chamadas HTTP
 */

import axios from 'axios'
import { API_CONFIG, TIMEOUTS } from '../config/constants.js'

let remoteToken = ''

/**
 * Autentica com a API remota
 * @returns {Promise<void>}
 */
async function authenticateRemote() {
    if (!API_CONFIG.PASSWORD) {
        throw new Error('PASSWORD environment variable is required for remote API authentication')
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
 * @param {string} method - Metodo HTTP
 * @param {string} service - Endpoint do servico
 * @param {Object} params - Query params
 * @param {Object} data - Body da requisicao
 * @param {boolean} isRetry - Se e uma tentativa de retry
 * @returns {Promise<Object>}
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
        // Se receber 401 (token expirado) e nao for retry, renovar token e tentar novamente
        if (error.response?.status === 401 && !isRetry) {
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
 * Busca dados das impressoras
 * @returns {Promise<Array>}
 */
export async function fetchPrintersData() {
    try {
        const { data } = await remoteApi('GET', 'printers', { $limit: 50 })
        if (!data || !Array.isArray(data)) {
            throw new Error('Invalid printers data received')
        }
        return data
    } catch (error) {
        console.error('> Erro ao buscar info de impressoras:', error.message)
        throw error
    }
}

/**
 * Busca uma configuracao especifica
 * @param {string} name - Nome da configuracao
 * @returns {Promise<string>}
 */
async function fetchSetting(name) {
    const { data } = await remoteApi('GET', 'settings', {
        $limit: 1,
        name,
        type: 'system',
    })
    if (!data || !Array.isArray(data) || data.length === 0) {
        throw new Error(`Setting ${name} not found`)
    }
    if (!data[0].value) {
        throw new Error(`Not possible to get ${name}`)
    }
    return data[0].value
}

/**
 * Busca o token do sistema
 * @returns {Promise<string>}
 */
export async function fetchToken() {
    try {
        return await fetchSetting('remotePrinterSystemToken')
    } catch (error) {
        console.error('> Erro ao buscar token:', error.message)
        throw error
    }
}

/**
 * Busca a porta do sistema
 * @returns {Promise<string>}
 */
export async function fetchPort() {
    try {
        return await fetchSetting('remotePrinterSystemPort')
    } catch (error) {
        console.error('> Erro ao buscar porta:', error.message)
        throw error
    }
}

/**
 * Busca a URL do slicer
 * @returns {Promise<string>}
 */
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
 * @returns {Promise<Object>}
 */
export async function loadConfiguration() {
    console.log('> requesting configuration...')
    const [printers, token, port, slicerUrl] = await Promise.all([
        fetchPrintersData(),
        fetchToken(),
        fetchPort(),
        fetchSlicerUrl(),
    ])
    console.log('> configuration received')
    return { printers, token, port, slicerUrl }
}

