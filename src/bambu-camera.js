/**
 * Módulo para capturar imagem da câmera de impressoras Bambu Lab A1/A1 Mini
 * Executa conexão local TCP com SSL na porta 6000
 * 
 * Autor: Baseado na integração ha-bambulab
 * Data: 2025
 */

import tls from 'tls';

// ==========================================
// CONSTANTES DO PROTOCOLO
// ==========================================

const USERNAME = "bblp";
const PORT = 6000;
const CONNECTION_TIMEOUT = 10; // Timeout em segundos para conexão com a câmera

// Magic bytes para identificar início e fim do JPEG
const JPEG_START = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const JPEG_END = Buffer.from([0xff, 0xd9]);

/**
 * Cria opções TLS para conexão segura
 */
function createTlsOptions(ipAddress) {
    return {
        host: ipAddress,
        port: PORT,
        rejectUnauthorized: false,
        checkServerIdentity: () => undefined
    };
}

/**
 * Prepara os dados de autenticação no formato esperado pela impressora
 */
function prepareAuthData(accessCode) {
    const authData = Buffer.alloc(80); // 16 + 32 + 32 bytes
    let offset = 0;
    
    // Cabeçalho do protocolo (16 bytes)
    authData.writeUInt32LE(0x40, offset);     // Magic number '@'
    offset += 4;
    authData.writeUInt32LE(0x3000, offset);   // Protocol version
    offset += 4;
    authData.writeUInt32LE(0, offset);        // Reserved
    offset += 4;
    authData.writeUInt32LE(0, offset);        // Reserved
    offset += 4;
    
    // Username "bblp" (32 bytes com padding)
    const usernameBuffer = Buffer.from(USERNAME, 'ascii');
    usernameBuffer.copy(authData, offset);
    offset += 32;
    
    // Access code (32 bytes com padding)
    const accessCodeBuffer = Buffer.from(accessCode, 'ascii');
    accessCodeBuffer.copy(authData, offset);
    
    return authData;
}

/**
 * Valida se os dados recebidos são um JPEG válido
 */
function validateJpegData(data) {
    if (data.length < 4) {
        return false;
    }
    
    // Verifica magic bytes do início
    if (!data.subarray(0, 4).equals(JPEG_START)) {
        return false;
    }
    
    // Verifica magic bytes do final
    if (!data.subarray(-2).equals(JPEG_END)) {
        return false;
    }
    
    return true;
}

/**
 * Captura uma imagem da câmera da impressora
 * 
 * Args:
 *     ipAddress (string): IP da impressora
 *     accessCode (string): Código de acesso da impressora
 * 
 * Returns:
 *     Promise<Buffer>: Dados da imagem JPEG
 * 
 * Throws:
 *     Error: Erro de conexão, timeout ou dados inválidos
 */
async function captureImage(ipAddress, accessCode) {
    const authData = prepareAuthData(accessCode);
    const tlsOptions = createTlsOptions(ipAddress);

    return new Promise((resolve, reject) => {
        let settled = false; // Flag para evitar múltiplas chamadas de resolve/reject

        const safeResolve = (value) => {
            if (!settled) {
                settled = true;
                resolve(value);
            }
        };

        const safeReject = (error) => {
            if (!settled) {
                settled = true;
                reject(error);
            }
        };

        const socket = tls.connect(tlsOptions, () => {
            // Enviar dados de autenticação
            socket.write(authData);
        });

        socket.setTimeout(CONNECTION_TIMEOUT * 1000);

        let imageBuffer = null;
        let expectedPayloadSize = 0;
        let receivedData = Buffer.alloc(0);

        socket.on('data', (data) => {
            if (settled) return;

            receivedData = Buffer.concat([receivedData, data]);

            // Se ainda não temos um buffer de imagem, procuramos pelo cabeçalho
            if (imageBuffer === null && receivedData.length >= 16) {
                // Ler o cabeçalho de 16 bytes
                expectedPayloadSize = receivedData.readUInt32LE(0);

                // Remover o cabeçalho dos dados recebidos
                receivedData = receivedData.subarray(16);
                imageBuffer = Buffer.alloc(0);
            }

            // Se temos um buffer, adicionamos os dados da imagem
            if (imageBuffer !== null) {
                imageBuffer = Buffer.concat([imageBuffer, receivedData]);
                receivedData = Buffer.alloc(0);

                // Verificar se recebemos mais dados que o esperado
                if (imageBuffer.length > expectedPayloadSize) {
                    socket.destroy();
                    safeReject(new Error(`Dados inesperados: ${imageBuffer.length} > ${expectedPayloadSize}`));
                    return;
                }

                // Verificar se recebemos a imagem completa
                if (imageBuffer.length === expectedPayloadSize) {
                    // Validar dados JPEG
                    if (validateJpegData(imageBuffer)) {
                        socket.destroy();
                        safeResolve(imageBuffer);
                    } else {
                        socket.destroy();
                        safeReject(new Error("Dados JPEG inválidos recebidos"));
                    }
                }
            }
        });

        socket.on('timeout', () => {
            socket.destroy();
            safeReject(new Error(`Timeout na conexão com ${ipAddress}:${PORT}`));
        });

        socket.on('error', (err) => {
            socket.destroy();
            if (err.code === 'ECONNREFUSED') {
                safeReject(new Error(`Conexão recusada por ${ipAddress}:${PORT}`));
            } else if (err.code === 'ENOTFOUND') {
                safeReject(new Error(`Não foi possível resolver o endereço ${ipAddress}`));
            } else {
                safeReject(err);
            }
        });

        socket.on('close', () => {
            if (imageBuffer === null) {
                safeReject(new Error("Conexão rejeitada pela impressora. Verifique o código de acesso."));
            }
        });
    });
}

/**
 * Exporta a função principal para capturar imagem da câmera Bambu
 * 
 * @param {string} ipAddress - IP da impressora
 * @param {string} accessCode - Código de acesso da impressora
 * @returns {Promise<Buffer>} - Dados da imagem JPEG
 */
async function captureBambuSnapshot(ipAddress, accessCode) {
    return await captureImage(ipAddress, accessCode);
}

export { captureBambuSnapshot }