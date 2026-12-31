import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DeviceConfigStore } from '../dist/config.js';
import { startWebServer } from '../dist/web.js';

const status = () => ({ name: 'Bridge', vendor: 'Vendor', matterPort: 5540, mqttConnected: true, uptimeSeconds: 30 });

test('public status and authenticated configuration with validation and conflict protection', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tasmota-web-test-'));
    const path = join(directory, 'devices.json');
    const store = new DeviceConfigStore(path);
    store.load();
    let qrCode = 'MT:Y.K9042C00KA0648G00';
    const server = await startWebServer(status, {
        host: '127.0.0.1', port: 0, username: 'admin', password: 'secret', store, secureCookie: true,
        pairingCode: () => '12345678901',
        qrPairingCode: () => qrCode,
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    let cookie = '';
    const get = (url, headers = {}) => fetch(origin + url, { headers });
    const login = (password, extra = {}) => fetch(origin + '/api/login', {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json', ...extra },
        body: JSON.stringify({ username: 'admin', password }),
    });
    const put = (body, version, headers = {}) => fetch(origin + '/api/devices', {
        method: 'PUT',
        headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json', 'If-Match': version, ...headers },
        body,
    });
    try {
        assert.deepEqual(await (await get('/api/status')).json(), status());
        assert.equal((await get('/')).status, 200);
        assert.equal((await fetch(origin + '/editor', { redirect: 'manual' })).status, 303);
        assert.equal((await fetch(origin + '/editor-old', { redirect: 'manual' })).status, 303);
        assert.equal((await fetch(origin + '/maintenance', { redirect: 'manual' })).status, 303);
        assert.equal((await get('/api/devices')).status, 401);
        assert.equal((await get('/api/pairing')).status, 401);
        assert.equal((await get('/api/pairing/qr')).status, 401);
        assert.equal((await login('wrong')).status, 401);
        assert.equal((await login('secret', { Origin: 'http://evil.example' })).status, 403);
        const signedIn = await login('secret');
        assert.equal(signedIn.status, 200);
        const setCookie = signedIn.headers.get('set-cookie');
        assert.match(setCookie, /HttpOnly/);
        assert.match(setCookie, /SameSite=Strict/);
        assert.match(setCookie, /; Secure/);
        cookie = setCookie.split(';')[0];
        const editorResponse = await get('/editor', { Cookie: cookie });
        assert.equal(editorResponse.status, 200);
        const packageVersion = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
        const editorHtml = await editorResponse.text();
        assert.ok(editorHtml.includes(`<span id="app-version">${packageVersion}</span>`));
        assert.match(editorHtml, /<a class="secondary" href="\/maintenance">Backup, restore and bridge maintenance<\/a>/);
        assert.equal((await get('/maintenance', { Cookie: cookie })).status, 200);
        const oldEditor = await get('/editor-old', { Cookie: cookie });
        assert.equal(oldEditor.status, 200);
        assert.match(await oldEditor.text(), /<textarea id="devices" data-device-editor/);
        assert.doesNotMatch(await (await get('/')).text(), /\/editor-old/);
        assert.deepEqual(await (await get('/api/pairing', { Cookie: cookie })).json(), { manualPairingCode: '12345678901' });
        const qr = await get('/api/pairing/qr', { Cookie: cookie });
        assert.equal(qr.status, 200);
        assert.equal(qr.headers.get('content-type'), 'image/png');
        assert.equal(qr.headers.get('cache-control'), 'no-store');
        assert.deepEqual([...new Uint8Array(await qr.arrayBuffer()).slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
        qrCode = undefined;
        assert.equal((await get('/api/pairing/qr', { Cookie: cookie })).status, 503);
        let response = await get('/api/devices', { Cookie: cookie });
        const version = response.headers.get('etag');
        assert.deepEqual(await response.json(), { devices: {} });

        assert.equal((await put('{"devices":{}}', version, { Origin: 'http://evil.example' })).status, 403);
        assert.equal((await put('{"devices":{"ABC":{"type":"fan"}}}', version)).status, 400);
        assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { devices: {} });

        const updated = JSON.stringify({ devices: { ABC: { name: 'Lamp', type: 'light', exclude: false } } });
        response = await put(updated, version);
        assert.equal(response.status, 200);
        assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), JSON.parse(updated));
        const newVersion = response.headers.get('etag');
        await writeFile(path, JSON.stringify({ devices: { ABC: { name: 'Lamp' }, DEF: {} } }));
        assert.equal((await put(updated, newVersion)).status, 409);
        assert.ok(JSON.parse(await readFile(path, 'utf8')).devices.DEF);
        assert.equal((await fetch(origin + '/api/logout', { method: 'POST', headers: { Cookie: cookie, Origin: 'http://evil.example' } })).status, 403);
        assert.equal((await fetch(origin + '/api/logout', { method: 'POST', headers: { Cookie: cookie, Origin: origin } })).status, 200);
        assert.equal((await get('/api/devices', { Cookie: cookie })).status, 401);
        assert.equal((await get('/api/pairing', { Cookie: cookie })).status, 401);
        assert.equal((await get('/api/pairing/qr', { Cookie: cookie })).status, 401);
    } finally {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        await rm(directory, { recursive: true, force: true });
    }
});

test('editing is disabled without credentials and incomplete credentials are rejected', async () => {
    const server = await startWebServer(status, { host: '127.0.0.1', port: 0, username: '', password: '' });
    try {
        const origin = `http://127.0.0.1:${server.address().port}`;
        assert.equal((await fetch(origin + '/api/status')).status, 200);
        assert.equal((await fetch(origin + '/editor')).status, 503);
        assert.equal((await fetch(origin + '/editor-old')).status, 503);
        assert.equal((await fetch(origin + '/api/admin/inventory')).status, 503);
        assert.equal((await fetch(origin + '/api/devices')).status, 503);
        assert.equal((await fetch(origin + '/api/pairing')).status, 503);
        assert.equal((await fetch(origin + '/api/pairing/qr')).status, 503);
        await assert.rejects(startWebServer(status, { port: 0, username: 'admin', password: '' }), /Set both/);
    } finally {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
});

test('web listener defaults to all IPv4 interfaces and accepts an explicit host', async () => {
    const original = process.env.WEB_HOST;
    delete process.env.WEB_HOST;
    let server;
    try {
        server = await startWebServer(status, { port: 0, username: '', password: '' });
        assert.equal(server.address().address, '0.0.0.0');
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        server = undefined;
        process.env.WEB_HOST = '127.0.0.1';
        server = await startWebServer(status, { port: 0, username: '', password: '' });
        assert.equal(server.address().address, '127.0.0.1');
    } finally {
        if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        if (original === undefined) delete process.env.WEB_HOST;
        else process.env.WEB_HOST = original;
    }
});
