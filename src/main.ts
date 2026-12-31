import '@matter/nodejs';
import '@matter/node/load';
import '@matter/node';
import { TasmotaBridge } from './bridge.js';
import dotenv from 'dotenv';
import { startWebServer } from './web.js';

dotenv.config();

console.log('Starting Tasmota Matter Bridge...');


const bridge = new TasmotaBridge();
bridge.start().then(async () => {
    await startWebServer(() => bridge.status, {
        pairingCode: () => bridge.pairingCode,
        qrPairingCode: () => bridge.qrPairingCode,
        discoveries: () => bridge.discoveries,
        setDevicePower: (id, expected, on) => bridge.setDevicePower(id, expected, on),
    });
}).catch((err) => {
    console.error('Failed to start bridge:', err);
    process.exit(1);
});
