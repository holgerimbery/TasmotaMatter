import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BridgeRuntime } from '../dist/runtime.js';
import { BackupService } from '../dist/backup.js';
import { startWebServer } from '../dist/web.js';

test('fresh Matter processes close and reopen stored identity while the web process stays alive', async t => {
    const root = await mkdtemp(join(tmpdir(), 'tasmota-runtime-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const worker = join(root, 'worker.mjs');
    const moduleUrl = name => new URL(`../node_modules/@matter/${name}/dist/esm/index.js`, import.meta.url).href;
    await writeFile(worker, `
        import { config } from ${JSON.stringify(new URL('../node_modules/@matter/nodejs/dist/esm/config.js', import.meta.url).href)};
        config.defaultStoragePath = ${JSON.stringify(root)};
        config.trapProcessSignals = false;
        await import(${JSON.stringify(moduleUrl('nodejs'))});
        const { ServerNode } = await import(${JSON.stringify(moduleUrl('node'))});
        let server;
        process.on('message', async message => {
            if (message.type === 'start') {
                server = await ServerNode.create({ id: 'tasmota-bridge' });
                if (!server.state.basicInformation.nodeLabel) await server.set({basicInformation: {nodeLabel: 'Persisted bridge'}});
                process.send({type: 'ready', snapshot: {status: {
                    name: server.state.basicInformation.nodeLabel, vendor: 'Test',
                    matterPort: 5540, mqttConnected: false, uptimeSeconds: 0
                }, discoveries: []}});
            } else if (message.type === 'stop') {
                await server?.close();
                process.exit(0);
            }
        });
        process.send({type: 'storage', storagePath: ${JSON.stringify(join(root, 'tasmota-bridge'))}});
    `);
    const runtime = new BridgeRuntime(pathToFileURL(worker));
    const backup = new BackupService(runtime, join(root, 'config', 'devices.json'));
    const server = await startWebServer(() => runtime.snapshot.status, {
        host: '127.0.0.1', port: 0, username: 'admin', password: 'test-password', secureCookie: true, maintenance: backup,
    });
    t.after(async () => {
        if (!runtime.stopped) await runtime.stop();
        await new Promise(resolve => server.close(resolve));
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const login = await fetch(origin + '/api/login', {
        method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'test-password' }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const post = (action, body = {}, extra = {}) => fetch(origin + '/api/admin/maintenance/' + action, {
        method: 'POST', headers: { Origin: origin.replace('http:', 'https:'), Cookie: cookie, 'Content-Type': 'application/json', ...extra },
        body: JSON.stringify(body),
    });
    assert.equal((await post('stop', {}, { Cookie: '' })).status, 401);
    assert.equal((await post('stop', {}, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await post('stop', {}, { Origin: origin })).status, 403);
    await runtime.start();
    assert.equal((await post('backup', { passphrase: 'long backup passphrase' })).status, 409);
    assert.equal((await post('stop')).status, 200);
    assert.equal(runtime.stopped, true);
    assert.equal((await fetch(origin + '/api/status')).status, 200);
    assert.ok((await readdir(join(root, 'tasmota-bridge'))).length);
    assert.equal((await post('start')).status, 200);
    assert.equal(runtime.phase, 'running');
    assert.equal(runtime.snapshot.status.name, 'Persisted bridge');
    assert.equal((await post('stop')).status, 200);
    assert.equal(await backup.isMaintenance(), true);
    await runtime.start(true);
    assert.equal(runtime.stopped, true);
    assert.equal((await fetch(origin + '/maintenance')).status, 200); // Login page redirect.
    assert.equal((await post('restore', { confirmed: false })).status, 409);
});
