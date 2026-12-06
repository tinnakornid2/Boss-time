require('./helpers/isolated-data');
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../server/db');
const app = require('../server/server');
const { riftState } = require('../public/js/rift-schedule');

const MIN = 60 * 1000;
const SECRET = 'test-rift-hook-secret';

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

test('rift hook: marks the rift opened with the lobby 1 minute before the notification; a repeat writes nothing', async () => {
    process.env.RIFT_HOOK_SECRET = SECRET;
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
        assert.ok(s.lobbyAt <= before - MIN + 1000 && s.lobbyAt >= before - 2 * MIN, 'lobby about one minute before the notification');
        assert.equal(Date.parse(stored.rift.open_at), s.lobbyAt + 5 * MIN);

        const revision = db.getDataRevision();
        const again = await (await hook(base, { boss_id: created.id })).json();
        assert.equal(again.unchanged, true, 'the same run is not written twice');
        assert.equal(db.getDataRevision(), revision);
    });
});

test('rift hook: unknown boss id is refused and normal bosses are never touched', async () => {
    process.env.RIFT_HOOK_SECRET = SECRET;
    const normal = db.getBosses().find(b => b.kind !== 'rift');
    await withServer(async (base) => {
        assert.equal((await hook(base, { boss_id: 987654 })).status, 404);
        if (normal) assert.equal((await hook(base, { boss_id: normal.id })).status, 404);
    });
});

test('rift hook: a delay_min of 2 puts the lobby two minutes back, capped at 10', async () => {
    process.env.RIFT_HOOK_SECRET = SECRET;
    const created = await db.createBoss({ name: 'Hook Rift Delay', location: 'Test', kind: 'rift', rift: {} });
    await withServer(async (base) => {
        const before = Date.now();
        assert.equal((await hook(base, { boss_id: created.id, delay_min: 2 })).status, 200);
        const s = riftState(db.getBoss(created.id).rift, Date.now());
        assert.ok(s.lobbyAt <= before - 2 * MIN + 1000 && s.lobbyAt >= before - 3 * MIN);
    });
});

test('rift hook sits before the session check (no login cookie needed) and uses its own secret', () => {
    const src = require('node:fs').readFileSync('server/server.js', 'utf8');
    assert.ok(src.indexOf("app.post('/api/rift/opened'") < src.indexOf('app.use(requireSession);'));
    assert.match(src, /process\.env\.RIFT_HOOK_SECRET/);
    assert.match(src, /req\.headers\['x-rift-hook-secret'\]/);
});
