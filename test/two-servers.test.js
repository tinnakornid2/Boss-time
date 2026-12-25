// Production answers from several server instances, and an idle one sleeps through the others'
// changes. Nothing an instance writes may put its old copy back over a newer change.
const { createCloud } = require('./helpers/two-servers');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const minutes = n => new Date(Date.now() + n * 60000).toISOString();
const hash = (password) => {
    const salt = crypto.randomBytes(16).toString('hex');
    return `scrypt$${salt}$${crypto.scryptSync(password, salt, 64).toString('hex')}`;
};
const boss = (id, name, more = {}) => ({
    id, name, location: 'Dragon V. North', interval: 360, is_invasion: false, chance_of_appearing: '100.00', color: null,
    last_kill_time: minutes(-60), next_spawn: minutes(300), auto_advanced: false, post_maintenance: false, pinned_alive: false,
    pre_spawned: false, updated_at: minutes(-60), ...more
});
const guest = (id, password, more = {}) => ({ id, label: id, password, passwordHash: hash(password), durationHours: 24, createdAt: minutes(-5), expiresAt: minutes(600), usedCount: 0, active: true, ...more });
const seed = (more = {}) => ({
    bosses: [boss(1, 'Chertuba'), boss(2, 'Behemoth'), boss(3, 'Tempest')],
    allEvents: [],
    resetTimeConfigs: {},
    settings: { serverName: 'Test', adminPasswordHash: hash('test-admin-pass'), memberPasswordHash: hash('test-member-pass'), temporaryPasswords: [guest('first', 'guest-first')] },
    meta: { dataRevision: 1 },
    ...more
});

let cloud;
let a;
let b;
test.before(async () => {
    cloud = createCloud(seed());
    a = await cloud.startServer();
    b = await cloud.startServer();
});
test.after(() => { a.close(); b.close(); });

const inCloud = id => cloud.tracker().bosses.find(x => x.id === id);
const passes = () => (cloud.tracker().settings.temporaryPasswords || []).map(p => p.id);

test('the two servers share one database, and a sleeping one hears nothing', async () => {
    cloud.reset(seed());
    await a.call('PUT', '/bosses/2', { last_kill_time: minutes(-10) });
    assert.equal(b.db.getBoss(2).last_kill_time, inCloud(2).last_kill_time);
    b.sleep();
    await a.call('PUT', '/bosses/2', { last_kill_time: minutes(-1) });
    assert.notEqual(b.db.getBoss(2).last_kill_time, inCloud(2).last_kill_time);
    b.wake();
    assert.equal(b.db.getBoss(2).last_kill_time, inCloud(2).last_kill_time);
});

test('an alert that ran out on a server that slept never brings an old kill time back', async () => {
    cloud.reset(seed({ bosses: [boss(1, 'Chertuba'), boss(2, 'Behemoth', { pre_spawned: true, pre_spawn_expires_at: minutes(-1), alerted_by: 'admin' }), boss(3, 'Tempest')] }));
    b.sleep();
    await a.call('PUT', '/bosses/2', { last_kill_time: minutes(-1) });
    const saved = inCloud(2);
    for (const url of ['/poll', '/']) {
        b.sleep();
        assert.equal((await b.call('GET', url)).status, 200);
        assert.deepEqual(inCloud(2), saved, url);
    }
});

test('an alert that ran out on a server that slept never loses a boss when the list became shorter', async () => {
    cloud.reset(seed({ bosses: [boss(1, 'Chertuba'), boss(2, 'Behemoth', { pre_spawned: true, pre_spawn_expires_at: minutes(-1) }), boss(3, 'Tempest')] }));
    b.sleep();
    await a.call('DELETE', '/bosses/1');
    await b.poll();
    assert.deepEqual(cloud.tracker().bosses.map(x => x.id), [2, 3]);
});

test('an alert ends on every screen when its time is up, without writing anything', async () => {
    cloud.reset(seed({ bosses: [boss(1, 'Chertuba', { pre_spawned: true, pre_spawn_expires_at: minutes(-1), alerted_by: 'admin' }), boss(2, 'Behemoth', { pre_spawned: true, pre_spawn_expires_at: minutes(2), alerted_by: 'admin' })] }));
    const shown = (await b.poll()).bosses;
    assert.deepEqual(shown.map(x => x.pre_spawned), [false, true]);
    assert.equal(shown[0].pre_spawn_expires_at ?? null, null);
    assert.equal(shown[0].alerted_by ?? null, null);
    assert.deepEqual(cloud.writes, []);
    // Double-clicking the same boss again starts a new alert.
    assert.equal((await (await b.call('POST', '/bosses/1/notify')).json()).active, true);
});

