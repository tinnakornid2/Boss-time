const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const RiftSchedule = require('../public/js/rift-schedule');

// A tab in the background does not poll, so nobody tells it about the next cycle or the next day.
const alerts = fs.readFileSync(path.join(__dirname, '../public/js/realtime-alerts.js'), 'utf8').replace(/\r\n/g, '\n');
const between = (start, end) => {
    const a = alerts.indexOf(start);
    const b = alerts.indexOf(end, a);
    assert.ok(a >= 0 && b > a, start);
    return alerts.slice(a, b);
};
const T0 = Date.parse('2026-12-25T10:00:00+07:00');
const MIN = 60000;
const clockTime = (ms) => new Date(ms + 7 * 60 * MIN).toISOString().slice(11, 16);

function backgroundTab() {
    const log = { notices: [], refreshes: [] };
    const clock = { now: T0 };
    class FakeDate extends Date { static now() { return clock.now; } }
    const ctx = {
        Math, Number, String, Map, Set, Array, JSON, Date: FakeDate, window: { RiftSchedule },
        state: { bosses: new Map(), events: new Map(), serverOffset: 0, alerted: new Set(), initialAlertScanDone: false, soundGroups: new Map() },
        setting: (key) => (key === 'alertBeforeMinutes' ? 5 : false), isMuted: () => false, isInvasionHidden: () => false,
        alertBeforeSoundKey: () => 'alert', justSpawnedSoundKey: () => 'default', soundPath: (key) => key, playSound() {},
        getItemAlertDisplay: (item) => ({ plainName: item.name }), t: (key, values) => `${key === 'spawned_notice' ? 'spawned' : 'soon'} ${values.name}`,
        showNotice: (text) => log.notices.push(`${clockTime(clock.now)} ${text}`),
        refreshHiddenPage: () => log.refreshes.push(clockTime(clock.now))
    };
    vm.runInNewContext(between('    const SOUND_GROUP_MS', '    let wakeLockSentinel'), ctx);
    return {
        log,
        boss: (item) => ctx.state.bosses.set(item.id, item),
        // Browsers run the timers of a background tab only once a minute.
        run: (minutes) => { for (const end = clock.now + minutes * MIN; clock.now < end; clock.now += MIN) ctx.checkScheduledAlerts(); }
    };
}
const at = (minutes) => new Date(T0 + minutes * MIN).toISOString();

test('a boss nobody marks is alerted again on every cycle', () => {
    const tab = backgroundTab();
    tab.boss({ id: 1, name: 'Hourly', interval: 60, next_spawn: at(10) });
    tab.run(180);
    assert.deepEqual(tab.log.notices, ['10:05 soon Hourly', '10:10 spawned Hourly', '11:05 soon Hourly', '11:10 spawned Hourly', '12:05 soon Hourly', '12:10 spawned Hourly']);
});

test('a boss pinned "still alive" or without a time stays quiet', () => {
    const tab = backgroundTab();
    tab.boss({ id: 1, name: 'Pinned', interval: 60, next_spawn: at(-1), pinned_alive: true });
    tab.boss({ id: 2, name: 'Unset', interval: 60, next_spawn: null });
    tab.run(180);
    assert.deepEqual(tab.log.notices, []);
});

test('a rift nobody marks is announced before every lobby', () => {
    const tab = backgroundTab();
    const rift = { lobby_min: 5, run_min: 60, closing_min: 1, cooldown_min: 60, skip_min: 120, open_at: at(-60), close_at: null };
    tab.boss(RiftSchedule.projectRift({ id: 3, name: 'Maluk', kind: 'rift', rift }, T0));
    tab.run(300);
    assert.deepEqual(tab.log.notices, ['10:56 soon Maluk', '12:56 soon Maluk', '14:56 soon Maluk']);
});

test("the new day's events are read once, just after midnight in Thailand", () => {
    const tab = backgroundTab();
    tab.run(13 * 60);
    assert.deepEqual(tab.log.refreshes, []);
    tab.run(12 * 60);
    assert.deepEqual(tab.log.refreshes, ['00:00']);
});

