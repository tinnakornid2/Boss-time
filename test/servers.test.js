require('./helpers/isolated-data');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const db = require('../server/db');
const push = require('../server/push');
const Servers = require('../server/servers');
const app = require('../server/server');

const MIN = 60 * 1000;

async function withServer(fn) {
    const server = app.listen(0);
    const { port } = server.address();
    try {
        await fn(`http://127.0.0.1:${port}`);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
}
const cookie = (role, extra = '') => `boss_session=${app.createSession(role)}${extra}`;
const send = (base, method, url, role, body, headers = {}) => fetch(`${base}${url}`, {
    method,
    headers: { Cookie: cookie(role), 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
});
const poll = async (base, serverId) => (await fetch(`${base}/poll`, {
    headers: { Cookie: cookie('admin'), ...(serverId ? { 'x-tracker-server': serverId } : {}) }
})).json();

// ---------- servers module ----------

test('the main server is the old settings; other servers come from settings.servers', () => {
    const settings = {
        serverName: '#Kain7', invasionLabel: 'L3', invasionColor: '#facc15', hideInvasionBosses: true,
        servers: { s2: { name: 'Eloni 2', color: '#22c55e', invasionLabel: 'K1', invasionColor: '#ec4899', hideInvasionBosses: false, order: 1 } }
    };
    const list = Servers.list(settings);
    assert.deepEqual(list.map(s => s.id), ['main', 's2']);
    assert.equal(list[0].name, '#Kain7');
    assert.equal(list[0].hideInvasionBosses, true);
    assert.equal(list[1].invasionLabel, 'K1');
    assert.equal(list[1].hideInvasionBosses, false, 'each server hides its own invasion');
    // A Google Sheets failover gives the servers back as JSON text.
    assert.equal(Servers.list({ ...settings, servers: JSON.stringify(settings.servers) }).length, 2);
});

test('a request picks its server by header, then ?server=, then the cookie; unknown means main', () => {
    const settings = { servers: { s2: { name: 'Eloni 2' } } };
    const req = (headers = {}, query = {}) => ({ headers, query });
    assert.equal(Servers.resolve(req({ 'x-tracker-server': 's2' }), settings).id, 's2');
    assert.equal(Servers.resolve(req({}, { server: 's2' }), settings).id, 's2');
    assert.equal(Servers.resolve(req({ cookie: 'a=1; bt_server=s2' }), settings).id, 's2');
    assert.equal(Servers.resolve(req({ 'x-tracker-server': 's9' }), settings).id, 'main', 'deleted server');
    assert.equal(Servers.resolve(req(), settings).id, 'main');
    assert.equal(Servers.serverOf({}), 'main');
    assert.equal(Servers.serverOf({ server_id: 's2' }), 's2');
});

// ---------- routes ----------

test('Admin adds a server: a full copy of main, then every boss, event and setting is separate', async () => {
    await withServer(async (base) => {
        assert.equal((await send(base, 'POST', '/servers', 'member', { name: 'X' })).status, 403, 'members cannot add servers');
        const mainBefore = await poll(base);
        const mainNormal = mainBefore.bosses.filter(b => !b.is_invasion && b.kind !== 'rift');
        const added = await (await send(base, 'POST', '/servers', 'admin', { name: 'Eloni 2', color: '#22c55e', invasionLabel: 'K1', invasionColor: '#ec4899' })).json();
        assert.equal(added.success, true);
        const id = added.id;
        assert.match(id, /^s\d+$/);
        const mainEvents = (mainBefore.allEvents || []).length;
        assert.deepEqual(added.copied, { bosses: mainBefore.bosses.length, events: mainEvents }, 'the new server starts as a copy of main');

        let other = await poll(base, id);
        assert.deepEqual(other.bosses.map(b => b.name).sort(), mainBefore.bosses.map(b => b.name).sort(), 'normal, invasion and rift bosses copied');
        assert.equal(other.bosses.filter(b => b.is_invasion).length, mainBefore.bosses.filter(b => b.is_invasion).length);
        assert.equal((other.allEvents || []).length, mainEvents, 'events copied');
        assert.ok(other.bosses.filter(b => b.kind !== 'rift').every(b => !b.last_kill_time), 'copies start Unset');
        assert.ok(db.getBosses().filter(b => b.server_id === id).every(b => b.shared_id === undefined), 'copies are not linked to main');

        // Admin on the Eloni 2 page adds a normal boss, an invasion boss and an event.
        const h = { 'x-tracker-server': id };
        const kill = new Date(Date.now() - 10 * MIN).toISOString();
        assert.equal((await send(base, 'POST', '/bosses', 'admin', { name: 'Srv2 Valefar', interval: 60, last_kill_time: kill }, h)).status, 200);
        assert.equal((await send(base, 'POST', '/bosses', 'admin', { name: 'Srv2 Medusa', interval: 60, is_invasion: true }, h)).status, 200);
        assert.equal((await send(base, 'POST', '/events', 'admin', { name: 'Srv2 Siege', event_time: '20:00', occurs_on: ['monday'] }, h)).status, 200);

        other = await poll(base, id);
        const main = await poll(base);
        const srvVal = other.bosses.find(b => b.name === 'Srv2 Valefar');
        assert.ok(srvVal && srvVal.next_spawn, 'the boss is added on its server with its kill time');
        assert.ok(!main.bosses.some(b => b.name === 'Srv2 Valefar'), 'a normal boss stays on its server too');
        assert.ok(other.bosses.some(b => b.name === 'Srv2 Medusa'));
        assert.ok(!main.bosses.some(b => b.name === 'Srv2 Medusa'), 'invasion bosses stay on their server');
        assert.ok(other.allEvents.some(e => e.name === 'Srv2 Siege'));
        assert.ok(!(main.allEvents || []).some(e => e.name === 'Srv2 Siege'), 'events stay on their server');
        assert.equal(other.invasionLabel, 'K1');
        assert.equal(other.invasionColor, '#ec4899');

        // Renaming a copied boss on Eloni 2 leaves the main boss alone.
        const copied = db.getBosses().find(b => b.server_id === id && b.copied_from && !b.is_invasion && b.kind !== 'rift');
        const source = db.getBoss(copied.copied_from);
        await send(base, 'PUT', `/bosses/${copied.id}`, 'admin', { name: 'Only On 2', location: 'Cave', interval: '01:00', color: '#ef4444' }, h);
        assert.equal(db.getBoss(copied.id).name, 'Only On 2');
        assert.equal(db.getBoss(source.id).name, source.name, 'main boss unchanged');
        assert.equal(db.getBoss(source.id).color, source.color);

        // Hiding invasion on Eloni 2 does not hide it on the main server.
        const mainHidden = db.getSettings().hideInvasionBosses;
        await send(base, 'PUT', '/settings/invasion-visibility', 'admin', { hide_invasion_bosses: true }, h);
        assert.equal((await poll(base, id)).hideInvasionBosses, true);
        assert.equal((await poll(base)).hideInvasionBosses, Boolean(mainHidden), 'main unchanged');
        await send(base, 'PUT', '/settings/invasion-label', 'admin', { invasion_label: 'K2' }, h);
        assert.equal((await poll(base, id)).invasionLabel, 'K2');
        assert.notEqual((await poll(base)).invasionLabel, 'K2');

        // Clearing invasion times on Eloni 2 leaves other servers alone.
        const srv2Inv = db.getBosses().find(b => b.name === 'Srv2 Medusa');
        await db.updateBoss(srv2Inv.id, { next_spawn: new Date(Date.now() + 30 * MIN).toISOString() });
        const mainInv = db.getBosses().find(b => b.is_invasion && Servers.serverOf(b) === 'main' && b.next_spawn);
        await send(base, 'POST', '/bosses/reset-invasion-kill-times', 'admin', {}, h);
        assert.equal(db.getBoss(srv2Inv.id).next_spawn, null);
        if (mainInv) assert.equal(db.getBoss(mainInv.id).next_spawn, mainInv.next_spawn, 'main invasion kept');

        // Deleting a boss on one server leaves the main copy.
        await send(base, 'DELETE', `/bosses/${copied.id}`, 'admin', undefined, h);
        assert.equal(db.getBoss(copied.id), undefined);
        assert.ok(db.getBoss(source.id), 'main boss kept');

        // Deleting the server removes its bosses and events; main data stays.
        assert.equal((await send(base, 'DELETE', '/servers/main', 'admin')).status, 400);
        const removed = await (await send(base, 'DELETE', `/servers/${id}`, 'admin')).json();
        assert.deepEqual(removed.removed, { bosses: mainBefore.bosses.length + 1, events: mainEvents + 1 });
        assert.equal(db.getBosses().filter(b => b.server_id === id).length, 0);
        assert.equal((await poll(base)).bosses.length, mainBefore.bosses.length);
        assert.equal((await poll(base, id)).currentServer, 'main', 'a deleted server falls back to main');
    });
});

test('the dashboard page keeps the server in its URL and lists the servers', async () => {
    await withServer(async (base) => {
        const added = await (await send(base, 'POST', '/servers', 'admin', { name: 'Kain 5' })).json();
        const res = await fetch(`${base}/?server=${added.id}`, { headers: { Cookie: cookie('admin'), 'X-Inertia': 'true', Accept: 'application/json' } });
        const page = await res.json();
        assert.equal(page.url, `/?server=${added.id}`);
        assert.equal(page.props.currentServer, added.id);
        assert.equal(page.props.name, 'Kain 5');
        assert.ok(page.props.servers.some(s => s.id === 'main'));
        await send(base, 'DELETE', `/servers/${added.id}`, 'admin');
    });
});

// ---------- push ----------

test('push: each device gets only the servers it follows, with the server name in front', () => {
    const servers = Servers.list({
        invasionLabel: 'L3', hideInvasionBosses: false,
        servers: { s2: { name: 'Eloni 2', invasionLabel: 'K1', hideInvasionBosses: false }, s3: { name: 'Kain 5', invasionLabel: 'L5', hideInvasionBosses: true } }
    });
    const nowMs = Date.parse('2026-12-14T12:00:00Z');
    const spawn = new Date(nowMs + 5 * MIN).toISOString();
    const items = push.collectItems({
        servers,
        nowMs,
        bosses: [
            { id: 1, name: 'Valefar', next_spawn: spawn },
            { id: 2, name: 'Medusa', is_invasion: true, next_spawn: spawn },
            { id: 3, name: 'Valefar', server_id: 's2', next_spawn: spawn },
            { id: 4, name: 'Cruma', is_invasion: true, server_id: 's2', next_spawn: spawn },
            { id: 5, name: 'Breka', is_invasion: true, server_id: 's3', next_spawn: spawn },
            { id: 6, name: 'Ghost', server_id: 's9', next_spawn: spawn }
        ],
        events: [{ id: 7, name: 'Siege', server_id: 's2', next_spawn: spawn }]
    });
    const label = Object.fromEntries(items.map(i => [i.key, `${i.label ? i.label + ' ' : ''}${i.name}`]));
    assert.equal(label.boss_1, 'Valefar');
    assert.equal(label.boss_2, 'L3 Medusa');
    assert.equal(label.boss_3, 'Eloni 2 Valefar');
    assert.equal(label.boss_4, 'Eloni 2 K1 Cruma');
    assert.equal(label.event_7, 'Eloni 2 Siege');
    assert.equal(label.boss_5, undefined, 'Kain 5 hides its invasion');
    assert.equal(label.boss_6, undefined, 'a deleted server sends nothing');

    const due = (prefs) => push.dueAlertsForPrefs(push.normalizePrefs(prefs), items, nowMs - MIN, nowMs + MIN)
        .flatMap(alert => alert.items.map(item => item.key)).sort();
    assert.deepEqual(due({}), ['boss_1', 'boss_2'], 'default: the main server only');
    assert.deepEqual(due({ servers: ['s2'] }), ['boss_3', 'boss_4', 'event_7']);
    assert.deepEqual(due({ servers: ['main', 's2'] }), ['boss_1', 'boss_2', 'boss_3', 'boss_4', 'event_7']);
    assert.deepEqual(push.normalizePrefs({ servers: ['main', 'bad id', 's2', 's2'] }).servers, ['main', 's2']);
});

// ---------- browser ----------

test('the dashboard loads the server switcher before the dashboard bundle and live events stay on their server', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'server', 'server.js'), 'utf8');
    assert.ok(html.indexOf('/js/server-switcher.js') < html.indexOf('/js/realtime-alerts.js'));
    const alerts = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'realtime-alerts.js'), 'utf8');
    assert.match(alerts, /if \(isOtherServer\(event\.boss\) \|\| isOtherServer\(event\.event\) \|\| \(event\.server_id && isOtherServer\(event\)\)\)/);
});

