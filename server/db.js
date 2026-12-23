const fs = require('fs');
const path = require('path');
const firebase = require('./firebase');
const googleSheets = require('./google-sheets');
const RiftSchedule = require('../public/js/rift-schedule');

// BOSS_TRACKER_DATA_FILE points the local store elsewhere (used by `npm test` so the
// user-owned server/data/store.json is never rewritten).
const bundledDataFile = path.join(__dirname, 'data', 'store.json');
const dataFile = process.env.BOSS_TRACKER_DATA_FILE || bundledDataFile;
let cache = null;
let isInitializedFirebase = false;
let hasCloudSnapshot = false;
let lastCloudSyncAt = 0;
let cloudRefreshPromise = null;
let autoAdvancePromise = null;

const BOSS_NOW_WINDOW_MS = 5 * 60 * 1000;

function load() {
    if (!cache) {
        try {
            if (dataFile !== bundledDataFile) throw new Error('custom data file');
            cache = JSON.parse(JSON.stringify(require('./data/store.json')));
        } catch (e) {
            if (!fs.existsSync(dataFile)) {
                throw new Error(`Data store not found at ${dataFile}`);
            }
            cache = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
        }
    }
    return cache;
}

function save() {
    if (cache) {
        try {
            const tempPath = `${dataFile}.tmp`;
            fs.writeFileSync(tempPath, JSON.stringify(cache, null, 2), 'utf8');
            fs.renameSync(tempPath, dataFile);
        } catch (err) {
            // In serverless environments like Vercel, the local filesystem is read-only.
            // Data persistence is handled via Firebase Realtime Database.
        }
    }
}

function calculateBossAutoAdvance(boss, nowMs = Date.now()) {
    // Rift bosses follow their own schedule (rift-schedule.js) and are never written on a timer.
    if (RiftSchedule.isRift(boss)) return null;
    // Unset bosses and bosses explicitly marked Still alive never auto-advance.
    if (!boss?.next_spawn || boss.pinned_alive) return null;

    const firstSpawnMs = new Date(boss.next_spawn).getTime();
    const intervalMs = Number(boss.interval) * 60 * 1000;
    if (!Number.isFinite(firstSpawnMs) || !Number.isFinite(intervalMs) || intervalMs <= 0) return null;
    if (nowMs < firstSpawnMs + BOSS_NOW_WINDOW_MS) return null;

    // Advance only cycles whose five-minute NOW window has completed. If the
    // app was closed, this catches up directly to the latest completed cycle.
    const completedCycles = Math.floor((nowMs - firstSpawnMs - BOSS_NOW_WINDOW_MS) / intervalMs) + 1;
    const latestSpawnMs = firstSpawnMs + (completedCycles - 1) * intervalMs;
    const nextSpawnMs = latestSpawnMs + intervalMs;

    return {
        last_kill_time: new Date(latestSpawnMs).toISOString(),
        next_spawn: new Date(nextSpawnMs).toISOString(),
        auto_advanced: true,
        pre_spawned: false,
        pre_spawn_expires_at: null,
        alerted_by: null,
        updated_at: new Date(nowMs).toISOString()
    };
}

function hasOverdueBoss(bosses, nowMs) {
    return (bosses || []).some(boss => calculateBossAutoAdvance(boss, nowMs) !== null);
}

async function autoAdvanceOverdueBosses(nowMs = Date.now()) {
    if (autoAdvancePromise) return autoAdvancePromise;
    if (!hasOverdueBoss(load().bosses, nowMs)) return false;
    if (snapshotSource === 'google-sheets') {
        // View-only backup: move the timers in memory, write nothing.
        cache.bosses = cache.bosses.map(boss => ({ ...boss, ...(calculateBossAutoAdvance(boss, nowMs) || {}) }));
        return true;
    }

    autoAdvancePromise = (async () => {
        const result = await firebase.transactionBosses(current => {
            let changed = false;
            for (const key of Object.keys(current)) {
                const boss = current[key];
                const updates = calculateBossAutoAdvance(boss, nowMs);
                if (!updates) continue;
                current[key] = { ...boss, ...updates };
                changed = true;
            }
            return changed ? current : undefined;
        });

        if (!result.committed || !result.value) return false;
        const store = load();
        store.bosses = toArray(result.value);
        save();
        return true;
    })();

    try {
        return await autoAdvancePromise;
    } finally {
        autoAdvancePromise = null;
    }
}

// Convert RTDB object-or-array to standard JS array
function toArray(val) {
    if (!val) return [];
    if (Array.isArray(val)) return val.filter(Boolean);
    return Object.values(val).filter(Boolean);
}

// Where the cached snapshot came from: 'firebase', or 'google-sheets' while Firebase is down.
let snapshotSource = null;
let cloudVersion = 0; // goes up with every snapshot applied

