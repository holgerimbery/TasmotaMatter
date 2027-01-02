import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import QRCode from 'qrcode';
import { DeviceConfigStore } from './config.js';
import { AdminInventory, normalizeMac } from './admin.js';
import { DiscoveryRecord } from './tasmota.js';
import { BackupService, MAX_ARCHIVE } from './backup.js';
import { PiImageManagement } from './pi-image.js';

interface BridgeStatus {
    name: string;
    vendor: string;
    matterPort: number;
    mqttConnected: boolean;
    uptimeSeconds: number;
}

interface WebOptions {
    host?: string;
    port?: number;
    username?: string;
    password?: string;
    store?: DeviceConfigStore;
    pairingCode?: () => string | undefined;
    qrPairingCode?: () => string | undefined;
    secureCookie?: boolean;
    discoveries?: () => DiscoveryRecord[];
    setDevicePower?: (id: string, expected: boolean, on: boolean) => Promise<void>;
    adminInventory?: AdminInventory;
    maintenance?: BackupService;
    // Only set on the Raspberry Pi image (PI_IMAGE=true); absent everywhere
    // else, which keeps the /pi page and /api/admin/pi routes unregistered.
    piImage?: PiImageManagement;
}

const assets = new Map([
    ['/', ['index.html', 'text/html; charset=utf-8']],
    ['/editor', ['editor.html', 'text/html; charset=utf-8']],
    ['/editor-old', ['editor-old.html', 'text/html; charset=utf-8']],
    ['/editor.js', ['editor.js', 'text/javascript; charset=utf-8']],
    ['/login', ['login.html', 'text/html; charset=utf-8']],
    ['/style.css', ['style.css', 'text/css; charset=utf-8']],
    ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
    ['/maintenance', ['maintenance.html', 'text/html; charset=utf-8']],
    ['/maintenance.js', ['maintenance.js', 'text/javascript; charset=utf-8']],
]);
const MAX_BODY = 1024 * 1024;
const PI_LINK = '<a class="secondary" href="/maintenance">';
const PI_LINK_WITH_PI = '<a class="secondary" href="/pi">Pi management</a>\n        <a class="secondary" href="/maintenance">';

function etag(text: string) {
    return `"${createHash('sha256').update(text).digest('hex')}"`;
}

function equal(left: string, right: string) {
    const a = Buffer.from(left);
    const b = Buffer.from(right);
    return a.length === b.length && timingSafeEqual(a, b);
}

function sameOrigin(req: IncomingMessage) {
    try {
        const origin = new URL(req.headers.origin ?? '');
        return (origin.protocol === 'http:' || origin.protocol === 'https:') &&
            origin.host === req.headers.host;
    } catch {
        return false;
    }
}

function respond(res: ServerResponse, status: number, body: string, type = 'text/plain; charset=utf-8') {
    res.writeHead(status, { 'Content-Type': type });
    res.end(body);
}

async function readBody(req: IncomingMessage, limit = MAX_BODY) {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += bytes.length;
        if (size > limit) return undefined;
        chunks.push(bytes);
    }
    return Buffer.concat(chunks).toString('utf8');
}

