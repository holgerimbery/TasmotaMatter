import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const command = process.env.DOCKER_COMPOSE_BIN || 'docker';
const prefix = process.env.DOCKER_COMPOSE_BIN ? [] : ['compose'];
const available = spawnSync(command, [...prefix, 'version'], { stdio: 'ignore' }).status === 0;
const root = fileURLToPath(new URL('..', import.meta.url));
const stack = join(root, 'advanced', 'raspberry');

test('Raspberry Pi image stack keeps the bridge on loopback with HTTPS, broker and CA download', {
    skip: !available && 'Docker Compose not available',
}, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'tasmota-raspberry-test-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const envFile = join(dir, 'env');
    await writeFile(envFile, '');
    const env = { ...process.env };
    for (const key of ['WEB_USERNAME', 'WEB_PASSWORD', 'CADDY_HTTPS_HOST', 'CADDY_HTTPS_PORT', 'TASMOTAMATTER_IMAGE', 'MQTT_BROKER_URL', 'MQTT_USERNAME', 'MQTT_PASSWORD']) {
        delete env[key];
    }
    const config = (extraEnv = {}) => {
        const result = spawnSync(command, [...prefix, '--project-directory', stack, '--env-file', envFile,
            '-f', join(stack, 'compose.raspberry.yaml'), 'config', '--format', 'json'],
            { encoding: 'utf8', env: { ...env, WEB_USERNAME: 'admin', WEB_PASSWORD: 'test-password', CADDY_HTTPS_HOST: '192.0.2.1', ...extraEnv } });
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout);
    };
    const rendered = config();
    const app = rendered.services.tasmotamatter;
    assert.equal(app.image, 'holgerimbery/tasmotamatter:latest');
    assert.equal(app.environment.PI_IMAGE, 'true');
    assert.equal(app.environment.WEB_HOST, '127.0.0.1');
    assert.equal(app.environment.WEB_SECURE_COOKIE, 'true');
    assert.equal(app.environment.MQTT_BROKER_URL, 'mqtt://127.0.0.1');
    assert.equal(app.network_mode, 'host');
    assert.ok(rendered.services.mosquitto);
    const caVolume = rendered.services.caddy.volumes.find(volume =>
        (typeof volume === 'string' ? volume.includes('/srv/tasmotamatter/ca') && volume.endsWith(':ro')
            : volume.source.includes('/srv/tasmotamatter/ca') && volume.read_only === true));
    assert.ok(caVolume, 'Caddy must mount the public CA directory read-only');
    const override = config({ TASMOTAMATTER_IMAGE: 'registry.example.com/user/app:1.2.3' });
    assert.equal(override.services.tasmotamatter.image, 'registry.example.com/user/app:1.2.3');
    const missingCredentials = spawnSync(command, [...prefix, '--project-directory', stack, '--env-file', envFile,
        '-f', join(stack, 'compose.raspberry.yaml'), 'config', '--quiet'],
        { encoding: 'utf8', env: { ...env, CADDY_HTTPS_HOST: '192.0.2.1' } });
    assert.notEqual(missingCredentials.status, 0);
    assert.match(missingCredentials.stderr, /WEB_USERNAME/);

    const caddyfile = readFileSync(join(stack, 'Caddyfile.raspberry'), 'utf8');
    assert.match(caddyfile, /handle \/ca/);
    assert.match(caddyfile, /tls internal/);
    assert.match(caddyfile, /reverse_proxy 127\.0\.0\.1:\{\$WEB_PORT\}/);
    for (const file of ['compose.raspberry.yaml', 'Caddyfile.raspberry', 'env.example',
        join('scripts', 'first-boot.sh'), join('scripts', 'pi-helper.py'), join('scripts', 'mosquitto.conf'),
        join('scripts', 'tasmotamatter-credentials'), join('scripts', 'update.sh'),
        join('scripts', 'tasmotamatter-firstboot.service'), join('scripts', 'tasmotamatter-helper.service'),
        join('pibakery', 'tasmotamatter-appliance.xml')]) {
        assert.ok(existsSync(join(stack, file)), file);
    }
    const credentials = readFileSync(join(stack, 'scripts', 'tasmotamatter-credentials'), 'utf8');
    assert.match(credentials, /id -u.*-ne 0/s, 'the credentials CLI must be root-only');
    assert.match(credentials, /show\)/);
    assert.match(credentials, /reset\)/);
    const firstBoot = readFileSync(join(stack, 'scripts', 'first-boot.sh'), 'utf8');
    assert.match(firstBoot, /tasmotamatter-credentials/, 'first boot must install the credentials CLI');
    const workflow = readFileSync(join(root, '.github', 'workflows', 'raspberry-image.yml'), 'utf8');
    assert.match(workflow, /EXPERIMENTAL/);
    assert.match(workflow, /raspberry-image| Raspberry Pi image/);
    const recipe = readFileSync(join(stack, 'pibakery', 'tasmotamatter-appliance.xml'), 'utf8');
    assert.match(recipe, /--branch v0\.5\.0/, 'the recipe clone must be pinned to a release tag');
});