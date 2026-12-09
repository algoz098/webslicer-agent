import crypto from 'node:crypto'
import os from 'node:os'
import { spawn } from 'node:child_process'
import axios from 'axios'
import { writeAgentConfig } from './agent-config.js'
import {
    AGENT_VERSION,
    DEFAULT_API_URL,
    DEFAULT_WEBSLICER_URL,
    getDefaultApiUrl,
    getDefaultWebslicerUrl,
    resolveServerUrl,
} from '../config/constants.js'

const SESSION_TTL_MS = 10 * 60 * 1000
const pendingSessions = new Map()

function cleanupExpiredSessions() {
    const now = Date.now()
    for (const [state, session] of pendingSessions.entries()) {
        if (session.expiresAt <= now) {
            pendingSessions.delete(state)
        }
    }
}

export function createOAuthSession({
    port = 31337,
    apiUrl = getDefaultApiUrl(),
    webslicerUrl = getDefaultWebslicerUrl(),
    agentName = os.hostname() || 'WebSlicer Agent',
} = {}) {
    cleanupExpiredSessions()

    const state = crypto.randomBytes(16).toString('hex')
    const codeVerifier = crypto.randomBytes(32).toString('base64url')
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url')

    // URLs de loopback sao descartadas: o agente conversa sempre com producao
    const cleanApiUrl = resolveServerUrl(apiUrl, DEFAULT_API_URL).replace(/\/+$/, '')
    const cleanWebUrl = resolveServerUrl(webslicerUrl, DEFAULT_WEBSLICER_URL).replace(/\/+$/, '')

    pendingSessions.set(state, {
        codeVerifier,
        apiUrl: cleanApiUrl,
        webslicerUrl: cleanWebUrl,
        agentName,
        port,
        expiresAt: Date.now() + SESSION_TTL_MS,
    })

    const params = new URLSearchParams({
        port: String(port),
        state,
        code_challenge: codeChallenge,
        agent_name: agentName,
        api_url: cleanApiUrl,
    })

    // Arcode3D WebSlicer uses Quasar hash routing (/#/)
    const authorizeUrl = `${cleanWebUrl}/#/agent-authorize?${params.toString()}`
    return { state, codeChallenge, authorizeUrl, agentName, port }
}

export function openBrowserUrl(url) {
    try {
        const platform = process.platform
        let cmd
        let args
        if (platform === 'darwin') {
            cmd = 'open'
            args = [url]
        } else if (platform === 'win32') {
            cmd = 'cmd'
            args = ['/c', 'start', '', url]
        } else {
            cmd = 'xdg-open'
            args = [url]
        }
        const child = spawn(cmd, args, { detached: true, stdio: 'ignore' })
        child.unref()
        return true
    } catch (error) {
        console.error('[OAuth] Failed to open browser:', error.message)
        return false
    }
}

export function startBrowserOAuthLogin(options = {}) {
    const { openBrowser = true, ...sessionOpts } = options
    const session = createOAuthSession(sessionOpts)
    const opened = openBrowser ? openBrowserUrl(session.authorizeUrl) : false
    return { ...session, opened }
}

export async function handleOAuthCallback({ code, state, port, onAuthorized }) {
    cleanupExpiredSessions()

    if (!code || !state) {
        throw new Error('Missing code or state parameter')
    }

    const session = pendingSessions.get(String(state))
    if (!session) {
        throw new Error('Invalid or expired OAuth state')
    }
    pendingSessions.delete(String(state))

    const effectivePort = port || session.port || 31337
    const { data } = await axios.post(
        `${session.apiUrl}/printer-agent-token`,
        {
            code: String(code),
            code_verifier: session.codeVerifier,
            local_url: `http://127.0.0.1:${effectivePort}`,
            agent_version: AGENT_VERSION,
        },
        { timeout: 15000 }
    )

    const saved = writeAgentConfig({
        apiUrl: session.apiUrl,
        webslicerUrl: session.webslicerUrl,
        agentKey: data.apiKey,
        agentId: data.agent?.id ?? null,
        agentName: data.agent?.name ?? session.agentName,
        userEmail: data.user?.email ?? '',
    })

    if (typeof onAuthorized === 'function') {
        await onAuthorized(saved)
    }

    return saved
}
