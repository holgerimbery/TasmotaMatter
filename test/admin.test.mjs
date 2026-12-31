import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { AdminInventory, parseStatus, scanAddresses } from '../dist/admin.js';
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

test('Tasmota status exposes both names and rejects incomplete responses', () => {
    const status = {
        StatusNET: { Mac: 'AA:BB:CC:DD:EE:FF' }, StatusFWR: { Version: '14' },
        Status: { FriendlyName: ['Lamp'], DeviceName: 'Switch' },
    };
    const device = parseStatus('192.168.1.1', status);
    assert.equal(device.name, 'Lamp');
    assert.equal(device.deviceName, 'Switch');
    assert.throws(() => parseStatus('192.168.1.1', { ...status, Status: { FriendlyName: ['Lamp'] } }));
});

test('scan and rename check identity and both names and verify both commands', async () => {
    let id = 'AABBCCDDEEFF';
    let friendly = 'Old';
    let deviceName = 'Device';
    let failField;
    const commands = [];
    const inventory = new AdminInventory(
        async ip => {
            if (ip.endsWith('.2')) throw new Error('unreachable');
            return { id, ip, name: friendly, deviceName, version: '14', seenAt: new Date().toISOString() };
        },
        async (ip, command) => {
            commands.push({ ip, command });
            const [field, ...parts] = command.split(' ');
            const name = parts.join(' ');
            if (field === failField) return { [field]: 'different' };
            if (field === 'FriendlyName1') friendly = name;
            if (field === 'DeviceName') deviceName = name;
            return { result: 'accepted' };
        },
    );
    await assert.rejects(inventory.rename(id, 'New', 'Old', 'Device'), /Scan/);
    const result = await inventory.scan('192.168.1.0/30');
    assert.equal(result.found.length, 1);
    assert.equal(result.unreachable, 1);
    id = '112233445566';
    await assert.rejects(inventory.rename('AABBCCDDEEFF', 'New', 'Old', 'Device'), /different device/);
    assert.equal(commands.length, 0);
    id = 'AABBCCDDEEFF';
    await assert.rejects(inventory.rename(id, 'New', 'Stale', 'Device'), /name changed/);
    await assert.rejects(inventory.rename(id, 'New', 'Old', 'Stale'), /name changed/);
    assert.equal(commands.length, 0);
    failField = 'DeviceName';
    await assert.rejects(inventory.rename(id, 'New', 'Old', 'Device'), /DeviceName was not confirmed/);
    assert.equal(friendly, 'New');
    assert.equal(deviceName, 'Device');
    assert.equal(inventory.list.length, 0);
    await assert.rejects(inventory.rename(id, 'New', 'New', 'Device'), /Scan/);
    failField = undefined;
    await inventory.scan('192.168.1.0/30');
    await inventory.rename(id, 'New', 'New', 'Device');
    assert.equal(inventory.list[0].name, 'New');
    assert.equal(inventory.list[0].deviceName, 'New');
    assert.deepEqual(commands.slice(-2), [
        { ip: '192.168.1.1', command: 'FriendlyName1 New' },
        { ip: '192.168.1.1', command: 'DeviceName New' },
    ]);
});

test('rename rejects success responses when a subsequent status does not confirm the name', async () => {
    const inventory = new AdminInventory(
        async ip => ({ id: 'AABBCCDDEEFF', ip, name: 'Old', deviceName: 'Old', version: '14', seenAt: new Date().toISOString() }),
        async (_ip, command) => ({ [command.split(' ')[0]]: 'New' }),
    );
    await inventory.scan('192.168.1.0/30');
    await assert.rejects(inventory.rename('AABBCCDDEEFF', 'New', 'Old', 'Old'), /FriendlyName1 was not confirmed/);
    assert.equal(inventory.list.length, 0);
});

test('rename verifies both names after the second command', async () => {
    let friendly = 'Old';
    let deviceName = 'Old';
    const inventory = new AdminInventory(
        async ip => ({ id: 'AABBCCDDEEFF', ip, name: friendly, deviceName, version: '14', seenAt: new Date().toISOString() }),
        async (_ip, command) => {
            if (command.startsWith('FriendlyName1 ')) friendly = 'New';
            else { deviceName = 'New'; friendly = 'Old'; }
            return {};
        },
    );
    await inventory.scan('192.168.1.0/30');
    await assert.rejects(inventory.rename('AABBCCDDEEFF', 'New', 'Old', 'Old'), /could not be verified/);
    assert.equal(inventory.list.length, 0);
});