// ---------- every shared setting is per server (owner 2026-12-14: "แยกทั้งหมด") ----------

test('announcement, Admin sounds and the maintenance time are per server', async () => {
    await withServer(async (base) => {
        const { id } = await (await send(base, 'POST', '/servers', 'admin', { name: 'Eloni 3' })).json();
        const h = { 'x-tracker-server': id };
        const mainBefore = await poll(base);

        assert.equal((await send(base, 'POST', '/announcement', 'admin', { message: 'Siege tonight on 3', urgent: true }, h)).status, 200);
        assert.equal((await send(base, 'PUT', '/settings/shared-sounds', 'admin', { announcement: 'bell' }, h)).status, 200);
        assert.equal((await send(base, 'POST', '/bosses/save-reset-boss-config', 'admin', { configs: {}, maintenance_end_time: '09:30' }, h)).status < 400, true);

        const other = await poll(base, id);
        assert.equal(other.announcement.message, 'Siege tonight on 3');
        assert.equal(other.sharedSounds.announcement, 'bell');
        assert.equal(other.savedMaintenanceEndTime, '09:30');
        assert.notEqual((await poll(base)).savedMaintenanceEndTime, '09:30', 'main maintenance time unchanged');

        const main = await poll(base);
        assert.deepEqual(main.announcement, mainBefore.announcement, 'main announcement unchanged');
        assert.deepEqual(main.sharedSounds, mainBefore.sharedSounds, 'main sounds unchanged');

        await send(base, 'POST', '/announcement/clear', 'admin', {}, h);
        assert.equal((await poll(base, id)).announcement, null);
        await send(base, 'DELETE', `/servers/${id}`, 'admin');
    });
});

