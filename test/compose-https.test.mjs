import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const command = process.env.DOCKER_COMPOSE_BIN || 'docker';
const prefix = process.env.DOCKER_COMPOSE_BIN ? [] : ['compose'];
const available = spawnSync(command, [...prefix, 'version'], { stdio: 'ignore' }).status === 0;
const root = fileURLToPath(new URL('..', import.meta.url));

test('optional Compose HTTPS keeps defaults unchanged and protects the backend when enabled', {
    skip: !available && 'Docker Compose not available',
}, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'tasmota-compose-test-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const envFile = join(dir, 'env');
    await writeFile(envFile, '');
    const env = { ...process.env };
    for (const key of ['WEB_HOST', 'WEB_PORT', 'WEB_SECURE_COOKIE', 'WEB_USERNAME', 'WEB_PASSWORD',
        'CADDY_HTTPS_HOST', 'CADDY_HTTPS_PORT']) {
        delete env[key];
    }
    const config = (files, extraEnv = {}) => {
        const result = spawnSync(command, [...prefix, '--project-directory', root, '--env-file', envFile,
            ...files, 'config', '--format', 'json'], { encoding: 'utf8', env: { ...env, ...extraEnv } });
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout);
    };
    const normal = config(['-f', 'compose.yaml']);
    assert.equal(normal.services.tasmotamatter.environment.WEB_HOST, '0.0.0.0');
    assert.equal(normal.services.tasmotamatter.environment.WEB_SECURE_COOKIE, 'false');
    assert.equal(normal.services.caddy, undefined);
    const secure = config(['-f', 'compose.yaml', '-f', 'compose.https.yaml', '--profile', 'https'], {
        WEB_HOST: '0.0.0.0', WEB_SECURE_COOKIE: 'false', WEB_PORT: '8081',
        WEB_USERNAME: 'admin', WEB_PASSWORD: 'test-password',
        CADDY_HTTPS_HOST: '192.0.2.1', CADDY_HTTPS_PORT: '9443',
    });
    assert.equal(secure.services.tasmotamatter.environment.WEB_HOST, '127.0.0.1');
    assert.equal(secure.services.tasmotamatter.environment.WEB_SECURE_COOKIE, 'true');
    assert.equal(secure.services.caddy.environment.WEB_PORT, '8081');
    assert.equal(secure.services.caddy.environment.CADDY_HTTPS_PORT, '9443');
    assert.equal(secure.services.caddy.network_mode, 'host');
    assert.equal(secure.volumes.caddy_data.name, 'tasmotamatter-caddy-data');
    const missingCredentials = spawnSync(command, [...prefix, '--project-directory', root, '--env-file', envFile,
        '-f', 'compose.yaml', '-f', 'compose.https.yaml', '--profile', 'https', 'config', '--quiet'],
    { encoding: 'utf8', env: { ...env, CADDY_HTTPS_HOST: '192.0.2.1', WEB_PASSWORD: 'test-password' } });
    assert.notEqual(missingCredentials.status, 0);
    assert.match(missingCredentials.stderr, /WEB_USERNAME/);
});
