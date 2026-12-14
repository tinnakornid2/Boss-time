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

function applyRemoteStore(remoteData) {
    if (!remoteData) return false;
    if (remoteData.bosses) cache.bosses = toArray(remoteData.bosses);
    if (remoteData.allEvents) cache.allEvents = toArray(remoteData.allEvents);
    if (remoteData.resetTimeConfigs) cache.resetTimeConfigs = remoteData.resetTimeConfigs;
    if (remoteData.settings) cache.settings = remoteData.settings;
    if (remoteData.savedMaintenanceEndTime !== undefined) cache.savedMaintenanceEndTime = remoteData.savedMaintenanceEndTime;
    if (remoteData.killHistory) cache.killHistory = toArray(remoteData.killHistory);
    if (remoteData.liveEvent) cache.liveEvent = remoteData.liveEvent;
    if (remoteData.recentLiveEvents) cache.recentLiveEvents = toArray(remoteData.recentLiveEvents);
    cache.meta = { ...(cache.meta || {}), ...(remoteData.meta || {}) };
    hasCloudSnapshot = Boolean(remoteData.bosses);
    lastCloudSyncAt = Date.now();
    save();
    return hasCloudSnapshot;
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
            const store = load();
            const remoteStore = await googleSheets.fetchStore(store.settings);
            if (remoteStore?.bosses) {
                applyRemoteStore(remoteStore);
                return true;
            }
        } catch (_) {}
        return false;
    },

    async ensureCloudDataReady() {
        if (hasCloudSnapshot) return true;
        if (this.getActiveSource() === 'google-sheets') {
            try {
                const remoteStore = await googleSheets.fetchStore(load().settings);
                if (remoteStore?.bosses && applyRemoteStore(remoteStore)) return true;
            } catch (_) {}
        }
        if (!firebase.isReady()) return false;
        if (cloudRefreshPromise) return cloudRefreshPromise;

        cloudRefreshPromise = (async () => {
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
        return this.batchUpdateBosses(boss => {
            if (!boss.pre_spawned || !boss.pre_spawn_expires_at) return null;
            const expiry = new Date(boss.pre_spawn_expires_at).getTime();
            if (!Number.isFinite(expiry) || expiry > nowMs) return null;
            return { pre_spawned: false, pre_spawn_expires_at: null, alerted_by: null };
        });
    },

    getBoss(id) {
        const numId = Number(id);
        return (load().bosses || []).find(b => b.id === numId);
    },

    async createBoss(bossData) {
        const store = load();
        const maxId = store.bosses.reduce((max, b) => Math.max(max, b.id || 0), 0);
        const newBoss = {
            id: maxId + 1,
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
            ...(bossData.kind === 'rift' ? { kind: 'rift', rift: bossData.rift, is_invasion: false, last_kill_time: null, next_spawn: null } : {}),
            // Game server (server/servers.js); omitted for the main server so old data is unchanged.
            ...(bossData.server_id && bossData.server_id !== 'main' ? { server_id: String(bossData.server_id) } : {}),
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
        };
        store.bosses.push(newBoss);
        save();
        await firebase.syncBoss(store.bosses.length - 1, newBoss);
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
        await firebase.syncBossAndLiveEvent(idx, store.bosses[idx], liveEvent, store.recentLiveEvents);
        googleSheets.mirrorMutation('update_boss', { boss: store.bosses[idx] }, store.meta?.dataRevision, store.settings);
        return store.bosses[idx];
    },

    async deleteBoss(id) {
        const store = load();
        const numId = Number(id);
        const idx = store.bosses.findIndex(b => b.id === numId);
        if (idx === -1) return false;
        store.bosses.splice(idx, 1);
        save();
        await firebase.syncAllBosses(store.bosses);
        googleSheets.mirrorMutation('sync_full', { store }, store.meta?.dataRevision, store.settings);
        return true;
    },

    // Deleting a game server removes its bosses and events. Like deleteBoss, the bosses array is
    // rewritten whole because array positions shift; events are always written whole.
    async deleteServerData(serverId) {
        const id = String(serverId || '');
        if (!id || id === 'main') return { bosses: 0, events: 0 };
        const store = load();
        const keepBosses = (store.bosses || []).filter(b => String(b.server_id || '') !== id);
        const keepEvents = (store.allEvents || []).filter(e => String(e.server_id || '') !== id);
        const removed = { bosses: (store.bosses || []).length - keepBosses.length, events: (store.allEvents || []).length - keepEvents.length };
        if (removed.bosses) {
            store.bosses = keepBosses;
            save();
            await firebase.syncAllBosses(store.bosses);
        }
        if (removed.events) {
            store.allEvents = keepEvents;
            save();
            await firebase.syncAllEvents(store.allEvents);
        }
        if (removed.bosses || removed.events) googleSheets.mirrorMutation('sync_full', { store }, store.meta?.dataRevision, store.settings);
        return removed;
    },

    // Shared boss roster (server/servers.js rosterKey): add one boss to every server at once.
    // `copies` is [{ server_id, ...timeFields }]; the main copy is the anchor whose ID the others
    // keep as shared_id. New array positions are written in one multipath update.
    async createRosterBosses(bossData, serverIds) {
        const store = load();
        let nextId = store.bosses.reduce((max, b) => Math.max(max, b.id || 0), 0) + 1;
        const now = new Date().toISOString();
        const make = (serverId, anchorId, times) => ({
            id: nextId++,
            name: bossData.name,
            location: bossData.location || '',
            interval: Number(bossData.interval) || 60,
            is_invasion: false,
            chance_of_appearing: bossData.chance_of_appearing || '100.00',
            color: bossData.color || null,
            last_kill_time: times.last_kill_time || null,
            next_spawn: times.next_spawn || null,
            auto_advanced: false,
            post_maintenance: false,
            pinned_alive: false,
            pre_spawned: false,
            pre_spawn_expires_at: null,
            alerted_by: null,
            ...(serverId && serverId !== 'main' ? { server_id: String(serverId) } : {}),
            ...(anchorId ? { shared_id: anchorId } : {}),
            created_at: now,
            updated_at: now
        });
        const times = (serverId) => (bossData.timesFor && bossData.timesFor(serverId)) || {};
        const created = [];
        const changes = {};
        const add = (boss) => {
            store.bosses.push(boss);
            changes[store.bosses.length - 1] = boss;
            created.push(boss);
        };
        const anchor = bossData.anchorId ? null : make('main', null, times('main'));
        if (anchor) add(anchor);
        const anchorId = anchor ? anchor.id : Number(bossData.anchorId);
        for (const serverId of serverIds) {
            if (!serverId || serverId === 'main') continue;
            add(make(serverId, anchorId, times(serverId)));
        }
        if (!created.length) return created;
        save();
        await firebase.syncBossUpdates(changes);
        googleSheets.mirrorMutation('batch_update_bosses', { bosses: changes }, store.meta?.dataRevision, store.settings);
        return created;
    },

    // A new server starts as a copy of the main server (owner 2026-12-14: "คัดลอกไปด้วยทั้งหมด"):
    // - normal bosses: linked roster copies (shared_id), Unset;
    // - invasion bosses: own copies, Unset; rift bosses: own copies of the schedule, without the
    //   main server's Spawned mark; events: own copies. These are not linked to the main server.
    // Bosses are written in one multipath update, events in one write.
    async copyRosterToServer(serverId) {
        const id = String(serverId || '');
        if (!id || id === 'main') return 0;
        const store = load();
        const has = new Set(store.bosses.filter(b => String(b.server_id || '') === id && b.shared_id).map(b => Number(b.shared_id)));
        let nextId = store.bosses.reduce((max, b) => Math.max(max, b.id || 0), 0) + 1;
        const now = new Date().toISOString();
        const changes = {};
        const roster = store.bosses.filter(b => !b.server_id && !b.is_invasion && b.kind !== 'rift' && !has.has(Number(b.id)));
        const firstCopy = !store.bosses.some(b => String(b.server_id || '') === id);
        const ownCopies = firstCopy ? store.bosses.filter(b => !b.server_id && (b.is_invasion || b.kind === 'rift')) : [];
        for (const src of ownCopies) {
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
                copied_from: Number(src.id), // shares main's maintenance delay (reset-time-configs.js)
                created_at: now,
                updated_at: now
            };
            delete copy.shared_id;
            if (src.kind === 'rift' && src.rift) {
                const rift = { ...src.rift };
                delete rift.confirmed; // a Spawned mark belongs to the server it was seen on
                copy.rift = rift;
            }
            store.bosses.push(copy);
            changes[store.bosses.length - 1] = copy;
        }
        let eventsCopied = 0;
        if (firstCopy && !(store.allEvents || []).some(e => String(e.server_id || '') === id)) {
            if (!store.allEvents) store.allEvents = [];
            let nextEventId = store.allEvents.reduce((max, e) => Math.max(max, e.id || 0), 0) + 1;
            for (const src of store.allEvents.filter(e => !e.server_id)) {
                const copy = { ...src, id: nextEventId++, server_id: id, done_on: null, pinned_alive: false, pre_spawned: false, post_maintenance: false, created_at: now, updated_at: now };
                copy.next_spawn = calculateNextEventSpawn(copy, new Date());
                store.allEvents.push(copy);
                eventsCopied++;
            }
        }
        for (const src of roster) {
            const copy = {
                id: nextId++,
                name: src.name,
                location: src.location || '',
                interval: Number(src.interval) || 60,
                is_invasion: false,
                chance_of_appearing: src.chance_of_appearing || '100.00',
                color: src.color || null,
                last_kill_time: null,
                next_spawn: null,
                auto_advanced: false,
                post_maintenance: false,
                pinned_alive: false,
                pre_spawned: false,
                pre_spawn_expires_at: null,
                alerted_by: null,
                server_id: id,
                shared_id: Number(src.id),
                created_at: now,
                updated_at: now
            };
            store.bosses.push(copy);
            changes[store.bosses.length - 1] = copy;
        }
        const bossesCopied = Object.keys(changes).length;
        if (!bossesCopied && !eventsCopied) return { bosses: 0, events: 0 };
        save();
        if (bossesCopied) {
            await firebase.syncBossUpdates(changes);
            googleSheets.mirrorMutation('batch_update_bosses', { bosses: changes }, store.meta?.dataRevision, store.settings);
        }
        if (eventsCopied) {
            await firebase.syncAllEvents(store.allEvents);
            googleSheets.mirrorMutation('update_events', { events: store.allEvents }, store.meta?.dataRevision, store.settings);
        }
        return { bosses: bossesCopied, events: eventsCopied };
    },

    // Delete several bosses (a roster boss on every server) with one full-array write.
    async deleteBossesWhere(predicate) {
        const store = load();
        const keep = (store.bosses || []).filter(b => !predicate(b));
        const removed = store.bosses.length - keep.length;
        if (!removed) return 0;
        store.bosses = keep;
        save();
        await firebase.syncAllBosses(store.bosses);
        googleSheets.mirrorMutation('sync_full', { store }, store.meta?.dataRevision, store.settings);
        return removed;
    },

    async batchUpdateBosses(updaterFn) {
        const store = load();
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
            save();
            await firebase.syncBossUpdates(firebaseChanges);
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
        if (!store.allEvents) store.allEvents = [];
        const maxId = store.allEvents.reduce((max, e) => Math.max(max, e.id || 0), 0);
        const newEvent = {
            id: maxId + 1,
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
        store.allEvents.push(newEvent);
        save();
        await firebase.syncAllEvents(store.allEvents);
        googleSheets.mirrorMutation('update_events', { events: store.allEvents }, store.meta?.dataRevision, store.settings);
        return newEvent;
    },

    async updateEvent(id, updates) {
        const store = load();
        const numId = Number(id);
        if (!store.allEvents) store.allEvents = [];
        const idx = store.allEvents.findIndex(e => e.id === numId);
        if (idx === -1) return null;

        const merged = {
            ...store.allEvents[idx],
            ...updates,
            updated_at: new Date().toISOString()
        };
        if (updates.color !== undefined) {
            merged.color = updates.color ? String(updates.color).trim() : null;
        }
        merged.next_spawn = calculateNextEventSpawn(merged, new Date());
        store.allEvents[idx] = merged;
        save();
        await firebase.syncAllEvents(store.allEvents);
        googleSheets.mirrorMutation('update_events', { events: store.allEvents }, store.meta?.dataRevision, store.settings);
        return store.allEvents[idx];
    },

    async deleteEvent(id) {
        const store = load();
        const numId = Number(id);
        if (!store.allEvents) return false;
        const idx = store.allEvents.findIndex(e => e.id === numId);
        if (idx === -1) return false;
        store.allEvents.splice(idx, 1);
        save();
        await firebase.syncAllEvents(store.allEvents);
        googleSheets.mirrorMutation('update_events', { events: store.allEvents }, store.meta?.dataRevision, store.settings);
        return true;
    },

    getResetConfigs() {
        return load().resetTimeConfigs || {};
    },

    async saveResetConfigs(configs) {
        const store = load();
        store.resetTimeConfigs = { ...store.resetTimeConfigs, ...configs };
        save();
        await firebase.syncResetConfigs(store.resetTimeConfigs);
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
        const liveEvent = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            createdAt: Date.now(),
            ...eventData
        };
        store.liveEvent = liveEvent;
        store.recentLiveEvents = [...(store.recentLiveEvents || []), liveEvent].slice(-20);
        save();
        await firebase.syncLiveEvent(liveEvent, store.recentLiveEvents);
        return liveEvent;
    },

    async updateSettings(updates) {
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
        const store = load();
        store.settings = {
            ...store.settings,
            ...updates
        };
        save();
        if (updates.googleSheets) {
            googleSheets.saveLocalConfig(updates.googleSheets);
        }
        await firebase.syncSettingsUpdates(updates);
        googleSheets.mirrorMutation('update_settings', { settings: store.settings }, store.meta?.dataRevision, store.settings);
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

    async createTemporaryPassword({ label, password, durationHours = 24, expiresAt = null }) {
        const store = load();
        const crypto = require('crypto');
        if (!store.settings) store.settings = {};
        if (!store.settings.temporaryPasswords) store.settings.temporaryPasswords = [];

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
            active: true
        };

        store.settings.temporaryPasswords.push(newEntry);
        await this.updateSettings({ temporaryPasswords: store.settings.temporaryPasswords });
        return newEntry;
    },

    async deleteTemporaryPassword(id) {
        const store = load();
        if (!store.settings?.temporaryPasswords) return false;
        const beforeLen = store.settings.temporaryPasswords.length;
        store.settings.temporaryPasswords = store.settings.temporaryPasswords.filter(p => p.id !== id);
        if (store.settings.temporaryPasswords.length !== beforeLen) {
            await this.updateSettings({ temporaryPasswords: store.settings.temporaryPasswords });
            return true;
        }
        return false;
    },

    getSavedMaintenanceEndTime() {
        return load().savedMaintenanceEndTime;
    },

    async setSavedMaintenanceEndTime(time) {
        const store = load();
        store.savedMaintenanceEndTime = time;
        save();
        await firebase.syncSavedMaintenanceEndTime(time);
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

    _test: { calculateBossAutoAdvance }
};
