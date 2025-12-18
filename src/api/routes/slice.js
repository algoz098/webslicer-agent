/**
 * Rotas relacionadas a slicing
 */

import { Router } from 'express'
import {
    fetchMediaInfo,
    createTempFilePath,
    downloadMedia,
    deleteTempFile,
    sendToSlicer,
    proxyGcodeDownload,
} from '../../services/file-service.js'

/**
 * Cria o router de slice com a URL do slicer
 * @param {string} slicerUrl - URL do servidor de slicing
 * @returns {Router}
 */
export function createSliceRouter(slicerUrl) {
    const router = Router()

    /**
     * POST /slice/:mediaId - Faz slice de um arquivo
     */
    router.post('/:mediaId', async (req, res) => {
        const { mediaId } = req.params
        const { printer, filament } = req.body || {}

        if (!slicerUrl) {
            return res.status(500).send('Slicer URL not loaded')
        }

        console.log(`> slicing mediaId: ${mediaId}`)

        let mediaInfo
        try {
            mediaInfo = await fetchMediaInfo(mediaId)
        } catch (error) {
            console.error('Error fetching media info:', error.message)
            return res.status(500).send('Error fetching media information')
        }

        if (!mediaInfo || !mediaInfo.name) {
            return res.status(400).send('Media not found or invalid')
        }

        const fileNameLower = mediaInfo.name.toLowerCase()
        if (!fileNameLower.endsWith('.stl') && !fileNameLower.endsWith('.3mf')) {
            return res.status(400).send('Invalid media type')
        }

        const tempFilePath = createTempFilePath(mediaId, mediaInfo.name)

        try {
            await downloadMedia(mediaId, tempFilePath)
            console.log('> media data:', mediaInfo)

            const sliceData = { printer, filament }
            console.log('> data slice:', JSON.stringify(sliceData))

            const sliceResponse = await sendToSlicer(slicerUrl, tempFilePath, sliceData)
            res.json(sliceResponse)
        } catch (error) {
            console.error('Error downloading/slicing media:', error)
            res.status(500).send('Error processing media file')
        } finally {
            deleteTempFile(tempFilePath)
        }
    })

    /**
     * GET /slice/gcode/:name - Faz proxy do download de gcode
     */
    router.get('/gcode/:name', async (req, res) => {
        const { name } = req.params

        if (!slicerUrl) {
            return res.status(500).send('Slicer URL not loaded')
        }

        console.log(`> requesting gcode for: ${name}`)

        try {
            const response = await proxyGcodeDownload(slicerUrl, name)

            res.setHeader('Content-Type', 'application/octet-stream')
            res.setHeader('Content-Disposition', `attachment; filename="${name}"`)
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
            res.setHeader('Pragma', 'no-cache')
            res.setHeader('Expires', '0')
            res.setHeader('Access-Control-Allow-Origin', '*')
            res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
            res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
            res.setHeader('Access-Control-Allow-Credentials', 'true')

            response.data.pipe(res)
        } catch (error) {
            console.error('Error requesting gcode:', error)
            res.status(500).send('Error requesting gcode file')
        }
    })

    return router
}

export default createSliceRouter