test('admin preview offers to fix a device name even when its friendly name matches', async () => {
    class Element {
        children = [];
        handlers = {};
        value = '';
        textContent = '';
        addEventListener(event, handler) { this.handlers[event] = handler; }
        setAttribute(name, value) { this[name] = value; }
        append(child) { this.children.push(child); }
        replaceChildren() { this.children = []; }
        scrollIntoView() {}
    }
    const elements = new Map();
    const element = id => {
        if (!elements.has(id)) elements.set(id, new Element());
        return elements.get(id);
    };
    const calls = [];
    const config = { devices: { AABBCCDDEEFF: { name: 'Lamp' } } };
    const inventory = {
        lan: [{ id: 'AABBCCDDEEFF', name: 'Lamp', deviceName: 'Old device', ip: '192.168.1.1', version: '14', seenAt: new Date().toISOString() }],
        discoveries: [{ id: 'AABBCCDDEEFF', name: 'Lamp', availability: 'online', power: false, controllable: true }], mqttConnected: true,
    };
    let powerReads = 0;
    const fetch = async (url, options = {}) => {
        calls.push({ url, options });
        if (url === '/api/admin/power') {
            inventory.discoveries[0].power = undefined;
            inventory.discoveries[0].controllable = false;
        } else if (url === '/api/admin/inventory' && powerReads++ === 2) {
            inventory.discoveries[0].power = true;
            inventory.discoveries[0].controllable = true;
        }
        return { ok: true, headers: { get: () => '"revision"' }, json: async () => url === '/api/devices' ? config : inventory };
    };
    const script = await readFile(new URL('../web/admin-preview.js', import.meta.url), 'utf8');
    let poll;
    element('advanced-panel').hidden = true;
    runInNewContext(script, {
        document: { getElementById: element, createElement: () => new Element(), addEventListener() {}, dispatchEvent() {} },
        fetch, structuredClone, TextEncoder, AbortController, Event,
        setTimeout: callback => callback(), setInterval: callback => { poll = callback; },
    });
    await new Promise(resolve => setImmediate(resolve));
    const row = element('devices').children[0];
    assert.match(row.children[0].textContent, /device name: Old device/);
    assert.equal(row.children[2].textContent, 'Last reported: Online');
    const powerButton = row.children[0].children[0];
    assert.match(powerButton.textContent, /Off/);
    const powerAction = powerButton.handlers.click();
    assert.match(element('devices').children[0].children[0].children[0].textContent, /Updating/);
    await powerAction;
    assert.match(element('devices').children[0].children[0].children[0].textContent, /On/);
    const powerRequest = calls.find(call => call.url === '/api/admin/power');
    assert.deepEqual(JSON.parse(powerRequest.options.body), { id: 'AABBCCDDEEFF', expected: false, on: true });
    await element('devices').children[0].children[0].children[0].handlers.click();
    assert.match(element('devices').children[0].children[0].children[0].textContent, /Unknown/);
    assert.match(element('list-message').textContent, /did not confirm/);
    inventory.discoveries[0].availability = 'offline';
    await poll();
    assert.equal(element('devices').children[0].children[2].textContent, 'Last reported: Offline');
    inventory.mqttConnected = false;
    await poll();
    assert.equal(element('devices').children[0].children[2].textContent, 'Unknown · broker disconnected');
    element('advanced').handlers.click();
    assert.equal(element('advanced-panel').hidden, false);
    assert.equal(element('advanced')['aria-expanded'], 'true');
    element('advanced').handlers.click();
    assert.equal(element('advanced-panel').hidden, true);
    row.children.at(-1).children[0].handlers.click();
    element('edit-form').handlers.submit({ preventDefault() {} });
    assert.match(element('preview').textContent, /Device name: Old device → Lamp/);
    await element('confirm').handlers.click();
    const request = calls.find(call => call.url === '/api/admin/rename');
    assert.deepEqual(JSON.parse(request.options.body), {
        id: 'AABBCCDDEEFF', name: 'Lamp', expectedName: 'Lamp',
        expectedDeviceName: 'Old device', confirmed: true,
    });
});

