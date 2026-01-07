/**
 * Cliente para Anycubic Cloud API
 * Permite controle de impressoras Anycubic via cloud
 * Baseado no hass-anycubic_cloud: https://github.com/WaresWichall/hass-anycubic_cloud
 */

import axios from 'axios'
import { TIMEOUTS } from '../../config/constants.js'

const ANYCUBIC_CLOUD_URL = 'https://cloud-universe.anycubic.com'

/**
 * IDs de ordem para comandos (baseado no AnycubicOrderID do hass-anycubic_cloud)
 */
export const AnycubicOrderID = {
    START_PRINT: 1,
    PAUSE_PRINT: 2,
    RESUME_PRINT: 3,
    STOP_PRINT: 4,
    PRINT_SETTINGS: 5,
    MULTI_COLOR_BOX_DRY: 6,
    FEED_FILAMENT: 7,
    MULTI_COLOR_BOX_SET_SLOT: 8,
    LIST_LOCAL_FILES: 9,
    LIST_UDISK_FILES: 10,
    DELETE_LOCAL_FILE: 11,
    DELETE_UDISK_FILE: 12,
    QUERY_PERIPHERALS: 13,
    GET_LIGHT_STATUS: 14,
    SET_LIGHT_STATUS: 15,
    MULTI_COLOR_BOX_GET_INFO: 16,
    MULTI_COLOR_BOX_AUTO_FEED: 17,
    CAMERA_OPEN: 18,
}

/**
 * Cria uma instancia do cliente Anycubic Cloud
 * @param {string} token - Token de autenticacao (XX-Token ou access_token do Slicer Next)
 * @returns {Object} Cliente com metodos de API
 */
