
import { EventEmitter } from 'events';
import { Endpoint, ServerNode } from '@matter/node';
import { OnOffLightDevice, OnOffLightRequirements } from '@matter/node/devices/on-off-light';
import { DimmableLightDevice, DimmableLightRequirements } from '@matter/node/devices/dimmable-light';
import { OnOffPlugInUnitDevice } from '@matter/node/devices/on-off-plug-in-unit';
import { DeviceConfigStore } from './config.js';
import { AggregatorEndpoint } from '@matter/node/endpoints/aggregator';
import { BridgedDeviceBasicInformationServer } from '@matter/node/behaviors/bridged-device-basic-information';
import { TasmotaManager, TasmotaDevice } from './tasmota.js';
import { TasmotaMqttClient } from './mqtt.js';

export function bridgeOptions() {
    return {
        id: 'tasmota-bridge',
        network: { port: 5540 },
        productDescription: {
            name: 'TasmotaMatter',
            deviceType: 0x000e,
        },
        basicInformation: {
            vendorName: 'Holger Imbery',
            vendorId: 0xFFF1,
            productName: 'TasmotaMatter',
            productId: 0x8000,
            serialNumber: '12345678',
        },
    };
}

/**
 * Resolves once the broker is connected and no discovery message has arrived for `quietMs`,
 * or after `timeoutMs` so that an unreachable broker does not block startup.
 */
export function waitForDiscovery(mqtt: EventEmitter, quietMs = 3000, timeoutMs = 60000, signal?: AbortSignal) {
    return new Promise<void>(resolve => {
        let quiet: NodeJS.Timeout | undefined;
        const restart = () => {
            clearTimeout(quiet);
            quiet = setTimeout(done, quietMs);
        };
        const onMessage = (topic: string) => {
            if (quiet && topic.startsWith('tasmota/discovery/')) restart();
        };
        const done = () => {
            clearTimeout(quiet);
            clearTimeout(limit);
            mqtt.off('connected', restart);
            mqtt.off('message', onMessage);
            signal?.removeEventListener('abort', done);
            resolve();
        };
        const limit = setTimeout(() => {
            console.warn('MQTT discovery did not complete in time; devices may appear late');
            done();
        }, timeoutMs);
        mqtt.on('connected', restart);
        mqtt.on('message', onMessage);
        signal?.addEventListener('abort', done, { once: true });
        if (signal?.aborted) done();
    });
}

export class TasmotaBridge {
    private stopping = false;
    private operations = new Set<Promise<unknown>>();
    private shutdown = new AbortController();
    private server: ServerNode | undefined;
    private aggregator: Endpoint<typeof AggregatorEndpoint> | undefined;
    private mqttClient: TasmotaMqttClient | undefined;
    private manager: TasmotaManager | undefined;

    get discoveries() {
        return this.manager?.discoveries ?? [];
    }

    async setDevicePower(id: string, expected: boolean, on: boolean) {
        if (!this.manager) throw new Error('Device manager is unavailable.');
        await this.manager.setPower(id, expected, on);
    }

    get status() {
        const options = bridgeOptions();
        return {
            name: options.productDescription.name,
            vendor: options.basicInformation.vendorName,
            matterPort: options.network.port,
            mqttConnected: this.mqttClient?.connected ?? false,
            uptimeSeconds: Math.floor(process.uptime()),
        };
    }

    get pairingCode() {
        return this.server?.state.commissioning.pairingCodes.manualPairingCode;
    }

    get qrPairingCode() {
        return this.server?.state.commissioning.pairingCodes.qrPairingCode;
    }

    constructor() { }

    prepareStop() {
        this.stopping = true;
        this.shutdown.abort();
    }

    async stop() {
        this.prepareStop();
        await this.mqttClient?.close();
        await Promise.all([...this.operations]);
        await this.server?.close();
    }

    async start() {
        const store = new DeviceConfigStore();
        store.load();

        // Initialize Matter configuration
        this.server = await ServerNode.create(bridgeOptions());
        if (this.stopping) return;

        this.aggregator = new Endpoint(AggregatorEndpoint, { id: 'tasmota-devices' });
        await this.server.add(this.aggregator);

        const mqttClient = new TasmotaMqttClient();
        this.mqttClient = mqttClient;
        const manager = new TasmotaManager(mqttClient, store);
        this.manager = manager;

        const adding: Promise<void>[] = [];
        manager.on('device', (device: TasmotaDevice) => {
            if (this.stopping) return;
            const operation = this.addDeviceToBridge(device).then(() => manager.setMatterState(device.config.id, 'exposed')).catch(err => {
                manager.setMatterState(device.config.id, 'failed');
                console.error(`Failed to add device ${device.config.id}:`, err);
            });
            adding.push(operation);
            this.track(operation);
        });

        // Controllers remove accessories that are missing once the bridge is online,
        // so add the devices known to the broker before starting the Matter server.
        await waitForDiscovery(mqttClient, 3000, 60000, this.shutdown.signal);
        await Promise.all(adding);

        if (this.stopping) return;
        await this.server.start();
        console.log('Matter Bridge Server started');
    }

