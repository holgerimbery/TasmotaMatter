import { strict as assert } from 'node:assert';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('cluster preflight renders the chart from the repository root', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'tasmota-cluster-test-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'kubectl'), '#!/bin/bash\nexit 0\n');
    await writeFile(join(dir, 'helm'), `#!/bin/bash
if [[ "$1" == lint ]]; then chart=$2; else chart=$3; fi
[[ -f "$chart/Chart.yaml" ]] || { echo "Chart not found: $chart" >&2; exit 1; }
`);
    await chmod(join(dir, 'kubectl'), 0o755);
    await chmod(join(dir, 'helm'), 0o755);
    const script = fileURLToPath(new URL('../advanced/kubernetes/check-cluster.sh', import.meta.url));
    const result = spawnSync('bash', [script, '--context', 'test', '--namespace', 'home'], {
        encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stdout, /chart renders/);
});
