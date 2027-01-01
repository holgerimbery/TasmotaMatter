const root = document.documentElement;
const themeButton = document.querySelector('#theme');
const storedTheme = localStorage.getItem('theme');
if (storedTheme === 'light' || storedTheme === 'dark') root.dataset.theme = storedTheme;
themeButton?.addEventListener('click', () => {
    const dark = root.dataset.theme
        ? root.dataset.theme === 'dark'
        : matchMedia('(prefers-color-scheme: dark)').matches;
    root.dataset.theme = dark ? 'light' : 'dark';
    localStorage.setItem('theme', root.dataset.theme);
});

const nameField = document.querySelector('#bridge-name');
if (nameField) {
    const refresh = async () => {
        try {
            const response = await fetch('/api/status');
            if (!response.ok) throw new Error('Status unavailable');
            const status = await response.json();
            nameField.textContent = status.name;
            document.querySelector('#vendor').textContent = status.vendor;
            document.querySelector('#mqtt').textContent = status.mqttConnected ? 'Connected' : 'Disconnected';
            document.querySelector('#port').textContent = status.matterPort;
            const minutes = Math.floor(status.uptimeSeconds / 60);
            document.querySelector('#uptime').textContent = `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
            document.querySelector('#status-message').textContent = '';
        } catch {
            document.querySelector('#status-message').textContent = 'Could not load bridge status. Check your connection.';
        }
    };
    refresh();
    setInterval(refresh, 10000);
}

const loginForm = document.querySelector('#login-form');
if (loginForm) {
    loginForm.addEventListener('submit', async event => {
        event.preventDefault();
        const message = document.querySelector('#login-message');
        const button = loginForm.querySelector('button');
        button.disabled = true;
        message.textContent = 'Signing in…';
        try {
            const response = await fetch('/api/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    username: document.querySelector('#username').value,
                    password: document.querySelector('#password').value,
                }),
            });
            if (!response.ok) throw new Error(await response.text());
            location.assign('/editor');
        } catch (error) {
            message.textContent = error.message;
            button.disabled = false;
        }
    });
}

const pairing = document.querySelector('#pairing-code');
if (pairing) {
    const qr = document.querySelector('#pairing-qr');
    qr.addEventListener('load', () => { qr.hidden = false; });
    qr.addEventListener('error', () => {
        document.querySelector('#pairing-qr-error').textContent = 'Pairing QR code is unavailable.';
    });
    qr.src = '/api/pairing/qr';
    fetch('/api/pairing').then(async response => {
        if (!response.ok) throw new Error(await response.text());
        pairing.textContent = (await response.json()).manualPairingCode;
    }).catch(error => { pairing.textContent = error.message; });
}

document.querySelector('#logout')?.addEventListener('click', async () => {
    try {
        const response = await fetch('/api/logout', { method: 'POST' });
        if (!response.ok && response.status !== 401) throw new Error(await response.text());
        location.replace('/');
    } catch (error) {
        const message = document.querySelector('#editor-message') ?? document.querySelector('#message');
        message.textContent = `Sign out failed: ${error.message}`;
    }
});

const editor = document.querySelector('textarea[data-device-editor]');
if (editor) {
    const save = document.querySelector('#save');
    const reload = document.querySelector('#reload');
    const message = document.querySelector('#editor-message');
    let version = '';
    document.addEventListener('preview-config-saved', () => {
        message.textContent = 'Configuration changed in device management. Reload before saving; unsaved edits were retained.';
    });
    const load = async () => {
        save.disabled = true;
        editor.disabled = true;
        message.textContent = 'Loading configuration…';
        try {
            const response = await fetch('/api/devices');
            if (!response.ok) throw new Error(await response.text());
            version = response.headers.get('ETag');
            editor.value = JSON.stringify(await response.json(), null, 2) + '\n';
            editor.disabled = false;
            save.disabled = false;
            message.textContent = '';
        } catch (error) {
            message.textContent = error.message;
        }
    };
    reload.addEventListener('click', () => {
        if (!editor.disabled && !confirm('Reload and discard unsaved changes?')) return;
        load();
    });
    save.addEventListener('click', async () => {
        save.disabled = true;
        message.textContent = 'Saving…';
        try {
            const response = await fetch('/api/devices', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json', 'If-Match': version },
                body: editor.value,
            });
            if (!response.ok) throw new Error(await response.text());
            version = response.headers.get('ETag');
            editor.value = JSON.stringify(await response.json(), null, 2) + '\n';
            message.textContent = 'Saved. Restart the bridge to apply your changes.';
            document.dispatchEvent(new Event('devices-config-saved'));
        } catch (error) {
            message.textContent = error.message;
        } finally {
            save.disabled = false;
        }
    });
    load();
}