    private track(operation: Promise<unknown>) {
        this.operations.add(operation);
        void operation.finally(() => this.operations.delete(operation));
    }

    private async addDeviceToBridge(tasmotaDevice: TasmotaDevice) {
        if (!this.aggregator) throw new Error('Matter aggregator is not initialized');

        console.log(`Adding device to bridge: ${tasmotaDevice.config.friendlyName}`);

        const endpoint = createTasmotaEndpoint(tasmotaDevice);
        await this.aggregator.add(endpoint);
        let pending: Promise<unknown> = Promise.resolve();
        const enqueue = (change: () => unknown) => {
            if (this.stopping) return;
            pending = pending.then(change).catch(error => {
                console.error(`Failed to update Matter state for ${tasmotaDevice.config.id}:`, error);
            });
            this.track(pending);
        };
        // A label persisted by an earlier run would otherwise win over a renamed device.
        enqueue(() => endpoint.set({
            bridgedDeviceBasicInformation: { nodeLabel: toNodeLabel(tasmotaDevice.config.friendlyName) },
        }));

        const update = (onOff: boolean) => enqueue(() => endpoint.set({ onOff: { onOff } }));
        tasmotaDevice.on('power', update);
        if (tasmotaDevice.onOff !== undefined) update(tasmotaDevice.onOff);

        if (tasmotaDevice.config.type === 'dimmer') {
            const dimmable = endpoint as unknown as Endpoint<typeof DimmableLightDevice>;
            const updateLevel = (percent: number) => enqueue(() => {
                const level = dimmable.state.levelControl.currentLevel;
                // Keep the controller's exact level if it already matches, and ignore 0 (off).
                if (percent === 0 || (level !== null && toPercent(level) === percent)) return;
                return dimmable.set({ levelControl: { currentLevel: toLevel(percent) } });
            });
            tasmotaDevice.on('dimmer', updateLevel);
            if (tasmotaDevice.dimmer !== undefined) updateLevel(tasmotaDevice.dimmer);
        }
    }
}

export function createTasmotaEndpoint(device: TasmotaDevice) {
    class TasmotaIdentifyServer extends OnOffLightRequirements.IdentifyServer {
        override triggerEffect() {
            throw new Error('Identify effects are not supported for Tasmota devices');
        }
    }

    class TasmotaOnOffServer extends OnOffLightRequirements.OnOffServer {
        override async on() {
            await super.on();
            device.setPower(true);
        }

        override async off() {
            await super.off();
            device.setPower(false);
        }
    }

    class TasmotaLevelControlServer extends DimmableLightRequirements.LevelControlServer {
        override setLevel(...[level, withOnOff, options]: Parameters<
            InstanceType<typeof DimmableLightRequirements.LevelControlServer>['setLevel']
        >) {
            // Tasmota's Dimmer command also switches the light on, so only send it if the light should be on.
            const turnsOff = withOnOff && level <= this.minLevel;
            const on = this.endpoint.stateOf(TasmotaOnOffServer).onOff;
            if (!turnsOff && (withOnOff || on)) device.setDimmer(toPercent(level));
            return super.setLevel(level, withOnOff, options);
        }
    }

    const type = device.config.type ?? 'light';
    // A changed type gets a new endpoint so that controllers rediscover the accessory.
    const options = {
        id: type === 'light' ? device.config.id : `${device.config.id}-${type}`,
        bridgedDeviceBasicInformation: {
            nodeLabel: toNodeLabel(device.config.friendlyName),
            vendorName: 'Tasmota',
            serialNumber: device.config.id,
            reachable: true,
        },
    };
    const behaviors = [TasmotaOnOffServer, TasmotaIdentifyServer, BridgedDeviceBasicInformationServer] as const;

    if (type === 'dimmer') {
        return new Endpoint(DimmableLightDevice.with(...behaviors, TasmotaLevelControlServer), {
            ...options,
            levelControl: { currentLevel: 254, onLevel: null },
        });
    }
    if (type === 'outlet') return new Endpoint(OnOffPlugInUnitDevice.with(...behaviors), options);
    return new Endpoint(OnOffLightDevice.with(...behaviors), options);
}

function toNodeLabel(name: string) {
    return name.slice(0, 32).replace(/[\uD800-\uDBFF]$/, '');
}

/** Matter levels are 1-254, Tasmota dimmer values are percentages. */
function toPercent(level: number) {
    return Math.max(1, Math.round(level * 100 / 254));
}

function toLevel(percent: number) {
    return Math.max(1, Math.round(percent * 254 / 100));
}
