/**
 * Servico de gerenciamento de arquivos
 * Download, upload e manipulacao de arquivos temporarios
 */

import axios from 'axios'
import fs from 'fs'
import path from 'path'
import os from 'os'
import FormData from 'form-data'
import { API_CONFIG, TIMEOUTS } from '../config/constants.js'
import { getRemoteToken, isAgentMode, remoteApi } from './remote-api.js'

/**
 * Busca informacoes de uma media
 * @param {string} mediaId - ID da media
 * @returns {Promise<Object>}
 */
export async function fetchMediaInfo(mediaId) {
    return await remoteApi('GET', `medias/${mediaId}`)
}

/**
 * Cria um caminho temporario seguro para arquivo
 * @param {string} mediaId - ID da media
 * @param {string} fileName - Nome original do arquivo
 * @returns {string} - Caminho completo do arquivo temporario
 */
export function createTempFilePath(mediaId, fileName) {
    const tempDir = os.tmpdir()
    const sanitizedName = path.basename(fileName).replace(/[^a-zA-Z0-9._-]/g, '_')
    const tempFileName = `${mediaId}_${Date.now()}_${sanitizedName}`
    return path.join(tempDir, tempFileName)
}

/**
 * Faz download de uma media para arquivo temporario
 * @param {string} mediaId - ID da media
 * @param {string} tempFilePath - Caminho do arquivo temporario
 * @returns {Promise<void>}
 */
export async function downloadMedia(mediaId, tempFilePath) {
    const mediaUrl = isAgentMode()
        ? `${API_CONFIG.HOST}/uploads/${mediaId}`
        : `${API_CONFIG.HOST}/medias/consume/${mediaId}`
    const token = await getRemoteToken()

    console.log('> downloading media from:', mediaUrl)

    const response = await axios({
        method: 'GET',
        url: mediaUrl,
        responseType: 'stream',
        timeout: TIMEOUTS.DOWNLOAD_MS,
        headers: {
            Authorization: `Bearer ${token}`,
        },
    })

    const writer = fs.createWriteStream(tempFilePath)
    response.data.pipe(writer)

    await new Promise((resolve, reject) => {
        const downloadTimeout = setTimeout(() => {
            writer.close()
            reject(new Error('Download timeout exceeded'))
        }, TIMEOUTS.DOWNLOAD_MS)

        response.data.on('error', (err) => {
            clearTimeout(downloadTimeout)
            reject(err)
        })
        writer.on('finish', () => {
            clearTimeout(downloadTimeout)
            resolve()
        })
        writer.on('error', (err) => {
            clearTimeout(downloadTimeout)
            reject(err)
        })
    })

    console.log('> media downloaded to:', tempFilePath)
}

/**
 * Deleta arquivo temporario de forma segura
 * @param {string} filePath - Caminho do arquivo
 */
export function deleteTempFile(filePath) {
    fs.unlink(filePath, (err) => {
        if (err && err.code !== 'ENOENT') {
            console.error('Error deleting temporary file:', err)
        } else if (!err) {
            console.log('Temporary file deleted:', filePath)
        }
    })
}

/**
 * Envia arquivo para o slicer
 * @param {string} slicerUrl - URL do slicer
 * @param {string} filePath - Caminho do arquivo
 * @param {Object} sliceData - Dados do slice (printer, filament)
 * @returns {Promise<Object>}
 */
export async function sendToSlicer(slicerUrl, filePath, sliceData) {
    const formSlice = new FormData()
    formSlice.append('file', fs.createReadStream(filePath))
    formSlice.append('data', JSON.stringify(sliceData))

    console.log('> sending file to slicer:', slicerUrl)

    const response = await axios.post(`${slicerUrl}/slice`, formSlice, {
        headers: {
            ...formSlice.getHeaders(),
        },
        timeout: TIMEOUTS.SLICE_MS,
    })

    return response.data
}

/**
 * Faz upload de arquivo para impressora Creality via Moonraker
 * @param {string} printerHost - IP da impressora
 * @param {string} filePath - Caminho do arquivo
 * @param {string} fileName - Nome do arquivo
 * @returns {Promise<Object>}
 */
