// Runs google_apps_script/Code.gs in a sandbox with fake Google services to check the
// midnight-log schedule: which night is logged, retries until 01:59, once per night, and
// opening the sheet by its remembered file ID (time-driven triggers were refused by
// getActiveSpreadsheet() on 19/11/2026 00:00-00:09).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '../google_apps_script/Code.gs'), 'utf8');

function thaiParts(date) {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23'
    }).formatToParts(date).reduce((acc, p) => ({ ...acc, [p.type]: p.value }), {});
    return parts;
}

function sandbox({ nowIso, props = {}, activeFails = false }) {
    const calls = { fetch: [], writes: [], openById: [], active: 0 };
    const store = { ...props };
    const sheet = { id: 'sheet-123', getId: () => 'sheet-123' };
    const RealDate = Date;
    const fixed = new RealDate(nowIso).getTime();
    class FakeDate extends RealDate {
        constructor(...args) { super(...(args.length ? args : [fixed])); }
        static now() { return fixed; }
    }
    const context = {
        Date: FakeDate,
        JSON, Math, Number, String, Object, Array, console: { warn() {}, log() {} },
        Utilities: {
            formatDate(date, tz, fmt) {
                const p = thaiParts(date);
                const iso = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[p.weekday];
                if (fmt === 'H') return String(Number(p.hour));
                if (fmt === 'm') return String(Number(p.minute));
                if (fmt === 'u') return String(iso);
                if (fmt === 'yyyy-MM-dd') return `${p.year}-${p.month}-${p.day}`;
                return `${p.day}/${p.month}/${p.year}`;
            }
        },
        PropertiesService: {
            getScriptProperties: () => ({
                getProperty: (k) => (k in store ? store[k] : null),
                setProperty: (k, v) => { store[k] = String(v); }
            })
        },
        SpreadsheetApp: {
            getActiveSpreadsheet: () => {
                calls.active++;
                if (activeFails) throw new Error('No permission to access the requested document');
                return sheet;
            },
            openById: (id) => { calls.openById.push(id); return sheet; }
        },
        UrlFetchApp: {
            fetch: (url) => {
                calls.fetch.push(url);
                return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ success: true, takenAt: fixed, rows: [] }) };
            }
        },
        LockService: { getScriptLock: () => ({ tryLock: () => true, waitLock() {}, releaseLock() {} }) },
        ContentService: { createTextOutput: () => ({ setMimeType: () => ({}) }), MimeType: {} },
        ScriptApp: {}
    };
    vm.createContext(context);
    vm.runInContext(source, context);
    context.writeInvasionLog = (ss, data, day) => calls.writes.push({ ss, day: context.Utilities.formatDate(day, 'Asia/Bangkok', 'yyyy-MM-dd') });
    const run = () => context.invasionLogTick(context.PropertiesService.getScriptProperties(), 'https://x.example/api/push/tick', 's', false);
    return { run, calls, store };
}

const snapshot = (calls) => calls.fetch.filter(u => u.endsWith('/api/report/snapshot')).length;
const reset = (calls) => calls.fetch.filter(u => u.endsWith('/api/report/after-log')).length;

test('00:30 after Monday logs Monday, then resets; a second run that night does nothing', () => {
    const s = sandbox({ nowIso: '2026-11-16T17:30:00Z' }); // Tue 00:30 Thailand
    s.run();
    assert.deepEqual(s.calls.writes.map(w => w.day), ['2026-11-16']);
    assert.equal(reset(s.calls), 1);
    assert.equal(s.store.INVASION_LOG_DONE, '2026-11-16');
    assert.equal(s.store.INVASION_RESET_DONE, '2026-11-16');
    s.run();
    assert.equal(s.calls.writes.length, 1, 'once per night');
    assert.equal(snapshot(s.calls), 1);
});

test('retries keep going until 01:59 and still log the day that ended', () => {
    const late = sandbox({ nowIso: '2026-11-18T18:45:00Z' }); // Thu 01:45 Thailand, after Wednesday
    late.run();
    assert.deepEqual(late.calls.writes.map(w => w.day), ['2026-11-18']);
    const tooLate = sandbox({ nowIso: '2026-11-18T19:00:00Z' }); // Thu 02:00
    tooLate.run();
    assert.equal(tooLate.calls.fetch.length, 0);
});

test('nights after Tuesday, Thursday, Saturday or Sunday are never logged', () => {
    for (const iso of ['2026-11-17T17:10:00Z', '2026-11-19T17:10:00Z', '2026-11-21T17:10:00Z', '2026-11-22T17:10:00Z']) {
        const s = sandbox({ nowIso: iso });
        s.run();
        assert.equal(s.calls.fetch.length, 0, iso);
    }
});

test('the trigger opens the sheet by its remembered file ID, falling back to the active sheet', () => {
    const remembered = sandbox({ nowIso: '2026-11-16T17:05:00Z', props: { TRACKER_SPREADSHEET_ID: 'sheet-123' }, activeFails: true });
    remembered.run();
    assert.deepEqual(remembered.calls.openById, ['sheet-123']);
    assert.equal(remembered.calls.active, 0, 'getActiveSpreadsheet() is not needed');
    assert.equal(remembered.calls.writes.length, 1);

    const first = sandbox({ nowIso: '2026-11-16T17:05:00Z' });
    first.run();
    assert.equal(first.calls.active, 1);
    assert.equal(first.store.TRACKER_SPREADSHEET_ID, 'sheet-123', 'remembered for next time');
});

test('if the sheet cannot be opened, nothing is marked done and no reset happens', () => {
    const s = sandbox({ nowIso: '2026-11-16T17:05:00Z', activeFails: true });
    assert.throws(() => s.run(), /permission/);
    assert.equal(s.store.INVASION_LOG_DONE, undefined);
    assert.equal(reset(s.calls), 0, 'invasion is only cleared after the log is saved');
});
