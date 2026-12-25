require('./helpers/isolated-data');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCloud } = require('./helpers/two-servers');

const HOUR = 3600000;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const boss = (extra) => ({ id: 1, name: 'Chertuba', location: '', interval: 60, last_kill_time: null, next_spawn: null, ...extra });
const cloud = createCloud({ settings: {}, bosses: [boss()], allEvents: [], meta: { dataRevision: 1 } });
let server;
test.before(async () => { server = await cloud.startServer(); });
test.after(() => server.close());

test('a spawn interval that cannot work is refused, and the saved one stays', async () => {
    for (const interval of ['-01:00', '00:00', 0, -60, 20000, 'abc']) {
        assert.equal((await server.call('PUT', '/bosses/1', { name: 'Chertuba', interval })).status, 400, `edit ${interval}`);
        assert.equal((await server.call('POST', '/bosses', { name: 'New', interval })).status, 400, `add ${interval}`);
    }
    assert.deepEqual(cloud.tracker().bosses.map(b => [b.name, b.interval]), [['Chertuba', 60]]);
    await server.call('PUT', '/bosses/1', { name: 'Chertuba', interval: '08:30' });
    assert.equal(cloud.tracker().bosses[0].interval, 510);
});

test('an Admin whose change is refused gets a message to read, not raw data', async () => {
    const page = { 'X-Inertia': 'true', 'X-Requested-With': 'XMLHttpRequest', Accept: 'text/html, application/xhtml+xml' };
    for (const [method, url, body, text] of [
        ['PUT', '/bosses/1', { name: 'Chertuba', interval: '-01:00' }, /รอบเกิด.*10:00/],
        ['POST', '/bosses', { name: 'New', interval: '-01:00' }, /รอบเกิด.*10:00/],
        ['POST', '/bosses', { name: 'x'.repeat(101), interval: 60 }, /ชื่อบอส.*100/]
    ]) {
        const res = await server.call(method, url, body, page);
        assert.equal(res.status, 400, url);
        assert.match(res.headers.get('content-type'), /text\/html/, url);
        assert.match(await res.text(), text);
    }
});

test('an old kill time or "not spawned" gives the next spawn at once, even with a broken interval saved earlier', async () => {
    cloud.reset({ settings: {}, bosses: [boss({ interval: -60 }), boss({ id: 2, name: 'Behemoth', next_spawn: ago(10.5 * HOUR) })], allEvents: [], meta: { dataRevision: 1 } });
    await server.call('PUT', '/bosses/1', { last_kill_time: '2001-01-01T00:00:00.000Z' });
    await server.call('PUT', '/bosses/2', { not_spawned: true });
    for (const row of cloud.tracker().bosses) {
        const wait = Date.parse(row.next_spawn) - Date.now();
        assert.ok(wait > 0 && wait <= HOUR, `${row.name}: ${row.next_spawn}`);
        assert.equal(row.auto_advanced, true);
    }
});
