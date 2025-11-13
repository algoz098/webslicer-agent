/**
 * Módulo para capturar imagem da câmera de impressoras Creality K2/K2 Plus
 * Usa Puppeteer para capturar frame do WebRTC e converter para JPEG
 * 
 * A K2 Plus expõe WebRTC na porta 8000
 * 
 * Autor: ArCode
 * Data: 2025
 */

import puppeteer from 'puppeteer';

// ==========================================
// CONSTANTES
// ==========================================

const WEBRTC_PORT = 8000;
const CAPTURE_TIMEOUT = 10000; // 10 segundos
const JPEG_QUALITY = 80;

// Cache do browser para reutilizar
let browserInstance = null;

/**
 * Obtém ou cria uma instância do browser Puppeteer
 */
async function getBrowser() {
    if (!browserInstance || !browserInstance.isConnected()) {
        browserInstance = await puppeteer.launch({
            headless: true,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-accelerated-2d-canvas',
                '--disable-gpu',
                '--use-fake-ui-for-media-stream', // Permite acesso automático ao stream
                '--use-fake-device-for-media-stream',
            ]
        });
    }
    return browserInstance;
}

/**
 * Captura uma imagem da câmera WebRTC da K2
 * 
 * @param {string} ipAddress - IP da impressora K2
 * @returns {Promise<Buffer>} - Dados da imagem JPEG
 * @throws {Error} - Erro de conexão, timeout ou captura
 */
async function captureK2Snapshot(ipAddress) {
    const browser = await getBrowser();
    const page = await browser.newPage();
    
    try {
        // URL do WebRTC da K2
        const webrtcUrl = `http://${ipAddress}:${WEBRTC_PORT}`;
        
        console.log(`Capturando snapshot da K2 em ${webrtcUrl}`);
        
        // Configurar timeout
        page.setDefaultTimeout(CAPTURE_TIMEOUT);
        
        // Navegar para a página WebRTC
        await page.goto(webrtcUrl, { 
            waitUntil: 'networkidle2',
            timeout: CAPTURE_TIMEOUT 
        });
        
        // Aguardar o elemento de vídeo carregar
        await page.waitForSelector('video', { timeout: CAPTURE_TIMEOUT });
        
        // Aguardar um pouco para garantir que o vídeo está reproduzindo
        await page.waitForFunction(
            () => {
                const video = document.querySelector('video');
                return video && video.readyState >= 2; // HAVE_CURRENT_DATA
            },
            { timeout: CAPTURE_TIMEOUT }
        );
        
        // Capturar screenshot do elemento de vídeo
        const videoElement = await page.$('video');
        
        if (!videoElement) {
            throw new Error('Elemento de vídeo não encontrado');
        }
        
        // Capturar screenshot do vídeo como JPEG
        const screenshot = await videoElement.screenshot({
            type: 'jpeg',
            quality: JPEG_QUALITY
        });
        
        console.log(`Snapshot capturado com sucesso da K2 ${ipAddress}`);
        
        return screenshot;
        
    } catch (error) {
        console.error(`Erro ao capturar snapshot da K2 ${ipAddress}:`, error.message);
        throw new Error(`Falha ao capturar snapshot da K2: ${error.message}`);
    } finally {
        // Fechar a página mas manter o browser aberto para reutilização
        await page.close();
    }
}

/**
 * Fecha o browser Puppeteer (chamado ao encerrar a aplicação)
 */
async function closeBrowser() {
    if (browserInstance) {
        await browserInstance.close();
        browserInstance = null;
    }
}

export { captureK2Snapshot, closeBrowser };

