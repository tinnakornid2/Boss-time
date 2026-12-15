require('./helpers/isolated-data');
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../server/db');
const app = require('../server/server');
const { riftState } = require('../public/js/rift-schedule');

const MIN = 60 * 1000;
const SECRET = 'test-rift-hook-secret';
const cookie = (role) => `boss_session=${app.createSession(role)}`;
const setHook = (base, role, enabled) => fetch(`${base}/settings/rift-hook`, { method: 'PUT', headers: { Cookie: cookie(role), 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ enabled }) });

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

const hook = (base, body, secret = SECRET) => fetch(`${base}/api/rift/opened`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(secret ? { 'x-rift-hook-secret': secret } : {}) },
    body: JSON.stringify(body || {})
});

test('rift hook: refused without the env secret, with no header or a wrong secret', async () => {
    const saved = process.env.RIFT_HOOK_SECRET;
    try {
        delete process.env.RIFT_HOOK_SECRET;
        await withServer(async (base) => {
            assert.equal((await hook(base, {})).status, 503);
        });
        process.env.RIFT_HOOK_SECRET = SECRET;
        await withServer(async (base) => {
            assert.equal((await hook(base, {}, null)).status, 401);
            assert.equal((await hook(base, {}, 'wrong')).status, 401);
        });
    } finally {
        if (saved === undefined) delete process.env.RIFT_HOOK_SECRET; else process.env.RIFT_HOOK_SECRET = saved;
    }
});

test('rift hook: marks the rift opened with the lobby at the notification time to the second; a repeat writes nothing', async () => {
    process.env.RIFT_HOOK_SECRET = SECRET;
    await db.updateSettings({ riftHookEnabled: true });
    const created = await db.createBoss({ name: 'Hook Rift', location: 'Test', kind: 'rift', rift: { lobby_min: 5, run_min: 60, closing_min: 1, cooldown_min: 360, skip_min: 360 } });
    await db.updateBoss(created.id, { pre_spawned: true, pre_spawn_expires_at: new Date(Date.now() + MIN).toISOString(), alerted_by: 'admin' });
    await withServer(async (base) => {
        const before = Date.now();
        const res = await hook(base, { boss_id: created.id });
        assert.equal(res.status, 200);
        const json = await res.json();
        assert.equal(json.success, true);
        const stored = db.getBoss(created.id);
        assert.equal(stored.rift.confirmed, true, 'counts as opened (✅)');
        assert.equal(stored.pre_spawned, false);
        const s = riftState(stored.rift, Date.now());
        assert.equal(s.k, 0);
        assert.ok(s.lobbyAt >= before - 1000 && s.lobbyAt <= Date.now(), 'lobby = notification time (owner 2026-12-07: PURPLE is on time)');
        assert.equal(Date.parse(stored.rift.open_at), s.lobbyAt + 5 * MIN);

        const revision = db.getDataRevision();
        const again = await (await hook(base, { boss_id: created.id })).json();
        assert.equal(again.unchanged, true, 'the same run is not written twice');
        assert.equal(db.getDataRevision(), revision);
    });
});

test('rift hook: unknown boss id is refused and normal bosses are never touched', async () => {
    process.env.RIFT_HOOK_SECRET = SECRET;
    await db.updateSettings({ riftHookEnabled: true });
    const normal = db.getBosses().find(b => b.kind !== 'rift');
    await withServer(async (base) => {
        assert.equal((await hook(base, { boss_id: 987654 })).status, 404);
        if (normal) assert.equal((await hook(base, { boss_id: normal.id })).status, 404);
    });
});

test('rift hook: a delay_min of 2 puts the lobby two minutes back, capped at 10', async () => {
    process.env.RIFT_HOOK_SECRET = SECRET;
    await db.updateSettings({ riftHookEnabled: true });
    const created = await db.createBoss({ name: 'Hook Rift Delay', location: 'Test', kind: 'rift', rift: {} });
    await withServer(async (base) => {
        const before = Date.now();
        assert.equal((await hook(base, { boss_id: created.id, delay_min: 2 })).status, 200);
        const s = riftState(db.getBoss(created.id).rift, Date.now());
        assert.ok(s.lobbyAt <= before - 2 * MIN + 1000 && s.lobbyAt >= before - 3 * MIN);
    });
});

