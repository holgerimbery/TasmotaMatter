import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import { DeviceConfigStore } from './config.js';
import { BridgeRuntime } from './runtime.js';

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const MAGIC = Buffer.from('TMBACK01');
export const MAX_ARCHIVE = 16 * 1024 * 1024;
const MAX_EXPANDED = 64 * 1024 * 1024;
const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8')) as {
    packages?: Record<string, { version?: string }>;
};
const MATTER_VERSION = lock.packages?.['node_modules/@matter/nodejs']?.version;
if (!MATTER_VERSION) throw new Error('Locked Matter version is unavailable.');
interface Archive {
    format: 'tasmotamatter'; version: 1; appVersion: string; matterVersion: string; createdAt: string;
    files: { path: string; data: string }[];
}
interface Journal { phase: 'applying' | 'applied'; hadMatter: boolean; hadConfig: boolean }
const exists = async (path: string) => {
    try { await lstat(path); return true; } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
    }
};
async function keyFor(passphrase: string, salt: Buffer) {
    if (typeof passphrase !== 'string' || passphrase.length < 12 || passphrase.length > 128) {
        throw new Error('Use a backup passphrase between 12 and 128 characters.');
    }
    return new Promise<Buffer>((resolve, reject) => scrypt(passphrase, salt, 32, (error, key) =>
        error ? reject(error) : resolve(key)));
}

export async function encodeArchive(archive: Archive, passphrase: string) {
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = await keyFor(passphrase, salt);
    const plain = Buffer.from(JSON.stringify(archive));
    if (plain.length > MAX_EXPANDED) throw new Error('Backup exceeds the expanded size limit.');
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(MAGIC);
    const data = Buffer.concat([cipher.update(await compress(plain)), cipher.final()]);
    key.fill(0);
    const result = Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), data]);
    if (result.length > MAX_ARCHIVE) throw new Error('Backup exceeds the archive size limit.');
    return result;
}

export async function decodeArchive(data: Buffer, passphrase: string, appVersion: string): Promise<Archive> {
    if (data.length < 53 || data.length > MAX_ARCHIVE || !data.subarray(0, 8).equals(MAGIC)) {
        throw new Error('Invalid or oversized backup archive.');
    }
    const key = await keyFor(passphrase, data.subarray(8, 24));
    let compressed: Buffer;
    try {
        const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(24, 36));
        cipher.setAAD(MAGIC);
        cipher.setAuthTag(data.subarray(36, 52));
        compressed = Buffer.concat([cipher.update(data.subarray(52)), cipher.final()]);
    } catch {
        throw new Error('Incorrect passphrase or damaged archive.');
    } finally { key.fill(0); }
    let archive: unknown;
    try { archive = JSON.parse((await decompress(compressed, { maxOutputLength: MAX_EXPANDED })).toString()); }
    catch { throw new Error('Invalid or oversized backup contents.'); }
    if (!archive || typeof archive !== 'object') throw new Error('Invalid archive metadata.');
    const a = archive as Partial<Archive>;
    if (a.format !== 'tasmotamatter' || a.version !== 1 || a.appVersion !== appVersion || a.matterVersion !== MATTER_VERSION ||
        typeof a.createdAt !== 'string' || !Number.isFinite(Date.parse(a.createdAt)) ||
        !Array.isArray(a.files) || !a.files.length || a.files.length > 4096) {
        throw new Error('Unsupported backup format or application/Matter version. Restore using the source application version.');
    }
    const paths = new Set<string>();
    for (const file of a.files) {
        if (!file || typeof file.path !== 'string' || file.path.length > 1024 || typeof file.data !== 'string' ||
            (file.path !== 'devices.json' && !file.path.startsWith('matter/')) ||
            file.path.split('/').some(part => !part || part === '.' || part === '..') ||
            /[\\:\x00-\x1f\x7f]/.test(file.path) || paths.has(file.path) ||
            !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.data)) {
            throw new Error('Unsafe or duplicate archive entry.');
        }
        paths.add(file.path);
    }
    if (!paths.has('devices.json') || ![...paths].some(path => path.startsWith('matter/'))) {
        throw new Error('Backup must contain device configuration and Matter state.');
    }
    const store = new DeviceConfigStore();
    store.parse(Buffer.from(a.files.find(file => file.path === 'devices.json')!.data, 'base64').toString('utf8'));
    return a as Archive;
}

export class BackupService {
    busy = false;
    private version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version as string;
    constructor(readonly runtime: BridgeRuntime, readonly configPath = resolve(process.env.DEVICES_FILE || 'config/devices.json')) { }

