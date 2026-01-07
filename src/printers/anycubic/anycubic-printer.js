/**
 * AnycubicPrinter - Classe de alto nivel para controle de impressoras Anycubic
 * 
 * Integra:
 * - Cloud API para autenticacao e obter credenciais
 * - MQTT LAN para comunicacao em tempo real
 * - Upload de arquivos via HTTP
 */

import { EventEmitter } from 'events'
import { createAnycubicCloudClient } from './anycubic-cloud-client.js'
import { createAnycubicLanClient, discoverPrinters, findPrinterCredentials, PrinterState } from './anycubic-lan-client.js'

/**
 * @typedef {Object} AnycubicPrinterConfig
 * @property {string} name - Nome da impressora
 * @property {string} [token] - Token da API Cloud
 * @property {string} [ip] - IP da impressora (opcional, pode ser descoberto)
 * @property {string} [deviceId] - Device ID da impressora
 * @property {string} [modeId] - Mode ID (modelo)
 * @property {string} [username] - Username MQTT
 * @property {string} [password] - Password MQTT
 */

export class AnycubicPrinter extends EventEmitter {
    constructor(config) {
        super()
        this.name = config.name
        this.token = config.token
        this.ip = config.ip
        this.deviceId = config.deviceId
        this.modeId = config.modeId
        this.username = config.username
        this.password = config.password
        this.printerId = config.printerId

        this.cloudClient = null
        this.lanClient = null
        this.state = {
            online: false,
            status: PrinterState.OFFLINE,
        }
        this.aceState = null
        this._connected = false
    }

    /**
     * Conecta a impressora
     * Tenta obter credenciais da cloud se necessario
     */
    async connect() {
        // Se tem token, usa cloud para obter credenciais
        if (this.token && !this.username) {
            await this._fetchCloudCredentials()
        }

        // Se ainda nao tem credenciais, tenta arquivo local do slicer
        if (!this.username) {
            const localCreds = findPrinterCredentials({ ip: this.ip, deviceId: this.deviceId })
            if (localCreds) {
                this.ip = localCreds.ip
                this.deviceId = localCreds.deviceId
                this.modeId = localCreds.modeId
                this.username = localCreds.username
                this.password = localCreds.password
            }
        }

        // Se ainda nao tem IP, tenta descoberta SSDP
        if (!this.ip) {
            const discovered = await discoverPrinters(5000)
            const found = discovered.find(p => 
                p.name?.toLowerCase() === this.name?.toLowerCase()
            ) || discovered[0]
            
            if (found) {
                this.ip = found.ip
                this.deviceId = this.deviceId || found.deviceId
                this.modeId = this.modeId || found.modelId
            }
        }

        if (!this.ip || !this.username || !this.password || !this.deviceId || !this.modeId) {
            throw new Error(
                `Credenciais incompletas para ${this.name}. ` +
                'Forneca token da cloud ou parear no AnycubicSlicerNext.'
            )
        }

        // Criar cliente LAN
        this.lanClient = createAnycubicLanClient({
            ip: this.ip,
            username: this.username,
            password: this.password,
            deviceId: this.deviceId,
            modeId: this.modeId,
        })

        // Setup event handlers
        this._setupEventHandlers()

        // Conectar
        await this.lanClient.connect()
        this._connected = true

        // Solicitar info inicial
        this.lanClient.queryPrinterInfo()

        return this
    }

    async _fetchCloudCredentials() {
        this.cloudClient = createAnycubicCloudClient(this.token)
        
        const printers = await this.cloudClient.getPrintersWithLanCredentials()
        const found = printers.find(p =>
            (this.printerId && p.printerId === this.printerId) ||
            (this.name && p.name?.toLowerCase() === this.name?.toLowerCase())
        ) || printers[0]

        if (found) {
            this.ip = found.ip || this.ip
            this.deviceId = found.deviceId || this.deviceId
            this.modeId = found.modeId || this.modeId
            this.username = found.username || this.username
            this.password = found.password || this.password
            this.printerId = found.printerId
        }
    }

    _setupEventHandlers() {
        this.lanClient.emitter.on('printerInfo', (info) => {
            this.state = { ...this.state, ...info }
            this.emit('update', this.state)
        })

        this.lanClient.emitter.on('statusUpdate', (status) => {
            this.state = { ...this.state, ...status }
            this.emit('update', this.state)
        })

        this.lanClient.emitter.on('aceUpdate', (ace) => {
            this.aceState = ace
            this.emit('aceUpdate', ace)
        })

        this.lanClient.emitter.on('error', (err) => this.emit('error', err))
        this.lanClient.emitter.on('disconnected', () => {
            this._connected = false
            this.state.online = false
            this.emit('disconnected')
        })
    }

    // ========== Controle de Impressao ==========

    /** Pausa impressao atual */
    pause() {
        return this.lanClient.pause()
    }

    /** Resume impressao pausada */
    resume() {
        return this.lanClient.resume()
    }

    /** Cancela impressao atual */
    cancel() {
        return this.lanClient.cancel()
    }

    /** Define velocidade de impressao (%) */
    setSpeed(percent) {
        return this.lanClient.setSpeedMode(percent <= 50 ? 0 : percent <= 100 ? 1 : 2)
    }

    // ========== Upload ==========

    /**
     * Faz upload de arquivo para impressora
     * @param {Buffer|string} fileData - Dados ou caminho do arquivo
     * @param {string} filename - Nome do arquivo
     * @param {Object} options - Opcoes
     */
    async uploadFile(fileData, filename, options = {}) {
        return this.lanClient.uploadFile(fileData, filename, options)
    }

    /**
     * Upload e inicia impressao
     * @param {Buffer|string} fileData - Dados ou caminho do arquivo
     * @param {string} filename - Nome do arquivo
     * @param {Object} options - Opcoes
     */
    async uploadAndPrint(fileData, filename, options = {}) {
        return this.lanClient.uploadAndPrint(fileData, filename, options)
    }

    /** Imprime arquivo ja na impressora */
    printFile(filename, options = {}) {
        return this.lanClient.printLocalFile(filename, options)
    }

    // ========== Temperatura ==========

    /** Define temperatura do hotend */
    setHotendTemp(temp) {
        return this.lanClient.setNozzleTemp(temp)
    }

    /** Define temperatura da mesa */
    setBedTemp(temp) {
        return this.lanClient.setBedTemp(temp)
    }

    // ========== Movimento ==========

    /** Home dos eixos */
    home() {
        return this.lanClient.home()
    }

    /** Move eixo para posicao */
    move(axis, distance, speed = 1000) {
        return this.lanClient.moveAxis(axis, distance, speed)
    }

    // ========== Iluminacao ==========

    /** Liga/desliga LED */
    setLed(on) {
        return this.lanClient.setLed(on)
    }

    // ========== Status ==========

    /** Solicita atualizacao de status */
    refresh() {
        return this.lanClient.queryPrinterInfo()
    }

    /** Retorna estado atual */
    getState() {
        return this.state
    }

    /** Verifica se esta conectado */
    isConnected() {
        return this._connected && this.lanClient?.isConnected()
    }

    /** Desconecta */
    disconnect() {
        if (this.lanClient) {
            this.lanClient.disconnect()
            this.lanClient = null
        }
        this._connected = false
    }
}

/**
 * Cria instancia de AnycubicPrinter
 * @param {AnycubicPrinterConfig} config - Configuracao
 * @returns {AnycubicPrinter}
 */
export function createAnycubicPrinter(config) {
    return new AnycubicPrinter(config)
}
