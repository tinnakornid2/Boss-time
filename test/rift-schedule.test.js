const test = require('node:test');
const assert = require('node:assert/strict');
const { riftState, normalizeRift, DEFAULTS } = require('../public/js/rift-schedule');

const at = (hhmm, day = '27') => Date.parse(`2026-11-${day}T${hhmm}:00+07:00`);
const iso = (ms) => new Date(ms).toISOString();
const maluk = (times) => ({ ...DEFAULTS, ...times });

test('defaults: 5 lobby, 60 run, 1 closing, 6 h wait after a spawn, 6 h lobby to lobby after no spawn', () => {
    assert.deepEqual({ ...DEFAULTS }, { lobby_min: 5, run_min: 60, closing_min: 1, cooldown_min: 360, skip_min: 360, hook_delay_sec: 0 });
});

test('a rift with no open or close time is Unset', () => {
    assert.equal(riftState(maluk({}), at('10:00')), null);
});

test('open time 10:00 gives lobby 09:55, open until 11:00, closing until 11:01', () => {
    const rift = maluk({ open_at: iso(at('10:00')) });
    assert.equal(riftState(rift, at('09:50')).phase, 'CLOSED');
    assert.equal(riftState(rift, at('09:57')).phase, 'LOBBY');
    assert.equal(riftState(rift, at('10:30')).phase, 'OPEN');
    const closing = riftState(rift, at('11:00') + 30 * 1000);
    assert.equal(closing.phase, 'CLOSING');
    assert.equal(closing.closeAt, at('11:01'));
});

test('the next lobby opens six hours after the close', () => {
    const next = riftState(maluk({ open_at: iso(at('10:00')) }), at('11:01'));
    assert.equal(next.phase, 'CLOSED');
    assert.equal(next.lobbyAt, at('17:01'));
    assert.equal(next.startAt, at('17:06'));
    assert.equal(next.closeAt, at('18:07'));
});

test('an entered close time drives the next run', () => {
    const next = riftState(maluk({ close_at: iso(at('10:50')) }), at('11:00'));
    assert.equal(next.lobbyAt, at('16:50'));
    assert.equal(next.startAt, at('16:55'));
});

test('the actual close wins over the open time when both are stored', () => {
    const next = riftState(maluk({ open_at: iso(at('10:00')), close_at: iso(at('10:50')) }), at('12:00'));
    assert.equal(next.startAt, at('16:55'));
});

test('runs keep cycling by themselves across days and after the app was closed', () => {
    // Runs nobody marks count as Not spawned: skip_min (6 h) lobby to lobby.
    const rift = maluk({ open_at: iso(at('10:00')) });
    const first = at('17:06');
    const step = 360 * 60 * 1000;
    const later = riftState(rift, first + 10 * step + 30 * 60 * 1000);
    assert.equal(later.phase, 'OPEN');
    assert.equal(later.startAt, first + 10 * step);
    assert.equal(riftState(rift, at('10:00', '30')).startAt % 60000, 0);
});

test('a future open time counts down to its own lobby first', () => {
    const state = riftState(maluk({ open_at: iso(at('20:00')) }), at('12:00'));
    assert.equal(state.phase, 'CLOSED');
    assert.equal(state.lobbyAt, at('19:55'));
});

test('changed durations apply from the same anchor', () => {
    const next = riftState({ ...maluk({ open_at: iso(at('10:00')) }), run_min: 56 }, at('11:00'));
    assert.equal(next.lobbyAt, at('16:57'));
    assert.equal(next.startAt, at('17:02'));
});

test('normalizeRift fills defaults, stores ISO times and rejects bad input', () => {
    const out = normalizeRift({ open_at: '2026-11-27T10:00:00+07:00' });
    assert.deepEqual(out, { ...DEFAULTS, open_at: iso(at('10:00')), close_at: null });
    assert.throws(() => normalizeRift({ run_min: 0 }), /run_min/);
    assert.throws(() => normalizeRift({ cooldown_min: 1.5 }), /cooldown_min/);
    assert.throws(() => normalizeRift({ open_at: 'not a time' }), /open_at/);
    assert.throws(() => normalizeRift({ open_at: iso(at('10:00')), close_at: iso(at('09:00')) }), /close_at/);
});

