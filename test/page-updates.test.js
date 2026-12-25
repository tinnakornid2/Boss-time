const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// What an open page does with the page data and each /poll snapshot (public/js/realtime-alerts.js).
const alerts = fs.readFileSync(path.join(__dirname, '../public/js/realtime-alerts.js'), 'utf8').replace(/\r\n/g, '\n');
const between = (start, end) => {
    const a = alerts.indexOf(start);
    const b = alerts.indexOf(end, a);
    assert.ok(a >= 0 && b > a, start);
    return alerts.slice(a, b);
};
const storage = (seed = {}) => {
    const map = new Map(Object.entries(seed));
    return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
};
const T0 = Date.parse('2026-12-25T10:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();

function openPage({ props = {}, session = {}, local = {} } = {}) {
    const log = { reloads: 0, requests: [], notices: [] };
    const ctx = {
        console, Math, Date, Number, String, Boolean, Map, Set, Array, JSON,
        window: { location: { reload: () => log.reloads++ } },
        document: {
            visibilityState: 'visible',
            getElementById: () => ({ getAttribute: () => JSON.stringify({ props: { serverTime: T0, dataRevision: 1, bosses: [], events: [], ...props } }) })
        },
        sessionStorage: storage(session), localStorage: storage(local),
        setTimeout: (run) => run(), clearTimeout() {},
        fetch: async (url, options) => { log.requests.push([options.method, url, JSON.parse(options.body)]); },
        state: { bosses: new Map(), events: new Map(), seenEventIds: new Set(), serverOffset: 0, riftOpenedUntil: new Map(), alerted: new Set() },
        RIFT_OPENED_FLASH_MS: 300000,
        updateDownloadAppButton() {}, showNotice: (text) => log.notices.push(text), reconcileBossRows() {}, updateStatus() {}, removeTargetNotice() {}, isInvasionHidden: () => false
    };
    vm.runInNewContext([
        between('    const I18N = {', '    function setLanguage('),
        `${between('    function t(key, params) {', '\n    }\n')}\n    }`,
        between('    function getEffectiveBossColor(', '    function syncBossColorStyles('),
        between('    function consumeLiveEvent(', '    // Deleted or skipped items'),
        between('    function forgetMissing(', '    // Reuse the dashboard'),
        between('    function readInitialData()', '    const TOOLTIP_KEYS')
    ].join('\n'), ctx);
    ctx.readInitialData();
    const poll = (data) => ctx.processPollData({ serverTime: Date.now(), dataRevision: 2, bosses: [], events: [], ...data });
    return {
        log, poll, live: (event) => ctx.consumeLiveEvent(event, false),
        color: (id) => ctx.getEffectiveBossColor(ctx.state.bosses.get(id)), eventColor: (id) => ctx.state.events.get(id).color || ''
    };
}

test('a forced reload reloads every page opened before it, once', () => {
    const page = openPage();
    page.poll({ forceReloadAt: null });
    assert.equal(page.log.reloads, 0);
    page.poll({ forceReloadAt: iso(T0 + 60000) });
    assert.equal(page.log.reloads, 1);
    page.poll({ forceReloadAt: iso(T0 + 60000) });
    assert.equal(page.log.reloads, 1, 'the same order is not followed twice');
});

test('a page opened after the forced reload stays as it is', () => {
    const page = openPage();
    page.poll({ forceReloadAt: iso(T0 - 1000) });
    assert.equal(page.log.reloads, 0);
});

test('the notice that a new version is loading is in the language of the screen', () => {
    for (const [local, text] of [[{}, /^🔄 New version \(1\.3\.102\)/], [{ tracker_lang: 'th' }, /^🔄 พบเวอร์ชันใหม่ \(1\.3\.102\)/]]) {
        const page = openPage({ session: { 'bossTracker.appVersion': '1.3.101' }, local });
        page.poll({ appVersion: '1.3.102' });
        assert.equal(page.log.reloads, 1);
        assert.match(page.log.notices[0], text);
    }
});

test('a boss colour set back to default is default on every screen', () => {
    const boss = { id: 7, name: 'Medusa', color: '#f59e0b', updated_at: iso(T0) };
    const page = openPage({ props: { bosses: [boss] }, local: { boss_color_7: '#f59e0b' } });
    assert.equal(page.color(7), '#f59e0b');
    page.live({ id: 'e1', type: 'boss_updated', bossId: 7, createdAt: T0, boss: { ...boss, color: null, updated_at: iso(T0 + 1000) } });
    assert.equal(page.color(7), '', 'told by a live event');
    page.poll({ bosses: [boss] });
    assert.equal(page.color(7), '#f59e0b');
    page.poll({ bosses: [{ ...boss, color: null }] });
    assert.equal(page.color(7), '', 'told by a poll');
    assert.equal(openPage({ props: { bosses: [{ ...boss, color: null }] }, local: { boss_color_7: '#f59e0b' } }).color(7), '', 'on a page opened later');
});

test('a colour picked for a new boss or event never reaches another one with the same name', () => {
    const page = openPage({
        props: { auth: { user: { role: 'admin' } } },
        session: { pending_new_boss_color_valefar: '#dc2626', pending_new_event_color_siege: '#dc2626' }
    });
    page.poll({ bosses: [{ id: 1, name: 'Valefar', color: null }, { id: 9, name: 'Valefar', color: '#dc2626' }], allEvents: [{ id: 3, name: 'Siege', color: null }] });
    assert.deepEqual(page.log.requests, []);
    assert.equal(page.color(1), '');
    assert.equal(page.color(9), '#dc2626');
});

test('an event colour set back to default is default on every screen', () => {
    const event = { id: 3, name: 'Siege', color: '#f59e0b', updated_at: iso(T0) };
    const { color, ...plain } = event; // Firebase stores no empty values, so the colour is simply missing
    const page = openPage({ props: { events: [event] } });
    page.live({ id: 'e1', type: 'event_updated', createdAt: T0, event: { ...plain, updated_at: iso(T0 + 1000) } });
    assert.equal(page.eventColor(3), '', 'told by a live event');
    page.poll({ events: [event] });
    page.poll({ events: [plain] });
    assert.equal(page.eventColor(3), '', 'told by a poll');
});

// The React forms of the checked-in bundle (scripts/patch-dashboard-colors-and-polling.js).
const bundle = fs.readFileSync(path.join(__dirname, '../public/build/assets/dashboard-B9CVP--8.js'), 'utf8');

test('every boss and event form sends its own colour, so nothing is saved by name or twice', () => {
    assert.match(bundle, /Je\.put\(xt\.url\(n\),\{[^}]*color:document\.getElementById\("custom-boss-selected-color-val"\)/);
    assert.match(bundle, /Je\.post\(\$n\.url\(\),\{[^}]*color:document\.getElementById\("custom-boss-selected-color-val"\)/);
    assert.match(bundle, /\{name:i,location:r,event_time:a,occurs_on:u,color:document\.getElementById\("custom-event-selected-color-val"\)\?\.value\}/);
    assert.match(bundle, /\{edit_occurrence:!0,occurrence_time:h,occurrence_name:p,color:document\.getElementById\("custom-event-selected-color-val"\)\?\.value\}/);
    assert.match(bundle, /Je\.put\(`\/events\/\$\{o\}`,btEvent\(s,o\),L\);return\}Je\.post\("\/events",btEvent\(s,o\),L\)/);
    assert.doesNotMatch(alerts, /\/color[`'"]/, 'the page script sends no colour of its own');
});

test('Settings → Events sends the colour of the event in the form, never one picked for another event', () => {
    const picked = { value: '#dc2626', dataset: { for: '5' } };
    const { btEvent } = vm.runInNewContext(`${/function btEvent\(.*\n/.exec(bundle)[0]};({ btEvent })`, { document: { getElementById: () => picked } });
    const form = { name: 'Siege', color: '#10b981' };
    assert.equal(btEvent(form, 5).color, '#dc2626');
    assert.equal(btEvent(form, 6).color, '#10b981', 'the picker still shows event 5');
    picked.dataset.for = 'new';
    assert.equal(btEvent({ name: 'New' }, null).color, '#dc2626');
    picked.value = '';
    assert.equal(btEvent({ name: 'New' }, null).color, '');
});

test('an open page sends nothing on a timer except its /poll, and one piece of code reloads it', () => {
    assert.doesNotMatch(bundle, /analytics\/heartbeat/);
    assert.doesNotMatch(bundle, /forceReloadAt/);
});

test('a clock shown in another timezone moves, a time typed in an announcement does not', () => {
    const element = (text, typed = false) => ({
        childElementCount: 0, textContent: text, dataset: {},
        closest(selector) { return typed && selector.split(',').some(part => part.trim() === '[data-typed]') ? this : null; }
    });
    const spawn = element('20:00:00'), announcement = element('Meet at 20:00', true);
    class ThaiDate extends Date { getTimezoneOffset() { return -420; } }
    const ctx = { String, Number, Math, Date: ThaiDate, selectedTimezoneOffset: () => 8, document: { querySelectorAll: () => [spawn, announcement] } };
    vm.runInNewContext(between('    function shiftClockText(', '    function updateStatus('), ctx);
    ctx.applyTimezoneDisplay(false);
    assert.equal(spawn.textContent, '21:00:00');
    assert.equal(announcement.textContent, 'Meet at 20:00');

    const bundle = fs.readFileSync(path.join(__dirname, '../public/build/assets/dashboard-B9CVP--8.js'), 'utf8');
    for (const message of ['He.message', 'En.message']) {
        const at = bundle.indexOf(message, bundle.indexOf('He&&c.jsxs("div"'));
        const paragraph = bundle.slice(bundle.lastIndexOf('("p",{', at), at);
        assert.ok(paragraph.startsWith('("p",{"data-typed":"",'), `${message} is marked as typed text`);
    }
});

test('the App button offers the app and never calls a web release an app update', () => {
    const button = { attributes: {}, setAttribute(k, v) { this.attributes[k] = v; }, removeAttribute() {}, addEventListener() {} };
    let onPage = null;
    const document = { getElementById: () => onPage, createElement: () => button, body: { appendChild(element) { onPage = element; } } };
    const ctx = { document, state: { appVersion: '1.3.102' }, localStorage: storage(), t: (key) => key, String, Boolean };
    vm.runInNewContext(between('function ensureDownloadAppButton()', '    function openDownloadAppModal('), ctx);
    ctx.ensureDownloadAppButton();
    assert.equal(button.attributes['data-unified-tooltip'], 'download_app_tooltip');
    assert.equal(button.attributes['aria-label'], 'download_app_tooltip');
    assert.doesNotMatch(button.innerHTML, /update/);
    assert.doesNotMatch(alerts, /download_app_update_tooltip|dismissedAppUpdate/);
});
