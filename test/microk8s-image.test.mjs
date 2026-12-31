import { strict as assert } from 'node:assert';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../advanced/kubernetes/microk8s-image.sh', import.meta.url));

async function fixture(t, options = {}) {
    const dir = await mkdtemp(join(tmpdir(), 'tasmota-microk8s-test-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const copyDir = await mkdtemp('/dev/shm/tasmota-microk8s-test-');
    t.after(() => rm(copyDir, { recursive: true, force: true }));
    const log = join(dir, 'calls');
    const state = join(dir, 'phase');
    await writeFile(log, '');
    await writeFile(state, 'running');
    await writeFile(join(dir, 'sudo'), '#!/bin/bash\nif [[ "$1" == -v ]]; then exit 0; fi\nexec "$@"\n');
    await writeFile(join(dir, 'microk8s'), `#!/bin/bash
printf '%s\\n' "$*" >> "$CALL_LOG"
if [[ "$*" == *"get deployments"* ]]; then
  printf '%s\\n' "$DEPLOYMENTS"
elif [[ "$*" == *" exec deployment.apps/"* && "$UNRESOLVED_RESTORE" == 1 ]]; then
  echo 'A previous restore has an unresolved rollback copy.' >&2; exit 1
elif [[ "$*" == *"helm3 upgrade"* && "$FORCE_RUNNING" == 1 ]]; then
  echo running > "$CURL_STATE"
elif [[ "$*" == *"get deployment.apps/"* ]]; then
  echo 'tasmotamatter:baseline'
elif [[ "$*" == *"helm3 history"* && "$*" == *"-o json"* ]]; then
  echo '[{"revision":1,"status":"superseded"},{"revision":2,"status":"deployed"}]'
elif [[ "$*" == *"helm3 get values"* ]]; then
  echo '{"image":{"repository":"tasmotamatter","tag":"baseline"}}'
elif [[ "$*" == *"helm3 history"* ]]; then
  echo 'REVISION STATUS'
fi
`);
    await writeFile(join(dir, 'curl'), `#!/bin/bash
method=GET output= url=
while (($#)); do
  case "$1" in
    --request) method=$2; shift 2;;
    --output) output=$2; shift 2;;
    http*) url=$1; shift;;
    *) shift;;
  esac
done
path=\${url#*://*}
path=/\${path#*/}
printf '%s %s\\n' "$method" "$path" >> "$CURL_LOG"
if [[ "$path" == "$FAIL_PATH" ]]; then echo 'Simulated API error' >&2; exit 22; fi
case "$path" in
  /api/admin/maintenance)
    printf '{"phase":"%s","stopped":%s}' "$(cat "$CURL_STATE")" "$([[ $(cat "$CURL_STATE") == maintenance ]] && echo true || echo false)" > "$output";;
  /api/admin/maintenance/stop) echo maintenance > "$CURL_STATE"; : > "$output";;
  /api/admin/maintenance/start) echo running > "$CURL_STATE"; : > "$output";;
  /api/admin/maintenance/backup) printf 'TMBACK01encrypted-test-archive' > "$output";;
  /api/admin/maintenance/inspect) echo '{"appVersion":"0.3.0","matterVersion":"0.12.6"}' > "$output";;
  /api/admin/maintenance/restore) : > "$output";;
  *) : > "$output";;
esac
`);
    await chmod(join(dir, 'sudo'), 0o755);
    await chmod(join(dir, 'microk8s'), 0o755);
    await chmod(join(dir, 'curl'), 0o755);
    if (options.failCopy) {
        await writeFile(join(dir, 'cp'), '#!/bin/bash\necho "Simulated copy failure" >&2\nexit 1\n');
        await chmod(join(dir, 'cp'), 0o755);
    }
    const run = (args, input = '') => spawnSync('bash', [script, ...args], {
        encoding: 'utf8', input, env: {
            ...process.env, HOME: dir, PATH: `${dir}:${process.env.PATH}`, CALL_LOG: log, CURL_LOG: log,
            CURL_STATE: state, FAIL_PATH: options.failPath ?? '', FORCE_RUNNING: options.forceRunning ? '1' : '0',
            UNRESOLVED_RESTORE: options.unresolvedRestore ? '1' : '0',
            DEPLOYMENTS: JSON.stringify({ items: options.deployments ?? [
                { metadata: { name: 'bridge-tasmotamatter', labels: { 'app.kubernetes.io/managed-by': 'Helm' },
                    annotations: { 'meta.helm.sh/release-name': 'bridge', 'meta.helm.sh/release-namespace': 'home' } },
                  spec: { template: { metadata: { labels: { 'app.kubernetes.io/name': 'tasmotamatter',
                      'app.kubernetes.io/instance': 'bridge' } } } } },
                { metadata: { name: 'tasmotamatter-https' }, spec: { template: { metadata: { labels: {} } } } },
            ] }),
        },
    });
    const calls = async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean);
    return { run, calls, copyDir, dir };
}

test('status shows history and deployed image without modifying the release', async t => {
    const { run, calls } = await fixture(t);
    const result = run(['status', 'home', 'bridge']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /tasmotamatter:baseline/);
    assert.ok(!(await calls()).some(line => /helm3 (upgrade|rollback)/.test(line)));
});

test('refuses ambiguous or unowned Deployments without modifying the release', async t => {
    const match = { metadata: { name: 'bridge-tasmotamatter',
        annotations: { 'meta.helm.sh/release-name': 'bridge', 'meta.helm.sh/release-namespace': 'home' } },
        spec: { template: { metadata: { labels: { 'app.kubernetes.io/name': 'tasmotamatter',
            'app.kubernetes.io/instance': 'bridge' } } } } };
    for (const deployments of [[], [match, { ...match, metadata: { ...match.metadata, name: 'duplicate' } }],
        [{ ...match, metadata: { ...match.metadata, annotations: {} } }]]) {
        const { run, calls } = await fixture(t, { deployments });
        const result = run(['upgrade', 'home', 'bridge', 'holgerimbery/tasmotamatter', 'test-sha'],
            'BACKUP\nCOMPATIBLE\nUPGRADE\n');
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /Expected exactly one Helm-owned/);
        assert.ok(!(await calls()).some(line => line.includes('helm3 upgrade')));
    }
});

