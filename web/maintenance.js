'use strict';
const element = id => document.getElementById(id);
let busy = false;
async function state() {
    const response = await fetch('/api/admin/maintenance');
    if (!response.ok) throw new Error(await response.text());
    const value = await response.json();
    element('state').textContent = `Bridge: ${value.phase}${value.error ? ` - ${value.error}` : ''}`;
    for (const id of ['stop', 'start', 'download', 'inspect', 'restore', 'rollback', 'discard']) {
        element(id).disabled = busy || value.busy ||
            (id === 'start' ? !['maintenance', 'failed'].includes(value.phase) :
                id === 'stop' ? value.stopped : !value.stopped);
    }
}
async function action(name, input = {}) {
    if (busy) return;
    busy = true;
    element('message').textContent = 'Working...';
    try {
        await state();
        const response = await fetch(`/api/admin/maintenance/${name}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
        });
        if (!response.ok) throw new Error(await response.text());
        if (name === 'backup') {
            const url = URL.createObjectURL(await response.blob());
            const link = document.createElement('a');
            link.href = url;
            link.download = `tasmotamatter-${new Date().toISOString().slice(0, 10)}.tmbackup`;
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
        if (name === 'inspect') {
            const info = await response.json();
            element('archive-info').textContent = `Created ${info.createdAt}; application ${info.appVersion}; Matter ${info.matterVersion}; ${info.matterFiles} Matter files. Re-enter the passphrase to restore.`;
        }
        element('message').textContent = name === 'restore' ? 'Restore applied. Start the bridge when the original is stopped.' : 'Operation completed.';
    } catch (error) {
        element('message').textContent = error.message;
    } finally {
        element('passphrase').value = '';
        busy = false;
        await state().catch(error => { element('message').textContent = error.message; });
    }
}
element('stop').onclick = () => action('stop');
element('start').onclick = () => action('start');
element('download').onclick = () => action('backup', { passphrase: element('passphrase').value });
async function upload(name) {
    const file = element('archive').files[0];
    if (!file || file.size > 16 * 1024 * 1024) {
        element('message').textContent = 'Select an archive of at most 16 MiB.'; return;
    }
    if (name === 'restore' && !confirm('Replace Matter identity and device configuration? The original bridge must remain stopped.')) return;
    try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        let binary = '';
        for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
        await action(name, { passphrase: element('passphrase').value, archive: btoa(binary), confirmed: true });
    } catch (error) { element('message').textContent = error.message; }
}
element('archive').onchange = () => { element('archive-info').textContent = ''; };
element('inspect').onclick = () => upload('inspect');
element('restore').onclick = () => upload('restore');
for (const name of ['rollback', 'discard']) element(name).onclick = () => {
    if (confirm(name === 'rollback' ? 'Replace current data with the pre-restore copy?' : 'Permanently discard the pre-restore rollback copy?')) {
        void action(name, { confirmed: true });
    }
};
void state().catch(error => { element('message').textContent = error.message; });
