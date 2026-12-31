import { strict as assert } from 'node:assert';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/kubernetes/microk8s-image.sh', import.meta.url));

async function fixture(t, options = {}) {
    const dir = await mkdtemp(join(tmpdir(), 'tasmota-microk8s-test-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const log = join(dir, 'calls');
    await writeFile(log, '');
    await writeFile(join(dir, 'sudo'), '#!/bin/bash\nif [[ "$1" == -v ]]; then exit 0; fi\nexec "$@"\n');
    await writeFile(join(dir, 'microk8s'), `#!/bin/bash
printf '%s\\n' "$*" >> "$CALL_LOG"
if [[ "$*" == *"get deployments"* ]]; then
  printf '%s\\n' "$DEPLOYMENTS"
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
    await chmod(join(dir, 'sudo'), 0o755);
    await chmod(join(dir, 'microk8s'), 0o755);
    const run = (args, input = '') => spawnSync('bash', [script, ...args], {
        encoding: 'utf8', input, env: {
            ...process.env, PATH: `${dir}:${process.env.PATH}`, CALL_LOG: log,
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
    return { run, calls };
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

test('upgrade requires a concrete tag and all three confirmations', async t => {
    const { run, calls } = await fixture(t);
    const args = ['upgrade', 'home', 'bridge', 'holgerimbery/tasmotamatter'];
    assert.notEqual(run([...args, 'latest']).status, 0);
    assert.notEqual(run([...args, 'test-sha'], 'BACKUP\nNO\n').status, 0);
    assert.ok(!(await calls()).some(line => line.includes('helm3 upgrade')));
    const result = run([...args, 'test-sha'], 'BACKUP\nCOMPATIBLE\nUPGRADE\n');
    assert.equal(result.status, 0, result.stderr);
    const upgrade = (await calls()).find(line => line.includes('helm3 upgrade'));
    assert.match(upgrade, /--reuse-values/);
    assert.match(upgrade, /--set-string image\.repository=holgerimbery\/tasmotamatter/);
    assert.match(upgrade, /--set-string image\.tag=test-sha/);
    assert.match(upgrade, /--wait --timeout 5m/);
});

test('rollback requires an existing revision and explicit confirmations', async t => {
    const { run, calls } = await fixture(t);
    assert.notEqual(run(['rollback', 'home', 'bridge', '999'], 'BACKUP\nCOMPATIBLE\nROLLBACK\n').status, 0);
    assert.notEqual(run(['rollback', 'home', 'bridge', '1'], 'BACKUP\nCOMPATIBLE\nNO\n').status, 0);
    assert.ok(!(await calls()).some(line => line.includes('helm3 rollback')));
    const result = run(['rollback', 'home', 'bridge', '1'], 'BACKUP\nCOMPATIBLE\nROLLBACK\n');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Target revision 1 configured image: tasmotamatter:baseline/);
    assert.ok((await calls()).some(line => line.includes('helm3 rollback bridge 1 -n home --wait --timeout 5m')));
});