test('upgrade requires a concrete tag and all confirmations', async t => {
    const { run, calls, copyDir } = await fixture(t);
    const args = ['upgrade', 'home', 'bridge', 'holgerimbery/tasmotamatter'];
    assert.notEqual(run([...args, 'latest']).status, 0);
    assert.notEqual(run([...args, 'test-sha'],
        `https://bridge.example\n\nadmin\nsecret\nlong backup passphrase\nlong backup passphrase\n${copyDir}\nRECOVERY\nCOMPATIBLE\nBACKUP\nNO\n`).status, 0);
    assert.ok(!(await calls()).some(line => line.includes('helm3 upgrade')));
    const result = run([...args, 'test-sha'],
        `https://bridge.example\n\nadmin\nsecret\nlong backup passphrase\nlong backup passphrase\n${copyDir}\nRECOVERY\nCOMPATIBLE\nBACKUP\nUPGRADE\n`);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Encrypted backup created and authenticated:/);
    assert.match(result.stdout, /Pre-upgrade encrypted backup:/);
    const backup = result.stdout.match(/Pre-upgrade encrypted backup: (.+)/)[1];
    assert.equal((await stat(backup)).mode & 0o777, 0o600);
    assert.equal(await readFile(backup, 'utf8'), 'TMBACK01encrypted-test-archive');
    const copy = result.stdout.match(/Verified independent backup copy: (.+)/)[1];
    assert.equal(await readFile(copy, 'utf8'), await readFile(backup, 'utf8'));
    assert.equal((await stat(copy)).mode & 0o777, 0o600);
    assert.match(await readFile(copy + '.metadata.txt', 'utf8'), /Pre-upgrade Helm revision: 2/);
    assert.ok((await calls()).some(line => line === 'POST /api/admin/maintenance/stop'));
    assert.ok((await calls()).some(line => line === 'POST /api/admin/maintenance/backup'));
    assert.ok((await calls()).some(line => line === 'POST /api/admin/maintenance/inspect'));
    assert.ok((await calls()).some(line => line === 'POST /api/admin/maintenance/start'));
    const upgrade = (await calls()).find(line => line.includes('helm3 upgrade'));
    assert.match(upgrade, /--reuse-values/);
    assert.match(upgrade, /--set-string image\.repository=holgerimbery\/tasmotamatter/);
    assert.match(upgrade, /--set-string image\.tag=test-sha/);
    assert.match(upgrade, /--wait --timeout 5m/);
});

test('rollback requires an existing revision and explicit confirmations', async t => {
    const { run, calls } = await fixture(t);
    const backup = join(tmpdir(), `tasmota-test-${process.pid}.tmbackup`);
    await writeFile(backup, 'TMBACK01archive');
    t.after(() => rm(backup, { force: true }));
    const args = ['rollback', 'home', 'bridge', '1', backup];
    const prompts = 'https://bridge.example\n\nadmin\nsecret\nlong backup passphrase\nCOMPATIBLE\nRESTORE\nROLLBACK\nRESTORE\n';
    assert.notEqual(run(['rollback', 'home', 'bridge', '999', backup], prompts).status, 0);
    assert.notEqual(run(args, prompts.replace('ROLLBACK\n', 'NO\n')).status, 0);
    assert.equal(await readFile(backup, 'utf8'), 'TMBACK01archive');
    assert.ok(!(await calls()).some(line => line.includes('helm3 rollback')));
    const result = run(args, prompts);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Target revision 1 configured image: tasmotamatter:baseline/);
    assert.ok((await calls()).some(line => line.includes('helm3 rollback bridge 1 -n home --wait --timeout 5m')));
    assert.ok((await calls()).some(line => line === 'POST /api/admin/maintenance/inspect'));
    assert.ok((await calls()).some(line => line === 'POST /api/admin/maintenance/restore'));
    assert.ok((await calls()).some(line => line === 'POST /api/admin/maintenance/start'));
});

