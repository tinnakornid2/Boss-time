require('./helpers/isolated-data');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const firebase = require('../server/firebase');
const db = require('../server/db');
const app = require('../server/server');
const sheets = require('../server/google-sheets');
const { sessionChecks } = require('../server/private-settings');

const copy = value => JSON.parse(JSON.stringify(value));
const original = { ...firebase };
const CHROME_PAGE = { Accept: 'text/html, application/xhtml+xml', 'X-Inertia': 'true' };

async function withServer(fn) {
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = (method, url, body, headers = {}) => fetch(base + url, {
        method, redirect: 'manual', signal: AbortSignal.timeout(5000),
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: { Cookie: `boss_session=${app.createSession('admin')}`, 'Content-Type': 'application/json', Accept: 'application/json', ...headers }
    });
    try { await fn(call); } finally { server.close(); Object.assign(firebase, original); }
}

// A cloud that this instance does not control: other Admins change `cloud.root` directly.
function fakeCloud(root) {
    const cloud = { root: copy(root), up: true };
    Object.assign(firebase, {
        isReady: () => true,
        roundTrip: async () => true,
        transactionTracker: async (edit) => {
            if (!cloud.up) return { ok: false, root: null };
            const changes = edit(copy(cloud.root));
            if (!changes) return { ok: true, root: null };
            cloud.root = copy({ ...cloud.root, ...changes });
            return { ok: true, root: copy(cloud.root) };
        }
    });
    for (const name of ['syncBossAndLiveEvent', 'syncBossUpdates', 'syncSettingsUpdates', 'syncResetConfigs', 'syncLiveEvent', 'syncSavedMaintenanceEndTime']) firebase[name] = async () => cloud.up;
    return cloud;
}

test('a change the cloud did not take is reported as not saved, and the old value comes back', async () => {
    const boss = await db.createBoss({ name: 'Save Me', interval: 60 });
    const event = await db.createEvent({ name: 'Keep me', event_time: '21:00', occurs_on: ['monday'] });
    db._test.applyRemoteStore(copy(db.getStore()));
    await withServer(async (call) => {
        const cloud = fakeCloud(db.getStore());
        cloud.up = false;
        const before = copy(db.getStore());
        for (const [method, url, body] of [
            ['PUT', `/bosses/${boss.id}`, { name: 'Changed', interval: 60 }],
            ['DELETE', `/bosses/${boss.id}`],
            ['DELETE', `/events/${event.id}`],
            ['POST', '/announcement', { message: 'lost' }],
            ['PUT', '/settings/invasion-visibility', { hide_invasion_bosses: true }],
            ['POST', '/api/settings/passwords', { memberPassword: 'brand-new-member' }]
        ]) {
            const res = await call(method, url, body);
            assert.equal(res.status, 503, `${method} ${url}`);
            assert.equal((await res.json()).notSaved, true, `${method} ${url}`);
        }
        const page = await call('PUT', `/bosses/${boss.id}`, { name: 'Changed' }, CHROME_PAGE);
        assert.equal(page.status, 503);
        assert.match(page.headers.get('content-type'), /text\/html/);
        assert.match(await page.text(), /Not saved/);
        const after = copy(db.getStore());
        for (const key of ['bosses', 'allEvents', 'settings', 'recentLiveEvents']) assert.deepEqual(after[key], before[key], key);

        cloud.up = true;
        assert.ok((await call('DELETE', `/events/${event.id}`)).status < 400);
        assert.equal(cloud.root.allEvents.some(e => e.id === event.id), false);
    });
});

test('during an outage screens keep working, and an alert still ends without a write', async () => {
    const boss = await db.createBoss({ name: 'Blink', interval: 60 });
    await withServer(async (call) => {
        fakeCloud(db.getStore()).up = false;
        let writes = 0;
        firebase.syncBossUpdates = async () => { writes++; return false; };
        Object.assign(db.getStore().bosses.find(b => b.id === boss.id), { pre_spawned: true, pre_spawn_expires_at: '2020-01-01T00:00:00.000Z' });
        const res = await call('GET', '/poll');
        assert.equal(res.status, 200);
        assert.equal((await res.json()).bosses.find(b => b.id === boss.id).pre_spawned, false);
        assert.equal(writes, 0);
    });
});

