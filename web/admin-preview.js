'use strict';

const $ = id => document.getElementById(id);
let config;
let revision;
let inventory;
let selected;
let draft;
let editRevision;
let editConfig;
let scanController;
let mqttRefreshFailed = false;
const powerPending = new Set();

const normalize = id => id.replace(/[:-]/g, '').toUpperCase();
const message = (id, text) => { $(id).textContent = text; };

async function request(url, options = {}) {
    const response = await fetch(url, options);
    if (!response.ok) throw new Error(await response.text());
    return response;
}

function rows() {
    const result = new Map();
    for (const [key, settings] of Object.entries(config.devices)) {
        const id = normalize(key);
        result.set(id, { id, settings });
    }
    for (const item of inventory.discoveries) {
        const id = normalize(item.id);
        const row = result.get(id) || { id, settings: {} };
        row.discovery = item;
        result.set(id, row);
    }
    for (const item of inventory.lan) {
        const row = result.get(item.id) || { id: item.id, settings: {} };
        row.lan = item;
        result.set(item.id, row);
    }
    return [...result.values()];
}

function addCell(tr, text) {
    const cell = document.createElement('td');
    cell.textContent = text;
    tr.append(cell);
    return cell;
}

function render() {
    $('devices').replaceChildren();
    const query = $('search').value.toLowerCase();
    const devices = rows().filter(row => [row.id, row.settings.name, row.lan?.name, row.lan?.deviceName, row.discovery?.name,
        row.lan?.ip, row.discovery?.ip].some(value => value?.toLowerCase().includes(query)));
    for (const row of devices) {
        const tr = document.createElement('tr');
        const name = row.settings.name || row.lan?.name || row.discovery?.name || row.id;
        const friendlyName = row.lan?.name || row.discovery?.name;
        const differences = [];
        if (friendlyName && name !== friendlyName) differences.push(`friendly name 1: ${friendlyName}`);
        if (row.lan && name !== row.lan.deviceName) differences.push(`device name: ${row.lan.deviceName || '(empty)'}`);
        const nameCell = addCell(tr, differences.length ? `${name} (${differences.join('; ')})` : name);
        const power = row.discovery?.power;
        const knownPower = !mqttRefreshFailed && inventory.mqttConnected && row.discovery?.availability === 'online' &&
            row.discovery?.controllable && typeof power === 'boolean' && !powerPending.has(row.id);
        const powerButton = document.createElement('button');
        powerButton.type = 'button';
        powerButton.className = 'power-toggle';
        powerButton.textContent = `⏻ ${powerPending.has(row.id) ? 'Updating…' : knownPower ? (power ? 'On' : 'Off') : 'Unknown'}`;
        powerButton.disabled = !knownPower;
        powerButton.setAttribute('aria-label', powerPending.has(row.id) ? `${name}: updating power state` :
            knownPower ? `${name}: turn ${power ? 'off' : 'on'}` : `${name}: power state unknown`);
        powerButton.addEventListener('click', () => setPower(row.id, power));
        nameCell.append(powerButton);
        const ip = row.lan?.ip || row.discovery?.ip || '';
        addCell(tr, ip || 'Unknown');
        const availability = row.discovery?.availability;
        const mqtt = mqttRefreshFailed ? 'Unknown · refresh failed' : !inventory.mqttConnected
            ? 'Unknown · broker disconnected' : availability === 'online' ? 'Last reported: Online'
                : availability === 'offline' ? 'Last reported: Offline' : 'Unknown';
        addCell(tr, mqtt);
        let matter = row.discovery?.matter || 'Not confirmed';
        const discovery = row.discovery;
        if (discovery && ((row.settings.name ?? discovery.name) !== discovery.appliedName ||
            (row.settings.type || 'light') !== discovery.appliedType ||
            (row.settings.exclude || false) !== discovery.appliedExclude)) matter += ' · changes pending restart';
        addCell(tr, matter);
        addCell(tr, row.lan ? `${row.lan.version} (scanned ${new Date(row.lan.seenAt).toLocaleString()})` : 'Unknown');
        const linkCell = addCell(tr, '');
        if (row.lan) {
            const link = document.createElement('a');
            link.href = `http://${row.lan.ip}/`;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = 'Open';
            linkCell.append(link);
        } else linkCell.textContent = 'Scan to verify';
        const action = addCell(tr, '');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'secondary';
        button.textContent = 'Edit';
        button.addEventListener('click', () => edit(row));
        action.append(button);
        $('devices').append(tr);
    }
    message('list-message', devices.length ? `${devices.length} device(s).` : 'No devices found.');
}

