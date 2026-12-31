import { strict as assert } from 'node:assert';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { TasmotaManager } from '../dist/tasmota.js';

class FakeMqtt extends EventEmitter {
    connected = true;
    subscriptions = [];
    publications = [];
    unsubscriptions = [];
    subscribe(topic, callback) {
        this.subscriptions.push(topic);
        callback?.();
    }
    publish(topic, message) {
        this.publications.push([topic, message]);
    }
    async publishConfirmed(topic, message) {
        this.publications.push([topic, message]);
    }
    unsubscribe(topic) {
        this.unsubscriptions.push(topic);
    }
}

test('discovery ignores sensors and validates config before adding a device', () => {
    const mqtt = new FakeMqtt();
    const manager = new TasmotaManager(mqtt);
    const devices = [];
    manager.on('device', device => devices.push(device));
    mqtt.emit('message', 'tasmota/discovery/ABC/sensors', '{"sn":{"Time":"now"}}');
    mqtt.emit('message', 'tasmota/discovery/ABC/config', '');
    const config = { mac: 'ABC', t: 'lamp', ft: '%prefix%/%topic%/', dn: 'Desk' };
    mqtt.emit('message', 'tasmota/discovery/ABC/config', JSON.stringify(config));
    mqtt.emit('message', 'tasmota/discovery/ABC/config', JSON.stringify(config));
    assert.equal(devices.length, 1);
    assert.equal(devices[0].config.friendlyName, 'Desk');
    assert.deepEqual(mqtt.subscriptions, ['tele/lamp/LWT', 'tele/lamp/STATE', 'stat/lamp/#']);
    assert.deepEqual(mqtt.publications, [['cmnd/lamp/Power', '']]);
});

test('availability follows discovery LWT, custom payloads, reconnects and topic changes', () => {
    const mqtt = new FakeMqtt();
    const manager = new TasmotaManager(mqtt, { resolve: () => ({ name: 'Lamp', type: 'light', exclude: true }) });
    const config = { mac: 'ABC', t: 'lamp', ft: 'home/%topic%/%prefix%/', tp: ['cmd', 'stat', 'telemetry'], onln: 'up', ofln: 'down' };
    const discover = value => mqtt.emit('message', 'tasmota/discovery/ABC/config', JSON.stringify(value));
    const state = () => manager.discoveries[0].availability;
    discover(config);
    assert.equal(state(), 'unknown');
    assert.ok(mqtt.subscriptions.includes('home/lamp/telemetry/LWT'));
    mqtt.emit('message', 'home/lamp/telemetry/LWT', 'up');
    assert.equal(state(), 'online');
    discover(config);
    assert.equal(state(), 'online');
    mqtt.emit('message', 'home/lamp/telemetry/LWT', 'down');
    assert.equal(state(), 'offline');
    mqtt.emit('message', 'home/lamp/telemetry/LWT', '');
    assert.equal(state(), 'unknown');
    mqtt.emit('message', 'home/lamp/telemetry/LWT', 'up');
    mqtt.emit('disconnected');
    assert.equal(state(), 'unknown');
    mqtt.emit('connected');
    assert.equal(mqtt.subscriptions.filter(topic => topic === 'home/lamp/telemetry/LWT').length, 2);
    mqtt.emit('message', 'home/lamp/telemetry/LWT', 'down');
    assert.equal(state(), 'offline');
    discover({ ...config, t: 'new-lamp' });
    assert.equal(state(), 'unknown');
    assert.deepEqual(mqtt.unsubscriptions, ['home/lamp/telemetry/LWT']);
    mqtt.emit('message', 'home/lamp/telemetry/LWT', 'up');
    assert.equal(state(), 'unknown');
    mqtt.emit('message', 'home/new-lamp/telemetry/LWT', 'up');
    assert.equal(state(), 'online');
    discover({ ...config, t: 'bad/#' });
    assert.equal(state(), 'unknown');
    assert.equal(mqtt.unsubscriptions.at(-1), 'home/new-lamp/telemetry/LWT');
});

