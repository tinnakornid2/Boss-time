require('./helpers/isolated-data');
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../server/db');
const app = require('../server/server');

// Events and the Thai calendar day: an event that starts just before midnight is still on after it,
// and one that starts just after midnight is announced before it. 2026-12-25 is a Friday.
const thai = (text) => new Date(`2026-12-${text}:00+07:00`);
const event = (extra) => ({ id: 1, name: 'Siege', event_time: '21:00', occurs_on: ['friday'], auto_done_minutes: 10, done_on: null, pinned_alive: false, ...extra });
const listed = (item, at) => {
    db.getStore().allEvents = [item];
    return db.getEvents(thai(at)).map(e => e.next_spawn);
};

test('an event is listed on its day until its auto-done time, and not on other days', () => {
    const shown = ['2026-12-25T21:00:00+07:00'];
    assert.deepEqual(listed(event(), '24T21:00'), []);
    assert.deepEqual(listed(event(), '25T00:00'), shown);
    assert.deepEqual(listed(event(), '25T21:10'), shown);
    assert.deepEqual(listed(event(), '25T21:11'), []);
    assert.deepEqual(listed(event({ done_on: '2026-12-25' }), '25T20:00'), []);
    assert.deepEqual(listed(event(), '26T10:00'), []);
});

test('an event that began before midnight stays until its auto-done time', () => {
    const late = event({ event_time: '23:55' });
    assert.deepEqual(listed(late, '26T00:02'), ['2026-12-25T23:55:00+07:00']);
    assert.deepEqual(listed(late, '26T00:06'), []);
    assert.deepEqual(listed(event({ event_time: '23:00', auto_done_minutes: 120 }), '26T00:59'), ['2026-12-25T23:00:00+07:00']);
    assert.deepEqual(listed({ ...late, done_on: '2026-12-25' }, '26T00:02'), [], 'marked done');
    assert.deepEqual(listed(event({ event_time: '23:55', occurs_on: ['friday', 'saturday'] }), '26T00:06'), ['2026-12-26T23:55:00+07:00'], 'then the next one is listed');
});

test('an event that starts just after midnight is listed an hour before, in time for its "soon" alert', () => {
    const early = event({ event_time: '00:10', occurs_on: ['saturday'] });
    assert.deepEqual(listed(early, '25T23:09'), []);
    assert.deepEqual(listed(early, '25T23:10'), ['2026-12-26T00:10:00+07:00']);
    assert.deepEqual(listed({ ...early, occurs_on: ['friday', 'saturday'] }, '25T23:30'), ['2026-12-26T00:10:00+07:00'], 'also when it was on today already');
});

test('"still alive" keeps an event over midnight, until Admin changes it', () => {
    const pinned = event({ event_time: '23:55', pinned_alive: true });
    for (const at of ['25T23:58', '26T00:30', '26T15:00']) assert.deepEqual(listed(pinned, at), ['2026-12-25T23:55:00+07:00'], at);
});

test('auto-done 0 is off, as the form says: the event stays until its day ends or it is marked done', () => {
    const open = event({ auto_done_minutes: 0 });
    assert.deepEqual(listed(open, '25T23:59'), ['2026-12-25T21:00:00+07:00']);
    assert.deepEqual(listed(open, '26T00:01'), []);
    assert.deepEqual(listed({ ...open, done_on: '2026-12-25' }, '25T22:00'), []);
});

test('done and skip count for the shown event, on either side of midnight', async (t) => {
    const server = app.listen(0);
    const call = (method, url, body) => fetch(`http://127.0.0.1:${server.address().port}${url}`, {
        method, headers: { 'Content-Type': 'application/json', cookie: `boss_session=${app.createSession('admin')}` }, body: JSON.stringify(body)
    });
    try {
        t.mock.timers.enable({ apis: ['Date'], now: thai('26T00:02') });
        db.getStore().allEvents = [event({ event_time: '23:55', occurs_on: ['friday', 'saturday'] }), event({ id: 2, event_time: '00:10', occurs_on: ['saturday', 'sunday'] })];
        await call('PUT', '/events/1', { mark_done: true });
        assert.equal(db.getStore().allEvents[0].done_on, '2026-12-25', "yesterday's one, so tonight's still comes");
        t.mock.timers.setTime(thai('26T23:30').getTime());
        assert.deepEqual(db.getEvents().map(e => [e.id, e.next_spawn]), [[1, '2026-12-26T23:55:00+07:00'], [2, '2026-12-27T00:10:00+07:00']]);
        await call('PUT', '/events/2', { mark_skipped: true });
        assert.deepEqual(db.getEvents().map(e => e.id), [1]);
        t.mock.timers.setTime(thai('27T00:05').getTime());
        assert.deepEqual(db.getEvents().map(e => e.id), [1], 'the skipped one does not come back after midnight');

        // The row was still on a screen when the event ended: the click must not skip next week's.
        db.getStore().allEvents = [event({ event_time: '21:00', occurs_on: ['sunday'] })];
        t.mock.timers.setTime(thai('27T21:11').getTime());
        await call('PUT', '/events/1', { mark_done: true });
        assert.equal(db.getStore().allEvents[0].done_on, '2026-12-27');

        await call('POST', '/events', { name: 'Open End', event_time: '20:00', occurs_on: ['sunday'], auto_done_minutes: 0 });
        assert.equal(db.getStore().allEvents.at(-1).auto_done_minutes, 0);
        await call('POST', '/events', { name: 'Usual', event_time: '20:00', occurs_on: ['sunday'] });
        assert.equal(db.getStore().allEvents.at(-1).auto_done_minutes, 10);
    } finally { server.close(); }
});
