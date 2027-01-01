import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const readWeb = name => readFile(new URL(`../web/${name}`, import.meta.url), 'utf8');

test('maintenance uses the device management header and navigation', async () => {
    const [maintenance, editor] = await Promise.all([readWeb('maintenance.html'), readWeb('editor.html')]);
    const header = html => html.match(/<header>[\s\S]*?<\/header>/)?.[0];
    assert.equal(header(maintenance), header(editor));
    assert.match(maintenance, /<script src="\/app\.js" defer><\/script>/);
    assert.match(maintenance, /<a class="back" href="\/editor">/);
});

test('maintenance header applies and persists the theme and signs out', async () => {
    const listeners = {};
    const message = { textContent: '' };
    const nodes = {
        '#theme': { addEventListener: (event, fn) => { listeners.theme = fn; } },
        '#logout': { addEventListener: (event, fn) => { listeners.logout = fn; } },
        '#message': message,
    };
    const root = { dataset: {} };
    const values = new Map([['theme', 'dark']]);
    let response = { ok: true, status: 200 };
    let request;
    let destination;
    runInNewContext(await readWeb('app.js'), {
        document: { documentElement: root, querySelector: selector => nodes[selector] ?? null },
        localStorage: { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) },
        matchMedia: () => ({ matches: false }),
        fetch: async (url, options) => { request = { url, method: options.method }; return response; },
        location: { replace: url => { destination = url; } },
    });

    assert.equal(root.dataset.theme, 'dark');
    listeners.theme();
    assert.equal(root.dataset.theme, 'light');
    assert.equal(values.get('theme'), 'light');
    await listeners.logout();
    assert.deepEqual(request, { url: '/api/logout', method: 'POST' });
    assert.equal(destination, '/');

    destination = undefined;
    response = { ok: false, status: 500, text: async () => 'Server error' };
    await listeners.logout();
    assert.equal(destination, undefined);
    assert.equal(message.textContent, 'Sign out failed: Server error');

    response = { ok: false, status: 401 };
    await listeners.logout();
    assert.equal(destination, '/');
});
