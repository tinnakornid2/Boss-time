const test = require('node:test');
const assert = require('node:assert/strict');
const { openHud } = require('./helpers/hud-page');

const T0 = Date.parse('2026-12-25T10:00:00.000Z');
const at = (minutes) => new Date(T0 + minutes * 60000).toISOString();
const boss = (extra) => ({ id: 1, name: 'Chertuba', location: 'Dion', interval: 360, next_spawn: at(60), color: null, ...extra });
const settle = () => new Promise(resolve => setImmediate(resolve));
const nameStyle = (hud) => /class="boss-name"[^>]*style="([^"]*)"/.exec(hud.list())[1].trim();

test('a new PC starts with the 11px text; a saved size is kept', () => {
    assert.equal(openHud().elements.stepperValue.textContent, '11px');
    assert.equal(openHud({ saved: { 'dashboard.fontSize': '15' } }).elements.stepperValue.textContent, '15px');
    // 0 is a real width: the dashboard also starts at the full width on a new PC.
    assert.equal(openHud().elements.panelWidthDisplay.textContent, '100%');
    assert.equal(openHud({ saved: { 'dashboard.webMaxWidthRem': '40' } }).elements.panelWidthDisplay.textContent, '40rem');
});

test('a boss colour set back to default is default on the HUD too', () => {
    const hud = openHud({ saved: { boss_color_1: '#ff0000' } });
    hud.poll({ bosses: [boss({ color: '#00ff00' })] });
    assert.match(nameStyle(hud), /^color: #00ff00;/);
    hud.poll({ bosses: [boss({ color: undefined })] });
    assert.match(nameStyle(hud), /^color: #ffffff;/);
});

test('names, places and labels are shown as typed, never read as HTML', () => {
    const typed = `<b>A&B</b> "x" 'y'`;
    const hud = openHud({ saved: { 'dashboard.showLocation': 'true' } });
    hud.poll({
        bosses: [boss({ name: typed, location: typed, is_invasion: true })], invasionLabel: '<K1>',
        events: [{ id: 2, name: typed, is_event: true, next_spawn: at(30), auto_done_minutes: 10 }]
    });
    const html = hud.list();
    assert.ok(!html.includes('<b>A') && !html.includes('<K1>') && !html.includes('"x"'), html);
    const shown = html.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(code));
    assert.ok(shown.includes(`[<K1>] ${typed}`));
    assert.ok(shown.includes(`(${typed})`));
    assert.equal(shown.split(typed).length - 1, 5, 'two names, their two attributes and one place');
});

test('a forced reload reloads the HUD once; an old order does nothing', async () => {
    const hud = openHud();
    hud.poll({ forceReloadAt: at(-5) });
    await hud.runTimers();
    assert.equal(hud.calls.reloads + hud.calls.reloadApp, 0, 'given before the HUD opened');
    hud.clock.now += 60000;
    hud.poll({ forceReloadAt: at(0.5) });
    hud.poll({ forceReloadAt: at(0.5) });
    await hud.runTimers();
    // The main window follows the order by itself, so the HUD does not reload that one again.
    assert.deepEqual(hud.calls, { reloads: 1, reloadApp: 0 });
});

test('the HUD never calls a web release an app update', () => {
    const hud = openHud({ saved: { 'bossTracker.overlayAppVersion': '1.3.102' } });
    hud.poll({ appVersion: '1.3.102' });
    assert.deepEqual(hud.toasts(), []);
});

test('the HUD says in its own language that a new version is loading', () => {
    for (const [lang, text] of [['en', /^🔄 New version \(1\.3\.102\)/], ['th', /^🔄 พบเวอร์ชันใหม่ \(1\.3\.102\)/]]) {
        const hud = openHud({ saved: { 'bossTracker.overlayAppVersion': '1.3.101', tracker_lang: lang } });
        hud.poll({ appVersion: '1.3.102' });
        assert.match(hud.toasts()[0], text);
    }
});

test('a hotkey Windows refuses is not shown as the hotkey', async () => {
    const answers = [{ ok: true }, { ok: false, error: 'in use' }];
    const hud = openHud({ saved: { tracker_lang: 'en' }, api: { setHudHotkey: async () => answers.shift() } });
    const choose = async (value) => { hud.elements.hotkeySelect.on.change({ target: { value } }); await settle(); };
    await choose('Alt+F10');
    assert.equal(hud.elements.clickThroughLabel.textContent, 'Alt+F10');
    await choose('Alt+F11');
    assert.equal(hud.elements.clickThroughLabel.textContent, 'Alt+F10', 'the one that works');
    assert.match(hud.toasts().at(-1), /Failed to set hotkey Alt\+F11 \(in use\)/);
});

test('an event with auto-done off stays at NOW', () => {
    const hud = openHud();
    const event = (auto_done_minutes) => ({ events: [{ id: 2, name: 'Siege', is_event: true, next_spawn: at(-30), auto_done_minutes }] });
    hud.poll(event(0));
    assert.match(hud.list(), /hud-group-header/);
    hud.poll(event(10));
    assert.doesNotMatch(hud.list(), /hud-group-header/);
});