async function setPower(id, current) {
    powerPending.add(id);
    render();
    let result;
    try {
        await request('/api/admin/power', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id, expected: current, on: !current }),
        });
        for (let attempt = 0; attempt < 20; attempt++) {
            const response = await request('/api/admin/inventory');
            inventory = await response.json();
            mqttRefreshFailed = false;
            const device = inventory.discoveries.find(item => normalize(item.id) === id);
            if (inventory.mqttConnected && device?.availability === 'online' && device.controllable &&
                device.power === !current) {
                result = 'Device reported the new power state.';
                break;
            }
            await new Promise(resolve => setTimeout(resolve, 250));
        }
        result ||= 'Power command sent, but the device did not confirm the new state. Refresh and check the device.';
    } catch (error) {
        result = `Power command could not be confirmed: ${error.message}`;
    } finally {
        try {
            const response = await request('/api/admin/inventory');
            inventory = await response.json();
            mqttRefreshFailed = false;
        } catch (error) {
            mqttRefreshFailed = true;
            message('scan-message', `Could not refresh device state: ${error.message}`);
        }
        powerPending.delete(id);
        render();
        message('list-message', result);
    }
}

async function refresh() {
    const [configResponse, inventoryResponse] = await Promise.all([
        request('/api/devices'), request('/api/admin/inventory'),
    ]);
    revision = configResponse.headers.get('etag');
    config = await configResponse.json();
    inventory = await inventoryResponse.json();
    mqttRefreshFailed = false;
    render();
}

function edit(row) {
    selected = row;
    editRevision = revision;
    editConfig = structuredClone(config);
    $('edit-panel').hidden = false;
    $('confirmation').hidden = true;
    $('edit-form').hidden = false;
    $('edit-details').textContent = `${row.id}${row.lan ? ` · Last LAN scan: ${row.lan.seenAt}` : ' · Scan the device before changing its name.'}`;
    $('device-name').value = row.settings.name || row.lan?.name || row.discovery?.name || '';
    $('device-type').value = row.settings.type || 'light';
    $('device-included').checked = !row.settings.exclude;
    message('edit-message', '');
    $('edit-panel').scrollIntoView({ behavior: 'smooth' });
}