test('entering one time replaces the old anchor instead of mixing two runs', () => {
    const previous = normalizeRift({ open_at: iso(at('10:00')) });
    const out = normalizeRift({ close_at: iso(at('17:40')) }, previous);
    assert.equal(out.open_at, null);
    assert.equal(out.close_at, iso(at('17:40')));
    const kept = normalizeRift({ run_min: 56 }, previous);
    assert.equal(kept.open_at, iso(at('10:00')));
    assert.equal(kept.run_min, 56);
});

// ---------- Not spawned: the next lobby is skip_min after this run's lobby ----------
const { skipRun } = require('../public/js/rift-schedule');

test('Not spawned during the run: the next lobby is 6 h after this lobby (09:55 -> 15:55)', () => {
    const rift = normalizeRift({ open_at: iso(at('10:00')) });
    const skipped = skipRun(rift, at('10:20'));
    assert.equal(skipped.close_at, iso(at('11:01')));
    assert.equal(skipped.open_at, null);
    assert.equal(skipped.skip, true);
    const next = riftState(skipped, at('10:21'));
    assert.equal(next.phase, 'CLOSED');
    assert.equal(next.lobbyAt, at('15:55'));
    assert.equal(next.startAt, at('16:00'));
});

test('Not spawned during the lobby skips that run, never inventing an earlier one', () => {
    const skipped = skipRun(normalizeRift({ open_at: iso(at('10:00')) }), at('09:57'));
    const state = riftState(skipped, at('09:58'));
    assert.equal(state.phase, 'CLOSED');
    assert.equal(state.startAt, at('16:00'));
});

test('Not spawned after the run closed (pressed late) skips the run that just showed NOW', () => {
    const skipped = skipRun(normalizeRift({ open_at: iso(at('10:00')) }), at('12:00'));
    assert.equal(riftState(skipped, at('12:00')).startAt, at('16:00'));
});

test('pressed late but before the next lobby, Not spawned still marks the run that just ended', () => {
    const skipped = skipRun(normalizeRift({ open_at: iso(at('10:00')) }), at('16:10'));
    assert.equal(skipped.close_at, iso(at('11:01')));
    const state = riftState(skipped, at('16:10'));
    assert.equal(state.phase, 'OPEN', 'the next run (16:00) is already going');
    assert.equal(state.startAt, at('16:00'));
});

test('Not spawned twice in a row: each missed run adds 6 h lobby to lobby', () => {
    const once = skipRun(normalizeRift({ open_at: iso(at('10:00')) }), at('10:20'));
    const twice = skipRun(once, at('16:10'));
    assert.equal(twice.close_at, iso(at('17:01')));
    assert.equal(riftState(twice, at('16:11')).startAt, at('22:00'));
});

test('a second press right after a skip has nothing to skip', () => {
    const once = skipRun(normalizeRift({ open_at: iso(at('10:00')) }), at('10:20'));
    assert.equal(skipRun(once, at('10:30')), null);
    assert.equal(skipRun(normalizeRift({}), at('10:30')), null, 'Unset rift');
});

test('editing durations keeps the skip; entering a time clears it', () => {
    const once = skipRun(normalizeRift({ open_at: iso(at('10:00')) }), at('10:20'));
    assert.equal(normalizeRift({ run_min: 50 }, once).skip, true);
    assert.equal(normalizeRift({ open_at: iso(at('18:00')) }, once).skip, undefined);
});

const { confirmRun } = require('../public/js/rift-schedule');

