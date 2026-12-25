// Runs Code.gs with a fake sheet that, like the real one, turns "21:00" into a time cell unless the
// range is plain text.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fakeSpreadsheet() {
    const tabs = {};
    const tab = () => {
        const s = { rows: [], clearContents() { s.rows = []; }, setFrozenRows() {}, getLastRow: () => s.rows.length };
        s.getDataRange = () => ({ getValues: () => s.rows });
        s.appendRow = row => s.rows.push(row);
        s.getRange = (r, c, h, w) => {
            let text = false;
            const range = new Proxy({
                setNumberFormat(f) { text = f === '@'; return range; },
                setValues(values) {
                    assert.equal(values.length, h);
                    values.forEach((row, i) => {
                        assert.equal(row.length, w);
                        s.rows[r - 1 + i] = row.map(v => (!text && /^\d\d:\d\d$/.test(v) ? new Date(`1899-12-30T${v}:00Z`) : text ? String(v) : v));
                    });
                    return range;
                }
            }, { get: (t, k) => t[k] || (() => range) });
            return range;
        };
        return s;
    };
    return { getSheetByName: n => tabs[n] || null, insertSheet: n => (tabs[n] = tab()), getSpreadsheetTimeZone: () => 'UTC', getId: () => 'x', tabs };
}

const gs = vm.createContext({ console, Utilities: { formatDate: (d, _z, f) => (f === 'HH:mm' ? d.toISOString().slice(11, 16) : d.toISOString().slice(0, 10)) } });
vm.runInContext(fs.readFileSync(path.join(__dirname, '../google_apps_script/Code.gs'), 'utf8'), gs);
const plain = v => JSON.parse(JSON.stringify(v));

test('the sheet gives back what was saved: event times, days, boss sound, delays, and no secret', () => {
    const ss = fakeSpreadsheet();
    const delays = { boss_1: { minutes: 5 } };
    gs.syncFullStore(ss, {
        bosses: [{ id: 1, name: 'Valefar', interval: 60, alert_sound: 'a.mp3' }],
        allEvents: [{ id: 1, name: 'Siege', event_time: '21:00', occurs_on: ['sunday'], done_on: '2026-12-15' }],
        settings: {}, resetTimeConfigs: delays
    });
    gs.syncSettings(ss, { serverName: '#Kain7', discordWebhook: 'HOOK', googleSheets: { secretToken: 'TOKEN' }, servers: { s2: { name: 'E', memberPasswordHash: 'HASH' } }, resetTimeConfigs: delays });
    const { store } = plain(gs.readFullStore(ss));
    assert.equal(store.bosses[0].alert_sound, 'a.mp3');
    assert.equal(store.allEvents[0].event_time, '21:00');
    assert.equal(store.allEvents[0].done_on, '2026-12-15');
    assert.equal(store.allEvents[0].id, 1);
    assert.deepEqual(store.resetTimeConfigs, delays);
    assert.equal(store.settings.servers.s2.name, 'E');
    assert.doesNotMatch(JSON.stringify(ss.tabs.Settings.rows), /HOOK|TOKEN|HASH/);
});

test('time and date cells saved by the old script are still read', () => {
    const ss = fakeSpreadsheet();
    gs.syncEvents(ss, [{ id: 1, name: 'Siege', event_time: '21:00', occurs_on: ['sunday'] }]);
    ss.tabs.Events.rows[1][3] = new Date('1899-12-30T21:00:00Z');
    ss.tabs.Events.rows[1][6] = new Date('2026-12-15T00:00:00Z');
    const [event] = plain(gs.readFullStore(ss)).store.allEvents;
    assert.equal(event.event_time, '21:00');
    assert.equal(event.done_on, '2026-12-15');
});

test('the sheet keeps the Thai name typed by Admin and an auto-done that is off', () => {
    const ss = fakeSpreadsheet();
    const boss = { id: 1, name: 'Valefar', name_th: 'เทมเพสต์', interval: 60 };
    gs.syncFullStore(ss, {
        bosses: [boss, { id: 2, name: 'Medusa', interval: 60 }],
        allEvents: [{ id: 1, name: 'Siege', auto_done_minutes: 0 }, { id: 2, name: 'Raid', auto_done_minutes: 30 }, { id: 3, name: 'Old' }],
        settings: {}
    });
    const read = () => plain(gs.readFullStore(ss)).store;
    assert.deepEqual(read().bosses.map(b => b.name_th), ['เทมเพสต์', undefined]);
    assert.deepEqual(read().allEvents.map(e => e.auto_done_minutes), [0, 30, 10]);

    gs.updateSingleBoss(ss, { ...boss, name_th: 'พายุ' });
    assert.equal(read().bosses[0].name_th, 'พายุ');
    gs.updateSingleBoss(ss, { ...boss, name_th: null });
    assert.equal(read().bosses[0].name_th, undefined, 'back to the built-in Thai name');

    ss.tabs.Bosses.rows[2].length = 17; // a row saved by the script before this column
    assert.equal(read().bosses[1].name_th, undefined);
});