function applyRemoteStore(remoteData, source = 'firebase') {
    if (!remoteData) return false;
    // Firebase stores no empty list: a missing key in a full snapshot means the last item was
    // deleted. A snapshot without settings is not a full one, so nothing is emptied from it.
    const full = Boolean(remoteData.bosses || remoteData.settings);
    if (!full) return hasCloudSnapshot;
    cache.bosses = toArray(remoteData.bosses);
    cache.allEvents = toArray(remoteData.allEvents);
    cache.resetTimeConfigs = remoteData.resetTimeConfigs || {};
    if (remoteData.settings) cache.settings = remoteData.settings;
    cache.savedMaintenanceEndTime = remoteData.savedMaintenanceEndTime ?? null;
    cache.killHistory = toArray(remoteData.killHistory);
    cache.liveEvent = remoteData.liveEvent || null;
    cache.recentLiveEvents = toArray(remoteData.recentLiveEvents);
    cache.meta = { ...(cache.meta || {}), ...(remoteData.meta || {}) };
    hasCloudSnapshot = true;
    snapshotSource = source;
    cloudVersion++;
    lastCloudSyncAt = Date.now();
    save();
    return true;
}

// ---------- Saving: the cloud must confirm, or the caller hears about it ----------

function notSaved(code) {
    const error = new Error('Change was not saved to the cloud');
    error.code = code;
    return error;
}

function assertWritable() {
    // The Google Sheets copy is view-only: Firebase stays the only place that is written.
    if (snapshotSource === 'google-sheets') throw notSaved('BACKUP_READ_ONLY');
}

// Call before changing the cache; the returned function puts the old values back, unless the
// cloud has delivered a newer snapshot in the meantime.
function remember(store) {
    const version = cloudVersion;
    const copy = value => (Array.isArray(value) ? value.slice() : value);
    const before = {};
    for (const key of ['bosses', 'allEvents', 'settings', 'resetTimeConfigs', 'savedMaintenanceEndTime', 'liveEvent', 'recentLiveEvents']) before[key] = copy(store[key]);
    return () => {
        if (version !== cloudVersion) return;
        Object.assign(store, before);
        save();
    };
}

// Waits for a firebase.sync* result. In local mode (no Firebase) there is nothing to confirm.
// `background`: housekeeping that no user asked for keeps the local value and stays quiet, so an
// outage neither breaks /poll nor repeats the write on every poll.
async function confirmSaved(write, undo, { background = false } = {}) {
    const ready = firebase.isReady();
    const ok = await write;
    if (ok !== false || !ready || background) return;
    undo();
    throw notSaved('CLOUD_WRITE_FAILED');
}

// Adds, deletes or edits list items (see firebase.transactionTracker). edit(lists) changes the
// given { bosses, allEvents } copies and returns false when there is nothing to do. It may run
// more than once, always on fresh copies. liveEvent: a value, or a function called after edit.
async function editLists(edit, liveEvent = null) {
    assertWritable();
    const store = load();
    const run = (root) => {
        const lists = { bosses: toArray(root.bosses), allEvents: toArray(root.allEvents), recentLiveEvents: toArray(root.recentLiveEvents) };
        if (edit(lists) === false) return undefined;
        const event = typeof liveEvent === 'function' ? liveEvent() : liveEvent;
        const changes = { bosses: lists.bosses, allEvents: lists.allEvents };
        return event ? { ...changes, ...addLiveEvent(lists, event) } : changes;
    };
    if (!firebase.isReady()) {
        const changes = run(store);
        if (!changes) return false;
        Object.assign(store, changes);
        save();
        return true;
    }
    const { ok, root } = await firebase.transactionTracker(run);
    if (!ok) throw notSaved('CLOUD_WRITE_FAILED');
    if (!root) return false;
    store.bosses = toArray(root.bosses);
    store.allEvents = toArray(root.allEvents);
    if (root.liveEvent) store.liveEvent = root.liveEvent;
    store.recentLiveEvents = toArray(root.recentLiveEvents);
    store.meta = { ...(store.meta || {}), ...(root.meta || {}) };
    save();
    return true;
}

// Initialize Firebase integration
async function initFirebase(onRemoteChange) {
    if (isInitializedFirebase) return;
    load(); // ensure local cache is loaded

    const connected = firebase.init((remoteData) => {
        if (remoteData) {
            console.log('🔄 [Firebase RTDB] Remote data update received from Firebase');
            applyRemoteStore(remoteData);

            if (typeof onRemoteChange === 'function') {
                onRemoteChange(remoteData);
            }
        }
    });

    if (connected) {
        isInitializedFirebase = true;
        // Check if Firebase RTDB already has data or needs initial seeding
        try {
            const remoteStore = await firebase.fetchOnce();
            if (remoteStore === null) {
                // Only a confirmed-empty database is seeded, atomically, never on a read error.
                console.log('🌱 [Firebase RTDB] Empty database: seeding the bundled store once...');
                const { seeded } = await firebase.seedFullStoreIfEmpty(cache);
                if (seeded) {
                    cache.meta = { ...(cache.meta || {}), dataRevision: Math.max(1, Number(cache.meta?.dataRevision) || 0) };
                    hasCloudSnapshot = true;
                    lastCloudSyncAt = Date.now();
                    console.log(`✅ [Firebase RTDB] Seeded ${cache.bosses?.length || 0} bosses, ${cache.allEvents?.length || 0} events, and configs to Firebase!`);
                }
            } else {
                console.log('📥 [Firebase RTDB] Cloud database found! Syncing cloud master data to local cache...');
                applyRemoteStore(remoteStore);
                console.log(`✅ [Firebase RTDB] Synced ${cache.bosses.length} bosses from Firebase cloud.`);
            }
        } catch (_) {
            // Read failure is not an empty database. Keep the cold-start gate closed.
            console.error('⚠️ [Firebase RTDB] Initial fetch failed; nothing was written.');
        }
    } else {
        // Watch for serviceAccountKey.json placement
        watchForServiceAccountKey(onRemoteChange);
    }
}