test('a reset time saved by name on the main server never applies to a same-named boss elsewhere', () => {
    const { getResetConfig } = require('../server/reset-time-configs');
    const configs = { Valefar: { hours: 1, minutes: 0 } };
    assert.ok(getResetConfig(configs, { id: 1, name: 'Valefar' }));
    assert.equal(getResetConfig(configs, { id: 2, name: 'Valefar', server_id: 's2' }), null);
});

test('push: an announcement goes only to devices following its server, with the server name', () => {
    const server = { id: 's2', name: 'Eloni 2', main: false };
    const msg = push.buildAnnouncementMessage({ message: 'Boss rush' }, 'en', server);
    assert.match(msg.title, /Eloni 2: Boss rush/);
    assert.match(push.buildAnnouncementMessage({ message: 'Boss rush' }, 'en').title, /^📢 Boss rush$/);
});

test('a new server copies rift bosses with their schedule but not the Spawned mark', async () => {
    await withServer(async (base) => {
        const openAt = new Date(Date.now() + 60 * MIN).toISOString();
        const rift = await db.createBoss({ name: 'Copy Rift', kind: 'rift', rift: { open_at: openAt, confirmed: true } });
        const { id } = await (await send(base, 'POST', '/servers', 'admin', { name: 'Rift Copy' })).json();
        const copy = db.getBosses().find(b => b.server_id === id && b.name === 'Copy Rift');
        assert.ok(copy, 'rift copied');
        assert.equal(copy.kind, 'rift');
        assert.equal(copy.rift.open_at, openAt);
        assert.equal(copy.rift.confirmed, undefined);
        assert.equal(db.getBoss(rift.id).rift.confirmed, true, 'main rift unchanged');
        await send(base, 'DELETE', `/servers/${id}`, 'admin');
        await db.deleteBoss(rift.id);
    });
});

