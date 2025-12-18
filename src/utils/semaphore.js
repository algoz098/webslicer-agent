/**
 * Semaforo para limitar operacoes concorrentes
 * Previne esgotamento de recursos em operacoes de I/O
 */

/**
 * Cria uma instancia de semaforo
 * @param {number} maxConcurrent - Numero maximo de operacoes simultaneas
 * @returns {Object} - Interface do semaforo
 */
export function createSemaphore(maxConcurrent) {
    let currentCount = 0
    const waitingQueue = []

    /**
     * Adquire permissao para executar
     * Aguarda se o limite foi atingido
     * @returns {Promise<void>}
     */
    function acquire() {
        return new Promise((resolve) => {
            if (currentCount < maxConcurrent) {
                currentCount++
                resolve()
            } else {
                waitingQueue.push(resolve)
            }
        })
    }

    /**
     * Libera a permissao apos execucao
     */
    function release() {
        if (waitingQueue.length > 0) {
            const next = waitingQueue.shift()
            next()
        } else {
            currentCount--
        }
    }

    /**
     * Executa uma funcao com controle de concorrencia
     * @param {Function} fn - Funcao async a executar
     * @returns {Promise<any>} - Resultado da funcao
     */
    async function run(fn) {
        await acquire()
        try {
            return await fn()
        } finally {
            release()
        }
    }

    /**
     * Retorna estatisticas do semaforo
     * @returns {Object}
     */
    function getStats() {
        return {
            current: currentCount,
            max: maxConcurrent,
            waiting: waitingQueue.length,
        }
    }

    return {
        acquire,
        release,
        run,
        getStats,
    }
}

// Semaforo global para capturas de camera
// Limita a 5 capturas simultaneas para evitar esgotamento de sockets
export const cameraSemaphore = createSemaphore(5)

// Semaforo para conexoes TLS (Bambu)
// Conexoes TLS sao mais pesadas, limitar a 3 simultaneas
export const tlsSemaphore = createSemaphore(3)