export async function startWebServer(status: () => BridgeStatus, options: WebOptions = {}) {
    const metadata: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    if (!metadata || typeof metadata !== 'object' || !('version' in metadata) ||
        typeof metadata.version !== 'string' || !/^[0-9A-Za-z.+-]+$/.test(metadata.version)) {
        throw new Error('Invalid application version in package.json');
    }
    const appVersion = metadata.version;
    const host = options.host ?? process.env.WEB_HOST ?? '0.0.0.0';
    const port = options.port ?? Number(process.env.WEB_PORT || 8080);
    const username = options.username ?? process.env.WEB_USERNAME ?? '';
    const password = options.password ?? process.env.WEB_PASSWORD ?? '';
    const secureCookie = options.secureCookie ?? (process.env.WEB_SECURE_COOKIE === 'true');
    const inventory = options.adminInventory ?? new AdminInventory();
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid WEB_PORT');
    if (!!username !== !!password || username.includes(':')) {
        throw new Error('Set both WEB_USERNAME and WEB_PASSWORD; username must not contain a colon');
    }
    const store = options.store ?? new DeviceConfigStore();
    const pages = new Map(assets);
    if (options.piImage) {
        pages.set('/pi', ['pi.html', 'text/html; charset=utf-8']);
        pages.set('/pi.js', ['pi.js', 'text/javascript; charset=utf-8']);
    }
    const sessions = new Map<string, number>();
    const cookieName = 'tasmota_session';
    const sessionLifetime = 12 * 60 * 60 * 1000;
    const cookieAttributes = `HttpOnly; SameSite=Strict; Path=/${secureCookie ? '; Secure' : ''}`;
    let activeMutations = 0;
    const server = createServer(async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'");
        const path = req.url?.split('?')[0];
        const token = req.headers.cookie?.split(';').map(part => part.trim())
            .find(part => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1) ?? '';
        const expires = sessions.get(token);
        const authenticated = expires !== undefined && expires > Date.now();
        if (expires !== undefined && !authenticated) sessions.delete(token);
        const protectedPath = path?.startsWith('/api/admin/') || path === '/maintenance' || path === '/maintenance.js' ||
            path === '/editor' || path === '/editor-old' || path === '/editor.js' ||
            path === '/pi' || path === '/pi.js' ||
            path === '/api/devices' || path === '/api/pairing' || path === '/api/pairing/qr' ||
            path === '/api/logout';
        if (protectedPath) {
            if (!username || !password) {
                respond(res, 503, 'Device editing is disabled. Configure WEB_USERNAME and WEB_PASSWORD.');
                return;
            }
            if (!authenticated) {
                if ((path === '/editor' || path === '/editor-old' || path === '/maintenance' || path === '/pi') && req.method === 'GET') {
                    res.writeHead(303, { Location: '/login' });
                    res.end();
                    return;
                }
                respond(res, 401, 'Authentication required');
                return;
            }
        }
        const maintenancePath = path?.startsWith('/api/admin/maintenance');
        const mutation = protectedPath && req.method !== 'GET' && !maintenancePath && path !== '/api/logout';
        if (mutation && options.maintenance && (options.maintenance.busy || options.maintenance.runtime.phase !== 'running')) {
            respond(res, 409, 'Bridge maintenance is active. Restart the bridge before changing devices.');
            return;
        }
        if (mutation) activeMutations++;
        try {
            if (maintenancePath) {
                const maintenance = options.maintenance;
                if (!maintenance) { respond(res, 503, 'Maintenance is unavailable.'); return; }
                if (path === '/api/admin/maintenance' && req.method === 'GET') {
                    respond(res, 200, JSON.stringify(maintenance.state), 'application/json; charset=utf-8');
                    return;
                }
                if (req.method !== 'POST') { respond(res, 405, 'Use POST for maintenance operations.'); return; }
                if (!sameOrigin(req) || req.headers['content-type'] !== 'application/json') {
                    respond(res, 403, 'A same-origin JSON request is required.'); return;
                }
                if (!secureCookie || new URL(req.headers.origin!).protocol !== 'https:') {
                    respond(res, 403, 'Maintenance requires HTTPS and WEB_SECURE_COOKIE=true.'); return;
                }
                const text = await readBody(req, Math.ceil(MAX_ARCHIVE * 4 / 3) + 4096);
                if (text === undefined) { respond(res, 413, 'Backup upload is too large.'); return; }
                let input: unknown;
                try { input = JSON.parse(text); } catch { respond(res, 400, 'Invalid maintenance request.'); return; }
                if (!input || typeof input !== 'object') { respond(res, 400, 'Invalid maintenance request.'); return; }
                try {
                    await maintenance.exclusive(async () => {
                        if (activeMutations) throw new Error('Wait for device operations to complete before maintenance.');
                        switch (path) {
                            case '/api/admin/maintenance/stop':
                                await maintenance.stop(); break;
                            case '/api/admin/maintenance/start':
                                await maintenance.start(); break;
                            case '/api/admin/maintenance/backup': {
                                if (!('passphrase' in input) || typeof input.passphrase !== 'string') throw new Error('Provide a backup passphrase.');
                                const archive = await maintenance.backup(input.passphrase);
                                res.writeHead(200, {
                                    'Content-Type': 'application/octet-stream',
                                    'Content-Disposition': 'attachment; filename="tasmotamatter.tmbackup"',
                                });
                                res.end(archive);
                                return;
                            }
                            case '/api/admin/maintenance/inspect':
                            case '/api/admin/maintenance/restore':
                                if ((path.endsWith('/restore') && (!('confirmed' in input) || input.confirmed !== true)) ||
                                    !('archive' in input) || typeof input.archive !== 'string' ||
                                    !('passphrase' in input) || typeof input.passphrase !== 'string' ||
                                    input.archive.length > Math.ceil(MAX_ARCHIVE * 4 / 3)) {
                                    throw new Error('Provide an archive and passphrase; restore requires confirmation.');
                                }
                                if (path.endsWith('/inspect')) {
                                    const info = await maintenance.inspect(Buffer.from(input.archive, 'base64'), input.passphrase);
                                    respond(res, 200, JSON.stringify(info), 'application/json; charset=utf-8');
                                    return;
                                }
                                await maintenance.restore(Buffer.from(input.archive, 'base64'), input.passphrase);
                                break;
                            case '/api/admin/maintenance/rollback':
                            case '/api/admin/maintenance/discard':
                                if (!('confirmed' in input) || input.confirmed !== true) throw new Error('Explicit confirmation is required.');
                                if (path.endsWith('/rollback')) await maintenance.rollback();
                                else await maintenance.discardRollback();
                                break;
                            default: respond(res, 404, 'Unknown maintenance operation.'); return;
                        }
                        respond(res, 200, JSON.stringify(maintenance.state), 'application/json; charset=utf-8');
                    });
                } catch (error) {
                    console.error('Maintenance request failed:', error);
                    respond(res, 409, (error as Error).message);
                }
            } else if (options.piImage && (path === '/api/admin/pi' || path!.startsWith('/api/admin/pi/'))) {
                const pi = options.piImage;
                if (path === '/api/admin/pi' && req.method === 'GET') {
                    try {
                        const state = await pi.state();
                        respond(res, 200, JSON.stringify({ ...state, appVersion }), 'application/json; charset=utf-8');
                    } catch (error) {
                        respond(res, 502, `Pi helper request failed: ${(error as Error).message}`);
                    }
                    return;
                }
                if (req.method !== 'POST') { respond(res, 405, 'Use POST for Pi management operations.'); return; }
                if (!sameOrigin(req) || req.headers['content-type'] !== 'application/json') {
                    respond(res, 403, 'A same-origin JSON request is required.'); return;
                }
                if (!secureCookie || new URL(req.headers.origin!).protocol !== 'https:') {
                    respond(res, 403, 'Pi management requires HTTPS and WEB_SECURE_COOKIE=true.'); return;
                }
                const text = await readBody(req);
                if (text === undefined) { respond(res, 413, 'Request is too large.'); return; }
                let input: Record<string, unknown>;
                try { input = JSON.parse(text); } catch { respond(res, 400, 'Invalid Pi management request.'); return; }
                if (!input || typeof input !== 'object') { respond(res, 400, 'Invalid Pi management request.'); return; }
                const validSecret = (value: unknown, min: number): value is string =>
                    typeof value === 'string' && value.length >= min && value.length <= 256 && !/[\x00-\x1f\x7f;]/.test(value);
                try {
                    let result: Record<string, unknown>;
                    switch (path) {
                        case '/api/admin/pi/ssh': {
                            if (input.action === 'set-password') {
                                if (!validSecret(input.password, 8)) throw new Error('Provide a new SSH password of 8-256 characters.');
                                result = await pi.ssh({ action: 'set-password', password: input.password });
                            } else if (input.action === 'enable' || input.action === 'disable') {
                                result = await pi.ssh({ action: input.action });
                            } else throw new Error('Unknown SSH action.');
                            break;
                        }
                        case '/api/admin/pi/broker': {
                            if (typeof input.enabled !== 'boolean') throw new Error('Provide the broker authentication setting.');
                            result = await pi.brokerAuth(input.enabled);
                            break;
                        }
                        case '/api/admin/pi/mqtt': {
                            if (typeof input.useBundled !== 'boolean') throw new Error('Choose the bundled or an external broker.');
                            let password: string | null | undefined;
                            if (input.password === undefined || input.password === null) password = input.password;
                            else if (typeof input.password === 'string' && input.password.length <= 256 && !/[\x00-\x1f\x7f]/.test(input.password)) password = input.password;
                            else throw new Error('The MQTT password is invalid.');
                            let url: string | undefined;
                            let username = '';
                            if (!input.useBundled) {
                                if (typeof input.url !== 'string') throw new Error('Provide the external broker URL.');
                                try { url = new URL(input.url).toString(); } catch { throw new Error('The broker URL is invalid.'); }
                                const parsed = new URL(url);
                                if (parsed.protocol !== 'mqtt:' && parsed.protocol !== 'mqtts:') throw new Error('The broker URL must start with mqtt:// or mqtts://.');
                                if (input.username !== undefined && input.username !== null) {
                                    if (typeof input.username !== 'string' || input.username.length > 256 || /[\x00-\x1f\x7f]/.test(input.username)) throw new Error('The MQTT username is invalid.');
                                    username = input.username;
                                }
                            }
                            result = await pi.mqtt({ useBundled: input.useBundled, url, username, password });
                            break;
                        }
                        case '/api/admin/pi/restart': {
                            if (input.service !== 'ssh' && input.service !== 'mosquitto' && input.service !== 'app') throw new Error('Unknown service.');
                            result = await pi.restart(String(input.service));
                            break;
                        }
                        case '/api/admin/pi/update': {
                            if (input.check !== undefined && typeof input.check !== 'boolean') throw new Error('The update check flag is invalid.');
                            result = await pi.update(input.check === true);
                            break;
                        }
                        case '/api/admin/pi/image': {
                            if (typeof input.image !== 'string' || input.image.length > 256 ||
                                !/^[a-z0-9]+(?:[._\/-][a-z0-9]+)*(:[A-Za-z0-9][A-Za-z0-9._-]*)?$/i.test(input.image)) {
                                throw new Error('Provide a Docker image reference such as registry.example.com/user/app:tag.');
                            }
                            result = await pi.setImage(input.image);
                            break;
                        }
                        case '/api/admin/pi/autoupdate': {
                            if (typeof input.enabled !== 'boolean') throw new Error('Provide the automatic update setting.');
                            result = await pi.autoUpdate(input.enabled);
                            break;
                        }
                        case '/api/admin/pi/health': {
                            result = await pi.health();
                            break;
                        }
                        case '/api/admin/pi/apt': {
                            if (input.check !== undefined && typeof input.check !== 'boolean') throw new Error('The apt check flag is invalid.');
                            result = await pi.apt(input.check === true);
                            break;
                        }
                        case '/api/admin/pi/containers': {
                            result = await pi.containers();
                            break;
                        }
                        case '/api/admin/pi/container': {
                            const operation = input.action;
                            if (operation !== 'start' && operation !== 'stop' && operation !== 'restart') throw new Error('Unknown container action.');
                            if (typeof input.service !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(input.service)) throw new Error('Unknown container.');
                            result = await pi.containerAction(operation, input.service);
                            break;
                        }
                        case '/api/admin/pi/logs': {
                            if (typeof input.service !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(input.service)) throw new Error('Unknown service.');
                            result = await pi.logs(input.service);
                            break;
                        }
                        default: respond(res, 404, 'Unknown Pi management operation.'); return;
                    }
                    respond(res, 200, JSON.stringify(result), 'application/json; charset=utf-8');
                } catch (error) {
                    respond(res, 409, (error as Error).message);
                }
            } else if (path === '/api/login' && req.method === 'POST') {
                if (!username || !password) {
                    respond(res, 503, 'Device editing is disabled. Configure WEB_USERNAME and WEB_PASSWORD.');
                    return;
                }
                if (!sameOrigin(req) || req.headers['content-type'] !== 'application/json') {
                    respond(res, 403, 'A same-origin JSON request is required');
                    return;
                }
                const text = await readBody(req);
                if (text === undefined) {
                    respond(res, 413, 'Request is too large');
                    return;
                }
                let credentials: unknown;
                try {
                    credentials = JSON.parse(text);
                } catch {
                    respond(res, 400, 'Invalid login request');
                    return;
                }
                if (!credentials || typeof credentials !== 'object' ||
                    !('username' in credentials) || !('password' in credentials) ||
                    typeof credentials.username !== 'string' || typeof credentials.password !== 'string' ||
                    !equal(credentials.username, username) || !equal(credentials.password, password)) {
                    respond(res, 401, 'Invalid username or password');
                    return;
                }
                for (const [id, expiry] of sessions) if (expiry <= Date.now()) sessions.delete(id);
                if (sessions.size >= 100) {
                    respond(res, 503, 'Too many active sessions');
                    return;
                }
                if (token) sessions.delete(token);
                const id = randomBytes(32).toString('hex');
                sessions.set(id, Date.now() + sessionLifetime);
                res.setHeader('Set-Cookie', `${cookieName}=${id}; ${cookieAttributes}; Max-Age=43200`);
                respond(res, 200, 'Signed in');
            } else if (path === '/api/logout' && req.method === 'POST') {
                if (!sameOrigin(req)) {
                    respond(res, 403, 'A same-origin request is required');
                    return;
                }
                sessions.delete(token);
                res.setHeader('Set-Cookie', `${cookieName}=; ${cookieAttributes}; Max-Age=0`);
                respond(res, 200, 'Signed out');
            } else if (path === '/api/pairing' && req.method === 'GET') {
                const code = options.pairingCode?.();
                if (!code) {
                    respond(res, 503, 'Pairing code is unavailable');
                    return;
                }
                respond(res, 200, JSON.stringify({ manualPairingCode: code }), 'application/json; charset=utf-8');
            } else if (path === '/api/pairing/qr' && req.method === 'GET') {
                const code = options.qrPairingCode?.();
                if (!code) {
                    respond(res, 503, 'Pairing QR code is unavailable');
                    return;
                }
                const image = await QRCode.toBuffer(code, { type: 'png', margin: 4, scale: 8 });
                res.writeHead(200, { 'Content-Type': 'image/png' });
                res.end(image);
            } else if (path === '/api/admin/inventory' && req.method === 'GET') {
                respond(res, 200, JSON.stringify({
                    lan: inventory.list, discoveries: options.discoveries?.() ?? [],
                    mqttConnected: status().mqttConnected,
                }), 'application/json; charset=utf-8');
            } else if (path === '/api/admin/power' && req.method === 'POST') {
                if (!sameOrigin(req) || req.headers['content-type'] !== 'application/json') {
                    respond(res, 403, 'A same-origin JSON request is required'); return;
                }
                const text = await readBody(req);
                let input: unknown;
                try { input = JSON.parse(text ?? ''); } catch { respond(res, 400, 'Invalid power request'); return; }
                if (!input || typeof input !== 'object' || !('id' in input) || typeof input.id !== 'string' ||
                    !normalizeMac(input.id) || !('expected' in input) || typeof input.expected !== 'boolean' ||
                    !('on' in input) || typeof input.on !== 'boolean' || input.expected === input.on) {
                    respond(res, 400, 'Provide a device and its expected and requested power states.'); return;
                }
                if (!options.setDevicePower) {
                    respond(res, 503, 'Device power control is unavailable.'); return;
                }
                try {
                    await options.setDevicePower(normalizeMac(input.id)!, input.expected, input.on);
                    respond(res, 200, 'Power command sent; awaiting device state.');
                } catch (error) {
                    respond(res, 409, `Power command was not confirmed: ${(error as Error).message}`);
                }
            } else if (path === '/api/admin/scan' && req.method === 'POST') {
                if (!sameOrigin(req) || req.headers['content-type'] !== 'application/json') {
                    respond(res, 403, 'A same-origin JSON request is required');
                    return;
                }
                const text = await readBody(req);
                let input: unknown;
                try { input = JSON.parse(text ?? ''); } catch { respond(res, 400, 'Invalid scan request'); return; }
                if (!input || typeof input !== 'object' || !('cidr' in input) || typeof input.cidr !== 'string') {
                    respond(res, 400, 'A subnet is required'); return;
                }
                const controller = new AbortController();
                res.on('close', () => { if (!res.writableEnded) controller.abort(); });
                try {
                    const result = await inventory.scan(input.cidr, controller.signal);
                    respond(res, 200, JSON.stringify(result), 'application/json; charset=utf-8');
                } catch (error) {
                    if (!controller.signal.aborted) respond(res, 400, (error as Error).message);
                }
            } else if (path === '/api/admin/rename' && req.method === 'POST') {
                if (!sameOrigin(req) || req.headers['content-type'] !== 'application/json') {
                    respond(res, 403, 'A same-origin JSON request is required'); return;
                }
                const text = await readBody(req);
                let input: unknown;
                try { input = JSON.parse(text ?? ''); } catch { respond(res, 400, 'Invalid rename request'); return; }
                if (!input || typeof input !== 'object' || !('id' in input) || !('name' in input) ||
                    !('confirmed' in input) || !('expectedName' in input) || typeof input.expectedName !== 'string' ||
                    !('expectedDeviceName' in input) || typeof input.expectedDeviceName !== 'string' ||
                    input.expectedDeviceName.length > 256 ||
                    !input.expectedName || input.expectedName.length > 256 ||
                    input.confirmed !== true || typeof input.id !== 'string' ||
                    !normalizeMac(input.id) || typeof input.name !== 'string' || !input.name.trim() ||
                    input.name !== input.name.trim() || Buffer.byteLength(input.name, 'utf8') > 32 ||
                    /[;\x00-\x1f\x7f]/.test(input.name)) {
                    respond(res, 400, 'Provide a confirmed name of at most 32 UTF-8 bytes without control characters or semicolons.'); return;
                }
                const current = readFileSync(store.path, 'utf8');
                if (!req.headers['if-match'] || req.headers['if-match'] !== etag(current)) {
                    respond(res, 409, 'Configuration changed since loading. Reload before saving.'); return;
                }
                try {
                    await inventory.rename(normalizeMac(input.id)!, input.name, input.expectedName, input.expectedDeviceName);
                    respond(res, 200, 'Device confirmed both names');
                } catch (error) {
                    respond(res, 502, `Name change was not confirmed; a name may have changed. Scan again and check both names. ${(error as Error).message}`);
                }
            } else if (path === '/api/status' && req.method === 'GET') {
                respond(res, 200, JSON.stringify(status()), 'application/json; charset=utf-8');
            } else if (path === '/api/devices' && req.method === 'GET') {
                const text = readFileSync(store.path, 'utf8');
                store.parse(text);
                res.setHeader('ETag', etag(text));
                respond(res, 200, text, 'application/json; charset=utf-8');
            } else if (path === '/api/devices' && req.method === 'PUT') {
                if (!sameOrigin(req) || req.headers['content-type'] !== 'application/json') {
                    respond(res, 403, 'A same-origin JSON request is required');
                    return;
                }
                const text = await readBody(req);
                if (text === undefined) {
                    respond(res, 413, 'Configuration is too large');
                    return;
                }
                let data;
                try {
                    data = store.parse(text);
                } catch (error) {
                    respond(res, 400, (error as Error).message);
                    return;
                }
                const current = readFileSync(store.path, 'utf8');
                if (!req.headers['if-match'] || req.headers['if-match'] !== etag(current)) {
                    respond(res, 409, 'Configuration changed since loading. Reload before saving.');
                    return;
                }
                store.write(data);
                const saved = readFileSync(store.path, 'utf8');
                res.setHeader('ETag', etag(saved));
                respond(res, 200, saved, 'application/json; charset=utf-8');
            } else if (req.method === 'GET' && path && pages.has(path)) {
                const [file, type] = pages.get(path)!;
                let contents = readFileSync(new URL(`../web/${file}`, import.meta.url), 'utf8');
                if (file === 'editor.html' || file === 'editor-old.html') contents = contents.replace('{{APP_VERSION}}', appVersion);
                if (file === 'editor.html' && options.piImage) contents = contents.replace(PI_LINK, PI_LINK_WITH_PI);
                respond(res, 200, contents, type);
            } else {
                respond(res, 404, 'Not found');
            }
        } catch (error) {
            console.error('Web request failed:', error);
            if (!res.headersSent) respond(res, 500, 'Unable to process request. Check bridge logs.');
            else res.destroy();
        } finally {
            if (mutation) activeMutations--;
        }
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
            server.off('error', reject);
            resolve();
        });
    });
    server.on('error', error => console.error('Web server error:', error));
    console.log(`Web interface listening on ${host}:${(server.address() as { port: number }).port}`);
    return server;
}
