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

        const failureInfo = failures.get(host)
        if (failureInfo) {
            failureInfo.count = 0
            failureInfo.isInCooldown = false
            failureInfo.lastSuccessTime = Date.now()
        }
    }

    /**
     * Registra falha na captura
     * @param {string} host - IP da impressora
     * @param {string} printerName - Nome da impressora
     * @param {Error} error - Erro ocorrido
     */
    function recordFailure(host, printerName, error) {
        initFailureTracking(host)
        const failureInfo = failures.get(host)

        failureInfo.count++
        failureInfo.lastFailTime = Date.now()

        if (failureInfo.count <= SNAPSHOT.MAX_CONSECUTIVE_FAILURES) {
            console.error(
                `[${name}] Error capturing snapshot for ${printerName} ` +
                `(${failureInfo.count}/${SNAPSHOT.MAX_CONSECUTIVE_FAILURES}):`,
                error.message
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

    return {
        canCapture,
        recordSuccess,
        recordFailure,
        get,
        getFailureInfo,
    }
}