export async function uploadToCrealityPrinter(printerHost, filePath, fileName) {
    // Obter token de acesso
    const tokenUrl = `http://${printerHost}:7125/access/oneshot_token`
    const tokenResponse = await axios.get(tokenUrl)
    const token = tokenResponse.data.result

    // Preparar form data
    const fileBuffer = fs.readFileSync(filePath)
    const formData = new FormData()
    formData.append('file', fileBuffer, { filename: fileName })

    console.log('Enviando GCODE:', fileName)

    const response = await axios.post(
        `http://${printerHost}:7125/server/files/upload`,
        formData,
        {
            headers: {
                ...formData.getHeaders(),
            },
            params: { token },
            timeout: TIMEOUTS.UPLOAD_MS,
        }
    )

    console.log(`> G-code content sent to printer at ${printerHost}`)
    return response.data
}

/**
 * Faz proxy de download de gcode do slicer
 * @param {string} slicerUrl - URL do slicer
 * @param {string} name - Nome do arquivo
 * @returns {Promise<Object>} - Response stream
 */
export async function proxyGcodeDownload(slicerUrl, name) {
    const url = `${slicerUrl}/gcode/${name}`
    console.log(`> proxying gcode request to: ${url}`)

    return await axios.get(url, {
        responseType: 'stream',
        timeout: TIMEOUTS.GCODE_MS,
    })
}

/**
 * Faz upload de arquivo para K1 via API nativa (sem Klipper)
 * Usa POST /upload/{filename} na porta 80
 * @param {string} printerHost - IP da impressora
 * @param {string} filePath - Caminho do arquivo
 * @param {string} fileName - Nome do arquivo
 * @returns {Promise<Object>}
 */
export async function uploadToK1Native(printerHost, filePath, fileName) {
    const fileBuffer = fs.readFileSync(filePath)
    const formData = new FormData()
    formData.append('file', fileBuffer, { filename: fileName })

    const encodedFileName = encodeURIComponent(fileName)
    const uploadUrl = `http://${printerHost}/upload/${encodedFileName}`

    console.log(`> Uploading GCODE to K1 native: ${fileName}`)

    const response = await axios.post(uploadUrl, formData, {
        headers: {
            ...formData.getHeaders(),
        },
        timeout: TIMEOUTS.UPLOAD_MS,
    })

    console.log(`> G-code uploaded to K1 native at ${printerHost}`)
    return response.data
}



/**
 * Faz download de uma URL arbitraria (ex: /uploads/:id) com token opcional
 */
export async function downloadFromUrl(url, authToken, tempFilePath) {
    const response = await axios({
        method: 'GET',
        url,
        responseType: 'stream',
        timeout: TIMEOUTS.DOWNLOAD_MS,
        headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
    })

    const writer = fs.createWriteStream(tempFilePath)
    response.data.pipe(writer)

    await new Promise((resolve, reject) => {
        const downloadTimeout = setTimeout(() => {
            writer.close()
            reject(new Error('Download timeout exceeded'))
        }, TIMEOUTS.DOWNLOAD_MS)
        response.data.on('error', (err) => { clearTimeout(downloadTimeout); reject(err) })
        writer.on('finish', () => { clearTimeout(downloadTimeout); resolve() })
        writer.on('error', (err) => { clearTimeout(downloadTimeout); reject(err) })
    })
}

/**
 * Faz upload de G-code para Moonraker (Klipper/Mainsail/Fluidd) e opcionalmente inicia impressao
 */
export async function uploadToMoonraker(printerHost, port, apiKey, filePath, fileName, startPrint = true) {
    const baseUrl = `http://${printerHost}:${port || 7125}`
    const fileBuffer = fs.readFileSync(filePath)
    const formData = new FormData()
    formData.append('file', fileBuffer, { filename: fileName })
    formData.append('print', startPrint ? 'true' : 'false')

    const headers = { ...formData.getHeaders() }
    if (apiKey) headers['X-Api-Key'] = apiKey

    const response = await axios.post(`${baseUrl}/server/files/upload`, formData, {
        headers,
        timeout: TIMEOUTS.UPLOAD_MS,
    })
    return response.data
}

/**
 * Faz upload de G-code para OctoPrint e opcionalmente inicia impressao
 */
export async function uploadToOctoprint(printerHost, port, apiKey, filePath, fileName, startPrint = true) {
    const baseUrl = `http://${printerHost}:${port || 5000}`
    const fileBuffer = fs.readFileSync(filePath)
    const formData = new FormData()
    formData.append('file', fileBuffer, { filename: fileName })
    formData.append('select', 'true')
    formData.append('print', startPrint ? 'true' : 'false')

    const headers = { ...formData.getHeaders() }
    if (apiKey) headers['X-Api-Key'] = apiKey

    const response = await axios.post(`${baseUrl}/api/files/local`, formData, {
        headers,
        timeout: TIMEOUTS.UPLOAD_MS,
    })
    return response.data
}
