'use strict';

(() => {
    const $ = id => document.getElementById(id);
    const message = $('message');
    let state = null;
    let restarting = false;

    const say = (text, error = false) => {
        message.textContent = text;
        message.className = error ? 'error' : '';
    };

    async function api(path, body) {
        const response = await fetch(path, body === undefined ? {} : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        const text = await response.text();
        if (!response.ok) throw new Error(text || `Request failed (${response.status})`);
        return text ? JSON.parse(text) : {};
    }

    function running(label, info) {
        return `${label}: ${info && info.running ? 'running' : 'stopped'}${info && info.enabled !== undefined ? `, ${info.enabled ? 'enabled at boot' : 'disabled at boot'}` : ''}`;
    }

    function render() {
        if (!state) return;
        $('services').textContent = [
            running('SSH', state.ssh),
            running('Bundled broker', state.broker),
            `Bridge: ${state.app && state.app.running ? 'running' : 'stopped'} (${state.appVersion ?? 'unknown version'}, ${state.app && state.app.image ? state.app.image : 'default image'})`,
            `Automatic weekly updates: ${state.autoupdate && state.autoupdate.enabled ? 'on' : 'off'}`,
        ].join(' · ');
        $('ssh-state').textContent = state.ssh
            ? `SSH is ${state.ssh.active ? 'active' : 'inactive'}${state.ssh.user ? ` for user ${state.ssh.user}` : ''}.`
            : 'SSH status unavailable.';
        $('mqtt-state').textContent = state.mqtt
            ? (state.mqtt.useBundled
                ? `Using the bundled broker${state.broker && state.broker.auth ? ' with authentication' : ' without authentication'}.`
                : `Using external broker ${state.mqtt.url}${state.mqtt.username ? ` as ${state.mqtt.username}` : ''}.`)
            : 'MQTT status unavailable.';
        const bundled = !state.mqtt || state.mqtt.useBundled;
        $('mqtt-bundled').checked = bundled;
        $('mqtt-external').checked = !bundled;
        $('broker-auth-row').hidden = !bundled;
        $('external-fields').hidden = bundled;
        if (state.mqtt) {
            $('mqtt-url').value = state.mqtt.useBundled ? '' : state.mqtt.url;
            $('mqtt-username').value = state.mqtt.useBundled ? '' : state.mqtt.username;
            $('mqtt-password-note').textContent = state.mqtt.passwordConfigured
                ? 'A password is stored; leave the field empty to keep it.'
                : 'No password is stored.';
        }
        if (state.broker) $('broker-auth').checked = !!state.broker.auth;
        $('autoupdate').checked = !!(state.autoupdate && state.autoupdate.enabled);
        $('update-state').textContent = state.app
            ? `Installed application version ${state.appVersion}; image ${state.app.image || 'holgerimbery/tasmotamatter (default)'}.`
            : 'Update status unavailable.';
    }

    function formatBytes(bytes) {
        if (typeof bytes !== 'number') return '?';
        const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
        let value = bytes;
        let unit = 0;
        while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
        return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
    }

    function renderHealth(health) {
        if (!health) { $('health-state').textContent = 'Host health unavailable.'; return; }
        const parts = [];
        if (Array.isArray(health.load)) parts.push(`load ${health.load.join(' / ')}`);
        if (health.memUsedPercent !== undefined && health.memUsedPercent !== null) parts.push(`memory ${health.memUsedPercent}% used`);
        if (health.diskUsedPercent !== undefined && health.diskUsedPercent !== null) parts.push(`disk ${health.diskUsedPercent}% used (${formatBytes(health.diskUsedBytes)} of ${formatBytes(health.diskTotalBytes)})`);
        if (typeof health.uptimeSeconds === 'number') {
            const days = Math.floor(health.uptimeSeconds / 86400);
            const hours = Math.floor((health.uptimeSeconds % 86400) / 3600);
            parts.push(`up ${days > 0 ? `${days}d ` : ''}${hours}h`);
        }
        $('health-state').textContent = parts.length ? parts.join(' · ') : 'Host health unavailable.';
    }

    function renderContainers(result) {
        const list = $('container-list');
        list.textContent = '';
        const containers = (result && Array.isArray(result.containers)) ? result.containers : [];
        if (!containers.length) {
            $('containers-state').textContent = 'No containers reported.';
        } else {
            $('containers-state').textContent = `${containers.length} container(s) in the stack.`;
        }
        const select = $('log-service');
        const selected = select.value;
        select.textContent = '';
        for (const container of containers) {
            const label = container.service || container.name || 'unknown';
            const option = document.createElement('option');
            option.value = label;
            option.textContent = label;
            select.appendChild(option);
            if (label === selected) option.selected = true;
            const item = document.createElement('li');
            const usage = container.usage
                ? ` · CPU ${container.usage.cpus ?? '?'}, ${container.usage.memUsage ?? '?'}${container.usage.memPercent ? ` (${container.usage.memPercent})` : ''}`
                : '';
            item.textContent = `${label}: ${container.state ?? '?'} (${container.status ?? '?'})${container.name && container.name !== label ? ` as ${container.name}` : ''}${usage}`;
            for (const operation of ['start', 'stop', 'restart']) {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'secondary';
                button.textContent = operation[0].toUpperCase() + operation.slice(1);
                button.addEventListener('click', () => act(button, async () => {
                    await api('/api/admin/pi/container', { action: operation, service: label });
                }, `${label}: ${operation} sent.`));
                item.appendChild(document.createTextNode(' '));
                item.appendChild(button);
            }
            list.appendChild(item);
        }
    }

    async function refreshHealth() {
        try { renderHealth((await api('/api/admin/pi/health', {})).health); } catch { /* shown on next poll */ }
    }

    async function refreshContainers() {
        try { renderContainers(await api('/api/admin/pi/containers', {})); } catch { /* shown on next poll */ }
    }

    async function refreshLogs() {
        const service = $('log-service').value;
        if (!service) return;
        try {
            const result = await api('/api/admin/pi/logs', { service });
            $('log-output').textContent = (result.lines || []).join('\n') || '(no log output)';
        } catch (error) {
            $('log-output').textContent = String(error.message || error);
        }
    }

    async function refresh() {
        if (restarting) return;
        try {
            state = await api('/api/admin/pi');
            render();
        } catch (error) {
            say(String(error.message || error), true);
            return;
        }
        await Promise.all([refreshHealth(), refreshContainers()]);
        if ($('log-auto').checked) await refreshLogs();
    }

    async function act(button, run, done) {
        button.disabled = true;
        try {
            await run();
            say(done || 'Done.');
        } catch (error) {
            say(String(error.message || error), true);
        } finally {
            button.disabled = false;
        }
    }

    async function restartBridge(button) {
        restarting = true;
        await act(button, () => api('/api/admin/pi/restart', { service: 'app' }),
            'The bridge is restarting; this page will reload shortly.');
        setTimeout(() => location.reload(), 8000);
    }

    $('restart-ssh').addEventListener('click', event => act(event.target, () => api('/api/admin/pi/restart', { service: 'ssh' }), 'SSH restarted.'));
    $('restart-mosquitto').addEventListener('click', event => act(event.target, () => api('/api/admin/pi/restart', { service: 'mosquitto' }), 'The broker is restarting.'));
    $('restart-app').addEventListener('click', event => restartBridge(event.target));
    $('ssh-enable').addEventListener('click', event => act(event.target, () => api('/api/admin/pi/ssh', { action: 'enable' }), 'SSH enabled.'));
    $('ssh-disable').addEventListener('click', event => act(event.target, () => api('/api/admin/pi/ssh', { action: 'disable' }), 'SSH disabled.'));
    $('ssh-set-password').addEventListener('click', event => {
        const button = event.target;
        const password = $('ssh-password').value;
        act(button, async () => {
            await api('/api/admin/pi/ssh', { action: 'set-password', password });
            $('ssh-password').value = '';
        }, 'SSH password changed.');
    });
    $('mqtt-save').addEventListener('click', event => {
        const button = event.target;
        const useBundled = $('mqtt-bundled').checked;
        const body = { useBundled };
        if (!useBundled) {
            body.url = $('mqtt-url').value.trim();
            body.username = $('mqtt-username').value;
            if ($('mqtt-password').value) body.password = $('mqtt-password').value;
        } else if ($('broker-auth').checked !== !!(state && state.broker && state.broker.auth)) {
            body.auth = $('broker-auth').checked;
        }
        act(button, async () => {
            if (body.auth !== undefined) await api('/api/admin/pi/broker', { enabled: body.auth });
            await api('/api/admin/pi/mqtt', body);
            $('mqtt-password').value = '';
        }, 'MQTT settings saved; the bridge restarts to reconnect. Reload in a moment.');
    });
    $('update-check').addEventListener('click', event => act(event.target, async () => {
        const result = await api('/api/admin/pi/update', { check: true });
        say(result.changed ? 'A new image was downloaded. Select Update now to install it.' : 'The installed image is up to date.');
    }));
    $('update-now').addEventListener('click', event => {
        const button = event.target;
        act(button, async () => {
            restarting = true;
            await api('/api/admin/pi/update', {});
        }, 'Updating; the bridge restarts. This page will reload shortly.');
        setTimeout(() => location.reload(), 15000);
    });
    $('autoupdate').addEventListener('change', event => {
        const enabled = event.target.checked;
        act($('autoupdate'), () => api('/api/admin/pi/autoupdate', { enabled }),
            enabled ? 'Weekly automatic updates enabled.' : 'Weekly automatic updates disabled.');
    });
    $('image-save').addEventListener('click', event => {
        const image = $('image-ref').value.trim();
        if (!image) { say('Enter an image reference first.', true); return; }
        act(event.target, async () => {
            restarting = true;
            await api('/api/admin/pi/image', { image });
        }, 'Image saved; the bridge restarts with it. This page will reload shortly.');
        setTimeout(() => location.reload(), 10000);
    });

    $('apt-check').addEventListener('click', event => act(event.target, async () => {
        const result = await api('/api/admin/pi/apt', { check: true });
        const count = result.upgradable || 0;
        $('apt-state').textContent = count
            ? `${count} OS package update(s) available.${count <= 50 && Array.isArray(result.packages) ? ` e.g. ${result.packages.slice(0, 10).join(', ')}` : ''}`
            : 'The OS is up to date.';
    }, undefined));
    $('apt-update').addEventListener('click', event => act(event.target, async () => {
        await api('/api/admin/pi/apt', {});
        $('apt-state').textContent = 'The OS update is running in the background.';
    }, 'The OS update runs in the background; see /var/log/tasmotamatter-apt.log on the device.'));
    $('containers-refresh').addEventListener('click', event => act(event.target, refreshContainers, 'Container list refreshed.'));
    $('log-refresh').addEventListener('click', event => act(event.target, refreshLogs, 'Logs refreshed.'));
    $('log-service').addEventListener('change', refreshLogs);
    $('log-auto').addEventListener('change', () => { if ($('log-auto').checked) refreshLogs(); });

    refresh();
    setInterval(refresh, 10000);
    refreshLogs();
})();