test('backup inspection failure prevents the upgrade and leaves the bridge stopped', async t => {
    const { run, calls, copyDir } = await fixture(t, { failPath: '/api/admin/maintenance/inspect' });
    const result = run(['upgrade', 'home', 'bridge', 'holgerimbery/tasmotamatter', 'test-sha'],
        `https://bridge.example\n\nadmin\nsecret\nlong backup passphrase\nlong backup passphrase\n${copyDir}\nRECOVERY\nCOMPATIBLE\nBACKUP\nUPGRADE\n`);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /maintenance began/);
    const logged = await calls();
    assert.ok(logged.includes('POST /api/admin/maintenance/stop'));
    assert.ok(!logged.some(line => line.includes('helm3 upgrade')));
    assert.ok(!logged.includes('POST /api/admin/maintenance/start'));
});

test('restore failure never starts the bridge', async t => {
    const { run, calls } = await fixture(t, { failPath: '/api/admin/maintenance/restore' });
    const backup = join(tmpdir(), `tasmota-test-restore-${process.pid}.tmbackup`);
    await writeFile(backup, 'TMBACK01archive');
    t.after(() => rm(backup, { force: true }));
    const result = run(['rollback', 'home', 'bridge', '1', backup],
        'https://bridge.example\n\nadmin\nsecret\nlong backup passphrase\nCOMPATIBLE\nRESTORE\nROLLBACK\nRESTORE\n');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /maintenance began/);
    assert.ok(!(await calls()).includes('POST /api/admin/maintenance/start'));
    assert.equal(await readFile(backup, 'utf8'), 'TMBACK01archive');
});

test('unexpected running state after upgrade is treated as an error', async t => {
    const { run, calls, copyDir } = await fixture(t, { forceRunning: true });
    const result = run(['upgrade', 'home', 'bridge', 'holgerimbery/tasmotamatter', 'test-sha'],
        `https://bridge.example\n\nadmin\nsecret\nlong backup passphrase\nlong backup passphrase\n${copyDir}\nRECOVERY\nCOMPATIBLE\nBACKUP\nUPGRADE\n`);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Bridge has not stopped cleanly/);
    assert.match(result.stderr, /Encrypted backup:/);
    assert.ok(!(await calls()).includes('POST /api/admin/maintenance/start'));
});

test('upgrade refuses a backup copy on the same filesystem before stopping the bridge', async t => {
    const { run, calls, dir } = await fixture(t);
    const result = run(['upgrade', 'home', 'bridge', 'holgerimbery/tasmotamatter', 'test-sha'],
        `https://bridge.example\n\nadmin\nsecret\nlong backup passphrase\nlong backup passphrase\n${dir}\n`);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /different mounted filesystem/);
    assert.ok(!(await calls()).includes('POST /api/admin/maintenance/stop'));
    assert.ok(!(await calls()).some(line => line.includes('helm3 upgrade')));
});

test('upgrade refuses an unresolved earlier restore before stopping the bridge', async t => {
    const { run, calls, copyDir } = await fixture(t, { unresolvedRestore: true });
    const result = run(['upgrade', 'home', 'bridge', 'holgerimbery/tasmotamatter', 'test-sha'],
        `https://bridge.example\n\nadmin\nsecret\nlong backup passphrase\nlong backup passphrase\n${copyDir}\nRECOVERY\n`);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /unresolved rollback copy/);
    assert.ok(!(await calls()).includes('POST /api/admin/maintenance/stop'));
    assert.ok(!(await calls()).some(line => line.includes('helm3 upgrade')));
});

test('failed independent copy prevents upgrade and preserves the local backup', async t => {
    const { run, calls, copyDir } = await fixture(t, { failCopy: true });
    const result = run(['upgrade', 'home', 'bridge', 'holgerimbery/tasmotamatter', 'test-sha'],
        `https://bridge.example\n\nadmin\nsecret\nlong backup passphrase\nlong backup passphrase\n${copyDir}\nRECOVERY\nCOMPATIBLE\nBACKUP\nUPGRADE\n`);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Independent backup copy failed verification/);
    const backup = result.stdout.match(/Encrypted backup created and authenticated: (.+)/)[1];
    assert.equal(await readFile(backup, 'utf8'), 'TMBACK01encrypted-test-archive');
    assert.ok(!(await calls()).some(line => line.includes('helm3 upgrade')));
    assert.ok(!(await calls()).includes('POST /api/admin/maintenance/start'));
});
