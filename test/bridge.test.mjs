import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

test('bridged devices expose names and synchronize power in both directions', async () => {
    const storagePath = await mkdtemp(join(tmpdir(), 'tasmota-matter-test-'));
    const { config } = await import('@matter/nodejs/config');
    config.defaultStoragePath = storagePath;
    config.trapProcessSignals = false;
    await import('@matter/nodejs');
    const { ServerNode } = await import('@matter/node');
    const { AggregatorEndpoint } = await import('@matter/node/endpoints/aggregator');
    const { Endpoint } = await import('@matter/node');
    const { TasmotaBridge } = await import('../dist/bridge.js');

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
        bridge.aggregator = aggregator;
        await bridge.addDeviceToBridge(device);
        const endpoint = aggregator.parts.get('test-device');
        for (let i = 0; i < 50 && !endpoint.state.onOff.onOff; i++) await delay(10);
        assert.equal(endpoint.state.onOff.onOff, true);
        assert.equal(endpoint.state.bridgedDeviceBasicInformation.nodeLabel, 'Desk lamp');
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
    } finally {
        await node?.close();
        await rm(storagePath, { recursive: true, force: true });
    }
});