test('entering a time clears Spawned; editing durations keeps it', () => {
    const confirmed = confirmRun(normalizeRift({ open_at: iso(at('10:00')) }), at('10:20'));
    assert.equal(normalizeRift({ run_min: 50 }, confirmed).confirmed, true);
    assert.equal(normalizeRift({ open_at: iso(at('18:00')) }, confirmed).confirmed, undefined);
    assert.equal(skipRun(confirmed, at('10:30')).confirmed, undefined);
});

test('Spawned anchors the open time to the run in progress; the next lobby is 6 h after its close', () => {
    const skipped = skipRun(normalizeRift({ open_at: iso(at('10:00')) }), at('10:20'));
    const confirmed = confirmRun(skipped, at('16:10'));
    assert.equal(confirmed.open_at, iso(at('16:00')));
    assert.equal(confirmed.close_at, null);
    assert.equal(confirmed.skip, undefined);
    assert.equal(riftState(confirmed, at('17:10')).startAt, at('23:06'));
    assert.equal(confirmRun(normalizeRift({}), at('10:00')), null);
});

test('Spawned right after a mistaken Not spawned restores the run', () => {
    const skipped = skipRun(normalizeRift({ open_at: iso(at('10:00')) }), at('10:20'));
    const undone = confirmRun(skipped, at('10:21'));
    assert.equal(undone.open_at, iso(at('10:00')));
    assert.equal(riftState(undone, at('10:21')).phase, 'OPEN');
});

test('Spawned: next lobby 6 h after the close; Not spawned: 6 h after this lobby; only Spawned pins NOW', () => {
    const rift = normalizeRift({ open_at: iso(at('10:00')) });
    const spawned = confirmRun(rift, at('10:20'));
    const missed = skipRun(rift, at('10:20'));
    assert.equal(riftState(spawned, at('11:05')).lobbyAt, at('17:01'));
    assert.equal(riftState(missed, at('11:05')).lobbyAt, at('15:55'));
    const { projectRift } = require('../public/js/rift-schedule');
    assert.equal(projectRift({ id: 1, kind: 'rift', name: 'Maluk', rift: spawned }, at('10:20')).pinned_alive, true);
    assert.equal(projectRift({ id: 1, kind: 'rift', name: 'Maluk', rift: missed }, at('10:20')).pinned_alive, false);
});

// ---------- No press ----------
const { projectRift } = require('../public/js/rift-schedule');

test('a run nobody marked counts as Not spawned: the next lobby is 6 h after its lobby', () => {
    const rift = normalizeRift({ open_at: iso(at('22:31')) });
    assert.equal(riftState(rift, at('23:40')).startAt, at('05:37', '28'), 'the entered run spawned: 6 h after its close');
    assert.equal(riftState(rift, at('07:00', '28')).startAt, at('11:37', '28'));
    assert.equal(riftState(rift, at('13:20', '28')).startAt, at('17:37', '28'));
});

test('owner history 2026-12-04/05: lobby 12:23 spawned, two runs not spawned, real lobby 08:45 (system 07:29: early, so nobody misses it)', () => {
    const { openAtFromLobby } = require('../public/js/rift-schedule');
    const day = (hhmm, d) => Date.parse(`2026-12-${d}T${hhmm}:00+07:00`);
    const rift = { ...DEFAULTS, open_at: openAtFromLobby(iso(day('12:23', '04')), DEFAULTS), confirmed: true };
    assert.equal(riftState(rift, day('14:00', '04')).lobbyAt, day('19:29', '04'));
    assert.equal(riftState(rift, day('20:40', '04')).lobbyAt, day('01:29', '05'));
    assert.equal(riftState(rift, day('02:40', '05')).lobbyAt, day('07:29', '05'));
});

