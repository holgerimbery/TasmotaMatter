import dotenv from 'dotenv';
dotenv.config();
const { config } = await import('@matter/nodejs/config');
config.trapProcessSignals = false;
await import('@matter/nodejs');
await import('@matter/node/load');
const { Environment, StorageService } = await import('@matter/general');
const { join } = await import('node:path');
const { TasmotaBridge } = await import('./bridge.js');

const bridge = new TasmotaBridge();
let stopping = false;
let timer: NodeJS.Timeout | undefined;
let starting: Promise<void> = Promise.resolve();
const snapshot = () => ({
    status: bridge.status, discoveries: bridge.discoveries,
    pairingCode: bridge.pairingCode, qrPairingCode: bridge.qrPairingCode,
});
const send = (message: object) => { if (process.connected) process.send?.(message); };
const stop = async () => {
    if (stopping) return;
    stopping = true;
    bridge.prepareStop();
    clearInterval(timer);
    try {
        await starting.catch(error => console.error('Startup interrupted:', error));
        await bridge.stop();
        process.exit(0);
    } catch (error) {
        console.error('Bridge shutdown failed:', error);
        process.exit(1);
    }
};
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
process.on('disconnect', () => void stop());
process.on('message', async (message: { type: string; requestId: number; id: string; expected: boolean; on: boolean }) => {
    if (message.type === 'stop') { void stop(); return; }
    if (message.type === 'power' && !stopping) {
        try {
            await bridge.setDevicePower(message.id, message.expected, message.on);
            send({ type: 'reply', id: message.requestId });
        } catch (error) {
            send({ type: 'reply', id: message.requestId, error: (error as Error).message });
        }
    }
});
try {
    const location = Environment.default.get(StorageService).location;
    if (!location) throw new Error('Matter storage location is unavailable.');
    await new Promise<void>(resolve => {
        process.on('message', (message: { type: string }) => {
            if (message.type === 'start') resolve();
        });
        send({ type: 'storage', storagePath: join(location, 'tasmota-bridge') });
    });
    if (stopping) process.exit(0);
    starting = bridge.start();
    await starting;
    if (!stopping) {
        send({ type: 'ready', snapshot: snapshot() });
        timer = setInterval(() => send({ type: 'snapshot', snapshot: snapshot() }), 1000);
    }
} catch (error) {
    console.error('Failed to start bridge:', error);
    process.exit(1);
}
