require('./helpers/isolated-data');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const app = require('../server/server');

// Names, places and guest labels are typed by people. They are shown as typed, never read as HTML.
const TYPED = `<b>A&B</b> "x" 'y'`;
// What the browser shows for escaped text; raw typed text left in the HTML fails the check.
const shownIn = (html) => {
    assert.ok(!html.includes('<b>A') && !html.includes('"x"') && !html.includes("'y'"), html);
    return html.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(code)).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
};
const alerts = fs.readFileSync(path.join(__dirname, '../public/js/realtime-alerts.js'), 'utf8').replace(/\r\n/g, '\n');

test('the pop-up of an alert shows a name and a place as typed', () => {
    const shown = [];
    const container = { children: [], appendChild: (toast) => shown.push(toast.innerHTML) };
    const ctx = {
        window: {}, document: { hasFocus: () => true, hidden: false, createElement: () => ({ style: {}, setAttribute() {}, addEventListener() {}, remove() {} }) },
        ensureToastContainer: () => container, removeTargetNotice() {}, updateToastStackOffset() {}, getLanguage: () => 'en', setTimeout() {}, String, Boolean
    };
    const showNotice = alerts.indexOf('    function showNotice(');
    vm.runInNewContext(alerts.slice(alerts.indexOf('    function escapeText('), alerts.indexOf('\n    }\n', showNotice) + 7), ctx);
    ctx.showNotice('x', false, 'boss_1', 'spawn_soon', { rawName: TYPED, location: TYPED, prefixTag: '[<K1>] ', minLeft: 5 });
    assert.equal(shownIn(shown[0]).split(TYPED).length, 3, 'the name and the place');
    assert.ok(shownIn(shown[0]).includes(`[<K1>] ${TYPED}`));
});

test('the colour pickers preview a name as typed', () => {
    const body = (name) => alerts.slice(alerts.indexOf(`    function ${name}(`), alerts.indexOf('\n    }\n', alerts.indexOf(`    function ${name}(`)) + 7);
    for (const picker of ['attachBossColorPickerToDialog', 'attachEventColorPickerToDialog']) {
        const input = { value: TYPED, closest: () => form };
        const form = { dataset: { eventId: '1' }, getAttribute: () => '1', querySelector: (query) => (query.startsWith('input') ? input : null) };
        const made = { style: {}, setAttribute() {}, querySelector() { throw new Error('the HTML is set'); } };
        const ctx = {
            document: { createElement: () => made, querySelector: (query) => (query.startsWith('form') ? form : { querySelector: () => input }) },
            state: { bosses: new Map([[1, { id: 1 }]]), events: new Map([[1, { id: 1 }]]) }, getLanguage: () => 'en', Number, String
        };
        assert.throws(() => vm.runInNewContext(`${body('escapeText')}${body(picker)}${picker}()`, ctx), /the HTML is set/);
        assert.ok(shownIn(made.innerHTML).includes(`>${TYPED}</span>`), picker);
    }
});

test('the guest list shows labels and passwords as typed, and the copy button copies the exact password', async () => {
    const server = app.listen(0);
    let page;
    try {
        page = await (await fetch(`http://127.0.0.1:${server.address().port}/`, { headers: { cookie: `boss_session=${app.createSession('admin')}` } })).text();
    } finally { server.close(); }
    const body = { innerHTML: '' };
    const pass = { id: 'g1', label: TYPED, password: TYPED, expiresAt: '2026-12-26T00:00:00.000Z', remainingMinutes: 30, usedCount: 0 };
    const ctx = { Date, Math, isTh: () => false, document: { getElementById: () => body }, fetch: async () => ({ json: async () => ({ success: true, passwords: [pass] }) }) };
    vm.runInNewContext(page.slice(page.indexOf('function escapeText('), page.indexOf('function createGuestPassword()')), ctx);
    ctx.fetchGuestPasswords();
    await new Promise(resolve => setTimeout(resolve, 10));
    const list = shownIn(body.innerHTML);
    assert.ok(list.includes(`<b>${TYPED}</b>`), list);
    assert.ok(list.includes(`>${TYPED}</code>`));
    assert.ok(list.includes(`data-password="${TYPED}" onclick="copyGuestPassword(this.dataset.password, this)"`));
});