test('maintenance delays are copied to a new server, then each server resets only its own bosses', async () => {
    await withServer(async (base) => {
        const mainBoss = db.getBosses().find(b => !b.server_id && !b.is_invasion && b.kind !== 'rift');
        await db.saveResetConfigs({ [`boss_${mainBoss.id}`]: { hours: 1, minutes: 30 } });
        const { id } = await (await send(base, 'POST', '/servers', 'admin', { name: 'Maint' })).json();
        const copy = db.getBosses().find(b => b.server_id === id && b.copied_from === mainBoss.id);
        assert.ok(copy);
        assert.deepEqual(db.getResetConfigs()[`boss_${copy.id}`], { hours: 1, minutes: 30 }, 'delay copied');

        // A delay changed on Maint stays on Maint.
        await send(base, 'POST', '/bosses/save-reset-boss-config', 'admin', { configs: [{ boss_id: copy.id, delay_hours: 2, delay_minutes: 15 }] }, { 'x-tracker-server': id });
        assert.deepEqual(db.getResetConfigs()[`boss_${copy.id}`], { hours: 2, minutes: 15 });
        assert.deepEqual(db.getResetConfigs()[`boss_${mainBoss.id}`], { hours: 1, minutes: 30 });

        // Applying maintenance on Maint resets only Maint's bosses.
        const mainSpawn = db.getBoss(mainBoss.id).next_spawn;
        const mainMaint = Boolean(db.getBoss(mainBoss.id).post_maintenance);
        await send(base, 'POST', '/bosses/apply-reset-boss-time', 'admin', { maintenance_end_time: '10:00' }, { 'x-tracker-server': id });
        assert.ok(db.getBoss(copy.id).post_maintenance);
        assert.equal(db.getBoss(mainBoss.id).next_spawn, mainSpawn, 'main untouched');
        assert.equal(Boolean(db.getBoss(mainBoss.id).post_maintenance), mainMaint);
        await send(base, 'POST', '/bosses/cancel-maintenance-mode', 'admin', {}, { 'x-tracker-server': id });
        assert.equal(db.getBoss(copy.id).post_maintenance, false);
        await send(base, 'DELETE', `/servers/${id}`, 'admin');
    });
});

