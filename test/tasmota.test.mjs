import { strict as assert } from 'node:assert';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { TasmotaManager } from '../dist/tasmota.js';

class FakeMqtt extends EventEmitter {
    subscriptions = [];
    publications = [];
    subscribe(topic, callback) {
        this.subscriptions.push(topic);
        callback?.();
    }
    publish(topic, message) {
        this.publications.push([topic, message]);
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
    assert.deepEqual(mqtt.subscriptions, ['tele/lamp/STATE', 'stat/lamp/#']);
    assert.deepEqual(mqtt.publications, [['cmnd/lamp/Power', '']]);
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
