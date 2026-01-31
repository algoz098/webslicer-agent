/**
 * Servico de mensagens de erro das impressoras
 * Captura, armazena e envia mensagens de erro para o backend
 */

import { publishToChannel, isSocketConnected } from './backend-socket.js'

// Armazenamento de mensagens por impressora (host -> messages[])
const printerMessages = new Map()

// Limite maximo de mensagens por impressora
const MAX_MESSAGES_PER_PRINTER = 50

// Tipos de mensagem
export const MESSAGE_TYPES = {
    ERROR: 'error',
    WARNING: 'warning',
    INFO: 'info',
}

// Severidades
export const MESSAGE_SEVERITY = {
    CRITICAL: 'critical',
    HIGH: 'high',
    MEDIUM: 'medium',
    LOW: 'low',
}

/**
 * Gera um ID unico para a mensagem
 * @returns {string}
 */
function generateMessageId() {
    return `msg_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`
}

/**
 * Adiciona uma mensagem de erro para uma impressora
 * @param {Object} printer - Dados da impressora
 * @param {Object} messageData - Dados da mensagem
 * @returns {Object} Mensagem criada
 */
export function addPrinterMessage(printer, messageData) {
    if (!printer?.host) {
        console.error('[PrinterMessages] Cannot add message: printer host is required')
        return null
    }

    const host = printer.host
    const now = Date.now()

    const message = {
        id: generateMessageId(),
        printerHost: host,
        printerName: printer.name || host,
        printerId: printer._id,
        type: messageData.type || MESSAGE_TYPES.ERROR,
        severity: messageData.severity || MESSAGE_SEVERITY.MEDIUM,
        code: messageData.code || null,
        message: messageData.message,
        source: messageData.source || 'unknown',
        details: messageData.details || null,
        timestamp: now,
        acknowledged: false,
    }

    if (!printerMessages.has(host)) {
        printerMessages.set(host, [])
    }

    const messages = printerMessages.get(host)

    // Verificar duplicata recente
    const recentDuplicate = messages.find(m =>
        m.code === message.code &&
        m.message === message.message &&
        m.source === message.source &&
        (now - m.timestamp) < 60000
    )

    if (recentDuplicate) {
        recentDuplicate.timestamp = now
        recentDuplicate.count = (recentDuplicate.count || 1) + 1
        console.log(`[PrinterMessages] Updated duplicate message for ${printer.name}: ${message.message}`)
        return recentDuplicate
    }

    messages.unshift(message)

    if (messages.length > MAX_MESSAGES_PER_PRINTER) {
        messages.pop()
    }

    console.log(`[PrinterMessages] Added ${message.type} for ${printer.name}: ${message.message}`)
    publishMessageToBackend(message)

    return message
}

async function publishMessageToBackend(message) {
    if (!isSocketConnected()) {
        console.warn('[PrinterMessages] Cannot publish: socket not connected')
        return
    }

    try {
        await publishToChannel(`printer:${message.printerHost}:messages`, 'new', message)
    } catch (error) {
        console.error('[PrinterMessages] Failed to publish message:', error.message)
    }
}

export function getPrinterMessages(host) {
    return printerMessages.get(host) || []
}

export function getAllMessages() {
    const allMessages = []
    for (const messages of printerMessages.values()) {
        allMessages.push(...messages)
    }
    return allMessages.sort((a, b) => b.timestamp - a.timestamp)
}

export function removeMessage(host, messageId) {
    const messages = printerMessages.get(host)
    if (!messages) return false

    const index = messages.findIndex(m => m.id === messageId)
    if (index === -1) return false

    messages.splice(index, 1)
    console.log(`[PrinterMessages] Removed message ${messageId} for ${host}`)
    publishMessageRemoval(host, messageId)
    return true
}

async function publishMessageRemoval(host, messageId) {
    if (!isSocketConnected()) return
    try {
        await publishToChannel(`printer:${host}:messages`, 'removed', { messageId })
    } catch (error) {
        console.error('[PrinterMessages] Failed to publish removal:', error.message)
    }
}

export function clearPrinterMessages(host) {
    const messages = printerMessages.get(host)
    if (!messages || messages.length === 0) return 0

    const count = messages.length
    printerMessages.set(host, [])
    console.log(`[PrinterMessages] Cleared ${count} messages for ${host}`)
    publishMessagesClear(host)
    return count
}

async function publishMessagesClear(host) {
    if (!isSocketConnected()) return
    try {
        await publishToChannel(`printer:${host}:messages`, 'cleared', { host })
    } catch (error) {
        console.error('[PrinterMessages] Failed to publish clear:', error.message)
    }
}

export function acknowledgeMessage(host, messageId) {
    const messages = printerMessages.get(host)
    if (!messages) return false

    const message = messages.find(m => m.id === messageId)
    if (!message) return false

    message.acknowledged = true
    message.acknowledgedAt = Date.now()
    console.log(`[PrinterMessages] Acknowledged message ${messageId} for ${host}`)
    publishMessageAcknowledge(host, messageId)
    return true
}

async function publishMessageAcknowledge(host, messageId) {
    if (!isSocketConnected()) return
    try {
        await publishToChannel(`printer:${host}:messages`, 'acknowledged', { messageId })
    } catch (error) {
        console.error('[PrinterMessages] Failed to publish acknowledge:', error.message)
    }
}

export function getUnacknowledgedCount(host) {
    const messages = printerMessages.get(host)
    if (!messages) return 0
    return messages.filter(m => !m.acknowledged).length
}

export function getTotalUnacknowledgedCount() {
    let count = 0
    for (const messages of printerMessages.values()) {
        count += messages.filter(m => !m.acknowledged).length
    }
    return count
}

export function cleanupPrinterMessages(host) {
    if (printerMessages.has(host)) {
        printerMessages.delete(host)
        console.log(`[PrinterMessages] Cleaned up messages for removed printer ${host}`)
    }
}