test('shared pairing panel loads on the admin preview without treating its device table as the editor', async () => {
    const qr = { hidden: true, handlers: {}, addEventListener(event, handler) { this.handlers[event] = handler; } };
    const pairing = { textContent: '' };
    const error = { textContent: '' };
    const elements = { '#pairing-code': pairing, '#pairing-qr': qr, '#pairing-qr-error': error, '#devices': {} };
    const requests = [];
    const script = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
    runInNewContext(script, {
        document: { documentElement: { dataset: {} }, querySelector: selector => elements[selector] ?? null },
        localStorage: { getItem: () => null },
        fetch: async url => {
            requests.push(url);
            return { ok: true, json: async () => ({ manualPairingCode: '12345678901' }) };
        },
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, ['/api/pairing']);
    assert.equal(pairing.textContent, '12345678901');
    assert.equal(qr.src, '/api/pairing/qr');
    qr.handlers.load();
    assert.equal(qr.hidden, false);
    qr.handlers.error();
    assert.equal(error.textContent, 'Pairing QR code is unavailable.');
});

test('advanced editor keeps drafts when preview settings change and announces successful saves', async () => {
    class Element {
        handlers = {};
        value = '';
        textContent = '';
        addEventListener(event, callback) { this.handlers[event] = callback; }
    }
    const editor = new Element();
    const save = new Element();
    const reload = new Element();
    const message = new Element();
    const elements = { 'textarea[data-device-editor]': editor, '#save': save, '#reload': reload, '#editor-message': message };
    const handlers = {};
    const events = [];
    const calls = [];
    const document = {
        documentElement: { dataset: {} },
        querySelector: selector => elements[selector] ?? null,
        addEventListener: (event, callback) => { handlers[event] = callback; },
        dispatchEvent: event => { events.push(event.type); },
    };
    const fetch = async (url, options = {}) => {
        calls.push({ url, options });
        return { ok: true, headers: { get: () => '"rev"' }, json: async () => ({ devices: {} }) };
    };
    const script = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
    runInNewContext(script, { document, fetch, localStorage: { getItem: () => null }, Event });
    await new Promise(resolve => setImmediate(resolve));
    editor.value = '{"devices":{"ABC":{}}}';
    handlers['preview-config-saved']();
    assert.equal(editor.value, '{"devices":{"ABC":{}}}');
    assert.match(message.textContent, /Reload before saving/);
    await save.handlers.click();
    assert.equal(calls.at(-1).options.headers['If-Match'], '"rev"');
    assert.deepEqual(events, ['devices-config-saved']);
});

test('admin preview is opt-in, authenticated, same-origin and checks configuration revisions', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tasmota-admin-test-'));
    const store = new DeviceConfigStore(join(directory, 'devices.json'));
    store.load();
    const status = () => ({ name: 'Bridge', vendor: 'Vendor', matterPort: 5540, mqttConnected: true, uptimeSeconds: 1 });
    const renamed = [];
    const powerCommands = [];
    const adminInventory = {
        list: [],
        scan: async cidr => ({ found: [], scanned: scanAddresses(cidr).length, unreachable: 2 }),
        rename: async (id, name, expectedName, expectedDeviceName) => { renamed.push({ id, name, expectedName, expectedDeviceName }); },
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
        setDevicePower: async (id, expected, on) => { powerCommands.push({ id, expected, on }); },
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
        assert.equal((await fetch(origin + '/admin-preview', { redirect: 'manual' })).status, 303);
        assert.equal((await fetch(origin + '/admin-preview.js')).status, 401);
        assert.equal((await fetch(origin + '/api/admin/inventory')).status, 401);
        assert.equal((await fetch(origin + '/api/admin/power', { method: 'POST' })).status, 401);
        const login = await fetch(origin + '/api/login', {
            method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'admin', password: 'secret' }),
        });
        const cookie = login.headers.get('set-cookie').split(';')[0];
        const headers = { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' };
        const power = (body, extra = {}) => fetch(origin + '/api/admin/power', {
            method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body),
        });
        assert.equal((await power({ id: 'AABBCCDDEEFF', expected: false, on: true }, { Origin: 'http://evil.example' })).status, 403);
        assert.equal((await power({ id: 'AABBCCDDEEFF', expected: false, on: false })).status, 400);
        assert.equal((await power({ id: 'AA:BB:CC:DD:EE:FF', expected: false, on: true })).status, 200);
        assert.deepEqual(powerCommands, [{ id: 'AABBCCDDEEFF', expected: false, on: true }]);
        const preview = await fetch(origin + '/admin-preview', { headers });
        assert.equal(preview.status, 200);
        const html = await preview.text();
        assert.match(html, /src="\/app\.js"/);
        assert.match(html, /id="pairing-qr"/);
        assert.match(html, /id="pairing-code"/);
        assert.match(html, /id="advanced".*aria-expanded="false"/);
        assert.match(html, /id="advanced-devices" data-device-editor/);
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
        assert.equal((await rename({ id: 'AABBCCDDEEFF', name: 'New', expectedName: 'Old', expectedDeviceName: 'Device', confirmed: false })).status, 400);
        assert.equal((await rename({ id: 'AABBCCDDEEFF', name: 'New', expectedName: 'Old', confirmed: true })).status, 400);
        assert.equal((await rename({ id: 'AABBCCDDEEFF', name: 'Bad;command', expectedName: 'Old', expectedDeviceName: 'Device', confirmed: true })).status, 400);
        await writeFile(store.path, '{"devices":{"AABBCCDDEEFF":{}}}');
        assert.equal((await rename({ id: 'AABBCCDDEEFF', name: 'New', expectedName: 'Old', expectedDeviceName: 'Device', confirmed: true })).status, 409);
        assert.equal(renamed.length, 0);
        const current = await fetch(origin + '/api/devices', { headers });
        assert.equal((await rename({ id: 'AA:BB:CC:DD:EE:FF', name: 'New', expectedName: 'Old', expectedDeviceName: 'Device', confirmed: true }, current.headers.get('etag'))).status, 200);
        assert.deepEqual(renamed, [{ id: 'AABBCCDDEEFF', name: 'New', expectedName: 'Old', expectedDeviceName: 'Device' }]);
    } finally {
        await new Promise(resolve => server.close(resolve));
        await rm(directory, { recursive: true, force: true });
    }
});