// The live line to Firebase, with the page's own code on a clock the test turns.
function liveLine(t, visibility = 'hidden') {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
    const opened = [], asked = [], consumed = [];
    class EventSource {
        constructor() { this.on = {}; this.closed = false; opened.push(this); this.at = Date.now() - T0; }
        addEventListener(name, run) { this.on[name] = run; }
        close() { this.closed = true; }
        put(data) { this.on.put({ data: JSON.stringify({ path: '/', data }) }); }
    }
    const listeners = {};
    const document = { visibilityState: visibility, addEventListener: (name, run) => { listeners[name] = run; } };
    const window = {
        EventSource, addEventListener: (name, run) => { listeners[name] = run; },
        fetch: async (url) => { asked.push(url); return { ok: true, json: async () => ({ recentLiveEvents: [] }) }; }
    };
    const ctx = {
        window, document, EventSource, Date, Math, Number, JSON, console, LIVE_URL: 'live', pollSaver: null,
        setTimeout: (...args) => setTimeout(...args), clearTimeout: (id) => clearTimeout(id),
        setInterval: (...args) => setInterval(...args), clearInterval: (id) => clearInterval(id),
        nativeFetch: window.fetch, updateStatus() {}, state: { streamConnected: false, streamFailed: false, serverOffset: 0, initialEventsLoaded: true },
        consumeLiveEvent: (event, initial) => { if (event) consumed.push([event.id, initial]); }
    };
    vm.runInNewContext(`${between('    function refreshHiddenPage(', '    function processPollData(')}
${between('    // The live line to Firebase', '    // End of the live line')}
startLiveLine();`, ctx);
    return {
        opened, asked, consumed, document, listeners, state: ctx.state,
        last: () => opened[opened.length - 1],
        // Turned second by second, so that a promise between two timers gets its turn.
        async wait(seconds) { for (let i = 0; i < seconds; i++) { t.mock.timers.tick(1000); await null; await null; await null; } }
    };
}

test('a lost live line is opened again by itself: soon at first, then less often', async (t) => {
    const line = liveLine(t);
    const waits = [];
    for (let i = 0; i < 6; i++) {
        const before = Date.now();
        const count = line.opened.length;
        line.last().onerror();
        for (let s = 0; s < 400 && line.opened.length === count; s++) await line.wait(1);
        waits.push((Date.now() - before) / 1000);
    }
    assert.deepEqual(waits, [5, 15, 60, 300, 300, 300]);
    assert.ok(line.opened.slice(0, -1).every(source => source.closed), 'one line at a time');
});

test('while the line is down the tab asks the server twice a minute, and stops once it is back', async (t) => {
    const line = liveLine(t);
    line.last().onopen();
    await line.wait(600);
    assert.deepEqual(line.asked, [], 'a working line costs no request');

    for (let i = 0; i < 4; i++) { line.last().onerror(); if (i < 3) await line.wait([5, 15, 60][i]); }
    line.asked.length = 0;
    await line.wait(240);
    assert.equal(line.asked.filter(url => url === '/live-event').length, 8);

    await line.wait(60);
    line.last().onopen();
    line.last().put({ id: 'while-away' });
    assert.equal(line.state.streamFailed, false);
    assert.deepEqual(line.consumed, [['while-away', false]], 'an alert sent meanwhile is still judged by its age');
    line.asked.length = 0;
    await line.wait(600);
    assert.deepEqual(line.asked, ['/poll'], 'reads once what it missed');
});

test('the line is tried at once when the network is back or the page goes to the background', async (t) => {
    const line = liveLine(t, 'visible');
    line.last().onerror();
    line.listeners.online();
    assert.equal(line.opened.length, 2);
    line.last().onerror();
    line.document.visibilityState = 'hidden';
    line.listeners.visibilitychange();
    assert.equal(line.opened.length, 3);
    line.last().onopen();
    line.listeners.visibilitychange();
    line.listeners.online();
    assert.equal(line.opened.length, 3, 'a working line is left alone');
    await line.wait(600);
    assert.equal(line.opened.length, 3, 'no leftover retry');
});

test('a visible page never uses the fallback: it polls already', async (t) => {
    const line = liveLine(t, 'visible');
    line.last().onerror();
    await line.wait(120);
    assert.deepEqual(line.asked, []);
});