test('power control for excluded devices requires fresh availability and reported power', async () => {
    const mqtt = new FakeMqtt();
    const manager = new TasmotaManager(mqtt, { resolve: () => ({ name: 'Plug', type: 'outlet', exclude: true }) });
    let exposed = 0;
    manager.on('device', () => exposed++);
    mqtt.emit('message', 'tasmota/discovery/AABBCCDDEEFF/config', JSON.stringify({
        mac: 'AABBCCDDEEFF', t: 'plug', ft: '%prefix%/%topic%/', state: ['Aus', 'An'],
    }));
    assert.equal(exposed, 0);
    await assert.rejects(manager.setPower('AABBCCDDEEFF', false, true), /unavailable/);
    mqtt.emit('message', 'tele/plug/LWT', 'Online');
    mqtt.emit('message', 'stat/plug/POWER', 'Aus');
    assert.equal(manager.discoveries[0].power, false);
    assert.equal(manager.discoveries[0].controllable, true);
    await assert.rejects(manager.setPower('AABBCCDDEEFF', true, false), /changed/);
    await manager.setPower('AABBCCDDEEFF', false, true);
    assert.deepEqual(mqtt.publications.at(-1), ['cmnd/plug/Power', 'ON']);
    assert.equal(manager.discoveries[0].power, undefined);
    await assert.rejects(manager.setPower('AABBCCDDEEFF', false, true), /unavailable/);
    mqtt.emit('message', 'stat/plug/RESULT', '{"POWER":"An"}');
    assert.equal(manager.discoveries[0].power, true);
    mqtt.publishConfirmed = async () => { throw new Error('publish failed'); };
    await assert.rejects(manager.setPower('AABBCCDDEEFF', true, false), /publish failed/);
    assert.equal(manager.discoveries[0].power, undefined);
    mqtt.emit('message', 'stat/plug/POWER', 'An');
    mqtt.emit('message', 'tele/plug/LWT', 'Offline');
    mqtt.emit('message', 'tele/plug/LWT', 'Online');
    assert.equal(manager.discoveries[0].power, undefined);
    mqtt.emit('message', 'stat/plug/POWER', 'An');
    mqtt.connected = false;
    mqtt.emit('disconnected');
    assert.equal(manager.discoveries[0].power, undefined);
    await assert.rejects(manager.setPower('AABBCCDDEEFF', true, false), /unavailable/);
});

test('availability stays unknown for shared LWT topics until the collision is resolved', () => {
    const mqtt = new FakeMqtt();
    const manager = new TasmotaManager(mqtt);
    const discover = (mac, topic) => mqtt.emit('message', `tasmota/discovery/${mac}/config`, JSON.stringify({
        mac, t: topic, ft: '%prefix%/%topic%/',
    }));
    discover('ABC', 'lamp');
    mqtt.emit('message', 'tele/lamp/LWT', 'Online');
    assert.equal(manager.discoveries[0].availability, 'online');
    discover('DEF', 'lamp');
    mqtt.emit('message', 'tele/lamp/LWT', 'Offline');
    assert.deepEqual(manager.discoveries.map(device => device.availability), ['unknown', 'unknown']);
    discover('DEF', 'other');
    assert.deepEqual(manager.discoveries.map(device => device.availability), ['unknown', 'unknown']);
    mqtt.emit('message', 'tele/lamp/LWT', 'Online');
    assert.equal(manager.discoveries[0].availability, 'online');
});

test('device handles custom topics and reports power from MQTT without publishing commands', () => {
    const mqtt = new FakeMqtt();
    const manager = new TasmotaManager(mqtt);
    let device;
    manager.on('device', value => { device = value; });
    mqtt.emit('message', 'tasmota/discovery/ABC/config', JSON.stringify({
        mac: 'ABC', t: 'lamp', ft: 'home/%topic%/%prefix%/',
        tp: ['cmd', 'status', 'telemetry'], state: ['Aus', 'An'], fn: ['Light'],
    }));
    const updates = [];
    device.on('power', on => updates.push(on));
    mqtt.emit('message', 'home/lamp/telemetry/STATE', '{"POWER":"An"}');
    mqtt.emit('message', 'home/lamp/status/RESULT', '{"POWER1":"Aus"}');
    mqtt.emit('message', 'home/lamp/status/POWER', 'An');
    mqtt.emit('message', 'home/lamp/status/POWER', 'An');
    mqtt.emit('message', 'home/other/status/POWER', 'Aus');
    assert.deepEqual(updates, [true, false, true]);
    assert.equal(device.onOff, true);
    assert.deepEqual(mqtt.publications, [['home/lamp/cmd/Power', '']]);
    device.setPower(false);
    assert.deepEqual(mqtt.publications.at(-1), ['home/lamp/cmd/Power', 'OFF']);
    mqtt.emit('message', 'home/lamp/status/POWER', 'An');
    assert.deepEqual(updates, [true, false, true, true]);
    mqtt.emit('connected');
    assert.deepEqual(mqtt.publications.at(-1), ['home/lamp/cmd/Power', '']);
});

test('invalid config and state messages are reported without creating devices or throwing', () => {
    const mqtt = new FakeMqtt();
    const manager = new TasmotaManager(mqtt);
    const errors = [];
    const original = console.error;
    console.error = (...args) => errors.push(args);
    try {
        let count = 0;
        manager.on('device', () => count++);
        mqtt.emit('message', 'tasmota/discovery/ABC/config', '{');
        mqtt.emit('message', 'tasmota/discovery/ABC/config', '{}');
        assert.equal(count, 0);
        mqtt.emit('message', 'tasmota/discovery/ABC/config', '{"mac":"ABC","t":"lamp","ft":"%prefix%/%topic%/"}');
        mqtt.emit('message', 'tele/lamp/STATE', '{');
        assert.equal(count, 1);
        assert.equal(errors.length, 3);
    } finally {
        console.error = original;
    }
});