export function createAnycubicCloudClient(token) {
    const client = axios.create({
        baseURL: ANYCUBIC_CLOUD_URL,
        timeout: TIMEOUTS.HTTP_REQUEST_MS,
        headers: {
            'XX-Token': token,
            'Content-Type': 'application/json',
        },
    })

    /**
     * Executa requisicao com tratamento de erros
     * @param {string} method - Metodo HTTP
     * @param {string} endpoint - Endpoint da API
     * @param {Object} data - Dados para POST (body)
     * @param {Object} params - Parametros para query string
     */
    async function request(method, endpoint, data = null, params = null) {
        try {
            const config = { method, url: endpoint }
            if (data) {
                config.data = data
            }
            if (params) {
                config.params = params
            }
            const response = await client(config)
            return response.data
        } catch (error) {
            const message = error.response?.data?.message || error.response?.data?.msg || error.message
            throw new Error(`Anycubic Cloud API error: ${message}`)
        }
    }

    /**
     * Envia uma ordem para a impressora
     * @param {Object} orderRequest - Dados da ordem
     */
    async function sendOrder(orderRequest) {
        const response = await request('POST', '/work/operation/sendOrder', orderRequest)
        if (!response?.data?.msgid) {
            const errorMsg = response?.msg || 'Unknown error'
            throw new Error(`Failed to send order: ${errorMsg}`)
        }
        return response.data.msgid
    }

    return {
        /**
         * Obtem informacoes do usuario
         */
        async getUserInfo() {
            return request('GET', '/user/profile/userInfo')
        },

        /**
         * Lista todas as impressoras do usuario
         */
        async getPrinters() {
            return request('GET', '/work/printer/getPrinters')
        },

        /**
         * Obtem status de todas as impressoras
         */
        async getPrintersStatus() {
            return request('GET', '/work/printer/printersStatus')
        },

        /**
         * Obtem informacoes detalhadas de uma impressora
         * @param {number} printerId - ID da impressora
         */
        async getPrinterInfo(printerId) {
            return request('GET', '/v2/printer/info', null, { id: String(printerId) })
        },

        /**
         * Lista todos os tipos de impressoras disponiveis
         */
        async getAllPrinterTypes() {
            return request('GET', '/v2/printer/all')
        },

        /**
         * Obtem lista de projetos do usuario
         * @param {number} page - Numero da pagina
         * @param {number} limit - Limite de resultados
         * @param {number} printStatus - Filtro por status (opcional)
         */
        async getProjects(page = 1, limit = 10, printStatus = null) {
            const params = { page: String(page), limit: String(limit) }
            if (printStatus !== null) {
                params.print_status = String(printStatus)
            }
            return request('GET', '/work/project/getProjects', null, params)
        },

        /**
         * Obtem informacoes de um projeto especifico
         * @param {number} projectId - ID do projeto
         */
        async getProjectInfo(projectId) {
            return request('GET', '/v2/project/info', null, { id: String(projectId) })
        },

        /**
         * Obtem informacoes de GCode FDM
         * @param {number} gcodeId - ID do GCode
         */
        async getGcodeInfoFdm(gcodeId) {
            return request('GET', '/work/gcode/infoFdm', null, { id: String(gcodeId) })
        },

        /**
         * Lista arquivos do usuario na cloud
         * @param {number} page - Numero da pagina
         * @param {number} limit - Limite de resultados
         * @param {number} printable - Filtro por printable (opcional)
         * @param {number} machineType - Tipo de maquina (opcional)
         */
        async getCloudFiles(page = 1, limit = 10, printable = null, machineType = null) {
            const data = { page, limit }
            if (printable !== null) {
                data.printable = printable
            }
            if (machineType !== null) {
                data.machine_type = machineType
            }
            return request('POST', '/work/index/files', data)
        },

        /**
         * Obtem storage do usuario
         */
        async getUserStore() {
            return request('POST', '/work/index/getUserStore')
        },

        /**
         * Pausa a impressao atual
         * @param {number} printerId - ID da impressora
         * @param {number} projectId - ID do projeto atual
         */
        async pausePrint(printerId, projectId) {
            return sendOrder({
                order_id: AnycubicOrderID.PAUSE_PRINT,
                printer_id: printerId,
                project_id: projectId,
            })
        },

        /**
         * Retoma a impressao pausada
         * @param {number} printerId - ID da impressora
         * @param {number} projectId - ID do projeto atual
         */
        async resumePrint(printerId, projectId) {
            return sendOrder({
                order_id: AnycubicOrderID.RESUME_PRINT,
                printer_id: printerId,
                project_id: projectId,
            })
        },

        /**
         * Cancela/para a impressao atual
         * @param {number} printerId - ID da impressora
         * @param {number} projectId - ID do projeto atual
         */
        async cancelPrint(printerId, projectId) {
            return sendOrder({
                order_id: AnycubicOrderID.STOP_PRINT,
                printer_id: printerId,
                project_id: projectId,
            })
        },

        /**
         * Inicia uma impressao a partir de arquivo na cloud
         * @param {number} printerId - ID da impressora
         * @param {number} fileId - ID do arquivo na cloud
         * @param {boolean} deleteAfter - Deletar arquivo apos impressao
         * @param {Array} amsBoxMapping - Mapeamento de cores do ACE (opcional)
         */
        async startPrintFromCloud(printerId, fileId, deleteAfter = false, amsBoxMapping = null) {
            const orderData = {
                type: 0, // Cloud file
                file_id: fileId,
                is_delete_file: deleteAfter ? 1 : 0,
            }
            const params = {
                order_id: AnycubicOrderID.START_PRINT,
                printer_id: printerId,
                project_id: 0,
                data: orderData,
            }
            if (amsBoxMapping) {
                params.ams_box_mapping = amsBoxMapping
            }
            return sendOrder(params)
        },

        /**
         * Inicia uma impressao a partir de arquivo local na impressora
         * @param {number} printerId - ID da impressora
         * @param {string} filename - Nome do arquivo
         * @param {string} filepath - Caminho do arquivo
         */
        async startPrintFromLocal(printerId, filename, filepath = '') {
            const orderData = {
                type: 1, // Local file
                filename,
                filepath,
            }
            return sendOrder({
                order_id: AnycubicOrderID.START_PRINT,
                printer_id: printerId,
                project_id: 0,
                data: orderData,
            })
        },

        /**
         * Altera configuracoes de impressao
         * @param {number} printerId - ID da impressora
         * @param {number} projectId - ID do projeto atual
         * @param {Object} settings - Configuracoes (speed_mode, print_speed_pct, etc)
         */
        async changePrintSettings(printerId, projectId, settings) {
            return sendOrder({
                order_id: AnycubicOrderID.PRINT_SETTINGS,
                printer_id: printerId,
                project_id: projectId,
                data: { settings },
            })
        },

        /**
         * Lista arquivos locais na impressora
         * @param {number} printerId - ID da impressora
         */
        async listLocalFiles(printerId) {
            return sendOrder({
                order_id: AnycubicOrderID.LIST_LOCAL_FILES,
                printer_id: printerId,
                project_id: 0,
            })
        },

        /**
         * Lista arquivos no USB da impressora
         * @param {number} printerId - ID da impressora
         */
        async listUdiskFiles(printerId) {
            return sendOrder({
                order_id: AnycubicOrderID.LIST_UDISK_FILES,
                printer_id: printerId,
                project_id: 0,
            })
        },

        /**
         * Deleta arquivo local na impressora
         * @param {number} printerId - ID da impressora
         * @param {string} filename - Nome do arquivo
         */
        async deleteLocalFile(printerId, filename) {
            return sendOrder({
                order_id: AnycubicOrderID.DELETE_LOCAL_FILE,
                printer_id: printerId,
                project_id: 0,
                data: { filename, filetype: -1, path: '/' },
            })
        },

        /**
         * Controla secagem do ACE (Multi Color Box)
         * @param {number} printerId - ID da impressora
         * @param {boolean} start - Iniciar ou parar secagem
         * @param {number} duration - Duracao em minutos
         * @param {number} targetTemp - Temperatura alvo
         * @param {number} boxId - ID do box (0 por padrao)
         */
        async controlAceDrying(printerId, start, duration = 240, targetTemp = 50, boxId = 0) {
            const dryingStatus = {
                status: start ? 1 : 0,
                duration: start ? duration : 0,
                target_temp: targetTemp,
                remain_time: null,
            }
            return sendOrder({
                order_id: AnycubicOrderID.MULTI_COLOR_BOX_DRY,
                printer_id: printerId,
                project_id: 0,
                data: {
                    multi_color_box: [{ id: boxId, drying_status: dryingStatus }],
                },
            })
        },

        /**
         * Controla alimentacao de filamento do ACE
         * @param {number} printerId - ID da impressora
         * @param {number} slotIndex - Indice do slot (-1 para retrair)
         * @param {number} feedType - Tipo: 0=feed, 1=retract, 2=finish
         * @param {number} boxId - ID do box
         */
        async controlAceFilament(printerId, slotIndex, feedType, boxId = 0) {
            return sendOrder({
                order_id: AnycubicOrderID.FEED_FILAMENT,
                printer_id: printerId,
                project_id: 0,
                data: {
                    multi_color_box: [{
                        id: boxId,
                        feed_status: { slot_index: slotIndex, type: feedType },
                    }],
                },
            })
        },

        /**
         * Configura slot do ACE
         * @param {number} printerId - ID da impressora
         * @param {number} slotIndex - Indice do slot
         * @param {Object} color - Cor {r, g, b}
         * @param {string} materialType - Tipo do material (PLA, PETG, ABS, etc)
         * @param {number} boxId - ID do box
         */
        async setAceSlot(printerId, slotIndex, color, materialType = 'PLA', boxId = 0) {
            return sendOrder({
                order_id: AnycubicOrderID.MULTI_COLOR_BOX_SET_SLOT,
                printer_id: printerId,
                project_id: 0,
                data: {
                    multi_color_box: [{
                        id: boxId,
                        slots: [{
                            index: slotIndex,
                            color: [color.r, color.g, color.b],
                            type: materialType,
                        }],
                    }],
                },
            })
        },

        /**
         * Controla luz da impressora
         * @param {number} printerId - ID da impressora
         * @param {number} projectId - ID do projeto
         * @param {boolean} lightOn - Ligar ou desligar
         * @param {number} brightness - Brilho (0-100)
         */
        async setLightStatus(printerId, projectId, lightOn, brightness = 100) {
            return sendOrder({
                order_id: AnycubicOrderID.SET_LIGHT_STATUS,
                printer_id: printerId,
                project_id: projectId,
                data: {
                    type: 1,
                    status: lightOn ? 1 : 0,
                    brightness: lightOn ? brightness : 0,
                },
            })
        },

        /**
         * Atualiza nome da impressora
         * @param {number} printerId - ID da impressora
         * @param {string} newName - Novo nome
         */
        async setPrinterName(printerId, newName) {
            return request('POST', '/work/printer/Info', { id: String(printerId), name: newName })
        },

        /**
         * Inicia atualizacao de firmware
         * @param {number} printerId - ID da impressora
         * @param {string} currentVersion - Versao atual do firmware
         */
        async updateFirmware(printerId, currentVersion) {
            return request('GET', '/work/printer/update_version', null, {
                id: String(printerId),
                target_version: currentVersion,
            })
        },

        /**
         * Obtem token da camera para streaming
         * @param {number} printerId - ID da impressora
         */
        async getCameraToken(printerId) {
            return sendOrder({
                order_id: AnycubicOrderID.CAMERA_OPEN,
                printer_id: printerId,
            })
        },

        /**
         * Obtem credenciais LAN (MQTT local) para uma impressora
         * As credenciais sao necessarias para conexao direta via LAN
         *
         * @param {number} printerId - ID da impressora
         * @returns {Promise<Object>} Credenciais LAN incluindo:
         *   - ip: IP da impressora
         *   - deviceId: Device ID (hash MD5)
         *   - modeId: Mode ID (codigo do modelo)
         *   - username: Username MQTT
         *   - password: Password MQTT
         *   - broker: URL do broker MQTT
         */
        async getLanCredentials(printerId) {
            const response = await request('GET', '/v2/printer/info', null, { id: String(printerId) })

            if (!response?.data) {
                throw new Error('Failed to get printer info')
            }

            const printer = response.data

            // Extrair credenciais LAN dos dados da impressora
            // A API Cloud retorna os campos necessarios
            return {
                printerId: printer.id,
                name: printer.name,
                ip: printer.ip,
                deviceId: printer.device_id || printer.deviceId,
                modeId: String(printer.machine_type || printer.modeId),
                // Credenciais MQTT podem estar em diferentes campos dependendo da versao da API
                username: printer.mqtt_username || printer.lan_username,
                password: printer.mqtt_password || printer.lan_password,
                broker: printer.broker || `mqtts://${printer.ip}:9883`,
                model: printer.machine_type,
                modelName: printer.model || printer.machine_name,
                firmware: printer.fw_version,
                online: printer.status === 1,
            }
        },

        /**
         * Obtem lista de impressoras com credenciais LAN
         * @returns {Promise<Array>} Lista de impressoras com credenciais
         */
        async getPrintersWithLanCredentials() {
            const response = await request('GET', '/work/printer/getPrinters')

            if (!response?.data?.length) {
                return []
            }

            return response.data.map(printer => ({
                printerId: printer.id,
                name: printer.name,
                ip: printer.ip,
                deviceId: printer.device_id || printer.deviceId,
                modeId: String(printer.machine_type || printer.modeId),
                username: printer.mqtt_username || printer.lan_username,
                password: printer.mqtt_password || printer.lan_password,
                broker: printer.broker || (printer.ip ? `mqtts://${printer.ip}:9883` : null),
                model: printer.machine_type,
                modelName: printer.model || printer.machine_name,
                firmware: printer.fw_version,
                online: printer.status === 1,
            }))
        },
    }
}

