require('./helpers/isolated-data');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const RiftSchedule = require('../public/js/rift-schedule');

// Owner's rule 2026-12-16: bosses and events that spawn within 1 minute of each other sound once,
// not once each. Every one of them still shows its own message.
const alerts = fs.readFileSync(path.join(__dirname, '../public/js/realtime-alerts.js'), 'utf8').replace(/\r\n/g, '\n');
const between = (start, end) => {
    const a = alerts.indexOf(start);
    const b = alerts.indexOf(end, a);
    assert.ok(a >= 0 && b > a, start);
    return alerts.slice(a, b);
};
const T0 = Date.UTC(2026, 11, 16, 3, 0, 0);
const MIN = 60000;

function page({ before = 5, muted = [], spawnSound = 'default' } = {}) {
    const log = { sounds: [], notices: [] };
    const clock = { now: T0 };
    class FakeDate extends Date { static now() { return clock.now; } }
    const ctx = {
        Math, Number, String, Map, Set, Array, JSON, Date: FakeDate, window: { RiftSchedule },
        state: { bosses: new Map(), events: new Map(), serverOffset: 0, alerted: new Set(), initialAlertScanDone: false, soundGroups: new Map() },
        setting: (key) => (key === 'alertBeforeMinutes' ? before : false),
        isMuted: (id) => muted.includes(id), isInvasionHidden: () => false,
        alertBeforeSoundKey: (item) => item.alert_sound || 'alert', justSpawnedSoundKey: () => spawnSound,
        soundPath: (key) => `/${key}.mp3`, playSound: (p) => log.sounds.push(p),
        getItemAlertDisplay: (b) => ({ plainName: b.name }), t: (k, v) => `${k}:${v.name}`, showNotice: (n) => log.notices.push(n)
    };
    vm.runInNewContext(between('    const SOUND_GROUP_MS', '    let wakeLockSentinel'), ctx);
    return {
        log, clock,
        add: (id, spawnAt, extra = {}, kind = 'bosses') => ctx.state[kind].set(id, { id, name: `B${id}`, next_spawn: new Date(spawnAt).toISOString(), ...extra }),
        // One scan a second, as on the page.
        run: (from, to) => { for (clock.now = from; clock.now <= to; clock.now += 1000) ctx.checkScheduledAlerts(); }
    };
}

test('bosses and events that spawn within 1 minute sound once per stage, and each still shows its message', () => {
    const p = page();
    p.add(1, T0 + 10 * MIN);
    p.add(2, T0 + 10 * MIN);
    p.add(3, T0 + 10.5 * MIN);
    p.add(4, T0 + 11 * MIN, {}, 'events'); // exactly 1 minute: still the same round
    p.run(T0, T0 + 14 * MIN);
    assert.deepEqual(p.log.sounds, ['/alert.mp3', '/just-spawned.mp3']);
    assert.equal(p.log.notices.length, 8);
});

test('more than 1 minute apart sounds again, counted from the spawn that sounded', () => {
    const p = page();
    p.add(1, T0 + 10 * MIN);
    p.add(2, T0 + 10.75 * MIN);
    p.add(3, T0 + 11 * MIN + 1000);
    p.run(T0, T0 + 14 * MIN);
    assert.deepEqual(p.log.sounds, ['/alert.mp3', '/alert.mp3', '/just-spawned.mp3', '/just-spawned.mp3']);
});

test('the spawned sound is not swallowed by a 1-minute "soon" sound, even with the same clip', () => {
    const p = page({ before: 1, spawnSound: 'alert' });
    p.add(1, T0 + 10 * MIN);
    p.run(T0, T0 + 12 * MIN);
    assert.deepEqual(p.log.sounds, ['/alert.mp3', '/alert.mp3']);
});

test('a special boss with its own sound is still heard next to a normal boss', () => {
    const p = page();
    p.add(1, T0 + 10 * MIN);
    p.add(2, T0 + 10 * MIN, { kind: 'rift', alert_sound: 'flute', rift: { open_at: new Date(T0 + 15 * MIN).toISOString() } });
    p.run(T0, T0 + 6 * MIN);
    assert.deepEqual(p.log.sounds, ['/alert.mp3', '/flute.mp3']);
});

test('a muted boss never uses up the round, and "off" plays nothing', () => {
    const p = page({ muted: [1], spawnSound: 'off' });
    p.add(1, T0 + 10 * MIN);
    p.add(2, T0 + 10.5 * MIN);
    p.run(T0, T0 + 13 * MIN);
    assert.deepEqual(p.log.sounds, ['/alert.mp3']);
});