test('rift hook: Admin sets how late PURPLE is on the rift (hook_delay_sec), no code change needed', async () => {
    process.env.RIFT_HOOK_SECRET = SECRET;
    await db.updateSettings({ riftHookEnabled: true });
    const created = await db.createBoss({ name: 'Hook Rift Late', location: 'Test', kind: 'rift', rift: { lobby_min: 1, hook_delay_sec: 90 } });
    assert.equal(db.getBoss(created.id).rift.hook_delay_sec, 90, 'saved with the rift');
    await withServer(async (base) => {
        const before = Date.now();
        assert.equal((await hook(base, { boss_id: created.id })).status, 200);
        const stored = db.getBoss(created.id);
        const lobby = Date.parse(stored.rift_hook_lobby_at);
        assert.ok(lobby <= before - 89 * 1000 && lobby >= before - 92 * 1000, 'lobby 90 s before the notification');
        assert.equal(stored.rift.hook_delay_sec, 90, 'the setting survives the hook write');
    });
    await db.updateSettings({ riftHookEnabled: false });
    const src = require('node:fs').readFileSync('public/js/rift-panel.js', 'utf8');
    assert.match(src, /name: 'hook_delay_sec'/, 'the field is in the rift dialog');
    assert.match(src, /hook_delay_sec: form\.elements\.hook_delay_sec \? num\('hook_delay_sec'\) : 0/);
});

test('rift hook: a repeat within 20 min never overwrites a time Admin has moved (MacroDroid fires 2-3 times)', async () => {
    process.env.RIFT_HOOK_SECRET = SECRET;
    await db.updateSettings({ riftHookEnabled: true });
    const created = await db.createBoss({ name: 'Hook Rift Repeat', location: 'Test', kind: 'rift', rift: { lobby_min: 1 } });
    await withServer(async (base) => {
        assert.equal((await hook(base, { boss_id: created.id })).status, 200);
        // Admin moves the run far away (more than 20 minutes) right after the notification.
        const moved = new Date(Date.now() - 2 * 60 * MIN).toISOString();
        await db.updateBoss(created.id, { rift: { ...db.getBoss(created.id).rift, open_at: moved, close_at: null, confirmed: true } });
        const revision = db.getDataRevision();
        const again = await (await hook(base, { boss_id: created.id })).json();
        assert.equal(again.unchanged, true);
        assert.equal(again.reason, 'repeat');
        assert.equal(db.getDataRevision(), revision, 'no write');
        assert.equal(db.getBoss(created.id).rift.open_at, moved, "Admin's time stays");
    });
    await db.updateSettings({ riftHookEnabled: false });
});