test('two Admins at once: neither loses an item, revives a deleted one or shares an ID', async () => {
    const mine = await db.createEvent({ name: 'Edited here', event_time: '21:00', occurs_on: ['monday'] });
    const gone = await db.createEvent({ name: 'Deleted elsewhere', event_time: '21:00', occurs_on: ['monday'] });
    db._test.applyRemoteStore(copy(db.getStore()));
    const cloud = fakeCloud(db.getStore());
    try {
        const bossMax = Math.max(...cloud.root.bosses.map(b => b.id));
        cloud.root.allEvents = cloud.root.allEvents.filter(e => e.id !== gone.id);
        cloud.root.allEvents.push({ ...mine, id: gone.id + 1, name: 'Added elsewhere' });
        cloud.root.bosses.push({ id: bossMax + 1, name: 'Boss from elsewhere', interval: 60 });

        await db.updateEvent(mine.id, { name: 'New name', location: undefined });
        const names = cloud.root.allEvents.map(e => e.name);
        assert.ok(names.includes('Added elsewhere') && names.includes('New name'));
        assert.ok(!names.includes('Deleted elsewhere'));
        assert.equal((await db.createEvent({ name: 'Third', event_time: '20:00', occurs_on: ['monday'] })).id, gone.id + 2);
        assert.equal((await db.createBoss({ name: 'Mine', interval: 60 })).id, bossMax + 2);
        assert.equal(new Set(cloud.root.bosses.map(b => b.id)).size, cloud.root.bosses.length);
        assert.ok(db.getBoss(bossMax + 1), 'this screen now has the other Admin\'s boss too');
    } finally { Object.assign(firebase, original); }
});

test('deleting the last event or boss empties the list on every instance', () => {
    const full = copy(db.getStore());
    assert.ok(full.allEvents.length && full.bosses.length);
    const { allEvents, ...noEvents } = full; // Firebase stores no empty list
    db._test.applyRemoteStore(noEvents);
    assert.deepEqual(db.getStore().allEvents, []);
    const { bosses, ...noBosses } = full;
    db._test.applyRemoteStore(noBosses);
    assert.deepEqual(db.getStore().bosses, []);
    assert.equal(db.getStore().allEvents.length, full.allEvents.length);
    db._test.applyRemoteStore({ meta: { dataRevision: 1 } }); // a partial answer empties nothing
    assert.equal(db.getStore().allEvents.length, full.allEvents.length);
    db._test.applyRemoteStore(full);
});

test('a change waits for an up-to-date cache, and is refused when Firebase does not answer', async () => {
    await withServer(async (call) => {
        fakeCloud(db.getStore());
        let trips = 0;
        firebase.roundTrip = async () => { trips++; return false; };
        const res = await call('POST', '/events', { name: 'Too early' });
        assert.equal(res.status, 503);
        assert.equal(trips, 1);
        await call('GET', '/poll');
        assert.equal(trips, 1, 'reading costs no round trip');
    });
});

test('a Firebase write that never answers ends as not saved', async () => {
    const source = fs.readFileSync('server/firebase.js', 'utf8').replace(/\r\n/g, '\n');
    const confirmed = source.match(/function confirmed\(promise, what = 'write'\) \{[\s\S]*?\n\}/)[0];
    const run = vm.runInNewContext(`const WRITE_TIMEOUT_MS = 20; ${confirmed}; confirmed`, { setTimeout, clearTimeout, Promise, Error });
    await assert.rejects(run(new Promise(() => {})), /write timeout/);
    assert.equal(await run(Promise.resolve('ok')), 'ok');
    assert.doesNotMatch(source, /await dbRef\.update/, 'every write has the time limit');
});

test('a cancelled listener is started again, at most once a minute', () => {
    const source = fs.readFileSync('server/firebase.js', 'utf8').replace(/\r\n/g, '\n');
    const listen = source.match(/function listen\(\) \{[\s\S]*?\n\}\n/)[0];
    const ensure = source.match(/function ensureListening\(\) \{[\s\S]*?\n\}/)[0];
    let cancel = null;
    let starts = 0;
    const clock = { t: 1e6, now() { return this.t; } };
    const ensureListening = vm.runInNewContext(`let listening = false, lastListenAt = 0; const LISTEN_RETRY_MS = 60000; ${listen} ${ensure}; ensureListening`, {
        dbRef: { on: (_e, _ok, onCancel) => { starts++; cancel = onCancel; } },
        onTrackerData() {}, recordFirebaseSuccess() {}, recordFirebaseError() {}, decodeFirebaseKeys: v => v, Date: { now: () => clock.now() }
    });
    ensureListening();
    ensureListening();
    assert.equal(starts, 1);
    cancel(new Error('quota'));
    ensureListening();
    assert.equal(starts, 1);
    clock.t += 60000;
    ensureListening();
    assert.equal(starts, 2);
});

test('bad requests get an answer: odd cookie, odd login body, a route that throws', async () => {
    await withServer(async (call) => {
        assert.equal((await call('GET', '/login', undefined, { Cookie: 'x=%E0%A4%A' })).status, 200);
        assert.equal((await call('POST', '/login', { password: { a: 1 } }, { Cookie: '' })).status, 401);
        assert.equal((await call('POST', '/login', [], { Cookie: '' })).status, 401);
        fakeCloud(db.getStore());
        firebase.syncSettingsUpdates = async () => { throw new Error('secret detail'); };
        const res = await call('POST', '/announcement', { message: 'x' });
        assert.equal(res.status, 500);
        assert.doesNotMatch(await res.text(), /secret detail/);
    });
});

