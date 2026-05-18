/**
 * Middleware de autenticacao
 */

/**
 * Cria middleware de autenticacao por token
 * @param {string} validToken - Token valido para autenticacao
 * @returns {Function} - Middleware Express
 */
export function createAuthMiddleware(validToken) {
    return (req, res, next) => {
        const authHeader = req.headers?.authorization
        const headerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null
        const queryToken = req.query?.token

        if (headerToken !== validToken && queryToken !== validToken) {
            return res.status(401).send('Unauthorized')
        }
        next()
    }
}

