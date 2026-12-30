import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { DeviceConfigStore } from './config.js';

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
}

const assets = new Map([
    ['/', ['index.html', 'text/html; charset=utf-8']],
    ['/editor', ['editor.html', 'text/html; charset=utf-8']],
    ['/style.css', ['style.css', 'text/css; charset=utf-8']],
    ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
]);
const MAX_BODY = 1024 * 1024;

function etag(text: string) {
    return `"${createHash('sha256').update(text).digest('hex')}"`;
}

function equal(left: string, right: string) {
    const a = Buffer.from(left);
    const b = Buffer.from(right);
    return a.length === b.length && timingSafeEqual(a, b);
}

function authenticated(req: IncomingMessage, username: string, password: string) {
    const header = req.headers.authorization;
    if (!header?.startsWith('Basic ')) return false;
    const credentials = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const colon = credentials.indexOf(':');
    return colon !== -1 && equal(credentials.slice(0, colon), username) &&
        equal(credentials.slice(colon + 1), password);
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

export async function startWebServer(status: () => BridgeStatus, options: WebOptions = {}) {
    const host = options.host ?? process.env.WEB_HOST ?? '127.0.0.1';
    const port = options.port ?? Number(process.env.WEB_PORT || 8080);
    const username = options.username ?? process.env.WEB_USERNAME ?? '';
    const password = options.password ?? process.env.WEB_PASSWORD ?? '';
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid WEB_PORT');
    if (!!username !== !!password || username.includes(':')) {
        throw new Error('Set both WEB_USERNAME and WEB_PASSWORD; username must not contain a colon');
    }
    const store = options.store ?? new DeviceConfigStore();
    const server = createServer(async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'");
        const path = req.url?.split('?')[0];
        const protectedPath = path === '/editor' || path === '/api/devices';
        if (protectedPath) {
            if (!username || !password) {
                respond(res, 503, 'Device editing is disabled. Configure WEB_USERNAME and WEB_PASSWORD.');
                return;
            }
            if (!authenticated(req, username, password)) {
                res.setHeader('WWW-Authenticate', 'Basic realm="TasmotaMatter", charset="UTF-8"');
                respond(res, 401, 'Authentication required');
                return;
            }
        }
        try {
            if (path === '/api/status' && req.method === 'GET') {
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
                let size = 0;
                const chunks: Buffer[] = [];
                for await (const chunk of req) {
                    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                    size += bytes.length;
                    if (size > MAX_BODY) {
                        respond(res, 413, 'Configuration is too large');
                        return;
                    }
                    chunks.push(bytes);
                }
                const text = Buffer.concat(chunks).toString('utf8');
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
            } else if (req.method === 'GET' && path && assets.has(path)) {
                const [file, type] = assets.get(path)!;
                const contents = readFileSync(new URL(`../web/${file}`, import.meta.url), 'utf8');
                respond(res, 200, contents, type);
            } else {
                respond(res, 404, 'Not found');
            }
        } catch (error) {
            console.error('Web request failed:', error);
            if (!res.headersSent) respond(res, 500, 'Unable to process request. Check bridge logs.');
            else res.destroy();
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
