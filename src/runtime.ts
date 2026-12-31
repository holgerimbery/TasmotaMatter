import { ChildProcess, fork } from 'node:child_process';
import { DiscoveryRecord } from './tasmota.js';

export interface RuntimeSnapshot {
    status: { name: string; vendor: string; matterPort: number; mqttConnected: boolean; uptimeSeconds: number };
    discoveries: DiscoveryRecord[];
    pairingCode?: string;
    qrPairingCode?: string;
}

export class BridgeRuntime {
    private child?: ChildProcess;
    private clean = false;
    private requestId = 0;
    private pending = new Map<number, { resolve: (value: void) => void; reject: (error: Error) => void }>();
    phase: 'starting' | 'running' | 'maintenance' | 'failed' = 'maintenance';
    error?: string;
    storagePath?: string;
    beforeStart?: () => Promise<void>;
    snapshot: RuntimeSnapshot = {
        status: { name: 'TasmotaMatter', vendor: 'Holger Imbery', matterPort: 5540, mqttConnected: false, uptimeSeconds: 0 },
        discoveries: [],
    };

    constructor(private worker = new URL('./bridge-worker.js', import.meta.url)) { }

    get stopped() { return this.phase === 'maintenance' && this.clean && !this.child; }

    async start(maintenance = false) {
        if (this.child || this.phase === 'starting') throw new Error('Bridge is already active.');
        this.phase = 'starting';
        this.error = undefined;
        this.clean = false;
        const child = fork(this.worker, [], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'] });
        this.child = child;
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.error = 'Bridge startup timed out. Stop it before trying again.';
                reject(new Error(this.error));
            }, 90000);
            child.on('message', (message: {
                type: string; snapshot?: RuntimeSnapshot; storagePath?: string;
                id?: number; error?: string;
            }) => {
                if (message.storagePath) this.storagePath = message.storagePath;
                if (message.type === 'storage') {
                    void (async () => {
                        await this.beforeStart?.();
                        if (maintenance) {
                            await this.stop();
                            clearTimeout(timer);
                            resolve();
                        } else child.send({ type: 'start' });
                    })().catch(error => {
                        clearTimeout(timer);
                        this.error = (error as Error).message;
                        console.error('Bridge preparation failed:', error);
                        void this.stop().catch(stopError => console.error('Preparation shutdown failed:', stopError));
                        reject(error);
                    });
                }
                if (message.snapshot) this.snapshot = message.snapshot;
                if (message.type === 'ready') {
                    clearTimeout(timer);
                    this.phase = 'running';
                    resolve();
                }
                if (message.type === 'reply' && message.id !== undefined) {
                    const pending = this.pending.get(message.id);
                    this.pending.delete(message.id);
                    if (message.error) pending?.reject(new Error(message.error));
                    else pending?.resolve();
                }
            });
            child.once('error', error => {
                clearTimeout(timer);
                this.phase = 'failed';
                this.error = error.message;
                reject(error);
            });
            child.once('exit', (code, signal) => {
                clearTimeout(timer);
                this.child = undefined;
                this.snapshot = { ...this.snapshot, discoveries: [], pairingCode: undefined, qrPairingCode: undefined,
                    status: { ...this.snapshot.status, mqttConnected: false } };
                const expected = this.phase === 'maintenance' && code === 0;
                this.clean = expected;
                if (!expected) {
                    this.phase = 'failed';
                    this.error = `Bridge exited (${signal ?? code}). Check logs; restart before making a backup.`;
                    console.error(this.error);
                }
                for (const pending of this.pending.values()) pending.reject(new Error('Bridge disconnected.'));
                this.pending.clear();
                if (!expected || !maintenance) reject(new Error(this.error ?? 'Bridge stopped before startup completed.'));
            });
        });
    }

    async stop() {
        const child = this.child;
        if (!child) {
            if (!this.stopped) throw new Error('No clean shutdown is available. Start the bridge and stop it again.');
            return;
        }
        this.phase = 'maintenance';
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Shutdown timed out; backup and restore remain blocked.')), 30000);
            child.once('exit', code => {
                clearTimeout(timer);
                if (code === 0 && this.clean) resolve();
                else reject(new Error('Bridge did not shut down cleanly.'));
            });
            child.send({ type: 'stop' }, error => {
                if (error) { clearTimeout(timer); reject(error); }
            });
        });
    }

    async setDevicePower(id: string, expected: boolean, on: boolean) {
        if (this.phase !== 'running' || !this.child) throw new Error('Bridge is not running.');
        const requestId = ++this.requestId;
        const child = this.child;
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(requestId);
                reject(new Error('Power request timed out.'));
            }, 15000);
            this.pending.set(requestId, {
                resolve: () => { clearTimeout(timer); resolve(); },
                reject: error => { clearTimeout(timer); reject(error); },
            });
            child.send({ type: 'power', requestId, id, expected, on }, error => {
                if (error) this.pending.get(requestId)?.reject(error);
            });
        });
    }
}
