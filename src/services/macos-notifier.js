import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/**
 * Escapes text safely for use inside double-quoted AppleScript strings.
 * @param {string} value
 * @returns {string}
 */
export function escapeAppleScriptString(value) {
    return String(value ?? '')
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .trim()
}

/**
 * Builds the AppleScript `display notification` command string.
 * @param {{ title?: string, subtitle?: string, message?: string, sound?: string }} options
 * @returns {string}
 */
export function buildMacNotificationScript({
    title = 'WebSlicer Agent',
    subtitle = '',
    message = '',
    sound = 'Glass',
} = {}) {
    const parts = [
        `display notification "${escapeAppleScriptString(message)}"`,
        `with title "${escapeAppleScriptString(title)}"`,
    ]
    if (subtitle) {
        parts.push(`subtitle "${escapeAppleScriptString(subtitle)}"`)
    }
    if (sound) {
        parts.push(`sound name "${escapeAppleScriptString(sound)}"`)
    }
    return parts.join(' ')
}

/**
 * Sends a native macOS notification via `osascript`.
 * Returns `{ sent: false, reason }` gracefully on non-macOS platforms or errors.
 * @param {{ title?: string, subtitle?: string, message: string, sound?: string }} options
 * @returns {Promise<{ sent: boolean, reason?: string, error?: string }>}
 */
export async function sendMacNotification(options = {}) {
    if (process.platform !== 'darwin') {
        return { sent: false, reason: 'unsupported_platform' }
    }

    const script = buildMacNotificationScript(options)
    try {
        await execFileAsync('osascript', ['-e', script], { timeout: 5000 })
        return { sent: true }
    } catch (error) {
        return {
            sent: false,
            reason: 'osascript_failed',
            error: error?.message || String(error),
        }
    }
}