test('a server Member password opens only that server; Admin keeps the server bar', async () => {
    await withServer(async (base) => {
        const { id } = await (await send(base, 'POST', '/servers', 'admin', { name: 'Locked', memberPassword: 'srv-member-pass-1' })).json();
        const other = await (await send(base, 'POST', '/servers', 'admin', { name: 'Other' })).json();
        assert.equal((await send(base, 'PUT', `/servers/${other.id}`, 'admin', { name: 'Other', memberPassword: 'srv-member-pass-1' })).status, 400, 'passwords must be unique');
        assert.equal((await send(base, 'PUT', `/servers/${other.id}`, 'admin', { name: 'Other', memberPassword: 'short' })).status, 400);
        const listed = (await (await send(base, 'GET', '/poll', 'admin')).json()).servers;
        assert.equal(listed.find(s => s.id === id).hasMemberPassword, true);
        assert.ok(listed.length >= 3, 'Admin sees every server');

        const login = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'srv-member-pass-1' }) });
        assert.equal(login.status, 303);
        const sessionCookie = login.headers.get('set-cookie').match(/boss_session=[^;]+/)[0];
        const get = (url, headers = {}) => fetch(`${base}${url}`, { headers: { Cookie: sessionCookie, Accept: 'application/json', ...headers } });

        // Asking for main or another server still answers with the locked server.
        for (const headers of [{}, { 'x-tracker-server': 'main' }, { 'x-tracker-server': other.id }]) {
            const data = await (await get('/poll', headers)).json();
            assert.equal(data.currentServer, id);
            assert.deepEqual(data.servers.map(s => s.id), [id], 'no other servers listed');
            assert.equal(data.canManageServers, false);
            assert.ok(data.bosses.every(b => b.server_id === id));
        }
        // Member is still view-only.
        const boss = db.getBosses().find(b => b.server_id === id);
        const put = await fetch(`${base}/bosses/${boss.id}`, { method: 'PUT', headers: { Cookie: sessionCookie, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ name: 'x' }) });
        assert.equal(put.status, 403);

        // A new password ends the old session; deleting the server too.
        await send(base, 'PUT', `/servers/${id}`, 'admin', { name: 'Locked', memberPassword: 'srv-member-pass-2' });
        assert.equal((await get('/poll')).status, 401);
        await send(base, 'DELETE', `/servers/${id}`, 'admin');
        await send(base, 'DELETE', `/servers/${other.id}`, 'admin');
    });
});

