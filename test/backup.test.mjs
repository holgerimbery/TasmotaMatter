import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackupService, encodeArchive, decodeArchive } from '../dist/backup.js';

const passphrase = 'a sufficiently long test passphrase';
const version = JSON.parse(await readFile(new URL('../package.json', import.meta.url))).version;
async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'tasmota-backup-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const matter = join(root, 'matter', 'tasmota-bridge');
    const config = join(root, 'config', 'devices.json');
    await mkdir(matter, { recursive: true });
    await mkdir(join(root, 'config'));
    await writeFile(join(matter, 'state'), 'original identity');
    await writeFile(config, '{"devices":{"ABC":{"name":"Lamp"}}}');
    const runtime = { stopped: true, phase: 'maintenance', storagePath: matter };
    return { root, matter, config, runtime, service: new BackupService(runtime, config) };
}
test('encrypted backup restores both locations and keeps an explicit rollback copy', async t => {
    const { matter, config, runtime, service } = await fixture(t);
    const archive = await service.backup(passphrase);
    assert.ok(!archive.includes(Buffer.from('original identity')));
    await assert.rejects(decodeArchive(archive, 'wrong passphrase value', version), /passphrase/);
    const corrupt = Buffer.from(archive);
    corrupt[corrupt.length - 1] ^= 1;
    await assert.rejects(service.restore(corrupt, passphrase), /damaged/);
    await writeFile(join(matter, 'state'), 'target identity');
    await writeFile(config, '{"devices":{}}');
    await service.restore(archive, passphrase);
    assert.equal(await readFile(join(matter, 'state'), 'utf8'), 'original identity');
    assert.equal(JSON.parse(await readFile(config)).devices.ABC.name, 'Lamp');
    await assert.rejects(service.restore(archive, passphrase), /rollback copy/);
    await service.rollback();
    assert.equal(await readFile(join(matter, 'state'), 'utf8'), 'target identity');
    assert.deepEqual(JSON.parse(await readFile(config)), { devices: {} });
    runtime.stopped = false;
    await assert.rejects(service.backup(passphrase), /Stop the bridge/);
    await assert.rejects(service.restore(archive, passphrase), /Stop the bridge/);
});
test('restore rejects traversal, duplicate entries and incompatible versions without changing data', async t => {
    const { matter, service } = await fixture(t);
    const original = await decodeArchive(await service.backup(passphrase), passphrase, version);
    for (const change of [
        a => { a.files.push({ path: 'matter/../../escape', data: '' }); },
        a => { a.files.push({ path: 'matter\\escape', data: '' }); },
        a => { a.files.push(a.files[0]); },
        a => { a.appVersion = '999.0.0'; },
        a => { a.files = a.files.filter(f => f.path !== 'devices.json'); },
        a => { a.files.find(f => f.path === 'devices.json').data = Buffer.from('{"devices":{"ABC":{"type":"fan"}}}').toString('base64'); },
    ]) {
        const archive = structuredClone(original);
        change(archive);
        await assert.rejects(service.restore(await encodeArchive(archive, passphrase), passphrase));
        assert.equal(await readFile(join(matter, 'state'), 'utf8'), 'original identity');
    }
    await symlink('/etc/hostname', join(matter, 'linked'));
    await assert.rejects(service.backup(passphrase), /regular files/);
});
test('interrupted two-volume restore rolls back before startup and applied copies can be discarded', async t => {
    const { matter, config, service } = await fixture(t);
    const backup = await service.backup(passphrase);
    await rename(matter, matter + '.rollback');
    await mkdir(matter);
    await writeFile(join(matter, 'state'), 'partial restore');
    await writeFile(config + '.restore-journal', JSON.stringify({ phase: 'applying', hadMatter: true, hadConfig: true }));
    await service.recover();
    assert.equal(await readFile(join(matter, 'state'), 'utf8'), 'original identity');
    await service.restore(backup, passphrase);
    await service.discardRollback();
    assert.ok(!(await readdir(join(config, '..'))).some(name => name.endsWith('.rollback') || name.endsWith('.restore-journal')));
    await service.restore(backup, passphrase);
});
test('maintenance operations are exclusive and release the lock after failure', async t => {
    const { service } = await fixture(t);
    let finish;
    const running = service.exclusive(() => new Promise(resolve => { finish = resolve; }));
    await assert.rejects(service.exclusive(async () => {}), /already in progress/);
    finish();
    await running;
    await assert.rejects(service.exclusive(async () => { throw Error('failed'); }), /failed/);
    assert.equal(service.busy, false);
});
