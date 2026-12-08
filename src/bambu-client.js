/**
 * Cliente Bambu Lab - Biblioteca JavaScript
 * Conecta via MQTT local para impressoras A1 e A1 Mini
 * 
 * Baseado no repositório ha-bambulab
 * Autor: Portado do repositório greghesp/ha-bambulab
 * Data: 27 de julho de 2025
 */

import mqtt  from 'mqtt'
import net  from 'net'


/**
 * Cria um cliente Bambu Lab
 * @param {Object} config - Configuração do cliente
 * @param {string} config.deviceType - Tipo do dispositivo (A1 ou A1MINI)
 * @param {string} config.serial - Número de série da impressora
 * @param {string} config.host - IP da impressora
 * @param {string} config.accessCode - Código de acesso (8 dígitos)
 * @returns {Object} Cliente Bambu Lab
 */
function createBambuClient(config) {
    // Validações
    if (!config.host) {
        throw new Error('Host (IP) é obrigatório');
    }
    if (!config.accessCode || config.accessCode.length !== 8) {
        throw new Error('Código de acesso deve ter 8 dígitos');
    }
    if (!config.serial) {
        throw new Error('Número de série é obrigatório');
    }

    // Aceitar A1, A1MINI e variações - normalizar para uppercase sem espaços
    const normalizedType = config.deviceType?.toUpperCase().replace(/[^A-Z0-9]/g, '') || 'A1';

    // Tipos válidos após normalização (todos em uppercase alfanumérico)
    const isValidType =
        ['A1', 'A1MINI', 'A1MINI04', 'A104', 'BAMBU', 'BAMBULAB', 'BAMBULABLAN', 'P1S', 'P1P', 'X1C', 'X1E', 'H2D'].includes(normalizedType) ||
        normalizedType.includes('A1') ||
        normalizedType.includes('BAMBU');

    if (!isValidType) {
        throw new Error(`Tipo de dispositivo inválido: ${config.deviceType}. Deve ser A1 ou A1MINI`);
    }

    // Normalizar para A1 ou A1MINI
    config.deviceType = normalizedType.includes('MINI') ? 'A1MINI' : 'A1';

    // Estado interno
    let mqttClient = null;
    let connected = false;
    let updateCallback = null;
    let keepAliveInterval = null;
    
    // Dados básicos do dispositivo
    const deviceData = {
        info: {
            deviceType: config.deviceType,
            serial: config.serial,
            ipAddress: config.host,
            online: false,
            wifiSignal: 0,
            swVer: '',
            mqttMode: 'local'
        },
        temperature: {
            nozzleTemp: 0,
            nozzleTargetTemp: 0,
            bedTemp: 0,
            bedTargetTemp: 0,
            chamberTemp: 0
        },
        print: {
            gcodeState: 'IDLE',
            printStage: '',
            printPercentage: 0,
            remainingTime: 0,
            subtaskName: '',
            startTime: '',
            endTime: '',
            currentLayer: 0,
            totalLayers: 0
        },
        fans: {
            partCooling: 0,
            heatbreak: 0,
            auxiliary: 0,
            chamber: 0
        },
        ams: {
            data: []
        },
        amsRaw: null,
        vtTray: null,
        externalSpool: [],
        hms: {
            errors: [],
            errorCount: 0
        },
        printError: {
            on: false,
            error: ''
        }
    };

    /**
     * Testa a conexão com a impressora
     * @returns {Promise<boolean>} True se a conexão for bem-sucedida
     */
    async function tryConnection() {
        return new Promise((resolve) => {
            // console.log(`🔍 Testando conexão com ${config.host}:8883`);
            
            const socket = new net.Socket();
            socket.setTimeout(10000);
            
            socket.connect(8883, config.host, () => {
                socket.destroy();
                resolve(true);
            });
            
            socket.on('error', () => {
                socket.destroy();
                resolve(false);
            });
            
            socket.on('timeout', () => {
                socket.destroy();
                resolve(false);
            });
        });
    }

    /**
     * Conecta à impressora via MQTT
     * @param {Function} callback - Callback chamado quando há atualização de dados
     * @returns {Promise<boolean>} True se conectado com sucesso
     */
    async function connect(callback) {
        updateCallback = callback;
        
        // Prevenir múltiplas conexões
        if (connected || mqttClient) {
            console.warn('⚠️ Já conectado ou tentando conectar');
            return connected;
        }
        
        try {
            // console.log(`🔌 Conectando ao MQTT ${config.host}:8883 (SSL)`);
            
            // Configurações do MQTT com SSL
            const options = {
                host: config.host,
                port: 8883,
                protocol: 'mqtts',
                username: 'bblp',
                password: config.accessCode,
                clientId: `bambu_monitor_${Date.now()}`,
                keepalive: 60,
                connectTimeout: 10000,
                rejectUnauthorized: false, // Ignorar certificados SSL
                clean: true
            };

            mqttClient = mqtt.connect(`mqtts://${config.host}:8883`, options);

            return new Promise((resolve, reject) => {
                let resolved = false;
                
                // Timeout para evitar espera infinita
                const timeout = setTimeout(() => {
                    if (!resolved) {
                        resolved = true;
                        console.error('❌ Timeout na conexão MQTT');
                        if (mqttClient) {
                            mqttClient.end(true);
                            mqttClient = null;
                        }
                        resolve(false);
                    }
                }, 15000);

                mqttClient.on('connect', () => {
                    if (resolved) return;
                    
                    connected = true;
                    deviceData.info.online = true;
                    // console.log('✅ Conectado ao MQTT broker');
                    
                    // Subscrever ao tópico de relatórios
                    const reportTopic = `device/${config.serial.toUpperCase()}/report`;
                    mqttClient.subscribe(reportTopic, (err) => {
                        if (resolved) return;
                        
                        if (err) {
                            // console.error('❌ Erro ao subscrever ao tópico:', err);
                            resolved = true;
                            clearTimeout(timeout);
                            resolve(false);
                        } else {
                            // console.log(`📡 Subscrito ao tópico: ${reportTopic}`);
                            
                            // Enviar comandos iniciais
                            publishCommand({ info: { sequence_id: "1", command: "get_version" } });
                            publishCommand({ pushing: { sequence_id: "0", command: "pushall" } });

                            startKeepAlive();
                            resolved = true;
                            clearTimeout(timeout);
                            resolve(true);
                        }
                    });
                });

                mqttClient.on('message', (topic, message) => {
                    try {
                        const payload = message.toString();
                        const data = JSON.parse(payload);
                        updateDeviceData(data);

                        if (updateCallback) {
                            updateCallback('data_update');
                        }
                    } catch (error) {
                        console.warn('⚠️ Falha ao fazer parse da mensagem JSON:', error.message);
                    }
                });

                mqttClient.on('error', (error) => {
                    if (!resolved) {
                        console.error('❌ Erro MQTT:', error);
                        connected = false;
                        resolved = true;
                        clearTimeout(timeout);
                        // Limpar keepAliveInterval se estiver ativo
                        if (keepAliveInterval) {
                            clearInterval(keepAliveInterval);
                            keepAliveInterval = null;
                        }
                        resolve(false);
                    }
                });

                mqttClient.on('close', () => {
                    connected = false;
                    deviceData.info.online = false;
                    // Limpar keepAliveInterval quando a conexao fechar
                    if (keepAliveInterval) {
                        clearInterval(keepAliveInterval);
                        keepAliveInterval = null;
                    }
                    if (resolved && updateCallback) {
                        updateCallback('disconnected');
                    }
                    // console.log('🔌 Desconectado do MQTT');
                });
            });

        } catch (error) {
            console.error('❌ Erro na conexão:', error);
            return false;
        }
    }

    /**
     * Desconecta da impressora
     */
    function disconnect() {
        // console.log('🔌 Desconectando...');

        connected = false;
        deviceData.info.online = false;

        if (keepAliveInterval) {
            clearInterval(keepAliveInterval);
            keepAliveInterval = null;
        }

        if (mqttClient) {
            // Remover todos os listeners antes de desconectar para evitar memory leaks
            mqttClient.removeAllListeners('connect');
            mqttClient.removeAllListeners('message');
            mqttClient.removeAllListeners('error');
            mqttClient.removeAllListeners('close');
            mqttClient.end(true); // Forcar desconexao
            mqttClient = null;
        }

        // console.log('✅ Desconectado');
    }

    /**
     * Força uma atualização dos dados
     */
    async function refresh() {
        if (connected) {
            try {
                const command = { pushing: { sequence_id: "0", command: "pushall" } };
                publishCommand(command);
                // console.log('🔄 Comando de refresh enviado');
            } catch (error) {
                console.error('❌ Erro ao enviar comando de refresh:', error);
            }
        }
    }

    /**
     * Publica comando no MQTT
     * @param {Object} command - Comando para enviar
     */
    function publishCommand(command) {
        if (!connected || !mqttClient) {
            console.warn('⚠️ Não conectado - não é possível enviar comando');
            return;
        }

        try {
            const topic = `device/${config.serial.toUpperCase()}/request`;
            const payload = JSON.stringify(command);

            mqttClient.publish(topic, payload, (err) => {
                if (err) {
                    console.error('❌ Erro ao enviar comando:', err);
                } else {
                    // console.log(`📤 Comando enviado para ${topic}`);
                }
            });
        } catch (error) {
            console.error('❌ Erro ao publicar comando:', error);
        }
    }

    /**
     * Atualiza dados do dispositivo com dados recebidos via MQTT
     * @param {Object} data - Dados recebidos
     */
    function updateDeviceData(data) {
        try {
            // Atualizar informações da impressora
            if (data.info) {
                if (data.info.sw_ver) deviceData.info.swVer = data.info.sw_ver;
            }

            // Atualizar temperaturas
            if (data?.print?.nozzle_temper !== undefined) deviceData.temperature.nozzleTemp = data.print.nozzle_temper;
            if (data?.print?.nozzle_target_temper !== undefined) deviceData.temperature.nozzleTargetTemp = data.print.nozzle_target_temper;
            if (data?.print?.bed_temper !== undefined) deviceData.temperature.bedTemp = data.print.bed_temper;
            if (data?.print?.bed_target_temper !== undefined) deviceData.temperature.bedTargetTemp = data.print.bed_target_temper;
            if (data?.print?.chamber_temper !== undefined) deviceData.temperature.chamberTemp = data.print.chamber_temper;

            // Atualizar dados de impressão
            if (data.print) {
                if (data.print.gcode_state) {
                    deviceData.print.gcodeState = data.print.gcode_state;
                }
                if (data.print.mc_print_stage !== undefined) {
                    deviceData.print.printStage = data.print.mc_print_stage;
                }
                if (data.print.gcode_start_time) {
                    deviceData.print.startTime = data.print.gcode_start_time;
                }
                if (data.print.mc_percent !== undefined) {
                    deviceData.print.printPercentage = data.print.mc_percent;
                }
                if (data.print.mc_remaining_time !== undefined) {
                    deviceData.print.remainingTime = data.print.mc_remaining_time;
                }
                if (data.print.subtask_name) {
                    deviceData.print.subtaskName = data.print.subtask_name;
                }
                if (data.print.layer_num !== undefined) {
                    deviceData.print.currentLayer = data.print.layer_num;
                }
                if (data.print.total_layer_num !== undefined) {
                    deviceData.print.totalLayers = data.print.total_layer_num;
                }
            }

            // Atualizar ventiladores
            if (data.fan_speed_pct) {
                if (data.fan_speed_pct[0] !== undefined) {
                    deviceData.fans.partCooling = data.fan_speed_pct[0];
                }
                if (data.fan_speed_pct[1] !== undefined) {
                    deviceData.fans.heatbreak = data.fan_speed_pct[1];
                }
            }

            // Atualizar AMS (se presente)
            // Os dados do AMS vêm dentro de data.print.ams
            // AMS regular: data.print.ams.ams é um array de unidades AMS
            // AMS Lite: mesma estrutura
            if (data.print?.ams) {
                deviceData.amsRaw = {
                    ...(deviceData.amsRaw || {}),
                    ...data.print.ams,
                    ams: Array.isArray(data.print.ams.ams)
                        ? data.print.ams.ams
                        : (deviceData.amsRaw?.ams || deviceData.ams.data || []),
                };

                if (Array.isArray(data.print.ams.ams)) {
                    deviceData.ams.data = data.print.ams.ams;
                }

                // Capturar tray_now (indica qual tray está ativo)
                // 254 = external spool, 255 = nenhum, 0-15 = tray do AMS
                if (data.print.ams.tray_now !== undefined) {
                    deviceData.ams.trayNow = data.print.ams.tray_now;
                }
            }

            // Atualizar external spool (vt_tray)
            // vt_tray é o spool externo usado quando não há AMS ou para filamento manual
            // Os dados vêm dentro de data.print.vt_tray
            if (data.print?.vt_tray) {
                deviceData.vtTray = {
                    ...(deviceData.vtTray || {}),
                    ...data.print.vt_tray,
                };
                deviceData.externalSpool = [deviceData.vtTray];
            }

            // Atualizar erros HMS
            if (data.hms) {
                deviceData.hms.errors = data.hms || [];
                deviceData.hms.errorCount = Array.isArray(data.hms) ? data.hms.length : 0;
            }

            // Verificar print_error no payload
            if (data.print?.print_error !== undefined) {
                deviceData.printError = {
                    on: data.print.print_error !== 0,
                    error: data.print.print_error,
                }
            }

        } catch (error) {
            console.error('❌ Erro ao atualizar dados do dispositivo:', error);
        }
    }

    /**
     * Inicia keep-alive
     */
    function startKeepAlive() {
        keepAliveInterval = setInterval(() => {
            if (connected) {
                const getVersion = { info: { sequence_id: "1", command: "get_version" } };
                publishCommand(getVersion);
            }
        }, 30000); // 30 segundos
    }

    /**
     * Retorna os dados atuais do dispositivo
     * @returns {Object} Dados do dispositivo
     */
    function getDevice() {
        return {
            info: { ...deviceData.info },
            temperature: { ...deviceData.temperature },
            printJob: { ...deviceData.print },
            fans: {
                getFanSpeed: (fanType) => {
                    switch (fanType) {
                        case 'part_cooling': return deviceData.fans.partCooling;
                        case 'heatbreak': return deviceData.fans.heatbreak;
                        case 'auxiliary': return deviceData.fans.auxiliary;
                        case 'chamber': return deviceData.fans.chamber;
                        default: return 0;
                    }
                }
            },
            stage: {
                description: getStageDescription()
            },
            ams: { ...deviceData.ams },
            amsRaw: deviceData.amsRaw ? { ...deviceData.amsRaw } : null,
            vtTray: deviceData.vtTray ? { ...deviceData.vtTray } : null,
            externalSpool: [...deviceData.externalSpool],
            hms: { ...deviceData.hms },
            printError: { ...deviceData.printError },
            supportsFeature: (feature) => {
                // Recursos básicos suportados por A1/A1 Mini
                const supportedFeatures = ['CHAMBER_TEMPERATURE', 'AMS'];
                return supportedFeatures.includes(feature);
            }
        };
    }

    /**
     * Retorna descrição do estágio atual
     * @returns {string} Descrição do estágio
     */
    function getStageDescription() {
        const state = deviceData.print.gcodeState;
        switch (state) {
            case 'IDLE': return 'Idle';
            case 'PREPARE': return 'Preparando';
            case 'RUNNING': return 'Imprimindo';
            case 'PAUSE': return 'Pausado';
            case 'FINISH': return 'Finalizado';
            case 'FAILED': return 'Falhou';
            default: return state || 'Desconhecido';
        }
    }

    /**
     * Verifica se está conectado
     * @returns {boolean} Status da conexão
     */
    function isConnected() {
        return connected;
    }

    /**
     * Envia um comando para a impressora
     * @param {Object} command - Comando a ser enviado
     */
    function sendCommand(command) {
        if (!connected || !mqttClient) {
            console.warn('⚠️ Não conectado - não é possível enviar comando');
            return false;
        }

        try {
            // Se o comando já tem a estrutura correta, usar diretamente
            // Caso contrário, envolver no formato esperado
            const payload = command.print ? command : { print: command };
            publishCommand(payload);
            return true;
        } catch (error) {
            console.error('❌ Erro ao enviar comando:', error);
            return false;
        }
    }

    // API pública
    return {
        tryConnection,
        connect,
        disconnect,
        refresh,
        getDevice,
        isConnected,
        sendCommand
    };
}

export { createBambuClient };