test('the Google Sheets copy carries no password hash, token or webhook, but keeps the delays', () => {
    const settings = {
        serverName: '#Kain7', adminPasswordHash: 'HASH-A', memberPasswordHash: 'HASH-M', discordWebhook: 'HOOK',
        googleSheets: { webAppUrl: 'URL', secretToken: 'TOKEN' }, temporaryPasswords: [{ password: 'GUEST' }],
        servers: { s2: { name: '#Erica9', memberPasswordHash: 'HASH-2' } }
    };
    const delays = { boss_1: { minutes: 5 } };
    const { payloadForSheet } = sheets._test;
    for (const payload of [
        payloadForSheet({ settings, resetTimeConfigs: delays }),
        payloadForSheet({ store: { bosses: [], allEvents: [], settings, resetTimeConfigs: delays, killHistory: [1] } })
    ]) {
        const text = JSON.stringify(payload);
        assert.doesNotMatch(text, /HASH-|HOOK|TOKEN|URL|GUEST/);
        assert.match(text, /#Erica9/);
    }
    assert.deepEqual(payloadForSheet({ settings, resetTimeConfigs: delays }).settings.resetTimeConfigs, delays);
    assert.equal(settings.adminPasswordHash, 'HASH-A', 'the original is untouched');
});

test('started during an outage: the sheet copy is view-only for devices already logged in', async () => {
    const cookies = { admin: app.createSession('admin'), member: app.createSession('member') };
    const settings = copy(db.getSettings());
    const sheet = sheets._test.storeFromSheet({
        bosses: [{ id: 1, name: 'Overdue', interval: 60, next_spawn: new Date(Date.now() - 20 * 60000).toISOString() }],
        allEvents: [{ id: 1, name: 'Siege', event_time: 'Sat Dec 30 1899 21:00:00 GMT+0700 (Indochina Time)', occurs_on: ['sunday'], done_on: 'Tue Dec 15 2026 00:00:00 GMT+0700 (Indochina Time)' }],
        settings: { serverName: '#Kain7', hideInvasionBosses: 'false', sharedSounds: '{"rift":"a.mp3"}', announcement: 'null', sessionChecks: JSON.stringify(sessionChecks(settings)) }
    });
    assert.equal(sheet.allEvents[0].event_time, '21:00');
    assert.equal(sheet.allEvents[0].done_on, '2026-12-15');
    assert.deepEqual(sheet.settings.sharedSounds, { rift: 'a.mp3' });
    assert.equal(sheet.settings.announcement, null);
    assert.equal(sheet.settings.hideInvasionBosses, false);

    const real = copy(db.getStore());
    db._test.applyRemoteStore(sheet, 'google-sheets');
    await withServer(async (call) => {
        const as = value => ({ Cookie: `boss_session=${value}` });
        for (const role of ['admin', 'member']) {
            const res = await call('GET', '/poll', undefined, as(cookies[role]));
            assert.equal(res.status, 200, role);
            const body = await res.json();
            assert.ok(new Date(body.bosses[0].next_spawn) > Date.now() - 5 * 60000, 'timers keep moving');
            assert.equal(body.allEvents[0].event_time, '21:00');
            assert.doesNotMatch(JSON.stringify(body), /sessionChecks/);
        }
        const write = await call('POST', '/events', { name: 'No' }, as(cookies.admin));
        assert.equal(write.status, 503);
        assert.match((await write.json()).message, /view only/);
        // The bundled (public) passwords must not open anything.
        for (const password of ['', settings.adminPassword, settings.memberPassword].filter(p => p !== undefined)) {
            assert.equal((await call('POST', '/login', { password }, { Cookie: '' })).status, 401);
        }
        // Firebase is back: its snapshot takes over and saving works again.
        db._test.applyRemoteStore(real);
        assert.equal(db.isBackupSnapshot(), false);
        assert.equal((await call('POST', '/events', { name: 'Yes', event_time: '10:00', occurs_on: ['monday'] }, as(cookies.admin))).status, 200);
    });
});

test('a double-click alert saved in the backup sheet does not flash through an outage', () => {
    // The sheet has no end time for it, and on the backup nobody can switch it off.
    const { bosses } = sheets._test.storeFromSheet({ bosses: [{ id: 1, name: 'Valefar', pre_spawned: true }], settings: {} });
    assert.deepEqual(bosses, [{ id: 1, name: 'Valefar', pre_spawned: false }]);
});
