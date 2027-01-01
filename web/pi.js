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

    async function refresh() {
        if (restarting) return;
        try {
            state = await api('/api/admin/pi');
            render();
        } catch (error) {
            say(String(error.message || error), true);
        }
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

    refresh();
    setInterval(refresh, 10000);
})();