/**
 * Middleware de autenticacao
 */

function isLoopbackIp(ip) {
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'
}

/**
 * Cria middleware de autenticacao por token (string fixa ou getter dinamico)
 */
export function createAuthMiddleware(validTokenOrGetter) {
    return (req, res, next) => {
        const validToken = typeof validTokenOrGetter === 'function'
            ? validTokenOrGetter()
            : validTokenOrGetter

        if (!validToken && isLoopbackIp(req.ip || req.socket?.remoteAddress)) {
            return next()
        }

        const authHeader = req.headers?.authorization
        const headerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null
        const queryToken = req.query?.token

        if (!validToken || (headerToken !== validToken && queryToken !== validToken)) {
            return res.status(401).send('Unauthorized')
        }
        next()
    }
}
