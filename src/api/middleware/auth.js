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
        if (req.query.token !== validToken) {
            return res.status(401).send('Unauthorized')
        }
        next()
    }
}