test('rift hook: a lingering notification firing hours later never moves the run (2026-12-07 14:03 / 14:41)', async () => {
    process.env.RIFT_HOOK_SECRET = SECRET;
    await db.updateSettings({ riftHookEnabled: true });
    const created = await db.createBoss({ name: 'Hook Rift Linger', location: 'Test', kind: 'rift', rift: { lobby_min: 1, cooldown_min: 360, skip_min: 360 } });
    const openAt = new Date(Date.now() - 70 * MIN).toISOString();
    await withServer(async (base) => {
        // Accepted 70 minutes ago, then PURPLE posts something else and MacroDroid fires again.
        await db.updateBoss(created.id, { rift: { ...db.getBoss(created.id).rift, open_at: openAt, confirmed: true }, rift_hook_at: new Date(Date.now() - 71 * MIN).toISOString() });
        const revision = db.getDataRevision();
        const late = await (await hook(base, { boss_id: created.id })).json();
        assert.equal(late.unchanged, true);
        assert.equal(late.reason, 'repeat');
        assert.equal(db.getDataRevision(), revision, 'no write');
        assert.equal(db.getBoss(created.id).rift.open_at, openAt);

        // Admin set the opened run by hand (no hook yet): a stray call 2 h later is still ignored.
        await db.updateBoss(created.id, { rift_hook_at: null, rift: { ...db.getBoss(created.id).rift, open_at: new Date(Date.now() - 120 * MIN).toISOString(), confirmed: true } });
        const stray = await (await hook(base, { boss_id: created.id })).json();
        assert.equal(stray.reason, 'run_already_opened');

        // The real next run (about 6 h later) is accepted.
        await db.updateBoss(created.id, { rift_hook_at: new Date(Date.now() - 6 * 60 * MIN).toISOString(), rift: { ...db.getBoss(created.id).rift, open_at: new Date(Date.now() - 6 * 60 * MIN).toISOString(), confirmed: true } });
        const next = await (await hook(base, { boss_id: created.id })).json();
        assert.equal(next.success, true);
        assert.notEqual(next.unchanged, true, 'a new run 6 h later is written');
    });
    await db.updateSettings({ riftHookEnabled: false });
});

test('rift hook sits before the session check (no login cookie needed) and uses its own secret', () => {
    const src = require('node:fs').readFileSync('server/server.js', 'utf8');
    assert.ok(src.indexOf("app.post('/api/rift/opened'") < src.indexOf('app.use(requireSession);'));
    assert.match(src, /process\.env\.RIFT_HOOK_SECRET/);
    assert.match(src, /req\.headers\['x-rift-hook-secret'\]/);
});

test('rift hook is an optional helper: off by default, Admin switches it, off means ignored with no write', async () => {
    process.env.RIFT_HOOK_SECRET = SECRET;
    await db.updateSettings({ riftHookEnabled: false });
    const created = await db.createBoss({ name: 'Hook Rift Switch', location: 'Test', kind: 'rift', rift: {} });
    await withServer(async (base) => {
        const revision = db.getDataRevision();
        const off = await (await hook(base, { boss_id: created.id })).json();
        assert.equal(off.ignored, true);
        assert.equal(db.getDataRevision(), revision, 'nothing written while off');
        assert.ok(!db.getBoss(created.id).rift.open_at, 'no time set while off');

        assert.equal((await setHook(base, 'member', true)).status, 403, 'members cannot switch it');
        assert.equal((await setHook(base, 'admin', 'yes')).status, 400);
        assert.equal((await setHook(base, 'admin', true)).status, 200);
        assert.equal(db.getSettings().riftHookEnabled, true);
        const poll = await (await fetch(`${base}/poll`, { headers: { Cookie: cookie('member'), Accept: 'application/json' } })).json();
        assert.equal(poll.riftHookEnabled, true, 'every screen sees the switch');

        const before = db.getDataRevision();
        assert.equal((await setHook(base, 'admin', true)).status, 200);
        assert.equal(db.getDataRevision(), before, 'an unchanged switch writes nothing');

        const on = await (await hook(base, { boss_id: created.id })).json();
        assert.equal(on.success, true);
        assert.notEqual(on.ignored, true);
        assert.equal(db.getBoss(created.id).rift.confirmed, true);
    });
    await db.updateSettings({ riftHookEnabled: false });
});
test('rift hook: the write is announced as a rift_opened live event, so screens play the sound and flash', async () => {
    process.env.RIFT_HOOK_SECRET = SECRET;
    await db.updateSettings({ riftHookEnabled: true });
    const created = await db.createBoss({ name: 'Hook Rift Event', location: 'Test', kind: 'rift', rift: {} });
    await withServer(async (base) => {
        assert.equal((await hook(base, { boss_id: created.id })).status, 200);
        const events = db.getRecentLiveEvents();
        const last = events[events.length - 1];
        assert.equal(last.type, 'rift_opened');
        assert.equal(Number(last.bossId), created.id);
    });
    await db.updateSettings({ riftHookEnabled: false });
});

