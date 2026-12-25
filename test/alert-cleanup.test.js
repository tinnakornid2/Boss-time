require('./helpers/isolated-data');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const db = require('../server/db');
const firebase = require('../server/firebase');
const push = require('../server/push');
const RiftSchedule = require('../public/js/rift-schedule');
const app = require('../server/server');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const alerts = read('public/js/realtime-alerts.js');
const between = (start, end) => {
    const a = alerts.indexOf(start);
    const b = alerts.indexOf(end, a);
    assert.ok(a >= 0 && b > a, start);
    return alerts.slice(a, b);
};

function page({ visibility = 'visible', offset = 0, muted = false } = {}) {
    const log = { sounds: [], notices: [], removed: [], refresh: [] };
    const ctx = {
        console, Math, Date, Number, String, Map, Set, Array, JSON,
        window: { __trackerServer: 's2', BossTrackerSharedSounds: { announcement: () => null } },
        document: { visibilityState: visibility },
        sessionStorage: { setItem() {} },
        setTimeout() {},
        state: { bosses: new Map(), events: new Map(), seenEventIds: new Set(), serverOffset: offset, riftOpenedUntil: new Map(), alerted: new Set() },
        RIFT_OPENED_FLASH_MS: 300000,
        reconcileBossRows() {}, isInvasionHidden: () => false,
        isMuted: () => false, setting: () => muted, sharedSoundKey: () => null, preSpawnSoundKey: () => 'ultraman',
        soundPath: () => '/ultraman.mp3', getItemAlertDisplay: (b) => ({ plainName: b.name }), t: (k) => k,
        playSound: (p) => log.sounds.push(p), showNotice: (n) => log.notices.push(n),
        removeTargetNotice: (id) => log.removed.push(id), refreshHiddenPage: (id) => log.refresh.push(id)
    };
    vm.runInNewContext(between('    function consumeLiveEvent(', '    // Deleted or skipped items') + between('    function forgetMissing(', '    function processPollData('), ctx);
    return Object.assign(ctx, { log });
}

test('a deleted boss or a skipped event is forgotten, so it can no longer alert', () => {
    const p = page();
    p.state.bosses.set(1, { id: 1 }).set(2, { id: 2 });
    p.forgetMissing(p.state.bosses, [{ id: 2 }], 'boss');
    assert.deepEqual([...p.state.bosses.keys()], [2]);
    assert.deepEqual(p.log.removed, ['boss_1']);
    p.forgetMissing(p.state.bosses, undefined, 'boss');
    assert.equal(p.state.bosses.size, 1, 'a reply without a list deletes nothing');
    assert.match(alerts, /forgetMissing\(state\.bosses, data\.bosses, 'boss'\);\s*forgetMissing\(state\.events, data\.events, 'event'\);/);
});

test('an old live event read again does not bring a deleted boss back', () => {
    const p = page();
    const event = { id: 'e1', type: 'boss_updated', bossId: 5, createdAt: Date.now(), boss: { id: 5, server_id: 's2', updated_at: new Date().toISOString() } };
    p.consumeLiveEvent(event, false);
    assert.equal(p.state.bosses.has(5), true);
    p.state.bosses.delete(5);
    p.consumeLiveEvent(event, false);
    assert.equal(p.state.bosses.has(5), false);
});

test('double-click alerts use the server clock: a wrong device clock loses nothing, an old one stays silent', () => {
    const serverNow = Date.now() + 10 * 60000; // this device is 10 minutes slow
    const event = (id, createdAt) => ({ id, type: 'boss_pre_spawn_started', bossId: 5, bossName: 'X', createdAt, boss: { id: 5, name: 'X', server_id: 's2' } });
    const p = page({ offset: 10 * 60000 });
    p.consumeLiveEvent(event('new', serverNow), false);
    assert.equal(p.log.sounds.length, 1);
    p.consumeLiveEvent(event('a minute old', serverNow - 60000), false);
    assert.equal(p.log.sounds.length, 2, 'a background tab gets its turn only once a minute');
    p.consumeLiveEvent(event('old', serverNow - 90000), false);
    assert.equal(p.log.sounds.length, 2);
});

test('announcement in a background tab: one sound, for its own server only, never on a visible or muted page', () => {
    const now = Date.now();
    const event = { id: 'a1', type: 'announcement', server_id: 's2', urgent: true, resent_at: 'T1', createdAt: now };
    const hidden = page({ visibility: 'hidden' });
    hidden.consumeLiveEvent(event, false);
    hidden.consumeLiveEvent(event, false);
    assert.deepEqual(hidden.log.sounds, ['/call.mp3']);
    assert.equal(hidden.state.heardAnnouncementAt, 'T1');
    hidden.consumeLiveEvent({ ...event, id: 'a2', server_id: 'main' }, false);
    assert.equal(hidden.log.sounds.length, 1, 'another server');

    const visible = page();
    visible.consumeLiveEvent(event, false);
    assert.equal(visible.log.sounds.length, 0, 'the dashboard plays it');
    const muted = page({ visibility: 'hidden', muted: true });
    muted.consumeLiveEvent(event, false);
    assert.equal(muted.log.sounds.length, 0);
});

