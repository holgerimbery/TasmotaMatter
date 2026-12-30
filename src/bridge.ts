
import { Endpoint, ServerNode } from '@matter/node';
import { OnOffLightDevice, OnOffLightRequirements } from '@matter/node/devices/on-off-light';
import { AggregatorEndpoint } from '@matter/node/endpoints/aggregator';
import { BridgedDeviceBasicInformationServer } from '@matter/node/behaviors/bridged-device-basic-information';
import { TasmotaManager, TasmotaDevice } from './tasmota.js';
import { TasmotaMqttClient } from './mqtt.js';

export class TasmotaBridge {
    private server: ServerNode | undefined;
    private aggregator: Endpoint<typeof AggregatorEndpoint> | undefined;

    constructor() { }

    async start() {
        // Initialize Matter configuration
        this.server = await ServerNode.create({
            id: 'tasmota-bridge',
            network: {
                port: 5540,
            },
            productDescription: {
                name: 'Tasmota Matter Bridge',
                deviceType: 0x000e, // Aggregator
            },
            basicInformation: {
                vendorName: 'Antigravity',
                vendorId: 0xFFF1,
                productName: 'Tasmota Bridge',
                productId: 0x8000,
                serialNumber: '12345678',
            },
        });

        this.aggregator = new Endpoint(AggregatorEndpoint, { id: 'tasmota-devices' });
        await this.server.add(this.aggregator);

        const mqttClient = new TasmotaMqttClient();
        const manager = new TasmotaManager(mqttClient);

        manager.on('device', (device: TasmotaDevice) => {
            this.addDeviceToBridge(device).catch(err => {
                console.error(`Failed to add device ${device.config.id}:`, err);
            });
        });

        await this.server.start();
        console.log('Matter Bridge Server started');
    }

    private async addDeviceToBridge(tasmotaDevice: TasmotaDevice) {
        if (!this.aggregator) throw new Error('Matter aggregator is not initialized');

        console.log(`Adding device to bridge: ${tasmotaDevice.config.friendlyName}`);

        const endpoint = createTasmotaEndpoint(tasmotaDevice);
        await this.aggregator.add(endpoint);
        let pending = Promise.resolve();
        const update = (onOff: boolean) => {
            pending = pending.then(() => endpoint.set({ onOff: { onOff } })).catch(error => {
                console.error(`Failed to update Matter state for ${tasmotaDevice.config.id}:`, error);
            });
        };
        tasmotaDevice.on('power', update);
        if (tasmotaDevice.onOff !== undefined) update(tasmotaDevice.onOff);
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

    return new Endpoint(OnOffLightDevice.with(TasmotaOnOffServer, TasmotaIdentifyServer, BridgedDeviceBasicInformationServer), {
        id: device.config.id,
        bridgedDeviceBasicInformation: {
            nodeLabel: device.config.friendlyName.slice(0, 32).replace(/[\uD800-\uDBFF]$/, ''),
            reachable: true,
        },
    });
}