test('screens answer rift_opened: five-minute flash (also after a reload), double-click alert sound once, Opened toast, no double spawn sound', () => {
    const src = require('node:fs').readFileSync('public/js/realtime-alerts.js', 'utf8');
    const block = src.slice(src.indexOf("event.type === 'rift_opened'"), src.indexOf("event.type === 'boss_pre_spawn_cleared'"));
    assert.match(src, /const RIFT_OPENED_FLASH_MS = 5 \* 60 \* 1000;/);
    assert.match(block, /state\.riftOpenedUntil\.set\(id, until\)/);
    assert.match(block, /if \(!initial && fresh && !isMuted\(id, 'boss'\) && setting\('muted', false\) !== true\)/);
    assert.match(block, /playSound\(soundPath\(sharedSoundKey\('double_click'\) \|\| preSpawnSoundKey\(\), '\/ultraman\.mp3'\)\)/, 'same sound as the double-click alert');
    assert.match(block, /state\.alerted\.add\(`spawn:boss:\$\{id\}:\$\{boss\.next_spawn\}`\)/);
    assert.match(src, /const riftOpened = \(state\.riftOpenedUntil\.get\(Number\(boss\.id\)\) \|\| 0\) > now;/);
    assert.match(src, /rift_opened_toast: '🌀 \{name\} opened \(PURPLE\)'/);
    assert.match(src, /actionText = 'Opened!'; \/\/ rift: English only/);
    assert.doesNotMatch(src, /rift_opened_toast: '🌀 \{name\} เปิดแล้ว/, 'rift texts are English in Thai mode too');
});
test('rift hook keeps the PURPLE time on the boss; Edit and 🕒 show it for 24 h with a Use this time button', async () => {
    process.env.RIFT_HOOK_SECRET = SECRET;
    await db.updateSettings({ riftHookEnabled: true });
    const created = await db.createBoss({ name: 'Hook Rift Time', location: 'Test', kind: 'rift', rift: {} });
    await withServer(async (base) => {
        const before = Date.now();
        assert.equal((await hook(base, { boss_id: created.id })).status, 200);
        const stored = db.getBoss(created.id);
        assert.ok(Math.abs(Date.parse(stored.rift_hook_at) - before) < 5000, 'notification time saved');
        assert.ok(Math.abs(Date.parse(stored.rift_hook_lobby_at) - before) < 5000, 'lobby = notification time (owner: the notification is on time)');
        const seen = db.getBosses().find(b => b.id === created.id);
        assert.equal(seen.rift_hook_at, stored.rift_hook_at, 'sent to every screen with the boss');
    });
    await db.updateSettings({ riftHookEnabled: false });
    const src = require('node:fs').readFileSync('public/js/rift-panel.js', 'utf8');
    assert.match(src, /const HOOK_SHOWN_MS = 24 \* 60 \* 60 \* 1000;/);
    assert.match(src, /hookLine\(boss, en, \(lobby\) => \{/, '🕒 dialog (English)');
    assert.match(src, /editing \? hookLine\(boss, tr, \(lobby\) => \{/, 'Edit dialog');
    assert.match(src, /form\.dataset\.exactLobby && clock\(form\.dataset\.exactLobby\) === typed/, 'Use this time keeps the exact day');
    assert.match(src, /hook_seen: '📱 PURPLE แจ้งเตือน \{notified\} · ล็อบบี้ \{lobby\}', hook_use: 'ใช้เวลานี้'/);
});
test('rift hook: Admin picks one server; the same phone boss_id marks only that server\'s rift', async () => {
    process.env.RIFT_HOOK_SECRET = SECRET;
    await db.updateSettings({ riftHookEnabled: true });
    const main = await db.createBoss({ name: 'Hook Rift Servers', location: 'Test', kind: 'rift', rift: { lobby_min: 1 } });
    await db.updateBoss(main.id, { rift_hook_at: new Date().toISOString(), rift_hook_lobby_at: new Date().toISOString() });
    const json = { Cookie: cookie('admin'), 'Content-Type': 'application/json', Accept: 'application/json' };
    await withServer(async (base) => {
        const call = (method, url, body, headers = json) => fetch(base + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
        const { id } = await (await call('POST', '/servers', { name: 'Hook Server' })).json();
        const copy = db.getBosses().find(b => b.server_id === id && Number(b.copied_from) === main.id);
        assert.equal(copy.rift_hook_at, undefined, 'a copy does not inherit the main notification');
        await db.updateBoss(main.id, { rift_hook_at: null, rift_hook_lobby_at: null });

        assert.equal((await call('PUT', '/settings/rift-hook', { server: id }, { ...json, Cookie: cookie('member') })).status, 403);
        assert.equal((await call('PUT', '/settings/rift-hook', { server: 's99999' })).status, 400);
        assert.equal((await call('PUT', '/settings/rift-hook', {})).status, 400);
        const set = await (await call('PUT', '/settings/rift-hook', { server: id })).json();
        assert.deepEqual([set.riftHookEnabled, set.riftHookServer], [true, id]);
        const revision = db.getDataRevision();
        await call('PUT', '/settings/rift-hook', { server: id });
        assert.equal(db.getDataRevision(), revision, 'unchanged writes nothing');
        assert.equal((await (await call('GET', '/poll')).json()).riftHookServer, id);
        assert.equal((await (await call('GET', '/poll', undefined, { ...json, Cookie: cookie('member') })).json()).riftHookServer, undefined);

        const first = await (await hook(base, { boss_id: main.id })).json();
        assert.equal(first.boss_id, copy.id);
        assert.equal(db.getBoss(copy.id).rift.confirmed, true);
        assert.notEqual(db.getBoss(main.id).rift.confirmed, true, 'main untouched');

        await call('PUT', '/settings/rift-hook', { server: 'main' });
        const second = await (await hook(base, { boss_id: copy.id })).json();
        assert.equal(second.boss_id, main.id, 'a copy ID maps back to main');

        await call('PUT', '/settings/rift-hook', { server: id });
        await db.deleteBoss(copy.id);
        assert.equal((await hook(base, { boss_id: main.id })).status, 404, 'no such rift there: main is not marked instead');
        await call('DELETE', `/servers/${id}`);
        assert.equal(db.getSettings().riftHookEnabled, false, 'deleting the picked server turns it off');
        assert.equal(db.getSettings().riftHookServer, 'main');
    });
});

test('rift hook secret: only the main Admin can copy it, on request, and it is never in the page or /poll', async () => {
    const saved = process.env.RIFT_HOOK_SECRET;
    process.env.RIFT_HOOK_SECRET = SECRET;
    try {
        await withServer(async (base) => {
            const ask = (headers) => fetch(`${base}/settings/rift-hook/secret`, { method: 'POST', redirect: 'manual', headers: { Accept: 'application/json', ...headers } });
            const ok = await ask({ Cookie: cookie('admin') });
            assert.equal(ok.status, 200);
            assert.equal(ok.headers.get('cache-control'), 'no-store');
            assert.equal((await ok.json()).secret, SECRET);

            for (const headers of [{}, { Cookie: cookie('member') }, { Cookie: cookie('admin'), Origin: 'https://evil.example' }]) {
                const res = await ask(headers);
                assert.ok(res.status === 401 || res.status === 403, `refused, got ${res.status}`);
                assert.ok(!(await res.text()).includes(SECRET));
            }
            for (const path of ['/', '/poll']) {
                const text = await (await fetch(base + path, { headers: { Cookie: cookie('admin') } })).text();
                assert.ok(!text.includes(SECRET), `${path} never carries it`);
            }
            delete process.env.RIFT_HOOK_SECRET;
            assert.equal((await ask({ Cookie: cookie('admin') })).status, 503);
        });
    } finally {
        if (saved === undefined) delete process.env.RIFT_HOOK_SECRET; else process.env.RIFT_HOOK_SECRET = saved;
    }
});