    get state() {
        return { phase: this.runtime.phase, busy: this.busy, error: this.runtime.error, stopped: this.runtime.stopped };
    }
    get marker() { return this.configPath + '.maintenance'; }
    async isMaintenance() { return exists(this.marker); }
    async stop() {
        await mkdir(dirname(this.marker), { recursive: true });
        await writeFile(this.marker, 'maintenance\n', { mode: 0o600 });
        if (this.runtime.phase === 'failed') await this.runtime.start(true);
        else await this.runtime.stop();
    }
    async start() {
        await this.runtime.start();
        await rm(this.marker, { force: true });
    }
    async exclusive<T>(action: () => Promise<T>): Promise<T> {
        if (this.busy) throw new Error('A maintenance operation is already in progress.');
        this.busy = true;
        try { return await action(); } finally { this.busy = false; }
    }
    private paths() {
        if (!this.runtime.storagePath) throw new Error('Matter storage path is not yet available.');
        const matter = resolve(this.runtime.storagePath);
        const config = this.configPath;
        const within = (a: string, b: string) => a === b || b.startsWith(a + sep);
        if (within(matter, config) || within(dirname(config), matter)) {
            throw new Error('Matter state and device configuration must use separate directories.');
        }
        return { matter, config, stage: matter + '.restore', old: matter + '.rollback',
            stagedConfig: config + '.restore', oldConfig: config + '.rollback', journal: config + '.restore-journal' };
    }
    private assertStopped() {
        if (!this.runtime.stopped) throw new Error('Stop the bridge cleanly before backup or restore.');
    }
    async backup(passphrase: string) {
        this.assertStopped();
        const { matter, config } = this.paths();
        const files: Archive['files'] = [];
        let total = 0;
        const add = async (path: string, name: string) => {
            const info = await lstat(path);
            if (!info.isFile() || info.isSymbolicLink()) throw new Error('Backup accepts regular files only.');
            total += info.size;
            if (total > MAX_EXPANDED / 2 || files.length >= 4096) throw new Error('Backup is too large.');
            files.push({ path: name, data: (await readFile(path)).toString('base64') });
        };
        const walk = async (directory: string) => {
            const info = await lstat(directory);
            if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe Matter storage directory.');
            for (const entry of await readdir(directory, { withFileTypes: true })) {
                const path = join(directory, entry.name);
                if (entry.isDirectory()) await walk(path);
                else await add(path, 'matter/' + relative(matter, path).split(sep).join('/'));
            }
        };
        await walk(matter);
        await add(config, 'devices.json');
        const archive: Archive = { format: 'tasmotamatter', version: 1, appVersion: this.version,
            matterVersion: MATTER_VERSION!, createdAt: new Date().toISOString(), files };
        const result = await encodeArchive(archive, passphrase);
        await decodeArchive(result, passphrase, this.version);
        return result;
    }
    async inspect(data: Buffer, passphrase: string) {
        this.assertStopped();
        const archive = await decodeArchive(data, passphrase, this.version);
        return { appVersion: archive.appVersion, matterVersion: archive.matterVersion,
            createdAt: archive.createdAt, matterFiles: archive.files.length - 1 };
    }
    async restore(data: Buffer, passphrase: string) {
        this.assertStopped();
        const archive = await decodeArchive(data, passphrase, this.version);
        const p = this.paths();
        if (await exists(p.journal) || await exists(p.old) || await exists(p.oldConfig)) {
            throw new Error('A rollback copy exists. Roll it back or explicitly discard it before another restore.');
        }
        await this.removeStages();
        try {
            await mkdir(p.stage, { recursive: true, mode: 0o700 });
            for (const file of archive.files) {
                const target = file.path === 'devices.json' ? p.stagedConfig : join(p.stage, file.path.slice(7));
                await mkdir(dirname(target), { recursive: true, mode: 0o700 });
                await writeFile(target, Buffer.from(file.data, 'base64'), { flag: 'wx', mode: 0o600 });
            }
            const journal: Journal = { phase: 'applying', hadMatter: await exists(p.matter), hadConfig: await exists(p.config) };
            await writeFile(p.journal, JSON.stringify(journal), { flag: 'wx', mode: 0o600 });
            if (journal.hadMatter) await rename(p.matter, p.old);
            if (journal.hadConfig) await rename(p.config, p.oldConfig);
            await rename(p.stage, p.matter);
            await rename(p.stagedConfig, p.config);
            await writeFile(p.journal + '.tmp', JSON.stringify({ ...journal, phase: 'applied' }), { mode: 0o600 });
            await rename(p.journal + '.tmp', p.journal);
        } catch (error) {
            console.error('Restore failed; attempting rollback:', error);
            if (await exists(p.journal)) await this.rollback();
            throw error;
        } finally { await this.removeStages(); }
    }
    async recover() {
        const p = this.paths();
        if (!await exists(p.journal)) return;
        const journal = await this.journal();
        if (journal.phase === 'applying') {
            console.warn('Recovering an interrupted restore before starting the bridge.');
            await this.rollback(false);
        }
    }
    private async journal(): Promise<Journal> {
        const value: unknown = JSON.parse(await readFile(this.paths().journal, 'utf8'));
        if (!value || typeof value !== 'object' || !('phase' in value) ||
            !['applying', 'applied'].includes(String(value.phase)) ||
            !('hadMatter' in value) || typeof value.hadMatter !== 'boolean' ||
            !('hadConfig' in value) || typeof value.hadConfig !== 'boolean') throw new Error('Invalid restore journal; manual recovery required.');
        return value as Journal;
    }
    async rollback(check = true) {
        if (check) this.assertStopped();
        const p = this.paths();
        const journal = await this.journal();
        for (const [current, old, had] of [
            [p.matter, p.old, journal.hadMatter], [p.config, p.oldConfig, journal.hadConfig],
        ] as const) {
            if (await exists(old)) {
                await rm(current, { recursive: true, force: true });
                await rename(old, current);
            } else if (!had) await rm(current, { recursive: true, force: true });
        }
        await rm(p.journal);
        await this.removeStages();
    }
    async discardRollback() {
        this.assertStopped();
        const p = this.paths();
        if ((await this.journal()).phase !== 'applied') throw new Error('Recover the interrupted restore first.');
        await rm(p.old, { recursive: true, force: true });
        await rm(p.oldConfig, { force: true });
        await rm(p.journal);
    }
    private async removeStages() {
        const p = this.paths();
        await rm(p.stage, { recursive: true, force: true });
        await rm(p.stagedConfig, { force: true });
    }
}
