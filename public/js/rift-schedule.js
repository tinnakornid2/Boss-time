// Rift dungeon schedule (boss kind "rift"), shared by the dashboard, the server, push and the HUD.
// A rift has no kill time. Admin enters either the open (start) time or the actual close time of
// one run; every later run is derived from that single anchor, so nothing is written on a timer.
// One run: LOBBY (lobby_min) -> OPEN (run_min) -> CLOSING (closing_min) -> CLOSED (cooldown_min).
// Game rule (owner's sheet history 2026-12-02..05): after a run where the boss spawned, the next lobby
// opens cooldown_min after the close (Maluk 7 h 06 min lobby to lobby). After a run where it did not
// spawn the gap is shorter and Admin sets it: skip_min, lobby to lobby (owner's choice 2026-12-05: default 6 h).
// The game adds a random few to ~30 minutes, so Admin corrects with the real lobby time.
// A run nobody marks counts as Not spawned and never shows NOW. Only Spawned (PURPLE or ✅) shows NOW, from lobby to close.
(function (root) {
    'use strict';

    const MINUTE = 60 * 1000;
    const DEFAULTS = Object.freeze({ lobby_min: 5, run_min: 60, closing_min: 1, cooldown_min: 360, skip_min: 360, hook_delay_sec: 0 });
    const LIMITS = Object.freeze({ lobby_min: [0, 120], run_min: [1, 1440], closing_min: [0, 120], cooldown_min: [0, 10080], skip_min: [0, 10080], hook_delay_sec: [0, 600] });

    const isRift = (boss) => Boolean(boss && boss.kind === 'rift');

    function timeMs(value) {
        if (value === null || value === undefined || value === '') return null;
        const ms = Date.parse(value);
        return Number.isFinite(ms) ? ms : null;
    }

    function durations(rift) {
        const out = {};
        for (const key of Object.keys(DEFAULTS)) {
            const n = Number(rift && rift[key]);
            out[key] = Number.isInteger(n) ? n : DEFAULTS[key];
        }
        return out;
    }

    // Close time of the anchored run. The actual close wins over the open time.
    function anchorCloseMs(rift) {
        const d = durations(rift);
        const close = timeMs(rift && rift.close_at);
        if (close !== null) return close;
        const open = timeMs(rift && rift.open_at);
        return open === null ? null : open + (d.run_min + d.closing_min) * MINUTE;
    }

    /**
     * The run that is in progress at nowMs, or the next one if none is.
     * k = 0 is the anchored run; runs k >= 1 follow it. Returns null when Unset.
     */
    function riftState(rift, nowMs) {
        const closeMs = anchorCloseMs(rift);
        if (closeMs === null) return null;
        const d = durations(rift);
        const lobbyMs = d.lobby_min * MINUTE;
        const runMs = d.run_min * MINUTE;
        const closingMs = d.closing_min * MINUTE;
        const spanMs = runMs + closingMs;
        // Lobby to lobby after a run that did not spawn (marked ❌ or nobody marked); never shorter
        // than one whole run, so two runs never overlap.
        const stepMs = Math.max(d.skip_min * MINUTE, lobbyMs + spanMs);
        // A skipped run (❌) is stored with close_at = its real close; the skip flag says it did not
        // spawn, so the run after it is stepMs after its start. The anchored run otherwise spawned
        // (an entered time or ✅): the next lobby opens cooldown_min after its close.
        const skipped = rift.skip === true;
        const anchorStart = closeMs - spanMs;
        const firstStart = skipped ? anchorStart + stepMs : closeMs + d.cooldown_min * MINUTE + lobbyMs;
        let k;
        let startAt;
        if (!skipped && nowMs < closeMs) {
            k = 0;
            startAt = anchorStart;
        } else {
            k = nowMs < firstStart + spanMs ? 1 : Math.floor((nowMs - firstStart - spanMs) / stepMs) + 2;
            startAt = firstStart + (k - 1) * stepMs;
        }
        const prevStartAt = k === 0 ? null : k === 1 ? anchorStart : startAt - stepMs;
        const lobbyAt = startAt - lobbyMs;
        const endAt = startAt + runMs;
        const closeAt = endAt + closingMs;
        const phase = nowMs < lobbyAt ? 'CLOSED' : nowMs < startAt ? 'LOBBY' : nowMs < endAt ? 'OPEN' : 'CLOSING';
        return { phase, lobbyAt, startAt, endAt, closeAt, stepMs, prevStartAt, k, confirmed: k === 0 && rift.confirmed === true };
    }

    /**
     * Parse admin input into a stored rift config. Throws Error(message) on bad input.
     * `previous` keeps durations and times that the request leaves out.
     */
    function normalizeRift(input, previous) {
        const src = input || {};
        const base = previous || {};
        const out = {};
        for (const key of Object.keys(DEFAULTS)) {
            const raw = src[key] !== undefined ? src[key] : base[key] !== undefined ? base[key] : DEFAULTS[key];
            const n = Number(raw);
            const [min, max] = LIMITS[key];
            if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${key} must be a whole number from ${min} to ${max}`);
            out[key] = n;
        }
        // Entering one time replaces the old anchor: the other time is derived, not kept from an older run.
        const entersTime = src.open_at !== undefined || src.close_at !== undefined;
        const pick = (key) => (src[key] !== undefined ? src[key] : entersTime ? null : base[key]);
        for (const key of ['open_at', 'close_at']) {
            const raw = pick(key);
            if (raw === null || raw === undefined || raw === '') { out[key] = null; continue; }
            const ms = timeMs(raw);
            if (ms === null) throw new Error(`${key} is not a valid time`);
            out[key] = new Date(ms).toISOString();
        }
        if (out.open_at && out.close_at && Date.parse(out.close_at) < Date.parse(out.open_at)) throw new Error('close_at must not be before open_at');
        // Editing durations keeps a skip or a Spawned; entering a time replaces both.
        if (!entersTime && base.skip === true && out.close_at) out.skip = true;
        if (!entersTime && base.confirmed === true && (out.open_at || out.close_at)) out.confirmed = true;
        // A time read from a run in progress ("play time left") is a run that opened: keep it pinned.
        if (entersTime && src.confirmed === true && (out.open_at || out.close_at)) out.confirmed = true;
        return out;
    }

    /**
     * Start of the run Admin is answering with Spawned / Not spawned: the run in progress (lobby,
     * open, closing) or, once closed, the run that just showed NOW. Null when there is none
     * (Unset, or right after a skip with nothing run since).
     */
    function markedRunStart(rift, nowMs, includeSkipped) {
        const s = riftState(rift, nowMs);
        if (!s) return null;
        if (s.phase !== 'CLOSED') return s.startAt;
        if (s.k === 1 && rift.skip === true) return includeSkipped ? s.prevStartAt : null; // the skipped run itself
        return s.prevStartAt;
    }

    // Admin types the time the lobby opens (what the game shows); the stored anchor stays the start
    // of play, lobby_min later. Null for an empty or bad time.
    function openAtFromLobby(lobbyAt, rift) {
        const ms = timeMs(lobbyAt);
        if (ms === null) return null;
        return new Date(ms + durations(rift).lobby_min * MINUTE).toISOString();
    }

    // "Play time left" as the game shows it: "42" (minutes), "42:10" (min:sec) or "0:42:10"
    // (h:min:sec). Milliseconds, or null for an empty or bad value (more than one whole run).
    function parseRemaining(text, rift) {
        // "10.22" or "10 22" work like "10:22" (owner types with a dot).
        const raw = String(text || '').trim().replace(/[.\s]+/g, ':');
        if (!raw) return null;
        const parts = raw.split(':');
        if (parts.length > 3 || !parts.every(p => /^\d{1,3}$/.test(p))) return null;
        const n = parts.map(Number);
        const sec = parts.length === 1 ? n[0] * 60 : parts.length === 2 ? n[0] * 60 + n[1] : n[0] * 3600 + n[1] * 60 + n[2];
        if (parts.length > 1 && n[n.length - 1] > 59) return null;
        if (parts.length === 3 && n[1] > 59) return null;
        const ms = sec * 1000;
        return ms > 0 && ms <= durations(rift).run_min * MINUTE ? ms : null;
    }

    // Admin reads the play countdown in the game; play started run_min before it ends.
    function openAtFromRemaining(remainingMs, nowMs, rift) {
        if (!Number.isFinite(remainingMs)) return null;
        const startMs = nowMs + remainingMs - durations(rift).run_min * MINUTE;
        return new Date(Math.round(startMs / 1000) * 1000).toISOString();
    }

    // Admin types only HH:MM (like an event). Pick the day that puts it nearest to nowMs, in this
    // device's local time: a lobby that just opened (earlier today) or the next one (later, maybe
    // tomorrow). ISO string, or null for an empty or bad time.
    function lobbyFromClock(hhmm, nowMs) {
        const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
        if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
        const base = new Date(nowMs);
        let best = null;
        for (const dayShift of [-1, 0, 1]) {
            const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayShift, Number(m[1]), Number(m[2]), 0, 0);
            if (best === null || Math.abs(d.getTime() - nowMs) < Math.abs(best - nowMs)) best = d.getTime();
        }
        return new Date(best).toISOString();
    }

    // Minutes from one lobby to the next, the same for Spawned and Not spawned.
    function cycleMinutes(rift) {
        const d = durations(rift);
        return d.lobby_min + d.run_min + d.closing_min + d.cooldown_min;
    }

    // Minutes from one lobby to the next after a run that did not spawn (never shorter than one run).
    function skipMinutes(rift) {
        const d = durations(rift);
        return Math.max(d.skip_min, d.lobby_min + d.run_min + d.closing_min);
    }

    function cleanDurations(rift) {
        const out = normalizeRift({ open_at: null }, rift);
        delete out.skip;
        delete out.confirmed;
        return out;
    }

    // Not spawned (the boss did not appear): stored with the run's real close and skip: true, so the
    // next lobby opens skip_min after this run's lobby.
    function skipRun(rift, nowMs) {
        const startMs = markedRunStart(rift, nowMs);
        if (startMs === null) return null;
        const d = durations(rift);
        const closeMs = startMs + (d.run_min + d.closing_min) * MINUTE;
        return { ...cleanDurations(rift), open_at: null, close_at: new Date(closeMs).toISOString(), skip: true };
    }

    // Spawned: the run happened, so the normal timeline follows from its start, and only a
    // Spawned run pins NOW until its real close.
    function confirmRun(rift, nowMs) {
        const startMs = markedRunStart(rift, nowMs, true); // also undoes a Not spawned pressed by mistake
        if (startMs === null) return null;
        return { ...cleanDurations(rift), open_at: new Date(startMs).toISOString(), close_at: null, confirmed: true };
    }

    const iso = (ms) => new Date(ms).toISOString();

    /**
     * The boss as every screen sees it. The stored rift keeps next_spawn null; outbound lists get
     * next_spawn = lobby of the run shown, so the dashboard, alerts, push and HUD need no rift code.
     * A Spawned run (PURPLE or ✅) is pinned (NOW) from its lobby until the real close, with
     * rift_close_at for the countdown. A run nobody marked never shows NOW: once its lobby time
     * comes, the next run is shown. rift_phase is the real phase. Non-rift bosses unchanged.
     */
    function projectRift(boss, nowMs) {
        if (!isRift(boss)) return boss;
        const rift = boss.rift || {};
        const d = durations(rift);
        const s = riftState(rift, nowMs);
        const base = {
            ...boss,
            interval: skipMinutes(rift), // lobby to lobby when nobody marks a run
            last_kill_time: null,
            auto_advanced: false,
            post_maintenance: false,
            is_invasion: false
        };
        if (!s) {
            return { ...base, next_spawn: null, pinned_alive: false, rift_phase: null, rift_confirmed: false, rift_lobby_at: null, rift_start_at: null, rift_end_at: null, rift_close_at: null };
        }
        // Owner 2026-12-08: NOW only for a Spawned run (PURPLE notification or ✅), from its lobby to
        // its close. A run nobody marked did not spawn: no NOW at all, count down to the next run.
        const running = s.phase !== 'CLOSED';
        const pinned = running && s.confirmed;
        const shown = running && !pinned ? riftState(rift, s.closeAt) : s;
        return {
            ...base,
            next_spawn: iso(shown.lobbyAt),
            pinned_alive: pinned,
            rift_phase: s.phase,
            rift_confirmed: s.confirmed,
            rift_lobby_at: iso(shown.lobbyAt),
            rift_start_at: iso(shown.startAt),
            rift_end_at: iso(shown.endAt),
            rift_close_at: iso(shown.closeAt)
        };
    }

    function projectBosses(bosses, nowMs) {
        if (!Array.isArray(bosses) || !bosses.some(isRift)) return bosses || [];
        return bosses.map(boss => projectRift(boss, nowMs));
    }

    const api = { DEFAULTS, isRift, riftState, normalizeRift, projectRift, projectBosses, skipRun, confirmRun, openAtFromLobby, lobbyFromClock, cycleMinutes, skipMinutes, parseRemaining, openAtFromRemaining };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    if (root) root.RiftSchedule = api;
})(typeof window !== 'undefined' ? window : globalThis);