$('scan-form').addEventListener('submit', async event => {
    event.preventDefault();
    scanController = new AbortController();
    $('scan-form').querySelector('[type=submit]').disabled = true;
    $('cancel-scan').hidden = false;
    message('scan-message', 'Scanning…');
    try {
        const response = await request('/api/admin/scan', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cidr: $('subnet').value.trim() }), signal: scanController.signal,
        });
        const result = await response.json();
        await refresh();
        message('scan-message', `Scanned ${result.scanned} addresses; found ${result.found.length} Tasmota device(s). Devices requiring web authentication may not appear.`);
    } catch (error) {
        message('scan-message', error.name === 'AbortError' ? 'Scan cancelled.' : error.message);
    } finally {
        scanController = undefined;
        $('scan-form').querySelector('[type=submit]').disabled = false;
        $('cancel-scan').hidden = true;
    }
});
$('cancel-scan').addEventListener('click', () => scanController?.abort());
$('refresh').addEventListener('click', () => refresh().catch(error => message('list-message', error.message)));
$('search').addEventListener('input', render);
$('cancel-edit').addEventListener('click', () => { $('edit-panel').hidden = true; });
$('advanced').addEventListener('click', () => {
    $('advanced-panel').hidden = !$('advanced-panel').hidden;
    $('advanced').setAttribute('aria-expanded', String(!$('advanced-panel').hidden));
});
document.addEventListener('devices-config-saved', () => {
    refresh().catch(error => message('list-message', error.message));
});
$('back').addEventListener('click', () => { $('confirmation').hidden = true; $('edit-form').hidden = false; });
$('edit-form').addEventListener('submit', event => {
    event.preventDefault();
    const name = $('device-name').value;
    if (!name.trim() || name !== name.trim() || new TextEncoder().encode(name).length > 32 || /[;\x00-\x1f\x7f]/.test(name)) {
        message('edit-message', 'Use 1–32 UTF-8 bytes, without leading/trailing spaces, semicolons or control characters.');
        return;
    }
    const currentFriendlyName = selected.lan?.name || selected.discovery?.name;
    const rename = name !== currentFriendlyName || (selected.lan && name !== selected.lan.deviceName);
    if (rename && !selected.lan) {
        message('edit-message', 'Scan the device before changing its name. Devices requiring web authentication cannot be renamed here.');
        return;
    }
    draft = { name, type: $('device-type').value, exclude: !$('device-included').checked, rename };
    const deviceName = selected.lan ? (selected.lan.deviceName || '(empty)') : 'unknown (scan to check)';
    $('preview').textContent = `Device: ${selected.id}\nFriendly name 1: ${currentFriendlyName || 'unknown'} → ${name}\nDevice name: ${deviceName}${selected.lan ? ` → ${name}` : ''}\nMatter name: ${selected.settings.name || '(default)'} → ${name}\nMatter type: ${selected.settings.type || 'light'} → ${draft.type}\nMatter inclusion: ${selected.settings.exclude ? 'excluded' : 'included'} → ${draft.exclude ? 'excluded' : 'included'}\n\nMatter changes require a bridge restart.`;
    $('edit-form').hidden = true;
    $('confirmation').hidden = false;
    message('edit-message', '');
});

$('confirm').addEventListener('click', async () => {
    $('confirm').disabled = true;
    let renamed = false;
    try {
        if (draft.rename) {
            await request('/api/admin/rename', {
                method: 'POST', headers: { 'Content-Type': 'application/json', 'If-Match': editRevision },
                body: JSON.stringify({ id: selected.id, name: draft.name, expectedName: selected.lan.name,
                    expectedDeviceName: selected.lan.deviceName, confirmed: true }),
            });
            renamed = true;
        }
        const key = Object.keys(editConfig.devices).find(id => normalize(id) === selected.id) || selected.id;
        editConfig.devices[key] = { ...editConfig.devices[key], name: draft.name, type: draft.type, exclude: draft.exclude };
        await request('/api/devices', {
            method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': editRevision },
            body: JSON.stringify(editConfig),
        });
        document.dispatchEvent(new Event('preview-config-saved'));
        await refresh();
        $('edit-panel').hidden = true;
        message('list-message', 'Saved. Restart the bridge to apply Matter changes.');
    } catch (error) {
        $('edit-panel').hidden = true;
        const result = `${renamed ? 'Device confirmed both names; the Matter configuration save could not be confirmed. ' : ''}${error.message} Scan again, check both device names and the Matter configuration, and retry.`;
        try { await refresh(); } catch (refreshError) { message('scan-message', refreshError.message); }
        message('list-message', result);
    } finally {
        $('confirm').disabled = false;
    }
});

refresh().catch(error => message('list-message', error.message));
setInterval(async () => {
    try {
        const response = await request('/api/admin/inventory');
        inventory = await response.json();
        mqttRefreshFailed = false;
        if (config) render();
    } catch (error) {
        mqttRefreshFailed = true;
        if (config && inventory) render();
        message('list-message', `Could not refresh MQTT availability: ${error.message}`);
    }
}, 10000);