test('guest passes belong to the server being viewed', async () => {
    await withServer(async (base) => {
        const { id } = await (await send(base, 'POST', '/servers', 'admin', { name: 'Guests' })).json();
        const h = { 'x-tracker-server': id };
        const made = await (await send(base, 'POST', '/api/settings/guest-passwords', 'admin', { label: 'g', password: 'guest-pass-srv', durationHours: 1 }, h)).json();
        assert.equal(made.password.server_id, id);
        const onServer = await (await send(base, 'GET', '/api/settings/guest-passwords', 'admin', undefined, h)).json();
        assert.ok(onServer.passwords.some(p => p.id === made.password.id));
        const onMain = await (await send(base, 'GET', '/api/settings/guest-passwords', 'admin')).json();
        assert.ok(!onMain.passwords.some(p => p.id === made.password.id));
        const login = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'guest-pass-srv' }) });
        const sessionCookie = login.headers.get('set-cookie').match(/boss_session=[^;]+/)[0];
        const data = await (await fetch(`${base}/poll`, { headers: { Cookie: sessionCookie } })).json();
        assert.equal(data.currentServer, id);
        await send(base, 'DELETE', `/servers/${id}`, 'admin');
        assert.ok(!db.getTemporaryPasswords().some(p => p.id === made.password.id), 'deleting a server removes its guest passes');
    });
});

test('the browser keeps Display, Audio and Invasion settings per server; Admin-tab ones are shared', () => {
    const vm = require('node:vm');
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'server-switcher.js'), 'utf8');
    function makeStorage() {
        function Storage() { this.m = new Map(); }
        Storage.prototype.getItem = function (k) { return this.m.has(k) ? this.m.get(k) : null; };
        Storage.prototype.setItem = function (k, v) { this.m.set(k, String(v)); };
        Storage.prototype.removeItem = function (k) { this.m.delete(k); };
        return Storage;
    }
    const Storage = makeStorage();
    const localStorage = new Storage();
    localStorage.setItem('dashboard.alertVolume', '0.8');
    localStorage.setItem('dashboard.adminHoverActions', 'true');
    localStorage.setItem('dashboard.hideInvasionBosses', 'true');
    const window = { addEventListener() {}, localStorage, location: { search: '?server=s2', protocol: 'https:', href: 'https://x/?server=s2', origin: 'https://x' } };
    window.window = window;
    const document = { cookie: '', readyState: 'loading', addEventListener() {}, documentElement: { classList: { toggle() {} } } };
    vm.runInNewContext(src, { window, document, Storage, localStorage, location: window.location, URLSearchParams, URL, Headers: class {}, JSON, Object, Set, Map, String, Array, Promise, Math });

    assert.equal(window.__trackerServer, 's2');
    assert.equal(localStorage.getItem('dashboard.alertVolume'), '0.8', 'starts from the main server value');
    localStorage.setItem('dashboard.alertVolume', '0.2');
    assert.equal(localStorage.m.get('dashboard.alertVolume'), '0.8', 'main value untouched');
    assert.equal(localStorage.getItem('dashboard.alertVolume'), '0.2');
    assert.equal(localStorage.getItem('dashboard.hideInvasionBosses'), null, "never borrows main's invasion visibility");
    localStorage.setItem('dashboard.adminHoverActions', 'false');
    assert.equal(localStorage.m.get('dashboard.adminHoverActions'), 'false', 'Admin-tab settings are shared');
    localStorage.removeItem('dashboard.alertVolume');
    assert.equal(localStorage.getItem('dashboard.alertVolume'), null, 'a reset means default on this server');
});

test('the old Member password and main guest passes see only the main server; Admin may switch', async () => {
    await withServer(async (base) => {
        const { id } = await (await send(base, 'POST', '/servers', 'admin', { name: 'Hidden' })).json();
        for (const role of ['member']) {
            const data = await (await send(base, 'GET', '/poll', role, undefined, { 'x-tracker-server': id })).json();
            assert.equal(data.currentServer, 'main', `${role} stays on main`);
            assert.deepEqual(data.servers.map(s => s.id), ['main'], 'no server bar for Member');
            assert.ok(data.bosses.every(b => !b.server_id));
        }
        const admin = await (await send(base, 'GET', '/poll', 'admin', undefined, { 'x-tracker-server': id })).json();
        assert.equal(admin.currentServer, id, 'Admin opens any server');
        assert.ok(admin.servers.length >= 2);
        await send(base, 'DELETE', `/servers/${id}`, 'admin');
    });
});