test('two changes to one boss at the same moment both stay', async () => {
    cloud.reset(seed());
    for (const [first, second] of [[a, b], [b, a]]) {
        cloud.reset(seed());
        await Promise.all([
            first.db.updateBoss(2, { interval: 480, location: 'New place' }),
            second.db.updateBoss(2, { color: '#dc2626' })
        ]);
        const { interval, location, color } = inCloud(2);
        assert.deepEqual({ interval, location, color }, { interval: 480, location: 'New place', color: '#dc2626' });
    }
});

test('a change to many bosses keeps what another Admin saved at the same moment', async () => {
    cloud.reset(seed({ bosses: [boss(1, 'Chertuba', { post_maintenance: true }), boss(2, 'Behemoth', { post_maintenance: true })] }));
    const kill = minutes(-3);
    await Promise.all([
        a.db.updateBoss(2, { last_kill_time: kill, next_spawn: minutes(357) }),
        b.db.batchUpdateBosses(x => (x.post_maintenance ? { post_maintenance: false } : null))
    ]);
    assert.equal(inCloud(2).last_kill_time, kill);
    assert.deepEqual(cloud.tracker().bosses.map(x => x.post_maintenance), [false, false]);
});

test('a change to a boss that another Admin deletes at the same moment leaves no nameless row', async () => {
    cloud.reset(seed());
    await Promise.all([a.db.deleteBoss(3), b.db.updateBoss(3, { color: '#dc2626' })]);
    for (const server of [a, b]) assert.deepEqual((await server.poll()).bosses.map(x => x.name), ['Chertuba', 'Behemoth']);
    await a.db.createBoss({ name: 'Newcomer', interval: 60 });
    assert.deepEqual(cloud.tracker().bosses.map(x => x.name), ['Chertuba', 'Behemoth', 'Newcomer']);
});

test('clearing a time still clears it in the cloud', async () => {
    cloud.reset(seed());
    await a.call('PUT', '/bosses/2', { unset_kill_time: true });
    assert.equal(inCloud(2).last_kill_time, undefined);
    assert.equal(inCloud(2).next_spawn, undefined);
    assert.equal(b.db.getBoss(2).next_spawn ?? null, null);
    assert.equal(inCloud(2).name, 'Behemoth');
});

test('a guest login on a server that slept keeps the passes made and deleted meanwhile', async () => {
    cloud.reset(seed({ settings: { ...seed().settings, temporaryPasswords: [guest('first', 'guest-first'), guest('old', 'guest-old')] } }));
    b.sleep();
    assert.equal((await a.call('DELETE', '/api/settings/guest-passwords/old')).status, 200);
    const made = await (await a.call('POST', '/api/settings/guest-passwords', { label: 'New', password: 'guest-new', durationHours: 24 })).json();
    assert.deepEqual(passes(), ['first', made.password.id]);

    const login = await b.call('POST', '/login', { username: 'guest', password: 'guest-first' }, { role: null });
    assert.match(login.headers.get('set-cookie') || '', /boss_session=/);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(passes(), ['first', made.password.id]);
    assert.equal(cloud.tracker().settings.temporaryPasswords[0].usedCount, 1);
    assert.ok(cloud.tracker().settings.temporaryPasswords[0].lastUsedAt);
});

test('two Admins making a guest pass at the same moment keep both', async () => {
    cloud.reset(seed());
    const made = await Promise.all([
        a.db.createTemporaryPassword({ label: 'A', password: 'guest-from-a' }),
        b.db.createTemporaryPassword({ label: 'B', password: 'guest-from-b' })
    ]);
    assert.deepEqual(passes().sort(), ['first', ...made.map(p => p.id)].sort());
    assert.equal(await b.db.deleteTemporaryPassword(made[0].id), true);
    assert.equal(await b.db.deleteTemporaryPassword('never-existed'), false);
    assert.deepEqual(passes().sort(), ['first', made[1].id].sort());
    assert.equal(cloud.tracker().settings.serverName, 'Test');
});

test('a guest pass made a moment ago already works on a server that slept', async () => {
    cloud.reset(seed());
    b.sleep();
    await a.call('POST', '/api/settings/guest-passwords', { label: 'New', password: 'guest-new', durationHours: 24 });
    const login = await b.call('POST', '/login', { username: 'guest', password: 'guest-new' }, { role: null });
    assert.match(login.headers.get('set-cookie') || '', /boss_session=/);
    const wrong = await b.call('POST', '/login', { username: 'guest', password: 'not-a-password' }, { role: null });
    assert.doesNotMatch(wrong.headers.get('set-cookie') || '', /boss_session=[^;]/);
});

