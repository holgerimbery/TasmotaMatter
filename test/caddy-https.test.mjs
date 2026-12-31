import { strict as assert } from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const caddy = process.env.CADDY_BIN || 'caddy';
const hasCaddy = spawnSync(caddy, ['version'], { stdio: 'ignore' }).status === 0;
const root = new URL('..', import.meta.url);
const delay = () => new Promise(resolve => setTimeout(resolve, 100));

async function unusedPort() {
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    await new Promise(resolve => server.close(resolve));
    return port;
}

function httpsRequest(port, ca, path, { method = 'GET', body, cookie } = {}) {
    return new Promise((resolve, reject) => {
        const headers = {};
        if (body !== undefined) {
            headers['Content-Type'] = 'application/json';
            headers.Origin = `https://127.0.0.1:${port}`;
        }
        if (cookie) headers.Cookie = cookie;
        const req = request({ host: '127.0.0.1', port, path, method, ca, headers }, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve({
                status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks),
            }));
        });
        req.on('error', reject);
        req.end(body === undefined ? undefined : JSON.stringify(body));
    });
}

test('Caddy serves trusted HTTPS and supports maintenance backup and restore', {
    skip: !hasCaddy && 'Caddy binary not available', timeout: 30000,
}, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'tasmota-caddy-test-'));
    await mkdir(join(dir, 'matter'));
    await mkdir(join(dir, 'config'));
    await writeFile(join(dir, 'matter', 'state'), 'original identity');
    await writeFile(join(dir, 'config', 'devices.json'), '{"devices":{}}');
    const app = spawn(process.execPath, ['--input-type=module', '-e', `
        import { BackupService } from './dist/backup.js';
        import { startWebServer } from './dist/web.js';
        const runtime = {
            phase: 'running', storagePath: process.env.MATTER_DIR,
            get stopped() { return this.phase === 'maintenance'; },
            async stop() { this.phase = 'maintenance'; },
            async start() { this.phase = 'running'; },
        };
        const service = new BackupService(runtime, process.env.CONFIG_FILE);
        await startWebServer(() => ({ name: 'test', vendor: 'test', matterPort: 0,
            mqttConnected: false, uptimeSeconds: 0 }), { maintenance: service });
    `], {
        cwd: root,
        env: {
            ...process.env, HOME: dir, MATTER_DIR: join(dir, 'matter'),
            CONFIG_FILE: join(dir, 'config', 'devices.json'),
            WEB_HOST: '127.0.0.1', WEB_PORT: '0',
            WEB_USERNAME: 'admin', WEB_PASSWORD: 'test-password', WEB_SECURE_COOKIE: 'true',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const children = [app];
    t.after(async () => {
        for (const child of children.reverse()) {
            if (child.exitCode === null && child.signalCode === null) {
                const exited = once(child, 'exit');
                child.kill('SIGTERM');
                await exited;
            }
        }
        await rm(dir, { recursive: true, force: true });
    });
    let appOutput = '';
    const collect = data => { appOutput += data.toString().replace(/\x1b\[[0-9;]*m/g, ''); };
    app.stdout.on('data', collect);
    app.stderr.on('data', collect);
    let webPort;
    for (let i = 0; i < 150; i++) {
        webPort = /Web interface listening on 127\.0\.0\.1:(\d+)/.exec(appOutput)?.[1];
        if (webPort) break;
        if (app.exitCode !== null) throw Error(`Bridge exited: ${appOutput}`);
        await delay();
    }
    assert.ok(webPort, appOutput);
    const port = await unusedPort();
    const proxy = spawn(caddy, ['run', '--config', 'Caddyfile', '--adapter', 'caddyfile'], {
        cwd: root,
        env: {
            ...process.env, HOME: dir, XDG_DATA_HOME: join(dir, 'data'), XDG_CONFIG_HOME: join(dir, 'caddy-config'),
            CADDY_HTTPS_HOST: '127.0.0.1', CADDY_HTTPS_PORT: String(port), WEB_PORT: webPort,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(proxy);
    let proxyOutput = '';
    proxy.stdout.on('data', data => { proxyOutput += data; });
    proxy.stderr.on('data', data => { proxyOutput += data; });
    const caPath = join(dir, 'data', 'caddy', 'pki', 'authorities', 'local', 'root.crt');
    let ca;
    let ready = false;
    for (let i = 0; i < 150; i++) {
        if (proxy.exitCode !== null) throw Error(`Caddy exited: ${proxyOutput}`);
        try {
            ca = await readFile(caPath);
            ready = (await httpsRequest(port, ca, '/login')).status === 200;
            if (ready) break;
        } catch (error) {
            if (!['ENOENT', 'ECONNREFUSED', 'ECONNRESET'].includes(error.code)) throw error;
        }
        await delay();
    }
    assert.ok(ready, proxyOutput);
    const login = await httpsRequest(port, ca, '/api/login', {
        method: 'POST', body: { username: 'admin', password: 'test-password' },
    });
    assert.equal(login.status, 200, login.body.toString());
    assert.match(login.headers['set-cookie'][0], /;\s*Secure/i);
    const cookie = login.headers['set-cookie'][0].split(';')[0];
    const stop = await httpsRequest(port, ca, '/api/admin/maintenance/stop', { method: 'POST', body: {}, cookie });
    assert.equal(stop.status, 200, stop.body.toString());
    const backup = await httpsRequest(port, ca, '/api/admin/maintenance/backup', {
        method: 'POST', body: { passphrase: 'long backup passphrase' }, cookie,
    });
    assert.equal(backup.status, 200, backup.body.toString());
    assert.equal(backup.body.subarray(0, 8).toString(), 'TMBACK01');
    const config = join(dir, 'config', 'devices.json');
    await writeFile(config, '{"devices":{"ABC":{"name":"Changed"}}}');
    const payload = { passphrase: 'long backup passphrase', archive: backup.body.toString('base64') };
    const inspect = await httpsRequest(port, ca, '/api/admin/maintenance/inspect', {
        method: 'POST', body: payload, cookie,
    });
    assert.equal(inspect.status, 200, inspect.body.toString());
    const restore = await httpsRequest(port, ca, '/api/admin/maintenance/restore', {
        method: 'POST', body: { ...payload, confirmed: true }, cookie,
    });
    assert.equal(restore.status, 200, restore.body.toString());
    assert.deepEqual(JSON.parse(await readFile(config)), { devices: {} });
});