test('Maluk 2026-12-08: a run nobody marked shows no NOW; PURPLE or ✅ shows NOW from lobby to close', () => {
    // As set by the owner: lobby 1 min. Anchored (PURPLE) run started 04:38:57 Thailand.
    const rift = normalizeRift({ open_at: '2026-12-07T21:38:57.000Z', lobby_min: 1, run_min: 60, closing_min: 1, cooldown_min: 360, skip_min: 360 });
    const boss = { id: 269, kind: 'rift', name: 'Maluk', rift: { ...rift, confirmed: true } };
    const lobby = Date.parse('2026-12-08T10:39:57.000Z'); // 17:39:57 Thailand, nobody marked
    assert.equal(projectRift(boss, lobby - 1000).next_spawn, new Date(lobby).toISOString(), 'counts down to the lobby');
    const atLobby = projectRift(boss, lobby);
    assert.equal(atLobby.pinned_alive, false);
    assert.equal(atLobby.next_spawn, new Date(lobby + 360 * 60 * 1000).toISOString(), 'no NOW: straight on to the next run (6 h)');
    // PURPLE (or ✅) on that run: NOW from its lobby until the real close.
    const spawned = { ...boss, rift: { ...rift, open_at: new Date(lobby + 60 * 1000).toISOString(), confirmed: true } };
    assert.equal(projectRift(spawned, lobby + 1000).pinned_alive, true);
    assert.equal(projectRift(spawned, lobby + 1000).next_spawn, new Date(lobby).toISOString());
    assert.equal(projectRift(spawned, lobby + 61 * 60 * 1000 + 30 * 1000).pinned_alive, true, 'still NOW while closing');
    assert.equal(projectRift(spawned, lobby + 62 * 60 * 1000 + 1000).pinned_alive, false, 'after the close: next run');
});

test('a run nobody marked keeps its phases but is never pinned: never NOW', () => {
    const rift = normalizeRift({ open_at: iso(at('10:00')) });
    assert.equal(riftState(rift, at('17:03')).phase, 'LOBBY');
    assert.equal(riftState(rift, at('17:30')).phase, 'OPEN');
    assert.equal(riftState(rift, at('18:06') + 30 * 1000).phase, 'CLOSING');
    const boss = { id: 1, kind: 'rift', name: 'Maluk', rift };
    assert.equal(projectRift(boss, at('16:59')).next_spawn, iso(at('17:01')), 'counts down to the lobby');
    assert.equal(projectRift(boss, at('17:03')).next_spawn, iso(at('23:01')), 'no NOW in the lobby either');
    const open = projectRift(boss, at('17:30'));
    assert.equal(open.pinned_alive, false);
    assert.equal(open.next_spawn, iso(at('23:01')), 'shows the next run');
    const after = riftState(rift, at('18:08'));
    assert.equal(after.phase, 'CLOSED');
    assert.equal(after.startAt, at('23:06'));
});

test('Spawned on a run nobody marked: pinned until its close, next lobby 6 h after the close', () => {
    const rift = normalizeRift({ open_at: iso(at('10:00')) });
    const confirmed = confirmRun(rift, at('17:30'));
    assert.equal(confirmed.open_at, iso(at('17:06')));
    assert.equal(confirmed.confirmed, true);
    const pinned = projectRift({ id: 1, kind: 'rift', name: 'Maluk', rift: confirmed }, at('17:30'));
    assert.equal(pinned.pinned_alive, true);
    assert.equal(pinned.rift_close_at, iso(at('18:07')), 'the dashboard counts down to this close');
    assert.equal(riftState(confirmed, at('18:10')).startAt, at('00:12', '28'));
    // Pressed after that run closed, before the next lobby: still that run.
    assert.equal(confirmRun(rift, at('20:00')).open_at, iso(at('17:06')));
});

test('Not spawned on a run nobody marked ends its NOW at once; the next start is unchanged', () => {
    const rift = normalizeRift({ open_at: iso(at('10:00')) });
    const skipped = skipRun(rift, at('17:30'));
    assert.equal(skipped.close_at, iso(at('18:07')));
    const state = riftState(skipped, at('17:30'));
    assert.equal(state.phase, 'CLOSED');
    assert.equal(state.startAt, at('23:06'));
});

