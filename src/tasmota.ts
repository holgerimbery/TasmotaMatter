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
    availability: 'online' | 'offline' | 'unknown';
    power?: boolean;
    controllable: boolean;
    matter: 'excluded' | 'pending' | 'exposed' | 'failed';
    appliedName?: string;
    appliedType?: DeviceType;
    appliedExclude?: boolean;
}

function topicFor(fullTopic: string, topic: string, prefix: string): string {
    const result = fullTopic.replace(/%prefix%/g, () => prefix).replace(/%topic%/g, () => topic);
    return result.endsWith('/') ? result : `${result}/`;
}

interface Availability {
    topic: string;
    online: string;
    offline: string;
    state: DiscoveryRecord['availability'];
    controlSignature: string;
}

function controlSignature(topic: string, fullTopic: string, prefixes: string[], powerStates: string[]) {
    return JSON.stringify([topic, fullTopic, prefixes, powerStates]);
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
        return topicFor(this.config.fullTopic, this.config.topic, prefix);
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

    async setPowerFromAdmin(on: boolean) {
        this.onOff = undefined;
        await this.mqtt.publishConfirmed(`${this.topicFor(this.config.prefixes[0])}Power`, on ? 'ON' : 'OFF');
    }

    requestPower() {
        this.mqtt.publish(`${this.topicFor(this.config.prefixes[0])}Power`, '');
    }
}

export class TasmotaManager extends EventEmitter {
    private devices = new Map<string, TasmotaDevice>();

    private excluded = new Set<string>();

    private inventory = new Map<string, DiscoveryRecord>();

    private availability = new Map<string, Availability>();

    get discoveries(): DiscoveryRecord[] {
        return [...this.inventory.values()].map(record => {
            const entry = this.availability.get(record.id);
            const shared = entry && [...this.availability.values()].filter(item => item.topic === entry.topic).length > 1;
            const availability = entry && !shared ? entry.state : 'unknown';
            const device = this.devices.get(record.id);
            const matching = device && entry?.controlSignature === controlSignature(device.config.topic, device.config.fullTopic,
                device.config.prefixes, device.config.powerStates);
            const commandTopic = device && `${topicFor(device.config.fullTopic, device.config.topic, device.config.prefixes[0])}Power`;
            const sharedCommand = commandTopic && [...this.devices.values()].filter(item =>
                `${topicFor(item.config.fullTopic, item.config.topic, item.config.prefixes[0])}Power` === commandTopic).length > 1;
            const power = availability === 'online' && matching && !sharedCommand && commandTopic &&
                !/[+#\x00]/.test(commandTopic) ? device?.onOff : undefined;
            return { ...record, availability, power, controllable: power !== undefined };
        });
    }

    async setPower(id: string, expected: boolean, on: boolean) {
        const records = this.discoveries.filter(item => item.id.replace(/[:-]/g, '').toUpperCase() === id);
        const record = records.length === 1 ? records[0] : undefined;
        const device = record && this.devices.get(record.id);
        if (!this.mqtt.connected || !record?.controllable || !device || record.power !== expected || on === expected) {
            throw new Error('Power state is unavailable or changed. Refresh and try again.');
        }
        await device.setPowerFromAdmin(on);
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
                const matches = [...this.availability.values()].filter(entry => entry.topic === topic);
                for (const entry of matches) {
                    const previous = entry.state;
                    entry.state = matches.length !== 1 ? 'unknown' :
                        message === entry.online ? 'online' : message === entry.offline ? 'offline' : 'unknown';
                    if (entry.state === 'online' && previous !== 'online') {
                        const id = [...this.availability].find(([, candidate]) => candidate === entry)?.[0];
                        const device = id && this.devices.get(id);
                        if (device) {
                            device.onOff = undefined;
                            device.requestPower();
                        }
                    }
                }
                for (const [id, entry] of this.availability) {
                    if (entry.topic === topic && entry.state !== 'online') {
                        const device = this.devices.get(id);
                        if (device) device.onOff = undefined;
                    }
                }
                for (const device of this.devices.values()) device.handleMessage(topic, message);
            }
        });
        this.mqtt.on('disconnected', () => {
            for (const entry of this.availability.values()) entry.state = 'unknown';
            for (const device of this.devices.values()) device.onOff = undefined;
        });
        this.mqtt.on('connected', () => {
            for (const topic of new Set([...this.availability.values()].map(entry => entry.topic))) {
                this.mqtt.subscribe(topic);
            }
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
        const prefixes = Array.isArray(value.tp) && value.tp.length >= 3 &&
            value.tp.slice(0, 3).every((part: unknown) => typeof part === 'string' && part)
            ? value.tp.slice(0, 3) as [string, string, string] : ['cmnd', 'stat', 'tele'] as [string, string, string];
        const powerStates = Array.isArray(value.state) && value.state.length >= 2 &&
            value.state.slice(0, 2).every((part: unknown) => typeof part === 'string' && part)
            ? value.state.slice(0, 2) as [string, string] : ['OFF', 'ON'] as [string, string];
        const signature = controlSignature(value.t, value.ft, prefixes, powerStates);
        const lwt = `${topicFor(value.ft, value.t, prefixes[2])}LWT`;
        const online = value.onln === undefined ? 'Online' : value.onln;
        const offline = value.ofln === undefined ? 'Offline' : value.ofln;
        const old = this.availability.get(value.mac);
        if (typeof online !== 'string' || !online || typeof offline !== 'string' || !offline ||
            online === offline || /[+#\x00]/.test(lwt)) {
            this.availability.delete(value.mac);
        } else if (!old || old.topic !== lwt || old.online !== online || old.offline !== offline || old.controlSignature !== signature) {
            this.availability.set(value.mac, { topic: lwt, online, offline, state: 'unknown', controlSignature: signature });
            const existing = this.devices.get(value.mac);
            if (existing) existing.onOff = undefined;
            for (const entry of this.availability.values()) if (entry.topic === lwt) entry.state = 'unknown';
            this.mqtt.subscribe(lwt);
        }
        if (old && old.topic !== this.availability.get(value.mac)?.topic) {
            const remaining = [...this.availability.values()].filter(entry => entry.topic === old.topic);
            if (!remaining.length) this.mqtt.unsubscribe(old.topic);
            else {
                for (const entry of remaining) entry.state = 'unknown';
                this.mqtt.subscribe(old.topic);
            }
        }
        const previous = this.inventory.get(value.mac);
        this.inventory.set(value.mac, {
            id: value.mac, name: friendlyName,
            ip: typeof value.ip === 'string' ? value.ip : '',
            availability: 'unknown',
            controllable: false,
            matter: previous?.matter ?? 'pending',
            appliedName: previous?.appliedName, appliedType: previous?.appliedType,
            appliedExclude: previous?.appliedExclude,
        });
        if (this.devices.has(value.mac) || this.excluded.has(value.mac)) return;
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
        }
        const config: TasmotaDeviceConfig = {
            id: value.mac, friendlyName: settings.name, topic: value.t, fullTopic: value.ft,
            ip: typeof value.ip === 'string' ? value.ip : '',
            features: ['switch'], type: settings.type, prefixes, powerStates,
        };
        console.log(`Discovered Tasmota device: ${settings.name} (${value.mac}) as ${settings.type}`);
        const device = new TasmotaDevice(config, this.mqtt);
        this.devices.set(value.mac, device);
        if (!settings.exclude) this.emit('device', device);
    }
}
