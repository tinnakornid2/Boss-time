// Several real server instances (server.js, db.js and firebase.js) in one process, sharing one fake
// Realtime Database. Production runs on several Vercel instances, and an idle one sleeps: it hears
// nothing about the others until it asks Firebase something. Everything here is offline.
require('./isolated-data');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const projectDir = path.join(__dirname, '..', '..');
const firebaseFile = path.join(projectDir, 'server', 'firebase.js');
const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const keysOf = location => String(location || '').split('/').filter(Boolean);

// Firebase stores no null and no empty list or object.
function stored(value) {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'object') return value;
    if (Array.isArray(value)) {
        const items = value.map(stored);
        while (items.length && items[items.length - 1] === null) items.pop();
        return items.length ? items : null;
    }
    const entries = Object.entries(value).map(([key, item]) => [key, stored(item)]).filter(([, item]) => item !== null);
    return entries.length ? Object.fromEntries(entries) : null;
}

const read = (tree, keys) => keys.reduce((node, key) => (node === null || node === undefined ? null : node[key] ?? null), tree);

function put(tree, keys, value) {
    if (!keys.length) return stored(value);
    const copy = Array.isArray(tree) ? tree.slice() : { ...(tree && typeof tree === 'object' ? tree : {}) };
    copy[keys[0]] = put(copy[keys[0]], keys.slice(1), value);
    return stored(copy);
}

// The two server values the project uses; the SDK refuses undefined, so this does too.
function resolve(value, before, location) {
    if (value === undefined) throw new Error(`update failed: value contains undefined in property '${location}'`);
    if (value === null || typeof value !== 'object') return value;
    if (value['.sv'] === 'timestamp') return Date.now();
    if (value['.sv']?.increment !== undefined) return (Number(before) || 0) + value['.sv'].increment;
    if (Array.isArray(value)) return value.map((item, i) => resolve(item, null, `${location}/${i}`));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolve(item, null, `${location}/${key}`)]));
}