test('push: Member and guest devices follow only their own server; Admin follows what it picks', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'push.js'), 'utf8');
    assert.match(src, /function lockedServer\(who\)/);
    const now = Date.parse('2026-12-15T12:00:00Z');
    const spawn = new Date(now + 5 * MIN + 20000).toISOString();
    const servers = [{ id: 'main', main: true, name: 'Main', invasionLabel: 'L3', hideInvasionBosses: false }, { id: 's7', name: 'Seven', invasionLabel: 'K1', hideInvasionBosses: false }];
    const bosses = [
        { id: 1, name: 'Valefar', next_spawn: spawn, last_kill_time: 'x', interval: 60 },
        { id: 9, name: 'Valefar', server_id: 's7', next_spawn: spawn, last_kill_time: 'x', interval: 60 }
    ];
    const items = push.collectItems({ bosses, events: [], servers, nowMs: now, calculateBossAutoAdvance: b => b });
    const titles = (servers_) => push.dueAlertsForPrefs(push.normalizePrefs({ servers: servers_, leads: [5] }), items, now - 40000, now + 20001)
        .map(a => push.buildAlertMessage(a, 'en').title);
    assert.deepEqual(titles(['main', 's7']), ['⏳ Valefar, Seven Valefar in 5 min'], 'one message, each server named');
    assert.deepEqual(titles(['s7']), ['⏳ Seven Valefar in 5 min']);
});

test('System Passwords: Admin and Member each have their own Save button', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'server.js'), 'utf8');
    assert.match(src, /submitAdminPasswords\('admin'\)/);
    assert.match(src, /submitAdminPasswords\('member'\)/);
    assert.match(src, /kind === 'admin' \? \{ adminPassword: value \} : \{ memberPassword: value \}/);

    await withServer(async (base) => {
        const post = (cookieValue, body) => fetch(`${base}/api/settings/passwords`, { method: 'POST', headers: { Cookie: cookieValue, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
        const login = async (pw) => {
            const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: pw }) });
            const c = (r.headers.get('set-cookie') || '').match(/boss_session=[^;]+/);
            return c ? c[0] : null;
        };
        await post(cookie('admin'), { adminPassword: 'keep-admin-pass-1', memberPassword: 'old-member-pass-1' });
        const admin = await login('keep-admin-pass-1');
        const memberOld = await login('old-member-pass-1');
        assert.equal((await post(admin, { memberPassword: 'short' })).status, 400, 'a short password is refused, not skipped');
        assert.equal((await post(admin, { memberPassword: 'new-member-pass-2' })).status, 200);
        assert.ok(await login('keep-admin-pass-1'), 'Admin password unchanged');
        assert.equal(await login('old-member-pass-1'), null);
        assert.ok(await login('new-member-pass-2'));
        assert.equal((await fetch(`${base}/poll`, { headers: { Cookie: memberOld } })).status, 401, 'old Member sessions end');
    });
});

test('System Passwords on a server page saves that server\'s Member password, never main\'s', async () => {
    await withServer(async (base) => {
        const { id } = await (await send(base, 'POST', '/servers', 'admin', { name: 'Page Pass' })).json();
        const mainHash = db.getSettings().memberPasswordHash;
        const res = await send(base, 'POST', '/api/settings/passwords', 'admin', { memberPassword: 'page-pass-member-1' }, { 'x-tracker-server': id });
        assert.equal(res.status, 200);
        assert.equal(db.getSettings().memberPasswordHash, mainHash, 'main Member password unchanged');
        assert.ok(db.getSettings().servers[id].memberPasswordHash, 'server Member password set');
        const login = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'page-pass-member-1' }) });
        const sessionCookie = login.headers.get('set-cookie').match(/boss_session=[^;]+/)[0];
        const data = await (await fetch(`${base}/poll`, { headers: { Cookie: sessionCookie } })).json();
        assert.equal(data.currentServer, id, 'logs in to that server');
        // The page shows which server the box is for.
        const page = await fetch(`${base}/?server=${id}`, { headers: { Cookie: cookie('admin') } });
        assert.match(await page.text(), /pwd-server-name">Page Pass</);
        await send(base, 'DELETE', `/servers/${id}`, 'admin');
    });
});