test('a cooldown shorter than one run never lets two runs overlap', () => {
    const rift = { ...normalizeRift({ open_at: iso(at('10:00')) }), cooldown_min: 30 };
    const first = riftState(rift, at('11:02'));
    const second = riftState(rift, first.closeAt + 1000);
    assert.ok(second.lobbyAt >= first.closeAt);
});

test('Admin enters the lobby opening: 23:44 with lobby 5 / play 55 / closing 1 gives the game timeline', () => {
    const { openAtFromLobby } = require('../public/js/rift-schedule');
    const rift = { ...DEFAULTS, run_min: 55 };
    const openAt = openAtFromLobby(iso(at('23:44', '29')), rift);
    assert.equal(openAt, iso(at('23:49', '29')));
    const s = riftState({ ...rift, open_at: openAt }, at('23:45', '29'));
    assert.equal(s.phase, 'LOBBY');
    assert.equal(s.lobbyAt, at('23:44', '29'));
    assert.equal(s.endAt, at('00:44', '30'));
    assert.equal(s.closeAt, at('00:45', '30'));
    const next = riftState({ ...rift, open_at: openAt }, at('01:00', '30'));
    // The next lobby opens six hours after the close.
    assert.equal(next.lobbyAt, at('06:45', '30'));
    assert.equal(next.startAt, at('06:50', '30'));
});

test('openAtFromLobby uses the lobby length it is given and refuses a bad time', () => {
    const { openAtFromLobby } = require('../public/js/rift-schedule');
    assert.equal(openAtFromLobby(iso(at('10:00')), { lobby_min: 0 }), iso(at('10:00')));
    assert.equal(openAtFromLobby(iso(at('10:00')), {}), iso(at('10:05')));
    assert.equal(openAtFromLobby('', DEFAULTS), null);
    assert.equal(openAtFromLobby('not a time', DEFAULTS), null);
});

test('with the lobby time entered: after a spawn the next lobby is 7 h 06 later; no press or Not spawned 6 h later', () => {
    const { openAtFromLobby, skipRun } = require('../public/js/rift-schedule');
    const rift = { ...DEFAULTS }; // lobby 5, play 60, closing 1, wait 360
    // 06:40 lobby, 06:45 play, 07:45 end, 07:46 kick-out, so the next lobby opens 13:46 (play 13:51).
    const anchored = { ...rift, open_at: openAtFromLobby(iso(at('06:40', '30')), rift) };
    const next = riftState(anchored, at('07:50', '30'));
    assert.equal(next.lobbyAt, at('13:46', '30'));
    assert.equal(next.startAt, at('13:51', '30'));
    // That 13:46 run gets no press: the one after opens its lobby 6 h later, 19:46.
    assert.equal(riftState(anchored, at('15:00', '30')).lobbyAt, at('19:46', '30'));
    // ❌ pressed during that run: the same 19:46.
    const skipped = skipRun(anchored, at('13:55', '30'));
    assert.equal(riftState(skipped, at('13:56', '30')).lobbyAt, at('19:46', '30'));
});

test('the close time entered is the moment players are removed from the dungeon', () => {
    const rift = { ...DEFAULTS, close_at: iso(at('07:46', '30')) };
    const s = riftState(rift, at('07:00', '30'));
    assert.equal(s.closeAt, at('07:46', '30'));
    assert.equal(s.endAt, at('07:45', '30'));
    assert.equal(s.startAt, at('06:45', '30'));
    assert.equal(s.lobbyAt, at('06:40', '30'));
});

test('rift-panel.js and rift-schedule.js always parse (a stray quote in a label once broke the panel)', () => {
    const fs = require('node:fs');
    const vm = require('node:vm');
    for (const file of ['public/js/rift-panel.js', 'public/js/rift-schedule.js']) {
        assert.doesNotThrow(() => new vm.Script(fs.readFileSync(file, 'utf8'), { filename: file }), file);
    }
});

