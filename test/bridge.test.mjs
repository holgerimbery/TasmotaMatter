import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

test('startup waits until discovery is quiet, but not forever without a broker', async () => {
    const { waitForDiscovery } = await import('../dist/bridge.js');
    const mqtt = new EventEmitter();
    let ready = false;
    const waiting = waitForDiscovery(mqtt, 50, 5000).then(() => { ready = true; });
    await delay(80);
    assert.equal(ready, false, 'must not finish before the broker is connected');
    mqtt.emit('connected');
    await delay(30);
    mqtt.emit('message', 'tasmota/discovery/AABB/config', '{}');
    await delay(30);
    assert.equal(ready, false, 'a discovery message restarts the quiet period');
    await waiting;
    assert.equal(mqtt.listenerCount('message'), 0);

    await waitForDiscovery(new EventEmitter(), 10, 20);
});

test('bridged devices expose names and synchronize power in both directions', async () => {
    const storagePath = await mkdtemp(join(tmpdir(), 'tasmota-matter-test-'));
    const { config } = await import('@matter/nodejs/config');
    config.defaultStoragePath = storagePath;
    config.trapProcessSignals = false;
    await import('@matter/nodejs');
    const { ServerNode } = await import('@matter/node');
    const { AggregatorEndpoint } = await import('@matter/node/endpoints/aggregator');
    const { Endpoint } = await import('@matter/node');
    const { TasmotaBridge, bridgeOptions } = await import('../dist/bridge.js');

    const options = bridgeOptions();
    assert.equal(options.productDescription.name, 'TasmotaMatter');
    assert.equal(options.basicInformation.productName, 'TasmotaMatter');
    assert.equal(options.basicInformation.vendorName, 'Holger Imbery');
    assert.equal(new TasmotaBridge().status.vendor, 'Holger Imbery');

    let node;
    try {
        node = await ServerNode.create({
            id: 'test-bridge',
            productDescription: { name: 'Test Bridge', deviceType: 0x000e },
            basicInformation: {
                vendorName: 'Test',
                vendorId: 0xFFF1,
                productName: 'Test Bridge',
                productId: 0x8000,
                serialNumber: 'test',
            },
        });
        const aggregator = new Endpoint(AggregatorEndpoint, { id: 'aggregator' });
        await node.add(aggregator);
        const commands = [];
        const device = Object.assign(new EventEmitter(), {
            config: { id: 'test-device', friendlyName: 'Desk lamp' },
            onOff: true,
            setPower: value => commands.push(value),
        });
        const bridge = new TasmotaBridge();
        bridge.server = node;
        assert.match(bridge.pairingCode, /^\d{11,21}$/);
        assert.equal(bridge.qrPairingCode, node.state.commissioning.pairingCodes.qrPairingCode);
        assert.match(bridge.qrPairingCode, /^MT:/);
        bridge.aggregator = aggregator;
        await bridge.addDeviceToBridge(device);
        const endpoint = aggregator.parts.get('test-device');
        for (let i = 0; i < 50 && !endpoint.state.onOff.onOff; i++) await delay(10);
        assert.equal(endpoint.state.onOff.onOff, true);
        assert.equal(endpoint.state.bridgedDeviceBasicInformation.nodeLabel, 'Desk lamp');
        assert.equal(endpoint.state.bridgedDeviceBasicInformation.vendorName, 'Tasmota');
        assert.equal(endpoint.state.bridgedDeviceBasicInformation.serialNumber, 'test-device');
        device.emit('power', false);
        for (let i = 0; i < 50 && endpoint.state.onOff.onOff; i++) await delay(10);
        assert.equal(endpoint.state.onOff.onOff, false);
        assert.deepEqual(commands, []);
        await assert.rejects(
            Promise.resolve().then(() => endpoint.act(
                agent => agent.identify.triggerEffect({ effectIdentifier: 0, effectVariant: 0 }),
            )),
            /Identify effects are not supported/,
        );
        assert.deepEqual(commands, []);
        await endpoint.act(agent => agent.onOff.on());
        await endpoint.act(agent => agent.onOff.off());
        await endpoint.act(agent => agent.onOff.toggle());

        assert.deepEqual(commands, [true, false, true]);
        assert.equal(endpoint.state.onOff.onOff, true);

        const fake = (id, type) => {
            const sent = [];
            return Object.assign(new EventEmitter(), {
                config: { id, friendlyName: id, type },
                sent,
                setPower: value => sent.push(['power', value]),
                setDimmer: value => sent.push(['dimmer', value]),
            });
        };
        const outlet = fake('plug', 'outlet');
        await bridge.addDeviceToBridge(outlet);
        assert.equal(aggregator.parts.get('plug-outlet').type.deviceType, 0x10a);
        assert.equal(aggregator.parts.get('plug-outlet').state.bridgedDeviceBasicInformation.serialNumber, 'plug');

        const dimmer = fake('dim', 'dimmer');
        await bridge.addDeviceToBridge(dimmer);
        const dimmable = aggregator.parts.get('dim-dimmer');
        assert.equal(dimmable.type.deviceType, 0x101);
        assert.equal(dimmable.state.bridgedDeviceBasicInformation.vendorName, 'Tasmota');
        assert.equal(dimmable.state.bridgedDeviceBasicInformation.serialNumber, 'dim');
        dimmer.emit('dimmer', 40);
        for (let i = 0; i < 50 && dimmable.state.levelControl.currentLevel !== 102; i++) await delay(10);
        assert.equal(dimmable.state.levelControl.currentLevel, 102);
        assert.deepEqual(dimmer.sent, []);

        const move = (command, level) => dimmable.act(agent => agent.levelControl[command](
            { level, transitionTime: 0, optionsMask: {}, optionsOverride: {} },
        ));
        await move('moveToLevel', 200);
        assert.deepEqual(dimmer.sent, [], 'level changes must not switch an off light on');
        await move('moveToLevelWithOnOff', 127);
        assert.deepEqual(dimmer.sent, [['dimmer', 50], ['power', true]]);
        dimmer.sent.length = 0;
        await move('moveToLevel', 254);
        await move('moveToLevelWithOnOff', 1);
        assert.deepEqual(dimmer.sent, [['dimmer', 100], ['power', false]]);
    } finally {
        await node?.close();
        await rm(storagePath, { recursive: true, force: true });
    }
});
