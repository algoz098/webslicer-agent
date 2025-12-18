/**
 * Gerenciador de reconexao com backoff exponencial
 */

import { RECONNECT } from '../config/constants.js'

/**
 * Cria um gerenciador de reconexao para uma impressora
 * @param {Object} options - Opcoes do gerenciador
 * @param {string} options.printerName - Nome da impressora para logs
 * @param {Function} options.connectFn - Funcao de conexao
 * @param {Function} options.onMaxAttemptsReached - Callback quando atinge limite
 * @returns {Object} - Interface do gerenciador
 */
export function createReconnectManager(options) {
    const { printerName, connectFn, onMaxAttemptsReached } = options

    let attempts = 0
    let pendingReconnect = false
    let timeoutId = null

    /**
     * Calcula o delay baseado no numero de tentativas
     * @returns {number} - Delay em ms
     */
    function calculateDelay() {
        return Math.min(
            RECONNECT.BASE_DELAY_MS * Math.pow(2, attempts - 1),
            RECONNECT.MAX_DELAY_MS
        )
    }

    /**
     * Agenda uma reconexao
     */
    function scheduleReconnect() {
        if (pendingReconnect) {
            return
        }
        pendingReconnect = true
        attempts++

        if (attempts > RECONNECT.MAX_ATTEMPTS) {
            console.error(
                `> ${printerName}: Limite de ${RECONNECT.MAX_ATTEMPTS} tentativas atingido. ` +
                `Pausando por ${RECONNECT.MAX_DELAY_MS / 1000 / 60} minutos.`
            )
            attempts = 0

            timeoutId = setTimeout(() => {
                console.log(`> ${printerName}: Retomando tentativas de reconexao...`)
                pendingReconnect = false
                executeConnect()
            }, RECONNECT.MAX_DELAY_MS)

            if (onMaxAttemptsReached) {
                onMaxAttemptsReached()
            }
            return
        }

        const delay = calculateDelay()
        console.log(
            `> ${printerName}: Reconectando em ${delay / 1000}s ` +
            `(tentativa ${attempts}/${RECONNECT.MAX_ATTEMPTS})`
        )

        timeoutId = setTimeout(() => {
            pendingReconnect = false
            executeConnect()
        }, delay)
    }

    /**
     * Executa a conexao
     */
    async function executeConnect() {
        try {
            await connectFn()
        } catch (error) {
            console.error(`> Failed to reconnect to ${printerName}:`, error.message)
        }
    }

    /**
     * Reseta o contador de tentativas (chamar apos conexao bem-sucedida)
     */
    function resetAttempts() {
        attempts = 0
        pendingReconnect = false
    }

    /**
     * Para reconexoes pendentes
     */
    function stop() {
        if (timeoutId) {
            clearTimeout(timeoutId)
            timeoutId = null
        }
        pendingReconnect = false
    }

    /**
     * Verifica se ha reconexao pendente
     * @returns {boolean}
     */
    function isPending() {
        return pendingReconnect
    }

    return {
        scheduleReconnect,
        resetAttempts,
        stop,
        isPending,
    }
}