test('Admin types only HH:MM: the nearest day is picked (just opened, or the next one)', () => {
    const { lobbyFromClock } = require('../public/js/rift-schedule');
    const local = (y, mo, d, hh, mm) => new Date(y, mo - 1, d, hh, mm).getTime();
    const now = local(2026, 12, 4, 13, 22);
    assert.equal(lobbyFromClock('19:29', now), new Date(local(2026, 12, 4, 19, 29)).toISOString(), 'later today');
    assert.equal(lobbyFromClock('12:23', now), new Date(local(2026, 12, 4, 12, 23)).toISOString(), 'just opened');
    const lateNight = local(2026, 12, 4, 23, 50);
    assert.equal(lobbyFromClock('02:35', lateNight), new Date(local(2026, 12, 5, 2, 35)).toISOString(), 'after midnight = tomorrow');
    const earlyMorning = local(2026, 12, 5, 0, 10);
    assert.equal(lobbyFromClock('23:53', earlyMorning), new Date(local(2026, 12, 4, 23, 53)).toISOString(), 'before midnight = yesterday');
    assert.equal(lobbyFromClock('', now), null);
    assert.equal(lobbyFromClock('25:00', now), null);
});

test('one run is lobby + play + closing + wait (Maluk 426 min = 7 h 06 min)', () => {
    const { cycleMinutes } = require('../public/js/rift-schedule');
    assert.equal(cycleMinutes(DEFAULTS), 426);
    assert.equal(cycleMinutes({ ...DEFAULTS, cooldown_min: 390 }), 456);
});

