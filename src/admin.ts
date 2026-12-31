import { request } from 'node:http';
import { isIP } from 'node:net';

export interface LanDevice {
    id: string;
    ip: string;
    name: string;
    deviceName: string;
    version: string;
    seenAt: string;
}

function object(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : undefined;
}

export function normalizeMac(value: string) {
    const id = value.replace(/[:-]/g, '').toUpperCase();
    return /^[0-9A-F]{12}$/.test(id) ? id : undefined;
}

export function scanAddresses(cidr: string): string[] {
    const match = /^(\d{1,3}(?:\.\d{1,3}){3})\/(2[4-9]|30)$/.exec(cidr);
    if (!match || isIP(match[1]) !== 4) throw new Error('Use a private IPv4 subnet between /24 and /30.');
    const octets = match[1].split('.').map(Number);
    const privateAddress = octets[0] === 10 || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
        (octets[0] === 192 && octets[1] === 168);
    if (!privateAddress) throw new Error('Only private IPv4 subnets are allowed.');
    const ip = (((octets[0] * 0x1000000) + (octets[1] << 16) + (octets[2] << 8) + octets[3]) >>> 0);
    const count = 2 ** (32 - Number(match[2]));
    const network = Math.floor(ip / count) * count;
    const addresses: string[] = [];
    for (let i = 1; i < count - 1; i++) {
        const n = network + i;
        addresses.push([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.'));
    }
    return addresses;
}

async function command(ip: string, value: string, signal?: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const req = request({
            hostname: ip, port: 80, method: 'GET', path: `/cm?cmnd=${encodeURIComponent(value)}`,
            timeout: 1500, signal,
        }, response => {
            if (response.statusCode !== 200) {
                response.resume();
                reject(new Error(`Device returned HTTP ${response.statusCode}`));
                return;
            }
            const chunks: Buffer[] = [];
            let size = 0;
            response.on('data', (chunk: Buffer) => {
                size += chunk.length;
                if (size > 128 * 1024) response.destroy(new Error('Device response is too large'));
                else chunks.push(chunk);
            });
            response.on('error', reject);
            response.on('end', () => {
                try {
                    resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
                } catch {
                    reject(new Error('Device returned invalid JSON'));
                }
            });
        });
        const deadline = setTimeout(() => req.destroy(new Error('Device timed out')), 1500);
        req.on('close', () => clearTimeout(deadline));
        req.on('timeout', () => req.destroy(new Error('Device timed out')));
        req.on('error', reject);
        req.end();
    });
}

async function inspect(ip: string, signal?: AbortSignal): Promise<LanDevice> {
    return parseStatus(ip, await command(ip, 'Status 0', signal));
}

export function parseStatus(ip: string, value: unknown): LanDevice {
    const response = object(value);
    const network = object(response?.StatusNET);
    const firmware = object(response?.StatusFWR);
    const status = object(response?.Status);
    const id = typeof network?.Mac === 'string' ? normalizeMac(network.Mac) : undefined;
    const names = status?.FriendlyName;
    if (!id || typeof firmware?.Version !== 'string' || !Array.isArray(names) ||
        typeof names[0] !== 'string' || !names[0] || typeof status?.DeviceName !== 'string') {
        throw new Error('Not a recognized Tasmota status response');
    }
    return { id, ip, name: names[0], deviceName: status.DeviceName, version: firmware.Version, seenAt: new Date().toISOString() };
}

export class AdminInventory {
    private devices = new Map<string, LanDevice>();
    private scanning = false;

    constructor(
        private readonly probe = inspect,
        private readonly sendCommand = command,
    ) {}

    get list(): LanDevice[] {
        return [...this.devices.values()].map(device => ({ ...device }));
    }

    async scan(cidr: string, signal?: AbortSignal) {
        const addresses = scanAddresses(cidr);
        if (this.scanning) throw new Error('A scan is already running.');
        this.scanning = true;
        try {
            let next = 0;
            let unreachable = 0;
            const found: LanDevice[] = [];
            const worker = async () => {
                while (next < addresses.length && !signal?.aborted) {
                    const ip = addresses[next++];
                    try {
                        const device = await this.probe(ip, signal);
                        this.devices.set(device.id, device);
                        found.push(device);
                    } catch {
                        unreachable++;
                    }
                }
            };
            await Promise.all(Array.from({ length: 16 }, worker));
            if (signal?.aborted) throw new Error('Scan cancelled.');
            return { found, unreachable, scanned: addresses.length };
        } finally {
            this.scanning = false;
        }
    }

    async rename(id: string, name: string, expectedName: string, expectedDeviceName: string) {
        const device = this.devices.get(id);
        if (!device || Date.now() - Date.parse(device.seenAt) > 5 * 60 * 1000) {
            throw new Error('Scan the device again before changing its name.');
        }
        const current = await this.probe(device.ip);
        if (current.id !== id) throw new Error('The IP address now belongs to a different device. Scan again.');
        if (current.name !== expectedName || current.deviceName !== expectedDeviceName) {
            throw new Error('A device name changed since the scan. Scan again.');
        }
        this.devices.delete(id);
        for (const field of ['FriendlyName1', 'DeviceName'] as const) {
            await this.sendCommand(device.ip, `${field} ${name}`);
            const result = await this.probe(device.ip);
            if (result.id !== id || (field === 'FriendlyName1' ? result.name : result.deviceName) !== name) {
                throw new Error(`${field} was not confirmed. A name may have changed; scan again to check both names.`);
            }
        }
        const updated = await this.probe(device.ip);
        if (updated.id !== id || updated.name !== name || updated.deviceName !== name) {
            throw new Error('Both names could not be verified on the same device. Scan again to check its state.');
        }
        this.devices.set(id, updated);
    }
}
