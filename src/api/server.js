/**
 * Servidor Express
 */

import express from 'express'
import { createAuthMiddleware } from './middleware/auth.js'
import printersRouter from './routes/printers.js'
import printRouter from './routes/print.js'
import { createSliceRouter } from './routes/slice.js'
import { createMonitorRouter } from './routes/monitor.js'
import { handleOAuthCallback, startBrowserOAuthLogin } from '../services/oauth-login.js'
import { readAgentConfig } from '../services/agent-config.js'
import {
    AGENT_VERSION,
    DEFAULT_WEBSLICER_URL,
    getDefaultApiUrl,
    getDefaultWebslicerUrl,
    resolveServerUrl,
} from '../config/constants.js'

function isLoopbackIp(ip) {
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'
}

function escapeHtml(text) {
    return String(text || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
}

function renderOAuthHtml({ success, title, subtitle, returnUrl }) {
    const badgeColor = success ? '#21ba45' : '#c10015'
    const safeReturn = returnUrl ? escapeHtml(returnUrl) : ''
    const redirectMeta = success && safeReturn
        ? `<meta http-equiv="refresh" content="1;url=${safeReturn}" />`
        : ''
    const btnHtml = safeReturn
        ? `<div style="margin-top:18px"><a href="${safeReturn}" style="display:inline-block;padding:10px 18px;border-radius:6px;background:#E07B34;color:#fff;text-decoration:none;font-weight:600;font-size:14px">Voltar ao WebSlicer</a></div>`
        : ''
    return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  ${redirectMeta}
  <title>${escapeHtml(title)}</title>
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #1e1e1e; color: #f5f5f5; display: flex; align-items: center; justify-content: center; min-height: 100vh; }
    .card { max-width: 440px; padding: 28px; border-radius: 10px; background: #2c2c2c; border: 1px solid #3a3a3a; text-align: center; box-shadow: 0 12px 32px rgba(0,0,0,0.4); }
    .dot { width: 12px; height: 12px; border-radius: 50%; background: ${badgeColor}; display: inline-block; margin-right: 8px; }
    h1 { font-size: 20px; margin: 0 0 10px; display: flex; align-items: center; justify-content: center; }
    p { font-size: 14px; color: #bdbdbd; line-height: 1.5; margin: 0; }
  </style>
</head>
<body>
  <div class="card">
    <h1><span class="dot"></span>${escapeHtml(title)}</h1>
    <p>${escapeHtml(subtitle)}</p>
    ${btnHtml}
  </div>
</body>
</html>`
}

/**
 * Cria e configura o servidor Express
 */
export function createServer(config) {
    let currentToken = config.token || ''
    let currentMode = config.mode || 'legacy'
    const { port, slicerUrl, onOAuthAuthorized } = config

    const app = express()

    // CORS + Chrome Local/Private Network Access headers for browser loopback communication
    app.use((req, res, next) => {
        const origin = req.headers.origin
        res.setHeader('Access-Control-Allow-Origin', origin || '*')
        res.setHeader('Vary', 'Origin')
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS')
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Agent-Token')
        res.setHeader('Access-Control-Expose-Headers', 'X-Snapshot-Format, X-Snapshot-Source, X-Snapshot-Timestamp, X-Snapshot-Age-Ms, X-Snapshot-Age-Seconds, X-Camera-Error-Code, X-Printer-Online')
        res.setHeader('Access-Control-Allow-Private-Network', 'true')
        if (req.method === 'OPTIONS') {
            return res.status(204).end()
        }
        return next()
    })

    app.use(express.json({ limit: '100mb' }))
    app.use(express.urlencoded({ extended: true, limit: '100mb' }))

    // Public health probe for WebSlicer auto-detection on 127.0.0.1
    app.get('/health', (_req, res) => {
        const saved = readAgentConfig()
        res.send({
            status: 'ok',
            service: 'webslicer-agent',
            version: AGENT_VERSION,
            mode: currentMode,
            authenticated: Boolean(currentToken && currentMode === 'agent'),
            userEmail: saved?.userEmail || null,
            timestamp: new Date().toISOString(),
        })
    })

    // OAuth status & loopback callback endpoints
    app.get('/oauth/status', (_req, res) => {
        const saved = readAgentConfig()
        res.send({
            authenticated: Boolean(saved?.agentKey),
            userEmail: saved?.userEmail || null,
            agentName: saved?.agentName || null,
            apiUrl: saved?.apiUrl || null,
        })
    })

    app.post('/oauth/start', (req, res) => {
        if (!isLoopbackIp(req.ip || req.socket?.remoteAddress)) {
            return res.status(403).send({ error: 'Loopback access only' })
        }
        const session = startBrowserOAuthLogin({
            port,
            apiUrl: resolveServerUrl(req.body?.apiUrl, getDefaultApiUrl()),
            webslicerUrl: resolveServerUrl(req.body?.webslicerUrl, getDefaultWebslicerUrl()),
            agentName: req.body?.agentName,
            openBrowser: req.body?.openBrowser !== false,
        })
        return res.send(session)
    })

    app.get('/oauth/callback', async (req, res) => {
        const { code, state, error } = req.query
        if (error) {
            res.status(400).type('html').send(
                renderOAuthHtml({
                    success: false,
                    title: 'Autorização cancelada',
                    subtitle: `O navegador retornou: ${error}`,
                })
            )
            return
        }

        try {
            const saved = await handleOAuthCallback({
                code: typeof code === 'string' ? code : '',
                state: typeof state === 'string' ? state : '',
                port,
                onAuthorized: onOAuthAuthorized,
            })
            const returnUrl = saved.webslicerUrl
                ? `${resolveServerUrl(saved.webslicerUrl, DEFAULT_WEBSLICER_URL).replace(/\/+$/, '')}/#/printers`
                : ''
            res.status(200).type('html').send(
                renderOAuthHtml({
                    success: true,
                    title: 'WebSlicer Agent Conectado!',
                    subtitle: `Autenticado como ${saved.userEmail || 'sua conta'}. Redirecionando para o WebSlicer...`,
                    returnUrl,
                })
            )
        } catch (err) {
            res.status(400).type('html').send(
                renderOAuthHtml({
                    success: false,
                    title: 'Falha ao conectar agente',
                    subtitle: err?.message || 'Código OAuth inválido ou expirado.',
                })
            )
        }
    })

    // Middleware de autenticacao (permite loopback em rotas locais para o WebSlicer)
    const tokenMiddleware = createAuthMiddleware(() => currentToken)
    app.use((req, res, next) => {
        if (
            (
                req.path === '/print/direct' ||
                req.path === '/printers/scan' ||
                req.path === '/printers/probe' ||
                req.path === '/printers/snapshot' ||
                req.path === '/printers/gcode' ||
                req.path === '/printers/control' ||
                req.path === '/printers/filaments' ||
                req.path === '/monitor' ||
                req.path.startsWith('/monitor/')
            ) &&
            isLoopbackIp(req.ip || req.socket?.remoteAddress)
        ) {
            return next()
        }
        return tokenMiddleware(req, res, next)
    })

    // Rotas
    app.use('/printers', printersRouter)
    app.use('/print', printRouter)
    app.use('/slice', createSliceRouter(slicerUrl))
    app.use('/monitor', createMonitorRouter())

    function updateAuthState({ token, mode }) {
        if (token !== undefined) currentToken = token
        if (mode !== undefined) currentMode = mode
    }

    function start() {
        return new Promise((resolve, reject) => {
            const server = app.listen(port, () => {
                console.log(`> API server listening on port ${port}`)
                resolve(server)
            })

            server.on('error', reject)
        })
    }

    return {
        app,
        start,
        updateAuthState,
    }
}

export default createServer