test('Rift settings tab: list rows with Edit, no Spawned / Not spawned / Adjust buttons; wait in hours + minutes', () => {
    const src = require('node:fs').readFileSync('public/js/rift-panel.js', 'utf8');
    const card = src.slice(src.indexOf('function bossCard('), src.indexOf('function render('));
    assert.doesNotMatch(card, /rift_spawned|not_spawned|tr\('adjust'\)/, 'marks live on the dashboard row only');
    assert.doesNotMatch(card, /unset_kill_time/, 'no Unset in the tab (owner: confusing)');
    assert.match(card, /editDialog\(boss\)/);
    assert.match(src, /hoursMinutes\(tr\('wait'\), 'cooldown', r\.cooldown_min/);
    assert.match(src, /hoursMinutes\(tr\('skip_gap'\), 'skip', r\.skip_min/);
    assert.match(src, /skip_min: num\('skip_h'\) \* 60 \+ num\('skip_m'\)/);
    assert.match(src, /cooldown_min: num\('cooldown_h'\) \* 60 \+ num\('cooldown_m'\)/);
    assert.match(src, /type: 'time', name: 'lobby_clock'/);
    assert.match(src, /RS\.lobbyFromClock\(typed, serverNow\(\)\)/);
    assert.match(src, /onclick: \(\) => addDialog\(\)/);
});

test('skip_min is the Admin-set gap after no spawn, and never lets runs overlap', () => {
    const { skipMinutes, skipRun } = require('../public/js/rift-schedule');
    assert.equal(skipMinutes(DEFAULTS), 360);
    assert.equal(skipMinutes({ ...DEFAULTS, skip_min: 10 }), 66, 'at least one whole run');
    const rift = { ...normalizeRift({ open_at: iso(at('10:00')) }), skip_min: 400 };
    assert.equal(riftState(skipRun(rift, at('10:20')), at('10:21')).lobbyAt, at('09:55') + 400 * 60000);
    assert.throws(() => normalizeRift({ skip_min: -1 }), /skip_min/);
});

test('play time left as the game shows it: 42, 42:10 or 0:42:10; the run is worked out and counts as opened', () => {
    const { parseRemaining, openAtFromRemaining, normalizeRift } = require('../public/js/rift-schedule');
    const MIN = 60000;
    assert.equal(parseRemaining('42', DEFAULTS), 42 * MIN);
    assert.equal(parseRemaining('42:10', DEFAULTS), 42 * MIN + 10000);
    assert.equal(parseRemaining('0:42:10', DEFAULTS), 42 * MIN + 10000);
    assert.equal(parseRemaining('10.22', DEFAULTS), 10 * MIN + 22000, 'a dot works like a colon');
    assert.equal(parseRemaining('0.10.22', DEFAULTS), 10 * MIN + 22000);
    assert.equal(parseRemaining('', DEFAULTS), null);
    assert.equal(parseRemaining('61', DEFAULTS), null, 'more than one play time');
    assert.equal(parseRemaining('42:75', DEFAULTS), null);
    assert.equal(parseRemaining('abc', DEFAULTS), null);
    // 20:10:00 with 42:10 left: play ends 20:52:10, so it started 19:52:10; lobby 19:47:10, close 20:53:10.
    const now = at('20:10');
    const open = openAtFromRemaining(42 * MIN + 10000, now, DEFAULTS);
    assert.equal(open, iso(at('19:52') + 10000));
    const rift = normalizeRift({ open_at: open, confirmed: true }, { ...DEFAULTS, close_at: iso(at('10:00')), skip: true });
    assert.equal(rift.confirmed, true, 'pinned like ✅');
    assert.equal(rift.skip, undefined);
    const s = riftState(rift, now);
    assert.equal(s.phase, 'OPEN');
    assert.equal(s.lobbyAt, at('19:47') + 10000);
    assert.equal(s.closeAt, at('20:53') + 10000);
    assert.equal(normalizeRift({ open_at: open }, rift).confirmed, undefined, 'a plain entered time still clears ✅');
});

test('Edit and 🕒 have the play time left field; it wins over the lobby time', () => {
    const src = require('node:fs').readFileSync('public/js/rift-panel.js', 'utf8');
    assert.match(src, /remainingField\(en, \(\) => boss\.rift \|\| \{\}\)/, '🕒 dialog');
    assert.match(src, /editing \? remainingField\(tr, \(\) => readDurations\(form\)\) : null/, 'Edit dialog');
    assert.match(src, /remainingRift\(form, boss\.rift \|\| \{\}\) \|\| timesFromForm\(form, boss\.rift\)/);
    assert.match(src, /if \(fromRemaining\) \{\s+body\.rift = \{ \.\.\.durations, \.\.\.fromRemaining \};/);
    assert.match(src, /remaining: 'เวลาเล่นที่เหลือ \(ในเกม\)'/);
});
test('play time left is two boxes, minutes then seconds; two digits jump to seconds (owner 2026-12-07)', () => {
    const src = require('node:fs').readFileSync('public/js/rift-panel.js', 'utf8');
    const fn = src.match(/function remainingParts\(minutes, seconds\) \{[\s\S]*?\n    \}/)[0];
    const parts = new Function(`${fn};return remainingParts`)();
    assert.equal(parts('42', '10'), '42:10');
    assert.equal(parts('5', ''), '05:00', 'minutes only');
    assert.equal(parts('', '30'), '00:30', 'seconds only');
    assert.equal(parts('', ''), '', 'nothing typed');
    assert.match(src, /const input = h\('input', \{ type: 'hidden', name: 'remaining', value: '' \}\);/);
    assert.match(src, /if \(el === mm && \(mm\.value\.length === 2 \|\| \(separator && mm\.value\)\)\) ss\.focus\(\);/, 'two digits (or a dot) jump to seconds');
    assert.match(src, /if \(e\.key === 'Backspace' && !ss\.value\) \{ e\.preventDefault\(\); mm\.focus\(\); \}/, 'backspace goes back');
    assert.match(src, /el\.addEventListener\('focus', \(\) => el\.select\(\)\);/, 'focus selects the box at once');
    assert.equal(parts('5.', '3x'), '05:03', 'only digits are kept');
    assert.match(src, /el\.value = el\.value\.replace\(\/\\D\/g, ''\)\.slice\(0, 2\);/, 'boxes keep digits only');
    assert.match(src, /if \(!value\) \{ preview\.textContent = ''; return; \}/);
    assert.doesNotMatch(src, /function maskRemaining|function typeRemaining/, 'the old one-box mask is gone');
});