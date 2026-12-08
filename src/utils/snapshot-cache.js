/**
 * Cache generico para snapshots de impressoras
 * Gerencia armazenamento, controle de falhas e cooldown
 */

import { SNAPSHOT } from '../config/constants.js'

/**
 * Cria uma instancia de cache de snapshots
 * @param {string} name - Nome do cache para logs
 * @returns {Object} - Interface do cache
 */
export function createSnapshotCache(name) {
    const cache = new Map()
    const failures = new Map()
    const errors = new Map()

    /**
     * Inicializa controle de falhas para um host
     * @param {string} host - IP da impressora
     */
    function initFailureTracking(host) {
        if (!failures.has(host)) {
            failures.set(host, {
                count: 0,
                lastFailTime: null,
                isInCooldown: false,
                lastSuccessTime: null,
            })
        }
    }

    /**
     * Verifica se pode tentar capturar snapshot
     * @param {string} host - IP da impressora
     * @param {string} printerName - Nome da impressora para logs
     * @returns {boolean}
     */
    function canCapture(host, printerName) {
        initFailureTracking(host)
        const failureInfo = failures.get(host)

        // Verificar cooldown
        if (failureInfo.isInCooldown) {
            const timeSinceLastFail = Date.now() - failureInfo.lastFailTime
            const cooldownPeriod = SNAPSHOT.COOLDOWN_PERIOD_MINUTES * 60 * 1000

            if (timeSinceLastFail < cooldownPeriod) {
                return false
            }

            // Cooldown expirou
            failureInfo.isInCooldown = false
            failureInfo.count = 0
            console.log(`> [${name}] Cooldown expirado para ${printerName}, retomando capturas`)
        }

        // Verificar limite de falhas
        if (failureInfo.count >= SNAPSHOT.MAX_CONSECUTIVE_FAILURES) {
            if (!failureInfo.isInCooldown) {
                failureInfo.isInCooldown = true
                failureInfo.lastFailTime = Date.now()
                console.log(
                    `> [${name}] ${printerName}: ${SNAPSHOT.MAX_CONSECUTIVE_FAILURES} falhas consecutivas. ` +
                    `Pausando por ${SNAPSHOT.COOLDOWN_PERIOD_MINUTES} minutos.`
                )
            }
            return false
        }

        return true
    }

    /**
     * Registra sucesso na captura
     * @param {string} host - IP da impressora
     * @param {Buffer} data - Dados da imagem
     * @param {string} printerName - Nome da impressora
     */
    function recordSuccess(host, data, printerName) {
        cache.set(host, {
            data,
            timestamp: Date.now(),
            printerName,
        })
        errors.delete(host)

        const failureInfo = failures.get(host)
        if (failureInfo) {
            failureInfo.count = 0
            failureInfo.isInCooldown = false
            failureInfo.lastSuccessTime = Date.now()
        }
    }

    /**
     * Registra falha na captura e descarta imagem antiga do cache
     * @param {string} host - IP da impressora
     * @param {string} printerName - Nome da impressora
     * @param {Error} error - Erro ocorrido
     */
    function recordFailure(host, printerName, error) {
        initFailureTracking(host)
        const failureInfo = failures.get(host)
        const now = Date.now()

        // Nao disponibilizar imagem antiga apos falha na captura
        cache.delete(host)
        errors.set(host, {
            lastError: error?.message || String(error || 'Snapshot capture failed'),
            lastErrorCode: error?.code || 'CAMERA_CAPTURE_FAILED',
            failedAt: now,
        })

        failureInfo.count++
        failureInfo.lastFailTime = now

        if (failureInfo.count <= SNAPSHOT.MAX_CONSECUTIVE_FAILURES) {
            console.error(
                `[${name}] Error capturing snapshot for ${printerName} ` +
                `(${failureInfo.count}/${SNAPSHOT.MAX_CONSECUTIVE_FAILURES}):`,
                error?.message || String(error)
            )
        }

        if (failureInfo.count >= SNAPSHOT.MAX_CONSECUTIVE_FAILURES && !failureInfo.isInCooldown) {
            failureInfo.isInCooldown = true
            console.log(
                `> [${name}] ${printerName}: ${SNAPSHOT.MAX_CONSECUTIVE_FAILURES} falhas consecutivas. ` +
                `Pausando por ${SNAPSHOT.COOLDOWN_PERIOD_MINUTES} minutos.`
            )
        }
    }

    /**
     * Invalida o snapshot em cache (ex: impressora desconectou) e registra motivo
     * @param {string} host - IP da impressora
     * @param {string} [reason='Printer disconnected'] - Motivo da invalidacao
     * @param {string} [code='PRINTER_DISCONNECTED'] - Codigo da falha
     */
    function invalidate(host, reason = 'Printer disconnected', code = 'PRINTER_DISCONNECTED') {
        if (!host) return
        cache.delete(host)
        errors.set(host, {
            lastError: reason,
            lastErrorCode: code,
            failedAt: Date.now(),
        })
    }

    /**
     * Remove snapshot e historico de erro do cache para o host
     * @param {string} host - IP da impressora
     */
    function clear(host) {
        if (!host) return
        cache.delete(host)
        errors.delete(host)
    }

    /**
     * Obtem snapshot do cache
     * @param {string} host - IP da impressora
     * @returns {Object|null} - Dados do cache ou null
     */
    function get(host) {
        return cache.get(host) || null
    }

    /**
     * Obtem informacoes de falha
     * @param {string} host - IP da impressora
     * @returns {Object}
     */
    function getFailureInfo(host) {
        initFailureTracking(host)
        return failures.get(host)
    }

    /**
     * Obtem detalhes do ultimo erro registrado
     * @param {string} host - IP da impressora
     * @returns {Object|null}
     */
    function getErrorInfo(host) {
        return errors.get(host) || null
    }

    /**
     * Obtem status consolidado da camera/snapshot para o host
     * @param {string} host - IP da impressora
     * @returns {Object}
     */
    function getStatus(host) {
        initFailureTracking(host)
        const failureInfo = failures.get(host)
        const errorInfo = errors.get(host) || null
        return {
            hasSnapshot: cache.has(host),
            lastError: errorInfo?.lastError || null,
            lastErrorCode: errorInfo?.lastErrorCode || null,
            failedAt: errorInfo?.failedAt || null,
            failureCount: failureInfo.count,
            isInCooldown: failureInfo.isInCooldown,
            lastFailTime: failureInfo.lastFailTime,
            lastSuccessTime: failureInfo.lastSuccessTime,
        }
    }

    return {
        canCapture,
        recordSuccess,
        recordFailure,
        invalidate,
        clear,
        get,
        getFailureInfo,
        getErrorInfo,
        getStatus,
    }
}