test('a forced reload is the same order on every server, and one that slept tells the same later', async () => {
    cloud.reset(seed());
    assert.equal((await a.poll()).forceReloadAt ?? null, null);
    const ordered = (await (await a.call('POST', '/force-reload')).json()).forceReloadAt;
    assert.ok(Date.parse(ordered));
    assert.equal((await a.poll()).forceReloadAt, ordered);
    assert.equal((await b.poll()).forceReloadAt, ordered);
    b.sleep();
    const again = (await (await a.call('POST', '/force-reload')).json()).forceReloadAt;
    b.wake();
    assert.equal((await b.poll()).forceReloadAt, again);
});

test('a new boss never takes the ID of a deleted one, whichever server deleted it', async () => {
    cloud.reset(seed({ resetTimeConfigs: { boss_3: { hours: 3, minutes: 0 } } }));
    await a.call('DELETE', '/bosses/3');
    const made = await b.db.createBoss({ name: 'Newcomer', interval: 60 });
    assert.equal(made.id, 4);
    assert.equal(b.db.getResetConfigs()[`boss_${made.id}`], undefined);
    await b.db.deleteBoss(made.id);
    assert.equal((await a.db.createBoss({ name: 'Next', interval: 60 })).id, 5);
});

test('a new event never takes the ID of a deleted one', async () => {
    cloud.reset(seed({ allEvents: [{ id: 7, name: 'Siege', event_time: '20:00', occurs_on: ['sunday'], is_event: true }] }));
    await a.call('DELETE', '/events/7');
    assert.equal((await b.db.createEvent({ name: 'Boss Rush', event_time: '21:00', occurs_on: ['monday'] })).id, 8);
});

test('a save the database is slow to answer is reported as unknown, not as "not saved": it can still arrive', async () => {
    cloud.reset(seed());
    for (const [method, url, body, arrived] of [
        ['PUT', '/bosses/1', { name: 'Chertuba', interval: 90 }, () => inCloud(1).interval === 90],
        ['DELETE', '/bosses/2', undefined, () => !inCloud(2)],
        ['POST', '/api/settings/guest-passwords', { label: 'Slow', password: 'guest-slow', durationHours: 24 }, () => passes().length === 2]
    ]) {
        cloud.hold();
        const res = await a.call(method, url, body);
        assert.equal(res.status, 503, url);
        const reply = await res.json();
        assert.equal(reply.notSaved, true, 'the page shows the message');
        assert.doesNotMatch(reply.message, /ยังไม่ได้บันทึก|Not saved/, url);
        assert.match(reply.message, /ยังไม่รู้ว่าบันทึกแล้วหรือยัง.* \/ .*may or may not/, url);
        assert.equal(arrived(), false);
        cloud.release();
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(arrived(), true, url);
        assert.deepEqual(a.db.getBosses().map(x => [x.id, x.interval]), cloud.tracker().bosses.map(x => [x.id, x.interval]), 'and this server shows it');
    }
});

test('phone alerts and the midnight log of a server that slept use the times saved meanwhile', async (t) => {
    process.env.PUSH_TICK_SECRET = 'trigger-secret';
    const push = require('../server/push'); // server b's: it started last
    const { tick } = push;
    const realNow = Date.now;
    let stopped = 0;
    const stopForAMinute = () => { stopped += 60000; Date.now = () => realNow() + stopped; }; // the clock jumps
    t.after(() => { delete process.env.PUSH_TICK_SECRET; push.tick = tick; Date.now = realNow; cloud.silent = false; });
    let alerted = [];
    push.tick = async ({ bosses }) => { alerted = bosses; return { enabled: true, sent: 0, until: 1 }; };
    const trigger = { role: null, 'x-push-tick-secret': 'trigger-secret' };
    const ask = {
        alerts: async () => { const res = await b.call('POST', '/api/push/tick', {}, trigger); return [res.status, alerted.find(x => x.id === 2)?.last_kill_time]; },
        log: async () => { const res = await b.call('GET', '/api/report/snapshot', undefined, trigger); return [res.status, (await res.json()).rows?.find(row => row.id === 2)?.killIso]; }
    };
    cloud.reset(seed());

    for (const name of ['alerts', 'log']) {
        const before = cloud.reads;
        await ask[name]();
        assert.equal(cloud.reads, before, `${name}: a server that stayed awake asks Firebase nothing`);

        b.sleep();
        await a.call('PUT', '/bosses/2', { last_kill_time: minutes(name === 'log' ? -2 : -1) });
        stopForAMinute();
        assert.deepEqual(await ask[name](), [200, inCloud(2).last_kill_time], name);
    }

    for (const name of ['alerts', 'log']) {
        cloud.silent = true;
        stopForAMinute();
        assert.equal((await ask[name]())[0], 503, `${name}: no answer, so the trigger asks again next minute`);
        assert.deepEqual(await ask[name](), [200, inCloud(2).last_kill_time], `${name}: Firebase is down, so the times this server has must do`);
        cloud.silent = false;
        assert.equal((await ask[name]())[0], 200);
    }
});