test('dashboard bundle: banner follows urgent, and a heard announcement is not played twice', () => {
    const bundle = read('public/build/assets/dashboard-B9CVP--8.js');
    assert.ok(bundle.includes('(Ee!==X||(P?.urgent??!1)!==(A?.urgent??!1))&&Et(A?'));
    assert.ok(bundle.includes('if(window.BossTrackerSharedSounds?.alreadyHeard?.(at))return;'));
    const heard = vm.runInNewContext(`const state={heardAnnouncementAt:'T1'};(${/alreadyHeard: (.*)/.exec(alerts)[1]})`);
    assert.equal(heard('T1'), true);
    assert.equal(heard('T2'), false);
    assert.equal(heard(null), false);
});

test('each Admin change and its live event are one Firebase write, with no announcement text in the event', async () => {
    const names = ['syncBossUpdates', 'syncSettingsUpdates'];
    const saved = Object.fromEntries(names.map(n => [n, firebase[n]]));
    const writes = [];
    const ready = firebase.isReady;
    const transaction = firebase.transactionTracker;
    firebase.transactionTracker = async (edit) => {
        const root = { ...db.getStore(), ...edit(db.getStore()) };
        writes.push({ n: 'transactionTracker', extra: { liveEvent: root.liveEvent, recentLiveEvents: root.recentLiveEvents } });
        return { ok: true, root };
    };
    for (const n of names) firebase[n] = async (data, extra) => { writes.push({ n, extra }); return true; };
    const server = app.listen(0);
    const call = (method, url, body) => fetch(`http://127.0.0.1:${server.address().port}${url}`, {
        method, redirect: 'manual', body: JSON.stringify(body || {}),
        headers: { Cookie: `boss_session=${app.createSession('admin')}`, 'Content-Type': 'application/json', Accept: 'application/json' }
    });
    const one = (n, type) => {
        assert.equal(writes.length, 1, `${type}: one write`);
        const [w] = writes.splice(0);
        assert.equal(w.n, n);
        assert.equal(w.extra.liveEvent.type, type);
        assert.equal(w.extra.liveEvent.server_id, 'main');
        assert.ok(w.extra.recentLiveEvents.length <= 20);
        return w;
    };
    try {
        const boss = await db.createBoss({ name: 'Gone', interval: 60 });
        const event = await db.createEvent({ name: 'Skip me', event_time: '23:00', occurs_on: ['monday'] });
        writes.length = 0;
        db._test.applyRemoteStore(JSON.parse(JSON.stringify(db.getStore())));
        firebase.isReady = () => true;
        firebase.roundTrip = async () => true;
        await call('DELETE', `/bosses/${boss.id}`);
        one('transactionTracker', 'data_changed');
        await call('PUT', `/events/${event.id}`, { mark_skipped: true });
        one('transactionTracker', 'data_changed');
        await call('DELETE', `/events/${event.id}`);
        one('transactionTracker', 'data_changed');
        await call('PUT', '/settings/invasion-visibility', { hide_invasion_bosses: true });
        one('syncSettingsUpdates', 'data_changed');
        await call('POST', '/announcement', { message: 'guild secret', urgent: true });
        const sent = one('syncSettingsUpdates', 'announcement');
        assert.equal(sent.extra.liveEvent.urgent, true);
        assert.ok(!JSON.stringify(sent.extra.liveEvent).includes('guild secret'));
        await call('POST', '/announcement/resend');
        one('syncSettingsUpdates', 'announcement');
        await call('POST', '/announcement/clear');
        assert.equal(writes.length, 1);
        assert.deepEqual(writes.splice(0)[0].extra, {}, 'clearing announces nothing');

        // A timer write (an alert that expired) must not make background tabs read the server.
        await db.batchUpdateBosses(b => (b.server_id ? null : { pre_spawned: false }));
        assert.deepEqual(writes.splice(0)[0].extra, {});
    } finally {
        Object.assign(firebase, saved);
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});

test('phone: a rift PURPLE reports late is still sent once, at the report; an unmarked run is not', () => {
    const NOW = Date.parse('2026-12-16T12:00:00Z');
    const prefs = push.normalizePrefs({});
    const sentAt = (boss, from, to) => {
        const out = [];
        for (let t = from; t <= to; t += 60000) {
            const items = push.collectItems({ bosses: [RiftSchedule.projectRift(boss, t)], nowMs: t, calculateBossAutoAdvance: db.calculateBossAutoAdvance });
            for (const a of push.dueAlertsForPrefs(prefs, items, t - 60000, t)) if (a.type === 'spawn') out.push({ t, spawnMs: a.items[0].spawnMs });
        }
        return out;
    };
    for (const late of [0, 20, 90, 280, 600]) {
        const lobby = new Date(NOW - late * 1000).toISOString();
        const rift = RiftSchedule.normalizeRift({ open_at: RiftSchedule.openAtFromLobby(lobby, { lobby_min: 5 }) }, { lobby_min: 5 });
        const boss = { id: 9, name: 'Maluk', kind: 'rift', rift: { ...rift, confirmed: true }, rift_hook_at: new Date(NOW + 400).toISOString(), rift_hook_lobby_at: lobby };
        const sent = sentAt(boss, NOW + 30000, NOW + 600000);
        assert.deepEqual(sent, [{ t: NOW + 30000, spawnMs: NOW - late * 1000 }], `late by ${late} s`);
        const unmarked = { ...boss, rift, rift_hook_at: undefined, rift_hook_lobby_at: undefined };
        assert.equal(sentAt(unmarked, NOW + 30000, NOW + 600000).length, 0);
    }
});