// Watch directory so if user drops serviceAccountKey.json later, it connects automatically
function watchForServiceAccountKey(onRemoteChange) {
    if (process.env.VERCEL) return; // Do not hold timer in serverless functions
    const config = firebase.getConfig();
    if (config.offlineMode || config.enabled === false || process.env.BOSS_TRACKER_OFFLINE === '1') return;

    let checkInterval = setInterval(async () => {
        const key = firebase.findServiceAccountKey();
        if (key) {
            console.log(`✨ [Firebase RTDB] Detected new key: ${key}! Connecting to Firebase...`);
            clearInterval(checkInterval);
            await initFirebase(onRemoteChange);
        }
    }, 4000);
}

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

// Get current date & time in Thai timezone (UTC+7)
function getThaiDateInfo(d = new Date()) {
    const thaiDate = new Date(d.getTime() + 7 * 60 * 60 * 1000);
    return {
        year: thaiDate.getUTCFullYear(),
        month: thaiDate.getUTCMonth(),
        date: thaiDate.getUTCDate(),
        day: thaiDate.getUTCDay(),
        dayName: DAYS[thaiDate.getUTCDay()],
        dateStr: `${thaiDate.getUTCFullYear()}-${String(thaiDate.getUTCMonth() + 1).padStart(2, '0')}-${String(thaiDate.getUTCDate()).padStart(2, '0')}`
    };
}

// Convert Thai (year, month, day, hours, minutes) to UTC Date object
function makeThaiDateTime(y, m, d, h, min) {
    return new Date(Date.UTC(y, m, d, h - 7, min, 0, 0));
}

// Format date into ISO-8601 string with +07:00 timezone offset matching Kain7
function formatThaiIso(y, m, d, h, min) {
    const yStr = String(y);
    const mStr = String(m + 1).padStart(2, '0');
    const dStr = String(d).padStart(2, '0');
    const hStr = String(h).padStart(2, '0');
    const minStr = String(min).padStart(2, '0');
    return `${yStr}-${mStr}-${dStr}T${hStr}:${minStr}:00+07:00`;
}

// Calculate the next spawn ISO timestamp for an event based on its schedule
function calculateNextEventSpawn(event, now = new Date()) {
    if (!event || !event.occurs_on || event.occurs_on.length === 0 || !event.event_time) {
        return null;
    }

    const [hours, minutes] = event.event_time.split(':').map(Number);
    if (isNaN(hours) || isNaN(minutes)) return null;

    const thai = getThaiDateInfo(now);
    const targetDays = event.occurs_on.map(d => DAYS.indexOf(d.toLowerCase())).filter(d => d !== -1);
    if (targetDays.length === 0) return null;

    const autoDoneMs = (Number(event.auto_done_minutes) || 10) * 60 * 1000;

    // Check if event is scheduled for today (offset = 0)
    if (targetDays.includes(thai.day)) {
        const todaySpawn = makeThaiDateTime(thai.year, thai.month, thai.date, hours, minutes);
        const expiresAt = todaySpawn.getTime() + autoDoneMs;

        // If pinned alive, today's event remains active
        if (event.pinned_alive) {
            return formatThaiIso(thai.year, thai.month, thai.date, hours, minutes);
        }

        // If not marked done today and hasn't expired yet, today is the spawn!
        if (event.done_on !== thai.dateStr && now.getTime() <= expiresAt) {
            return formatThaiIso(thai.year, thai.month, thai.date, hours, minutes);
        }
    }

    // Otherwise find the next occurrence (offsets 1 through 14)
    for (let offset = 1; offset <= 14; offset++) {
        const futureThaiMs = now.getTime() + 7 * 3600000 + offset * 86400000;
        const futureThaiDate = new Date(futureThaiMs);
        const fYear = futureThaiDate.getUTCFullYear();
        const fMonth = futureThaiDate.getUTCMonth();
        const fDate = futureThaiDate.getUTCDate();
        const fDay = futureThaiDate.getUTCDay();

        if (targetDays.includes(fDay)) {
            return formatThaiIso(fYear, fMonth, fDate, hours, minutes);
        }
    }

    return null;
}

// Adds the main server's events that this server does not have yet (same name, time and days = the
// same event). The server's own events are never changed. Returns how many were added.
function addMissingEventCopies(store, serverId) {
    const key = e => JSON.stringify([String(e.name || '').trim().toLowerCase(), e.event_time || '', [...(e.occurs_on || [])].map(d => String(d).toLowerCase()).sort()]);
    const all = store.allEvents || (store.allEvents = []);
    const have = new Set(all.filter(e => String(e.server_id || '') === serverId).map(key));
    const missing = all.filter(e => !e.server_id && !have.has(key(e)));
    let nextId = all.reduce((max, e) => Math.max(max, e.id || 0), 0) + 1;
    const now = new Date();
    for (const src of missing) {
        const copy = { ...src, id: nextId++, server_id: serverId, done_on: null, pinned_alive: false, pre_spawned: false, post_maintenance: false, created_at: now.toISOString(), updated_at: now.toISOString() };
        copy.next_spawn = calculateNextEventSpawn(copy, now);
        all.push(copy);
    }
    return missing.length;
}

