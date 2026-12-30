import { EventEmitter } from 'events';
import { TasmotaMqttClient } from './mqtt.js';
import { DeviceConfigStore, DeviceSettings, DeviceType } from './config.js';

export interface TasmotaDeviceConfig {
    id: string;
    friendlyName: string;
    topic: string;
    fullTopic: string;
    ip: string;
    features: string[];
    type: DeviceType;
    prefixes: [string, string, string];
    powerStates: [string, string];
}

export interface DiscoveryRecord {
    id: string;
    name: string;
    ip: string;
    matter: 'excluded' | 'pending' | 'exposed' | 'failed';
    appliedName?: string;
    appliedType?: DeviceType;
    appliedExclude?: boolean;
}

export class TasmotaDevice extends EventEmitter {
    public onOff: boolean | undefined;
    /** Brightness in percent, as reported by Tasmota. */
    public dimmer: number | undefined;

    constructor(
        public config: TasmotaDeviceConfig,
        private mqtt: TasmotaMqttClient
    ) {
        super();
        this.subscribeToState();
    }

    subscribeToState() {
        this.mqtt.subscribe(`${this.topicFor(this.config.prefixes[2])}STATE`);
        this.mqtt.subscribe(`${this.topicFor(this.config.prefixes[1])}#`, () => {
            this.mqtt.publish(`${this.topicFor(this.config.prefixes[0])}Power`, '');
            if (this.config.type === 'dimmer') {
                this.mqtt.publish(`${this.topicFor(this.config.prefixes[0])}Dimmer`, '');
            }
        });
    }

    handleMessage(topic: string, message: string) {
        const status = this.topicFor(this.config.prefixes[1]);
        const telemetry = this.topicFor(this.config.prefixes[2]);
        if (topic === `${status}POWER` || topic === `${status}POWER1`) {
            this.updatePower(message);
        } else if (topic === `${status}RESULT` || topic === `${telemetry}STATE`) {
            try {
                const data: unknown = JSON.parse(message);
                if (data && typeof data === 'object') {
                    const values = data as Record<string, unknown>;
                    this.updatePower(values.POWER ?? values.POWER1);
                    this.updateDimmer(values.Dimmer);
                }
            } catch (error) {
                console.error(`Invalid Tasmota state on ${topic}:`, error);
            }
        }
    }

    private topicFor(prefix: string): string {
        const topic = this.config.fullTopic.replace(/%prefix%/g, () => prefix)
            .replace(/%topic%/g, () => this.config.topic);
        return topic.endsWith('/') ? topic : `${topic}/`;
    }

    private updatePower(value: unknown) {
        if (typeof value !== 'string') return;
        const normalized = value.toUpperCase();
        const [off, on] = this.config.powerStates;
        if (normalized !== off.toUpperCase() && normalized !== on.toUpperCase()) return;
        const next = normalized === on.toUpperCase();
        if (this.onOff !== next) {
            this.onOff = next;
            this.emit('power', next);
        }
    }

    private updateDimmer(value: unknown) {
        if (typeof value !== 'number' || !(value >= 0 && value <= 100)) return;
        if (this.dimmer !== value) {
            this.dimmer = value;
            this.emit('dimmer', value);
        }
    }

    setDimmer(percent: number) {
        this.dimmer = undefined;
        this.mqtt.publish(`${this.topicFor(this.config.prefixes[0])}Dimmer`, String(percent));
    }

    setPower(on: boolean) {
        this.onOff = undefined;
        this.mqtt.publish(`${this.topicFor(this.config.prefixes[0])}Power`, on ? 'ON' : 'OFF');
    }
}

export class TasmotaManager extends EventEmitter {
    private devices = new Map<string, TasmotaDevice>();

    private excluded = new Set<string>();

    private inventory = new Map<string, DiscoveryRecord>();

    get discoveries(): DiscoveryRecord[] {
        return [...this.inventory.values()].map(record => ({ ...record }));
    }