test('push: an Admin device follows the server page open on it; Member/guest stay on their login server', async () => {
    const express = require('express');
    const createPushRouter = require('../server/routes/push');
    const saved = [];
    const original = push.updatePrefs;
    push.updatePrefs = async (who, endpoint, prefs) => { saved.push({ role: who.role, prefs }); return { ok: true, prefs }; };
    try {
        let who = { role: 'admin' };
        const app = express();
        app.use(express.json());
        app.set('currentServerId', (req) => req.headers['x-tracker-server'] || 'main');
        app.use('/push', createPushRouter(() => who));
        const srv = app.listen(0);
        const base = `http://127.0.0.1:${srv.address().port}`;
        const put = (serverId, prefs) => fetch(`${base}/push/subscription`, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-tracker-server': serverId }, body: JSON.stringify({ endpoint: 'https://x', prefs }) });
        await put('s7', { lang: 'th', servers: ['main', 's2'] });
        await put('main', { lang: 'en' });
        who = { role: 'member', server: 's2' };
        await put('s7', { lang: 'en' });
        srv.close();
        assert.deepEqual(saved[0].prefs, { lang: 'th', servers: ['s7'] });
        assert.deepEqual(saved[1].prefs.servers, ['main']);
        assert.equal(saved[2].prefs.servers, undefined, 'member prefs untouched here (push.js locks them to s2)');
    } finally {
        push.updatePrefs = original;
    }
});

test('push: the 🔔 status always returns complete prefs even when Firebase dropped empty lists', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'push.js'), 'utf8');
    assert.match(src, /subscribed: true, prefs: recordPrefs\(record\)/);
    const p = push.normalizePrefs({ lang: 'th', servers: ['s2'] }); // as read back: no mutedIds
    assert.deepEqual(p.mutedIds, []);
    assert.ok(Array.isArray(p.leads));
    const ui = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'push-notifications.js'), 'utf8');
    assert.match(ui, /Array\.isArray\(prefs\.mutedIds\)/);
    assert.match(ui, /return renderPrefs\(\)/);
});

test('a new server: bosses and events are saved in one write, so the write\'s echo cannot drop the events', async () => {
    const firebase = require('../server/firebase');
    const saved = { isReady: firebase.isReady, transactionTracker: firebase.transactionTracker, syncBossUpdates: firebase.syncBossUpdates, syncResetConfigs: firebase.syncResetConfigs };
    firebase.isReady = () => true;
    firebase.syncResetConfigs = async () => true;
    const calls = [];
    firebase.transactionTracker = async (edit) => {
        const root = { ...db.getStore(), ...edit(db.getStore()) };
        calls.push({ bosses: root.bosses.filter(b => b.server_id === 's901').length, events: root.allEvents.filter(e => e.server_id === 's901').length });
        return { ok: true, root };
    };
    firebase.syncBossUpdates = async () => { calls.push('bosses alone'); return true; };
    try {
        const mainEvents = db.getAllEvents().filter(e => !e.server_id).length;
        assert.ok(mainEvents > 0);
        const copied = await db.copyRosterToServer('s901');
        assert.equal(copied.events, mainEvents);
        assert.deepEqual(calls, [{ bosses: copied.bosses, events: mainEvents }]);
    } finally {
        Object.assign(firebase, saved);
        await db.deleteServerData('s901');
    }
});

test('copy events from main adds only what the server lacks, for the main Admin only', async () => {
    await withServer(async (base) => {
        const { id } = await (await send(base, 'POST', '/servers', 'admin', { name: 'Events Srv' })).json();
        try {
            const of = (sid) => db.getAllEvents().filter(e => (e.server_id || 'main') === sid);
            const main = of('main');
            const copy = (role, sid = id) => send(base, 'POST', `/servers/${sid}/copy-events`, role);
            assert.equal((await (await copy('admin')).json()).added, 0, 'nothing is doubled');
            for (const e of of(id).slice(1)) await db.deleteEvent(e.id);
            await send(base, 'POST', '/events', 'admin', { name: 'Own event', event_time: '20:00', occurs_on: ['monday'] }, { 'x-tracker-server': id });
            assert.equal((await copy('member')).status, 403);
            assert.equal((await copy('admin', 'main')).status, 400);
            assert.equal((await copy('admin', 's999')).status, 404);
            assert.equal((await (await copy('admin')).json()).added, main.length - 1);
            assert.equal(of(id).length, main.length + 1, 'its own event stays');
            assert.deepEqual(of('main'), main, 'main is untouched');
            const ids = db.getAllEvents().map(e => e.id);
            assert.equal(new Set(ids).size, ids.length, 'every event has its own ID');
        } finally {
            await send(base, 'DELETE', `/servers/${id}`, 'admin');
        }
    });
});
