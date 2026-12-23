const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const db = require('../server/db');
const app = require('../server/server');
const push = require('../server/push');
const report = require('../public/js/boss-report.js');
const Names = require('../public/js/boss-names.js');

// Owner 2026-12-24: boss names follow the EN/TH switch and Admin can add or change the Thai name.
const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');

async function withServer(fn) {
    const server = app.listen(0);
    try { await fn(`http://127.0.0.1:${server.address().port}`); } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
}
const send = (base, method, url, role, body) => fetch(`${base}${url}`, {
    method,
    redirect: 'manual',
    headers: { Cookie: `boss_session=${app.createSession(role)}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body)
});

test('the shown name: Admin name, then the built-in list, then English; events never change', () => {
    assert.equal(Names.display({ name: 'Valefar' }, 'en'), 'Valefar');
    assert.equal(Names.display({ name: 'Valefar' }, 'th'), 'เทมเพสต์');
    assert.equal(Names.display({ name: 'Valefar', name_th: 'วาเลฟาร์' }, 'th'), 'วาเลฟาร์');
    assert.equal(Names.display({ name: 'Brand New Boss' }, 'th'), 'Brand New Boss');
    assert.equal(Names.display({ name: 'Dragon Beast ' }, 'th'), 'ดราก้อนบีสต์');
    assert.equal(Names.display({ name: 'Cont. Cruma' }, 'th'), 'ครูม่าที่ถูกปนเปื้อน');
    assert.equal(Names.display({ name: '🦑 𝙈𝙖𝙡𝙪𝙠' }, 'th'), '🦑 มัลลุค');
    assert.equal(Names.display({ name: 'Orfen', is_event: true }, 'th'), 'Orfen');
    assert.equal(Names.cleanThai(' <b>ก"</b> '), 'bก/b');
    assert.equal(Names.cleanThai('  '), null);
});

test('the desktop HUD ships the same list and shows it', () => {
    assert.equal(read('desktop-app/overlay/boss-names.js'), read('public/js/boss-names.js'));
    const html = read('desktop-app/overlay/index.html');
    assert.ok(html.indexOf('boss-names.js') > 0 && html.indexOf('boss-names.js') < html.indexOf('"overlay.js"'));
    assert.match(read('desktop-app/overlay/overlay.js'), /\$\{isEventItem \|\| [^}]*BossTrackerNames\.display\(item, state\.lang\)\}/);
});

test('the dashboard bundle shows names through boss-names.js and saves the Thai field', () => {
    const file = fs.readdirSync(path.join(root, 'public/build/assets')).find(n => /^dashboard-.*\.js$/.test(n));
    const bundle = read(`public/build/assets/${file}`);
    assert.equal(bundle.split('function btShown(').length, 2);
    assert.equal((bundle.match(/name:btShown\(\w\),location:/g) || []).length, 5);
    assert.equal((bundle.match(/name_th:document\.getElementById\("custom-boss-thai-name"\)/g) || []).length, 2);
    assert.match(bundle, /addEventListener\("tracker:languagechange"/);
    assert.match(bundle, /value:d\.name,onChange/, 'the edit form still edits the English name');
});

test('phone alerts use the device language; the report follows its language; the midnight log stays English', () => {
    const now = Date.UTC(2026, 11, 24, 3, 0, 0);
    const boss = { id: 1, name: 'Valefar', interval: 60, is_invasion: true, next_spawn: new Date(now + 5 * 60000).toISOString(), last_kill_time: new Date(now).toISOString() };
    const items = push.collectItems({ bosses: [boss], events: [{ id: 1, name: 'Orfen', next_spawn: boss.next_spawn }], invasionLabel: 'K1', nowMs: now });
    const alert = kind => ({ kind, type: 'pre', minutes: 5, items: items.filter(i => i.kind === kind) });
    assert.match(push.buildAlertMessage(alert('boss'), 'en').title, /K1 Valefar in 5 min/);
    assert.match(push.buildAlertMessage(alert('boss'), 'th').title, /K1 เทมเพสต์ อีก 5 นาที/);
    assert.match(push.buildAlertMessage(alert('event'), 'th').title, /Orfen/);
    assert.match(push.buildAdminMessage({ ...boss, name_th: 'ชื่อเอง' }, 'th', 'K1').title, /K1 ชื่อเอง/);
    const data = { bosses: [boss], invasionLabel: 'K1' };
    assert.equal(report.buildReport(data, now, { lang: 'th' }).invasion[0].name, 'เทมเพสต์');
    assert.equal(report.buildReport(data, now, {}).invasion[0].name, 'Valefar');
    assert.equal(report.snapshotRows(data, now, 7)[0].name, 'Valefar');
});

test('Admin sets a Thai name once for every boss with that name; a new one inherits it; a repeat does not write', async () => {
    const make = extra => db.createBoss({ name: 'Zz New Boss', location: 'T', interval: 60, ...extra });
    const a = await make({});
    const twin = await make({ is_invasion: true });
    const s2 = await make({ server_id: 's2' });
    const other = await db.createBoss({ name: 'Zz Other Boss', location: 'T', interval: 60 });
    await withServer(async base => {
        const form = { name: 'Zz New Boss', location: 'T', interval: '01:00' };
        assert.equal((await send(base, 'PUT', `/bosses/${a.id}`, 'member', { ...form, name_th: 'ห้าม' })).status, 403);
        await send(base, 'PUT', `/bosses/${a.id}`, 'admin', { ...form, name_th: ' บอสใหม่ ' });
        for (const b of [a, twin, s2]) assert.equal(db.getBoss(b.id).name_th, 'บอสใหม่');
        assert.equal(db.getBoss(a.id).name, 'Zz New Boss');
        assert.equal(db.getBoss(other.id).name_th, undefined);

        const batch = db.batchUpdateBosses;
        let writes = 0;
        db.batchUpdateBosses = (...args) => { writes++; return batch.apply(db, args); };
        try { await send(base, 'PUT', `/bosses/${a.id}`, 'admin', { ...form, name_th: 'บอสใหม่' }); } finally { db.batchUpdateBosses = batch; }
        assert.equal(writes, 0);

        await send(base, 'PUT', `/bosses/${a.id}`, 'admin', { last_kill_time: null });
        assert.equal(db.getBoss(a.id).name_th, 'บอสใหม่', 'timer actions keep the name');

        await send(base, 'POST', '/bosses', 'admin', { ...form, name_th: '' });
        const created = db.getBosses().filter(b => b.name === 'Zz New Boss').pop();
        assert.ok(created.id > other.id);
        assert.equal(created.name_th, 'บอสใหม่');

        await send(base, 'PUT', `/bosses/${twin.id}`, 'admin', { ...form, is_invasion: true, name_th: '' });
        for (const b of [a, twin, s2, created]) assert.equal(db.getBoss(b.id).name_th, null, 'empty goes back to the built-in name');
        await db.deleteBoss(created.id);
    });
    for (const b of [other, s2, twin, a]) await db.deleteBoss(b.id);
});

test('a rift boss takes a Thai name without moving its timer', async () => {
    const rift = await db.createBoss({ name: 'Zz Rift', location: 'T', kind: 'rift', rift: { lobby_min: 1, run_min: 60, closing_min: 1, cooldown_min: 240, skip_min: 300, open_at: '2026-12-24T01:00:00.000Z' } });
    await withServer(async base => {
        const res = await send(base, 'PUT', `/bosses/${rift.id}`, 'admin', { name: 'Zz Rift', name_th: 'ริฟต์', location: 'T' });
        assert.equal(res.status, 200);
        const after = db.getStore().bosses.find(b => b.id === rift.id);
        assert.equal(after.name_th, 'ริฟต์');
        assert.equal(after.rift.open_at, '2026-12-24T01:00:00.000Z');
    });
    await db.deleteBoss(rift.id);
});

test('the HUD row changes only the name with the language; the colour stays the same', () => {
    const vm = require('node:vm');
    const script = read('desktop-app/overlay/overlay.js');
    const extract = name => {
        const start = script.indexOf(`function ${name}(`);
        return script.slice(start, script.indexOf('\n}\n', start) + 2);
    };
    const render = lang => {
        const ctx = {
            Date, Number, String, Boolean, Math, Infinity, BossTrackerNames: Names,
            state: { bosses: [
                { id: 1, name: 'Valefar', color: '#22c55e', next_spawn: new Date(Date.now() + 600000).toISOString() },
                { id: 2, name: 'Orfen', is_invasion: true, next_spawn: new Date(Date.now() + 600000).toISOString() }
            ], events: [], serverOffset: 0, focusMode: false, lang, showLocation: false, timeZoneOffset: 7,
            settings: { hideInvasionBosses: false, invasionLabel: 'K1', invasionColor: '#ef4444' } },
            dom: { bossListContainer: { innerHTML: '' } }, t: k => k, cacheBossColor() {}, getCachedBossColor: () => null
        };
        vm.runInNewContext(['hudAlertActive', 'getEffectiveColor', 'riftPhaseLabel', 'formatCountdown', 'formatSpawnClockTime', 'renderBossList'].map(extract).join('\n') + '\nrenderBossList();', ctx);
        return ctx.dom.bossListContainer.innerHTML;
    };
    const en = render('en');
    const th = render('th');
    assert.ok(th.includes('เทมเพสต์') && th.includes('ออร์เฟน') && !en.includes('เทมเพสต์'));
    const styles = html => html.match(/style="color: [^"]*"/g);
    assert.deepEqual(styles(th), styles(en));
    assert.ok(styles(th)[0].includes('#22c55e') || styles(th)[1].includes('#22c55e'));
});

test('the report opens in the language set on the dashboard until its own EN/TH is picked', () => {
    const src = read('public/js/boss-report.js');
    assert.equal((src.match(/reportLang = readPref\('dashboard\.reportLang', \w+\(\)\) === 'th'/g) || []).length, 2);
});
