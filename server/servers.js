'use strict';

// Game servers (owner 2026-12-14). The main server is the one the tracker always had: its
// name is settings.serverName and its invasion fields stay the top-level settings
// (invasionLabel, invasionColor, hideInvasionBosses), so nothing existing moves. Admin adds more
// servers; each lives in settings.servers[id] with its own name, colour and its own invasion
// label, colour and show/hide switch. Bosses (rift included) and events carry server_id; a
// missing server_id means the main server. Every page, /poll and every write is scoped to the
// server the browser asks for (header x-tracker-server, then ?server=, then the bt_server
// cookie), so each server's page is the same dashboard showing only that server's data.

const MAIN = 'main';
const HEADER = 'x-tracker-server';
const COOKIE = 'bt_server';
const ID_RE = /^s[0-9]{1,6}$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const MAX_SERVERS = 30;

function rawServers(settings) {
    let raw = settings && settings.servers;
    // A Google Sheets failover returns object settings as JSON text.
    if (typeof raw === 'string') {
        try { raw = JSON.parse(raw); } catch (_) { raw = null; }
    }
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function cleanName(value, fallback) {
    const text = String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, 40);
    return text || fallback;
}

function cleanColor(value, fallback) {
    return COLOR_RE.test(String(value || '')) ? String(value).toLowerCase() : fallback;
}

function mainServer(settings) {
    const s = settings || {};
    return {
        id: MAIN,
        name: cleanName(s.serverName, '#Kain7'),
        color: cleanColor(s.mainServerColor, '#f59e0b'),
        invasionLabel: s.invasionLabel || 'L3',
        invasionColor: s.invasionColor || '#facc15',
        hideInvasionBosses: Boolean(s.hideInvasionBosses),
        main: true
    };
}

function otherServer(id, raw) {
    const r = raw || {};
    return {
        id,
        name: cleanName(r.name, id),
        color: cleanColor(r.color, '#38bdf8'),
        invasionLabel: cleanName(r.invasionLabel, 'L3').slice(0, 12),
        invasionColor: cleanColor(r.invasionColor, '#facc15'),
        hideInvasionBosses: Boolean(r.hideInvasionBosses),
        order: Number(r.order) || 0,
        main: false
    };
}

function list(settings) {
    const others = Object.entries(rawServers(settings))
        .filter(([id]) => ID_RE.test(id))
        .map(([id, raw]) => otherServer(id, raw))
        .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id, 'en', { numeric: true }));
    return [mainServer(settings), ...others];
}

function get(settings, id) {
    if (!id || id === MAIN) return mainServer(settings);
    const raw = rawServers(settings)[id];
    return ID_RE.test(id) && raw ? otherServer(id, raw) : null;
}

function serverOf(item) {
    const id = item && item.server_id;
    return id && id !== MAIN ? String(id) : MAIN;
}

function inServer(item, id) {
    return serverOf(item) === (id || MAIN);
}

function readCookie(req, name) {
    const header = String((req && req.headers && req.headers.cookie) || '');
    for (const part of header.split(';')) {
        const eq = part.indexOf('=');
        if (eq < 0) continue;
        if (part.slice(0, eq).trim() === name) {
            try { return decodeURIComponent(part.slice(eq + 1).trim()); } catch (_) { return ''; }
        }
    }
    return '';
}

// The server a request is for. An unknown or deleted server falls back to the main server.
function resolve(req, settings) {
    const candidates = [
        req && req.headers && req.headers[HEADER],
        req && req.query && req.query.server,
        readCookie(req, COOKIE)
    ];
    for (const candidate of candidates) {
        const id = String(candidate || '').trim();
        if (!id) continue;
        const server = get(settings, id);
        if (server) return server;
        return mainServer(settings); // asked for a server that is gone: show the main one
    }
    return mainServer(settings);
}

function nextId(settings) {
    const used = Object.keys(rawServers(settings)).filter(id => ID_RE.test(id)).map(id => Number(id.slice(1)));
    return 's' + (Math.max(1, ...used) + 1);
}

// Settings updates for one server's invasion fields (main: the top-level keys, as before).
function invasionSettingsUpdate(settings, serverId, fields) {
    if (!serverId || serverId === MAIN) return { ...fields };
    const all = rawServers(settings);
    if (!all[serverId]) return null;
    return { servers: { ...all, [serverId]: { ...all[serverId], ...fields } } };
}

// Shared settings that each server keeps for itself (owner 2026-12-14: "แยกทั้งหมด"):
// announcement, Admin-set sounds and the saved maintenance end time. Main keeps them where
// they always were; another server keeps them in its own settings.servers entry.
function serverSetting(settings, serverId, key) {
    if (!serverId || serverId === MAIN) return settings ? settings[key] : undefined;
    const raw = rawServers(settings)[serverId];
    return raw ? raw[key] : undefined;
}

// Shared boss roster (owner 2026-12-14): normal bosses are the same on every server. Each
// server has its own copy (its own times); the copies of one boss share a roster key: the main
// server's boss ID (a copy carries it as shared_id). Invasion and rift bosses and events are
// per server and have no roster key.
function rosterKey(boss) {
    if (!boss || boss.is_invasion || boss.kind === 'rift') return null;
    if (boss.shared_id) return Number(boss.shared_id);
    return serverOf(boss) === MAIN ? Number(boss.id) : null;
}

// The roster fields every copy keeps the same. Times and alerts stay per server.
const ROSTER_FIELDS = ['name', 'location', 'interval', 'chance_of_appearing', 'color'];

module.exports = {
    rosterKey, ROSTER_FIELDS,
    MAIN, HEADER, COOKIE, MAX_SERVERS, ID_RE, COLOR_RE,
    rawServers, list, get, serverOf, inServer, resolve, nextId, cleanName, cleanColor, invasionSettingsUpdate,
    serverSettingsUpdate: invasionSettingsUpdate, serverSetting
};