// Put a live event in the cache and return the fields for the caller's own Firebase write, so a
// change and its notice are always one atomic write. Never put private text in one: anybody can
// read tracker/liveEvent (database.rules.json).
// 'data_changed' tells tabs in the background, which do not poll, to read /poll once.
function addLiveEvent(store, eventData) {
    const now = Date.now();
    const liveEvent = {
        id: `${now}-${Math.random().toString(36).slice(2, 8)}`,
        createdAt: now,
        ...eventData
    };
    store.liveEvent = liveEvent;
    store.recentLiveEvents = [...(store.recentLiveEvents || []), liveEvent].slice(-20);
    return { liveEvent, recentLiveEvents: store.recentLiveEvents };
}

module.exports = {
    getThaiDateInfo,
    calculateNextEventSpawn,
    calculateBossAutoAdvance,
    initFirebase,

    getActiveSource() {
        const store = load();
        const health = firebase.getHealthStatus();
        const sheetsStatus = googleSheets.getStatus(store.settings);

        // If Firebase is failing with fatal quota, permission, or configuration errors:
        const isFirebaseFailing = health.lastErrorCode === 'quota_exceeded' ||
            health.lastErrorCode === 'configuration_error' ||
            health.lastErrorCode === 'permission_denied' ||
            (!health.connected && !health.initialized);

        if (isFirebaseFailing && sheetsStatus.configured && sheetsStatus.enabled && sheetsStatus.autoFailover) {
            return 'google-sheets';
        }

        if (health.connected) {
            return 'firebase';
        }

        if (health.initialized && !health.lastErrorCode) {
            return 'firebase';
        }

        if (sheetsStatus.configured && sheetsStatus.enabled && sheetsStatus.autoFailover) {
            return 'google-sheets';
        }

        if (hasCloudSnapshot) {
            return 'firebase';
        }

        return 'local';
    },

    getFirebaseStatus() {
        const store = load();
        const config = firebase.getConfig();
        const health = firebase.getHealthStatus();
        let status = 'offline';
        if (health.lastErrorCode === 'quota_exceeded') status = 'quota_exceeded';
        else if (health.lastErrorCode === 'configuration_error' || health.lastErrorCode === 'permission_denied') status = 'configuration_error';
        else if (health.connected || (health.initialized && !health.lastErrorCode)) status = 'connected';
        else if (health.initialized && hasCloudSnapshot && health.lastErrorCode) status = 'stale';
        else if (health.initialized) status = 'connecting';
        return {
            connected: health.connected,
            initialized: health.initialized,
            status,
            activeSource: this.getActiveSource(),
            googleSheets: googleSheets.getStatus(store.settings),
            lastErrorCode: health.lastErrorCode,
            lastErrorAt: health.lastErrorAt,
            lastSuccessfulOperationAt: health.lastSuccessfulOperationAt,
            strictCloudMode: Boolean(config.strictCloudMode),
            projectId: config.projectId,
            credentialsConfigured: health.initialized,
            totalBosses: (store && store.bosses) ? store.bosses.length : 0,
            cloudDataReady: hasCloudSnapshot,
            dataRevision: Number(store?.meta?.dataRevision) || 0,
            lastCloudSyncAt: lastCloudSyncAt || null
        };
    },

    getStore() {
        return load();
    },

    // Outbound boss list: rift bosses are projected to the current/next run (next_spawn and
    // pinned_alive from the server clock). Stored data is never changed; use getBoss() for writes.
    getBosses(nowMs = Date.now()) {
        return RiftSchedule.projectBosses(load().bosses || [], nowMs);
    },

    isCloudDataReady() {
        return hasCloudSnapshot;
    },

    async refreshFromGoogleSheets() {
        try {
            if (hasCloudSnapshot) return false;
            const remoteStore = await googleSheets.fetchStore(load().settings);
            // Firebase may have answered while the sheet was loading.
            if (remoteStore?.bosses?.length && !hasCloudSnapshot) return applyRemoteStore(remoteStore, 'google-sheets');
        } catch (_) {}
        return false;
    },

    // Restarts the Firebase listener if an outage cancelled it (at most one try a minute).
    keepListening() {
        firebase.ensureListening();
    },

    // Called before every change: the cache must not be older than the cloud (an idle Vercel
    // instance sleeps through other instances' changes).
    async catchUp() {
        if (snapshotSource !== 'firebase') return true;
        return firebase.roundTrip();
    },

    // True while this instance runs from the Google Sheets copy: everything is view-only.
    isBackupSnapshot() {
        return snapshotSource === 'google-sheets';
    },

    async ensureCloudDataReady() {
        if (hasCloudSnapshot) return true;
        if (cloudRefreshPromise) return cloudRefreshPromise;

        cloudRefreshPromise = (async () => {
            // Only an instance that starts while Firebase is down needs the Sheets copy; one that
            // already has a snapshot keeps it, because nothing can change during the outage.
            if (this.getActiveSource() === 'google-sheets' && await this.refreshFromGoogleSheets()) return true;
            if (!firebase.isReady()) return false;
            // A freshly started Vercel instance can receive the redirected page
            // before its RTDB value listener has delivered the first snapshot.
            // Retry only during this cold-start path, never on the polling timer.
            for (let attempt = 0; attempt < 2 && !hasCloudSnapshot; attempt++) {
                let remoteStore = null;
                try {
                    remoteStore = await firebase.fetchOnce();
                } catch (_) {}
                if (remoteStore?.bosses && applyRemoteStore(remoteStore)) return true;
                if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 150));
            }
            return hasCloudSnapshot;
        })();

        try {
            return await cloudRefreshPromise;
        } finally {
            cloudRefreshPromise = null;
        }
    },

    getDataRevision() {
        return Number(load().meta?.dataRevision) || 0;
    },

    getLastCloudSyncAt() {
        return lastCloudSyncAt;
    },

    autoAdvanceOverdueBosses,

    async expireBossAlerts(nowMs = Date.now()) {
        if (snapshotSource === 'google-sheets') return load().bosses;
        return this.batchUpdateBosses(boss => {
            if (!boss.pre_spawned || !boss.pre_spawn_expires_at) return null;
            const expiry = new Date(boss.pre_spawn_expires_at).getTime();
            if (!Number.isFinite(expiry) || expiry > nowMs) return null;
            return { pre_spawned: false, pre_spawn_expires_at: null, alerted_by: null };
        }, { background: true });
    },

    getBoss(id) {
        const numId = Number(id);
        return (load().bosses || []).find(b => b.id === numId);
    },

    async createBoss(bossData) {
        const store = load();
        const newBoss = {
            id: 0, // set below from the current list
            name: bossData.name,
            location: bossData.location || '',
            interval: Number(bossData.interval) || 60,
            is_invasion: Boolean(bossData.is_invasion),
            chance_of_appearing: bossData.chance_of_appearing || '100.00',
            color: bossData.color || null,
            last_kill_time: bossData.last_kill_time || null,
            next_spawn: bossData.next_spawn || null,
            auto_advanced: false,
            post_maintenance: false,
            pinned_alive: false,
            pre_spawned: false,
            pre_spawn_expires_at: null,
            alerted_by: null,
            ...(bossData.name_th ? { name_th: bossData.name_th } : {}), // Thai name typed by Admin (boss-names.js)
            ...(bossData.kind === 'rift' ? { kind: 'rift', rift: bossData.rift, is_invasion: false, last_kill_time: null, next_spawn: null } : {}),
            // Game server (server/servers.js); omitted for the main server so old data is unchanged.
            ...(bossData.server_id && bossData.server_id !== 'main' ? { server_id: String(bossData.server_id) } : {}),
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
        };
        await editLists(({ bosses }) => {
            newBoss.id = bosses.reduce((max, b) => Math.max(max, b.id || 0), 0) + 1;
            bosses.push({ ...newBoss });
        });
        googleSheets.mirrorMutation('update_boss', { boss: newBoss }, store.meta?.dataRevision, store.settings);
        return newBoss;
    },

    // options.eventType names the live event instead of the derived type (e.g. 'rift_opened'
    // from the PURPLE hook, which every screen answers with a sound and a five-minute flash).
    async updateBoss(id, updates, options = {}) {
        const store = load();
        const numId = Number(id);
        const idx = store.bosses.findIndex(b => b.id === numId);
        if (idx === -1) return null;
        assertWritable();

        const undo = remember(store);
        const previous = { ...store.bosses[idx] };

        store.bosses[idx] = {
            ...store.bosses[idx],
            ...updates,
            updated_at: new Date().toISOString()
        };
        const now = Date.now();
        const liveEvent = {
            id: `${now}-${numId}-${Math.random().toString(36).slice(2, 8)}`,
            type: options.eventType ? String(options.eventType)
                : updates.next_spawn === null && updates.last_kill_time === null
                ? 'boss_time_unset'
                : updates.pre_spawned === true && (!previous.pre_spawned || updates.pre_spawn_expires_at !== previous.pre_spawn_expires_at)
                ? 'boss_pre_spawn_started'
                : updates.pre_spawned === false && previous.pre_spawned
                    ? 'boss_pre_spawn_cleared'
                    : 'boss_updated',
            bossId: numId,
            bossName: store.bosses[idx].name,
            boss: store.bosses[idx],
            createdAt: now
        };
        store.liveEvent = liveEvent;
        store.recentLiveEvents = [...(store.recentLiveEvents || []), liveEvent].slice(-20);
        save();
        await confirmSaved(firebase.syncBossAndLiveEvent(idx, store.bosses[idx], liveEvent, store.recentLiveEvents), undo);
        googleSheets.mirrorMutation('update_boss', { boss: store.bosses[idx] }, store.meta?.dataRevision, store.settings);
        return store.bosses[idx];
    },

    async deleteBoss(id) {
        const store = load();
        const numId = Number(id);
        let removed = null;
        const changed = await editLists(({ bosses }) => {
            const idx = bosses.findIndex(b => b.id === numId);
            if (idx === -1) return false;
            [removed] = bosses.splice(idx, 1);
        }, () => ({ type: 'data_changed', server_id: removed.server_id || 'main' }));
        if (!changed) return false;
        googleSheets.mirrorMutation('sync_full', { store }, store.meta?.dataRevision, store.settings);
        return true;
    },

    // Deleting a game server removes its bosses and events in one write.
    async deleteServerData(serverId) {
        const id = String(serverId || '');
        if (!id || id === 'main') return { bosses: 0, events: 0 };
        const store = load();
        let removed = { bosses: 0, events: 0 };
        const changed = await editLists((lists) => {
            const keepBosses = lists.bosses.filter(b => String(b.server_id || '') !== id);
            const keepEvents = lists.allEvents.filter(e => String(e.server_id || '') !== id);
            removed = { bosses: lists.bosses.length - keepBosses.length, events: lists.allEvents.length - keepEvents.length };
            if (!removed.bosses && !removed.events) return false;
            lists.bosses = keepBosses;
            lists.allEvents = keepEvents;
        });
        if (changed) googleSheets.mirrorMutation('sync_full', { store }, store.meta?.dataRevision, store.settings);
        return removed;
    },

    // A new server starts as a full copy of the main server (owner 2026-12-14: "แยกทั้งหมด ตามพาส
    // ... เวลาสร้างเซิฟ ไห้กอปมาทั้งหมดก่อน"): every boss (normal, invasion, rift), every event and
    // each boss's maintenance delay. After that the server is separate: nothing is linked.
    // Copies start Unset; a rift keeps its schedule without the main server's Spawned mark.
    // Bosses and events are one write (as two, the first one's echo once dropped the copied events,
    // 2026-12-15); delays one more.
    async copyRosterToServer(serverId) {
        const id = String(serverId || '');
        if (!id || id === 'main') return { bosses: 0, events: 0 };
        const store = load();
        const now = new Date().toISOString();
        let copies = [];
        let eventsCopied = 0;
        const changed = await editLists((lists) => {
        copies = [];
        eventsCopied = 0;
        if (lists.bosses.some(b => String(b.server_id || '') === id)) return false;
        let nextId = lists.bosses.reduce((max, b) => Math.max(max, b.id || 0), 0) + 1;
        for (const src of lists.bosses.filter(b => !b.server_id)) {
            const copy = {
                ...src,
                id: nextId++,
                last_kill_time: null,
                next_spawn: null,
                auto_advanced: false,
                post_maintenance: false,
                pinned_alive: false,
                pre_spawned: false,
                pre_spawn_expires_at: null,
                alerted_by: null,
                server_id: id,
                copied_from: Number(src.id),
                created_at: now,
                updated_at: now
            };
            delete copy.shared_id;
            delete copy.rift_hook_at; // a PURPLE notification belongs to the server it was seen on
            delete copy.rift_hook_lobby_at;
            if (src.kind === 'rift' && src.rift) {
                const rift = { ...src.rift };
                delete rift.confirmed; // a Spawned mark belongs to the server it was seen on
                copy.rift = rift;
            }
            copies.push(copy);
        }
        lists.bosses.push(...copies);
        eventsCopied = addMissingEventCopies(lists, id);
        if (!copies.length && !eventsCopied) return false;
        });
        if (!changed) return { bosses: 0, events: 0 };
        if (copies.length) {
            googleSheets.mirrorMutation('batch_update_bosses', { bosses: copies }, store.meta?.dataRevision, store.settings);
        }
        if (eventsCopied) {
            googleSheets.mirrorMutation('update_events', { events: store.allEvents }, store.meta?.dataRevision, store.settings);
        }
        const configs = store.resetTimeConfigs || {};
        const delays = {};
        for (const copy of copies) {
            const delay = configs[`boss_${copy.copied_from}`] || configs[copy.name];
            if (delay) delays[`boss_${copy.id}`] = { ...delay };
        }
        if (Object.keys(delays).length) await this.saveResetConfigs(delays);
        return { bosses: copies.length, events: eventsCopied };
    },

    // Admin's "copy events from main" for a server that lacks them: one write, only what is missing.
    async copyMissingEvents(serverId) {
        const id = String(serverId || '');
        if (!id || id === 'main') return 0;
        const store = load();
        let added = 0;
        const changed = await editLists((lists) => {
            added = addMissingEventCopies(lists, id);
            return added > 0;
        });
        if (!changed) return 0;
        googleSheets.mirrorMutation('update_events', { events: store.allEvents }, store.meta?.dataRevision, store.settings);
        return added;
    },

    // `liveEvent`: Admin actions pass one so background tabs re-read their data (see addLiveEvent).
    async batchUpdateBosses(updaterFn, { liveEvent = null, background = false } = {}) {
        if (!background) assertWritable();
        const store = load();
        const undo = remember(store);
        let changed = false;
        const firebaseChanges = {};
        for (let i = 0; i < store.bosses.length; i++) {
            const updates = updaterFn(store.bosses[i]);
            if (updates) {
                store.bosses[i] = {
                    ...store.bosses[i],
                    ...updates,
                    updated_at: new Date().toISOString()
                };
                firebaseChanges[i] = store.bosses[i];
                changed = true;
            }
        }
        if (changed) {
            const live = liveEvent ? addLiveEvent(store, liveEvent) : {};
            save();
            await confirmSaved(firebase.syncBossUpdates(firebaseChanges, live), undo, { background });
            googleSheets.mirrorMutation('batch_update_bosses', { bosses: firebaseChanges }, store.meta?.dataRevision, store.settings);
        }
        return store.bosses;
    },

    getAllEvents() {
        const store = load();
        const all = store.allEvents || [];
        const now = new Date();
        return all.map(e => ({
            ...e,
            next_spawn: calculateNextEventSpawn(e, now)
        }));
    },

    getEvents() {
        const store = load();
        const all = store.allEvents || [];
        const now = new Date();
        const thai = getThaiDateInfo(now);

        return all
            .filter(e => {
                if (!e.occurs_on) return true;
                const occursToday = e.occurs_on.map(d => d.toLowerCase()).includes(thai.dayName);
                if (!occursToday) return false;

                // If pinned alive, always keep active
                if (e.pinned_alive) return true;

                // If marked done or skipped today, exclude from today's active table
                if (e.done_on === thai.dateStr) return false;

                // If auto_done_minutes has expired, exclude
                const [hours, minutes] = (e.event_time || '21:00').split(':').map(Number);
                if (!isNaN(hours) && !isNaN(minutes)) {
                    const spawnDate = makeThaiDateTime(thai.year, thai.month, thai.date, hours, minutes);
                    const autoDoneMs = (Number(e.auto_done_minutes) || 10) * 60 * 1000;
                    if (now.getTime() > spawnDate.getTime() + autoDoneMs) {
                        return false;
                    }
                }

                return true;
            })
            .map(e => ({
                ...e,
                next_spawn: calculateNextEventSpawn(e, now)
            }));
    },

    getEvent(id) {
        const numId = Number(id);
        const all = load().allEvents || [];
        const found = all.find(e => e.id === numId);
        if (!found) return null;
        return {
            ...found,
            next_spawn: calculateNextEventSpawn(found, new Date())
        };
    },

    async createEvent(eventData) {
        const store = load();
        const newEvent = {
            id: 0, // set below from the current list
            name: eventData.name,
            location: eventData.location || '',
            is_invasion: false,
            interval: 0,
            color: eventData.color ? String(eventData.color).trim() : null,
            last_kill_time: null,
            auto_advanced: false,
            post_maintenance: false,
            pinned_alive: false,
            pre_spawned: false,
            chance_of_appearing: '100.00',
            next_spawn: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            is_event: true,
            event_time: eventData.event_time || '21:00',
            occurs_on: eventData.occurs_on || ['saturday', 'sunday'],
            done_on: null,
            auto_done_minutes: Number(eventData.auto_done_minutes) || 10,
            ...(eventData.server_id && eventData.server_id !== 'main' ? { server_id: String(eventData.server_id) } : {})
        };
        newEvent.next_spawn = calculateNextEventSpawn(newEvent, new Date());
        await editLists(({ allEvents }) => {
            newEvent.id = allEvents.reduce((max, e) => Math.max(max, e.id || 0), 0) + 1;
            allEvents.push({ ...newEvent });
        });
        googleSheets.mirrorMutation('update_events', { events: store.allEvents }, store.meta?.dataRevision, store.settings);
        return newEvent;
    },

    async updateEvent(id, updates) {
        const store = load();
        const numId = Number(id);
        // A field the caller left out keeps its value (Firebase refuses undefined).
        const given = Object.fromEntries(Object.entries(updates).filter(([, value]) => value !== undefined));
        let merged = null;
        const changed = await editLists(({ allEvents }) => {
            const idx = allEvents.findIndex(e => e.id === numId);
            if (idx === -1) return false;
            merged = { ...allEvents[idx], ...given, updated_at: new Date().toISOString() };
            if (given.color !== undefined) {
                merged.color = given.color ? String(given.color).trim() : null;
            }
            merged.next_spawn = calculateNextEventSpawn(merged, new Date());
            allEvents[idx] = merged;
        }, () => ({ type: 'data_changed', server_id: merged.server_id || 'main' }));
        if (!changed) return null;
        googleSheets.mirrorMutation('update_events', { events: store.allEvents }, store.meta?.dataRevision, store.settings);
        return merged;
    },

    async deleteEvent(id) {
        const store = load();
        const numId = Number(id);
        let removed = null;
        const changed = await editLists(({ allEvents }) => {
            const idx = allEvents.findIndex(e => e.id === numId);
            if (idx === -1) return false;
            [removed] = allEvents.splice(idx, 1);
        }, () => ({ type: 'data_changed', server_id: removed.server_id || 'main' }));
        if (!changed) return false;
        googleSheets.mirrorMutation('update_events', { events: store.allEvents }, store.meta?.dataRevision, store.settings);
        return true;
    },

    getResetConfigs() {
        return load().resetTimeConfigs || {};
    },

    async saveResetConfigs(configs) {
        const store = load();
        assertWritable();
        const undo = remember(store);
        store.resetTimeConfigs = { ...store.resetTimeConfigs, ...configs };
        save();
        await confirmSaved(firebase.syncResetConfigs(store.resetTimeConfigs), undo);
        googleSheets.mirrorMutation('update_settings', { settings: store.settings, resetTimeConfigs: store.resetTimeConfigs }, store.meta?.dataRevision, store.settings);
        return store.resetTimeConfigs;
    },

    getSettings() {
        return load().settings || {};
    },

    getLiveEvent() {
        return load().liveEvent || null;
    },

    getRecentLiveEvents() {
        return load().recentLiveEvents || [];
    },

    async publishLiveEvent(eventData) {
        const store = load();
        assertWritable();
        const undo = remember(store);
        const { liveEvent } = addLiveEvent(store, eventData);
        save();
        await confirmSaved(firebase.syncLiveEvent(liveEvent, store.recentLiveEvents), undo);
        return liveEvent;
    },

    async updateSettings(updates, { liveEvent = null } = {}) {
        // Never write settings from the bundled seed: until this instance has loaded the cloud
        // snapshot its cached settings still hold store.json's passwords.
        if (firebase.isReady() && !hasCloudSnapshot) {
            await this.ensureCloudDataReady();
            if (!hasCloudSnapshot) {
                const error = new Error('Cloud data not ready; settings were not changed');
                error.code = 'CLOUD_NOT_READY';
                throw error;
            }
        }
        assertWritable();
        const store = load();
        const undo = remember(store);
        store.settings = {
            ...store.settings,
            ...updates
        };
        const live = liveEvent ? addLiveEvent(store, liveEvent) : {};
        save();
        await confirmSaved(firebase.syncSettingsUpdates(updates, live), undo);
        if (updates.googleSheets) {
            googleSheets.saveLocalConfig(updates.googleSheets);
        }
        googleSheets.mirrorMutation('update_settings', { settings: store.settings, resetTimeConfigs: store.resetTimeConfigs }, store.meta?.dataRevision, store.settings);
        return store.settings;
    },

    getGoogleSheetsStatus() {
        return googleSheets.getStatus(load().settings);
    },

    async testGoogleSheets(url, token) {
        return await googleSheets.testConnection(url, token, load().settings);
    },

    async syncGoogleSheetsFull() {
        const store = load();
        return await googleSheets.syncFullStore(store, store.settings);
    },

    getTemporaryPasswords() {
        const store = load();
        const list = store.settings?.temporaryPasswords || [];
        const now = Date.now();
        return list.map(item => ({
            ...item,
            isExpired: new Date(item.expiresAt).getTime() <= now,
            remainingMinutes: Math.max(0, Math.round((new Date(item.expiresAt).getTime() - now) / 60000))
        }));
    },

    async createTemporaryPassword({ label, password, durationHours = 24, expiresAt = null, serverId = null }) {
        const store = load();
        const crypto = require('crypto');

        const now = Date.now();
        let expiryDate;
        if (expiresAt) {
            expiryDate = new Date(expiresAt);
        } else {
            expiryDate = new Date(now + Number(durationHours) * 3600 * 1000);
        }

        const rawPassword = (password || '').trim() || `g-${Math.random().toString(36).slice(2, 8)}`;
        const salt = crypto.randomBytes(16).toString('hex');
        const hash = `scrypt$${salt}$${crypto.scryptSync(rawPassword, salt, 64).toString('hex')}`;

        const newEntry = {
            id: `guest_${now}_${Math.random().toString(36).slice(2, 6)}`,
            label: label || `Guest ${new Date(now).toLocaleDateString('th-TH')}`,
            password: rawPassword,
            passwordHash: hash,
            durationHours: Number(durationHours) || 24,
            createdAt: new Date(now).toISOString(),
            expiresAt: expiryDate.toISOString(),
            usedCount: 0,
            lastUsedAt: null,
            active: true,
            // Game servers: a guest pass made by a server's Admin opens only that server.
            ...(serverId && serverId !== 'main' ? { server_id: String(serverId) } : {})
        };

        await this.updateSettings({ temporaryPasswords: [...(store.settings?.temporaryPasswords || []), newEntry] });
        return newEntry;
    },

    async deleteTemporaryPassword(id) {
        const store = load();
        if (!store.settings?.temporaryPasswords) return false;
        const left = store.settings.temporaryPasswords.filter(p => p.id !== id);
        if (left.length === store.settings.temporaryPasswords.length) return false;
        await this.updateSettings({ temporaryPasswords: left });
        return true;
    },

    getSavedMaintenanceEndTime() {
        return load().savedMaintenanceEndTime;
    },

    async setSavedMaintenanceEndTime(time) {
        const store = load();
        assertWritable();
        const undo = remember(store);
        store.savedMaintenanceEndTime = time;
        save();
        await confirmSaved(firebase.syncSavedMaintenanceEndTime(time), undo);
        return time;
    },

    getKillHistory(limit = 100) {
        const store = load();
        const list = store.killHistory || [];
        return list.slice(-limit).reverse();
    },

    addKillHistory(record) {
        const store = load();
        if (!store.killHistory) store.killHistory = [];
        const entry = {
            ...record,
            timestamp: record.timestamp || new Date().toISOString()
        };
        store.killHistory.push(entry);
        if (store.killHistory.length > 500) {
            store.killHistory = store.killHistory.slice(-500);
        }
        save();
        if (typeof firebase.syncKillHistory === 'function') {
            firebase.syncKillHistory(store.killHistory);
        }
        return entry;
    },

    _test: { calculateBossAutoAdvance, applyRemoteStore }
};
