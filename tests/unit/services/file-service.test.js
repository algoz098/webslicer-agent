import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import path from 'path'
import os from 'os'

// Mock dependencies
vi.mock('axios', () => ({
    default: {
        get: vi.fn(),
        post: vi.fn(),
    },
}))

vi.mock('fs', () => ({
    default: {
        createWriteStream: vi.fn(),
        createReadStream: vi.fn(),
        readFileSync: vi.fn(),
        unlink: vi.fn(),
    },
}))

vi.mock('form-data', () => ({
    default: vi.fn().mockImplementation(() => ({
        append: vi.fn(),
        getHeaders: vi.fn().mockReturnValue({ 'content-type': 'multipart/form-data' }),
    })),
}))

vi.mock('../../../src/config/constants.js', () => ({
    API_CONFIG: {
        HOST: 'https://api.example.com',
    },
    TIMEOUTS: {
        DOWNLOAD_MS: 60000,
        UPLOAD_MS: 120000,
        SLICE_MS: 300000,
        GCODE_MS: 60000,
    },
}))

vi.mock('../../../src/services/remote-api.js', () => ({
    getRemoteToken: vi.fn().mockResolvedValue('mock-token'),
    remoteApi: vi.fn(),
}))

import fs from 'fs'
import axios from 'axios'
import { createTempFilePath, deleteTempFile, fetchMediaInfo } from '../../../src/services/file-service.js'
import { remoteApi } from '../../../src/services/remote-api.js'

describe('file-service', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        vi.spyOn(console, 'log').mockImplementation(() => {})
        vi.spyOn(console, 'error').mockImplementation(() => {})
    })

    afterEach(() => {
        vi.restoreAllMocks()
    })

    describe('createTempFilePath', () => {
        it('should create path in temp directory', () => {
            const result = createTempFilePath('media123', 'test.gcode')

            expect(result.startsWith(os.tmpdir())).toBe(true)
        })

        it('should include media ID in filename', () => {
            const result = createTempFilePath('media123', 'test.gcode')

            expect(path.basename(result)).toContain('media123')
        })

        it('should sanitize filename', () => {
            const result = createTempFilePath('media123', 'test file (1).gcode')
            const basename = path.basename(result)

            // Should not contain spaces or parentheses
            expect(basename).not.toContain(' ')
            expect(basename).not.toContain('(')
            expect(basename).not.toContain(')')
        })

        it('should preserve file extension', () => {
            const result = createTempFilePath('media123', 'model.stl')

            expect(result.endsWith('.stl')).toBe(true)
        })

        it('should add timestamp for uniqueness', () => {
            const before = Date.now()
            const result = createTempFilePath('media123', 'test.gcode')
            const after = Date.now()

            const basename = path.basename(result)
            const parts = basename.split('_')
            const timestamp = parseInt(parts[1])

            expect(timestamp).toBeGreaterThanOrEqual(before)
            expect(timestamp).toBeLessThanOrEqual(after)
        })

        it('should handle path traversal attempts', () => {
            const result = createTempFilePath('media123', '../../../etc/passwd')
            const basename = path.basename(result)

            // path.basename should strip the directory traversal
            expect(basename).not.toContain('..')
            expect(basename).toContain('passwd')
        })
    })

    describe('deleteTempFile', () => {
        it('should call fs.unlink with file path', () => {
            deleteTempFile('/tmp/test-file.gcode')

            expect(fs.unlink).toHaveBeenCalledWith('/tmp/test-file.gcode', expect.any(Function))
        })

        it('should log success when file is deleted', () => {
            fs.unlink.mockImplementation((path, callback) => callback(null))

            deleteTempFile('/tmp/test-file.gcode')

            expect(console.log).toHaveBeenCalledWith('Temporary file deleted:', '/tmp/test-file.gcode')
        })

        it('should not log error for ENOENT (file not found)', () => {
            const error = new Error('File not found')
            error.code = 'ENOENT'
            fs.unlink.mockImplementation((path, callback) => callback(error))

            deleteTempFile('/tmp/nonexistent.gcode')

            expect(console.error).not.toHaveBeenCalled()
        })

        it('should log error for other errors', () => {
            const error = new Error('Permission denied')
            error.code = 'EACCES'
            fs.unlink.mockImplementation((path, callback) => callback(error))

            deleteTempFile('/tmp/protected.gcode')

            expect(console.error).toHaveBeenCalledWith('Error deleting temporary file:', error)
        })
    })

    describe('fetchMediaInfo', () => {
        it('should call remoteApi with correct endpoint', async () => {
            remoteApi.mockResolvedValueOnce({ id: 'media123', name: 'test.stl' })

            const result = await fetchMediaInfo('media123')

            expect(remoteApi).toHaveBeenCalledWith('GET', 'medias/media123')
            expect(result).toEqual({ id: 'media123', name: 'test.stl' })
        })
    })
})