function createCloud(seed) {
    const cloud = { root: stored(clone({ tracker: seed })), writes: [], reads: 0, silent: false, connections: [] };

    cloud.tracker = () => clone(cloud.root.tracker);
    // A slow database: writes wait, unanswered, until release().
    let held = null;
    cloud.hold = () => { held = []; };
    cloud.release = () => { const waiting = held; held = null; for (const go of waiting) go(); };
    const answered = () => (held ? new Promise(resolve => held.push(resolve)) : null);
    cloud.reset = (next) => {
        const revision = (Number(cloud.root.tracker?.meta?.dataRevision) || 0) + 1;
        cloud.root = stored(clone({ tracker: { ...next, meta: { ...(next.meta || {}), dataRevision: revision } } }));
        cloud.writes = [];
        for (const connection of cloud.connections) connection.wake(true);
    };
    const commit = (next, location, kind) => {
        cloud.root = next;
        cloud.writes.push({ location, kind });
        for (const connection of cloud.connections) if (!connection.asleep) connection.wake(true);
    };

    function connect() {
        const connection = { asleep: false, view: clone(cloud.root), listeners: [] };
        connection.wake = (force = false) => {
            if (!connection.asleep && !force) return;
            connection.asleep = false;
            connection.view = clone(cloud.root);
            for (const { keys, onValue } of connection.listeners) onValue(snapshot(connection.view, keys));
        };
        const snapshot = (tree, keys) => ({ val: () => clone(read(tree, keys)), exists: () => read(tree, keys) !== null });
        const ref = (keys) => ({
            get key() { return keys[keys.length - 1] ?? null; },
            get root() { return ref([]); },
            child: (location) => ref([...keys, ...keysOf(location)]),
            on(_, onValue) {
                connection.listeners.push({ keys, onValue });
                setImmediate(() => onValue(snapshot(connection.view, keys)));
            },
            off(_, onValue) { connection.listeners = connection.listeners.filter(l => l.onValue !== onValue); },
            // Asking Firebase something first brings the sleeping instance up to date.
            async once() {
                cloud.reads++;
                await (cloud.silent ? new Promise(() => {}) : null); // silent: no answer at all
                connection.wake();
                return snapshot(cloud.root, keys);
            },
            async update(payload) {
                const paths = Object.keys(payload).map(location => ({ location, keys: [...keys, ...keysOf(location)] }));
                for (const a of paths) for (const b of paths) {
                    if (a !== b && `${b.keys.join('/')}/`.startsWith(`${a.keys.join('/')}/`)) throw new Error(`update failed: '${a.location}' is an ancestor of '${b.location}'`);
                }
                const values = paths.map(p => [p, resolve(payload[p.location], null, p.location)]);
                await answered();
                let next = cloud.root;
                for (const [p] of values) next = put(next, p.keys, resolve(payload[p.location], read(cloud.root, p.keys), p.location));
                commit(next, paths.map(p => p.keys.join('/')), 'update');
                connection.wake();
            },
            async set(value) {
                await null;
                commit(put(cloud.root, keys, resolve(value, null, keys.join('/'))), [keys.join('/')], 'set');
                connection.wake();
            },
            // Like the SDK: first on this instance's own copy, then again on the current value.
            async transaction(edit) {
                const mine = read(connection.view, keys);
                if (JSON.stringify(mine) !== JSON.stringify(read(cloud.root, keys))) edit(clone(mine));
                await answered();
                const next = edit(clone(read(cloud.root, keys)));
                if (next !== undefined) commit(put(cloud.root, keys, resolve(next, null, keys.join('/'))), [keys.join('/')], 'transaction');
                connection.wake();
                return { committed: next !== undefined, snapshot: snapshot(cloud.root, keys) };
            }
        });
        connection.ref = (location) => ref(keysOf(location));
        cloud.connections.push(connection);
        return connection;
    }

    // The real server/firebase.js, connected to the fake database instead of the network.
    function loadFirebase(connection) {
        const loaded = new Module(firebaseFile, null);
        loaded.filename = firebaseFile;
        loaded.paths = Module._nodeModulePaths(path.dirname(firebaseFile));
        const source = fs.readFileSync(firebaseFile, 'utf8').replace('WRITE_TIMEOUT_MS = 8000', 'WRITE_TIMEOUT_MS = 200');
        loaded._compile(`${source}\nmodule.exports.connectTo = (ref, onData) => { dbRef = ref; isInitialized = true; isConnected = true; onTrackerData = onData; listen(); return true; };`, firebaseFile);
        const { connectTo } = loaded.exports;
        delete loaded.exports.connectTo;
        loaded.exports.init = (onData) => connectTo(connection.ref('tracker'), onData);
        loaded.loaded = true;
        require.cache[firebaseFile] = loaded;
        return loaded.exports;
    }

    // Starts one more server. Its modules are its own, as on Vercel.
    cloud.startServer = async () => {
        for (const file of Object.keys(require.cache)) {
            const inside = path.relative(projectDir, file);
            if (/^(server|public)[\\/]/.test(inside)) delete require.cache[file];
        }
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boss-tracker-server-'));
        process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
        const dataFile = path.join(dir, 'store.json');
        fs.writeFileSync(dataFile, JSON.stringify({ ...clone(seed), meta: { dataRevision: 0 } }));
        const shared = process.env.BOSS_TRACKER_DATA_FILE;
        process.env.BOSS_TRACKER_DATA_FILE = dataFile;
        const connection = connect();
        let db;
        let app;
        console.log = () => {}; // both servers report every change; only failures matter here
        try {
            loadFirebase(connection);
            db = require('../../server/db');
            app = require('../../server/server');
            await db.initFirebase();
        } finally {
            process.env.BOSS_TRACKER_DATA_FILE = shared;
        }
        const listener = app.listen(0);
        const base = `http://127.0.0.1:${listener.address().port}`;
        return {
            db,
            app,
            sleep() { connection.asleep = true; },
            wake: () => connection.wake(),
            call(method, url, body, { role = 'admin', ...headers } = {}) {
                return fetch(base + url, {
                    method, redirect: 'manual', signal: AbortSignal.timeout(5000),
                    body: body === undefined ? undefined : JSON.stringify(body),
                    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(role ? { Cookie: `boss_session=${app.createSession(role)}` } : {}), ...headers }
                });
            },
            async poll() { return (await this.call('GET', '/poll')).json(); },
            close() { listener.closeAllConnections(); listener.close(); }
        };
    };
    return cloud;
}

module.exports = { createCloud, clone };
