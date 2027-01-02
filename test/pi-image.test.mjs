import { strict as assert } from 'node:assert';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { connectPiImageHost, createPiImageManagement } from '../dist/pi-image.js';
import { startWebServer } from '../dist/web.js';

const status = () => ({ name: 'Bridge', vendor: 'Vendor', matterPort: 5540, mqttConnected: true, uptimeSeconds: 30 });

const signIn = async origin => {
    const response = await fetch(origin + '/api/login', {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'secret' }),
    });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';')[0];
};

test('Pi management is completely absent without PI_IMAGE management', async () => {
    const server = await startWebServer(status, { host: '127.0.0.1', port: 0, username: 'admin', password: 'secret', secureCookie: true });
    try {
        const origin = `http://127.0.0.1:${server.address().port}`;
        const cookie = await signIn(origin);
        for (const path of ['/pi', '/pi.js', '/api/admin/pi', '/api/admin/pi/ssh', '/api/admin/pi/update',
            '/api/admin/pi/health', '/api/admin/pi/apt', '/api/admin/pi/containers',
            '/api/admin/pi/container', '/api/admin/pi/logs']) {
            assert.equal((await fetch(origin + path, { headers: { Cookie: cookie } })).status, 404, path);
        }
        const editor = await (await fetch(origin + '/editor', { headers: { Cookie: cookie } })).text();
        assert.doesNotMatch(editor, /href="\/pi"/);
    } finally {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
});

test('Pi management routes stay gated behind authentication and HTTPS', async () => {
    const calls = [];
    const piImage = {
        state: async () => ({ ssh: { active: true, enabled: true, user: 'pi' }, broker: { running: true, auth: true }, app: { running: true, image: 'holgerimbery/tasmotamatter:latest' }, autoupdate: { enabled: false } }),
        ssh: async input => { calls.push(['ssh', input]); return { ok: true }; },
        brokerAuth: async enabled => { calls.push(['broker', enabled]); return { ok: true }; },
        mqtt: async input => { calls.push(['mqtt', input]); return { ok: true }; },
        restart: async service => { calls.push(['restart', service]); return { ok: true }; },
        update: async check => { calls.push(['update', check]); return { ok: true, changed: false }; },
        setImage: async image => { calls.push(['image', image]); return { ok: true }; },
        autoUpdate: async enabled => { calls.push(['autoupdate', enabled]); return { ok: true }; },
        health: async () => { calls.push(['health']); return { ok: true, health: { load: [0.1, 0.2, 0.3] } }; },
        apt: async check => { calls.push(['apt', check]); return { ok: true, upgradable: check ? 2 : 0 }; },
        containers: async () => { calls.push(['containers']); return { ok: true, containers: [{ service: 'tasmotamatter', name: 'tasmotamatter', state: 'running' }] }; },
        containerAction: async (operation, service) => { calls.push(['container', operation, service]); return { ok: true }; },
        logs: async service => { calls.push(['logs', service]); return { ok: true, service, lines: ['line'] }; },
    };
    const server = await startWebServer(status, { host: '127.0.0.1', port: 0, username: 'admin', password: 'secret', secureCookie: true, piImage });
    try {
        const origin = `http://127.0.0.1:${server.address().port}`;
        const secureOrigin = `https://127.0.0.1:${server.address().port}`;
        assert.equal((await fetch(origin + '/pi', { redirect: 'manual' })).status, 303);
        assert.equal((await fetch(origin + '/api/admin/pi')).status, 401);
        const cookie = await signIn(origin);
        assert.equal((await fetch(origin + '/pi', { headers: { Cookie: cookie } })).status, 200);
        const editor = await (await fetch(origin + '/editor', { headers: { Cookie: cookie } })).text();
        assert.match(editor, /<a class="secondary" href="\/pi">Pi management<\/a>/);
        const state = await (await fetch(origin + '/api/admin/pi', { headers: { Cookie: cookie } })).json();
        assert.equal(state.appVersion, '0.5.0');
        assert.equal(state.ssh.user, 'pi');
        const post = (path, body, originHeader = secureOrigin) => fetch(origin + path, {
            method: 'POST',
            headers: { Cookie: cookie, Origin: originHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        assert.equal((await post('/api/admin/pi/ssh', { action: 'enable' }, origin)).status, 403);
        assert.equal((await post('/api/admin/pi/ssh', { action: 'enable' })).status, 200);
        assert.deepEqual(calls.at(-1), ['ssh', { action: 'enable' }]);
        assert.equal((await post('/api/admin/pi/ssh', { action: 'set-password', password: 'short' })).status, 409);
        assert.equal((await post('/api/admin/pi/ssh', { action: 'set-password', password: 'long-enough-password' })).status, 200);
        assert.equal((await post('/api/admin/pi/broker', {})).status, 409);
        assert.equal((await post('/api/admin/pi/broker', { enabled: false })).status, 200);
        assert.deepEqual(calls.at(-1), ['broker', false]);
        assert.equal((await post('/api/admin/pi/mqtt', { useBundled: false })).status, 409);
        assert.equal((await post('/api/admin/pi/mqtt', { useBundled: false, url: 'http://broker:1883' })).status, 409);
        assert.equal((await post('/api/admin/pi/mqtt', { useBundled: false, url: 'mqtts://broker.example:8883', username: 'user', password: 'pass' })).status, 200);
        assert.deepEqual(calls.at(-1), ['mqtt', { useBundled: false, url: 'mqtts://broker.example:8883', username: 'user', password: 'pass' }]);
        assert.equal((await post('/api/admin/pi/mqtt', { useBundled: true, password: null })).status, 200);
        assert.deepEqual(calls.at(-1), ['mqtt', { useBundled: true, url: undefined, username: '', password: null }]);
        assert.equal((await post('/api/admin/pi/restart', { service: 'router' })).status, 409);
        assert.equal((await post('/api/admin/pi/restart', { service: 'mosquitto' })).status, 200);
        assert.equal((await post('/api/admin/pi/update', { check: true })).status, 200);
        assert.deepEqual(calls.at(-1), ['update', true]);
        assert.equal((await post('/api/admin/pi/image', { image: 'rm -rf /' })).status, 409);
        assert.equal((await post('/api/admin/pi/image', { image: 'registry.example.com/user/app:1.2.3' })).status, 200);
        assert.deepEqual(calls.at(-1), ['image', 'registry.example.com/user/app:1.2.3']);
        assert.equal((await post('/api/admin/pi/autoupdate', { enabled: true })).status, 200);
        assert.deepEqual(calls.at(-1), ['autoupdate', true]);
        const health = await (await post('/api/admin/pi/health', {})).json();
        assert.deepEqual(calls.at(-1), ['health']);
        assert.deepEqual(health.health.load, [0.1, 0.2, 0.3]);
        assert.equal((await post('/api/admin/pi/apt', { check: true })).status, 200);
        assert.deepEqual(calls.at(-1), ['apt', true]);
        assert.equal((await post('/api/admin/pi/apt', {})).status, 200);
        assert.deepEqual(calls.at(-1), ['apt', false]);
        const containerState = await (await post('/api/admin/pi/containers', {})).json();
        assert.deepEqual(calls.at(-1), ['containers']);
        assert.equal(containerState.containers[0].service, 'tasmotamatter');
        assert.equal((await post('/api/admin/pi/container', { action: 'remove', service: 'tasmotamatter' })).status, 409);
        assert.equal((await post('/api/admin/pi/container', { action: 'restart', service: '../../etc' })).status, 409);
        assert.equal((await post('/api/admin/pi/container', { action: 'restart', service: 'mosquitto' })).status, 200);
        assert.deepEqual(calls.at(-1), ['container', 'restart', 'mosquitto']);
        assert.equal((await post('/api/admin/pi/logs', { service: 'bad;service' })).status, 409);
        const logs = await (await post('/api/admin/pi/logs', { service: 'tasmotamatter' })).json();
        assert.deepEqual(calls.at(-1), ['logs', 'tasmotamatter']);
        assert.deepEqual(logs.lines, ['line']);
        assert.equal((await post('/api/admin/pi/unknown', {})).status, 404);
    } finally {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
});

test('the Pi host client speaks the helper protocol and maps management actions', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'tasmota-pi-test-'));
    const socketPath = join(directory, 'helper.sock');
    const received = [];
    const helper = createServer(socket => {
        let buffer = '';
        socket.on('data', chunk => {
            buffer += chunk;
            const index = buffer.indexOf('\n');
            if (index === -1) return;
            const command = JSON.parse(buffer.slice(0, index));
            received.push(command);
            const response = command.cmd === 'secret' ? { ok: false, error: 'nope' } : { ok: true, echo: command };
            socket.end(JSON.stringify(response) + '\n');
        });
    });
    try {
        await new Promise((resolve, reject) => { helper.once('error', reject); helper.listen(socketPath, resolve); });
    } catch (error) {
        await rm(directory, { recursive: true, force: true });
        t.skip(`Unix sockets are unavailable: ${error.message}`);
        return;
    }
    t.after(async () => {
        await new Promise(resolve => helper.close(resolve));
        await rm(directory, { recursive: true, force: true });
    });
    const host = connectPiImageHost(socketPath);
    const management = createPiImageManagement(host);
    const original = { url: process.env.MQTT_BROKER_URL, user: process.env.MQTT_USERNAME, pass: process.env.MQTT_PASSWORD };
    process.env.MQTT_BROKER_URL = 'mqtts://other.example';
    process.env.MQTT_USERNAME = 'someone';
    process.env.MQTT_PASSWORD = 's3cret';
    try {
        const state = await management.state();
        assert.equal(state.mqtt.useBundled, false);
        assert.equal(state.mqtt.url, 'mqtts://other.example');
        assert.equal(state.mqtt.passwordConfigured, true);
        await management.mqtt({ useBundled: true });
        assert.deepEqual(received.slice(-3), [
            { cmd: 'env', key: 'MQTT_BROKER_URL', value: 'mqtt://127.0.0.1' },
            { cmd: 'env', key: 'MQTT_USERNAME', value: 'admin' },
            { cmd: 'compose', action: 'up' },
        ]);
        await management.health();
        await management.apt(true);
        await management.containers();
        await management.containerAction('restart', 'caddy');
        await management.logs('tasmotamatter');
        assert.deepEqual(received.slice(-5), [
            { cmd: 'health' },
            { cmd: 'apt', action: 'check' },
            { cmd: 'container', action: 'list' },
            { cmd: 'container', action: 'restart', service: 'caddy' },
            { cmd: 'logs', service: 'tasmotamatter' },
        ]);
        await assert.rejects(host.request({ cmd: 'secret' }), /nope/);
    } finally {
        for (const [key, value] of [['MQTT_BROKER_URL', original.url], ['MQTT_USERNAME', original.user], ['MQTT_PASSWORD', original.pass]]) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
    }
});