import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

for (const [label, command, args] of [
    ['compiled', process.execPath, ['dist/main.js']],
    ['standalone tsx', 'node_modules/.bin/tsx', ['src/main.ts']],
]) test(`${label} keeps the maintenance UI alive during an actual bridge shutdown`, { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'tasmota-runtime-app-'));
    const child = spawn(command, args, {
        cwd: new URL('..', import.meta.url),
        env: {
            ...process.env, HOME: root, MATTER_STORAGE_PATH: join(root, 'matter'),
            DEVICES_FILE: join(root, 'config', 'devices.json'),
            MQTT_BROKER_URL: 'mqtt://127.0.0.1:1',
            WEB_HOST: '127.0.0.1', WEB_PORT: '0',
            WEB_USERNAME: 'admin', WEB_PASSWORD: 'test-password', WEB_SECURE_COOKIE: 'true',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const append = data => { output += data.toString().replace(/\x1b\[[0-9;]*m/g, ''); };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) {
            const exited = once(child, 'exit');
            child.kill('SIGTERM');
            await exited;
        }
        await rm(root, { recursive: true, force: true });
    });
    let port;
    for (let i = 0; i < 200; i++) {
        port = /Web interface listening on 127\.0\.0\.1:(\d+)/.exec(output)?.[1];
        if (port) break;
        if (child.exitCode !== null) throw Error(`Application exited: ${output}`);
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(port, `No web listener: ${output}`);
    const origin = `http://127.0.0.1:${port}`;
    const login = await fetch(origin + '/api/login', {
        method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'test-password' }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    let phase;
    for (let i = 0; i < 200; i++) {
        phase = await (await fetch(origin + '/api/admin/maintenance', { headers: { Cookie: cookie } })).json();
        if (phase.phase === 'failed' || /Opened tasmota-bridge storage/.test(output)) break;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.notEqual(phase.phase, 'failed', output);
    assert.match(output, /Opened tasmota-bridge storage/, output);
    const stopped = await fetch(origin + '/api/admin/maintenance/stop', {
        method: 'POST', headers: { Origin: origin.replace('http:', 'https:'), Cookie: cookie, 'Content-Type': 'application/json' },
        body: '{}',
    });
    assert.equal(stopped.status, 200, await stopped.text());
    const state = await (await fetch(origin + '/api/admin/maintenance', { headers: { Cookie: cookie } })).json();
    assert.equal(state.stopped, true);
    assert.match(output, /Closed tasmota-bridge storage/, output);
    const backup = await fetch(origin + '/api/admin/maintenance/backup', {
        method: 'POST', headers: { Origin: origin.replace('http:', 'https:'), Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase: 'long backup passphrase' }),
    });
    assert.equal(backup.status, 200, backup.status === 200 ? '' : await backup.text());
    const archive = Buffer.from(await backup.arrayBuffer());
    assert.ok(archive.length > 52);
    const configPath = join(root, 'config', 'devices.json');
    await writeFile(configPath, '{"devices":{"ABC":{"name":"Target"}}}');
    const request = (path, body) => fetch(origin + '/api/admin/maintenance/' + path, {
        method: 'POST', headers: { Origin: origin.replace('http:', 'https:'), Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    const payload = { passphrase: 'long backup passphrase', archive: archive.toString('base64') };
    const preview = await request('inspect', payload);
    assert.equal(preview.status, 200);
    assert.ok((await preview.json()).matterFiles > 0);
    const restore = await request('restore', { ...payload, confirmed: true });
    assert.equal(restore.status, 200, await restore.text());
    assert.deepEqual(JSON.parse(await readFile(configPath)), { devices: {} });
    const rollback = await request('rollback', { confirmed: true });
    assert.equal(rollback.status, 200, await rollback.text());
    assert.equal(JSON.parse(await readFile(configPath)).devices.ABC.name, 'Target');
});
