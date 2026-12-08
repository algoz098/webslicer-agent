/**
 * Modulo de integracao com impressoras Anycubic
 * Suporta serie Kobra (Kobra 2, Kobra 3, Kobra 3 Max, Kobra S1)
 * Baseado no hass-anycubic_cloud: https://github.com/WaresWichall/hass-anycubic_cloud
 */

export { createAnycubicCloudClient, AnycubicOrderID } from './anycubic-cloud-client.js'
export {
    // Cloud connection
    connectToAnycubicPrinter,
    disconnectAnycubicPrinter,
    getAnycubicClient,
    // LAN connection (Kobra 3 Max e serie Kobra)
    discoverAnycubicPrintersOnLan,
    connectToAnycubicPrinterLan,
    disconnectAnycubicPrinterLan,
    getAnycubicLanClient,
    setAnycubicFilamentSlot
} from './anycubic-connection.js'
export {
    createAnycubicMqttClient,
    AnycubicPrintStatus,
    mapPrintStatus
} from './anycubic-mqtt-client.js'
export {
    getAnycubicSnapshot,
    invalidateAnycubicSnapshot,
    getAnycubicSnapshotStatus,
    startAnycubicSnapshotCapture,
    stopAnycubicSnapshotCapture,
} from './anycubic-snapshot.js'
export {
    discoverPrinters as discoverAnycubicPrinters,
    createAnycubicLanClient,
    AnycubicLanCommand,
    readSlicerCredentials,
    findPrinterCredentials
} from './anycubic-lan-client.js'