    setMatterState(id: string, matter: DiscoveryRecord['matter']) {
        const record = this.inventory.get(id);
        if (record) record.matter = matter;
    }

    constructor(private mqtt: TasmotaMqttClient, private store?: DeviceConfigStore) {
        super();
        this.mqtt.on('message', (topic: string, message: string) => {
            if (/^tasmota\/discovery\/[^/]+\/config$/.test(topic)) {
                this.handleDiscovery(topic, message);
            } else {
                for (const device of this.devices.values()) device.handleMessage(topic, message);
            }
        });
        this.mqtt.on('connected', () => {
            for (const device of this.devices.values()) device.subscribeToState();
        });
    }

    private handleDiscovery(topic: string, message: string) {
        // An empty retained payload removes a discovery record, not a device configuration.
        if (!message) return;
        let data: unknown;
        try {
            data = JSON.parse(message);
        } catch (error) {
            console.error(`Invalid discovery JSON on ${topic}:`, error);
            return;
        }
        if (!data || typeof data !== 'object') {
            console.error(`Invalid discovery configuration on ${topic}`);
            return;
        }
        const value = data as Record<string, unknown>;
        if (typeof value.mac !== 'string' || !value.mac || typeof value.t !== 'string' || !value.t ||
            typeof value.ft !== 'string' || !value.ft.includes('%topic%') || !value.ft.includes('%prefix%')) {
            console.error(`Invalid discovery configuration on ${topic}: missing MAC, topic or full topic`);
            return;
        }
        const names = Array.isArray(value.fn) ? value.fn : [];
        const friendlyName = typeof names[0] === 'string' && names[0] ? names[0] :
            typeof value.dn === 'string' && value.dn ? value.dn : value.t;
        const previous = this.inventory.get(value.mac);
        this.inventory.set(value.mac, {
            id: value.mac, name: friendlyName,
            ip: typeof value.ip === 'string' ? value.ip : '',
            matter: previous?.matter ?? 'pending',
            appliedName: previous?.appliedName, appliedType: previous?.appliedType,
            appliedExclude: previous?.appliedExclude,
        });
        if (this.devices.has(value.mac) || this.excluded.has(value.mac)) return;
        const prefixes = Array.isArray(value.tp) && value.tp.length >= 3 &&
            value.tp.slice(0, 3).every((part: unknown) => typeof part === 'string' && part)
            ? value.tp.slice(0, 3) as [string, string, string] : ['cmnd', 'stat', 'tele'] as [string, string, string];
        const powerStates = Array.isArray(value.state) && value.state.length >= 2 &&
            value.state.slice(0, 2).every((part: unknown) => typeof part === 'string' && part)
            ? value.state.slice(0, 2) as [string, string] : ['OFF', 'ON'] as [string, string];
        let settings: Required<DeviceSettings> = { name: friendlyName, type: 'light', exclude: false };
        try {
            settings = this.store?.resolve(value.mac, friendlyName) ?? settings;
        } catch (error) {
            // Never expose a device that might be excluded in an unreadable file.
            console.error(`Skipping ${friendlyName} (${value.mac}):`, error);
            return;
        }
        const record = this.inventory.get(value.mac)!;
        record.appliedName = settings.name;
        record.appliedType = settings.type;
        record.appliedExclude = settings.exclude;
        if (settings.exclude) {
            this.setMatterState(value.mac, 'excluded');
            console.log(`Excluding Tasmota device: ${settings.name} (${value.mac})`);
            this.excluded.add(value.mac);
            return;
        }
        const config: TasmotaDeviceConfig = {
            id: value.mac, friendlyName: settings.name, topic: value.t, fullTopic: value.ft,
            ip: typeof value.ip === 'string' ? value.ip : '',
            features: ['switch'], type: settings.type, prefixes, powerStates,
        };
        console.log(`Discovered Tasmota device: ${settings.name} (${value.mac}) as ${settings.type}`);
        const device = new TasmotaDevice(config, this.mqtt);
        this.devices.set(value.mac, device);
        this.emit('device', device);
    }
}
