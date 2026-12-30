import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname } from 'path';

export const DEVICE_TYPES = ['light', 'dimmer', 'outlet'] as const;
export type DeviceType = typeof DEVICE_TYPES[number];

export interface DeviceSettings {
    name?: string;
    type?: DeviceType;
    exclude?: boolean;
}

interface DevicesFile {
    devices: Record<string, DeviceSettings>;
}

const normalizeId = (id: string) => id.replace(/[:-]/g, '').toUpperCase();
const isObject = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value);

export class DeviceConfigStore {
    constructor(readonly path: string = process.env.DEVICES_FILE || 'config/devices.json') { }

    /** Validates the file, creating an empty one if it does not exist. */
    load() {
        if (this.read()) return;
        try {
            this.write({ devices: {} });
        } catch (error) {
            console.error(`Cannot create ${this.path}; discovered devices will not be saved:`, error);
        }
    }

    /**
     * Returns the settings for a device. Unknown devices are appended to the file;
     * existing entries are never modified. The file is re-read so manual edits are kept.
     */
    resolve(id: string, defaultName: string): Required<DeviceSettings> {
        const data = this.read() ?? { devices: {} };
        const key = Object.keys(data.devices).find(entry => normalizeId(entry) === normalizeId(id));
        let settings = key === undefined ? undefined : data.devices[key];
        if (!settings) {
            settings = { name: defaultName, type: 'light', exclude: false };
            data.devices[id] = settings;
            try {
                this.write(data);
                console.log(`Added ${defaultName} (${id}) to ${this.path}`);
            } catch (error) {
                console.error(`Failed to add ${id} to ${this.path}:`, error);
            }
        }
        return {
            name: settings.name ?? defaultName,
            type: settings.type ?? 'light',
            exclude: settings.exclude ?? false,
        };
    }

    read(): DevicesFile | undefined {
        let text: string;
        try {
            text = readFileSync(this.path, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
            throw error;
        }

        return this.parse(text);
    }

    parse(text: string): DevicesFile {
        const fail = (reason: string): never => {
            throw new Error(`Invalid device configuration ${this.path}: ${reason}`);
        };
        let data: unknown;
        try {
            data = JSON.parse(text);
        } catch (error) {
            fail((error as Error).message);
        }
        if (!isObject(data) || !isObject(data.devices)) return fail('expected {"devices": {...}}');

        const ids = new Set<string>();
        for (const [id, entry] of Object.entries(data.devices)) {
            if (ids.has(normalizeId(id))) fail(`duplicate device ${id}`);
            ids.add(normalizeId(id));
            if (!isObject(entry)) return fail(`${id} must be an object`);
            const unknown = Object.keys(entry).find(field => !['name', 'type', 'exclude'].includes(field));
            if (unknown) fail(`${id} has unknown property "${unknown}"`);
            if (entry.name !== undefined && (typeof entry.name !== 'string' || !entry.name.trim())) {
                fail(`${id}.name must be a non-empty string`);
            }
            if (entry.type !== undefined && !DEVICE_TYPES.includes(entry.type as DeviceType)) {
                fail(`${id}.type must be one of ${DEVICE_TYPES.join(', ')}`);
            }
            if (entry.exclude !== undefined && typeof entry.exclude !== 'boolean') {
                fail(`${id}.exclude must be true or false`);
            }
        }
        return data as unknown as DevicesFile;
    }

    write(data: DevicesFile) {
        mkdirSync(dirname(this.path), { recursive: true });
        const temporary = `${this.path}.tmp`;
        writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`);
        renameSync(temporary, this.path);
    }
}
