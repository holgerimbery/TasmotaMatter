import { strict as assert } from 'node:assert';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DeviceConfigStore } from '../dist/config.js';
import { TasmotaManager } from '../dist/tasmota.js';

async function withFile(run) {
    const directory = await mkdtemp(join(tmpdir(), 'tasmota-config-test-'));
    try {
        await run(join(directory, 'config', 'devices.json'));
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

test('new devices are appended, existing entries are applied and left unchanged', () => withFile(async path => {
    const store = new DeviceConfigStore(path);
    store.load();
    const mqtt = Object.assign(new EventEmitter(), { subscribe() { }, publish() { } });
    const manager = new TasmotaManager(mqtt, store);
    const devices = [];
    manager.on('device', device => devices.push(device.config));
    const discover = mac => mqtt.emit('message', `tasmota/discovery/${mac}/config`,
        JSON.stringify({ mac, t: mac, ft: '%prefix%/%topic%/', dn: `Name ${mac}` }));

    discover('AAA');
    const file = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual(file.devices.AAA, { name: 'Name AAA', type: 'light', exclude: false });

    // Manual edits made while running must survive later additions.
    file.devices['b:b'] = { name: 'Plug', type: 'outlet' };
    file.devices.CC = { exclude: true };
    await writeFile(path, JSON.stringify(file));
    discover('BB');
    discover('CC');
    discover('DD');

    const saved = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual(Object.keys(saved.devices), ['AAA', 'b:b', 'CC', 'DD']);
    assert.deepEqual(saved.devices['b:b'], { name: 'Plug', type: 'outlet' });
    assert.deepEqual(saved.devices.CC, { exclude: true });
    assert.deepEqual(devices.map(({ id, friendlyName, type }) => [id, friendlyName, type]), [
        ['AAA', 'Name AAA', 'light'], ['BB', 'Plug', 'outlet'], ['DD', 'Name DD', 'light'],
    ]);
    assert.equal(manager.discoveries.find(device => device.id === 'CC').matter, 'excluded');
    manager.setMatterState('AAA', 'exposed');
    mqtt.emit('message', 'tasmota/discovery/AAA/config', JSON.stringify({
        mac: 'AAA', t: 'AAA', ft: '%prefix%/%topic%/', fn: ['New device name'], ip: '192.168.1.2',
    }));
    const updated = manager.discoveries.find(device => device.id === 'AAA');
    assert.equal(updated.name, 'New device name');
    assert.equal(updated.ip, '192.168.1.2');
    assert.equal(updated.matter, 'exposed');
    assert.equal(updated.appliedName, 'Name AAA');
    assert.equal(devices.length, 3);
}));

test('invalid files are rejected and never overwritten', () => withFile(async path => {
    const store = new DeviceConfigStore(path);
    store.load();
    for (const text of ['{', '{}', '{"devices":{"A":{"type":"fan"}}}', '{"devices":{"A":{"excluded":true}}}',
        '{"devices":{"A":{"exclude":"yes"}}}', '{"devices":{"a":{},"A":{}}}']) {
        await writeFile(path, text);
        assert.throws(() => store.load(), /Invalid device configuration/, text);
        assert.throws(() => store.resolve('NEW', 'New'), /Invalid device configuration/, text);
        assert.equal(await readFile(path, 'utf8'), text);
    }
}));
