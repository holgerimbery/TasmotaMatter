import dotenv from 'dotenv';
import { BridgeRuntime } from './runtime.js';
import { startWebServer } from './web.js';
import { BackupService } from './backup.js';

dotenv.config();
const runtime = new BridgeRuntime();
const backups = new BackupService(runtime);
runtime.beforeStart = () => backups.recover();
const web = await startWebServer(() => ({ ...runtime.snapshot.status, phase: runtime.phase }), {
    pairingCode: () => runtime.snapshot.pairingCode,
    qrPairingCode: () => runtime.snapshot.qrPairingCode,
    discoveries: () => runtime.snapshot.discoveries,
    setDevicePower: (id, expected, on) => runtime.setDevicePower(id, expected, on),
    maintenance: backups,
});
let exiting = false;
async function shutdown() {
    if (exiting) return;
    exiting = true;
    web.close();
    try {
        await runtime.stop();
        process.exit(0);
    } catch (error) {
        console.error('Shutdown failed:', error);
        process.exit(1);
    }
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
void backups.isMaintenance().then(paused => runtime.start(paused))
    .catch(error => console.error('Bridge startup failed; maintenance interface remains available:', error));
