import { strict as assert } from 'node:assert';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AdminInventory, scanAddresses } from '../dist/admin.js';
import { DeviceConfigStore } from '../dist/config.js';
import { startWebServer } from '../dist/web.js';

test('LAN scanning is restricted to small private IPv4 subnets', () => {
    assert.deepEqual(scanAddresses('192.168.1.1/30'), ['192.168.1.1', '192.168.1.2']);
    assert.equal(scanAddresses('10.0.0.0/24').length, 254);
    for (const input of ['8.8.8.0/24', '127.0.0.1/30', '169.254.0.0/24', '192.168.0.0/16',
        '192.168.1.0/31', '192.168.1.300/24', 'example.com/24', '::1/128']) {
        assert.throws(() => scanAddresses(input));
    }
});

test('scan and rename require a recent matching device and explicit device confirmation', async () => {
    let id = 'AABBCCDDEEFF';
    const commands = [];
    const inventory = new AdminInventory(
        async ip => {
            if (ip.endsWith('.2')) throw new Error('unreachable');
            return { id, ip, name: 'Old', version: '14', seenAt: new Date().toISOString() };
        },
        async (ip, command) => {
            commands.push({ ip, command });
            return { FriendlyName1: command === 'FriendlyName1 New' ? 'New' : 'different' };
        },
    );
    await assert.rejects(inventory.rename(id, 'New', 'Old'), /Scan/);
    const result = await inventory.scan('192.168.1.0/30');
    assert.equal(result.found.length, 1);
    assert.equal(result.unreachable, 1);
    id = '112233445566';
    await assert.rejects(inventory.rename('AABBCCDDEEFF', 'New', 'Old'), /different device/);
    assert.equal(commands.length, 0);
    id = 'AABBCCDDEEFF';
    await assert.rejects(inventory.rename(id, 'New', 'Stale'), /name changed/);
    await assert.rejects(inventory.rename(id, 'Other', 'Old'), /did not confirm/);
    assert.equal(inventory.list[0].name, 'Old');
    await inventory.rename(id, 'New', 'Old');
    assert.equal(inventory.list[0].name, 'New');
    assert.deepEqual(commands.at(-1), { ip: '192.168.1.1', command: 'FriendlyName1 New' });
});

test('admin preview is opt-in, authenticated, same-origin and checks configuration revisions', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tasmota-admin-test-'));
    const store = new DeviceConfigStore(join(directory, 'devices.json'));
    store.load();
    const status = () => ({ name: 'Bridge', vendor: 'Vendor', matterPort: 5540, mqttConnected: true, uptimeSeconds: 1 });
    const renamed = [];
    const adminInventory = {
        list: [],
        scan: async cidr => ({ found: [], scanned: scanAddresses(cidr).length, unreachable: 2 }),
        rename: async (id, name, expectedName) => { renamed.push({ id, name, expectedName }); },
    };
    let server = await startWebServer(status, {
        host: '127.0.0.1', port: 0, username: 'admin', password: 'secret', store,
        adminPreview: false, adminInventory,
    });
    try {
        assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/admin-preview`)).status, 404);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
    server = await startWebServer(status, {
        host: '127.0.0.1', port: 0, username: 'admin', password: 'secret', store,
        adminPreview: true, adminInventory,
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
        assert.equal((await fetch(origin + '/admin-preview', { redirect: 'manual' })).status, 303);
        assert.equal((await fetch(origin + '/admin-preview.js')).status, 401);
        assert.equal((await fetch(origin + '/api/admin/inventory')).status, 401);
        const login = await fetch(origin + '/api/login', {
            method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'admin', password: 'secret' }),
        });
        const cookie = login.headers.get('set-cookie').split(';')[0];
        const headers = { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' };
        assert.equal((await fetch(origin + '/admin-preview', { headers })).status, 200);
        assert.equal((await fetch(origin + '/admin-preview.js', { headers })).status, 200);
        assert.equal((await fetch(origin + '/api/admin/scan', {
            method: 'POST', headers: { ...headers, Origin: 'http://evil.example' },
            body: JSON.stringify({ cidr: '192.168.1.0/30' }),
        })).status, 403);
        assert.equal((await fetch(origin + '/api/admin/scan', {
            method: 'POST', headers, body: JSON.stringify({ cidr: '8.8.8.0/24' }),
        })).status, 400);
        const config = await fetch(origin + '/api/devices', { headers });
        const version = config.headers.get('etag');
        const rename = (body, revision = version) => fetch(origin + '/api/admin/rename', {
            method: 'POST', headers: { ...headers, 'If-Match': revision }, body: JSON.stringify(body),
        });
        assert.equal((await rename({ id: 'AABBCCDDEEFF', name: 'New', expectedName: 'Old', confirmed: false })).status, 400);
        assert.equal((await rename({ id: 'AABBCCDDEEFF', name: 'Bad;command', expectedName: 'Old', confirmed: true })).status, 400);
        await writeFile(store.path, '{"devices":{"AABBCCDDEEFF":{}}}');
        assert.equal((await rename({ id: 'AABBCCDDEEFF', name: 'New', expectedName: 'Old', confirmed: true })).status, 409);
        assert.equal(renamed.length, 0);
        const current = await fetch(origin + '/api/devices', { headers });
        assert.equal((await rename({ id: 'AA:BB:CC:DD:EE:FF', name: 'New', expectedName: 'Old', confirmed: true }, current.headers.get('etag'))).status, 200);
        assert.deepEqual(renamed, [{ id: 'AABBCCDDEEFF', name: 'New', expectedName: 'Old' }]);
    } finally {
        await new Promise(resolve => server.close(resolve));
        await rm(directory, { recursive: true, force: true });
    }
});
